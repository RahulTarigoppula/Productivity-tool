/** Samsung Notes (.sdocx): a ZIP container of Samsung's own binary files. Its layout is not
 *  published, so this is a best effort: the text typed into the note is stored as UTF-16 strings,
 *  which are found and kept when they read as real words. Formatting, handwriting, drawings and
 *  pictures cannot be read. */
import JSZip from "jszip";
import { readPartBytes } from "../../engines/office/ooxml";
import { plainToMarkdown, tidy } from "./markdown";

/** Limits on unpacking (exported so tests can lower them). `part`: largest part of the container
 *  that is searched for text. `total`: most bytes unpacked from all parts together, as a crafted
 *  file can hold many parts that each stay under the part limit. */
export const SDOCX_LIMITS = { part: 64 * 1024 * 1024, total: 128 * 1024 * 1024 };
/** Most text kept from one note. */
const MAX_TEXT = 2_000_000;

export class NotReadable extends Error {}

type Script = "latin" | "greek" | "cyrillic" | "hebrew" | "arabic" | "indic" | "thai" | "cjk" | "hangul" | "common" | "other";

function script(c: number): Script {
  if ((c >= 0x30 && c <= 0x39) || (c >= 0x20 && c <= 0x40) || (c >= 0x5b && c <= 0x60) || (c >= 0x7b && c <= 0x7e) || c === 0x0a || c === 0x09) return "common";
  if ((c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a) || (c >= 0xc0 && c <= 0x24f && c !== 0xd7 && c !== 0xf7) || (c >= 0x1e00 && c <= 0x1eff)) return "latin";
  if (c >= 0xa0 && c <= 0xbf) return "common";
  if (c >= 0x2000 && c <= 0x206f) return "common"; // dashes, quotes, ellipsis
  if (c >= 0x20a0 && c <= 0x20cf) return "common"; // currency
  if (c >= 0x370 && c <= 0x3ff) return "greek";
  if (c >= 0x400 && c <= 0x4ff) return "cyrillic";
  if (c >= 0x590 && c <= 0x5ff) return "hebrew";
  if (c >= 0x600 && c <= 0x6ff) return "arabic";
  if (c >= 0x900 && c <= 0xdff) return "indic";
  if (c >= 0xe00 && c <= 0xe7f) return "thai";
  if ((c >= 0x3000 && c <= 0x30ff) || (c >= 0x4e00 && c <= 0x9fff) || (c >= 0xff00 && c <= 0xffef)) return "cjk";
  if ((c >= 0xac00 && c <= 0xd7a3) || (c >= 0x3130 && c <= 0x318f)) return "hangul";
  return "other";
}

/** Whether a run of characters reads as words in one writing system (random bytes that happen to
 *  be valid characters jump between scripts and symbols). */
