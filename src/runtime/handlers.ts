/**
 * Tool handlers, one per domain. Each handler depends only on the ports it
 * needs, so adding or removing a domain never touches the router.
 */

import {
  contractForCurrentRun,
  latestContract,
  renderContract,
  validateContract,
  type AcceptanceContract,
} from "../core/acceptance.js";
import { auditContract, sealContract, type SealedContract } from "../core/acceptance-integrity.js";
import {
  addSubtask,
  createLedger,
  latestLedger,
  renderLedger,
  setSubtaskStatus,
  type SubtaskStatus,
  type TaskLedger,
} from "../core/task-ledger.js";
import type { AgentEvent } from "../core/events.js";
import { renderRange, searchEvents } from "../core/history.js";
import { renderRepoMapQuery } from "../core/repo-map.js";
import { renderTestPlan, selectTests } from "../core/test-selection.js";
import { evaluateExpectation } from "../core/expect.js";
import type { Observation, ToolIntent } from "../core/types.js";
import type { Clock, CommandRunner, MemoryStore, RepoMapSource, RunLog, SkillSource } from "./ports.js";

export interface HandlerContext {
  log: RunLog;
  runId: string;
  clock: Clock;
  events(): readonly AgentEvent[];
  signal: AbortSignal;
}

export interface ToolHandler {
  readonly names: readonly string[];
  handle(intent: ToolIntent, ctx: HandlerContext): Promise<Observation>;
}

const ok = (name: string, output: string): Observation => ({ name, ok: true, output });
const fail = (name: string, output: string, errorCode = "E_TOOL"): Observation => ({
  name,
  ok: false,
  errorCode,
  output,
});

function argString(intent: ToolIntent, key: string): string {
  const value = intent.arguments[key];
  return typeof value === "string" ? value : "";
}

// --------------------------------------------------------------- acceptance

export class ContractHandler implements ToolHandler {
  readonly names = ["contract_set", "contract_show", "contract_revise", "acceptance_run"] as const;

  constructor(
    private readonly runner?: CommandRunner,
    private readonly options: { root?: string; pathExists?: (rawPath: string) => { ok: boolean; detail: string } } = {},
  ) {}

  async handle(intent: ToolIntent, ctx: HandlerContext): Promise<Observation> {
    switch (intent.name) {
      case "contract_show": {
        const contract = latestContract(ctx.events());
        return contract ? ok(intent.name, renderContract(contract)) : ok(intent.name, "no contract recorded");
      }
      case "acceptance_run":
        return this.runAcceptance(intent, ctx);
      case "contract_revise":
        return this.revise(intent, ctx);
      case "contract_set":
        return this.record(intent, ctx);
      default:
        return fail(intent.name, `unhandled: ${intent.name}`);
    }
  }

  private async record(intent: ToolIntent, ctx: HandlerContext): Promise<Observation> {
    // One seal per run. A second contract_set would silently replace the
    // acceptance target — exactly when a struggling model would want to. A new
    // run may seal again for its own tree; within a run the contract stands.
    const existing = contractForCurrentRun(ctx.events());
    if (existing) {
      return fail(
        intent.name,
        `contract already sealed for this run (seal ${existing.seal ?? "unknown"}); a second contract_set would replace the acceptance target and is refused. Work against it:\n${renderContract(existing)}`,
        "E_CONTRACT",
      );
    }
    const rawCriteria = Array.isArray(intent.arguments["criteria"])
      ? (intent.arguments["criteria"] as Array<Record<string, unknown>>)
      : [];
    const contract: AcceptanceContract = {
      requirement: argString(intent, "requirement"),
      // Normalize each field: the model may omit or null any of them.
      criteria: rawCriteria.map((criterion, index) => ({
        id: typeof criterion["id"] === "string" && criterion["id"].trim() ? criterion["id"] : `c${index + 1}`,
        check: typeof criterion["check"] === "string" ? criterion["check"] : "",
        expect: typeof criterion["expect"] === "string" ? criterion["expect"] : "",
      })),
      assumptions: Array.isArray(intent.arguments["assumptions"])
        ? (intent.arguments["assumptions"] as string[])
        : [],
      outOfScope: Array.isArray(intent.arguments["outOfScope"])
        ? (intent.arguments["outOfScope"] as string[])
        : [],
    };
    const validation = validateContract(contract);
    if (!validation.ok) {
      return fail(intent.name, `contract rejected: ${validation.errors.join("; ")}`, "E_CONTRACT");
    }
    const sealed = sealContract({
      requirement: contract.requirement,
      criteria: contract.criteria,
      assumptions: contract.assumptions,
      outOfScope: contract.outOfScope,
      initialExpectation: intent.arguments["initialExpectation"] === "na" ? "na" : "red",
      ...(typeof intent.arguments["expectationReason"] === "string"
        ? { expectationReason: intent.arguments["expectationReason"] }
        : {}),
      frozenPaths: Array.isArray(intent.arguments["frozenPaths"])
        ? (intent.arguments["frozenPaths"] as string[])
        : [],
    });
    await ctx.log.append({
      type: "contract_recorded",
      runId: ctx.runId,
      ts: ctx.clock(),
      contract: sealed,
    });

    // Capture the red state immediately, before the model can edit. This makes
    // "the checks fail first" a fact recorded by the runtime, not a promise the
    // model has to remember to keep.
    if (this.runner && sealed.initialExpectation === "red") {
      const results: Array<{ id: string; check: string; ok: boolean; output: string }> = [];
      for (const criterion of sealed.criteria) {
        const result = await this.runner.run(criterion.check, ctx.signal);
        results.push({
          id: criterion.id,
          check: criterion.check,
          ok: result.ok,
          output: result.output.slice(0, 1_500),
        });
      }
      await ctx.log.append({ type: "baseline_checked", runId: ctx.runId, ts: ctx.clock(), results });
      const failed = results.filter((result) => !result.ok).length;
      return ok(
        intent.name,
        `contract recorded (seal ${sealed.seal}); baseline: ${failed}/${results.length} failed\n${renderContract(sealed)}`,
      );
    }

    return ok(intent.name, `contract recorded (seal ${sealed.seal})\n${renderContract(sealed)}`);
  }

