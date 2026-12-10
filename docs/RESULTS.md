# Predicting clip-worthy moments from Twitch chat alone

Five days of work on one question: **can chat alone tell you when something
clip-worthy just happened, without looking at the video?**

Short answer: yes, measurably, but weakly — and the useful part is knowing
exactly how weakly and why.

Everything here is reproducible from this repository. `npm run evaluate`
regenerates every number.

---

## Setup

| | |
|---|---|
| Chat recorded | 25 channels, continuous, ~282 stream-hours |
| Scored windows | 118,244 |
| Channels evaluated | 20 (those with enough labelled moments) |
| Labels | the Twitch clip button — `vod_offset` from `GET /helix/clips` |
| Validation | leave-one-channel-out; a channel is never scored by a model fitted on it |
| Intervals | bootstrap over channels, 95% |
| Dependencies | none; Node 22 built-ins only |

**Why record forward rather than mine history.** Twitch removed the public
VOD-comments endpoint, so chat for an already-aired stream is unrecoverable.
Labels can arrive late; features cannot. Every hour of data here had to be
captured live as it happened.

**Why the clip button.** It is a free, timestamped, human judgement of "this
is worth keeping", made by the audience in real time, on footage nobody was
paid to review. Press counts also give a natural weight: a moment twenty
people clipped is a stronger example than one person's.

---

## Results

Two labellings, because they answer different questions and reporting only
one would be a choice about which story to tell.

```
                    find the TOP 6/hour          find ANY clipped moment
scorer             precision      95% CI       precision      95% CI
-------------------------------------------------------------------------
random                 0.076  [0.06, 0.10]         0.240  [0.20, 0.29]
constant               0.094  [0.06, 0.14]         0.214  [0.16, 0.28]
velocity               0.118  [0.08, 0.17]         0.305  [0.23, 0.39]
chatterVelocity        0.124  [0.08, 0.17]         0.325  [0.25, 0.41]
convergenceOnly        0.090  [0.06, 0.12]         0.271  [0.21, 0.34]
LIGHTOR (prior work)   0.101  [0.07, 0.14]         0.252  [0.19, 0.32]
hand-written rule      0.130  [0.09, 0.19]         0.353  [0.28, 0.43]
logreg, words only     0.111  [0.08, 0.15]         0.305  [0.23, 0.38]
logreg, rates          0.134  [0.09, 0.18]         0.343  [0.26, 0.43]
logreg, rates+shape    0.141  [0.10, 0.19]         0.347  [0.27, 0.42]
online detector        0.165  [0.11, 0.23]         0.381  [0.29, 0.47]
-------------------------------------------------------------------------
chance                 0.041                       0.251
```

**Read it as:** roughly **2.2× chance** at finding the best six moments of an
hour, **1.6× chance** at finding any moment somebody clipped. Both are real.
The first is the harder and more useful question — nobody wants every moment
anyone ever clipped — and it is far more discriminating, since the second
leaves only 0.75 of headroom above a 0.25 floor.

**Two baselines exist to make the headline honest.** `random` is a measured
floor, not an assumed one. `constant` scores every window identically, so
peak-picking falls back to time order and it fires earliest-first — it catches
any scorer that wins by firing early rather than by being right. Beating both
is the bar.

**The model does not clearly beat the hand-written rule.** 0.141 against
0.130, intervals almost entirely overlapping, in both labellings. Stated
plainly because it is true: the machine learning has not yet earned its place
over a good heuristic.

---

## What the signal actually is

Not vocabulary. Matching chat against KEKW / LOL / POG is the obvious
implementation and it is measurably worse — `logreg, words only` scores 0.111
against 0.134 for ignoring words entirely.

What works is **convergence**: many people typing the same short thing at the
same instant, regardless of what it is.

| window | repetition | lexicon match | truth |
|---|---:|---:|---|
| 86 people typing `heist` | **0.877** | 0.008 | real moment |
| `NOOO / SAJ / SAJ` | **0.521** | 0.125 | real moment |
| `@M0hamdQ LOL / ciao bello / mhm` | 0.250 | **0.500** | conversation |

A lexicon only catches reactions whose words you anticipated, and above it
ranked pure conversation over the best moment in the run. Convergence has
three properties that matter commercially:

