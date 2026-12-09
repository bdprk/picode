/**
 * Reviewer input construction.
 *
 * The reviewer must not be fed the agent's own narrative: if it reads the same
 * summary the agent wrote, it inherits the same blind spots and rubber-stamps
 * the work. Its whole value is an independent read of what actually changed.
 *
 * So the prompt is built only from:
 *   - the user's own words (verbatim)
 *   - the sealed contract and its acceptance results
 *   - the diff of the working tree
 * Nothing the agent wrote about itself is included.
 */

import { latestContract, latestSealSeq } from "./acceptance.js";
import type { SealedContract } from "./acceptance-integrity.js";
import { alreadySatisfiedAtBase } from "./acceptance-integrity.js";
import type { AgentEvent } from "./events.js";
import { latestRunStartSeq } from "./events.js";

export interface ReviewMaterial {
  userWords: string[];
  requirement: string;
  criteria: Array<{ id: string; check: string; expect: string }>;
  acceptance: Array<{ id: string; ok: boolean; output: string }>;
  /** Unified diff text, truncated. The core evidence. */
  diff: string;
  /** Files the agent changed, from the log rather than from its prose. */
  changedFiles: string[];
  /** True when a user-named check already passed on the untouched tree. */
  alreadySatisfied: boolean;
}

const MAX_DIFF_CHARS = 24_000;

export function buildReviewMaterial(events: readonly AgentEvent[], diff: string): ReviewMaterial {
  const userWords: string[] = [];
  for (const event of events) {
    if (event.type === "user_message") userWords.push(event.text);
  }

  const contract = latestContract(events) as SealedContract | null;
  // Only acceptance recorded for the contract under review — and in the run
  // being reviewed — is shown. Stale greens would rubber-stamp the verdict.
  const bound = Math.max(latestSealSeq(events), latestRunStartSeq(events));

  let acceptance: ReviewMaterial["acceptance"] = [];
  for (const event of events) {
    if (event.type === "acceptance_checked" && event.seq > bound) {
      acceptance = event.results.map((result) => ({ id: result.id, ok: result.ok, output: result.output }));
    }
  }

  const changed = new Set<string>();
  for (const event of events) {
    if (event.type !== "tool_completed" || event.status !== "success") continue;
    if (event.name !== "edit" && event.name !== "write") continue;
    const before = events.filter(
      (candidate) => candidate.type === "tool_started" && candidate.toolCallId === event.toolCallId,
    );
    for (const call of before) {
      if (call.type !== "tool_started") continue;
      const path = typeof call.input["path"] === "string" ? call.input["path"] : "";
      if (path) changed.add(path);
    }
  }

  return {
    userWords,
    requirement: contract?.requirement ?? "(no contract recorded)",
    criteria: contract?.criteria ?? [],
    acceptance,
    diff: diff.length > MAX_DIFF_CHARS ? `${diff.slice(0, MAX_DIFF_CHARS)}\n[... diff truncated ...]` : diff,
    changedFiles: [...changed].sort(),
    alreadySatisfied: alreadySatisfiedAtBase(events),
  };
}

export const REVIEWER_SYSTEM_PROMPT = `You are a code reviewer with an independent context. You did not write this code and you have not seen the author's reasoning.

Judge only what is in front of you: the user's own words, the acceptance contract, the acceptance results, and the diff.

Refuse approval when any of these hold:
- the diff does not address the user's stated requirement
- the diff is empty AND the requirement asked for a change to the code
- a criterion is unchecked or failing
- the diff weakens a test (deleted assertions, added skip/only/xfail, tautologies)
- the diff changes behaviour the user explicitly said not to change
- the diff adds a dependency, a network call, or a destructive operation not asked for

An empty diff is acceptable only when the requirement was investigative (read, report, explain) rather than a code change, or when the material states that the run base already satisfied the requirement: the tree was untouched by this run, and a check the user named already passes on it. In that case approve; do not demand a manufactured change.

If the requirement asked for a change, the diff is empty, and the material does NOT state that the base already satisfied it, refuse.

Do not ask for stylistic changes. Do not invent requirements the user did not state.

Answer with a JSON object only:
{"approved": true|false, "issues": ["short, specific, actionable"]}`;

export function renderReviewPrompt(material: ReviewMaterial): string {
  const lines: string[] = [];
  lines.push("## User's own words");
  for (const text of material.userWords) lines.push(`- ${text}`);

  lines.push("", "## Contract");
  lines.push(`requirement: ${material.requirement}`);
  for (const criterion of material.criteria) {
    lines.push(`- ${criterion.id}: \`${criterion.check}\` -> ${criterion.expect}`);
  }

  lines.push("", "## Acceptance results");
  if (material.acceptance.length === 0) lines.push("(never run)");
  for (const result of material.acceptance) {
    lines.push(`- ${result.ok ? "PASS" : "FAIL"} ${result.id}`);
  }

  if (material.alreadySatisfied) {
    lines.push("", "## State at run start");
    lines.push(
      "already satisfied: a check named in the user's own words passed before any edit; this run did not need to change the tree.",
    );
  }

  lines.push("", "## Changed files");
  if (material.changedFiles.length === 0) lines.push("(none)");
  for (const path of material.changedFiles) lines.push(`- ${path}`);

  lines.push("", "## Diff");
  lines.push("```diff");
  lines.push(material.diff.trim() || "(empty diff)");
  lines.push("```");

  return lines.join("\n");
}

/**
 * Parse the reviewer's answer. A malformed answer is treated as a refusal:
 * silence must never be read as approval.
 *
 * Primary format is JSON. Models that answer in prose are still honoured when
 * the intent is unambiguous ("approve"/"approved"/"lgtm" vs "reject"/"refuse"),
 * because failing to parse a clear prose verdict is a harness bug, not the
 * reviewer's fault.
 */
export function parseReviewAnswer(text: string): { approved: boolean; issues: string[]; unavailable?: boolean } {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start !== -1 && end > start) {
    try {
      const parsed = JSON.parse(text.slice(start, end + 1)) as { approved?: unknown; issues?: unknown };
      const approved = parsed.approved === true;
      const issues = Array.isArray(parsed.issues)
        ? parsed.issues.filter((issue): issue is string => typeof issue === "string")
        : [];
      if (!approved && issues.length === 0) {
        return { approved: false, issues: ["reviewer refused without stating an issue"] };
      }
      return { approved, issues };
    } catch {
      // Fall through to prose parsing below.
    }
  }

  const lower = text.toLowerCase();
  // Negation wins: strip "not approved" / "not approve" before matching.
  const stripped = lower.replace(/\bnot (?:approve|approved|approval)\b/g, "no verdict");
  const rejects = /\b(reject(?:ing|ed)?|refuse(?:d)?|no verdict|does not pass|no, |nitpick|blocking)\b/.test(stripped);
  const approves = /\b(approve|approved|lgtm|ship it|looks good|yes, approve)\b/.test(stripped);
  if (rejects && !approves) {
    return { approved: false, issues: ["reviewer rejected in prose"] };
  }
  if (approves) {
    return { approved: true, issues: [] };
  }
  // No verdict at all is a protocol failure, not a considered refusal.
  return { approved: false, unavailable: true, issues: ["reviewer returned no parseable verdict"] };
}