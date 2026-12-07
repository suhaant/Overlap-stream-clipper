import { test } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  chatHighlights, captionFilters, layoutHeadline, hookFor, HOOKS, HOOK_MIN_SIZE,
} from '../src/caption.mjs';
import { StreamBuffer } from '../src/buffer.mjs';

test('chat highlights deduplicate but keep the count', () => {
  const window = [
    { text: 'KEKW' }, { text: 'kekw' }, { text: 'KEKW ' },
    { text: 'heist' }, { text: 'heist' },
    { text: 'that was actually the funniest thing i have seen all week honestly' },
    { text: 'LETS GO' },
  ];
  const out = chatHighlights(window);
  assert.ok(out[0].startsWith('KEKW'), `expected KEKW first, got ${out[0]}`);
  assert.match(out[0], /x3/, 'should report the count, which is the point');
  assert.ok(out.some(l => l.startsWith('heist')));
  // Long sentences are conversation, not a chant: they do not belong on the overlay.
  assert.ok(!out.some(l => l.includes('funniest thing')));
});

test('emoji are stripped so Arial does not render tofu boxes', () => {
  const out = chatHighlights([{ text: 'LOL 😂😂' }, { text: 'LOL 😂😂' }]);
  assert.strictEqual(out[0].replace(/\s+x\d+$/, ''), 'LOL');
});