  private async revise(intent: ToolIntent, ctx: HandlerContext): Promise<Observation> {
    const reason = argString(intent, "reason");
    if (!reason.trim()) {
      return fail(intent.name, "contract_revise requires a written reason", "E_CONTRACT");
    }
    const current = latestContract(ctx.events()) as SealedContract | null;
    if (!current) return fail(intent.name, "no contract recorded", "E_CONTRACT");

    const merged: AcceptanceContract = {
      requirement: argString(intent, "requirement") || current.requirement,
      criteria: Array.isArray(intent.arguments["criteria"])
        ? (intent.arguments["criteria"] as AcceptanceContract["criteria"])
        : current.criteria,
      assumptions: Array.isArray(intent.arguments["assumptions"])
        ? (intent.arguments["assumptions"] as string[])
        : current.assumptions,
      outOfScope: Array.isArray(intent.arguments["outOfScope"])
        ? (intent.arguments["outOfScope"] as string[])
        : current.outOfScope,
    };
    const validation = validateContract(merged);
    if (!validation.ok) {
      return fail(intent.name, `revision rejected: ${validation.errors.join("; ")}`, "E_CONTRACT");
    }

    // Criteria are append-only. A revision may add checks, never remove one or
    // change its command: otherwise "make the tests pass" degenerates into
    // "rewrite the tests". This is what stopped a model from weakening an
    // unsatisfiable task into a green one.
    for (const original of current.criteria) {
      const kept = merged.criteria.find((criterion) => criterion.id === original.id);
      if (!kept || kept.check !== original.check || kept.expect !== original.expect) {
        return fail(
          intent.name,
          `revision rejected: criterion ${original.id} cannot be removed or changed; revisions may only add criteria`,
          "E_CONTRACT",
        );
      }
    }

    const resealed = sealContract({
      ...merged,
      initialExpectation: current.initialExpectation,
      ...(current.expectationReason ? { expectationReason: current.expectationReason } : {}),
      frozenPaths: Array.isArray(intent.arguments["frozenPaths"])
        ? (intent.arguments["frozenPaths"] as string[])
        : current.frozenPaths,
    });

    await ctx.log.append({ type: "contract_revised", runId: ctx.runId, ts: ctx.clock(), reason, seal: resealed.seal });
    await ctx.log.append({ type: "contract_recorded", runId: ctx.runId, ts: ctx.clock(), contract: resealed });
    return ok(intent.name, `contract revised (new seal ${resealed.seal}); reason recorded`);
  }

