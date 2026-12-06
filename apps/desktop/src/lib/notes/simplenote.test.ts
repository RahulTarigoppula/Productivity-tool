import { describe, it, expect } from "vitest";
import { isSimplenoteExport, simplenoteToMarkdown } from "./simplenote";

describe("Simplenote export", () => {
  const data = {
    activeNotes: [
      { id: "1", content: "Shopping\r\n- bread\n- jam", creationDate: "2020-05-01T10:00:00.000Z", lastModified: "2020-05-02T10:00:00.000Z", tags: ["home", "food stuff"] },
      { id: "2", content: "# Ideas\n\nWrite **more**", tags: [] },
      { id: "3", content: "" },
    ],
    trashedNotes: [{ id: "4", content: "old" }],
  };

  it("recognises the export", () => {
    expect(isSimplenoteExport(data)).toBe(true);
    expect(isSimplenoteExport({ activeNotes: [{ text: "x" }] })).toBe(false);
    expect(isSimplenoteExport({ notes: [] })).toBe(false);
    expect(isSimplenoteExport([])).toBe(false);
  });

  it("makes one document with a heading per note", () => {
    const r = simplenoteToMarkdown(data);
    expect(r.notes).toBe(3);
    expect(r.trashed).toBe(1);
    expect(r.markdown).toBe(
      "# Shopping\n\n- bread\n- jam\n\n#home #food-stuff\n\n*Created 2020-05-01 in Simplenote*\n\n# Ideas\n\nWrite **more**\n\n# Untitled note\n",
    );
  });

  it("escapes HTML-looking text", () => {
    const r = simplenoteToMarkdown({ activeNotes: [{ content: "Title\n<img src=x onerror=alert(1)>" }] });
    expect(r.markdown).toContain("\\<img");
  });
});
