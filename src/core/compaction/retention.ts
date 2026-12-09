/**
 * Anchor retention.
 *
 * A compaction may shorten narrative freely, but it must never lose the few
 * things everything else depends on: the original requirement, the user's
 * constraints, and the acceptance checks. Without a mechanical check this is
 * exactly what quietly disappears, and neither the summary nor a human reading
 * it will notice in time.
 *
 * So: collect anchors from the log, verify they survive assembly, and force
 * them back into the view when they do not.
 */

import type { AgentEvent } from "../events.js";
import { latestContract } from "../acceptance.js";

export type AnchorKind = "requirement" | "constraint" | "criterion";

export interface Anchor {
  kind: AnchorKind;
  text: string;
  seq: number;
}

const CONSTRAINT_PATTERN =
  /不要|不许|禁止|不得|必须只能|只能|别再|不许再|务必|must not|must only|do not|don't|never|only\b|required?/i;

/** Normalize for containment checks: case, whitespace, and quote style only. */
export function normalizeAnchor(text: string): string {
  return text
    .replace(/[\u2018\u2019\u201c\u201d]/g, "'")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/**
 * Anchors the view must always contain. Deliberately small and deduplicated:
 * a constraint said five times is one anchor.
 */
export function collectAnchors(events: readonly AgentEvent[]): Anchor[] {
  const anchors: Anchor[] = [];
  const seen = new Set<string>();

  const push = (kind: AnchorKind, text: string, seq: number): void => {
    const trimmed = text.trim();
    if (trimmed.length < 4) return;
    const key = `${kind}:${normalizeAnchor(trimmed)}`;
    if (seen.has(key)) return;
    seen.add(key);
    anchors.push({ kind, text: trimmed, seq });
  };

  for (const event of events) {
    if (event.type !== "user_message") continue;
    push("requirement", event.text, event.seq);
    if (CONSTRAINT_PATTERN.test(event.text)) push("constraint", event.text, event.seq);
  }

  const contract = latestContract(events);
  if (contract) {
    push("requirement", contract.requirement, 0);
    for (const criterion of contract.criteria) {
      push("criterion", criterion.check, 0);
    }
  }

  return anchors;
}

export interface RetentionLoss {
  anchor: Anchor;
  /** How the anchor normally survives: a band or the ledger. */
  expectedIn: "top-verbatim" | "ledger" | "contract";
}

export interface RetentionReport {
  retained: number;
  lost: RetentionLoss[];
}

/** Check which anchors are absent from the assembled text. */
export function checkRetention(assembledText: string, anchors: readonly Anchor[]): RetentionReport {
  const haystack = normalizeAnchor(assembledText);
  let retained = 0;
  const lost: RetentionLoss[] = [];

  for (const anchor of anchors) {
    const needle = normalizeAnchor(anchor.text);
    if (needle && haystack.includes(needle)) {
      retained += 1;
      continue;
    }
    lost.push({
      anchor,
      expectedIn: anchor.kind === "requirement" ? "contract" : anchor.kind === "constraint" ? "ledger" : "contract",
    });
  }

  return { retained, lost };
}

/** Bounded block that forces lost anchors back into the view. */
export function renderAnchors(anchors: readonly Anchor[], maxChars = 1_200): string {
  if (anchors.length === 0) return "";
  const lines = ["[ANCHORS - DO NOT DISCARD]"];
  let used = 0;
  for (const anchor of anchors) {
    const line = `- (${anchor.kind}) ${anchor.text.replace(/\s+/g, " ").trim()}`;
    if (used + line.length > maxChars) {
      lines.push("- (more anchors omitted; read history_recover)");
      break;
    }
    used += line.length;
    lines.push(line);
  }
  return lines.join("\n");
}