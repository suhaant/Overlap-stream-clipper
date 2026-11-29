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
   * @param cand anything with clipStartAt / clipEndAt (ms)
   * @returns {{keep: boolean, duplicateOf?: object, overlapFrac?: number}}
   */
  offer(cand) {
    const { clipStartAt: a0, clipEndAt: a1 } = cand;
    const horizon = a1 - this.keepMs;
    this.kept = this.kept.filter(k => k.clipEndAt >= horizon);

    for (const k of this.kept) {
      const shared = Math.min(a1, k.clipEndAt) - Math.max(a0, k.clipStartAt);
      if (shared <= 0) continue;
      const overlapFrac = shared / Math.min(a1 - a0, k.clipEndAt - k.clipStartAt);
      if (overlapFrac > this.maxOverlapFrac) {
        this.dropped++;
        return { keep: false, duplicateOf: k, overlapFrac };
      }
    }
    this.kept.push({ id: cand.id, clipStartAt: a0, clipEndAt: a1 });
    return { keep: true };
  }
}
