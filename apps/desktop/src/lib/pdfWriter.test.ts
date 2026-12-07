// @vitest-environment node
import { describe, it, expect, beforeAll, vi } from "vitest";
import { PDFDocument, PDFName, PDFDict, PDFArray, PDFRawStream, PDFRef } from "@cantoo/pdf-lib";
import fontkit from "@cantoo/fontkit";
import { markdownToPdf, plainTextToPdf, tableToPdf, columnWidths, pngDecodeCost, type PdfFontFiles } from "./pdfWriter";
import { loadBundledFonts, packFallbackFonts, uncoveredChars } from "./pdfFonts";
import { BUNDLED_COVERAGE } from "./pdfFontCoverage";

type Pdfjs = typeof import("pdfjs-dist");
let pdfjs: Pdfjs;
let fonts: PdfFontFiles;
interface NodeFs {
  readFileSync(p: string): Uint8Array;
  writeFileSync(p: string, b: Uint8Array): void;
  existsSync(p: string): boolean;
  mkdirSync(p: string, o: { recursive: boolean }): void;
}
let fs: NodeFs;
const env = (globalThis as unknown as { process: { env: Record<string, string | undefined> } }).process.env;
const join = (...parts: string[]) => parts.join("/");
/** The Office pack, where this machine has it (CJK and other scripts come from it); set
 *  PRODUCTIVITY_OFFICE_PACK to point at one elsewhere. */
let PACK: string | undefined;
/** Set PDF_DUMP_DIR to keep the PDFs and pictures of their pages for looking at. */
const DUMP = env.PDF_DUMP_DIR;
const packFile = async (p: string) => new Uint8Array(fs.readFileSync(join(PACK!, p)));

beforeAll(async () => {
  fs = (await import("node:fs" as string)) as NodeFs;
  // The bundled fonts, as the app's web server would serve them.
  const real = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost/");
    return url.protocol === "file:" ? new Response(fs.readFileSync(decodeURIComponent(url.pathname)) as Uint8Array<ArrayBuffer>) : real(input, init);
  });
  PACK = [env.PRODUCTIVITY_OFFICE_PACK, decodeURIComponent(new URL("../../packs/office", import.meta.url).pathname)].find((p) => p && fs.existsSync(join(p, "sdkjs/common/AllFonts.js")));
  pdfjs = (await import("pdfjs-dist/legacy/build/pdf.mjs")) as unknown as Pdfjs;
  pdfjs.GlobalWorkerOptions.workerSrc = new URL("../../node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs", import.meta.url).href;
  fonts = { ...(await loadBundledFonts()) };
});

async function open(bytes: Uint8Array) {
  return pdfjs.getDocument({ data: bytes.slice(), isEvalSupported: false } as Parameters<Pdfjs["getDocument"]>[0]).promise;
}

/** Text of each page, one line per text line (items on the same baseline joined). */
async function pageTexts(bytes: Uint8Array): Promise<string[]> {
  const doc = await open(bytes);
  const pages: string[] = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const tc = await (await doc.getPage(i)).getTextContent();
    const rows = new Map<number, { x: number; w: number; s: string }[]>();
    for (const it of tc.items as { str: string; transform: number[]; width: number }[]) {
      if (!it.str) continue;
      const y = Math.round(it.transform[5]);
      const key = [...rows.keys()].find((k) => Math.abs(k - y) <= 2) ?? y;
      if (!rows.has(key)) rows.set(key, []);
      rows.get(key)!.push({ x: it.transform[4], w: it.width, s: it.str });
    }
    // Pieces drawn edge to edge belong to one word; a gap means a space.
    const line = (items: { x: number; w: number; s: string }[]) =>
      items
        .sort((a, b) => a.x - b.x)
        .reduce((out, it, i, all) => out + (i && it.x - (all[i - 1].x + all[i - 1].w) > 1 ? " " : "") + it.s, "")
        .replace(/\s+/g, " ")
        .trim();
    pages.push(
      [...rows.entries()]
        .sort((a, b) => b[0] - a[0])
        .map(([, items]) => line(items))
        .join("\n"),
    );
  }
  await doc.loadingTask.destroy();
  return pages;
}

