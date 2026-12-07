// @vitest-environment jsdom
import { describe, it, expect } from "vitest";
import { suggestExportPath, exportTargetOk } from "./actions";
import { getState, type Tab } from "./store";

const tab = (extra: Partial<Tab>): Tab => ({ id: "t", path: null, name: "Shop.md", kind: "markdown", dirty: false, saveState: "new", version: 0, ...extra }) as Tab;

describe("export target", () => {
  it("never suggests or allows the file a note was converted from", () => {
    const keep = tab({ convertedFrom: "/takeout/Keep/Shop.html" });
    expect(suggestExportPath(keep, "html")).toBe("/takeout/Keep/Shop (exported).html");
    expect(suggestExportPath(keep, "pdf")).toBe("/takeout/Keep/Shop.pdf");
    expect(exportTargetOk(keep, "/takeout/Keep/Shop.html")).toBe(false);
    expect(getState().toasts.at(-1)?.text).toMatch(/file this note was made from/);
    expect(exportTargetOk(keep, "/takeout/Keep/Shop (exported).html")).toBe(true);
  });
  it("still never suggests the file itself", () => {
    const pdf = tab({ path: "/w/report.pdf", name: "report.pdf", kind: "pdf" });
    expect(suggestExportPath(pdf, "pdf")).toBe("/w/report (exported).pdf");
    expect(exportTargetOk(pdf, "/w/report.pdf")).toBe(false);
  });
});
