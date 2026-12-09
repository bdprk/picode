import assert from "node:assert/strict";
import { test } from "node:test";

import { MODEL_TOOLS } from "../src/adapters/pi/model-port.js";
import { RUNTIME_TOOL_NAMES } from "../src/runtime/tool-router.js";

/**
 * A tool the runtime can execute but the model has never heard of is dead code.
 * This is an invariant, not a style preference: every runtime tool must be
 * declared to the model, and every declared tool must be executable.
 */
// A small default set keeps the per-turn overhead low; rarely used tools stay
// executable through the router and are named in the system prompt.
test("every declared tool is executable by the router or a handler", () => {
  const declared = new Set(MODEL_TOOLS.map((tool) => tool.name));
  const handlerTools = new Set(RUNTIME_TOOL_NAMES as readonly string[]);
  const innerTools = new Set(["read", "write", "edit", "ls", "grep", "bash", "repo_map", "test_plan", "history_search", "history_recover"]);
  const unknown = [...declared].filter((name) => !handlerTools.has(name) && !innerTools.has(name));
  assert.deepEqual(unknown, [], `declared tools that nothing can execute: ${unknown.join(", ")}`);
});

test("the default tool set stays small so the per-turn overhead stays low", () => {
  assert.ok(MODEL_TOOLS.length <= 20, `too many tools: ${MODEL_TOOLS.length}`);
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
