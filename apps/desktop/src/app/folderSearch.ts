/** Folder search as the interface runs it: the platform's search (text files, and the text inside
 *  Word, Excel and PowerPoint files), then the folder's PDFs, read with PDF.js in its worker.
 *
 *  PDFs are read here rather than natively because PDF.js is already the app's PDF reader (fonts,
 *  encodings and damaged files are handled the same way as when a PDF is opened), it does the
 *  parsing off the window's thread, and a PDF's text is remembered (until the file changes) so
 *  each further letter typed searches it at once. A PDF can only ever be read as data here:
 *  nothing in it runs, and PDF.js is given the app's own offline fonts and maps.
 *
 *  A crafted PDF cannot take the window down: its text is taken a piece at a time and reading
 *  stops at MAX_CHARS, a PDF that takes longer than READ_DEADLINE_MS is given up (the PDF.js
 *  worker reading it is stopped) and not tried again while it is unchanged, and a regular
 *  expression is matched against PDF text in a worker of its own that is stopped at a deadline. */
import { platform, type SearchOptions } from "../platform";
import type { SearchHit } from "../platform/types";
import {
  collectPdfText, contentFingerprint, isPdfPath, matchUnits, pdfUnits, searchWithDocuments, PatternTooSlow, TextCache,
  MATCH_BUDGET_MS, MATCH_MAX_LINE, type FolderSearchUpdate,
} from "../lib/docSearch";

export type { FolderSearchUpdate };

/** PDFs larger than this are not searched. */
const MAX_PDF_BYTES = 64 * 1024 * 1024;
/** Pages and characters read from one PDF at most. */
const MAX_PAGES = 500;
const MAX_CHARS = 4_000_000;
/** How long reading one PDF may take. */
const READ_DEADLINE_MS = 20_000;
/** How often a remembered PDF's content is compared with the file (beyond its size and time). */
const RECHECK_MS = 60_000;

const cache = new TextCache<string[][]>(24_000_000);
const inflight = new Map<string, Promise<string[][] | null>>();
/** PDFs given up on (too slow to read), by path → "size\nmodified": not tried again unchanged. */
const skipped = new Map<string, string>();

type Pdfjs = Awaited<ReturnType<typeof import("../engines/pdf/pdfjs").loadPdfjs>>;
type PdfWorker = InstanceType<Pdfjs["PDFWorker"]>;
let worker: PdfWorker | null = null;
let idleTimer: ReturnType<typeof setTimeout> | undefined;
/** Reads using the current worker, each with what to do if the worker is stopped under it. */
const reading = new Set<() => void>();

/** One PDF.js worker serves every PDF a search reads, and is let go after a minute unused. */
function useWorker(pdfjs: Pdfjs): PdfWorker {
  clearTimeout(idleTimer);
  return (worker ??= new pdfjs.PDFWorker());
}
function releaseWorker() {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    if (inflight.size) return releaseWorker();
    worker?.destroy();
    worker = null;
  }, 60_000);
}
/** Stops the worker at once (a PDF is taking too long); reads that were using it end. */
function killWorker() {
  worker?.destroy();
  worker = null;
  for (const lost of [...reading]) lost();
  reading.clear();
}

type ReadResult = string[][] | "timeout" | "lost";

async function readPdf(bytes: Uint8Array): Promise<ReadResult> {
  const { loadPdfjs } = await import("../engines/pdf/pdfjs");
  const pdfjs = await loadPdfjs();
  const task = pdfjs.getDocument({ data: bytes, worker: useWorker(pdfjs), isEvalSupported: false, verbosity: 0 } as Parameters<Pdfjs["getDocument"]>[0]);
  let stop = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lost!: () => void;
  // A worker stopped mid-read may never answer: the read ends by this instead.
  const ended = new Promise<ReadResult>((resolve) => {
    lost = () => {
      stop = true;
      resolve("lost");
    };
    timer = setTimeout(() => {
      stop = true;
      reading.delete(lost);
      resolve("timeout");
      killWorker();
    }, READ_DEADLINE_MS);
  });
  reading.add(lost);
  const work = (async (): Promise<ReadResult> => {
    try {
      const doc = await task.promise;
      return await collectPdfText(doc as unknown as Parameters<typeof collectPdfText>[0], MAX_PAGES, MAX_CHARS, () => stop);
    } catch {
      // Damaged or password-protected: remembered as having no text, so it is not read again.
      return stop ? "lost" : [];
    }
  })();
  try {
    return await Promise.race([work, ended]);
  } finally {
    stop = true;
    clearTimeout(timer);
    reading.delete(lost);
    void task.destroy().catch(() => {});
    releaseWorker();
  }
}

