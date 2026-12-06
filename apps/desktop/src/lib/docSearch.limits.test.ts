// @vitest-environment node
// Crafted input from the security review: PDFs whose text would fill the memory, patterns that
// never finish, very long lines.
import { describe, it, expect } from "vitest";
import { PDFDocument, PDFName, StandardFonts } from "@cantoo/pdf-lib";
import type { SearchHit } from "../platform/types";
import {
  buildMatcher, collectPdfText, contentFingerprint, LineCollector, matchUnits, pdfUnits, PatternTooSlow, searchWithDocuments, snippet, TextCache,
  type FolderSearchDeps, type FolderSearchUpdate,
} from "./docSearch";

const plain = { caseSensitive: false, regex: false, wholeWord: false };

/** The snippet as it was written before (splits the whole line into characters). */
function oldSnippet(text: string, start: number): string {
  const chars = Array.from(text);
  const before = Array.from(text.slice(0, start)).length;
  if (before <= 80) return chars.slice(0, 240).join("");
  return "…" + chars.slice(before - 60, before - 60 + 239).join("");
}

describe("snippets of long lines", () => {
  it("are the same as before, emoji and all", () => {
    const parts = ["a", "é", "😀", " ", "中", "𝒳"];
    let seed = 7;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
    for (let n = 0; n < 300; n++) {
      let s = "";
      const len = Math.floor(rnd() * 700);
      for (let i = 0; i < len; i++) s += parts[Math.floor(rnd() * parts.length)];
      const at = Math.floor(rnd() * s.length);
      // Matches start on a character, never inside a pair.
      const start = at > 0 && /[\udc00-\udfff]/.test(s[at]) ? at - 1 : at;
      expect(snippet(s, start)).toBe(oldSnippet(s, start));
    }
  });
  it("cost nothing on a line of millions of characters", () => {
    const line = "x".repeat(4_000_000) + "needle";
    const t = performance.now();
    for (let i = 0; i < 200; i++) snippet(line, 4_000_000);
    expect(performance.now() - t).toBeLessThan(200);
    const hits = matchUnits("/a.pdf", Array.from({ length: 50 }, () => ({ line: 1, loc: "Page 1", text: line })), /needle/, 50);
    expect(hits).toHaveLength(50);
    expect(hits[0].col).toBe(4_000_001);
  });
});

describe("reading PDF text within limits", () => {
  it("never keeps more than the limit, even from one huge piece", () => {
    const c = new LineCollector(10);
    expect(c.add([{ str: "abc", hasEOL: true }, { str: "x".repeat(1000) }])).toBe(false);
    expect(c.full).toBe(true);
    expect(c.add([{ str: "more" }])).toBe(false);
    c.endPage();
    expect(c.pages).toEqual([["abc", "xxxxxxx"]]);
  });

  /** A PDF whose one page draws `mb` megabytes of text (compressed to almost nothing). */
  async function hugeTextPdf(mb: number): Promise<Uint8Array> {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const page = doc.addPage([595, 842]);
    page.drawText("start", { x: 10, y: 800, size: 10, font });
    const fontName = [...(page.node.Resources()!.lookup(PDFName.of("Font")) as unknown as { keys(): PDFName[] }).keys()][0].asString();
    // Lines one under another (text drawn over itself would be taken for fake bold and left out).
    const line = `(${"word ".repeat(200)})'\n`;
    // Blocks of 60 lines that fill the page, again and again.
    const block = `BT ${fontName} 10 Tf 12 TL 20 780 Td\n` + line.repeat(60) + "ET\n";
    const body = block.repeat(Math.ceil((mb * 1024 * 1024) / block.length));
    const stream = doc.context.flateStream(body);
    const ref = doc.context.register(stream);
    page.node.set(PDFName.of("Contents"), doc.context.obj([page.node.get(PDFName.of("Contents"))!, ref].flat()));
    return doc.save({ useObjectStreams: false });
  }

  it("stops reading a PDF at the character limit, without reading the rest of the page", async () => {
    const pdfjs = (await import("pdfjs-dist/legacy/build/pdf.mjs")) as unknown as typeof import("pdfjs-dist");
    pdfjs.GlobalWorkerOptions.workerSrc = new URL("../../node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs", import.meta.url).href;
    const data = await hugeTextPdf(64);
    expect(data.length).toBeLessThan(2 * 1024 * 1024);
    const task = pdfjs.getDocument({ data, isEvalSupported: false, verbosity: 0 } as Parameters<typeof pdfjs.getDocument>[0]);
    const doc = await task.promise;
    const t = performance.now();
    const pages = await collectPdfText(doc as unknown as Parameters<typeof collectPdfText>[0], 500, 1_000_000);
    const took = performance.now() - t;
    await task.destroy();
    let chars = 0;
    for (const p of pages) for (const l of p) chars += l.length;
    expect(chars).toBeLessThanOrEqual(1_000_000);
    expect(chars).toBeGreaterThan(700_000);
    // Reading the whole page (64 MB of text) takes far longer than this.
    expect(took).toBeLessThan(5000);
  }, 60_000);
});

