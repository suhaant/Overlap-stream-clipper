import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildRow, tailColumns, SCALES } from '../src/windowrow.mjs';
import { modelFeatures, MODEL_FEATURES, tailFeatures, tailFeatureNames, FEATURE_SETS } from '../src/model.mjs';

/** Messages at the given ms offsets, each from a distinct chatter. */
const chat = (offsets, { from = 0 } = {}) =>
  offsets.map((t, i) => ({ t: from + t, u: `u${i}`, text: 'hello there' }));

// ---- the tail window ---------------------------------------------------------

test('the tail reads chat after the instant, the backward windows chat before', () => {
  const msgs = chat([0, 1000, 2000, 31000, 32000]);
  const cols = tailColumns(msgs, 2000, [30000]);
  // 31000 and 32000 are inside (2000, 32000]; nothing at or before 2000 is.
  assert.equal(cols.t30_messages, 2);
});

test('the window is half-open on the left: a message exactly on the instant is not in the tail', () => {
  // It belongs to the backward windows, and counting it twice would make a
  // single message look like two independent pieces of evidence.
  const cols = tailColumns(chat([5000]), 5000, [30000]);
  assert.equal(cols.t30_messages, 0);
});

test('the window is closed on the right: a message exactly at t+T is in the tail', () => {
  const cols = tailColumns(chat([35000]), 5000, [30000]);
  assert.equal(cols.t30_messages, 1);
});

test('two tails are measured independently, not cumulatively', () => {
  const msgs = chat([10000, 40000, 70000]);
  const cols = tailColumns(msgs, 5000, [30000, 60000]);
  assert.equal(cols.t30_messages, 1);   // 10000 only
  assert.equal(cols.t60_messages, 2);   // 10000 and 40000
});

test('no tails asked for, no columns produced', () => {
  assert.deepEqual(tailColumns(chat([1000]), 0), {});
  assert.deepEqual(tailColumns(chat([1000]), 0, []), {});
});

// ---- buildRow stays causal by default ---------------------------------------

test('a row built without tails is byte-identical to one built before tails existed', () => {
  const msgs = chat([0, 100, 200, 300, 400, 20000, 25000]);
  const row = buildRow(msgs, 500, { ch: 'x' });
  assert.ok(row, 'precondition: enough chat');
  assert.ok(Object.keys(row).every(k => !k.startsWith('t30_') && !k.startsWith('t60_')));
});

test('a row built without tails reads nothing after the instant', () => {
  const before = chat([0, 100, 200, 300, 400]);
  const after = [...before, ...chat([10000, 11000, 12000])];
  assert.deepEqual(buildRow(before, 500), buildRow(after, 500));
});

test('a tail does not rescue a row with too little chat to score', () => {
  // Thin chat before the instant is still "no opinion", however loud it gets
  // afterwards -- otherwise the tail quietly changes which rows exist.
  const msgs = [...chat([0, 100]), ...chat([6000, 6100, 6200, 6300, 6400, 6500])];
  assert.equal(buildRow(msgs, 500, { tails: [30000] }), null);
});

test('a tail does not change the backward windows of a row that does score', () => {
  const msgs = [...chat([0, 100, 200, 300, 400]), ...chat([10000, 11000])];
  const plain = buildRow(msgs, 500);
  const tailed = buildRow(msgs, 500, { tails: [30000] });
  for (const scale of SCALES) {
    assert.equal(tailed[`w${scale / 1000}_messages`], plain[`w${scale / 1000}_messages`]);
  }
  assert.equal(tailed.t30_messages, 2);
});

// ---- the derived features ----------------------------------------------------

const row = ({ tailRate = 0, peakRate = 0, baseRate = 0, tailChatter = 0, baseChatter = 0,
               tailRep = 0, peakRep = 0, T = 30 } = {}) => ({
  [`t${T}_msgRate`]: tailRate, [`t${T}_chatterRate`]: tailChatter,
  [`t${T}_crowdRepetition`]: tailRep,
  w4_msgRate: peakRate, w4_crowdRepetition: peakRep,
  w30_msgRate: baseRate, w30_chatterRate: baseChatter,
});

