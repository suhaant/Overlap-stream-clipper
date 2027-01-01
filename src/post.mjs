import { execFile } from 'node:child_process';
import { closeSync, openSync, readFileSync, unlinkSync, writeSync } from 'node:fs';
import { readFile as fsReadFile, stat as fsStat } from 'node:fs/promises';
import { promisify } from 'node:util';
import { probeVideo, unusableReason, MIN_CLIP_SECONDS } from './probe.mjs';
import { QUEUE_PATH, list, markPosted, readQueue, setState } from './queue.mjs';

// Re-exported: the probe moved to probe.mjs so render.mjs can use it without importing the poster.
export { probeVideo, MIN_CLIP_SECONDS };

/**
 * THE POSTING STAGE: approved clips in the queue -> YouTube Shorts.
 *
 * This is the last verb in watch -> when -> edit -> post. It is built to be
 * hard to misuse, because the detector's measured precision (~40% against the
 * clip button on a held-out channel) means an unreviewed pipeline would put
 * three bad clips on a real account for every two good ones. So:
 *
 *   - Only `approved` rows are ever uploaded. A person decides; this executes.
 *   - Uploads land PRIVATE unless the caller asks otherwise. Flipping a video
 *     public is one click in Studio; un-publishing one that was seen is not.
 *   - The batch stops at the first quota error instead of burning through the
 *     rest, because every remaining upload would fail the same way.
 *
 * WHY YOUTUBE FIRST. It is the one short-form platform whose upload API is
 * open to an individual developer: an OAuth refresh token and nothing else.
 * TikTok's Content Posting API needs an app audit before it will publish
 * anything but private drafts, and Reels needs a Business account and a
 * public media URL. Adding either later is one more object with the same
 * `upload(clip)` shape as the one below; nothing here is YouTube-specific
 * except that object.
 *
 * WHY A SEAM. Credentials do not exist where this was written, and an upload
 * that has never run is the worst kind of untested code: it fails on the first
 * real clip, in front of the account it was meant to feed. `fetchImpl` and
 * `readFile` are injected so the whole protocol -- token refresh, resumable
 * session, byte upload, the 401 and quota paths -- runs in tests against a
 * fake. What a fake cannot prove is that Google's real responses match it;
 * that is the one thing the first live run has to check (see BACKLOG).
 */

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const UPLOAD_URL = 'https://www.googleapis.com/upload/youtube/v3/videos';

/** Shorts are classified by the platform from shape; the title tag is a hint, not a switch. */
const SHORTS_TAG = '#Shorts';
/** YouTube rejects titles over 100 characters, and the tag has to survive truncation. */
const TITLE_MAX = 100;
/** Category 20 is Gaming. */
const CATEGORY_GAMING = '20';

/**
 * Read credentials at call time, like twitch-api.mjs, so a process that never
 * uploads (a test, `npm run post` in dry-run) does not need them.
 */
export function youtubeCredentials(env = process.env) {
  const clientId = env.YOUTUBE_CLIENT_ID;
  const clientSecret = env.YOUTUBE_CLIENT_SECRET;
  const refreshToken = env.YOUTUBE_REFRESH_TOKEN;
  const missing = [
    ['YOUTUBE_CLIENT_ID', clientId], ['YOUTUBE_CLIENT_SECRET', clientSecret],
    ['YOUTUBE_REFRESH_TOKEN', refreshToken],
  ].filter(([, v]) => !v).map(([k]) => k);
  if (missing.length) {
    throw new Error(
      `${missing.join(', ')} must be set. Create an OAuth client in Google Cloud ` +
      'Console, authorise the youtube.upload scope once, and keep the refresh token.',
    );
  }
  return { clientId, clientSecret, refreshToken };
}

/** Truncate on a word boundary where there is one, never mid-surrogate-pair. */
function clamp(text, max) {
  const chars = [...text];
  if (chars.length <= max) return text;
  const cut = chars.slice(0, max - 1).join('');
  const space = cut.lastIndexOf(' ');
  return (space > max * 0.6 ? cut.slice(0, space) : cut).trimEnd() + '…';
}

