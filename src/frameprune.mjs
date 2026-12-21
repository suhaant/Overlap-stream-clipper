import { readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { parseDayDir, parseFrameTime } from './frames.mjs';

/**
 * Deciding which captured frames are worth keeping once labels exist.
 *
 * Retention in frames.mjs is by age only, because at capture time nobody knows
 * which frames matter. After harvest-clips has run, that is knowable: a frame
 * is evidence if it sits near a labelled moment, or is a negative we chose to
 * keep for contrast. Everything else is ~12 KB of nothing.
 *
 * Two mistakes this is built to avoid:
 *
 *  - A frame with no label NEAR it is not a negative unless labels were
 *    actually available for that time. Clip labels arrive a day or more after
 *    the stream (see FRAMES.retainDays), so frames newer than `labelledThrough`
 *    are kept untouched. Without that, running the pruner early would delete
 *    exactly the footage whose labels had not landed yet, and the result would
 *    look like a clean disk.
 *  - Negatives are sampled by a hash of channel and time, not Math.random(), so
 *    a second run keeps the same frames. A random sample re-drawn on each run
 *    would slowly erode every negative that was meant to stay.
 *
 * `labelledThrough` is a number, or a Map of channel -> last labelled instant.
 * Per channel is the one that is safe: the dataset's global last row belongs to
 * whichever channel was recorded latest, and a channel whose rows stopped
 * earlier has frames after that point with no label at all. Under a single
 * global horizon those frames read as negatives and 95% of them were deleted.
 * A channel absent from the Map has no horizon and so nothing is dropped.
 * The horizon is on broadcast time, so a frame is compared at `t - lagMs`:
 * without that, the last `lagMs` of frames, whose labels have not landed, are
 * judged against the wrong side of it.
 *
 * `lagMs` has the same meaning, and the same unmeasured-constant caveat, as in
 * framesFor: it shifts the keep window and must be the value used to join.
 */

/** FNV-1a over a string -> [0,1). Stable across runs and machines. */
export function hash01(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0) / 4294967296;
}

/**
 * Plan a prune. Pure: takes the listing, returns what to keep and drop.
 *
 * @param frames  [{ ch, t, path }] every captured frame
 * @param positives [{ ch, t }] labelled moments (ms, UTC)
 * @returns { keep, drop, stats } where each frame carries a `why`
 */
export function planPrune(frames, positives, {
  beforeMs = 10_000, afterMs = 5_000, lagMs = 0,
  negativeRate = 0.05, labelledThrough = 0,
} = {}) {
  // Windows per channel, sorted, so each frame is a binary search rather than
  // a scan of every positive: a week of 25 channels is ~3M frames.
  const byCh = new Map();
  for (const p of positives) {
    if (!byCh.has(p.ch)) byCh.set(p.ch, []);
    byCh.get(p.ch).push([p.t + lagMs - beforeMs, p.t + lagMs + afterMs]);
  }
  for (const w of byCh.values()) w.sort((a, b) => a[0] - b[0]);

  const inWindow = (ch, t) => {
    const w = byCh.get(ch);
    if (!w) return false;
    // Windows may overlap, so the start-sorted search finds the candidates and
    // the walk back covers a wide earlier window that still reaches t.
    let lo = 0, hi = w.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (w[m][0] <= t) lo = m + 1; else hi = m; }
    for (let i = lo - 1; i >= 0; i--) if (w[i][1] >= t) return true;
    return false;
  };

  const horizon = (ch) => labelledThrough instanceof Map
    ? (labelledThrough.get(ch) ?? -Infinity) : labelledThrough;

  const keep = [], drop = [];
  const stats = { positive: 0, negative: 0, unlabelled: 0, dropped: 0 };
  for (const f of frames) {
    let why = null;
    if (f.t - lagMs > horizon(f.ch)) { why = 'unlabelled'; stats.unlabelled++; }
    else if (inWindow(f.ch, f.t)) { why = 'positive'; stats.positive++; }
    else if (hash01(`${f.ch}:${f.t}`) < negativeRate) { why = 'negative'; stats.negative++; }
    if (why) keep.push({ ...f, why }); else { drop.push(f); stats.dropped++; }
  }
  return { keep, drop, stats };
}

/** List every frame under `dir` as `{ ch, t, path }`. Unparseable names are skipped. */
export function listFrames(dir = 'data/frames', { readdirFn = readdirSync } = {}) {
  const out = [];
  let chans;
  try { chans = readdirFn(dir); } catch { return out; }
  for (const ch of chans) {
    let days;
    try { days = readdirFn(join(dir, ch)); } catch { continue; }
    for (const day of days) {
      if (parseDayDir(day) === null) continue;
      let files;
      try { files = readdirFn(join(dir, ch, day)); } catch { continue; }
      for (const f of files) {
        const t = parseFrameTime(day, f);
        if (t !== null) out.push({ ch, t, path: join(dir, ch, day, f) });
      }
    }
  }
  return out;
}

/** Delete the planned drops. `rmFn` is the seam; a failed delete is counted, not thrown. */
export function applyPrune(drop, { rmFn = rmSync } = {}) {
  let removed = 0, failed = 0;
  for (const f of drop) {
    try { rmFn(f.path, { force: true }); removed++; } catch { failed++; }
  }
  return { removed, failed };
}
