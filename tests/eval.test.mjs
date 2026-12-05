import { test } from 'node:test';
import assert from 'node:assert/strict';
import { peakPick, precisionAtK, weightedRecall, evaluate, bootstrapCI, hitMask } from '../src/eval.mjs';
import { makeRandom } from '../src/baselines.mjs';
import { qualifyEvents, windowBlocks } from '../src/clipstore.mjs';

const at = (sec, score) => ({ t: sec * 1000, score });
const ev = (sec, presses = 1) => ({ atMs: sec * 1000, presses });

test('peak picking keeps the best of a cluster and suppresses the rest', () => {
  const scored = [at(100, 0.3), at(110, 0.9), at(120, 0.5), at(400, 0.4)];
  const kept = peakPick(scored, { refractorySec: 45 });

  assert.equal(kept.length, 2, 'one eruption must not yield three detections');
  assert.equal(kept[0].t, 110_000);
  assert.equal(kept[1].t, 400_000);
});

test('firing before the press is a hit, firing after is not', () => {
  const events = [ev(100)];
  // 20s early: exactly what a detector at the chat peak does.
  assert.equal(precisionAtK([at(80, 1)], events, { k: 1 }).hits, 1);
  // 44s early: inside the measured press-lag distribution.
  assert.equal(precisionAtK([at(56, 1)], events, { k: 1 }).hits, 1);
  // 60s early: beyond it.
  assert.equal(precisionAtK([at(40, 1)], events, { k: 1 }).hits, 0);
  // 3s late: still cuts the right clip once pre-roll applies.
  assert.equal(precisionAtK([at(103, 1)], events, { k: 1 }).hits, 1);
  // 30s late: the human already clipped it, so nothing was added.
  assert.equal(precisionAtK([at(130, 1)], events, { k: 1 }).hits, 0);
});

test('one event cannot be claimed twice', () => {
  const events = [ev(100)];
  // Two detections bracketing the same moment: one hit, one false positive.
  const r = precisionAtK([at(80, 1), at(90, 0.9)], events, { k: 2 });
  assert.equal(r.hits, 1);
  assert.equal(r.precision, 0.5);
});

test('precision counts only the top k', () => {
  const events = [ev(100), ev(500)];
  const detections = [at(80, 0.9), at(480, 0.8), at(900, 0.7)];
  assert.equal(precisionAtK(detections, events, { k: 2 }).precision, 1);
  assert.ok(Math.abs(precisionAtK(detections, events, { k: 3 }).precision - 2 / 3) < 1e-9);
});

test('weighted recall values the moments more people clipped', () => {
  const events = [ev(100, 20), ev(500, 1)];
  // Finding the heavily-clipped one is worth far more than the other.
  const big = weightedRecall([at(80, 1)], events, { k: 1 });
  const small = weightedRecall([at(480, 1)], events, { k: 1 });
  assert.ok(Math.abs(big - 20 / 21) < 1e-9, `got ${big}`);
  assert.ok(Math.abs(small - 1 / 21) < 1e-9, `got ${small}`);
});

test('a perfect scorer scores 1 and a blind one scores low', () => {
  const rows = [];
  for (let s = 0; s < 3600; s += 10) rows.push({ t: s * 1000, hit: s === 500 || s === 2000 });
  const byChannel = {
    a: { rows, events: [ev(520), ev(2020)], hours: 1 },
  };
  const oracle = evaluate(byChannel, (r) => (r.hit ? 1 : 0), { perHour: 2 });
  assert.equal(oracle.precision, 1);

  const blind = evaluate(byChannel, () => 1, { perHour: 2 });
  assert.ok(blind.precision < 1, `blind scorer got ${blind.precision}`);
});

test('the mean is over channels, so one busy channel cannot decide it', () => {
  const mk = (n, hit) => {
    const rows = [];
    for (let s = 0; s < n; s += 10) rows.push({ t: s * 1000, hit: s === hit });
    return rows;
  };
  const byChannel = {
    big: { rows: mk(3600, 500), events: [ev(520)], hours: 1 },
    small: { rows: mk(3600, 500), events: [ev(3000)], hours: 1 },
  };
  const r = evaluate(byChannel, (x) => (x.hit ? 1 : 0), { perHour: 1 });
  // One channel perfect, one channel wrong: 0.5, regardless of row counts.
  assert.equal(r.precision, 0.5);
});

test('channels with no events are skipped rather than scored zero', () => {
  const rows = [{ t: 1000, hit: true }];
  const r = evaluate({ a: { rows, events: [], hours: 1 } }, () => 1, { perHour: 1 });
  assert.equal(r.channels, 0);
});

test('the bootstrap widens as channels shrink and refuses a single channel', () => {
  const many = Array.from({ length: 12 }, (_, i) => ({ precision: i % 2 ? 0.8 : 0.4 }));
  const few = many.slice(0, 3);
  const wide = bootstrapCI(few);
  const tight = bootstrapCI(many);
  assert.ok((wide.hi - wide.lo) > (tight.hi - tight.lo), 'fewer channels must give a wider interval');
  assert.ok(Number.isNaN(bootstrapCI([{ precision: 1 }]).lo));
});

