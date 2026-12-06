/** Google Keep notes from Google Takeout: one .json and one .html file per note. */
import { htmlToMarkdown, parseHtml } from "./html";
import { isoDate, oneLine, plainToMarkdown, safeHref, safeLocalRef, tidy, toTag, escapeInline } from "./markdown";

export interface KeepNote {
  title?: unknown;
  textContent?: unknown;
  textContentHtml?: unknown;
  listContent?: unknown;
  labels?: unknown;
  color?: unknown;
  isPinned?: unknown;
  isArchived?: unknown;
  isTrashed?: unknown;
  createdTimestampUsec?: unknown;
  userEditedTimestampUsec?: unknown;
  attachments?: unknown;
  annotations?: unknown;
}

/** Fields only a Keep export has; one of them must be there besides the note's text. */
const KEEP_FIELDS = ["userEditedTimestampUsec", "createdTimestampUsec", "isTrashed", "isArchived", "isPinned"];

/** Whether a parsed JSON value is clearly a Google Keep note (not just any JSON with a "title"). */
export function isKeepNote(v: unknown): v is KeepNote {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  const hasBody = typeof o.textContent === "string" || Array.isArray(o.listContent);
  return hasBody && KEEP_FIELDS.some((k) => k in o);
}

const str = (v: unknown) => (typeof v === "string" ? v : "");
const usecDate = (v: unknown) => {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  return Number.isFinite(n) && n > 0 ? isoDate(new Date(n / 1000)) : null;
};

/** One Keep note as Markdown: "# Title", the text, "- [ ] / - [x]" tasks, pictures and #labels. */
export function keepNoteToMarkdown(note: KeepNote): string {
  const parts: string[] = [];
  const title = oneLine(str(note.title));
  if (title) parts.push(`# ${escapeInline(title)}`);
  const text = str(note.textContent);
  if (text.trim()) parts.push(plainToMarkdown(text).trim());
  if (Array.isArray(note.listContent)) {
    const items = note.listContent
      .filter((i): i is { text?: unknown; isChecked?: unknown } => !!i && typeof i === "object")
      .map((i) => `- [${i.isChecked === true ? "x" : " "}] ${plainToMarkdown(oneLine(str(i.text)))}`);
    if (items.length) parts.push(items.join("\n"));
  }
  if (Array.isArray(note.annotations)) {
    const links = note.annotations
      .map((a) => (a && typeof a === "object" ? (a as Record<string, unknown>) : {}))
      .map((a) => ({ href: safeHref(str(a.url)), title: oneLine(str(a.title)) }))
      .filter((a) => a.href)
      .map((a) => `- [${escapeInline(a.title || a.href!)}](${a.href})`);
    if (links.length) parts.push(links.join("\n"));
  }
  if (Array.isArray(note.attachments)) {
    const pics = note.attachments
      .map((a) => (a && typeof a === "object" ? (a as Record<string, unknown>) : {}))
      .map((a) => ({ ref: safeLocalRef(str(a.filePath)), image: /^image\//.test(str(a.mimetype)) }))
      .filter((a) => a.ref)
      .map((a) => (a.image ? `![](${a.ref})` : `[Attachment](${a.ref})`));
    if (pics.length) parts.push(pics.join("\n"));
  }
  const labels = Array.isArray(note.labels)
    ? note.labels.map((l) => toTag(l && typeof l === "object" ? str((l as Record<string, unknown>).name) : "")).filter(Boolean)
    : [];
  if (labels.length) parts.push(labels.join(" "));
  const meta: string[] = [];
  const created = usecDate(note.createdTimestampUsec);
  const edited = usecDate(note.userEditedTimestampUsec);
  if (created) meta.push(`Created ${created}`);
  if (edited && edited !== created) meta.push(`edited ${edited}`);
  if (note.isPinned === true) meta.push("pinned");
  if (note.isArchived === true) meta.push("archived");
  if (note.isTrashed === true) meta.push("in the trash");
  if (meta.length) parts.push(`*${meta.join(", ")} in Google Keep*`);
  return tidy(parts.join("\n\n"));
}

/** Several Keep notes (a JSON array, as some tools write them) as one document. */
export function keepNotesToMarkdown(notes: KeepNote[]): string {
  return tidy(notes.map(keepNoteToMarkdown).join("\n\n"));
}

/** Whether an HTML file is a note from Google Keep's Takeout export. */
export function isKeepHtml(html: string): boolean {
  const head = html.slice(0, 200_000);
  return /<div class="note\b/.test(head) && /class="heading"/.test(head) && /class="(title|content|list(item)?)"/.test(head);
}

/** A Keep note's HTML page as Markdown (the same layout as from its .json). */
export function keepHtmlToMarkdown(html: string): string {
  const doc = parseHtml(html);
  const notes = Array.from(doc.querySelectorAll("div.note")).slice(0, 10_000);
  if (!notes.length) throw new Error("This page does not contain a Google Keep note.");
  return tidy(notes.map(keepHtmlNote).join("\n\n"));
}

function keepHtmlNote(note: Element): string {
  const parts: string[] = [];
  const title = oneLine(note.querySelector(".title")?.textContent ?? "");
  if (title) parts.push(`# ${escapeInline(title)}`);
  const content = note.querySelector(".content");
  if (content) {
    const md = htmlToMarkdown(content).markdown.trim();
    if (md) parts.push(md);
  }
  const items = Array.from(note.querySelectorAll(".listitem")).map((li) => {
    const bullet = li.querySelector(".bullet")?.textContent ?? "";
    const checked = /[☑☒✓✔]/.test(bullet) || li.classList.contains("checked") || !!li.querySelector("input[checked]");
    const text = oneLine(li.querySelector(".text")?.textContent ?? li.textContent?.replace(bullet, "") ?? "");
    return `- [${checked ? "x" : " "}] ${escapeInline(text)}`;
  });
  if (items.length) parts.push(items.join("\n"));
  const links = Array.from(note.querySelectorAll(".annotation a, .annotations a"))
    .map((a) => ({ href: safeHref(a.getAttribute("href")), title: oneLine(a.textContent ?? "") }))
    .filter((a) => a.href)
    .map((a) => `- [${escapeInline(a.title || a.href!)}](${a.href})`);
  if (links.length) parts.push(links.join("\n"));
  const pics = Array.from(note.querySelectorAll(".attachments img"))
    .map((img) => safeLocalRef(img.getAttribute("src")))
    .filter(Boolean)
    .map((r) => `![](${r})`);
  if (pics.length) parts.push(pics.join("\n"));
  const labels = Array.from(note.querySelectorAll(".chip.label .label-name, .label-name"))
    .map((l) => toTag(l.textContent ?? ""))
    .filter((t, i, all) => t && all.indexOf(t) === i);
  if (labels.length) parts.push(labels.join(" "));
  return tidy(parts.join("\n\n"));
}
