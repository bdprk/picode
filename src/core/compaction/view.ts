/**
 * Context view types. A view is a *projection* of the event log, never a
 * replacement for it: the raw events remain queryable through the sidecar.
 */

import type { AgentEvent } from "../events.js";
import { sessionPrefixOf } from "../events.js";
import { checkRetention, collectAnchors, renderAnchors } from "./retention.js";
import type { BudgetAllocation } from "./policy.js";
import type { TokenEstimate } from "../token-meter.js";
import type { Message } from "../types.js";

export type ShardKind = "intent_progress" | "code_errors" | "user_verbatim";
export type ShardStatus = "ok" | "failed" | "skipped";

export const SHARD_KINDS: readonly ShardKind[] = [
  "intent_progress",
  "code_errors",
  "user_verbatim",
];

export interface CompactedPrefix {
  /** Summary covers events with seq <= this watermark. Never moves backwards. */
  frozenUpTo: number;
  summary: string;
  /** Searchable JSONL of the frozen slice, readable by the model. */
  sidecarPath: string;
  shards: Record<ShardKind, ShardStatus>;
  tokensBefore: number;
}

export interface AssembledContext {
  messages: Message[];
  estimate: TokenEstimate;
  bands: {
    static: number;
    topVerbatim: number;
    summary: number;
    recent: number;
    pins: number;
    anchors: number;
  };
  /** Anchors that were absent from the view and had to be forced back in. */
  forcedAnchors: number;
}

/**
 * Context that lives outside the transcript and is re-read from disk on every
 * assembly, so compaction can never lose it.
 */
export interface StaticContext {
  projectMap?: string;
  memory?: string;
  skillsIndex?: string;
  /** Rendered acceptance contract and task ledger, re-read every turn. */
  contract?: string;
  ledger?: string;
  /** Ongoing unresolved failures, so the model stops repeating itself. */
  failures?: string;
  /** Evidence from earlier runs in this repository. */
  lessons?: string;
}

export interface AssembleInput {
  events: readonly AgentEvent[];
  prefix: CompactedPrefix | null;
  ledgerText: string;
  pins: readonly string[];
  budget: BudgetAllocation;
  meter: { measure(messages: readonly Message[]): TokenEstimate };
  staticContext?: StaticContext;
}

/**
 * The byte-stable head of the request. Only things that change rarely belong
 * here: the sealed contract, the project map, and the skills index. Anything
 * that mutates per turn is emitted later by renderVolatileState, so a provider
 * prefix cache can hit on this head across turns.
 */
function renderStaticContext(context: StaticContext | undefined): Message | null {
  if (!context) return null;
  const parts: string[] = [];
  if (context.contract?.trim()) parts.push(context.contract.trim());
  if (context.projectMap?.trim()) parts.push("", "[PROJECT MAP]", context.projectMap.trim());
  if (context.skillsIndex?.trim()) parts.push("", "[SKILLS INDEX]", context.skillsIndex.trim());
  if (parts.length === 0) return null;
  return { role: "system", content: parts.join("\n") };
}

/**
 * Per-turn state. It must NOT live in the stable head: the ledger and the
 * failure list change on almost every turn, and anything that changes resets
 * the provider's prefix cache from that byte onward.
 *
 * Placed immediately before the recent turns instead: freshness is high where
 * the model is most attentive, and cache damage stays confined to the tail.
 */
function renderVolatileState(context: StaticContext | undefined): Message | null {
  if (!context) return null;
  const parts: string[] = [];
  if (context.ledger?.trim()) parts.push(context.ledger.trim());
  if (context.failures?.trim()) parts.push("", context.failures.trim());
  if (context.lessons?.trim()) parts.push("", context.lessons.trim());
  if (context.memory?.trim()) parts.push("", "[PERSISTENT MEMORY]", context.memory.trim());
  if (parts.length === 0) return null;
  return { role: "system", content: parts.join("\n") };
}

function eventToMessage(event: AgentEvent, offloaded: ReadonlyMap<string, string>): Message | null {
  switch (event.type) {
    case "user_message":
      return { role: "user", content: event.text };
    case "assistant_message":
      return { role: "assistant", content: event.text };
    case "tool_started":
      return {
        role: "assistant",
        content: `[tool call] ${event.name}(${JSON.stringify(event.input)})`,
        toolName: event.name,
      };
    case "tool_completed": {
      // An offloaded body is replaced inline by head + tail + a pointer; the
      // full text stays in the log and the sidecar.
      const pointer = offloaded.get(event.toolCallId);
      if (pointer) {
        return { role: "tool", toolName: event.name, content: `[${event.status}] ${pointer}` };
      }
      return { role: "tool", toolName: event.name, content: `[${event.status}] ${event.output}` };
    }
    case "system_note":
      return { role: "system", content: `[NOTE] ${event.text}` };
    default:
      return null;
  }
}

