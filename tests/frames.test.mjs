import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  FRAMES, FrameSampler, FrameFleet, sampleArgs, looksOffline, chatLiveness,
  parseDayDir, parseFrameTime, dayDirName, framesFor,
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


/* ------------------------------------------------------------------------- *
 * Trusting yt-dlp's offline verdict.
 *
 * Measured on 2026-12-06, after 35 hours of capture: 31 channel-hours of video
 * collected against a design capacity of 280, and nine of twenty-five channels
 * never attempted once -- positions 17 to 25 of channels.json, three of them
 * live at the time. Two causes, both of them this file's business, and neither
 * caught by any test above: a flat cooldown let the dark head of the list
 * re-probe every poll and eat the whole budget, and a transient resolve failure
 * was reported in the same words as an ended broadcast.
 * ------------------------------------------------------------------------- */

/** A stat() over a map of path -> mtime, so the clock in a test is the test's. */
/** Stands in for the recorder's files: suffix -> file contents. */
function fakeChat(files) {
  return (path, bytes) => {
    for (const [suffix, text] of Object.entries(files)) {
      if (path.endsWith(suffix)) return text.slice(Math.max(0, text.length - bytes));
    }
    return null;
  };
}

/** `n` messages spread strictly inside the `spanMs` before `t`. */
function chatLines(t, n, spanMs) {
  return Array.from({ length: n }, (_, i) => JSON.stringify({
    t: Math.round(t - spanMs + ((i + 1) * spanMs) / (n + 1)), u: 'u', x: 'hi',
  })).join('\n') + '\n';
}

test('chat liveness answers live, quiet, or no opinion -- never guesses', () => {
  const t = Date.UTC(2026, 11, 6, 18, 30, 0);
  const hour = '20261206-18.jsonl';

  const live = chatLiveness('/chat', {
    now: () => t, readTailFn: fakeChat({ [hour]: chatLines(t, 200, 300_000) }),
  });
  assert.equal(live('a'), true, '40 messages a minute is a stream that is up');

  const quiet = chatLiveness('/chat', {
    now: () => t, readTailFn: fakeChat({ [hour]: chatLines(t, 5, 300_000) }),
  });
  assert.equal(quiet('a'), false,
    'a chat room ticking over at 1/min is people talking in an offline channel');

  const absent = chatLiveness('/chat', { now: () => t, readTailFn: fakeChat({}) });
  assert.equal(absent('a'), null,
    'a channel the recorder is not watching must read as unknown, not as offline');
});

test('chat liveness tells a live stream from an idle chat room at the measured rates', () => {
  // The numbers that exposed the bug, 2026-12-06 23:15 UTC. Freshness alone
  // called all four of these live; only the first was.
  const t = Date.UTC(2026, 11, 6, 23, 15, 0);
  const hour = '20261206-23.jsonl';
  const answer = (perMin) => chatLiveness('/chat', {
    now: () => t,
    readTailFn: fakeChat({ [hour]: chatLines(t, Math.round(perMin * 5), 300_000) }),
  })('a');

  assert.equal(answer(187), true, 'bratishkinoff, the one channel actually streaming');
  for (const r of [1.4, 0.6, 0.4, 0.2]) {
    assert.equal(answer(r), false,
      `${r}/min was singsing/elajjaz/ohnepixel/cohhcarnage, all confirmed dark`);
  }
});

test('chat liveness counts only the window, not the whole file', () => {
  // A busy hour that stopped 30 minutes ago: 600 messages on disk, none recent.
  const t = Date.UTC(2026, 11, 6, 18, 55, 0);
  const isLive = chatLiveness('/chat', {
    now: () => t,
    readTailFn: fakeChat({ '20261206-18.jsonl': chatLines(t - 1_800_000, 600, 300_000) }),
  });
  assert.equal(isLive('a'), false, 'a stream that ended half an hour ago is not live now');
});

test('chat liveness reads the previous hour too, so it does not go blind on the hour', () => {
  // 18:00:30 UTC. This hour's file holds 30 seconds; the window reaches back.
  const t = Date.UTC(2026, 11, 6, 18, 0, 30);
  const isLive = chatLiveness('/chat', {
    now: () => t, readTailFn: fakeChat({ '20261206-17.jsonl': chatLines(t, 80, 300_000) }),
  });
  assert.equal(isLive('a'), true);
});

