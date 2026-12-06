/** The text inside Word, Excel and PowerPoint files as searchable pieces, read with the preview
 *  readers (size-capped). The installed app does this natively (src-tauri/src/doctext.rs); this
 *  serves the in-browser platform, so the same places are reported: "Paragraph 2", "Budget!A2",
 *  "Slide 1", "Slide 1 notes". */
import { readDocxText, readPptx, readXlsx, colName } from "../engines/office/ooxml";
import type { DocUnit } from "./docSearch";
import { extname } from "./paths";

export type OfficeKind = "word" | "excel" | "powerpoint";

export function officeKind(path: string): OfficeKind | null {
  const e = extname(path).toLowerCase();
  if (["docx", "docm", "dotx", "dotm"].includes(e)) return "word";
  if (["xlsx", "xlsm", "xltx", "xltm"].includes(e)) return "excel";
  if (["pptx", "pptm", "potx", "potm", "ppsx", "ppsm"].includes(e)) return "powerpoint";
  return null;
}

export async function officeUnits(bytes: Uint8Array, kind: OfficeKind): Promise<DocUnit[]> {
  const out: DocUnit[] = [];
  if (kind === "word") {
    let n = 0;
    for (const p of await readDocxText(bytes)) {
      const text = p.text.trim();
      if (text) out.push({ line: ++n, loc: `Paragraph ${n}`, text });
    }
  } else if (kind === "excel") {
    for (const sheet of await readXlsx(bytes)) {
      sheet.rows.forEach((row, r) =>
        row.forEach((v, c) => {
          const text = v.trim();
          if (text) out.push({ line: r + 1, loc: `${sheet.name}!${colName(c)}${r + 1}`, text });
        }),
      );
    }
  } else {
    for (const s of await readPptx(bytes)) {
      for (const p of s.paragraphs) if (p.trim()) out.push({ line: s.index, loc: `Slide ${s.index}`, text: p.trim() });
      for (const p of s.notes) if (p.trim()) out.push({ line: s.index, loc: `Slide ${s.index} notes`, text: p.trim() });
    }
  }
  return out;
}
