/** HTML (Evernote's ENML, Google Keep's HTML) to Markdown. Works on a parsed, inert document
 *  (DOMParser never runs scripts or loads anything); scripts, styles, forms and embedded objects are
 *  dropped, and links are kept only when they open a web page or an email. */
import { escapeInline, oneLine, safeHref, safeLocalRef, tidy } from "./markdown";

/** Beyond this nesting depth the rest is taken as plain text (a hostile file can nest without end). */
const MAX_DEPTH = 80;
/** Markers for list indentation that later clean-up must not strip. Replaced by spaces at the end. */
const IND = "\u0001";
const TAB = "\u0002";
const SKIP = new Set([
  "script", "style", "noscript", "template", "iframe", "frame", "frameset", "object", "embed", "applet", "head", "title",
  "meta", "link", "base", "svg", "math", "canvas", "button", "select", "textarea", "form", "en-crypt", "audio", "video", "source", "track",
]);
const BLOCK = new Set([
  "p", "div", "section", "article", "header", "footer", "main", "aside", "address", "center", "figure", "figcaption",
  "dl", "dd", "dt", "en-note", "body", "html", "nav", "details", "summary", "font",
]);

export interface HtmlToMarkdownResult {
  markdown: string;
  /** Pictures or attachments that could not be carried over. */
  skippedMedia: number;
}

interface State {
  skippedMedia: number;
}

/** Converts the children of an element (or a whole document) to Markdown. */
export function htmlToMarkdown(root: Node): HtmlToMarkdownResult {
  const st: State = { skippedMedia: 0 };
  let md = children(root, 0, st);
  md = md
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    // Consecutive tasks (Evernote puts each one in its own line block) form one list.
    .replace(/^(\u0001*- \[[ x]\] .*)\n\n(?=\u0001*- \[[ x]\] )/gm, "$1\n")
    .replace(/\u0001/g, " ")
    .replace(/\u0002/g, "\t");
  return { markdown: tidy(md), skippedMedia: st.skippedMedia };
}

function children(n: Node, depth: number, st: State): string {
  let s = "";
  for (let c = n.firstChild; c; c = c.nextSibling) s += convert(c, depth + 1, st);
  return s;
}

const block = (s: string) => {
  const t = s.trim();
  return t ? `\n\n${t}\n\n` : "\n\n";
};

/** Bold, italic and the like around text that may start or end with spaces. */
function wrap(inner: string, mark: string): string {
  const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(inner)!;
  if (!m[2] || m[2].includes("\n\n")) return inner;
  return `${m[1]}${mark}${m[2]}${mark}${m[3]}`;
}

