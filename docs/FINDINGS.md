# Findings

A running log, newest last. `docs/SCOPE.md` wrote down in advance how this
could fail; this is where those predictions get graded.

## 25 Nov — alignment confirmed

`vod.created_at + vod_offset` really is wall-clock. Measured over 173 clips
and 12 VODs: clips pressed during the live stream land in a three-second band,
median -5s, and not one fell before -30s. A wrong assumption would have given
noise. The -5s is the delay between the live edge a viewer watches and the VOD
timeline, and it is now subtracted in `src/align.mjs`.

Side effect worth having: 88% of clips are pressed while the stream is live and
the rest are someone browsing a VOD hours or days later. One in that sample was
19 days after the fact. They are a different kind of judgement and are excluded.

## 25 Nov — convergence was measuring the wrong thing

Two bugs, both found by running the existing maths over real recorded chat.

**Within-message repetition.** A single chatter posting
`GOLD GOLD GOLDGOLD GOLD GOLD` scored 0.950 on the old message-level measure.
Convergence is meant to mean "many people said the same thing"; the old version
meant "the same thing was said many times", which is what one spammer produces.
Computing over one representative message per chatter takes that case to 0.000
and leaves 86 people typing "heist" at 0.988. On 90 minutes of real chat the
correction reaches 0.345.

**Bot commands, which was the bigger problem.** 36.6% of all messages in that
sample were bang-prefixed. `!rested` alone appeared 9,801 times from 5,456
distinct chatters, and the three highest-convergence windows in the entire
sample were command sprees scoring 0.96 — higher than any real moment. A
command spree is indistinguishable from a mass reaction by every measure in
`src/features.mjs`: hundreds of distinct people, short identical text, total
agreement. Unfiltered, the model would have learned to detect channel-point
commands.

With both fixed, the top-scoring windows are 149 people typing "me" when the
streamer asked who owns a PS5, and a genuine burst of "LOL". The first of those
is a real crowd response that is not a clip-worthy moment, and no amount of
hand-tuning separates it from one. That is the argument for labels.

## 25 Nov — first signal check

7,047 windows, 186 positive. Univariate means, positive against negative:

| feature | pos | neg | ratio |
| --- | --- | --- | --- |
| chatters (4s) | 17.00 | 13.59 | 1.25 |
| message rate (4s) | 4.39 | 3.49 | 1.26 |
| crowd repetition (4s) | 0.133 | 0.106 | 1.26 |
| crowd diversity (4s) | 0.169 | 0.143 | 1.18 |
| conversational (4s) | 0.120 | 0.158 | **0.76** |
| chatters (30s) | 90.3 | 73.5 | 1.23 |

Every signal moves the way the thesis says it should, including
`conversational` moving the opposite way. The effects are modest and this is
186 positives of univariate means, not a model, so it is encouragement rather
than evidence.

**One pre-registered worry is already answered.** `docs/SCOPE.md` warned that
if performance rested on explicit "clip it" messages, the model would be
detecting chat telling itself to clip rather than detecting moments. Mean
`clipRequest` on positive windows is **0.000**. Whatever the signal is, it is
not that.

**What this does not yet rule out:** that the model is learning audience size.
Chatters and message rate both rise on positives, and bigger moments happen
when more people are watching. Per-channel normalisation and an ablation
holding rate constant come before any claim about convergence specifically.

## 25 Nov — reaction lag, preliminary

**n = 21. Everything here is provisional** and worth re-running once the
recorder has covered a few full streams. It is recorded now because the method
is settled and the direction is already informative.

`tools/measure-lag.mjs`. Chat activity is counted as distinct chatters per
second, commands excluded, smoothed over three seconds, and a peak only counts
if it clears the window's own median by 2.5 MAD-sigma. The first version took
a plain argmax over three minutes and produced a distribution 150 seconds wide
from p10 to p90, which is noise in the shape of an answer.

### The 3.5s versus 23-27s conflict is not a conflict

| distance | measured |
| --- | --- |
| chat peak to press | median **16s** (p25 11, p75 29) |
| clip start to chat peak | median **-3s** (p25 -11, p75 13) |

The second row is the quantity LIGHTOR calls c, and at -3s it says a viewer
begins their clip within a few seconds of where chat peaks. `reactionLagMs:
3500` is not contradicted. LIGHTOR's 23-27s is measuring peak to
*highlight start* on esports VODs, where a highlight is a teamfight with a
run-up, and `docs/RESEARCH.md` suspected they were different distances. They
are.

The distance `reactionLagMs` actually names, from on-screen event to chat
peak, stays unobservable, because nothing records when the event happened.

### The number worth quoting

**A detector firing at the chat peak is 16 seconds ahead of the median human
clipper**, and ahead of three quarters of them by 11 seconds. Not one of the
21 events was pressed more than 10 seconds before its own chat peak.

That is the live-clipping claim stated as a measurement rather than a promise,
and it is measured against human behaviour instead of against a competitor's
marketing page.

### A ceiling, and it is higher than feared

Of 184 clip events inside the recorded span, 157 were on channels too quiet to
measure at all. Of the 27 on channels busy enough to measure, **21 (78%) had a
chat spike** and 6 did not.

That 78% is an upper bound on recall for any chat-only detector: the other 22%
are moments a human clipped and chat did not visibly react to, and no amount
of modelling recovers them from chat alone. It is also the number that says
when vision becomes worth its compute.

The 157 quiet channels are their own finding. Most channels in the roster are
below the viewer threshold where this method works, which matches LIGHTOR's
stated limit of ~500 messages an hour and ~100 viewers.

## 25 Nov — the harness works, the data does not yet support a result

Day 3 built `src/eval.mjs`, five baselines and a LIGHTOR reimplementation.
The honest outcome is that **no baseline can be distinguished from chance
yet**, and finding that out is what the harness is for.

### The first version of the metric measured nothing

Initial run, every clustered clip treated as an event:

| scorer | precision@6/h |
| --- | --- |
| constant | **0.266** |
| velocity | 0.307 |
| currentHeuristic | 0.276 |
| convergenceOnly | 0.255 |

A scorer returning the same number for every window reached 0.266. That is
not a baseline being surprisingly good, it is the metric being broken: at 25
events an hour against a 50-second acceptance window, **35% of the timeline
counts as correct**, so random guessing scores about a third.

### The label definition was the problem

58% of clustered events are a single press, median 2 total views. That is one
person saving a URL, not a moment the audience agreed on. Scoring against them
is wrong on both counts: it inflates event density until the metric cannot
discriminate, and it asks the model to find things nobody watched.

Events now require **at least three independent presses**, which keeps 26% of
them and drops the chance rate from 35% to **7.6%**. The evaluator prints that
figure next to the table, so a result near it cannot be mistaken for a finding.

### Current standing, and it is not a result

With the stricter definition only 3 channels have qualifying events in the
recorded span, 10 events between them. Every confidence interval spans zero to
a quarter. No number from this run should be quoted, including the ones that
happen to look good.

What it does establish: the harness responds correctly to a label definition
changing, the chance rate is computed and displayed, and matching is
asymmetric so a detector firing 20 seconds before the human counts as right.
Nine tests pin that behaviour, including that an oracle scores 1.0, a blind
scorer does not, and one eruption cannot claim six hits.

### What would make it a result

Event rate on a qualifying channel is roughly 6 three-press events an hour. To
get confidence intervals worth printing, something like 200 events across 8 or
more channels, which is on the order of 30 to 40 recorded channel-hours on
channels above the viewer floor. The recorder produces that in a few days, and
only ohnepixel, elajjaz and a handful of others contribute.

## The dataset is front-loaded, and the old chance rate hid it

*2026-11-25, after the second clip harvest*

The harvest caught up with the recorder: 5,487 new clip records, 4,424 of
4,475 earlier ones already carrying a `vod_offset`, 297 still pending. The
dataset went from 7,047 windows on 3 channels to **104,282 windows on 21
channels, 3,518 positive (3.37%), 4,023 clip events**. Fourteen channels now
clear the three-press bar, up from three.

With a readable amount of data, two problems in the harness showed up.

**The chance rate was computed against the wrong denominator.** It divided
event-coverage seconds by wall-clock hours. But a scorer can only pick a
window that exists, and windows exist only where there was chat, so quiet
stretches inflated the denominator and deflated chance. It printed 2.5% while
a constant scorer reached 7.3% — which made every baseline look three times
better than nothing. Now it is the share of *pickable* windows inside an
acceptance window: **4.1%**. A seeded random scorer run through the real
harness, averaged over 20 seeds, measures **0.039**, which agrees. Two
independent routes to the same floor is the reassurance that the fix is right.

**`constant` is not a null baseline, it is a position baseline.** Every score
ties, so peak-picking falls back to row order, which is time order, so it
picks the earliest windows of each stream. That beats noise nearly 2× (0.073
vs 0.039). The reason is in the labels, not the code: **36% of qualifying
events land in the first fifth of each channel's recorded span**, against the
20% an even spread would give. ohnepixel is 18 of 37, bratishkinoff 6 of 9.
The recorder picks channels for being live and busy, so it attaches near a peak
and the stream cools afterwards.

So the bar is `constant`, not `random`. And on that bar:

| scorer | precision | 95% CI | recall |
|---|---|---|---|
| random | 0.039 | [0.03, 0.06] | 0.222 |
| constant (position) | 0.073 | [0.03, 0.12] | 0.311 |
| velocity | 0.080 | [0.04, 0.13] | 0.320 |
| chatterVelocity | 0.079 | [0.04, 0.13] | 0.435 |
| currentHeuristic | 0.072 | [0.04, 0.12] | 0.328 |
| convergenceOnly | 0.052 | [0.02, 0.09] | 0.197 |
| lightor | 0.048 | [0.02, 0.08] | 0.259 |

**Nothing beats guessing early.** The three rate-based scorers sit within noise
of the position baseline, and the two convergence-based ones sit *below* it,
barely above random. `chatterVelocity` is the only interesting row: its recall
is 0.435 against the position baseline's 0.311, so it finds more of the events
while being no more precise about which of its picks are right.

This is a negative result and it is worth having early. Had the old chance rate
survived into Day 4, a model that learned nothing but a clock would have
reported 7% against a 2.5% floor and looked like a finding.

Open, and blocking a clean Day 4: the front-loading is an artifact of how the
recorder joins streams, so it needs removing at the data level — either by
joining channels at random times rather than at peak, or by reporting precision
within fixed stream-position strata so a clock cannot win. Until then, any
trained number has to be read against `constant`.

## The front-loading was the label threshold, not the recorder

*2026-11-25, same evening*

Four hypotheses, three wrong, which is worth recording so nobody re-tests them.

**Wrong: offline chat.** The recorder stays joined when a stream ends, so the
guess was that quiet offline stretches were padding the timeline. Fetched every
channel's archive VODs (`tools/fetch-live-windows.mjs`, 180 broadcast windows
across 25 channels) and the channels were live for nearly all of it —
bratishkinoff 6.8h of 7.0h, ohnepixel 6.6h of 7.0h. Gating windows to broadcast
time is still correct and is now done, because nobody clips an offline channel,
but it moved the front-loading not at all: 38% in the first fifth, against 36%
before. Note cohhcarnage publishes no archives at all, so channels with no VOD
data are left ungated rather than dropped — it has 282 events and deleting the
best-labelled channel to tidy a denominator would be a bad trade.

**Wrong: we joined at peak and chat cooled off.** Chat is *heavier* late:
21% of volume in the first fifth and 26% in the last. Message rate cannot
explain a 36% event share.

**Wrong: label maturation.** The theory was that old moments have had longer to
accumulate presses. But presses arrive almost immediately — p90 of
clip-created-minus-moment is **4 minutes**, and only 5.7% of clips are made
more than two hours after the moment. The ≥3-press share by moment age is
17.0% / 13.2% / 9.9% / 15.3% / 18.9% across age buckets: no trend.

**Right: the three-press bar is a function of audience size.** Clip presses
scale with concurrent viewers; chat volume scales *sub*linearly with them,
because big chats are mostly lurkers and slow mode and rate limits bite. So a
fixed bar is far easier to clear in a big hour. Measured: the hour the recorder
joined carried **2.23 qualifying events per 1k windows against 1.02 in the hour
five hours later, on 20% more chat**. Same chat rate, double the events. The
bar was reading audience size.

### The fix

Define events the way the metric already asks the question. The metric is
precision@6/hour — *give me this hour's best moments* — so the labels are now
the **top 6 moments per block by press count**, where a block is an hour's
worth of pickable windows rather than a clock hour. Clock hours were tried
first and were still skewed, because the hour the recorder joins is a partial
one and giving 35 minutes a full hour's quota inflates its density by half
again. A floor of 2 presses stops a dead block manufacturing events out of
single clips.

Event density is now flat in position:

```
fifths of the recorded span (earliest -> latest)
qualifying events   16  16  21  30  16  %   (was 36 10 15 20 20)
events per 1k win  1.20 1.35 1.65 2.06 1.01 (was 2.15 .65 .88 1.37 .90)
```

### Where the baselines now stand

