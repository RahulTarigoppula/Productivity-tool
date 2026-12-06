// @vitest-environment node
import { describe, it, expect } from "vitest";
import { PDFDocument, StandardFonts } from "@cantoo/pdf-lib";
import type { SearchHit } from "../platform/types";
import {
  buildMatcher, snippet, matchUnits, pdfUnits, pageLines, hitTarget, hitPlace, TextCache, searchWithDocuments, MAX_PDFS,
  type FolderSearchDeps, type FolderSearchUpdate,
} from "./docSearch";

const plain = { caseSensitive: false, regex: false, wholeWord: false };

describe("buildMatcher", () => {
  it("matches like the native search", () => {
    expect(buildMatcher("a.b", plain)!.test("xa.by")).toBe(true);
    expect(buildMatcher("a.b", plain)!.test("axb")).toBe(false);
    expect(buildMatcher("a.b", { ...plain, regex: true })!.test("axb")).toBe(true);
    expect(buildMatcher("Rent", { ...plain, caseSensitive: true })!.test("rent")).toBe(false);
    expect(buildMatcher("rent", { ...plain, wholeWord: true })!.test("current")).toBe(false);
    expect(buildMatcher("rent", { ...plain, wholeWord: true })!.test("Rent due")).toBe(true);
    expect(buildMatcher("(", { ...plain, regex: true })).toBeNull();
    expect(buildMatcher("", plain)).toBeNull();
  });
});

describe("snippet", () => {
  it("keeps a match deep in a long paragraph in view", () => {
    const long = "x".repeat(500) + "needle and more";
    const s = snippet(long, 500);
    expect(s.startsWith("…")).toBe(true);
    expect(s).toContain("needle");
    expect(Array.from(s).length).toBeLessThanOrEqual(240);
    expect(snippet("short needle", 6)).toBe("short needle");
  });
});

describe("matching document text", () => {
  const pages = [["Page 1: the quick brown fox", "Searchable word: marigold1"], [], ["marigold3 here", "and marigold3 again"]];
  it("reports PDF hits by page, one per matching line, and opens at the page", () => {
    const hits = matchUnits("/w/a.pdf", pdfUnits(pages), buildMatcher("marigold", plain)!, 10);
    expect(hits.map((h) => [h.loc, h.page, h.line, h.col, h.text])).toEqual([
      ["Page 1", 1, 1, 18, "Searchable word: marigold1"],
      ["Page 3", 3, 3, 1, "marigold3 here"],
      ["Page 3", 3, 3, 5, "and marigold3 again"],
    ]);
    expect(hits.map(hitTarget)).toEqual(["1", "3", "3"]);
    expect(hitPlace(hits[1])).toBe("Page 3");
    expect(matchUnits("/w/a.pdf", pdfUnits(pages), buildMatcher("marigold", plain)!, 2)).toHaveLength(2);
  });
  it("opens text hits at their line and Office hits at the start", () => {
    expect(hitTarget({ path: "a.md", line: 7, col: 1, text: "" })).toBe("7");
    expect(hitPlace({ path: "a.md", line: 7, col: 1, text: "" })).toBe("7");
    expect(hitTarget({ path: "a.xlsx", line: 2, col: 1, text: "Rent", loc: "Budget!A2" })).toBeUndefined();
  });
  it("builds lines from PDF.js text pieces", () => {
    expect(pageLines([{ str: "Hello ", hasEOL: false }, { str: "world", hasEOL: true }, { type: "beginMarkedContent" }, { str: "  next  ", hasEOL: false }])).toEqual(["Hello world", "next"]);
    expect(pageLines([])).toEqual([]);
  });
  it("reads lines from a real PDF with PDF.js", async () => {
    const pdfjs = (await import("pdfjs-dist/legacy/build/pdf.mjs")) as unknown as typeof import("pdfjs-dist");
    pdfjs.GlobalWorkerOptions.workerSrc = new URL("../../node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs", import.meta.url).href;
    // The same pages as tests/corpus/sample.pdf (tests/make_pdf.mjs).
    const made = await PDFDocument.create();
    const font = await made.embedFont(StandardFonts.Helvetica);
    for (let i = 1; i <= 3; i++) {
      const p = made.addPage([595, 842]);
      p.drawText(`Page ${i}: the quick brown fox jumps over the lazy dog.`, { x: 60, y: 760, size: 16, font });
      p.drawText(`Searchable word: marigold${i}`, { x: 60, y: 720, size: 14, font });
    }
    const data = await made.save();
    const task = pdfjs.getDocument({ data, isEvalSupported: false } as Parameters<typeof pdfjs.getDocument>[0]);
    const doc = await task.promise;
    const out: string[][] = [];
    for (let n = 1; n <= doc.numPages; n++) out.push(pageLines((await (await doc.getPage(n)).getTextContent()).items));
    await task.destroy();
    const hits = matchUnits("/w/sample.pdf", pdfUnits(out), buildMatcher("marigold2", plain)!, 10);
    expect(hits.map((h) => [h.loc, h.text])).toEqual([["Page 2", "Searchable word: marigold2"]]);
  });
});

describe("TextCache", () => {
  it("keeps text while the file is unchanged, within its budget", () => {
    const c = new TextCache<string[][]>(10);
    c.set("a", 1, 1, [["12345"]]);
    expect(c.get("a", 1, 1)).toEqual([["12345"]]);
    expect(c.get("a", 1, 2)).toBeUndefined(); // changed on disk
    expect(c.size).toBe(0);
    c.set("a", 1, 1, [["12345"]]);
    c.set("b", 1, 1, [["1234"]]);
    c.get("a", 1, 1); // a is now the most recently used
    c.set("c", 1, 1, [["123"]]);
    expect(c.get("b", 1, 1)).toBeUndefined();
    expect(c.get("a", 1, 1)).toBeDefined();
    expect(c.chars).toBe(8);
    c.set("huge", 1, 1, [["x".repeat(11)]]);
    expect(c.get("huge", 1, 1)).toBeUndefined();
    const few = new TextCache<string[][]>(100, 2);
    for (const k of ["a", "b", "c"]) few.set(k, 1, 1, []);
    expect(few.size).toBe(2);
  });
});

