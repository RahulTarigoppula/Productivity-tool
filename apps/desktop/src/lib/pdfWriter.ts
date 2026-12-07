/** Writes typeset PDF documents from Markdown, plain text and tables, offline.
 *
 *  Markdown becomes headings, wrapped paragraphs with bold, italic, strikethrough and inline code,
 *  bullet, numbered and task lists (nested), quotes, code blocks, tables with a shaded header row
 *  that repeats on each page, dividers, clickable links (web addresses, and links to headings in
 *  the same note) and bookmarks for the headings, on A4 pages with margins and page numbers.
 *
 *  Text is drawn with fonts embedded as subsets (only the characters used), so any language the
 *  fonts cover comes out right: the bundled fonts cover Latin, Greek and Cyrillic; fallback fonts
 *  (for example CJK or Arabic from the Office pack) are given by the caller. Characters are placed
 *  left to right without shaping, so right-to-left scripts and scripts that need complex shaping
 *  (Arabic joining, Indic conjuncts) are only approximated. Runs without the DOM, so it can work in
 *  a worker. */
import { PDFDocument, PDFFont, PDFPage, PDFName, PDFHexString, PDFNumber, PDFNull, PDFRef, PDFDict, PDFImage, rgb } from "@cantoo/pdf-lib";
import fontkit from "@cantoo/fontkit";
import { marked, type Token, type Tokens } from "marked";
import { decodeEntities, stripHtml } from "./mdText";

export interface FontFile {
  regular: Uint8Array;
  bold?: Uint8Array;
}

export interface PdfFontFiles {
  regular: Uint8Array;
  bold: Uint8Array;
  italic: Uint8Array;
  boldItalic: Uint8Array;
  mono: Uint8Array;
  /** Fonts for characters the main fonts lack, tried in order. */
  fallbacks?: FontFile[];
}

type RGB = [number, number, number];
const hex = (h: string): RGB => [parseInt(h.slice(1, 3), 16) / 255, parseInt(h.slice(3, 5), 16) / 255, parseInt(h.slice(5, 7), 16) / 255];
const col = (c: RGB) => rgb(c[0], c[1], c[2]);

const C = {
  text: hex("#1f2328"),
  heading: hex("#111827"),
  muted: hex("#59636e"),
  faint: hex("#8b939c"),
  link: hex("#1a5fd0"),
  rule: hex("#d5d9df"),
  codeBg: hex("#f4f5f7"),
  codeBorder: hex("#e2e5e9"),
  inlineCodeBg: hex("#eef0f3"),
  quoteBar: hex("#cfd5dd"),
  tableBorder: hex("#c9cfd6"),
  tableHead: hex("#eceff3"),
  zebra: hex("#f8f9fb"),
  box: hex("#7d8590"),
  accent: hex("#2f6feb"),
  white: [1, 1, 1] as RGB,
};

// ---------------------------------------------------------------------------------------------
// Fonts

type FontKey = "r" | "b" | "i" | "bi" | "m";

interface FkGlyph {
  advanceWidth: number;
}
interface FkFont {
  unitsPerEm: number;
  hasGlyphForCodePoint(cp: number): boolean;
  glyphForCodePoint(cp: number): FkGlyph;
}

/** One embedded font, with its advance widths (per point of size) cached by character. */
class Face {
  private widths = new Map<number, number>();
  private upm: number;
  constructor(
    readonly pdf: PDFFont,
    readonly fk: FkFont,
  ) {
    this.upm = fk.unitsPerEm || 1000;
  }
  has(cp: number): boolean {
    return this.fk.hasGlyphForCodePoint(cp);
  }
  adv(cp: number): number {
    let w = this.widths.get(cp);
    if (w === undefined) {
      w = this.fk.glyphForCodePoint(cp).advanceWidth / this.upm;
      this.widths.set(cp, w);
    }
    return w;
  }
}

async function embed(doc: PDFDocument, bytes: Uint8Array): Promise<Face> {
  const pdf = await doc.embedFont(bytes, { subset: true });
  // pdf-lib parsed the font already; its parsed copy answers coverage and width questions.
  const fk = (pdf as unknown as { embedder?: { font?: FkFont } }).embedder?.font ?? (fontkit.create(bytes) as unknown as FkFont);
  return new Face(pdf, fk);
}

class Fonts {
  private chains = new Map<FontKey, Face[]>();
  private cache = new Map<FontKey, Map<number, Face>>();
  constructor(
    readonly main: Record<FontKey, Face>,
    readonly fallbacks: { r: Face; b?: Face }[],
  ) {
    const fb = (bold: boolean) => fallbacks.map((f) => (bold && f.b) || f.r);
    const m = main;
    this.chains.set("r", [m.r, m.m, ...fb(false)]);
    this.chains.set("b", [m.b, m.r, m.m, ...fb(true)]);
    this.chains.set("i", [m.i, m.r, m.m, ...fb(false)]);
    this.chains.set("bi", [m.bi, m.b, m.r, m.m, ...fb(true)]);
    this.chains.set("m", [m.m, m.r, ...fb(false)]);
    for (const k of this.chains.keys()) this.cache.set(k, new Map());
  }
  /** The first font of the style's chain that has this character (or the style's own font). */
  face(cp: number, key: FontKey): Face {
    const cache = this.cache.get(key)!;
    let f = cache.get(cp);
    if (!f) {
      const chain = this.chains.get(key)!;
      f = chain.find((x) => x.has(cp)) ?? chain[0];
      cache.set(cp, f);
    }
    return f;
  }
}

/** Characters that draw nothing (or only confuse a viewer) are dropped; tabs become spaces. */
function clean(s: string): string {
  return s.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f­​-‍⁠︀-️﻿]/g, "").replace(/\t/g, " ");
}

// ---------------------------------------------------------------------------------------------
// Inline layout: styled spans → atoms (pieces a line may not break inside) → lines

interface Style {
  key: FontKey;
  size: number;
  color: RGB;
  link?: string;
  underline?: boolean;
  strike?: boolean;
  code?: boolean;
}
interface Span {
  text: string;
  st: Style;
}
interface Frag {
  text: string;
  face: Face;
  st: Style;
  w: number;
}
interface Atom {
  frags: Frag[];
  w: number;
  /** The space after this atom, dropped when a line ends here. */
  sp: Frag | null;
  /** A forced line break follows. */
  br?: boolean;
  /** Direction of its first letter: right-to-left (Hebrew, Arabic) or left-to-right. */
  dir?: "L" | "R";
}
interface Line {
  atoms: Atom[];
  w: number;
  size: number;
  /** Part of a right-to-left paragraph. */
  rtl?: boolean;
}

/** Hebrew, Arabic, Syriac, Thaana, N'Ko and their presentation forms are written right to left. */
const isRtl = (cp: number) => (cp >= 0x0590 && cp <= 0x08ff) || (cp >= 0xfb1d && cp <= 0xfdff) || (cp >= 0xfe70 && cp <= 0xfefe) || (cp >= 0x10800 && cp <= 0x10fff) || (cp >= 0x1e800 && cp <= 0x1efff);
const LETTER = /\p{L}/u;
function direction(ch: string, cp: number): "L" | "R" | undefined {
  if (isRtl(cp)) return /[\u0660-\u0669\u06f0-\u06f9]/.test(ch) ? undefined : "R";
  return LETTER.test(ch) ? "L" : undefined;
}

/** Visual order of a line's atoms: runs of right-to-left words are reversed (a simplified form of
 *  the Unicode bidirectional algorithm; within a word the font engine orders the letters). Returns
 *  null when the line has no right-to-left text. */
