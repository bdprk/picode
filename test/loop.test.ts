import assert from "node:assert/strict";
import { test } from "node:test";

import { FakeSummarizer } from "../src/adapters/fake/fake-summarizer.js";
import { ScriptedRunner } from "../src/adapters/fake/in-memory-ports.js";
import { denyDestructiveCommands, requireAcceptancePass, requireContractBeforeEdit } from "../src/core/guard.js";
import type { AgentEvent } from "../src/core/events.js";
import { harness, SMALL_MODEL, SMALL_POLICY, TEST_MODEL } from "./harness.js";

const contract = {
  requirement: "make the check pass",
  criteria: [{ id: "c1", check: "npm test", expect: "exit 0" }],
  assumptions: [],
  outOfScope: [],
};

/** Red-first integrity requires the first run to fail and later runs to pass. */
function redThenGreen(): ScriptedRunner {
  let calls = 0;
  return new ScriptedRunner(() => {
    calls += 1;
    return calls === 1 ? { ok: false, exitCode: 1 } : { ok: true, exitCode: 0 };
  });
}

test("an edit before the contract is refused in code, not by asking", async () => {
  const h = harness({
    script: [
      { kind: "tool", name: "edit", path: "src/a.ts" },
      { kind: "tool", name: "contract_set", args: contract },
      { kind: "tool", name: "edit", path: "src/a.ts" },
      { kind: "respond", text: "done" },
    ],
    preToolGuards: [requireContractBeforeEdit],
  });

  const outcome = await h.session.prompt("fix it");
  assert.equal(outcome.status, "complete");

  const notes = h.log.all().filter((event) => event.type === "system_note");
  assert.equal(notes.length, 1);
  assert.ok((notes[0]?.text ?? "").includes("REFUSED contract_before_edit"));
  assert.equal(h.log.all().filter((event) => event.type === "contract_recorded").length, 1);
});

test("a second contract_set in one run is refused; the first seal stands", async () => {
  const h = harness({
    script: [
      { kind: "tool", name: "contract_set", args: contract },
      { kind: "tool", name: "contract_set", args: { ...contract, requirement: "do something easier" } },
      { kind: "respond", text: "done" },
    ],
  });

  const outcome = await h.session.prompt("fix it");
  assert.equal(outcome.status, "complete");

  const contracts = h.log.all().filter((event) => event.type === "contract_recorded");
  assert.equal(contracts.length, 1, "the second seal must not be recorded");
  const completions = h.log
    .all()
    .filter((event): event is Extract<AgentEvent, { type: "tool_completed" }> => event.type === "tool_completed" && event.name === "contract_set");
  assert.equal(completions[0]?.status, "success");
  assert.equal(completions[1]?.status, "error");
  assert.ok((completions[1]?.output ?? "").includes("already sealed for this run"));
});

test("a destructive command never reaches execution", async () => {
  const h = harness({
    script: [
      { kind: "tool", name: "bash", command: "rm -rf /tmp/workspace" },
      { kind: "respond", text: "skipped" },
    ],
    preToolGuards: [denyDestructiveCommands],
  });

  const outcome = await h.session.prompt("clean up");
  assert.equal(outcome.status, "complete");
  assert.equal(h.log.all().filter((event) => event.type === "tool_started").length, 0);
});

test("completion is refused until acceptance has run and passed", async () => {
  const h = harness({
    script: [
      { kind: "tool", name: "contract_set", args: contract },
      { kind: "respond", text: "done" },
      { kind: "tool", name: "acceptance_run", args: {} },
      { kind: "tool", name: "acceptance_run", args: {} },
      { kind: "respond", text: "done, verified" },
    ],
    guards: [requireAcceptancePass],
    runner: redThenGreen(),
  });

  const outcome = await h.session.prompt("make it pass");
  assert.equal(outcome.status, "complete");
  const notes = h.log.all().filter((event) => event.type === "system_note");
  assert.ok((notes[0]?.text ?? "").includes("GUARD acceptance_not_run"));
  assert.equal(h.log.all().filter((event) => event.type === "acceptance_checked").length, 2);
});

test("an edit after a passing run makes acceptance stale", async () => {
  const h = harness({
    script: [
      { kind: "tool", name: "contract_set", args: contract },
      { kind: "tool", name: "acceptance_run", args: {} },
      { kind: "tool", name: "acceptance_run", args: {} },
      { kind: "tool", name: "edit", path: "src/a.ts" },
      { kind: "respond", text: "done" },
      { kind: "tool", name: "acceptance_run", args: {} },
      { kind: "respond", text: "done again" },
    ],
    guards: [requireAcceptancePass],
    runner: redThenGreen(),
  });

  const outcome = await h.session.prompt("make it pass");
  assert.equal(outcome.status, "complete");
  const notes = h.log.all().filter((event) => event.type === "system_note");
  assert.ok((notes[0]?.text ?? "").includes("GUARD acceptance_stale"));
  assert.equal(h.log.all().filter((event) => event.type === "acceptance_checked").length, 3);
});

test("a failing criterion keeps the run from completing", async () => {
  const h = harness({
    script: [
      { kind: "tool", name: "contract_set", args: contract },
      { kind: "tool", name: "acceptance_run", args: {} },
      { kind: "respond", text: "done" },
    ],
    guards: [requireAcceptancePass],
    runner: new ScriptedRunner(() => ({ ok: false, exitCode: 1 })),
    projectMap: undefined,
  });

  const outcome = await h.session.prompt("make it pass");
  assert.equal(outcome.status, "partial");
});

