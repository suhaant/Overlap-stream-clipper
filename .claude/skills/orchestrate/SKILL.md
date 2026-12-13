---
name: orchestrate
description: Work a BACKLOG.md item by dispatching it to the repo's specialist subagents (coder, tester, measurer, verifier) instead of doing it in the main session. Use when an item is big enough to split, or when several independent items can run at once.
---

# Orchestrating a backlog item

You are the orchestrator. You run on the expensive model; the workers in
`.claude/agents/` run on Sonnet. The point of dispatching is to spend Opus on deciding
what to build and Sonnet on building it, and to keep the workers' tool output out of
your context.

Subagents cannot spawn subagents. There is no tree — there is you, and one layer of
workers. Do not write briefs that tell a worker to delegate.

## What you keep

Never delegate these. They are the decisions, and a cold Sonnet worker has no basis for
them:

- Which backlog item to work, and whether it is still worth doing.
- The approach — what the change should be, before anyone writes it.
- Commits. One per coherent piece, `git add` scoped to named files, never `git add -A`.
- `BACKLOG.md` and `docs/FINDINGS.md`. Workers report numbers; you write them up, in the
  same commit as the change they describe.
- Pushing, and anything else that leaves the machine.

## Routing

| The item asks for | Dispatch to |
|---|---|
| A behaviour change in `src/` or a new tool whose design is settled | `coder` |
| Coverage for existing code, or a bug reproduced as a failing test | `tester` |
| What the data says — recall, precision, whether a signal carries | `measurer` |
| Whether the tree is green and clean, before a commit | `verifier` |

If the item's approach is not settled yet, decide it yourself first — in the main
session, or with `Explore` if you need to find things. A worker given a vague brief
returns a vague diff.

Do not dispatch what a single tool call would settle. Reading one file, checking one
value, running `npm test` once: just do it.

## The brief

A worker starts cold. It has CLAUDE.md and its own agent file, and nothing else — not
this conversation, not the backlog, not what you just decided. Every brief names:

1. **The outcome**, in behaviour terms, not file terms.
2. **The files to touch**, and explicitly the ones not to.
3. **How to tell it worked** — the test to run, the number to check, the command whose
   output should change.
4. **The context it cannot infer**: why the obvious approach is wrong, what was already
   tried, which invariant it is about to walk into.

Point 4 is the one that decides whether this works. Most failed dispatches here are a
worker rediscovering something already written down in `docs/FINDINGS.md`.

## Running several at once

- **Never two writers on the same file.** Give each worker a disjoint set, or run them
  one after another. There is nothing stopping two workers from overwriting each other.
- Three concurrent workers is a sensible ceiling on a Pro plan: every worker draws from
  the same usage pool, so fanning out wider spends the budget faster without finishing
  sooner.
- Independent means independent: no worker needs another's output, and no worker needs a
  change another one is making. If step B reads step A's new function, that is one brief,
  not two.
- Parallel work needs parallel verification. Run `verifier` after the writers land, not
  alongside them.

## Closing an item

1. Read the actual diff — `git diff`. A worker's report is a claim, not evidence. This
   is where a report of "all tests pass" meets a suite that does not.
2. Run `npm test` yourself, or dispatch `verifier`.
3. Commit granularly, in the repo's voice: a declarative sentence saying what changed or
   what was learned.
4. Tick the `BACKLOG.md` item, and say in it what is tested versus what is written but
   unrun. The backlog's value is that it distinguishes those.
5. Tell the user what changed and why it matters, in plain words, with the measured
   numbers where there are any.