async function renderPage(bytes: Uint8Array, n: number, file: string, scale = 1.6): Promise<void> {
  const doc = await open(bytes);
  if (n > doc.numPages) return void (await doc.loadingTask.destroy());
  const page = await doc.getPage(n);
  const vp = page.getViewport({ scale });
  const factory = (doc as unknown as { canvasFactory: { create(w: number, h: number): { canvas: { toBuffer(t: string): Uint8Array }; context: unknown } } }).canvasFactory;
  const { canvas, context } = factory.create(Math.ceil(vp.width), Math.ceil(vp.height));
  await page.render({ canvasContext: context, viewport: vp, canvas } as unknown as Parameters<typeof page.render>[0]).promise;
  fs.writeFileSync(file, canvas.toBuffer("image/png"));
  await doc.loadingTask.destroy();
}

async function dump(name: string, bytes: Uint8Array, pages = [1]) {
  if (!DUMP) return;
  fs.mkdirSync(DUMP, { recursive: true });
  fs.writeFileSync(join(DUMP, `${name}.pdf`), bytes);
  for (const p of pages) await renderPage(bytes, p, join(DUMP, `${name}-p${p}.png`));
}

/** Embedded font programs: their names and sizes. */
async function embeddedFonts(bytes: Uint8Array): Promise<{ name: string; size: number }[]> {
  const doc = await PDFDocument.load(bytes);
  const out: { name: string; size: number }[] = [];
  for (const [, obj] of doc.context.enumerateIndirectObjects()) {
    if (!(obj instanceof PDFDict) || obj.get(PDFName.of("Type")) !== PDFName.of("FontDescriptor")) continue;
    const ref = (obj.get(PDFName.of("FontFile2")) ?? obj.get(PDFName.of("FontFile3"))) as PDFRef | undefined;
    const stream = ref ? doc.context.lookup(ref) : undefined;
    out.push({ name: String(obj.get(PDFName.of("FontName"))), size: stream instanceof PDFRawStream ? stream.contents.length : -1 });
  }
  return out;
}

const NOTE = `# Quarterly plan

A short paragraph with **bold**, *italic*, ***both***, ~~struck~~ and \`inline code\`, plus a [link to the site](https://example.com/plan?q=1) and a [jump to the table](#the-table). It is long enough to wrap onto a second line, so line breaking shows how words flow across the measure of the page.

## Lists

1. First step
2. Second step
   1. Nested one
   2. Nested two
      - deep bullet
3. Third step

- Apples
- Pears
  - Green pears
  - Brown pears
    - Very nested

- [ ] Write the report
- [x] Book the room

> A quote that says something wise, and keeps going long enough to need a second line in the column.
>
> — Someone

### The table

| Item | Qty | Price |
|:-----|----:|------:|
| Pens | 10 | 2.50 |
| Paper, A4 white, 80 gsm, five hundred sheets | 2 | 5.00 |
| Ink | 1 | 19.99 |

\`\`\`ts
function greet(name: string): string {
  return \`Hello, \${name}!\`; // a comment
}
\`\`\`

---

Ελληνικά: Γειά σου, κόσμε. Русский: Привет, мир. Čeština: Příliš žluťoučký kůň.

中文：你好，世界。日本語：こんにちは。한국어: 안녕하세요.
`;


/** PNG building blocks for the picture tests. */
const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc(b: Uint8Array): number {
  let c = 0xffffffff;
  for (const x of b) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function pngOf(chunks: [string, Uint8Array][]): Uint8Array {
  const parts = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])];
  for (const [type, data] of chunks) {
    const out = new Uint8Array(12 + data.length);
    const v = new DataView(out.buffer);
    v.setUint32(0, data.length);
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
    out.set(data, 8);
    v.setUint32(8 + data.length, crc(out.subarray(4, 8 + data.length)));
    parts.push(out);
  }
  const png = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) (png.set(p, at), (at += p.length));
  return png;
}
/** An image header: w × h, bit depth, colour type (2: RGB). */
function ihdr(w: number, h: number, depth = 8, ctype = 2): Uint8Array {
  const out = new Uint8Array(13);
  const v = new DataView(out.buffer);
  v.setUint32(0, w);
  v.setUint32(4, h);
  out.set([depth, ctype, 0, 0, 0], 8);
  return out;
}
async function deflate(raw: Uint8Array): Promise<Uint8Array> {
  const zlib = (await import("node:zlib" as string)) as { deflateSync(b: Uint8Array, o?: object): Uint8Array };
  return zlib.deflateSync(raw, { level: 9 });
}
function dataUrl(png: Uint8Array): string {
  let bin = "";
  for (const b of png) bin += String.fromCharCode(b);
  return `data:image/png;base64,${btoa(bin)}`;
}

