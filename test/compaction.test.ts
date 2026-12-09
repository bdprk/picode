import assert from "node:assert/strict";
import { test } from "node:test";

import type { ShardKind } from "../src/core/compaction/view.js";
import { decideCompaction, composeSummary, isSummarizable } from "../src/core/compaction/coordinator.js";
import { allocateBudget, DEFAULT_COMPACTION_POLICY } from "../src/core/compaction/policy.js";
import { CompactionService, prefixFromLog } from "../src/runtime/compaction-service.js";
import { InMemoryRunLog } from "../src/runtime/in-memory-log.js";
import { InMemorySidecarStore } from "../src/adapters/fake/in-memory-ports.js";
import { FakeSummarizer } from "../src/adapters/fake/fake-summarizer.js";

// Use a realistic window: on a tiny model the reserve alone zeroes the budget,
// which makes threshold assertions meaningless.
const budget = allocateBudget({ contextWindow: 100_000, maxOutputTokens: 4_000 }, DEFAULT_COMPACTION_POLICY);

test("pure decision: precompute at the lead threshold, commit at the trigger", () => {
  assert.deepEqual(decideCompaction({ tokens: 0, phase: "idle" }, budget), { action: "none" });
  assert.deepEqual(
    decideCompaction({ tokens: budget.precomputeAtTokens, phase: "idle" }, budget),
    { action: "precompute" },
  );
  assert.deepEqual(
    decideCompaction({ tokens: budget.precomputeAtTokens, phase: "precomputing" }, budget),
    { action: "none" },
  );
  assert.deepEqual(
    decideCompaction({ tokens: budget.triggerAtTokens, phase: "ready" }, budget),
    { action: "commit" },
  );
  assert.deepEqual(
    decideCompaction({ tokens: budget.triggerAtTokens, phase: "precomputing" }, budget),
    { action: "await-then-commit" },
  );
  // A committed checkpoint must still be able to start a new cycle; otherwise a
  // long session would compact exactly once.
  assert.deepEqual(
    decideCompaction({ tokens: budget.triggerAtTokens, phase: "committed" }, budget),
    { action: "precompute-then-commit" },
  );
});

test("composeSummary marks missing shards explicitly", () => {
  const text = composeSummary(
    { intent_progress: "did the thing", code_errors: "", user_verbatim: "said the thing" },
    { intent_progress: "ok", code_errors: "failed", user_verbatim: "ok" },
  );
  assert.ok(text.includes("## Intent & Progress"));
  assert.ok(text.includes("did the thing"));
  assert.ok(text.includes("(not captured)"));
  assert.ok(text.includes("code_errors"));
});

test("only conversation content is summarizable", () => {
  assert.equal(isSummarizable("user_message"), true);
  assert.equal(isSummarizable("tool_completed"), true);
  assert.equal(isSummarizable("compaction_committed"), false);
  assert.equal(isSummarizable("context_view_swapped"), false);
  assert.equal(isSummarizable("run_started"), false);
});

function service(log: InMemoryRunLog, fail: ShardKind[] = []) {
  return new CompactionService({
    runId: "r",
    log,
    budget,
    policy: DEFAULT_COMPACTION_POLICY,
    summarizer: new FakeSummarizer(fail),
    sidecar: new InMemorySidecarStore(),
    clock: () => 1,
  });
}

async function seed(log: InMemoryRunLog, from: number, to: number): Promise<void> {
  for (let i = from; i <= to; i++) {
    await log.append({ type: "user_message", runId: "r", ts: i, text: `message ${i}` });
  }
}

test("auto precompute freezes a watermark; late events are not claimed", async () => {
  const log = new InMemoryRunLog();
  await seed(log, 1, 10);
  const svc = service(log);

  assert.equal(await svc.onContextMeasured(budget.precomputeAtTokens), false);
  assert.equal(svc.status, "precomputing");

  await log.append({ type: "user_message", runId: "r", ts: 11, text: "late arrival" });

  // A commit waits for a phase boundary; finishing a subtask is one.
  await log.append({
    type: "task_updated",
    runId: "r",
    ts: 12,
    ledger: {
      requirement: "x",
      subtasks: [{ id: "s1", goal: "g", status: "done", touchedFiles: [] }],
      constraints: [],
      openQuestions: [],
    },
  });

  assert.equal(await svc.onContextMeasured(budget.triggerAtTokens), true);
  // The watermark covers content events only: the ledger snapshot is bookkeeping,
  // not conversation, so 10 (the last user message) is the correct boundary.
  assert.equal(svc.activePrefix?.frozenUpTo, 10, "bookkeeping events are not summarized");
});

test("all shards failing leaves the service idle, no hollow summary", async () => {
  const log = new InMemoryRunLog();
  await seed(log, 1, 4);
  const svc = service(log, ["intent_progress", "code_errors", "user_verbatim"]);
  assert.equal(await svc.compactNow({ reason: "manual" }), false);
  assert.equal(svc.activePrefix, null);
  assert.equal(svc.describeEmpty(), "every shard failed (shard intent_progress failed)");
});