/** Index of offloaded output by tool call id, so the view can stay small. */
export function offloadIndexFromEvents(events: readonly AgentEvent[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const event of events) {
    if (event.type !== "output_offloaded") continue;
    map.set(
      event.toolCallId,
      `[output offloaded: ${event.omittedChars} chars hidden, full text at ${event.path} -- use history_recover]\n` +
        `mentions: ${event.index.join(", ")}`,
    );
  }
  return map;
}

function takeFromNewest<T>(items: readonly T[], budget: number, measure: (item: T) => number): T[] {
  const taken: T[] = [];
  let used = 0;
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (item === undefined) continue;
    const cost = measure(item);
    if (used + cost > budget && taken.length > 0) break;
    used += cost;
    taken.push(item);
  }
  return taken.reverse();
}

/** Mid-text truncation that keeps head and tail and states what was cut. */
export function truncateMiddle(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const keep = Math.floor(maxChars / 2);
  const head = text.slice(0, keep);
  const tail = text.slice(text.length - keep);
  const cut = text.length - keep * 2;
  return `${head}\n\n[... ${cut} characters trimmed from this checkpoint; read the sidecar for the full text ...]\n\n${tail}`;
}

/**
 * Build the three-band sandwich:
 *   top    - stable boot prefix (contract, ledger, project map, memory, skills)
 *   middle - checkpoint summary + fact ledger + sidecar pointer + verbatim user words
 *   bottom - raw recent messages (highest attention weight)
 *
 * The middle band is capped: when it does not fit, optional material is
 * dropped in a fixed order (pins, verbatim words, then summary text) so the
 * total never exceeds the usable window.
 */
export function assembleContext(input: AssembleInput): AssembledContext {
  const { events, prefix, budget, meter } = input;
  const messageCost = (message: Message): number => meter.measure([message]).tokens;
  const staticMessage = renderStaticContext(input.staticContext);
  const volatileMessage = renderVolatileState(input.staticContext);
  const offloaded = offloadIndexFromEvents(events);

  // Raw turns are replayed for *this* session only. An earlier process that
  // worked in the same repository is represented by the checkpoint, ledger,
  // and lessons — not by replayed conversation the model would mistake for
  // its own current beliefs.
  const lastStart = [...events].reverse().find((event) => event.type === "run_started");
  const currentSession = lastStart ? sessionPrefixOf(lastStart.runId) : "";
  const sessionEvents =
    currentSession === "" ? events : events.filter((event) => sessionPrefixOf(event.runId) === currentSession);

  const bands = { static: 0, topVerbatim: 0, summary: 0, recent: 0, pins: 0, anchors: 0 };
  let forcedAnchors = 0;
  if (staticMessage) bands.static = messageCost(staticMessage);
  const prefixMessages = staticMessage ? [staticMessage] : [];
  const tailState = volatileMessage ? [volatileMessage] : [];
  const volatileCost = volatileMessage ? messageCost(volatileMessage) : 0;
  const middleBudget = Math.max(
    200,
    budget.usableTokens - bands.static - volatileCost - budget.recentBottomTokens,
  );

  if (prefix) {
    const frozen = events.filter((event) => event.seq <= prefix.frozenUpTo);
    const anchor = (text: string): number => meter.measure([{ role: "user", content: text }]).tokens;
    const scaffold = (): string[] => [
      "[CONTEXT CHECKPOINT]",
      "Messages before this checkpoint were compacted. The summary is a projection; the original events remain on disk.",
      "",
      "[FACT LEDGER]",
      input.ledgerText,
      "",
      `[FULL HISTORY] ${prefix.sidecarPath.replace(/^.*[\\/]/, "")} (history_recover accepts this name)`,
      "Recover detail the summary lost with history_recover. Trust it over the summary when they disagree.",
      "",
    ];
    const compose = (summary: string, pins: readonly string[], verbatim: readonly string[]): string => {
      const parts = scaffold();
      parts.splice(3, 0, summary, "");
      if (pins.length > 0) parts.push("[PINNED FILES]", ...pins.map((path) => `- ${path}`), "");
      if (verbatim.length > 0) parts.push("[VERBATIM USER MESSAGES]", ...verbatim, "");
      return parts.join("\n");
    };

    const userLines = frozen
      .filter((event): event is Extract<AgentEvent, { type: "user_message" }> => event.type === "user_message")
      .map((event) => `- (seq ${event.seq}) ${event.text}`);

    let pins = [...input.pins];
    let verbatim = takeFromNewest(userLines, budget.topVerbatimTokens, anchor);
    let summary = prefix.summary;

    // Drop optional material until the middle band fits its share.
    let middle = compose(summary, pins, verbatim);
    const over = (): boolean => anchor(middle) > middleBudget;

    if (over() && pins.length > 0) {
      pins = [];
      middle = compose(summary, pins, verbatim);
    }
    if (over() && verbatim.length > 0) {
      verbatim = [];
      middle = compose(summary, pins, verbatim);
    }
    if (over()) {
      const keepChars = Math.max(400, Math.floor((middleBudget - anchor(compose("", [], []))) * 3.2));
      summary = truncateMiddle(summary, keepChars);
      middle = compose(summary, pins, verbatim);
    }

    bands.topVerbatim = verbatim.reduce((sum, line) => sum + anchor(line), 0);
    bands.pins = pins.length > 0 ? anchor(pins.join("\n")) : 0;
    bands.summary = anchor(middle);

    // Raw turns are replayed for *this* session only. An earlier process that
    // worked in the same repository is represented by the checkpoint, ledger,
    // and lessons — not by replayed conversation the model would mistake for
    // its own current beliefs.
    const lastStart = [...events].reverse().find((event) => event.type === "run_started");
    const currentSession = lastStart ? sessionPrefixOf(lastStart.runId) : "";
    const recentEvents = sessionEvents.filter((event) => event.seq > prefix.frozenUpTo);
    const recentMessages = recentEvents
      .map((event) => eventToMessage(event, offloaded))
      .filter((message): message is Message => message !== null);
    const recent = takeFromNewest(recentMessages, budget.recentBottomTokens, messageCost);
    bands.recent = recent.reduce((sum, message) => sum + messageCost(message), 0);

    // Retention is an invariant, not a hope: any anchor missing from the view is
    // appended back before the request is built.
    let middleContent = middle;
    const wantedAnchors = collectAnchors(events);
    const haystack = [
      ...prefixMessages,
      { role: "user" as const, content: middleContent },
      ...tailState,
      ...recent,
    ]
      .map((message) => message.content)
      .join("\n");
    const retention = checkRetention(haystack, wantedAnchors);
    if (retention.lost.length > 0) {
      const forced = renderAnchors(
        retention.lost.map((loss) => loss.anchor),
        Math.max(400, Math.min(1_200, Math.floor(middleBudget / 4))),
      );
      if (forced) {
        middleContent = `${middleContent}\n\n${forced}`;
        forcedAnchors = retention.lost.length;
        bands.anchors = meter.measure([{ role: "user", content: forced }]).tokens;
      }
    }

    const messages = [
      ...prefixMessages,
      { role: "user" as const, content: middleContent },
      ...recent,
      // Volatile state goes last: anything that changes per turn must not sit
      // before the append-only history, or it invalidates the whole cache.
      ...tailState,
    ];
    const fitted = fit({ messages, bands }, meter, budget.usableTokens);
    return { ...fitted, forcedAnchors };
  }

  const allMessages = sessionEvents
    .map((event) => eventToMessage(event, offloaded))
    .filter((message): message is Message => message !== null);
  const recent = takeFromNewest(allMessages, budget.usableTokens - bands.static, messageCost);
  const messages = [...prefixMessages, ...recent, ...tailState];
  bands.recent = recent.reduce((sum, message) => sum + messageCost(message), 0);
  bands.summary = volatileCost;
  return { ...fit({ messages, bands }, meter, budget.usableTokens), forcedAnchors };
}