- **No per-game tuning.** GTA 6 slang, Valorant slang, whatever ships next.
- **Language independent.** Works unchanged on Spanish and Russian chat.
- **Not spoofable by one actor.** It counts unique chatters converging, so a
  spammer or a bot farm moves nothing.

---

## Running live

Offline peak-picking sorts the whole hour and takes the best windows. That is
a fair way to measure a scorer and an impossible way to run one — it needs the
end of the hour to rank the beginning. The live detector is separate code:
cross a threshold to arm, track the maximum for up to 8s, commit at the peak,
then suppress for 45s.

```
compute per channel-second    0.221 ms    (busiest channel, 158 msg/min)
channels per core             ~4,500
decision latency, replay      p50 3.0s   p90 8.0s   max 8.0s
decision latency, live        mean 4.0s  max 8.1s   (16 cuts, 2 channels, 90 min)
```

The settle window bounds this only while the clock keeps ticking, and it once
did not: cutting a clip shelled out synchronously and froze the event loop, so
the detector's one-second tick stopped and a moment committed 29.8s after its
peak. Fixed, with a test. The live row above is the measurement that confirms
it — 16 clips cut on a running system, 15 of them from the expected 8-9 buffer
segments.

**The bound is 8s plus one tick, not 8s.** The settle window expires at 8.0s
but the decision is taken on the next one-second tick, so 8.1s is the
structure rather than a violation. The earlier replay figures could not show
this, because in replay no clip is ever cut.
Clips are cut retroactively from a rolling buffer, so waiting for the peak
costs nothing but the wait.

**This is the number with commercial weight.** Chat-only detection is cheap
enough to run on every live channel simultaneously. Nothing that decodes video
is.

**Live, you cannot seek backwards.** By the time chat has spiked and been
measured the moment is 20–30s in the past and has left the live HLS playlist.
The stream must be continuously recorded into a ring of short segments and the
moment cut out of that ring afterwards. This is the structural reason "clip
from the VOD later" and "clip it live" are different products.

**Chat reacts 3–5s after the event** — encode, network, human reaction time.
Clip from the chat peak and you land on the laughter and miss the joke.

---

**Raids are muted, not measured.** A raid sends hundreds of new viewers who paste
one message in unison, which is perfect convergence with no moment behind it.
The chat client now reads Twitch's raid notice and the live detector goes
deaf for 90s, on both the model and the heuristic detector. That window is a
guess. The recorder now logs raid notices, so the unison-paste duration can be
measured once a few raids have been captured; until then the effect on
precision is unmeasured.

---

## Held-out live run

80 minutes on a 49,000-viewer channel the model had never seen, both detectors
on one shared chat connection, scored afterwards against the clip button.

```
                fires   hit   precision   real moments caught
model               5     2       0.400         2 of 28
hand-written        9     4       0.444         4 of 28
```

Both detectors independently found the same moments within **0.1–2.0 seconds**
of each other. A second process on its own chat connection found one of them
1.9s from the first, which is the measurement noise floor for this kind of
comparison.

**Recall is the real weakness.** 28 moments happened; the better detector
caught 4. Among those missed was the most-viewed clip of the hour (16
independent presses, 122 views). The system is tuned far too conservatively,
and that is a dial, not a wall.

---

## What I got wrong

Four errors found and corrected during the work. They are listed because the
corrections are the part I would most want checked.

**1. The chance rate was computed against wall-clock hours** rather than
windows that could actually be picked. It read 2.5% while a scorer that knows
nothing scored 7.3%. Corrected to share of pickable windows, then
cross-validated against a measured random scorer.

**2. The labels were front-loaded.** Qualifying a moment on an absolute press
count meant the bar tracked audience size, not moment quality, and a
clock-only scorer beat chance 2×. Fixed by defining moments relatively — top N
per block of equal pickable time.

**3. A precision ceiling I derived was an artifact of my own label cap.** I
argued a perfect detector could not exceed 0.416 because it fires more often
than moments occur. The event count I used was capped at 6/hour by the
labelling. Uncapped the rate is 9.40/hour against 2.28 capped. The detector
*under*-fires. The ceiling never bound, and everything inferred from it was
withdrawn.