describe("patterns that take too long", () => {
  it("are given up on at the deadline, between lines", () => {
    const units = Array.from({ length: 5 }, (_, i) => ({ line: i + 1, loc: "Page 1", text: "nothing to see" }));
    expect(() => matchUnits("/a.pdf", units, /zzz/, 10, { deadline: Date.now() - 1 })).toThrow(PatternTooSlow);
    // Lines are cut to the limit before matching.
    expect(matchUnits("/a.pdf", [{ line: 1, loc: "Page 1", text: "x".repeat(2000) + "needle" }], /needle/, 10, { maxLine: 1000 })).toEqual([]);
  });

  const deferred = <T,>() => {
    let resolve!: (v: T) => void;
    const promise = new Promise<T>((res) => (resolve = res));
    return { promise, resolve };
  };
  const pages: Record<string, string[][]> = { "/w/a.pdf": [["word one"]], "/w/b.pdf": [["word two"]] };
  const base = (over: Partial<FolderSearchDeps> = {}): FolderSearchDeps => ({
    searchFolder: async () => [{ path: "/w/n.md", line: 1, col: 1, text: "word" }],
    listPdfs: async () => Object.keys(pages),
    pdfText: async (p) => pages[p],
    ...over,
  });

  it("are matched against PDFs off the window, and a slow one is reported with the hits kept", async () => {
    const asked: string[] = [];
    const matchPdf: FolderSearchDeps["matchPdf"] = async (path, pg, re, max) => {
      asked.push(path);
      if (path === "/w/b.pdf") throw new PatternTooSlow();
      return matchUnits(path, pdfUnits(pg), re, max);
    };
    const updates: FolderSearchUpdate[] = [];
    searchWithDocuments(base({ matchPdf }), "/w", "(\\w+\\s?)+$", { ...plain, regex: true, maxHits: 100 }, (u) => updates.push(u));
    await new Promise((r) => setTimeout(r, 20));
    expect(asked).toEqual(["/w/a.pdf", "/w/b.pdf"]);
    const last = updates[updates.length - 1];
    expect(last.done).toBe(true);
    expect(last.error).toMatch(/too long/);
    expect(last.hits.map((h) => h.path)).toEqual(["/w/n.md", "/w/a.pdf"]);
  });

  it("plain words are matched here, without the worker", async () => {
    const matchPdf = async (): Promise<SearchHit[]> => {
      throw new Error("not used for plain words");
    };
    const updates: FolderSearchUpdate[] = [];
    searchWithDocuments(base({ matchPdf }), "/w", "word", { ...plain, wholeWord: true, maxHits: 100 }, (u) => updates.push(u));
    await new Promise((r) => setTimeout(r, 20));
    expect(updates[updates.length - 1]).toMatchObject({ done: true });
    expect(updates[updates.length - 1].hits).toHaveLength(3);
  });

  it("a slow pattern found before the text hits arrive is reported after them", async () => {
    const native = deferred<SearchHit[]>();
    const updates: FolderSearchUpdate[] = [];
    searchWithDocuments(base({ searchFolder: () => native.promise, matchPdf: async () => Promise.reject(new PatternTooSlow()) }), "/w", "x+", { ...plain, regex: true, maxHits: 100 }, (u) => updates.push(u));
    await new Promise((r) => setTimeout(r, 10));
    expect(updates).toEqual([]);
    native.resolve([{ path: "/w/n.md", line: 1, col: 1, text: "xx" }]);
    await new Promise((r) => setTimeout(r, 10));
    expect(updates[updates.length - 1]).toMatchObject({ done: true, error: expect.stringMatching(/too long/) });
    expect(updates[updates.length - 1].hits).toHaveLength(1);
  });

  it("cancelling stops the native search too", async () => {
    let stopped = 0;
    const cancel = searchWithDocuments(base({ cancel: () => stopped++ }), "/w", "word", { ...plain, maxHits: 100 }, () => {});
    cancel();
    expect(stopped).toBe(1);
  });

  it("the regular expression from the review would freeze the window if matched here", () => {
    // Shows why it goes to a worker: each character more doubles the time.
    const re = buildMatcher("(\\w+\\s?)+$", { ...plain, regex: true })!;
    const t = performance.now();
    re.test("aaaaaaaaaaaaaaaaaaaa!");
    const short = performance.now() - t;
    const t2 = performance.now();
    re.test("aaaaaaaaaaaaaaaaaaaaaa!");
    expect(performance.now() - t2).toBeGreaterThan(short * 1.5);
  });
});

describe("remembered text and changed files", () => {
  it("tells apart files of the same size whose content changed", () => {
    const a = new Uint8Array(200_000).fill(1);
    const b = a.slice();
    b[199_999] = 2;
    const c = a.slice();
    c[5] = 9;
    expect(contentFingerprint(a)).toBe(contentFingerprint(a.slice()));
    expect(contentFingerprint(a)).not.toBe(contentFingerprint(b));
    expect(contentFingerprint(a)).not.toBe(contentFingerprint(c));
    expect(contentFingerprint(new Uint8Array(3))).not.toBe(contentFingerprint(new Uint8Array(4)));
  });
  it("drops an entry whose content no longer matches, and rechecks only now and then", () => {
    const cache = new TextCache<string[][]>(1000);
    cache.set("/a.pdf", 10, 5, [["old text"]], "fp1", 1000);
    expect(cache.due("/a.pdf", 1500, 60_000)).toBe(false);
    expect(cache.due("/a.pdf", 70_000, 60_000)).toBe(true);
    expect(cache.check("/a.pdf", "fp1", 70_000)).toBe(true);
    expect(cache.due("/a.pdf", 71_000, 60_000)).toBe(false);
    expect(cache.check("/a.pdf", "fp2", 200_000)).toBe(false);
    expect(cache.get("/a.pdf", 10, 5)).toBeUndefined();
  });
});
