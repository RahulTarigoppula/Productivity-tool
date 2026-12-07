// @vitest-environment jsdom
import { describe, it, expect } from "vitest";
import { EditorState } from "@codemirror/state";
import { stickyNote, stickyColourOf, stickyColour, stickyMarker } from "./sticky";

const state = (doc: string) => EditorState.create({ doc, extensions: stickyNote, selection: { anchor: doc.length } });

describe("sticky notes (#17)", () => {
  it("reads the colour from the first line", () => {
    expect(stickyColourOf("<!-- sticky: green -->\nhi")).toBe("green");
    expect(stickyColourOf("<!-- sticky -->\nhi")).toBe("yellow");
    expect(stickyColourOf("<!-- STICKY: Pink -->")).toBe("pink");
    expect(stickyColourOf("<!-- sticky: teal -->")).toBe("yellow");
    expect(stickyColourOf("# Note\n<!-- sticky: green -->")).toBe(null);
    expect(stickyMarker("blue")).toBe("<!-- sticky: blue -->");
  });
  it("keeps the marker line safe from typing, Select all and Delete", () => {
    const doc = "<!-- sticky: blue -->\nBuy milk";
    let s = state(doc);
    // Typing at the very start of the note's text.
    s = s.update({ changes: { from: 22, insert: "Do: " } }).state;
    expect(s.doc.toString()).toBe("<!-- sticky: blue -->\nDo: Buy milk");
    // Select all and delete leaves the marker.
    s = s.update({ changes: { from: 0, to: s.doc.length } }).state;
    expect(s.doc.toString()).toBe("<!-- sticky: blue -->\n");
    expect(stickyColour(s)).toBe("blue");
    // Typing inside the marker does nothing; the cursor never rests on the marker line.
    s = s.update({ changes: { from: 10, insert: "x" } }).state;
    s = s.update({ changes: { from: 21, to: 22 } }).state;
    expect(s.doc.toString()).toBe("<!-- sticky: blue -->\n");
    s = s.update({ selection: { anchor: 0 } }).state;
    expect(s.selection.main.head).toBe(22);
  });
});