**4. Two headline numbers were artifacts of the test harness**, not the
system. Maximum decision latency of 18.8s came from replaying message-by-message,
where a quiet stretch has no arrival to close out a pending decision; driven on
a clock as it actually runs, it is bounded at 8.0s. Capacity of ~1,100 channels
per core divided one second by the cost of the most expensive kind of tick;
measured across all ticks it is ~4,500.

---

## Known limitations

- **Recall is low.** ~25% of clipped moments in the benchmark, worse live.
- **It cannot read.** The shipped features are volume and shape only, so chat
  arguing (`YES / No / Wait`) is indistinguishable from chat laughing. Word
  features were tested and made things worse against this label set.
- **It cannot know whether the moment was visible.** Chat may be reacting to
  something said rather than shown. Nothing in the signal distinguishes these.
- **20 channels, ~282 hours, one game.** Mostly GTA VI. Generalisation across
  genres is untested.
- **The clip button is a proxy.** It measures "a viewer thought this was worth
  keeping", not "this clip will perform". Those can differ.
- **Twitch's clips API is unreliable for counting.** It sorts by view count and
  its time-window filtering is inconsistent between calls. Press rates quoted
  from it are approximate.

---

## Reproducing

```bash
npm test                 # 266 tests
npm run build-dataset    # chat + labels -> feature rows
npm run evaluate         # the table above
npm run train            # fit and calibrate the live detector
npm run measure-latency  # the timing numbers
npm run ceiling          # fire budget against real moment supply
npm run supply <chans>   # moments/hour each channel actually supplies
npm run calibrator-modes # what the live calibrator should hold steady
npm run recall-by-strength # does recall fall on moments more people clipped
npm run ml-diagnose      # learning curve + feature ablations, on average precision
npm run ml-compare       # linear vs tree, crossed with feature sets
npm run ml-transfer      # information-limited or transfer-limited
npm run ml-regress       # predict how many people will press clip (R2, MAE, MAPE)
npm run check-fires <export> # score a live run against the clip button
```

Two capture processes run continuously and are the only things here that
cannot be re-run later:

```bash
npm run record-all       # chat for every channel in channels.json
npm run record-video     # one 360p frame every 5s, for the vision measurement
```

`record-video` exists because the second modality is the only measured way
past the chat ceiling, and labelled video is perishable: Twitch deletes past
broadcasts after 7 days, 14 for affiliates and partners, and 121 of the 125
VODs this dataset references are from November. Chat was recoverable because
something was running; video is only available while the stream is live.

One caveat before those frames are training data: a filename is when the frame
was written, not when it was broadcast, and a live HLS reader sits several
segments behind the edge. That offset has to be measured the way
`reactionLagMs` was, because matching frames to chat as if the clocks agreed
would misalign every row in the same direction.

**What the first 35 hours of capture measured, 2026-12-06.** 31 channel-hours
of video against a design capacity of 280 — 11%. Two causes, both found by
checking the log against ground truth rather than reading it.

Nine of twenty-five channels were never attempted once: positions 17 to 25 of
`channels.json`, three of them live at the time. A flat five-minute cooldown
meant the dark head of the list was re-probed on every poll and consumed the
whole slot budget, so the tail never got a turn.

Backing the cooldown off was the obvious fix and it was not enough. Fifteen
minutes of running measured it: 13 of 25 asked, positions 17-25 still
untouched. Doubling only shrinks the dark head's share asymptotically, because
the poll interval and the first backoff are the same number, so every time its
cooldown expires it takes the whole poll again. Asking in order of who has
waited longest bounds it instead -- every channel within `ceil(n / budget)`
polls. Ten minutes after that shipped: 19 of 25 asked, and `singsing` and
`dmitry_bale`, which had never been asked once in 35 hours, were sampling.

And yt-dlp's offline verdict turned out not to be evidence. It reports a
throttled or timed-out metadata request in the same sentence as a channel that
is genuinely not streaming, so `looksOffline` was right about the words and
wrong about the fact: five of the six live channels the fleet had just filed as
offline resolved when asked again directly. The chat recorder already knows,
and writes it to disk, so `chatLiveness` reads the current and previous hour's
file and the fleet believes that over yt-dlp. A channel whose chat is flowing
is contested rather than offline — a minute's retry, and its own line in the
log. This is the offline-versus-fault split from `looksOffline` extended to the
case where the resolver itself is the unreliable witness.