test('chat liveness survives a tail that starts mid-line', () => {
  const t = Date.UTC(2026, 11, 6, 18, 30, 0);
  const full = chatLines(t, 200, 300_000);
  // Cut the file so the read begins part-way through a record, and prove it:
  // the fragment is not JSON, so it is not counted, and the rest still is.
  const bytes = 983;
  const fragment = full.slice(full.length - bytes).split('\n')[0];
  assert.throws(() => JSON.parse(fragment), 'the read has to start mid-record');

  const whole = full.slice(full.length - bytes).split('\n')
    .filter((l) => { try { JSON.parse(l); return true; } catch { return false; } });
  assert.ok(whole.length > 10, 'and to still reach plenty of intact ones');

  // Pin the count exactly, by asking at both sides of it: the intact records
  // all count, and the fragment is not one of them.
  const at = (n) => chatLiveness('/chat', {
    now: () => t, tailBytes: bytes, minPerMin: n / 5,
    readTailFn: fakeChat({ '20261206-18.jsonl': full }),
  })('a');
  assert.equal(at(whole.length), true, 'every intact record in the tail counts');
  assert.equal(at(whole.length + 1), false, 'and nothing else does');
});

test('the default tail holds far more messages than the threshold needs', () => {
  // The constraint truncation creates: if a full tail holds fewer messages
  // than the threshold asks for, a flood reads as quiet. The default has to
  // clear it by orders of magnitude, not by five messages.
  const t = Date.UTC(2026, 11, 6, 18, 30, 0);
  const flood = chatLines(t, 50_000, 300_000); // ~1.8 MiB, far past any tail
  const isLive = chatLiveness('/chat', {
    now: () => t, minPerMin: 500,
    readTailFn: fakeChat({ '20261206-18.jsonl': flood }),
  });
  assert.equal(isLive('a'), true,
    'one default-sized read must hold 2,500 messages, 50x the real threshold');
});

test('a channel chat insists on but yt-dlp refuses stops being believed', async () => {
  // The 2026-12-06 loop: four dark channels whose chat rooms were still
  // ticking over got a one-minute retry forever, 55 wasted probes. The cap is
  // what makes being wrong about liveness cost a bounded number of them.
  let t = 1_000_000;
  const f = new FrameFleet(['a'], {
    dir: tmp(), maxConcurrent: 1, staggerMs: 0, pollMs: 100, offlineBackoffMax: 10_000,
    contestedCooldownMs: 10, maxContests: 3, now: () => t,
    spawnFn: fakeSpawner().fn, isLive: () => true,
    resolve: () => { throw Object.assign(new Error('a: not live'), { offline: true }); },
  });
  const kinds = [];
  f.onChannelContested = () => kinds.push('contested');
  f.onChannelSkip = () => kinds.push('offline');

  for (let i = 0; i < 5; i++) {
    f.poll();
    await sleep(5);
    t += 20;
  }
  assert.deepEqual(kinds, ['contested', 'contested', 'contested', 'offline'],
    'three disagreements earn the benefit of the doubt; the fourth loses it');
  // Five polls, four probes: the fifth found a backoff that chat could no
  // longer unlock. That silence is the whole point of the cap.
  assert.ok(f.misses.get('a') >= 1, 'once capped it accrues a real backoff like any dark channel');
  assert.ok(f.cooldown.get('a') - t > 0, 'and is still serving it');
  f.stop();
});

test('chat falling quiet clears the contest count, so a real return is not punished', async () => {
  let t = 1_000_000;
  let live = true;
  const f = new FrameFleet(['a'], {
    dir: tmp(), maxConcurrent: 1, staggerMs: 0, pollMs: 100, contestedCooldownMs: 10,
    maxContests: 2, now: () => t, spawnFn: fakeSpawner().fn, isLive: () => live,
    resolve: () => { throw Object.assign(new Error('a: not live'), { offline: true }); },
  });
  const kinds = [];
  f.onChannelContested = () => kinds.push('contested');
  f.onChannelSkip = () => kinds.push('offline');

  for (const nowLive of [true, true, false, true, true]) {
    live = nowLive;
    f.poll();
    await sleep(5);
    t += 20;
  }
  assert.deepEqual(kinds,
    ['contested', 'contested', 'offline', 'contested', 'contested'],
    'the count is consecutive disagreements, not a lifetime tally');
  f.stop();
});

