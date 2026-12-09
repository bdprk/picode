import assert from "node:assert/strict";
import { test } from "node:test";

import { MODEL_TOOLS } from "../src/adapters/pi/model-port.js";
import { RUNTIME_TOOL_NAMES } from "../src/runtime/tool-router.js";

/**
 * A tool the runtime can execute but the model has never heard of is dead code.
 * This is an invariant, not a style preference: every runtime tool must be
 * declared to the model, and every declared tool must be executable.
 */
test("every runtime tool is declared to the model", () => {
  const declared = new Set(MODEL_TOOLS.map((tool) => tool.name));
  const missing = RUNTIME_TOOL_NAMES.filter((name) => !declared.has(name));
  assert.deepEqual(missing, [], `runtime tools not declared to the model: ${missing.join(", ")}`);
});

test("every declared tool has a description and an object schema", () => {
  for (const tool of MODEL_TOOLS) {
    assert.ok(tool.description.length > 10, `${tool.name} needs a real description`);
    assert.equal(
      (tool.parameters as { type?: string }).type,
      "object",
      `${tool.name} parameters must be a JSON object schema`,
    );
  }
});

test("the core loop tools are all present", () => {
  const declared = new Set(MODEL_TOOLS.map((tool) => tool.name));
  for (const required of ["contract_set", "acceptance_run", "read", "write", "edit", "bash", "history_search", "history_recover", "repo_map", "test_plan"]) {
    assert.ok(declared.has(required), `missing core tool: ${required}`);
  }
});
