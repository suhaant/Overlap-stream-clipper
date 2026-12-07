#!/usr/bin/env node
/**
 * Get a YouTube refresh token, once.
 *
 *   npm run youtube-auth
 *
 * Before running this you need an OAuth client. In Google Cloud Console:
 * create a project, enable the YouTube Data API v3, configure the OAuth
 * consent screen as External and add yourself as a test user, then create an
 * OAuth client ID of type "Desktop app". Put its two values in .env as
 * YOUTUBE_CLIENT_ID and YOUTUBE_CLIENT_SECRET.
 *
 * This then opens the consent screen, catches the redirect on localhost, and
 * writes YOUTUBE_REFRESH_TOKEN into .env for you. The token is not printed:
 * it is a long-lived credential for your YouTube account, and a terminal
 * scrollback is a worse place for it than a gitignored file.
 */
import { createServer } from 'node:http';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { loadEnv } from '../src/env.mjs';
import { consentUrl, exchangeCode, upsertEnv, redirectUri } from '../src/youtube-auth.mjs';

loadEnv();

const PORT = Number(process.env.YOUTUBE_AUTH_PORT || 8710);
const clientId = process.env.YOUTUBE_CLIENT_ID;
const clientSecret = process.env.YOUTUBE_CLIENT_SECRET;

if (!clientId || !clientSecret) {
  console.error(
    'YOUTUBE_CLIENT_ID and YOUTUBE_CLIENT_SECRET must be in .env first.\n' +
    'Create an OAuth client of type "Desktop app" in Google Cloud Console,\n' +
    'with the YouTube Data API v3 enabled, and put its two values there.',
  );
  process.exit(1);
}

const url = consentUrl({ clientId, port: PORT });

const done = new Promise((resolve, reject) => {
  const server = createServer(async (req, res) => {
    const u = new URL(req.url, redirectUri(PORT));
    const code = u.searchParams.get('code');
    const error = u.searchParams.get('error');
    const reply = (msg) => {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(`${msg}\n`);
    };

    if (error) { reply(`Authorisation refused: ${error}. Nothing was saved.`); server.close(); return reject(new Error(error)); }
    if (!code) { reply('Waiting for the authorisation code.'); return; }

    try {
      const { refreshToken, scope } = await exchangeCode({ code, clientId, clientSecret, port: PORT });
      reply('Done. The refresh token is saved in .env; you can close this tab.');
      server.close();
      resolve({ refreshToken, scope });
    } catch (e) {
      reply(`Token exchange failed: ${e.message}`);
      server.close();
      reject(e);
    }
  });
  server.listen(PORT, '127.0.0.1', () => {
    console.log('Open this in a browser and approve the upload permission:\n');
    console.log(`  ${url}\n`);
    console.log(`Listening on ${redirectUri(PORT)} for the redirect. Ctrl-C to stop.`);
  });
  server.on('error', reject);
});

let result;
try {
  result = await done;
} catch (e) {
  console.error(`\n${e.message}`);
  process.exit(1);
}

const path = '.env';
const before = existsSync(path) ? readFileSync(path, 'utf8') : '';
writeFileSync(path, upsertEnv(before, 'YOUTUBE_REFRESH_TOKEN', result.refreshToken), 'utf8');

console.log(`\nSaved YOUTUBE_REFRESH_TOKEN to ${path} (granted: ${result.scope || 'unknown scope'}).`);
console.log('Next: npm run post        — dry run, shows what would upload');
console.log('      npm run post -- --yes --limit 1   — upload one, as private');