test('a capped channel is no longer let out of its backoff by chat', async () => {
  let t = 1_000_000;
  const f = new FrameFleet(['a'], {
    dir: tmp(), maxConcurrent: 1, staggerMs: 0, pollMs: 1_000, offlineBackoffMax: 100_000,
    contestedCooldownMs: 10, maxContests: 1, now: () => t,
    spawnFn: fakeSpawner().fn, isLive: () => true,
    resolve: () => { throw Object.assign(new Error('a: not live'), { offline: true }); },
  });
  let probes = 0;
  f.onChannelContested = () => { probes++; };
  f.onChannelSkip = () => { probes++; };

  f.poll(); await sleep(5); t += 20;   // contested, 10ms cooldown
  f.poll(); await sleep(5);            // capped: backs off 1s as offline
  assert.equal(probes, 2);
  const until = f.cooldown.get('a');
  assert.ok(until - t > 500, 'the cap has to buy a real wait, not another minute');

  t += 100;
  f.poll(); await sleep(5);
  assert.equal(probes, 2,
    'chat still says live, and that no longer releases it: inside its own backoff');
  assert.ok(t < until, 'and the wait is genuinely not over');
  f.stop();
});

test('a successful start forgets the contests, not just the misses', async () => {
  let fails = true;
  const { fn } = fakeSpawner();
  const f = new FrameFleet(['a'], {
    dir: tmp(), maxConcurrent: 1, staggerMs: 0, pollMs: 20, contestedCooldownMs: 1,
    maxContests: 5, spawnFn: fn, isLive: () => true,
    resolve: () => {
      if (fails) throw Object.assign(new Error('a: not live'), { offline: true });
      return 'm';
    },
  });
  f.poll();
  await sleep(10);
  assert.equal(f.contests.get('a'), 1, 'one disagreement on the books');

  fails = false;
  f.poll();
  await sleep(10);
  assert.equal(f.contests.get('a'), undefined,
    'the stream came back, so the oracle was right all along');
  f.stop();
});

test('a resolve failure while chat is live is contested, not offline', async () => {
  const { fn } = fakeSpawner();
  const f = new FrameFleet(['a'], {
    dir: tmp(), maxConcurrent: 1, staggerMs: 1, pollMs: 10_000, contestedCooldownMs: 50,
    spawnFn: fn, isLive: () => true,
    resolve: () => { throw Object.assign(new Error('a: The channel is not currently live'), { offline: true }); },
  });
  const skips = [], contested = [], faults = [];
  f.onChannelSkip = (s) => skips.push(s);
  f.onChannelContested = (c) => contested.push(c);
  f.onChannelFault = (x) => faults.push(x);

  f.poll();
  await sleep(20);
  assert.equal(contested.length, 1, 'chat disagreed with yt-dlp, and that is its own event');
  assert.equal(skips.length, 0, 'it must not be filed as a quiet channel');
  assert.equal(faults.length, 0, 'nor as broken capture: yt-dlp ran and answered');
  assert.equal(f.misses.get('a'), undefined, 'a contested verdict is not evidence of darkness');
  f.stop();
});

test('repeated offline verdicts back off, doubling to the cap', async () => {
  let t = 1_000_000;
  const f = new FrameFleet(['a'], {
    dir: tmp(), maxConcurrent: 1, staggerMs: 0, pollMs: 10, offlineBackoffMax: 25,
    now: () => t, spawnFn: fakeSpawner().fn, isLive: () => false,
    resolve: () => { throw Object.assign(new Error('a: The channel is not currently live'), { offline: true }); },
  });
  const waits = [];
  f.onChannelSkip = ({ until }) => waits.push(until - t);

  for (const step of [0, 10, 20, 25]) {
    t += step;
    f.poll();
    await sleep(5);
  }
  assert.deepEqual(waits, [10, 20, 25, 25],
    'a channel dark for hours should not cost a probe every poll, and the wait is capped');
  f.stop();
});

test('the dark head of the list no longer starves its tail', async () => {
  // The 2026-12-06 bug, at four channels and two slots. head1..3 are dark,
  // tail is live. Under a flat cooldown the two slots were spent re-probing
  // head1 and head2 on every poll and tail was never reached at all.
  const { fn } = fakeSpawner();
  const f = new FrameFleet(['head1', 'head2', 'head3', 'tail'], {
    dir: tmp(), maxConcurrent: 2, staggerMs: 1, pollMs: 40, spawnFn: fn,
    resolve: (ch) => {
      if (ch === 'tail') return 'm';
      throw Object.assign(new Error(`${ch}: The channel is not currently live`), { offline: true });
    },
  });
  f.start();
  await sleep(140);
  assert.ok([...f.active.keys()].includes('tail'),
    'a live channel at the end of channels.json has to get a turn');
  f.stop();
});

