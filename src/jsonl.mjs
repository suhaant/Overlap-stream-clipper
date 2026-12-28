import { closeSync, createReadStream, existsSync, fstatSync, openSync, readSync } from 'node:fs';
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

/**
 * True when the file is non-empty and its last byte is not a newline, i.e. a
 * writer died mid-record. Whoever appends next must start a fresh line first,
 * or the new record is glued onto the torn tail and both parse as one broken
 * line and are dropped.
 */
export function endsMidRecord(path) {
  if (!existsSync(path)) return false;
  const fd = openSync(path, 'r');
  try {
    const { size } = fstatSync(fd);
    if (size === 0) return false;
    const b = Buffer.alloc(1);
    readSync(fd, b, 0, 1, size - 1);
    return b[0] !== 0x0a;
  } finally { closeSync(fd); }
}