function visualOrder(atoms: Atom[], rtlParagraph: boolean): number[] | null {
  if (!rtlParagraph && !atoms.some((a) => a.dir === "R")) return null;
  const n = atoms.length;
  const order = Array.from({ length: n }, (_, i) => i);
  const base = rtlParagraph ? "R" : "L";
  const other = rtlParagraph ? "L" : "R";
  // Words without letters (numbers, punctuation) between two of the other direction join them.
  const runs: [number, number][] = [];
  let i = 0;
  while (i < n) {
    if (atoms[i].dir !== other) {
      i++;
      continue;
    }
    let j = i;
    for (let k = i + 1; k < n; k++) {
      if (atoms[k].dir === other) j = k;
      else if (atoms[k].dir === base) break;
    }
    runs.push([i, j]);
    i = j + 1;
  }
  for (const [a, b] of runs) order.splice(a, b - a + 1, ...order.slice(a, b + 1).reverse());
  return rtlParagraph ? order.reverse() : order;
}

/** Scripts written without spaces, where a line may break between any two characters. */
const isIdeo = (cp: number) =>
  (cp >= 0x2e80 && cp <= 0x9fff) || (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xff00 && cp <= 0xffef) || (cp >= 0x20000 && cp <= 0x3ffff) || (cp >= 0x3000 && cp <= 0x303f);
/** Scripts whose letters change shape with their neighbours. */
const SHAPED = /[֐-෿฀-࿿က-႟ក-᢯יִ-﷿ﹰ-﻾]/;
/** Closing punctuation stays on the line of the character before it. */
const CLOSING = new Set([..."、。，．：；！？）」』】〉》〕］｝〙〗〟’”…‥ー・ゝゞヽヾ々ぁぃぅぇぉっゃゅょゎァィゥェォッャュョヮヵヶ%),.:;!?]}"].map((c) => c.codePointAt(0)!));

class Typesetter {
  constructor(readonly fonts: Fonts) {}

  /** Adds text to the atom's last fragment, splitting it where the font changes. */
  private put(atom: Atom, ch: string, cp: number, st: Style): void {
    const face = this.fonts.face(cp, st.key);
    const w = face.adv(cp) * st.size;
    const last = atom.frags[atom.frags.length - 1];
    if (last && last.face === face && last.st === st) {
      last.text += ch;
      last.w += w;
    } else atom.frags.push({ text: ch, face, st, w });
    atom.w += w;
    if (!atom.dir) atom.dir = direction(ch, cp);
  }

  space(st: Style): Frag {
    const face = this.fonts.face(32, st.key);
    return { text: " ", face, st, w: face.adv(32) * st.size };
  }

  atoms(spans: Span[]): Atom[] {
    const out: Atom[] = [];
    let cur: Atom = { frags: [], w: 0, sp: null };
    let closed = false;
    const finish = () => {
      // Letters that join or combine (Arabic, Indic, Thai ...) are narrower once shaped: measure
      // such pieces the way they will be drawn.
      for (const f of cur.frags) {
        if (!SHAPED.test(f.text)) continue;
        const w = f.face.pdf.widthOfTextAtSize(f.text, f.st.size);
        cur.w += w - f.w;
        f.w = w;
      }
      if (cur.frags.length || cur.sp || cur.br) out.push(cur);
      cur = { frags: [], w: 0, sp: null };
      closed = false;
    };
    for (const { text, st } of spans) {
      const s = clean(text);
      for (const ch of s) {
        const cp = ch.codePointAt(0)!;
        if (ch === "\n") {
          cur.br = true;
          finish();
          continue;
        }
        if (ch === " " || ch === "\r") {
          // Runs of spaces count once, and a line never starts with one.
          if (!cur.sp && (cur.frags.length || out.length)) cur.sp = this.space(st);
          closed = true;
          continue;
        }
        const ideo = isIdeo(cp);
        if (closed || (ideo && cur.frags.length && !CLOSING.has(cp))) finish();
        this.put(cur, ch, cp, st);
        // A line may break after a hyphen or slash inside a long word, and after any CJK character.
        if (ideo || ((ch === "-" || ch === "/") && cur.frags.reduce((n, f) => n + f.text.length, 0) > 2)) closed = true;
      }
    }
    finish();
    return out;
  }

  /** Splits an atom wider than a line into pieces that fit (a long web address, say). */
  private split(a: Atom, width: number): Atom[] {
    const pieces: Atom[] = [];
    let cur: Atom = { frags: [], w: 0, sp: null };
    for (const f of a.frags) {
      for (const ch of f.text) {
        const cp = ch.codePointAt(0)!;
        const w = f.face.adv(cp) * f.st.size;
        if (cur.w + w > width && cur.frags.length) {
          pieces.push(cur);
          cur = { frags: [], w: 0, sp: null };
        }
        const last = cur.frags[cur.frags.length - 1];
        if (last && last.face === f.face && last.st === f.st) {
          last.text += ch;
          last.w += w;
        } else cur.frags.push({ text: ch, face: f.face, st: f.st, w });
        cur.w += w;
      }
    }
    cur.sp = a.sp;
    cur.br = a.br;
    for (const p of pieces) p.dir = a.dir;
    cur.dir = a.dir;
    pieces.push(cur);
    return pieces;
  }

  lines(atoms: Atom[], width: number, defaultSize: number): Line[] {
    const lines: Line[] = [];
    let line: Line = { atoms: [], w: 0, size: 0 };
    const push = () => {
      if (!line.size) line.size = defaultSize;
      lines.push(line);
      line = { atoms: [], w: 0, size: 0 };
    };
    const queue = atoms.flatMap((a) => (a.w > width ? this.split(a, width) : [a]));
    for (const a of queue) {
      const prev = line.atoms[line.atoms.length - 1];
      const gap = prev?.sp ? prev.sp.w : 0;
      if (line.atoms.length && line.w + gap + a.w > width + 0.01) push();
      const g = line.atoms.length && prev?.sp ? prev.sp.w : 0;
      line.atoms.push(a);
      line.w += g + a.w;
      for (const f of a.frags) line.size = Math.max(line.size, f.st.size);
      if (a.br) push();
    }
    if (line.atoms.length || !lines.length) push();
    return lines;
  }

  /** Width of the atoms on one line, with no wrapping. */
  natural(atoms: Atom[]): number {
    let w = 0,
      best = 0;
    for (let i = 0; i < atoms.length; i++) {
      w += atoms[i].w + (i < atoms.length - 1 && atoms[i].sp ? atoms[i].sp!.w : 0);
      if (atoms[i].br) {
        best = Math.max(best, w);
        w = 0;
      }
    }
    return Math.max(best, w);
  }
}

// ---------------------------------------------------------------------------------------------
// Pages

const A4: [number, number] = [595.28, 841.89];

interface Ctx {
  x: number;
  w: number;
  /** Text colour for this context (quotes are muted). */
  color: RGB;
}

interface Run {
  text: string;
  face: Face;
  st: Style;
  x: number;
  w: number;
}

interface Heading {
  level: number;
  title: string;
  page: PDFPage;
  y: number;
}

class Writer {
  pages: PDFPage[] = [];
  page!: PDFPage;
  y = 0;
  /** Space owed before the next block (margins collapse, as on a web page). */
  gap = 0;
  /** Draws a list item's bullet or number beside the first line placed after it is set. */
  marker: ((page: PDFPage, baseline: number, size: number) => void) | null = null;
  headings: Heading[] = [];
  anchors = new Map<string, { page: PDFPage; y: number }>();
  internalLinks: { page: PDFPage; rect: number[]; target: string }[] = [];
  readonly ts: Typesetter;
  readonly top: number;

  constructor(
    readonly doc: PDFDocument,
    readonly fonts: Fonts,
    readonly size: [number, number] = A4,
    readonly margin = { l: 62, r: 62, t: 64, b: 64 },
  ) {
    this.ts = new Typesetter(fonts);
    this.top = size[1] - margin.t;
    this.newPage();
  }

