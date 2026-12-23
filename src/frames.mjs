import { spawn, execFileSync } from 'node:child_process';
import {
  closeSync, fstatSync, mkdirSync, openSync, readdirSync, readSync, rmSync,
  statfsSync,
} from 'node:fs';
import { join } from 'node:path';
import { ffmpegBin } from './ffmpeg.mjs';
import { restartDelayMs, looksLikeExpiredToken } from './buffer.mjs';

/**
 * LOW-RATE VIDEO CAPTURE, FOR TRAINING DATA.
 *
 * Measured result that makes this necessary: five experiments agreed that
 * chat-only detection is information-limited, not model-limited. More data,
 * a tree model, ten-minute context and on-channel adaptation are each worth
 * under +0.003 average precision. The only untried lever is a second
 * modality, and vision on the clip window is the candidate.
 *
 * That needs labelled video, and labelled video is PERISHABLE in a way chat
 * was not. The 118k labelled windows carry a channel and a timestamp, so they
 * can be mapped onto a VOD -- but Twitch deletes past broadcasts after 7 days,
 * 14 for affiliates and partners. 121 of the 125 VODs this dataset references
 * are from November. That footage is gone or going, and no amount of work
 * later recovers it. Chat was recoverable only because something was running.
 *
 * So this is the same bet as the chat recorder, one modality over: record now,
 * decide what to do with it later.
 *
 * WHY STILLS AND NOT VIDEO. Twitch source is ~6 Mbps, so 25 channels of
 * continuous video is ~67 GB an hour. One 360p frame every five seconds is
 * ~12 KB, which is ~9 MB per channel-hour: about three orders of magnitude
 * less. A vision model reads frames anyway, so the full-rate video would be
 * decoded and thrown away.
 *
 * WHY THE LOWEST RENDITION. Sampling one frame in 300 from a 1080p60 source
 * means decoding 1080p60 to discard 299 frames out of every 300. Asking
 * yt-dlp for a low rendition moves that cost off this machine. It is also
 * why this can run beside the chat recorder on one laptop at all.
 *
 * WHY WALL-CLOCK FILENAMES. Dataset rows carry `ch` and `t` and nothing else.
 * Naming each frame by the second it was captured makes "which frames cover
 * this window?" arithmetic rather than bookkeeping -- the same reason
 * StreamBuffer names its segments that way. Both use ffmpeg's strftime, which
 * formats in local time, so the parser below reads them back in local time too.
 *
 * AND WHAT THAT NAME IS NOT. It is the moment the frame was WRITTEN, not the
 * moment it was broadcast. A live HLS reader starts a few segments behind the
 * live edge, so every frame is named some seconds after the thing in it
 * happened, and that offset varies with the stream. The first capture run bore
 * this out: frames arrived 4, 7, 4, 6, 4, 7 seconds apart under a filter
 * asking for one every 5, because the names follow segment delivery rather
 * than stream time.
 *
 * That offset has to be measured before frames are matched to chat, exactly
 * as reactionLagMs had to be measured for chat against moments. Matching them
 * as if both clocks agreed would misalign every row in the same direction,
 * which is the kind of error a model will happily fit and no metric will
 * report. tools/measure-lag.mjs is the existing instrument for this shape of
 * question. Until then these frames are a capture, not a training set.
 */
export const FRAMES = {
  everySec: 5,
  height: 360,
  /** mjpeg quality: 2 is best, 31 is worst. 6 is visibly fine at 360p. */
  quality: 6,
  /**
   * Seven days.
   *
   * Not shorter: clip labels do not exist at capture time. harvest-clips reads
   * the Twitch API the next day, and a vod_offset can take longer still to
   * appear, so frames have to outlive the labels that give them a y value.
   * Not longer by default: nothing has yet shown the frames are worth keeping,
   * and a week is enough to run the measurement that decides.
   */
  retainDays: 7,
  /**
   * Stop capturing when the disk gets this empty, in bytes.
   *
   * buffer.mjs caps bytes per channel, and notes that N channels then need N
   * times the cap -- which means the real limit is a number nobody wrote down.
   * Free disk is the resource that actually runs out, so this guards that
   * directly and does not multiply by the number of channels.
   */
  diskFloorBytes: 20e9,
  /**
   * No new frame for this long means something is wrong, even if ffmpeg is
   * still alive.
   *
   * The 2026-11-29 chat outage was sockets that stayed open and delivered
   * nothing for seven hours. A stalled HLS read has the same shape: the
   * process lives, the output stops, and nothing says so. A healthy sampler
   * writes every `everySec`, so silence many times longer than that is a
   * fault, not a quiet moment.
   */
  staleSec: 60,
  /** Prefer a small rendition; fall back to whatever exists. */
  format: 'worst[height>=360]/worst',
};