/**
 * Final safety net: a single huge message can push the view past the window
 * even after banding. Shed from the top of the recent band, then trim the
 * middle, until the measured total fits. The middle block is never removed
 * outright: it carries the sidecar pointer that keeps history recoverable.
 */
function fit(
  input: { messages: Message[]; bands: AssembledContext["bands"] },
  meter: AssembleInput["meter"],
  usable: number,
): AssembledContext {
  let working = input.messages;
  const bands = { ...input.bands };
  let estimate = meter.measure(working);

  while (estimate.tokens > usable && working.length > 1) {
    const dropIndex = working[0]?.role === "system" ? 1 : 0;
    if (dropIndex >= working.length - 1) break;
    const removed = working[dropIndex];
    if (removed && removed.content.startsWith("[CONTEXT CHECKPOINT]")) break;
    working = [...working.slice(0, dropIndex), ...working.slice(dropIndex + 1)];
    bands.recent = Math.max(0, bands.recent - meter.measure([removed as Message]).tokens);
    estimate = meter.measure(working);
  }

  if (estimate.tokens > usable) {
    const middleIndex = working.findIndex((message) => message.content.startsWith("[CONTEXT CHECKPOINT]"));
    const current = middleIndex >= 0 ? working[middleIndex] : undefined;
    if (current) {
      const before = meter.measure([current]).tokens;
      const targetChars = Math.max(300, Math.floor(current.content.length * 0.5));
      const trimmed: Message = { role: current.role, content: truncateMiddle(current.content, targetChars) };
      working = [...working.slice(0, middleIndex), trimmed, ...working.slice(middleIndex + 1)];
      bands.summary = Math.max(0, bands.summary - (before - meter.measure([trimmed]).tokens));
      estimate = meter.measure(working);
    }
  }

  return { messages: working, estimate, bands, forcedAnchors: 0 };
}