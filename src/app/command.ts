/**
 * Prompt-level commands.
 *
 * A task is free text; a command owns the whole prompt, starting at its first
 * character. Keeping the recognizer pure keeps the CLI thin and the rule
 * testable without a provider.
 */

export interface ManualCompact {
  focus?: string;
}

/**
 * `/compact [focus]` — fold the workspace log into a checkpoint now.
 * Returns null when the prompt is a task, not this command.
 */
export function parseManualCompact(prompt: string): ManualCompact | null {
  const match = /^\/compact(?:\s+([\s\S]*))?$/.exec(prompt.trim());
  if (!match) return null;
  const focus = match[1]?.trim();
  return focus ? { focus } : {};
}