/**
 * Is this yt-dlp failure an ended broadcast, or something actually wrong?
 *
 * The distinction is the whole point. An offline channel is the ordinary case
 * and should be quiet; a broken yt-dlp, an auth problem or a network fault
 * looks identical from the outside and must not be filed under "stream
 * ended", or the capture sits idle for a week and the log says the reason was
 * normal. yt-dlp is explicit about this one: "The channel is not currently
 * live".
 */
export function looksOffline(stderr = '') {
  return /not currently live|channel is offline|no video formats/i.test(stderr);
}

/**
 * Resolve a low-quality live HLS rendition.
 *
 * Throws an Error carrying `.offline` and yt-dlp's own reason. execFileSync's
 * message is the entire command line, so the reason -- the only part worth
 * reading -- sits past the end of any sane truncation; the first version of
 * this logged "not live (Command failed: yt-dlp -g --no-warnings ..." and cut
 * off before saying why.
 */
export function resolveManifest(channel, { format = FRAMES.format } = {}) {
  let out;
  try {
    out = execFileSync('yt-dlp', [
      '-g', '--no-warnings', '--no-playlist', '-f', format,
      `https://www.twitch.tv/${channel}`,
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 45000 });
  } catch (e) {
    const stderr = String(e.stderr ?? '');
    // yt-dlp prefixes its own extractor and channel name, which the caller is
    // about to print the channel for anyway: "ohnepixel: [twitch:stream]
    // ohnepixel: The channel is not currently live" reads worse than it needs to.
    const why = (stderr.trim().split('\n').filter(Boolean).at(-1) ?? e.message)
      .replace(/^ERROR:\s*/, '')
      .replace(new RegExp(`^\\[[^\\]]+\\]\\s*${channel}:\\s*`, 'i'), '');
    const err = new Error(`${channel}: ${why.slice(0, 160)}`);
    err.offline = looksOffline(stderr);
    throw err;
  }
  const urls = out.trim().split('\n').filter(Boolean);
  if (!urls.length) {
    const err = new Error(`${channel}: yt-dlp returned no URL`);
    err.offline = true;
    throw err;
  }
  // One -f selector can still yield video and audio URLs; the first is video.
  return urls[0];
}

/** `20261204` -> local midnight, as ms. */
export function parseDayDir(name) {
  const m = /^(\d{4})(\d{2})(\d{2})$/.exec(name);
  if (!m) return null;
  const [, Y, M, D] = m.map(Number);
  return new Date(Y, M - 1, D).getTime();
}

/** `f_143022.jpg` in day `20261204` -> that second, as ms. */
export function parseFrameTime(day, file) {
  const d = /^(\d{4})(\d{2})(\d{2})$/.exec(day);
  const m = /^f_(\d{2})(\d{2})(\d{2})\.jpg$/.exec(file);
  if (!d || !m) return null;
  const [, Y, M, D] = d.map(Number);
  const [, h, mi, s] = m.map(Number);
  // Built from wall-clock fields, NOT as local midnight + elapsed seconds. The
  // filename is the wall clock the sampler read, and on a DST day that clock
  // and "seconds since midnight" disagree by an hour for every frame after the
  // transition: the sum put them 3,600,000 ms off in both directions, which
  // framesFor, prune-frames and measure-lag would all have inherited as a
  // constant offset -- the kind a model fits and no metric flags. (On the
  // repeated hour of a fall-back day the name is ambiguous; Date takes the
  // first, and nothing in the filename can say better.)
  return new Date(Y, M - 1, D, h, mi, s).getTime();
}

