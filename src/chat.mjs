import { EventEmitter } from 'node:events';

/**
 * Anonymous read-only Twitch chat client.
 *
 * Twitch accepts an unauthenticated IRC login if the nick looks like
 * `justinfan<digits>`. It is undocumented but long-standing, and it means we can
 * read any public channel's chat with zero credentials and zero rate-limit risk.
 * Twitch officially steers new projects to EventSub `channel.chat.message`, which
 * needs a user token + `user:read:chat`. For a pitch demo, justinfan is the right
 * call: no OAuth dance, nothing to leak. Production would use EventSub.
 */
/**
 * How long a connection may go completely silent before we stop believing in it.
 *
 * Twitch sends an IRC PING every five minutes or so, and a socket that is
 * really up therefore delivers *something* on that cadence even in a dead
 * channel. Ten minutes is two missed pings: long enough never to fire on a
 * healthy connection, short enough that a lost hour stays a lost ten minutes.
 */
export const STALE_MS = 10 * 60_000;

export class TwitchChat extends EventEmitter {
  constructor(channel, { staleMs = STALE_MS, backoffBaseMs = 1000 } = {}) {
    super();
    this.channel = channel.toLowerCase().replace(/^#/, '');
    this.ws = null;
    this.closed = false;
    this.reconnects = 0;
    this.staleMs = staleMs;
    this.backoffBaseMs = backoffBaseMs;
    this.lastInboundAt = null;
    // Bumped on every (re)connect. Listeners captured on an old socket check
    // it and go quiet, so a `close` arriving after the watchdog already gave
    // up on that socket cannot schedule a second reconnect.
    this.generation = 0;
    this.watchdog = null;
  }

  connect() {
    const gen = ++this.generation;
    const mine = () => !this.closed && this.generation === gen;

    const ws = new WebSocket('wss://irc-ws.chat.twitch.tv:443');
    this.ws = ws;
    this.lastInboundAt = Date.now();

    ws.addEventListener('open', () => {
      if (!mine()) return;
      ws.send('CAP REQ :twitch.tv/tags twitch.tv/commands');
      ws.send(`NICK justinfan${Math.floor(Math.random() * 999999)}`);
      ws.send(`JOIN #${this.channel}`);
      this.reconnects = 0;
      this.lastInboundAt = Date.now();
      this.emit('open');
    });

    ws.addEventListener('message', (ev) => {
      if (!mine()) return;
      // Any inbound byte counts, PING included -- this is a liveness clock,
      // not a chat-activity clock. A quiet channel on a healthy socket must
      // not look the same as a socket that is gone.
      this.lastInboundAt = Date.now();
      for (const line of String(ev.data).split('\r\n')) {
        if (line) this.#line(line, ws);
      }
    });

    ws.addEventListener('close', () => {
      if (!mine()) return;
      // Twitch drops idle/greedy connections. Back off and rejoin.
      this.#reconnect();
    });

    ws.addEventListener('error', (e) => { if (mine()) this.emit('error', e); });

    /**
     * Watch for a socket that is open as far as we are concerned and dead as
     * far as the network is concerned.
     *
     * This is the failure that cost 7 hours of unrecoverable chat on
     * 2026-11-29. The machine slept; every connection died without a FIN, so
     * no `close` event ever fired, so the reconnect above never ran. The
     * recorder went on reporting itself up, writing hourly files that stayed
     * empty, and the supervisor saw a healthy process because the process was
     * healthy -- it was the sockets that were gone. Nothing short of a
     * positive liveness check catches that, because every signal we had was
     * the absence of one.
     */
    clearInterval(this.watchdog);
    this.watchdog = setInterval(() => {
      if (!mine()) return;
      const silent = Date.now() - this.lastInboundAt;
      if (silent < this.staleMs) return;
      this.emit('stale', silent);
      this.#reconnect();
    }, Math.min(60_000, Math.max(20, Math.floor(this.staleMs / 2))));
    // The watchdog must never be the reason the process stays alive: while
    // connected the socket holds the loop open, and during backoff the
    // reconnect timer does.
    this.watchdog.unref?.();

    return this;
  }

  /**
   * Drop the current socket and rejoin after a backoff.
   *
   * Bumping the generation first is what makes this safe to call from two
   * places at once: the loser's listeners are already inert by the time it
   * gets here.
   */
  #reconnect() {
    this.generation++;
    clearInterval(this.watchdog);
    this.watchdog = null;
    const dead = this.ws;
    this.ws = null;
    try { dead?.close(); } catch {}
    const delay = Math.min(30000, this.backoffBaseMs * 2 ** this.reconnects++);
    this.emit('reconnecting', delay);
    this.reconnectTimer = setTimeout(() => { if (!this.closed) this.connect(); }, delay);
  }