  get W() {
    return this.size[0];
  }
  get H() {
    return this.size[1];
  }
  get body(): Ctx {
    return { x: this.margin.l, w: this.W - this.margin.l - this.margin.r, color: C.text };
  }
  get atTop() {
    return this.y >= this.top - 0.01;
  }

  newPage(): void {
    this.page = this.doc.addPage(this.size);
    this.pages.push(this.page);
    this.y = this.top;
    this.gap = 0;
  }

  /** Room left on this page above the bottom margin. */
  get room() {
    return this.y - this.margin.b;
  }

  /** Applies the space owed before a block (none at the top of a page). */
  advance(before: number): void {
    const g = Math.max(this.gap, before);
    this.gap = 0;
    if (!this.atTop) this.y -= g;
  }

  ensure(h: number): void {
    if (h > this.room && !this.atTop) this.newPage();
  }

  // --- drawing primitives

  text(t: string, x: number, y: number, face: Face, size: number, color: RGB): void {
    if (t) this.page.drawText(t, { x, y, size, font: face.pdf, color: col(color) });
  }

  rect(x: number, y: number, w: number, h: number, opts: { fill?: RGB; stroke?: RGB; lw?: number; r?: number; page?: PDFPage }): void {
    const page = opts.page ?? this.page;
    const r = Math.min(opts.r ?? 0, w / 2, h / 2);
    if (r > 0) {
      // drawSvgPath works top-down from (x, y + h).
      const p = `M ${r} 0 H ${w - r} Q ${w} 0 ${w} ${r} V ${h - r} Q ${w} ${h} ${w - r} ${h} H ${r} Q 0 ${h} 0 ${h - r} V ${r} Q 0 0 ${r} 0 Z`;
      page.drawSvgPath(p, { x, y: y + h, color: opts.fill ? col(opts.fill) : undefined, borderColor: opts.stroke ? col(opts.stroke) : undefined, borderWidth: opts.stroke ? (opts.lw ?? 0.6) : 0 });
    } else {
      page.drawRectangle({ x, y, width: w, height: h, color: opts.fill ? col(opts.fill) : undefined, borderColor: opts.stroke ? col(opts.stroke) : undefined, borderWidth: opts.stroke ? (opts.lw ?? 0.6) : 0 });
    }
  }

  line(x1: number, y1: number, x2: number, y2: number, color: RGB, lw = 0.6, page = this.page): void {
    page.drawLine({ start: { x: x1, y: y1 }, end: { x: x2, y: y2 }, thickness: lw, color: col(color) });
  }

  link(href: string, rect: number[]): void {
    if (href.startsWith("#")) {
      this.internalLinks.push({ page: this.page, rect, target: slugTarget(href.slice(1)) });
      return;
    }
    if (!/^(https?:|mailto:)/i.test(href)) return;
    const uri = linkUri(href);
    const ctx = this.doc.context;
    // Written as a hex string: no character of the address can end the string early and add
    // entries of its own to the action (such as a script).
    let hex = "";
    for (let i = 0; i < uri.length; i++) hex += uri.charCodeAt(i).toString(16).padStart(2, "0");
    const annot = ctx.obj({ Type: "Annot", Subtype: "Link", Rect: rect, Border: [0, 0, 0], A: { Type: "Action", S: "URI", URI: PDFHexString.of(hex) } });
    this.page.node.addAnnot(ctx.register(annot));
  }

  /** Draws one laid-out line with its left edge at x and its baseline at `base`. */
  drawLine(l: Line, x: number, base: number): void {
    const runs: Run[] = [];
    let cx = x;
    const add = (f: Frag) => {
      const last = runs[runs.length - 1];
      if (last && last.face === f.face && last.st === f.st) {
        last.text += f.text;
        last.w += f.w;
      } else runs.push({ text: f.text, face: f.face, st: f.st, x: cx, w: f.w });
      cx += f.w;
    };
    const order = visualOrder(l.atoms, !!l.rtl);
    if (!order)
      l.atoms.forEach((a, i) => {
        for (const f of a.frags) add(f);
        if (a.sp && i < l.atoms.length - 1) add(a.sp);
      });
    else
      order.forEach((idx, v) => {
        // The space between two words is the one written after the first of them.
        if (v > 0) {
          const sp = l.atoms[Math.min(idx, order[v - 1])].sp;
          if (sp) add(sp);
        }
        // Pieces of a right-to-left word (letters in one font, punctuation in another) go right to left too.
        const frags = l.atoms[idx].dir === "R" ? [...l.atoms[idx].frags].reverse() : l.atoms[idx].frags;
        for (const f of frags) add(f);
      });
    // Backgrounds first (inline code), then text, then lines over it.
    for (const r of runs) {
      if (!r.st.code) continue;
      const t = r.text.replace(/ +$/, "");
      const w = t.length === r.text.length ? r.w : r.w - (r.text.length - t.length) * r.face.adv(32) * r.st.size;
      this.rect(r.x - 1.6, base - r.st.size * 0.27, w + 3.2, r.st.size * 1.22, { fill: C.inlineCodeBg, r: 2 });
    }
    for (const r of runs) this.text(r.text, r.x, base, r.face, r.st.size, r.st.color);
    for (const r of runs) {
      const w = r.text.endsWith(" ") ? r.w - r.face.adv(32) * r.st.size : r.w;
      if (r.st.underline) this.line(r.x, base - r.st.size * 0.13, r.x + w, base - r.st.size * 0.13, r.st.color, Math.max(0.4, r.st.size * 0.05));
      if (r.st.strike) this.line(r.x, base + r.st.size * 0.28, r.x + w, base + r.st.size * 0.28, r.st.color, Math.max(0.4, r.st.size * 0.055));
    }
    // One link area per run of the same address on this line.
    let i = 0;
    while (i < runs.length) {
      const href = runs[i].st.link;
      if (!href) {
        i++;
        continue;
      }
      let j = i;
      while (j + 1 < runs.length && runs[j + 1].st.link === href) j++;
      const s = runs[j].st.size;
      this.link(href, [runs[i].x, base - s * 0.3, runs[j].x + runs[j].w, base + s * 0.95]);
      i = j + 1;
    }
  }

  /** Places wrapped lines in the flow, breaking pages as needed. */
  flow(lines: Line[], ctx: Ctx, leading: number, align: "left" | "center" | "right" = "left", onFirst?: (page: PDFPage, top: number) => void): void {
    // Keep at least two lines of a paragraph together at the bottom of a page.
    const hs = lines.map((l) => l.size * leading);
    if (lines.length >= 2 && hs[0] + hs[1] > this.room) this.ensure(hs[0] + hs[1]);
    lines.forEach((l, n) => {
      const h = hs[n];
      // ...and never leave a single last line alone at the top of the next page.
      if (n === lines.length - 2 && lines.length >= 3 && h + hs[n + 1] > this.room && h <= this.room) this.newPage();
      this.ensure(h);
      if (n === 0) onFirst?.(this.page, this.y);
      const base = this.y - (h - l.size) / 2 - l.size * 0.8;
      const x = align === "right" ? ctx.x + ctx.w - l.w : align === "center" ? ctx.x + (ctx.w - l.w) / 2 : ctx.x;
      this.drawLine(l, x, base);
      if (this.marker) {
        this.marker(this.page, base, l.size);
        this.marker = null;
      }
      this.y -= h;
    });
  }

