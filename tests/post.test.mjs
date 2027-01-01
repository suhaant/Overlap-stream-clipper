import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { enqueue, approve, readQueue, setState } from '../src/queue.mjs';
import { youtubePoster, youtubeCredentials, buildMetadata, postApproved, probeVideo, MIN_CLIP_SECONDS } from '../src/post.mjs';

/**
 * The upload protocol, driven against a fake Google. These prove the code does
 * what the documented protocol says; they cannot prove Google still says it.
 */
const CREDS = () => ({ clientId: 'id', clientSecret: 'secret', refreshToken: 'refresh' });
const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

/** A fake YouTube. `script` can override any step by returning a Response. */
function fakeGoogle(script = {}) {
  const calls = [];
  let n = 0;
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    calls.push({ url: u, init });
    const step = u.includes('oauth2') ? 'token' : u.includes('uploadType=resumable') ? 'init' : 'put';
    const over = script[step]?.(calls.filter(c => c.url === u).length, init);
    if (over) return over;
    if (step === 'token') return json({ access_token: `tok${++n}`, expires_in: 3600 });
    if (step === 'init') return new Response('', { status: 200, headers: { location: 'https://up.example/session1' } });
    return json({ id: 'vid123' });
  };
  return { fetchImpl, calls };
}

const setup = () => {
  const dir = mkdtempSync(join(tmpdir(), 'post-'));
  const q = join(dir, 'q.jsonl');
  const mk = (peakAt, over = {}) => {
    const clipPath = join(dir, `${peakAt}.mp4`);
    writeFileSync(clipPath, Buffer.from('fakemp4bytes'));
    const { id } = enqueue({ channel: 'ohnepixel', peakAt, clipPath, hook: 'chat went crazy at this', ...over }, q);
    return id;
  };
  return { dir, q, mk };
};

