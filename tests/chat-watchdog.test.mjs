import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TwitchChat, STALE_MS } from '../src/chat.mjs';

/**
 * The failure these cover cost seven hours of unrecoverable chat.
 *
 * The machine slept, every Twitch socket died without a FIN, and so no
 * `close` event ever arrived. The old client only reconnected on `close`, so
 * it sat with a dead socket forever while reporting itself connected. Every
 * signal available was the *absence* of one, which is why these tests are
 * about silence rather than about errors.
 */

/** A socket that connects and then does exactly nothing, like a slept one. */
class FakeSocket {
  static made = [];
  constructor(url) {
    this.url = url;
    this.sent = [];
    this.closed = false;
    this.listeners = new Map();
    FakeSocket.made.push(this);
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  dispatch(type, ev) { for (const fn of this.listeners.get(type) ?? []) fn(ev); }
  send(s) { this.sent.push(s); }
  close() { this.closed = true; }
  /** Twitch's own handshake, so `open` work does not throw. */
  openUp() { this.dispatch('open', {}); }
  deliver(line) { this.dispatch('message', { data: `${line}\r\n` }); }
}

function withFakeSockets(fn) {
  const real = globalThis.WebSocket;
  FakeSocket.made = [];
  globalThis.WebSocket = FakeSocket;
  return (async () => { try { return await fn(); } finally { globalThis.WebSocket = real; } })();
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

test('a socket that goes silent without closing is reconnected', () => withFakeSockets(async () => {
  const chat = new TwitchChat('x', { staleMs: 60, backoffBaseMs: 1 });
  const stale = [];
  chat.on('stale', (ms) => stale.push(ms));
  chat.connect();
  FakeSocket.made[0].openUp();

  // Nothing ever arrives and nothing ever closes: the old client's exact trap.
  await sleep(250);
  chat.close();

  assert.ok(stale.length >= 1, 'watchdog should have reported the silence');
  assert.ok(stale[0] >= 60, `silence was measured (${stale[0]}ms)`);
  assert.ok(FakeSocket.made.length >= 2, `should have reconnected, made ${FakeSocket.made.length} sockets`);
  assert.ok(FakeSocket.made[0].closed, 'the dead socket should be let go of');
}));

test('inbound traffic keeps a healthy socket alive, PING included', () => withFakeSockets(async () => {
  const chat = new TwitchChat('x', { staleMs: 120, backoffBaseMs: 1 });
  chat.connect();
  const ws = FakeSocket.made[0];
  ws.openUp();

  // A dead-quiet channel on a live socket still gets Twitch's PING. That must
  // count as life, or the watchdog reconnects every healthy quiet channel.
  for (let i = 0; i < 6; i++) { await sleep(50); ws.deliver('PING :tmi.twitch.tv'); }
  await sleep(50);
  chat.close();

  assert.equal(FakeSocket.made.length, 1, 'a socket that is answering must not be dropped');
  assert.ok(ws.sent.includes('PONG :tmi.twitch.tv'), 'and we must answer the PING');
}));

test('a late close on the dropped socket does not open a second connection', () => withFakeSockets(async () => {
  const chat = new TwitchChat('x', { staleMs: 200, backoffBaseMs: 1 });
  chat.connect();
  const first = FakeSocket.made[0];
  first.openUp();

  await sleep(400);
  assert.equal(FakeSocket.made.length, 2, 'watchdog should have reconnected once by now');

  // Let the replacement settle in as healthy, so anything that happens next
  // is attributable to the late close and not to the watchdog firing again.
  const second = FakeSocket.made[1];
  second.openUp();
  second.deliver('PING :tmi.twitch.tv');

  // The OS finally reports the first socket gone. Both paths want to
  // reconnect; only one may, or a laptop waking produces a reconnect storm
  // and, worse, two live sockets writing the same channel's chat twice.
  first.dispatch('close', {});
  await sleep(60);
  chat.close();

  assert.equal(FakeSocket.made.length, 2,
    'the stale socket closing after the fact must be a no-op');
  assert.equal(chat.ws, second, 'and the healthy socket must still be the live one');
}));

test('close stops the watchdog, so the process can exit', () => withFakeSockets(async () => {
  const chat = new TwitchChat('x', { staleMs: 60, backoffBaseMs: 1 });
  chat.connect();
  FakeSocket.made[0].openUp();
  chat.close();
  const after = FakeSocket.made.length;
  await sleep(200);
  assert.equal(FakeSocket.made.length, after, 'a closed client must not keep reconnecting');
}));

test('the default stale window is two of Twitch\'s five-minute pings', () => {
  assert.equal(STALE_MS, 600_000);
});

test('a USERNOTICE raid is parsed; other notices and chat are not raids', async () => {
  const { parseRaid } = await import('../src/chat.mjs');
  const raid = '@msg-id=raid;msg-param-login=somestreamer;msg-param-viewerCount=1500;tmi-sent-ts=1700000000123 :tmi.twitch.tv USERNOTICE #chan';
  assert.deepEqual(parseRaid(raid), { t: 1700000000123, login: 'somestreamer', viewers: 1500 });
  assert.equal(parseRaid(raid.replace('msg-id=raid', 'msg-id=sub')), null);
  assert.equal(parseRaid(':tmi.twitch.tv PRIVMSG #chan :raid'), null);
  assert.equal(parseRaid('@msg-id=raid :tmi.twitch.tv NOTICE #chan'), null);
});

test('the chat client emits `raid` from a delivered notice', () => withFakeSockets(() => {
  const chat = new TwitchChat('chan').connect();
  const seen = [];
  chat.on('raid', (r) => seen.push(r));
  FakeSocket.made[0].openUp();
  FakeSocket.made[0].deliver('@msg-id=raid;msg-param-login=x;msg-param-viewerCount=40;tmi-sent-ts=5 :tmi.twitch.tv USERNOTICE #chan');
  chat.close();
  assert.equal(seen.length, 1);
  assert.equal(seen[0].viewers, 40);
}));
