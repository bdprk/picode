/**
 * Skills: only name + description stay in context. The body is loaded on
 * demand by a SkillSource adapter, so domain knowledge never fills the window
 * until it is actually needed.
 *
 * This module is pure: parsing and rendering only.
 */

export interface SkillMeta {
  name: string;
  description: string;
  dir: string;
}

export function parseFrontmatter(text: string): { name?: string; description?: string } {
  if (!text.startsWith("---")) return {};
  const end = text.indexOf("\n---", 3);
  if (end === -1) return {};
  const block = text.slice(3, end);
  const result: { name?: string; description?: string } = {};
  for (const line of block.split("\n")) {
    const match = /^(name|description):\s*(.+)$/.exec(line.trim());
    if (!match) continue;
    const [, key, value] = match;
    if (!value) continue;
    const cleaned = value.replace(/^["']|["']$/g, "");
    if (key === "name") result.name = cleaned;
    if (key === "description") result.description = cleaned;
  }
  return result;
}

export function renderSkillsIndex(metas: readonly SkillMeta[]): string {
  if (metas.length === 0) return "";
  return metas.map((meta) => `- ${meta.name}: ${meta.description}`).join("\n");
}