#!/usr/bin/env node
/**
 * Real-model entry point.
 *
 * Usage:
 *   PI_PROVIDER=anthropic PI_MODEL=claude-sonnet-4-5 ANTHROPIC_API_KEY=... \
 *     npx tsx src/main.ts "fix the failing test" [--cwd <dir>]
 *
 * Exits 0 only when the run reached `complete`. A parked or failed run exits 1
 * and prints the handoff, because an unattended command must be scriptable.
 */

import { resolve } from "node:path";
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { buildRealModelSession, hasRealModel, resolveModel } from "./app/real-model.js";
import { manualCompactReport, parseManualCompact } from "./app/command.js";

const USAGE = `picode - autonomous coding agent for long tasks

Usage:
  picode "<task>" [options]
  picode "/compact [focus]"   fold the workspace log into a checkpoint and exit

Options:
  --cwd <dir>            repository to work in (default: current directory)
  --max-iterations <n>   hard cap on model turns (default: 40)
  --max-tool-calls <n>   hard cap on tool executions
  --timeout-ms <n>       wall-clock budget, default 1800000 (30 min)
  --record <file>        record every model decision to JSONL (for replay)
  --replay <file>        answer from a recording; a miss is an error
  --context-window <n>   override the model window (testing compaction)
  --no-offload           keep large tool output inline (testing compaction)
  --quiet                only print the final handoff
  -v, --version          print the version
  -h, --help             show this help

Environment:
  PI_PROVIDER / PI_MODEL / PI_API_KEY   provider and model
  ANTHROPIC_API_KEY / OPENAI_API_KEY / DEEPSEEK_API_KEY also accepted
  Uses ~/.pi/agent/models.json providers when no key is exported

Output: a handoff report on stdout. Exit code 0 only for a complete run.`;

interface Args {
  prompt: string;
  cwd: string;
  maxToolCalls?: number;
  timeoutMs?: number;
  recordTo?: string;
  replayFrom?: string;
  maxIterations?: number;
  contextWindow?: number;
  offload: boolean;
  quiet: boolean;
}

