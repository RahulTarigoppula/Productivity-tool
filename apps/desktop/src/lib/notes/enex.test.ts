// @vitest-environment jsdom
import { describe, it, expect } from "vitest";
import { enexToMarkdown, isEnex, xmlText } from "./enex";

const enml = (body: string) => `<?xml version="1.0" encoding="UTF-8" standalone="no"?>
<!DOCTYPE en-note SYSTEM "http://xml.evernote.com/pub/enml2.dtd">
<en-note>${body}</en-note>`;

const note = (title: string, body: string, extra = "") =>
  `<note><title>${title}</title><content><![CDATA[${enml(body)}]]></content><created>20210304T101522Z</created><updated>20210305T080000Z</updated>${extra}</note>`;

const enex = (...notes: string[]) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE en-export SYSTEM "http://xml.evernote.com/pub/evernote-export3.dtd">
<en-export export-date="20210306T120000Z" application="Evernote" version="10.0">
${notes.join("\n")}
</en-export>`;

describe("Evernote (.enex)", () => {
  it("recognises an export", () => {
    expect(isEnex(enex(note("A", "x")))).toBe(true);
    expect(isEnex("<html></html>")).toBe(false);
  });

  it("converts one note with tasks, formatting, lists, tags and dates", () => {
    const body = `<div><b>Plan</b> for <i>Monday</i></div>
<div><en-todo checked="true"/>Book room</div>
<div><en-todo checked="false"/>Send agenda</div>
<ul><li>First</li><li>Second<ul><li>Nested</li></ul></li></ul>
<ol><li>One</li><li>Two</li></ol>
<h2>Links</h2>
<div><a href="https://evernote.com">Evernote</a> and <a href="evernote:///view/123">internal</a></div>
<en-media hash="abc" type="image/png"/>
<table><tr><th>Name</th><th>Qty</th></tr><tr><td>Pens | blue</td><td>4</td></tr></table>
<pre>  indented code
	tab</pre>
<blockquote>Quoted</blockquote><hr/>`;
    const r = enexToMarkdown(enex(note("Meeting &amp; notes", body, "<tag>work</tag><tag>q1 plans</tag><resource><data encoding=\"base64\">AAAA</data><mime>image/png</mime></resource>")));
    expect(r.notes).toBe(1);
    expect(r.skippedMedia).toBe(2);
    const md = r.markdown;
    expect(md.startsWith("# Meeting & notes\n\n**Plan** for *Monday*\n\n- [x] Book room\n- [ ] Send agenda\n")).toBe(true);
    expect(md).toContain("- First\n- Second\n  - Nested");
    expect(md).toContain("1. One\n2. Two");
    expect(md).toContain("## Links");
    expect(md).toContain("[Evernote](https://evernote.com) and internal");
    expect(md).toContain("| Name | Qty |\n| --- | --- |\n| Pens \\| blue | 4 |");
    expect(md).toContain("```\n  indented code\n\ttab\n```");
    expect(md).toContain("> Quoted");
    expect(md).toContain("#work #q1-plans");
    expect(md).toContain("*Created 2021-03-04, edited 2021-03-05 in Evernote*");
  });

  it("puts several notes under their own headings", () => {
    const r = enexToMarkdown(enex(note("One", "<div>a</div>"), note("Two", "<div>b</div>"), note("", "")));
    expect(r.notes).toBe(3);
    expect(r.markdown.match(/^# .*/gm)).toEqual(["# One", "# Two", "# Untitled note"]);
  });

  it("reads content that is escaped instead of in CDATA", () => {
    const xml = `<en-export><note><title>T</title><content>&lt;en-note&gt;&lt;div&gt;Hi &amp;amp; bye&lt;/div&gt;&lt;/en-note&gt;</content></note></en-export>`;
    expect(enexToMarkdown(xml).markdown).toBe("# T\n\nHi & bye\n");
  });

  it("drops scripts, styles, event handlers and unsafe links", () => {
    const r = enexToMarkdown(enex(note("<script>x</script>Safe", `<div onclick="alert(1)">Text<script>alert(2)</script><style>body{}</style><iframe src="https://x"></iframe><img src="x" onerror="alert(3)"/><a href="javascript:alert(4)">j</a><a href="data:text/html,hi">d</a></div>`)));
    expect(r.markdown).not.toMatch(/alert|script|onclick|onerror|iframe|javascript|data:/);
    expect(r.markdown).toContain("# xSafe");
  });

  it("reads a cut-off export and refuses one without notes", () => {
    const cut = enex(note("Whole", "<div>ok</div>")).slice(0, -20) + `<note><title>Cut</title><content><![CDATA[<en-note><div>partial`;
    const r = enexToMarkdown(cut);
    expect(r.notes).toBe(2);
    expect(r.markdown).toContain("partial");
    expect(() => enexToMarkdown("<en-export></en-export>")).toThrow(/No notes/);
    expect(() => enexToMarkdown("garbage \u0000\u0001")).toThrow(/No notes/);
  });

  it("does not expand entities declared inside the file", () => {
    const bomb = `<!DOCTYPE en-note [<!ENTITY a "aaaaaaaaaa"><!ENTITY b "&a;&a;&a;&a;&a;&a;&a;&a;&a;&a;">]><en-note><div>&b;</div></en-note>`;
    const r = enexToMarkdown(`<en-export><note><title>B</title><content><![CDATA[${bomb}]]></content></note></en-export>`);
    expect(r.markdown.length).toBeLessThan(200);
  });

  it("copes with very deep nesting", () => {
    const deep = "<div>".repeat(5000) + "deep text" + "</div>".repeat(5000);
    const r = enexToMarkdown(enex(note("Deep", deep)));
    expect(r.markdown).toContain("deep text");
  });

  it("converts a 5 MB export with attachments quickly", () => {
    const pic = `<resource><data encoding="base64">${"QUFB".repeat(250_000)}</data><mime>image/png</mime></resource>`;
    const notes = Array.from({ length: 200 }, (_, i) => note(`Note ${i}`, `<div>Line ${i}</div><div><en-todo/>Task ${i}</div>`, i % 50 === 0 ? pic : ""));
    const xml = enex(...notes);
    expect(xml.length).toBeGreaterThan(4_000_000);
    const t0 = performance.now();
    const r = enexToMarkdown(xml);
    // jsdom is far slower than the app's browser engine; this still guards against runaway costs.
    expect(performance.now() - t0).toBeLessThan(3000);
    expect(r.notes).toBe(200);
  });

  it("decodes XML text", () => {
    expect(xmlText("a &lt;b&gt; &#65;&#x42; &bogus; <![CDATA[<raw>]]> c")).toBe("a <b> AB &bogus; <raw> c");
    expect(xmlText("&#0; &#xD800; &#x110000;")).toBe("  ");
  });
});
