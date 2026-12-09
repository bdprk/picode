/**
 * Memory rendering. Pure: persistence lives behind the MemoryStore port.
 */

export interface MemoryState {
  plan: string;
  tasks: Array<{ text: string; done: boolean }>;
  notes: string[];
  updatedAt: number;
}

export function emptyMemory(): MemoryState {
  return { plan: "", tasks: [], notes: [], updatedAt: 0 };
}

/** Compact rendering; kept small so it can stay in context permanently. */
export function renderMemory(state: MemoryState, maxChars = 1_500): string {
  const lines: string[] = [];
  if (state.plan.trim()) lines.push(`Plan: ${state.plan.trim()}`);
  if (state.tasks.length > 0) {
    lines.push("Tasks:");
    for (const task of state.tasks) lines.push(`- [${task.done ? "x" : " "}] ${task.text}`);
  }
  if (state.notes.length > 0) {
    lines.push("Progress notes:");
    for (const note of state.notes.slice(-10)) lines.push(`- ${note}`);
  }
  const text = lines.join("\n");
  return text.length > maxChars ? `${text.slice(0, maxChars)}\n[... memory truncated]` : text;
}