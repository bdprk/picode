/**
 * Compaction demo: a small window forces an automatic swap mid-run.
 * No /compact, no confirmation: the runtime measures after every turn.
 *
 * Real filesystem, real checks: the contract's criterion fails before the
 * repair and passes after it, so nothing here is a fake green.
 */

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ScriptStep } from "./adapters/fake/fake-model.js";
import { buildAutonomousSession } from "./app/compose.js";
import { DEFAULT_COMPACTION_POLICY, type CompactionPolicy } from "./core/compaction/policy.js";

const model = { provider: "fake", modelId: "fake-small", contextWindow: 6_000, maxOutputTokens: 600 };

const policy: CompactionPolicy = {
  ...DEFAULT_COMPACTION_POLICY,
  reserveTokens: 800,
  triggerRatio: 0.65,
  keepRecentTokens: 1_000,
  topVerbatimCap: 1_200,
};

const spec = Array.from(
  { length: 150 },
  (_, i) => `第 ${i + 1} 条：长文档是上下文的主要来源，压缩必须保证原始事件仍可回查。`,
).join("\n");

const check = "node -e \"process.exit(require('fs').existsSync('note.done')?0:1)\"";

const contract = {
  requirement: "read the spec and file the note marker",
  criteria: [{ id: "c1", check, expect: "exit code 0" }],
  frozenPaths: [],
};

const script: ScriptStep[] = [
  { kind: "tool", name: "contract_set", args: contract },
  { kind: "tool", name: "write", args: { path: "docs/spec.md", content: spec } },
  { kind: "tool", name: "read", path: "docs/spec.md" },
  { kind: "tool", name: "acceptance_run", args: {} },
  { kind: "tool", name: "memory_note", args: { note: "spec read; the long doc dominates the window" } },
  { kind: "tool", name: "write", args: { path: "note.done", content: "noted\n" } },
  { kind: "tool", name: "acceptance_run", args: {} },
  { kind: "respond", text: "done: note filed after auto compaction" },
];

async function main(): Promise<void> {
  const cwd = mkdtempSync(join(tmpdir(), "pi-compaction-"));
  const { session, log } = await buildAutonomousSession({
    cwd,
    modelInfo: model,
    policy,
    script,
    // Keep the long read inline so this demo exercises the compaction path;
    // offload is demonstrated by the unit tests and the other demos.
    offloadPolicy: { offloadChars: Number.MAX_SAFE_INTEGER, keepChars: 1_200 },
  });

  const outcome = await session.prompt("阅读规范并记一条笔记");
  console.log("outcome:", outcome);
  console.log("status:", await session.status());
  console.log("\n" + session.handoff());

  console.log("\n--- events ---");
  for (const event of log.all()) {
    let detail = "";
    if (event.type === "compaction_committed") detail = ` frozenUpTo=${event.frozenUpTo}`;
    if (event.type === "output_offloaded") detail = ` ${event.omittedChars} chars offloaded`;
    if (event.type === "tool_completed") detail = ` ${event.status}`;
    console.log(`${String(event.seq).padStart(3)} ${event.type}${detail}`);
  }

  console.log("\neval:", session.evaluate());
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});