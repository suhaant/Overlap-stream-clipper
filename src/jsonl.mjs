import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';

/**
 * Read a JSONL file into an array of rows without ever holding the file as one
 * string.
 *
 * `readFileSync(path, 'utf8')` on data/dataset.jsonl (~665k rows) throws
 * ERR_STRING_TOO_LONG, because V8 caps a string at roughly 512 MB and the file
 * is past it. Seventeen tools were written against the smaller dataset of the
 * first week and each carried its own copy of that one-liner, so every one of
 * them was one rebuild away from dying on startup. The rows themselves fit in
 * memory fine; it is only the single string that does not.
 *
 * A malformed line throws with its 1-based line number and the path. A bare
 * "Unexpected token" from JSON.parse says nothing about which of 665k lines is
 * to blame, and a half-written final line is the normal way a recorder crash
 * leaves a file.
 */
export async function readJsonl(path) {
  const rows = [];
  const rl = createInterface({ input: createReadStream(path), crlfDelay: Infinity });
  let n = 0;
  for await (const line of rl) {
    n++;
    if (!line.trim()) continue;
    try {
      rows.push(JSON.parse(line));
    } catch (e) {
      throw new Error(`${path}:${n}: ${e.message}`);
    }
  }
  return rows;
}
