/**
 * Acceptance expectation parsing.
 *
 * A check that only looks at an exit code can pass while printing an error to
 * stderr, or fail to produce the artifact it claims to produce. The `expect`
 * field is therefore interpreted, not ignored:
 *
 *   "exit 0" / "exit code 0"        exit status is zero
 *   "exit 1"                        exit status is exactly one
 *   "output contains: <text>"       stdout+stderr includes the text
 *   "output matches: /<regex>/"     stdout+stderr matches the regex
 *   "file exists: <path>"           the path exists, resolved under the workspace
 *
 * An unrecognised expectation still requires exit zero, and is reported as
 * implicitly interpreted rather than silently trusted.
 */

export interface ExpectContext {
  exitCode: number | null;
  output: string;
  /**
   * Checks a workspace-relative path. Injected so this module stays pure and
   * node-free; the adapter owns resolution and containment.
   */
  pathExists?: (rawPath: string) => { ok: boolean; detail: string };
}

export interface ExpectResult {
  ok: boolean;
  /** True when the expectation was understood; false when falling back. */
  parsed: boolean;
  detail: string;
}

export function evaluateExpectation(expect: string, context: ExpectContext): ExpectResult {
  const text = expect.trim().toLowerCase();

  // Exit code forms: "exit 0", "exit code 0", "exit code equals 0".
  const exit = /^exit(?:\s+code)?(?:\s*(?:=|equals|is))?\s*(-?\d+)$/.exec(text);
  if (exit?.[1] !== undefined) {
    const wanted = Number(exit[1]);
    const ok = context.exitCode === wanted;
    return {
      ok,
      parsed: true,
      detail: `exit ${context.exitCode ?? "null"} ${ok ? "==" : "!="} ${wanted}`,
    };
  }

  // Output contains.
  const contains = /^output\s+contains\s*:\s*(.+)$/i.exec(expect.trim());
  if (contains?.[1]) {
    const needle = contains[1].trim();
    const ok = context.output.includes(needle);
    return { ok, parsed: true, detail: ok ? `output contains ${JSON.stringify(needle)}` : `missing ${JSON.stringify(needle)}` };
  }

  // Output matches a regex.
  const matches = /^output\s+matches\s*:\s*\/(.+)\/([a-z]*)$/i.exec(expect.trim());
  if (matches?.[1]) {
    try {
      const regex = new RegExp(matches[1], matches[2] ?? "");
      const ok = regex.test(context.output);
      return { ok, parsed: true, detail: ok ? `output matches /${matches[1]}/` : `output does not match /${matches[1]}/` };
    } catch {
      return { ok: false, parsed: false, detail: "invalid regular expression in expectation" };
    }
  }

  // File existence, delegated to the injected checker.
  const exists = /^file\s+exists\s*:\s*(.+)$/i.exec(expect.trim());
  if (exists?.[1]) {
    const raw = exists[1].trim();
    if (!context.pathExists) {
      return { ok: false, parsed: false, detail: "file exists check requires a filesystem adapter" };
    }
    const checked = context.pathExists(raw);
    return { ok: checked.ok, parsed: true, detail: checked.detail };
  }

  // Unknown form: fall back to the exit code, but say so.
  return {
    ok: context.exitCode === 0,
    parsed: false,
    detail: `unrecognised expectation; fell back to exit code ${context.exitCode ?? "null"}`,
  };
}