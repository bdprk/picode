import assert from "node:assert/strict";
import { test } from "node:test";

import {
  hasContract,
  latestContract,
  renderContract,
  validateContract,
  type AcceptanceContract,
} from "../src/core/acceptance.js";
import type { AgentEvent } from "../src/core/events.js";

const valid: AcceptanceContract = {
  requirement: "fix the failing watermark test",
  criteria: [
    { id: "c1", check: "npm test -- compactor", expect: "exit code 0" },
    { id: "c2", check: "npm run tsc", expect: "no type errors" },
  ],
  assumptions: ["the fix should not change public APIs"],
  outOfScope: ["performance tuning"],
};

test("a contract needs at least one runnable criterion", () => {
  assert.equal(validateContract(valid).ok, true);

  const empty = validateContract({ ...valid, criteria: [] });
  assert.equal(empty.ok, false);
  assert.ok(empty.errors[0]?.includes("at least one"));

  const noCheck = validateContract({
    ...valid,
    criteria: [{ id: "c1", check: "  ", expect: "exit 0" }],
  });
  assert.equal(noCheck.ok, false);
  assert.ok(noCheck.errors.some((error) => error.includes("no runnable check")));
});

test("criterion ids must be unique", () => {
  const duplicate = validateContract({
    ...valid,
    criteria: [
      { id: "c1", check: "npm test", expect: "exit code 0" },
      { id: "c1", check: "node -e \"process.exit(0)\"", expect: "exit code 0" },
    ],
  });
  assert.equal(duplicate.ok, false);
  assert.ok(duplicate.errors.some((error) => error.includes("duplicated")));
});

test("rendered contract carries the requirement verbatim and every check", () => {
  const text = renderContract(valid);
  assert.ok(text.includes("fix the failing watermark test"));
  assert.ok(text.includes("npm test -- compactor"));
  assert.ok(text.includes("exit code 0"));
  assert.ok(text.includes("performance tuning"));
});

test("latestContract returns the last recorded contract", () => {
  const events: AgentEvent[] = [
    { runId: "r", seq: 1, ts: 1, type: "contract_recorded", contract: valid },
    { runId: "r", seq: 2, ts: 2, type: "contract_recorded", contract: { ...valid, requirement: "second" } },
  ];
  assert.equal(latestContract(events)?.requirement, "second");
  assert.equal(hasContract(events), true);
  assert.equal(hasContract([]), false);
});
test("malformed criteria are validation errors, not crashes", () => {
  const result = validateContract({
    requirement: "x",
    criteria: [{}, { id: "c2" }, null] as never,
    assumptions: [],
    outOfScope: [],
  });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => error.includes("no runnable check")));
  assert.ok(result.errors.some((error) => error.includes("no expected result")));
});

test("a missing requirement is a validation error, not a crash", () => {
  const result = validateContract({ requirement: undefined as never, criteria: [], assumptions: [], outOfScope: [] });
  assert.equal(result.ok, false);
  assert.ok(result.errors[0]?.includes("requirement"));
});
