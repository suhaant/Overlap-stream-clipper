import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeGbdt, fitGbdt, predictGbdt, binSpec, featureImportance } from '../src/gbdt.mjs';
import { makeLogreg } from '../src/model.mjs';

/** Deterministic pseudo-random, so a failure is reproducible. */
function rng(seed = 1) {
  let s = seed;
  return () => { s = (s * 1103515245 + 12345) & 0x7fffffff; return s / 0x7fffffff; };
}

test('the tree model learns an interaction a linear model cannot', () => {
  const r = rng(7);
  const rows = [];
  for (let i = 0; i < 2000; i++) {
    const a = r(), b = r();
    // XOR: neither feature is informative alone; only their combination is.
    rows.push({ a, b, y: ((a > 0.5) !== (b > 0.5)) ? 1 : 0 });
  }
  const acc = (s) => rows.filter(x => (s(x) > 0.5 ? 1 : 0) === x.y).length / rows.length;

  const tree = makeGbdt(rows, { features: ['a', 'b'], trees: 60, depth: 3 });
  // derive: identity, or makeLogreg would look for its own derived feature
  // names and the comparison would be against a model that saw no features.
  const linear = makeLogreg(rows, { features: ['a', 'b'], derive: (r) => r });

  assert.ok(acc(tree) > 0.9, `tree should learn XOR, got ${acc(tree)}`);
  assert.ok(acc(linear) < 0.65, `linear model should fail XOR, got ${acc(linear)}`);
});

test('a single informative feature is ranked above noise', () => {
  const r = rng(3);
  const rows = [];
  for (let i = 0; i < 1500; i++) {
    const signal = r(), noise = r();
    rows.push({ signal, noise, y: signal > 0.7 ? 1 : 0 });
  }
  const s = makeGbdt(rows, { features: ['signal', 'noise'], trees: 50, depth: 3 });
  const imp = featureImportance(s.model);
  assert.strictEqual(imp[0].name, 'signal');
  assert.ok(imp[0].splits > imp[1].splits);
});

test('scores separate the classes in the right direction', () => {
  const rows = [];
  for (let i = 0; i < 400; i++) rows.push({ x: i / 400, y: i > 200 ? 1 : 0 });
  const s = makeGbdt(rows, { features: ['x'], trees: 40, depth: 2 });
  assert.ok(s({ x: 0.95 }) > s({ x: 0.05 }));
});

test('the same rows give the same model twice', () => {
  const rows = [];
  for (let i = 0; i < 300; i++) rows.push({ x: i % 17, y: i % 3 === 0 ? 1 : 0 });
  const a = makeGbdt(rows, { features: ['x'], trees: 10, depth: 2 });
  const b = makeGbdt(rows, { features: ['x'], trees: 10, depth: 2 });
  assert.strictEqual(a({ x: 5 }), b({ x: 5 }));
});

test('predictGbdt agrees with the fit it came from', () => {
  const rows = [];
  for (let i = 0; i < 300; i++) rows.push({ x: i / 300, y: i > 150 ? 1 : 0 });
  const y = rows.map(r => r.y);
  const model = fitGbdt(rows, y, ['x'], { trees: 20, depth: 2 });
  // Prediction through the public path must match the scorer path.
  const s = makeGbdt(rows, { features: ['x'], trees: 20, depth: 2 });
  assert.strictEqual(predictGbdt(model, { x: 0.8 }), s({ x: 0.8 }));
});

test('logistic output is a probability', () => {
  const rows = [];
  for (let i = 0; i < 200; i++) rows.push({ x: i, y: i > 100 ? 1 : 0 });
  const s = makeGbdt(rows, { features: ['x'], trees: 30, depth: 2 });
  for (const x of [-1e6, 0, 50, 1e6]) {
    const p = s({ x });
    assert.ok(p >= 0 && p <= 1, `${p} is not a probability`);
  }
});

