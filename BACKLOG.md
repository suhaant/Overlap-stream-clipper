# Backlog

Worked top-down by the daily agent. Each item is a real change with a visible
outcome — something that would survive review at the company this repo is aimed at.
Tick items off, and add new ones as they surface.

## Correctness and robustness
- [x] Every tool that reads the dataset now streams it (`readJsonl`, src/jsonl.mjs): 13 tools did `readFileSync(DATASET, 'utf8')`, which CLAUDE.md records as ERR_STRING_TOO_LONG on the full file, and `prune-frames`/`ml-transfer` spread row timestamps into Math.max/min. tests/dataset-read.test.mjs fails if a tool reads a dataset whole again. Only syntax-checked and run on a 300k-row synthetic file for prune-frames: no dataset here, so run `npm run evaluate` locally once and confirm the numbers match docs/RESULTS.md
- [x] `replay.mjs` spread every message timestamp into `Math.max/min` (overflow past ~125k messages) and read the file as one string; now streams via `readJsonl` and uses `spanMinutes` (src/chatlog.mjs, tests/replay.test.mjs)
- [x] AUDITED 2026-12-16, nothing to fix: every remaining spread is over a bounded array (hours per broadcast, one page of 100 API rows, words in one caption segment, one moment's audio slice, one entry per channel). Original note: still spreads over large arrays but not proven to overflow (`audio-probe.mjs:124` spreads one moment's slice, also small): `tools/moment-supply.mjs:74`, `src/supply.mjs:115` (`counts.push(...buckets)`, one entry per hour, so small). Audit when next touched
- [x] `parseFrameTime` summed midnight + elapsed seconds, which is an hour wrong for every frame after the transition on a DST day (+1h spring, -1h fall; confirmed in America/New_York). It now builds the Date from the filename's wall-clock fields, so `framesFor`, `prune-frames` and `measure-lag` stop inheriting a constant offset (src/frames.mjs, 2 tests that fail on the old code). The repeated hour of a fall-back day is ambiguous in the filename and resolves to the first. Capture so far (Nov-Dec) predates any DST change, so no recorded frames were affected
- [ ] Note for the scheduled prompt (seen again 2026-12-25; the premise is still stale, so this run took the threshold/model provenance item instead): it still says the posting stage does not exist, and that `data/dataset.jsonl` is absent. Posting exists; the item is the live run only. Nothing else in the prompt's list (a) is open
- [ ] Note for the scheduled prompt (seen again 2026-12-17): it says the posting stage does not exist. It does (src/post.mjs, `npm run post`, see Posting); only the live run is missing, and that needs YOUTUBE_* credentials

- [x] Twitch HLS manifest tokens expire mid-stream; the buffer now re-resolves via yt-dlp and restarts ffmpeg with backoff (src/buffer.mjs). Untested against a real expiry: verify on a local multi-hour run
- [ ] Restart leaves a footage gap of the backoff delay (1s+); `extract` handles it via the coverage floor, but a clip spanning a restart is cut from two discontinuous runs — check the concat output plays cleanly (needs local ffmpeg)
- [x] Buffer has no disk ceiling — add a byte cap alongside `retainSec`, and a test
- [x] Detect and drop duplicate clips when one moment opens two spikes across the refractory boundary (src/dedupe.mjs, first-wins; see follow-up below)
- [ ] `stream.online` / `stream.offline` handling: a chat socket connects happily to an offline channel and sits silent, so liveness must not be inferred from a successful join
- [x] `maxBytes` is read per channel from `data/channel-config.json` and `watch.mjs` warns at startup when the sum of the caps exceeds 80% of free disk (src/channelconfig.mjs, tests/channelconfig.test.mjs). Unrun against a live watch: the wiring is syntax-checked only
- [x] Reconnect hardening: the backoff schedule is driven through forced disconnects in tests/chat-reconnect.test.mjs (doubling, the 30s cap, reset on a successful open, and no reconnect after `close()`). Time is mocked, so nothing sleeps. Verified to have teeth: raising the cap, flattening the doubling to linear, and dropping the reset each fail the suite. Still unexercised against a real Twitch disconnect -- these drive a fake socket
- [ ] Commit replay fixtures so the detector tests run without live data