/**
 * Title and description for a queue row.
 *
 * The title is the `hook` the caption already carries, so the clip and its
 * title say the same thing. The #Shorts tag is reserved room, trimmed from the
 * hook rather than from the tag: a long hook losing its tail is cosmetic, a
 * title that loses the tag is a Short that may not be filed as one.
 */
const PRIVACIES = ['private', 'unlisted', 'public'];
function assertPrivacy(privacy) {
  if (!PRIVACIES.includes(privacy)) throw new Error(`unknown privacy: ${privacy}`);
}

export function buildMetadata(row, { privacy = 'private' } = {}) {
  assertPrivacy(privacy);
  // Angle brackets and control characters are stripped because the API refuses
  // a title containing `<` or `>` (documented as `invalidTitle`), and the hook
  // can carry words a viewer typed or whisper heard. One such hook would
  // otherwise fail its clip on every retry. If nothing is left, the default
  // stands in rather than a title that is only the tag.
  const cleaned = String(row.hook ?? '').replace(/[<>\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  const hook = cleaned || 'chat erupted at this moment';
  const title = `${clamp(hook, TITLE_MAX - SHORTS_TAG.length - 1)} ${SHORTS_TAG}`;
  const lines = [];
  if (row.channel) lines.push(`From ${row.channel}'s stream.`);
  // Attribution is the part of this that is not optional: the footage is the
  // streamer's, and a description that does not say so is the repost the
  // README's rights section warns about.
  if (row.channel) lines.push(`Watch live: https://www.twitch.tv/${row.channel}`);
  lines.push('', 'Clipped automatically from live chat reaction.');
  return {
    snippet: { title, description: lines.join('\n'), categoryId: CATEGORY_GAMING },
    status: {
      privacyStatus: privacy,
      // Mandatory declaration. Gaming footage is not made for kids, and
      // leaving it unset makes the API reject or default it inconsistently.
      selfDeclaredMadeForKids: false,
    },
  };
}

/** 403 reasons that describe the credentials or account, not one clip. */
const ACCOUNT_REASONS = /^(insufficientPermissions|youtubeSignupRequired|accessNotConfigured|authError|forbidden)$/i;

/** Error carrying whether retrying later could help, so the batch loop can decide. */
class PostError extends Error {
  constructor(message, { quota = false, auth = false, maybeLive = false } = {}) {
    super(message);
    this.quota = quota;
    this.auth = auth;
    this.maybeLive = maybeLive;
  }
}

/**
 * A YouTube Shorts uploader. `upload(clip)` resolves `{ id, url }` or throws.
 *
 * Uses the resumable protocol even for small files: it is the only one that
 * takes metadata and bytes as separate requests, so a failure on the byte
 * request cannot half-create a video with no title.
 */
export function youtubePoster({
  credentials = youtubeCredentials,
  fetchImpl = fetch,
  readFile = fsReadFile,
  privacy = 'private',
  now = Date.now,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  retries = 3,
} = {}) {
  // Checked here and not left to buildMetadata inside upload(): there it throws
  // per clip, so a typo like `--privacy publc` would be caught by postApproved's
  // per-clip handler and mark EVERY approved row `failed` before anyone noticed.
  assertPrivacy(privacy);
  let token = null;   // { value, expiresAt }

  async function accessToken({ force = false } = {}) {
    if (!force && token && now() < token.expiresAt - 60_000) return token.value;
    const { clientId, clientSecret, refreshToken } = credentials();
    const res = await fetchImpl(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: clientId, client_secret: clientSecret,
        refresh_token: refreshToken, grant_type: 'refresh_token',
      }),
    });
    // The body is not echoed: an OAuth error can quote the client id, and
    // this message goes to a log and into the queue's note field.
    if (!res.ok) throw new PostError(`youtube token refresh failed: ${res.status}`, { auth: true });
    const json = await res.json();
    if (!json.access_token) throw new PostError('youtube token response had no access_token', { auth: true });
    token = { value: json.access_token, expiresAt: now() + (Number(json.expires_in) || 3600) * 1000 };
    return token.value;
  }

  /** One authorised request; a 401 mints a fresh token and retries exactly once. */
  async function authed(url, init) {
    for (let attempt = 0; ; attempt++) {
      const t = await accessToken({ force: attempt > 0 });
      const res = await fetchImpl(url, { ...init, headers: { ...init.headers, authorization: `Bearer ${t}` } });
      if (res.status === 401 && attempt === 0) continue;
      return res;
    }
  }

  async function fail(res, what) {
    let reason = '';
    try { reason = (await res.json())?.error?.errors?.[0]?.reason ?? ''; } catch { /* non-JSON body */ }
    // quotaExceeded and uploadLimitExceeded both mean "stop for the day": the
    // default quota is a few uploads, and the rest of a batch would burn
    // requests to learn the same thing.
    const quota = /quota|uploadLimit|rateLimit/i.test(reason);
    // A 403 for the account or the grant (a refresh token minted without the
    // upload scope, a Google account with no channel, the API not enabled on
    // the project) fails every clip the same way, exactly like a 401. Without
    // this the batch would try, and mark failed, every remaining approved clip.
    const auth = res.status === 401 || ACCOUNT_REASONS.test(reason);
    return new PostError(`youtube ${what} failed: ${res.status}${reason ? ` ${reason}` : ''}`,
      { quota, auth });
  }

  const transient = (res) => res.status >= 500 && res.status < 600;

  /** Retry a request on a 5xx or a thrown network error, with backoff. Anything else is final. */
  async function withRetry(send) {
    for (let attempt = 0; ; attempt++) {
      let res = null;
      try { res = await send(); } catch (e) { if (attempt >= retries) throw e; }
      if (res && (!transient(res) || attempt >= retries)) return res;
      await sleep(1000 * 2 ** attempt);
    }
  }

  /**
   * PUT the bytes, resuming rather than restarting when the connection fails.
   *
   * A clip is a few MB, but a failure at 90% that restarts from zero still
   * costs a retry the upload did not need, and more importantly a PUT whose
   * response was lost may have SUCCEEDED: blindly re-sending could create the
   * video twice. So after any 5xx or thrown error we ask the session what it
   * has (`bytes *` + total, no body) and act on the answer: 200/201 means it
   * finished and the answer is the video; 308 carries the received range.
   * 404/410 means the session is gone, which is a real failure.
   */
  async function sendBytes(session, bytes) {
    const total = bytes.length;
    let start = 0;
    let res = null;
    let thrown = null;
    for (let attempt = 0; ; attempt++) {
      const last = attempt >= retries;
      try {
        res = await authed(session, {
          method: 'PUT',
          headers: start === 0
            ? { 'content-type': 'video/mp4', 'content-length': String(total) }
            : { 'content-type': 'video/mp4', 'content-length': String(total - start),
                'content-range': `bytes ${start}-${total - 1}/${total}` },
          body: start === 0 ? bytes : bytes.subarray(start),
        });
        if (!transient(res)) return res;
        thrown = null;
      } catch (e) {
        res = null;
        thrown = e;
      }
      if (!last) await sleep(1000 * 2 ** attempt);
      // Asked after EVERY failed send, the last one included. The final PUT is
      // as likely as any other to have landed with its response lost, and
      // giving up without asking turned a finished upload into a `failed` row
      // that a person would re-approve, which is a duplicate on the account.
      let status = null;
      try {
        status = await authed(session, {
          method: 'PUT',
          headers: { 'content-length': '0', 'content-range': `bytes */${total}` },
        });
      } catch { /* unanswered: handled below */ }
      if (status && (status.status === 200 || status.status === 201)) return status;
      if (status && status.status === 308) {
        const m = /bytes=\d+-(\d+)/.exec(status.headers.get('range') ?? '');
        start = m ? Number(m[1]) + 1 : 0;
      } else if (status && !transient(status)) return status;   // 404/410: session expired
      if (last) {
        // The session itself says the bytes are incomplete: a plain failure.
        if (status && status.status === 308) { if (res) return res; throw thrown; }
        // Bytes went out, the answer was lost, and the session would not say
        // whether they landed. That is not "failed": the video may exist.
        throw new PostError('youtube upload sent its bytes but never got a definite answer: ' +
          'it MAY BE LIVE, check Studio before re-approving', { maybeLive: true });
      }
    }
  }

  return {
    platform: 'youtube',
    async upload(clip) {
      const bytes = await readFile(clip.path);
      const meta = buildMetadata(clip.row ?? {}, { privacy });

      // Opening a session creates nothing until bytes arrive, so retrying it on
      // a 5xx or a dropped connection cannot duplicate a video.
      const init = await withRetry(() => authed(`${UPLOAD_URL}?uploadType=resumable&part=snippet,status`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json; charset=UTF-8',
          'x-upload-content-type': 'video/mp4',
          'x-upload-content-length': String(bytes.length),
        },
        body: JSON.stringify(meta),
      }));
      if (!init.ok) throw await fail(init, 'upload session');
      const session = init.headers.get('location');
      if (!session) throw new PostError('youtube upload session returned no Location');

      // The session URL is pre-authorised and carries its own credentials, but
      // sending the bearer token is harmless and some proxies require it.
      const put = await sendBytes(session, bytes);
      if (!put.ok) throw await fail(put, 'upload');
      // The bytes were accepted (put.ok), so from here a failure to read the
      // answer does NOT mean there is no video. Saying so lets postApproved
      // stop rather than mark the row failed and invite a second upload.
      let json = null;
      try { json = await put.json(); } catch { /* unreadable body */ }
      if (!json?.id) {
        throw new PostError('youtube accepted the upload but returned no video id: it MAY BE LIVE, ' +
          'check Studio before re-approving', { maybeLive: true });
      }
      return { id: json.id, url: `https://youtube.com/shorts/${json.id}` };
    },
  };
}

