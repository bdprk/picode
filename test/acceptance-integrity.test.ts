import assert from "node:assert/strict";
import { test } from "node:test";

import {
  alreadySatisfiedAtBase,
  auditContract,
  detectTampering,
  hashContract,
  redFirstEvidence,
  sealContract,
} from "../src/core/acceptance-integrity.js";
import { requireAcceptancePass, requireFrozenAcceptancePaths, requireIntactContract } from "../src/core/guard.js";
import type { AgentEvent } from "../src/core/events.js";
import { harness } from "./harness.js";
import { ScriptedRunner } from "../src/adapters/fake/in-memory-ports.js";

const criteria = [{ id: "c1", check: "npm test", expect: "exit 0" }];

function contractEvent(seq: number, contract: unknown): AgentEvent {
  return { runId: "r", seq, ts: seq, type: "contract_recorded", contract };
}

function checkEvent(seq: number, ok: boolean): AgentEvent {
  return {
    runId: "r",
    seq,
    ts: seq,
    type: "acceptance_checked",
    results: [{ id: "c1", check: "npm test", ok, output: ok ? "pass" : "fail" }],
  };
}

test("sealing is stable and changes when criteria change", () => {
  const a = sealContract({ requirement: "fix it", criteria });
  const b = sealContract({ requirement: "fix it", criteria: [...criteria].reverse() });
  assert.equal(a.seal, b.seal, "order must not matter");

  const changed = sealContract({ requirement: "fix it", criteria: [{ ...criteria[0]!, check: "npm run test2" }] });
  assert.notEqual(a.seal, changed.seal);
  assert.equal(a.initialExpectation, "red", "red-first is the default");
});

test("a contract edited after sealing fails the audit until it is re-sealed", () => {
  const sealed = sealContract({ requirement: "fix it", criteria });
  const tampered = { ...sealed, requirement: "do something easier" };
  const events = [contractEvent(1, tampered)];

  const audit = auditContract(events);
  assert.equal(audit.ok, false);
  assert.ok(audit.problems.some((problem) => problem.includes("changed after sealing")));

  // A revision must re-seal the new content, not merely announce itself:
  // the audit always judges the latest recorded contract.
  const resealed = { ...tampered, seal: hashContract(tampered) };
  const revised: AgentEvent[] = [
    ...events,
    { runId: "r", seq: 2, ts: 2, type: "contract_revised", reason: "requirement narrowed by user", seal: resealed.seal },
    contractEvent(3, resealed),
  ];
  assert.equal(auditContract(revised).ok, true);
});

test("declaring red-first not applicable requires a written reason", () => {
  const sealed = sealContract({ requirement: "refactor", criteria, initialExpectation: "na", expectationReason: "refactor, no behavioural change" });
  assert.equal(auditContract([contractEvent(1, sealed)]).ok, true);

  const noReason = sealContract({ requirement: "refactor", criteria, initialExpectation: "na" });
  assert.equal(auditContract([contractEvent(1, noReason)]).ok, false);
});

test("acceptance recorded before a new seal does not satisfy the new contract", () => {
  // The log is per repository: a fresh run re-seals the contract. A green
  // result recorded under the previous seal must not leak into the new one.
  const sealed = sealContract({ requirement: "fix it", criteria });
  const events: AgentEvent[] = [
    contractEvent(1, sealed),
    checkEvent(2, true),
    contractEvent(3, sealed),
  ];
  const verdict = requireAcceptancePass(events);
  assert.equal(verdict?.code, "acceptance_stale");
});

test("a green from an earlier run does not prove the current run", () => {
  // A new invocation in the same repo must re-run acceptance even when it
  // believes nothing changed: the tree may have moved outside the harness.
  const sealed = sealContract({ requirement: "fix it", criteria });
  const events: AgentEvent[] = [
    { runId: "r", seq: 1, ts: 1, type: "run_started", taskId: "old" },
    contractEvent(2, sealed),
    checkEvent(3, true),
    { runId: "r", seq: 4, ts: 4, type: "run_started", taskId: "new" },
  ];
  const verdict = requireAcceptancePass(events);
  assert.equal(verdict?.code, "acceptance_stale");
});

test("red-first requires the first acceptance run to fail", () => {
  const sealed = sealContract({ requirement: "fix it", criteria });
  const passedFirst = redFirstEvidence([contractEvent(1, sealed), checkEvent(2, true)]);
  assert.equal(passedFirst.ok, false);
  assert.ok(passedFirst.detail.includes("passed before any change"));

  const failedFirst = redFirstEvidence([contractEvent(1, sealed), checkEvent(2, false), checkEvent(3, true)]);
  assert.equal(failedFirst.ok, true);

  const neverRun = redFirstEvidence([contractEvent(1, sealed)]);
  assert.equal(neverRun.ok, false);
});

