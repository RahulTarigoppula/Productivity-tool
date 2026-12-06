/** Folder search inside documents: matching pieces of document text (PDF lines, Office
 *  paragraphs, cells and slides) the way text files are matched, and remembering PDF text so
 *  typing more letters does not read every PDF again. Pure helpers; the PDF reading itself is in
 *  app/folderSearch.ts. */
import type { SearchHit, SearchOptions } from "../platform/types";
import { extname } from "./paths";

/** The query as a regular expression, with the same meaning as the native search (plain text
 *  unless `regex`, case-insensitive unless `caseSensitive`, `wholeWord` on word boundaries).
 *  Null when a regular expression is not valid here. */
export function buildMatcher(query: string, o: Pick<SearchOptions, "caseSensitive" | "regex" | "wholeWord">): RegExp | null {
  if (!query) return null;
  let src = o.regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (o.wholeWord) src = `\\b(?:${src})\\b`;
  try {
    return new RegExp(src, o.caseSensitive ? "" : "i");
  } catch {
    return null;
  }
}

/** Characters (code points) in `s`, without splitting it into an array. */
function charCount(s: string): number {
  let n = s.length;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      const d = s.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) {
        n--;
        i++;
      }
    }
  }
  return n;
}

/** Up to 240 characters of `text` around a match at `start`: a match deep inside a long paragraph
 *  is shown with some text before it instead of being cut off. Only the text near the match is
 *  split into characters, however long the line is. */
export function snippet(text: string, start: number): string {
  // A character is one or two UTF-16 units, so 2n units always hold n characters.
  const before = start <= 160 ? charCount(text.slice(0, start)) : 81;
  if (before <= 80) return Array.from(text.slice(0, 482)).slice(0, 240).join("");
  const head = Array.from(text.slice(Math.max(0, start - 120), start)).slice(-60);
  const tail = Array.from(text.slice(start, start + 360)).slice(0, 239 - head.length);
  return "…" + head.join("") + tail.join("");
}

/** A piece of document text and where it is. */
export interface DocUnit {
  /** The number stored as the hit's line (paragraph, row, slide or page number). */
  line: number;
  /** Where it is, as shown: "Page 3", "Paragraph 2", "Budget!B4", "Slide 1". */
  loc: string;
  text: string;
  /** For PDFs, the page to open at. */
  page?: number;
}

/** A search pattern that takes too long on the text it is matched against (a regular expression
 *  that backtracks without end, such as `(\w+\s?)+$`). */
export class PatternTooSlow extends Error {
  constructor() {
    super("This pattern takes too long to match inside PDFs, so PDFs were left out. Try a simpler pattern.");
    this.name = "PatternTooSlow";
  }
}

export interface MatchLimits {
  /** Stop with PatternTooSlow once this time (Date.now()) has passed, checked between units. */
  deadline?: number;
  /** Match at most this many characters of each unit. */
  maxLine?: number;
}

/** The hits among `units`: one per unit that matches, at most `max`. */
export function matchUnits(path: string, units: Iterable<DocUnit>, re: RegExp, max: number, limits: MatchLimits = {}): SearchHit[] {
  const out: SearchHit[] = [];
  if (max <= 0) return out;
  const { deadline, maxLine } = limits;
  for (const u of units) {
    if (deadline !== undefined && Date.now() > deadline) throw new PatternTooSlow();
    const text = maxLine !== undefined && u.text.length > maxLine ? u.text.slice(0, maxLine) : u.text;
    const m = re.exec(text);
    if (!m) continue;
    const hit: SearchHit = { path, line: u.line, col: charCount(u.text.slice(0, m.index)) + 1, text: snippet(u.text, m.index), loc: u.loc };
    if (u.page) hit.page = u.page;
    out.push(hit);
    if (out.length >= max) break;
  }
  return out;
}

/** A PDF's text, page by page (each page a list of lines), as units to match. */
export function* pdfUnits(pages: string[][]): Generator<DocUnit> {
  for (let i = 0; i < pages.length; i++) for (const text of pages[i]) yield { line: i + 1, loc: `Page ${i + 1}`, text, page: i + 1 };
}

/** Lines of PDF text, page by page, from PDF.js text pieces as they arrive, never more than
 *  `max` characters in all: pieces are joined until one ends a line, and the piece that reaches
 *  the limit is cut there. */
export class LineCollector {
  readonly pages: string[][] = [];
  private lines: string[] = [];
  private cur = "";
  private left: number;
  constructor(max = Infinity) {
    this.left = max;
  }
  /** Whether the limit is reached (nothing more is taken). */
  get full(): boolean {
    return this.left <= 0;
  }
  /** Takes pieces of the current page; false once the limit is reached. */
  add(items: readonly unknown[]): boolean {
    for (const raw of items) {
      if (this.left <= 0) return false;
      const it = raw as { str?: unknown; hasEOL?: unknown };
      if (typeof it.str === "string" && it.str) {
        const take = it.str.length > this.left ? it.str.slice(0, this.left) : it.str;
        this.cur += take;
        this.left -= take.length;
      }
      if (it.hasEOL) this.endLine();
    }
    return this.left > 0;
  }
  private endLine() {
    const t = this.cur.trim();
    if (t) this.lines.push(t);
    this.cur = "";
  }
  endPage(): void {
    this.endLine();
    this.pages.push(this.lines);
    this.lines = [];
  }
}

