// @vitest-environment jsdom
import { describe, it, expect, vi, beforeAll } from "vitest";
import JSZip from "jszip";
import { PDFDocument, PDFName, PDFDict } from "@cantoo/pdf-lib";
import { buildRegistry } from "./exporters";

const enc = (s: string) => new TextEncoder().encode(s);

/** Serves the bundled font files to fetch (tests run without the app's web server). */
async function serveFontFiles() {
  const fs = (await import("node:fs" as string)) as { readFileSync(p: string): Uint8Array };
  const root = (globalThis as unknown as { process: { cwd(): string } }).process.cwd();
  const real = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input), "http://localhost/");
    const at = url.pathname.indexOf("/src/assets/fonts/");
    if (at < 0) return real(input, init);
    return new Response(fs.readFileSync(root + decodeURIComponent(url.pathname.slice(at))) as Uint8Array<ArrayBuffer>);
  });
}

async function sheetXml(csv: string, hints?: { header?: boolean }) {
  const reg = buildRegistry();
  const route = reg.routes("csv").find((r) => r.to === "xlsx")!;
  const out = await reg.run(route, { bytes: enc(csv), name: "stock.csv", hints });
  const zip = await JSZip.loadAsync(out.files[0].bytes);
  return zip.file("xl/worksheets/sheet1.xml")!.async("string");
}

describe("Excel export follows the table", () => {
  it("guesses a header row when the editor gives no choice", async () => {
    expect(await sheetXml("item,count\nPens,5\n")).toContain('state="frozen"');
  });

  it("keeps the first row as data when Header row is off", async () => {
    const xml = await sheetXml("item,count\nPens,5\n", { header: false });
    expect(xml).not.toContain('state="frozen"');
    expect(xml).not.toContain(' s="1"');
  });

  it("bolds the first row when Header row is on, even if it holds numbers", async () => {
    const xml = await sheetXml("2024,2025\n5,6\n", { header: true });
    expect(xml).toContain('state="frozen"');
    expect(xml).toContain('<c r="A1" t="inlineStr" s="1">');
  });
});

describe("PDF export", () => {
  beforeAll(serveFontFiles);
  async function toPdf(from: string, text: string, name: string, hints?: { header?: boolean }) {
    const reg = buildRegistry();
    const route = reg.routes(from).find((r) => r.to === "pdf")!;
    const out = await reg.run(route, { bytes: enc(text), name, hints });
    return { route, reg, bytes: out.files[0].bytes, doc: await PDFDocument.load(out.files[0].bytes) };
  }
  const fontNames = (doc: PDFDocument) => {
    const names: string[] = [];
    for (const [, o] of doc.context.enumerateIndirectObjects()) if (o instanceof PDFDict && o.get(PDFName.of("Type")) === PDFName.of("FontDescriptor")) names.push(String(o.get(PDFName.of("FontName"))));
    return names;
  };

  it("typesets Markdown directly, with embedded fonts instead of the 1252-only standard ones", async () => {
    const { route, reg, bytes, doc } = await toPdf("md", "# Plan\n\n1. One\n2. Two\n\n- [x] Done\n\nΓειά σου, Привет\n", "plan.md");
    expect(route.steps.length).toBe(1);
    expect(route.quality).toBe("good");
    expect(reg.lossNote(route, () => "# Plan")).toBeNull();
    expect(reg.lossNote(route, () => "![photo](photo.jpg)")).toMatch(/Pictures/);
    expect(doc.getTitle()).toBe("plan");
    expect(fontNames(doc).some((n) => /Carlito/.test(n))).toBe(true);
    expect(bytes.length).toBeLessThan(60_000);
  });

  it("writes plain text in the fixed-width font", async () => {
    const { doc } = await toPdf("txt", "Hello\n\tworld — Ελληνικά\n", "notes.txt");
    expect(fontNames(doc).some((n) => /JetBrainsMono/.test(n))).toBe(true);
  });

  it("writes a table as a table, sideways when it has many columns", async () => {
    const wide = Array.from({ length: 3 }, (_, r) => Array.from({ length: 10 }, (_, c) => (r ? `${r}.${c}` : `col${c}`)).join(",")).join("\n");
    const { doc } = await toPdf("csv", wide, "wide.csv", { header: true });
    const { width, height } = doc.getPages()[0].getSize();
    expect(width).toBeGreaterThan(height);
    const narrow = await toPdf("csv", "a,b\n1,2\n", "narrow.csv");
    const s = narrow.doc.getPages()[0].getSize();
    expect(s.width).toBeLessThan(s.height);
  });
});