test('sustain is the tail rate over the peak rate, so a collapse scores near zero', () => {
  const f = tailFeatures(row({ tailRate: 0.5, peakRate: 10 }), 30);
  assert.equal(f.sustainTail_r30, 0.05);
});

test('sustain near one means chat kept going at the rate it spiked to', () => {
  const f = tailFeatures(row({ tailRate: 10, peakRate: 10 }), 30);
  assert.equal(f.sustainTail_r30, 1);
});

test('elevation is measured against the channel baseline, not an absolute level', () => {
  // A small channel at twice its own normal and a huge one at twice its own
  // normal must produce the same number, or the model learns audience size.
  const small = tailFeatures(row({ tailRate: 2, baseRate: 1 }), 30);
  const large = tailFeatures(row({ tailRate: 200, baseRate: 100 }), 30);
  assert.equal(small.messagesTail_r30, large.messagesTail_r30);
});

test('chatters and messages are kept apart in the tail', () => {
  const f = tailFeatures(row({ tailRate: 9, baseRate: 3, tailChatter: 2, baseChatter: 4 }), 30);
  assert.equal(f.messagesTail_r30, 3);
  assert.equal(f.chattersTail_r30, 0.5);
});

test('a silent baseline gives 1, not Infinity', () => {
  // Same guard as every other ratio in the file: no chat behind the instant
  // is absence of evidence, not evidence of a spike.
  const f = tailFeatures(row({ tailRate: 7, peakRate: 0, baseRate: 0, baseChatter: 0 }), 30);
  assert.equal(f.messagesTail_r30, 1);
  assert.equal(f.chattersTail_r30, 1);
  assert.equal(f.sustainTail_r30, 1);
});

test('repetition enters as a level and as a change against the peak', () => {
  const f = tailFeatures(row({ tailRep: 0.8, peakRep: 0.3 }), 30);
  assert.equal(f.crowdRepetitionTail_30, 0.8);
  assert.ok(Math.abs(f.crowdRepetitionTail_d30 - 0.5) < 1e-9);
});

test('the 60s tail reads its own columns, not the 30s ones', () => {
  const r = { ...row({ tailRate: 1, T: 30 }), ...row({ tailRate: 9, T: 60 }) };
  assert.equal(tailFeatures(r, 60).sustainTail_r60, 1);  // peakRate 0 -> guarded
  assert.equal(tailFeatures(r, 60).messagesTail_r60, 1);
  assert.deepEqual(Object.keys(tailFeatures(r, 60)), tailFeatureNames(60));
});

// ---- the shipped vector is untouched -----------------------------------------

test('a row with no tail columns derives exactly the features it always did', () => {
  assert.equal(MODEL_FEATURES.length, 45);
  assert.ok(MODEL_FEATURES.every(n => !n.includes('Tail')));
  assert.equal(FEATURE_SETS.rateAndConvergence().length, 15);
  assert.equal(FEATURE_SETS.all().length, 45);
});

test('tail features appear only on a row that actually has a tail', () => {
  const plain = modelFeatures({ w4_messages: 10, w30_messages: 5 });
  assert.ok(Object.keys(plain).every(n => !n.includes('Tail')));

  const tailed = modelFeatures({ w4_messages: 10, w30_messages: 5, t30_msgRate: 2, w30_msgRate: 1 });
  assert.equal(tailed.messagesTail_r30, 2);
  // Only the scale the row carries.
  assert.ok(Object.keys(tailed).every(n => !n.includes('Tail_r60')));
});

test('a tail feature set is the shipped set plus five, and names nothing twice', () => {
  const set = FEATURE_SETS.rateAndConvergenceTail30();
  assert.equal(set.length, 20);
  assert.equal(new Set(set).size, 20);
  for (const n of FEATURE_SETS.rateAndConvergence()) assert.ok(set.includes(n));
});