  paragraph(spans: Span[], ctx: Ctx, o: { size: number; leading: number; before: number; after: number; align?: "left" | "center" | "right"; keep?: number; onFirst?: (page: PDFPage, top: number) => void }): void {
    const atoms = this.ts.atoms(spans);
    const lines = this.ts.lines(atoms, ctx.w, o.size);
    // A paragraph that starts with right-to-left words reads from the right.
    const rtl = atoms.find((a) => a.dir)?.dir === "R";
    if (rtl) for (const l of lines) l.rtl = true;
    this.advance(o.before);
    if (o.keep) this.ensure(lines[0].size * o.leading + o.keep);
    this.flow(lines, ctx, o.leading, o.align ?? (rtl ? "right" : "left"), o.onFirst);
    this.gap = o.after;
  }

  /** Lines of preformatted text (code, plain text files): spaces kept, wrapped at the width. */
  preLines(text: string, st: Style, width: number): Line[] {
    const out: Line[] = [];
    for (const raw of text.split("\n")) {
      // Tabs stop every four columns.
      let line = "";
      for (const ch of raw) line += ch === "\t" ? " ".repeat(4 - (line.length % 4)) : ch;
      line = clean(line.replace(/\r$/, ""));
      const atom: Atom = { frags: [], w: 0, sp: null };
      const marks: { at: number; w: number }[] = []; // where a wrap may happen (after a space)
      const atoms: Atom[] = [];
      let cur = atom;
      let chars = 0;
      for (const ch of line) {
        const cp = ch.codePointAt(0)!;
        const face = this.fonts.face(cp, st.key);
        const w = face.adv(cp) * st.size;
        if (cur.w + w > width && cur.frags.length) {
          // Wrap after the last space if it is not too far back, else mid-word.
          const m = marks[marks.length - 1];
          if (m && m.w > width * 0.5) {
            const { head, tail } = cutAtom(cur, m.at);
            atoms.push(head);
            cur = tail;
          } else {
            atoms.push(cur);
            cur = { frags: [], w: 0, sp: null };
          }
          marks.length = 0;
          chars = cur.frags.reduce((n, f) => n + [...f.text].length, 0);
        }
        const last = cur.frags[cur.frags.length - 1];
        if (last && last.face === face && last.st === st) {
          last.text += ch;
          last.w += w;
        } else cur.frags.push({ text: ch, face, st, w });
        cur.w += w;
        chars++;
        if (ch === " ") marks.push({ at: chars, w: cur.w });
      }
      atoms.push(cur);
      for (const a of atoms) out.push({ atoms: [a], w: a.w, size: st.size });
    }
    return out;
  }
}

/** Splits an atom after its first `at` characters. */
function cutAtom(a: Atom, at: number): { head: Atom; tail: Atom } {
  const head: Atom = { frags: [], w: 0, sp: null };
  const tail: Atom = { frags: [], w: 0, sp: null };
  let n = 0;
  for (const f of a.frags) {
    const chars = [...f.text];
    const k = Math.max(0, Math.min(chars.length, at - n));
    n += chars.length;
    const hw = chars.slice(0, k).reduce((s, ch) => s + f.face.adv(ch.codePointAt(0)!) * f.st.size, 0);
    if (k > 0) head.frags.push({ text: chars.slice(0, k).join(""), face: f.face, st: f.st, w: hw });
    if (k < chars.length) tail.frags.push({ text: chars.slice(k).join(""), face: f.face, st: f.st, w: f.w - hw });
  }
  head.w = head.frags.reduce((s, f) => s + f.w, 0);
  tail.w = tail.frags.reduce((s, f) => s + f.w, 0);
  return { head, tail };
}

/** Heading anchors as GitHub makes them: lower case, punctuation dropped, spaces to hyphens. */
/** A link address as a PDF's URI action holds it: printable ASCII only. Characters outside it
 *  are percent-encoded as UTF-8, and so is an address that is not valid percent-encoding as
 *  written (its `%` included). */
export function linkUri(href: string): string {
  try {
    const uri = encodeURI(decodeURI(href));
    if (/^[\x21-\x7e]*$/.test(uri)) return uri;
  } catch {
    /* not valid as written: encoded byte by byte below */
  }
  const bytes = new TextEncoder().encode(href);
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    const ch = String.fromCharCode(b);
    out += b > 0x20 && b < 0x7f && b !== 0x25 && b !== 0x5c && b !== 0x22 && b !== 0x3c && b !== 0x3e && b !== 0x60 && b !== 0x7b && b !== 0x7d && b !== 0x7c && b !== 0x5e ? ch : "%" + b.toString(16).toUpperCase().padStart(2, "0");
  }
  return out;
}

function slug(s: string): string {
  return s
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s/g, "-");
}
function slugTarget(s: string): string {
  try {
    return decodeURIComponent(s).toLowerCase();
  } catch {
    return s.toLowerCase();
  }
}

/** Page numbers in the footer, the title on the left; bookmarks; links to headings. */
function finish(w: Writer, title: string): void {
  const { doc, pages } = w;
  const n = pages.length;
  const size = 8.5;
  const st: Style = { key: "r", size, color: C.faint };
  const shortTitle = (() => {
    const max = (w.W - w.margin.l - w.margin.r) * 0.6;
    const atoms = w.ts.atoms([{ text: title, st }]);
    if (w.ts.natural(atoms) <= max) return atoms;
    const t = [...title];
    while (t.length > 1 && w.ts.natural(w.ts.atoms([{ text: t.join("") + "…", st }])) > max) t.pop();
    return w.ts.atoms([{ text: t.join("") + "…", st }]);
  })();
  pages.forEach((p, i) => {
    const page = w.page;
    w.page = p;
    const y = w.margin.b / 2 - 2;
    if (title) w.drawLine({ atoms: shortTitle, w: 0, size }, w.margin.l, y);
    const num = w.ts.atoms([{ text: `${i + 1} / ${n}`, st }]);
    const nw = w.ts.natural(num);
    w.drawLine({ atoms: num, w: nw, size }, w.W - w.margin.r - nw, y);
    w.page = page;
  });
  // Links to headings in the same document.
  for (const l of w.internalLinks) {
    const target = w.anchors.get(l.target);
    if (!target) continue;
    const annot = doc.context.obj({ Type: "Annot", Subtype: "Link", Rect: l.rect, Border: [0, 0, 0], Dest: [target.page.ref, "XYZ", null, target.y, null] });
    l.page.node.addAnnot(doc.context.register(annot));
  }
  outline(doc, w.headings);
}

/** The document outline (bookmarks) from the headings. */
function outline(doc: PDFDocument, headings: Heading[]): void {
  const hs = headings.filter((h) => h.level <= 3 && h.title.trim());
  if (!hs.length) return;
  interface Node {
    h?: Heading;
    ref: PDFRef;
    children: Node[];
    parent?: Node;
  }
  const ctx = doc.context;
  const root: Node = { ref: ctx.nextRef(), children: [] };
  const stack: { level: number; node: Node }[] = [{ level: 0, node: root }];
  for (const h of hs) {
    while (stack.length > 1 && stack[stack.length - 1].level >= h.level) stack.pop();
    const parent = stack[stack.length - 1].node;
    const node: Node = { h, ref: ctx.nextRef(), children: [], parent };
    parent.children.push(node);
    stack.push({ level: h.level, node });
  }
  const count = (n: Node): number => n.children.reduce((s, c) => s + 1 + count(c), 0);
  const write = (n: Node) => {
    const dict = ctx.obj({}) as PDFDict;
    if (n === root) dict.set(PDFName.of("Type"), PDFName.of("Outlines"));
    else {
      const sib = n.parent!.children;
      const i = sib.indexOf(n);
      dict.set(PDFName.of("Title"), PDFHexString.fromText(n.h!.title.slice(0, 200)));
      dict.set(PDFName.of("Parent"), n.parent!.ref);
      if (i > 0) dict.set(PDFName.of("Prev"), sib[i - 1].ref);
      if (i < sib.length - 1) dict.set(PDFName.of("Next"), sib[i + 1].ref);
      dict.set(PDFName.of("Dest"), ctx.obj([n.h!.page.ref, PDFName.of("XYZ"), PDFNull, PDFNumber.of(n.h!.y), PDFNull]));
    }
    if (n.children.length) {
      dict.set(PDFName.of("First"), n.children[0].ref);
      dict.set(PDFName.of("Last"), n.children[n.children.length - 1].ref);
      // Top-level entries open; deeper ones start closed (a negative count).
      dict.set(PDFName.of("Count"), PDFNumber.of(n === root || n.parent === root ? count(n) : -count(n)));
    }
    ctx.assign(n.ref, dict);
    n.children.forEach(write);
  };
  write(root);
  doc.catalog.set(PDFName.of("Outlines"), root.ref);
}