| scorer | precision | 95% CI | recall |
|---|---|---|---|
| random (floor) | 0.060 | [0.05, 0.08] | 0.262 |
| constant (position) | 0.084 | [0.05, 0.12] | 0.291 |
| convergenceOnly | 0.077 | [0.05, 0.11] | 0.265 |
| lightor | 0.062 | [0.03, 0.10] | 0.246 |
| velocity | 0.101 | [0.06, 0.15] | 0.358 |
| chatterVelocity | 0.105 | [0.07, 0.15] | 0.399 |
| **currentHeuristic** | **0.109** | [0.07, 0.16] | 0.412 |

The position baseline's edge over noise fell from 2.0x to 1.4x and its interval
now overlaps the floor, so position is no longer worth anything much. Three
scorers clear it: the two rate-based ones and the current heuristic, at roughly
**1.8x chance**. That is the first number here that is about chat rather than
about the clock.

Convergence alone still sits at the position baseline, which keeps the open
worry from Day 2 alive: rate may be doing the work. The rate-controlled
ablation is still owed.

No recorder change. Join timing contributed, but the bias is neutralised in the
labels, and restarting a healthy recorder to stagger joins would cost live
collection to fix something already fixed. The spans lengthen on their own as
recording continues, which only strengthens this.

## Day 4: the model works, and the thesis does not

*2026-11-25, late*

A logistic regression over channel-relative features, fit leave-one-channel-out
on 20 channels. The relative part is not a detail: the benchmark holds out
whole channels, ohnepixel sent 121k messages in the recorded span and voodoosh
5k, so a model handed raw counts learns audience size — the one thing certain
not to transfer. Every unbounded feature enters as a ratio to its own 30s
baseline, measured causally from chat before *t*. A test pins the invariance: a
3× spike must look identical in a chat of 20 and a chat of 20,000.

Found and fixed a real bug on the way in. `msgRate` is messages divided by
window length, so `msgRate_r4` is algebraically identical to `messages_r4`.
Including both put the same feature in twice — the first fit gave
`messages_r10` 0.659 and `msgRate_r10` 0.658 — quietly doubling rate's weight
against every other signal, which is the exact confound this benchmark exists
to expose.

### The ablation

The same model, the same folds, different inputs. This is what hand-written
scorers could never settle, because they differ in their weights as well as
their inputs.

| scorer | inputs | precision | 95% CI | recall | wRecall |
|---|---|---|---|---|---|
| **logregRate** | rate only | **0.116** | [0.08, 0.16] | 0.430 | 0.431 |
| logregRateConv | rate + agreement | 0.114 | [0.08, 0.16] | 0.442 | **0.452** |
| currentHeuristic | hand-written | 0.109 | [0.07, 0.16] | 0.412 | 0.411 |
| logreg | all 43 | 0.106 | [0.07, 0.15] | 0.407 | 0.415 |
| logregShares | everything but rate | 0.079 | [0.05, 0.12] | 0.328 | 0.329 |
| constant | position baseline | 0.084 | [0.05, 0.12] | 0.291 | 0.302 |
| random | floor | 0.060 | [0.05, 0.08] | 0.262 | 0.265 |

**Convergence adds nothing.** Rate alone is the best scorer in the table. Add
the crowd-agreement features and precision does not move (0.114 vs 0.116, fully
overlapping). Add all 43 features and it gets *worse* — 0.106 — which is what
43 features and 20 training channels should be expected to do. Strip rate out
and the remaining 37 features barely clear the position baseline.

This answers the worry logged on Day 2, and answers it against the thesis. The
intellectual core of this project was that clip-worthy moments are where a
crowd *converges on the same words*. On this data that is not where the signal
is. The signal is that more distinct people start talking, in shorter messages.

The one thing agreement buys is weighted recall: 0.452 against 0.431, the best
in the table. So convergence may help rank the *heavily*-clipped moments above
the thinly-clipped ones, without helping find them. That is a hint, not a
result, and the interval does not support more.

### What the model actually is

```
rate -- 6 features, bias -1.025
  chatters_r10               1.241
  messages_r10               1.060
  meanLength_r10            -0.430
  chatters_r4                0.278
```

Three things, in plain words: **more distinct people talking in the last ten
seconds than the last thirty, saying shorter things than usual.** The 10s
window dominates the 4s one, which says the reaction window is about ten
seconds — consistent with the −3s clip-start-to-chat-peak measurement, and a
useful number in its own right.

### Honest caveats

**The mean hides a lot.** Per-channel precision runs from gotaga 0.462 (7
events, 2.1h) to loya 0.000. The high scores sit on thin channels. On the three
best-labelled channels it is elajjaz **0.211** (36 events), ohnepixel **0.167**
(30), cohhcarnage **0.114** (31) — 2–3.5× chance, which is the number worth
quoting, not the 0.116 mean.

**The feature set was chosen on the reported folds.** Rate-only, rate+agreement
and all-features span 0.106–0.116, so the defensible claim is ≈0.11, not 0.116.
A clean number needs a held-out channel group that no variant was selected on.

**One day of recording.** Six hours per channel, 20 channels, 4,023 clip
events. Everything here should be re-run once the span covers whole broadcasts
across several days.

## Day 5: the detector runs, and online is not the same problem as offline

*2026-11-25, night*

`tools/evaluate.mjs` peak-picks offline — sort the hour's windows by score,
take the best six, suppress neighbours. That is a fair way to measure a scorer
and an impossible way to run one: it needs the end of the hour to rank the
beginning. So the live rule is its own code (`src/online.mjs`) and gets its own
row in the table.

The rule is **threshold, settle, fire**. Cross the threshold and you are armed,
not finished: the crossing is the start of a reaction, and firing there cuts
before the thing people are reacting to has landed. So track the maximum for up
to 8s and commit at it. Then 45s refractory, the same suppression width the
benchmark uses. Settling is nearly free because the clip is cut retroactively
from the rolling video buffer — the detector is choosing a timestamp in the
recent past, not deciding whether to start recording.

The threshold is **measured, not chosen**. Training upweights the positive
class so the model does not collapse to predicting zero, which shifts every
score up by an amount depending on the class ratio, so no fixed probability
cutoff survives a retrain. The real firing rule is replayed over the training
folds and the threshold binary-searched until it fires six times per recorded
hour — the same budget the benchmark gives itself. Calibration happens on the
training folds only; fitting it on the scored channel would be the same leak as
fitting the weights there.

### What it costs to decide in real time

| | precision | 95% CI | recall |
|---|---|---|---|
| logregRateConv (offline ranking) | 0.141 | [0.10, 0.19] | 0.432 |
| **online (decides at t)** | **0.165** | [0.11, 0.23] | 0.353 |

The mean says the live rule is *better*, which is not the expected result and
is mostly an artifact of averaging over channels. Split by how well-labelled a
channel is:

```
                      online   offline   fires/channel
>=20 events (n=5)      0.153     0.175            44.0
 <20 events (n=15)     0.168     0.129            27.8
```

On the five channels we actually trust, the causal detector costs about **13%
relative precision** — 0.153 against 0.175 — which is the honest number. The
mean is flattered by thin channels where it fires rarely. What it buys is
selectivity: it fires 5.82 times an hour rather than being forced to produce
six picks whether or not six moments existed.

### Latency, on 176,566 scored ticks of real recorded chat

```
compute per scored tick    p50 0.14ms   p90 0.41ms   p99 0.86ms   max 2.34ms
chosen moment to commit    p50 3.6s     p90 8.8s     max 18.8s
```

At p99 that is roughly **1,100 channels per core** before ticks queue. This is
the number that matters commercially: chat-only detection is cheap enough to
run on everything live simultaneously, which is not true of anything that
decodes video.

Found a real bug measuring it. Max decision latency was **2,011 seconds**. When
chat goes too quiet to build a row, `advance` returned early — so an armed
detector stayed armed until chat came back, then fired on a half-hour-old peak.
A settle-expiry check in the quiet branch fixed it; max is now 18.8s, and a
test pins it.

`watch.mjs --model` runs the trained path, and without the flag the heuristic
still runs. Both stay because the benchmark cannot separate them: 0.130 against
0.141 with intervals that overlap almost entirely. Picking a winner on that gap
would be reading noise. Where they *disagree* is the interesting comparison and
it needs both to exist.

## Day 5: first contact with a live stream

Ran both detectors against **zackrawrr** — 37.6k viewers, GTA VI, and genuinely
held out of training. Of the 25 channels the recorder follows only five were
live and only `kyedae` was English, and she is in the training set; the live
English GTA VI list supplied a held-out channel instead.

`tools/compare-live.mjs` opens one IRC connection and feeds both detectors the
same messages. Two `watch.mjs` processes would not answer the question: each
opens its own connection, so every disagreement would be confounded with a
different message set and different arrival times. That confound is not
hypothetical — see the 1.9s spread below.

### Two bugs the entire offline benchmark was blind to

**No warmup.** Seven seconds after connecting, the model fired on seven people
typing "EZ". Every feature is a ratio of a 4s window to that window's own 30s
baseline, so before 30s of chat exists the baseline is short and anything at
all scores high. `tools/build-dataset.mjs` builds rows across hours of
recording, where one cold start per session is swamped by thousands of warm
rows. Live it happens on **every reconnect**. `OnlineDetector` now refuses to
score until the buffer spans the longest feature window, which is the same
reason `SpikeDetector` has always had `warmupMs`, arrived at independently.

**Arrival-driven ticking.** `watch.mjs` ticked the model when a message
arrived. A lull then leaves it armed with no tick to expire the settle window —
the 2,011-second decision latency, reachable again through the live path even
though the detector itself had been fixed. Both paths now tick on a clock, and
on *Twitch's* clock rather than ours: feature windows are `[t - scale, t)`, so
a second of skew silently drops the newest slice of chat out of every window.
Measured skew on this stream was −0.1s, so it was not biting yet.

### 30 minutes, 3,874 messages

```
model fired        1    2.00/hour   (calibrated for 6)
heuristic fired    3    6.00/hour   (+15 rejected by the shape gate)
both agreed on     1    within 10s
model only         0
heuristic only     2
```

The one agreed moment is worth the whole run. Three independent detections:

```
20:28:38.766   model, compare process
20:28:39.113   heuristic, same process, same connection
20:28:40.647   model, separate watch.mjs process, separate IRC connection
```

The two detectors on one connection landed **0.3s** apart. The same model on a
second connection landed **1.9s** from itself — which is the confound
`compare-live.mjs` exists to remove, measured.

### The calibrated rate is a fleet average, not a per-channel rate

The live 2.0/hour against a 6/hour calibration looks like transfer failure. It
is not. The benchmark already contained the answer; nobody had read it this
way. Per-channel online fire rates across the 20 held-out channels:

```
kr1stw         19.90/h      nickmercs       4.08/h
elajjaz        11.00/h      ricfazeres      3.46/h
singsing       10.95/h      loya            3.27/h
ohnepixel       9.73/h      zerkaa          3.25/h
sasavot         7.01/h      voodoosh        3.08/h
thetremba       6.93/h      squeezie        3.01/h
bratishkinoff   6.17/h      frametamer666   2.56/h
cohhcarnage     5.14/h      kyedae          2.12/h
gotaga          4.74/h      rumathra        1.19/h
imantado        4.58/h
```

**A 17× range, and no channel actually gets 6/hour.** zackrawrr's live 2.0 sits
near the quiet end, next to kyedae (2.12) and frametamer666 (2.56) — inside the
distribution, not outside it. The global threshold is behaving exactly as the
benchmark says it does.

What drives the spread (Spearman, n=20, critical ρ ≈ 0.45 at p<0.05):

```
fires/hour vs chat volume      +0.568   significant
fires/hour vs raw press rate   +0.523   significant
fires/hour vs precision        -0.248   not significant
```

So the rate tracks **chat volume**, and the raw-press correlation is the
audience-size confound again, since presses scale with viewers. Firing more is
*not* reliably worse — kr1stw is one dramatic point (19.9/h at 0.008
precision), not a trend, and at n=20 that correlation is noise.

The sharp version: **the benchmark asks every channel for the same number of
moments per hour** — the relabelling is top-N per block of equal pickable time,
so the target is equal-rate by construction — **while a single global threshold
delivers between 1.2 and 19.9.** Precision is measured against an equal-rate
question that the detector is not answering. Channel-relative features removed
the audience confound from how the scores *rank*; they did not remove it from
where a fixed cutoff lands in each channel's score distribution.

The fix is a per-channel operating point: a rolling quantile of that channel's
own recent scores rather than one global number. Not yet implemented.

### What it clipped

One moment produced a real clip: 1080×1920, 30s, captions burned in, `p=0.7678`,
committed 3.0s after the peak. The 30 seconds are a GTA VI cutscene — a heist
briefing — and the beat chat reacted to is a scripted joke ("Any questions?"
"Yeah." "No. Not you. Anyone else?"). The detection is correct; chat really did
laugh at a real punchline.

But the punchline sits **8 seconds** into the clip, and the clip is built as
`peak − 3.5s reaction lag − 14s preroll`, which puts the estimated onset at 14s.
Chat took roughly six seconds longer to react than the lag constant predicts.
The clip is good because the preroll is generous, not because the lag estimate
was right. n=1, so this is a flag rather than a finding — but if the preroll is
ever trimmed for a tighter format, a 3.5s constant will start cutting punchlines
off the front.

