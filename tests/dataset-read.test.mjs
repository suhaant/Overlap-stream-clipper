import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// readFileSync(dataset, 'utf8') worked on the first week's file and throws
// ERR_STRING_TOO_LONG on the ~665k-row one, so it passes every test and then
// dies on the user's machine. Nothing else notices, because this checkout has
// no dataset. A source scan is the only guard that can run here.
test('no tool or module reads a dataset file as one string', () => {
  const offenders = [];
  for (const dir of ['tools', 'src']) {
    for (const f of readdirSync(dir).filter(n => n.endsWith('.mjs'))) {
      const lines = readFileSync(join(dir, f), 'utf8').split('\n');
      lines.forEach((l, i) => {
        if (/readFileSync\([^)]*(DATASET|dataset|\bIN\b)[^)]*\)/.test(l)) offenders.push(`${dir}/${f}:${i + 1}`);
      });
    }
  }
  assert.deepEqual(offenders, [], 'use readJsonl from src/jsonl.mjs');
});
