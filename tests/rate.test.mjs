import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rateOf } from '../src/chat.mjs';

/**
 * One rule: the rate comes from Twitch's clock, not ours. Two separate bugs in
 * this project came from mixing the two, so it gets a test rather than a
 * comment.
 */
const at = (...ts) => ts.map((t, i) => ({ t, user: `u${i}` }));

test('the rate is computed from message timestamps, not elapsed real time', () => {
  // Ten messages spanning exactly 30 seconds of Twitch time is 20/min, no
  // matter how long this process took to collect them.
  const r = rateOf(at(0, 3000, 6000, 9000, 12_000, 15_000, 18_000, 21_000, 24_000, 30_000));
  assert.equal(r.spanMs, 30_000);
  assert.equal(r.perMin, 20);
});

test('a sample too thin to divide by returns null, not a guess', () => {
  assert.equal(rateOf([]).perMin, null);
  assert.equal(rateOf(at(1000)).perMin, null);
  // Two messages 1ms apart would read as 120,000/min.
  assert.equal(rateOf(at(1000, 1001)).perMin, null);
});

test('messages arriving out of order are still measured over their true span', () => {
  const inOrder = rateOf(at(0, 10_000, 20_000, 30_000));
  const shuffled = rateOf(at(20_000, 0, 30_000, 10_000));
  assert.equal(shuffled.perMin, inOrder.perMin);
  assert.equal(shuffled.spanMs, 30_000);
});

test('chatters counts people, not messages', () => {
  const spam = [{ t: 0, user: 'a' }, { t: 10_000, user: 'a' }, { t: 20_000, user: 'a' },
    { t: 30_000, user: 'b' }];
  const r = rateOf(spam);
  assert.equal(r.messages, 4);
  assert.equal(r.chatters, 2);
});