Second honest note: it clipped a cutscene. Chat-only detection cannot tell
whether the funny thing was *visible* or merely audible in the streamer's
commentary. Here it happened to be on screen. Nothing in the signal guaranteed
that, and nothing in the signal ever will.

### The clip was a false positive, and checking it found the real problem

Showed the clip to Suhaan, who said it was not a clip-worthy moment. He was
right, and the clip button agrees: **zackrawrr produced zero clips during the
entire 30-minute run.** Fifteen clips over the 8.7-hour session, the last one
27 minutes before the run started, none inside it. All four fires — one model,
three heuristic — were false positives against the project's own ground truth.

That was the expected outcome of showing one fire. Measured online precision is
0.165, so roughly one fire in six is a real moment. Presenting the first clip
that came out as *the* result was the wrong way to demo a probabilistic
detector; the right unit is a reel of several fires, or the subset that hit.

Checking it properly turned up something larger. zackrawrr's viewers press clip
**1.72 times per hour**. The detector is calibrated to fire **6 times per
hour**. Pooled across the benchmark, 637 fires against 265 labelled events:

```
labelled events   265
fires             637
precision ceiling 0.416     <- a PERFECT detector cannot beat this
measured          0.165     <- 40% of what is achievable, not 16% of 1.0
```

The detector fires 2.4× more often than moments happen, so most fires cannot be
moments no matter how good the scorer is. Per channel the ceiling collapses
entirely:

```
channel         events/h   fires/h   ceiling   actual
cohhcarnage         5.31      5.14     1.000    0.133
bratishkinoff       5.57      6.17     0.902    0.293
kyedae              1.66      2.12     0.786    0.357
ohnepixel           6.10      9.73     0.627    0.068
elajjaz             6.18     11.00     0.562    0.096
squeezie            0.60      3.01     0.200    0.050
thetremba           1.21      6.93     0.174    0.022
ricfazeres          0.20      3.46     0.059    0.059   <- at its ceiling
kr1stw              0.34     19.90     0.017    0.008   <- 58 fires per moment
```

On kr1stw the benchmark is measuring almost nothing: the detector is required
to emit 58 fires for every real moment, so its precision is pinned near zero by
arithmetic before the scorer is consulted. ricfazeres sits exactly on its
ceiling — it is already as good as the fire budget permits.

And the budget is spent in the wrong places (Spearman, n=20, critical ρ≈0.45):

```
fires/hour vs chat volume        +0.568   significant
fires/hour vs real moment rate   +0.298   NOT significant
```

**The detector spends its firing budget where chat is loud, not where moments
are.** That is the one-line diagnosis, it explains the cutscene clip exactly,
and it makes the per-channel operating point the next piece of work rather than
a nicety — with a target that tracks each channel's own observed press rate
instead of a global 6/hour.

One caveat on the ground truth: Helix returns clips sorted by view count and
its time-window filtering is unreliable, so 15 clips for an 8.7-hour session by
a 37k-viewer channel may undercount. The within-run figure is a hard zero
either way, and the ceiling argument only needs the ratio to be roughly right.

## Day 5: lowering the fire rate does not work; spending it better does

Suhaan's reaction to the ceiling finding was "just lower the fire rate". It is
the obvious move and it is wrong, which only a paired test shows. Twenty
held-out channels, each its own fold, |t| > 2.09 is p<0.05:

```
                      precision            recall
6/hour -> 3/hour      +0.017 (t=1.29)      -0.152 (t=-3.09)
6/hour -> 2/hour      +0.025 (t=1.18)      -0.207 (t=-4.11)
rolling 6 -> 3        +0.030 (t=1.75)      -0.129 (t=-4.88)
```

**The recall loss clears the bar comfortably; the precision gain never comes
close.** Firing less is a certain loss for a gain indistinguishable from noise.

It is worse than break-even. Measured against the arithmetic ceiling from the
section above, the detector reaches 28% of what is available to it at 5.6
fires/hour and only 16% at 2.8. Firing less makes it *relatively worse* at
using the budget it has.

That resolves the ceiling finding rather than contradicting it. At 6/hour the
budget was the binding constraint. Remove it and the constraint underneath is
the model, and no operating point fixes that.

### What did work: hold the rate per channel instead of the threshold

```
                  pooled precision    recall    rate spread
global threshold            0.110      0.353      16.7x
self-calibrating            0.132      0.397       4.7x
```

Same total fires, better on both axes. But the mechanism is not what the
numbers suggest, and the distinction matters: **per-channel precision does not
move at all** (t = -0.97). The scorer did not improve. What changed is where
the budget goes — kr1stw stops burning 118 fires at 0.008 precision and the
starved channels get them back. Fleet-wide that is ~20% less junk for slightly
more recall; on any single channel you would notice nothing.

This is also why pooled and mean precision disagree so sharply here, and why
both are now recorded. The mean gives a 100-row channel the same vote as a
20,000-row one; pooled answers "of everything this would emit, what share is
real". For a product that runs many channels at once, pooled is the number.

A fixed quantile was tried first and rejected. The quantile that yields 6
fires/hour is no more stable across channels than the raw threshold (cv 0.088
against 0.085 — slightly worse). A quantile is a rank over scored rows, and
channels differ enormously in how many of those an hour holds: voodoosh needs
its top 32% to reach 6/hour, ohnepixel its top 0.7%.

So the detector solves for the rate directly: a rolling hour of its own
`(time, score)` pairs, replayed through the real firing state machine, binary
searched for the threshold that would have produced the target. No closed form,
because settle and refractory collapse runs of high scores into single fires.
It reads no labels — only scores it already computed on chat it already saw,
which is information a live detector genuinely has.

### Two corrections to earlier numbers

Measuring the calibration cost meant driving the latency harness on a clock
rather than on message arrival, as `watch.mjs` now does. Both earlier figures
were artifacts of the old harness:

**Decision latency is hard-bounded at 8.0s**, the settle window, not 18.8s.
The old maximum came from quiet stretches having no message arrival to expire
an armed settle window — a property of the replay, not of the detector.

**Capacity is ~4,500 channels per core, not ~1,100.** The old figure divided
one second by the p99 cost of a *scored* tick, which treats every tick as the
expensive kind and assumes every channel has its worst second simultaneously.
A running process ticks each channel once a second whatever chat is doing, and
most of those ticks are nearly free:

```
ohnepixel        158 msg/min   0.221 ms/tick   -> 4,533 per core
bratishkinoff    111 msg/min   0.212 ms/tick   -> 4,722 per core
frametamer666     76 msg/min   0.194 ms/tick   -> 5,142 per core
```

Quoted at the busiest channel's load, which is the number that sizes a fleet.
The sample-wide average is 12,332 and should not be quoted, because it is an
average over channels including nearly dead ones.

Self-calibration is 0.4% of all compute: 657 threshold solves, each costing
0.42ms on the tick that carries it, against a 1,000ms tick budget.

### Four human labels, and what they expose

Suhaan watched the four fires from the theburntpeanut run and called two good:

```
24:47  0.8275  gg x10 | o7 x9 | welp x5            GOOD   heuristic agreed
20:56  0.8149  Lol x7 | CLIP FARMING x7 | LUL x4   bad    heuristic agreed
16:14  0.7368  Lol x11 | LUL LUL LUL x6 | HOW x5   GOOD   model only
11:49  0.7561  YES x5 | No x3 | Wait x3 | SAVE x2  bad    model only
```

Nothing the system currently knows separates them:

```
mean model score   good 0.7822   bad 0.7855
heuristic agreed   good 1 of 2   bad 1 of 2
```

The distinction he is making is **semantic**, and the shipped model is blind to
semantics by construction. `rateAndConvergence` is fifteen features: message
and chatter rates, mean length, repetition, diversity, top-token share. Volume
and shape. Not one of them knows what a word means.

So "CLIP FARMING" — chat being cynical about a moment they think was staged —
is indistinguishable from "LUL LUL LUL". Both are a burst of short repeated
messages from many people. "YES / No / Wait / SAVE" is chat arguing about a
decision, which has the same volume signature as chat reacting to an event.

The lexicon features exist (`clipRequest`, `reactionWords`, `screaming`,
`conversational` and the rest live in features.mjs and in SHARE_FEATURES) and
they were tested: `logregShares` scores 0.111 against `logregRate`'s 0.134.
Words made it worse, so the shipped set drops them.

**But that was measured against the clip button, and the clip button is not
what Suhaan is judging.** The benchmark asks "did a viewer press clip". He is
asking "is this watchable". Those targets can come apart, and the lexicon
failing at the first says nothing about the second. Nobody has tested the
second, because until now the project had no human labels at all.

n=4 is not a finding. It is a reason to start collecting, and a reason the
evaluation may be measuring a proxy rather than the thing. Labels now go in
`data/human-labels.jsonl`, and compare-live.mjs stores the full feature row
with every fire so a label collected today can be analysed later — the earlier
exports kept only chat highlights, so those fires are lost to analysis.

## Correction: the precision ceiling was an artifact of the label cap

The ceiling finding above is **wrong** and is retracted here rather than
edited away, because the mistake is instructive.

I claimed a perfect detector could not beat 0.416 precision, on the grounds
that it fires 637 times against 265 real events. Those 265 are **capped**.
`labelChannels` defaults to `topPerHour: 6` and keeps only the top six moments
of each block — a deliberate, documented choice that makes the target
equal-rate across channels so precision@k asks the same question everywhere.
I read that truncated count as the supply of real moments. It is not; it is
the supply of moments we chose to score against.

Uncapped, every channel is censored, most of them heavily:

```
                 raw ev/h   capped        raw ev/h   capped
ohnepixel           23.25     6.93        gotaga        11.37     4.26
elajjaz             23.20     6.18        nickmercs      8.17     2.12
bratishkinoff       19.58     5.87        thetremba      8.59     1.21
cohhcarnage         16.63     5.48        squeezie       6.92     0.60

POOLED               9.40 ev/h  against  2.28 capped
```

So the conclusion inverts. The detector fires ~6.4/hour against ~9.4 real
moments/hour: it is **under**-firing, not over-firing, and the ceiling was
never the binding constraint. The live run agrees independently —
theburntpeanut produced 21 clip events an hour while the detectors fired 3.75
and 6.76.

### What the uncapped benchmark says

```
scorer              precision          95% CI    recall
random                  0.240    [0.20, 0.29]     0.213
currentHeuristic        0.353    [0.28, 0.43]     0.281
logregRateConv          0.347    [0.27, 0.42]     0.286
online                  0.381    [0.29, 0.47]     0.253
chance                  0.251
```

Both framings are legitimate and they answer different questions:

```
                      chance   online   ratio   question
capped (top 6/hour)    0.041    0.165    2.2x   find the BEST moments
uncapped (any press)   0.251    0.381    1.6x   find ANY clipped moment
```

The capped benchmark is the harder and more product-relevant one — nobody
wants every moment anyone ever clipped, they want the good ones — and it is
far more discriminating, since uncapped leaves only 0.75 of headroom above a
0.25 floor. **"2x better than chance" is a claim about the capped benchmark
and must be quoted with its denominator.**

### A second thing the cap was hiding

Self-calibration's precision gain largely does not survive uncapping:

```
                 capped pooled      uncapped pooled     rate spread
global 6/hour            0.110                0.340     30.9x
rolling 6/hour           0.132                0.342      8.9x
```

The capped labels manufactured scarcity on busy channels — kr1stw's 118 fires
looked catastrophic against a 0.34/hour capped label rate, and sit against a
3.88/hour raw one. Taking fires away from those channels therefore looked like
a large win and mostly was not.

What does survive is the rate spread: 30.9x to 8.9x. That is operationally
real — predictable per-channel volume and cost — and it is a weaker claim than
the one made above. The firing rate still tracks chat volume rather than
moment density, and that diagnosis is unaffected.

### What still stands

The paired test against lowering the fire rate (measured consistently inside
one labelling scheme, so the comparison holds), the latency and capacity
numbers, the model being statistically indistinguishable from the heuristic in
*both* framings, and the live-run infrastructure. What dies is the ceiling
argument and every inference drawn from it.

## Recall is signal-limited, not budget-limited

The detector catches about a quarter of the moments viewers clip. Two causes
would call for opposite work: the scorer ranks real moments highly but the
threshold gates them out (a dial), or real moments do not score highly at all
(months of feature work). Every rate swept so far went *downward* from 6/hour,
which cannot distinguish them — lowering a budget hurts recall either way.

### Sweeping upward

```
 rate/h  precision   recall   caught   fires   recall per 1000 extra fires
      2      0.106    0.022       23     217       -
      6      0.107    0.063       67     629    0.11
     12      0.079    0.091       97   1,223    0.04
     24      0.063    0.127      135   2,145    0.04
     48      0.042    0.137      146   3,462    0.02
```

Eight times the fires buys **twice** the recall and halves precision. The
marginal return falls from 0.11 to 0.02 per thousand fires. Firing more is not
the answer; the moments are not being gated out, they are not being seen.

### Where real moments actually score

For every real moment, the best score anywhere within 3s, as a percentile of
that channel's own score distribution. Split by press count, because "one
person idly clipped this" and "twenty people clipped this" are different
claims and only the second one matters:

