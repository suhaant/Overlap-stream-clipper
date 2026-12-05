import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  averagePrecision, rocAuc, precisionAtDepth, brier,
  r2, mae, rmse, mape, smape, poissonDeviance,
} from '../src/mlmetrics.mjs';

const close = (a, b, eps = 1e-9) =>
  assert.ok(Math.abs(a - b) < eps, `${a} !== ${b}`);

test('average precision is 1 when every positive outranks every negative', () => {
  close(averagePrecision([
    { score: 0.9, y: 1 }, { score: 0.8, y: 1 }, { score: 0.2, y: 0 },
  ]), 1);
});

test('average precision matches the hand-computed value', () => {
  // ranks: pos, neg, pos -> (1/1 + 2/3) / 2
  close(averagePrecision([
    { score: 0.9, y: 1 }, { score: 0.5, y: 0 }, { score: 0.1, y: 1 },
  ]), (1 + 2 / 3) / 2);
});

test('average precision does not depend on the order of tied rows', () => {
  const a = averagePrecision([
    { score: 0.5, y: 1 }, { score: 0.5, y: 0 }, { score: 0.5, y: 1 }, { score: 0.1, y: 0 },
  ]);
  const b = averagePrecision([
    { score: 0.5, y: 0 }, { score: 0.5, y: 1 }, { score: 0.5, y: 1 }, { score: 0.1, y: 0 },
  ]);
  close(a, b);
});

test('a constant scorer gets the base rate, not a free win', () => {
  // 2 positives in 4 tied rows: precision is 0.5 everywhere.
  close(averagePrecision([
    { score: 1, y: 1 }, { score: 1, y: 0 }, { score: 1, y: 1 }, { score: 1, y: 0 },
  ]), 0.5);
});

test('average precision is null with no positives', () => {
  assert.strictEqual(averagePrecision([{ score: 1, y: 0 }]), null);
});

test('roc auc is 1 for a perfect split and 0.5 for ties', () => {
  close(rocAuc([{ score: 1, y: 1 }, { score: 0, y: 0 }]), 1);
  close(rocAuc([{ score: 1, y: 1 }, { score: 1, y: 0 }]), 0.5);
});

test('roc auc is 0 when the ranking is exactly inverted', () => {
  close(rocAuc([{ score: 0, y: 1 }, { score: 1, y: 0 }]), 0);
});

test('precision at depth reads only the top k', () => {
  close(precisionAtDepth([
    { score: 0.9, y: 1 }, { score: 0.8, y: 0 }, { score: 0.1, y: 1 },
  ], 2), 0.5);
});

test('brier rewards a confident correct probability', () => {
  close(brier([{ p: 1, y: 1 }]), 0);
  close(brier([{ p: 0, y: 1 }]), 1);
});

test('r2 is 1 for exact prediction and 0 for predicting the mean', () => {
  close(r2([{ actual: 1, pred: 1 }, { actual: 3, pred: 3 }]), 1);
  close(r2([{ actual: 1, pred: 2 }, { actual: 3, pred: 2 }]), 0);
});

test('r2 goes negative when worse than that set own mean', () => {
  const v = r2([{ actual: 1, pred: 10 }, { actual: 3, pred: 10 }]);
  assert.ok(v < 0, `expected negative, got ${v}`);
});

test('mae and rmse differ on an outlier', () => {
  const pairs = [{ actual: 0, pred: 0 }, { actual: 0, pred: 4 }];
  close(mae(pairs), 2);
  close(rmse(pairs), Math.sqrt(8));
});

test('mape reports how many rows it had to drop', () => {
  const r = mape([{ actual: 0, pred: 1 }, { actual: 2, pred: 3 }]);
  close(r.value, 0.5);
  assert.strictEqual(r.n, 1);
  assert.strictEqual(r.dropped, 1);
});

test('mape is null when nothing has a nonzero actual', () => {
  const r = mape([{ actual: 0, pred: 1 }]);
  assert.strictEqual(r.value, null);
  assert.strictEqual(r.dropped, 1);
});

test('smape is defined at zero and bounded at 2', () => {
  close(smape([{ actual: 0, pred: 0 }]), 0);
  close(smape([{ actual: 0, pred: 5 }]), 2);
});

test('poisson deviance is zero for an exact count prediction', () => {
  close(poissonDeviance([{ actual: 3, pred: 3 }]), 0, 1e-9);
  assert.ok(poissonDeviance([{ actual: 3, pred: 1 }]) > 0);
});
