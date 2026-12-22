/**
 * THE PUBLISH QUEUE.
 *
 * A clip the detector made is a candidate, not a post. At the precision this
 * system actually achieves -- around 40% against the clip button on a
 * held-out channel -- something that publishes on its own would put three bad
 * clips on a real account for every two good ones. So the pipeline ends here,
 * in a queue a person decides from, and nothing in this file can reach a
 * platform. Uploading is src/post.mjs, which reads `approved` rows from here
 * and nothing else.
 *
 * APPEND-ONLY, for two reasons.
 *
 * watch.mjs runs for hours and writes here while a person may be reviewing
 * from another process. Rewriting a whole file to change one record risks
 * truncating the lot if either side dies mid-write; appending one line does
 * not. The recorder stores chat the same way for the same reason.
 *
 * And the history is worth keeping. "Approved at 11:04, posted at 11:20"
 * answers questions a current-state-only store cannot: how long review takes,
 * what share of candidates survive it, whether the detector got better. That
 * is the feedback loop this project does not otherwise have, since the clip
 * button says what viewers wanted and nothing says what the operator wanted.
 */
import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync } from 'node:fs';
import { dirname } from 'node:path';

export const QUEUE_PATH = 'data/queue.jsonl';

/** `posted` is terminal: the clip is out in the world and the record must not claim otherwise. */
export const STATES = ['pending', 'approved', 'rejected', 'posted', 'failed'];
const TERMINAL = new Set(['posted']);

/** True when the file is non-empty and its last byte is not a newline, i.e. a writer died mid-record. */
const endsMidRecord = (path) => {
  if (!existsSync(path)) return false;
  const fd = openSync(path, 'r');
  try {
    const { size } = fstatSync(fd);
    if (size === 0) return false;
    const b = Buffer.alloc(1);
    readSync(fd, b, 0, 1, size - 1);
    return b[0] !== 0x0a;
  } finally { closeSync(fd); }
};

const append = (path, row) => {
  mkdirSync(dirname(path), { recursive: true });
  // Without this a new record lands on the torn line's tail, the two parse as
  // one broken line, and readQueue drops BOTH: an approval made after a crash
  // would vanish, which on this queue means a clip nobody can post.
  const lead = endsMidRecord(path) ? '\n' : '';
  appendFileSync(path, lead + JSON.stringify(row) + '\n');
};

/**
 * Add a candidate. Returns the stored record.
 *
 * `id` is derived from the channel and the moment rather than random, so the
 * same moment detected twice -- two processes watching one channel, or a
 * restart replaying a buffer -- collapses to one entry instead of two posts
 * of the same clip.
 */
export function enqueue(item, path = QUEUE_PATH) {
  if (!item?.channel || !Number.isFinite(item.peakAt)) {
    throw new Error('enqueue needs at least { channel, peakAt }');
  }
  const id = item.id ?? `${item.channel}-${item.peakAt}`;
  const existing = readQueue(path).get(id);
  if (existing) return existing;
  const row = { type: 'add', id, at: Date.now(), state: 'pending', ...item };
  append(path, row);
  return row;
}

/** Fold the log into current state, keyed by id. Later records win. */
export function readQueue(path = QUEUE_PATH) {
  const out = new Map();
  if (!existsSync(path)) return out;
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }   // a half-written tail is not fatal
    if (row.type === 'add') {
      if (!out.has(row.id)) out.set(row.id, { ...row, history: [] });
    } else if (row.type === 'state') {
      const cur = out.get(row.id);
      if (!cur) continue;
      cur.history.push({ state: row.state, at: row.at, note: row.note });
      cur.state = row.state;
      if (row.note !== undefined) cur.note = row.note;
      if (row.platform) cur.platform = row.platform;
      if (row.url) cur.url = row.url;
    }
  }
  return out;
}

export function list({ state, channel } = {}, path = QUEUE_PATH) {
  let rows = [...readQueue(path).values()];
  if (state) rows = rows.filter(r => r.state === state);
  if (channel) rows = rows.filter(r => r.channel === channel);
  return rows.sort((a, b) => a.at - b.at);
}

/** Move a candidate to a new state. Throws rather than silently doing nothing. */
export function setState(id, state, { note, platform, url } = {}, path = QUEUE_PATH) {
  if (!STATES.includes(state)) throw new Error(`unknown state: ${state}`);
  const cur = readQueue(path).get(id);
  if (!cur) throw new Error(`no such candidate: ${id}`);
  if (TERMINAL.has(cur.state)) throw new Error(`${id} is ${cur.state}, which is final`);
  append(path, { type: 'state', id, state, at: Date.now(), note, platform, url });
  return { ...cur, state, note: note ?? cur.note, platform, url };
}

export const approve = (id, note, path) => setState(id, 'approved', { note }, path);
export const reject = (id, note, path) => setState(id, 'rejected', { note }, path);

/**
 * Record that a clip went out. Takes where it went, because a queue that says
 * "posted" without saying where cannot be reconciled against the account
 * later, and reconciling is how you find out what actually travelled.
 */
export function markPosted(id, { platform, url, note } = {}, path = QUEUE_PATH) {
  if (!platform) throw new Error('markPosted needs a platform');
  return setState(id, 'posted', { platform, url, note }, path);
}

export function counts(path = QUEUE_PATH) {
  const out = Object.fromEntries(STATES.map(s => [s, 0]));
  for (const r of readQueue(path).values()) out[r.state] = (out[r.state] ?? 0) + 1;
  return out;
}
