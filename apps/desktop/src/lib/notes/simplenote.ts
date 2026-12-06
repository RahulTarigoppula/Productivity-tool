/** Simplenote's export (notes.json): {"activeNotes": [{content, tags, creationDate, …}], "trashedNotes": […]}.
 *  A note's first line is its title; the text is usually Markdown already. */
import { isoDate, oneLine, plainToMarkdown, tidy, toTag } from "./markdown";

export function isSimplenoteExport(v: unknown): v is { activeNotes: unknown[]; trashedNotes?: unknown[] } {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  return Array.isArray(o.activeNotes) && o.activeNotes.every((n) => !!n && typeof n === "object" && typeof (n as Record<string, unknown>).content === "string");
}

export interface SimplenoteResult {
  markdown: string;
  notes: number;
  trashed: number;
}

export function simplenoteToMarkdown(data: { activeNotes: unknown[]; trashedNotes?: unknown[] }): SimplenoteResult {
  const docs: string[] = [];
  for (const raw of data.activeNotes) {
    const n = raw as Record<string, unknown>;
    const text = plainToMarkdown(String(n.content ?? "")).replace(/^\s+/, "");
    const nl = text.indexOf("\n");
    const first = nl < 0 ? text : text.slice(0, nl);
    const rest = nl < 0 ? "" : text.slice(nl + 1).trim();
    const title = oneLine(first.replace(/^#{1,6}\s+/, "")) || "Untitled note";
    const parts = [`# ${title}`];
    if (rest) parts.push(rest);
    const tags = Array.isArray(n.tags) ? n.tags.map((t) => toTag(String(t ?? ""))).filter(Boolean) : [];
    if (tags.length) parts.push(tags.join(" "));
    const created = typeof n.creationDate === "string" ? isoDate(new Date(n.creationDate)) : null;
    if (created) parts.push(`*Created ${created} in Simplenote*`);
    docs.push(parts.join("\n\n"));
  }
  return { markdown: tidy(docs.join("\n\n")), notes: docs.length, trashed: Array.isArray(data.trashedNotes) ? data.trashedNotes.length : 0 };
}
