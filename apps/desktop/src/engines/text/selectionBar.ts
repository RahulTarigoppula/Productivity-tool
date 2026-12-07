/** A small format bar above selected text in a note: Bold, Italic, Strikethrough, Code and Link, as
 *  in word processors. It shows at once for a mouse selection, and for one made with the keyboard
 *  (Shift+arrows) once the selection stops changing. It never takes the keyboard by itself; Alt+F10
 *  moves into it (arrow keys between buttons, Escape back to the text). */
import { StateField, StateEffect, Transaction, type EditorState } from "@codemirror/state";
import { EditorView, ViewPlugin, keymap, showTooltip, type Tooltip, type ViewUpdate } from "@codemirror/view";
import { insertLink, toggleWrap } from "./markdownCommands";

/** Show (true) or hide (false) the bar for the current selection. */
const setShown = StateEffect.define<boolean>();

/** How long a keyboard selection rests before the bar appears. */
const SETTLE_MS = 450;

const BUTTONS: { label: string; title: string; run: (v: EditorView) => void; cls?: string }[] = [
  { label: "B", title: "Bold (Ctrl+B)", run: (v) => toggleWrap(v, "**"), cls: "b" },
  { label: "I", title: "Italic (Ctrl+I)", run: (v) => toggleWrap(v, "*"), cls: "i" },
  { label: "S", title: "Strikethrough (Ctrl+Shift+X)", run: (v) => toggleWrap(v, "~~"), cls: "s" },
  { label: "</>", title: "Code", run: (v) => toggleWrap(v, "`"), cls: "c" },
  { label: "Link", title: "Link (Ctrl+Shift+K)", run: (v) => insertLink(v) },
];

function barFor(state: EditorState, shown: boolean): Tooltip | null {
  const sel = state.selection.main;
  if (!shown || sel.empty || state.selection.ranges.length > 1) return null;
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
      const buttons: HTMLButtonElement[] = [];
      BUTTONS.forEach((b, i) => {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.textContent = b.label;
        btn.title = b.title;
        btn.setAttribute("aria-label", b.title);
        // One stop: Alt+F10 lands on the first button, arrows move along.
        btn.tabIndex = i === 0 ? 0 : -1;
        if (b.cls) btn.classList.add(b.cls);
        // A click keeps the keyboard in the text.
        btn.addEventListener("mousedown", (e) => e.preventDefault());
        btn.addEventListener("click", () => {
          b.run(view);
          view.focus();
        });
        buttons.push(btn);
        dom.appendChild(btn);
      });
      dom.addEventListener("keydown", (e) => {
        const i = buttons.indexOf(document.activeElement as HTMLButtonElement);
        if (i < 0) return;
        const to = e.key === "ArrowRight" ? (i + 1) % buttons.length : e.key === "ArrowLeft" ? (i - 1 + buttons.length) % buttons.length : e.key === "Home" ? 0 : e.key === "End" ? buttons.length - 1 : -1;
        if (to >= 0) {
          e.preventDefault();
          buttons.forEach((b, k) => (b.tabIndex = k === to ? 0 : -1));
          buttons[to].focus();
        } else if (e.key === "Escape" || e.key === "Tab") {
          // Back to the text, the selection as it was.
          e.preventDefault();
          e.stopPropagation();
          view.focus();
        }
      });
      return { dom, offset: { x: 0, y: 6 } };
    },
  };
}

/** A selection made with the keyboard (Shift+arrows, Shift+Home…), not by a search or a command. */
const keyboardSelect = (tr: Transaction) => tr.annotation(Transaction.userEvent) === "select";

const field = StateField.define<{ shown: boolean; tip: Tooltip | null }>({
  create: () => ({ shown: false, tip: null }),
  update(v, tr) {
    let shown = v.shown;
    for (const e of tr.effects) if (e.is(setShown)) shown = e.value;
    // While a keyboard selection is still moving the bar is out of the way; it comes back when the
    // selection rests (see settle below).
    if (tr.selection && keyboardSelect(tr)) shown = false;
    if (tr.docChanged && !tr.selection) return { shown, tip: v.tip && barFor(tr.state, shown) };
    if (!tr.selection && shown === v.shown) return v;
    return { shown, tip: barFor(tr.state, shown) };
  },
  provide: (f) => showTooltip.from(f, (v) => v.tip),
});

/** Shows the bar once a keyboard selection has rested for a moment. */
const settle = ViewPlugin.fromClass(
  class {
    timer = 0;
    constructor(readonly view: EditorView) {}
    update(u: ViewUpdate) {
      if (!u.transactions.some((tr) => tr.selection && keyboardSelect(tr))) return;
      clearTimeout(this.timer);
      if (u.state.selection.main.empty) return;
      this.timer = window.setTimeout(() => {
        if (!this.view.state.selection.main.empty && this.view.hasFocus) this.view.dispatch({ effects: setShown.of(true) });
      }, SETTLE_MS);
    }
    destroy() {
      clearTimeout(this.timer);
    }
  },
);

/** Alt+F10: into the bar (shown first if it is not yet). */
function focusBar(view: EditorView): boolean {
  if (view.state.selection.main.empty) return false;
  if (!view.state.field(field).tip) view.dispatch({ effects: setShown.of(true) });
  const go = () => {
    const first = view.dom.querySelector<HTMLButtonElement>(".cm-selection-bar button[tabindex='0']") ?? view.dom.querySelector<HTMLButtonElement>(".cm-selection-bar button");
    first?.focus();
    return !!first;
  };
  if (!go()) requestAnimationFrame(() => void go());
  return true;
}

export const selectionBar = [
  field,
  settle,
  keymap.of([{ key: "Alt-F10", run: focusBar }]),
  EditorView.domEventHandlers({
    mousedown: (_e, view) => {
      view.dispatch({ effects: setShown.of(true) });
      return false;
    },
    keydown: (e, view) => {
      if (["Shift", "Control", "Meta", "Alt"].includes(e.key) || e.shiftKey || (e.altKey && e.key === "F10")) return false;
      // Typing or moving the cursor puts the bar away.
      if (view.state.field(field).shown && !(e.ctrlKey || e.metaKey)) view.dispatch({ effects: setShown.of(false) });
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
    ".cm-selection-bar button:focus-visible": { outline: "2px solid var(--accent)", outlineOffset: "-2px", background: "var(--accent-soft)" },
    ".cm-selection-bar button.b": { fontWeight: "800" },
    ".cm-selection-bar button.i": { fontStyle: "italic", fontFamily: "Georgia, serif" },
    ".cm-selection-bar button.s": { textDecoration: "line-through" },
    ".cm-selection-bar button.c": { fontFamily: "var(--font-mono)", fontSize: "12px" },
  }),
];
