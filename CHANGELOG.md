# Changelog

## 0.1.0 — 2026-12-10

First usable release of `picode`, an autonomous coding-agent harness for long
tasks.

- **Autonomous loop**: contract → red baseline → edit → acceptance → independent
  review → handoff, with no confirmation prompts. Commands and paths are
  checked in code; failures stop `partial` with a reason.
- **Recoverable compaction**: background precompute, three shard summaries,
  a sandwich context (user verbatim / checkpoint + sidecar pointer / recent
  turns), and content-addressed history files readable by
  `history_search` / `history_recover`.
- **Acceptance integrity**: one sealed contract per run, red-first evidence,
  frozen test paths, tamper detection, append-only revisions, and a reviewer
  with its own context.
- **Record / replay**: five recorded layers (model decisions, tool
  observations, command results, summaries, reviewer verdicts). Two compacting
  goldens and an example golden replay offline; a changed prompt misses at the
  first decision.
- **CLI**: `picode "<task>" --cwd <repo>`, `picode "/compact [focus]"`,
  `--record` / `--replay`, `--context-window`, `--no-offload`, `--quiet`.
- **Packaging**: global npm install, Linux and Windows support (cmd, PowerShell,
  Git Bash), verified by CI on both platforms, including the installed tarball.