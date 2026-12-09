/**
 * WHAT THE STREAM SOUNDS LIKE.
 *
 * The detector reads chat and nothing else, which means it is downstream of
 * the thing it is trying to catch. `watch.mjs` waits `settleMs: 8000` for
 * exactly that reason -- the moment is over by the time chat finishes
 * reacting. Scoring the live runs put the cost at precision 0.342: chat spikes
 * for raids, donation trains, sub bombs and ad breaks, and from chat alone
 * those are indistinguishable from a good moment. One clip in the queue is
 * thirty seconds of "Commercial break in progress" that scored 82.
 *
 * Audio fixes both halves. It is the event rather than the reaction to it, so
 * it arrives first, and an ad break is obvious in the waveform in a way it
 * never is in chat.
 *
 * And it is already paid for. StreamBuffer records the live stream to
 * buffer/<channel> continuously so clips can be cut after the fact, audio
 * included, so this module reads bytes already on disk. Measured on a real
 * segment: 0.11s of CPU for 10s of audio, about 90x realtime. Watching two
 * channels costs about 2% of one core.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { ffmpegBin } from './ffmpeg.mjs';

export const AUDIO = {
  /**
   * Half a second. The chat model's shortest window is 4s, so 8 readings sit
   * behind every decision -- enough to tell a sustained shout from one
   * clipped consonant, without pretending to a resolution the 4s window
   * cannot use.
   */
  chunkSec: 0.5,
  sampleRate: 48000,
  /** Over baseline to count as loud, in dB. ~2x perceived loudness. */
  loudDb: 6,
  /** Under baseline to count as dead air, in dB. */
  quietDb: 12,
};

/**
 * The floor we record for digital silence.
 *
 * astats prints `-inf` for a silent chunk, and `Number('-inf')` is NaN, which
 * would propagate through every mean and median downstream and surface as a
 * feature that is quietly always NaN. Silence is not a missing measurement,
 * it is the loudest possible evidence of an ad break, so it gets a real number
 * at the bottom of the scale instead of being dropped.
 */
export const SILENCE_DB = -90;

const CHUNK = /^frame:\d+\s+pts:\S+\s+pts_time:([-\d.]+)/;
const LEVEL = /RMS_level=(-?[\d.]+|-?inf|nan)/i;

/**
 * Parse the astats/ametadata stream into a level series.
 *
 * ametadata prints the frame header and the value on separate lines, so the
 * two are paired by order: a header opens a chunk, the next level line fills
 * it. A header with no level (astats emits none for a frame it could not
 * measure) is dropped rather than carried forward, so a gap never borrows the
 * previous chunk's loudness.
 */
export function parseLevels(stdout = '') {
  const out = [];
  let t = null;
  for (const line of String(stdout).split('\n')) {
    const head = CHUNK.exec(line);
    if (head) { t = Number(head[1]); continue; }
    const lvl = LEVEL.exec(line);
    if (!lvl || t === null) continue;
    const raw = lvl[1].toLowerCase();
    const db = raw.includes('inf') ? SILENCE_DB
      : raw === 'nan' ? null
        : Number(lvl[1]);
    if (db !== null && Number.isFinite(db) && Number.isFinite(t)) {
      out.push({ t, db: Math.max(db, SILENCE_DB) });
    }
    t = null;
  }
  return out;
}

const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
export { median as _median };

/**
 * Measure loudness over a span of a media file.
 *
 * asetnsamples batches the audio into fixed chunks before astats sees it, so
 * there is exactly one reading per chunkSec with an honest pts. Without it
 * astats reports once per audio frame -- every 21ms for 48kHz AAC -- which is
 * 24x the data for no extra information at this window size.
 */
export async function measureLevels(path, {
  startSec, durationSec, chunkSec = AUDIO.chunkSec,
  sampleRate = AUDIO.sampleRate, runFn = promisify(execFile), bin = ffmpegBin(),
} = {}) {
  const n = Math.max(1, Math.round(chunkSec * sampleRate));
  const args = ['-hide_banner', '-loglevel', 'error'];
  // -ss before -i seeks by keyframe and is orders of magnitude faster; -t
  // after -i bounds the decoded span. Same ordering src/transcribe.mjs uses.
  if (Number.isFinite(startSec)) args.push('-ss', String(startSec));
  args.push('-i', path);
  if (Number.isFinite(durationSec)) args.push('-t', String(durationSec));
  args.push(
    '-map', '0:a:0',
    '-af', `asetnsamples=n=${n}:p=0,astats=metadata=1:reset=1,`
      + 'ametadata=print:key=lavfi.astats.Overall.RMS_level:file=-',
    '-f', 'null', '-',
  );
  try {
    const { stdout } = await runFn(bin, args, { maxBuffer: 8 << 20 });
    return parseLevels(stdout);
  } catch (e) {
    // No audio stream, an unreadable segment, a truncated write while ffmpeg
    // is still appending: all mean "cannot say", which a caller must be able
    // to tell apart from "measured, and it was silent".
    const err = new Error(`could not measure audio: ${String(e.message).slice(0, 120)}`);
    err.unmeasurable = true;
    throw err;
  }
}