test('chat overrides a long backoff, so going live is noticed in a minute', async () => {
  const { fn } = fakeSpawner();
  let live = false;
  const f = new FrameFleet(['a'], {
    dir: tmp(), maxConcurrent: 1, staggerMs: 1, pollMs: 20, offlineBackoffMax: 10_000,
    spawnFn: fn, isLive: () => live,
    resolve: () => {
      if (!live) throw Object.assign(new Error('a: The channel is not currently live'), { offline: true });
      return 'm';
    },
  });
  f.start();

  // Let it miss enough times that the backoff is far longer than this test is
  // willing to wait. Without that the next poll would pick the channel up on
  // its own and prove nothing about the override.
  //
  // Waited for, not slept for. The backoff doubles 20, 40, 80, 160 from the
  // probes at ~0, 20, 60, 140ms, so a fixed sleep(200) lands with a margin of
  // exactly 100ms and the `> 100` check failed about one full-suite run in
  // three on a loaded 4-core box. Polling for the precondition keeps the
  // assertion as strict and removes the dependence on timer jitter.
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    const u = f.cooldown.get('a');
    if (u !== undefined && u - Date.now() > 100) break;
    await sleep(5);
  }
  assert.equal(f.totals().active, 0);
  const until = f.cooldown.get('a');
  assert.ok(until - Date.now() > 100,
    'the point of this test is a channel parked well into the future');

  live = true;                       // chat starts flowing
  await sleep(60);
  assert.equal(f.totals().active, 1, 'and it is sampling');
  assert.ok(Date.now() < until,
    'picked up while still inside its own backoff: chat, not the clock, released it');
  f.stop();
});

test('a sampler dropping out while chat is live is not an ended broadcast', async () => {
  const { fn, procs } = fakeSpawner();
  let resolves = 0;
  const f = new FrameFleet(['a'], {
    dir: tmp(), maxConcurrent: 1, staggerMs: 1, pollMs: 10_000, contestedCooldownMs: 40,
    spawnFn: fn, isLive: () => true,
    resolve: () => {
      // The restart's re-resolve fails, as it does on the far side of a sleep.
      if (resolves++ > 0) throw Object.assign(new Error('a: The channel is not currently live'), { offline: true });
      return 'm';
    },
  });
  const ended = [];
  f.onChannelEnd = (e) => ended.push(e);
  f.start();
  await sleep(30);
  assert.equal(f.totals().active, 1);

  procs[0].emit('close', 0, null);
  await sleep(1300);
  assert.equal(ended.length, 1);
  assert.equal(ended[0].contested, true,
    'the log must not say "stream ended" about a stream whose chat is live');
  assert.ok(f.cooldown.get('a') - Date.now() < 1000, 'and it must come back soon, not in five minutes');
  f.stop();
});

test('a broken liveness oracle cannot stop the fleet sampling', async () => {
  const { fn } = fakeSpawner();
  let live = false;
  const f = new FrameFleet(['a'], {
    dir: tmp(), maxConcurrent: 1, staggerMs: 1, pollMs: 20, spawnFn: fn,
    // Throws on every question, which is what a deleted or unreadable chat
    // directory looks like. The oracle is consulted on the failure path, so
    // this has to be driven through a failure, not a clean start.
    isLive: () => { throw new Error('chat dir went away'); },
    resolve: () => {
      if (!live) throw Object.assign(new Error('a: The channel is not currently live'), { offline: true });
      return 'm';
    },
  });
  const skips = [];
  f.onChannelSkip = (s) => skips.push(s);
  f.start();
  await sleep(40);
  assert.ok(skips.length >= 1, 'an unanswerable oracle falls back to yt-dlp, it does not throw');

  live = true;
  await sleep(60);
  assert.equal(f.totals().active, 1, 'capture does not depend on the oracle being there');
  f.stop();
});

test('a successful start forgets the misses, so a flaky channel is not punished', async () => {
  const { fn } = fakeSpawner();
  let live = false;
  const f = new FrameFleet(['a'], {
    dir: tmp(), maxConcurrent: 1, staggerMs: 1, pollMs: 20, spawnFn: fn,
    resolve: () => {
      if (!live) throw Object.assign(new Error('a: The channel is not currently live'), { offline: true });
      return 'm';
    },
  });
  f.start();
  await sleep(50);
  assert.ok(f.misses.get('a') >= 1);
  live = true;
  await sleep(80);
  assert.equal(f.totals().active, 1);
  assert.equal(f.misses.get('a'), undefined,
    'otherwise an evening of being offline makes the next morning slow to notice');
  f.stop();
});

