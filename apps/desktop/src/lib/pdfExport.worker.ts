/// <reference lib="webworker" />
// Typesets PDFs away from the window: a long note takes a while to lay out, and the window stays
// responsive while it does (the caller stops this worker after a time limit).
import { runPdfJob, type PdfJob } from "./pdfJob";
import type { FontFile } from "./pdfWriter";

self.onmessage = async (e: MessageEvent<{ job: PdfJob; fallbacks: FontFile[] }>) => {
  try {
    const bytes = await runPdfJob(e.data.job, e.data.fallbacks);
    (self as unknown as Worker).postMessage({ bytes }, [bytes.buffer]);
  } catch (x) {
    (self as unknown as Worker).postMessage({ error: x instanceof Error ? x.message : String(x) });
  }
};
