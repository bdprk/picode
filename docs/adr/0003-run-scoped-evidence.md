# ADR 0003: Run-scoped evidence, repository-scoped knowledge

Status: accepted
Date: 2026-12-09

## Context

The event log is append-only and per repository. That is what makes resume,
lessons, and failure memory work: a new process can see what earlier runs
learned. It also created a class of bug that only shows up on the *second* run
in the same repository:

- a fresh run completed on an acceptance result recorded before its own
  contract was sealed;
- the recent-turns band replayed an earlier process's conversation, so the model
  inherited a stale belief ("already fixed") while the tree had moved;
- parking counted an earlier run's review rejections and stalled turns, so a
  fresh run could park after one refusal;
- the exploration allowance and read-before-edit gate were consumed by earlier
  runs' tool calls.

Each looked like a model problem and was a scoping problem.

## Decision

Separate **evidence about this run** from **knowledge about this repository**.

Run-scoped (starts at the latest `run_started`):

| Surface | Rule |
|---|---|
| acceptance evidence | valid only if recorded after the current seal and run start |
| red-first baseline | same bound; an earlier baseline proves nothing |
| parking counters | edits, checks, turns, review rejections, blocked completions |
| exploration allowance | tool calls in this run |
| read-before-edit | reads/writes in this run |
| raw conversation | replayed only for the current session (run-id prefix) |
| handoff status | the latest run's terminal event only |

Repository-scoped (deliberately survives runs):

| Surface | Why |
|---|---|
| fact ledger | files, errors, constraints, SHAs are facts about the repo |
| failure memory | a recurring failure is the point of remembering it |
| lessons | proven tool sequences and pitfalls for this repository |
| checkpoint history | green tags are the rollback target |
| compaction checkpoint | a projection of history, refreshed when stale |

The one honest exception: a run asked to fix something an earlier run already
fixed may complete with no edits — but only when a user-named check passes in
the seal-time baseline and the run touched nothing. That is computed and shown
to the reviewer, never assumed.

## Consequences

- A second invocation behaves like a first one: it proves the tree it has.
- "Already fixed" becomes a six-turn, empty-diff completion instead of a
  40-turn spin or a false green.
- Resume still works: continuity comes from derived facts (checkpoint, ledger,
  lessons), not from replayed prose.
- Any new counter must declare its scope. Adding an unscoped `events.filter`
  to a gate is now a review defect.
