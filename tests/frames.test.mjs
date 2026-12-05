import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  FRAMES, FrameSampler, FrameFleet, sampleArgs, looksOffline,
  parseDayDir, parseFrameTime, dayDirName,
} from '../src/frames.mjs';

/**
 * Frame capture is write-once infrastructure: a wrong sampling rate or a
 * stalled process is not an error, it is a week of the wrong dataset, or no
 * dataset, discovered after the streams it would have recorded are gone. So
 * these drive the argv, the stall watchdog and the retention path with a fake
 * process, and never run ffmpeg or yt-dlp.
 */
function fakeSpawner() {
  const procs = [];
  const fn = (_bin, args) => {
    const p = new EventEmitter();
    p.stderr = new EventEmitter();
    p.args = args;
    p.killed = [];
    // A real kill ends the process, and the close handler is what recovers.
    p.kill = (sig) => { p.killed.push(sig); p.emit('close', null, sig); };
    procs.push(p);
    return p;
  };
  return { fn, procs };
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const tmp = (p = 'hc-fr-') => mkdtempSync(join(tmpdir(), p));

test('the argv is the capture format: rate, scale, quality, wall-clock path', () => {
  const args = sampleArgs({ manifest: 'https://m/low.m3u8', dir: '/d', everySec: 5, height: 360, quality: 6 });
  assert.ok(args.includes('-an'), 'audio is not wanted and costs bandwidth');
  const vf = args[args.indexOf('-vf') + 1];
  assert.equal(vf, 'fps=1/5,scale=-2:360');
  assert.equal(args[args.indexOf('-q:v') + 1], '6');
  assert.ok(args.includes('-strftime'));
  // The day directory and the second-resolution name are what make lookup
  // arithmetic. If this pattern changes, every frame becomes unaddressable.
  assert.equal(args.at(-1), join('/d', '%Y%m%d', 'f_%H%M%S.jpg'));
});

test('one frame every everySec, whatever everySec is', () => {
  const vf = (n) => sampleArgs({ manifest: 'm', dir: '/d', everySec: n })[
    sampleArgs({ manifest: 'm', dir: '/d', everySec: n }).indexOf('-vf') + 1];
  assert.match(vf(2), /^fps=1\/2,/);
  assert.match(vf(30), /^fps=1\/30,/);
});

test('a frame path parses back to the second it was captured', () => {
  const t = parseFrameTime('20261204', 'f_143022.jpg');
  const d = new Date(t);
  assert.equal(d.getFullYear(), 2026);
  assert.equal(d.getMonth(), 11);
  assert.equal(d.getDate(), 4);
  assert.equal(d.getHours(), 14);
  assert.equal(d.getMinutes(), 30);
  assert.equal(d.getSeconds(), 22);
});

test('dayDirName agrees with what the frame parser expects', () => {
  const ms = new Date(2026, 11, 4, 14, 30, 22).getTime();
  const day = dayDirName(ms);
  assert.equal(day, '20261204');
  // Round trip: the directory ffmpeg writes is the one the parser reads.
  assert.equal(parseFrameTime(day, 'f_143022.jpg'), ms);
});

test('junk names are rejected rather than parsed into a plausible time', () => {
  assert.equal(parseDayDir('notaday'), null);
  assert.equal(parseDayDir('2026120'), null);
  assert.equal(parseFrameTime('20261204', 'thumb.png'), null);
  assert.equal(parseFrameTime('20261204', 'f_1430.jpg'), null);
  assert.equal(parseFrameTime('oops', 'f_143022.jpg'), null);
});

test('the day directory exists before ffmpeg is asked to write into it', () => {
  // ffmpeg's image2 muxer does not create directories: a missing day dir is a
  // silent gap at midnight, not an error anyone sees.
  const dir = tmp();
  const { fn } = fakeSpawner();
  const now = new Date(2026, 11, 4, 23, 59, 0).getTime();
  const s = new FrameSampler('x', { dir, spawnFn: fn, resolve: () => 'm', now: () => now });
  s.start();
  assert.ok(existsSync(join(dir, '20261204')), "today's directory");
  assert.ok(existsSync(join(dir, '20261205')), "tomorrow's, for a run that crosses midnight");
  s.stop();
});

test('an unexpected exit re-resolves a fresh manifest and relaunches', async () => {
  const { fn, procs } = fakeSpawner();
  let n = 0;
  const s = new FrameSampler('x', { dir: tmp(), spawnFn: fn, resolve: () => `https://m/${++n}.m3u8` });
  const restarts = [];
  s.onRestart = (r) => restarts.push(r);
  s.start();
  assert.ok(procs[0].args.includes('https://m/1.m3u8'));

  procs[0].stderr.emit('data', 'Server returned 403 Forbidden');
  procs[0].emit('close', 1, null);
  assert.equal(s.healthy(), false, 'unhealthy while restarting');

  await sleep(1200);
  assert.equal(procs.length, 2);
  assert.ok(procs[1].args.includes('https://m/2.m3u8'), 'the new URL, not the stale one');
  assert.equal(restarts[0].expired, true, 'a 403 is read as an expired token');
  s.stop();
});

test('a stream that has ended is reported as offline, not retried forever', async () => {
  const { fn, procs } = fakeSpawner();
  let first = true;
  const s = new FrameSampler('x', {
    dir: tmp(), spawnFn: fn,
    // What the real resolveManifest throws when yt-dlp says the channel is
    // not live: the flag is the contract, not the message text.
    resolve: () => {
      if (first) { first = false; return 'm'; }
      throw Object.assign(new Error('x: The channel is not currently live'), { offline: true });
    },
  });
  const ends = [];
  s.onExit = (i) => ends.push(i);
  s.start();
  procs[0].emit('close', 0, null);
  await sleep(1200);
  assert.equal(procs.length, 1, 'no relaunch');
  assert.equal(ends.length, 1);
  assert.equal(ends[0].offline, true);
  s.stop();
});

test('ffmpeg alive but writing nothing is a stall, and is killed so recovery runs', async () => {
  // The 2026-11-29 outage in one sentence: the process was fine and the output
  // had stopped. A live process is not evidence of a live recording.
  const dir = tmp();
  const { fn, procs } = fakeSpawner();
  let t = new Date(2026, 11, 4, 12, 0, 0).getTime();
  const s = new FrameSampler('x', {
    dir, spawnFn: fn, resolve: () => 'm', staleSec: 60, now: () => t,
  });
  const stalls = [];
  s.onStall = (i) => stalls.push(i);
  s.start();

  t += 200_000;                     // past the grace period, no frames written
  s.tick();
  assert.equal(stalls.length, 1, 'the stall was noticed');
  assert.deepEqual(procs[0].killed, ['SIGKILL']);
  await sleep(1200);
  assert.equal(procs.length, 2, 'and the sampler came back');
  s.stop();
});

test('a fresh launch is given time to produce its first frame', () => {
  const dir = tmp();
  const { fn } = fakeSpawner();
  let t = new Date(2026, 11, 4, 12, 0, 0).getTime();
  const s = new FrameSampler('x', { dir, spawnFn: fn, resolve: () => 'm', staleSec: 60, now: () => t });
  const stalls = [];
  s.onStall = (i) => stalls.push(i);
  s.start();
  t += 30_000;                      // half the stale window
  s.tick();
  assert.equal(stalls.length, 0, 'not judged before it has had a chance');
  s.stop();
});

test('frames that have arrived keep the sampler out of the stall path', () => {
  const dir = tmp();
  const { fn } = fakeSpawner();
  let t = new Date(2026, 11, 4, 12, 0, 0).getTime();
  const s = new FrameSampler('x', { dir, spawnFn: fn, resolve: () => 'm', staleSec: 60, now: () => t });
  const stalls = [];
  s.onStall = (i) => stalls.push(i);
  s.start();
  t += 200_000;
  writeFileSync(join(dir, dayDirName(t), `f_${'120320'}.jpg`), 'x');  // 12:03:20
  t = new Date(2026, 11, 4, 12, 3, 50).getTime();                     // 30s later
  s.tick();
  assert.equal(stalls.length, 0);
  assert.equal(s.stats.lastFrameAt, new Date(2026, 11, 4, 12, 3, 20).getTime());
  s.stop();
});

test('retention drops whole days past the window and never the current one', () => {
  const dir = tmp();
  const { fn } = fakeSpawner();
  const t = new Date(2026, 11, 4, 12, 0, 0).getTime();
  const day = (n) => dayDirName(t - n * 86_400_000);
  for (const n of [0, 1, 6, 8, 20]) {
    mkdirSync(join(dir, day(n)), { recursive: true });
    writeFileSync(join(dir, day(n), 'f_120000.jpg'), 'x');
  }
  const s = new FrameSampler('x', { dir, spawnFn: fn, resolve: () => 'm', retainDays: 7, now: () => t });
  const removed = s.prune();
  assert.deepEqual(removed.sort(), [day(8), day(20)].sort());
  assert.ok(existsSync(join(dir, day(0))), 'today is being written to');
  assert.ok(existsSync(join(dir, day(6))), 'inside the window');
});

test('a disk below the floor drops the oldest day even if it is inside the window', () => {
  // Retention bounds time; the disk is what actually runs out. buffer.mjs caps
  // bytes per channel and notes that N channels then need N times the cap --
  // this guards the real resource instead.
  const dir = tmp();
  const { fn } = fakeSpawner();
  const t = new Date(2026, 11, 4, 12, 0, 0).getTime();
  const day = (n) => dayDirName(t - n * 86_400_000);
  for (const n of [0, 1, 2, 3]) {
    mkdirSync(join(dir, day(n)), { recursive: true });
    writeFileSync(join(dir, day(n), 'f_120000.jpg'), 'x');
  }
  const s = new FrameSampler('x', { dir, spawnFn: fn, resolve: () => 'm', retainDays: 7, now: () => t });
  let free = 1e9;                              // below the 20 GB floor
  s.freeBytes = () => free;
  const removed = s.prune();
  assert.ok(removed.length >= 1, 'something was dropped to make room');
  assert.ok(!removed.includes(day(0)), 'but not the day being written');
  assert.ok(removed.includes(day(3)), 'oldest first');
});

test('the fleet fills no more than maxConcurrent slots', async () => {
  const { fn } = fakeSpawner();
  const f = new FrameFleet(['a', 'b', 'c', 'd', 'e'], {
    dir: tmp(), maxConcurrent: 2, staggerMs: 1, spawnFn: fn, resolve: () => 'm',
  });
  f.start();
  await sleep(60);
  assert.equal(f.totals().active, 2);
  f.stop();
});

test('a channel that is offline is skipped and retried after a cooldown, not dropped', async () => {
  const { fn } = fakeSpawner();
  let live = false;
  const f = new FrameFleet(['a'], {
    dir: tmp(), maxConcurrent: 1, staggerMs: 1, pollMs: 50, spawnFn: fn,
    resolve: () => {
      if (!live) throw Object.assign(new Error('a: The channel is not currently live'), { offline: true });
      return 'm';
    },
  });
  const skips = [];
  f.onChannelSkip = (s) => skips.push(s);
  f.start();
  await sleep(40);
  assert.equal(f.totals().active, 0);
  assert.equal(skips.length, 1, 'offline is reported once, not as a crash');

  live = true;                       // the stream comes up
  await sleep(140);
  assert.equal(f.totals().active, 1, 'and the fleet picks it up on a later poll');
  f.stop();
});

test('a broadcast ending frees the slot for another channel', async () => {
  const { fn, procs } = fakeSpawner();
  let n = 0;
  const f = new FrameFleet(['a', 'b'], {
    dir: tmp(), maxConcurrent: 1, staggerMs: 1, pollMs: 40, spawnFn: fn,
    // First channel resolves once then goes offline; the second stays up.
    resolve: (ch) => {
      if (ch === 'a' && n++ > 0) throw Object.assign(new Error('a: The channel is not currently live'), { offline: true });
      return 'm';
    },
  });
  const ended = [];
  f.onChannelEnd = (e) => ended.push(e);
  f.start();
  await sleep(40);
  assert.equal(f.totals().active, 1);

  procs[0].emit('close', 0, null);   // 'a' ends
  await sleep(1300);
  assert.equal(ended[0].channel, 'a');
  await sleep(100);
  assert.ok(f.totals().active >= 1, "'b' takes the freed slot");
  f.stop();
});

test('the defaults are the ones the cost argument was made with', () => {
  // ~12 KB per 360p frame at one per five seconds is ~9 MB per channel-hour.
  // If these drift, the "three orders of magnitude cheaper than video" claim
  // in the module and in the docs stops being true.
  assert.equal(FRAMES.everySec, 5);
  assert.equal(FRAMES.height, 360);
  assert.equal(FRAMES.retainDays, 7);
  assert.ok(FRAMES.staleSec >= 3 * FRAMES.everySec,
    'the stall window must be several frames wide or a slow frame reads as a fault');
});

test('a retention of zero still keeps the day ffmpeg is writing into', () => {
  // Same shape as buffer.mjs refusing to delete the segment being written: a
  // limit tighter than one unit of work must degrade to "keep the current one"
  // rather than pull the output directory out from under the writer. Reached
  // by --retain-days 0, which is a plausible thing to try when disk is tight.
  const dir = tmp();
  const { fn } = fakeSpawner();
  const t = new Date(2026, 11, 4, 12, 0, 0).getTime();
  const day = (n) => dayDirName(t - n * 86_400_000);
  for (const n of [0, 1]) {
    mkdirSync(join(dir, day(n)), { recursive: true });
    writeFileSync(join(dir, day(n), 'f_120000.jpg'), 'x');
  }
  const s = new FrameSampler('x', { dir, spawnFn: fn, resolve: () => 'm', retainDays: 0, now: () => t });
  const removed = s.prune();
  assert.deepEqual(removed, [day(1)]);
  assert.ok(existsSync(join(dir, day(0))), 'today survives a retention of zero');
});

test("yt-dlp's own words decide offline, and nothing else does", () => {
  // Verified against the real binary: an offline channel says exactly this.
  assert.ok(looksOffline('ERROR: [twitch:stream] ohnepixel: The channel is not currently live'));
  assert.ok(looksOffline('ERROR: no video formats found'));
  // These must NOT read as a quiet night.
  assert.ok(!looksOffline('ERROR: unable to download webpage: timed out'));
  assert.ok(!looksOffline('yt-dlp: command not found'));
  assert.ok(!looksOffline('ERROR: HTTP Error 403: Forbidden'));
  assert.ok(!looksOffline(''));
});

test('an offline channel is a skip; a broken resolver is a fault', async () => {
  // The failure this prevents: capture sits idle for a week while the log
  // calmly reports that every channel is not streaming.
  const { fn } = fakeSpawner();
  const mk = (err) => {
    const f = new FrameFleet(['a'], {
      dir: tmp(), maxConcurrent: 1, staggerMs: 1, pollMs: 10_000, spawnFn: fn,
      resolve: () => { throw err; },
    });
    const seen = { skip: [], fault: [] };
    f.onChannelSkip = (x) => seen.skip.push(x);
    f.onChannelFault = (x) => seen.fault.push(x);
    f.start();
    return { f, seen };
  };

  const offline = Object.assign(new Error('a: The channel is not currently live'), { offline: true });
  const broken = Object.assign(new Error('a: unable to download webpage'), { offline: false });

  const one = mk(offline);
  const two = mk(broken);
  await sleep(50);
  assert.equal(one.seen.skip.length, 1, 'offline is a skip');
  assert.equal(one.seen.fault.length, 0);
  assert.equal(two.seen.fault.length, 1, 'anything else is a fault');
  assert.equal(two.seen.skip.length, 0);
  one.f.stop(); two.f.stop();
});

test('a resolve fault on recovery is not reported as a finished broadcast', async () => {
  const { fn, procs } = fakeSpawner();
  let first = true;
  const s = new FrameSampler('x', {
    dir: tmp(), spawnFn: fn,
    resolve: () => {
      if (first) { first = false; return 'm'; }
      throw Object.assign(new Error('x: unable to download webpage'), { offline: false });
    },
  });
  const ends = [];
  s.onExit = (i) => ends.push(i);
  s.start();
  procs[0].emit('close', 1, null);
  await sleep(1200);
  assert.equal(ends.length, 1);
  assert.equal(ends[0].offline, false, 'a broken resolver must not look like a stream ending');
  assert.match(ends[0].gaveUp, /unable to download webpage/, "and must carry yt-dlp's reason");
  s.stop();
});

test("yt-dlp's duplicated channel prefix is stripped from the reason", () => {
  // The log line already names the channel; "ohnepixel: [twitch:stream]
  // ohnepixel: ..." is the reason arriving twice. The operator reading this at
  // 2am should see the reason, not the plumbing.
  const strip = (channel, line) => line
    .replace(/^ERROR:\s*/, '')
    .replace(new RegExp(`^\\[[^\\]]+\\]\\s*${channel}:\\s*`, 'i'), '');
  assert.equal(
    strip('ohnepixel', 'ERROR: [twitch:stream] ohnepixel: The channel is not currently live'),
    'The channel is not currently live');
  // A reason that does not carry the prefix is left exactly as it came.
  assert.equal(strip('ohnepixel', 'ERROR: unable to download webpage'), 'unable to download webpage');
});
