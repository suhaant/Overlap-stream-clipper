import { loadEnv } from './src/env.mjs';
loadEnv();
import { appendFileSync, mkdirSync } from 'node:fs';
import { TwitchChat } from './src/chat.mjs';
import { SpikeDetector } from './src/detector.mjs';
import { classify, score } from './src/classify.mjs';
import { chatHighlights, hookFor } from './src/caption.mjs';
import { StreamBuffer } from './src/buffer.mjs';
import { renderClip } from './src/render.mjs';
import { captionable, cuesFrom, titleFrom, transcribe } from './src/transcribe.mjs';
import {
  LoudnessBaseline, loudnessFeatures, measureLevels, pendingSegment,
} from './src/audio.mjs';
import { measureMotion, vetoVerdict } from './src/veto.mjs';
import { OnlineDetector, toCandidate, calibrationFor } from './src/online.mjs';
import { loadModel, scorerFor, modelId } from './src/score.mjs';
import { ClipDeduper } from './src/dedupe.mjs';
import { ScoreTrace } from './src/scoretrace.mjs';
import { enqueue } from './src/queue.mjs';
import { loadChannelConfig, layoutFor, maxBytesFor, diskBudget } from './src/channelconfig.mjs';
import { buildRow } from './src/windowrow.mjs';
import { measureSupply, targetFor } from './src/supply.mjs';
import {
  resolveChannels, getClips, getVideos, getStreamsByLogin,
} from './src/twitch-endpoints.mjs';
import { writeFileSync } from 'node:fs';

/**
 * End to end: watch live chat, detect the moment, cut it out of the rolling
 * buffer, reframe it 9:16, burn the chat reaction in, write an mp4.
 *
 *   node watch.mjs stableronaldo,lacy 420
 */
const argv = process.argv.slice(2).filter(a => a !== '--model');
const channels = (argv[0] || 'stableronaldo').split(',');
const runFor = Number(argv[1] || 420);

/**
 * --model swaps the hand-written spike detector for the trained one.
 *
 * Both stay runnable because the benchmark cannot separate them: the heuristic
 * scores 0.130 and the model 0.141, with intervals that overlap almost
 * entirely. Picking a winner on that gap would be reading noise. What the two
 * paths disagree about -- which moments each fires on -- is more informative
 * than the gap, and needs both to exist to be looked at.
 */
const USE_MODEL = process.argv.includes('--model');

let scoreRow = null, fireThreshold = null, autoCalibrate = null, MODEL_ID = null;
if (USE_MODEL) {
  let model;
  try {
    model = loadModel();
  } catch (e) {
    console.error(`${e.message}`);
    process.exit(1);
  }
  scoreRow = scorerFor(model);
  MODEL_ID = modelId(model);
  fireThreshold = model.online?.threshold;
  autoCalibrate = calibrationFor(model.online?.autoCalibrate);
  if (!Number.isFinite(fireThreshold)) {
    console.error('model has no calibrated firing threshold. Retrain: npm run train');
    process.exit(1);
  }
  console.log(`using the trained model: ${model.featureSet}, ${model.keys.length} features, ` +
    `fire above ${fireThreshold.toFixed(4)} (${model.online.measuredFiresPerHour}/hour when measured)`);
}

/**
 * The rate each channel is calibrated to, measured rather than typed in.
 *
 * The self-calibrator holds a fire rate steady; until now that rate was 6/hour
 * for every channel, which is the offline benchmark's budget and not a property
 * of any channel. src/supply.mjs reads it off the clip button over the
 * channel's recent broadcasts instead.
 *
 * Measured before the run, not during it, and only ever as one scalar, so
 * nothing about tonight's moments reaches the detector -- see src/supply.mjs
 * on what this does and does not leak.
 *
 * A failure here is not fatal. The API can be down, the VODs can have expired,
 * the channel can be new; the run still happens at the typed-in fallback, and
 * says so, because a run that does not start measures nothing.
 */