/**
 * Upload every approved clip. Never throws for one bad clip.
 *
 * Returns a result per attempted row. With `dryRun` nothing is read, sent or
 * written to the queue; it reports what WOULD go, which is the only mode the
 * CLI runs in unless told otherwise.
 *
 * THE DANGEROUS WINDOW is between the upload succeeding and markPosted
 * landing. If that write fails the video is live and the queue says
 * `approved`, so the next run would upload it again. The url is therefore
 * put in the thrown error and returned in the result, and the loop stops
 * rather than carrying on with a queue it can no longer trust.
 */
/**
 * One live posting run at a time per queue.
 *
 * `postApproved` reads the approved rows once and then uploads them over
 * minutes. A second run started in that window (a cron firing while a person
 * runs it by hand, or a re-run after a terminal hang) sees the same rows still
 * `approved` and uploads each a second time: duplicate videos on a real
 * account, which cannot be un-seen. Exclusive creation of a lock file is the
 * one primitive that is atomic across processes without a dependency. A lock
 * whose owner is dead is taken over, because a crashed run must not block
 * posting until someone finds a file to delete.
 */
export function acquirePostLock(path) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(path, 'wx');
      writeSync(fd, String(process.pid));
      closeSync(fd);
      return () => { try { unlinkSync(path); } catch { /* already gone */ } };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let pid = NaN;
      try { pid = Number(readFileSync(path, 'utf8')); } catch { continue; }   // vanished: try again
      let alive = true;
      // Signal 0 only tests existence; EPERM means it exists under another user.
      if (Number.isInteger(pid) && pid > 0) {
        try { process.kill(pid, 0); } catch (k) { alive = k.code === 'EPERM'; }
      } else {
        alive = false;   // empty or garbled: a writer died between create and write
      }
      if (alive) throw new Error(`another post run holds ${path} (pid ${pid}); wait for it, or delete the file if you are sure it is dead`);
      try { unlinkSync(path); } catch { /* someone else took it over first; the retry will see theirs */ }
    }
  }
  throw new Error(`could not take ${path}: another run is racing for it`);
}

