import { describe, it, expect } from "vitest";
import { Text } from "@codemirror/state";
import { Chunk } from "@codemirror/merge";
import { chunkKind, summarize, countText, breakdownText, chunkAt, nextChunk, compareTabName, unifiedDiff } from "./diff";

const chunks = (a: string, b: string) => Chunk.build(Text.of(a.split("\n")), Text.of(b.split("\n")));
const udiff = (a: string, b: string) => unifiedDiff(a, b, chunks(a, b), "a", "b").split("\n").slice(2).join("\n");

describe("change kinds and counts", () => {
  const a = "one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\nnine\n";
  const b = "one\nTWO\nthree\nfour\nfive\nsix\nseven\nextra\neight\nnine\n".replace("five\n", "");
  const cs = chunks(a, b);

  it("tells added, removed and changed lines apart", () => {
    expect(cs.map(chunkKind)).toEqual(["changed", "removed", "added"]);
    expect(summarize(cs)).toEqual({ total: 3, added: 1, removed: 1, changed: 1 });
  });

  it("says how many changes there are, in words", () => {
    expect(countText(summarize([]))).toBe("No differences");
    expect(countText(summarize(cs.slice(0, 1)))).toBe("1 change");
    expect(countText(summarize(cs))).toBe("3 changes");
    expect(breakdownText(summarize(cs))).toBe("1 added, 1 removed, 1 changed");
    expect(breakdownText(summarize(cs.slice(0, 1)))).toBe("1 changed");
  });
});

describe("moving between changes", () => {
  // Changes on lines 2, 5 (removed on the right) and 8 of the left.
  const a = "1\n2\n3\n4\n5\n6\n7\n8\n9";
  const b = "1\n2x\n3\n4\n6\n7\n8x\n9";
  const cs = chunks(a, b);
  const lineA = (n: number) => a.split("\n").slice(0, n - 1).join("\n").length + (n > 1 ? 1 : 0);
  const lineB = (n: number) => b.split("\n").slice(0, n - 1).join("\n").length + (n > 1 ? 1 : 0);

  it("finds the change under the cursor on either side", () => {
    expect(cs.length).toBe(3);
    expect(chunkAt(cs, "a", lineA(1))).toBe(-1);
    expect(chunkAt(cs, "a", lineA(2) + 1)).toBe(0);
    expect(chunkAt(cs, "a", lineA(5))).toBe(1);
    // On the right the removed line is a point: the start of the line after it.
    expect(chunkAt(cs, "b", lineB(5))).toBe(1);
    expect(chunkAt(cs, "b", lineB(5) + 1)).toBe(-1);
  });

  it("goes to the next and previous change, and round from the last to the first", () => {
    expect(nextChunk(cs, "b", 0, 1)).toEqual({ index: 0, wrapped: false });
    expect(nextChunk(cs, "b", lineB(2), 1)).toEqual({ index: 1, wrapped: false });
    expect(nextChunk(cs, "b", lineB(6), 1)).toEqual({ index: 2, wrapped: false });
    expect(nextChunk(cs, "b", lineB(7), 1)).toEqual({ index: 0, wrapped: true });
    expect(nextChunk(cs, "b", lineB(9 - 1), 1)).toEqual({ index: 0, wrapped: true });
    expect(nextChunk(cs, "a", lineA(9), -1)).toEqual({ index: 2, wrapped: false });
    expect(nextChunk(cs, "a", lineA(8), -1)).toEqual({ index: 1, wrapped: false });
    expect(nextChunk(cs, "a", lineA(2), -1)).toEqual({ index: 2, wrapped: true });
    expect(nextChunk(cs, "a", 0, -1)).toEqual({ index: 2, wrapped: true });
    expect(nextChunk([], "a", 0, 1)).toBeNull();
  });
});

describe("tab names", () => {
  it("names both files", () => {
    expect(compareTabName({ label: "a.md", path: "/w/a.md" }, { label: "b.md", path: "/w/b.md" })).toBe("a.md ↔ b.md");
  });
  it("tells files of the same name apart by folder, or by a version's note", () => {
    expect(compareTabName({ label: "notes.md", path: "/home/old/notes.md" }, { label: "notes.md", path: "C:\\work\\new\\notes.md" })).toBe("old/notes.md ↔ new/notes.md");
    expect(compareTabName({ label: "notes.md", path: "/w/notes.md", note: "3 Dec, 14:02" }, { label: "notes.md", path: "/w/notes.md" })).toBe("notes.md (3 Dec, 14:02) ↔ notes.md");
  });
});

describe("unified diff (as diff -u writes it)", () => {
  it("is empty when nothing differs", () => {
    expect(unifiedDiff("same\n", "same\n", chunks("same\n", "same\n"), "a", "b")).toBe("");
  });

  it("starts with the two names", () => {
    expect(unifiedDiff("x\n", "y\n", chunks("x\n", "y\n"), "old.md", "new.md").split("\n").slice(0, 2)).toEqual(["--- old.md", "+++ new.md"]);
  });

  it("keeps changes far apart in separate hunks with three lines around each", () => {
    const a = "a\nb\nc\nd\ne\nf\ng\nh\ni\nj\nk\nl\nm\n";
    const b = "a\nB\nc\nd\ne\nf\ng\nh\ni\nj\nk\nl\nm\nn\n";
    expect(udiff(a, b)).toBe(["@@ -1,5 +1,5 @@", " a", "-b", "+B", " c", " d", " e", "@@ -11,3 +11,4 @@", " k", " l", " m", "+n", ""].join("\n"));
  });

  it("joins changes whose surrounding lines meet", () => {
    const a = "1\n2\n3\n4\n5\n6\n7\n8\n";
    const b = "1\n2X\n3\n4\n5\n6\n7X\n8\n";
    expect(udiff(a, b)).toBe(["@@ -1,8 +1,8 @@", " 1", "-2", "+2X", " 3", " 4", " 5", " 6", "-7", "+7X", " 8", ""].join("\n"));
  });

  it("marks a last line without a line break", () => {
    expect(udiff("x", "x\ny")).toBe(["@@ -1 +1,2 @@", "-x", "\\ No newline at end of file", "+x", "+y", "\\ No newline at end of file", ""].join("\n"));
  });

  it("writes removed lines, and lines added to an empty file", () => {
    expect(udiff("one\ntwo\nthree\n", "one\nthree\n")).toBe(["@@ -1,3 +1,2 @@", " one", "-two", " three", ""].join("\n"));
    expect(udiff("", "new\n")).toBe(["@@ -0,0 +1 @@", "+new", ""].join("\n"));
  });
});