/**
 * A channel's ordinary loudness, as a rolling median.
 *
 * Median rather than mean because the whole point is to notice outliers: one
 * ten-second scream would drag a mean up and make the next scream look
 * ordinary. The same reason the chat features compare against a per-channel
 * baseline at all -- a 200-viewer channel and a 40,000-viewer one share no
 * absolute scale, and neither do a whispering variety streamer and a
 * shouting one.
 */
export class LoudnessBaseline {
  constructor({ windowSec = 600, chunkSec = AUDIO.chunkSec } = {}) {
    this.capacity = Math.max(1, Math.round(windowSec / chunkSec));
    this.levels = [];
  }

  push(levels) {
    for (const l of levels) this.levels.push(l.db);
    if (this.levels.length > this.capacity) {
      this.levels = this.levels.slice(-this.capacity);
    }
    return this;
  }

  /**
   * Null until there is enough history to mean anything.
   *
   * A baseline from three readings is not a baseline, and a feature computed
   * against it would look confident while being noise. 30s is the shortest
   * span that holds a sentence and a pause.
   */
  get db() {
    if (this.levels.length < Math.round(30 / AUDIO.chunkSec)) return null;
    // Silence is real audio behaviour but it is not what "ordinarily loud"
    // means; a channel that was muted for five minutes would otherwise report
    // a baseline of -90 and then treat normal speech as a scream.
    const voiced = this.levels.filter((d) => d > SILENCE_DB);
    return median(voiced.length >= 10 ? voiced : this.levels);
  }

  get ready() { return this.db !== null; }
}

/**
 * Loudness features for one decision window.
 *
 * Everything is a dB DIFFERENCE, never a ratio. dB is already logarithmic, so
 * subtracting is dividing: `rmsDelta` of +6 means about twice as loud. Writing
 * this as `current / baseline` -- the shape the chat features use for their
 * `_r` ratios -- would be a ratio of two logarithms, which means nothing, and
 * would have looked plausible on every dashboard.
 */
export function loudnessFeatures(levels, baselineDb, {
  loudDb = AUDIO.loudDb, quietDb = AUDIO.quietDb,
} = {}) {
  const empty = {
    rmsDelta: 0, onset: 0, loudShare: 0, quietShare: 0, chunks: 0, measured: false,
  };
  if (!levels?.length || !Number.isFinite(baselineDb)) return empty;

  const dbs = levels.map((l) => l.db);
  const rmsDelta = median(dbs) - baselineDb;

  // The largest rise between consecutive readings: a door slam, a scream, a
  // goal. Rise only -- a fall is the end of something, not the start.
  let onset = 0;
  for (let i = 1; i < dbs.length; i++) onset = Math.max(onset, dbs[i] - dbs[i - 1]);

  const loudShare = dbs.filter((d) => d - baselineDb >= loudDb).length / dbs.length;
  const quietShare = dbs.filter((d) => d - baselineDb <= -quietDb).length / dbs.length;

  return { rmsDelta, onset, loudShare, quietShare, chunks: dbs.length, measured: true };
}

/**
 * The newest segment worth measuring, or null.
 *
 * Two rules, both learned from the buffer's own history:
 *
 * The last segment is skipped because ffmpeg is still appending to it. Reading
 * it gives a partial window whose loudness is whatever happened in the first
 * fraction of a second, which would enter the baseline as a real sample.
 *
 * And only the newest unmeasured one is taken, never a backlog. The baseline
 * wants to know what this channel sounds like lately; working through a queue
 * of old segments after a stall would spend CPU to make the baseline more
 * stale, not less. `afterMs` is a timestamp rather than a set of paths so it
 * prunes itself as the ring deletes files.
 */
export function pendingSegment(segments = [], afterMs = 0) {
  const complete = segments.slice(0, -1);
  for (let i = complete.length - 1; i >= 0; i--) {
    if (complete[i].startMs > afterMs) return complete[i];
  }
  return null;
}
