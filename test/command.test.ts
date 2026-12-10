import assert from "node:assert/strict";
import { test } from "node:test";

import { manualCompactReport, parseManualCompact } from "../src/app/command.js";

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

test("the Git Bash path-mangled form is still the command", () => {
  // MSYS rewrites a leading "/" argument before Node sees it.
  assert.deepEqual(parseManualCompact("D:/DevTools/Git/compact"), {});
  assert.deepEqual(parseManualCompact("D:\\DevTools\\Git\\compact focus on tests"), {
    focus: "focus on tests",
  });
  assert.equal(parseManualCompact("D:/DevTools/Git/compacted"), null);
});

test("the manual compact report distinguishes success, nothing, and failure", () => {
  assert.deepEqual(manualCompactReport({ compacted: true, frozenUpTo: 12 }, ""), {
    text: "compacted up to seq 12",
    failed: false,
  });

  assert.deepEqual(
    manualCompactReport({ compacted: false, frozenUpTo: null }, "no summarizable events in the frozen slice"),
    { text: "nothing to compact (no summarizable events in the frozen slice)", failed: false },
  );

  const failed = manualCompactReport(
    { compacted: false, frozenUpTo: null },
    "every shard failed (summarization failed: timeout)",
  );
  assert.equal(failed.failed, true);
  assert.ok(failed.text.includes("every shard failed"));
});