**What that oracle got wrong, measured the same evening.** Asking whether the
recorder had written in the last three minutes is not the same question as
asking whether the stream is up. A Twitch chat room stays open after the
broadcast ends and an active community keeps talking in it, so a channel at one
message every forty seconds read as live. Four dark channels — `singsing`,
`elajjaz`, `ohnepixel`, `cohhcarnage`, each confirmed dark by a direct
`yt-dlp -g` — sat in a one-minute retry loop, 55 wasted probes against the API
whose throttling started all this.

The real data separates by two orders of magnitude, so a rate settles it where
an mtime cannot:

| channel | msgs/min | streaming |
| --- | --- | --- |
| `bratishkinoff` | 187.0 | yes |
| `singsing` | 1.4 | no |
| `elajjaz` | 0.6 | no |
| `ohnepixel` | 0.4 | no |
| `cohhcarnage` | 0.2 | no |
| 20 others | 0.0 | no |

So the oracle counts messages in a five-minute window and wants 10 a minute,
reading the tail of the file rather than its mtime. The threshold is the kind of
number that is wrong somewhere, though, so the fleet no longer depends on it
being right: three consecutive disagreements with yt-dlp and the channel stops
being believed and backs off like any other quiet one. Chat falling quiet clears
the count, so a stream genuinely returning is not punished for the argument.
Against the live data the new oracle calls exactly one channel live, and it is
the one with frames.

One thing the fix changed that is worth writing down because it was not the
plan: the contested cooldown barely matters. A channel just probed is the most
recently probed, so the fairness ordering sends it to the back of the queue and
its next turn depends on how many other channels are eligible, not on its own
one-minute wait. Measured over nine minutes at 25 channels, `bratishkinoff` got
one contested probe, not nine. So the 55 wasted probes were never a tight loop,
they were a slow bleed -- and the cap engages over tens of minutes rather than
three. The log line no longer promises a retry time, having guessed wrong twice.

That 1-of-8-slots reading is also the correct one, which is worth saying because
the 5 of 8 recorded above is not a steady state — it was peak hours. At 23:15
UTC on a Sunday, with a channel list this EU- and RU-heavy, 24 dark channels is
just night.

The remaining loss is not software. The laptop was asleep for 18.7 of those
34.8 hours, in 77 gaps, the longest 93 minutes. Each wake makes every sampler
look stalled — identical gap sizes across independent ffmpeg processes is the
signature — and the watchdog correctly kills and relaunches them all, because
those HLS readers are dead anyway. No code change recovers that time.

The fire rate each channel is calibrated to is measured, not typed in. Over
eight recent broadcasts hasanabi supplies 9.0 moments in a median active hour
and ludwig 9.5, against the 6/hour both used to be given — so the old target
capped recall near 0.63 on either channel before the model was consulted. See
FINDINGS for why the denominator has to be active hours and what it says
instead if you use raw VOD duration.

**The model is at the ceiling of what chat alone says.** Four levers were
measured on the same held-out-by-channel folds: ten times the training data
(+0.0008 average precision), a gradient-boosted tree instead of logistic
regression (-0.0282, paired t = -1.52), 31 new features giving the model two-
and ten-minute context instead of thirty seconds (+0.0019, t = 0.37), and
letting the model train on the very channel it is scoring (+0.0016, t = 0.42).
None of them move it. Six columns of message volume score 0.0963 AP against
0.1044 for all forty-five features, so counting messages is most of the
detector. See FINDINGS for the full tables and for why the channel-averaged
numbers are about 0.03 too high.

**A live precision number is not final when you first measure it.** The two
90-minute runs scored 0.188 three days before they scored 0.500, off the same
sixteen fires and the same code — clips get made and VODs get published after
the fact, so presses that could not be placed on a timeline become placeable.
Re-run `check-fires` before quoting a live figure, and attach the date to it.

`exports/benchmark-*.json` contains the held-out windows as timestamps,
features and labels with **no chat text**, so the result can be checked
without redistributing anyone's messages.

---

## Live detection, scored against the clip button

