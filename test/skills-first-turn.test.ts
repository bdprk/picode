import assert from "node:assert/strict";
import { test } from "node:test";

import type { AssembledContext } from "../src/core/compaction/view.js";
import { harness } from "./harness.js";

test("the skills index is present on the very first model turn", async () => {
  const seen: AssembledContext[] = [];
  const h = harness({
    skills: [{ name: "audit", description: "audit code for missing tests", dir: "" }],
    script: [{ kind: "respond", text: "done" }],
  });

  // Wrap the model port to capture what the first turn actually saw.
  const session = h.session as unknown as { options: { modelPort: { decide(context: AssembledContext, signal: AbortSignal): Promise<unknown> } } };
  const original = session.options.modelPort;
  session.options.modelPort = {
    async decide(context, signal) {
      if (seen.length === 0) seen.push(context);
      return original.decide(context, signal) as Promise<never>;
    },
  };

  await h.session.prompt("do it");
  const system = seen[0]?.messages.find((message) => message.role === "system")?.content ?? "";
  assert.ok(system.includes("[SKILLS INDEX]"), `first turn must include skills: ${system.slice(0, 200)}`);
  assert.ok(system.includes("audit"));
});