export const dayDirName = (ms) => {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`;
};

/**
 * The frames that show a labelled instant, as `[{ t, path }]` oldest first.
 *
 * Dataset rows carry `ch` and `t` (ms, UTC); frames are named by LOCAL
 * wall-clock second inside a local-date directory. Joining them naively
 * compares two different clocks, so the conversion lives here once, via the
 * same parsers the sampler writes with, rather than in each consumer.
 *
 * `lagMs` is the capture lag: a filename is when a frame was WRITTEN, and a
 * live HLS reader sits several segments behind the broadcast, so the frame
 * showing instant `t` is stamped at roughly `t + lagMs`. It defaults to 0
 * because it has NOT been measured (BACKLOG: measure-lag). It is a parameter
 * so that a constant offset cannot hide in this function: a wrong value
 * misaligns every row the same way, which a model fits and no metric flags.
 *
 * Reads only the one or two day directories the window touches, never the
 * whole tree, so it is cheap enough to call per dataset row.
 */
export function framesFor(channel, t, {
  dir = 'data/frames', beforeMs = 10_000, afterMs = 0, lagMs = 0,
  readdirFn = readdirSync,
} = {}) {
  const lo = t + lagMs - beforeMs;
  const hi = t + lagMs + afterMs;
  const out = [];
  // Day directories are local-date named, so a window that crosses local
  // midnight spans two of them. Step by 12h so DST days cannot skip one.
  const days = new Set();
  for (let ms = lo; ms < hi + 43_200_000; ms += 43_200_000) days.add(dayDirName(Math.min(ms, hi)));
  for (const day of [...days].sort()) {
    let files;
    try { files = readdirFn(join(dir, channel, day)); } catch { continue; }
    for (const f of files) {
      const ft = parseFrameTime(day, f);
      if (ft !== null && ft >= lo && ft <= hi) out.push({ t: ft, path: join(dir, channel, day, f) });
    }
  }
  return out.sort((a, b) => a.t - b.t);
}

/**
 * Build the ffmpeg argv.
 *
 * Exported so a test can assert the sampling rate and scale without running
 * ffmpeg: this argv IS the capture format, and getting `fps` or `-q:v` wrong
 * would not fail, it would quietly record the wrong dataset for a week.
 */
export function sampleArgs({ manifest, dir, everySec = FRAMES.everySec,
  height = FRAMES.height, quality = FRAMES.quality } = {}) {
  return [
    '-hide_banner', '-loglevel', 'error',
    '-i', manifest,
    '-an', '-sn', '-dn',
    '-vf', `fps=1/${everySec},scale=-2:${height}`,
    '-q:v', String(quality),
    '-f', 'image2', '-strftime', '1',
    join(dir, '%Y%m%d', 'f_%H%M%S.jpg'),
  ];
}

/**
 * One channel's frame sampler.
 *
 * Supervision mirrors StreamBuffer -- an expiring signed manifest URL is the
 * same problem here -- and reuses its backoff and token heuristics rather than
 * restating them. It deliberately does NOT extend StreamBuffer: that class is
 * in the live clipping path, which works, and a shared base class would put
 * new code inside it.
 */
export class FrameSampler {
  constructor(channel, {
    dir, everySec = FRAMES.everySec, height = FRAMES.height,
    quality = FRAMES.quality, retainDays = FRAMES.retainDays,
    diskFloorBytes = FRAMES.diskFloorBytes, staleSec = FRAMES.staleSec,
    format = FRAMES.format,
    // Seams for tests: both shell out to real binaries by default.
    resolve: resolveFn, spawnFn = spawn, maxRestarts = 5, healthyRunMs = 60_000,
    now = () => Date.now(),
  } = {}) {
    this.channel = channel;
    this.dir = dir || `data/frames/${channel}`;
    this.everySec = everySec;
    this.height = height;
    this.quality = quality;
    this.retainDays = retainDays;
    this.diskFloorBytes = diskFloorBytes;
    this.staleSec = staleSec;
    this.format = format;
    this.resolveFn = resolveFn;
    this.spawnFn = spawnFn;
    this.maxRestarts = maxRestarts;
    this.healthyRunMs = healthyRunMs;
    this.now = now;

    this.proc = null;
    this.manifest = null;
    this.restarts = 0;
    this.stopped = false;
    this.exited = null;
    this.paused = null;
    this.stats = { recentFrames: 0, lastFrameAt: null, restarts: 0, stalls: 0 };
  }

  resolveManifest() {
    this.manifest = this.resolveFn
      ? this.resolveFn(this.channel)
      : resolveManifest(this.channel, { format: this.format });
    return this.manifest;
  }

  start() {
    mkdirSync(this.dir, { recursive: true });
    this.#ensureDayDirs();
    if (!this.manifest) this.resolveManifest();
    this.stopped = false;
    this.#launch();
    this.tickTimer = setInterval(() => this.tick(), 30_000);
    this.tickTimer.unref?.();
    return this;
  }

  /**
   * ffmpeg's image2 muxer does not create directories, and the segment muxer's
   * -strftime_mkdir has no equivalent here. So the day directory has to exist
   * before the first frame of that day, including the one a run started before
   * midnight will need. Cheap enough to redo on every tick.
   */
  #ensureDayDirs() {
    const t = this.now();
    for (const ms of [t, t + 86_400_000]) {
      mkdirSync(join(this.dir, dayDirName(ms)), { recursive: true });
    }
  }

  #launch() {
    const launchedAt = this.now();
    const args = sampleArgs({
      manifest: this.manifest, dir: this.dir, everySec: this.everySec,
      height: this.height, quality: this.quality,
    });
    this.proc = this.spawnFn(ffmpegBin(), args);
    this.exited = null;
    this.launchedAt = launchedAt;

    let tail = '';
    this.proc.stderr?.on('data', (d) => { tail = (tail + d).slice(-500); });
    this.proc.on('error', (e) => { this.exited = { code: null, error: e.message, stderr: tail }; });
    this.proc.on('close', (code, signal) => {
      if (signal === 'SIGINT' || this.stopped) return;
      this.exited = { code, signal, stderr: tail.trim().slice(-200), at: this.now() };
      this.#recover(launchedAt);
    });
  }

  #recover(launchedAt) {
    if (this.now() - launchedAt >= this.healthyRunMs) this.restarts = 0;
    const info = this.exited;
    if (this.restarts >= this.maxRestarts) {
      this.onExit?.({ ...info, gaveUp: 'too many restarts' });
      return;
    }
    const delay = restartDelayMs(this.restarts++);
    this.restartTimer = setTimeout(() => {
      if (this.stopped) return;
      try {
        this.resolveManifest();
      } catch (e) {
        // An ended broadcast is the ordinary case and the fleet will pick the
        // channel up again when it next goes live. Anything else is a fault
        // and has to say so: filing a broken resolver under "stream ended"
        // would leave the capture idle with a reassuring log.
        this.onExit?.({
          ...info,
          offline: e.offline === true,
          gaveUp: `could not re-resolve: ${String(e.message).slice(0, 140)}`,
        });
        return;
      }
      this.exited = null;
      this.stats.restarts++;
      this.#launch();
      this.onRestart?.({ attempt: this.restarts, expired: looksLikeExpiredToken(info.stderr ?? ''), stderr: info.stderr });
    }, delay);
    this.restartTimer.unref?.();
  }

  /**
   * Newest frame on disk and how many are in the two newest day directories.
   *
   * Names only, no stat per file: a day holds ~8,600 frames per channel, and
   * a heartbeat that stat()s all of them across every channel every minute
   * would cost more than the capture does. Byte totals are therefore left to
   * free-disk, which is the number that decides whether this is sustainable.
   */
  scanRecent() {
    let newest = null;
    let count = 0;
    for (const day of this.days().slice(-2)) {
      let files;
      try { files = readdirSync(join(this.dir, day)); } catch { continue; }
      for (const f of files) {
        const t = parseFrameTime(day, f);
        if (t === null) continue;
        count++;
        if (newest === null || t > newest) newest = t;
      }
    }
    return { newest, count };
  }

  /** Newest frame on disk, as ms, or null. */
  newestFrameAt() { return this.scanRecent().newest; }

  days() {
    let entries;
    try { entries = readdirSync(this.dir); } catch { return []; }
    return entries.filter(d => parseDayDir(d) !== null).sort();
  }

  /**
   * Delete whole day directories past the retention window, oldest first,
   * and keep deleting while the disk is below its floor.
   *
   * Day granularity is deliberate: the alternative is stat()ing every file in
   * a tree that holds ~8,600 frames per channel-day, every tick, for 25
   * channels. Removing a directory is one call and the loss of resolution
   * costs nothing, because nothing here cares about a particular second.
   */
  prune() {
    const removed = [];
    const cutoff = this.now() - this.retainDays * 86_400_000;
    const today = dayDirName(this.now());
    const days = this.days();

    const drop = (day) => {
      // Never the current day: ffmpeg is writing into it.
      if (day === today) return false;
      try { rmSync(join(this.dir, day), { recursive: true, force: true }); removed.push(day); return true; }
      catch { return false; }
    };

    for (const day of days) {
      const start = parseDayDir(day);
      if (start !== null && start < cutoff) drop(day);
    }

    let left = this.days();
    while (this.freeBytes() < this.diskFloorBytes && left.length > 1) {
      if (!drop(left[0])) break;
      left = this.days();
    }
    return removed;
  }

  freeBytes() {
    try { const s = statfsSync(this.dir); return s.bsize * s.bavail; }
    catch { return Infinity; }
  }

  /**
   * Periodic upkeep: make tomorrow's directory, prune, and notice a stall.
   *
   * The stall check is the part that matters. ffmpeg exiting is handled by the
   * close handler; ffmpeg sitting there producing nothing is not, and that is
   * the failure that cost seven hours of chat once already. If the newest frame
   * on disk is older than `staleSec`, the process is killed so the ordinary
   * recovery path re-resolves the manifest and starts again.
   */
  tick() {
    if (this.stopped) return;
    this.#ensureDayDirs();
    this.prune();

    const { newest, count } = this.scanRecent();
    if (newest !== null) this.stats.lastFrameAt = newest;
    this.stats.recentFrames = count;

    if (!this.proc || this.exited) return;
    // Give a fresh launch time to produce its first frame before judging it.
    if (this.now() - this.launchedAt < this.staleSec * 1000) return;
    const since = this.now() - (newest ?? this.launchedAt);
    if (since > this.staleSec * 1000) {
      this.stats.stalls++;
      this.onStall?.({ sinceMs: since });
      this.proc.kill('SIGKILL');   // the close handler re-resolves and relaunches
    }
  }

  healthy() { return Boolean(this.proc) && !this.exited; }

  stop() {
    this.stopped = true;
    clearTimeout(this.restartTimer);
    clearInterval(this.tickTimer);
    this.proc?.kill('SIGINT');
    return this.stats;
  }
}

/**
 * Is the chat recorder still receiving messages for this channel?
 *
 * This exists because yt-dlp's offline verdict cannot be trusted. It reports a
 * throttled, timed-out or otherwise failed metadata request with the same
 * sentence as a channel that genuinely is not streaming -- "The channel is not
 * currently live" -- so `looksOffline` matching that wording is right about the
 * words and can still be wrong about the fact. Measured on 2026-12-06: five of
 * the six live channels the fleet had just filed as offline resolved on the
 * next attempt.
 *
 * The chat recorder already knows the answer. It writes one JSONL file per
 * channel-hour, so a fresh mtime on the current or previous hour's file is
 * evidence the stream is up that costs two stat() calls and no network.
 *
 * Returns true (chat is flowing), false (a file exists but has gone quiet) or
 * null (nothing recorded for this channel, so no opinion). Null matters: a
 * channel the recorder is not watching must not be read as offline.
 */
/** The recorder names its files in UTC; frame directories are local. */
function hourFile(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`
    + `-${pad(d.getUTCHours())}.jsonl`;
}

