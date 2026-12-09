/**
 * History recovery: the model's own read-back surface over the append-only
 * log. Two operations, both deterministic:
 *
 *   history_search  - keyword search over event text, returns seq + snippet
 *   history_recover - exact bytes for a seq range or an offloaded path
 *
 * There is deliberately no "compress" tool: compaction timing belongs to the
 * runtime, not to a model's judgement.
 */

import type { AgentEvent } from "./events.js";

export interface SearchHit {
  seq: number;
  type: string;
  snippet: string;
}

const SEARCHABLE = new Set([
  "user_message",
  "assistant_message",
  "tool_started",
  "tool_completed",
  "observation_added",
  "system_note",
  "compaction_committed",
]);

export function searchEvents(events: readonly AgentEvent[], query: string, limit = 8): SearchHit[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];

  const hits: SearchHit[] = [];
  for (let i = events.length - 1; i >= 0 && hits.length < limit; i--) {
    const event = events[i];
    if (!event || !SEARCHABLE.has(event.type)) continue;
    const text = eventText(event);
    if (!text) continue;
    const at = text.toLowerCase().indexOf(needle);
    if (at < 0) continue;
    const from = Math.max(0, at - 80);
    const snippet = text.slice(from, Math.min(text.length, at + needle.length + 120));
    hits.push({ seq: event.seq, type: event.type, snippet });
  }
  return hits;
}

export function eventText(event: AgentEvent): string {
  switch (event.type) {
    case "user_message":
    case "assistant_message":
      return event.text;
    case "tool_started":
      return `${event.name} ${JSON.stringify(event.input)}`;
    case "tool_completed":
      return `${event.name} [${event.status}] ${event.output}`;
    case "observation_added":
      return `${event.name}: ${event.summary}`;
    case "system_note":
      return event.text;
    case "compaction_committed":
      return `checkpoint up to seq ${event.frozenUpTo} (${event.reason}) ${event.summary}`;
    default:
      return "";
  }
}

export function renderRange(events: readonly AgentEvent[], from: number, to: number, maxChars = 20_000): string {
  const slice = events.filter((event) => event.seq >= from && event.seq <= to);
  if (slice.length === 0) return `no events between seq ${from} and ${to}`;
  const text = slice.map((event) => `${event.seq} ${event.type}: ${eventText(event)}`).join("\n\n");
  return text.length > maxChars
    ? `${text.slice(0, maxChars)}\n\n[... range truncated; narrow the seq window ...]`
    : text;
}