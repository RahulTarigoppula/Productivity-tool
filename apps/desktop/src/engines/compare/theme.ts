import { EditorView } from "@codemirror/view";

/** Colours of the Compare view, from the app's tokens (light and dark): the left side's changed
 *  lines are reddish (removed), the right side's greenish (added), with the changed words inside
 *  them marked more strongly. The merge view's own colours are more specific (they target its
 *  light and dark modes), so these rules name the merge view's containers too. */
const M = ".cm-mergeView .cm-mergeViewEditor &";
const U = ".cm-mergeView.compare-unified &";

export const compareTheme = EditorView.theme({
  ".cm-content": { padding: "6px 0 28px" },
  ".cm-lineNumbers .cm-gutterElement": { padding: "0 8px 0 10px", minWidth: "38px" },
  [`${M}.cm-merge-a .cm-changedLine`]: { backgroundColor: "var(--diff-del-line)" },
  [`${M}.cm-merge-b .cm-changedLine`]: { backgroundColor: "var(--diff-add-line)" },
  [`${M}.cm-merge-a .cm-changedText`]: { background: "var(--diff-del-word)", borderRadius: "2px" },
  [`${M}.cm-merge-b .cm-changedText`]: { background: "var(--diff-add-word)", borderRadius: "2px" },
  // Syntax colours would fall below 4.5:1 on the stronger tint: changed words are in the body colour.
  [`${M} .cm-changedText, ${M} .cm-changedText *`]: { color: "var(--text)" },
  [`${M} .cm-changeGutter`]: { width: "4px", paddingLeft: "0", marginRight: "2px" },
  [`${M}.cm-merge-a .cm-changedLineGutter`]: { background: "var(--danger)" },
  [`${M}.cm-merge-b .cm-changedLineGutter`]: { background: "var(--ok)" },
  // Where one side has lines the other does not, the gap on the other side is hatched.
  ".cm-mergeSpacer": {
    backgroundImage: "repeating-linear-gradient(-45deg, var(--diff-gap) 0 1px, transparent 1px 7px)",
  },
  [`${M} .cm-collapsedLines`]: {
    background: "var(--surface-2)",
    color: "var(--text-2)",
    fontFamily: "var(--font-ui)",
    fontSize: "12.5px",
    padding: "4px 10px",
    borderBlock: "1px solid var(--border)",
  },
  [`${M} .cm-collapsedLines:hover`]: { background: "var(--hover)", color: "var(--text)" },
  // One column (phone width): the left side's lines show inside the right side's, struck through.
  [`${U}.cm-merge-b .cm-changedLine`]: { backgroundColor: "var(--diff-add-line)" },
  [`${U}.cm-merge-b .cm-changedText`]: { background: "var(--diff-add-word)", borderRadius: "2px", color: "var(--text)" },
  [`${U} .cm-deletedChunk`]: { backgroundColor: "var(--diff-del-line)", paddingLeft: "6px" },
  [`${U} .cm-deletedChunk .cm-deletedText`]: { background: "var(--diff-del-word)", borderRadius: "2px", color: "var(--text)" },
  [`${U} .cm-deletedChunk del`]: { textDecorationColor: "color-mix(in srgb, var(--danger) 70%, transparent)" },
  [`${U} .cm-changeGutter`]: { width: "4px", paddingLeft: "0", marginRight: "2px" },
  [`${U}.cm-merge-b .cm-changedLineGutter`]: { background: "var(--ok)" },
  [`${U} .cm-deletedLineGutter`]: { background: "var(--danger)" },
  [`${U} .cm-collapsedLines`]: {
    background: "var(--surface-2)",
    color: "var(--text-2)",
    fontFamily: "var(--font-ui)",
    fontSize: "12.5px",
    padding: "4px 10px",
    borderBlock: "1px solid var(--border)",
  },
  [`${U} .cm-chunkButtons`]: { position: "absolute", insetInlineEnd: "6px", marginTop: "2px" },
  [`${U} .cm-chunkButtons button.compare-revert`]: {
    border: "1px solid var(--border-strong)", borderRadius: "6px", background: "var(--surface)", color: "var(--text)",
    font: "500 12px var(--font-ui)", padding: "2px 8px", minHeight: "24px", cursor: "default",
  },
  [`${U} .cm-chunkButtons button.compare-revert:focus-visible`]: { outline: "2px solid var(--accent)", outlineOffset: "1px" },
});
