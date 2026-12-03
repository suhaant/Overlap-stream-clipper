/**
 * Drop a clip that cuts the same footage as one already accepted.
 *
 * Both detectors have a refractory period, and it is shorter than the clip it
 * guards: the heuristic's is 25s measured from the moment a spike CLOSES, the
 * model's 45s from the moment it COMMITS. A clip is 30s long, ending 16s after
 * the onset. Two spikes inside one reaction (chat laughs, the streamer
 * reacts, chat laughs again) therefore open two candidates whose windows share
 * most of their footage, and a viewer is handed the same moment twice. The
 * heuristic path is the exposed one: its refractory starts at spike close, so
 * two peaks 10s apart are only blocked if the first spike was still open.
 *
 * Time overlap is the test rather than peak distance because it is what the
 * viewer experiences: two windows that share 20 of 30 seconds are one clip no
 * matter where either peak fell. It lives in front of both detectors, in
 * watch.mjs, so it holds for either path and for whatever fires next.
 *
 * First-wins threw away the better peak whenever the weaker one fired first,
 * and the weaker one often does: the detector commits as soon as its settle
 * window closes, and a bigger second laugh can land seconds later. So a kept
 * clip stays "pending" until the caller says it has been cut (markCut). A
 * higher-scoring overlapping candidate arriving while the first is still
 * pending supersedes it: the caller holds the render for the settle delay and
 * skips any clip whose entry is flagged `superseded`. Once a clip is cut it
 * is on disk and in the review queue, so it can no longer be replaced and the
 * later candidate is dropped as before.
 */

export const DEDUPE = {
  // Above this fraction of the shorter clip shared, it is the same moment.
  // Below it the clips share a lead-in or tail but each has footage the other
  // lacks, which is two moments close together and worth keeping both.
  maxOverlapFrac: 0.5,
  // Remember accepted windows this long; anything older cannot overlap a
  // window being cut now, and an unbounded list would grow all stream.
  keepMs: 10 * 60_000,
};

export class ClipDeduper {
  constructor(opts = {}) {
    Object.assign(this, DEDUPE, opts);
    this.kept = [];
    this.dropped = 0;
  }

  /**
   * @param cand clipStartAt / clipEndAt (ms), plus an optional numeric
   *   `score`; without one a candidate can never supersede, which is the old
   *   first-wins behaviour.
   * @returns {{keep: boolean, entry?: object, duplicateOf?: object,
   *   overlapFrac?: number, supersedes?: object}} `supersedes` is the pending entry this candidate
   *   replaced; its `superseded` flag is now true.
   */
  offer(cand) {
    const { clipStartAt: a0, clipEndAt: a1 } = cand;
    const horizon = a1 - this.keepMs;
    this.kept = this.kept.filter(k => k.clipEndAt >= horizon);

    // Replaced entries leave the list at once: the winner covers the same
    // footage, and a third candidate should be compared against the winner.
    let supersedes = null;
    for (const k of this.kept) {
      const shared = Math.min(a1, k.clipEndAt) - Math.max(a0, k.clipStartAt);
      if (shared <= 0) continue;
      const overlapFrac = shared / Math.min(a1 - a0, k.clipEndAt - k.clipStartAt);
      if (overlapFrac <= this.maxOverlapFrac) continue;
      // Strictly greater: a tie keeps the earlier clip, so equal scores cannot
      // flip-flop and the render that is already waiting is not wasted.
      if (!k.cut && cand.score > k.score) { supersedes = k; continue; }
      this.dropped++;
      return { keep: false, duplicateOf: k, overlapFrac };
    }
    if (supersedes) {
      supersedes.superseded = true;
      this.kept = this.kept.filter(k => k !== supersedes);
      this.dropped++;
    }
    const entry = { id: cand.id, clipStartAt: a0, clipEndAt: a1, score: cand.score, cut: false, superseded: false };
    this.kept.push(entry);
    // `entry` is the caller's handle: its render timer checks entry.superseded.
    return supersedes ? { keep: true, entry, supersedes } : { keep: true, entry };
  }

  /** The clip with this id is on disk; it can no longer be replaced. */
  markCut(id) {
    const k = this.kept.find(e => e.id === id);
    if (k) k.cut = true;
  }
}

/**
 * The fires that became clips, for scoring.
 *
 * watch.mjs records a fire the moment it is detected, but a candidate that is
 * later replaced by a higher-scoring overlapping peak is never rendered. Left
 * in the export it would be scored as a separate fire: it lands within
 * tolerance of the same real moment as its replacement, so a hit would be
 * counted twice, or a miss once more, and fires/hour would be inflated by
 * exactly the double-detections the deduper exists to remove. It stays in the
 * file, flagged, because what the detector committed to is evidence; it just
 * must not be a denominator.
 */
export function renderedFires(fires) {
  return fires.filter(f => !f.superseded);
}
