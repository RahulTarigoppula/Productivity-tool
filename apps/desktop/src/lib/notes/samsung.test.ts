import { describe, it, expect } from "vitest";
import JSZip from "jszip";
import { sdocxToMarkdown, utf16Strings, plausible, NotReadable } from "./samsung";

/** A string as Samsung Notes stores it: UTF-16 little-endian with a length in front. */
function utf16(s: string): Uint8Array {
  const out = new Uint8Array(4 + s.length * 2);
  new DataView(out.buffer).setUint32(0, s.length, true);
  for (let i = 0; i < s.length; i++) {
    out[4 + i * 2] = s.charCodeAt(i) & 0xff;
    out[5 + i * 2] = s.charCodeAt(i) >> 8;
  }
  return out;
}

function noise(n: number, seed = 7): Uint8Array {
  const out = new Uint8Array(n);
  let x = seed;
  for (let i = 0; i < n; i++) {
    x = (x * 1103515245 + 12345) & 0x7fffffff;
    out[i] = x >> 16;
  }
  return out;
}

const concat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) out.set(p, o), (o += p.length);
  return out;
};

async function sdocx(files: Record<string, Uint8Array | string>): Promise<Uint8Array> {
  const zip = new JSZip();
  for (const [n, d] of Object.entries(files)) zip.file(n, d);
  return zip.generateAsync({ type: "uint8array" });
}

describe("Samsung Notes (.sdocx)", () => {
  it("finds the typed text among binary data", async () => {
    const note = concat(noise(300), utf16("Shopping list for Saturday"), noise(57, 3), utf16("Call the plumber at 10:30"), noise(200, 9), utf16("회의 메모"), noise(40, 11));
    const bytes = await sdocx({
      "note.note": note,
      "pageIdInfo.dat": noise(100, 5),
      "media/photo.jpg": noise(5000, 13),
      "end_tag.bin": utf16("2c6f0b8e-3f1d-4c9a-8a77-1d2e3f4a5b6c"),
    });
    const r = await sdocxToMarkdown(bytes, "Weekend");
    expect(r.markdown).toContain("# Weekend");
    expect(r.markdown).toContain("Shopping list for Saturday");
    expect(r.markdown).toContain("Call the plumber at 10:30");
    expect(r.markdown).toContain("회의 메모");
    expect(r.markdown).not.toContain("2c6f0b8e");
  });

  it("explains a note with no typed text (handwriting only)", async () => {
    const bytes = await sdocx({ "note.note": noise(20_000), "media/drawing.png": noise(1000) });
    await expect(sdocxToMarkdown(bytes, "Sketch")).rejects.toThrow(NotReadable);
    await expect(sdocxToMarkdown(bytes, "Sketch")).rejects.toThrow(/No typed text/);
  });

  it("explains a damaged or non-ZIP file", async () => {
    await expect(sdocxToMarkdown(noise(500), "X")).rejects.toThrow(/could not be opened/);
    await expect(sdocxToMarkdown(new Uint8Array(), "X")).rejects.toThrow(/could not be opened/);
  });

  it("ignores ASCII bytes that only look like Chinese when read two at a time", () => {
    const ascii = new TextEncoder().encode("content.xml settings pageIdInfo");
    const runs = utf16Strings(ascii).filter(plausible);
    expect(runs).toEqual([]);
    // The other alignment of UTF-16 English is not text either.
    const shifted = concat(new Uint8Array([0]), utf16("Hello there world"));
    expect(utf16Strings(shifted.subarray(1)).filter(plausible).some((r) => r.includes("Hello there world"))).toBe(true);
  });

  it("accepts real text and rejects identifiers", () => {
    expect(plausible("Buy milk")).toBe(true);
    expect(plausible("会议记录")).toBe(true);
    expect(plausible("a1b2c3d4-e5f6")).toBe(false);
    expect(plausible("note.note")).toBe(false);
    expect(plausible("ab")).toBe(false);
  });
});
