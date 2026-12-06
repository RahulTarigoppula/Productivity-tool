/** Small helpers shared by the note converters: they turn plain text and HTML into Markdown that
 *  reads like what a person would type. The output is only ever Markdown text: nothing here puts
 *  HTML into the page, and the app's preview sanitises whatever Markdown contains. */

/** Control characters (other than tab and line breaks) never belong in a note. */
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

/** Plain text from a note app, ready to sit in Markdown: line endings made uniform and anything
 *  that looks like an HTML tag shown as text ("<b>" stays "<b>", not bold). */
export function plainToMarkdown(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(CONTROL, "")
    .replace(/<(?=[a-zA-Z/!?])/g, "\\<");
}

/** Text from an HTML note: characters that would start formatting in Markdown are escaped. */
export function escapeInline(text: string): string {
  return text
    .replace(CONTROL, "")
    .replace(/[\\`*[\]]/g, (c) => `\\${c}`)
    .replace(/(^|[^\p{L}\p{N}])_|_(?=[^\p{L}\p{N}]|$)/gu, (m) => m.replace("_", "\\_"))
    .replace(/<(?=[a-zA-Z/!?])/g, "\\<");
}

/** A label as a #tag (spaces become dashes; characters that end a tag are dropped). */
export function toTag(name: string): string {
  const t = name.trim().replace(/\s+/g, "-").replace(/[#,;()[\]{}<>"'`\\]/g, "");
  return t ? `#${t}` : "";
}

/** One line of text for a heading or list item. */
export function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** Only links that open a web page or an email are kept as links. */
export function safeHref(href: string | null | undefined): string | null {
  const h = (href ?? "").trim();
  if (!/^(https?:\/\/|mailto:)/i.test(h) || h.length > 4000) return null;
  return h.replace(/[\s()<>]/g, (c) => encodeURIComponent(c));
}

/** A picture or attachment named relative to the note (Takeout keeps them next to it). */
export function safeLocalRef(src: string | null | undefined): string | null {
  const s = (src ?? "").trim();
  if (!s || s.length > 500 || /^[a-z][a-z0-9+.-]*:/i.test(s) || s.startsWith("/") || s.startsWith("\\") || s.split(/[\\/]/).includes("..")) return null;
  return s.replace(/[\s()<>]/g, (c) => encodeURIComponent(c));
}

/** Blank-line tidy-up: no runs of empty lines, no trailing spaces, one newline at the end. */
export function tidy(md: string): string {
  const out = md
    .replace(/[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return out ? out + "\n" : "";
}

/** Dates in exports (microseconds, ISO strings, Evernote's 20200101T120000Z) as YYYY-MM-DD. */
export function isoDate(d: Date | null): string | null {
  if (!d || Number.isNaN(d.getTime())) return null;
  const y = d.getUTCFullYear();
  if (y < 1990 || y > 2200) return null;
  return d.toISOString().slice(0, 10);
}
