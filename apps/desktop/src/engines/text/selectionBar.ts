/** A small format bar above text selected with the mouse in a note: Bold, Italic, Strikethrough,
 *  Code and Link, as in word processors. It never takes the keyboard (the buttons keep the focus
 *  in the text), and keyboard selections do not show it: shortcuts are quicker there. */
import { StateField, StateEffect, type EditorState } from "@codemirror/state";
import { EditorView, showTooltip, type Tooltip } from "@codemirror/view";
import { insertLink, toggleWrap } from "./markdownCommands";

const pointerSelecting = StateEffect.define<boolean>();

const BUTTONS: { label: string; title: string; run: (v: EditorView) => void; cls?: string }[] = [
  { label: "B", title: "Bold (Ctrl+B)", run: (v) => toggleWrap(v, "**"), cls: "b" },
  { label: "I", title: "Italic (Ctrl+I)", run: (v) => toggleWrap(v, "*"), cls: "i" },
  { label: "S", title: "Strikethrough", run: (v) => toggleWrap(v, "~~"), cls: "s" },
  { label: "</>", title: "Code", run: (v) => toggleWrap(v, "`"), cls: "c" },
  { label: "Link", title: "Link (Ctrl+K in the text)", run: (v) => insertLink(v) },
];

function barFor(state: EditorState, fromPointer: boolean): Tooltip | null {
  const sel = state.selection.main;
  if (!fromPointer || sel.empty || state.selection.ranges.length > 1) return null;
  // Not for selections spanning many lines (that is block work).
  if (state.doc.lineAt(sel.to).number - state.doc.lineAt(sel.from).number > 3) return null;
  return {
    pos: sel.from,
    end: sel.to,
    above: true,
    arrow: false,
    create: (view) => {
      const dom = document.createElement("div");
      dom.className = "cm-selection-bar";
      dom.setAttribute("role", "toolbar");
      dom.setAttribute("aria-label", "Format the selected text");
      for (const b of BUTTONS) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.textContent = b.label;
        btn.title = b.title;
        btn.tabIndex = -1;
        if (b.cls) btn.classList.add(b.cls);
        btn.addEventListener("mousedown", (e) => e.preventDefault());
        btn.addEventListener("click", () => b.run(view));
        dom.appendChild(btn);
      }
      return { dom, offset: { x: 0, y: 6 } };
    },
  };
}

const field = StateField.define<{ pointer: boolean; tip: Tooltip | null }>({
  create: () => ({ pointer: false, tip: null }),
  update(v, tr) {
    let pointer = v.pointer;
    for (const e of tr.effects) if (e.is(pointerSelecting)) pointer = e.value;
    // A selection made with the keyboard hides the bar.
    if (tr.selection && tr.isUserEvent("select") && !tr.isUserEvent("select.pointer")) pointer = false;
    if (tr.docChanged && !tr.selection) return { pointer, tip: v.tip && barFor(tr.state, pointer) };
    if (!tr.selection && pointer === v.pointer) return v;
    return { pointer, tip: barFor(tr.state, pointer) };
  },
  provide: (f) => showTooltip.from(f, (v) => v.tip),
});

export const selectionBar = [
  field,
  EditorView.domEventHandlers({
    mousedown: (_e, view) => {
      view.dispatch({ effects: pointerSelecting.of(true) });
      return false;
    },
    keydown: (e, view) => {
      if (["Shift", "Control", "Meta", "Alt"].includes(e.key)) return false;
      if (view.state.field(field).pointer && !(e.ctrlKey || e.metaKey)) view.dispatch({ effects: pointerSelecting.of(false) });
      return false;
    },
  }),
  EditorView.baseTheme({
    ".cm-tooltip.cm-selection-bar, .cm-selection-bar": { display: "flex", gap: "2px", padding: "4px", borderRadius: "10px" },
    ".cm-selection-bar button": {
      minWidth: "30px", height: "28px", padding: "0 8px", border: "0", borderRadius: "7px", background: "transparent",
      color: "var(--text)", font: "500 13px var(--font-ui)", cursor: "default",
    },
    ".cm-selection-bar button:hover": { background: "var(--accent-soft)", color: "var(--accent)" },
    ".cm-selection-bar button.b": { fontWeight: "800" },
    ".cm-selection-bar button.i": { fontStyle: "italic", fontFamily: "Georgia, serif" },
    ".cm-selection-bar button.s": { textDecoration: "line-through" },
    ".cm-selection-bar button.c": { fontFamily: "var(--font-mono)", fontSize: "12px" },
  }),
];
