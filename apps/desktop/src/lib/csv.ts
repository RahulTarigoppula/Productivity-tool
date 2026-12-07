/** CSV/TSV model that preserves the original file exactly.
 *  Every row keeps its original text; only rows that were edited are re-serialised.
 *
 *  Memory: an unedited row is only a position in the file's text (a small object of five numbers
 *  and references); its values are read from that text when they are asked for. A 200,000-row table
 *  so costs a few megabytes on top of its text, instead of an array of strings and flags per row.
 *  Only edited and new rows hold their values as strings. */
import { parseAmount } from "./numfmt";
import { decodeTextRaw, encodeText, type TextFormat } from "./textcodec";

export interface CsvRow {
  /** The row's values. For an unedited row they are read from the file's text on every access
   *  (a new array each time), so read them once per row in loops over columns. */
  readonly cells: string[];
  /** Whether each field was quoted in the source (re-used when the row is re-serialised). */
  readonly quoted: boolean[];
  /** Original text of the row including its line terminator; null once edited. */
  readonly raw: string | null;
  /** Line terminator after this row: "\r\n", "\n", "\r" or "" for a final row with none. */
  readonly term: string;
  /** Number of values in the row (known without reading them). */
  readonly count: number;
  /** One value ("" past the row's end), without reading the others where possible. */
  cell(c: number): string;
}

export interface CsvDoc {
  rows: CsvRow[];
  delimiter: string;
  eol: string;
  /** Whether the file ended with a line break (kept on save whatever row ends up last). */
  finalNewline: boolean;
  format: TextFormat;
}

/** The text of one file, shared by all of its unedited rows. */
interface CsvSource {
  readonly text: string;
  readonly delimiter: string;
}

const QUOTE = 34, CR = 13, LF = 10;

/** An unedited row: where it sits in the source text. */
class SourceRow implements CsvRow {
  constructor(
    readonly src: CsvSource,
    /** Start of the row and end of its values (before the line terminator) in the source text. */
    readonly start: number,
    readonly end: number,
    readonly term: string,
    readonly count: number,
  ) {}
  get cells(): string[] {
    return readFields(this.src, this.start, this.end, null);
  }
  get quoted(): boolean[] {
    const q: boolean[] = [];
    readFields(this.src, this.start, this.end, q);
    return q;
  }
  get raw(): string {
    return this.src.text.slice(this.start, this.end + this.term.length);
  }
  cell(c: number): string {
    if (c < 0 || c >= this.count) return "";
    const { text, delimiter } = this.src;
    // A row without quotes: the value lies between two delimiters.
    if (!hasQuote(text, this.start, this.end)) {
      let a = this.start;
      for (let k = 0; k < c; k++) a = text.indexOf(delimiter, a) + 1;
      const b = c === this.count - 1 ? this.end : text.indexOf(delimiter, a);
      return text.slice(a, b);
    }
    return this.cells[c] ?? "";
  }
}

/** An edited or new row: its values as strings. */
class EditedRow implements CsvRow {
  constructor(
    readonly cells: string[],
    /** Quoted flags of fields that were quoted in the source; null when none was. */
    readonly flags: boolean[] | null,
    readonly term: string,
  ) {}
  get quoted(): boolean[] {
    return this.flags ? this.cells.map((_, i) => !!this.flags![i]) : this.cells.map(() => false);
  }
  get raw(): null {
    return null;
  }
  get count(): number {
    return this.cells.length;
  }
  cell(c: number): string {
    return this.cells[c] ?? "";
  }
}

function hasQuote(text: string, start: number, end: number): boolean {
  for (let k = start; k < end; k++) if (text.charCodeAt(k) === QUOTE) return true;
  return false;
}

/** The values of the row text in [start, end) (which holds no line break outside quotes), and,
 *  when `quoted` is given, whether each was quoted. Same rules as the row scan in parseCsv. */
