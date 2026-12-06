/** Task lines in the editor: Ctrl+Enter marks the task on the current line done or not done (in
 *  notes and todo.txt lists), and todo.txt lists get their priorities, projects, contexts and due
 *  dates coloured. */
import { Decoration, EditorView, ViewPlugin, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import { RangeSetBuilder, type Extension } from "@codemirror/state";
import { toggleMarkdownTask, toggleTodoTxt, todoTokens } from "../../lib/notes/tasks";

/** Applies a line change to every line with a cursor or selection on it. */
function eachLine(view: EditorView, change: (line: string) => string): boolean {
  const { state } = view;
  const seen = new Set<number>();
  const changes: { from: number; to: number; insert: string }[] = [];
  for (const r of state.selection.ranges) {
    for (let n = state.doc.lineAt(r.from).number; n <= state.doc.lineAt(r.to).number; n++) {
      if (seen.has(n)) continue;
      seen.add(n);
      const line = state.doc.line(n);
      const next = change(line.text);
      if (next !== line.text) changes.push({ from: line.from, to: line.to, insert: next });
    }
  }
  if (!changes.length) return true;
  // The cursor stays at the same place in the line's text, after a box that was added.
  view.dispatch({ changes, userEvent: "input.toggle", scrollIntoView: true });
  return true;
}

export const toggleTask = (view: EditorView) => eachLine(view, toggleMarkdownTask);
export const toggleTodoDone = (view: EditorView) => eachLine(view, (l) => toggleTodoTxt(l));

const marks = {
  done: Decoration.mark({ class: "cm-todo-done" }),
  priority: Decoration.mark({ class: "cm-todo-pri" }),
  project: Decoration.mark({ class: "cm-todo-project" }),
  context: Decoration.mark({ class: "cm-todo-context" }),
  due: Decoration.mark({ class: "cm-todo-due" }),
  date: Decoration.mark({ class: "cm-todo-date" }),
  tag: Decoration.mark({ class: "cm-todo-tag" }),
};

function build(view: EditorView): DecorationSet {
  const b = new RangeSetBuilder<Decoration>();
  for (const { from, to } of view.visibleRanges) {
    for (let pos = from; pos <= to; ) {
      const line = view.state.doc.lineAt(pos);
      // Very long lines are not a to-do list; they are left plain.
      if (line.length <= 2000) for (const t of todoTokens(line.text)) b.add(line.from + t.from, line.from + t.to, marks[t.type]);
      pos = line.to + 1;
    }
  }
  return b.finish();
}

const todoHighlight = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = build(view);
    }
    update(u: ViewUpdate) {
      if (u.docChanged || u.viewportChanged) this.decorations = build(u.view);
    }
  },
  { decorations: (v) => v.decorations },
);

const todoTheme = EditorView.baseTheme({
  ".cm-todo-done": { color: "var(--text-3)", textDecoration: "line-through" },
  ".cm-todo-pri": { color: "var(--accent)", fontWeight: "600" },
  ".cm-todo-project": { color: "var(--k-csv, #2f855a)" },
  ".cm-todo-context": { color: "var(--k-pptx, #b7791f)" },
  ".cm-todo-due": { color: "var(--danger, #c53030)", fontWeight: "600" },
  ".cm-todo-date, .cm-todo-tag": { color: "var(--text-3)" },
});

/** Colours for a todo.txt list. */
export const todoTxt: Extension = [todoHighlight, todoTheme];
