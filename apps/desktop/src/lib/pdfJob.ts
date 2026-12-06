/** One PDF to write, as the exporters hand it to the PDF worker (or run it directly in tests). */
import { markdownToPdf, plainTextToPdf, tableToPdf, type FontFile } from "./pdfWriter";
import { loadBundledFonts } from "./pdfFonts";

export type PdfJob =
  | { kind: "md"; text: string; title: string }
  | { kind: "txt"; text: string; title: string }
  | { kind: "table"; rows: string[][]; header: boolean; title: string };

export async function runPdfJob(job: PdfJob, fallbacks: FontFile[] = []): Promise<Uint8Array> {
  const fonts = { ...(await loadBundledFonts()), fallbacks };
  switch (job.kind) {
    case "md":
      return markdownToPdf(job.text, job.title, fonts);
    case "txt":
      return plainTextToPdf(job.text, job.title, fonts);
    case "table":
      return tableToPdf(job.rows, job.header, job.title, fonts);
  }
}
