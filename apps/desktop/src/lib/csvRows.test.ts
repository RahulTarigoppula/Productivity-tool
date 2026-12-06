import { describe, it, expect } from "vitest";
import { loadCsv, saveCsv, serializeCsv, parseCsv, setCell, emptyRow, insertColumn, deleteColumn, columnCount, blankRow, makeRow, type CsvDoc, type CsvRow } from "./csv";
import { bytesEqual } from "./textcodec";

const utf8 = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);

/** The earlier model: every row as plain values, quoted flags and original text. Edits below are
 *  applied to it the way the earlier functions did, and its output is what the compact rows must
 *  write, byte for byte. */
interface Plain { cells: string[]; quoted: boolean[]; raw: string | null; term: string }
const toPlain = (r: CsvRow): Plain => ({ cells: r.cells, quoted: r.quoted, raw: r.raw, term: r.term });
const plainSet = (r: Plain, col: number, v: string): Plain => {
  const cells = r.cells.slice(), quoted = r.quoted.slice();
  while (cells.length <= col) { cells.push(""); quoted.push(false); }
  cells[col] = v;
  return { cells, quoted, raw: null, term: r.term };
};
const plainInsertCol = (rows: Plain[], at: number) => rows.map((r) => {
  const cells = r.cells.slice(), quoted = r.quoted.slice();
  cells.splice(at, 0, "");
  quoted.splice(at, 0, false);
  return { cells, quoted, raw: null, term: r.term };
});
const plainDeleteCol = (rows: Plain[], at: number) => rows.map((r) => {
  if (at >= r.cells.length) return r;
  const cells = r.cells.slice(), quoted = r.quoted.slice();
  cells.splice(at, 1);
  quoted.splice(at, 1);
  return { cells, quoted, raw: null, term: r.term };
});
function plainSerialize(rows: Plain[], doc: CsvDoc): string {
  const needs = (v: string) => v.includes(doc.delimiter) || v.includes('"') || v.includes("\n") || v.includes("\r");
  const last = rows.length - 1;
  return rows.map((r, i) => {
    const term = i < last ? r.term || doc.eol : doc.finalNewline ? r.term || doc.eol : "";
    const reuse = r.raw !== null && (r.term !== "" || i === last);
    const body = reuse ? r.raw!.slice(0, r.raw!.length - r.term.length) : r.cells.map((v, k) => (r.quoted[k] || needs(v) ? `"${v.replace(/"/g, '""')}"` : v)).join(doc.delimiter);
    return body + term;
  }).join("");
}

describe("compact rows write the same bytes as the earlier model", () => {
  it("on random files with random edits, moves, inserts and deletions", () => {
    let seed = 11;
    const rand = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
    const pick = <T,>(xs: T[]) => xs[Math.floor(rand() * xs.length)];
    const alphabet = ['"', ",", ",", "\n", "\r\n", "\r", "a", "b", "1", " ", "é", "x,y"];
    for (let round = 0; round < 600; round++) {
      let t = "";
      const len = Math.floor(rand() * 60);
      for (let k = 0; k < len; k++) t += pick(alphabet);
      const doc = loadCsv(utf8(t));
      let plain = doc.rows.map(toPlain);
      for (let step = 0; step < 6 && doc.rows.length; step++) {
        const op = Math.floor(rand() * 6);
        const i = Math.floor(rand() * doc.rows.length);
        const col = Math.floor(rand() * 4);
        if (op === 0 || op === 1) {
          const v = pick(["", "new", 'say "hi"', "a,b", "two\nlines", "é"]);
          doc.rows[i] = setCell(doc.rows[i], col, v);
          plain[i] = plainSet(plain[i], col, v);
        } else if (op === 2) {
          // Move a row (as sorting does).
          const j = Math.floor(rand() * doc.rows.length);
          [doc.rows[i], doc.rows[j]] = [doc.rows[j], doc.rows[i]];
          [plain[i], plain[j]] = [plain[j], plain[i]];
        } else if (op === 3) {
          doc.rows.splice(i, 0, emptyRow(2, doc.eol));
          plain.splice(i, 0, { cells: ["", ""], quoted: [false, false], raw: null, term: doc.eol });
        } else if (op === 4) {
          doc.rows.splice(i, 1);
          plain.splice(i, 1);
        } else if (rand() < 0.5) {
          doc.rows = insertColumn(doc.rows, col);
          plain = plainInsertCol(plain, col);
        } else {
          doc.rows = deleteColumn(doc.rows, col);
          plain = plainDeleteCol(plain, col);
        }
      }
      expect(serializeCsv(doc), JSON.stringify(t)).toBe(plainSerialize(plain, doc));
      expect(doc.rows.map(toPlain).map((r) => r.cells), JSON.stringify(t)).toEqual(plain.map((r) => r.cells));
      expect(columnCount(doc)).toBe(Math.max(0, ...plain.map((r) => r.cells.length)));
    }
  });
});

