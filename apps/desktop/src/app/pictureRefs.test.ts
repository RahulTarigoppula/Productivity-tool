// @vitest-environment node
import { describe, it, expect } from "vitest";
import { pictureRefs } from "./exporters";

/** The regular expressions these checks replace (quadratic on many `![` without a `]`). */
const oldAny = (t: string) => /!\[[^\]]*\]\(/.test(t);
const oldFromFiles = (t: string) => /!\[[^\]]*\]\((?!\s*<?data:image\/)/.test(t);

describe("pictureRefs (export loss notes)", () => {
  it("says what the regular expressions said", () => {
    const cases = [
      "", "# Plan", "![photo](photo.jpg)", "![a](data:image/png;base64,AAA)", "![a]( <data:image/png;base64,AAA>)", "![a](  photo.png)",
      "![a] (x)", "![a](data:image/png,x) and ![b](b.png)", "![![x](data:image/png,1)", "!", "![", "![]", "![](x)", "! [a](b)",
      "text ![a\nb](c.png)", "![a](data:text/plain,x)", "[a](b) ![c]", "![a](data:image/png,x)![b](data:image/jpeg,y)",
    ];
    for (const t of cases) expect([t, pictureRefs(t)]).toEqual([t, { any: oldAny(t), fromFiles: oldFromFiles(t) }]);
  });

  it("is linear on many `![` with no `]`", () => {
    const text = "![".repeat(400_000) + "](a.png)";
    const t = performance.now();
    expect(pictureRefs(text)).toEqual({ any: true, fromFiles: true });
    expect(pictureRefs("![a".repeat(300_000))).toEqual({ any: false, fromFiles: false });
    expect(pictureRefs("![".repeat(200_000) + "](" + " ".repeat(200_000) + "data:image/png,x)")).toEqual({ any: true, fromFiles: false });
    expect(performance.now() - t).toBeLessThan(500);
  });
});
