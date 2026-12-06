/** Notes exported from other apps (Google Keep, Evernote, Simplenote, Samsung Notes), recognised
 *  when they are opened and turned into a Markdown note. The original file is never changed:
 *  the note is new, and saving it makes a .md file. */
import { extname, stem } from "../paths";

export type NoteFormat = "keep-json" | "keep-html" | "enex" | "simplenote" | "sdocx";

export const NOTE_APP: Record<NoteFormat, string> = {
  "keep-json": "Google Keep",
  "keep-html": "Google Keep",
  enex: "Evernote",
  simplenote: "Simplenote",
  sdocx: "Samsung Notes",
};

/** Larger exports are opened as they are (a note export is rarely more than a few megabytes of text). */
const MAX_CONVERT = 64 * 1024 * 1024;

function head(bytes: Uint8Array, n: number): string {
  return new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(0, n));
}

/** Which note export a file is, judged by its name and a look at its content (cheap: no full parse
 *  for files that are not note exports). Ordinary .json and .html files return null. */
export function detectNoteFormat(name: string, bytes: Uint8Array): NoteFormat | null {
  if (!bytes.length || bytes.length > MAX_CONVERT) return null;
  const e = extname(name);
  if (e === "sdocx") return "sdocx";
  if (e === "enex") return "enex";
  if (e === "json") {
    if (bytes.length > 16 * 1024 * 1024) return null;
    const h = head(bytes, 4096).replace(/^﻿/, "").trimStart();
    if (!h.startsWith("{") && !h.startsWith("[")) return null;
    // Keep's fields can come in any order, so the whole text is checked (fast: no parsing).
    const all = bytes.length < 4096 ? h : head(bytes, bytes.length);
    if (/"activeNotes"\s*:/.test(all.slice(0, 1000))) return "simplenote";
    if (/"(textContent|listContent)"\s*:/.test(all) && /"(userEditedTimestampUsec|createdTimestampUsec|isTrashed|isArchived|isPinned)"\s*:/.test(all)) return "keep-json";
    return null;
  }
  if (e === "html" || e === "htm") {
    const h = head(bytes, 200_000);
    return /<div class="note\b/.test(h) && /class="heading"/.test(h) && /class="(title|content|list(item)?)"/.test(h) ? "keep-html" : null;
  }
  return null;
}

export interface ConvertedNote {
  /** The new note's name (the export's name with .md). */
  name: string;
  markdown: string;
  /** What happened, in plain words, for the banner above the note. */
  notice: string;
}

/** Converts a note export to Markdown. Throws an Error with a plain-words message when the file
 *  is damaged or cannot be read; returns null when it turns out not to be a note after all (for
 *  example a .json file that only looked like one), so it opens as it is. */
export async function convertNote(fileName: string, bytes: Uint8Array, format: NoteFormat): Promise<ConvertedNote | null> {
  const base = stem(fileName) || "Note";
  const name = `${base}.md`;
  const app = NOTE_APP[format];
  const keepNote = `Saving makes a new note (${name}); ${fileName} stays as it is.`;
  const text = () => new TextDecoder("utf-8").decode(bytes).replace(/^﻿/, "");
  switch (format) {
    case "keep-json":
    case "simplenote": {
      let data: unknown;
      try {
        data = JSON.parse(text());
      } catch {
        return null;
      }
      if (format === "simplenote") {
        const { isSimplenoteExport, simplenoteToMarkdown } = await import("./simplenote");
        if (!isSimplenoteExport(data)) return null;
        const r = simplenoteToMarkdown(data);
        if (!r.notes) throw new Error("This Simplenote export has no notes in it.");
        const extra = r.trashed ? ` ${r.trashed} ${r.trashed === 1 ? "note" : "notes"} from the trash ${r.trashed === 1 ? "is" : "are"} left out.` : "";
        return { name, markdown: r.markdown, notice: `${r.notes} ${r.notes === 1 ? "note" : "notes"} from Simplenote, shown as one note.${extra} ${keepNote}` };
      }
      const { isKeepNote, keepNoteToMarkdown, keepNotesToMarkdown } = await import("./keep");
      if (Array.isArray(data) && data.length && data.every(isKeepNote)) return { name, markdown: keepNotesToMarkdown(data), notice: `${data.length} notes from Google Keep, shown as one note. ${keepNote}` };
      if (!isKeepNote(data)) return null;
      return { name, markdown: keepNoteToMarkdown(data), notice: `A note from Google Keep. ${keepNote}` };
    }
    case "keep-html": {
      const { keepHtmlToMarkdown } = await import("./keep");
      return { name, markdown: keepHtmlToMarkdown(text()), notice: `A note from Google Keep. ${keepNote}` };
    }
    case "enex": {
      const { enexToMarkdown } = await import("./enex");
      const r = enexToMarkdown(text());
      const many = r.notes > 1 ? `${r.notes} notes from Evernote, each under its own heading.` : "A note from Evernote.";
      const media = r.skippedMedia ? ` Pictures and attachments are not included.` : "";
      return { name, markdown: r.markdown, notice: `${many}${media} ${keepNote}` };
    }
    case "sdocx": {
      const { sdocxToMarkdown } = await import("./samsung");
      const r = await sdocxToMarkdown(bytes, base);
      return { name, markdown: r.markdown, notice: `The typed text from this ${app} note. Formatting, handwriting, drawings and pictures cannot be read. ${keepNote}` };
    }
  }
}