const targets = new Map();
if (USE_MODEL && autoCalibrate) {
  console.log('');
  for (const ch of channels) {
    let t;
    try {
      const r = await measureSupply(ch, { resolveChannels, getClips, getVideos });
      // The model's own typed-in rate is the fallback, not src/supply.mjs's,
      // so a measurement failure reproduces exactly the old behaviour.
      t = targetFor(r.supply, { fallbackPerHour: autoCalibrate.firesPerHour });
      if (r.error) t = { ...t, reason: r.error };
    } catch (e) {
      t = { firesPerHour: autoCalibrate.firesPerHour, measured: null,
            reason: `could not measure (${e.message.slice(0, 60)})` };
    }
    targets.set(ch, t);
    console.log(`[${ch}] calibrating to ${t.firesPerHour}/hour — ${t.reason}` +
      (t.measured === null ? ' (fallback)' : ''));
  }
  console.log(`\nthat takes ${autoCalibrate.minSpanMs / 60_000} minutes of this channel's own ` +
    `scores to engage; until then the threshold above is the cold start`);
  console.log(`solved against ${autoCalibrate.windowMs / 3_600_000}h of history, so a quiet hour ` +
    `fires less than a busy one rather than the same\n`);
}

/** The moment is in the past by the time chat finishes reacting; let the buffer catch up. */
const SETTLE_MS = 15000;
const RAID_QUIET_MS = 90_000;

/**
 * The game a channel is streaming, for the headline. Lives in src/caption.mjs
 * with the headline table; this is only the lookup and its cache.
 *
 * Cached for half an hour because a streamer changes category a few times a
 * night at most, and a clip is not worth a Helix call. Every failure path
 * answers null rather than throwing: an unknown game costs a vaguer headline,
 * and nothing about a rendered clip should depend on an API being reachable.
 */
const GAME_TTL_MS = 30 * 60_000;
const gameCache = new Map();

async function gameFor(ch) {
  const hit = gameCache.get(ch);
  if (hit && Date.now() - hit.at < GAME_TTL_MS) return hit.game;
  try {
    const [stream] = await getStreamsByLogin([ch]);
    const game = stream?.gameName || null;
    gameCache.set(ch, { game, at: Date.now() });
    return game;
  } catch (e) {
    console.log(`[${ch}]   (category lookup failed: ${String(e.message).slice(0, 80)})`);
    return hit?.game ?? null;
  }
}

/**
 * Per-channel framing. Scaling past canvas width crops the sides, and which side
 * to keep depends on where that streamer parks their facecam -- the most valuable
 * pixels in a reaction clip. 0 keeps the left edge, 1 the right, 0.5 centres.
 * Measured per channel; a sensible default is centre.
 */
const CHANNEL_CONFIG = loadChannelConfig('data/channel-config.json', {
  // Overridable per channel in data/channel-config.json (validated; see src/channelconfig.mjs).
  defaults: { stableronaldo: { layout: { cropAnchorX: 0.12 } } },   // facecam bottom-left
});
const DEFAULT_BUFFER_BYTES = 1.5e9;
{
  // Every buffer is capped alone, so only the sum says whether N channels fit.
  const b = diskBudget(channels, CHANNEL_CONFIG, { defaultMaxBytes: DEFAULT_BUFFER_BYTES });
  const gb = (n) => (n / 1e9).toFixed(1);
  if (b.ok === false) {
    console.log(`!! buffers may need ${gb(b.needed)} GB but only ${gb(b.free)} GB is free; ` +
      'lower maxBytes in data/channel-config.json or watch fewer channels');
  } else if (b.ok === null) console.log('(could not read free disk space; buffer budget unchecked)');
}

mkdirSync('clips', { recursive: true });
const made = [];

/**
 * Everything each channel's run needs to be scored against the clip button
 * afterwards.
 *
 * A watch run used to leave nothing `check-fires` could read, so the only way
 * to find out whether a live fire was real was to remember to go and ask
 * Twitch by hand. That is exactly the step that gets skipped, and skipping it
 * once already meant showing off a clip that nobody had pressed the button
 * for. The honest check has to be a command, not a habit.
 */
const startedAt = Date.now();
const runs = [];