/** One page's lines from PDF.js text content: pieces joined until one ends a line. */
export function pageLines(items: readonly unknown[]): string[] {
  const c = new LineCollector();
  c.add(items);
  c.endPage();
  return c.pages[0];
}

/** What collectPdfText needs of a PDF.js document. */
export interface PdfDocLike {
  numPages: number;
  getPage(n: number): Promise<{ streamTextContent(o?: object): ReadableStream<{ items: readonly unknown[] }>; cleanup(): unknown }>;
}

/** A PDF's lines page by page, read with PDF.js a piece at a time: reading stops (and PDF.js is
 *  told to stop) as soon as `maxChars` characters are taken or `stopped()` says so, so a page
 *  whose text would fill the memory is never read whole. */
export async function collectPdfText(doc: PdfDocLike, maxPages: number, maxChars: number, stopped: () => boolean = () => false): Promise<string[][]> {
  const c = new LineCollector(maxChars);
  for (let n = 1; n <= Math.min(doc.numPages, maxPages) && !c.full && !stopped(); n++) {
    const page = await doc.getPage(n);
    const reader = page.streamTextContent({ includeMarkedContent: false }).getReader();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (!c.add(value.items) || stopped()) {
          // PDF.js stops making text for the page; its answer is not waited for.
          void reader.cancel(new Error("Enough text was read.")).catch(() => {});
          break;
        }
      }
    } finally {
      reader.releaseLock();
      page.cleanup();
    }
    c.endPage();
  }
  return c.pages;
}

/** A cheap check that a file's content is the one remembered (the start and end of the file and
 *  its length), for files whose size and time stayed the same. */
export function contentFingerprint(bytes: Uint8Array): string {
  const span = 64 * 1024;
  let h = 0x811c9dc5;
  const mix = (from: number, to: number) => {
    for (let i = from; i < to; i++) h = Math.imul(h ^ bytes[i], 0x01000193);
  };
  mix(0, Math.min(span, bytes.length));
  mix(Math.max(span, bytes.length - span), bytes.length);
  return `${bytes.length}:${(h >>> 0).toString(16)}`;
}

/** Where opening a hit should go: the page of a PDF, the line of a text file, nowhere in
 *  particular for an Office file (it opens at the start). */
export function hitTarget(h: SearchHit): string | undefined {
  if (h.page) return String(h.page);
  return h.loc ? undefined : String(h.line);
}

/** What a hit's position reads as in the results ("12" for a line, "Page 3", "Budget!B4"). */
export function hitPlace(h: SearchHit): string {
  return h.loc ?? String(h.line);
}

export const isPdfPath = (p: string) => extname(p).toLowerCase() === "pdf";

/** Remembered document text, newest last, within a budget of characters. An entry is used only
 *  while the file's size and time match; its content fingerprint (contentFingerprint) can be
 *  checked now and then to catch a file replaced with the same size and time. */
export class TextCache<T extends string[][]> {
  private entries = new Map<string, { size: number; modified: number; value: T; chars: number; fp: string; checked: number }>();
  private total = 0;
  constructor(
    private readonly budget: number,
    private readonly maxEntries = 2000,
  ) {}

  get(path: string, size: number, modified: number): T | undefined {
    const e = this.entries.get(path);
    if (!e) return undefined;
    if (e.size !== size || e.modified !== modified) {
      this.delete(path);
      return undefined;
    }
    // Most recently used goes last.
    this.entries.delete(path);
    this.entries.set(path, e);
    return e.value;
  }

  /** Whether the entry's content was last checked more than `every` ms before `now`. */
  due(path: string, now: number, every: number): boolean {
    const e = this.entries.get(path);
    return !!e && now - e.checked > every;
  }

  /** Compares the file's content now with the entry's: the entry is kept (and counts as checked)
   *  when they match, and dropped when not. */
  check(path: string, fp: string, now: number): boolean {
    const e = this.entries.get(path);
    if (!e) return false;
    if (e.fp !== fp) {
      this.delete(path);
      return false;
    }
    e.checked = now;
    return true;
  }

  set(path: string, size: number, modified: number, value: T, fp = "", now = Date.now()): void {
    this.delete(path);
    let chars = 0;
    for (const page of value) for (const line of page) chars += line.length;
    if (chars > this.budget) return;
    this.entries.set(path, { size, modified, value, chars, fp, checked: now });
    this.total += chars;
    for (const [k] of this.entries) {
      if (this.total <= this.budget && this.entries.size <= this.maxEntries) break;
      this.delete(k);
    }
  }

