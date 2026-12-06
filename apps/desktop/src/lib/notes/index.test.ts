// @vitest-environment jsdom
import { describe, it, expect } from "vitest";
import JSZip from "jszip";
import { detectNoteFormat, convertNote } from "./index";
import { htmlToMarkdown, parseHtml } from "./html";
import { kindFromName } from "../formats";

const enc = (s: string) => new TextEncoder().encode(s);
const KEEP = JSON.stringify({ title: "Hi", textContent: "Hello", isTrashed: false, isPinned: false, userEditedTimestampUsec: 1 });

describe("recognising note exports", () => {
  it("routes Evernote and Samsung Notes files to notes", () => {
    expect(kindFromName("a.enex")).toBe("markdown");
    expect(kindFromName("a.sdocx")).toBe("markdown");
    expect(detectNoteFormat("a.enex", enc("<en-export/>"))).toBe("enex");
    expect(detectNoteFormat("a.SDOCX", new Uint8Array([80, 75]))).toBe("sdocx");
  });

  it("tells Keep and Simplenote JSON from ordinary JSON", () => {
    expect(detectNoteFormat("Hi.json", enc(KEEP))).toBe("keep-json");
    expect(detectNoteFormat("notes.json", enc(`{"activeNotes":[{"content":"x"}]}`))).toBe("simplenote");
    expect(detectNoteFormat("package.json", enc(`{"name":"x","version":"1.0.0"}`))).toBeNull();
    expect(detectNoteFormat("data.json", enc(`{"title":"x","textContent":"y"}`))).toBeNull();
    expect(detectNoteFormat("data.json", enc(`not json at all`))).toBeNull();
    expect(detectNoteFormat("empty.json", new Uint8Array())).toBeNull();
    expect(detectNoteFormat("Hi.txt", enc(KEEP))).toBeNull();
  });

  it("tells Keep HTML from ordinary HTML", () => {
    expect(detectNoteFormat("n.html", enc(`<div class="note"><div class="heading">x</div><div class="title">T</div></div>`))).toBe("keep-html");
    expect(detectNoteFormat("index.html", enc(`<html><body><div class="note">x</div></body></html>`))).toBeNull();
  });
});

describe("converting", () => {
  it("names the new note after the export and says the export stays", async () => {
    const r = await convertNote("Hi.json", enc(KEEP), "keep-json");
    expect(r!.name).toBe("Hi.md");
    expect(r!.markdown).toBe("# Hi\n\nHello\n");
    expect(r!.notice).toContain("Hi.json stays as it is");
  });

  it("leaves JSON that only looked like a note alone", async () => {
    expect(await convertNote("x.json", enc(`{"textContent": 1, "isTrashed": "no"}`), "keep-json")).toBeNull();
    expect(await convertNote("x.json", enc(`{"textContent": "a", `), "keep-json")).toBeNull();
  });

  it("explains an Evernote file with no notes", async () => {
    await expect(convertNote("x.enex", enc("<en-export></en-export>"), "enex")).rejects.toThrow(/No notes/);
  });

  it("converts a Samsung Notes file and says what is missing", async () => {
    const zip = new JSZip();
    const s = "Remember the keys";
    const b = new Uint8Array(s.length * 2);
    for (let i = 0; i < s.length; i++) b[i * 2] = s.charCodeAt(i);
    zip.file("note.note", b);
    const r = await convertNote("Memo.sdocx", await zip.generateAsync({ type: "uint8array" }), "sdocx");
    expect(r!.markdown).toBe("# Memo\n\nRemember the keys\n");
    expect(r!.notice).toMatch(/handwriting/);
  });

  it("converts a list of Keep notes", async () => {
    const r = await convertNote("all.json", enc(`[${KEEP},${KEEP}]`), "keep-json");
    expect(r!.notice).toMatch(/^2 notes from Google Keep/);
  });
});

describe("HTML to Markdown", () => {
  const md = (h: string) => htmlToMarkdown(parseHtml(h).body).markdown;
  it("handles inline formatting with spaces and escapes Markdown characters", () => {
    expect(md("<p><b> bold </b>and <i>it</i> <s>x</s> <code>a`b</code> 2*3 [x] snake_case _u_</p>")).toBe(" **bold** and *it* ~~x~~ `` a`b `` 2\\*3 \\[x\\] snake_case \\_u\\_\n".trimStart());
  });
  it("keeps local pictures and drops remote ones", () => {
    expect(md(`<img src="a b.png" alt="A"><img src="https://tracker.example/p.gif" alt="t">`)).toBe("![A](a%20b.png) (picture: t)\n");
  });
  it("handles task inputs and task items in lists", () => {
    expect(md(`<ul><li><input type="checkbox" checked>done</li><li><input type="checkbox">open</li></ul>`)).toBe("- [x] done\n- [ ] open\n");
  });
  it("survives a huge flat document", () => {
    const h = "<p>para</p>".repeat(100_000);
    expect(md(h).split("\n\n")).toHaveLength(100_000);
  });
});