test('buildMetadata strips characters the API refuses in a title, and never ships a bare tag', () => {
  const m = buildMetadata({ channel: 'lacy', hook: 'chat <b>LOST</b> it\u0007\nat 5 > 3' });
  assert.ok(!/[<>\u0000-\u001f]/.test(m.snippet.title), m.snippet.title);
  assert.match(m.snippet.title, /^chat b LOST \/b it at 5 3 #Shorts$/);
  const bare = buildMetadata({ channel: 'lacy', hook: '<>' });
  assert.match(bare.snippet.title, /^chat erupted at this moment #Shorts$/);
  assert.match(buildMetadata({ hook: 42 }).snippet.title, /^42 #Shorts$/);
});

test('metadata: hook becomes the title, #Shorts always survives, default is private', () => {
  const m = buildMetadata({ channel: 'lacy', hook: 'x'.repeat(300) });
  assert.ok(m.snippet.title.length <= 100);
  assert.ok(m.snippet.title.endsWith('#Shorts'), 'a long hook is trimmed, never the tag');
  assert.equal(m.status.privacyStatus, 'private');
  assert.equal(m.status.selfDeclaredMadeForKids, false);
  assert.match(m.snippet.description, /twitch\.tv\/lacy/, 'the streamer is credited');
  assert.throws(() => buildMetadata({}, { privacy: 'everyone' }), /unknown privacy/);
  assert.match(buildMetadata({}).snippet.title, /^chat erupted/, 'a row with no hook still gets a title');
});

test('credentials name every missing variable and are read lazily', () => {
  assert.throws(() => youtubeCredentials({ YOUTUBE_CLIENT_ID: 'a' }), /YOUTUBE_CLIENT_SECRET, YOUTUBE_REFRESH_TOKEN/);
  assert.doesNotThrow(() => youtubePoster());   // constructing needs no credentials
});

test('upload: refresh token, open resumable session with metadata, then send the bytes', async () => {
  const g = fakeGoogle();
  const p = youtubePoster({ fetchImpl: g.fetchImpl, credentials: CREDS, readFile: async () => Buffer.from('12345') });
  const out = await p.upload({ path: 'x.mp4', row: { channel: 'lacy', hook: 'wow' } });
  assert.deepEqual(out, { id: 'vid123', url: 'https://youtube.com/shorts/vid123' });
  const [tok, init, put] = g.calls;
  assert.match(String(tok.init.body), /grant_type=refresh_token/);
  assert.equal(init.init.headers.authorization, 'Bearer tok1');
  assert.equal(init.init.headers['x-upload-content-length'], '5');
  assert.equal(JSON.parse(init.init.body).snippet.title, 'wow #Shorts');
  assert.equal(put.url, 'https://up.example/session1');
  assert.equal(put.init.body.length, 5);
});

test('a 401 mints a fresh token and retries once, not forever', async () => {
  const g = fakeGoogle({ init: (n) => (n === 1 ? new Response('', { status: 401 }) : null) });
  const p = youtubePoster({ fetchImpl: g.fetchImpl, credentials: CREDS, readFile: async () => Buffer.from('a') });
  await p.upload({ path: 'x', row: {} });
  assert.equal(g.calls.filter(c => c.url.includes('oauth2')).length, 2);
  assert.equal(g.calls.filter(c => c.url.includes('resumable')).at(-1).init.headers.authorization, 'Bearer tok2');

  const always = fakeGoogle({ init: () => new Response('', { status: 401 }) });
  const p2 = youtubePoster({ fetchImpl: always.fetchImpl, credentials: CREDS, readFile: async () => Buffer.from('a') });
  await assert.rejects(p2.upload({ path: 'x', row: {} }), /401/);
  assert.equal(always.calls.filter(c => c.url.includes('resumable')).length, 2, 'one retry, then give up');
});

test('the token is reused until near expiry', async () => {
  let t = 0;
  const g = fakeGoogle();
  const p = youtubePoster({ fetchImpl: g.fetchImpl, credentials: CREDS, readFile: async () => Buffer.from('a'), now: () => t });
  await p.upload({ path: 'x', row: {} });
  await p.upload({ path: 'x', row: {} });
  assert.equal(g.calls.filter(c => c.url.includes('oauth2')).length, 1);
  t = 3_600_000;
  await p.upload({ path: 'x', row: {} });
  assert.equal(g.calls.filter(c => c.url.includes('oauth2')).length, 2);
});

test('a failed token refresh does not leak the response body', async () => {
  const g = fakeGoogle({ token: () => json({ error: 'invalid_client', client_id: 'SECRET-ID' }, 400) });
  const p = youtubePoster({ fetchImpl: g.fetchImpl, credentials: CREDS, readFile: async () => Buffer.from('a') });
  await assert.rejects(p.upload({ path: 'x', row: {} }), (e) => /400/.test(e.message) && !/SECRET-ID/.test(e.message));
});

test('postApproved uploads only approved clips and records the url', async () => {
  const { q, mk } = setup();
  const a = mk(1), b = mk(2), c = mk(3);
  approve(a, undefined, q); approve(c, undefined, q);   // b stays pending
  const g = fakeGoogle();
  const poster = youtubePoster({ fetchImpl: g.fetchImpl, credentials: CREDS });
  const res = await postApproved({ poster, queuePath: q, dryRun: false });
  assert.deepEqual(res.map(r => [r.id, r.status]), [[a, 'posted'], [c, 'posted']]);
  const rows = readQueue(q);
  assert.equal(rows.get(a).state, 'posted');
  assert.equal(rows.get(a).platform, 'youtube');
  assert.equal(rows.get(a).url, 'https://youtube.com/shorts/vid123');
  assert.equal(rows.get(b).state, 'pending', 'an unreviewed clip is never uploaded');
  // And a second run has nothing to do: posted is terminal.
  assert.deepEqual(await postApproved({ poster, queuePath: q, dryRun: false }), []);
});

test('dry run touches nothing: no request, no state change', async () => {
  const { q, mk } = setup();
  const a = mk(1); approve(a, undefined, q);
  const res = await postApproved({ queuePath: q });   // dryRun defaults on, no poster needed
  assert.deepEqual(res.map(r => r.status), ['dry-run']);
  assert.equal(readQueue(q).get(a).state, 'approved');
});

test('a missing clip file is skipped, not marked failed, and does not stop the batch', async () => {
  const { q, mk } = setup();
  const a = mk(1, { clipPath: '/nonexistent/gone.mp4' }), b = mk(2);
  approve(a, undefined, q); approve(b, undefined, q);
  const poster = youtubePoster({ fetchImpl: fakeGoogle().fetchImpl, credentials: CREDS });
  const res = await postApproved({ poster, queuePath: q, dryRun: false });
  assert.deepEqual(res.map(r => r.status), ['skipped', 'posted']);
  assert.equal(readQueue(q).get(a).state, 'approved', 'still approved: the file may be restored');
});

test('a quota error fails that clip and stops the batch', async () => {
  const { q, mk } = setup();
  const ids = [mk(1), mk(2), mk(3)];
  ids.forEach(i => approve(i, undefined, q));
  const g = fakeGoogle({ init: () => json({ error: { errors: [{ reason: 'quotaExceeded' }] } }, 403) });
  const poster = youtubePoster({ fetchImpl: g.fetchImpl, credentials: CREDS });
  const res = await postApproved({ poster, queuePath: q, dryRun: false });
  assert.equal(res.length, 1, 'the other two were not attempted');
  assert.equal(res[0].quota, true);
  const rows = readQueue(q);
  assert.equal(rows.get(ids[0]).state, 'failed');
  assert.match(rows.get(ids[0]).note, /quotaExceeded/);
  assert.equal(rows.get(ids[1]).state, 'approved');
  // Not terminal: a person can approve it again once the quota resets.
  assert.doesNotThrow(() => approve(ids[0], 'retry', q));
});

test('an ordinary failure fails that clip and carries on', async () => {
  const { q, mk } = setup();
  const a = mk(1), b = mk(2);
  approve(a, undefined, q); approve(b, undefined, q);
  const g = fakeGoogle({ put: (n) => (n === 1 ? json({}, 400) : null) });
  const res = await postApproved({ poster: youtubePoster({ fetchImpl: g.fetchImpl, credentials: CREDS }), queuePath: q, dryRun: false });
  assert.deepEqual(res.map(r => r.status), ['failed', 'posted']);
});

test('limit caps uploads, and skipped rows do not use it up', async () => {
  const { q, mk } = setup();
  const gone = mk(1, { clipPath: '/nonexistent' }), a = mk(2), b = mk(3);
  [gone, a, b].forEach(i => approve(i, undefined, q));
  const poster = youtubePoster({ fetchImpl: fakeGoogle().fetchImpl, credentials: CREDS });
  const res = await postApproved({ poster, queuePath: q, dryRun: false, limit: 1 });
  assert.deepEqual(res.map(r => r.status), ['skipped', 'posted']);
});

test('if the queue cannot record a live upload, say so loudly and stop', async () => {
  const { q, mk } = setup();
  const a = mk(1); approve(a, undefined, q);
  // The poster itself moves the row to a final state mid-upload, so the
  // markPosted that follows throws. That is the double-upload hazard.
  const poster = {
    platform: 'youtube',
    upload: async () => { setState(a, 'posted', { platform: 'youtube', url: 'u' }, q); return { id: 'v', url: 'https://youtube.com/shorts/v' }; },
  };
  await assert.rejects(postApproved({ poster, queuePath: q, dryRun: false }), /IS LIVE at https:\/\/youtube\.com\/shorts\/v/);
});

test('if the queue cannot record a FAILED upload, the platform answer survives and a maybe-live is called out', async () => {
  const { q, mk } = setup();
  const a = mk(1); approve(a, undefined, q);
  const poster = {
    platform: 'youtube',
    upload: async () => {
      // Make the queue unreadable mid-upload, as a full or locked disk would.
      rmSync(q); mkdirSync(q);
      throw Object.assign(new Error('youtube upload sent its bytes but never got a definite answer'), { maybeLive: true });
    },
  };
  await assert.rejects(postApproved({ poster, queuePath: q, dryRun: false }),
    /never got a definite answer.*still approved.*MAY BE LIVE/s);
});

// ---- the render that produced no picture -----------------------------------
// Two clips in the real queue are 2,510 bytes of AAC and no video stream. The
// only guard was `size > 0`, which they pass, so they were one approval away
// from being uploaded to a real channel.

const probeSaying = (v) => async () => v;

test('a clip with no video stream is skipped, never uploaded', async () => {
  const { q, mk } = setup();
  const a = mk(1), b = mk(2);
  approve(a, undefined, q); approve(b, undefined, q);
  const g = fakeGoogle();
  const poster = youtubePoster({ fetchImpl: g.fetchImpl, credentials: CREDS });
  const res = await postApproved({
    poster, queuePath: q, dryRun: false,
    probe: async (path) => (path.includes('1.mp4')
      ? { hasVideo: false, durationSec: 0.106 }
      : { hasVideo: true, durationSec: 30 }),
  });
  assert.deepEqual(res.map(r => [r.id, r.status]), [[a, 'skipped'], [b, 'posted']]);
  assert.equal(res[0].reason, 'no video stream');
  assert.equal(readQueue(q).get(a).state, 'approved', 'still approved: a re-render can fix it');
  assert.equal(g.calls.filter(c => c.url.includes('uploadType=resumable')).length, 1,
    'exactly one upload was started, for the clip that has a picture');
});

test('a clip shorter than the floor is skipped and says how short', async () => {
  const { q, mk } = setup();
  const a = mk(1); approve(a, undefined, q);
  const res = await postApproved({
    poster: youtubePoster({ fetchImpl: fakeGoogle().fetchImpl, credentials: CREDS }),
    queuePath: q, dryRun: false,
    probe: probeSaying({ hasVideo: true, durationSec: 0.4 }),
  });
  assert.deepEqual(res.map(r => r.status), ['skipped']);
  assert.match(res[0].reason, /0\.40s/);
});

test('a clip exactly at the floor is kept: the guard is for accidents, not short clips', async () => {
  const { q, mk } = setup();
  const a = mk(1); approve(a, undefined, q);
  const res = await postApproved({
    poster: youtubePoster({ fetchImpl: fakeGoogle().fetchImpl, credentials: CREDS }),
    queuePath: q, dryRun: false,
    probe: probeSaying({ hasVideo: true, durationSec: MIN_CLIP_SECONDS }),
  });
  assert.deepEqual(res.map(r => r.status), ['posted']);
});

test('an inconclusive probe still uploads: no ffprobe must not mean no posting', async () => {
  const { q, mk } = setup();
  const a = mk(1); approve(a, undefined, q);
  const res = await postApproved({
    poster: youtubePoster({ fetchImpl: fakeGoogle().fetchImpl, credentials: CREDS }),
    queuePath: q, dryRun: false,
    probe: probeSaying(null),
  });
  assert.deepEqual(res.map(r => r.status), ['posted']);
});

test('the dry run reports the same skip, so review shows it before an upload is possible', async () => {
  const { q, mk } = setup();
  const a = mk(1); approve(a, undefined, q);
  const res = await postApproved({
    queuePath: q, probe: probeSaying({ hasVideo: false, durationSec: 0.106 }),
  });
  assert.deepEqual(res.map(r => r.status), ['skipped']);
});

test('probeVideo reads ffprobe json, and answers null when it cannot tell', async () => {
  const out = {
    streams: [{ codec_type: 'audio' }, { codec_type: 'video' }],
    format: { duration: '30.033' },
  };
  assert.deepEqual(
    await probeVideo('clip.mp4', { run: async () => ({ stdout: JSON.stringify(out) }) }),
    { hasVideo: true, durationSec: 30.033 });

  assert.deepEqual(
    await probeVideo('clip.mp4', { run: async () => ({ stdout: JSON.stringify({ streams: [{ codec_type: 'audio' }], format: { duration: '0.106' } }) }) }),
    { hasVideo: false, durationSec: 0.106 });

  // ffprobe absent, or a file it refuses: a real answer is unavailable.
  assert.equal(await probeVideo('clip.mp4', { run: async () => { throw new Error('ENOENT'); } }), null);
  assert.equal(await probeVideo('clip.mp4', { run: async () => ({ stdout: 'not json' }) }), null);
});

test('probeVideo asks ffprobe for the file it was given, quietly', async () => {
  let seen;
  await probeVideo('clips/a b.mp4', { run: async (bin, args) => { seen = { bin, args }; return { stdout: '{}' }; } });
  assert.equal(seen.bin, 'ffprobe');
  assert.ok(seen.args.includes('clips/a b.mp4'), 'the path is passed as one argv entry, not a shell string');
  assert.ok(seen.args.includes('-v') && seen.args.includes('error'));
});

// --- transient failures: resume, never duplicate ---------------------------

const noSleep = async () => {};
const mkPoster = (g, extra = {}) => youtubePoster({
  fetchImpl: g.fetchImpl, credentials: CREDS, sleep: noSleep,
  readFile: async () => Buffer.from('0123456789'), ...extra,
});
const isStatusQuery = (c) => c.init.headers?.['content-range']?.startsWith('bytes */');

test('a 5xx on the byte PUT asks the session what it has and resumes from there', async () => {
  const g = fakeGoogle({
    put: (n, init) => {
      if (n === 1) return new Response('', { status: 503 });
      if (init.headers['content-range']?.startsWith('bytes */')) {
        return new Response('', { status: 308, headers: { range: 'bytes=0-3' } });
      }
      return null;
    },
  });
  const out = await mkPoster(g).upload({ path: 'x', row: {} });
  assert.equal(out.id, 'vid123');
  const puts = g.calls.filter(c => c.url === 'https://up.example/session1');
  assert.equal(puts.length, 3, 'send, status query, resume');
  assert.ok(isStatusQuery(puts[1]));
  assert.equal(puts[2].init.headers['content-range'], 'bytes 4-9/10');
  assert.equal(puts[2].init.body.length, 6, 'only the missing bytes are re-sent');
});

test('if the lost response had actually finished the upload, it is not sent again', async () => {
  const g = fakeGoogle({
    put: (n, init) => {
      if (n === 1) throw new TypeError('fetch failed');
      if (isStatusQuery({ init })) return json({ id: 'already' });
      return null;
    },
  });
  const out = await mkPoster(g).upload({ path: 'x', row: {} });
  assert.equal(out.id, 'already');
  assert.equal(g.calls.filter(c => c.url.includes('session1') && !isStatusQuery(c)).length, 1,
    'the bytes went out exactly once');
});

test('an expired session (404 on the status query) is a failure, not a loop', async () => {
  const g = fakeGoogle({
    put: (n, init) => (isStatusQuery({ init }) ? new Response('', { status: 404 }) : new Response('', { status: 500 })),
  });
  await assert.rejects(mkPoster(g).upload({ path: 'x', row: {} }), /404/);
});

test('persistent 5xx gives up after the retry budget, with backoff between tries', async () => {
  const waits = [];
  const g = fakeGoogle({ put: (n, init) => (isStatusQuery({ init }) ? new Response('', { status: 308 }) : new Response('', { status: 502 })) });
  await assert.rejects(mkPoster(g, { retries: 2, sleep: async (ms) => { waits.push(ms); } }).upload({ path: 'x', row: {} }), /502/);
  assert.deepEqual(waits, [1000, 2000]);
});

test('session init is retried on a 5xx; a 4xx is final', async () => {
  const g = fakeGoogle({ init: (n) => (n === 1 ? new Response('', { status: 500 }) : null) });
  assert.equal((await mkPoster(g).upload({ path: 'x', row: {} })).id, 'vid123');
  const bad = fakeGoogle({ init: () => new Response('', { status: 403 }) });
  await assert.rejects(mkPoster(bad).upload({ path: 'x', row: {} }), /403/);
  assert.equal(bad.calls.filter(c => c.url.includes('resumable')).length, 1);
});

test('a 403 about the account or grant stops the batch like a quota error', async () => {
  const { q, mk } = setup();
  const ids = [mk(1), mk(2), mk(3)];
  ids.forEach(i => approve(i, undefined, q));
  const g = fakeGoogle({ init: () => json({ error: { errors: [{ reason: 'insufficientPermissions' }] } }, 403) });
  const poster = youtubePoster({ fetchImpl: g.fetchImpl, credentials: CREDS });
  const res = await postApproved({ poster, queuePath: q, dryRun: false });
  assert.equal(res.length, 1, 'a wrong scope fails every clip, so only one was tried');
  assert.equal(readQueue(q).get(ids[1]).state, 'approved');
});

test('a 403 that is about one video does not stop the batch', async () => {
  const { q, mk } = setup();
  const ids = [mk(1), mk(2)];
  ids.forEach(i => approve(i, undefined, q));
  const g = fakeGoogle({ init: () => json({ error: { errors: [{ reason: 'invalidMetadata' }] } }, 403) });
  const poster = youtubePoster({ fetchImpl: g.fetchImpl, credentials: CREDS });
  const res = await postApproved({ poster, queuePath: q, dryRun: false });
  assert.equal(res.length, 2);
});

test('accepted bytes with an unreadable answer are flagged maybe-live and stop the batch', async () => {
  const { q, mk } = setup();
  const ids = [mk(1), mk(2)];
  ids.forEach(i => approve(i, undefined, q));
  const g = fakeGoogle({ put: () => new Response('<html>not json', { status: 200 }) });
  const poster = youtubePoster({ fetchImpl: g.fetchImpl, credentials: CREDS });
  const res = await postApproved({ poster, queuePath: q, dryRun: false });
  assert.equal(res.length, 1, 'a queue that may be out of step with the account must not keep uploading');
  assert.match(readQueue(q).get(ids[0]).note, /MAY BE LIVE/);
});

test('a misspelled privacy is refused before any clip is touched', async () => {
  const { q, mk } = setup();
  const a = mk(1), b = mk(2);
  approve(a, undefined, q); approve(b, undefined, q);
  // Constructing the poster must throw; if it waited for upload() the batch
  // would mark both approved rows `failed` over one typo.
  assert.throws(() => youtubePoster({ privacy: 'publc', credentials: CREDS }), /unknown privacy/);
  assert.deepEqual([a, b].map(id => readQueue(q).get(id).state), ['approved', 'approved']);
});

test('a limit that is not a number is an error, not "no limit"', async () => {
  const { q, mk } = setup();
  approve(mk(1), undefined, q);
  for (const bad of [NaN, -1, 'abc']) {
    await assert.rejects(postApproved({ queuePath: q, dryRun: true, limit: bad }), /limit must be/);
  }
  // Zero is a valid way to say "send nothing".
  assert.deepEqual(await postApproved({ queuePath: q, dryRun: true, limit: 0 }), []);
});

test('the CLI rejects --limit without a usable number and sends nothing', async () => {
  const { spawnSync } = await import('node:child_process');
  for (const argv of [['--limit'], ['--limit', 'abc'], ['--limit', '1.5'], ['--limit', '--yes']]) {
    const r = spawnSync(process.execPath, ['tools/post.mjs', ...argv], { encoding: 'utf8' });
    assert.equal(r.status, 1, argv.join(' '));
    assert.match(r.stderr, /--limit needs a whole number/);
  }
});

test('a lost response on the LAST send is still checked against the session, not reported as a failure', async () => {
  // retries=1: send #1 throws, status says nothing received, send #2 also
  // "throws" but had in fact completed. Giving up without asking would mark
  // the row failed and invite a second upload of a video that already exists.
  let sends = 0;
  const g = fakeGoogle({
    put: (n, init) => {
      if (isStatusQuery({ init })) {
        return sends < 2 ? new Response('', { status: 308 }) : json({ id: 'landed' });
      }
      sends++;
      throw new TypeError('fetch failed');
    },
  });
  const out = await mkPoster(g, { retries: 1 }).upload({ path: 'x', row: {} });
  assert.equal(out.id, 'landed');
});

test('bytes sent, every answer lost, session silent: flagged maybe-live and the batch stops', async () => {
  const { q, mk } = setup();
  const ids = [mk(1), mk(2)];
  ids.forEach(i => approve(i, undefined, q));
  const g = fakeGoogle({ put: () => { throw new TypeError('fetch failed'); } });
  const poster = mkPoster(g, { retries: 1 });
  const res = await postApproved({ poster, queuePath: q, dryRun: false });
  assert.equal(res.length, 1, 'the second clip must not be tried against an account in an unknown state');
  assert.match(readQueue(q).get(ids[0]).note, /MAY BE LIVE/);
  assert.equal(readQueue(q).get(ids[1]).state, 'approved');
});

test('persistent 5xx where the session confirms nothing landed stays an ordinary failure', async () => {
  const { q, mk } = setup();
  const ids = [mk(1), mk(2)];
  ids.forEach(i => approve(i, undefined, q));
  const g = fakeGoogle({ put: (n, init) => (isStatusQuery({ init }) ? new Response('', { status: 308 }) : new Response('', { status: 502 })) });
  const res = await postApproved({ poster: mkPoster(g, { retries: 1 }), queuePath: q, dryRun: false });
  assert.equal(res.length, 2, 'a confirmed non-upload is that clip\'s problem, so the batch carries on');
  assert.doesNotMatch(readQueue(q).get(ids[0]).note, /MAY BE LIVE/);
});

test('a second live run is refused while one holds the queue, so approved clips cannot upload twice', async () => {
  const { q, mk } = setup();
  approve(mk(1), undefined, q);
  const { fetchImpl } = fakeGoogle();
  const poster = youtubePoster({ fetchImpl, credentials: CREDS, readFile: async () => Buffer.from('a') });
  const { writeFileSync: w } = await import('node:fs');
  w(`${q}.post.lock`, String(process.pid));          // this process is alive: the lock is real
  await assert.rejects(postApproved({ poster, queuePath: q, dryRun: false }), /another post run holds/);
  assert.equal(readQueue(q).values().next().value.state, 'approved', 'nothing was touched');
  assert.equal((await postApproved({ queuePath: q })).length, 1, 'a dry run ignores the lock');
});

test('a lock left by a dead run is taken over and released afterwards', async () => {
  const { q, mk } = setup();
  approve(mk(1), undefined, q);
  const { fetchImpl } = fakeGoogle();
  const poster = youtubePoster({ fetchImpl, credentials: CREDS, readFile: async () => Buffer.from('a') });
  const { writeFileSync: w, existsSync } = await import('node:fs');
  w(`${q}.post.lock`, '2147483646');                  // no such pid
  const res = await postApproved({ poster, queuePath: q, dryRun: false });
  assert.equal(res[0].status, 'posted');
  assert.equal(existsSync(`${q}.post.lock`), false, 'released so the next run can start');
  w(`${q}.post.lock`, '');                            // torn lock: writer died before writing its pid
  assert.deepEqual(await postApproved({ poster, queuePath: q, dryRun: false }), []);
});

test('a clip rejected while an earlier one is uploading is not uploaded from the stale snapshot', async () => {
  const { q, mk } = setup();
  const a = mk(1), b = mk(2), c = mk(3);
  approve(a, undefined, q); approve(b, undefined, q); approve(c, undefined, q);
  const { reject } = await import('../src/queue.mjs');
  const uploaded = [];
  // The reviewer rejects b and c's neighbour while a is on the wire.
  const poster = { platform: 'youtube', async upload({ row }) {
    uploaded.push(row.id);
    if (row.id === a) reject(b, 'spoiler', q);
    return { url: `https://youtube.com/shorts/${row.id}` };
  } };
  const res = await postApproved({ poster, queuePath: q, dryRun: false });
  assert.deepEqual(uploaded, [a, c], 'b was rejected before its turn and never sent');
  assert.deepEqual(res.map(r => r.status), ['posted', 'skipped', 'posted']);
  assert.match(res[1].reason, /no longer approved \(now rejected\)/);
  assert.equal(readQueue(q).get(b).state, 'rejected', 'the rejection stands');
});
