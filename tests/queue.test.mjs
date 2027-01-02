import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { enqueue, readQueue, list, approve, reject, markPosted, setState, counts } from '../src/queue.mjs';

const withQueue = (fn) => {
  const dir = mkdtempSync(join(tmpdir(), 'queue-'));
  try { return fn(join(dir, 'q.jsonl')); } finally { rmSync(dir, { recursive: true, force: true }); }
};
const candidate = (over = {}) => ({ channel: 'ohnepixel', peakAt: 1_700_000_000_000, kind: 'funny', score: 0.83, ...over });

test('a candidate starts pending and survives a read', () => withQueue((p) => {
  const row = enqueue(candidate(), p);
  assert.equal(row.state, 'pending');
  assert.equal(readQueue(p).get(row.id).state, 'pending');
  assert.deepEqual(counts(p), { pending: 1, approved: 0, rejected: 0, posted: 0, failed: 0 });
}));

test('the same moment enqueued twice collapses to one candidate', () => withQueue((p) => {
  // Two processes watching one channel, or a restart replaying the buffer,
  // must not produce two posts of the same clip.
  const a = enqueue(candidate(), p);
  const b = enqueue(candidate({ score: 0.91 }), p);
  assert.equal(a.id, b.id);
  assert.equal(readQueue(p).size, 1);
  assert.equal(readQueue(p).get(a.id).score, 0.83, 'the first record wins');
}));

test('decisions are recorded with their history', () => withQueue((p) => {
  const { id } = enqueue(candidate(), p);
  approve(id, 'good one', p);
  const r = readQueue(p).get(id);
  assert.equal(r.state, 'approved');
  assert.equal(r.note, 'good one');
  assert.equal(r.history.length, 1);
  assert.ok(r.history[0].at > 0);
}));

test('a decision can be changed, but posted is final', () => withQueue((p) => {
  const { id } = enqueue(candidate(), p);
  approve(id, null, p);
  reject(id, 'changed my mind', p);
  assert.equal(readQueue(p).get(id).state, 'rejected');

  approve(id, null, p);
  markPosted(id, { platform: 'tiktok', url: 'https://example.invalid/1' }, p);
  assert.equal(readQueue(p).get(id).state, 'posted');
  // Out in the world: the record must not be able to claim otherwise.
  assert.throws(() => reject(id, 'oops', p), /final/);
}));

test('posting without saying where is refused', () => withQueue((p) => {
  const { id } = enqueue(candidate(), p);
  assert.throws(() => markPosted(id, {}, p), /needs a platform/);
}));

test('unknown ids and states throw rather than doing nothing quietly', () => withQueue((p) => {
  enqueue(candidate(), p);
  assert.throws(() => approve('no-such-id', null, p), /no such candidate/);
  assert.throws(() => setState('ohnepixel-1700000000000', 'sideways', {}, p), /unknown state/);
}));

test('a half-written tail does not lose the records before it', () => withQueue((p) => {
  // watch.mjs appends here while it runs; a crash mid-write must cost one
  // record, not the queue.
  const { id } = enqueue(candidate(), p);
  enqueue(candidate({ peakAt: 1_700_000_050_000 }), p);
  appendFileSync(p, '{"type":"add","id":"trunc');
  const q = readQueue(p);
  assert.equal(q.size, 2);
  assert.equal(q.get(id).state, 'pending');
}));

test('a record appended after a torn tail is not glued onto it', () => withQueue((p) => {
  // A crash leaves the file ending mid-record with no newline. The next
  // append used to land on that same line, so the torn fragment and the new,
  // valid record parsed as one broken line and BOTH were lost -- an approval
  // made after a crash silently vanished.
  const { id } = enqueue(candidate(), p);
  appendFileSync(p, '{"type":"add","id":"trunc');
  approve(id, 'after the crash', p);
  const fresh = enqueue(candidate({ peakAt: 1_700_000_090_000 }), p);
  const q = readQueue(p);
  assert.equal(q.get(id).state, 'approved');
  assert.equal(q.get(id).note, 'after the crash');
  assert.ok(q.has(fresh.id), 'a candidate enqueued after the torn line survives');
}));

test('list filters by state and channel, oldest first', () => withQueue((p) => {
  const a = enqueue(candidate({ peakAt: 1000 }), p);
  enqueue(candidate({ peakAt: 2000, channel: 'kyedae' }), p);
  reject(a.id, null, p);
  assert.equal(list({ state: 'pending' }, p).length, 1);
  assert.equal(list({ channel: 'kyedae' }, p)[0].channel, 'kyedae');
  assert.equal(list({}, p)[0].peakAt, 1000);
}));

test('actionNote finds the reason after the id, the documented --reject form', async () => {
  const { actionNote } = await import('../src/queue.mjs');
  assert.equal(actionNote(['--reject', 'a-1', 'too slow']), 'too slow');
  assert.equal(actionNote(['--approve', 'a-1', 'nice']), 'nice');
  assert.equal(actionNote(['--posted', 'a-1', '--platform', 'tiktok', '--url', 'https://x', 'by hand']), 'by hand');
  assert.equal(actionNote(['--reject', 'a-1']), undefined);
  assert.equal(actionNote(['--all']), undefined);
  assert.equal(actionNote(['--state', 'failed', '--channel', 'ohnepixel']), undefined);
});

test('a decision logged after posted cannot undo it when the queue is read back', () => withQueue((p) => {
  // setState checks a snapshot, so a stale review tab can still append a reject
  // after the post record. Written raw here to reproduce that interleaving.
  const { id } = enqueue(candidate(), p);
  approve(id, undefined, p);
  markPosted(id, { platform: 'youtube', url: 'https://youtu.be/x' }, p);
  appendFileSync(p, JSON.stringify({ type: 'state', id, state: 'rejected', at: Date.now(), note: 'stale tab' }) + '\n');
  appendFileSync(p, JSON.stringify({ type: 'state', id, state: 'approved', at: Date.now() }) + '\n');
  const r = readQueue(p).get(id);
  assert.equal(r.state, 'posted');
  assert.equal(r.url, 'https://youtu.be/x');
  assert.equal(r.note, undefined);
  assert.deepEqual(r.history.map(h => h.state), ['approved', 'posted']);
  assert.equal(counts(p).posted, 1);
  assert.equal(list({ state: 'approved' }, p).length, 0, 'it must not come back up for a second upload');
}));

test('re-approving a failed clip drops the old failure text but keeps a new note', () => withQueue((p) => {
  const { id } = enqueue(candidate(), p);
  approve(id, undefined, p);
  setState(id, 'failed', { note: 'quotaExceeded' }, p);
  assert.equal(readQueue(p).get(id).note, 'quotaExceeded');
  const again = approve(id, undefined, p);
  assert.equal(again.note, undefined, 'the value returned must agree with the fold');
  assert.equal(readQueue(p).get(id).note, undefined);
  setState(id, 'failed', { note: 'uploadLimitExceeded' }, p);
  approve(id, 'retry tomorrow', p);
  assert.equal(readQueue(p).get(id).note, 'retry tomorrow');
  assert.deepEqual(readQueue(p).get(id).history.map(h => h.note), [undefined, 'quotaExceeded', undefined, 'uploadLimitExceeded', 'retry tomorrow']);
}));
