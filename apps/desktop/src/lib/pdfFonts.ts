/** Fonts for the PDFs the app writes: the bundled ones (Latin, Greek, Cyrillic; built by
 *  scripts/make-pdf-fonts.py), loaded only when a PDF is made, and fallbacks for other scripts taken
 *  from the Office pack's fonts when the pack is installed. */
import type { FontFile, PdfFontFiles } from "./pdfWriter";
import { BUNDLED_COVERAGE } from "./pdfFontCoverage";

const URLS = {
  regular: new URL("../assets/fonts/Carlito-Regular.woff", import.meta.url),
  bold: new URL("../assets/fonts/Carlito-Bold.woff", import.meta.url),
  italic: new URL("../assets/fonts/Carlito-Italic.woff", import.meta.url),
  boldItalic: new URL("../assets/fonts/Carlito-BoldItalic.woff", import.meta.url),
  mono: new URL("../assets/fonts/JetBrainsMono-Regular.woff", import.meta.url),
};

async function fetchBytes(url: URL): Promise<Uint8Array> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`The PDF fonts could not be loaded (${res.status}).`);
  return new Uint8Array(await res.arrayBuffer());
}

export async function loadBundledFonts(): Promise<Omit<PdfFontFiles, "fallbacks">> {
  const [regular, bold, italic, boldItalic, mono] = await Promise.all([URLS.regular, URLS.bold, URLS.italic, URLS.boldItalic, URLS.mono].map(fetchBytes));
  return { regular, bold, italic, boldItalic, mono };
}

let ranges: [number, number][] | null = null;
function covered(cp: number): boolean {
  ranges ??= BUNDLED_COVERAGE.split(",").map((r) => {
    const [a, b] = r.split("-");
    return [parseInt(a, 16), parseInt(b ?? a, 16)] as [number, number];
  });
  let lo = 0,
    hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (cp < ranges[mid][0]) hi = mid - 1;
    else if (cp > ranges[mid][1]) lo = mid + 1;
    else return true;
  }
  return false;
}

/** Characters in the text that the bundled fonts cannot draw (controls and invisible marks aside). */
export function uncoveredChars(text: string): number[] {
  const seen = new Set<number>();
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    if (cp < 0x250 || seen.has(cp)) continue;
    if (/[​-‍⁠︀-️﻿]/.test(ch)) continue;
    if (!covered(cp)) seen.add(cp);
  }
  return [...seen];
}

/** Office pack fonts (family names as the pack lists them) for each script, in order of preference. */
const SCRIPT_FONTS: { test: (cp: number) => boolean; families: string[] }[] = [
  { test: (cp) => (cp >= 0x1100 && cp <= 0x11ff) || (cp >= 0x3130 && cp <= 0x318f) || (cp >= 0xac00 && cp <= 0xd7af), families: ["NanumSquare"] },
  { test: (cp) => (cp >= 0x2e80 && cp <= 0x9fff) || (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xff00 && cp <= 0xffef) || (cp >= 0x20000 && cp <= 0x3ffff), families: ["Droid Sans Fallback", "NanumSquare"] },
  { test: (cp) => (cp >= 0x0590 && cp <= 0x05ff) || (cp >= 0xfb1d && cp <= 0xfb4f), families: ["Noto Sans Hebrew"] },
  { test: (cp) => (cp >= 0x0600 && cp <= 0x06ff) || (cp >= 0x0750 && cp <= 0x077f) || (cp >= 0x08a0 && cp <= 0x08ff) || (cp >= 0xfb50 && cp <= 0xfdff) || (cp >= 0xfe70 && cp <= 0xfeff), families: ["Noto Naskh Arabic"] },
  { test: (cp) => cp >= 0x0530 && cp <= 0x058f, families: ["Noto Sans Armenian"] },
  { test: (cp) => cp >= 0x10a0 && cp <= 0x10ff, families: ["Noto Sans Georgian"] },
  { test: (cp) => cp >= 0x0900 && cp <= 0x097f, families: ["Lohit Devanagari"] },
  { test: (cp) => cp >= 0x0980 && cp <= 0x09ff, families: ["Lohit Bengali"] },
  { test: (cp) => cp >= 0x0a00 && cp <= 0x0a7f, families: ["Lohit Gurmukhi"] },
  { test: (cp) => cp >= 0x0a80 && cp <= 0x0aff, families: ["Lohit Gujarati"] },
  { test: (cp) => cp >= 0x0b00 && cp <= 0x0b7f, families: ["Lohit Odia"] },
  { test: (cp) => cp >= 0x0b80 && cp <= 0x0bff, families: ["Lohit Tamil"] },
  { test: (cp) => cp >= 0x0c00 && cp <= 0x0c7f, families: ["Lohit Telugu"] },
  { test: (cp) => cp >= 0x0c80 && cp <= 0x0cff, families: ["Lohit Kannada"] },
  { test: (cp) => cp >= 0x0d00 && cp <= 0x0d7f, families: ["Lohit Malayalam"] },
  { test: (cp) => cp >= 0x0d80 && cp <= 0x0dff, families: ["Noto Serif Sinhala"] },
  { test: (cp) => cp >= 0x0e00 && cp <= 0x0e7f, families: ["FreeSerif"] },
  { test: (cp) => cp >= 0x1000 && cp <= 0x109f, families: ["Padauk"] },
  { test: (cp) => cp >= 0x1200 && cp <= 0x139f, families: ["Abyssinica SIL"] },
  { test: (cp) => cp >= 0x1780 && cp <= 0x17ff, families: ["Khmer OS"] },
  { test: (cp) => cp >= 0x1800 && cp <= 0x18af, families: ["Noto Sans Mongolian"] },
  { test: (cp) => (cp >= 0x1f000 && cp <= 0x1faff) || (cp >= 0x2600 && cp <= 0x27bf) || (cp >= 0x2b00 && cp <= 0x2bff), families: ["Noto Emoji", "Symbola"] },
];
/** For anything else: broad fonts, the last one covering most symbols. */
const GENERAL = ["DejaVu Sans", "FreeSerif", "Symbola"];