/**
 * The last `bytes` of a file, or null if it is not there. A tail that begins
 * mid-file begins mid-line, and nothing here trims that fragment: the caller
 * parses each line as JSON and a fragment does not parse, which is a stricter
 * check than dropping the first line would be -- and does not throw away a
 * whole line when the read happens to land on a boundary.
 */
function readTail(path, bytes) {
  let fd;
  try { fd = openSync(path, 'r'); } catch { return null; }
  try {
    const { size } = fstatSync(fd);
    const from = Math.max(0, size - bytes);
    const buf = Buffer.alloc(size - from);
    if (buf.length > 0) readSync(fd, buf, 0, buf.length, from);
    return buf.toString('utf8');
  } finally { closeSync(fd); }
}

/**
 * Is this channel's chat busy enough to mean the stream is up?
 *
 * The chat recorder is the cheapest liveness oracle on hand: it is already
 * running, it writes one file per channel-hour, and reading its tail costs no
 * network at all. That matters because yt-dlp cannot be trusted on this
 * question -- it reports a throttled or timed-out metadata request with the
 * same sentence as a genuinely dark channel, and 5 of 6 live channels the
 * fleet had just filed as offline resolved on a direct retry.
 *
 * WHY A RATE AND NOT A FRESH FILE. The first version of this asked only
 * whether the recorder had written in the last three minutes, and that was
 * wrong in a way the first day measured. A Twitch chat room stays open after
 * the broadcast ends, and an active community keeps talking in it, so one
 * message every forty seconds read as "live" and pinned four dark channels in
 * a retry loop -- 55 wasted probes. The separation in the real data is not
 * subtle: the one channel actually streaming ran 187 messages a minute while
 * the four stragglers ran 0.2 to 1.4. A rate tells those apart; a file mtime
 * cannot.
 *
 * Three answers, and the third is the point: `null` means the recorder has
 * nothing for this channel and this oracle has no opinion. A channel it is not
 * watching must never read as offline.
 */
