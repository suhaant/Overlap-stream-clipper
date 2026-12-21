import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planPrune, listFrames, applyPrune, hash01 } from '../src/frameprune.mjs';

const T = 1_800_000_000_000;
const fr = (ch, offSec) => ({ ch, t: T + offSec * 1000, path: `/f/${ch}/${offSec}` });
const opts = { beforeMs: 10_000, afterMs: 5_000, negativeRate: 0, labelledThrough: T + 1e9 };

test('keeps frames in the window of a positive and drops the rest', () => {
  const frames = [fr('a', 0), fr('a', 95), fr('a', 100), fr('a', 104), fr('a', 106), fr('a', 300)];
  const { keep, drop } = planPrune(frames, [{ ch: 'a', t: T + 100_000 }], opts);
  assert.deepEqual(keep.map(f => f.t - T), [95_000, 100_000, 104_000]);
  assert.equal(drop.length, 3);
});

test('a positive on one channel never protects another channel', () => {
  const { keep } = planPrune([fr('b', 100)], [{ ch: 'a', t: T + 100_000 }], opts);
  assert.equal(keep.length, 0);
});

test('frames newer than labelledThrough are kept: no label yet is not a negative', () => {
  const { keep, drop, stats } = planPrune([fr('a', 10), fr('a', 5000)], [],
    { ...opts, labelledThrough: T + 100_000 });
  assert.equal(drop.length, 1);
  assert.equal(keep[0].why, 'unlabelled');
  assert.equal(stats.unlabelled, 1);
});

test('lagMs shifts the keep window the same way framesFor shifts its own', () => {
  const { keep } = planPrune([fr('a', 100), fr('a', 110)], [{ ch: 'a', t: T + 100_000 }],
    { ...opts, beforeMs: 2000, afterMs: 2000, lagMs: 10_000 });
  assert.deepEqual(keep.map(f => f.t - T), [110_000]);
});

test('an early wide window still protects after a later narrow one starts', () => {
  // The second positive starts inside the first; a naive "last window before t"
  // search would test only the second and drop frame 118 that the first covers.
  const pos = [{ ch: 'a', t: T + 100_000 }, { ch: 'a', t: T + 101_000 }];
  const { keep } = planPrune([fr('a', 105)], pos, { ...opts, afterMs: 20_000 });
  assert.equal(keep.length, 1);
});

test('negative sampling is deterministic and near the requested rate', () => {
  const frames = Array.from({ length: 4000 }, (_, i) => fr('a', i));
  const run = () => planPrune(frames, [], { ...opts, negativeRate: 0.1 });
  const a = run(), b = run();
  assert.deepEqual(a.keep.map(f => f.t), b.keep.map(f => f.t), 're-running must not erode the sample');
  assert.ok(a.keep.length > 300 && a.keep.length < 500, `kept ${a.keep.length}`);
  assert.ok(a.keep.every(f => f.why === 'negative'));
  assert.ok(hash01('x') >= 0 && hash01('x') < 1);
});

test('listFrames reads channel/day/file and skips junk; applyPrune counts failures', () => {
  const tree = {
    d: ['a', 'b'], 'd/a': ['20261204', 'notaday'], 'd/b': [],
    'd/a/20261204': ['f_143022.jpg', 'x.txt'],
  };
  const got = listFrames('d', { readdirFn: (p) => { if (p in tree) return tree[p]; throw new Error('ENOENT'); } });
  assert.equal(got.length, 1);
  assert.equal(got[0].ch, 'a');
  assert.equal(got[0].t, new Date(2026, 11, 4, 14, 30, 22).getTime());
  const r = applyPrune([{ path: 'ok' }, { path: 'bad' }], {
    rmFn: (p) => { if (p === 'bad') throw new Error('EACCES'); },
  });
  assert.deepEqual(r, { removed: 1, failed: 1 });
});

test('a channel whose labels stop early keeps its later frames, whatever other channels reached', () => {
  // Global horizon would be T+1e6s (channel b); channel a's rows end at +100s.
  const through = new Map([['a', T + 100_000], ['b', T + 1_000_000_000]]);
  const { keep, drop } = planPrune([fr('a', 50), fr('a', 5000), fr('b', 5000)], [],
    { ...opts, labelledThrough: through });
  assert.deepEqual(keep.map(f => `${f.ch}:${(f.t - T) / 1000}:${f.why}`), ['a:5000:unlabelled']);
  assert.equal(drop.length, 2);
});

test('a channel with no known horizon is never pruned', () => {
  const { keep, drop } = planPrune([fr('z', 1)], [], { ...opts, labelledThrough: new Map() });
  assert.equal(drop.length, 0);
  assert.equal(keep[0].why, 'unlabelled');
});

test('the label horizon is compared on broadcast time: lagMs of the newest frames stay', () => {
  // Frame at +105s was written 10s after the instant it shows (+95s), and +95s
  // is inside labelled time; frame at +115s shows +105s, past the horizon.
  const { keep, drop } = planPrune([fr('a', 105), fr('a', 115)], [],
    { ...opts, lagMs: 10_000, labelledThrough: T + 100_000 });
  assert.deepEqual(drop.map(f => (f.t - T) / 1000), [105]);
  assert.deepEqual(keep.map(f => (f.t - T) / 1000), [115]);
});
