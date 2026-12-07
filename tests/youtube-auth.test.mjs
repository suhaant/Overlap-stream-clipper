import { test } from 'node:test';
import assert from 'node:assert/strict';
import { consentUrl, exchangeCode, upsertEnv, redirectUri, SCOPE }
  from '../src/youtube-auth.mjs';

const reply = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});

test('the consent url asks for the things that make a refresh token appear', () => {
  const u = new URL(consentUrl({ clientId: 'cid.apps.googleusercontent.com', port: 8710 }));
  const q = u.searchParams;

  assert.equal(q.get('access_type'), 'offline',
    'without this Google issues no refresh token at all');
  assert.equal(q.get('prompt'), 'consent',
    're-authorising an already-granted client returns no refresh token without this');
  // The literal, not the constant: comparing the url against SCOPE would pass
  // just as happily if SCOPE were youtube.readonly, which cannot upload.
  assert.equal(q.get('scope'), 'https://www.googleapis.com/auth/youtube.upload');
  assert.equal(SCOPE, 'https://www.googleapis.com/auth/youtube.upload');
  assert.equal(q.get('response_type'), 'code');
  assert.equal(q.get('redirect_uri'), 'http://localhost:8710');
  assert.equal(q.get('client_id'), 'cid.apps.googleusercontent.com');
  assert.equal(u.origin + u.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
});

test('the consent url refuses to be built without a client id', () => {
  assert.throws(() => consentUrl({ port: 8710 }), /YOUTUBE_CLIENT_ID/);
});

test('the redirect uri is the same string in both halves of the flow', async () => {
  // Google compares this exactly between the consent request and the exchange;
  // a mismatch is the classic redirect_uri_mismatch and is worth pinning.
  const port = 9999;
  let sent;
  await exchangeCode({
    code: 'c', clientId: 'id', clientSecret: 'secret', port,
    fetchImpl: async (url, init) => { sent = new URLSearchParams(init.body); return reply(200, { refresh_token: 'r' }); },
  });
  const inConsent = new URL(consentUrl({ clientId: 'id', port })).searchParams.get('redirect_uri');
  assert.equal(sent.get('redirect_uri'), inConsent);
  // And that it is the port we are actually listening on. Matching each other
  // is not enough: both halves agreeing on the wrong port fails at Google.
  assert.equal(sent.get('redirect_uri'), `http://localhost:${port}`);
  assert.equal(redirectUri(port), `http://localhost:${port}`);
  assert.equal(redirectUri(8710), 'http://localhost:8710');
});

test('the exchange sends the code and asks for an authorization_code grant', async () => {
  let url, body;
  const out = await exchangeCode({
    code: 'the-code', clientId: 'id', clientSecret: 'secret', port: 1,
    fetchImpl: async (u, init) => { url = u; body = new URLSearchParams(init.body); return reply(200, { refresh_token: 'r3fresh', scope: SCOPE }); },
  });
  assert.equal(url, 'https://oauth2.googleapis.com/token');
  assert.equal(body.get('code'), 'the-code');
  assert.equal(body.get('grant_type'), 'authorization_code');
  assert.equal(body.get('client_secret'), 'secret');
  assert.deepEqual(out, { refreshToken: 'r3fresh', scope: SCOPE });
});

test('a response with no refresh token says why, rather than saving nothing', async () => {
  await assert.rejects(
    () => exchangeCode({
      code: 'c', clientId: 'id', clientSecret: 's', port: 1,
      // What Google actually returns for an already-authorised client.
      fetchImpl: async () => reply(200, { access_token: 'at', expires_in: 3599 }),
    }),
    /already authorised.*revoke/s,
  );
});

test('a refused exchange carries Google reason', async () => {
  await assert.rejects(
    () => exchangeCode({
      code: 'stale', clientId: 'id', clientSecret: 's', port: 1,
      fetchImpl: async () => reply(400, { error: 'invalid_grant', error_description: 'Bad Request' }),
    }),
    /400.*Bad Request/,
  );
});

test('upsertEnv replaces in place rather than appending a second line', () => {
  const before = 'TWITCH_CLIENT_ID=a\nYOUTUBE_REFRESH_TOKEN=old\nTWITCH_CLIENT_SECRET=b\n';
  const after = upsertEnv(before, 'YOUTUBE_REFRESH_TOKEN', 'new');

  assert.match(after, /YOUTUBE_REFRESH_TOKEN=new/);
  assert.equal(after.match(/YOUTUBE_REFRESH_TOKEN=/g).length, 1,
    'two lines would mean the file no longer says which one is in use');
  assert.match(after, /TWITCH_CLIENT_ID=a/, 'and the other variables survive');
  assert.match(after, /TWITCH_CLIENT_SECRET=b/);
});

test('upsertEnv appends when the key is absent, and keeps the file newline-terminated', () => {
  assert.equal(upsertEnv('A=1\n', 'B', '2'), 'A=1\nB=2\n');
  assert.equal(upsertEnv('A=1', 'B', '2'), 'A=1\nB=2\n', 'a file with no trailing newline');
  assert.equal(upsertEnv('', 'B', '2'), 'B=2\n', 'and an empty one');
});

test('upsertEnv does not match a key that merely ends with the name', () => {
  const after = upsertEnv('MY_YOUTUBE_REFRESH_TOKEN=theirs\n', 'YOUTUBE_REFRESH_TOKEN', 'mine');
  assert.match(after, /MY_YOUTUBE_REFRESH_TOKEN=theirs/, 'the other variable is untouched');
  assert.match(after, /^YOUTUBE_REFRESH_TOKEN=mine$/m);
});