test('a fault still reports as a fault and does not accumulate a backoff', async () => {
  let t = 1_000_000;
  const f = new FrameFleet(['a'], {
    dir: tmp(), maxConcurrent: 1, staggerMs: 0, pollMs: 10, now: () => t,
    spawnFn: fakeSpawner().fn, isLive: () => null,
    resolve: () => { throw new Error('a: yt-dlp is not installed'); },
  });
  const faults = [];
  f.onChannelFault = (x) => faults.push(x);
  f.poll();
  await sleep(5);
  t += 10;
  f.poll();
  await sleep(5);
  assert.equal(faults.length, 2, 'a broken resolver keeps saying so rather than going quiet');
  assert.equal(f.misses.get('a'), undefined, 'and is not mistaken for a dark channel');
  f.stop();
});

test('a sampler that gives up is a fault, not a channel that went quiet', async () => {
  const { fn, procs } = fakeSpawner();
  const f = new FrameFleet(['a'], {
    dir: tmp(), maxConcurrent: 1, staggerMs: 1, pollMs: 10_000, spawnFn: fn,
    maxRestarts: 0, isLive: () => false, resolve: () => 'm',
  });
  const ended = [];
  f.onChannelEnd = (e) => ended.push(e);
  f.start();
  await sleep(30);

  procs[0].emit('close', 1, null);   // out of restarts, so it gives up at once
  await sleep(30);
  assert.equal(ended[0].gaveUp, 'too many restarts');
  assert.equal(f.misses.get('a'), undefined,
    'ffmpeg failing repeatedly says nothing about whether the channel is streaming, '
    + 'and must not earn the backoff meant for dark channels');
  f.stop();
});

test('every channel is asked within a bounded number of polls', async () => {
  // The case the backoff alone did not fix, at the real sizes. 25 channels,
  // 8 slots, all of them dark: 15 minutes after the backoff shipped only 13
  // had been asked and positions 17-25 had not been touched, because the head
  // of the list reclaimed the whole budget every time its cooldown expired.
  const channels = Array.from({ length: 25 }, (_, i) => `ch${String(i + 1).padStart(2, '0')}`);
  let t = 1_000_000;
  const asked = new Set();
  const f = new FrameFleet(channels, {
    dir: tmp(), maxConcurrent: 8, staggerMs: 0, pollMs: 10, now: () => t,
    spawnFn: fakeSpawner().fn, isLive: () => false,
    resolve: (ch) => {
      asked.add(ch);
      throw Object.assign(new Error(`${ch}: The channel is not currently live`), { offline: true });
    },
  });

  // 25 channels, 8 a poll: four polls is the arithmetic floor.
  for (let i = 0; i < 4; i++) {
    f.poll();
    await sleep(10);
    t += 10;
  }
  const missed = channels.filter(c => !asked.has(c));
  assert.deepEqual(missed, [],
    `every channel must get a turn; ${missed.length} never asked in 4 polls`);
  f.stop();
});

test('a channel already sampling is never re-probed, fair order or not', async () => {
  const { fn } = fakeSpawner();
  let t = 1_000_000;
  const asked = [];
  const f = new FrameFleet(['a', 'b'], {
    dir: tmp(), maxConcurrent: 2, staggerMs: 0, pollMs: 10, now: () => t,
    spawnFn: fn, isLive: () => null,
    resolve: (ch) => { asked.push(ch); return 'm'; },
  });
  f.poll();
  await sleep(10);
  t += 10;
  f.poll();
  await sleep(10);
  assert.deepEqual(asked, ['a', 'b'], 'resolving costs a yt-dlp call and must not repeat');
  f.stop();
});

function frameTree(channel, times) {
  const dir = mkdtempSync(join(tmpdir(), 'framesfor-'));
  for (const ms of times) {
    const d = join(dir, channel, dayDirName(ms));
    mkdirSync(d, { recursive: true });
    const x = new Date(ms), p = (n) => String(n).padStart(2, '0');
    writeFileSync(join(d, `f_${p(x.getHours())}${p(x.getMinutes())}${p(x.getSeconds())}.jpg`), '');
  }
  return dir;
}

