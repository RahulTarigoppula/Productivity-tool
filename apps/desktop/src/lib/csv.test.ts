import { describe, it, expect } from "vitest";
import { loadCsv, saveCsv, serializeCsv, setCell, emptyRow, insertColumn, deleteColumn, detectDelimiter, compareCells, csvBreaks, withCsvBreaks } from "./csv";
import { bytesEqual } from "./textcodec";

const utf8 = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);

describe("CSV round trips exactly", () => {
  const cases: [string, string | Uint8Array, string?][] = [
    ["simple", "a,b,c\n1,2,3\n"],
    ["CRLF", "a,b\r\n1,2\r\n"],
    ["no final newline", "a,b\n1,2"],
    ["quoted with newline inside", 'name,note\n"Smith, J","line1\r\nline2"\n'],
    ["escaped quotes", 'a\n"he said ""hi"""\n'],
    ["unnecessary quotes kept", '"a","b"\n"1","2"\n'],
    ["leading zeros and long ids", "id,zip\n00012,01234\n12345678901234567890,0\n"],
    ["semicolon", "a;b;c\n1,5;2;3\n"],
    ["tab", "a\tb\n1\t2\n", "tsv"],
    ["ragged rows", "a,b,c\n1\n1,2,3,4\n"],
    ["empty lines", "a,b\n\n1,2\n\n"],
    ["BOM", new Uint8Array([0xef, 0xbb, 0xbf, ...utf8("a,b\r\n1,2\r\n")])],
    ["windows-1252", new Uint8Array([0x63, 0x61, 0x66, 0xe9, 0x2c, 0x31, 0x0d, 0x0a])],
  ];
  for (const [name, content, ext] of cases) {
    it(name, () => {
      const bytes = typeof content === "string" ? utf8(content) : content;
      const doc = loadCsv(bytes, ext);
      expect(bytesEqual(saveCsv(doc), bytes)).toBe(true);
    });
  }
});

describe("CSV parsing", () => {
  it("parses quoted fields and values", () => {
    const doc = loadCsv(utf8('name,note\n"Smith, J","a ""b"""\n'));
    expect(doc.rows[1].cells).toEqual(["Smith, J", 'a "b"']);
    expect(doc.rows[1].quoted).toEqual([true, true]);
  });
  it("detects delimiters", () => {
    expect(detectDelimiter("a;b;c\n1;2;3")).toBe(";");
    expect(detectDelimiter("a\tb\n1\t2")).toBe("\t");
    expect(detectDelimiter("a,b\n1,2")).toBe(",");
    expect(detectDelimiter('"x;y",b\n"1;2",3')).toBe(",");
  });
});

describe("CSV editing keeps untouched rows identical", () => {
  it("edits one cell and leaves others byte-identical", () => {
    const src = 'a,b\n"1","x"\r\n3,4\n';
    const doc = loadCsv(utf8(src));
    doc.rows[2] = setCell(doc.rows[2], 1, "four, with comma");
    expect(dec(saveCsv(doc))).toBe('a,b\n"1","x"\r\n3,"four, with comma"\n');
  });
  it("adds a row after a file without a final newline", () => {
    const doc = loadCsv(utf8("a,b\n1,2"));
    doc.rows.push(emptyRow(2, ""));
    doc.rows[2] = setCell(doc.rows[2], 0, "3");
    expect(dec(saveCsv(doc))).toBe("a,b\n1,2\n3,");
  });
  it("keeps a final newline when rows are added", () => {
    const doc = loadCsv(utf8("a,b\r\n1,2\r\n"));
    doc.rows.push(setCell(emptyRow(2, "\r\n"), 0, "3"));
    expect(dec(saveCsv(doc))).toBe("a,b\r\n1,2\r\n3,\r\n");
  });
  it("reorders rows without changing their text", () => {
    const doc = loadCsv(utf8("h\nb\na"));
    doc.rows = [doc.rows[0], doc.rows[2], doc.rows[1]];
    expect(dec(saveCsv(doc))).toBe("h\na\nb");
  });
  it("inserts and deletes columns", () => {
    const doc = loadCsv(utf8("a,b\n1,2\n"));
    doc.rows = insertColumn(doc.rows, 1);
    expect(dec(saveCsv(doc))).toBe("a,,b\n1,,2\n");
    doc.rows = deleteColumn(doc.rows, 1);
    expect(dec(saveCsv(doc))).toBe("a,b\n1,2\n");
  });
  it("compares numbers numerically", () => {
    expect(["10", "9", "b", "a"].sort(compareCells)).toEqual(["9", "10", "a", "b"]);
  });

  it("a row with an unclosed quote moved by sorting does not swallow the next row", () => {
    const doc = loadCsv(new TextEncoder().encode('id,name\n3,c\n1,a\n2,"b\n'));
    const [head, ...body] = doc.rows;
    doc.rows = [head, ...body.sort((a, b) => a.cells[0].localeCompare(b.cells[0]))];
    const again = loadCsv(new TextEncoder().encode(serializeCsv(doc)));
    expect(again.rows.map((r) => r.cells[0])).toEqual(["id", "1", "2", "3"]);
    expect(again.rows[2].cells[1]).toBe("b\n");
  });
});

describe("sorting amounts", () => {
  it("sorts money and grouped numbers by value", () => {
    expect(["$1,200.50", "$300.00", "$45.10", "$12,000.00"].sort((a, b) => compareCells(a, b))).toEqual(["$45.10", "$300.00", "$1,200.50", "$12,000.00"]);
    expect(["2,50", "10,5", "1.234,00"].sort((a, b) => compareCells(a, b, true))).toEqual(["2,50", "10,5", "1.234,00"]);
  });
});

describe("CSV line breaks by role (CSV shown as text)", () => {
  const norm = (s: string) => s.replace(/\r\n?/g, "\n");
  it("finds Excel's CRLF rows and LF inside cells, and puts them back", () => {
    const raw = 'name,note\r\nPens,"two\nlines"\r\nInk,x\r\n';
    const b = csvBreaks(raw, "csv");
    expect(b).toEqual({ delimiter: ",", row: "\r\n", cell: "\n", mixed: false });
    expect(withCsvBreaks(norm(raw), b)).toBe(raw);
    // An edit, a new row and a new line inside a value follow the same roles.
    const edited = 'name,note\nPens,"two\nlines\nmore"\nInk,y\nNew,"a\nb"';
    expect(withCsvBreaks(edited, b)).toBe('name,note\r\nPens,"two\nlines\nmore"\r\nInk,y\r\nNew,"a\nb"');
  });
  it("says when one role mixes styles, and uses the most common one", () => {
    const b = csvBreaks("a\r\nb\nc\r\n", "csv");
    expect(b.mixed).toBe(true);
    expect(b.row).toBe("\r\n");
    expect(withCsvBreaks("a\nb\nc\n", b)).toBe("a\r\nb\r\nc\r\n");
    // Without breaks inside values, new ones inside values use the row style.
    expect(csvBreaks("a;b\r\n1;2\r\n").cell).toBe("\r\n");
  });
});