test('caption text goes through textfile, never inline text=', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cap-'));
  try {
    // Chat full of ffmpeg filter delimiters. Inlining this would break the filter
    // graph at best, and allow injection into it at worst.
    const { filters } = captionFilters({
      hook: 'chat lost it',
      chatLines: ["it's 3:30, drawtext=evil:x=0,y=0 [a];[b]"],
      tmpDir: dir,
      font: '/System/Library/Fonts/Supplemental/Arial Bold.ttf',
      videoTop: 705, videoBottom: 1695,
    });
    assert.ok(filters.length >= 2);
    for (const f of filters) {
      assert.match(f, /textfile='/, 'must pass text by file');
      assert.ok(!/(^|:)text=/.test(f), `inline text= found in: ${f}`);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('buffer maps strftime segment names back to wall-clock windows', () => {
  const dir = mkdtempSync(join(tmpdir(), 'buf-'));
  try {
    for (const n of ['seg_20261121-190000.ts', 'seg_20261121-190004.ts', 'seg_20261121-190008.ts']) {
      writeFileSync(join(dir, n), 'x'.repeat(4096));
    }
    writeFileSync(join(dir, 'notes.txt'), 'ignore me');

    const segs = new StreamBuffer('ch', { dir }).segments();
    assert.strictEqual(segs.length, 3, 'non-.ts files must be ignored');

    const t0 = new Date(2026, 10, 21, 19, 0, 0).getTime();
    assert.strictEqual(segs[0].startMs, t0);
    // Each segment ends where the next begins...
    assert.strictEqual(segs[0].endMs, t0 + 4000);
    assert.strictEqual(segs[1].endMs, t0 + 8000);
    // ...except the last, which is still being written, so it runs to now.
    assert.ok(segs[2].endMs > segs[2].startMs);
    assert.ok(segs.every((s, i, a) => i === 0 || s.startMs >= a[i - 1].startMs), 'must be sorted');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('prune enforces the byte cap oldest-first and never deletes the newest segment', () => {
  const dir = mkdtempSync(join(tmpdir(), 'buf-'));
  try {
    const names = ['seg_20261121-190000.ts', 'seg_20261121-190004.ts', 'seg_20261121-190008.ts', 'seg_20261121-190012.ts'];
    for (const n of names) writeFileSync(join(dir, n), 'x'.repeat(1000));
    const now = new Date(2026, 10, 21, 19, 0, 16).getTime();

    // 4000 B on disk, all inside retainSec: only the byte cap can act.
    const b = new StreamBuffer('ch', { dir, retainSec: 900, maxBytes: 2500 });
    const removed = b.prune(now);
    assert.deepStrictEqual(removed.map(p => p.split('/').pop()), names.slice(0, 2));
    assert.strictEqual(b.segments().length, 2);

    // A cap below one segment still keeps the file ffmpeg is writing.
    const tiny = new StreamBuffer('ch', { dir, retainSec: 900, maxBytes: 1 });
    tiny.prune(now);
    assert.deepStrictEqual(tiny.segments().map(s => s.path.split('/').pop()), [names[3]]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('prune still drops segments older than retainSec', () => {
  const dir = mkdtempSync(join(tmpdir(), 'buf-'));
  try {
    writeFileSync(join(dir, 'seg_20261121-190000.ts'), 'x'.repeat(100));
    writeFileSync(join(dir, 'seg_20261121-190100.ts'), 'x'.repeat(100));
    const now = new Date(2026, 10, 21, 19, 1, 10).getTime();
    const removed = new StreamBuffer('ch', { dir, retainSec: 5 }).prune(now);
    assert.strictEqual(removed.length, 1);
    assert.match(removed[0], /190000/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('headline wraps without breaking words, and refuses impossible ones', () => {
  const fit = layoutHeadline('CHAT LOST IT AT THIS GTA 6 MOMENT', { maxWidth: 960 });
  assert.ok(fit.lines.length <= 3);
  // No line may end mid-word: every line is whole words from the original.
  const rejoined = fit.lines.join(' ').replace(/\s+/g, ' ');
  assert.strictEqual(rejoined, 'CHAT LOST IT AT THIS GTA 6 MOMENT');

  // A word wider than the canvas cannot be wrapped OR shrunk into legibility.
  // The headline has to be rewritten, so the caller is told rather than shipped
  // a frame with the word sliced in half.
  const bad = layoutHeadline('supercalifragilisticexpialidociousness happened', { maxWidth: 300 });
  assert.ok(bad.error, 'expected an error for an unfittable word');
  assert.match(bad.error, /too long/);
});

test('cutting a clip does not block the event loop', async () => {
  // This used to shell out with execFileSync. While ffmpeg ran, nothing else
  // on the loop did: the detector's one-second tick stopped, arriving chat
  // went unread, and a moment on ohnepixel committed 29.8s after its peak
  // against a settle window documented as a hard 8s bound. The bound holds
  // only while the clock is still ticking.
  const dir = mkdtempSync(join(tmpdir(), 'buf-async-'));
  try {
    const t0 = new Date(2026, 10, 21, 19, 0, 0).getTime();
    const stamp = (ms) => {
      const d = new Date(ms);
      const p = (n) => String(n).padStart(2, '0');
      return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
    };
    // Not real media: ffmpeg will reject it. What is under test is that the
    // call yields while it does so, not that it produces a file.
    for (let i = 0; i < 2; i++) {
      writeFileSync(join(dir, `seg_${stamp(t0 + i * 4000)}.ts`), Buffer.alloc(4096, 1));
    }

    const buf = new StreamBuffer('ch', { dir });
    let ticked = 0;
    const timer = setInterval(() => { ticked++; }, 1);
    const out = buf.extract(t0, t0 + 8000, join(dir, 'out.ts'));
    assert.ok(typeof out?.then === 'function', 'extract must return a promise');
    await out.catch(() => {});      // failure is fine; blocking is not
    clearInterval(timer);
    assert.ok(ticked > 0, 'the event loop did not run while the clip was cut');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a headline names the game it is actually about', () => {
  // Real Twitch category names, including the longest this is meant to carry.
  // The floor has to leave room for all of them, not just the short ones.
  for (const game of [
    'Grand Theft Auto VI', 'Minecraft', 'Just Chatting', 'Counter-Strike 2',
    'League of Legends', 'Science & Technology',
  ]) {
    assert.equal(hookFor('funny', { game }), `chat lost it at this ${game} moment`,
      `${game} is an ordinary category and must survive the size gate`);
  }
});

test('an unknown game takes a vaguer headline, never a wrong one', () => {
  // The bug this replaces: "GTA 6" was hardcoded and right only because every
  // recorded channel happened to be playing it. 10 of 25 queued clips carry it.
  for (const game of [undefined, null, '', '   ', 42]) {
    const h = hookFor('funny', { game });
    assert.equal(h, 'chat lost it right here', `game ${JSON.stringify(game)}`);
    assert.ok(!/GTA|Grand Theft/.test(h), 'and must not name a game at all');
  }
});

test('a category that would shrink the headline takes the fallback', () => {
  const long = 'Antichamber Hyperdimensional Expansion Pack Director Cut';
  assert.equal(hookFor('funny', { game: long }), 'chat lost it right here');

  // Not a character limit of its own: the gate is the size the renderer would
  // pick, and this one drops well under the floor while a real game does not.
  const shrunk = layoutHeadline(HOOKS.funny.replace('{game}', long), { maxWidth: 960 });
  assert.ok(shrunk.size < HOOK_MIN_SIZE, `expected under ${HOOK_MIN_SIZE}pt, got ${shrunk.size}`);
  const fine = layoutHeadline(HOOKS.funny.replace('{game}', 'Grand Theft Auto VI'), { maxWidth: 960 });
  assert.ok(fine.size >= HOOK_MIN_SIZE, `expected at least ${HOOK_MIN_SIZE}pt, got ${fine.size}`);
});

test('every headline the table can emit renders at a readable size', () => {
  // Line count is not the measure: the renderer takes the biggest size that
  // fits in three lines, so three big lines is a good headline and two tiny
  // ones is not. Pin the size instead.
  for (const kind of Object.keys(HOOKS)) {
    for (const game of ['Grand Theft Auto VI', 'Just Chatting', 'Counter-Strike 2', undefined]) {
      const laid = layoutHeadline(hookFor(kind, { game }), { maxWidth: 960 });
      assert.ok(laid && !laid.error, `${kind} / ${game}: ${laid?.error}`);
      assert.ok(laid.size >= HOOK_MIN_SIZE,
        `${kind} / ${game} renders at ${laid.size}pt, under the ${HOOK_MIN_SIZE}pt floor`);
    }
  }
});

test('a game name that cannot be laid out at all takes the fallback', () => {
  // Distinct from merely shrinking: one unbreakable word makes layoutHeadline
  // return an error with no size at all, and the gate has to treat a missing
  // size as a failure rather than waving it through.
  const unbreakable = 'Supercalifragilisticexpialidociousnessexpansion';
  const laid = layoutHeadline(HOOKS.funny.replace('{game}', unbreakable), { maxWidth: 960 });
  assert.ok(laid.error, 'the premise: this one errors rather than shrinking');
  assert.equal(laid.size, undefined, 'and carries no size to compare');

  assert.equal(hookFor('funny', { game: unbreakable }), 'chat lost it right here');
});

test('a headline the game does not appear in is left alone', () => {
  for (const kind of ['shock', 'hype', 'fail', 'scary', 'unclear']) {
    assert.equal(hookFor(kind, { game: 'Minecraft' }), HOOKS[kind],
      `${kind} has no {game} slot and must not gain one`);
  }
});

test('an unknown kind still produces a headline', () => {
  assert.equal(hookFor('nonsense', { game: 'Minecraft' }), HOOKS.unclear);
  assert.equal(hookFor(undefined), HOOKS.unclear);
});

