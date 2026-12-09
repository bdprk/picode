/**
 * Lessons: the harness learns from its own runs.
 *
 * Self-evolution, in a form that is auditable rather than mystical. After each
 * run the runtime records *what actually worked* for this repository: which
 * tool sequence completed acceptance, which failures repeated, which edits were
 * rejected. The next run in the same repo reads those lessons before it starts.
 *
 * Three kinds of evidence, all derived from the event log:
 *
 *   pattern     - a tool sequence that ended in `complete` (with its order)
 *   pitfall     - a guard rejection that happened more than once
 *   habit       - a repeated failure fingerprint that never resolved
 *
 * Nothing here is model-authored prose: it is counted from events, so a lesson
 * can be traced back to the run that produced it.
 */

import type { AgentEvent } from "./events.js";

export interface Lesson {
  kind: "pattern" | "pitfall" | "habit";
  text: string;
  /** How many runs this evidence came from. */
  weight: number;
  /** Seq of the run that last confirmed it. */
  lastSeq: number;
}

export interface LessonsStore {
  load(): Promise<Lesson[]>;
  save(lessons: Lesson[]): Promise<void>;
}

/** Derive lessons from one run's events. Deterministic. */
export function deriveLessons(events: readonly AgentEvent[]): Lesson[] {
  const lessons: Lesson[] = [];
  const completed = events.some((event) => event.type === "run_completed" && event.status === "complete");
  if (!completed) return lessons;

  const toolOrder: string[] = [];
  const seen = new Set<string>();
  for (const event of events) {
    if (event.type !== "tool_started") continue;
    if (seen.has(event.name)) continue;
    seen.add(event.name);
    toolOrder.push(event.name);
  }
  if (toolOrder.length > 0) {
    lessons.push({
      kind: "pattern",
      text: `A run like this completed with: ${toolOrder.join(" -> ")}`,
      weight: 1,
      lastSeq: events[events.length - 1]?.seq ?? 0,
    });
  }

  const refusals = new Map<string, number>();
  for (const event of events) {
    if (event.type !== "system_note") continue;
    const match = /^\[(?:REFUSED|GUARD) ([a-z_]+)\]/.exec(event.text);
    if (!match?.[1]) continue;
    refusals.set(match[1], (refusals.get(match[1]) ?? 0) + 1);
  }
  for (const [code, count] of refusals) {
    if (count >= 2) {
      lessons.push({
        kind: "pitfall",
        text: `${code} was refused ${count} times in a run that still completed; avoid triggering it`,
        weight: count,
        lastSeq: events[events.length - 1]?.seq ?? 0,
      });
    }
  }

  return lessons;
}

/** Merge new evidence with an existing store: same lesson text accumulates weight. */
export function mergeLessons(existing: readonly Lesson[], incoming: readonly Lesson[]): Lesson[] {
  const byText = new Map<string, Lesson>();
  for (const lesson of [...existing, ...incoming]) {
    const current = byText.get(lesson.text);
    if (current) {
      current.weight += lesson.weight;
      current.lastSeq = Math.max(current.lastSeq, lesson.lastSeq);
    } else {
      byText.set(lesson.text, { ...lesson });
    }
  }
  return [...byText.values()].sort((a, b) => b.weight - a.weight).slice(0, 12);
}

export function renderLessons(lessons: readonly Lesson[]): string {
  if (lessons.length === 0) return "";
  const lines = ["[LESSONS FROM EARLIER RUNS IN THIS REPO]"];
  for (const lesson of lessons.slice(0, 6)) {
    lines.push(`- (${lesson.kind}, seen ${lesson.weight}x) ${lesson.text}`);
  }
  lines.push("These are counted from real runs, not advice: prefer the proven sequence.");
  return lines.join("\n");
}
