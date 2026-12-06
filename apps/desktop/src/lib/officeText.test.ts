// @vitest-environment jsdom
import { describe, it, expect } from "vitest";
import JSZip from "jszip";
import { officeKind, officeUnits, type OfficeKind } from "./officeText";
import { buildMatcher, matchUnits } from "./docSearch";

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
const S = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
const P = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
const rels = (items: [string, string][]) =>
  `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${items.map(([id, t]) => `<Relationship Id="${id}" Type="x" Target="${t}"/>`).join("")}</Relationships>`;

async function zip(parts: Record<string, string>): Promise<Uint8Array> {
  const z = new JSZip();
  for (const [k, v] of Object.entries(parts)) z.file(k, v);
  return z.generateAsync({ type: "uint8array", compression: "DEFLATE" });
}

/** Files shaped like the test corpus (report.docx, budget.xlsx, deck.pptx). */
const files: Record<string, () => Promise<Uint8Array>> = {
  "report.docx": () =>
    zip({
      "word/document.xml": `<w:document ${W}><w:body><w:p><w:r><w:t>Quarterly report</w:t></w:r></w:p><w:p/><w:p><w:r><w:t>This document was generated.</w:t></w:r></w:p><w:p><w:r><w:t>Findings</w:t></w:r></w:p><w:p><w:r><w:t xml:space="preserve">Revenue grew </w:t></w:r><w:r><w:t>steadily.</w:t></w:r></w:p></w:body></w:document>`,
    }),
  "budget.xlsx": () =>
    zip({
      "xl/workbook.xml": `<workbook ${S}><sheets><sheet name="Budget" sheetId="1" r:id="rId1"/><sheet name="Notes" sheetId="2" r:id="rId2"/></sheets></workbook>`,
      "xl/_rels/workbook.xml.rels": rels([["rId1", "worksheets/sheet1.xml"], ["rId2", "worksheets/sheet2.xml"]]),
      "xl/worksheets/sheet1.xml": `<worksheet ${S}><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Item</t></is></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>Rent</t></is></c><c r="B2" t="n"><v>1200</v></c></row></sheetData></worksheet>`,
      "xl/worksheets/sheet2.xml": `<worksheet ${S}><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Second sheet</t></is></c></row></sheetData></worksheet>`,
    }),
  "deck.pptx": () =>
    zip({
      "ppt/presentation.xml": `<p:presentation ${P}><p:sldIdLst><p:sldId id="256" r:id="rId2"/><p:sldId id="257" r:id="rId3"/></p:sldIdLst></p:presentation>`,
      "ppt/_rels/presentation.xml.rels": rels([["rId2", "slides/slide1.xml"], ["rId3", "slides/slide2.xml"]]),
      "ppt/slides/slide1.xml": `<p:sld ${P}><a:p><a:r><a:t>Roadmap</a:t></a:r></a:p><a:p><a:r><a:t>Windows first, then Android</a:t></a:r></a:p></p:sld>`,
      "ppt/slides/_rels/slide1.xml.rels": rels([["rId1", "../notesSlides/notesSlide1.xml"]]).replace('Type="x"', 'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide"'),
      "ppt/notesSlides/notesSlide1.xml": `<p:notes ${P}><a:p><a:r><a:t>Mention Android timing</a:t></a:r></a:p><a:p><a:r><a:t>1</a:t></a:r></a:p></p:notes>`,
      "ppt/slides/slide2.xml": `<p:sld ${P}><a:p><a:r><a:t>Thanks</a:t></a:r></a:p></p:sld>`,
    }),
};

const find = async (file: string, q: string) => {
  const units = await officeUnits(await files[file](), officeKind(file) as OfficeKind);
  return matchUnits(`/w/${file}`, units, buildMatcher(q, { caseSensitive: false, regex: false, wholeWord: true })!, 50).map((h) => [h.loc, h.line, h.text]);
};

describe("officeText (in-browser platform)", () => {
  it("knows the Office formats by extension", () => {
    expect(officeKind("a/B.DOCX")).toBe("word");
    expect(officeKind("b.xlsm")).toBe("excel");
    expect(officeKind("c.ppsx")).toBe("powerpoint");
    expect(officeKind("d.doc")).toBeNull();
    expect(officeKind("e.pdf")).toBeNull();
  });
  it("reports the same places as the native search", async () => {
    // Empty paragraphs are not counted.
    expect(await find("report.docx", "steadily")).toEqual([["Paragraph 4", 4, "Revenue grew steadily."]]);
    expect(await find("budget.xlsx", "rent")).toEqual([["Budget!A2", 2, "Rent"]]);
    expect(await find("budget.xlsx", "Second sheet")).toEqual([["Notes!A1", 1, "Second sheet"]]);
    expect(await find("deck.pptx", "Android")).toEqual([
      ["Slide 1", 1, "Windows first, then Android"],
      ["Slide 1 notes", 1, "Mention Android timing"],
    ]);
    expect(await find("deck.pptx", "thanks")).toEqual([["Slide 2", 2, "Thanks"]]);
  });
  it("a damaged file is an error the search can skip", async () => {
    await expect(officeUnits(new TextEncoder().encode("not a zip"), "word")).rejects.toBeTruthy();
  });
});