function readFields(src: CsvSource, start: number, end: number, quoted: boolean[] | null): string[] {
  const { text, delimiter } = src;
  if (!hasQuote(text, start, end)) {
    const cells = start === end ? [""] : text.slice(start, end).split(delimiter);
    if (quoted) for (let k = 0; k < cells.length; k++) quoted.push(false);
    return cells;
  }
  const D = delimiter.charCodeAt(0);
  const fieldEnd = (k: number) => {
    while (k < end) {
      const c = text.charCodeAt(k);
      if (c === D || c === LF || c === CR) break;
      k++;
    }
    return k;
  };
  const cells: string[] = [];
  let i = start;
  for (;;) {
    let value: string, wasQuoted = false;
    if (i < end && text.charCodeAt(i) === QUOTE) {
      // A quoted field: "" inside stands for one quote; it may hold delimiters and line breaks.
      wasQuoted = true;
      let parts = "", j = i + 1;
      for (;;) {
        const q = text.indexOf('"', j);
        if (q < 0 || q >= end) {
          parts += text.slice(j, end);
          j = end;
          break;
        }
        if (q + 1 < end && text.charCodeAt(q + 1) === QUOTE) {
          parts += text.slice(j, q + 1);
          j = q + 2;
          continue;
        }
        parts += text.slice(j, q);
        j = q + 1;
        break;
      }
      // Anything between the closing quote and the next delimiter stays part of the value.
      const k = fieldEnd(j);
      value = parts + text.slice(j, k);
      i = k;
    } else {
      const k = fieldEnd(i);
      value = text.slice(i, k);
      i = k;
    }
    cells.push(value);
    quoted?.push(wasQuoted);
    if (i >= end) return cells;
    i++; // the delimiter
  }
}

const CANDIDATES = [",", ";", "\t", "|"];

export function detectDelimiter(text: string, hint?: string): string {
  if (hint === "tsv" || hint === "tab") return "\t";
  const lines: string[] = [];
  let cur = "", inQ = false;
  for (let i = 0; i < text.length && lines.length < 30; i++) {
    const c = text[i];
    if (c === '"') inQ = !inQ;
    if (!inQ && (c === "\n" || c === "\r")) {
      if (cur) lines.push(cur);
      cur = "";
      continue;
    }
    if (!inQ) cur += c;
  }
  if (cur && lines.length < 30) lines.push(cur);
  let best = ",", bestScore = -1;
  for (const d of CANDIDATES) {
    const counts = lines.map((l) => l.split(d).length - 1);
    if (!counts.length || counts[0] === 0) continue;
    const consistent = counts.filter((n) => n === counts[0]).length / counts.length;
    const score = consistent * 100 + Math.min(counts[0], 50);
    if (score > bestScore) {
      bestScore = score;
      best = d;
    }
  }
  return best;
}

/** Splits CSV text into rows. Only the row boundaries and value counts are found here: rows
 *  without quotes are measured with indexOf (no per-character loop, no strings made), rows with
 *  quotes field by field. Values are read later, from the text, when a row is shown or used. */
export function parseCsv(text: string, delimiter: string): CsvRow[] {
  const src: CsvSource = { text, delimiter };
  const rows: CsvRow[] = [];
  const n = text.length;
  const D = delimiter.charCodeAt(0);
  /** Index of the next delimiter or line break at or after k. */
  const fieldEnd = (k: number) => {
    while (k < n) {
      const c = text.charCodeAt(k);
      if (c === D || c === LF || c === CR) break;
      k++;
    }
    return k;
  };
  // The next quote, carriage return, line feed and delimiter at or after the current position
  // (n when there is none), each looked up again only once passed, so the scan stays linear.
  const next = (ch: string, from: number) => {
    const k = text.indexOf(ch, from);
    return k < 0 ? n : k;
  };
  let nQ = next('"', 0), nCR = next("\r", 0), nLF = next("\n", 0), nD = next(delimiter, 0);
  // Text that ends exactly after a line break has no further row.
  let start = 0;
  while (start < n) {
    if (nQ < start) nQ = next('"', start);
    if (nCR < start) nCR = next("\r", start);
    if (nLF < start) nLF = next("\n", start);
    let end = nCR < nLF ? nCR : nLF;
    let count = 1;
    if (nQ >= end) {
      // No quote before the line break: the values are whatever lies between delimiters.
      if (nD < start) nD = next(delimiter, start);
      while (nD < end) {
        count++;
        nD = next(delimiter, nD + 1);
      }
    } else {
      // A quote: walk the row field by field, as the values will be read.
      let i = start;
      count = 0;
      for (;;) {
        if (i < n && text.charCodeAt(i) === QUOTE) {
          let j = i + 1;
          for (;;) {
            const q = text.indexOf('"', j);
            if (q < 0) {
              j = n;
              break;
            }
            if (text.charCodeAt(q + 1) === QUOTE) {
              j = q + 2;
              continue;
            }
            j = q + 1;
            break;
          }
          i = fieldEnd(j);
        } else i = fieldEnd(i);
        count++;
        if (i >= n || text.charCodeAt(i) !== D) break;
        i++;
      }
      end = i;
    }
    let term = "";
    if (end < n) term = text.charCodeAt(end) === CR ? (text.charCodeAt(end + 1) === LF ? "\r\n" : "\r") : "\n";
    rows.push(new SourceRow(src, start, end, term, count));
    start = end + term.length;
    if (!term) break;
  }
  return rows;
}