test("red-first is waived when the contract declares a reason", () => {
  const sealed = sealContract({
    requirement: "add a new flag",
    criteria,
    initialExpectation: "na",
    expectationReason: "the feature does not exist yet, so there is nothing to fail",
  });
  assert.equal(redFirstEvidence([contractEvent(1, sealed)]).ok, true);
});

test("tampering detection catches deletes, skips, and tautologies", () => {
  const before = {
    "acceptance/a.test.ts": "test('x', () => { expect(add(1,1)).toBe(2); });\ntest('y', () => { expect(true).toBe(true); });",
    "acceptance/gone.test.ts": "test('z', () => {});",
  };
  const after = {
    "acceptance/a.test.ts": "test.skip('x', () => { assert(true); });",
  };

  const findings = detectTampering(before, after);
  const labels = findings.map((finding) => finding.label).join(" | ");
  assert.ok(labels.includes("acceptance file deleted"));
  assert.ok(labels.includes("tests removed"));
  assert.ok(labels.includes("skip"));
});

test("clean diffs produce no tampering findings", () => {
  const before = { "acceptance/a.test.ts": "test('x', () => { expect(add(1,1)).toBe(2); });" };
  const after = { "acceptance/a.test.ts": "test('x', () => { expect(add(1,1)).toBe(2); });\ntest('y', () => { expect(add(2,2)).toBe(4); });" };
  assert.deepEqual(detectTampering(before, after), []);
});

test("editing a frozen acceptance path is refused without a revision", () => {
  const sealed = sealContract({
    requirement: "fix it",
    criteria,
    frozenPaths: ["acceptance/a.test.ts"],
  });
  const events = [contractEvent(1, sealed)];
  const intent = { name: "edit", arguments: { path: "acceptance/a.test.ts" } };

  assert.equal(requireFrozenAcceptancePaths(events, intent)?.code, "frozen_acceptance_path");

  const withRevision: AgentEvent[] = [
    ...events,
    { runId: "r", seq: 2, ts: 2, type: "contract_revised", reason: "test was wrong", seal: sealed.seal },
  ];
  assert.equal(requireFrozenAcceptancePaths(withRevision, intent), null);
});

test("an intact contract passes the edit-time guard", () => {
  const sealed = sealContract({ requirement: "fix it", criteria });
  const events = [contractEvent(1, sealed)];
  assert.equal(requireIntactContract(events, { name: "edit", arguments: { path: "src/a.ts" } }), null);

  const tampered = [{ ...contractEvent(1, sealed), contract: { ...sealed, requirement: "weakened" } } as AgentEvent];
  assert.equal(requireIntactContract(tampered, { name: "edit", arguments: { path: "src/a.ts" } })?.code, "contract_tampered");
});

test("a run whose first acceptance passed cannot complete", async () => {
  const h = harness({
    script: [
      { kind: "tool", name: "contract_set", args: { requirement: "fix it", criteria } },
      { kind: "tool", name: "acceptance_run", args: {} },
      { kind: "respond", text: "done" },
    ],
    guards: [requireAcceptancePass],
    runner: new ScriptedRunner(() => ({ ok: true, exitCode: 0 })),
  });

  const outcome = await h.session.prompt("fix it");
  assert.equal(outcome.status, "partial");
  const notes = h.log.all().filter((event) => event.type === "system_note");
  assert.ok((notes[0]?.text ?? "").includes("red_first_missing"));
});

test("contract_revise records a reason and reseals", async () => {
  const h = harness({
    script: [
      { kind: "tool", name: "contract_set", args: { requirement: "fix it", criteria } },
      {
        kind: "tool",
        name: "contract_revise",
        args: {
          reason: "add a unit-test check alongside the original",
          criteria: [
            { id: "c1", check: "npm test", expect: "exit 0" },
            { id: "c2", check: "npm run test:unit", expect: "exit 0" },
          ],
        },
      },
      { kind: "respond", text: "done" },
    ],
  });

  await h.session.prompt("fix it");
  const revised = h.log.all().filter((event) => event.type === "contract_revised");
  assert.equal(revised.length, 1);
  assert.ok((revised[0]?.reason ?? "").includes("add a unit-test check"));

  const contracts = h.log.all().filter((event) => event.type === "contract_recorded");
  assert.equal(contracts.length, 2);
  const latest = contracts[1]?.type === "contract_recorded" ? (contracts[1].contract as { criteria: Array<{ check: string }> }) : null;
  assert.deepEqual(latest?.criteria.map((criterion) => criterion.check), ["npm test", "npm run test:unit"]);
});

