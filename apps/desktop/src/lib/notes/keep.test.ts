// @vitest-environment jsdom
import { describe, it, expect } from "vitest";
import { isKeepNote, keepNoteToMarkdown, keepNotesToMarkdown, isKeepHtml, keepHtmlToMarkdown } from "./keep";

const NOTE = {
  color: "YELLOW",
  isTrashed: false,
  isPinned: true,
  isArchived: false,
  title: "Groceries",
  userEditedTimestampUsec: 1700000000000000,
  createdTimestampUsec: 1699000000000000,
  labels: [{ name: "Home" }, { name: "Weekly shop" }],
  listContent: [
    { text: "Milk", isChecked: false },
    { text: "Eggs <b>large</b>", isChecked: true },
  ],
  attachments: [{ filePath: "1a2b3c.jpg", mimetype: "image/jpeg" }],
  annotations: [{ url: "https://example.com/recipe", title: "Recipe", source: "WEBLINK" }],
};

describe("Google Keep JSON", () => {
  it("recognises Keep notes and nothing else", () => {
    expect(isKeepNote(NOTE)).toBe(true);
    expect(isKeepNote({ textContent: "x", createdTimestampUsec: 1 })).toBe(true);
    // Ordinary JSON with similar names is not a Keep note.
    expect(isKeepNote({ title: "x", textContent: "y" })).toBe(false);
    expect(isKeepNote({ name: "package", version: "1.0.0" })).toBe(false);
    expect(isKeepNote([NOTE])).toBe(false);
    expect(isKeepNote(null)).toBe(false);
    expect(isKeepNote("textContent")).toBe(false);
  });

  it("turns a checklist note into a titled task list with #tags", () => {
    const md = keepNoteToMarkdown(NOTE);
    expect(md).toBe(
      [
        "# Groceries",
        "",
        "- [ ] Milk",
        "- [x] Eggs \\<b>large\\</b>",
        "",
        "- [Recipe](https://example.com/recipe)",
        "",
        "![](1a2b3c.jpg)",
        "",
        "#Home #Weekly-shop",
        "",
        "*Created 2023-11-03, edited 2023-11-14, pinned in Google Keep*",
        "",
      ].join("\n"),
    );
  });

  it("keeps a text note's lines and marks archived or trashed notes", () => {
    const md = keepNoteToMarkdown({ title: "", textContent: "Line one\r\nLine two\n\n- typed bullet", isArchived: true, isTrashed: true });
    expect(md).toBe("Line one\nLine two\n\n- typed bullet\n\n*archived, in the trash in Google Keep*\n");
  });

  it("survives hostile and odd values", () => {
    const md = keepNoteToMarkdown({
      title: { evil: true },
      textContent: "<script>alert(1)</script>\u0000\u0007ok",
      listContent: [null, 5, { text: 42 }, { text: "fine" }],
      labels: [null, { name: "  " }, { name: "#a,b" }],
      attachments: [{ filePath: "../../etc/passwd", mimetype: "image/png" }, { filePath: "javascript:alert(1)" }],
      annotations: [{ url: "javascript:alert(1)", title: "bad" }],
      createdTimestampUsec: "not a number",
      isPinned: "yes",
    });
    expect(md).not.toMatch(/(^|[^\\])<script/);
    expect(md).toContain("\\<script>");
    expect(md).not.toContain("javascript:");
    expect(md).not.toContain("passwd");
    expect(md).toContain("- [ ] fine");
    expect(md).toContain("#ab");
  });

  it("puts several notes into one document", () => {
    const md = keepNotesToMarkdown([NOTE, { title: "Second", textContent: "Hello", isPinned: false }]);
    expect(md.match(/^# /gm)).toHaveLength(2);
  });

  it("converts a 5 MB note quickly", () => {
    const big = { ...NOTE, textContent: "A line of text in a very long note.\n".repeat(140_000), listContent: Array.from({ length: 5000 }, (_, i) => ({ text: `Item ${i}`, isChecked: i % 2 === 0 })) };
    const t0 = performance.now();
    const md = keepNoteToMarkdown(big);
    expect(performance.now() - t0).toBeLessThan(1000);
    expect(md.length).toBeGreaterThan(5_000_000);
  });
});

const HTML = `<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Strict//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-strict.dtd"><html><head><title>Trip</title><style type="text/css">body{}</style></head><body><div class="note YELLOW"><div class="heading"><div class="meta-icons"><span class="pinned" title="Note pinned"></span></div>
Mar 4, 2021, 10:15:22 AM</div>
<div class="title">Trip</div>
<div class="content">Pack <b>early</b><br>Check *passport*<br><script>alert(1)</script><a href="javascript:alert(1)">click</a> <a href="https://maps.example.com">map</a></div>
<div class="list"><div class="listitem"><span class="bullet">&#9744;</span><span class="text">Tickets</span></div><div class="listitem checked"><span class="bullet">&#9745;</span><span class="text">Hotel</span></div></div>
<div class="attachments"><ul><li><img alt="" src="photo.jpg" /></li></ul></div>
<div class="chips"><span class="chip label"><span class="label-name">Travel</span></span></div></div></body></html>`;

describe("Google Keep HTML", () => {
  it("recognises a Keep page and not other pages", () => {
    expect(isKeepHtml(HTML)).toBe(true);
    expect(isKeepHtml("<html><body><div class=\"note\">hi</div></body></html>")).toBe(false);
  });

  it("converts title, text, checklist, pictures and labels", () => {
    const md = keepHtmlToMarkdown(HTML);
    expect(md).toContain("# Trip");
    expect(md).toContain("Pack **early**\nCheck \\*passport\\*");
    expect(md).toContain("- [ ] Tickets\n- [x] Hotel");
    expect(md).toContain("[map](https://maps.example.com)");
    expect(md).toContain("![](photo.jpg)");
    expect(md).toContain("#Travel");
    expect(md).not.toMatch(/alert|javascript/);
  });

  it("explains a page without a note", () => {
    expect(() => keepHtmlToMarkdown("<html><body>nothing</body></html>")).toThrow(/does not contain a Google Keep note/);
  });
  it("keeps a checklist item's *, _ and ` as typed (#22)", () => {
    const md = keepNoteToMarkdown({ title: "Shop", listContent: [{ text: "Eggs & *bacon* with `x` and _y_", isChecked: false }] });
    expect(md).toContain("- [ ] Eggs & \\*bacon\\* with \\`x\\` and \\_y\\_");
  });
});