export function chatLiveness(chatDir, {
  windowMs = 300_000, minPerMin = 10, tailBytes = 262_144,
  now = () => Date.now(), readTailFn = readTail,
} = {}) {
  return (channel) => {
    const t = now();
    let messages = 0;
    let recorded = false;
    // Both hours, always: a minute past the hour the current file holds a
    // minute of chat, and the window reaches back into the one before it.
    for (const ms of [t, t - 3_600_000]) {
      const tail = readTailFn(join(chatDir, channel, hourFile(ms)), tailBytes);
      if (tail === null) continue;
      recorded = true;
      for (const line of tail.split('\n')) {
        // A fast path, not a correctness guard: the parse below rejects an
        // empty line anyway, and every read ends on one.
        if (line === '') continue;
        let ts;
        try { ts = JSON.parse(line).t; } catch { continue; }
        if (ts > t - windowMs && ts <= t) messages++;
      }
    }
    if (!recorded) return null;
    // A channel busy enough to fill `tailBytes` saturates this count, so the
    // tail has to be big enough that a saturated read still clears the bar --
    // otherwise truncation turns a flood into a "quiet" verdict. The margin is
    // wide: a recorded message is around 85 bytes, so 256 KiB holds some 3,000
    // of them against a threshold of 50, and the busiest channel measured
    // (187/min) fills under a third of it.
    return messages >= minPerMin * (windowMs / 60_000);
  };
}

