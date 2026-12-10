/**
 * Stable keys for recorded transcripts.
 *
 * Two independent needs, both pure:
 *
 *   stableStringify - a value's JSON shape with keys sorted, so two equal
 *                     argument objects produce one key;
 *   stableForHash   - a text with timestamps and durations normalized, so two
 *                     otherwise identical requests whose *tool output* differs
 *                     only in timings still match. What the model reads is
 *                     never changed; only the hash input is.
 */

/**
 * Locale-independent ordering: compare UTF-16 code units. `localeCompare`
 * changes order with the host locale (ä sorts differently in de vs sv), which
 * would make replay keys and map order depend on where the code runs.
 */
export function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => compareCodeUnits(a, b));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`).join(",")}}`;
}

export function stableForHash(content: string): string {
  return content
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?/g, "<timestamp>")
    .replace(/duration_ms[:= ]+\d+(?:\.\d+)?/g, "duration_ms <n>")
    .replace(/\b\d+(?:\.\d+)?ms\b/g, "<ms>")
    .replace(/\b\d{2}:\d{2}:\d{2}(?:\.\d+)?\b/g, "<time>");
}