import { writeFileSync } from 'node:fs';
import { OnlineDetector, advanceScored, expireIfSettled } from './online.mjs';

/**
 * A live run's per-tick scores, kept so the run can be re-scored afterwards.
 *
 * watch.mjs used to export only the fires. The 11,790 messages it scored on
 * sasavot were gone the moment the process exited, so for the 15 moments the
 * run missed there was no way to ask whether they had scored 0.70 or 0.20 --
 * the difference between "the budget had no room" and "the model never saw
 * it". A fire list answers neither.
 *
 * What the state machine consumes is a time and a score (see
 * `advanceScored`), so those are all that needs keeping: ~1 point a second is
 * about 30k numbers for an eight-hour run, where the chat itself is megabytes.
 * Lulls (no row, so no opinion) are kept as `null` because they are not the
 * same as a low score: a lull is what lets an armed window commit
 * (`expireIfSettled`), and dropping them would make a replay disagree with the
 * live run exactly where chat went quiet.
 *
 * Mutes are kept for the same reason. A raid silences the detector without
 * producing a score, so a replay that ignored them would fire on the raid.
 */
export class ScoreTrace {
  constructor({ channel = null, startedAt = null, tickMs = null } = {}) {
    this.channel = channel;
    this.startedAt = startedAt;
    this.tickMs = tickMs;
    this.t = [];
    this.s = [];
    this.mutes = [];
  }

  /** `s` of null records a tick with too little chat to score. */
  push(t, s) {
    this.t.push(t);
    // 5 places: far finer than any threshold anyone sets, a third the bytes.
    this.s.push(s === null ? null : Math.round(s * 1e5) / 1e5);
  }

  mute(at, until) { this.mutes.push([at, until]); }

  /** Subscribe to a detector's `onScore` / `onMute` hooks. */
  attach(det) {
    det.onScore = (t, s) => this.push(t, s);
    det.onMute = (at, until) => this.mute(at, until);
    return this;
  }

  toJSON() {
    return {
      version: 1, channel: this.channel, startedAt: this.startedAt, tickMs: this.tickMs,
      t: this.t, s: this.s, mutes: this.mutes,
    };
  }

  static from(obj) {
    if (obj?.version !== 1) throw new Error(`unknown score trace version: ${obj?.version}`);
    if (!Array.isArray(obj.t) || !Array.isArray(obj.s) || obj.t.length !== obj.s.length) {
      throw new Error('score trace is malformed: t and s must be equal-length arrays');
    }
    const tr = new ScoreTrace(obj);
    tr.t = obj.t; tr.s = obj.s; tr.mutes = obj.mutes ?? [];
    return tr;
  }

  write(path) {
    writeFileSync(path, JSON.stringify(this) + '\n');
    return path;
  }
}

/**
 * Re-run the detector's state machine over a recorded trace at another
 * threshold (or settle window, refractory, auto-calibration -- anything
 * `OnlineDetector` takes in `opts`).
 *
 * This drives the real `advanceScored`, not a copy, for the reason
 * `calibrateThreshold` does: an operating point read off a reimplementation
 * is a number about the reimplementation.
 *
 * Returns the fires, each `{t, score, armedAt, decidedAt, leadMs}`.
 */
export function replayTrace(trace, threshold, opts = {}) {
  const det = new OnlineDetector(null, threshold, opts);
  const fires = [];
  let m = 0;
  const mutes = [...trace.mutes].sort((a, b) => a[0] - b[0]);
  for (let i = 0; i < trace.t.length; i++) {
    const now = trace.t[i];
    while (m < mutes.length && mutes[m][0] < now) det.suppressUntil(mutes[m++][1]);
    if (now < det.quietUntil) continue;
    const s = trace.s[i];
    let fired;
    if (s === null) {
      if (now - det.lastTick >= det.tickMs) det.lastTick = now;
      fired = expireIfSettled(det, now);
    } else {
      fired = advanceScored(det, now, s);
    }
    if (fired) fires.push(fired);
  }
  return fires;
}

/** Highest score inside [from, to] ms, or null if the trace has none there. */
export function peakBetween(trace, from, to) {
  let best = null;
  for (let i = 0; i < trace.t.length; i++) {
    const s = trace.s[i];
    if (s === null || trace.t[i] < from || trace.t[i] > to) continue;
    if (best === null || s > best.score) best = { t: trace.t[i], score: s };
  }
  return best;
}

/**
 * For each moment a run did not fire on, what the model thought of it.
 *
 * This is the question the trace was kept to answer, and the three answers
 * mean different things to fix:
 *
 *   'unseen' -- no scored tick in the window: a lull (too little chat to
 *               score) or a raid mute. The model had no opinion to be wrong
 *               about.
 *   'below'  -- scored, but under the threshold. The model saw the moment and
 *               ranked it low; that is a detection miss.
 *   'above'  -- scored at or over the threshold and still no fire. The state
 *               machine swallowed it: refractory, an earlier armed window, or
 *               the settle delay. That is a budget miss, and lowering the
 *               threshold would not help.
 *
 * `windowMs` is symmetric and should be the same tolerance the fires were
 * matched with, or "missed" here and "missed" in check-fires disagree about
 * which moments exist. `threshold` is the live one: the trace does not store
 * it, because an auto-calibrating run moves it.
 */
export function explainMisses(trace, events, threshold, windowMs) {
  return events.map((e) => {
    const peak = peakBetween(trace, e.atMs - windowMs, e.atMs + windowMs);
    const verdict = peak === null ? 'unseen' : peak.score >= threshold ? 'above' : 'below';
    return { event: e, peak, verdict };
  });
}