/**
 * Keep up to `maxConcurrent` channels sampling, picking up streams as they go
 * live and letting go of them when they end.
 *
 * WHY A CAP. The chat recorder is the one process that must not be disturbed:
 * everything downstream can be rebuilt from what it writes, and nothing can
 * recover an hour it was not running for. Twenty-five ffmpeg decodes beside it
 * on one laptop is a real risk to that, and a frame dataset is worth nothing if
 * it costs chat hours to collect. So this samples a subset, and the subset is
 * small enough to leave the machine idle-ish.
 *
 * Channels are asked in order of who has waited longest, with channels.json
 * order breaking ties. `priority` (channel -> clips/hour) replaces list order as
 * the tie-break, so the slots go where people actually press clip.
 */
export class FrameFleet {
  constructor(channels, {
    maxConcurrent = 8, pollMs = 300_000, staggerMs = 3_000,
    offlineBackoffMax = 3_600_000, contestedCooldownMs = 60_000,
    maxContests = 3,
    priority = new Map(),
    isLive = () => null,
    dir = 'data/frames', now = () => Date.now(), ...samplerOpts
  } = {}) {
    this.channels = [...channels];
    this.maxConcurrent = maxConcurrent;
    this.pollMs = pollMs;
    this.staggerMs = staggerMs;
    this.offlineBackoffMax = offlineBackoffMax;
    this.contestedCooldownMs = contestedCooldownMs;
    this.maxContests = maxContests;
    this.isLive = isLive;
    this.priority = priority;
    this.dir = dir;
    this.now = now;
    this.samplerOpts = samplerOpts;
    this.active = new Map();
    /** Channels that resolved as offline, and when to try them again. */
    this.cooldown = new Map();
    /** Consecutive offline verdicts per channel, which lengthen the wait. */
    this.misses = new Map();
    /** When each channel was last asked, so the asking can be made fair. */
    this.probedAt = new Map();
    /** Consecutive times chat has contradicted yt-dlp, which is capped. */
    this.contests = new Map();
    this.stopped = false;
  }

