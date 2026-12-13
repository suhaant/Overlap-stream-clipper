import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TwitchChat } from '../src/chat.mjs';

/**
 * The failure these cover is a reconnect schedule that quietly stops being one.
 *
 * Twitch drops connections, and the client is meant to come back after 1s, 2s,
 * 4s... capped at 30s, and to forget its penalty once a connect actually
 * succeeds. Break any of those and nothing crashes: a schedule that never
 * doubles hammers Twitch in a tight loop, one that never caps leaves a
 * recorder waiting minutes between attempts, one that never resets stays slow
 * for the rest of the night after a single bad patch, and a client that
 * reconnects after `close()` is a process that cannot be shut down. The
 * backoff was in place but had never been driven through a forced disconnect.
 *
 * Time is mocked rather than slept through: the real delays run to 30s. The
 * delay the client is about to use is observable on its `reconnecting` event,
 * so the tests assert on that sequence and advance the fake clock by exactly
 * that much to let the next attempt happen.
 */

/** A socket that records what happens to it and lets a test play the network. */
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
  openUp() { this.dispatch('open', {}); }
}

function withFakeSockets(fn) {
  const real = globalThis.WebSocket;
  FakeSocket.made = [];
  globalThis.WebSocket = FakeSocket;
  return (async () => { try { return await fn(); } finally { globalThis.WebSocket = real; } })();
}

/**
 * Connect, bring the first socket up, then force `count` disconnects in a row.
 * Each replacement socket is dropped without ever opening, like a Twitch that
 * is still refusing us, so the schedule is never reset along the way.
 * Returns the delays the client announced.
 */
function dropRepeatedly(t, chat, count) {
  const delays = [];
  chat.on('reconnecting', (d) => delays.push(d));
  chat.connect();
  FakeSocket.made.at(-1).openUp();
  for (let i = 0; i < count; i++) {
    const before = FakeSocket.made.length;
    FakeSocket.made.at(-1).dispatch('close', {});
    assert.equal(delays.length, i + 1, `disconnect ${i + 1} should announce a reconnect`);
    t.mock.timers.tick(delays[i]);
    assert.equal(FakeSocket.made.length, before + 1,
      `the reconnect should fire once its ${delays[i]}ms delay has passed`);
  }
  return delays;
}

test('successive forced disconnects double the reconnect delay', (t) => withFakeSockets(() => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const chat = new TwitchChat('x', { backoffBaseMs: 1000 });

  const delays = dropRepeatedly(t, chat, 4);
  chat.close();

  assert.deepEqual(delays, [1000, 2000, 4000, 8000]);
}));

test('the delay scales from the configured base, not a hard-coded second', (t) => withFakeSockets(() => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const chat = new TwitchChat('x', { backoffBaseMs: 250 });

  const delays = dropRepeatedly(t, chat, 3);
  chat.close();

  assert.deepEqual(delays, [250, 500, 1000]);
}));

test('the delay is capped at 30000ms and stays there on further disconnects', (t) => withFakeSockets(() => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const chat = new TwitchChat('x', { backoffBaseMs: 1000 });

  // 1, 2, 4, 8, 16 then the uncapped 32s would be next: it must read 30.
  const delays = dropRepeatedly(t, chat, 8);
  chat.close();

  assert.deepEqual(delays, [1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000]);
  assert.ok(Math.max(...delays) <= 30000, 'no delay may ever exceed the cap');
}));

test('a base already above the cap is clamped on the very first reconnect', (t) => withFakeSockets(() => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const chat = new TwitchChat('x', { backoffBaseMs: 45_000 });
  const delays = [];
  chat.on('reconnecting', (d) => delays.push(d));
  chat.connect();
  FakeSocket.made[0].openUp();

  FakeSocket.made[0].dispatch('close', {});
  chat.close();

  assert.deepEqual(delays, [30000]);
}));

test('a successful connect resets the schedule to the base delay', (t) => withFakeSockets(() => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const chat = new TwitchChat('x', { backoffBaseMs: 1000 });

  // Three failed attempts in a row: 1s, 2s, 4s.
  const delays = dropRepeatedly(t, chat, 3);
  assert.deepEqual(delays, [1000, 2000, 4000]);

  // The fourth attempt gets through. Twitch is back; the penalty is forgiven.
  FakeSocket.made.at(-1).openUp();
  assert.equal(chat.reconnects, 0, 'a successful open should clear the failure count');

  FakeSocket.made.at(-1).dispatch('close', {});
  chat.close();

  assert.deepEqual(delays, [1000, 2000, 4000, 1000],
    'after a good connection the next drop must start over from the base delay');
}));

test('a socket that never opens does not reset the schedule', (t) => withFakeSockets(() => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const chat = new TwitchChat('x', { backoffBaseMs: 1000 });

  // Reconnect attempts that are created but fail before `open` must keep
  // climbing; only an actual open earns the reset.
  const delays = dropRepeatedly(t, chat, 2);
  chat.close();

  assert.equal(chat.reconnects, 2);
  assert.deepEqual(delays, [1000, 2000]);
}));

test('a disconnect after close() schedules nothing', (t) => withFakeSockets(() => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const chat = new TwitchChat('x', { backoffBaseMs: 1000 });
  const delays = [];
  chat.on('reconnecting', (d) => delays.push(d));
  chat.connect();
  const ws = FakeSocket.made[0];
  ws.openUp();

  chat.close();
  ws.dispatch('close', {});
  t.mock.timers.tick(120_000);

  assert.deepEqual(delays, [], 'a closed client must not announce a reconnect');
  assert.equal(FakeSocket.made.length, 1, 'and must not open another socket, however long we wait');
}));

test('close() while a reconnect is pending cancels it', (t) => withFakeSockets(() => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const chat = new TwitchChat('x', { backoffBaseMs: 1000 });
  const delays = [];
  chat.on('reconnecting', (d) => delays.push(d));
  chat.connect();
  FakeSocket.made[0].openUp();

  FakeSocket.made[0].dispatch('close', {});
  assert.deepEqual(delays, [1000], 'the drop should have scheduled a reconnect');
  chat.close();
  t.mock.timers.tick(120_000);

  assert.equal(FakeSocket.made.length, 1, 'a reconnect already scheduled must not fire after close()');
}));