function fence(code: string): string {
  let n = 3;
  for (const run of code.match(/`{3,}/g) ?? []) n = Math.max(n, run.length + 1);
  return "`".repeat(n);
}

function convert(n: Node, depth: number, st: State): string {
  if (n.nodeType === 3) return escapeInline((n.nodeValue ?? "").replace(/\s+/g, " "));
  if (n.nodeType !== 1) return "";
  const el = n as Element;
  const tag = el.localName.toLowerCase();
  if (SKIP.has(tag)) return "";
  if (depth > MAX_DEPTH) return escapeInline((el.textContent ?? "").replace(/\s+/g, " "));
  switch (tag) {
    case "br":
      return "\n";
    case "hr":
      return "\n\n---\n\n";
    case "h1": case "h2": case "h3": case "h4": case "h5": case "h6": {
      const text = oneLine(children(el, depth, st));
      return text ? `\n\n${"#".repeat(Number(tag[1]))} ${text}\n\n` : "";
    }
    case "b": case "strong":
      return wrap(children(el, depth, st), "**");
    case "i": case "em": case "cite": case "var":
      return wrap(children(el, depth, st), "*");
    case "s": case "strike": case "del":
      return wrap(children(el, depth, st), "~~");
    case "code": case "kbd": case "samp": case "tt": {
      const text = (el.textContent ?? "").replace(/[\u0000-\u0008\u000e-\u001f]/g, "").replace(/\s+/g, " ");
      if (!text.trim()) return text;
      const ticks = text.includes("`") ? "``" : "`";
      return `${ticks}${ticks.length > 1 ? " " : ""}${text}${ticks.length > 1 ? " " : ""}${ticks}`;
    }
    case "pre": {
      const code = (el.textContent ?? "").replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "").replace(/\n$/, "");
      const f = fence(code);
      // Leading spaces and tabs are kept through the clean-up as markers.
      const kept = code.replace(/^[ \t]+/gm, (ws) => ws.replace(/ /g, IND).replace(/\t/g, TAB));
      return `\n\n${f}\n${kept}\n${f}\n\n`;
    }
    case "a": {
      const text = children(el, depth, st);
      const href = safeHref(el.getAttribute("href"));
      if (!href) return text;
      const label = oneLine(text) || escapeInline(href);
      return `[${label}](${href})`;
    }
    case "img": {
      const alt = escapeInline(oneLine(el.getAttribute("alt") ?? ""));
      const src = safeLocalRef(el.getAttribute("src"));
      if (src) return `![${alt}](${src})`;
      st.skippedMedia++;
      return alt ? ` (picture: ${alt}) ` : "";
    }
    // Written as <en-todo/>, which an HTML reader may treat as an open tag holding what follows.
    case "en-media":
      st.skippedMedia++;
      return children(el, depth, st);
    case "en-todo":
      return `- [${el.getAttribute("checked") === "true" ? "x" : " "}] ` + children(el, depth, st);
    case "input": {
      if ((el.getAttribute("type") ?? "").toLowerCase() !== "checkbox") return "";
      return `- [${el.hasAttribute("checked") ? "x" : " "}] `;
    }
    case "blockquote": {
      const inner = children(el, depth, st).trim().replace(/\n{3,}/g, "\n\n");
      return inner ? block(inner.split("\n").map((l) => (l.trim() ? `> ${l}` : ">")).join("\n")) : "";
    }
    case "ul": case "ol":
      return list(el, tag === "ol", depth, st);
    case "li":
      // A list item outside a list.
      return block(`- ${children(el, depth, st).trim()}`);
    case "table":
      return table(el, depth, st);
    default:
      if (BLOCK.has(tag)) return block(children(el, depth, st));
      return children(el, depth, st);
  }
}

function list(el: Element, ordered: boolean, depth: number, st: State): string {
  const lines: string[] = [];
  let i = Number(el.getAttribute("start")) || 1;
  for (let c = el.firstChild; c; c = c.nextSibling) {
    if (c.nodeType !== 1) continue;
    const item = c as Element;
    if (item.localName.toLowerCase() !== "li") {
      // A nested list directly inside a list (common in Evernote): indent it under the last item.
      const inner = convert(item, depth + 1, st).trim();
      if (inner) lines.push(inner.split("\n").map((l) => (l ? IND.repeat(2) + l : l)).join("\n"));
      continue;
    }
    let body = children(item, depth + 1, st)
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n[ \t]+/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    // "- [ ] " from a task box inside the item: the item is the task.
    const task = /^- \[[ x]\] /.test(body);
    const marker = task ? "" : ordered ? `${i}. ` : "- ";
    const width = task ? 6 : marker.length;
    i++;
    body = body.replace(/\n\n+/g, "\n");
    lines.push(marker + body.split("\n").map((l, k) => (k && l ? IND.repeat(width) + l : l)).join("\n"));
  }
  return lines.length ? `\n\n${lines.join("\n")}\n\n` : "";
}

const MAX_COLS = 50;

function table(el: Element, depth: number, st: State): string {
  const rows: string[][] = [];
  for (const tr of Array.from(el.querySelectorAll("tr")).slice(0, 5000)) {
    // Only this table's own rows (not those of a table inside a cell).
    if (tr.closest("table") !== el) continue;
    const cells: string[] = [];
    for (let c = tr.firstElementChild; c && cells.length < MAX_COLS; c = c.nextElementSibling) {
      const t = c.localName.toLowerCase();
      if (t !== "td" && t !== "th") continue;
      cells.push(oneLine(children(c, depth + 1, st).replace(/\u0001/g, "")).replace(/\|/g, "\\|"));
    }
    if (cells.length) rows.push(cells);
  }
  if (!rows.length) return "";
  const cols = Math.max(...rows.map((r) => r.length));
  const pad = (r: string[]) => `| ${[...r, ...Array(cols - r.length).fill("")].join(" | ")} |`;
  return `\n\n${[pad(rows[0]), `| ${Array(cols).fill("---").join(" | ")} |`, ...rows.slice(1).map(pad)].join("\n")}\n\n`;
}

/** Removes a document type declaration with an inline section ("<!DOCTYPE x [ <!ENTITY …> ]>"),
 *  which could define entities that expand to gigabytes. */
export function stripDoctype(xml: string): string {
  return xml.replace(/<!DOCTYPE[^>[]*(\[[\s\S]*?\])?\s*>/gi, "");
}

/** Parses HTML into an inert document (nothing in it runs or loads). */
export function parseHtml(html: string): Document {
  return new DOMParser().parseFromString(stripDoctype(html), "text/html");
}