async function setup(files: PdfFontFiles, title: string, size: [number, number] = A4): Promise<Writer> {
  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);
  doc.setTitle(title, { showInWindowTitleBar: true });
  doc.setCreator("Productivity");
  const [r, b, i, bi, m] = await Promise.all([files.regular, files.bold, files.italic, files.boldItalic, files.mono].map((f) => embed(doc, f)));
  const fallbacks: { r: Face; b?: Face }[] = [];
  for (const f of files.fallbacks ?? []) {
    try {
      fallbacks.push({ r: await embed(doc, f.regular), b: f.bold ? await embed(doc, f.bold) : undefined });
    } catch {
      // A damaged fallback font is skipped; its characters show as boxes.
    }
  }
  return new Writer(doc, new Fonts({ r, b, i, bi, m }, fallbacks), size);
}

async function save(w: Writer, title: string): Promise<Uint8Array> {
  finish(w, title);
  return w.doc.save({ useObjectStreams: true });
}

// ---------------------------------------------------------------------------------------------
// Markdown

const BODY = 11;
const LEADING = 1.42;
const HEADING_SIZE = [21, 16.5, 13.5, 12, 11, 11];

interface MdState {
  depth: number;
  tight?: boolean;
}

class MarkdownPdf {
  images = new Map<string, PDFImage>();
  constructor(readonly w: Writer) {}

  private style(base: Style, change: Partial<Style>): Style {
    return { ...base, ...change };
  }

  inline(tokens: Token[] | undefined, st: Style, out: Span[] = []): Span[] {
    for (const t of tokens ?? []) {
      switch (t.type) {
        case "strong": {
          const key: FontKey = st.key === "m" ? "m" : st.key === "i" || st.key === "bi" ? "bi" : "b";
          this.inline((t as Tokens.Strong).tokens, this.style(st, { key }), out);
          break;
        }
        case "em": {
          const key: FontKey = st.key === "m" ? "m" : st.key === "b" || st.key === "bi" ? "bi" : "i";
          this.inline((t as Tokens.Em).tokens, this.style(st, { key }), out);
          break;
        }
        case "del":
          this.inline((t as Tokens.Del).tokens, this.style(st, { strike: true }), out);
          break;
        case "codespan":
          out.push({ text: decodeEntities((t as Tokens.Codespan).text), st: this.style(st, { key: "m", size: st.size * 0.88, code: true }) });
          break;
        case "br":
          out.push({ text: "\n", st });
          break;
        case "link": {
          const l = t as Tokens.Link;
          this.inline(l.tokens, this.style(st, { link: l.href, color: C.link, underline: true }), out);
          break;
        }
        case "image": {
          const im = t as Tokens.Image;
          out.push({ text: im.text ? `[${im.text}]` : "[image]", st: this.style(st, { key: st.key === "b" || st.key === "bi" ? "bi" : "i", color: C.muted }) });
          break;
        }
        case "text": {
          const tx = t as Tokens.Text;
          if (tx.tokens?.length) this.inline(tx.tokens, st, out);
          else out.push({ text: decodeEntities(tx.text), st });
          break;
        }
        case "escape":
          out.push({ text: (t as Tokens.Escape).text, st });
          break;
        case "html": {
          const raw = (t as Tokens.HTML).text;
          if (/^<br\s*\/?>$/i.test(raw.trim())) out.push({ text: "\n", st });
          else out.push({ text: stripHtml(raw), st });
          break;
        }
        default:
          if ("tokens" in t && Array.isArray((t as { tokens?: unknown }).tokens)) this.inline((t as { tokens: Token[] }).tokens, st, out);
          else if ("text" in t && typeof (t as { text: unknown }).text === "string") out.push({ text: decodeEntities((t as { text: string }).text), st });
      }
    }
    return out;
  }

  body(ctx: Ctx): Style {
    return { key: "r", size: BODY, color: ctx.color };
  }

  blocks(tokens: Token[], ctx: Ctx, s: MdState): void {
    for (const t of tokens) this.block(t, ctx, s);
  }

  block(t: Token, ctx: Ctx, s: MdState): void {
    const w = this.w;
    switch (t.type) {
      case "heading": {
        const h = t as Tokens.Heading;
        const lvl = Math.min(6, Math.max(1, h.depth));
        const size = HEADING_SIZE[lvl - 1];
        const st: Style = { key: "b", size, color: lvl === 6 ? C.muted : C.heading };
        const spans = this.inline(h.tokens, st);
        const title = spans.map((x) => x.text).join("").replace(/\s+/g, " ").trim();
        const before = [22, 18, 14, 12, 10, 10][lvl - 1];
        w.paragraph(spans, ctx, {
          size,
          leading: 1.25,
          before,
          after: lvl <= 2 ? 10 : 6,
          // A heading is never the last thing on a page.
          keep: BODY * LEADING * 2.2 + (lvl <= 2 ? 8 : 0),
          onFirst: (page, top) => {
            w.headings.push({ level: lvl, title, page, y: Math.min(w.H, top + before * 0.6) });
            const key = slug(title);
            let k = key;
            for (let n = 1; w.anchors.has(k); n++) k = `${key}-${n}`;
            w.anchors.set(k, { page, y: Math.min(w.H, top + before * 0.6) });
          },
        });
        if (lvl <= 2) {
          // A hairline under the two top levels.
          w.y -= 3;
          w.line(ctx.x, w.y, ctx.x + ctx.w, w.y, C.rule, lvl === 1 ? 0.8 : 0.5);
          w.gap = 9;
        }
        break;
      }
      case "paragraph": {
        const p = t as Tokens.Paragraph;
        const only = p.tokens?.length === 1 && p.tokens[0].type === "image" ? (p.tokens[0] as Tokens.Image) : null;
        if (only && this.image(only, ctx)) break;
        const st = this.body(ctx);
        w.paragraph(this.inline(p.tokens, st), ctx, { size: BODY, leading: LEADING, before: 0, after: s.tight ? 3 : 8 });
        break;
      }
      case "text": {
        const tx = t as Tokens.Text;
        const st = this.body(ctx);
        const spans = tx.tokens?.length ? this.inline(tx.tokens, st) : [{ text: decodeEntities(tx.text), st }];
        w.paragraph(spans, ctx, { size: BODY, leading: LEADING, before: 0, after: s.tight ? 3 : 8 });
        break;
      }
      case "blockquote":
        this.quote(t as Tokens.Blockquote, ctx, s);
        break;
      case "code":
        this.code((t as Tokens.Code).text, ctx);
        break;
      case "hr":
        w.advance(12);
        w.ensure(2);
        if (w.marker) {
          w.marker(w.page, w.y - BODY * 0.4, BODY);
          w.marker = null;
        }
        w.line(ctx.x, w.y, ctx.x + ctx.w, w.y, C.rule, 0.8);
        w.y -= 1;
        w.gap = 12;
        break;
      case "list":
        this.list(t as Tokens.List, ctx, s);
        break;
      case "table":
        this.table(t as Tokens.Table, ctx);
        break;
      case "html": {
        const text = stripHtml((t as Tokens.HTML).text).trim();
        if (text) w.paragraph([{ text, st: this.body(ctx) }], ctx, { size: BODY, leading: LEADING, before: 0, after: 8 });
        break;
      }
      case "space":
      case "def":
        break;
      default:
        if ("text" in t && typeof (t as { text: unknown }).text === "string" && (t as { text: string }).text.trim())
          w.paragraph([{ text: (t as { text: string }).text, st: this.body(ctx) }], ctx, { size: BODY, leading: LEADING, before: 0, after: 8 });
    }
  }

