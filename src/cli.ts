/**
 * Text command surface.
 *
 *   <text>            send a prompt
 *   /compact [focus]  manual compaction
 *   /status           context size, anchor, watermark
 *   /eval             behavioural checks over the recorded trace
 *   /handoff          final report
 *   /quit
 */

import { createInterface } from "node:readline/promises";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ScriptStep } from "./adapters/fake/fake-model.js";
import { buildAutonomousSession } from "./app/compose.js";
import { DEFAULT_COMPACTION_POLICY, type CompactionPolicy } from "./core/compaction/policy.js";

const model = { provider: "fake", modelId: "fake-small", contextWindow: 12_000, maxOutputTokens: 1_000 };

const policy: CompactionPolicy = {
  ...DEFAULT_COMPACTION_POLICY,
  reserveTokens: 800,
  triggerRatio: 0.8,
  keepRecentTokens: 1_500,
  topVerbatimCap: 2_000,
};

const check = "node -e \"process.exit(require('fs').existsSync('cli.done')?0:1)\"";

const script: ScriptStep[] = [
  {
    kind: "tool",
    name: "contract_set",
    args: {
      requirement: "fix the failing test",
      criteria: [{ id: "c1", check, expect: "exit code 0" }],
      assumptions: ["keep the public API"],
    },
  },
  { kind: "tool", name: "read", path: "docs/cn-spec.md" },
  { kind: "tool", name: "acceptance_run", args: {} },
  { kind: "tool", name: "write", args: { path: "cli.done", content: "done\n" } },
  { kind: "tool", name: "acceptance_run", args: {} },
  { kind: "respond", text: "done: red first, then green" },
];

async function main(): Promise<void> {
  const cwd = await mkdtemp(join(tmpdir(), "pi-session-"));
  const { session } = await buildAutonomousSession({ cwd, modelInfo: model, policy, script });

  const handle = async (line: string): Promise<boolean> => {
    if (line === "/quit") return false;
    if (line.startsWith("/compact")) {
      const focus = line.slice("/compact".length).trim();
      const result = await session.compact(focus || undefined);
      console.log(result.compacted ? `compacted up to seq ${result.frozenUpTo}` : "nothing to compact");
      return true;
    }
    if (line === "/status") {
      console.log(await session.status());
      return true;
    }
    if (line === "/eval") {
      const report = session.evaluate();
      console.log(`passed: ${report.passed.map((item) => item.id).join(", ") || "(none)"}`);
      console.log(`failed: ${report.failed.map((item) => `${item.id}: ${item.detail ?? ""}`).join(" | ") || "(none)"}`);
      return true;
    }
    if (line === "/handoff") {
      console.log(session.handoff());
      return true;
    }
    if (line === "/rollback") {
      const restored = await session.rollback();
      console.log(restored ? "restored the last green checkpoint" : "no green checkpoint to restore");
      return true;
    }
    console.log(await session.prompt(line));
    return true;
  };

  console.log("commands: <text> | /compact [focus] | /status | /eval | /handoff | /rollback | /quit");

  if (!process.stdin.isTTY) {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
    for (const line of Buffer.concat(chunks).toString("utf8").split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (!(await handle(trimmed))) break;
    }
    return;
  }

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  for (;;) {
    let raw: string;
    try {
      raw = await rl.question("> ");
    } catch {
      break;
    }
    if (!(await handle(raw.trim()))) break;
  }
  rl.close();
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});