  delete(path: string): void {
    const e = this.entries.get(path);
    if (!e) return;
    this.total -= e.chars;
    this.entries.delete(path);
  }

  get size(): number {
    return this.entries.size;
  }

  get chars(): number {
    return this.total;
  }
}

/** What a folder search needs from the platform (injected so the merging can be tested). */
export interface FolderSearchDeps {
  /** The native search: text files, and Office files where the platform reads them. */
  searchFolder(root: string, query: string, opts: SearchOptions): Promise<SearchHit[]>;
  /** The PDFs under `root`, in the order to search them. */
  listPdfs(root: string): Promise<string[]>;
  /** A PDF's lines page by page, or null when it is not searched (too large, unreadable). */
  pdfText(path: string): Promise<string[][] | null>;
  /** Matches a user's regular expression against a PDF's text where a pattern that never ends
   *  cannot freeze the window (a worker stopped at a deadline); rejects with PatternTooSlow.
   *  Without it, regular expressions are matched here within a time budget. */
  matchPdf?(path: string, pages: string[][], re: RegExp, max: number): Promise<SearchHit[]>;
  /** Called when the search is cancelled, to stop the native search too. */
  cancel?(): void;
}

/** How long matching a regular expression against one PDF may take. */
export const MATCH_BUDGET_MS = 3000;
/** Without a worker, characters of each line a regular expression is matched against. */
export const MATCH_MAX_LINE = 1000;

export interface FolderSearchUpdate {
  hits: SearchHit[];
  /** False while PDFs are still being read (more hits may follow). */
  done: boolean;
  error?: string;
}

/** How many PDFs one search reads at most (the rest are left out; cached ones are quick). */
export const MAX_PDFS = 300;

/** Search a folder: the native search's hits first, then hits inside the folder's PDFs as each
 *  PDF is read, never more than `opts.maxHits` in all. PDFs are read while the native search
 *  runs, but their hits are shown only after its hits, so the list does not reorder. `onUpdate`
 *  gets the whole list each time. Returns a function that cancels the search: no update follows
 *  it and no further PDF is started. */
export function searchWithDocuments(
  deps: FolderSearchDeps,
  root: string,
  query: string,
  opts: SearchOptions & { maxHits: number },
  onUpdate: (u: FolderSearchUpdate) => void,
): () => void {
  const max = opts.maxHits;
  const re = buildMatcher(query, opts);
  let cancelled = false;
  let stopPdfs = !re;
  let native = null as SearchHit[] | null;
  const pdfHits: SearchHit[] = [];
  let pdfsDone = !re;
  let slow: string | null = null;
  let slowLater: string | null = null;
  const lastHits = () => {
    const nat = native ?? [];
    const room = Math.max(0, max - nat.length);
    return room > 0 && pdfHits.length ? nat.concat(pdfHits.slice(0, room)) : nat;
  };
  const emit = () => {
    if (cancelled || native === null) return;
    const hits = lastHits();
    onUpdate({ hits, done: pdfsDone || hits.length >= max });
  };
  deps.searchFolder(root, query, opts).then(
    (h) => {
      native = h.slice(0, max);
      if (native.length >= max) stopPdfs = pdfsDone = true;
      emit();
      if (slowLater && !cancelled) onUpdate({ hits: lastHits(), done: true, error: slowLater });
    },
    (e: unknown) => {
      stopPdfs = true;
      if (!cancelled) onUpdate({ hits: [], done: true, error: e instanceof Error ? e.message : String(e) });
    },
  );
  if (re) {
    void (async () => {
      try {
        const pdfs = await deps.listPdfs(root);
        for (const path of pdfs.slice(0, MAX_PDFS)) {
          if (cancelled || stopPdfs || pdfHits.length + (native?.length ?? 0) >= max) break;
          const pages = await deps.pdfText(path).catch(() => null);
          if (cancelled || stopPdfs) break;
          if (!pages) continue;
          const room = max - pdfHits.length;
          const found = !opts.regex
            ? matchUnits(path, pdfUnits(pages), re, room) // plain words: matched in one pass, never slow
            : deps.matchPdf
              ? await deps.matchPdf(path, pages, re, room)
              : matchUnits(path, pdfUnits(pages), re, room, { deadline: Date.now() + MATCH_BUDGET_MS, maxLine: MATCH_MAX_LINE });
          if (cancelled || stopPdfs) break;
          if (found.length) {
            pdfHits.push(...found);
            emit();
          }
        }
      } catch (e) {
        if (e instanceof PatternTooSlow) slow = e.message;
        /* otherwise the folder could not be listed: text and Office hits still stand */
      }
      pdfsDone = true;
      emit();
      // The hits stand; the note says PDFs were left out.
      if (slow && !cancelled && native !== null) onUpdate({ hits: lastHits(), done: true, error: slow });
      else if (slow) slowLater = slow;
    })();
  }
  return () => {
    cancelled = true;
    deps.cancel?.();
  };
}