export async function postApproved(opts = {}) {
  // A dry run sends nothing, so it may overlap anything.
  if (opts.dryRun === false && opts.poster) {
    const release = acquirePostLock(`${opts.queuePath ?? QUEUE_PATH}.post.lock`);
    try { return await postApprovedLocked(opts); } finally { release(); }
  }
  return postApprovedLocked(opts);
}

async function postApprovedLocked({
  poster, queuePath, dryRun = true, limit = Infinity,
  stat = fsStat, probe = probeVideo, log = () => {},
} = {}) {
  if (!poster && !dryRun) throw new Error('postApproved needs a poster');
  // NaN compares false against everything, so `length >= NaN` never stops the
  // loop: a mistyped `--limit abc` would silently mean "no limit".
  if (!(limit >= 0)) throw new Error(`limit must be a number >= 0, got ${limit}`);
  const results = [];
  for (const row of list({ state: 'approved' }, queuePath)) {
    if (results.filter(r => r.status !== 'skipped').length >= limit) break;

    // A missing file is not a failure of the platform and retrying cannot fix
    // it, so it is skipped loudly rather than marked failed against the poster.
    let size = 0;
    try { size = row.clipPath ? (await stat(row.clipPath)).size : 0; } catch { /* size stays 0 */ }
    if (!size) {
      results.push({ id: row.id, status: 'skipped', reason: row.clipPath ? 'file missing or empty' : 'no clipPath' });
      log(`skip ${row.id}: ${results.at(-1).reason}`);
      continue;
    }
    // A positive "there is no picture here" is disqualifying; an inconclusive
    // probe is not, or a machine without ffprobe could post nothing at all.
    const seen = await probe(row.clipPath);
    const reason = unusableReason(seen);
    if (reason) {
      results.push({ id: row.id, status: 'skipped', reason });
      log(`skip ${row.id}: ${reason}`);
      continue;
    }

    if (dryRun) { results.push({ id: row.id, status: 'dry-run', bytes: size }); continue; }

    // `list` above is a snapshot, and a batch runs for minutes. A person who
    // rejects a clip in the review tab while an earlier one is uploading (a
    // spoiler, a streamer's card on screen) has made the decision this stage
    // exists to honour; uploading from the stale snapshot would put that clip
    // on the account and then `markPosted` over the rejection. Asked again
    // right before the bytes go, so the window is one read, not a whole batch.
    const now = readQueue(queuePath).get(row.id)?.state;
    if (now !== 'approved') {
      results.push({ id: row.id, status: 'skipped', reason: `no longer approved (now ${now ?? 'gone'})` });
      log(`skip ${row.id}: ${results.at(-1).reason}`);
      continue;
    }

    let out;
    try {
      out = await poster.upload({ path: row.clipPath, row });
    } catch (e) {
      // `failed` is not terminal, so a person can re-approve after fixing the cause.
      try {
        setState(row.id, 'failed', { note: e.message.slice(0, 200), platform: poster.platform }, queuePath);
      } catch (writeErr) {
        // The queue is unwritable (disk full, file locked), so the row stays
        // `approved` and the next run would upload it again. Left to propagate,
        // the fs error would also replace what the platform said, and for a
        // maybe-live upload that was the one line that mattered.
        throw new Error(`${row.id} upload failed (${e.message}) and the queue could not record it ` +
          `(${writeErr.message}); the row is still approved` +
          (e.maybeLive ? ', and the video MAY BE LIVE: check the account before running again' : ''));
      }
      results.push({ id: row.id, status: 'failed', error: e.message, quota: !!e.quota });
      log(`failed ${row.id}: ${e.message}`);
      // Quota and auth would fail every later clip identically; a maybe-live
      // upload means the queue is no longer a trustworthy record of what exists.
      if (e.quota || e.auth || e.maybeLive) break;
      continue;
    }
    try {
      markPosted(row.id, { platform: poster.platform, url: out.url }, queuePath);
    } catch (e) {
      results.push({ id: row.id, status: 'posted-unrecorded', url: out.url });
      throw new Error(`${row.id} IS LIVE at ${out.url} but the queue could not record it (${e.message}); ` +
        'mark it posted by hand before running again or it will upload twice');
    }
    results.push({ id: row.id, status: 'posted', url: out.url });
    log(`posted ${row.id} -> ${out.url}`);
  }
  return results;
}