  /** A picture on a line of its own, when the note carries it inline (a data: address). */
  private image(im: Tokens.Image, ctx: Ctx): boolean {
    const img = this.images.get(im.href);
    if (!img) return false;
    const w = this.w;
    let width = Math.min(ctx.w, img.width * 0.75);
    let height = (img.height / img.width) * width;
    const maxH = (w.top - w.margin.b) * 0.9;
    if (height > maxH) {
      width *= maxH / height;
      height = maxH;
    }
    w.advance(4);
    w.ensure(height);
    w.page.drawImage(img, { x: ctx.x, y: w.y - height, width, height });
    if (w.marker) {
      w.marker(w.page, w.y - BODY, BODY);
      w.marker = null;
    }
    w.y -= height;
    w.gap = 8;
    return true;
  }

  /** Embeds the pictures a note carries inline (data: addresses) before laying it out. */
  async loadImages(tokens: Token[]): Promise<void> {
    const found: string[] = [];
    marked.walkTokens(tokens, (t) => {
      if (t.type === "image" && /^data:image\/(png|jpe?g);base64,/i.test((t as Tokens.Image).href)) found.push((t as Tokens.Image).href);
    });
    // Decoding a picture takes memory for every pixel: beyond this many in all, pictures keep
    // their descriptions instead.
    let pixels = 0;
    for (const href of found.slice(0, 200)) {
      if (this.images.has(href) || href.length > 40_000_000) continue;
      try {
        const m = /^data:image\/(png|jpe?g);base64,(.*)$/is.exec(href)!;
        const bin = atob(m[2].replace(/\s+/g, ""));
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        if (m[1].toLowerCase() === "png") {
          // The size is in the header: refuse a picture that would take gigabytes to decode.
          const px = pngDecodeCost(bytes);
          if (px === null || px > MAX_IMAGE_PIXELS || pixels + px > MAX_TOTAL_PIXELS) continue;
          pixels += px;
        }
        this.images.set(href, m[1].toLowerCase() === "png" ? await this.w.doc.embedPng(bytes) : await this.w.doc.embedJpg(bytes));
      } catch {
        // A damaged picture keeps its description instead.
      }
    }
  }

  private quote(q: Tokens.Blockquote, ctx: Ctx, s: MdState): void {
    const w = this.w;
    w.advance(4);
    const inset = ctx.w < 120 ? 0 : 15;
    const inner: Ctx = { x: ctx.x + inset, w: ctx.w - inset, color: C.muted };
    const start = { page: w.pages.length - 1, y: w.y };
    // The bar starts at the first line, wherever a page break puts it.
    let started = false;
    const firstAt = (page: PDFPage, top: number) => {
      if (started) return;
      started = true;
      start.page = w.pages.indexOf(page);
      start.y = top;
    };
    const prevMarker = w.marker;
    w.marker = (page, base, size) => {
      firstAt(page, base + size * 1.05);
      prevMarker?.(page, base, size);
    };
    this.blocks(q.tokens, inner, { ...s, tight: false });
    if (w.marker && !started) w.marker = prevMarker;
    const endPage = w.pages.length - 1;
    const endY = w.y;
    for (let p = start.page; p <= endPage; p++) {
      const top = p === start.page ? start.y : w.top;
      const bottom = p === endPage ? endY + 2 : w.margin.b;
      if (top - bottom > 1) w.rect(ctx.x + 2, bottom, 3, top - bottom, { fill: C.quoteBar, r: 1.5, page: w.pages[p] });
    }
    w.gap = Math.max(w.gap, 8);
  }

  private code(text: string, ctx: Ctx): void {
    const w = this.w;
    const size = 9.2;
    const lh = size * 1.42;
    const padX = 10,
      padY = 7;
    const st: Style = { key: "m", size, color: C.text };
    const lines = w.preLines(text.replace(/\n+$/, ""), st, ctx.w - padX * 2);
    w.advance(4);
    let i = 0;
    while (i < lines.length) {
      let fit = Math.floor((w.room - padY * 2) / lh);
      const left = lines.length - i;
      if (fit < Math.min(2, left) && !w.atTop) {
        w.newPage();
        continue;
      }
      fit = Math.max(1, Math.min(fit, left));
      // Do not leave a single line of code for the next page.
      if (left - fit === 1 && fit > 2) fit--;
      const h = fit * lh + padY * 2;
      w.rect(ctx.x, w.y - h, ctx.w, h, { fill: C.codeBg, stroke: C.codeBorder, lw: 0.6, r: 3 });
      for (let k = 0; k < fit; k++) {
        const base = w.y - padY - k * lh - (lh - size) / 2 - size * 0.8;
        w.drawLine(lines[i + k], ctx.x + padX, base);
        if (w.marker) {
          w.marker(w.page, base, BODY);
          w.marker = null;
        }
      }
      w.y -= h;
      i += fit;
      if (i < lines.length) w.newPage();
    }
    w.gap = 10;
  }

  private list(l: Tokens.List, ctx: Ctx, s: MdState): void {
    const w = this.w;
    const depth = s.depth;
    const start = typeof l.start === "number" ? l.start : 1;
    const labelSt: Style = { key: "r", size: BODY, color: ctx.color };
    const labels = l.items.map((_, i) => (l.ordered ? `${start + i}.` : ""));
    const labelW = Math.max(0, ...labels.map((t) => w.ts.natural(w.ts.atoms([{ text: t, st: labelSt }]))));
    // Very deep nesting stops indenting rather than squeezing the text to nothing.
    const indent = ctx.w < 120 ? 0 : l.ordered ? Math.max(20, labelW + 7) : 17;
    const inner: Ctx = { x: ctx.x + indent, w: ctx.w - indent, color: ctx.color };
    const tight = !l.loose;
    // A list that is the first thing in an outer list item (or quote) draws that item's marker too.
    const outer = w.marker;
    w.advance(2);
    l.items.forEach((item, i) => {
      if (i > 0) w.advance(tight ? 2.5 : 6);
      const label = labels[i];
      w.marker = (page, base, size) => {
        if (i === 0) outer?.(page, base, size);
        const unit = Math.min(size, BODY);
        if (item.task) {
          const b = unit * 0.8;
          const x = inner.x - b - 5.5;
          const y = base - unit * 0.1;
          if (item.checked) {
            this.w.rect(x, y, b, b, { fill: C.accent, r: 1.6, page });
            page.drawSvgPath(`M ${b * 0.22} ${b * 0.52} L ${b * 0.42} ${b * 0.72} L ${b * 0.78} ${b * 0.3}`, { x, y: y + b, borderColor: col(C.white), borderWidth: Math.max(0.9, b * 0.13), borderLineCap: 1 });
          } else this.w.rect(x, y, b, b, { stroke: C.box, lw: 0.8, r: 1.6, page });
        } else if (l.ordered) {
          const atoms = w.ts.atoms([{ text: label, st: labelSt }]);
          const lw = w.ts.natural(atoms);
          const save = w.page;
          w.page = page;
          w.drawLine({ atoms, w: lw, size: BODY }, inner.x - 6 - lw, base);
          w.page = save;
        } else {
          const cx = inner.x - 9.5;
          const cy = base + unit * 0.27;
          const r = unit * 0.16;
          const kind = depth % 3;
          if (kind === 0) page.drawCircle({ x: cx, y: cy, size: r, color: col(ctx.color) });
          else if (kind === 1) page.drawCircle({ x: cx, y: cy, size: r * 0.92, borderColor: col(ctx.color), borderWidth: 0.75 });
          else page.drawRectangle({ x: cx - r * 0.9, y: cy - r * 0.9, width: r * 1.8, height: r * 1.8, color: col(ctx.color) });
        }
      };
      const sub = { depth: depth + 1, tight };
      for (const child of item.tokens) {
        if ((child.type as string) === "checkbox") continue;
        if (child.type === "list") this.list(child as Tokens.List, inner, { ...sub, depth: depth + 1 });
        else this.block(child, inner, sub);
      }
      if (w.marker) {
        // An empty item still shows its bullet or number.
        const h = BODY * LEADING;
        w.ensure(h);
        w.marker(w.page, w.y - (h - BODY) / 2 - BODY * 0.8, BODY);
        w.marker = null;
        w.y -= h;
      }
      w.gap = tight ? 0 : w.gap;
    });
    w.gap = depth > 0 && tight ? 2 : 9;
  }

