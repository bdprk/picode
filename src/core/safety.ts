/**
 * Hard safety boundary. There is no confirmation prompt: operations are either
 * allowed by the allowlist or refused by the denylist, in code.
 */

export interface CommandVerdict {
  allowed: boolean;
  reason?: string;
}

const DENIED: Array<{ pattern: RegExp; reason: string }> = [
  { pattern: /\brm\s+(-[a-zA-Z]*[rf][a-zA-Z]*|-[a-zA-Z]+ [a-zA-Z]*[rf][a-zA-Z]*)\b/, reason: "recursive or forced delete" },
  { pattern: /\bgit\s+push\b/, reason: "pushing to a remote is outside the sandbox contract" },
  { pattern: /\bgit\s+reset\s+--hard\b/, reason: "hard reset destroys uncommitted work" },
  { pattern: /\bgit\s+clean\s+-[a-zA-Z]*[fd]/, reason: "git clean removes untracked work" },
  { pattern: /\bgit\s+checkout\s+--\s+\./, reason: "discarding the whole working tree" },
  { pattern: /\b(shutdown|reboot|halt)\b/, reason: "host lifecycle command" },
  { pattern: /\b(curl|wget)\b[^|]*\|\s*(sh|bash)\b/, reason: "piping a remote script into a shell" },
  { pattern: /\bdrop\s+(table|database)\b/i, reason: "destructive database operation" },
  { pattern: /\bchmod\s+-R\s+777\b/, reason: "recursive permission widening" },
];

const ALLOWED_TOOLS = new Set([
  "read",
  "write",
  "edit",
  "bash",
  "grep",
  "glob",
  "ls",
  "skill_load",
  "history_search",
  "repo_map",
  "test_plan",
  "history_recover",
  "memory_plan",
  "memory_task_add",
  "memory_task_done",
  "memory_note",
  "contract_set",
  "contract_show",
  "contract_revise",
  "acceptance_run",
  "task_add",
  "task_update",
  "task_block",
  "task_show",
]);

export function checkCommand(command: string): CommandVerdict {
  for (const rule of DENIED) {
    if (rule.pattern.test(command)) return { allowed: false, reason: rule.reason };
  }
  return { allowed: true };
}

export function checkToolName(name: string): CommandVerdict {
  if (ALLOWED_TOOLS.has(name)) return { allowed: true };
  return { allowed: false, reason: `tool not on the allowlist: ${name}` };
}