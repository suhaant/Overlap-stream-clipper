import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { StreamBuffer, looksLikeExpiredToken, restartDelayMs } from '../src/buffer.mjs';

/**
 * Twitch's signed manifest URL expires after hours. ffmpeg then exits, and the
 * recorder used to stay dead for the rest of the run. These drive the restart
 * path with a fake process so no ffmpeg or yt-dlp is needed.
 */
function fakeSpawner() {
  const procs = [];
  const fn = (_bin, args) => {
    const p = new EventEmitter();
    p.stderr = new EventEmitter();
    p.kill = () => {};
    p.args = args;
    procs.push(p);
    return p;
  };
  return { fn, procs };
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const mk = (opts) => new StreamBuffer('x', { dir: mkdtempSync(join(tmpdir(), 'hc-rs-')), ...opts });

test('delay doubles and is capped', () => {
  assert.deepEqual([0, 1, 2, 3].map(restartDelayMs), [1000, 2000, 4000, 8000]);
  assert.equal(restartDelayMs(20), 30000);
});

test('expired-token stderr is recognised, ordinary noise is not', () => {
  assert.ok(looksLikeExpiredToken('HTTP error 403 Forbidden'));
  assert.ok(looksLikeExpiredToken('Server returned 401 Unauthorized'));
  assert.ok(!looksLikeExpiredToken('Connection reset by peer'));
  assert.ok(!looksLikeExpiredToken(''));
});

test('an unexpected exit re-resolves the manifest and relaunches ffmpeg on the new URL', async () => {
  const { fn, procs } = fakeSpawner();
  let n = 0;
  const b = mk({ spawnFn: fn, resolve: () => `https://m/${++n}.m3u8` });
  const restarts = [];
  b.onRestart = r => restarts.push(r);
  b.start();
  assert.ok(procs[0].args.includes('https://m/1.m3u8'));

  procs[0].stderr.emit('data', 'Server returned 403 Forbidden');
  procs[0].emit('close', 1, null);
  assert.equal(b.healthy(), false, 'unhealthy during the restart gap');

  await sleep(1200);
  assert.equal(procs.length, 2, 'a second ffmpeg was started');
  assert.ok(procs[1].args.includes('https://m/2.m3u8'), 'it must use the re-resolved URL, not the dead one');
  assert.equal(b.healthy(), true);
  assert.equal(restarts[0].expired, true);
  b.stop();
});

test('if the manifest cannot be re-resolved the stream is over: give up at once', async () => {
  const { fn, procs } = fakeSpawner();
  let calls = 0;
  const b = mk({ spawnFn: fn, resolve: () => { if (++calls > 1) throw new Error('offline'); return 'u'; } });
  const exits = [];
  b.onExit = e => exits.push(e);
  b.start();
  procs[0].emit('close', 1, null);
  await sleep(1200);
  assert.equal(procs.length, 1, 'no relaunch');
  assert.match(exits[0].gaveUp, /could not re-resolve/);
  assert.equal(b.healthy(), false);
  b.stop();
});

test('stop() cancels a pending restart and a SIGINT exit is not a death', async () => {
  const { fn, procs } = fakeSpawner();
  const b = mk({ spawnFn: fn, resolve: () => 'u' });
  b.start();
  procs[0].emit('close', null, 'SIGINT');
  assert.equal(b.exited, null);
  procs[0].emit('close', 1, null);
  b.stop();
  await sleep(1200);
  assert.equal(procs.length, 1, 'stopped buffers do not come back');
});

test('restarts are bounded when ffmpeg keeps dying young', async () => {
  const { fn, procs } = fakeSpawner();
  const b = mk({ spawnFn: fn, resolve: () => 'u', maxRestarts: 1 });
  const exits = [];
  b.onExit = e => exits.push(e);
  b.start();
  procs[0].emit('close', 1, null);
  await sleep(1200);
  procs[1].emit('close', 1, null);
  assert.equal(exits.length, 1);
  assert.equal(exits[0].gaveUp, 'too many restarts');
  b.stop();
});
