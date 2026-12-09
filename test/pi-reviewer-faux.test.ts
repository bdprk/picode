import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  fauxAssistantMessage,
  fauxText,
  registerFauxProvider,
} from "@earendil-works/pi-ai/compat";
import type { TranscriptContext } from "@earendil-works/pi-ai";

import { PiReviewer } from "../src/adapters/pi/reviewer.js";
import { NodeCommandRunner } from "../src/adapters/process/command-runner.js";
import { checkCommand } from "../src/core/safety.js";
import type { AgentEvent } from "../src/core/events.js";

const policy = { checkCommand };

function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^GIT_CONFIG_(COUNT|KEY|VALUE)_/.test(key)) delete env[key];
  }
  env.GIT_CONFIG_COUNT = "0";
  return env;
}

function repoWithChange(): string {
  const dir = mkdtempSync(join(tmpdir(), "picode-review-"));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir, env: gitEnv() });
  writeFileSync(join(dir, "app.ts"), "export const value = 1;\n", "utf8");
  execFileSync("git", ["add", "-A"], { cwd: dir, env: gitEnv() });
  execFileSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "seed"],
    { cwd: dir, env: gitEnv() },
  );
  writeFileSync(join(dir, "app.ts"), "export const value = 2;\n", "utf8");
  return dir;
}

const events: AgentEvent[] = [
  { runId: "r", seq: 1, ts: 1, type: "user_message", text: "change value to 2" },
  {
    runId: "r",
    seq: 2,
    ts: 2,
    type: "contract_recorded",
    contract: {
      requirement: "change value to 2",
      criteria: [{ id: "c1", check: "npm test", expect: "exit 0" }],
      assumptions: [],
      outOfScope: [],
      seal: "x",
      initialExpectation: "red",
      frozenPaths: [],
    },
  },
  {
    runId: "r",
    seq: 3,
    ts: 3,
    type: "acceptance_checked",
    results: [{ id: "c1", check: "npm test", ok: true, output: "passed" }],
  },
];

test("the real reviewer reads the actual diff and returns an approval", async () => {
  const repo = repoWithChange();
  const faux = registerFauxProvider({
    api: "picode-review-approve",
    provider: "picode-review",
    models: [{ id: "review-model", contextWindow: 200_000, maxTokens: 4_096 }],
  });

  let seenPrompt = "";
  try {
    faux.setResponses([
      (context: TranscriptContext) => {
        seenPrompt = JSON.stringify(context.messages);
        return fauxAssistantMessage([fauxText('{"approved": true, "issues": []}')]);
      },
    ]);

    const reviewer = new PiReviewer({ root: repo, runner: new NodeCommandRunner(repo, policy), model: faux.getModel() });
    const verdict = await reviewer.review({ events, result: "ignored" }, new AbortController().signal);

    assert.equal(verdict.approved, true);
    assert.ok(seenPrompt.includes("value = 2"), "the diff must reach the reviewer");
    assert.ok(seenPrompt.includes("change value to 2"), "the user's words must reach the reviewer");
  } finally {
    faux.unregister();
  }
});

test("the real reviewer returns a rejection with specific issues", async () => {
  const repo = repoWithChange();
  const faux = registerFauxProvider({
    api: "picode-review-reject",
    provider: "picode-review",
    models: [{ id: "review-model", contextWindow: 200_000, maxTokens: 4_096 }],
  });

  try {
    faux.setResponses([
      fauxAssistantMessage([fauxText('{"approved": false, "issues": ["the diff changes the value but no test was updated"]}')]),
    ]);

    const reviewer = new PiReviewer({ root: repo, runner: new NodeCommandRunner(repo, policy), model: faux.getModel() });
    const verdict = await reviewer.review({ events, result: "ignored" }, new AbortController().signal);

    assert.equal(verdict.approved, false);
    assert.ok(verdict.issues[0]?.includes("no test"));
  } finally {
    faux.unregister();
  }
});

test("an unavailable reviewer is reported as unavailable, not as a rejection", async () => {
  const repo = repoWithChange();
  const faux = registerFauxProvider({
    api: "picode-review-error",
    provider: "picode-review",
    models: [{ id: "review-model", contextWindow: 200_000, maxTokens: 4_096 }],
  });

  try {
    faux.setResponses([fauxAssistantMessage([], { stopReason: "error", errorMessage: "timeout" })]);
    const reviewer = new PiReviewer({ root: repo, runner: new NodeCommandRunner(repo, policy), model: faux.getModel() });
    const verdict = await reviewer.review({ events, result: "ignored" }, new AbortController().signal);

    assert.equal(verdict.approved, false);
    assert.equal(verdict.unavailable, true);
  } finally {
    faux.unregister();
  }
});