/** Node child_process runner. Policy is injected, not imported. */

import { exec } from "node:child_process";

import type { CommandPolicy, CommandResult, CommandRunner } from "../../runtime/ports.js";

export class NodeCommandRunner implements CommandRunner {
  constructor(
    private readonly cwd: string,
    private readonly policy: CommandPolicy,
    private readonly options: { timeoutMs?: number; maxBuffer?: number; env?: NodeJS.ProcessEnv } = {},
  ) {}

  run(command: string, signal: AbortSignal): Promise<CommandResult> {
    const verdict = this.policy.checkCommand(command);
    if (!verdict.allowed) {
      return Promise.resolve({ ok: false, exitCode: null, output: `refused: ${verdict.reason ?? "denied"}` });
    }

    return new Promise((resolve) => {
      const child = exec(
        command,
        {
          cwd: this.cwd,
          timeout: this.options.timeoutMs ?? 120_000,
          maxBuffer: this.options.maxBuffer ?? 1_000_000,
          windowsHide: true,
          // Minimal environment: secrets must never reach tool output.
          env: this.options.env ?? minimalEnv(),
        },
        (error, stdout, stderr) => {
          const output = `${stdout}${stderr}`.trim();
          if (!error) {
            resolve({ ok: true, exitCode: 0, output });
            return;
          }
          resolve({
            ok: false,
            exitCode: typeof error.code === "number" ? error.code : null,
            output: output || error.message,
          });
        },
      );

      const abort = (): void => {
        child.kill();
      };
      if (signal.aborted) abort();
      else signal.addEventListener("abort", abort, { once: true });
    });
  }
}

/** Only what a toolchain needs; credentials and cloud keys are dropped. */
export function minimalEnv(): NodeJS.ProcessEnv {
  const allow = ["PATH", "Path", "PATHEXT", "HOME", "USERPROFILE", "SystemRoot", "windir", "TEMP", "TMP", "LANG", "LC_ALL", "SHELL"] as const;
  const env: NodeJS.ProcessEnv = {};
  for (const key of allow) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}