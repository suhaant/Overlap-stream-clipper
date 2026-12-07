/**
 * The one-time OAuth dance that turns a Google OAuth client into a refresh
 * token this project can upload with.
 *
 * Only ever run by hand, by the person whose YouTube account it is. Nothing
 * here is on the posting path: `src/post.mjs` takes the refresh token as
 * given and never sees the consent screen.
 *
 * The loopback redirect is not a style choice. Google turned off the
 * out-of-band flow ("urn:ietf:wg:oauth:2.0:oob") for new clients, so a Desktop
 * app client hands its code back to http://localhost on a port of our
 * choosing, and something has to be listening there to catch it.
 */

export const SCOPE = 'https://www.googleapis.com/auth/youtube.upload';
const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';

export const redirectUri = (port) => `http://localhost:${port}`;

/**
 * Where to send someone to consent.
 *
 * `access_type=offline` is what makes Google issue a refresh token at all, and
 * `prompt=consent` is what makes it issue a NEW one: a second authorisation of
 * an already-granted client returns an access token and no refresh token,
 * which is a confusing way to get an empty variable.
 */
export function consentUrl({ clientId, port, scope = SCOPE }) {
  if (!clientId) throw new Error('YOUTUBE_CLIENT_ID must be set');
  const q = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri(port),
    response_type: 'code',
    scope,
    access_type: 'offline',
    prompt: 'consent',
  });
  return `${AUTH_URL}?${q}`;
}

/** Trade the one-time code for a refresh token. */
export async function exchangeCode({
  code, clientId, clientSecret, port, fetchImpl = fetch,
}) {
  const res = await fetchImpl(TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: redirectUri(port),
      grant_type: 'authorization_code',
    }).toString(),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(`token exchange failed (${res.status}): ${json.error_description || json.error || 'no reason given'}`);
  }
  if (!json.refresh_token) {
    throw new Error(
      'Google returned no refresh token. That happens when the client was ' +
      'already authorised; revoke it at myaccount.google.com/permissions and run this again.',
    );
  }
  return { refreshToken: json.refresh_token, scope: json.scope };
}

/**
 * Set a variable in a .env file's text, replacing it in place if it is already
 * there and appending it if not.
 *
 * In place matters: re-running this must not leave two YOUTUBE_REFRESH_TOKEN
 * lines, because `process.loadEnvFile` would take the last one and the file
 * would stop saying what is in use.
 */
export function upsertEnv(text, key, value) {
  const line = `${key}=${value}`;
  const re = new RegExp(`^${key}=.*$`, 'm');
  if (re.test(text)) return text.replace(re, line);
  return (text.endsWith('\n') || text === '' ? text : text + '\n') + line + '\n';
}
