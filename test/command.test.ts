import assert from "node:assert/strict";
import { test } from "node:test";

import { parseManualCompact } from "../src/app/command.js";

test("/compact alone is the manual compaction command", () => {
  assert.deepEqual(parseManualCompact("/compact"), {});
  assert.deepEqual(parseManualCompact("  /compact  "), {});
});

test("/compact keeps the focus instructions", () => {
  assert.deepEqual(parseManualCompact("/compact keep the failing test"), {
    focus: "keep the failing test",
  });
  assert.deepEqual(parseManualCompact("/compact   multi\nline focus"), {
    focus: "multi\nline focus",
  });
});

test("a task that merely mentions compact is not the command", () => {
  assert.equal(parseManualCompact("fix the compact command"), null);
  assert.equal(parseManualCompact("/compactx now"), null);
  assert.equal(parseManualCompact(""), null);
});