  private table(t: Tokens.Table, ctx: Ctx): void {
    const size = 10;
    const cols = Math.min(t.header.length, MAX_TABLE_COLUMNS);
    const head = t.header.slice(0, cols).map((c) => this.inline(c.tokens, { key: "b", size, color: C.text }));
    const rows = t.rows.map((r) => Array.from({ length: cols }, (_, i) => this.inline(r[i]?.tokens ?? [], { key: "r", size, color: C.text })));
    drawTable(this.w, ctx, { head, rows, align: t.align.slice(0, cols).map((a) => a ?? "left"), size, zebra: rows.length > 3, totalCols: t.header.length });
  }
}

interface TableSpec {
  head: Span[][] | null;
  rows: Span[][][];
  align: ("left" | "center" | "right")[];
  size: number;
  zebra: boolean;
  /** Columns the table has, when more than are given (the rest were left out). */
  totalCols?: number;
}

/** Column widths that fit the content when they can. When they cannot, narrow columns keep their
 *  natural width and the wide ones share what is left (as a web browser does), never going below
 *  their longest word unless even that does not fit. */
export function columnWidths(nat: number[], min: number[], avail: number): number[] {
  const sn = nat.reduce((a, b) => a + b, 0);
  if (sn <= avail) return nat;
  const sm = min.reduce((a, b) => a + b, 0);
  if (sm >= avail) return min.map((m) => (m * avail) / sm);
  const n = nat.length;
  const fixed = new Array<boolean>(n).fill(false);
  const width = new Array<number>(n).fill(0);
  for (;;) {
    // Columns narrower than a fair share of the space left keep their natural width.
    let left = avail,
      rest = 0,
      restNat = 0;
    for (let i = 0; i < n; i++) {
      if (fixed[i]) left -= width[i];
      else {
        rest++;
        restNat += nat[i];
      }
    }
    if (!rest) break;
    let changed = false;
    for (let i = 0; i < n; i++) {
      if (fixed[i]) continue;
      const share = (left * nat[i]) / restNat;
      if (nat[i] <= left / rest) {
        fixed[i] = true;
        width[i] = nat[i];
        changed = true;
      } else if (share < min[i]) {
        fixed[i] = true;
        width[i] = min[i];
        changed = true;
      }
    }
    if (changed) continue;
    for (let i = 0; i < n; i++) if (!fixed[i]) width[i] = (left * nat[i]) / restNat;
    break;
  }
  // Rounding and minimums can leave the sum off by a little: scale to fit exactly.
  const sum = width.reduce((a, b) => a + b, 0);
  return sum > avail ? width.map((w) => (w * avail) / sum) : width;
}

/** Pictures: pixels of one, and of all of a PDF's pictures together. A picture is held decoded
 *  (about 7 bytes a pixel) until the PDF is written, so the total bounds the memory pictures take
 *  to roughly 450 MB. */
const MAX_IMAGE_PIXELS = 40_000_000;
const MAX_TOTAL_PIXELS = 64_000_000;

/** Channels of each PNG colour type (greyscale, RGB, palette, grey + alpha, RGBA). */
const PNG_CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

/** What decoding a PNG costs, in pixels of 4 bytes or less (a 16-bit RGBA pixel counts as two),
 *  or null for a PNG that is not decoded at all. The whole file is walked, not just its first
 *  header: the decoder lets a later header win and unpacks every frame of an animation, so a
 *  picture declaring 1 × 1 pixels could otherwise decode to 7000 × 7000. Refused: anything but
 *  exactly one header, first; an animation (acTL/fcTL); a damaged chunk list. */
export function pngDecodeCost(bytes: Uint8Array): number | null {
  const SIG = [137, 80, 78, 71, 13, 10, 26, 10];
  if (bytes.length < 8 + 25 || SIG.some((b, i) => bytes[i] !== b)) return null;
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let width = 0,
    height = 0,
    bytesPerPixel = 0;
  let headers = 0;
  for (let at = 8; ; ) {
    if (at + 12 > bytes.length) return null; // no IEND: cut off or damaged
    const len = v.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (at + 12 + len > bytes.length) return null;
    if (type === "IHDR") {
      if (headers++ || at !== 8 || len !== 13) return null;
      width = v.getUint32(at + 8);
      height = v.getUint32(at + 12);
      const depth = bytes[at + 16];
      const channels = PNG_CHANNELS[bytes[at + 17]];
      if (!channels || ![1, 2, 4, 8, 16].includes(depth)) return null;
      bytesPerPixel = Math.ceil((channels * depth) / 8);
    } else if (at === 8) return null; // the header must come first
    else if (type === "acTL" || type === "fcTL" || type === "fdAT") return null;
    else if (type === "IEND") break;
    at += 12 + len;
  }
  if (!width || !height) return null;
  return width * height * (Math.max(4, bytesPerPixel) / 4);
}
/** Columns of a table laid out at most; the rest are left out, and a note says so. */
export const MAX_TABLE_COLUMNS = 60;

