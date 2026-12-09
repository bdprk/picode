import assert from "node:assert/strict";
import { test } from "node:test";

import { resolveModel } from "../src/app/real-model.js";

function withEnv<T>(values: Record<string, string | undefined>, run: () => T): T {
  const saved: Record<string, string | undefined> = {};
  for (const key of Object.keys(values)) {
    saved[key] = process.env[key];
    if (values[key] === undefined) delete process.env[key];
    else process.env[key] = values[key];
  }
  try {
    return run();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test("an explicit provider and model are honoured", () => {
  const chosen = withEnv({ PI_PROVIDER: "deepseek", PI_MODEL: "deepseek-flash", PI_API_KEY: "k" }, () =>
    resolveModel(),
  );
  assert.equal(chosen.provider, "deepseek");
  assert.equal(chosen.modelId, "deepseek-flash");
  assert.equal(chosen.apiKey, "k");
});

test("a provider without a model picks the first catalog entry", () => {
  const chosen = withEnv({ PI_PROVIDER: "anthropic", PI_MODEL: undefined, PI_API_KEY: undefined }, () => resolveModel());
  assert.equal(chosen.provider, "anthropic");
  assert.ok(chosen.modelId.length > 0);
});

test("no environment falls back to a known provider", () => {
  const chosen = withEnv(
    {
      PI_PROVIDER: undefined,
      PI_MODEL: undefined,
      PI_API_KEY: undefined,
      ANTHROPIC_API_KEY: undefined,
      OPENAI_API_KEY: undefined,
      DEEPSEEK_API_KEY: undefined,
      // A developer machine may have a local Pi gateway; keep this test hermetic.
      PICODE_DISABLE_EXTERNAL: "1",
    },
    () => resolveModel(),
  );
  assert.ok(["anthropic", "openai", "deepseek", "zai"].includes(chosen.provider));
  assert.ok(chosen.modelId.length > 0);
});

test("an explicit provider/model argument wins over the environment", () => {
  const chosen = withEnv({ PI_PROVIDER: "deepseek", PI_MODEL: "deepseek-flash" }, () =>
    resolveModel("anthropic", "claude-fable-5"),
  );
  assert.equal(chosen.provider, "anthropic");
  assert.equal(chosen.modelId, "claude-fable-5");
});

test("an unknown provider fails loudly rather than guessing", () => {
  assert.throws(() => withEnv({ PI_PROVIDER: "not-a-provider", PI_MODEL: undefined }, () => resolveModel()), /no models/);
});

test("the provider follows the available key when none is named", () => {
  const chosen = withEnv(
    {
      PI_PROVIDER: undefined,
      PI_MODEL: undefined,
      PI_API_KEY: undefined,
      ANTHROPIC_API_KEY: undefined,
      OPENAI_API_KEY: undefined,
      DEEPSEEK_API_KEY: "d",
    },
    () => resolveModel(),
  );
  assert.equal(chosen.provider, "deepseek");
  assert.equal(chosen.apiKey, "d");
});

test("an explicit provider still wins over a different key", () => {
  const chosen = withEnv(
    { PI_PROVIDER: "anthropic", PI_MODEL: undefined, ANTHROPIC_API_KEY: undefined, DEEPSEEK_API_KEY: "d" },
    () => resolveModel(),
  );
  assert.equal(chosen.provider, "anthropic");
});