/** The package's own version, so `--version` cannot drift from package.json. */
export function packageVersion(): string {
  try {
    const parsed = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
      version?: unknown;
    };
    return typeof parsed.version === "string" ? parsed.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

export function parseArgs(argv: readonly string[]): Args {
  const positional: string[] = [];
  let cwd = process.cwd();
  let maxToolCalls: number | undefined;
  let timeoutMs: number = 1_800_000;
  let recordTo: string | undefined;
  let replayFrom: string | undefined;
  let maxIterations: number | undefined;
  let contextWindow: number | undefined;
  let offload = true;
  let quiet = false;

  // A typo must stop the run, not run the task in the wrong repository with
  // flags ignored: an unknown option is a usage error.
  const numeric = (raw: string | undefined, label: string): number => {
    const value = Number(raw);
    if (raw === undefined || !Number.isFinite(value)) {
      throw new Error(`usage: ${label} needs a number, got ${raw === undefined ? "nothing" : JSON.stringify(raw)}`);
    }
    if (!Number.isInteger(value) || value < 1) {
      throw new Error(`usage: ${label} needs a positive whole number, got ${JSON.stringify(raw)}`);
    }
    return value;
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--cwd") {
      const value = argv[++i];
      if (!value) throw new Error("usage: --cwd needs a directory");
      cwd = resolve(value);
    } else if (arg === "--max-tool-calls") {
      maxToolCalls = numeric(argv[++i], "--max-tool-calls");
    } else if (arg === "--timeout-ms") {
      timeoutMs = numeric(argv[++i], "--timeout-ms");
    } else if (arg === "--max-iterations") {
      maxIterations = numeric(argv[++i], "--max-iterations");
    } else if (arg === "--context-window") {
      contextWindow = numeric(argv[++i], "--context-window");
    } else if (arg === "--record") {
      const value = argv[++i];
      if (!value) throw new Error("usage: --record needs a file");
      recordTo = value;
    } else if (arg === "--replay") {
      const value = argv[++i];
      if (!value) throw new Error("usage: --replay needs a file");
      replayFrom = value;
    } else if (arg === "--no-offload") {
      offload = false;
    } else if (arg === "--quiet" || arg === "-q") {
      quiet = true;
    } else if (arg !== undefined && arg.startsWith("-")) {
      throw new Error(`usage: unknown option ${arg} (see --help)`);
    } else if (arg !== undefined) {
      positional.push(arg);
    }
  }

  if (recordTo && replayFrom) {
    throw new Error("usage: choose --record or --replay, not both");
  }

  const prompt = positional.join(" ").trim();
  if (!prompt) {
    throw new Error('usage: npx tsx src/main.ts "<task>" [--cwd dir] [--max-tool-calls N] [--timeout-ms N]');
  }
  return {
    prompt,
    cwd,
    ...(maxToolCalls !== undefined ? { maxToolCalls } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(recordTo !== undefined ? { recordTo } : {}),
    ...(replayFrom !== undefined ? { replayFrom } : {}),
    ...(maxIterations !== undefined ? { maxIterations } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    offload,
    quiet,
  };
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(USAGE);
    return;
  }
  if (argv.includes("--version") || argv.includes("-v")) {
    console.log(`picode ${packageVersion()}`);
    return;
  }
  const args = parseArgs(argv);

  // Replay answers every layer from a recording, so it needs no credentials at
// all. Only a live run (or a real compaction) requires a provider.
  if (!args.replayFrom && !hasRealModel()) {
    console.error(
      "No provider found. Set PI_API_KEY, ANTHROPIC_API_KEY, OPENAI_API_KEY, or DEEPSEEK_API_KEY,\n" +
        "or configure a local provider in ~/.pi/agent/models.json.\n" +
        "Offline: replay a recording with --replay <file>.",
    );
    process.exitCode = 1;
    return;
  }

  const chosen = resolveModel();
  console.log(`model: ${chosen.provider}/${chosen.modelId}`);
  console.log(`cwd:   ${args.cwd}\n`);

  const { session } = await buildRealModelSession({
    cwd: args.cwd,
    provider: chosen.provider,
    modelId: chosen.modelId,
    ...(args.maxToolCalls !== undefined ? { maxToolCalls: args.maxToolCalls } : {}),
    ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}),
    ...(args.recordTo ? { recordTo: resolve(args.recordTo) } : {}),
    ...(args.replayFrom ? { replayFrom: resolve(args.replayFrom) } : {}),
    ...(args.maxIterations !== undefined ? { maxIterations: args.maxIterations } : {}),
    ...(args.contextWindow !== undefined ? { contextWindowOverride: args.contextWindow } : {}),
    offload: args.offload,
  });

  // Manual `/compact [focus]`: no task turn, no run. The workspace log is
  // folded into a checkpoint now, which is what a person does before handing
  // the repo on or after a long unattended stretch. Exit code 1 only when
  // summarisation itself failed; "nothing to compact" is a normal answer.
  const manual = parseManualCompact(args.prompt);
  if (manual) {
    const result = await session.compact(manual.focus);
    const report = manualCompactReport(result, session.compactionEmptyReason());
    console.log(report.text);
    if (report.failed) process.exitCode = 1;
    return;
  }

  if (!args.quiet) {
    session.onEvent((event) => {
      switch (event.type) {
        case "tool_started":
          console.log(`  -> ${event.name} ${JSON.stringify(event.input).slice(0, 120)}`);
          break;
        case "tool_completed":
          console.log(`     ${event.status}`);
          break;
        case "compaction_committed":
          console.log(`  [compaction] checkpoint up to seq ${event.frozenUpTo}`);
          break;
        case "system_note":
          if (event.text.startsWith("[GUARD") || event.text.startsWith("[REFUSED") || event.text.startsWith("[REVIEW")) {
            console.log(`  ! ${event.text.slice(0, 160)}`);
          }
          break;
        default:
          break;
      }
    });
  }

  let outcome;
  try {
    outcome = await session.prompt(args.prompt);
  } catch (error) {
    // The loop records run_failed before rethrowing; the handoff is still the
    // only artifact a person reads, so print it even on an infrastructure fault.
    console.error(error instanceof Error ? error.message : error);
    console.log(session.handoff());
    process.exitCode = 1;
    return;
  }
  console.log(session.handoff());
  console.log("\n--- outcome ---");
  console.log(JSON.stringify(outcome, null, 2));

  process.exitCode = outcome.status === "complete" ? 0 : 1;
}

// Only run when executed directly; importing this module (tests) must not start
// a session or set an exit code. Compare real paths: npm installs the Unix bin
// as a symlink, so argv[1] is /usr/local/bin/picode while import.meta.url
// points at dist/main.js. A raw string compare exits 0 silently there.
function invokedDirectly(): boolean {
  const script = process.argv[1];
  if (!script) return false;
  try {
    return realpathSync(resolve(script)) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}
if (invokedDirectly()) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}