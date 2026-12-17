#!/usr/bin/env node
/**
 * Upload approved clips.
 *
 *   npm run post                       what WOULD be uploaded (dry run)
 *   npm run post -- --yes              upload every approved clip, as PRIVATE
 *   npm run post -- --yes --limit 2    at most two
 *   npm run post -- --yes --privacy unlisted|public
 *
 * Dry run is the default and the flag is spelled --yes, not --dry-run=false:
 * the safe thing should be what happens when someone types the command from
 * memory. Review first with `npm run queue`; only `approved` rows are sent.
 *
 * Needs YOUTUBE_CLIENT_ID, YOUTUBE_CLIENT_SECRET and YOUTUBE_REFRESH_TOKEN
 * (see .env handling in src/env.mjs).
 */
import { loadEnv } from '../src/env.mjs';
import { youtubePoster, postApproved } from '../src/post.mjs';

loadEnv();
const args = process.argv.slice(2);
const flag = (n, d) => { const i = args.indexOf(`--${n}`); return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : d; };
const live = args.includes('--yes');

// `--limit` with a missing or non-numeric value must be an error, not "no
// limit": the fallback for an absent flag is Infinity, which is the one value a
// typo must never reach on a command that publishes to a real account.
let limit = Infinity;
if (args.includes('--limit')) {
  limit = Number(flag('limit'));
  if (!Number.isInteger(limit) || limit < 0) {
    console.error(`--limit needs a whole number, got ${JSON.stringify(flag('limit') ?? null)}`);
    process.exit(1);
  }
}

let results;
try {
  results = await postApproved({
    dryRun: !live,
    poster: live ? youtubePoster({ privacy: flag('privacy', 'private') }) : undefined,
    limit,
    log: (m) => console.log(m),
  });
} catch (e) {
  console.error(e.message);
  process.exit(1);
}

if (!results.length) console.log('nothing approved to post');
for (const r of results) {
  if (r.status === 'dry-run') console.log(`would post ${r.id} (${(r.bytes / 1e6).toFixed(1)} MB)`);
}
if (!live && results.length) console.log('\ndry run: nothing was sent. Re-run with --yes to upload as private.');
if (results.some(r => r.status === 'failed')) process.exitCode = 1;