## Detection quality
- [x] Dedupe keeps the higher-scoring of an overlapping pair while the first is still inside its settle delay (src/dedupe.mjs, markCut); once a clip is cut it is final. Untested live: watch a run for a 'replaces' log line
- [x] A superseded candidate is flagged `superseded` in `run.fires` and skipped by check-fires (renderedFires, src/dedupe.mjs). Untested live
- [x] Track operator approval over time: decisions were already persisted (src/queue.mjs history); `npm run review-stats` now reads them back per channel, source and UTC day with Wilson intervals, first-decision-only, and no rate under 25 decisions (src/reviewstats.mjs, tests/reviewstats.test.mjs). It is approval of rendered clips, not precision against viewers. Unrun on real data: there is no data/queue.jsonl here, so run it locally once
- [x] Join approval to the detector's threshold and model: `watch.mjs --model` now stores `model` (`featureSet@createdAt`, `modelId` in src/score.mjs) and the `threshold` in force at fire time (after any per-channel re-solve) on each queue row, and `npm run review-stats` has a `by model` group. Rows queued before this show as `unknown` rather than being credited to the current model. Threshold is recorded but NOT grouped on: it is re-solved per channel, so it is continuous; slice it by hand from data/queue.jsonl once there are rows. Watch wiring is syntax-checked only (needs a live `--model` run to see the fields land)
- [ ] A second modality is the only measured way forward: chat-only is information-limited (see FINDINGS "the ceiling is the signal"). Audio loudness already failed; untried is a transcript of the seconds before the spike, or vision on the clip window. Chat says the room reacted, not what to
- [x] Frame capture slots are ranked by clip demand: `FrameFleet` takes a `priority` map (channel -> clips/hour) as the tie-break after longest-unasked, and `record-video` reads `data/demand.json` (the `live-channels` cache, any age). Tested; unrun live. It only decides the first poll, because a held slot lasts hours -- if starved channels matter more than demand, say so and it becomes a weighted pick. Needs `data/demand.json` to exist locally (run `npm run live-now` or `node tools/live-channels.mjs` once); `ludwig`/`hasanabi` are still absent from channels.json
- [x] Prune frames against labels: `npm run prune-frames` (src/frameprune.mjs) keeps frames near a positive plus a deterministic 5% negative sample, never touches frames newer than the last dataset row, dry-run by default. Planner tested; the tool itself is UNRUN (no dataset here): do a dry run locally and check the kept/dropped counts before `--yes`, and pass the `--lag` you will join with once measured
- [x] Map a labelled window onto its frames: `framesFor(ch, t, {beforeMs, afterMs, lagMs})` in src/frames.mjs handles the local-vs-UTC clocks and midnight crossing (tested). `lagMs` defaults to 0 until the lag item below is measured; assumes dataset `t` is ms -- confirm against data/dataset.jsonl locally
- [x] `prune-frames` judged every channel against the dataset's single last row and ignored `--lag` at the horizon, so a channel whose labels stopped earlier lost ~95% of its newer, unlabelled frames. The horizon is now per channel and compared at `t - lagMs` (src/frameprune.mjs, 3 tests, all fail on the old planner). The tool wiring is syntax-checked only: no dataset here, so dry-run it locally and compare the `too new to label` count with the old one
- [ ] Hypothesis, unmeasured: negatives at a flat 5% say nothing about hard negatives (copypasta, raids). Once frames are the training set, sample negatives from high-`rate` windows with y=0 instead, and compare on held-out channels with `npm run ml-compare`
- [ ] Measure the frame-capture lag before using frames as training data: filenames are write time, not broadcast time, and a live HLS reader sits several segments behind the edge. The first run produced gaps of 4-7s under a 5s filter. An unmeasured constant offset misaligns every row the same way, which a model will fit and no metric will flag (src/frames.mjs, tools/measure-lag.mjs)
- [ ] Supervise record-video the way supervise-recorder.sh supervises chat, and put both under launchd so they survive a reboot
- [ ] The clips on disk (hasanabi, ludwig, theburntpeanut, stableronaldo, zackrawrr) come from hand-run live sessions on big US channels, and share only ohnepixel with the 25 recorded ones. Chat, frames and the labelled dataset are all the same 25 channels, so capture is aligned -- but the live pipeline has only ever been exercised on channels the benchmark says nothing about, and the benchmark only covers channels the pipeline has never run on
- [ ] The 25 recorded channels are EU-heavy, so none is live at US evening: at 23:30 EST all 25 were offline. Frame capture therefore collects on a European clock, and a laptop that sleeps overnight on a US schedule is awake for exactly the wrong hours
- [ ] Drop the 13 `_d` columns from MODEL_FEATURES: they are exactly `_w4 - _w30` and cost 0.0003 AP to remove, so they are 13 columns of nothing in every fit and every live score
- [ ] Auto-calibrate `reactionLagMs` per channel by correlating chat spikes against audio-energy spikes in the buffer
- [x] Raid detection — a raid converges hard and is not a clippable moment (USERNOTICE `msg-id=raid` mutes the model detector 90s in watch.mjs; the heuristic `SpikeDetector` path is not wired yet)
- [x] `suppressUntil` is now wired into `SpikeDetector` and the `--heuristic` path of watch.mjs (tested, drops an open spike too)
- [ ] Raid mute window (90s) is a guess: record a real raid, measure how long the unison paste lasts, and set it from data. record.mjs now logs raids, so this needs only a few days of recording and a script that measures post-raid convergence from `raidAudits`
- [x] Recorder logs raid events as `_: 'raid'` audit records (src/recorder.mjs). Only data recorded from now on has them; add a `raidNear` feature/label to build-dataset once some exist
- [x] Live `SpikeDetector` opened a spike at the 60s warmup edge on 200/200 steady-chat seeds: the baseline counted unobserved time as silent buckets, and the grid was phase-locked to startedAt. Both fixed in `#baseline`; 0/200 now. Only synthetic chat checked: watch the first 5 minutes of a real run for a false `spike:open`
- [ ] Recall on 5+ press moments is 0.143 over 70 events, lowest of any bucket; lift over random (1.49x) says it is not being avoided, but 70 events cannot settle it. Needs live hours on dense channels (npm run recall-by-strength)
- [ ] Giveaway/keyword-spam detection: "ps5", "XBOX", "Hi Lacy" convergence is entry spam, not reaction