/** A row that reads back as nothing at all (an empty file shown as one empty row). */
export function blankRow(): CsvRow {
  return new SourceRow({ text: "", delimiter: "," }, 0, 0, "", 1);
}

function needsQuotes(v: string, delimiter: string): boolean {
  return v.includes(delimiter) || v.includes('"') || v.includes("\n") || v.includes("\r");
}

export function serializeRow(row: CsvRow, delimiter: string): string {
  const quoted = row instanceof EditedRow ? row.flags : row.quoted;
  return row.cells
    .map((v, i) => (quoted?.[i] || needsQuotes(v, delimiter) ? `"${v.replace(/"/g, '""')}"` : v))
    .join(delimiter);
}

export function serializeCsv(doc: CsvDoc): string {
  const rows = doc.rows;
  const last = rows.length - 1;
  const out: string[] = [];
  // Unedited rows that follow each other in the same source text are copied as one piece.
  let run: CsvSource | null = null, runStart = 0, runEnd = 0;
  const flush = () => {
    if (run) out.push(run.text.slice(runStart, runEnd));
    run = null;
  };
  for (let i = 0; i <= last; i++) {
    const r = rows[i];
    // Every row except the last needs a terminator (rows can move, for example after sorting);
    // the last row ends the way the file originally ended.
    const term = i < last ? r.term || doc.eol : doc.finalNewline ? r.term || doc.eol : "";
    // A row that had no line break of its own (the last one, or one whose open quote ran to the
    // end of the file) is written afresh once it is no longer last, so it cannot swallow the next row.
    if (r instanceof SourceRow && (r.term !== "" || i === last)) {
      if (term === r.term) {
        // Exactly the original text, line break included.
        if (run === r.src && runEnd === r.start) runEnd = r.end + term.length;
        else {
          flush();
          run = r.src;
          runStart = r.start;
          runEnd = r.end + term.length;
        }
        continue;
      }
      flush();
      out.push(r.src.text.slice(r.start, r.end) + term);
      continue;
    }
    flush();
    out.push(serializeRow(r, doc.delimiter) + term);
  }
  flush();
  return out.join("");
}

export function loadCsv(bytes: Uint8Array, extension = ""): CsvDoc {
  const { raw, format } = decodeTextRaw(bytes);
  const delimiter = detectDelimiter(raw, extension);
  const rows = parseCsv(raw, delimiter);
  const finalNewline = rows.length > 0 && rows[rows.length - 1].term !== "";
  return { rows, delimiter, eol: format.eol, finalNewline, format };
}

export function saveCsv(doc: CsvDoc): Uint8Array {
  // Line endings are already inside the row text, so encode without converting them.
  return encodeText(serializeCsv(doc), { ...doc.format, eol: "\n" });
}

/** The line breaks of CSV text, by role: the one that ends rows and the one inside quoted values
 *  (Excel writes CRLF between rows and LF inside a cell). `mixed` when either role uses more than
 *  one style. Lets CSV shown as plain text (in Compare) be saved with its breaks as they were. */
export interface CsvBreaks {
  delimiter: string;
  row: string;
  cell: string;
  mixed: boolean;
}

export function csvBreaks(raw: string, extension = ""): CsvBreaks {
  const delimiter = detectDelimiter(raw, extension);
  const rowCount = new Map<string, number>(), cellCount = new Map<string, number>();
  const add = (m: Map<string, number>, k: string) => m.set(k, (m.get(k) ?? 0) + 1);
  for (const r of parseCsv(raw, delimiter) as SourceRow[]) {
    if (r.term) add(rowCount, r.term);
    for (let k = r.start; k < r.end; k++) {
      const c = raw.charCodeAt(k);
      if (c === CR) {
        const crlf = raw.charCodeAt(k + 1) === LF;
        add(cellCount, crlf ? "\r\n" : "\r");
        if (crlf) k++;
      } else if (c === LF) add(cellCount, "\n");
    }
  }
  const most = (m: Map<string, number>) => [...m].sort((a, b) => b[1] - a[1])[0]?.[0];
  const row = most(rowCount) ?? most(cellCount) ?? "\n";
  return { delimiter, row, cell: most(cellCount) ?? row, mixed: rowCount.size > 1 || cellCount.size > 1 };
}

