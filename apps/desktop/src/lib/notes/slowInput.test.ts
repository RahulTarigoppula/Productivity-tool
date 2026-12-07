// @vitest-environment jsdom
/** Crafted note exports must convert in linear time: these inputs froze the window for seconds
 *  with the regular expressions used before (issue #3). */
import { describe, it, expect } from "vitest";
import { keepNoteToMarkdown } from "./keep";
import { simplenoteToMarkdown } from "./simplenote";
import { enexToMarkdown, expandEnTags, xmlText } from "./enex";
import { htmlToMarkdown, parseHtml, stripDoctype } from "./html";
import { tidy, trimLines } from "./markdown";

const MB = 1_000_000;

function ms(f: () => unknown): number {
  const t = performance.now();
  f();
  return performance.now() - t;
}

/** Random strings over a small alphabet, to compare the new code with the expressions it replaces. */
function* samples(alphabet: string[], count = 3000, seed = 11): Generator<string> {
  let x = seed;
  const rnd = (n: number) => ((x = (x * 1103515245 + 12345) & 0x7fffffff), x % n);
  for (let k = 0; k < count; k++) {
    let s = "";
    for (let n = rnd(14); n > 0; n--) s += alphabet[rnd(alphabet.length)];
    yield s;
  }
}

describe("note conversion on hostile input", () => {
  it("converts 100 KB of spaces in a Keep or Simplenote note in well under 100 ms", () => {
    const text = `a${" ".repeat(100_000)}b`;
    expect(ms(() => keepNoteToMarkdown({ textContent: text, createdTimestampUsec: 1 }))).toBeLessThan(50);
    expect(ms(() => simplenoteToMarkdown({ activeNotes: [{ content: `Title\n${text}` }] }))).toBeLessThan(50);
  });

  it("handles 1 MB runs of spaces in plain-text notes", () => {
    const text = `a${" ".repeat(MB)}b\n${"\t ".repeat(MB / 2)}c`;
    expect(ms(() => keepNoteToMarkdown({ textContent: text, createdTimestampUsec: 1 }))).toBeLessThan(250);
    expect(ms(() => simplenoteToMarkdown({ activeNotes: [{ content: `Title\n${text}` }] }))).toBeLessThan(250);
    expect(ms(() => tidy(text))).toBeLessThan(250);
  });

  it("handles 1 MB of spaces and line breaks in HTML notes", () => {
    const pre = parseHtml(`<pre>x${" ".repeat(MB)}y</pre>`);
    expect(ms(() => htmlToMarkdown(pre))).toBeLessThan(250);
    // Many <br> inside bold text, and inside a list item.
    const bold = parseHtml(`<b>x${"<br>".repeat(MB / 10)}y</b>`);
    expect(ms(() => htmlToMarkdown(bold))).toBeLessThan(500);
    const item = parseHtml(`<ul><li>x${"<br> ".repeat(MB / 20)}y</li></ul>`);
    expect(ms(() => htmlToMarkdown(item))).toBeLessThan(500);
  });

  it("handles 1 MB Evernote exports full of unclosed tags", () => {
    const cases = [
      `<note><title>${"<".repeat(MB)}</title></note>`,
      `<note><content>${"<".repeat(MB)}</content></note>`,
      `<note>${"<title ".repeat(MB / 7)}</note>`,
      `<note>${"<title>".repeat(MB / 7)}</note>`,
      `<note><content>${"<en-todo ".repeat(MB / 9)}</content></note>`,
      `<note><content><![CDATA[${"<!DOCTYPE[".repeat(MB / 10)}]]></content></note>`,
      "<note>".repeat(MB / 6),
    ];
    for (const xml of cases) expect(ms(() => enexToMarkdown(xml))).toBeLessThan(500);
  });

  it("strips 1 MB of unclosed document type declarations quickly", () => {
    for (const s of ["<!DOCTYPE".repeat(MB / 9), "<!DOCTYPE[".repeat(MB / 10), "<!doctype[ ] ] ]".repeat(MB / 16)]) expect(ms(() => stripDoctype(s))).toBeLessThan(250);
  });
});

describe("the faster code gives the same results", () => {
  it("trimLines and tidy match the expressions they replace", () => {
    for (const s of samples([" ", "\t", "\n", "a", "\r"])) {
      expect(trimLines(s)).toBe(s.replace(/[ \t]+$/gm, ""));
      // HTML notes are tidied afterwards, which takes any other trailing spaces.
      expect(tidy(trimLines(s, { start: true }))).toBe(tidy(s.replace(/[ \t]+\n/g, "\n").replace(/\n[ \t]+/g, "\n")));
      const old = s.replace(/[ \t]+$/gm, "").replace(/\n{3,}/g, "\n\n").trim();
      expect(tidy(s)).toBe(old ? old + "\n" : "");
    }
  });

  it("stripDoctype matches the expression it replaces", () => {
    for (const s of samples(["<!DOCTYPE", "<!doctype", "[", "]", ">", " ", "a", "\n"], 6000))
      expect(stripDoctype(s)).toBe(s.replace(/<!DOCTYPE[^>[]*(\[[\s\S]*?\])?\s*>/gi, ""));
    expect(stripDoctype('<!DOCTYPE x [ <!ENTITY a "b"> ]>\n<p>hi</p>')).toBe("\n<p>hi</p>");
  });

  it("tags are stripped from Evernote text as before", () => {
    for (const s of samples(["<", ">", "a", "&amp;", " "])) expect(xmlText(s)).toBe(s.replace(/<[^>]*>/g, "").replace(/&amp;/g, "&"));
  });

  it("expandEnTags matches the expression it replaces", () => {
    for (const s of samples(["<en-todo", "<EN-MEDIA", "<en-todox", "/", ">", " ", "a=1", "<"], 6000))
      expect(expandEnTags(s)).toBe(s.replace(/<(en-todo|en-media)\b([^>]*?)\/>/gi, "<$1$2></$1>"));
  });

  it("reads an Evernote note's title and tags as before", () => {
    const md = enexToMarkdown('<note><title>A &amp; B</title><titles>no</titles><tag>x</tag><tag a="1">y z</tag><content><![CDATA[<en-note><en-todo checked="true"/>Done</en-note>]]></content></note>').markdown;
    expect(md).toContain("# A & B");
    expect(md).toContain("#x #y-z");
    expect(md).toContain("- [x] Done");
  });
});