export function plausible(run: string): boolean {
  let letters = 0, other = 0, bytePairs = 0, dense = 0;
  const scripts = new Set<Script>();
  for (const ch of run) {
    const c = ch.codePointAt(0)!;
    const s = script(c);
    if (s === "cjk") {
      // Plain ASCII bytes read two at a time also land in the CJK range ("ab" reads as U+6261,
      // "a\0" as U+6100): such characters are counted, and a run made mostly of them is not text.
      dense++;
      const hi = c >> 8, lo = c & 0xff;
      if (hi >= 0x20 && hi <= 0x7e && (lo === 0 || (lo >= 0x20 && lo <= 0x7e))) bytePairs++;
    }
    if (s === "other") other++;
    else if (s !== "common") {
      letters++;
      scripts.add(s);
    }
  }
  if (other || scripts.size > 2 || (scripts.size === 2 && !scripts.has("latin"))) return false;
  if (dense && bytePairs / dense > 0.7) return false;
  if (letters < (scripts.has("cjk") || scripts.has("hangul") ? 2 : 3)) return false;
  // Identifiers and file names inside the container are not part of the note.
  if (/^[0-9a-f-]{8,}$/i.test(run) || /^[\w.-]+\.(xml|json|dat|bin|png|jpe?g|page|note|spi|sdoc)$/i.test(run)) return false;
  if (!/\s/.test(run) && /^[a-z]+(?:[A-Z][a-z]+)+$|^[A-Z_]{4,}$|^com\.|^\w+:\/\//.test(run)) return false;
  return true;
}

/** UTF-16 (little-endian) strings in binary data, at both byte alignments: runs of characters
 *  from known writing systems, broken at anything else. */
export function utf16Strings(bytes: Uint8Array, minLen = 2): string[] {
  return utf16Runs(bytes, minLen).map((r) => r.text);
}

interface Run {
  text: string;
  /** Byte offset of the first character. */
  at: number;
}

function utf16Runs(bytes: Uint8Array, minLen = 2): Run[] {
  const out: Run[] = [];
  for (const start of [0, 1]) {
    let run = "";
    let at = start;
    for (let i = start; i + 1 < bytes.length; i += 2) {
      const c = bytes[i] | (bytes[i + 1] << 8);
      if ((c === 0x0a || c === 0x09 || c >= 0x20) && c !== 0x7f && script(c) !== "other") {
        if (!run) at = i;
        run += String.fromCharCode(c);
      } else {
        if (run.length >= minLen) out.push({ text: run, at });
        run = "";
      }
    }
    if (run.length >= minLen) out.push({ text: run, at });
  }
  return out.sort((a, b) => a.at - b.at);
}

/** A string stored with its length in front (as 16- or 32-bit number): the exact text, or null. */
function prefixed(bytes: Uint8Array, run: Run): string | null {
  const u16 = (o: number) => (o >= 0 && o + 1 < bytes.length ? bytes[o] | (bytes[o + 1] << 8) : -1);
  // The length can itself read as a character (32 is " "), so a few starting points are tried.
  for (let k = 0; k < Math.min(3, run.text.length); k++) {
    const o = run.at + k * 2;
    const left = run.text.length - k;
    const n16 = u16(o - 2);
    const n32 = u16(o - 4) | (n16 << 16);
    for (const n of [n16, n32]) if (n >= 2 && n <= left) return run.text.slice(k, k + n);
  }
  return null;
}

/** The note's text in one part of the container. */
function textIn(bytes: Uint8Array): string[] {
  const out: string[] = [];
  for (const run of utf16Runs(bytes)) {
    const exact = prefixed(bytes, run);
    if (exact !== null) {
      const t = exact.trim();
      if (plausible(t)) out.push(t);
      continue;
    }
    // Without a length in front, only text in a Latin-based script is trusted (random bytes form
    // short "Chinese" or "Korean" runs all the time), split from anything else around it.
    for (const piece of run.text.split(/([^\u0000-\u024f\u1e00-\u1eff\u2000-\u206f\u20a0-\u20cf]+)/)) {
      const t = piece.trim();
      if (t && !/[^\u0000-\u024f\u1e00-\u1eff\u2000-\u206f\u20a0-\u20cf]/.test(t) && plausible(t)) out.push(t);
    }
  }
  return out;
}

export interface SamsungResult {
  markdown: string;
}

export async function sdocxToMarkdown(bytes: Uint8Array, title: string): Promise<SamsungResult> {
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(bytes);
  } catch {
    throw new NotReadable("This Samsung Notes file could not be opened. It may be damaged, or saved in a format that only Samsung Notes can read.");
  }
  // The note's text lives in note.note and the page files; other parts are pictures and settings.
  const names = Object.keys(zip.files).filter((n) => !zip.files[n].dir && !/^media\//i.test(n) && !/\.(png|jpe?g|gif|webp|bmp|mp3|m4a|amr|mp4|3gp|pdf|ttf|otf)$/i.test(n));
  names.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
  const seen = new Set<string>();
  const texts: string[] = [];
  let total = 0;
  let unpacked = 0;
  for (const name of names) {
    const f = zip.files[name];
    // The declared size can lie, so it only skips parts early; the real limit is enforced while
    // the part is unpacked, both per part and across all parts.
    const size = (f as unknown as { _data?: { uncompressedSize?: number } })._data?.uncompressedSize ?? 0;
    const budget = Math.min(SDOCX_LIMITS.part, SDOCX_LIMITS.total - unpacked);
    if (budget <= 0) break;
    if (size > budget) continue;
    let data: Uint8Array | undefined;
    try {
      data = await readPartBytes(zip, name, budget);
    } catch {
      // Too large or damaged. What was unpacked before the limit still counts against the total.
      unpacked += budget;
      continue;
    }
    if (!data) continue;
    unpacked += data.length;
    for (const run of textIn(data)) {
      if (seen.has(run)) continue;
      seen.add(run);
      texts.push(run);
      total += run.length;
      if (total > MAX_TEXT) break;
    }
    if (total > MAX_TEXT) break;
  }
  if (!texts.length)
    throw new NotReadable(
      "No typed text was found in this Samsung Notes file. It may hold only handwriting or pictures, or be locked. In Samsung Notes, share the note as a PDF or text file, and open that here instead.",
    );
  const body = texts.map((t) => plainToMarkdown(t)).join("\n\n");
  return { markdown: tidy(`# ${title.replace(/[\r\n]+/g, " ")}\n\n${body}`) };
}

const rank = (n: string) => (/note\.note$/i.test(n) ? 0 : /\.page$/i.test(n) ? 1 : 2);
