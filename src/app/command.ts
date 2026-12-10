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
 *
 * Git Bash (MSYS) rewrites a leading "/" argument into a Windows path before
 * the process starts: `picode "/compact"` arrives as `D:/DevTools/Git/compact`.
 * The drive-letter form is accepted too, with any trailing words as the focus,
 * so the command works in the shell Windows users actually have.
 */
export function parseManualCompact(prompt: string): ManualCompact | null {
  const trimmed = prompt.trim();
  const direct = /^\/compact(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (direct) {
    const focus = direct[1]?.trim();
    return focus ? { focus } : {};
  }
  const msys = /^[A-Za-z]:[\\/][\s\S]*[\\/]compact(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (msys) {
    const focus = msys[1]?.trim();
    return focus ? { focus } : {};
  }
  return null;
}

export interface ManualCompactReport {
  text: string;
  /** True only when summarisation itself failed; an empty log is not an error. */
  failed: boolean;
}

/** What the CLI prints for `/compact`, and whether it exits non-zero. */
export function manualCompactReport(
  result: { compacted: boolean; frozenUpTo: number | null },
  emptyReason: string,
): ManualCompactReport {
  if (result.compacted) {
    return { text: `compacted up to seq ${result.frozenUpTo}`, failed: false };
  }
  const reason = emptyReason.trim();
  return {
    text: `nothing to compact${reason ? ` (${reason})` : ""}`,
    failed: reason.startsWith("every shard failed"),
  };
}