test('the poisson objective predicts positive counts and recovers the level', () => {
  const rows = [];
  for (let i = 0; i < 1200; i++) {
    const hot = i % 2 === 0;
    rows.push({ hot: hot ? 1 : 0, presses: hot ? 8 : 1 });
  }
  const y = rows.map(r => r.presses);
  const model = fitGbdt(rows, y, ['hot'], { objective: 'poisson', trees: 60, depth: 2 });
  const hi = predictGbdt(model, { hot: 1 });
  const lo = predictGbdt(model, { hot: 0 });
  assert.ok(hi > 0 && lo > 0, 'a rate must be positive');
  assert.ok(hi > lo * 3, `expected the hot level far higher: ${hi} vs ${lo}`);
  assert.ok(Math.abs(hi - 8) < 2, `expected about 8, got ${hi}`);
});

test('the squared objective fits a count on its own scale', () => {
  const rows = [];
  for (let i = 0; i < 600; i++) rows.push({ x: i / 600, n: (i / 600) * 10 });
  const model = fitGbdt(rows, rows.map(r => r.n), ['x'],
    { objective: 'squared', trees: 80, depth: 3 });
  assert.ok(Math.abs(predictGbdt(model, { x: 1 }) - 10) < 1.5);
  assert.ok(Math.abs(predictGbdt(model, { x: 0 }) - 0) < 1.5);
});

test('binning handles a feature with only a few distinct values', () => {
  const rows = [{ x: 0 }, { x: 0 }, { x: 1 }, { x: 1 }, { x: 5 }];
  const spec = binSpec(rows, ['x'], { maxBins: 64 });
  // Two edges for three distinct values, placed between them.
  assert.deepStrictEqual(spec.edges[0], [0.5, 3]);
});

test('a constant feature produces no edges and no splits', () => {
  const rows = [];
  for (let i = 0; i < 200; i++) rows.push({ x: 1, y: i % 2 });
  const spec = binSpec(rows, ['x'], { maxBins: 64 });
  assert.deepStrictEqual(spec.edges[0], []);
  const s = makeGbdt(rows, { features: ['x'], trees: 5, depth: 2 });
  assert.ok(Number.isFinite(s({ x: 1 })));
});

test('non-finite feature values do not produce a non-finite score', () => {
  const rows = [];
  for (let i = 0; i < 300; i++) rows.push({ x: i, y: i > 150 ? 1 : 0 });
  const s = makeGbdt(rows, { features: ['x'], trees: 20, depth: 2 });
  for (const x of [NaN, Infinity, -Infinity, undefined]) {
    assert.ok(Number.isFinite(s({ x })), `score for ${x} was not finite`);
  }
});

test('an all-negative training set still produces a usable scorer', () => {
  const rows = [];
  for (let i = 0; i < 100; i++) rows.push({ x: i, y: 0 });
  const s = makeGbdt(rows, { features: ['x'], trees: 5, depth: 2 });
  assert.ok(Number.isFinite(s({ x: 10 })));
});

test('deeper trees fit a deeper interaction', () => {
  const r = rng(11);
  const rows = [];
  for (let i = 0; i < 3000; i++) {
    const a = r(), b = r(), c = r();
    // Three-way: needs depth 3 to separate.
    const y = ((a > 0.5) !== (b > 0.5)) !== (c > 0.5) ? 1 : 0;
    rows.push({ a, b, c, y });
  }
  const acc = (s) => rows.filter(x => (s(x) > 0.5 ? 1 : 0) === x.y).length / rows.length;
  const shallow = makeGbdt(rows, { features: ['a', 'b', 'c'], trees: 60, depth: 1 });
  const deep = makeGbdt(rows, { features: ['a', 'b', 'c'], trees: 60, depth: 4 });
  assert.ok(acc(deep) > acc(shallow) + 0.15,
    `depth should matter here: ${acc(deep)} vs ${acc(shallow)}`);
});

test('fitGbdt rejects an unknown objective and empty input', () => {
  assert.throws(() => fitGbdt([{ x: 1 }], [1], ['x'], { objective: 'nope' }));
  assert.throws(() => fitGbdt([], [], ['x']));
});

test('a feature absent from the rows is an error, not a constant', () => {
  const rows = [];
  for (let i = 0; i < 100; i++) rows.push({ x: i, y: i > 50 ? 1 : 0 });
  // This is the bug the guard exists for: reading a derived feature name off a
  // raw row yields undefined, which would bin to a constant and train on
  // nothing while reporting an AUC of exactly 0.5.
  assert.throws(
    () => makeGbdt(rows, { features: ['x', 'messages_r4'], trees: 5 }),
    /absent from the training rows/);
});