for (const ch of channels) {
  let buffer;
  try {
    buffer = new StreamBuffer(ch, { dir: `buffer/${ch}`, maxBytes: maxBytesFor(CHANNEL_CONFIG, ch, DEFAULT_BUFFER_BYTES) }).start();
    console.log(`[${ch}] recording buffer + watching chat`);
    /**
     * Say it out loud when the recorder stops.
     *
     * Chat outlives a broadcast -- people keep talking through the raid, the
     * trivia bot, the goodbyes -- so the detector happily goes on firing with
     * no footage behind it. hasanabi ended his stream 76 minutes into a
     * 90-minute run and nothing in the output said so; the only trace was one
     * clip that came out 1.05 seconds long.
     */
    buffer.onExit = (info) => console.log(
      `[${ch}] !! stream recorder stopped (${info.signal ?? `exit ${info.code}`}` +
      `${info.stderr ? `: ${info.stderr}` : ''}${info.gaveUp ? `; gave up: ${info.gaveUp}` : ''}). ` +
      `Chat may continue; no more clips can be cut.`);
    buffer.onRestart = (r) => console.log(
      `[${ch}] recorder restarted with a fresh manifest (attempt ${r.attempt}` +
      `${r.expired ? ', token looked expired' : ''})`);
  } catch (e) {
    console.log(`[${ch}] cannot buffer: ${e.message}`);
    continue;
  }

  /**
   * A rolling sense of how loud this channel ordinarily is.
   *
   * Sampled from the ring the buffer is already writing, so this costs CPU and
   * no bandwidth: about 0.11s per 10s of audio measured, which is why a 4s
   * timer can keep up with 4s segments on two channels at once.
   *
   * `sampling` is a lock, not an optimisation. measureLevels is async and the
   * timer is not; without it a slow disk would start a second ffmpeg before
   * the first returned and the two would race to append to the same baseline.
   */
  const loudness = new LoudnessBaseline();
  let sampledAfter = 0;
  let sampling = false;
  const audioTicker = setInterval(async () => {
    if (sampling) return;
    const seg = pendingSegment(buffer.segments(), sampledAfter);
    if (!seg) return;
    sampling = true;
    sampledAfter = seg.startMs;
    try {
      loudness.push(await measureLevels(seg.path));
    } catch {
      // A segment with no audio track, or one truncated by a prune that landed
      // mid-read, is ordinary. The baseline simply misses a sample; saying so
      // every four seconds would bury the run log.
    } finally {
      sampling = false;
    }
  }, 4000);
  process.on('exit', () => clearInterval(audioTicker));

  const chat = new TwitchChat(ch).connect();
  chat.on('error', () => {});

  const run = { channel: ch, fires: [], messages: 0 };
  runs.push(run);
  chat.on('message', () => { run.messages++; });
  const rel = (t) => {
    const sec = Math.max(0, Math.round((t - startedAt) / 1000));
    return `${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`;
  };

  /** Shared tail: both detectors hand a candidate plus its chat window here. */
  // One per channel: windows only collide within a single stream's footage.
  const dedupe = new ClipDeduper();

  const onMoment = (spike, window, headline, source) => {
    const cls = classify(window);
    const sc = USE_MODEL ? Math.round(spike.modelScore * 100) : score(spike, cls);
    // Scored before the dedupe so a bigger second peak can replace a weaker
    // first one that is still waiting out its settle delay.
    const dup = dedupe.offer({ ...spike, score: sc });
    if (!dup.keep) {
      console.log(`\n[${ch}] – duplicate of ${dup.duplicateOf.id} ` +
        `(${Math.round(dup.overlapFrac * 100)}% of the footage shared), not cut`);
      return;
    }
    if (dup.supersedes) {
      console.log(`\n[${ch}] – replaces ${dup.supersedes.id}: the later peak scores higher`);
      // Flag, don't delete: check-fires drops flagged fires from precision.
      if (dup.supersedes.fire) dup.supersedes.fire.superseded = true;
    }
    const lines = chatHighlights(window);
    const fire = {
      source, peakAt: spike.peakAt, rel: rel(spike.peakAt), kind: cls.kind,
      chatters: new Set(window.map(m => m.user)).size,
      detail: headline, lines,
      // The whole feature row, not only the features the model reads: a fire
      // labelled good or bad later is worth nothing without it.
      row: window.length ? buildRow(window, spike.peakAt) : null,
      decisionLagMs: spike.decisionLagMs ?? null,
    };
    run.fires.push(fire);
    dup.entry.fire = fire;
    console.log(`\n[${ch}] ● MOMENT ${cls.kind} ${sc}/100 · ${headline}`);
    console.log(`[${ch}]   chat: ${lines.join(' | ')}`);

    setTimeout(async () => {
      if (dup.entry.superseded) {
        console.log(`[${ch}]   ${spike.id} superseded by a higher-scoring peak, not cut`);
        return;
      }
      dedupe.markCut(spike.id);
      const raw = `clips/.raw-${spike.id}.ts`;
      let ex;
      try {
        ex = await buffer.extract(spike.clipStartAt, spike.clipEndAt, raw);
      } catch (e) {
        console.log(`[${ch}]   extract failed: ${e.message.slice(0, 120)}`); return;
      }
      if (!ex) {
        const why = buffer.lastSkip;
        console.log(`[${ch}]   no clip: ${why?.reason ?? 'no buffered video covering that window'}` +
          (why?.haveMs ? ` (${(why.haveMs / 1000).toFixed(1)}s of ${(why.wantMs / 1000).toFixed(0)}s)` : ''));
        return;
      }

      /**
       * A second opinion from the footage, before anything is spent on it.
       *
       * The detector cannot see, so it fires on ad breaks, ability menus and
       * an idle avatar as readily as on a moment. Checking here rather than
       * after the render saves the encode and the transcription too, and
       * running once per fire -- about six times an hour -- makes the cost
       * irrelevant. It fails open: see src/veto.mjs for why, and for why
       * there is no audio rescue.
       */
      let motion = null;
      try {
        motion = await measureMotion(ex.path, {
          startSec: ex.offsetSec, durationSec: spike.durationMs / 1000,
        });
      } catch (e) {
        console.log(`[${ch}]   motion not measured: ${String(e.message).slice(0, 80)}`);
      }
      const veto = vetoVerdict({ motion });
      if (veto.drop) {
        console.log(`[${ch}]   dropped: ${veto.reason}`);
        // The raw extract stays on disk, so a decision can be reviewed rather
        // than taken on trust. Recorded because a veto that is never checked
        // is a veto nobody can tell is working.
        try {
          appendFileSync('data/vetoed.jsonl', `${JSON.stringify({
            at: Date.now(), channel: ch, id: spike.id, score: sc,
            raw: ex.path, sceneScore: motion?.score ?? null, reason: veto.reason,
          })}\n`);
        } catch { /* losing the record must not lose the run */ }
        return;
      }

      const out = `clips/${ch}-${spike.id}-${cls.kind}.mp4`;
      // Once, and reused below: the headline burned into the video and the one
      // stored on the queue row have to be the same string, and a second call
      // could answer differently once a lookup sits behind it.
      const hook = hookFor(cls.kind, { game: await gameFor(ch) });
      try {
        /**
         * What was actually said, before the render, so the words can be burned
         * in rather than pasted over afterwards. Transcribing the source window
         * costs about a second for a thirty-second clip; a pass over the
         * finished mp4 would cost a whole second encode.
         *
         * Every failure here is a fallback, never a dropped clip: the hook still
         * goes on, and the reason rides along on the queue row so a reviewer can
         * see why a clip has no spoken captions instead of guessing.
         */
        /**
         * How the moment sounded, against this channel's own normal.
         *
         * Recorded on the row whether or not anything acts on it. The chat
         * model cannot use a feature it was not trained on, and there is no
         * labelled data joining audio to clip presses yet -- so the first job
         * of this measurement is to become that data. Nothing here changes
         * which clips get cut.
         */
        let heard = null;
        try {
          heard = loudnessFeatures(
            await measureLevels(ex.path, {
              startSec: ex.offsetSec, durationSec: spike.durationMs / 1000,
            }),
            loudness.db,
          );
        } catch (e) {
          heard = { measured: false, reason: String(e.message).slice(0, 80) };
        }
        if (heard.measured) {
          console.log(`[${ch}]   audio ${heard.rmsDelta >= 0 ? '+' : ''}`
            + `${heard.rmsDelta.toFixed(1)} dB vs usual, onset ${heard.onset.toFixed(1)} dB`
            + `, ${Math.round(heard.quietShare * 100)}% dead air`);
        } else {
          console.log(`[${ch}]   audio not measured`
            + `${loudness.ready ? '' : ' (baseline still warming up)'}`);
        }

        let cues = [];
        let spokenTitle = null;
        let spokenWhy = null;
        const asr = await transcribe(ex.path, {
          startSec: ex.offsetSec, durationSec: spike.durationMs / 1000,
        });
        const gate = captionable(asr);
        if (gate.ok) {
          cues = cuesFrom(asr.words);
          // The cut window is centred on the peak, so the line spoken halfway
          // through is the line the clip is about.
          spokenTitle = titleFrom(asr.words, { peakMs: spike.durationMs / 2 });
          console.log(`[${ch}]   heard ${asr.words.length} words `
            + `(${asr.language}, conf ${asr.confidence.toFixed(2)})`);
        } else {
          spokenWhy = gate.reason;
          console.log(`[${ch}]   no spoken captions: ${gate.reason}`);
        }

        const r = await renderClip({
          input: ex.path, startSec: ex.offsetSec,
          durationSec: spike.durationMs / 1000, out,
          hook, cues,
          chatLines: lines.slice(0, 2),
          tmpDir: 'clips/.captions',
          ...layoutFor(CHANNEL_CONFIG, ch),
        });
        const why = USE_MODEL ? `p=${spike.modelScore}` : `z=${spike.peakZ}`;
        made.push({
          ch, out, kind: cls.kind, score: sc,
          // The two paths have no number in common: the heuristic reports a
          // z-score against its own baseline, the model a probability.
          why,
        });

        /**
         * The clip is a candidate, not a post. It goes to the queue for a
         * person to decide on; nothing here can reach a platform.
         *
         * The chat lines travel with it because they are what makes review
         * fast -- "gg x10 | o7 x9" tells you in a second what the clip is,
         * and they are also the evidence that selected it. Enqueue after the
         * render rather than at detection, so the queue never holds a row
         * pointing at an mp4 that does not exist.
         */
        try {
          enqueue({
            channel: ch, peakAt: spike.peakAt, clipPath: r.out,
            kind: cls.kind, score: sc, why, hook,
            // What was said, so review and the title do not have to guess.
            title: spokenTitle, spokenCues: cues.length, spokenWhy,
            // How it sounded. Unused by the detector for now; this is the
            // training data a later audio-aware model needs.
            audio: heard.measured ? heard : null,
            audioWhy: heard.measured ? null : (heard.reason ?? 'baseline not ready'),
            chatLines: lines.slice(0, 4),
            source: USE_MODEL ? 'model' : 'heuristic',
            // Null on the heuristic path: it has neither.
            model: spike.model ?? null, threshold: spike.threshold ?? null,
            durationMs: spike.durationMs,
            clipStartAt: spike.clipStartAt, clipEndAt: spike.clipEndAt,
          });
          console.log(`[${ch}]   queued for review`);
        } catch (e) {
          console.log(`[${ch}]   could not queue: ${e.message}`);
        }
        console.log(`[${ch}]   -> ${r.out} (${ex.segments} segments, captioned=${r.captioned})`);
        for (const warn of r.warnings) console.log(`[${ch}]   ! ${warn}`);
      } catch (e) {
        console.log(`[${ch}]   render failed: ${e.message.slice(0, 200)}`);
      }
    }, SETTLE_MS);
  };

  if (USE_MODEL) {
    const target = targets.get(ch);
    const auto = autoCalibrate
      ? { ...autoCalibrate, firesPerHour: target?.firesPerHour ?? autoCalibrate.firesPerHour }
      : null;
    run.target = target ?? null;
    const det = new OnlineDetector(scoreRow, fireThreshold, auto ? { autoCalibrate: auto } : {});
    // Kept so the run can be re-scored at any threshold afterwards; see
    // src/scoretrace.mjs. The fire list alone cannot say what a miss scored.
    run.trace = new ScoreTrace({ channel: ch, startedAt, tickMs: det.tickMs }).attach(det);
    const recent = [];
    let announced = 0;

    /**
     * Ingest on arrival, decide on a clock.
     *
     * Ticking only when a message arrives leaves the detector armed through a
     * lull: there is no tick to expire its settle window, so it waits for chat
     * to come back and then commits to a peak minutes in the past. That is how
     * a 2,011-second decision latency happened once (see measure-latency).
     *
     * The clock is Twitch's, not ours. Feature windows are [t - scale, t), so a
     * second of skew between `tmi-sent-ts` and `Date.now()` quietly drops the
     * newest slice of chat out of every window.
     */
    let lastT = 0, lastSeenAt = 0;
    const twitchNow = () => (lastT ? lastT + (Date.now() - lastSeenAt) : Date.now());

    // 90s: the raiders arrive over several seconds and keep pasting for a
    // while after. Not measured against recorded raids yet -- no raid fixture
    // exists -- so this is a deliberately generous guess, see BACKLOG.
    chat.on('raid', (r) => {
      det.suppressUntil(r.t + RAID_QUIET_MS);
      console.log(`[${ch}] raid from ${r.login ?? '?'} (${r.viewers ?? '?'} viewers) - muting detection ${RAID_QUIET_MS / 1000}s`);
    });

    chat.on('message', (m) => {
      det.ingest(m);
      lastT = m.t; lastSeenAt = Date.now();
      recent.push(m);
      while (recent.length && recent[0].t < m.t - 60_000) recent.shift();
    });

    const ticker = setInterval(() => {
      const fired = det.tick(twitchNow());
      // Surface the first solve and then every tenth: a threshold that moves
      // on its own is the kind of thing you want to see happening, not infer
      // afterwards from the fire rate.
      if (det.calibrations > announced && (announced === 0 || det.calibrations % 10 === 0)) {
        announced = det.calibrations;
        console.log(`[${ch}] calibrated to ${det.threshold.toFixed(4)} ` +
          `(from ${det.history.length} of its own scores)`);
      }
      if (!fired) return;
      // det.threshold is the one in force NOW, after any per-channel
      // re-solve, not the cold-start value the model file carries.
      const cand = toCandidate(fired, { threshold: det.threshold, model: MODEL_ID });
      const window = recent.filter(x => x.t >= cand.onsetAt - 2000 && x.t <= cand.peakAt + 5000);
      onMoment(cand, window,
        `model ${cand.modelScore} · decided ${(cand.decisionLagMs / 1000).toFixed(1)}s after the peak`,
        'model');
    }, 1000);
    process.on('exit', () => clearInterval(ticker));
  } else {
    const det = new SpikeDetector().start();
    chat.on('message', (m) => det.ingest(m));
    // The heuristic path used to hear raids not at all: only the model path
    // was muted, so `--heuristic` runs would clip the raid crowd's paste.
    chat.on('raid', (r) => {
      det.suppressUntil(r.t + RAID_QUIET_MS);
      console.log(`[${ch}] raid from ${r.login ?? '?'} (${r.viewers ?? '?'} viewers) - muting detection ${RAID_QUIET_MS / 1000}s`);
    });
    det.on('spike:rejected', (s) =>
      console.log(`[${ch}] – rejected (shape ${s.shape.shape}, conversation not reaction)`));
    det.on('spike', (spike) => onMoment(spike, spike.window,
      `z=${spike.peakZ} · ${spike.peakUniqueChatters} chatters · shape ${spike.shape.shape}`,
      'heuristic'));
  }

  process.on('exit', () => buffer.stop());
}

