import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { StreamBuffer, COVERAGE_FLOOR } from '../src/buffer.mjs';

/**
 * These cover the run where hasanabi ended his stream 76 minutes into a
 * 90-minute session. ffmpeg exited, the prune timer kept deleting what was
 * left, and the detector kept firing on chat that outlives a broadcast. One
 * stale 4-second fragment still claimed to extend to "now", so it satisfied
 * the overlap check and `extract` cut a 1.05-second clip out of a 30-second
 * request and queued it for review as a clip.
 */

/** A segment file named the way strftime names them, with a chosen mtime. */
function seg(dir, startMs, { bytes = 100_000, mtimeMs = startMs + 4000 } = {}) {
  const d = new Date(startMs);
  const p = (n) => String(n).padStart(2, '0');
  const name = `seg_${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}` +
    `-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}.ts`;
  const path = join(dir, name);
  writeFileSync(path, Buffer.alloc(bytes));
  utimesSync(path, new Date(mtimeMs), new Date(mtimeMs));
  return path;
}

const fresh = () => mkdtempSync(join(tmpdir(), 'hypecut-buf-'));

test('a stale final segment does not claim to reach the present', () => {
  const dir = fresh();
  const b = new StreamBuffer('x', { dir });
  // Written twenty minutes ago and never touched since: the recorder is gone.
  const start = Date.now() - 20 * 60_000;
  seg(dir, start, { mtimeMs: start + 4000 });

  const [s] = b.segments();
  assert.ok(s.endMs < Date.now() - 19 * 60_000,
    `a dead segment must end when it was written, not now (ended ${Math.round((Date.now() - s.endMs) / 1000)}s ago)`);
});

test('a segment still being written does end at the present', () => {
  const dir = fresh();
  const b = new StreamBuffer('x', { dir });
  const start = Date.now() - 3000;
  seg(dir, start, { mtimeMs: Date.now() });

  const [s] = b.segments();
  assert.ok(Date.now() - s.endMs < 1000, 'a live segment still runs to now');
});

test('extract refuses a window the footage barely touches', () => {
  const dir = fresh();
  const b = new StreamBuffer('x', { dir });
  // One four-second fragment, written long ago, against a 30-second request.
  const fragStart = Date.now() - 20 * 60_000;
  seg(dir, fragStart, { mtimeMs: fragStart + 4000 });

  const out = b.extract(fragStart, fragStart + 30_000, join(dir, 'out.mp4'));
  assert.equal(out, null, 'one stale fragment is not a 30-second clip');
  assert.ok(b.lastSkip, 'and it should say why');
  assert.ok(b.lastSkip.haveMs < 30_000 * COVERAGE_FLOOR);
});

test('extract accepts a window the footage really covers', () => {
  const dir = fresh();
  const b = new StreamBuffer('x', { dir });
  const base = Date.now() - 60_000;
  for (let i = 0; i < 9; i++) seg(dir, base + i * 4000, { mtimeMs: base + (i + 1) * 4000 });

  const got = b.extract(base, base + 30_000, join(dir, 'out.mp4'));
  // A promise, not null: ffmpeg is actually invoked, so only the decision to
  // proceed is asserted here.
  assert.ok(got && typeof got.then === 'function', 'nine segments cover thirty seconds');
  got.catch(() => {});   // no real media behind these files
});

test('an empty buffer refuses with a reason', () => {
  const b = new StreamBuffer('x', { dir: fresh() });
  assert.equal(b.extract(Date.now() - 30_000, Date.now(), '/tmp/none.mp4'), null);
  assert.match(b.lastSkip.reason, /no segments/);
});

test('healthy() is false once the recorder has exited', () => {
  const b = new StreamBuffer('x', { dir: fresh() });
  assert.equal(b.healthy(), false, 'a buffer that was never started is not healthy');
  b.proc = {};
  assert.equal(b.healthy(), true);
  b.exited = { code: 1, at: Date.now() };
  assert.equal(b.healthy(), false);
});
