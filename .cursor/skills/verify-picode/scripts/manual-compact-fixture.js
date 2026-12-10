/**
 * Build a fixture log for the manual /compact drive.
 *
 * The compacting golden stores each summariser key as `kind\n<event lines>\n
 * <prior summary>\n<instructions>`, with the volatile event fields stripped.
 * Taking the first entry's event lines and re-adding seq/ts/runId yields a log
 * whose frozen slice normalises back to exactly that key — so /compact can run
 * offline against the recorded summaries.
 *
 * Usage: node manual-compact-fixture.js <golden.summaries> <out/run.jsonl>
 */
import { readFileSync, writeFileSync } from "node:fs";

const [summariesPath, outPath] = process.argv.slice(2);
if (!summariesPath || !outPath) {
  console.error("usage: manual-compact-fixture.js <golden.summaries> <out/run.jsonl>");
  process.exit(2);
}

const entries = readFileSync(summariesPath, "utf8")
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line));
const first = entries[0];
if (!first?.key) {
  console.error("no summary entries in the golden");
  process.exit(1);
}

const lines = String(first.key).split("\n");
lines.shift(); // shard kind
const instructions = lines.pop() ?? "";
const prior = lines.pop() ?? "";
if (prior || instructions) {
  console.error("the first summary entry must have no prior checkpoint and no focus");
  process.exit(1);
}

const events = lines.map((line, index) => {
  const shape = JSON.parse(line);
  return { seq: index + 1, ts: 1_000 + index, runId: "fixture", ...shape };
});
writeFileSync(outPath, events.map((event) => JSON.stringify(event)).join("\n") + "\n", "utf8");
console.log(`fixture: ${events.length} events for the first frozen slice`);