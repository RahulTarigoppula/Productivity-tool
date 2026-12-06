/** Evernote exports (.enex): XML with one <note> per note, each holding its title, its body as
 *  ENML (a form of HTML) inside <content>, tags and dates. Attachments (<resource>) are left out.
 *  The envelope is read by scanning rather than by building one huge XML tree, so an export full
 *  of pictures (megabytes of base64) still converts quickly. */
import { htmlToMarkdown, parseHtml } from "./html";
import { escapeInline, isoDate, oneLine, tidy, toTag } from "./markdown";

export interface EnexResult {
  markdown: string;
  notes: number;
  /** Pictures and attachments that are not included. */
  skippedMedia: number;
}

/** Most notes read from one export (the rest are left out, and the count says so). */
export const MAX_NOTES = 20_000;

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

/** XML text with its entities and CDATA sections resolved. */
export function xmlText(raw: string): string {
  let out = "";
  let i = 0;
  while (i < raw.length) {
    const cd = raw.indexOf("<![CDATA[", i);
    const end = cd < 0 ? raw.length : cd;
    out += raw.slice(i, end).replace(/<[^>]*>/g, "").replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
      if (e[0] === "#") {
        const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        return code > 0 && code < 0x110000 && !(code >= 0xd800 && code < 0xe000) ? String.fromCodePoint(code) : "";
      }
      return ENTITIES[e.toLowerCase()] ?? m;
    });
    if (cd < 0) break;
    const close = raw.indexOf("]]>", cd + 9);
    out += raw.slice(cd + 9, close < 0 ? raw.length : close);
    i = close < 0 ? raw.length : close + 3;
  }
  return out;
}

/** The text of each <tag>…</tag> directly in a note (not inside its content or resources). */
function fields(note: string, tag: string): string[] {
  const out: string[] = [];
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, "g");
  for (let m; (m = re.exec(note)); ) out.push(xmlText(m[1]));
  return out;
}

function enexDate(s: string | undefined): string | null {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z?$/.exec((s ?? "").trim());
  return m ? isoDate(new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]))) : null;
}

/** Whether text looks like an Evernote export. */
export function isEnex(text: string): boolean {
  const head = text.slice(0, 4000);
  return /<en-export\b/.test(head) || (/<note>/.test(head) && /<content>/.test(text.slice(0, 200_000)));
}

export function enexToMarkdown(xml: string): EnexResult {
  if (!/<note[\s>]/.test(xml)) throw new Error("No notes were found in this Evernote file.");
  const docs: string[] = [];
  let skippedMedia = 0;
  let pos = 0;
  let count = 0;
  while (count < MAX_NOTES) {
    const start = xml.indexOf("<note>", pos);
    if (start < 0) break;
    let end = xml.indexOf("</note>", start);
    // A cut-off note ends where the next one starts, or with the file.
    const next = xml.indexOf("<note>", start + 6);
    let skip = 7;
    if (end < 0 || (next >= 0 && next < end)) {
      end = next >= 0 ? next : xml.length;
      skip = 0;
    }
    let note = xml.slice(start + 6, end);
    pos = end + skip;
    count++;
    // The body and the attachments are taken out first, so tags inside them are not mistaken for
    // the note's own.
    let content = "";
    const c0 = note.indexOf("<content>");
    if (c0 >= 0) {
      const c1 = note.indexOf("</content>", c0);
      content = xmlText(note.slice(c0 + 9, c1 < 0 ? note.length : c1));
      note = note.slice(0, c0) + (c1 < 0 ? "" : note.slice(c1 + 10));
    }
    note = note.replace(/<resource>[\s\S]*?(<\/resource>|$)/g, () => {
      skippedMedia++;
      return "";
    });
    const title = oneLine(fields(note, "title")[0] ?? "") || "Untitled note";
    const tags = fields(note, "tag").map(toTag).filter(Boolean);
    const created = enexDate(fields(note, "created")[0]);
    const updated = enexDate(fields(note, "updated")[0]);
    // ENML is XML: "<en-todo/>" is complete, which the HTML reader needs spelled out.
    const doc = content.trim() ? parseHtml(content.replace(/<(en-todo|en-media)\b([^>]*?)\/>/gi, "<$1$2></$1>")) : null;
    const body = doc ? htmlToMarkdown(doc.body ?? doc) : { markdown: "", skippedMedia: 0 };
    skippedMedia += body.skippedMedia;
    const parts = [`# ${escapeInline(title)}`];
    if (body.markdown.trim()) parts.push(body.markdown.trim());
    if (tags.length) parts.push(tags.join(" "));
    const meta = [created && `Created ${created}`, updated && updated !== created && `edited ${updated}`].filter(Boolean);
    if (meta.length) parts.push(`*${meta.join(", ")} in Evernote*`);
    docs.push(parts.join("\n\n"));
  }
  if (!docs.length) throw new Error("No notes were found in this Evernote file.");
  return { markdown: tidy(docs.join("\n\n")), notes: docs.length, skippedMedia };
}