describe("Markdown to PDF", () => {
  it("keeps the text, list numbers and every script the fonts cover", async () => {
    const fallbacks = PACK ? await packFallbackFonts(NOTE, packFile) : [];
    const bytes = await markdownToPdf(NOTE, "Quarterly plan", { ...fonts, fallbacks });
    await dump("note", bytes);
    const text = (await pageTexts(bytes)).join("\n");
    expect(text).toContain("Quarterly plan");
    expect(text).toMatch(/A short paragraph with bold, italic, both, struck and inline code/);
    for (const n of ["1. First step", "2. Second step", "3. Third step", "1. Nested one", "2. Nested two", "deep bullet", "Very nested"]) expect(text).toContain(n);
    expect(text).toContain("Write the report");
    expect(text).toContain("Book the room");
    expect(text).toMatch(/Pens 10 2\.50/);
    expect(text).toContain("function greet(name: string): string {");
    expect(text).toContain("Γειά σου, κόσμε");
    expect(text).toContain("Привет, мир");
    expect(text).toContain("Příliš žluťoučký kůň");
    expect(text).not.toContain("?");
    if (PACK) {
      expect(text).toContain("你好，世界");
      expect(text).toContain("こんにちは");
      expect(text).toContain("안녕하세요");
    }
    // Pages are numbered in the footer.
    expect(text).toMatch(/1 \/ \d/);
  });

  it("embeds subsets of its fonts, so the file stays small", async () => {
    const bytes = await markdownToPdf(NOTE.replace(/中文[^\n]*\n/, ""), "Quarterly plan", fonts);
    const embedded = await embeddedFonts(bytes);
    expect(embedded.length).toBeGreaterThanOrEqual(3);
    // Each font program holds only the characters used: far smaller than the font files.
    for (const f of embedded) expect(f.size).toBeLessThan(40_000);
    expect(bytes.length).toBeLessThan(120_000);
  });

  it("makes links clickable and headings into bookmarks", async () => {
    const bytes = await markdownToPdf(NOTE, "Quarterly plan", fonts);
    const doc = await PDFDocument.load(bytes);
    const annots = doc.getPages()[0].node.Annots() as PDFArray;
    const kinds = annots.asArray().map((r) => doc.context.lookup(r) as PDFDict);
    const uri = (a: PDFDict) => ((a.lookup(PDFName.of("A")) as PDFDict | undefined)?.lookup(PDFName.of("URI")) as { decodeText(): string } | undefined)?.decodeText() ?? "";
    expect(kinds.some((a) => uri(a).includes("example.com/plan?q=1"))).toBe(true);
    expect(kinds.some((a) => a.get(PDFName.of("Dest")))).toBe(true);
    expect(doc.catalog.get(PDFName.of("Outlines"))).toBeTruthy();
  });

  it("breaks long notes over pages and repeats nothing it should not", async () => {
    const para = "Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor incididunt ut labore et dolore magna aliqua. ";
    const md = Array.from({ length: 60 }, (_, i) => `## Section ${i + 1}\n\n${para.repeat(4)}\n\n- one\n- two\n`).join("\n");
    const bytes = await markdownToPdf(md, "Long", fonts);
    const pages = await pageTexts(bytes);
    expect(pages.length).toBeGreaterThan(10);
    const all = pages.join("\n");
    for (let i = 1; i <= 60; i++) expect(all).toContain(`Section ${i}`);
    expect(pages.at(-1)).toContain(`${pages.length} / ${pages.length}`);
  });

  it("typesets a 50-page note in a few seconds", async () => {
    const section = (i: number) => `## Part ${i}

Paragraph with **bold**, *italic* and \`code\`, Ελληνικά and Русский text, long enough to wrap over several lines of the page so that the line breaker has real work to do on every one of them, again and again.

1. First point of part ${i}
2. Second point, with a [link](https://example.com/${i})
   - nested bullet
- [x] done task
- [ ] open task

| Name | Value | Note |
|---|---:|---|
| Alpha | ${i * 3} | short |
| Beta | ${i * 7} | a somewhat longer note in this cell |

\`\`\`
const part = ${i};
console.log(part * 2);
\`\`\`
`;
    const md = "# Big note\n\n" + Array.from({ length: 110 }, (_, i) => section(i + 1)).join("\n");
    const t0 = performance.now();
    const bytes = await markdownToPdf(md, "Big note", fonts);
    const ms = performance.now() - t0;
    const doc = await PDFDocument.load(bytes);
    const pages = doc.getPageCount();
    console.log(`50-page test: ${pages} pages, ${(bytes.length / 1024).toFixed(0)} KB, ${ms.toFixed(0)} ms`);
    expect(pages).toBeGreaterThanOrEqual(48);
    expect(ms).toBeLessThan(20_000);
    await dump("big", bytes, [2, 3]);
  });

  it("covers what the coverage table says the bundled fonts cover", async () => {
    type F = { hasGlyphForCodePoint(cp: number): boolean };
    const regular = fontkit.create(fonts.regular) as unknown as F;
    const mono = fontkit.create(fonts.mono) as unknown as F;
    const missing: number[] = [];
    for (const r of BUNDLED_COVERAGE.split(",")) {
      const [a, b] = r.split("-").map((x) => parseInt(x, 16));
      for (let cp = a; cp <= (b ?? a); cp++) if (!regular.hasGlyphForCodePoint(cp) && !mono.hasGlyphForCodePoint(cp)) missing.push(cp);
    }
    expect(missing).toEqual([]);
    expect(uncoveredChars("Hello Γειά Привет — “quotes” €5 → ≤")).toEqual([]);
    expect(uncoveredChars("你好")).toEqual([0x4f60, 0x597d]);
  });
});

