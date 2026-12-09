/**
 * Long-task demo: fully autonomous, no prompts, no confirmations.
 *
 * Real filesystem, real shell. The agent writes an acceptance contract, proves
 * the checks fail first (red), repairs the code, then proves they pass (green).
 * The run ends with a handoff report.
 */

import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ScriptStep } from "./adapters/fake/fake-model.js";
import { buildAutonomousSession } from "./app/compose.js";
import { DEFAULT_COMPACTION_POLICY, type CompactionPolicy } from "./core/compaction/policy.js";

const model = { provider: "fake", modelId: "fake-small", contextWindow: 6_000, maxOutputTokens: 600 };

const policy: CompactionPolicy = {
  ...DEFAULT_COMPACTION_POLICY,
  reserveTokens: 800,
  triggerRatio: 0.7,
  keepRecentTokens: 1_200,
  topVerbatimCap: 1_500,
};

const spec = Array.from(
  { length: 80 },
  (_, i) => `第 ${i + 1} 条：运行时必须以追加写入的事件日志作为唯一事实来源，任何视图都只能是投影。`,
).join("\n");

const checkCommand = "node -e \"process.exit(require('fs').existsSync('fix.done')?0:1)\"";

const contract = {
  requirement: "fix the failing watermark test without changing tool order",
  criteria: [{ id: "c1", check: checkCommand, expect: "exit code 0" }],
  assumptions: ["the public API stays unchanged", "tool ordering is preserved"],
  outOfScope: ["documentation updates"],
  frozenPaths: ["acceptance/"],
};

const script: ScriptStep[] = [
  { kind: "tool", name: "contract_set", args: contract },
  { kind: "tool", name: "task_add", args: { id: "s1", goal: "read the spec and repair the watermark check" } },
  { kind: "tool", name: "write", args: { path: "docs/cn-spec.md", content: spec } },
  { kind: "tool", name: "read", path: "docs/cn-spec.md" },
  { kind: "tool", name: "acceptance_run", args: {} },
  { kind: "tool", name: "write", args: { path: "fix.done", content: "repair applied\n" } },
  { kind: "tool", name: "task_update", args: { id: "s1", status: "done" } },
  { kind: "tool", name: "acceptance_run", args: {} },
  { kind: "respond", text: "done: red first, then green; ledger complete" },
];

async function main(): Promise<void> {
  const cwd = mkdtempSync(join(tmpdir(), "pi-long-task-"));
  const { session, log } = await buildAutonomousSession({ cwd, modelInfo: model, policy, script });

  const outcome = await session.prompt(contract.requirement);
  console.log("outcome:", outcome);
  console.log("\n" + session.handoff());

  console.log("\n--- events ---");
  for (const event of log.all()) {
    let detail = "";
    if (event.type === "tool_completed") {
      detail = ` ${event.status} ${event.output.slice(0, 60).replace(/\n/g, " ")}`;
    } else if (event.type === "system_note") {
      detail = ` ${event.text.slice(0, 90)}`;
    } else if (event.type === "tool_started") {
      detail = ` ${event.name}`;
    } else if (event.type === "output_offloaded") {
      detail = ` ${event.omittedChars} chars -> ${event.path}`;
    }
    console.log(`${String(event.seq).padStart(3)} ${event.type}${detail}`);
  }

  try {
    console.log("\nfix.done:", readFileSync(join(cwd, "fix.done"), "utf8").trim());
  } catch {
    console.log("\nfix.done was never created");
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});