/** Text with \n line breaks (as an editor holds it) with each break turned back into the style of
 *  its role: `b.row` between rows, `b.cell` inside quoted values. */
export function withCsvBreaks(text: string, b: CsvBreaks): string {
  if (b.row === "\n" && b.cell === "\n") return text;
  const out: string[] = [];
  for (const r of parseCsv(text, b.delimiter) as SourceRow[]) {
    const body = text.slice(r.start, r.end);
    out.push(b.cell === "\n" ? body : body.replace(/\n/g, b.cell), r.term ? b.row : "");
  }
  return out.join("");
}

export function columnCount(doc: CsvDoc): number {
  let m = 0;
  const rows = doc.rows;
  for (let i = 0; i < rows.length; i++) {
    const k = rows[i].count;
    if (k > m) m = k;
  }
  return m;
}

/** A row's values and quoted flags (null when none is quoted), as copies that can be changed. */
function editable(row: CsvRow): { cells: string[]; flags: boolean[] | null } {
  if (row instanceof EditedRow) return { cells: row.cells.slice(), flags: row.flags?.slice() ?? null };
  const flags: boolean[] = [];
  const cells = row instanceof SourceRow ? readFields(row.src, row.start, row.end, flags) : row.cells.slice();
  if (!(row instanceof SourceRow)) flags.push(...row.quoted);
  return { cells, flags: flags.includes(true) ? flags : null };
}

/** A row with the given values (and quoted flags, if any field must keep its quotes). */
export function makeRow(cells: string[], term: string, quoted: boolean[] | null = null): CsvRow {
  return new EditedRow(cells, quoted && quoted.includes(true) ? quoted : null, term);
}

export function setCell(row: CsvRow, col: number, value: string): CsvRow {
  const { cells, flags } = editable(row);
  while (cells.length <= col) cells.push("");
  cells[col] = value;
  return new EditedRow(cells, flags, row.term);
}

export function emptyRow(cols: number, term: string): CsvRow {
  return new EditedRow(Array(cols).fill(""), null, term);
}

export function insertColumn(rows: CsvRow[], at: number): CsvRow[] {
  return rows.map((r) => {
    const { cells, flags } = editable(r);
    cells.splice(at, 0, "");
    // Flags past the end read as false, so a short list needs no padding.
    flags?.splice(at, 0, false);
    return new EditedRow(cells, flags, r.term);
  });
}

export function deleteColumn(rows: CsvRow[], at: number): CsvRow[] {
  return rows.map((r) => {
    if (at >= r.count) return r;
    const { cells, flags } = editable(r);
    cells.splice(at, 1);
    flags?.splice(at, 1);
    return new EditedRow(cells, flags && flags.includes(true) ? flags : null, r.term);
  });
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/** compareCells with both values' amounts already worked out (parseAmount, null when not one). */
export function compareParsed(a: string, na: number | null, b: string, nb: number | null): number {
  if (na !== null && nb !== null) return na - nb;
  if ((na !== null) !== (nb !== null)) return na !== null ? -1 : 1;
  return collator.compare(a, b);
}

/** Compare two cell values the way people expect: numbers and amounts ($1,200.50) numerically,
 *  otherwise naturally. */
export function compareCells(a: string, b: string, decimalComma = false): number {
  return compareParsed(a, parseAmount(a, decimalComma), b, parseAmount(b, decimalComma));
}

export function toTable(doc: CsvDoc): string[][] {
  return doc.rows.map((r) => r.cells);
}

/** Whether the first row looks like column names: it has some text and no cell is a number.
 *  The grid and the Excel export use the same guess, so a table shows and exports alike. */
export function looksLikeHeader(rows: string[][]): boolean {
  const first = rows[0];
  return rows.length > 1 && !!first && first.some((c) => c.trim() !== "") && first.every((c) => c.trim() === "" || isNaN(Number(c)));
}