describe("searchWithDocuments", () => {
  const hit = (path: string, line: number): SearchHit => ({ path, line, col: 1, text: "word" });
  const deferred = <T,>() => {
    let resolve!: (v: T) => void;
    let reject!: (e: unknown) => void;
    const promise = new Promise<T>((res, rej) => ((resolve = res), (reject = rej)));
    return { promise, resolve, reject };
  };
  const tick = () => new Promise((r) => setTimeout(r, 0));
  const pdfPages: Record<string, string[][]> = { "/w/a.pdf": [["a word here"]], "/w/b.pdf": [["nothing"], ["word on two"]], "/w/c.pdf": [["word", "word again"]] };
  const deps = (native: Promise<SearchHit[]>, read: string[] = []): FolderSearchDeps => ({
    searchFolder: () => native,
    listPdfs: async () => Object.keys(pdfPages),
    pdfText: async (p) => (read.push(p), pdfPages[p] ?? null),
  });

  it("shows text hits first, then PDF hits, without reordering", async () => {
    const native = deferred<SearchHit[]>();
    const updates: FolderSearchUpdate[] = [];
    searchWithDocuments(deps(native.promise), "/w", "word", { ...plain, maxHits: 100 }, (u) => updates.push(u));
    await tick();
    // PDFs were read meanwhile, but nothing is shown before the text hits.
    expect(updates).toEqual([]);
    native.resolve([hit("/w/n.md", 3)]);
    await tick();
    const last = updates[updates.length - 1];
    expect(last.done).toBe(true);
    expect(last.hits.map((h) => [h.path, h.loc ?? h.line])).toEqual([
      ["/w/n.md", 3],
      ["/w/a.pdf", "Page 1"],
      ["/w/b.pdf", "Page 2"],
      ["/w/c.pdf", "Page 1"],
      ["/w/c.pdf", "Page 1"],
    ]);
    expect(updates.slice(0, -1).every((u) => !u.done)).toBe(true);
  });

  it("never gives more than the maximum, and stops reading PDFs once full", async () => {
    const read: string[] = [];
    const updates: FolderSearchUpdate[] = [];
    searchWithDocuments(deps(Promise.resolve([hit("/w/n.md", 1)]), read), "/w", "word", { ...plain, maxHits: 2 }, (u) => updates.push(u));
    await tick();
    const last = updates[updates.length - 1];
    expect(last.hits).toHaveLength(2);
    expect(last.done).toBe(true);
    expect(read).toEqual(["/w/a.pdf"]);
    // Text hits alone fill it: no PDF is read at all.
    const read2: string[] = [];
    const u2: FolderSearchUpdate[] = [];
    searchWithDocuments(deps(Promise.resolve([hit("/w/n.md", 1), hit("/w/n.md", 2)]), read2), "/w", "word", { ...plain, maxHits: 2 }, (u) => u2.push(u));
    await tick();
    expect(u2[u2.length - 1]).toEqual({ hits: [hit("/w/n.md", 1), hit("/w/n.md", 2)], done: true });
    expect(read2.length).toBeLessThanOrEqual(1);
  });

  it("cancelling stops updates and further PDFs", async () => {
    const read: string[] = [];
    const updates: FolderSearchUpdate[] = [];
    const slow: FolderSearchDeps = { ...deps(Promise.resolve([]), read), pdfText: (p) => (read.push(p), new Promise((r) => setTimeout(() => r(pdfPages[p]), 5))) };
    const cancel = searchWithDocuments(slow, "/w", "word", { ...plain, maxHits: 100 }, (u) => updates.push(u));
    await tick();
    cancel();
    const seen = updates.length;
    await new Promise((r) => setTimeout(r, 30));
    expect(updates.length).toBe(seen);
    expect(read).toEqual(["/w/a.pdf"]);
  });

  it("reports a failed search, and searches no PDFs for a pattern it cannot read", async () => {
    const updates: FolderSearchUpdate[] = [];
    searchWithDocuments(deps(Promise.reject(new Error("Invalid search pattern"))), "/w", "word", { ...plain, maxHits: 10 }, (u) => updates.push(u));
    await tick();
    expect(updates).toEqual([{ hits: [], done: true, error: "Invalid search pattern" }]);
    const read: string[] = [];
    const u2: FolderSearchUpdate[] = [];
    searchWithDocuments(deps(Promise.resolve([]), read), "/w", "(?<", { ...plain, regex: true, maxHits: 10 }, (u) => u2.push(u));
    await tick();
    expect(u2).toEqual([{ hits: [], done: true }]);
    expect(read).toEqual([]);
  });

  it("skips PDFs that cannot be read and reads only so many", async () => {
    const many = Array.from({ length: MAX_PDFS + 50 }, (_, i) => `/w/${i}.pdf`);
    const read: string[] = [];
    const updates: FolderSearchUpdate[] = [];
    searchWithDocuments(
      { searchFolder: async () => [], listPdfs: async () => many, pdfText: async (p) => (read.push(p), p === "/w/0.pdf" ? Promise.reject(new Error("bad")) : [["word"]]) },
      "/w",
      "word",
      { ...plain, maxHits: 10_000 },
      (u) => updates.push(u),
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(read).toHaveLength(MAX_PDFS);
    expect(updates[updates.length - 1].hits).toHaveLength(MAX_PDFS - 1);
  });
});