  #line(line, ws = this.ws) {
    if (line.startsWith('PING')) { ws?.send('PONG :tmi.twitch.tv'); return; }

    const m = line.match(/^@(\S*) :(\w+)!\S+ PRIVMSG #\S+ :(.*)$/);
    if (!m) {
      const raid = parseRaid(line);
      if (raid) { this.emit('raid', raid); return; }
      if (line.includes(' ROOMSTATE ')) this.emit('roomstate', line);
      return;
    }

    const tags = {};
    for (const pair of m[1].split(';')) {
      const i = pair.indexOf('=');
      tags[pair.slice(0, i)] = pair.slice(i + 1);
    }

    // Native Twitch emotes arrive in the `emotes` tag. Third-party emotes
    // (7TV/BTTV) -- which is where KEKW, LULW, Sadge actually live -- come
    // through as plain text. So text matching matters more than this tag.
    const emoteCount = tags.emotes
      ? tags.emotes.split('/').reduce((n, e) => n + e.split(',').length, 0)
      : 0;

    this.emit('message', {
      // tmi-sent-ts is Twitch's own clock: better than ours for ordering.
      t: tags['tmi-sent-ts'] ? Number(tags['tmi-sent-ts']) : Date.now(),
      user: tags['user-id'] || m[2],
      login: m[2],
      text: m[3],
      emoteCount,
      sub: tags.subscriber === '1',
      mod: tags.mod === '1',
    });
  }

  close() {
    this.closed = true;
    clearInterval(this.watchdog);
    clearTimeout(this.reconnectTimer);
    this.watchdog = null;
    this.ws?.close();
  }
}

/**
 * A raid notice: another streamer ending their broadcast and sending their
 * audience here.
 *
 * Twitch announces it as `USERNOTICE` with `msg-id=raid`, which needs the
 * `twitch.tv/commands` capability this client already requests. It matters
 * because a raid is the one event that produces a crowd-shaped spike with no
 * moment behind it: hundreds of new people arrive within seconds and paste the
 * same raid emote or message, which is convergence in the exact shape the
 * detector is built to reward. Nothing in the chat text distinguishes it from
 * a real reaction, so the only reliable signal is the notice itself.
 *
 * Returns null for anything that is not a raid, including malformed lines.
 */
export function parseRaid(line) {
  if (!line.includes(' USERNOTICE ')) return null;
  const tagStr = line.match(/^@(\S*) /)?.[1];
  if (!tagStr) return null;
  const tags = {};
  for (const pair of tagStr.split(';')) {
    const i = pair.indexOf('=');
    if (i > 0) tags[pair.slice(0, i)] = pair.slice(i + 1);
  }
  if (tags['msg-id'] !== 'raid') return null;
  const viewers = Number(tags['msg-param-viewerCount']);
  return {
    t: tags['tmi-sent-ts'] ? Number(tags['tmi-sent-ts']) : Date.now(),
    login: tags['msg-param-login'] || tags.login || null,
    viewers: Number.isFinite(viewers) ? viewers : null,
  };
}

/**
 * Messages per minute, measured on Twitch's clock.
 *
 * Pure and kept here rather than in the probe that uses it: the one rule it
 * has to obey is that the rate comes from `tmi-sent-ts` and never from our
 * clock. Mixing the two has produced a wrong number twice in this project --
 * feature windows drifting in watch.mjs, and a 25-second probe that fired at
 * 87 seconds and reported a channel at a fifth of its real rate.
 *
 * Returns null rather than a guess when the sample is too thin to divide by: a
 * span under two seconds makes the denominator noise.
 */
export function rateOf(messages) {
  const ts = messages.map(m => m.t).sort((a, b) => a - b);
  const spanMs = ts.length >= 2 ? ts[ts.length - 1] - ts[0] : 0;
  return {
    perMin: spanMs > 2000 ? messages.length / (spanMs / 60_000) : null,
    messages: messages.length,
    chatters: new Set(messages.map(m => m.user)).size,
    spanMs,
  };
}
