/** The "/" menu in notes: type "/" at the start of a line (or after a space) and choose what to
 *  insert — a heading, a list, a task, a table, a code block, a quote, a divider, a link or today's
 *  date — with the arrow keys and Enter, or the mouse. Typing more letters narrows the list
 *  ("/tab" → Table, "/h1" → Heading 1). It only inserts plain Markdown, the same as the toolbar. */
import type { Completion, CompletionContext, CompletionResult } from "@codemirror/autocomplete";
import type { EditorView } from "@codemirror/view";
import { insertBlock, insertLink, setHeading, toggleLinePrefix } from "./markdownCommands";

interface SlashItem {
  label: string;
  detail: string;
  /** Other words people type for it (as in Notion and Obsidian). */
  also?: string;
  run: (view: EditorView) => void;
}

const ITEMS: SlashItem[] = [
  { label: "Heading 1", detail: "Big section title", also: "h1 title", run: (v) => setHeading(v, 1) },
  { label: "Heading 2", detail: "Section title", also: "h2 subtitle", run: (v) => setHeading(v, 2) },
  { label: "Heading 3", detail: "Smaller title", also: "h3", run: (v) => setHeading(v, 3) },
  { label: "Bulleted list", detail: "A simple list", also: "bullet ul unordered", run: (v) => toggleLinePrefix(v, "- ") },
  { label: "Numbered list", detail: "1, 2, 3…", also: "ol ordered numbers", run: (v) => toggleLinePrefix(v, "1. ") },
  { label: "Task", detail: "A box to tick off", also: "todo to-do check checkbox checklist", run: (v) => toggleLinePrefix(v, "- [ ] ") },
  { label: "Table", detail: "Rows and columns", also: "grid", run: (v) => insertBlock(v, "| Column | Column |\n| --- | --- |\n|  |  |\n", 2, 6) },
  { label: "Quote", detail: "Set text apart", also: "blockquote callout", run: (v) => toggleLinePrefix(v, "> ") },
  { label: "Code block", detail: "Code in a box", also: "snippet pre", run: (v) => insertBlock(v, "```\n\n```\n", 4) },
  { label: "Divider", detail: "A line across", also: "hr line separator rule", run: (v) => insertBlock(v, "---\n") },
  { label: "Link", detail: "To a page or a file", also: "url href", run: (v) => insertLink(v) },
  {
    label: "Today's date",
    detail: "",
    also: "date now today",
    run: (v) => {
      const text = todayText();
      v.dispatch(v.state.replaceSelection(text));
    },
  },
];

const todayText = () => new Date().toLocaleDateString(undefined, { day: "numeric", month: "long", year: "numeric" });

/** Completion source: active only right after a "/" at the start of a word. The list is filtered
 *  by the editor itself as one types on ("/tab" → Table), at once, so a quick "/task" then Enter
 *  always picks Task (re-asking this source left the list briefly out of date). */
export function slashCompletions(context: CompletionContext): CompletionResult | null {
  const m = context.matchBefore(/(?:^|\s)\/[\w' ]{0,20}$/);
  if (!m) return null;
  const slash = m.from + m.text.indexOf("/");
  const options: Completion[] = ITEMS.map((it, i) => ({
    // The editor matches typed letters against the label, so the extra words go in it ("/todo"
    // finds Task) while only the name is shown.
    label: it.also ? `${it.label} ${it.also}` : it.label,
    displayLabel: it.label,
    detail: it.detail || todayText(),
    boost: -i,
    apply: (view: EditorView, _c: Completion, _from: number, to: number) => {
      // Remove the typed "/…" first, then insert.
      view.dispatch({ changes: { from: slash, to, insert: "" }, selection: { anchor: slash } });
      it.run(view);
      view.focus();
    },
  }));
  return { from: slash + 1, to: context.pos, options, validFor: /^[\w' ]*$/ };
}