function drawTable(w: Writer, ctx: Ctx, spec: TableSpec): void {
  const { ts } = w;
  const padX = 6,
    padY = 4;
  const leading = 1.3;
  let allCols = Math.max(spec.head?.length ?? 0, spec.totalCols ?? 0, 1);
  for (const r of spec.rows) allCols = Math.max(allCols, r.length);
  const cols = Math.min(allCols, MAX_TABLE_COLUMNS);
  const headAtoms = spec.head ? Array.from({ length: cols }, (_, i) => ts.atoms(spec.head![i] ?? [])) : null;
  const bodyAtoms = spec.rows.map((r) => Array.from({ length: cols }, (_, i) => ts.atoms(r[i] ?? [])));
  const nat = new Array(cols).fill(0);
  const min = new Array(cols).fill(0);
  const measure = (cells: Atom[][]) =>
    cells.forEach((atoms, i) => {
      nat[i] = Math.max(nat[i], ts.natural(atoms) + padX * 2);
      // A single word wider than this may still break inside.
      min[i] = Math.max(min[i], Math.min(90, Math.max(0, ...atoms.map((a) => a.w))) + padX * 2, 26);
    });
  if (headAtoms) measure(headAtoms);
  bodyAtoms.forEach(measure);
  const widths = columnWidths(nat, min, ctx.w);
  const tableW = widths.reduce((a, b) => a + b, 0);
  const maxRowH = w.top - w.margin.b - 40;
  const layoutRow = (cells: Atom[][]) => {
    const lines = cells.map((atoms, i) => ts.lines(atoms, widths[i] - padX * 2, spec.size));
    let h = Math.max(...lines.map((ls) => ls.reduce((s, l) => s + l.size * leading, 0))) + padY * 2;
    if (h > maxRowH) {
      // A cell longer than a page is cut to fit one page.
      for (let i = 0; i < lines.length; i++) {
        let acc = padY * 2;
        let k = 0;
        while (k < lines[i].length && acc + lines[i][k].size * leading <= maxRowH) acc += lines[i][k++].size * leading;
        lines[i] = lines[i].slice(0, Math.max(1, k));
      }
      h = maxRowH;
    }
    return { lines, h };
  };
  const headRow = headAtoms ? layoutRow(headAtoms) : null;
  const drawRow = (row: { lines: Line[][]; h: number }, fill: [number, number, number] | null, bold: boolean) => {
    const top = w.y;
    if (fill) w.rect(ctx.x, top - row.h, tableW, row.h, { fill });
    let x = ctx.x;
    row.lines.forEach((ls, i) => {
      let y = top - padY;
      const align = bold && spec.align[i] !== "right" && spec.align[i] !== "center" ? "left" : spec.align[i] ?? "left";
      for (const l of ls) {
        const h = l.size * leading;
        const base = y - (h - l.size) / 2 - l.size * 0.8;
        const inner = widths[i] - padX * 2;
        const lx = align === "right" ? x + padX + inner - l.w : align === "center" ? x + padX + (inner - l.w) / 2 : x + padX;
        w.drawLine(l, lx, base);
        if (w.marker) {
          w.marker(w.page, base, BODY);
          w.marker = null;
        }
        y -= h;
      }
      x += widths[i];
    });
    // Grid lines: the row's top and bottom, and the column edges.
    w.line(ctx.x, top, ctx.x + tableW, top, C.tableBorder, 0.6);
    w.line(ctx.x, top - row.h, ctx.x + tableW, top - row.h, C.tableBorder, 0.6);
    let gx = ctx.x;
    for (let i = 0; i <= cols; i++) {
      w.line(gx, top, gx, top - row.h, C.tableBorder, 0.6);
      if (i < cols) gx += widths[i];
    }
    w.y -= row.h;
  };
  w.advance(4);
  const firstH = (headRow?.h ?? 0) + (bodyAtoms.length ? layoutRow(bodyAtoms[0]).h : 0);
  w.ensure(firstH);
  if (headRow) drawRow(headRow, C.tableHead, true);
  bodyAtoms.forEach((cells, r) => {
    const row = layoutRow(cells);
    if (row.h > w.room) {
      w.newPage();
      // The header row repeats at the top of each page.
      if (headRow) drawRow(headRow, C.tableHead, true);
    }
    drawRow(row, spec.zebra && r % 2 === 1 ? C.zebra : null, false);
  });
  w.gap = 10;
  if (allCols > cols) {
    const note = `Only the first ${cols} of the table's ${allCols.toLocaleString("en-US")} columns are shown.`;
    w.paragraph([{ text: note, st: { key: "i", size: 8.5, color: C.muted } }], ctx, { size: 8.5, leading: 1.3, before: 0, after: 8 });
  }
}

// ---------------------------------------------------------------------------------------------
// Entry points

/** Every character is drawing work; beyond this the window would run out of memory. */
const MAX_TEXT = 20_000_000;
const tooLong = () => new Error("This text is too long to turn into a PDF here. Export it as plain text or a Word document instead.");

/** Markdown → a typeset PDF. */
export async function markdownToPdf(md: string, title: string, fonts: PdfFontFiles): Promise<Uint8Array> {
  if (md.length > MAX_TEXT) throw tooLong();
  const w = await setup(fonts, title);
  const m = new MarkdownPdf(w);
  const tokens = marked.lexer(md.replace(/\r\n?/g, "\n"), { gfm: true });
  await m.loadImages(tokens);
  m.blocks(tokens, w.body, { depth: 0 });
  return save(w, title);
}

/** Plain text → PDF in a fixed-width font, wrapped at the margin, with page numbers. */
export async function plainTextToPdf(text: string, title: string, fonts: PdfFontFiles): Promise<Uint8Array> {
  if (text.length > MAX_TEXT) throw tooLong();
  const w = await setup(fonts, title);
  const size = 9.5;
  const lh = size * 1.4;
  const ctx = w.body;
  const lines = w.preLines(text.replace(/\r\n?/g, "\n").replace(/\n$/, ""), { key: "m", size, color: C.text }, ctx.w);
  for (const l of lines) {
    if (lh > w.room) w.newPage();
    w.drawLine(l, ctx.x, w.y - (lh - size) / 2 - size * 0.8);
    w.y -= lh;
  }
  return save(w, title);
}

/** A table → PDF: borders, a shaded header row repeated on each page, long cells wrapped, numbers
 *  right-aligned, and landscape pages when the columns need the width. */
export async function tableToPdf(rows: string[][], header: boolean, title: string, fonts: PdfFontFiles): Promise<Uint8Array> {
  let cells = 0;
  for (const r of rows) cells += r.length;
  if (cells > 2_000_000) throw new Error(`This table has ${cells.toLocaleString()} cells, too many to lay out as a PDF here. Export it as an Excel workbook instead.`);
  const allCols = rows.reduce((n, r) => Math.max(n, r.length), 0);
  // drawTable leaves out the columns past its limit (and says so): nothing is done for them here.
  const cols = Math.min(allCols, MAX_TABLE_COLUMNS);
  const landscape = cols > 6 || estimateWidth(rows) > A4[0] - 124;
  const w = await setup(fonts, title, landscape ? [A4[1], A4[0]] : A4);
  const size = cols > 14 ? 7.5 : cols > 9 ? 8.5 : 9.5;
  const st: Style = { key: "r", size, color: C.text };
  const hst: Style = { key: "b", size, color: C.text };
  const cut = (s: string) => (s.length > 5000 ? s.slice(0, 5000) + "…" : s);
  const body = header ? rows.slice(1) : rows;
  // Columns that hold only numbers line up on the right.
  const numeric = Array.from({ length: cols }, (_, i) => {
    let n = 0,
      any = 0;
    for (const r of body.slice(0, 2000)) {
      const v = (r[i] ?? "").trim();
      if (!v) continue;
      any++;
      // A number is short: longer values are text (and the test below stays quick).
      if (v.length <= 64 && /^[-+(]?[$€£¥]?\s?[\d.,' ]*\d[\d.,' ]*\s?(%|[$€£¥]|[a-zA-Z]{0,3})?\)?$/.test(v)) n++;
    }
    return any > 0 && n / any > 0.9;
  });
  if (title) {
    w.paragraph([{ text: title, st: { key: "b", size: 14, color: C.heading } }], w.body, { size: 14, leading: 1.25, before: 0, after: 10 });
  }
  drawTable(w, w.body, {
    head: header && rows[0] ? Array.from({ length: cols }, (_, i) => [{ text: cut(rows[0][i] ?? ""), st: hst }]) : null,
    rows: body.map((r) => Array.from({ length: cols }, (_, i) => [{ text: cut(r[i] ?? ""), st }])),
    totalCols: allCols,
    align: numeric.map((n) => (n ? "right" : "left")),
    size,
    zebra: true,
  });
  return save(w, title);
}

/** A rough width of the table in points at 9.5 pt, from character counts. */
function estimateWidth(rows: string[][]): number {
  const widths: number[] = [];
  for (const r of rows.slice(0, 500)) for (let i = 0; i < Math.min(r.length, MAX_TABLE_COLUMNS); i++) widths[i] = Math.max(widths[i] ?? 0, Math.min(r[i].length, 40));
  return widths.reduce((s, n) => s + n * 5 + 12, 0);
}