```
tier             n  99.5-100   99-99.5     95-99     90-95     50-90  below 50
10+ presses     15      0.0%     13.3%      6.7%     13.3%     40.0%     26.7%
5-9 presses     53      1.9%      1.9%     18.9%     13.2%     47.2%     17.0%
2-4 presses    276      5.1%      2.9%     17.0%     12.3%     43.1%     19.6%
1 press        512      1.4%      2.3%     11.1%      9.6%     46.1%     29.5%
```

**The confound does not explain it.** Moments that ten or more people
independently clipped are *still* mostly invisible: two thirds score below
their channel's 90th percentile, and **more than a quarter score below its
median**. A moment below the median cannot be caught by any threshold that
does not also fire on half the stream.

Only 22.1% of moments five or more people clipped reach their channel's top
5%, against 14.8% for single-press clips. The signal is better for strong
moments, but only slightly, and nowhere near enough.

(`10+ presses` is n=15 and the band percentages there are coarse. The pattern
holds consistently across all four tiers, which is what makes it credible
rather than any single row.)

A further **211 of 1,067 moments had no scored window within 3s at all** —
chat was too thin to build a feature row. One in five clipped moments happens
while chat is quiet enough that a chat-only detector has, by construction,
nothing to say.

### What this means

**Most clip-worthy moments do not produce a chat spike.** Someone clips a nice
shot, a good line, a small fail, without eighty people typing at once. Chat
convergence finds mass reactions, and mass reactions are a minority of what
gets clipped.

So chat-only detection is a **high-precision, low-recall instrument with a
ceiling well below "catch most clips"**, and that ceiling is a property of the
signal, not of this implementation. No threshold, feature set or model
trained on chat alone gets past it.

The honest product shape follows: chat is a cheap real-time trigger for the
eruptions, not a replacement for watching the video. Raising recall needs a
second signal. The cheapest available one is already recorded — audio energy
in the rolling buffer, which catches the streamer reacting, a different
population of moments from the crowd reacting, and costs no model at all.

## Audio loudness is not the second signal

Chat-only recall is capped by the signal, so the proposed fix was a second
one: audio energy, catching the streamer reacting rather than the crowd.
Measured before building it.

Clip-press moments against matched control windows from the same VOD, loudness
rise over each window's own floor (EBU R128 momentary, so the measure is
relative and survives different microphones and compressors):

```
                      n     mean      p25      p50      p75      p90
clipped moments      132    12.71     7.18    12.06    17.08    21.56
control windows      140    11.87     6.86    11.03    15.47    20.19

difference of means 0.84 LU        Cohen's d 0.119
```

**There is no separation.** A clipped moment is 0.84 LU louder than a random
window on the same stream, which is inaudible and useless. At a threshold
firing on 10% of ordinary windows, audio alone catches 15.2% of moments —
against the 10% that firing at random would catch.

A first pass at n=37 with a ±5s peak window gave d=0.102. This run is 3.5×
the sample with ±10s, in case VOD alignment error was hiding a real effect by
looking in the wrong seconds. d moved from 0.102 to 0.119. At n=132/140 the
interval on d is roughly [-0.12, 0.36], so a moderate effect is now excluded.

Widening the peak window also lets *control* windows find louder maxima, so it
works against finding an effect, not for it. The null is conservative.

**What this does and does not rule out.** It rules out loudness. It does not
rule out audio: laughter, speech onset, spectral novelty and silence-then-burst
are different features and the null on volume is weak evidence about them. What
it does say is that the cheap version — the one needing no model — does not
work, so audio stops being the obvious next move and becomes a research project
of its own.

`tools/audio-probe.mjs` is kept because the harness is the reusable part: it
can test any audio feature against real labelled moments in about ninety
seconds per channel.

**Twitch mutes VOD audio over copyrighted music**, heavily: 918 muted segments
on bratishkinoff, 754 on kyedae, 612 on ohnepixel, 10-20% of each VOD. This
does not affect production, where audio comes from the live buffer, but it
punches holes in any VOD-based evaluation, and the holes are unlikely to be
random — music plays during exactly the segments a hype moment might occupy.

### Where this leaves recall

Three honest options, none of them cheap:

1. **Smarter audio features.** Real work, uncertain payoff, now with a harness
   to test them quickly.
2. **Video.** Expensive, and it is what the incumbents already do.
3. **Stop chasing recall**, on the grounds that it may be the wrong metric.

Option 3 deserves stating properly rather than as a consolation. Recall here
is measured against *every moment anyone clipped*, including the 48% that one
person clipped once. A streamer does not need all sixty moments from a six-hour
stream; they need five or ten good ones posted without effort. At 6 fires/hour
and the ~40% precision measured live, six hours yields around fourteen real
moments — far more than anyone posts. **"Did we give the streamer enough good
clips" is a different question from "what share of all clips did we find", and
the product only needs the first.**

## Most big channels restrict their chat, and viewer count hides it

A 45-minute live run on nickeh30 produced nothing at all. Not few clips —
zero fires, and no calibration either, because calibration needs scored
history and nothing was ever scorable. The channel had 8,319 viewers.

It had **three messages in two and a half minutes**. ohnepixel, probed the
same evening, ran at 284. The chat client was fine; the channel was not.

ROOMSTATE says why outright, and the answer generalises:

```
viewers  channel          chatters  restrictions
 31,005  ohnepixel             100  (none)
 11,713  cohhcarnage            18  followers-only 5m
 10,784  nickeh30                8  subs-only, followers-only 30m, slow 30s
  4,911  missmikkaa              7  (none)
  3,371  saruei                  5  followers-only 1440m
  2,740  loya                    2  followers-only
  1,934  sunglitters             9  (none)
  1,761  dansgaming              6  (none)
```

**Five of eight large English channels restrict posting**, and the heaviest
restrictions are on the biggest ones — exactly where a clipping tool would
expect its best signal. nickeh30 stacks three at once. saruei requires 24
hours of following.

Nothing in the Helix `streams` response exposes this. A channel chosen on
viewer count can be completely unreadable, which is how a whole test run got
spent on one.

**This decides who a chat-only product can serve.** Not "big streamers" —
streamers whose chat is open. That is a different and smaller set, it is not
predictable from audience size, and it is checkable in twenty seconds before
onboarding anyone.

`npm run live-now -- --probe` reports the rate and the flags.

### A measurement bug worth recording

The first version of that probe reported ohnepixel at 54 msg/min while a
standalone probe of the same channel said 284. Probing several channels in a
row stalls this process enough that a 25-second timer fired at 87 seconds, so
every wall-clock rate was wrong by whatever the stall happened to be.

The fix is to stop using our clock. Every message carries `tmi-sent-ts`,
stamped at Twitch, and the rate is now the message count over the span those
timestamps cover. This is the second time in this project that a number was
wrong because two clocks were mixed; the first was feature windows drifting
against `tmi-sent-ts` in `watch.mjs`.

## The recorder reported itself healthy for seven hours while recording nothing

Found 2026-11-29 while checking the recorder before a live run. The process
had been up for thirteen hours and had written no chat since 15:16 EST — seven
hours gone, and chat for an aired stream cannot be fetched afterwards, so
those seven hours are gone permanently.

Nothing had crashed. `ps` showed the recorder and its supervisor both running.
The heartbeat was printing on time. Hourly files had been opened for all 25
channels at the rollover, as designed. Every file was 83 bytes: a header and
no messages.

The log said the same thing 420 times:

```
[2026-11-29T20:12:14Z] 0/25 active, 243,512 msgs, 19.9 MB, 0.00 MB per channel-hour
... 419 more identical lines ...
[2026-11-30T03:31:44Z] 0/25 active, 243,512 msgs, 19.9 MB, 0.00 MB per channel-hour
```

The message total never moved. Two channels were live on Twitch the whole
time.

**Cause.** The machine slept. Every WebSocket died with it, and a socket that
dies that way never delivers a FIN, so no `close` event ever fired. The chat
client reconnected on `close` and only on `close`:

```js
ws.addEventListener('close', () => { ... setTimeout(() => this.connect(), delay); });
```

So it held 25 dead sockets and believed it was connected to 25 channels. The
heartbeat gaps are the sleep itself — 48 minutes between two one-minute beats,
then 33, then 18 — after which timers resumed normally on a process whose
every connection was gone.

**Why nothing caught it.** The supervisor restarts the recorder when it exits;
the recorder never exited. Every signal available was the *absence* of one: no
error, no close, no exception, no exit. Absence is not observable by waiting
for it, which is why the only fix is a positive liveness check.

**Fix.** `TwitchChat` now keeps `lastInboundAt` and runs a watchdog that forces
a reconnect after `STALE_MS` of total silence. Three details matter:

- **Any inbound byte counts, PING included.** Twitch sends an IRC PING about
  every five minutes, so a healthy socket is never silent even in a dead
  channel. A watchdog keyed on chat messages instead of on bytes would
  reconnect every quiet channel on a perfectly good connection.
- **Ten minutes, i.e. two missed pings.** Long enough never to fire on a
  healthy socket, short enough that this failure costs ten minutes instead of
  seven hours.
- **A generation counter.** The watchdog and the `close` handler both want to
  reconnect, and on wake both can fire for the same socket. Bumping a
  generation on each reconnect makes the loser's listeners inert, so a late
  `close` cannot open a second connection to a channel already being recorded
  — which would have duplicated that channel's chat in the dataset.

The heartbeat now also appends how long it has been since *any* channel
produced a message when the active count is zero. `0/25 active` is a normal
line at 4am and was also this outage's only symptom; the two are
indistinguishable until the number is attached.

**What this says about the plan.** The chat archive is the one asset here that
cannot be rebuilt — the model, the labels and every result come out of it, and
a gap in it is permanent. It has now failed four times: three process deaths
and this, which was worse because it was invisible. The supervisor covers
death. The watchdog covers death that doesn't report itself. Neither covers a
reboot, so a launchd agent is still the right answer and is still not done.

## The event-loop fix holds under load

The run that exposed it reported a 29.8-second decision latency against a
documented 8-second settle bound, and cut two of three clips from a single
4-second segment. Both came from `execFileSync` in `buffer.extract` freezing
the whole Node event loop while ffmpeg worked.

Re-run on hasanabi, 30 minutes, held out of training, chat at roughly 150–470
msg/min:

```
[hasanabi] ● MOMENT shock 64/100 · model 0.6443 · decided 2.0s after the peak
[hasanabi]   -> clips/hasanabi-mdl_1796010752182-shock.mp4 (8 segments, captioned=true)
```

**2.0s, and 8 segments.** Both numbers the bug corrupted are back where the
design says they should be. The bound is now measured on a running system that
actually cut a clip, not in replay where none is ever cut.

### One fire in thirty minutes is the calibrator working, not under-firing

2.00 fires/hour against a 6/hour target looks like a miss until the clock is
read properly. Self-calibration needs `minSpanMs` — twenty minutes — of the
channel's own scores before it will solve for a threshold, so the first twenty
minutes of any run execute on the cold-start 0.7185 from training. The log
shows the first solve landing at 763 scored ticks and dropping the threshold to
0.6399, and the single fire arrives after it. One fire in ten calibrated
minutes is 6/hour, exactly the target.

So a run shorter than about forty minutes cannot measure the fire rate of the
thing that actually ships: most of it is a different detector. Worth
remembering before reading anything off a short run.

### Ground truth did not exist yet, so nothing was proven about the clip

`check-fires` on the run:

```
2 clips in the padded window, 2 not placeable on a VOD yet
0 press events inside the run itself
model: 0/1 hit, precision 0.000
```

That 0.000 is not a measurement. The newest clip Twitch would admit to was
timestamped twenty-one minutes *before* the run window opened, and both clips
inside the window still have a null `vod_offset`. Whether this fire was real
is unknown and will be checkable tomorrow. With n=1 it would not be a
precision measurement even then.

### A watch run now leaves something scorable behind

`check-fires` only read `compare-live` exports, so a `watch.mjs` run — the
actual pipeline — left nothing to score and the only way to check a live fire
was to remember to ask Twitch by hand. That step is exactly the one that gets
skipped, and skipping it once meant showing off a clip nobody had pressed the
button for.

`watch.mjs` now writes `exports/live-watch-<channel>-<stamp>.json` in the shape
`check-fires` already reads, including the full feature row at each peak, and
prints the command to score it along with the warning that labels lag. The
honest check is a command now rather than a habit.

## A 25-second chat sample reads a third of the real rate

Picking a channel for the 90-minute run, the probe said nothing was usable —
hasanabi at 70 msg/min, under the ~75/min floor where `buildRow` has anything
to score. Twenty minutes earlier a watch run on that same channel had counted
586 real messages in 76 seconds, which is 459/min.

Listening to four channels for 90 seconds instead of 25:

```
channel          25s probe   90s measured
hasanabi               70         206
ludwig                 48          92
moistcr1tikal          34          47
penta                  40          66
```

Low every time, by between 1.4x and 3x. Not noise — a bias with a direction.

**Why.** Chat is bursty: a few tall spikes with lulls between them. The
estimator is unbiased, but the *distribution* of short-window samples is
skewed, because most 25-second windows contain no spike and the few that do
are rare. So the typical short sample sits well under the mean. Averaging more
short windows would not fix it; the window itself has to be long enough to
contain the bursts that make up the rate.