Everything above is offline, against a held-out labelling. This is the live
system: 20 recorded runs of `watch.mjs`, each scored with
`tools/check-fires.mjs`, which asks Twitch which moments somebody actually
pressed clip on and counts a fire as a hit when a press lands within 15s of
its peak.

Nine runs had any clip-button activity at all. The other eleven are not
failures and not successes — nobody clipped anything during them, so there was
nothing to find and nothing to miss.

```
precision  0.342   95% CI [0.21, 0.50]      13 hits / 38 fires
recall     0.103   95% CI [0.06, 0.17]      13 hits / 126 real moments
```

| channel        | fired | hit | real moments | precision | recall |
| -------------- | ----: | --: | -----------: | --------: | -----: |
| ludwig         |     8 |   7 |           34 |      0.88 |   0.21 |
| cohhcarnage a  |     3 |   2 |           10 |      0.67 |   0.20 |
| ohnepixel      |     8 |   3 |           28 |      0.38 |   0.11 |
| sasavot        |     7 |   1 |           19 |      0.14 |   0.05 |
| hasanabi       |     8 |   0 |            4 |      0.00 |   0.00 |
| cohhcarnage b  |     2 |   0 |           12 |      0.00 |   0.00 |
| kr1stw         |     2 |   0 |            2 |      0.00 |   0.00 |
| bratishkinoff  |     0 |   0 |           16 |         — |   0.00 |

**Precision is about double the offline 0.165, and that is not an
improvement** — it is an easier question. Offline asks for the top 6 of an
hour; this asks whether anyone pressed clip near the fire.

**Recall is capped by the fire budget, not by discrimination.** On ludwig the
detector hit 7 of 8 fires into an hour holding 34 clipped moments. At 4–8
fires an hour, recall cannot exceed ~0.24 there however good the model gets.
Raising recall means firing more and accepting the precision cost, or
watching better channels.

**The sample is small.** 38 fires over 9 runs, and one good ludwig hour
carries much of the precision.

### Channel choice was the larger problem

Eleven of twenty runs saw no clip presses. `tools/live-channels.mjs` took the
first live channels in readdir order, which is alphabetical, so `blackufa` and
`blusewilly_retry` won every contest they entered and neither produced a
single press across four runs.

Ranking by clips made on the channel in the last 24 hours (`src/demand.mjs`)
tracks what the scoring measured, Spearman **0.81** on the nine channels with
both numbers. On those nine, the alphabet picks `blackufa, blusewilly_retry` —
**0 real moments between them** — where demand picks `sasavot, ohnepixel`, a
combined **47**.

One clear miss: `bratishkinoff` averages 0.42 clips/hour over a day and had 16
clipped moments in the scored hour. A 24-hour mean washes out a channel that
is big occasionally, which is a real weakness of this signal and not a bug.

---

## First live run with audio and the veto (2026-12-09)

45 minutes on `sasavot` and `nickmercs`, both chosen by the new demand
ranking rather than the alphabet. 13 fires.

| outcome                        | n  |
| ------------------------------ | -: |
| clip produced                  |  6 |
| vetoed as a still picture      |  5 |
| lost to a recorder blackout    |  2 |

Fire rates landed close to target: `sasavot` 9 fires in 45 min against a
target of 16/hour, `nickmercs` 4 against 5/hour. Self-calibration engaged at
20 minutes as designed and was stable — `sasavot` solved to 0.6655 from 683
of its own scores and to the same 0.6655 from 1018.

### Scored: 1 hit out of 13 fires

| channel     | fires | hits | precision | real moments | recall | recall ceiling from budget |
| ----------- | ----: | ---: | --------: | -----------: | -----: | -------------------------: |
| `sasavot`   |     9 |    0 |     0.000 |           15 |  0.000 |                       0.80 |
| `nickmercs` |     4 |    1 |     0.250 |            4 |  0.250 |                       0.94 |
| both        |    13 |    1 | **0.077** |           19 |  0.053 |                          — |

All 13 fires were scored, the 5 vetoed and the 2 that lost their footage
included. That is the right treatment: a fire on a moment nobody clipped was
a wrong detection whether or not a clip came out of it, so the recorder
blackout costs clips but does not corrupt this measurement.

