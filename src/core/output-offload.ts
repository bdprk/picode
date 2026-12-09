/**
 * Tool-output offload.
 *
 * In a long coding task the largest context consumers are test logs and build
 * output, not conversation. Keeping them inline is what forces compaction to
 * run at all. Offloading the full body to the sidecar and leaving head + tail
 * plus a pointer keeps the wire small while preserving the exact bytes.
 */

export interface OffloadPolicy {
  /** Above this many characters, the body moves to the sidecar. */
  offloadChars: number;
  /** Characters kept from the start and from the end of the body. */
  keepChars: number;
}

export const DEFAULT_OFFLOAD_POLICY: OffloadPolicy = {
  offloadChars: 4_000,
  keepChars: 1_200,
};

export interface OffloadedOutput {
  /** What goes into the context: head, tail, and a pointer. */
  text: string;
  /** Where the exact bytes live. */
  path: string;
  /** Characters removed from the inline view. */
  omittedChars: number;
}

export function shouldOffload(output: string, policy: OffloadPolicy = DEFAULT_OFFLOAD_POLICY): boolean {
  return output.length > policy.offloadChars;
}

export function buildOffloadedOutput(
  output: string,
  path: string,
  policy: OffloadPolicy = DEFAULT_OFFLOAD_POLICY,
): OffloadedOutput {
  const head = output.slice(0, policy.keepChars);
  const tail = output.slice(Math.max(policy.keepChars, output.length - policy.keepChars));
  const omittedChars = Math.max(0, output.length - head.length - tail.length);
  const text = [
    head,
    "",
    `[... ${omittedChars} characters omitted. Full output: ${path} -- call history_recover with this path to read it verbatim ...]`,
    "",
    tail,
  ].join("\n");
  return { text, path, omittedChars };
}

/**
 * Extract the code identifiers and paths that make an output searchable later.
 * Machine-extracted, so it never drifts the way a model summary does.
 */
export function offloadIndex(output: string, maxItems = 8): string[] {
  const found = new Set<string>();
  for (const match of output.matchAll(/[A-Za-z0-9_./-]+\.[A-Za-z0-9]+(?::\d+)?/g)) {
    if (match[0].length > 3) found.add(match[0]);
    if (found.size >= maxItems) break;
  }
  for (const match of output.matchAll(/\bE[A-Z0-9_]{2,}\b/g)) {
    if (match[0]) found.add(match[0]);
    if (found.size >= maxItems + 2) break;
  }
  return [...found];
}