**Fix: 90 seconds, and probe every channel at once.** The old probe ran
channels one after another specifically to avoid the stall that had corrupted
its wall-clock timing, and eight channels at 90 seconds each would have been
twelve minutes of waiting. But rates have come from `tmi-sent-ts` since that
bug was fixed, and nothing this process does can move Twitch's clock — so the
probes can run concurrently. Eight channels now cost 90 seconds in total: a
longer window *and* a shorter wait. The clock fix is what paid for the better
sample.

Re-probed after the change: hasanabi 193 msg/min, ludwig 88, both correctly
marked usable. Before it, both read as too quiet to bother with.

**This mattered immediately.** The channel-restriction finding above was drawn
from the same 25-second probe, so some of those channels were called quieter
than they are. The restriction flags come from ROOMSTATE and stand as
recorded; the *rates* in that table are low by an unknown factor and the
sampled set should be re-probed before being quoted.

`rateOf` now lives in `src/chat.mjs` with a test, because the rule it has to
obey — measure on Twitch's clock, never ours — has now been broken twice.

## 90 minutes live, two channels: precision 0.188, and the calibration target is wrong

First live run long enough to measure anything. hasanabi and ludwig, both held
out of training, 90 minutes, model path, self-calibration on. Ground truth has
landed in full — `check-fires` reports 0 clips unplaceable on a VOD, so these
are measurements rather than the empty result an immediate check gives.

```
                fires   hits  precision   95% CI            real moments  recall
hasanabi          8       0     0.000     [0.000, 0.324]          4        0.000
ludwig            8       3     0.375     [0.137, 0.694]         26        0.115
pooled           16       3     0.188     [0.066, 0.430]         30        0.100
```

**Precision 0.188 — about one fire in five is a moment someone actually
clipped.** The offline held-out benchmark says 0.141, and 0.188 sits
comfortably inside its interval, so the live pipeline is performing as the
benchmark predicted. That is the main result: nothing about going live made it
worse.

The intervals are wide because n=16. Nothing here separates 0.000 from 0.375.

### The 6/hour target is a fixed number and moment supply is not

The thing worth taking from this run is not the precision. It is this:

```
                 real moments/hour    calibrated to
hasanabi               2.66              6/hour
ludwig                17.32              6/hour
```

**A 6.5x difference in how often a clippable moment actually happens, and both
channels were calibrated to fire at the same rate.** On hasanabi that is firing
six times an hour at a channel that produced under three in that window; on
ludwig it is firing six times against seventeen, which caps recall at 0.35
before the model is consulted at all. It got 0.115.

Self-calibration fixed the problem it was built for. Channels used to differ
30.9x in fire rate and now differ 8.9x, and hasanabi came in at **6.00/hour
after calibration engaged, exactly the target**. But it solves for a rate
somebody typed.

**Read on before using the 6.5x figure. The next section measures these two
channels properly and it is not a channel difference at all.**

ludwig came in at 4.28/hour against the same 6 target, and his chat averaged 59
msg/min over the run. Below roughly 75/min `buildRow` has nothing to score, so
there were not enough scorable windows for the calibrator to reach its target
even by lowering the threshold as far as it goes. Signal-limited, the same
finding as the recall diagnosis.

### The latency fix holds across sixteen cuts

```
           max     mean   over 8s
hasanabi   8.1s    4.6s     1
ludwig     7.0s    3.2s     0
```

Fifteen of sixteen clips cut from 8 or 9 segments. The one 8.1s is tick
granularity, not the old bug: the settle window expires at 8.0s and the
decision is taken on the next one-second tick, so the real bound is 8s plus a
tick. The bug this replaced produced 29.8s and single-segment clips. Worth
stating that way in RESULTS rather than as a flat 8s.

### Kinds split by channel, which is either a feature or a gap

hasanabi fired funny=5 shock=2 unclear=1; ludwig unclear=7 shock=1. Seven of
ludwig's eight found no dominant reaction pattern, and `unclear` also selects
the generic hook text, so those clips are captioned with the fallback. Either
his chat reacts in ways `classify` was not built around, or it is defaulting.
Unresolved.

## A silently dead video buffer shipped a 1.05-second clip

The same run cut one clip 1.05 seconds long instead of 30. hasanabi ended his
stream 76 minutes in. Chat outlives a broadcast — the raid, the trivia bot, the
goodbyes — so the detector went on firing with nothing behind it.

Three defects, all of them the same shape as the chat recorder's dead sockets:

1. **`spawn` with no exit handler, and `stderr.on('data', () => {})`.** ffmpeg
   died and nothing noticed; the reason it gave was discarded. The prune timer
   kept running, deleting what footage was left.
2. **`segments()` gave the newest segment `endMs: Date.now()`,** on the
   reasoning that it is still being written. It is — until the writer dies, and
   then one stale file claims to extend to the present forever. So a buffer
   with no live footage still passed "does any segment cover this window?".
3. **`extract` computed `coveredMs` and no caller ever read it.** One stale
   4-second fragment overlapping a 30-second request counted as success.

Fixed: the recorder's exit is observed and reported with its stderr tail, the
newest segment ends at `mtime + 2 x segmentSec` (identical to now while ffmpeg
is writing, honest once it is not), and `extract` refuses below
`COVERAGE_FLOOR` of 0.75 — not 1.0, because the newest segment is genuinely
mid-write when a clip is asked for. The refusal says why, naming how long ago
the recorder died.

The clip is rejected in the queue with that reason rather than deleted.

**Twice in one night, the same failure mode:** a component stopped working and
reported nothing, because every signal was the absence of one. Worth assuming
the remaining long-running pieces have it too.

### The 6.5x gap between those channels was a 90-minute artifact

Measured 2026-11-30, over each channel's eight most recent archive VODs, by
asking the clip button directly (`npm run supply hasanabi,ludwig --hours`):

```
channel      active h   dead h   median active hour   mid half   busiest
hasanabi           69        0          9.0             7-12        19
ludwig            114       31          9.5             4-15        26
```

**9.0 against 9.5. A 1.1x difference.** The 6.5x figure from the live run does
not survive a bigger denominator, and the direction of the live result is the
opposite of what it implied: hasanabi is not a thin channel that was being
over-fired. He produces about as many clippable moments per hour as ludwig
does, and the 90-minute window the run happened to land in gave him 4 moments
in 76 streamed minutes — 3.2/hour against his own typical 9.

So the 0/8 was not a budget mismatch. It was a quiet stretch of a normally busy
channel, and firing six times into it was firing roughly twice as often as the
stretch deserved.

**The real number this changes is the other direction.** Both channels supply
about 9-10 moments in an ordinary hour and the detector was given 6. That caps
recall at roughly 0.63 on either channel before anything about the model
matters. The fixed target was not too generous for a thin channel; it was too
mean for both.

#### How stable is the estimate

Resampled at four sample sizes:

```
            3 VODs   5 VODs   8 VODs   12 VODs
hasanabi       9       10        9        10
ludwig        12       10       10         9
```

hasanabi is flat at 9-10 from 25 to 109 measured hours, so for a channel that
streams a session and ends it, one scalar is a fair description and 8 VODs is
plenty of sample.

ludwig is not. An earlier pass over the same channel returned 15.5, 8, 11 and 9
at those same sample sizes, and the reason is in his hourly counts: short
streams run 15-21 moments an hour, the middle hours of a multi-day marathon run
0-4, and the median moves with how many marathon hours the sample caught. That
is not estimator noise, it is a channel with two modes.

`targetFor` therefore reports `bimodal` when the middle half of a channel's
hours spans more than 3x, and the run says so at startup rather than printing a
confident number. Which mode tonight is depends on the broadcast — something
chat volume can see live and a historical average cannot.

#### Getting the denominator wrong says the opposite thing

The first version of this measurement divided total moments by total VOD
duration. It said hasanabi supplies 10.04/hour and ludwig 8.07 — near parity,
with ludwig the quieter of the two, which is backwards.

The cause is in the hourly counts. Three of ludwig's recent VODs are 30 to 47
hours long, and his 30-hour one goes:

```
18 20 22 ... 0 0 0 0 0 0 ... 19 21 17
```

Those zeros are hours the stream was up and the streamer was not. An hour in
which no moment could have occurred is an hour that does not belong in the
denominator of a rate of moments, and six of them are enough to turn 19/hour
into 9.75/hour. hasanabi, who streams eight-hour sessions and ends them, has no
dead hours at all, so the same error costs him nothing and the comparison
inverts.

`src/supply.mjs` therefore takes the **median of per-hour counts over hours that
contained at least one moment**, with the trailing part hour dropped rather
than scaled up. The median rather than the mean because one extraordinary hour
otherwise sets the budget for every ordinary one — hasanabi's busiest hour is
18 against a median of 9.

#### Within a broadcast, supply moves more than it does between channels

Which is the finding that outlasts this one. hasanabi's own hourly counts, over
41 hours:

```
9 9 8 8 5 11 5 11 1 3 | 16 7 15 16 18 4 4 12 8 | 17 9 2 13 9 4 9 | ...
```

**2 to 18 inside one channel, against 1.1x between the two channels.** A
per-channel constant is the smaller half of the problem by a wide margin.

And the self-calibrator currently works against the larger half: it holds the
fire rate steady over a rolling hour, which by construction spends the same
budget in a dead hour as in a busy one. That is precisely the hasanabi failure
— a quiet stretch got the budget of a busy one and every fire in it was a
false positive. Holding the rate constant per channel was the right fix for a
threshold that was not comparable across channels, and it is the wrong
behaviour across hours within one. Not fixed here; the next thing to measure.

### The calibrator was holding the rate over the wrong window

I accused the self-calibrator of spending a busy hour's budget in a dead one,
and said so before measuring it. Half of that was wrong and the other half had
a one-line fix.

The accusation rested on "it holds a fire rate, so it must flatten the hours".
It does hold a fire rate, but over a *rolling window*, and the window was one
hour — the same period the target is quoted in. That coincidence is what forced
the rate hour by hour. Solve the same target against four hours of history and
the rate is only held on average, so an hour that is genuinely better fires
more.

`npm run calibrator-modes`, 20 channels, 77 measurable channel-hours, held out
by channel:

```
window          fires/h   precision   recall   hour corr   quiet/busy   target hit
1h (shipped)        9.8       0.395    0.378       0.208         1.22          82%
2h                 10.0       0.396    0.386       0.241         1.16          81%
4h                  9.9       0.404    0.389       0.416         1.32          81%
8h                  9.8       0.403    0.384       0.392         1.27          80%
all history         9.8       0.403    0.384       0.392         1.27          80%
```

`hour corr` is the correlation, within a channel, between the fires in an hour
and the moments that actually happened in it. `quiet/busy` is fires in the
busiest third of a channel's hours over fires in the quietest third; **real
supply is 8.9 moments/hour in the quietest third and 16.0 in the busiest, a
ratio of 1.79**, so that is the number a design tracking supply would match.

Four hours wins on all of it: correlation 0.208 → 0.416, ratio 1.22 → 1.32,
and precision and recall both nudge up rather than paying for it. Paired over
the 12 channels with enough measurable hours the correlation gain is **+0.112,
t = 2.34, 9 of 12 improving** — significant, on twelve channels, so suggestive
rather than settled.

Longer is not better. Eight hours and unbounded history both land at 0.392,
behind four. Long enough that one hour cannot set the operating point, short
enough to still follow a channel that changes what it is doing.

#### A fixed threshold is worse, which is the part I had backwards

The obvious alternative — calibrate once per channel, then hold the threshold —
tracks the hours *less* well than rate-holding does:

```
mode           fires/h   precision   recall   hits its own target   hour corr   quiet/busy
fixed6              5.9       0.364    0.210                   33%       0.268         1.15
rateHold            9.8       0.395    0.378                   82%       0.208         1.22
growing             9.8       0.403    0.384                   80%       0.392         1.27
fixedSupply        10.2       0.402    0.400                   96%       0.298         1.20
```

`fixedSupply` solves one threshold over the channel's whole span and never
moves it — the oracle version of holding a threshold, with information no live
detector has. It hits its target rate most precisely (96%) and still tracks the
hours worse than a four-hour rolling solve.

The reason is in the feature set. Every one of the model's 15 features is a
ratio to its own rolling baseline — `messages_r4` is messages in 4 seconds
over the last 30, and so on down the list. That is deliberate and it is why the
scorer works across channels at all, but it makes the scores **level-blind**: a
great hour and an ordinary one produce the same score distribution, so a fixed
threshold fires at the same rate through both. Rate-holding tracks hours only
because its solve lags, and a lagging controller leans into whatever direction
the channel is already moving.

So hour tracking is capped by the scorer, not the calibrator. And the obvious
patch for that does not look promising either: absolute chat level against
moments in the same hour is r = 0.369 pooled, 0.327 within channel, but only 8
of 13 channels positive and five negative, on 3-7 hours each. Weak and
inconsistent. Not attempted.

#### One latent bug fell out of this

`data/model.json` stores the whole `autoCalibrate` object, `windowMs` included,
and watch.mjs handed it straight to the detector. So widening the window in
`CALIBRATION` changed nothing for any model already trained — the stored 3600000
won. `calibrationFor` now takes the rate from the model file and every
mechanical knob from the current code, which is where each of them belongs.