One hit in thirteen is not by itself a contradiction of the 0.342 [0.21,0.50]
precision measured over 9 earlier runs — the interval on 1/13 runs from
roughly 0.00 to 0.36 and overlaps it. The part that does not sit comfortably
inside the old number is `sasavot`: under p=0.342, going 0 for 9 has about a
2% chance. And its recall ceiling from the fire budget was **0.80**, so
nothing was gated out. Fifteen moments were there to be found, four fifths of
them affordable, and the scorer found none.

### What the two new stages did, and did not, contribute

Neither stage can add a detection. Audio is measured and recorded but feeds
no decision, and the veto only subtracts after a fire. So the 0.077 above is
the chat detector's number, unchanged by either.

The veto did improve what came out. Mapping the five drops onto the scored
fires: all five were misses, and the single hit was not among them.

| stage                       | fires/clips | hits | precision |
| --------------------------- | ----------: | ---: | --------: |
| raw fires                   |          13 |    1 |     0.077 |
| clips actually produced     |           6 |    1 | **0.167** |

Five wrong detections removed, nought right ones. On a single hit and five
drops all from one channel that is an encouraging direction and not a
measured rate -- but it is the first evidence that looking at the picture
pays for itself.

Audio contributed nothing to either number, by design: there is no labelled
audio-to-clip data to train on yet, so this run exists to create it.

### Why: on this channel the chat spike is the chat answering a question

Seven of `sasavot`'s nine fires are a crowd saying the same short word at
once:

```
[02:37]  Да x30          (yes)
[20:37]  нет x44         (no)
[24:08]  го x19          (go)
[29:02]  ... x34
[35:14]  Да x5           (yes)
[37:56]  Ку x4           (hi)
[41:11]  НАРЕКА x11
```

That is a streamer asking the chat something and the chat answering. It is
a near-perfect match for what the model rewards most — `chatters_r10` +1.377
and `crowdRepetition_w30` +0.602, agreement across many distinct people — and
it is not a moment anyone wants to watch. The copypasta penalty
(`topTokenShare_w4` −0.718) does not catch it either, because the answers are
genuinely typed by different people rather than pasted.

`nickmercs`, by contrast, fired on `hell yea` / `W key city`, `shotty` /
`dropped shotty`, and `nickmercsW nickmercsGG` — commentary on the game, and
the one that hit.

Chat volume on `sasavot` is ten times `nickmercs` (11,790 messages against
1,192 in the same 45 minutes), which is why demand ranking picked it, and
also why its call-and-response drowns the signal the model was trained to
find.

This is the sharpest evidence yet that the limit is the **signal, not the
budget** — the diagnosis that calls for features rather than a dial.

### The veto did far more than its calibration predicted

Five drops, **all five on `sasavot`** — 5 of its 9 fires, 56%, against the
6.1% the 147-clip historical set implied. None on `nickmercs`.

The reason is a category absent from that set: `sasavot` runs a react stream,
watching clips and pausing them to talk. A paused video player inside a
static desktop is the stillest thing the veto has measured — scene scores of
0.00032 to 0.00177, where the whole historical set bottomed out at 0.00091.
Chat erupts at what was just watched, so from chat it is indistinguishable
from a real reaction; the footage behind it is a frozen frame.

That the threshold caught a category it was never tuned for is the useful
result. It also means 6.1% was never a general drop rate, only the rate for
the channels that happened to be in the sample.

### Audio measured on every clip, and varied

7 of 7 clips carried loudness features; the baseline was never unready when a
fire landed. The spread was real rather than clustered: −4.2 dB to +11.8 dB
against each channel's own normal, with dead-air shares from 0% to 33%.

Whether that spread predicts anything is still unanswered. It is the data
that will answer it.

### The ranking and the captions now pull against each other

`sasavot` is the highest-demand channel the ranking can pick, at 8.29
clips/hour. It is also Russian-speaking, so every one of its clips was
rejected by the caption gate: `spoken language is ru, not en`. All three
`sasavot` clips have zero spoken cues and fall back to the generic hook,
while the three `nickmercs` clips got 9, 17 and 27.

Ranking by clip demand and captioning only English are each defensible alone.
Together they mean the better the targeting gets, the more often the output
stage has nothing to say.
