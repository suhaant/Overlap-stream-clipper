import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ClipDeduper } from '../src/dedupe.mjs';

const T = 1_700_000_000_000;
// Same shape as both detectors emit: onset = peak - 3.5s, 14s pre, 16s post.
const clip = (peakAt, id = `c_${peakAt}`) => {
  const onsetAt = peakAt - 3500;
  return { id, clipStartAt: onsetAt - 14000, clipEndAt: onsetAt + 16000 };
};

test('a second peak 10s after the first is the same clip', () => {
  // The heuristic's 25s refractory runs from spike close, so this gets through
  // the detector. 20 of 30 seconds shared.
  const d = new ClipDeduper();
  assert.equal(d.offer(clip(T)).keep, true);
  const r = d.offer(clip(T + 10_000));
  assert.equal(r.keep, false);
  assert.equal(r.duplicateOf.id, `c_${T}`);
  assert.ok(r.overlapFrac > 0.5);
  assert.equal(d.dropped, 1);
});

test('two moments with only a shared edge are both kept', () => {
  // Peaks 25s apart share 5s of 30: each has footage the other lacks.
  const d = new ClipDeduper();
  assert.equal(d.offer(clip(T)).keep, true);
  assert.equal(d.offer(clip(T + 25_000)).keep, true);
});

test('the boundary is strict: exactly half shared is kept', () => {
  const d = new ClipDeduper();
  d.offer(clip(T));
  assert.equal(d.offer(clip(T + 15_000)).keep, true);
});

test('disjoint clips never collide, and a dropped clip is not remembered', () => {
  const d = new ClipDeduper();
  d.offer(clip(T));
  assert.equal(d.offer(clip(T + 5_000)).keep, false);
  // Overlaps the DROPPED clip's window but not the kept one's by enough:
  // the dropped one cut nothing, so it must not extend what counts as covered.
  assert.equal(d.offer(clip(T + 20_000)).keep, true);
});

test('old windows are forgotten so memory stays bounded', () => {
  const d = new ClipDeduper({ keepMs: 60_000 });
  d.offer(clip(T));
  for (let i = 1; i <= 20; i++) d.offer(clip(T + i * 40_000));
  assert.ok(d.kept.length <= 3, `kept ${d.kept.length}`);
});

test('works for out-of-order arrival', () => {
  const d = new ClipDeduper();
  d.offer(clip(T + 10_000));
  assert.equal(d.offer(clip(T)).keep, false);
});

const scored = (peakAt, score) => ({ ...clip(peakAt), score });

test('a higher-scoring overlapping peak supersedes a pending clip', () => {
  const d = new ClipDeduper();
  const first = d.offer(scored(T, 40));
  assert.equal(first.keep, true);
  const r = d.offer(scored(T + 8_000, 70));
  assert.equal(r.keep, true);
  assert.equal(r.supersedes.id, `c_${T}`);
  assert.equal(r.supersedes.superseded, true);
  assert.equal(d.dropped, 1);
});

test('a lower or equal score is dropped, not swapped in', () => {
  const d = new ClipDeduper();
  d.offer(scored(T, 60));
  assert.equal(d.offer(scored(T + 8_000, 40)).keep, false);
  assert.equal(d.offer(scored(T + 8_000, 60)).keep, false);
});

test('a clip already cut cannot be superseded', () => {
  const d = new ClipDeduper();
  d.offer({ ...scored(T, 40), id: 'a' });
  d.markCut('a');
  assert.equal(d.offer(scored(T + 8_000, 90)).keep, false);
});

test('a third peak is compared against the winner, not the replaced clip', () => {
  const d = new ClipDeduper();
  d.offer(scored(T, 40));
  d.offer(scored(T + 5_000, 70));
  assert.equal(d.offer(scored(T + 10_000, 55)).keep, false);
});

test('candidates without a score keep first-wins behaviour', () => {
  const d = new ClipDeduper();
  d.offer(clip(T));
  // first had no score, so `99 > undefined` is false and the later one drops.
  assert.equal(d.offer(scored(T + 8_000, 99)).keep, false);
});

test('renderedFires drops superseded fires and keeps everything else', async () => {
  const { renderedFires } = await import('../src/dedupe.mjs');
  const fires = [{ id: 1, superseded: true }, { id: 2 }, { id: 3, superseded: false }];
  assert.deepEqual(renderedFires(fires).map(f => f.id), [2, 3]);
});

test('a replaced pending clip can be flagged through its entry handle', () => {
  // The contract watch.mjs relies on: the entry returned for the first offer is
  // the same object as `supersedes` on the replacing one.
  const d = new ClipDeduper();
  const first = d.offer({ ...clip(T, 'a'), score: 50 });
  first.entry.fire = { id: 'a' };
  const second = d.offer({ ...clip(T + 6000, 'b'), score: 80 });
  assert.equal(second.supersedes, first.entry);
  second.supersedes.fire.superseded = true;
  assert.equal(first.entry.fire.superseded, true);
});