describe("compact rows", () => {
  it("keep unedited rows byte-identical around edited ones (mixed line endings, quoting, ragged rows)", () => {
    const src = 'id,name\r\n1,"Smith, J"\n2,plain\r3,"odd"x\r\n4\n"5","q"\n6,last';
    const doc = loadCsv(utf8(src));
    doc.rows[2] = setCell(doc.rows[2], 1, "edited");
    doc.rows[5] = setCell(doc.rows[5], 0, "55");
    expect(dec(saveCsv(doc))).toBe('id,name\r\n1,"Smith, J"\n2,edited\r3,"odd"x\r\n4\n"55","q"\n6,last');
  });

  it("keep the BOM and an older Windows encoding with edited rows", () => {
    const bytes = new Uint8Array([0xef, 0xbb, 0xbf, ...utf8("a,b\r\n"), 0x63, 0x61, 0x66, 0xe9, 0x2c, 0x31, 0x0d, 0x0a, ...utf8("x,y\r\n")]);
    const doc = loadCsv(bytes);
    expect(doc.rows[1].cells).toEqual(["café", "1"]);
    expect(bytesEqual(saveCsv(doc), bytes)).toBe(true);
    doc.rows[2] = setCell(doc.rows[2], 1, "z");
    const out = saveCsv(doc);
    expect(Array.from(out)).toEqual([0xef, 0xbb, 0xbf, ...utf8("a,b\r\n"), 0x63, 0x61, 0x66, 0xe9, 0x2c, 0x31, 0x0d, 0x0a, ...utf8("x,z\r\n")]);
  });

  it("keep fields quoted when a row with many columns is edited", () => {
    const cells = Array.from({ length: 70 }, (_, i) => (i % 3 === 0 ? `"v${i}"` : `v${i}`));
    const doc = loadCsv(utf8(cells.join(",") + "\n"));
    expect(doc.rows[0].count).toBe(70);
    doc.rows[0] = setCell(doc.rows[0], 1, "changed");
    expect(dec(saveCsv(doc))).toBe(cells.map((c, i) => (i === 1 ? "changed" : c)).join(",") + "\n");
    // Inserting a column shifts the quoted flags with their values.
    doc.rows = insertColumn(doc.rows, 0);
    expect(dec(saveCsv(doc))).toBe("," + cells.map((c, i) => (i === 1 ? "changed" : c)).join(",") + "\n");
  });

  it("leave a row untouched when a deleted column lies past its end", () => {
    const doc = loadCsv(utf8('a,b,c\n"1"\n'));
    const short = doc.rows[1];
    doc.rows = deleteColumn(doc.rows, 2);
    expect(doc.rows[1]).toBe(short);
    expect(dec(saveCsv(doc))).toBe('a,b\n"1"\n');
  });

  it("read single values the same as the whole row", () => {
    const [r] = parseCsv('x,"a,b",,"say ""hi""",tail', ",");
    expect(r.count).toBe(5);
    expect([0, 1, 2, 3, 4, 5].map((c) => r.cell(c))).toEqual(["x", "a,b", "", 'say "hi"', "tail", ""]);
    const [plain] = parseCsv("1;2;;4", ";");
    expect([0, 1, 2, 3, 4].map((c) => plain.cell(c))).toEqual(["1", "2", "", "4", ""]);
  });

  it("read values from the text each time, so callers may change what they get", () => {
    const doc = loadCsv(utf8("a,b\n"));
    doc.rows[0].cells[0] = "changed";
    expect(doc.rows[0].cells).toEqual(["a", "b"]);
    expect(dec(saveCsv(doc))).toBe("a,b\n");
  });

  it("an empty table's placeholder row writes back as nothing", () => {
    const doc = loadCsv(new Uint8Array());
    expect(doc.rows).toEqual([]);
    doc.rows = [blankRow()];
    expect(doc.rows[0].cells).toEqual([""]);
    expect(saveCsv(doc).length).toBe(0);
    doc.rows[0] = setCell(doc.rows[0], 1, "x");
    expect(dec(saveCsv(doc))).toBe(",x");
  });

  it("makeRow keeps only the quoted flags that are set", () => {
    const doc = loadCsv(utf8("a,b\n"));
    doc.rows.push(makeRow(["1", "2"], "\n", [true, false]));
    expect(dec(saveCsv(doc))).toBe('a,b\n"1",2\n');
  });

  it("write a large untouched table back in one piece, and identical after a sort", () => {
    const lines = Array.from({ length: 50_000 }, (_, i) => `${i},"n ${i}",${i % 7}\r\n`);
    const text = "id,name,k\r\n" + lines.join("");
    const doc = loadCsv(utf8(text));
    expect(serializeCsv(doc)).toBe(text);
    const [head, ...body] = doc.rows;
    doc.rows = [head, ...body.reverse()];
    expect(serializeCsv(doc)).toBe("id,name,k\r\n" + lines.reverse().join(""));
  });
});