/** Reads a PDF and remembers its text (or that it is too slow to read). */
async function readAndRemember(path: string, size: number, modified: number, bytes?: Uint8Array): Promise<string[][] | null> {
  bytes ??= await platform.readFile(path);
  if (bytes.length > MAX_PDF_BYTES) return null;
  const fp = contentFingerprint(bytes);
  const pages = await readPdf(bytes);
  if (pages === "lost") return null; // stopped because of another PDF: tried again next time
  if (pages === "timeout") {
    if (skipped.size > 5000) skipped.clear();
    skipped.set(path, `${size}\n${modified}`);
    return null;
  }
  cache.set(path, size, modified, pages, fp);
  return pages;
}

/** A PDF's lines page by page, from memory while the file is unchanged. One reading of a file
 *  serves every search that wants it meanwhile. */
async function pdfText(path: string): Promise<string[][] | null> {
  const meta = await platform.stat(path);
  if (!meta.exists || meta.size > MAX_PDF_BYTES) return null;
  if (skipped.get(path) === `${meta.size}\n${meta.modified}`) return null;
  const key = `${path}\n${meta.size}\n${meta.modified}`;
  let p = inflight.get(key);
  if (p) return p;
  const known = cache.get(path, meta.size, meta.modified);
  if (known && !cache.due(path, Date.now(), RECHECK_MS)) return known;
  p = (async () => {
    if (known) {
      // Same size and time: still compare the content now and then.
      const bytes = await platform.readFile(path);
      if (cache.check(path, contentFingerprint(bytes), Date.now())) return known;
      return readAndRemember(path, meta.size, meta.modified, bytes);
    }
    return readAndRemember(path, meta.size, meta.modified);
  })()
    .catch(() => null)
    .finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

/** Regular expressions are matched against PDF text in a worker of their own, stopped when one
 *  PDF takes longer than MATCH_BUDGET_MS (a pattern that backtracks without end). */
let matcher: Worker | null = null;
let matchSeq = 0;
const matching = new Map<number, { resolve: (h: SearchHit[]) => void; reject: (e: unknown) => void; timer: ReturnType<typeof setTimeout> }>();

function stopMatcher(reason: unknown) {
  matcher?.terminate();
  matcher = null;
  for (const [, m] of matching) {
    clearTimeout(m.timer);
    m.reject(reason);
  }
  matching.clear();
}

function matchPdf(path: string, pages: string[][], re: RegExp, max: number): Promise<SearchHit[]> {
  if (typeof Worker === "undefined") {
    return Promise.resolve(matchUnits(path, pdfUnits(pages), re, max, { deadline: Date.now() + MATCH_BUDGET_MS, maxLine: MATCH_MAX_LINE }));
  }
  if (!matcher) {
    matcher = new Worker(new URL("../lib/docMatch.worker.ts", import.meta.url), { type: "module" });
    matcher.onmessage = (e: MessageEvent<{ id: number; hits?: SearchHit[]; error?: string }>) => {
      const m = matching.get(e.data.id);
      if (!m) return;
      matching.delete(e.data.id);
      clearTimeout(m.timer);
      if (e.data.hits) m.resolve(e.data.hits);
      else m.reject(new Error(e.data.error ?? "Matching failed"));
    };
    matcher.onerror = () => stopMatcher(new Error("Matching failed"));
  }
  const id = ++matchSeq;
  return new Promise<SearchHit[]>((resolve, reject) => {
    const timer = setTimeout(() => stopMatcher(new PatternTooSlow()), MATCH_BUDGET_MS);
    matching.set(id, { resolve, reject, timer });
    matcher!.postMessage({ id, path, pages, source: re.source, flags: re.flags, max });
  });
}

/** The folder's PDFs, listed again at most every few seconds while someone types. */
let listed: { root: string; at: number; pdfs: Promise<string[]> } | null = null;
function listPdfs(root: string): Promise<string[]> {
  if (!listed || listed.root !== root || Date.now() - listed.at > 5000) {
    const pdfs = platform.findFiles(root, 20_000).then((files) => files.filter(isPdfPath));
    listed = { root, at: Date.now(), pdfs };
    pdfs.catch(() => {
      if (listed?.pdfs === pdfs) listed = null;
    });
  }
  return listed.pdfs;
}

let nextSearchId = 1;

/** Search inside every file of a folder, PDFs included. See searchWithDocuments. Cancelling also
 *  stops the native search where it is still running. */
export function searchFolder(
  root: string,
  query: string,
  opts: SearchOptions & { maxHits: number },
  onUpdate: (u: FolderSearchUpdate) => void,
): () => void {
  const searchId = nextSearchId++;
  let settled = false;
  return searchWithDocuments(
    {
      searchFolder: (r, q, o) =>
        platform.searchFolder(r, q, { ...o, searchId }).finally(() => {
          settled = true;
        }),
      listPdfs,
      pdfText,
      matchPdf,
      cancel: () => {
        if (!settled) void Promise.resolve(platform.cancelSearch?.(searchId)).catch(() => {});
      },
    },
    root,
    query,
    opts,
    onUpdate,
  );
}
