/**
 * Checkpoints: the recoverability layer for unattended runs.
 *
 * Two kinds, deliberately separate:
 *
 *   WIP commit   - cheap, after any tool batch. Its only job is that a crash
 *                  never loses work. Not trusted, not a green state.
 *   green commit - only after acceptance passes. This is the rollback target.
 *
 * A command denylist is not a safety net: `find -delete`, `shutil.rmtree`, or
 * any generated script can destroy work in ways a regex will never catch.
 * Being able to return to the last green commit is what actually protects the
 * work.
 */

import type { CommandPolicy, CommandResult, CommandRunner } from "../../runtime/ports.js";

export interface CheckpointRecord {
  sha: string;
  kind: "wip" | "green";
  label: string;
  seq: number;
}

export interface CheckpointPort {
  /** Cheap snapshot so a crash never loses work. */
  wip(label: string, seq: number): Promise<CheckpointRecord | null>;
  /** Trusted snapshot: only after acceptance passed. */
  green(label: string, seq: number): Promise<CheckpointRecord | null>;
  /** Return to the last green commit. Never used automatically. */
  rollbackToGreen(): Promise<boolean>;
  history(): readonly CheckpointRecord[];
}

export interface GitCheckpointOptions {
  root: string;
  runner: CommandRunner;
  /** Commit identity, so commits work on machines without global git config. */
  author?: { name: string; email: string };
  /** Files that must never be committed (secrets, local state, node_modules). */
  protectedPaths?: readonly string[];
}

const SAFE_POLICY: CommandPolicy = {
  checkCommand(command: string) {
    // Checkpoints must never push, rewrite history, or discard work.
    if (/\bgit\s+push\b|\bgit\s+reset\s+--hard\b|\bgit\s+clean\b/.test(command)) {
      return { allowed: false, reason: "checkpoint commands must not rewrite or push history" };
    }
    return { allowed: true };
  },
};

export class GitCheckpoints implements CheckpointPort {
  private readonly records: CheckpointRecord[] = [];
  private readonly author: { name: string; email: string };
  private readonly protectedPaths: readonly string[];

  constructor(private readonly options: GitCheckpointOptions) {
    this.author = options.author ?? { name: "pi-context-agent", email: "agent@localhost" };
    this.protectedPaths = options.protectedPaths ?? [".env", ".agent/"];
  }

  private async git(args: string): Promise<CommandResult> {
    const identity = `-c user.name="${this.author.name}" -c user.email="${this.author.email}"`;
    return this.options.runner.run(`git ${identity} ${args}`, new AbortController().signal);
  }

  async isRepo(): Promise<boolean> {
    const result = await this.git("rev-parse --is-inside-work-tree");
    return result.ok && result.output.trim() === "true";
  }

  async wip(label: string, seq: number): Promise<CheckpointRecord | null> {
    if (!(await this.isRepo())) return null;

    const add = await this.git("add -A");
    if (!add.ok) return null;

    // Protected paths are never staged; if they were already tracked, skip them.
    for (const path of this.protectedPaths) {
      await this.git(`reset -q -- "${path}"`);
    }

    // Untracked-but-excluded files (e.g. .agent/) must not count as work: asking
    // git to commit with nothing staged fails and would silently drop the
    // checkpoint. Only a real staged change is worth a commit.
    if (!(await this.hasStagedChanges())) return null;

    const commit = await this.git(`commit -q -m "wip: ${sanitize(label)} [seq ${seq}]" --no-verify`);
    if (!commit.ok) return null;

    const sha = await this.head();
    if (!sha) return null;

    const record: CheckpointRecord = { sha, kind: "wip", label, seq };
    this.records.push(record);
    return record;
  }

  async green(label: string, seq: number): Promise<CheckpointRecord | null> {
    if (!(await this.isRepo())) return null;

    const add = await this.git("add -A");
    if (!add.ok) return null;
    for (const path of this.protectedPaths) {
      await this.git(`reset -q -- "${path}"`);
    }

    const hasChanges = await this.hasStagedChanges();

    if (hasChanges) {
      const commit = await this.git(`commit -q -m "green: ${sanitize(label)} [seq ${seq}]" --no-verify`);
      if (!commit.ok) return null;
    }

    const sha = await this.head();
    if (!sha) return null;
    if (this.records.some((record) => record.sha === sha && record.kind === "green")) return null;

    // The tree at HEAD is now known good. Record it even when it already matched
    // a WIP commit: that is the point of "green" -- it marks the tree trusted,
    // which is what rollback targets. Leave a tag so the history is auditable.
    if (!hasChanges) await this.git(`tag -f pi-green-${seq} ${sha}`);

    const record: CheckpointRecord = { sha, kind: "green", label, seq };
    this.records.push(record);
    return record;
  }

  /** The commit the working tree is based on, for diffing a whole run. */
  async baseSha(): Promise<string | null> {
    return this.head();
  }

  async rollbackToGreen(): Promise<boolean> {
    const lastGreen = [...this.records].reverse().find((record) => record.kind === "green");
    if (!lastGreen) return false;
    const result = await this.git(`reset --hard ${lastGreen.sha}`);
    return result.ok;
  }

  history(): readonly CheckpointRecord[] {
    return this.records;
  }

  /** True when the index differs from HEAD (ignores untracked files). */
  private async hasStagedChanges(): Promise<boolean> {
    const diff = await this.git("diff --cached --quiet --exit-code");
    return !diff.ok;
  }

  private async head(): Promise<string | null> {
    const result = await this.git("rev-parse HEAD");
    return result.ok ? result.output.trim() : null;
  }
}

function sanitize(label: string): string {
  return label.replace(/["\r\n]/g, " ").slice(0, 120);
}

export { SAFE_POLICY as checkpointPolicy };