## Posting
- [x] The queue file could lose a record after a crash: a torn last line (no newline) had the next append glued onto it, and both parsed as one broken line and were dropped, so an approval made after a crash vanished. `append` now starts a fresh line when the file does not end in one (src/queue.mjs, tests/queue.test.mjs; the test fails on the old code). Same shape exists in the recorder (`createWriteStream` flags `a` in src/recorder.mjs) and `data/vetoed.jsonl`, but there it costs one extra chat row or veto record, not an approval, so left alone
- [x] Posting stage: `src/post.mjs` + `npm run post`. YouTube Shorts via resumable upload, approved-only, private by default, dry-run by default, stops on quota, tested against a fake (tests/post.test.mjs)
- [x] Post failures that are about the account stop the batch, and an accepted upload with an unreadable reply is flagged `MAY BE LIVE` and stops it too (src/post.mjs, tested). The 403 reason list (`ACCOUNT_REASONS`) is from Google's documented error reasons, not observed: check it on the first live run
- [x] `npm run post` argument safety: a misspelled `--privacy` used to mark every approved clip `failed` (the throw sat inside the per-clip handler), and `--limit abc` / a bare `--limit` meant no limit at all (`n >= NaN` is false). Both now refuse before touching the queue (src/post.mjs, tools/post.mjs, tested incl. the CLI)
- [x] The upload's LAST byte send was never checked against the session: a lost success response there became a `failed` row (re-approvable, so a duplicate on the account), and a network that dropped every answer marked each clip failed and carried on. Now the session is asked after every failed send including the last, and an unanswerable one is `MAY BE LIVE` and stops the batch (src/post.mjs, 3 tests; the first two fail on the old code). Fake only: check on the first live run that Google answers `bytes */total` as the fake does
- [x] A failed upload whose `failed` record could not be written (unwritable queue) threw the fs error and lost what the platform said, including a maybe-live warning; it now throws one error carrying both, and says the row is still approved (src/post.mjs, 1 test that fails on the old code). Fake queue failure only
- [x] Two overlapping `npm run post -- --yes` runs uploaded every approved clip twice: each took its own snapshot of the approved rows and the queue only changes after an upload finishes. A live run now holds an exclusive lock file (`<queue>.post.lock`, pid inside, a dead owner's lock is taken over, dry runs ignore it), src/post.mjs `acquirePostLock`, 2 tests that fail on the old code. Same-machine only: a queue shared over a network drive would need a different primitive
- [x] The chat recorder had the queue's torn-line bug: restarting after a kill mid-write appended the first record onto the half-written tail, so both were dropped by `chatlog` (one real chat row lost per crash). `ChatRecorder` now starts a fresh line when it opens an hour file that does not end in a newline; `endsMidRecord` moved to src/jsonl.mjs and is shared with the queue (tests/recorder.test.mjs, fails on the old code). `data/vetoed.jsonl` is not written by anything in src/ or tools/ here, so there was nothing to change there
- [x] A hook containing `<` or `>` made a title the API refuses (`invalidTitle`, from Google's docs, not observed), so that clip would fail on every retry; hooks come from chat words and whisper. `buildMetadata` now strips angle brackets and control characters and falls back to the default hook if nothing is left (src/post.mjs, 1 test that fails on the old code). Fake only: confirm on the first live run
- [x] `npm run queue -- --reject <id> "why"` dropped the reason: the note parser wanted a bare word directly after a flag, but the documented form puts it after the id, so every rejection note since the CLI existed was lost (reproduced against a temp queue). Now `actionNote` in src/queue.mjs, 1 test that fails on the old logic. Rejections already in data/queue.jsonl have no note and cannot be recovered
- [x] `readQueue` let a state record logged after `posted` overwrite it: `setState` checks a snapshot then appends, so a review tab open during an upload could log a reject/approve after the post, and the fold then showed a live clip as rejected (or approved again, i.e. a second upload). The fold now ignores anything after `posted` (src/queue.mjs, 1 test that fails on the old code). The race itself (check-then-append) is still there; only its effect on the read side is closed
- [x] `postApproved` uploaded from its start-of-run snapshot: a clip rejected in the review tab while an earlier clip was uploading was still sent, then `markPosted` overwrote the rejection (src/post.mjs, 1 test that fails on the old code). It now re-reads the row's state right before the bytes go and skips anything no longer `approved`. The check-then-upload window is one read, not closed: a rejection landing inside a single upload still loses. Fake poster only
- [ ] Note for the scheduled prompt (seen 2027-01-02): premise still stale (posting exists, only the live run is missing; no dataset). Nothing larger was verifiable here; this run closed the stale failure note on re-approval
- [ ] Note for the scheduled prompt (seen 2027-01-01): premise still stale (posting exists, only the live run is missing; no dataset, so nothing detection-side is measurable). This run took the reject-during-batch gap
- [x] `readQueue` kept a `failed` row's error note after a later `approve`, so a re-approved clip still showed the old failure text in review. Leaving `failed` now drops the note unless a new one is given; `setState` returns the same value (src/queue.mjs, 1 test that fails on the old code)
- [ ] Note for the scheduled prompt (seen 2026-12-31): premise still stale (posting exists, only the live run is missing). Nothing larger was verifiable here; this run took the posted-then-overwritten queue fold
- [ ] Note for the scheduled prompt (seen 2026-12-30): premise still stale (posting exists, only the live run is missing). Nothing larger was verifiable here; this run took the lost reject-note gap
- [ ] Note for the scheduled prompt (seen 2026-12-29): premise still stale (posting exists, only the live run is missing). Nothing larger was verifiable here; this run took the title-sanitising gap
- [ ] Note for the scheduled prompt (seen 2026-12-28): premise still stale (posting exists, only the live run is missing). Nothing larger was verifiable here; this run took the recorder torn-line gap
- [ ] Note for the scheduled prompt (seen 2026-12-27): premise still stale (posting exists, only the live run is missing). This run took the concurrent-post duplicate gap
- [ ] Note for the scheduled prompt (seen 2026-12-26): items (a) and the dataset-streaming premise are still stale; posting exists and only the live run is missing. This run found nothing larger that is verifiable here, so it took one post-path robustness gap
- [ ] First live run: needs YOUTUBE_* credentials. Approve ONE clip, `npm run post -- --yes --limit 1`, and check the fake in tests/post.test.mjs matches what Google returned (Location header on session init, `{id}` on the final PUT, quota reason strings)
- [ ] Unverified quota assumption: the default YouTube Data API quota allows only a handful of uploads a day (each costs 1600 units of 10000), and unaudited API projects may be forced private. Confirm in the Cloud console before relying on this
- [ ] TikTok and Reels posters: same `{platform, upload(clip)}` shape as `youtubePoster`; both need app review / a Business account, so not buildable blind
- [ ] Posting is manual (`npm run post`). Auto-posting on approval is deliberately not built; decide once precision on approved clips is measured
- [x] Upload retries: 5xx/network errors on session init and byte PUT retry with backoff; the PUT resumes via a `bytes */total` status query so a lost success response cannot double-post (src/post.mjs, tested against the fake). Untested against real Google: check on the first live run that 308 + `Range` matches
- [ ] Rights gate before post: spoiler and in-game-radio checks (see Rights and safety) should block `approve`, not just be reviewed by eye

## Output quality
- [ ] Name the moment: vision or LLM pass over the clip window so captions stop falling back to `unclear`
- [ ] Auto-detect facecam position instead of a hand-set `cropAnchorX` per channel
- [ ] Thumbnail selection: pick the peak frame rather than the first
- [ ] Audio loudness normalisation to platform targets
- [ ] Export presets per platform (TikTok / Shorts / Reels differ on length and safe areas)

## Rights and safety (from Overlap's own GTA 6 guidance)
- [ ] Spoiler gate — launch-week story beats are the top takedown category
- [ ] In-game radio detection, since licensed tracks trigger Content ID
- [ ] Leaked-footage exclusion

## Platform
- [ ] Migrate chat from undocumented `justinfan` IRC to EventSub `channel.chat.message`
- [x] Per-channel layout (`cropAnchorX` etc.) now comes from `data/channel-config.json`, validated, with the old hardcoded stableronaldo crop as the default. Thresholds are NOT in it yet -- only layout and maxBytes
- [x] CI: run the test suite on push (.github/workflows/test.yml)
- [ ] Review dashboard for detected moments

## Found on first contact with real data (25 Nov)

**Within-message repetition inflates convergence.** The second line recorded on
ohnepixel was one chatter posting `GOLD` fourteen times in a single message.
Convergence is meant to measure *agreement between people*, but a type-token
ratio computed over a whole window is dragged down just as hard by one person
repeating a word as by eighty people typing the same one. The
`minUniqueChatters: 10` gate stops a lone spammer firing a clip, but the
feature itself is still contaminated, which will matter once a model is reading
the raw value rather than a thresholded one.

Fix on Day 2: compute convergence over one representative token per chatter,
not over every token in the window. That makes it a measure of crowd agreement
by construction rather than by gate.

**Copypasta is the hard negative to collect deliberately.** Twitch copypasta
spreads precisely by many people pasting identical text, which is exactly the
shape of a genuine reaction and will not be separable by convergence alone.
Worth labelling some by hand as a diagnostic set, because a model that scores
well overall but fires on every copypasta is not shippable.

**Observed rates, 25 channels, GTA 6, 25 Nov:** 38 messages/second in
aggregate, 11 MB/hour, projecting 7.6 GB/month. Disk is a non-issue.

- [x] The capture heartbeat now reads "frames from active channels" instead of "frames in the last 2 days", which implied a disk total and was not one (tools/record-video.mjs). Summing the day directories for a true total is still undone
- [ ] Frame directories are named in local time (`f_103101.jpg` for 15:31Z)
      and the chat recorder's files in UTC. Both are internally consistent and
      `chatLiveness` uses the recorder's clock deliberately, but anything that
      joins frames to chat rows has to convert, and nothing warns it to.
- [ ] Capture lost 18.7 of 34.8 hours to the laptop sleeping (77 gaps, longest
      93 min, measured 2026-12-06). A launchd agent does not fix this; only
      `caffeinate` or a machine that stays awake does. Worth deciding before
      the next multi-day collection run, since the footage is perishable.
- [ ] `gotaga` captures in bursts: about 5 frames, then ffmpeg goes quiet and
      the watchdog kills it at 62s, repeatedly — roughly a 30% duty cycle, with
      chat confirming the stream is up. New as of 2026-12-06 (1 stall in the
      previous 35 hours, 3 in 15 minutes) and not explained by the fleet change,
      which does not touch the sampler. Suspects: the rendition
      `worst[height>=360]` picks for this channel, or contention now that five
      ffmpeg processes run instead of two. Measure before guessing.

- **A big channel's chat stays hot after the stream ends, and the rate oracle
  cannot tell that from live.** Measured 2026-12-06: `bratishkinoff` ended its
  broadcast around 23:26 UTC, kept running 187 messages a minute afterwards,
  and yt-dlp refused it twice on a direct retry. The contest cap bounds the
  cost to three probes, which is why it exists, but the oracle itself is still
  guessing in the one case where chat is loudest. A fix that would actually
  know: the recorder sees Twitch's own `ROOMSTATE`/host messages and a stream's
  end is visible in the drop-off shape, so the oracle could compare the last
  minute against the five before it rather than against a flat threshold.
  Measure the shape on a few known endings before writing it.

- **10 queued clips have "GTA 6" burned into the video.** The headline constant
  is fixed going forward, but the pixels in the already-rendered mp4s are not.
  All 10 happen to be GTA streams, so none is actually wrong today and none
  needs re-rendering to be postable. If any gets re-approved after a category
  change, re-render from the `.raw-mdl_*.ts` beside it rather than posting the
  old file.

- **Nothing has run the live pipeline since 2026-11-29.** `watch.mjs` is the
  stage that detects, renders and queues, and it is not among the running
  processes -- only the two collectors are. 29 clips on disk, 2 approved, 0
  posted. Starting it is a decision about machine load beside the recorders,
  not a missing feature.

- [x] (render side) `renderClip` now probes its own output and rejects + deletes a clip with no video stream or under 1s (src/probe.mjs, tests/render-verify.test.mjs), so the failure surfaces in watch.mjs's log at render time with the raw source still on disk. The ORIGINAL cause of the 2026-11-29 audio-only renders is still unexplained; it will now be caught, not understood.
- **Two clips rendered with no video stream.** `ohnepixel-1795968962469` and
  `ohnepixel-1795969025828`, both from 2026-11-29, are 2,510 bytes of AAC and
  0.106s, with no video stream at all. The posting stage now refuses them
  (`probeVideo` in `src/post.mjs`), but nothing has explained *why* the render
  produced audio only -- the `.raw-*.ts` sources are gone, so the cause has to
  be caught the next time it happens. Worth a counter on renders that finish
  under a second.

- **Spoken captions cannot tell the streamer from the game.** whisper hears the
  mixed audio. `hasanabi-1796014027838` transcribes perfectly and every word is
  the game character Rosebud reading dialogue, not hasanabi. For reaction
  content this is the streamer and exactly right; for story games it is the
  game. Separating them needs either a voice fingerprint per channel or a
  source-separation pass, and neither is worth it until there is evidence the
  wrong one hurts a clip.
- **Non-English clips get no spoken captions at all.** 19 of 46 pending clips
  are refused, 18 of them on language (ru 8, ja 3, fr 3, ko 2, zh 2). whisper
  can translate rather than transcribe (`-tr`), which would caption them in
  English. Untested, and a translated caption is a different product decision
  than a transcribed one -- ask before building it.
- **Profanity goes straight into the burned caption.** One measured clip burns
  "FUCKS!" at 92pt. YouTube will take it, advertisers will not, and the clip
  channels mostly mask it. A mask list is easy; whether to mask is not my call.
- **The old hook and the spoken caption can both be on screen.** Right now the
  headline still burns at the top while the cues run at the centre. The
  reference clips show only one. Decide whether the hook becomes a first-two-
  seconds title card or goes away when captions exist.

- **The detector clipped a Twitch commercial break and scored it 82.**
  `kr1stw-mdl_1796738341474` is thirty seconds of "Commercial break in
  progress" on a purple card. Chat spiked, so the model fired. An ad break is
  cheap to recognise -- a near-static frame, the Twitch wordmark, no game audio
  -- and it is the clearest false positive in the queue. This is a detector
  problem, not a caption one; the caption stage only made it visible by trying
  to caption the silence.

- **Cue timings are coarser than the reference clips.** whisper's token
  offsets come from the segment decoder, so a cue can sit for four seconds on
  one word ("controversial." held 13.9-18.5 on a ludwig clip) where the clip
  channels change every half-second to a second. Tried `-dtw small`, which is
  meant to give token-level timestamps: it ran clean and produced byte-
  identical offsets with `t_dtw` still unset, so it is not the one-flag fix it
  looks like. The avenues left are `--split-on-word` with a short `--max-len`,
  a VAD pass to tighten segment edges, or interpolating word times across a
  segment by character count. None tried.

- **The two best-measured channels are not in the recorder's list.** `ludwig`
  (precision 0.88, 34 clipped moments in the scored hour) and `hasanabi` are
  not directories under `data/chat`, and `tools/live-channels.mjs` can only
  choose among those, so neither can ever be selected however it ranks. Adding
  a channel to the recorder is a config change, not code.
- **24 hours is the wrong window for a channel that is big occasionally.**
  `bratishkinoff` averages 0.42 clips/hour over a day and had 16 clipped
  moments in one scored hour. A short recent window, or a "clipping right now"
  rate, would catch it; the long mean cannot.

- [ ] The detector scored a Twitch commercial break 82, and src/veto.mjs does
  NOT catch it. Over the 30s window the veto measures, the ad break scores
  0.00217 and a live League of Legends fight scores 0.00218; no threshold
  separates them. The veto still drops 9 of 147 (two idle avatars, three
  menus, a champion select, a sponsor card, a screensaver, and one real
  static-camera gameplay clip), so it earns its place, but an ad break needs
  a signal that is actually about ads -- the Twitch wordmark, the fixed
  countdown layout, or the absence of a facecam -- not generic stillness
- [ ] Hypothesis, untested: loudness was shown NOT to separate a static picture
  from a moving one (ad breaks have music, menus have game audio). Whether it
  separates a good moment from a dull one is a different question and is
  unanswered. watch.mjs now records loudnessFeatures on every queue row; once
  enough rows carry both that and a review verdict, check it before assuming
  audio belongs in the model
- [ ] The veto only sees the clip it was handed. A moment that starts static and
  erupts two seconds later scores low overall and is dropped. Scoring the
  second half separately would catch it, and costs nothing extra

- [ ] Both stream recorders died within 2 seconds of each other and stayed
  down 3.4 minutes (sasavot 12:30:30-12:33:56, nickmercs 12:30:26-12:33:47).
  Two fires landed in the hole and produced no clip. Simultaneity rules out a
  per-stream fault, and it was not token expiry -- the manifests were 13
  minutes old. Recovery worked, but 3.4 minutes is far longer than the 1s/2s
  backoff implies for a first attempt, so yt-dlp was probably failing to
  resolve throughout. (It does not corrupt scoring: check-fires scored both
  fires, and a fire on a moment nobody clipped is a wrong detection whether or
  not footage existed. The cost is clips, not measurement.)
- [ ] Overlap does not record Twitch ad breaks at all -- a break leaves a gap
  and one over ~10s ends the episode. That is the structural fix for the ad
  break the veto cannot catch from pixels. Worth checking whether the same
  signal is visible at ingest here (the recorder sees the manifest), since
  not recording an ad is strictly better than trying to recognise one

- [ ] URGENT, and it expires daily. Chat, frames and fetchable VOD audio
  overlap for exactly one window -- 2026-12-04 to 12-10 -- and that window is
  being deleted from both ends. The frame fleet prunes at retainDays 7
  (src/frames.mjs:405), so 12-04's 86,116-frame day goes on 12-11; Twitch
  drops VODs at 14 days, and 2 of the 25 newest labelled VODs are already
  gone. There are ~120 hours of frames there, about the size of the entire
  chat-only benchmark, on channels whose chat is also recorded. Harvest clips
  for that span and build a chat+frames+audio dataset NOW; every day of delay
  removes a day of it permanently. The current labelled set (to 2026-11-25)
  can never have audio or video features -- its frames were pruned long ago
  and its VODs are at the retention line

- [x] A live run is no longer scored once and lost: `watch.mjs --model` now writes `exports/live-watch-<ch>-<stamp>.scores.json` beside the fire export (per-tick scores, lulls as null, raid mutes), and `replayTrace(trace, threshold, opts)` in src/scoretrace.mjs re-runs the real state machine at any threshold; `peakBetween` answers "what did the miss score". Tested for exact reproduction of live fires, lulls, mutes and a disk round trip. UNRUN live. Not covered: the heuristic `SpikeDetector` path writes no trace, and a replay of an auto-calibrating run needs the same `autoCalibrate` opts passed (the live threshold drifted, a fixed one will not match). Chat itself is still not kept, so a different MODEL cannot be re-scored -- only a different threshold or settle window
- [x] `check-fires` now reads the `.scores.json` beside a run and, per missed moment, says whether the model never scored it (lull/raid mute), scored it below the threshold, or scored it over and the state machine swallowed it (`explainMisses`, src/scoretrace.mjs, 2 tests). The trace does not store the live threshold, so pass `--threshold <value>`; without it only peaks print. The check-fires wiring is syntax-checked only (it calls the Twitch API): run it on the first real `live-watch-*.json`

- [x] Does waiting buy anything? Measured: no. 30s and 60s tails added to the
  shipped feature set move precision by +0.004 and -0.001, neither clearing
  zero, and sustainTail has AUC 0.461 -- chat sustains LESS after a real
  moment, because a spike decays and a conversation does not. settleMs stays
  at 8000. See docs/FINDINGS.md

- [ ] On sasavot the model fires on the chat answering a question -- Da x30,
  net x44, go x19 -- which is exactly what chatters_r10 (+1.377) and
  crowdRepetition_w30 (+0.602) reward and is never worth clipping. The
  copypasta penalty misses it because different people really are typing it.
  Distinguishing "many people answering" from "many people reacting" is the
  feature this needs; 0 of 9 fires hit on the highest-demand channel the
  ranking can pick

- [ ] Demand ranking and English-only captions now work against each other.
  sasavot is the top-ranked channel at 8.29 clips/hour and is Russian, so all
  three of its clips this run got zero spoken cues and fell back to the
  generic hook. The better the targeting, the more often the caption stage has
  nothing to say. Either caption non-English speech or let the ranking know
  the caption stage has a language
- [ ] The veto drops 56% of fires on a react stream against 6.1% on the
  historical sample, because a paused video player is stiller than anything in
  that sample. Not a fault -- but it means the drop rate is channel-shaped,
  and a channel that is mostly paused video would have most of its fires
  removed. Worth watching before the threshold is trusted everywhere

## DONE Report per-channel event counts in every modality test

`tools/channel-events.mjs` prints the census: rows, positives, raw events,
*scored* events, coverage hours and events/hour per channel. The distinction
that mattered turned out to be raw versus scored: `qualifyEvents` applies the
per-hour quota before precision@K sees anything, so 19 of 24 channels clear 25
raw events but only 8 clear 25 scored ones, and those 8 carry 84% of all
scored events. `tools/sequence-experiment.mjs` reports all three channel sets
and reads its headline off the 8. Still to do: fold the same three-set
reporting into `tools/modality-experiment.mjs`, which is the tool that
produced the phantom audio gain in the first place.

## Transcribe the streamer over labelled windows

The cheapest untested idea left, and the only one whose data is already
local. VOD audio for 4,983 positives sits in the scratchpad; loudness turned
out to be a coin, but what is being said is a different question from how
loud it is. Whisper over the 30 seconds before each labelled instant, then
the same three arms on the same folds.

## DONE (null) Give the detector memory over the window sequence

Measured, `tools/sequence-experiment.mjs`: two memory arms against the shipped
model, leave-one-channel-out, re-fit per fold, nested so stage 1 never sees the
held-out channel. On the 8 channels deep enough to measure, all eight paired
intervals span zero and precision@6/h does not move. The only surviving effect
is +0.026 AUC for the score-history stacker across all 22 channels, which does
not appear on the 8 and does not reach precision, recall or AP. See the
sequence section of docs/FINDINGS.md.

Three follow-ups, in the order worth doing:

- **Rerun on contiguous 1-second runs only.** History is matched by timestamp
  and a fifth of rows have nothing to reach back to: t-120s is missing for
  24.7% of rows. The null may be partly a coverage artefact.
- **Ablate `peakPick`'s 45s refractory.** The likely reason the top of the
  ranking does not move is that the refractory already collapses neighbouring
  seconds of one burst into a single pick, which is most of what smoothing
  does. Untested.
- **Then, and only then, something recurrent.** This null is about
  logistic-regression memory. It says a score trajectory is not linearly
  separable; the published result used a GRU.

## Try a learned audio representation rather than more loudness statistics

Loudness is measured to fail twice now: AUC 0.5020 here, and 1.5 dB of mean
separation with "substantially" overlapping distributions in the sports-audio
study. The same study's frozen AST embeddings beat its vision model. Log-mel
over 2-second clips is the cheap first step, and the VOD audio is already
downloaded.

- [ ] Experiments are queued in docs/EXPERIMENTS.md with a hypothesis and a success criterion each, and their verdicts land in docs/EXPERIMENT-LOG.md. Add to those two rather than re-deriving a plan here