#### The target is a dial, and no measurement picks a point on it

`npm run calibrator-modes -- --sweep`, as a multiple of each channel's own
supply:

```
target          fires/h    hits   precision   recall
0.5x supply        5.3     243       0.428    0.220
1x supply          9.9     429       0.404    0.389
1.5x supply       14.0     530       0.351    0.480
2x supply         18.3     629       0.320    0.570
3x supply         25.5     748       0.273    0.678
4x supply         28.7     771       0.250    0.698
```

**No cliff anywhere.** Precision falls smoothly from 0.43 to 0.25 while recall
rises from 0.22 to 0.70, so there is no operating point the data argues for.
`SUPPLY.multiplier` exposes it; 1x is the conservative end rather than an
optimum, and the honest input is how many clips a person will watch per
streaming hour.

(Precision here is against every clustered press event, which is what a live
run is scored against, not the benchmark's top-6-per-hour subset. It is not
comparable to the 0.141 held-out figure.)

---

## The live precision number doubled without the model changing

Three days after the two 90-minute live runs, I re-scored the same export
files with the same code. Precision went from **0.188 (3 of 16 fires) to 0.500
(8 of 16)**, 95% CI [0.280, 0.720].

Nothing about the detector changed. The fires are the same sixteen rows in the
same two JSON files. What changed is Twitch's side: clips got made and the
VODs published, so presses that could not be placed on a timeline when I first
measured can be placed now.

**So a live precision figure measured within a day of the run is not a
measurement.** It is a lower bound that drifts upward as the clip record
fills in. Anything quoted from a fresh run needs the measurement date attached,
and `check-fires` should be re-run before the number is repeated.

The pooled 0.500 also hides that the two channels did not half-succeed — they
went opposite ways:

```
            fires/h   precision       recall          real moments in window
ludwig        5.33    8/8 = 1.000    8/34 = 0.235     22.65/hour
hasanabi      5.33    0/8 = 0.000    0/4  = 0.000      2.66/hour
```

On ludwig every fire hit, 0.8–13.0s off the press. Its recall of 0.235 is
*exactly* the budget ceiling — 5.33 fires an hour against 22.65 real moments
an hour is 0.235 before the model is consulted. Recall there was limited by
how often it was allowed to fire, not by whether it could tell.

On hasanabi it fired twice as often as there were moments and hit none. That
window ran at 2.66 moments/hour against his measured typical 9.0. Two of the
eight fires landed ~55s from a real press, outside the 15s hit tolerance, so
they score as misses; at 60s tolerance it is 2 of 8. `0.000` is not "caught
nothing happening", it is "caught nothing within 15s".

---

## Recall does not fall as a moment gets stronger

The ludwig run above caught 8 of 34 press events overall but **0 of the 4 that
four or more people pressed independently**. If that held it would be the
worst possible shape for the product: the moments worth posting are exactly
the ones the crowd agreed on. `npm run recall-by-strength` asks the same
question of 20 channels and 1,104 press events.

It does not hold.

```
bucket        events   model recall          95% CI    random   lift
--------------------------------------------------------------------
1 press         719   0.197 (142)  [0.170, 0.228]   0.146   1.35x
2 presses       189   0.302 ( 57)  [0.241, 0.370]   0.165   1.83x
3-4             126   0.246 ( 31)  [0.179, 0.328]   0.125   1.97x
5+               70   0.143 ( 10)  [0.079, 0.243]   0.096   1.49x
```

**Two statistics, disagreeing, neither significant:**

```
per channel, >=3 presses minus 1-2 presses    +0.142   t = 1.61, p = 0.107
pooled over events                            -0.010
```

So the sign is not established and the honest answer is **no detectable
relationship**. The live 0-for-4 was four events.

Both numbers are reported because they disagree and because each has a flaw
that the other does not. The per-channel mean gives a channel with three
strong moments the same vote as one with seventy, and recall estimated from
three events is worth almost nothing — the positive channels here are mostly
n = 3 to 6, while the two with real sample size (ohnepixel at 71 strong
events, elajjaz at 46) both go negative. Pooling has the opposite flaw: the
busiest channel can decide it. When they disagree, this much data does not
resolve the effect.

**Three things were needed to make the question answerable at all:**

1. **Score against every press event, not the benchmark's top-6/hour subset.**
   That subset is *selected* by press count, so it compresses the exact axis
   being tested. `docs/RESULTS.md`'s `recall` and `wRecall` columns sit within
   0.005 of each other for every scorer, which looks like evidence of no
   effect but is mostly an artifact of that compression.

2. **Read lift over random, not raw recall.** The budget is fixed at 6 fires
   an hour and the buckets are wildly different sizes, so a scorer firing
   uniformly at random still shows different recall in each bucket — 0.146 to
   0.096 across these four. Raw recall per bucket is not comparable; the ratio
   to the control in the same bucket is.

3. **Pair per channel.** A pooled trend across 20 channels of different
   density can be produced entirely by which channels have strong moments.

**What the lift column does show** is that the model's edge is *smallest* on
single-press events: 1.35x against 1.83x and 1.97x on the middle buckets.
Single presses are 65% of all events (719 of 1,104) and are already documented
here as mostly one person saving a URL, median 2 views. Being relatively worse
at those is the right direction. It is also why the headline metric scores
against the top 6 of each hour rather than against everything anyone clipped.

**The one real caveat**: the 5+ bucket is 70 events and its recall of 0.143 is
the lowest in the table. Its lift of 1.49x is still above the single-press
bucket's, so there is no evidence it is being avoided, but 70 events with a CI
of [0.079, 0.243] is also not enough to be sure it is not. More live hours on
dense channels is the thing that would settle it.

---

## Treated as an ML problem: the ceiling is the signal, not the model

The detector has never clearly beaten a hand-written rule (0.141 against 0.130
at precision@6/hour, overlapping intervals). That is usually one of three
things -- too little data, the wrong model class, or the wrong features -- so
this measures all three on the same folds. `npm run ml-diagnose`,
`npm run ml-compare`, `npm run ml-transfer`.

**First, a metric that can see a change.** precision@6/hour reads only the top
six scores of an hour, so any improvement to the rest of the ranking registers
as exactly zero. Average precision reads the whole ranking. Everything below
is AP, held out by channel, with precision@6 reported alongside because the two
can disagree and the product only cares about the second.

### More data does not help. Neither does more labelled moments.

```
fraction   train rows        AP      lift     AUC
0.1             10448    0.1010     3.01x  0.6620
0.25            26123    0.1007     3.00x  0.6591
0.5             52246    0.1008     3.00x  0.6593
1              104493    0.1018     3.03x  0.6602
```

Flat. The thinning takes positives and negatives separately, so the 0.1 row is
roughly 120 positive windows against 1,180 -- **ten times the labelled moments
buys 0.0008 AP.** A model that saturates at a hundred examples is finding
something very simple and then stopping.

This matters beyond the model: the chat recorder exists to accumulate training
data, and on this evidence more of it will not improve detection. Its value is
in covering more channels and more kinds of moment, not in volume.

### Thirteen of the forty-five features cannot be used, and volume does most of the rest

```
set                          cols        AP     lift     AUC
all 45                         45    0.1044    3.11x   0.6766
all minus the _d columns       32    0.1041    3.10x   0.6754
only the _d columns            13    0.0588    1.75x   0.5802
rate + convergence (shipped)   15    0.1018    3.03x   0.6602
rate only                       6    0.0963    2.87x   0.6381
shares only (no volume)        39    0.0824    2.46x   0.6419
```

`X_d` is defined as `X_w4 - X_w30` and both terms are already columns, so the
thirteen delta features are exact linear combinations of features the model
already has. Dropping all thirteen costs 0.0003. They were not wrong, they were
free of information, and a linear model could never have used them.

The second line is harder to look at: **six columns of message and chatter
volume score 0.0963, and all thirty-nine shape features with volume removed
score 0.0824.** Counting messages is a better detector than every convergence,
brevity, emote and screaming measure in this repo put together. Adding shape to
volume moves 0.0963 to 0.1044. That is a real gain and it is not the one the
project's documentation implies.

### The model class is not the problem

The standing hypothesis was that the signal is a product -- high agreement at
high volume is a moment, the same agreement at low volume is one person pasting
-- and that logistic regression cannot represent a product. `src/gbdt.mjs` is a
histogram gradient-boosted tree written for this, which gets interactions for
free. It learns XOR to 0.994 where the linear model sits at chance, so the
capability is real.

It does not help here.

```
model / features           cols       AP   AP(wt)     AUC      P@6     R@6
logreg, shipped 15           15   0.1018   0.0662  0.6602   0.1622  0.4350
logreg, all 45               45   0.1044   0.0664  0.6766   0.1539  0.4072
logreg, 45 + context         76   0.1064   0.0712  0.6694   0.1444  0.3575
tree, shipped 15             15   0.0736   0.0510  0.6641   0.1463  0.3731
tree, all 45                 45   0.0679   0.0456  0.6413   0.1460  0.3735
tree, 45 + context           76   0.0693   0.0485  0.6526   0.1280  0.3488
tree, context only           31   0.0833   0.0523  0.6157   0.1223  0.2996
```

Paired over channels, the tree is *worse*: -0.0282 against the same features
(t = -1.52, 5 of 17 channels better). With ~1,180 positives per fold and whole
channels held out, the linear model's much stronger bias is an advantage, and
the tree loses hardest on exactly the channels where the linear model looks
best -- zerkaa 0.4449 to 0.1565, gotaga 0.3107 to 0.1979. Those are also the
smallest test sets, which is the next problem.

### The headline average was inflated by channels too small to measure

`AP(wt)` above weights each channel by its positive count instead of giving
each one vote. Every number drops by about 0.03.

```
kr1stw          12 positives in   6509 windows
zerkaa          12 positives in     72 windows
rumathra        18 positives in    138 windows
...
bratishkinoff  213 positives in  20253 windows
```

Eleven of seventeen channels have fewer than fifty positive windows, and
zerkaa contributes a seventeenth of the mean from twelve positives in
seventy-two windows. Its AP of 0.4449 is not a measurement of anything. The
ordering of the models survives the reweighting, so no conclusion here changes,
but **the real level is about 0.07 AP, not 0.10.**

This also retracts something I said earlier in this session. I described
kr1stw's AUC of 0.3048 as the model being "systematically inverted" on that
channel. It has twelve positive windows. That is noise, not inversion.

### Longer context does not help either

Every existing feature compares a 4- or 10-second window against a 30-second
one, so nothing knows where an instant sits in the channel's own distribution.
`src/context.mjs` adds 31 features that do: z-scores and percentile ranks
against trailing 2- and 10-minute windows, slopes, how long chat has been
elevated, and how long since it last spiked. All channel-relative, all causal,
all computed by a tracker the live path can use unchanged.

It is worth **+0.0019 AP, t = 0.37, 9 of 17 channels** for the linear model and
+0.0014 for the tree. Nothing.

So it is **not wired into the live detector.** `src/context.mjs` exists, is
tested, and is used by the analysis tools, but putting 31 columns of state into
the live scoring path for +0.002 AP would be cost with no return. It stays
available for the day a second signal makes temporal context worth having
again.

Worse, it costs precision@6: 0.1622 to 0.1444. Adding features improved the
whole ranking by a hair and made the top six worse, which is the metric the
product actually ships.

### And it is not transfer: letting the model see the channel buys nothing

The last chat-side hypothesis was that chat does say when a moment happens but
says it differently per channel, so a model fitted on seventeen other
streamers brings the wrong boundary. If so the fix would be adaptation, which
is very available -- the live detector already watches one channel for hours.

The test holds the test rows fixed and varies only what training is allowed.
Within-channel splitting is by alternating ten-minute blocks, not at random,
because rows are one per second from 30-second windows and a random split would
put the same moment on both sides.

```
base rate                       0.0161
trained on other channels       0.0957   (5.95x base)
plus this channel's own blocks  0.0973   (6.05x base)
this channel's own blocks only  0.0623   (3.87x base)

both minus others-only          +0.0016  t = 0.42  11/15 channels better
own-only minus others-only      -0.0334  t = -1.15  6/15 channels better
```

**Training on the very channel being scored is worth +0.0016 AP.** Not
transfer-limited. Per-channel adaptation is not the lever, and the third row
says why training on one channel alone fails: there are not enough moments on
any single channel to fit on.

### What this adds up to

Four independent levers, each measured on the same folds:

```
more data                  flat learning curve           +0.0008
model class (trees)        worse, paired t = -1.52       -0.0282
longer context             t = 0.37                      +0.0019
on-channel adaptation      t = 0.42                      +0.0016
```

A fifth measurement, below, points the same way from a different direction:
asked how *big* a moment will be rather than whether one is happening, the
same features give a negative R^2 and beat a constant on 9 of 19 channels.

None of them move it. Chat in a 30-second window carries about 3x chance worth
of information about whether a clip-worthy moment is happening, and the shipped
model already extracts nearly all of it. **This is information-limited, and the
limit is the signal rather than anything about how it is being modelled.**