const PNG_1PX = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

const EDGES = `# Edge cases

#### A fourth-level heading
##### A fifth-level heading
###### A sixth-level heading

A very long address that has to break: https://example.com/a/really/long/path/that/goes/on/and/on/without/any/spaces/at/all/to/see/what/happens/when/it/does/not/fit.html

1. An item with a code block:

   \`\`\`
   npm run build
   \`\`\`

2. An item with a table:

   | a | b |
   |---|---|
   | 1 | 2 |

3. An item with a quote:

   > Quoted inside a list.

> Outer quote
>
> > Inner quote with **bold** text.
>
> - a list in a quote
> - second

Line one<br>line two after a break, and <kbd>Ctrl</kbd>+<kbd>S</kbd> in HTML.

![A tiny picture](data:image/png;base64,${PNG_1PX})

![A missing picture](pictures/missing.png)

Emoji 🎉 and symbols ✓ ★ ♥ → ⇒ ∑ √ ∞.

עברית: שלום עולם. العربية: مرحبا بالعالم. हिन्दी: नमस्ते दुनिया. ไทย: สวัสดีชาวโลก.

שלום עולם: זהו משפט בעברית עם המילה English בתוכו.

| Wide | Table | With | Many | Columns | And | Long | Cells | That | Wrap |
|---|---|---|---|---|---|---|---|---|---|
| ${"lorem ipsum ".repeat(6)} | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 |
`;

describe("Markdown edge cases", () => {
  it("lays out nested blocks, long words, pictures and other scripts", async () => {
    const fallbacks = PACK ? await packFallbackFonts(EDGES, packFile) : [];
    const bytes = await markdownToPdf(EDGES, "Edge cases", { ...fonts, fallbacks });
    await dump("edges", bytes, [1, 2]);
    const text = (await pageTexts(bytes)).join("\n");
    for (const s of ["A sixth-level heading", "npm run build", "Quoted inside a list.", "Inner quote with bold text.", "a list in a quote", "line two after a break", "[A missing picture]", "Ctrl+S"]) expect(text).toContain(s);
    expect(text).toMatch(/1\. An item with a code block/);
    expect(text).toMatch(/3\. An item with a quote/);
    expect(text.replace(/\s/g, "")).toContain("https://example.com/a/really/long/path/that/goes/on/and/on/without/any/spaces/at/all/to/see/what/happens/when/it/does/not/fit.html");
    const doc = await PDFDocument.load(bytes);
    expect(doc.getPages().length).toBeLessThanOrEqual(2);
  });
});

