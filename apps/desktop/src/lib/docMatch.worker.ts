/// <reference lib="webworker" />
// Matches a folder search's regular expression against a PDF's text away from the window: a
// pattern that backtracks without end only keeps this worker busy, and the caller stops it at a
// deadline (see app/folderSearch.ts).
import { matchUnits, pdfUnits } from "./docSearch";

interface MatchRequest {
  id: number;
  path: string;
  pages: string[][];
  source: string;
  flags: string;
  max: number;
}

self.onmessage = (e: MessageEvent<MatchRequest>) => {
  const { id, path, pages, source, flags, max } = e.data;
  try {
    const hits = matchUnits(path, pdfUnits(pages), new RegExp(source, flags), max);
    (self as unknown as Worker).postMessage({ id, hits });
  } catch (x) {
    (self as unknown as Worker).postMessage({ id, error: x instanceof Error ? x.message : String(x) });
  }
};