test("shards that return only whitespace are named as empty output, not failure", async () => {
  const log = new InMemoryRunLog();
  await seed(log, 1, 3);
  const svc = new CompactionService({
    runId: "r",
    log,
    budget,
    policy: DEFAULT_COMPACTION_POLICY,
    summarizer: { summarize: async () => "   " },
    sidecar: new InMemorySidecarStore(),
    clock: () => 1,
  });
  assert.equal(await svc.compactNow({ reason: "manual" }), false);
  assert.equal(svc.describeEmpty(), "all shards produced no output");
});

test("a shard that outlives the deadline is reported as a failure", async () => {
  const log = new InMemoryRunLog();
  await seed(log, 1, 3);
  const svc = new CompactionService({
    runId: "r",
    log,
    budget,
    policy: DEFAULT_COMPACTION_POLICY,
    summarizer: {
      summarize: (_kind, _events, signal) =>
        new Promise<string>((_resolve, reject) => {
          signal.addEventListener(
            "abort",
            () => reject(new Error("the operation was aborted due to timeout")),
            { once: true },
          );
        }),
    },
    sidecar: new InMemorySidecarStore(),
    clock: () => 1,
    shardTimeoutMs: 1,
  });
  assert.equal(await svc.compactNow({ reason: "manual" }), false);
  assert.match(svc.describeEmpty(), /every shard failed \(.*aborted/);
});

test("an empty frozen slice says why there was nothing to compact", async () => {
  const log = new InMemoryRunLog();
  await log.append({ type: "run_started", runId: "r", ts: 1, taskId: "t" });
  const svc = service(log);
  assert.equal(await svc.compactNow({ reason: "manual" }), false);
  assert.equal(svc.activePrefix, null);
  assert.equal(svc.describeEmpty(), "no summarizable events in the frozen slice");
});

test("manual compaction works below every threshold and covers only new events", async () => {
  const log = new InMemoryRunLog();
  await seed(log, 1, 5);
  const svc = service(log);

  assert.equal(await svc.compactNow({ reason: "manual" }), true);
  const first = svc.activePrefix?.frozenUpTo;
  assert.equal(first, 5);

  await seed(log, 6, 8);
  assert.equal(await svc.compactNow({ reason: "manual" }), true);
  const second = svc.activePrefix?.frozenUpTo ?? 0;
  assert.ok(second > (first ?? 0), "watermark advances, never regresses");

  const commits = log.all().filter((event) => event.type === "compaction_committed");
  assert.equal(commits.length, 2);
  assert.deepEqual(commits.map((event) => event.reason), ["manual", "manual"]);
});

test("repeated compaction never re-summarizes the already-frozen prefix", async () => {
  const log = new InMemoryRunLog();
  await seed(log, 1, 4);
  const summarizer = new FakeSummarizer();
  const svc = new CompactionService({
    runId: "r",
    log,
    budget,
    policy: DEFAULT_COMPACTION_POLICY,
    summarizer,
    sidecar: new InMemorySidecarStore(),
  });

  await svc.compactNow({ reason: "manual" });
  await seed(log, 5, 6);
  await svc.compactNow({ reason: "manual" });

  // 2 compactions x 3 shards, and the second pass sees only seq 5-6.
  assert.equal(summarizer.calls.length, 6);
});

test("prefixFromLog replays the last commit for session resume", async () => {
  const log = new InMemoryRunLog();
  await seed(log, 1, 3);
  await service(log).compactNow({ reason: "manual" });

  const replayed = prefixFromLog(log.all());
  assert.equal(replayed?.frozenUpTo, 3);
  assert.ok((replayed?.summary ?? "").length > 0);
  assert.ok((replayed?.sidecarPath ?? "").length > 0);
});

test("a long session compacts more than once", async () => {
  const log = new InMemoryRunLog();
  await seed(log, 1, 3);
  const svc = new CompactionService({
    runId: "r",
    log,
    budget,
    policy: { ...DEFAULT_COMPACTION_POLICY, growthStepTokens: 1 },
    summarizer: new FakeSummarizer(),
    sidecar: new InMemorySidecarStore(),
  });

  assert.equal(await svc.compactNow({ reason: "manual" }), true);
  svc.notePostSwapTokens(10);

  await seed(log, 4, 6);
  assert.equal(await svc.onContextMeasured(50), true, "second cycle must commit");
  assert.equal(log.all().filter((event) => event.type === "compaction_committed").length, 2);
});

test("a second trigger does not commit twice", async () => {
  const log = new InMemoryRunLog();
  await seed(log, 1, 4);
  const svc = service(log);

  // Emergency commit: already above the usable ceiling, so waiting is fatal.
  assert.equal(await svc.onContextMeasured(budget.usableTokens + 1), true);
  assert.equal(await svc.onContextMeasured(budget.usableTokens + 1), false);
});
test("growth since the last swap triggers a fold on a large window", async () => {
  const log = new InMemoryRunLog();
  await seed(log, 1, 3);
  const svc = new CompactionService({
    runId: "r",
    log,
    budget,
    policy: { ...DEFAULT_COMPACTION_POLICY, growthStepTokens: 100 },
    summarizer: new FakeSummarizer(),
    sidecar: new InMemorySidecarStore(),
  });

  await svc.compactNow({ reason: "manual" });
  svc.notePostSwapTokens(10);
  await seed(log, 4, 6);

  // 10 + 100 growth step = 110; the measured size must exceed that.
  const swapped = await svc.onContextMeasured(500);
  assert.equal(swapped, true);
});