describe("Plain text and tables to PDF", () => {
  it("wraps plain text and keeps its characters", async () => {
    const text = "Line one\n\tIndented with a tab\nΓειά σου — Привет\n" + "word ".repeat(60) + "\n";
    const bytes = await plainTextToPdf(text, "notes", fonts);
    await dump("text", bytes);
    const all = (await pageTexts(bytes)).join("\n");
    expect(all).toContain("Line one");
    expect(all).toContain("Indented with a tab");
    expect(all).toContain("Γειά σου — Привет");
    expect(all).not.toContain("?");
  });

  it("lays out a table with its header row on every page", async () => {
    const rows = [["id", "name", "city", "amount"], ...Array.from({ length: 120 }, (_, i) => [String(i + 1), `Person ${i + 1}`, i % 2 ? "Αθήνα" : "Москва", (i * 3.5).toFixed(2)])];
    const bytes = await tableToPdf(rows, true, "people", fonts);
    await dump("table", bytes, [1, 2]);
    const pages = await pageTexts(bytes);
    expect(pages.length).toBeGreaterThan(1);
    for (const p of pages) expect(p).toMatch(/id name city amount/);
    expect(pages.join("\n")).toMatch(/120 Person 120 Αθήνα 416\.50/);
  });

  it("turns wide tables sideways and wraps long cells", async () => {
    const head = Array.from({ length: 9 }, (_, i) => `Column ${i + 1}`);
    const rows = [head, ...Array.from({ length: 5 }, (_, r) => head.map((_, c) => (c === 2 ? "A long cell that has to wrap onto several lines to fit in its column. ".repeat(2) : `r${r}c${c}`)))];
    const bytes = await tableToPdf(rows, true, "wide", fonts);
    await dump("wide", bytes);
    const doc = await PDFDocument.load(bytes);
    const { width, height } = doc.getPages()[0].getSize();
    expect(width).toBeGreaterThan(height);
    const all = (await pageTexts(bytes)).join("\n");
    expect(all).toContain("r4c8");
  });
});

describe("Fonts and column widths", () => {
  it("takes fonts for other scripts from the Office pack, by script, unmasked", async () => {
    const KEY = [0xa0, 0x66, 0xd6, 0x20, 0x14, 0x96, 0x47, 0xfa, 0x95, 0x69, 0xb8, 0x50, 0xb0, 0x41, 0x49, 0x48];
    const index = `window["__fonts_files"] = [\n"000",\n"130",\n"190"\n];\n\nwindow["__fonts_infos"] = [\n["Droid Sans Fallback",1,0,1,0,1,0,1,0],\n["Noto Naskh Arabic",2,0,2,0,2,0,2,0],\n["DejaVu Sans",0,0,0,0,0,0,0,0]\n];\n`;
    const reads: string[] = [];
    const read = async (path: string) => {
      reads.push(path);
      if (path.endsWith("AllFonts.js")) return new TextEncoder().encode(index);
      const b = new Uint8Array(64);
      b.set([0, 1, 0, 0]);
      for (let i = 0; i < 32; i++) b[i] ^= KEY[i % 16];
      return b;
    };
    expect(await packFallbackFonts("Plain Ελληνικά", read)).toEqual([]);
    expect(reads).toEqual([]);
    const out = await packFallbackFonts("你好 مرحبا", read);
    expect(reads).toEqual(["sdkjs/common/AllFonts.js", "fonts/130", "fonts/190"]);
    expect(out.length).toBe(2);
    expect([...out[0].regular.slice(0, 8)]).toEqual([0, 1, 0, 0, 0, 0, 0, 0]);
  });

  it("keeps narrow columns whole and shares the rest among wide ones", () => {
    expect(columnWidths([50, 60], [30, 30], 400)).toEqual([50, 60]);
    const w = columnWidths([60, 60, 900, 60], [40, 40, 90, 40], 500);
    expect(w[0]).toBe(60);
    expect(w[1]).toBe(60);
    expect(w[3]).toBe(60);
    expect(Math.round(w.reduce((a, b) => a + b, 0))).toBe(500);
    // Even the longest words do not fit: everything shrinks in proportion.
    const tight = columnWidths([300, 300], [200, 200], 200);
    expect(tight).toEqual([100, 100]);
  });
});