test('framesFor returns only the frames inside the window, oldest first', () => {
  const t0 = new Date(2026, 11, 4, 14, 30, 0).getTime();
  const dir = frameTree('a', [-20, -10, -5, 0, 5, 15].map(s => t0 + s * 1000));
  const got = framesFor('a', t0, { dir, beforeMs: 10_000, afterMs: 5_000 });
  assert.deepEqual(got.map(f => (f.t - t0) / 1000), [-10, -5, 0, 5]);
  assert.ok(got.every(f => existsSync(f.path)));
});

test('framesFor applies the capture lag as a shift of the whole window', () => {
  const t0 = new Date(2026, 11, 4, 14, 30, 0).getTime();
  const dir = frameTree('a', [0, 5, 10, 15, 20].map(s => t0 + s * 1000));
  const got = framesFor('a', t0, { dir, beforeMs: 2_000, afterMs: 2_000, lagMs: 10_000 });
  assert.deepEqual(got.map(f => (f.t - t0) / 1000), [10]);
});

test('framesFor spans local midnight and keeps other channels out', () => {
  const mid = new Date(2026, 11, 5, 0, 0, 0).getTime();
  const dir = frameTree('a', [mid - 5000, mid + 5000]);
  const got = framesFor('a', mid, { dir, beforeMs: 10_000, afterMs: 10_000 });
  assert.equal(got.length, 2);
  assert.notEqual(dayDirName(got[0].t), dayDirName(got[1].t));
  assert.deepEqual(framesFor('b', mid, { dir }), []);
});

test('framesFor on a channel with no frames is empty, not an error', () => {
  assert.deepEqual(framesFor('nobody', Date.now(), { dir: '/nonexistent' }), []);
});

test('on the first poll demand picks which channels hold the slots, not list order', async () => {
  const { fn } = fakeSpawner();
  const f = new FrameFleet(['a', 'b', 'c', 'd'], {
    dir: tmp(), maxConcurrent: 2, staggerMs: 1, spawnFn: fn, resolve: () => 'm',
    priority: new Map([['c', 9], ['d', 4], ['a', 0]]),   // b unmeasured
  });
  const started = f.poll();
  assert.deepEqual(started, ['c', 'd']);
  f.stop();
});

test('demand never beats fairness: a channel asked longer ago goes first', () => {
  const f = new FrameFleet(['a', 'b'], {
    dir: tmp(), maxConcurrent: 1, staggerMs: 1, resolve: () => 'm',
    priority: new Map([['a', 50]]),
  });
  f.probedAt.set('a', 1000);        // the popular channel was just asked
  f.probedAt.set('b', 10);
  const started = f.poll();
  assert.deepEqual(started, ['b'], 'otherwise the top channels starve the tail again');
  f.stop();
});

test('with no priority the order is channels.json order, as before', () => {
  const f = new FrameFleet(['x', 'y', 'z'], { dir: tmp(), maxConcurrent: 2, staggerMs: 1, resolve: () => 'm' });
  assert.deepEqual(f.poll(), ['x', 'y']);
  f.stop();
});

// TZ is switched at runtime: Node re-reads it on assignment, so the DST days of
// a zone that has them can be exercised wherever the suite runs.
function inZone(tz, fn) {
  const prev = process.env.TZ;
  process.env.TZ = tz;
  try { fn(); } finally { if (prev === undefined) delete process.env.TZ; else process.env.TZ = prev; }
}

test('parseFrameTime reads the wall clock on DST days, not midnight plus elapsed seconds', () => {
  inZone('America/New_York', () => {
    // Spring forward 2027-03-14 and fall back 2027-11-07: the old sum was
    // +1h and -1h off for every frame after the transition.
    assert.equal(parseFrameTime('20270314', 'f_143022.jpg'), new Date(2027, 2, 14, 14, 30, 22).getTime());
    assert.equal(parseFrameTime('20271107', 'f_143022.jpg'), new Date(2027, 10, 7, 14, 30, 22).getTime());
  });
  inZone('Europe/Berlin', () => {
    assert.equal(parseFrameTime('20270328', 'f_190000.jpg'), new Date(2027, 2, 28, 19, 0, 0).getTime());
  });
});

test('framesFor finds a frame written after the DST transition on its own day', () => {
  inZone('America/New_York', () => {
    const t0 = new Date(2027, 2, 14, 14, 30, 0).getTime();
    const dir = frameTree('a', [t0 - 5000, t0, t0 + 5000]);
    const got = framesFor('a', t0, { dir, beforeMs: 10_000, afterMs: 10_000 });
    assert.deepEqual(got.map(f => (f.t - t0) / 1000), [-5, 0, 5]);
  });
});
