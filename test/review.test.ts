import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  buildReviewMaterial,
  parseReviewAnswer,
  renderReviewPrompt,
  REVIEWER_SYSTEM_PROMPT,
} from "../src/core/review-prompt.js";
import { GitDiff } from "../src/adapters/process/git-diff.js";
import { NodeCommandRunner } from "../src/adapters/process/command-runner.js";
import { checkCommand } from "../src/core/safety.js";
import type { AgentEvent } from "../src/core/events.js";

function seq(n: number) {
  return { runId: "r", seq: n, ts: n };
}

const events: AgentEvent[] = [
  { ...seq(1), type: "user_message", text: "修好 add，且不要改导出名" },
  {
    ...seq(2),
    type: "contract_recorded",
    contract: {
      requirement: "修好 add",
      criteria: [{ id: "c1", check: "npm test", expect: "exit 0" }],
      assumptions: [],
      outOfScope: [],
      seal: "abc",
      initialExpectation: "red",
      frozenPaths: [],
    },
  },
  { ...seq(3), type: "tool_started", toolCallId: "t1", name: "edit", input: { path: "src/math.cjs" } },
  {
    ...seq(4),
    type: "tool_completed",
    toolCallId: "t1",
    name: "edit",
    status: "success",
    output: "ok",
    durationMs: 1,
  },
  {
    ...seq(5),
    type: "acceptance_checked",
    results: [{ id: "c1", check: "npm test", ok: true, output: "passed" }],
  },
];

test("review material carries the user's words verbatim", () => {
  const material = buildReviewMaterial(events, "diff --git a/x b/x");
  assert.deepEqual(material.userWords, ["修好 add，且不要改导出名"]);
  assert.equal(material.requirement, "修好 add");
  assert.equal(material.criteria.length, 1);
  assert.equal(material.acceptance[0]?.ok, true);
});

test("review material derives changed files from the log, not from prose", () => {
  const material = buildReviewMaterial(events, "");
  assert.deepEqual(material.changedFiles, ["src/math.cjs"]);
});

test("review prompt never includes the author's own summary", () => {
  const material = buildReviewMaterial(events, "diff body");
  const rendered = renderReviewPrompt(material);
  // An agent's own narration would look like this; it must not appear.
  const withNarration = buildReviewMaterial(
    [...events, { ...seq(6), type: "assistant_message", text: "I implemented it perfectly." }],
    "diff body",
  );
  const renderedWithNarration = renderReviewPrompt(withNarration);
  assert.ok(!rendered.includes("perfectly"));
  assert.ok(!renderedWithNarration.includes("perfectly"), "assistant prose must never reach the reviewer");
});

test("review prompt requires the diff", () => {
  const rendered = renderReviewPrompt(buildReviewMaterial(events, ""));
  assert.ok(rendered.includes("(empty diff)"));
  assert.ok(rendered.includes("## Acceptance results"));
});

test("a malformed verdict is a refusal, never an approval", () => {
  assert.equal(parseReviewAnswer("no json here").approved, false);
  assert.equal(parseReviewAnswer("").approved, false);
  assert.equal(parseReviewAnswer("{not json}").approved, false);
});

test("a malformed verdict is reported as unavailable, not as a rejected change", () => {
  assert.equal(parseReviewAnswer("no json here").unavailable, true);
  assert.equal(parseReviewAnswer('{"approved": false, "issues": ["real problem"]}').unavailable, undefined);
});

test("an unambiguous prose verdict is honoured", () => {
  assert.equal(parseReviewAnswer("LGTM, ship it").approved, true);
  assert.equal(parseReviewAnswer("I approve this change").approved, true);
  assert.equal(parseReviewAnswer("Rejecting: the diff does not address the requirement").approved, false);
  assert.equal(parseReviewAnswer("Not approved — tests were weakened").approved, false);
});

test("a refusal without issues still yields an issue", () => {
  const verdict = parseReviewAnswer('{"approved": false, "issues": []}');
  assert.equal(verdict.approved, false);
  assert.ok(verdict.issues.length === 1);
});

test("an approval with issues is honoured", () => {
  const verdict = parseReviewAnswer('{"approved": true, "issues": ["nit: naming"]}');
  assert.equal(verdict.approved, true);
  assert.deepEqual(verdict.issues, ["nit: naming"]);
});