describe("Hostile input (security review)", () => {
  /** Every Link annotation's action, as a list of [action type, URI]. */
  async function linkActions(bytes: Uint8Array): Promise<[string, string][]> {
    const doc = await PDFDocument.load(bytes);
    const out: [string, string][] = [];
    for (const page of doc.getPages()) {
      const annots = page.node.Annots();
      for (const r of annots?.asArray() ?? []) {
        const a = doc.context.lookup(r) as PDFDict;
        const act = a.lookup(PDFName.of("A")) as PDFDict | undefined;
        if (!act) continue;
        const uri = act.lookup(PDFName.of("URI")) as { decodeText(): string; asBytes(): Uint8Array } | undefined;
        out.push([String(act.get(PDFName.of("S"))), uri ? new TextDecoder("latin1").decode(uri.asBytes()) : ""]);
      }
    }
    return out;
  }
  /** Every object of the file, as text, after the object streams are unpacked. */
  async function allObjects(bytes: Uint8Array): Promise<string> {
    const doc = await PDFDocument.load(bytes);
    return doc.context.enumerateIndirectObjects().map(([, o]) => o.toString()).join("\n");
  }

  it("writes link addresses so that they cannot change the PDF's syntax", async () => {
    const md = [
      "[click](<https://a.example/)/S/JavaScript/JS(app.alert(1)>)",
      "",
      "[two](<https://a.example/a\\)b>)",
      "",
      "<https://a.example/c\\)d>",
      "",
      "<https://a.example/%ZZ\\>",
      "",
      "[ü](https://b.example/über?q=ä)",
      "",
      "after the links",
    ].join("\n");
    const bytes = await markdownToPdf(md, "links", fonts);
    const objects = await allObjects(bytes);
    expect(objects).not.toMatch(/JavaScript/);
    expect(objects).not.toMatch(/\/JS\b/);
    const acts = await linkActions(bytes);
    expect(acts.every(([s]) => s === "/URI")).toBe(true);
    const uris = acts.map(([, u]) => u);
    expect(uris).toContain("https://a.example/)/S/JavaScript/JS(app.alert(1)");
    expect(uris).toContain("https://a.example/a)b");
    expect(uris).toContain("https://a.example/c%5C)d");
    expect(uris).toContain("https://a.example/%25ZZ%5C");
    expect(uris).toContain("https://b.example/%C3%BCber?q=%C3%A4");
    for (const u of uris) expect(u).toMatch(/^[\x21-\x7e]+$/);
    // The rest of the document is intact.
    expect((await pageTexts(bytes)).join("\n")).toContain("after the links");
  });

  /** A valid RGB PNG of w × h pixels in one colour (compresses to almost nothing). */
  async function solidPng(w: number, h: number, shade: number): Promise<string> {
    const row = new Uint8Array(1 + w * 3).fill(shade);
    row[0] = 0;
    const raw = new Uint8Array(row.length * h);
    for (let y = 0; y < h; y++) raw.set(row, y * row.length);
    return dataUrl(pngOf([["IHDR", ihdr(w, h)], ["IDAT", await deflate(raw)], ["IEND", new Uint8Array()]]));
  }

  it("embeds pictures only up to a total number of pixels; the rest keep their descriptions", async () => {
    // Three pictures of 25 megapixels each: each is under the per-picture limit, together they
    // are over the budget for one PDF.
    const pics = await Promise.all([1, 2, 3].map((i) => solidPng(5000, 5000, 40 * i)));
    const md = pics.map((p, i) => `![Picture ${i + 1}](${p})`).join("\n\n");
    const bytes = await markdownToPdf(md, "pictures", fonts);
    const doc = await PDFDocument.load(bytes);
    let images = 0;
    for (const [, o] of doc.context.enumerateIndirectObjects()) {
      const dict = (o as { dict?: PDFDict }).dict;
      if (dict && dict.get(PDFName.of("Subtype")) === PDFName.of("Image")) images++;
    }
    expect(images).toBe(2);
    expect((await pageTexts(bytes)).join("\n")).toContain("Picture 3");
  }, 60_000);

  it("walks every PNG chunk for the pixel budget: a later header or animation frames do not get through", async () => {
    // A 1 × 1 header followed by a 7000 × 7000 one: the decoder lets the later one win.
    const big = new Uint8Array(1 + 7000 * 3);
    const raw = new Uint8Array(big.length * 7000);
    const idat = await deflate(raw);
    const twoHeaders = pngOf([["IHDR", ihdr(1, 1)], ["IHDR", ihdr(7000, 7000)], ["IDAT", idat], ["IEND", new Uint8Array()]]);
    expect(pngDecodeCost(twoHeaders)).toBeNull();
    // An animation (acTL: 4 frames) decodes every frame.
    const actl = new Uint8Array(8);
    new DataView(actl.buffer).setUint32(0, 4);
    expect(pngDecodeCost(pngOf([["IHDR", ihdr(10, 10)], ["acTL", actl], ["IDAT", new Uint8Array(1)], ["IEND", new Uint8Array()]]))).toBeNull();
    // The header must come first; a list cut off before IEND is refused.
    expect(pngDecodeCost(pngOf([["tEXt", new Uint8Array(4)], ["IHDR", ihdr(10, 10)], ["IEND", new Uint8Array()]]))).toBeNull();
    expect(pngDecodeCost(pngOf([["IHDR", ihdr(10, 10)], ["IDAT", new Uint8Array(1)]]))).toBeNull();
    // Bit depth and colour type count: 16-bit RGBA takes 8 bytes a pixel, twice an 8-bit one.
    const end: [string, Uint8Array] = ["IEND", new Uint8Array()];
    expect(pngDecodeCost(pngOf([["IHDR", ihdr(100, 100, 8, 6)], end]))).toBe(10_000);
    expect(pngDecodeCost(pngOf([["IHDR", ihdr(100, 100, 16, 6)], end]))).toBe(20_000);
    expect(pngDecodeCost(pngOf([["IHDR", ihdr(100, 100, 16, 2)], end]))).toBe(15_000);
    expect(pngDecodeCost(pngOf([["IHDR", ihdr(100, 100, 1, 0)], end]))).toBe(10_000);
    expect(pngDecodeCost(pngOf([["IHDR", ihdr(100, 100, 8, 5)], end]))).toBeNull();

    // In a PDF: the crafted picture keeps its description and is not embedded.
    const md = `![Crafted](${dataUrl(twoHeaders)})\n\n![Fine](${await solidPng(2, 2, 90)})`;
    const bytes = await markdownToPdf(md, "crafted", fonts);
    const doc = await PDFDocument.load(bytes);
    let images = 0;
    for (const [, o] of doc.context.enumerateIndirectObjects()) {
      const dict = (o as { dict?: PDFDict }).dict;
      if (dict && dict.get(PDFName.of("Subtype")) === PDFName.of("Image")) images++;
    }
    expect(images).toBe(1);
    expect((await pageTexts(bytes)).join("\n")).toContain("Crafted");
  }, 60_000);

  it("lays out a table with thousands of columns quickly, keeping the first ones", async () => {
    const cols = 20_000;
    const rows = Array.from({ length: 5 }, (_, r) => Array.from({ length: cols }, (_, c) => `r${r}c${c}`));
    const t = performance.now();
    const bytes = await tableToPdf(rows, true, "wide", fonts);
    const took = performance.now() - t;
    expect(took).toBeLessThan(15_000);
    const text = (await pageTexts(bytes)).join("\n");
    expect(text).toContain("Only the first 60 of the table's 20,000 columns are shown.");
  }, 60_000);

  it("decides number columns without slowing down on long cells", async () => {
    // Digits and spaces, then a character no number ends with: the old test backtracked over it.
    const long = "1 ".repeat(20_000) + "!";
    const rows = [["a"], ...Array.from({ length: 20 }, () => [long])];
    const t = performance.now();
    await tableToPdf(rows, true, "long", fonts);
    expect(performance.now() - t).toBeLessThan(15_000);
  }, 60_000);
});
