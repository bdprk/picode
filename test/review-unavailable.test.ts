import assert from "node:assert/strict";
import { test } from "node:test";

import { harness } from "./harness.js";

test("an unreachable reviewer stops the run instead of retrying the completion", async () => {
  const h = harness({
    script: [
      { kind: "respond", text: "done" },
      { kind: "respond", text: "done" },
    ],
    reviewer: {
      async review() {
        return { approved: false, unavailable: true, issues: ["reviewer unavailable: no api key"] };
      },
    },
  });

  await assert.rejects(
    () => h.session.prompt("do the thing"),
    (error: Error) => error.message.includes("reviewer_unavailable"),
  );

  // Exactly one review attempt: no spinning on a dead dependency.
  const notes = h.log.all().filter((event) => event.type === "system_note");
  assert.equal(notes.length, 0, "an unavailable reviewer must not inject change requests");
});

test("a genuine rejection still loops so the agent can fix it", async () => {
  let calls = 0;
  const h = harness({
    script: [
      { kind: "respond", text: "done" },
      { kind: "respond", text: "done, fixed" },
    ],
    reviewer: {
      async review() {
        calls += 1;
        return calls === 1
          ? { approved: false, issues: ["the diff does not address the requirement"] }
          : { approved: true, issues: [] };
      },
    },
  });

  const outcome = await h.session.prompt("do the thing");
  assert.equal(outcome.status, "complete");
  const notes = h.log.all().filter((event) => event.type === "system_note");
  assert.equal(notes.length, 1);
  assert.ok((notes[0]?.text ?? "").includes("does not address"));
});