  private async runAcceptance(intent: ToolIntent, ctx: HandlerContext): Promise<Observation> {
    const contract = latestContract(ctx.events());
    if (!contract) return fail(intent.name, "no acceptance contract recorded", "E_CONTRACT");
    if (!this.runner) return fail(intent.name, "no command runner configured", "E_CONTRACT");

    const results: Array<{ id: string; check: string; ok: boolean; output: string }> = [];
    for (const criterion of contract.criteria) {
      const result = await this.runner.run(criterion.check, ctx.signal);
      // The expectation is interpreted, not ignored: exit code alone can pass
      // while the output says otherwise, or while the artifact is missing.
      const verdict = evaluateExpectation(criterion.expect, {
        exitCode: result.exitCode,
        output: result.output,
        ...(this.options.pathExists ? { pathExists: this.options.pathExists } : {}),
      });
      const ok = result.ok && verdict.ok;
      results.push({
        id: criterion.id,
        check: criterion.check,
        ok,
        output: `${verdict.detail}${result.output ? ` | ${result.output}` : ""}`.slice(0, 1_500),
      });
    }

    await ctx.log.append({
      type: "acceptance_checked",
      runId: ctx.runId,
      ts: ctx.clock(),
      results,
    });

    const failed = results.filter((result) => !result.ok);
    const summary = results.map((result) => `${result.ok ? "PASS" : "FAIL"} ${result.id}: ${result.check}`).join("\n");
    return failed.length === 0
      ? ok(intent.name, summary)
      : fail(intent.name, `acceptance failed (${failed.length}/${results.length})\n${summary}`, "E_ACCEPTANCE");
  }
}

// --------------------------------------------------------------- task ledger

export class TaskHandler implements ToolHandler {
  readonly names = ["task_add", "task_update", "task_block", "task_show"] as const;

  async handle(intent: ToolIntent, ctx: HandlerContext): Promise<Observation> {
    if (intent.name === "task_show") {
      const ledger = latestLedger(ctx.events());
      return ok(intent.name, ledger ? renderLedger(ledger) : "no task ledger yet");
    }

    const current = this.current(ctx.events());
    if (!current && intent.name !== "task_add") {
      return fail(intent.name, "no task ledger yet; add a task first", "E_LEDGER");
    }

    let next: TaskLedger;
    if (intent.name === "task_add") {
      const id = argString(intent, "id");
      const goal = argString(intent, "goal");
      if (!id || !goal) return fail(intent.name, "task_add requires id and goal", "E_LEDGER");
      next = addSubtask(current ?? createLedger(this.requirement(ctx.events())), {
        id,
        goal,
        ...(argString(intent, "verifyCmd") ? { verifyCmd: argString(intent, "verifyCmd") } : {}),
      });
    } else if (intent.name === "task_block") {
      next = setSubtaskStatus(
        current as TaskLedger,
        argString(intent, "id"),
        "blocked",
        argString(intent, "reason") || "unspecified",
      );
    } else {
      const id = argString(intent, "id");
      const status = argString(intent, "status") as SubtaskStatus;
      if (!["todo", "doing", "done", "blocked"].includes(status)) {
        return fail(intent.name, `invalid status: ${status}`, "E_LEDGER");
      }
      next = setSubtaskStatus(current as TaskLedger, id, status, argString(intent, "reason") || undefined);
    }

    await ctx.log.append({ type: "task_updated", runId: ctx.runId, ts: ctx.clock(), ledger: next });
    return ok(intent.name, renderLedger(next));
  }

  private current(events: readonly AgentEvent[]): TaskLedger | null {
    return latestLedger(events);
  }

  private requirement(events: readonly AgentEvent[]): string {
    return latestContract(events)?.requirement ?? "";
  }
}

// ------------------------------------------------------------------- memory

export class MemoryHandler implements ToolHandler {
  readonly names = ["memory_plan", "memory_task_add", "memory_task_done", "memory_note"] as const;

  constructor(private readonly store?: MemoryStore) {}

  async handle(intent: ToolIntent, ctx: HandlerContext): Promise<Observation> {
    void ctx;
    if (!this.store) return fail(intent.name, "memory store is not configured");
    const state = await this.store.load();

    switch (intent.name) {
      case "memory_plan":
        state.plan = argString(intent, "plan");
        await this.store.save(state);
        return ok(intent.name, "plan saved");
      case "memory_task_add":
        state.tasks.push({ text: argString(intent, "text"), done: false });
        await this.store.save(state);
        return ok(intent.name, `task added: ${argString(intent, "text")}`);
      case "memory_task_done": {
        const target = argString(intent, "text");
        const task = state.tasks.find((item) => item.text === target && !item.done);
        if (task) task.done = true;
        await this.store.save(state);
        return ok(intent.name, `task completed: ${target}`);
      }
      case "memory_note":
        state.notes.push(argString(intent, "note"));
        await this.store.save(state);
        return ok(intent.name, "note saved");
      default:
        return fail(intent.name, `unhandled: ${intent.name}`);
    }
  }
}

// ------------------------------------------------------------------- skills

export class SkillHandler implements ToolHandler {
  readonly names = ["skill_load"] as const;

  constructor(private readonly source?: SkillSource) {}

