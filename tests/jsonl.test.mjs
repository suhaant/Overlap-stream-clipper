import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readJsonl } from '../src/jsonl.mjs';

function withFile(body, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'jsonl-'));
  const p = join(dir, 'x.jsonl');
  writeFileSync(p, body);
  return fn(p).finally(() => rmSync(dir, { recursive: true, force: true }));
}

test('reads one object per line, skipping blank lines and tolerating CRLF', () =>
  withFile('{"a":1}\r\n\n{"a":2}\n   \n{"a":3}', async (p) => {
    assert.deepEqual(await readJsonl(p), [{ a: 1 }, { a: 2 }, { a: 3 }]);
  }));

test('an empty file is an empty array, not an error', () =>
  withFile('', async (p) => assert.deepEqual(await readJsonl(p), [])));

test('a bad line names its path and 1-based line number', () =>
  withFile('{"a":1}\n\n{"a":', async (p) => {
    await assert.rejects(readJsonl(p), (e) => e.message.startsWith(`${p}:3:`));
  }));

test('a missing file rejects rather than returning nothing', async () => {
  await assert.rejects(readJsonl('/nonexistent/none.jsonl'), { code: 'ENOENT' });
});

test('streams a file far past the argument-spread limit', () => {
  // 300k rows: more than the ~120k arguments a spread can take, which is the
  // other way this dataset has broken a tool.
  const body = Array.from({ length: 300_000 }, (_, i) => `{"t":${i}}`).join('\n');
  return withFile(body, async (p) => {
    const rows = await readJsonl(p);
    assert.equal(rows.length, 300_000);
    assert.equal(rows[299_999].t, 299_999);
  });
});
