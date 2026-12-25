import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { enqueue, readQueue, approve, reject, markPosted } from '../src/queue.mjs';
import { reviewStats, wilson, firstDecision } from '../src/reviewstats.mjs';

const row = (channel, decisions, over = {}) => ({
  id: `${channel}-${Math.random()}`, channel, at: 1_000_000, state: decisions.at(-1)?.[0] ?? 'pending',
  history: decisions.map(([state, at]) => ({ state, at })), ...over,
});
const many = (channel, kept, dropped) => [
  ...Array.from({ length: kept }, () => row(channel, [['approved', 1_060_000]])),
  ...Array.from({ length: dropped }, () => row(channel, [['rejected', 1_060_000]])),
];

test('wilson stays inside [0,1] at the extremes and widens at small n', () => {
  const [lo0, hi0] = wilson(0, 10), [lo1, hi1] = wilson(10, 10);
  assert.equal(lo0, 0); assert.ok(hi0 > 0 && hi0 < 0.4);
  assert.equal(hi1, 1); assert.ok(lo1 > 0.6 && lo1 < 1);
  const w = (n) => { const [a, b] = wilson(n / 2, n); return b - a; };
  assert.ok(w(10) > w(100));
  assert.deepEqual(wilson(0, 0), [0, 0]);
});

test('a group under the floor reports counts and no rate', () => {
  const s = reviewStats(many('small', 5, 1));
  assert.equal(s.byChannel.small.decided, 6);
  assert.equal(s.byChannel.small.measured, false);
  assert.equal(s.byChannel.small.rate, null);
  assert.equal(s.byChannel.small.ci, null);
});

test('pooled is weighted by decisions, and a deep channel gets a rate with an interval', () => {
  const s = reviewStats([...many('deep', 30, 10), ...many('thin', 0, 5)]);
  assert.equal(s.byChannel.deep.measured, true);
  assert.equal(s.byChannel.deep.rate, 0.75);
  assert.ok(s.byChannel.deep.ci[0] < 0.75 && s.byChannel.deep.ci[1] > 0.75);
  assert.equal(s.pooled.decided, 45);
  assert.equal(s.pooled.rate, 30 / 45, 'not the mean of 0.75 and 0');
  assert.equal(s.byChannel.thin.rate, null);
});

test('only the first decision counts; a revision is reported, not double-counted', () => {
  const r = row('a', [['approved', 1_100_000], ['rejected', 1_200_000], ['approved', 1_300_000]]);
  assert.equal(firstDecision(r).state, 'approved');
  const s = reviewStats([r], { minEvents: 1 });
  assert.equal(s.pooled.decided, 1);
  assert.equal(s.pooled.approved, 1);
  assert.equal(s.revised, 1);
});

test('approved then posted or failed still counts as approved, and undecided rows are only pending', () => {
  const posted = row('a', [['approved', 1_100_000], ['posted', 1_200_000]]);
  const failed = row('a', [['approved', 1_100_000], ['failed', 1_200_000]]);
  const waiting = row('a', [], { state: 'pending', at: 400_000 });
  const s = reviewStats([posted, failed, waiting], { minEvents: 1, now: 1_000_000 });
  assert.equal(s.pooled.approved, 2);
  assert.equal(s.pooled.decided, 2);
  assert.equal(s.revised, 0);
  assert.equal(s.pending, 1);
  assert.equal(s.oldestPendingMs, 600_000);
});

test('latency is decision time minus enqueue time, with percentiles and no spread', () => {
  const rows = [10, 20, 30, 40, 1000].map(sec => row('a', [['approved', 1_000_000 + sec * 1000]]));
  const s = reviewStats(rows, { minEvents: 1 });
  assert.equal(s.latencyMs.n, 5);
  assert.equal(s.latencyMs.p50, 30_000);
  assert.equal(s.latencyMs.p90, 1_000_000);
  // The CLAUDE.md trap: a spread into Math.* overflows the stack on big arrays.
  const big = Array.from({ length: 300_000 }, () => row('a', [['approved', 1_060_000]]));
  assert.equal(reviewStats(big, { minEvents: 1 }).latencyMs.n, 300_000);
});

test('days group by the day of the decision in UTC, sorted', () => {
  const d = (iso) => Date.parse(iso);
  const s = reviewStats([
    row('a', [['approved', d('2026-12-02T00:00:01Z')]]),
    row('a', [['rejected', d('2026-12-01T23:59:59Z')]]),
  ], { minEvents: 1 });
  assert.deepEqual(Object.keys(s.byDay), ['2026-12-01', '2026-12-02']);
  assert.equal(s.byDay['2026-12-01'].rejected, 1);
});

test('end to end against a real queue file, via the CLI', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rs-'));
  try {
    const p = join(dir, 'data', 'queue.jsonl');
    const a = enqueue({ channel: 'x', peakAt: 1, source: 'model' }, p);
    const b = enqueue({ channel: 'x', peakAt: 2, source: 'model' }, p);
    enqueue({ channel: 'x', peakAt: 3, source: 'heuristic' }, p);
    approve(a.id, undefined, p); reject(b.id, 'slow', p); markPosted(a.id, { platform: 'youtube' }, p);
    const s = reviewStats([...readQueue(p).values()], { minEvents: 1 });
    assert.equal(s.pooled.decided, 2);
    assert.equal(s.bySource.model.approved, 1);
    assert.equal(s.pending, 1);
    const out = execFileSync('node', [new URL('../tools/review-stats.mjs', import.meta.url).pathname], { cwd: dir, encoding: 'utf8' });
    assert.match(out, /1\/2 approved/);
    assert.match(out, /not a measurement/, 'default floor of 25 hides the rate');
    assert.throws(() => execFileSync('node', [new URL('../tools/review-stats.mjs', import.meta.url).pathname, '--min', 'abc'], { cwd: dir, stdio: 'pipe' }));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('byModel keeps weights apart, and does not fold unrecorded rows into the current model', () => {
  const rows = [
    row('a', [['approved', 1_060_000]], { model: 'f@old', threshold: 0.2 }),
    row('a', [['rejected', 1_060_000]], { model: 'f@old', threshold: 0.2 }),
    row('a', [['approved', 1_060_000]], { model: 'f@new', threshold: 0.3 }),
    row('a', [['approved', 1_060_000]], { source: 'heuristic' }),
    row('a', [['rejected', 1_060_000]], { source: 'model' }),
  ];
  const s = reviewStats(rows, { minEvents: 1 });
  assert.deepEqual(Object.keys(s.byModel).sort(), ['f@new', 'f@old', 'heuristic', 'unknown']);
  assert.equal(s.byModel['f@old'].decided, 2);
  assert.equal(s.byModel['f@old'].approved, 1);
  assert.equal(s.byModel.unknown.rejected, 1, 'a model-source row queued before provenance was recorded');
});

test('enqueue persists model and threshold, and the CLI prints a by-model group', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rs-'));
  try {
    const p = join(dir, 'data', 'queue.jsonl');
    const a = enqueue({ channel: 'x', peakAt: 1, source: 'model', model: 'f@t', threshold: 0.31 }, p);
    approve(a.id, undefined, p);
    const stored = readQueue(p).get(a.id);
    assert.equal(stored.model, 'f@t');
    assert.equal(stored.threshold, 0.31);
    const out = execFileSync('node', [new URL('../tools/review-stats.mjs', import.meta.url).pathname, '--min', '1'], { cwd: dir, encoding: 'utf8' });
    assert.match(out, /by model\n\s+f@t/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