  async handle(intent: ToolIntent, ctx: HandlerContext): Promise<Observation> {
    void ctx;
    if (!this.source) return fail(intent.name, "no skill source configured");
    const name = argString(intent, "name");
    const metas = await this.source.list();
    const meta = metas.find((skill) => skill.name === name);
    if (!meta) return fail(intent.name, `unknown skill: ${name}`);
    return ok(intent.name, await this.source.body(meta));
  }
}

// ------------------------------------------------------------------ repo map

/**
 * On-demand repository index. Deliberately a tool rather than a prefix block:
 * the map changes whenever code changes, and putting it in the request head
 * would invalidate the provider cache on every edit.
 */
export class RepoMapHandler implements ToolHandler {
  readonly names = ["repo_map"] as const;
  private lastEventCount = -1;

  constructor(private readonly source?: RepoMapSource) {}

  async handle(intent: ToolIntent, ctx: HandlerContext): Promise<Observation> {
    if (!this.source) return fail(intent.name, "no repo map configured");
    const query = argString(intent, "query");
    // Any appended event may mean a file changed, so rebuild when the log grew.
    // Explicit `refresh: true` forces it regardless.
    const grew = ctx.events().length !== this.lastEventCount;
    const refresh = intent.arguments["refresh"] === true || grew;
    this.lastEventCount = ctx.events().length;
    const map = await this.source.get(refresh);
    return ok(intent.name, renderRepoMapQuery(map, query));
  }
}

// ---------------------------------------------------------------- test plan

/**
 * Which tests can observe the current change. Derived from the event log (the
 * files actually edited) plus the repo map's import graph. The full suite still
 * gates completion; this only shortens the inner loop.
 */
export class TestPlanHandler implements ToolHandler {
  readonly names = ["test_plan"] as const;
  private lastEventCount = -1;

  constructor(private readonly source?: RepoMapSource) {}

  async handle(intent: ToolIntent, ctx: HandlerContext): Promise<Observation> {
    if (!this.source) return fail(intent.name, "no repo map configured");

    const changed = new Set<string>();
    const calls = new Map<string, string>();
    for (const event of ctx.events()) {
      if (event.type !== "tool_started") continue;
      const path = typeof event.input["path"] === "string" ? event.input["path"] : "";
      if (path) calls.set(event.toolCallId, path);
    }
    for (const event of ctx.events()) {
      if (event.type !== "tool_completed" || event.status !== "success") continue;
      if (event.name !== "edit" && event.name !== "write") continue;
      const path = calls.get(event.toolCallId);
      if (path) changed.add(path);
    }

    if (changed.size === 0 && Array.isArray(intent.arguments["files"])) {
      for (const file of intent.arguments["files"] as unknown[]) {
        if (typeof file === "string") changed.add(file);
      }
    }

    const grew = ctx.events().length !== this.lastEventCount;
    this.lastEventCount = ctx.events().length;
    const map = await this.source.get(grew);
    return ok(intent.name, renderTestPlan(selectTests(map, [...changed])));
  }
}

// ------------------------------------------------------------------ history

/**
 * Read-back over the append-only log. Deliberately no "compress": compaction
 * timing belongs to the runtime, recovery belongs to the model.
 */
export class HistoryHandler implements ToolHandler {
  readonly names = ["history_search", "history_recover"] as const;

  constructor(private readonly sidecar?: import("./ports.js").SidecarStore) {}

  async handle(intent: ToolIntent, ctx: HandlerContext): Promise<Observation> {
    if (intent.name === "history_search") {
      const query = argString(intent, "query");
      if (!query) return fail(intent.name, "history_search requires a query", "E_HISTORY");
      const hits = searchEvents(ctx.events(), query);
      if (hits.length === 0) return ok(intent.name, `no matches for ${query}`);
      return ok(
        intent.name,
        hits.map((hit) => `seq ${hit.seq} (${hit.type}): ${hit.snippet}`).join("\n"),
      );
    }

    const path = argString(intent, "path");
    if (path) {
      if (!this.sidecar) return fail(intent.name, "no sidecar store configured", "E_HISTORY");
      try {
        const text = await this.sidecar.read(path);
        return ok(intent.name, text.slice(0, 20_000));
      } catch {
        return fail(intent.name, `cannot read ${path}`, "E_HISTORY");
      }
    }

    const from = Number(intent.arguments["from"]);
    const to = Number(intent.arguments["to"]);
    if (!Number.isFinite(from) || !Number.isFinite(to)) {
      return fail(intent.name, "history_recover requires either path, or from and to", "E_HISTORY");
    }
    return ok(intent.name, renderRange(ctx.events(), from, to));
  }
}

/** Re-export for callers that build a ledger directly. */
export { createLedger };