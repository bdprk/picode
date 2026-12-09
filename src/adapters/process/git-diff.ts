/**
 * Diff provider: the evidence the reviewer reads.
 *
 * A reviewer that cannot see the actual change is decoration. This produces the
 * unified diff of the working tree against HEAD, with untracked files included,
 * so a new file cannot slip past review.
 */

import type { CommandResult, CommandRunner } from "../../runtime/ports.js";

export interface DiffResult {
  /** Unified diff text, empty when nothing changed. */
  diff: string;
  /** True when the tree has no changes at all. */
  clean: boolean;
}

const MAX_DIFF = 32_000;

export class GitDiff {
  constructor(
    private readonly root: string,
    private readonly runner: CommandRunner,
    /**
     * Diff base. Must be the commit the run started from, not HEAD: checkpoints
     * commit during the run, and diffing against HEAD would then show nothing.
     */
    private readonly baseRef: string = "HEAD",
  ) {}

  async collect(): Promise<DiffResult> {
    const signal = new AbortController().signal;
    const parts: string[] = [];

    const tracked = await this.runner.run(`git diff ${this.baseRef} --no-color --unified=3`, signal);
    if (tracked.ok && tracked.output.trim()) parts.push(tracked.output.trim());

    // Untracked files are invisible to `git diff`; list them and include their
    // full contents so a new file is reviewed like any other change.
    const untracked = await this.runner.run("git ls-files --others --exclude-standard", signal);
    if (untracked.ok) {
      for (const path of untracked.output.split("\n").map((line) => line.trim()).filter(Boolean)) {
        if (path.includes(".agent/") || path.startsWith(".agent")) continue;
        const shown = await this.runner.run(`git diff --no-index --no-color --unified=3 /dev/null "${path}"`, signal);
        if (shown.output.trim()) parts.push(shown.output.trim());
      }
    }

    const diff = parts.join("\n\n");
    return {
      diff: diff.length > MAX_DIFF ? `${diff.slice(0, MAX_DIFF)}\n[... diff truncated ...]` : diff,
      clean: diff.trim().length === 0,
    };
  }

  /** Used by tests and by callers that need a raw command result. */
  async raw(command: string): Promise<CommandResult> {
    return this.runner.run(command, new AbortController().signal);
  }
}