  /** A broken oracle must not be able to stop the fleet sampling. */
  #live(channel) {
    try { return this.isLive(channel); } catch { return null; }
  }

  /**
   * Does chat say this channel is live, and has it earned the benefit of the
   * doubt? Chat overriding yt-dlp is a bet that yt-dlp is throttled, and the
   * cap is what settles a bet that keeps losing: after `maxContests` straight
   * disagreements the oracle is the one that is probably wrong, and the
   * channel backs off like any other quiet one. Without this the fleet trusts
   * a threshold to be right, and this way it does not have to be.
   *
   * Chat falling quiet clears the count, so a channel really coming back gets
   * the override again without waiting on a restart.
   */
  #trusted(channel) {
    if (this.#live(channel) !== true) { this.contests.delete(channel); return false; }
    return (this.contests.get(channel) ?? 0) < this.maxContests;
  }

  /**
   * How long to leave a channel alone after a failed resolve.
   *
   * Three outcomes, because they are three different things. A channel whose
   * chat is still flowing is *contested*, not offline, and gets a short retry.
   * A resolve that failed for a reason we recognise as a fault keeps the old
   * flat wait, since retrying fast will not fix a broken yt-dlp. A channel
   * that keeps saying offline is probably telling the truth, so it doubles its
   * wait up to `offlineBackoffMax`.
   *
   * The backoff is the fix for a measured bug, not tidiness. With a flat
   * five-minute cooldown, the offline channels at the head of channels.json
   * were re-probed every poll and consumed every free slot, so positions 17-25
   * were never attempted once in 35 hours of running -- three of them live at
   * the time. Spending a probe on a channel that has been dark for ten hours
   * is how the tail of the list starves.
   */
  #penalise(channel, { offline, trusted }) {
    if (trusted) {
      this.contests.set(channel, (this.contests.get(channel) ?? 0) + 1);
      this.cooldown.set(channel, this.now() + this.contestedCooldownMs);
      return 'contested';
    }
    if (!offline) {
      this.misses.delete(channel);
      this.cooldown.set(channel, this.now() + this.pollMs);
      return 'fault';
    }
    const n = (this.misses.get(channel) ?? 0) + 1;
    this.misses.set(channel, n);
    const wait = Math.min(this.pollMs * 2 ** (n - 1), this.offlineBackoffMax);
    this.cooldown.set(channel, this.now() + wait);
    return 'offline';
  }

  #make(channel) {
    const s = new FrameSampler(channel, {
      dir: join(this.dir, channel), now: this.now, ...this.samplerOpts,
    });
    s.onExit = (info) => {
      this.active.delete(channel);
      // An ended broadcast is the common case and is not worth an alarm. But
      // the sampler reaches here whenever its re-resolve failed, and after a
      // laptop sleep that failure is routine and transient: the observed
      // sequence was stall -> restart -> stall -> restart -> "stream ended"
      // for a channel that was still streaming. Chat decides which it was.
      const kind = this.#penalise(channel, {
        offline: info.offline === true, trusted: this.#trusted(channel),
      });
      this.onChannelEnd?.({ channel, ...info, contested: kind === 'contested' });
    };
    s.onRestart = (info) => this.onRestart?.({ channel, ...info });
    s.onStall = (info) => this.onStall?.({ channel, ...info });
    return s;
  }

  /**
   * Try to fill empty slots. Returns the channels started.
   *
   * Resolving a manifest shells out to yt-dlp and takes seconds, so a poll
   * that filled eight slots at once would block for most of a minute. Each
   * start is therefore scheduled `staggerMs` apart, which also keeps the
   * network from being hit by eight resolutions at the same instant.
   */
  poll() {
    if (this.stopped) return [];
    const started = [];
    let slot = 0;

    const eligible = [];
    for (const channel of this.channels) {
      if (this.active.has(channel)) continue;
      const until = this.cooldown.get(channel);
      if (until !== undefined && this.now() < until) {
        // A long backoff is a bet that the channel is dark. Chat settles it:
        // if the recorder is still receiving messages, probe now whatever the
        // bet said, which is what keeps a channel going live from waiting out
        // an hour of someone else's backoff.
        if (!this.#trusted(channel)) continue;
        this.cooldown.delete(channel);
        this.misses.delete(channel);
      }
      eligible.push(channel);
    }
    // Longest-unasked first, list order breaking ties because sort is stable.
    //
    // Backing the cooldown off was not enough on its own, and the 15 minutes
    // after it shipped measured that: 13 of 25 channels probed, and positions
    // 17-25 still untouched. Doubling only shrinks the dark head's share of
    // the budget asymptotically -- every time its cooldown expires it takes
    // the whole poll again, because the poll interval and the first backoff
    // are the same number. Ordering by who has waited longest bounds it
    // instead: every channel is asked within ceil(n / budget) polls.
    //
    // This does cost something real. channels.json order no longer decides who
    // gets a slot when slots are scarce, only who wins a tie. Probing and
    // holding a slot are different resources and only one of them is scarce:
    // in practice two to four of eight slots are filled, so fairness in asking
    // is worth more than priority in granting.
    //
    // Demand therefore breaks ties only, and that is deliberate rather than
    // timid: a strict demand order would let the top channels win every poll
    // and bring back the starvation above. Ties are exactly the first poll
    // (nothing probed yet, so -Infinity for all), which is the poll that picks
    // which `maxConcurrent` of the list hold slots for hours; an active
    // channel keeps its slot until it ends. Unmeasured channels rank 0, and
    // list order still settles equal demand because sort is stable.
    const asked = (c) => this.probedAt.get(c) ?? -Infinity;
    const want = (c) => this.priority.get(c) ?? 0;
    eligible.sort((a, b) => {
      // -Infinity - -Infinity is NaN, which sort treats as equal by accident
      if (asked(a) !== asked(b)) return asked(a) < asked(b) ? -1 : 1;
      return want(b) - want(a);
    });

    for (const channel of eligible) {
      if (this.active.size + started.length >= this.maxConcurrent) break;
      started.push(channel);
      // Recorded now, not when the resolve returns: a slow yt-dlp must not be
      // able to put the same channel at the front of the next poll as well.
      this.probedAt.set(channel, this.now());
      const delay = slot++ * this.staggerMs;
      const t = setTimeout(() => {
        if (this.stopped || this.active.has(channel)) return;
        const s = this.#make(channel);
        try {
          s.start();
          this.active.set(channel, s);
          this.misses.delete(channel);
          this.contests.delete(channel);
          this.onChannelStart?.({ channel });
        } catch (e) {
          // Three outcomes, reported down three channels. A quiet channel, a
          // channel yt-dlp refused while its chat is still flowing, and capture
          // that cannot work. Reporting them down one is how a fault hides.
          const kind = this.#penalise(channel, {
            offline: e.offline === true, trusted: this.#trusted(channel),
          });
          const reason = String(e.message).slice(0, 160);
          const until = this.cooldown.get(channel);
          if (kind === 'contested') this.onChannelContested?.({
            channel, reason, until,
            attempt: this.contests.get(channel), of: this.maxContests,
          });
          else if (kind === 'offline') this.onChannelSkip?.({ channel, reason, until });
          else this.onChannelFault?.({ channel, reason });
        }
      }, delay);
      t.unref?.();
      this.timers = (this.timers ?? []).concat(t);
    }
    return started;
  }

  start() {
    this.stopped = false;
    this.poll();
    this.pollTimer = setInterval(() => this.poll(), this.pollMs);
    this.pollTimer.unref?.();
    return this;
  }

  totals() {
    let frames = 0, stalls = 0, restarts = 0;
    let newest = null;
    for (const s of this.active.values()) {
      frames += s.stats.recentFrames;
      stalls += s.stats.stalls;
      restarts += s.stats.restarts;
      if (s.stats.lastFrameAt && (newest === null || s.stats.lastFrameAt > newest)) {
        newest = s.stats.lastFrameAt;
      }
    }
    return { active: this.active.size, frames, stalls, restarts, newestFrameAt: newest };
  }

  stop() {
    this.stopped = true;
    clearInterval(this.pollTimer);
    for (const t of this.timers ?? []) clearTimeout(t);
    for (const s of this.active.values()) s.stop();
    const n = this.active.size;
    this.active.clear();
    return { stopped: n };
  }
}
