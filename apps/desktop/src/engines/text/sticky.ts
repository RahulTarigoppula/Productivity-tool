/** Sticky notes: an ordinary Markdown note whose first line is `<!-- sticky: yellow -->`. The note
 *  view shows it as a small coloured card (the marker line itself is hidden and kept safe from
 *  edits); any other Markdown app shows a normal note, as the marker is an HTML comment. */
import { EditorState, StateField, Annotation, type Text } from "@codemirror/state";
import { EditorView, Decoration, WidgetType, type DecorationSet } from "@codemirror/view";

export const STICKY_COLOURS = ["yellow", "green", "blue", "pink", "purple"] as const;
export type StickyColour = (typeof STICKY_COLOURS)[number];
export const STICKY_NAMES: Record<StickyColour, string> = { yellow: "Yellow", green: "Green", blue: "Blue", pink: "Pink", purple: "Purple" };

const MARKER = /^<!--\s*sticky(?:\s*:\s*([a-z]+))?\s*-->\s*$/i;

/** The first line of a new sticky note. */
export const stickyMarker = (c: StickyColour) => `<!-- sticky: ${c} -->`;

/** The note's sticky colour, or null when it is not a sticky note. An unknown colour reads as yellow. */
export function stickyColourOf(doc: Text | string): StickyColour | null {
  const first = typeof doc === "string" ? doc.slice(0, 200).split(/\r?\n/, 1)[0] : doc.line(1).text;
  const m = MARKER.exec(first);
  if (!m) return null;
  const c = (m[1] ?? "yellow").toLowerCase() as StickyColour;
  return STICKY_COLOURS.includes(c) ? c : "yellow";
}

/** Marks the app's own changes to the marker line (a new colour), which the guard lets through. */
const markerEdit = Annotation.define<boolean>();

const field = StateField.define<StickyColour | null>({
  create: (s) => stickyColourOf(s.doc),
  update: (v, tr) => (tr.docChanged ? stickyColourOf(tr.state.doc) : v),
});

/** Where the text of the note starts (after the marker line). */
const bodyStart = (s: EditorState) => (s.doc.lines > 1 ? s.doc.line(2).from : s.doc.line(1).to);

class Hidden extends WidgetType {
  toDOM() {
    const el = document.createElement("div");
    el.className = "cm-sticky-marker";
    el.setAttribute("aria-hidden", "true");
    return el;
  }
  eq() {
    return true;
  }
}
const hiddenMarker = Decoration.replace({ block: true, widget: new Hidden() });

const decorations = StateField.define<DecorationSet>({
  create: (s) => build(s),
  update: (v, tr) => (tr.docChanged ? build(tr.state) : v),
  provide: (f) => [EditorView.decorations.from(f), EditorView.atomicRanges.of((v) => v.state.field(f))],
});
class Prompt extends WidgetType {
  toDOM() {
    const el = document.createElement("span");
    el.className = "cm-sticky-prompt";
    el.setAttribute("aria-hidden", "true");
    el.textContent = "Write a quick note…";
    return el;
  }
  eq() {
    return true;
  }
}
const prompt = Decoration.widget({ widget: new Prompt(), side: 1 });

function build(s: EditorState): DecorationSet {
  if (!s.field(field)) return Decoration.none;
  const marks = [hiddenMarker.range(0, s.doc.line(1).to)];
  // An empty card says what it is for.
  if (s.doc.lines === 2 && !s.doc.line(2).text) marks.push(prompt.range(s.doc.line(2).from));
  return Decoration.set(marks);
}

/** Everything a sticky note needs in the editor: the card's colour class, the hidden marker, and
 *  guards so typing, Ctrl+Home or Select all + Delete never break the marker line. */
export const stickyNote = [
  field,
  decorations,
  EditorView.editorAttributes.compute([field], (s) => {
    const c = s.field(field);
    return (c ? { class: `sticky-note sticky-${c}` } : {}) as Record<string, string>;
  }),
  // The marker line is kept as it is (only the colour buttons change it).
  EditorState.changeFilter.of((tr) => {
    if (tr.annotation(markerEdit) || !tr.startState.field(field)) return true;
    const end = tr.startState.doc.line(1).to;
    return [0, Math.min(end + 1, tr.startState.doc.length)];
  }),
  // The cursor never rests on the hidden line.
  EditorState.transactionFilter.of((tr) => {
    if (!tr.selection || !tr.state.field(field)) return tr;
    const start = bodyStart(tr.state);
    const sel = tr.selection;
    if (sel.ranges.every((r) => r.from >= start)) return tr;
    return [tr, { selection: sel.ranges.length === 1 ? { anchor: Math.max(start, sel.main.anchor), head: Math.max(start, sel.main.head) } : { anchor: Math.max(start, sel.main.head) }, sequential: true }];
  }),
];

export const stickyColour = (s: EditorState) => s.field(field, false) ?? null;

/** Changes the card's colour (an ordinary, undoable edit of the marker line). */
export function setStickyColour(view: EditorView, c: StickyColour) {
  const line = view.state.doc.line(1);
  view.dispatch({ changes: { from: line.from, to: line.to, insert: stickyMarker(c) }, annotations: markerEdit.of(true), userEvent: "input" });
}

/** Makes the sticky note an ordinary note (the marker line goes), or a note a sticky one. */
export function toggleSticky(view: EditorView) {
  const s = view.state;
  if (s.field(field)) {
    const end = s.doc.lines > 1 ? s.doc.line(2).from : s.doc.line(1).to;
    view.dispatch({ changes: { from: 0, to: end }, annotations: markerEdit.of(true), userEvent: "delete" });
  } else {
    view.dispatch({ changes: { from: 0, insert: `${stickyMarker("yellow")}\n` }, annotations: markerEdit.of(true), userEvent: "input" });
  }
}
