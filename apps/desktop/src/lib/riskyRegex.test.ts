import { describe, it, expect } from "vitest";
import { riskyRegex } from "./riskyRegex";

describe("regex highlighting guard", () => {
  it("refuses patterns that can backtrack badly", () => {
    for (const p of ["(\\w+\\s?)+$", "(a+)+", "(a|aa)*b", "(x*){2,}", "(\\d+)*z", "(a)\\1", "(?<n>a)\\k<n>"]) expect(riskyRegex(p), p).toBe(true);
  });
  it("allows ordinary patterns", () => {
    for (const p of ["todo|fixme", "\\d{4}-\\d{2}", "colou?r", "(ab)+", "foo(bar)?", "\\w+@\\w+\\.com"]) expect(riskyRegex(p), p).toBe(false);
  });
});