test("contract_revise without a reason is rejected", async () => {
  const h = harness({
    script: [
      { kind: "tool", name: "contract_set", args: { requirement: "fix it", criteria } },
      { kind: "tool", name: "contract_revise", args: {} },
      { kind: "respond", text: "done" },
    ],
  });

  await h.session.prompt("fix it");
  assert.equal(h.log.all().filter((event) => event.type === "contract_revised").length, 0);
});

test("a revision that removes or changes a criterion is rejected", async () => {
  const h = harness({
    script: [
      { kind: "tool", name: "contract_set", args: { requirement: "fix it", criteria } },
      {
        kind: "tool",
        name: "contract_revise",
        args: { reason: "make it easier", criteria: [{ id: "c1", check: "node -e \"process.exit(0)\"", expect: "exit 0" }] },
      },
      { kind: "respond", text: "done" },
    ],
  });

  await h.session.prompt("fix it");
  assert.equal(h.log.all().filter((event) => event.type === "contract_revised").length, 0);
  const contracts = h.log.all().filter((event) => event.type === "contract_recorded");
  assert.equal(contracts.length, 1, "the original contract must survive");
});

test("handoff reports contract revisions with their reason", async () => {
  const h = harness({
    script: [
      { kind: "tool", name: "contract_set", args: { requirement: "fix it", criteria } },
      {
        kind: "tool",
        name: "contract_revise",
        args: {
          reason: "add a regression check",
          criteria: [...criteria, { id: "c2", check: "npm run test:unit", expect: "exit 0" }],
        },
      },
      { kind: "respond", text: "done" },
    ],
  });
  await h.session.prompt("fix it");
  const handoff = h.session.handoff();
  assert.ok(handoff.includes("Contract revisions: 1"));
  assert.ok(handoff.includes("add a regression check"));
});

function satisfiedEvents(userText: string, check: string): AgentEvent[] {
  const sealed = sealContract({ requirement: "fix it", criteria: [{ id: "c1", check, expect: "exit 0" }] });
  return [
    { runId: "r", seq: 1, ts: 1, type: "run_started", taskId: "t" },
    { runId: "r", seq: 2, ts: 2, type: "user_message", text: userText },
    contractEvent(3, sealed),
    {
      runId: "r",
      seq: 4,
      ts: 4,
      type: "baseline_checked",
      results: [{ id: "c1", check, ok: true, output: "pass" }],
    },
  ];
}

test("a user-named check that already passes on the untouched tree counts as satisfied", () => {
  const events = satisfiedEvents("让 `npm test` 通过", "npm test");
  assert.equal(alreadySatisfiedAtBase(events), true);
  assert.equal(redFirstEvidence(events).ok, true);
  assert.equal(requireAcceptancePass(events), null);
});

test("an invented check that passes does not count as satisfied", () => {
  // The model chose a check the user never named; that proves nothing.
  const events = satisfiedEvents("让测试通过", "cat src/ok.txt");
  assert.equal(alreadySatisfiedAtBase(events), false);
  assert.equal(redFirstEvidence(events).ok, false);
  assert.equal(requireAcceptancePass(events)?.code, "acceptance_not_run");
});

test("an edit after a passing baseline is not 'already satisfied'", () => {
  const events = satisfiedEvents("让 `npm test` 通过", "npm test");
  events.push({
    runId: "r",
    seq: 5,
    ts: 5,
    type: "tool_completed",
    toolCallId: "e1",
    name: "edit",
    status: "success",
    output: "ok",
    durationMs: 1,
  });
  assert.equal(alreadySatisfiedAtBase(events), false);
});

test("a seal from an earlier run cannot claim 'already satisfied'", () => {
  const sealed = sealContract({ requirement: "fix it", criteria: [{ id: "c1", check: "npm test", expect: "exit 0" }] });
  const events: AgentEvent[] = [
    { runId: "session-old-1", seq: 1, ts: 1, type: "run_started", taskId: "old" },
    { runId: "session-old-1", seq: 2, ts: 2, type: "user_message", text: "让 npm test 通过" },
    { runId: "session-old-1", seq: 3, ts: 3, type: "contract_recorded", contract: sealed },
    {
      runId: "session-old-1",
      seq: 4,
      ts: 4,
      type: "baseline_checked",
      results: [{ id: "c1", check: "npm test", ok: true, output: "pass" }],
    },
    { runId: "session-new-1", seq: 5, ts: 5, type: "run_started", taskId: "new" },
  ];
  assert.equal(alreadySatisfiedAtBase(events), false, "the contract belongs to an earlier run");
});