/** The pack's font files are stored with their first 32 bytes masked with this key. */
const KEY = [0xa0, 0x66, 0xd6, 0x20, 0x14, 0x96, 0x47, 0xfa, 0x95, 0x69, 0xb8, 0x50, 0xb0, 0x41, 0x49, 0x48];
function unmask(b: Uint8Array): Uint8Array {
  // A real font starts with a known tag; a file that already does is used as it is.
  const tag = String.fromCharCode(b[0], b[1], b[2], b[3]);
  if (tag === "\0\x01\0\0" || tag === "OTTO" || tag === "true" || tag === "wOFF") return b;
  for (let i = 0; i < 32 && i < b.length; i++) b[i] ^= KEY[i % 16];
  return b;
}

interface PackFonts {
  files: string[];
  /** family → [regular, italic, bold, bold italic] indexes into files */
  infos: Map<string, number[]>;
}

/** Reads the pack's font index (sdkjs/common/AllFonts.js). */
function parseAllFonts(js: string): PackFonts | null {
  const files = /__fonts_files"\]\s*=\s*(\[[\s\S]*?\]);/.exec(js);
  const infos = /__fonts_infos"\]\s*=\s*\[([\s\S]*?)\n\];/.exec(js);
  if (!files || !infos) return null;
  const list = JSON.parse(files[1]) as string[];
  const map = new Map<string, number[]>();
  for (const m of infos[1].matchAll(/\["((?:[^"\\]|\\.)*)",(\d+),\d+,(\d+),\d+,(\d+),\d+,(\d+),\d+\]/g)) map.set(m[1], [+m[2], +m[3], +m[4], +m[5]]);
  return { files: list, infos: map };
}

/** Fallback fonts from the Office pack for the characters the bundled fonts lack, best first.
 *  `read` reads a file of the pack by its path inside the pack. Returns [] when nothing is needed or
 *  the pack cannot be read. */
export async function packFallbackFonts(text: string, read: (path: string) => Promise<Uint8Array>): Promise<FontFile[]> {
  const missing = uncoveredChars(text);
  if (!missing.length) return [];
  let pack: PackFonts | null;
  try {
    pack = parseAllFonts(new TextDecoder().decode(await read("sdkjs/common/AllFonts.js")));
  } catch {
    return [];
  }
  if (!pack) return [];
  const wanted: string[] = [];
  let other = false;
  for (const cp of missing) {
    const s = SCRIPT_FONTS.find((x) => x.test(cp));
    if (s) for (const f of s.families) !wanted.includes(f) && wanted.push(f);
    else other = true;
  }
  if (other) for (const f of GENERAL) !wanted.includes(f) && wanted.push(f);
  const out: FontFile[] = [];
  const used = new Set<number>();
  const cache = new Map<number, Uint8Array>();
  const load = async (idx: number) => {
    if (!cache.has(idx)) cache.set(idx, unmask(await read(`fonts/${pack!.files[idx]}`)));
    return cache.get(idx)!;
  };
  for (const fam of wanted) {
    const info = pack.infos.get(fam);
    // Several family names can share one file: each file is given once.
    if (!info || pack.files[info[0]] === undefined || used.has(info[0])) continue;
    used.add(info[0]);
    try {
      const regular = await load(info[0]);
      const bold = info[2] !== info[0] && pack.files[info[2]] !== undefined ? await load(info[2]) : undefined;
      out.push({ regular, bold });
    } catch {
      // A font that cannot be read is skipped.
    }
  }
  return out;
}