test('makeRandom is deterministic in (t, seed) and independent across seeds', () => {
  const a = makeRandom(7);
  const b = makeRandom(7);
  const c = makeRandom(8);
  const rows = Array.from({ length: 500 }, (_, i) => ({ t: 1_700_000_000_000 + i * 1000 }));

  // Determinism matters: the harness may score rows in any order, and a
  // stateful PRNG would make the measured floor depend on that order.
  for (const r of rows) assert.equal(a(r), b(r));
  assert.ok(rows.some(r => a(r) !== c(r)), 'different seeds must give different noise');

  for (const r of rows) {
    const v = a(r);
    assert.ok(v >= 0 && v < 1, `score out of range: ${v}`);
  }

  // Roughly uniform, or it is not a floor. Each tenth should hold ~50 of 500;
  // 15 is loose enough never to flake and tight enough to catch a hash that
  // collapses.
  const tenths = new Array(10).fill(0);
  for (const r of rows) tenths[Math.floor(a(r) * 10)]++;
  for (const n of tenths) assert.ok(n > 15, `uneven noise: ${tenths.join(',')}`);
});

test('qualifyEvents by block makes event density independent of position', () => {
  // Two blocks of pickable time. The first is crowded with big-press moments
  // because the recorder joined at peak; the second is quieter. An absolute
  // bar keeps almost everything from the first block and little from the
  // second, which is exactly the bias that let a clock beat chance.
  const early = Array.from({ length: 20 }, (_, i) => ({ atMs: 1000 + i * 1000, presses: 4 + i }));
  const late = Array.from({ length: 20 }, (_, i) => ({ atMs: 100_000 + i * 1000, presses: 2 }));
  const all = [...early, ...late];

  const absolute = qualifyEvents(all, { minPresses: 3 });
  assert.equal(absolute.filter(e => e.atMs < 50_000).length, 20);
  assert.equal(absolute.filter(e => e.atMs > 50_000).length, 0, 'the bias we are fixing');

  const blocks = windowBlocks(all.map(e => e.atMs), 20);
  const relative = qualifyEvents(all, { topPerHour: 5, blocks });
  assert.equal(relative.filter(e => e.atMs < 50_000).length, 5);
  assert.equal(relative.filter(e => e.atMs > 50_000).length, 5, 'both blocks get the same quota');

  // Within a block it still takes the best moments, not the first ones.
  const kept = relative.filter(e => e.atMs < 50_000).map(e => e.presses).sort((a, b) => b - a);
  assert.deepEqual(kept, [23, 22, 21, 20, 19]);

  // Sorted by time on the way out, since the scorers walk a timeline.
  for (let i = 1; i < relative.length; i++) assert.ok(relative[i].atMs >= relative[i - 1].atMs);
});

test('qualifyEvents will not manufacture events out of single presses', () => {
  const thin = Array.from({ length: 10 }, (_, i) => ({ atMs: i * 1000, presses: 1 }));
  assert.equal(qualifyEvents(thin, { topPerHour: 6 }).length, 0);

  // floorPresses is the guard, so lowering it lets them through.
  assert.equal(qualifyEvents(thin, { topPerHour: 6, floorPresses: 1 }).length, 6);
});

test('windowBlocks splits on pickable windows, not the wall clock', () => {
  // A long quiet gap must not become a block of its own: blocks are equal
  // counts of windows, so the gap is simply spanned.
  const times = [...Array(10).keys()].map(i => i * 1000)
    .concat([...Array(10).keys()].map(i => 9_000_000 + i * 1000));
  assert.deepEqual(windowBlocks(times, 10), [9_000_000]);
  assert.deepEqual(windowBlocks(times, 20), []);
  assert.equal(windowBlocks(times, 5).length, 3);
});

test('hitMask marks which events were caught, not just how many', () => {
  const events = [{ atMs: 10_000 }, { atMs: 60_000 }, { atMs: 200_000 }];
  // One detection 5s before the second event; nothing near the others.
  const mask = hitMask([{ t: 55_000, score: 1 }], events, { k: 1 });
  assert.deepStrictEqual(mask, [false, true, false]);
});

test('hitMask claims each event once, by the nearest detection', () => {
  const events = [{ atMs: 100_000 }];
  // Two detections bracket one moment. It is one hit, not two.
  const mask = hitMask(
    [{ t: 99_000, score: 2 }, { t: 80_000, score: 1 }], events, { k: 2 });
  assert.deepStrictEqual(mask, [true]);
});

test('hitMask and precisionAtK agree on the count', () => {
  const events = [{ atMs: 10_000 }, { atMs: 60_000 }, { atMs: 200_000 }];
  const dets = [
    { t: 8_000, score: 3 },      // 2s early  -> hits event 0
    { t: 58_000, score: 2 },     // 2s early  -> hits event 1
    { t: 500_000, score: 1 },    // nowhere   -> false positive
  ];
  const mask = hitMask(dets, events, { k: 3 });
  const p = precisionAtK(dets, events, { k: 3 });
  assert.strictEqual(mask.filter(Boolean).length, p.hits);
  assert.strictEqual(p.hits, 2);
});

test('hitMask respects the lead window in both directions', () => {
  const events = [{ atMs: 100_000 }];
  // maxLeadSec 45: firing 50s early is too early to count.
  assert.deepStrictEqual(
    hitMask([{ t: 50_000, score: 1 }], events, { k: 1 }), [false]);
  // graceSec 5: firing 10s late is too late.
  assert.deepStrictEqual(
    hitMask([{ t: 110_000, score: 1 }], events, { k: 1 }), [false]);
  // 40s early is inside the window.
  assert.deepStrictEqual(
    hitMask([{ t: 60_000, score: 1 }], events, { k: 1 }), [true]);
});

test('hitMask ignores detections past k', () => {
  const events = [{ atMs: 100_000 }];
  // The only detection that would hit is ranked second, and k is 1.
  const mask = hitMask(
    [{ t: 500_000, score: 9 }, { t: 99_000, score: 1 }], events, { k: 1 });
  assert.deepStrictEqual(mask, [false]);
});