setTimeout(() => {
  console.log(`\n=== ${made.length} clips produced ===`);
  if (made.length) console.log('review them with: npm run queue');
  for (const m of made.sort((a, b) => b.score - a.score)) {
    console.log(`  ${String(m.score).padStart(3)}/100  ${m.kind.padEnd(9)} ${m.why.padEnd(10)} ${m.out}`);
  }

  const endedAt = Date.now();
  const hours = (endedAt - startedAt) / 3_600_000;
  mkdirSync('exports', { recursive: true });
  const stamp = new Date(startedAt).toISOString().slice(0, 16).replace(/[:T]/g, '');
  for (const r of runs) {
    const out = `exports/live-watch-${r.channel}-${stamp}.json`;
    writeFileSync(out, JSON.stringify({
      channel: r.channel, startedAt, endedAt, hours: Number(hours.toFixed(3)),
      messages: r.messages, source: USE_MODEL ? 'model' : 'heuristic',
      // What rate this channel was calibrated to, and where that came from.
      // A run scored without it cannot say whether a low recall was the model
      // missing moments or the budget never having room for them.
      target: r.target ?? null,
      fires: r.fires,
    }, null, 2) + '\n');
    if (r.trace) {
      const tracePath = out.replace(/\.json$/, '.scores.json');
      r.trace.write(tracePath);
      console.log(`\nper-tick scores (${r.trace.t.length} ticks): ${tracePath}`);
    }
    console.log(`score it against the clip button with: npm run check-fires ${out}`);
    console.log('(clip labels lag by an hour or more -- a check run now will undercount)');
  }
  process.exit(0);
}, runFor * 1000);