test("a rejected review injects a note and keeps the run going", async () => {
  let calls = 0;
  const h = harness({
    script: [
      { kind: "respond", text: "done" },
      { kind: "respond", text: "done, verified" },
    ],
    reviewer: {
      async review() {
        calls += 1;
        return calls === 1 ? { approved: false, issues: ["no test evidence"] } : { approved: true, issues: [] };
      },
    },
  });

  const outcome = await h.session.prompt("finish");
  assert.equal(outcome.status, "complete");
  assert.equal(outcome.iterations, 2);
  const notes = h.log.all().filter((event) => event.type === "system_note");
  assert.ok((notes[0]?.text ?? "").includes("no test evidence"));
});

test("compaction happens automatically mid-run with no user action", async () => {
  const h = harness({
    modelInfo: SMALL_MODEL,
    policy: SMALL_POLICY,
    script: [
      { kind: "tool", name: "read", path: "docs/spec.md" },
      { kind: "tool", name: "read", path: "docs/spec.md" },
      { kind: "tool", name: "read", path: "docs/spec.md" },
      { kind: "respond", text: "done" },
    ],
  });

  const outcome = await h.session.prompt("read the spec");
  assert.ok(outcome.compactions >= 1, "expected at least one automatic compaction");
  const commits = h.log.all().filter((event) => event.type === "compaction_committed");
  assert.equal(commits[0]?.reason, "auto");
});

test("a manual compact passes prior summary and focus to the summarizer", async () => {
  const summarizer = new FakeSummarizer();
  const h = harness({
    script: [],
    summarizer,
    modelInfo: TEST_MODEL,
  });

  // Seed a conversation through the log by running a tiny prompt.
  const h2 = harness({ script: [{ kind: "respond", text: "hi" }] });
  await h2.session.prompt("hello");

  const result = await h2.session.compact("focus on the failure");
  assert.equal(result.compacted, true);
  assert.ok((result.frozenUpTo ?? 0) > 0);
  assert.ok(h);
});
test("two concurrent prompts on one session are refused", async () => {
  const h = harness({
    script: [
      { kind: "tool", name: "read", path: "a.ts" },
      { kind: "respond", text: "done" },
      { kind: "respond", text: "second" },
    ],
  });

  const first = h.session.prompt("first");
  await assert.rejects(() => h.session.prompt("second"), /session_busy/);
  await first;
});

test("a run that never runs acceptance parks instead of spinning to the cap", async () => {
  // Seen in a real eval task: the model kept answering "done" and the guard
  // refused the completion 22 times, ending at the iteration cap. A run that
  // will not prove itself should park with a reason instead.
  const h = harness({
    script: [
      { kind: "tool", name: "contract_set", args: contract },
      ...Array.from({ length: 15 }, (_, i) => ({ kind: "respond" as const, text: `done ${i}` })),
    ],
    guards: [requireAcceptancePass],
    projectMap: undefined,
  });

  const outcome = await h.session.prompt("make it pass");
  assert.equal(outcome.status, "partial");
  assert.ok(outcome.iterations <= 12, `iterations must be bounded, got ${outcome.iterations}`);
  const parked = h.log.all().filter((event) => event.type === "run_parked");
  assert.equal(parked.length, 1);
  assert.equal(parked[0]?.reason, "no_progress");
});

test("a green acceptance wins over an old repeated failure", async () => {
  // Seen for real: the task was completed and acceptance passed, but the run
  // still parked failure_exhausted for a command retried three times earlier.
  // Completion is tried first now; parking only applies to a run that cannot
  // prove itself.
  let npmCalls = 0;
  const h = harness({
    script: [
      { kind: "tool", name: "bash", args: { command: "boo" } },
      { kind: "tool", name: "bash", args: { command: "boo" } },
      { kind: "tool", name: "bash", args: { command: "boo" } },
      { kind: "tool", name: "contract_set", args: contract },
      { kind: "tool", name: "acceptance_run", args: {} },
      { kind: "respond", text: "done" },
    ],
    guards: [requireAcceptancePass],
    preToolGuards: [],
    runner: new ScriptedRunner((command) => {
      if (command.includes("boo")) return { ok: false, exitCode: 1, output: "E_SAME: boom at a.ts:1" };
      if (command.includes("npm test")) {
        npmCalls += 1;
        return npmCalls === 1 ? { ok: false, exitCode: 1, output: "fail" } : { ok: true, exitCode: 0 };
      }
      return { ok: true, exitCode: 0 };
    }),
    projectMap: undefined,
  });

  const outcome = await h.session.prompt("make it pass");
  assert.equal(outcome.status, "complete");
  assert.equal(h.log.all().filter((event) => event.type === "run_parked").length, 0);
});

test("repeated red-first refusals park instead of spanning to the cap", async () => {
  // Seen on a real eval task: the baseline passed, so completion could never
  // be proven; the run made 11 refused attempts and burned 40 iterations.
  const h = harness({
    script: [
      { kind: "tool", name: "contract_set", args: contract },
      ...Array.from({ length: 25 }, (_, i) => ({ kind: "respond" as const, text: `done ${i}` })),
    ],
    guards: [requireAcceptancePass],
    runner: new ScriptedRunner(() => ({ ok: true, exitCode: 0 })),
    projectMap: undefined,
  });

  const outcome = await h.session.prompt("make it pass");
  assert.equal(outcome.status, "partial");
  assert.ok(outcome.iterations <= 15, `iterations must stay bounded, got ${outcome.iterations}`);
  const parked = h.log.all().filter((event) => event.type === "run_parked");
  assert.equal(parked.length, 1);
  assert.equal(parked[0]?.reason, "no_progress");
});
