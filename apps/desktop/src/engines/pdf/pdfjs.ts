/** Load PDF.js once, with its worker and offline assets. */
import { OLD_WEBVIEW } from "../../polyfills";

type PdfjsLib = typeof import("pdfjs-dist");
type PdfViewerLib = typeof import("pdfjs-dist/web/pdf_viewer.mjs");
export type Viewer = InstanceType<PdfViewerLib["PDFViewer"]>;
export type Bus = InstanceType<PdfViewerLib["EventBus"]>;

let lib: Promise<PdfjsLib> | null = null;
let viewer: Promise<PdfViewerLib> | null = null;

export const PDF_ASSETS = {
  cMapUrl: "/vendor/pdfjs/cmaps/",
  cMapPacked: true,
  standardFontDataUrl: "/vendor/pdfjs/standard_fonts/",
  wasmUrl: "/vendor/pdfjs/wasm/",
  iccUrl: "/vendor/pdfjs/iccs/",
  // The app's content security policy forbids eval; PDF.js has a non-eval path for fonts.
  isEvalSupported: false,
};

/** PDF.js's main build targets current browsers. Older system WebViews (Android phones that have
 *  not updated it) get the legacy build, which carries its own polyfills. */
export function needsLegacyPdfjs(): boolean {
  return OLD_WEBVIEW;
}

export function loadPdfjs(): Promise<PdfjsLib> {
  return (lib ??= (async () => {
    const legacy = needsLegacyPdfjs();
    const pdfjs = (legacy ? await import("pdfjs-dist/legacy/build/pdf.mjs") : await import("pdfjs-dist")) as PdfjsLib;
    const worker = legacy
      ? (await import("pdfjs-dist/legacy/build/pdf.worker.min.mjs?url")).default
      : (await import("pdfjs-dist/build/pdf.worker.min.mjs?url")).default;
    pdfjs.GlobalWorkerOptions.workerSrc = worker;
    (globalThis as unknown as { pdfjsLib: PdfjsLib }).pdfjsLib = pdfjs;
    const getDocument = pdfjs.getDocument;
    // Always pass the offline asset locations.
    // The shared worker once it is running (see sharedWorker); until then each document starts its own.
    const wrapped = ((src: Parameters<typeof getDocument>[0]) =>
      getDocument({ ...PDF_ASSETS, ...(ready && !ready.destroyed ? { worker: ready } : {}), ...(src as object) } as Parameters<typeof getDocument>[0])) as typeof getDocument;
    return { ...pdfjs, getDocument: wrapped } as PdfjsLib;
  })());
}

type SharedWorker = { promise: Promise<void>; destroyed?: boolean };
let worker: Promise<SharedWorker> | null = null;
let ready: SharedWorker | null = null;
/** One PDF.js worker for every PDF (starting a worker per document took a few hundred
 *  milliseconds on each open). It is handed to each document explicitly, so closing a document
 *  never stops it for the others. Started ahead of time by the warm-up, or by the first PDF. */
export function sharedWorker(): Promise<SharedWorker> {
  if (ready?.destroyed) {
    ready = null;
    worker = null;
  }
  return (worker ??= loadPdfjs().then(async (pdfjs) => {
    const w = new (pdfjs as unknown as { PDFWorker: new (o: { name: string }) => SharedWorker }).PDFWorker({ name: "pdf-shared" });
    await w.promise;
    ready = w;
    return w;
  }));
}

export function loadViewer(): Promise<PdfViewerLib> {
  return (viewer ??= (async () => {
    await loadPdfjs();
    await import("pdfjs-dist/web/pdf_viewer.css");
    if (needsLegacyPdfjs()) return (await import("pdfjs-dist/legacy/web/pdf_viewer.mjs")) as unknown as PdfViewerLib;
    return import("pdfjs-dist/web/pdf_viewer.mjs");
  })());
}