test("reviewer system prompt forbids inventing requirements", () => {
  assert.ok(REVIEWER_SYSTEM_PROMPT.includes("Do not invent requirements"));
  assert.ok(REVIEWER_SYSTEM_PROMPT.includes("weaken"));
});

/** Strip ambient GIT_CONFIG_* vars: some git builds cannot parse a partial set. */
function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^GIT_CONFIG_(COUNT|KEY|VALUE)_/.test(key)) delete env[key];
  }
  // Git reads GIT_CONFIG_COUNT even when every key is gone, so zero it explicitly.
  env.GIT_CONFIG_COUNT = "0";
  return env;
}

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), "diff-"));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir, env: gitEnv() });
  writeFileSync(join(dir, "a.txt"), "before\n", "utf8");
  execFileSync("git", ["add", "-A"], { cwd: dir, env: gitEnv() });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "seed"], { cwd: dir, env: gitEnv() });
  return dir;
}

test("diff includes tracked modifications", async () => {
  const dir = repo();
  writeFileSync(join(dir, "a.txt"), "after\n", "utf8");
  const diff = new GitDiff(dir, new NodeCommandRunner(dir, { checkCommand }));
  const result = await diff.collect();
  assert.equal(result.clean, false);
  assert.ok(result.diff.includes("-before"));
  assert.ok(result.diff.includes("+after"));
});

test("diff includes untracked files so a new file cannot skip review", async () => {
  const dir = repo();
  writeFileSync(join(dir, "new.txt"), "brand new\n", "utf8");
  const diff = new GitDiff(dir, new NodeCommandRunner(dir, { checkCommand }));
  const result = await diff.collect();
  assert.equal(result.clean, false);
  assert.ok(result.diff.includes("brand new"));
});

test("a clean tree reports an empty diff", async () => {
  const dir = repo();
  const diff = new GitDiff(dir, new NodeCommandRunner(dir, { checkCommand }));
  const result = await diff.collect();
  assert.equal(result.clean, true);
  assert.equal(result.diff.trim(), "");
});
test("diff against the run base still shows work after a checkpoint commit", async () => {
  const dir = repo();
  const base = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, env: gitEnv() }).toString().trim();

  writeFileSync(join(dir, "a.txt"), "checkpointed change\n", "utf8");
  execFileSync("git", ["add", "-A"], { cwd: dir, env: gitEnv() });
  execFileSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "wip"],
    { cwd: dir, env: gitEnv() },
  );

  // Diffing against HEAD would be empty after the checkpoint commit.
  const againstHead = new GitDiff(dir, new NodeCommandRunner(dir, { checkCommand }));
  assert.equal((await againstHead.collect()).clean, true);

  const againstBase = new GitDiff(dir, new NodeCommandRunner(dir, { checkCommand }), base);
  const result = await againstBase.collect();
  assert.equal(result.clean, false);
  assert.ok(result.diff.includes("checkpointed change"));
});

test("an already-satisfied base is reported to the reviewer, not rubber-stamped", () => {
  const sealed = {
    requirement: "fix it",
    criteria: [{ id: "c1", check: "npm test", expect: "exit 0" }],
    assumptions: [],
    outOfScope: [],
    seal: "s",
    initialExpectation: "red" as const,
    frozenPaths: [],
  };
  const satisfied: AgentEvent[] = [
    { runId: "session-x-1", seq: 1, ts: 1, type: "run_started", taskId: "t" },
    { runId: "session-x-1", seq: 2, ts: 2, type: "user_message", text: "让 npm test 通过" },
    { runId: "session-x-1", seq: 3, ts: 3, type: "contract_recorded", contract: sealed },
    {
      runId: "session-x-1",
      seq: 4,
      ts: 4,
      type: "baseline_checked",
      results: [{ id: "c1", check: "npm test", ok: true, output: "pass" }],
    },
  ];
  const material = buildReviewMaterial(satisfied, "");
  assert.equal(material.alreadySatisfied, true);
  assert.ok(renderReviewPrompt(material).includes("already satisfied"));

  assert.ok(REVIEWER_SYSTEM_PROMPT.includes("already satisfied"));
  // The exception must not become a blank cheque: outside that case, an empty
  // diff for a change request is still a refusal.
  assert.ok(REVIEWER_SYSTEM_PROMPT.includes("does NOT state that the base already satisfied it, refuse"));
});