That is a more useful result than another 0.01. It says to stop engineering
chat features, and it narrows what is left to two things:

1. **A second modality.** Audio loudness was already tested and is not it (see
   above). What is untried is what the streamer and the game actually did --
   a transcript of the seconds before the spike, or vision on the clip window.
   Chat says *that* the room reacted; it does not say what to.

2. **Accepting the precision and spending it well.** At 0.07-0.10 AP the
   ranking is real but thin, and the product answer to a thin ranking is a
   review queue, which already exists. Raising the fire budget trades precision
   for recall smoothly with no cliff, and a human says yes or no.

The one thing not worth doing again is a feature or a model. That question is
now answered with four measurements instead of a hunch.

---

## Predicting how big a moment will be: R^2 is negative

The detector answers a binary question, so R^2 and MAPE do not apply to it.
There is a continuous target here though, and it is the one a ranked review
queue should be sorted by: **how many people independently press the clip
button.** `npm run ml-regress` fits it with the same 76 features, the same
leave-one-channel-out folds, and a Poisson objective, which is the right loss
for a small count whose variance grows with its mean.

Two framings, because only the second has a well-posed R^2. 25.3% of windows
sit inside some press event's acceptance window; the rest have a target of
zero, which is where MAPE becomes undefined.

```
target / loss                  chans      R2    flatR2       MAE   flatMAE      RMSE
every window, poisson             20  -0.4550  -0.4274  0.6897  0.7331  1.0183
every window, squared             20  -0.6864  -0.4274  0.7099  0.7331  1.0362
given a moment, poisson           19  -2.1662  -3.0890  1.0499  1.1828  1.4322
given a moment, squared           19  -2.9893  -3.0890  1.1130  1.1828  1.5246

target / loss                   MAPE     sMAPE   poisDev  flatPoisDev   mean y
every window, poisson          0.599     1.701     1.530        1.523     0.49
given a moment, poisson        0.690     0.535     1.003        1.023     1.69
given a moment, squared        0.752     0.554     1.078        1.023     1.69
```

**Read the negative R^2 carefully.** It is computed against the held-out
channel's own mean, which the model does not know. The `flat` column is the
honest constant -- predict the training mean -- and it is negative too
(-3.0890), because channels differ in how many people clip an average moment.
So the model at -2.1662 does recover part of that channel-level offset. It is
still far worse than simply knowing that streamer's average.

Every metric agrees on the size of the win over a constant, and it is small:

```
MAE               1.0499 against 1.1828    11% better
Poisson deviance  1.003  against 1.023      2% better
beats the constant on 9 of 19 channels     a coin flip
MAPE              0.690                     typical error is 69% of the truth
```

On a target whose mean is 1.69 presses, a typical prediction is off by one
press. **The features do not carry magnitude.**

MAPE is reported because it was asked for, with the caveat that it is the
weakest of these numbers: on the every-window framing it silently drops three
quarters of the rows, since dividing by a zero target is undefined, which
turns it into "MAPE among moments that happened" -- a different and much
easier question. sMAPE and the Poisson deviance are defined at zero and are
the ones to judge by.

**This explains the earlier result rather than adding to it.** The
press-strength test found no relationship between how many people clipped a
moment and whether the detector caught it (+0.142 per channel against -0.010
pooled, neither significant). The reason is here: the feature vector contains
roughly no information about magnitude, so there is nothing for a relationship
to be made of. Two analyses, arrived at separately, agreeing.

It also closes off a product idea worth closing off. Ranking the review queue
by predicted press count would be better than ranking it by fire probability
only if the prediction were any good. It is not, so the queue should stay
ordered by the classifier's score.

## Waiting longer buys nothing, and "the moment has a tail" is backwards

The detector fires 8 seconds after a peak and never looks again, so every
feature it has describes chat *before* the moment. Every chat method in the
literature peak-picks over a finished video and gets hindsight for free; this
repo gave that up to be online. Overlap's own pipeline is chunked at 3–60
minutes, so there was room to wait 30 or 60 seconds and still be an order of
magnitude faster than the thing to beat.

The hypothesis was specific and it felt safe: a streamer asks a question, chat
answers, and the burst dies the instant the answer lands — while a real moment
keeps going. `sustainTail` was built to measure exactly that, as the tail
message rate over the peak message rate.

Same rows, same folds, same model, leave-one-channel-out over 20 channels at
6 fires/hour. Rows with no recorded chat behind the tail (122 of 118,244) were
dropped from every arm including the baseline, so the comparison is on one row
set.

| arm | features | precision | recall | wRecall |
| --- | --: | --- | --- | --: |
| baseline (shipped 15) | 15 | 0.132 [0.09, 0.18] | 0.419 [0.29, 0.54] | 0.414 |
| + 30s tail | 20 | 0.136 [0.09, 0.19] | 0.430 [0.30, 0.56] | 0.431 |
| + 60s tail | 20 | 0.131 [0.09, 0.18] | 0.418 [0.29, 0.54] | 0.414 |
| tail only | 5 | 0.150 [0.10, 0.20] | 0.449 [0.33, 0.57] | 0.473 |

Paired by channel, which is the comparison with any power in it:

```
+ 30s tail   precision  +0.004 [-0.003, 0.011]   3 up / 1 down of 20
+ 30s tail   recall     +0.012 [-0.003, 0.030]   3 up / 1 down of 20
+ 60s tail   precision  -0.001 [-0.007, 0.006]   1 up / 3 down of 20
tail only    precision  +0.018 [-0.013, 0.049]   7 up / 4 down of 20
```

Not one interval clears zero. **Waiting is worth nothing measurable**, and
waiting twice as long is slightly worse than waiting at all.

### The hypothesis was not just unhelpful, it was the wrong sign

Separation of each feature on its own, positives against negatives, 1,235
against 109,580:

| feature | AUC |
| --- | --: |
| `chatters_r10` (before the peak) | 0.664 |
| `messages_r10` (before the peak) | 0.648 |
| `chattersTail_r30` | 0.570 |
| `messagesTail_r30` | 0.566 |
| `crowdRepetitionTail_30` | 0.527 |
| **`sustainTail_r30`** | **0.461** |
| **`sustainTail_r60`** | **0.430** |

`sustainTail` is *below* 0.5, and further below at 60 seconds. Median sustain
after a clipped moment is 0.739; after a window nobody clipped it is 0.783.
Chat sustains **less** after a real moment, not more.

In hindsight that is obvious and it should have been predicted. A real moment
is a spike, and a spike decays by definition. What sustains is an ordinary
busy conversation — which is exactly the thing the detector most needs to
reject. "Does chat keep going" selects for conversation, not for moments.

### What the tail does carry is what the head already said

The two tail features that do point the right way, elevation in messages and
chatters, are weaker versions of their pre-peak twins: 0.566 and 0.570 against
0.648 and 0.664. And adding them to the shipped set moves nothing (+0.004),
while five tail features *alone* nearly match fifteen pre-peak ones. Both
facts say the same thing: chat before and chat after a burst are two views of
one event, and the model has already extracted what is in it.

**The useful number here is 0.664.** That is the best single feature in the
whole vector. Nothing available in chat text separates these classes well, and
after this experiment that is not a suspicion about the model, it is a
measurement of the data. Features that re-read chat are rearranging the same
weak signal; the only moves left with real headroom bring in information chat
does not contain — what was said, and what the stream sounded and looked like.

The code stays (`tailColumns`, `tailFeatures`, `tools/tail-features.mjs`,
`tools/tail-experiment.mjs`) because the negative result is worth being able
to re-run, and because the tail machinery is reusable if a feature with the
right sign ever turns up. Nothing in the shipped path reads it: `buildRow`
produces no tail unless asked, and `rateAndConvergence` is unchanged at 15
features. `settleMs` stays at 8000, which is now a measured choice rather than
an assumed one.

## The detector got 4.59x faster, and 100x is arithmetically out of reach

Timed before anything changed, on ohnepixel's busiest 20,000 seconds of
recorded chat — 122,557 messages, 19,385 scorable rows at one-second steps,
which is the step the dataset builder uses and the rate `watch.mjs` scores at
live. Median of five runs, first discarded.

| | per row | rows/sec | total |
| --- | --: | --: | --: |
| before | 469.5 us | 2,130 | 9,101 ms |
| after | 102.4 us | 9,769 | 1,984 ms |
| | **4.59x** | | |

Corroborated on a different workload and a different code path:
`tools/tail-features.mjs` over all 118,244 rows and 24 channels went from
64.05s to 14.06s of user time, **4.56x**.

### Nothing changed except the speed

Three separate guards, in increasing order of strength:

- the 437 tests pass, **unmodified**;
- `tools/bench-detector.mjs` digests every row and every score it produces,
  and the digest is `9dd814fb859bf1f4` before and after;
- the rebuilt dataset — 118,244 rows, 72 features each — is **byte-identical**
  to the one the old code wrote, `e1736fb7…38bf253` both times.

The last one is the one worth trusting. Unit tests check the cases somebody
thought of; a byte-for-byte match over 118,244 real windows checks the ones
nobody did.

### What was actually wrong

Normalising and tokenising a message was the whole cost, and none of it
depends on which window is being measured. A message was being lowercased and
split once per scale, again inside `isReactionish`, again for the clip-request
scan — and it sits inside the 30-second window for thirty consecutive rows.
On the order of two hundred tokenisations of the same string.

Now each message is described once and the result kept on it under a symbol
key. Then: windows passed as indices rather than copied arrays, distinct
tokens as an array rather than a Set so no iterator is allocated per message
per window, `for..in` instead of `Object.entries`, and rounding
short-circuited on integers, which a third of every row is.

### Why 100x cannot happen

100x means 4.7 us per row. Timing the four parts separately:

| part | per row | reads chat? |
| --- | --: | --- |
| the three windows | 74.7 us | yes |
| row assembly (54 roundings + property writes) | 12.8 us | no |
| `modelFeatures` (45 derived) | 5.2 us | no |
| scaling + logistic regression | 5.7 us | no |

**If window computation became instantaneous, a row would still cost 23.7 us.**
That is a hard ceiling of 19.8x on the original, and it is four times the 100x
budget. Writing the 54 numbers out costs 12.8 us on its own — nearly three
times the entire budget — before a single message is read.

So 100x is not a hard optimisation, it is a different output contract. It
would need the row to stop being a JS object of named, 4-decimal-rounded
numbers, which means a new dataset format, retraining every model, and giving
up the benchmark-equals-live guarantee that `src/score.mjs` exists to hold.
The speed is not worth any of those.

### Why it stopped at 4.59x rather than pushing toward 19.8x

The remaining 74.7 us is hash-set work for the distinct counts —
`crowdRepetition`, `crowdDiversity`, `topTokenShare` and their message-level
twins all need "how many distinct X in this window". At 284–386 ns per
message visit it is already close to what a few Map and Set operations cost.

Removing it means maintaining the windows incrementally, which is a real
change in kind: stateful instead of pure, correct only while `t` advances
monotonically, and carrying a running float sum for `selfRepetition` whose
accumulation order would differ from a fresh sum — which is exactly the
byte-identity that just proved this change safe. And the payoff is smaller
than it looks: the 4-second window holds 24 messages and 12 of them change
each second, so incremental buys 2x there, not 20x.

Measured against what it would be worth: live, the detector scores one row
per second per channel. 102 us a second is **0.01% of one core**. Nothing is
waiting on it. The only beneficiary is the offline rebuild, which went from a
minute to fourteen seconds and is no longer the slow part of anything.

One further exact win was found and deliberately not taken: memoising the
rounding is provably identical (same input, same output — zero disagreements
over 1,078,434 values) and saves 3.2 us per row, 3%. It needs a cache that
grows with the number of distinct values, inside a process meant to run for
days. Three percent is not worth a growing map.

## How much better can the detector get? 1.3x by modelling, and that is measured

"100x better" is arithmetically impossible and it is worth saying why before
anything else: precision is a fraction. The detector sits at 0.141, so 100x
would be 14.1, and the most that could ever be claimed is **7.10x** — the
distance to a precision of 1.000, by a scorer that is never wrong.

That is the loose bound. Two tighter ones are measurable, and both were
measured, at two operating points, with `tools/headroom.mjs`.

**BUDGET** — a scorer that already knows every answer, allowed the same number
of fires. It takes the real moments first; once they run out, every remaining
fire is necessarily wrong. Nothing about features or models beats this.

**ORACLE** — the shipped 15 features, fitted on the very channel they are then
scored on, no holdout at all. Pure cheating, and therefore an upper bound on
what these features can express about this target.

At 6 fires/hour, 20 channels, leave-one-channel-out for the honest arm:

| bound | precision | recall |
| --- | --- | --- |
| honest (what the product gets) | 0.141 [0.10, 0.19] | 0.432 [0.30, 0.55] |
| oracle (fitted on its own channel) | 0.182 [0.13, 0.25] | 0.530 [0.39, 0.67] |
| budget (perfect scorer, same fires) | 0.410 [0.28, 0.56] | 0.998 [0.99, 1.00] |

At 2 fires/hour, where precision is easier and recall is harder:

| bound | precision | recall |
| --- | --- | --- |
| honest | 0.180 [0.12, 0.24] | 0.189 [0.12, 0.27] |
| oracle | 0.251 [0.18, 0.32] | 0.260 [0.16, 0.36] |
| budget | 0.711 [0.57, 0.85] | 0.787 [0.66, 0.90] |

### The number that matters is 1.3x

Letting the model cheat completely — fit it on the channel it is about to be
scored on — buys **1.29x precision at 6 fires/hour and 1.40x at 2**. The
multiplier barely moves across operating points, which is what makes it worth
trusting.

That is the whole of what better modelling can reach. Not better transfer,
not more folds, not a different model class: *total* cheating. Everything
beyond it is unreachable with these inputs, and the gap is large — the oracle
reaches 44% of the budget ceiling at 6 fires/hour and 35% at 2.

So the ceiling decomposes cleanly:

```
  1.00x   today
  1.3x    perfect fitting of chat volume and agreement   <- modelling
  2.9x    a scorer that cannot be wrong                  <- needs new signal
  7.1x    precision 1.000, unreachable at this fire rate <- arithmetic only
```

### The 1.3x is ranking, not calibration, and that says what to build

`evaluate` scores by precision@K where K is `perHour x hours`: it takes the
top K peaks of each channel and nothing else. There is no threshold in it.
The per-channel threshold is therefore already optimal by construction in
every row of those tables, which means the oracle's advantage is **not**
calibration — the live detector's self-calibration already has that part.

What the oracle has is per-channel *weights*. The ranking inside a channel is
better when the weights were fitted on that channel. That is a buildable
thing rather than a curiosity: the clip button provides a per-channel label
stream for free, so a channel the system has watched for a while could carry
its own fitted weights instead of the pooled ones. On this evidence that is
worth about 1.3x, and it is the only modelling work left that is worth
anything at all.

### 65% of the target is one person saving a link

719 of 1,104 clustered press events are a single press. The benchmark's
`MIN_PRESSES` already exists for this and defaults to 0, so two thirds of
what the detector is scored against — and trained on — is a lone viewer
bookmarking a URL, often with a view count in single figures.

That is not a detector problem and no model fixes it. It does mean the
measured numbers above understate what the thing is worth for the actual
product question, and that raising the bar is a change to the target rather
than an improvement to the detector. Worth doing, worth not confusing with
one.

### Why this closes the modelling direction

Taken with what was already measured: ten times the training data is worth
+0.0008 AP, a gradient-boosted tree is *worse* than the linear model, 31
features of temporal context are worth +0.0019 AP, and the best single
feature in the whole vector separates positives from negatives at AUC 0.664.
Now: perfect per-channel fitting is worth 1.3x, and a perfect scorer is worth
2.9x.

Five independent measurements, all saying the same thing. The detector is not
underfitted, under-trained, or badly modelled. It is reading a weak signal
nearly as well as that signal can be read. **The remaining 2.2x between the
oracle and the budget is not in chat, and cannot be got out of chat.**

## Video: scene score at one frame per five seconds is worth exactly nothing

The frame fleet has been writing a 640x360 JPEG every 5 seconds for days, and
`src/veto.mjs` already computes scene score — how different a frame is from
the one before it. The veto uses it as a yes/no on a finished clip. Read over
time it is a feature, and the first one in this repo that is not chat.

`tools/video-features.mjs` scores every frame of every channel-day with one
ffmpeg pass and gives each row four columns over the same 30 seconds the chat
features read: the mean and max scene score, the change against the channel's
own ten-minute baseline, and the ratio to it.

115,076 rows got video, **3,246 of them positive** — more than twice the
positive count of the entire chat-only benchmark. 15 channels, same folds,
same row set for every arm.

| arm | features | AP | AUC | precision@6 | recall |
| --- | --: | --: | --: | --: | --: |
| chat only (shipped 15) | 15 | 0.0390 | 0.6248 | 0.0481 | 0.3269 |
| chat + video | 19 | 0.0390 | 0.6183 | 0.0484 | 0.3272 |
| video only | 4 | 0.0208 | **0.5006** | 0.0380 | 0.2995 |

**Video alone scores AUC 0.5006.** That is a coin. Not weak, not marginal:
the four features carry no information whatsoever about whether a moment gets
clipped. Added to chat they move AP by -0.0000 and make AUC significantly
*worse* (-0.0065, 1 channel up and 9 down).

The distributions say the same thing without a model:

```
                p10      median     p90
positives     0.0086     0.0782   0.1777     n = 3,246
negatives     0.0085     0.0724   0.1910     n = 111,830
```

Identical to three decimal places at both tails.

### The honest caveat, which is also the next experiment

This measures scene score **at 5-second spacing**, not motion. A 30-second
window holds 6 frames, each 5 seconds from the last, and at that distance a
live stream has usually changed completely whether or not anything happened.
The feature is closer to "how different are two unrelated screenshots" than
to "is the picture moving".

So the finding is narrow and should be stated narrowly: *the frame fleet's
output, at its current sampling rate, is not a detection signal*. It was
built to label training frames, not to measure motion, and it does that job.
Whether video at 1–5 frames per second carries anything is untested, and it
is a different and more expensive question — it needs the video itself, not
a sampled still every five seconds.

What this does settle is that the cheapest possible second modality, the one
already sitting on disk needing no download, is not the way in.

## Audio: a coin, once the channels are deep enough to tell

The first labelled rows in this project's history that carry something other
than chat. 18 Audio_Only VODs downloaded while they still existed, measured
with `src/audio.mjs` — the same code `watch.mjs` runs live — one ffmpeg pass
per VOD, 30 seconds before each instant against a ten-minute baseline, which
is what the chat features read too.

172,610 rows given audio, **4,983 of them positive**: 44% of every labelled
moment in the dataset now carries sound.

| arm | features | AP | AUC | precision@6 | recall |
| --- | --: | --: | --: | --: | --: |
| chat only (shipped 15) | 15 | 0.0185 | 0.6151 | 0.0796 | 0.4092 |
| chat + audio | 19 | 0.0169 | 0.6062 | 0.0766 | 0.2891 |
| audio only | 4 | 0.0108 | **0.5020** | 0.0502 | 0.1705 |

**Audio alone scores AUC 0.5020.** Video alone scored 0.5006. Both of the
cheap modalities, measured on enough data to tell, are coins.

Paired by channel, every difference is now negative:

```
chat + audio   AP         -0.0016 [-0.0046, 0.0003]
chat + audio   AUC        -0.0090 [-0.0202, 0.0014]
chat + audio   precision  -0.0031 [-0.0207, 0.0103]
chat + audio   recall     -0.1201 [-0.3467, 0.0263]
```

### The number that moved, and why it was never real

This result was measured three times, at three channel counts, and the
precision@6 difference went:

| channels | positive windows | precision@6 change |
| --: | --: | --: |
| 4 | 920 | +0.0147 |
| 8 | 1,076 | +0.0196 |
| 11 | 1,439 | **-0.0031** |

Adding channels made the apparent gain *bigger* before it vanished. That is
the signature of a measurement artefact, and the per-channel table shows
exactly where it lived:

| channel | events | chat P@6 | + audio |
| --- | --: | --: | --: |
| sasavot | 102 | 0.0756 | 0.0769 |
| ohnepixel | 93 | 0.1392 | 0.1456 |
| bratishkinoff | 64 | 0.0625 | 0.0625 |
| elajjaz | 17 | 0.1875 | 0.2083 |
| frametamer666 | 13 | 0.1200 | 0.1200 |
| rumathra | 10 | 0.0968 | 0.1290 |
| thetremba | 7 | 0.0000 | 0.0000 |
| kr1stw | 6 | 0.1000 | 0.1000 |
| mobilmobil | 2 | 0.0000 | 0.0000 |
| nickmercs | 2 | 0.0175 | 0.0000 |
| cohhcarnage | 1 | 0.0769 | 0.0000 |

**On the only three channels deep enough to measure, audio is worth +0.0013,
+0.0064 and exactly 0.0000.** Everything that looked like a gain at four and
eight channels was one or two extra hits on channels holding ten events,
where a single press moves precision@6 by a tenth.

An earlier single-channel read had `audio_loudShare` separating positives at
AUC 0.5651 against `chatters_r10`'s 0.5470 — the first thing in this repo to
beat the heaviest chat feature at anything. That was sasavot alone, and it
did not survive either.

### The methodological lesson, which is worth more than the result

**Precision@K on a channel with fewer than ~25 events is not a measurement.**
Averaging more such channels does not fix it; it manufactures an effect, and
a paired bootstrap over 8 points cannot tell the difference. The instinct to
answer "is this real?" by adding channels was wrong, and it cost two full
download-and-measure cycles to find out.

What worked was deepening: more hours on the channels that already had
events. sasavot went 66 -> 102 events and bratishkinoff 22 -> 64, and the
effect died where it was finally observable.

Any future modality test should report per-channel event counts next to the
aggregate, and weight or exclude channels under 25 events rather than letting
them vote equally.

### Where this leaves the detector

Chat is the only signal this project has, and `docs/FINDINGS.md` already
records that it is read nearly as well as it can be read: 10x the data is
worth +0.0008 AP, a tree is worse than the linear model, 31 context features
are worth +0.0019, a 30-second hindsight tail is worth nothing, and perfect
per-channel fitting is worth 1.3x.

Two modalities are now measured and both are coins. That closes the cheap
options. What is left is genuinely more expensive and should be costed before
it is started:

- **Video at 1-5 fps instead of one still per 5 seconds.** The frames on disk
  were built to label training data, not to measure motion, and at 5-second
  spacing scene score is noise. This needs the video itself.
- **What is being said, not how loud it is.** Transcription of the streamer
  over the labelled window. The VOD audio for 4,983 positives is already
  downloaded, so this is the cheapest untested idea left.
- **Audio features that are not loudness.** `src/audio.mjs` measures level,
  onset and dead air. Pitch, laughter and speech rate are different
  questions, and none of them was tested here.

## Memory over the window sequence: a null on what ships, a hint in the bulk ranking

Every model here scores one 1-second window on its own. The one result the
literature isolates cleanly is architectural: holding features fixed and
replacing an MLP with a GRU gained 8.2 mAP. This tests the cheap analogue of
that — past context added to the same features, measured on what the product
actually ships on.

Three arms, leave-one-channel-out, re-fit per fold, on the 664,723-row
dataset (`tools/sequence-experiment.mjs`):

- **base** — the shipped `rateAndConvergence` features.
- **scoreHistory** — a two-stage stacker. Stage 2 reads stage 1's own score
  trajectory: the score at t-1s through t-60s, the current score minus its
  mean over the last 30s, rolling maxima, and the time since the score last
  passed the channel's running 90th percentile.
- **featureHistory** — the base features plus lagged copies of `w4_msgRate`,
  `w4_chatters`, `w4_topTokenShare` and `w4_crowdRepetition` at t-30s, t-60s
  and t-120s.

On the 8 channels deep enough to measure (739 scored events):

| arm | P@6/h | weighted recall | AP | AUC |
|---|--:|--:|--:|--:|
| base | 0.0431 | 0.643 | 0.0312 | 0.658 |
| scoreHistory | 0.0402 | 0.622 | 0.0296 | 0.662 |
| featureHistory | 0.0430 | 0.649 | 0.0308 | 0.650 |

Every one of the eight paired bootstrap intervals spans zero. The point
estimates for scoreHistory are slightly negative. Hit counts move by about ten
out of roughly 1,700-2,000 picks per channel, in both directions.

**The one effect that survives is AUC, and only away from the top.**
scoreHistory gains +0.026 AUC [+0.006, +0.045] over all 22 channels and +0.029
[+0.006, +0.053] over the 19 with enough raw events — but it does not appear on
the 8 solid channels, and it does not carry into precision@6, weighted recall
or AP. Memory improves the bulk ranking and not the top of it, which is the
only part that ships. With roughly 24 intervals per channel set and no
multiple-comparison correction, one flag at 95% is close to what chance alone
would produce.

The likely reason the top does not move: `peakPick` already applies a 45-second
refractory. Smoothing a score over the preceding minute mostly re-ranks
neighbouring seconds of the same burst, and the refractory has already
collapsed those into a single pick. That is a hypothesis — the ablation without
the refractory was not run.

**The caveat that could overturn this.** History is matched by timestamp, and
a fifth of the dataset has no match to reach back to: the t-120s lag is missing
for 24.7% of rows, t-60s for 22.1%, t-30s for 19.5%. Those are the sparse and
gappy stretches of the file. A rerun restricted to contiguous 1-second runs is
a different experiment and was not done.

This is a null about *logistic-regression* memory. It says the information is
not linearly recoverable from a score trajectory; it does not say a recurrent
model would find nothing, which is what the literature actually reported.

### What the channel census changed about how this was read

`tools/channel-events.mjs` reports what each channel can support. The bar that
matters is not clip events but *scored* events, after `qualifyEvents` applies
the per-hour quota: 19 of 24 channels clear 25 raw events, but only 8 clear 25
scored ones, and those 8 carry 84% of all scored events. The extreme AP swings
in this experiment all landed on thin channels — singsing (7 scored events),
zerkaa (6, from 72 rows), squeezie (5) — exactly the pattern that produced the
phantom audio gain. Reading the headline off the 8 is why this is reported as a
null rather than a win.
