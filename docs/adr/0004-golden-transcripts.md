# ADR 0004: Golden transcripts (record and replay)

Status: accepted
Date: 2026-12-09

## Context

The behavioural evaluator and the tests are deterministic because the model is
scripted. That leaves the most important layer — how the harness behaves under a
*real* model — verifiable only by hand, run by run. A real run cannot be
repeated: the next provider call may differ, the shell emits timings, a git
state moves.

There is already a scripted double (`FakeModel`) and a faux provider end to
end. Neither tells you whether a change to the prompter, the tool schemas, or
the assembler alters what a real run does.

## Decision

Record a real run at five layers and answer all five from the recording:

| Layer | Recorded under a key of | File |
|---|---|---|
| model decisions | SHA-256 of the assembled messages (timestamps/durations normalized in the hash) | `<golden>` |
| tool observations | tool name + stable argument encoding + per-occurrence counter | `<golden>.tools` |
| command results | command + per-occurrence counter | `<golden>.commands` |
| compaction summaries | shard kind + event digest (seq/ts/runId/durationMs stripped) + input | `<golden>.summaries` |
| review verdicts | review input digest (events without seq/ts/runId/durationMs + author result) | `<golden>.reviews` |

A tool entry also stores the events the handler appended while executing the
call (contract record, baseline, acceptance, ledger). A replay re-appends those
events under the current run id, because handler effects shape the next
request as much as the observation does.

Replay is strict: a miss at any layer raises `replay_miss`; it never silently
falls back to the provider or the environment. Timestamps and durations are
normalized **in the hash only**; what the model reads is unchanged.

A replay reproduces a *trajectory*, not mutations: tools answer from the
recording, so the replay workspace is not edited. That is the point; it makes
prompt construction and the evaluator comparable across harness changes.

## Consequences

- Every layer is covered by unit or integration tests; a recorded compaction
  replays to the same checkpoint with zero summarizer calls.
- A full real transcript replay is green for a nine-turn run (decisions,
  tools with handler events, commands, review verdicts): the same complete
  1/1 in the same nine turns, zero provider calls, zero tool or shell
  execution. The reviewer and summarizer keys must strip `toolCallId`; it
  embeds the session id. CI replays it on every push; one added word fails it
  at call 1 with `replay_miss`.
- Compacting transcripts replay too. Three are shipped: four swaps then the
  recorded `context_budget` refusal, a complete run with five swaps, 2/2
  acceptance and the reviewer verdict in 17 turns, and a debug run on this
  repository's own 91-file clone (one seeded regression, one swap, 3/3, 17
  turns). Runtime identities had to leave the keys, not the text the model
  reads: the sidecar name is a digest of the frozen events (volatile fields
  stripped), the checkpoint prints that basename instead of an absolute
  timestamped path, and the reviewer key keeps the sidecar name but drops its
  workspace directory. The real-repo tape also needs its recorded project map:
  assembly reads `AGENTS.md` from disk, so the replay seed carries the exact
  bytes (CRLF included, kept by a `-text` attribute). CI runs all of them after
  the example golden, on Linux and Windows.
- A golden breaks when the prompt, tool schemas, or assembly changes. That
  failure is the regression signal; re-record with `--record` and commit the
  family (`<file>{,.tools,.commands,.summaries,.reviews}`; layers that did not
  run, like a review in a failed run, have no file).
- A replay must mirror the non-model switches of the recording (`--context-window`, `--no-offload`): those change the assembled context, and a mismatch is a legitimate miss. Observed while building this: a replay without the mirrored window/offload missed at call #3, and before the reviewer layer was recorded it missed at the first review (call #23).
- Goldens are in the repository (about 15 KB per small run). Keep them small and
  targeted; do not record hour-long runs for CI.
- A replay is not proof that the code works — acceptance results are replayed,
  not re-run. Mutation is proven by the normal loop, not by the replay.
- The in-memory store is the test double; the file store is an operator tool.
  Keep them behind the same interface so a new layer is recorded once.