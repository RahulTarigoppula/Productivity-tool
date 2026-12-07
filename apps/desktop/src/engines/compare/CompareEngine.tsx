/** The Compare view: two texts side by side (CodeMirror's merge view) with changed lines and words
 *  marked, one scroll for both, next and previous change, and editing of either side that can be
 *  saved back to its file. What each side shows comes from app/compare.ts. */
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { EditorState, Compartment, type Extension, type Text } from "@codemirror/state";
import { EditorView, keymap, lineNumbers, highlightActiveLineGutter, highlightSpecialChars, drawSelection } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentWithTab, undo, redo } from "@codemirror/commands";
import { syntaxHighlighting } from "@codemirror/language";
import { search, searchKeymap, openSearchPanel, highlightSelectionMatches } from "@codemirror/search";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { MergeView, unifiedMergeView, getChunks, type Chunk } from "@codemirror/merge";
import { ArrowDown, ArrowUp, ArrowLeftRight, FoldVertical, WrapText, Lock } from "lucide-react";
import type { EngineHost, Command, ToolbarItem } from "../../app/editor-api";
import { compareSpec, registerCompareControl, swapCompare, type SideName, type CompareSide } from "../../app/compare";
import { useStore, getState } from "../../app/store";
import { ask } from "../../app/dialogs";
import { openPalette } from "../../app/commands";
import { decodeText, decodeTextRaw, encodeText, canEncode, describeFormat, type TextFormat } from "../../lib/textcodec";
import { csvBreaks, withCsvBreaks, type CsvBreaks } from "../../lib/csv";
import { extname } from "../../lib/paths";
import { summarize, countText, breakdownText, chunkAt, nextChunk, unifiedDiff, type DiffSummary } from "../../lib/diff";
import { baseTheme, highlight } from "../text/theme";
import { detectLanguage, loadLanguage } from "../text/language";
import { KindIcon } from "../../shell/icons";
import { compareTheme } from "./theme";

/** Above this, neither side gets syntax colours (keeps typing and scrolling smooth). */
const NO_SYNTAX = 1_000_000;
const SIDES: SideName[] = ["left", "right"];
/** Narrower than this, the two texts are shown as one, the left side's lines inside the right's. */
const NARROW = "(max-width: 599px)";

/** What the view needs of the two editors, side by side or as one. In the one-column view the left
 *  side's editor is not shown: its text is drawn inside the right side's, where it differs. */
interface Merge {
  a: EditorView;
  b: EditorView;
  dom: HTMLElement;
  readonly chunks: readonly Chunk[];
  collapse(on: boolean): void;
  destroy(): void;
}
const PHRASES = {
  Find: "Find",
  Replace: "Replace with",
  next: "Next",
  previous: "Previous",
  all: "Select all",
  "match case": "Match case",
  "by word": "Whole words",
  regexp: "Pattern",
  replace: "Replace",
  "replace all": "Replace all",
  close: "Close",
  "$ unchanged lines": "$ unchanged lines (click to show)",
};

function Head({ side, which, dirty }: { side: CompareSide; which: SideName; dirty: boolean }) {
  return (
    <div className={`compare-head ${which}`}>
      <KindIcon kind={side.kind} name={side.label} />
      <span className="name" title={side.path ?? side.label}>
        <span className="sr-only">{which === "left" ? "Left: " : "Right: "}</span>
        {side.label}
      </span>
      {dirty && (
        <span className="dirty-dot" title="Unsaved changes">
          <span className="sr-only">, unsaved changes</span>
        </span>
      )}
      <span className="detail" title={side.detail}>{side.detail}</span>
      {side.readonlyReason && (
        <span className="ro" title={side.readonlyReason}>
          <Lock aria-hidden /> Read-only<span className="sr-only">: {side.readonlyReason}</span>
        </span>
      )}
    </div>
  );
}

export default function CompareEngine({ host }: { host: EngineHost }) {
  const spec = compareSpec(host.tabId);
  const ref = useRef<HTMLDivElement>(null);
  const viewsRef = useRef<{ a: EditorView; b: EditorView } | null>(null);
  const font = useRef(new Compartment());
  const zoomRef = useRef(0);
  const fontSize = useStore((s) => s.settings.fontSize);
  const [headHost, setHeadHost] = useState<HTMLElement | null>(null);
  const [dirty, setDirty] = useState({ left: false, right: false });
  const [same, setSame] = useState<string | null>(null);
  // Swapping sides or going to and from phone width builds the view again; unsaved edits of each
  // side are carried over (see the effect's cleanup), and so are wrap and hidden unchanged lines.
  const [gen, setGen] = useState(0);
  const [narrow, setNarrow] = useState(() => window.matchMedia(NARROW).matches);
  useEffect(() => {
    const mq = window.matchMedia(NARROW);
    const on = () => setNarrow(mq.matches);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  const carry = useRef<Partial<Record<SideName, string>>>({});
  const swapping = useRef(false);
  const prefs = useRef({ wrapOn: true, collapsed: false });
  const hasRevert = !!spec && (!spec.left.readonlyReason || !spec.right.readonlyReason);
  // A compared file renamed elsewhere: the names above the sides follow.
  const [, setRenamed] = useState(0);
  useEffect(() => {
    const on = (e: Event) => {
      if ((e as CustomEvent<string>).detail === host.tabId) setRenamed((n) => n + 1);
    };
    window.addEventListener("app:compare-changed", on);
    return () => window.removeEventListener("app:compare-changed", on);
  }, [host.tabId]);

  useEffect(() => {
    if (!spec || !ref.current) return;
    const decoded = { left: decodeText(spec.left.bytes), right: decodeText(spec.right.bytes) };
    const format: Record<SideName, TextFormat> = { left: decoded.left.format, right: decoded.right.format };
    const readOnly = { left: !!spec.left.readonlyReason, right: !!spec.right.readonlyReason };
    // A CSV side keeps its line breaks by role when saved: rows end as they did and line breaks
    // inside quoted values stay as they were (Excel: CRLF rows, LF in cells), not all made one style.
    const csvOf = (side: SideName): CsvBreaks | null => {
      if (spec[side].kind !== "csv" || !spec[side].bytes.includes(13)) return null;
      return csvBreaks(decodeTextRaw(spec[side].bytes).raw, extname(spec[side].label));
    };
    const csv: Record<SideName, CsvBreaks | null> = { left: csvOf("left"), right: csvOf("right") };
    /** The side's text as bytes in the given format, with its line breaks as described above. */
    const encodeSide = (side: SideName, text: string, f: TextFormat) => {
      const b = csv[side];
      return b ? encodeText(withCsvBreaks(text, b), { ...f, eol: "\n" }) : encodeText(text, f);
    };
    /** Whether saving would change line breaks the file had (styles mixed in one role). */
    const mixedEol = (side: SideName) => (csv[side] ? csv[side]!.mixed : format[side].mixedEol);
    const eolName = (e: string) => (e === "\r\n" ? "Windows (CRLF)" : e === "\r" ? "old Mac (CR)" : "Unix (LF)");
    const big = Math.max(decoded.left.text.length, decoded.right.text.length) > NO_SYNTAX;
    const wrap = new Compartment();
    const lang = new Compartment();
    let wrapOn = prefs.current.wrapOn;
    let collapsed = prefs.current.collapsed;
    const collapseConf = (on: boolean) => (on ? { margin: 3, minSize: 6 } : undefined);
    /** The side the keyboard was last on: navigation, find and undo work there. In the one-column
     *  view only the right side is shown. */
    let focused: SideName = readOnly.right && !readOnly.left && !narrow ? "left" : "right";
    const carried = carry.current;
    carry.current = {};
    const dirtyNow = { left: false, right: false };
    const baseline = {} as Record<SideName, Text>;
    const lastSerialized: Partial<Record<SideName, Text>> = {};
    let statusTimer = 0;
    const scheduleStatus = () => {
      clearTimeout(statusTimer);
      statusTimer = window.setTimeout(updateStatus, 60);
    };
    const checkDirty = (side: SideName, doc: Text) => {
      const d = !doc.eq(baseline[side]);
      if (d === dirtyNow[side]) return;
      dirtyNow[side] = d;
      setDirty({ ...dirtyNow });
      host.setDirty(dirtyNow.left || dirtyNow.right);
    };

    const editor = (side: SideName): Extension[] => [
      lineNumbers(),
      highlightActiveLineGutter(),
      highlightSpecialChars(),
      history(),
      drawSelection(),
      big ? [] : highlightSelectionMatches(),
      syntaxHighlighting(highlight),
      search({ top: true }),
      EditorState.phrases.of(PHRASES),
      EditorState.readOnly.of(readOnly[side]),
      EditorView.contentAttributes.of({
        "aria-label": `${side === "left" ? "Left" : "Right"}: ${spec[side].label}${readOnly[side] ? ", read-only" : ""}`,
        ...(readOnly[side] ? { "aria-readonly": "true" } : {}),
      }),
      // A read-only side leaves Tab to move on; an editable one indents, as the editor does.
      keymap.of([...defaultKeymap, ...searchKeymap, ...historyKeymap, ...(readOnly[side] ? [] : [indentWithTab])]),
      baseTheme,
      compareTheme,
      font.current.of(EditorView.theme({ ".cm-scroller": { fontSize: `${getState().settings.fontSize}px` } })),
      wrap.of(wrapOn ? EditorView.lineWrapping : []),
      lang.of([]),
      EditorView.updateListener.of((u) => {
        if (u.focusChanged && u.view.hasFocus) focused = side;
        if (u.docChanged) {
          checkDirty(side, u.state.doc);
          // Unsaved edits are kept for recovery, as in any document.
          if (dirtyNow.left || dirtyNow.right) host.changed();
        }
        if (u.docChanged || u.selectionSet || u.focusChanged) scheduleStatus();
      }),
    ];

    const revertLabel = readOnly.right ? "Copy this change to the left side" : "Copy this change to the right side";
    let mv: Merge;
    if (!narrow) {
      const m = new MergeView({
        a: { doc: decoded.left.text, extensions: editor("left") },
        b: { doc: decoded.right.text, extensions: editor("right") },
        parent: ref.current,
        gutter: true,
        highlightChanges: true,
        collapseUnchanged: collapseConf(collapsed),
        revertControls: hasRevert ? (readOnly.right ? "b-to-a" : "a-to-b") : undefined,
        renderRevertControl: () => {
          const b = document.createElement("button");
          b.type = "button";
          b.className = "compare-revert";
          b.title = revertLabel;
          b.setAttribute("aria-label", revertLabel);
          b.textContent = readOnly.right ? "←" : "→";
          return b;
        },
        // No scan limit: with one, changes spread over a long file come out as one block from the
        // first change to the last. A time limit keeps very different texts from taking long instead.
        diffConfig: { timeout: 2000 },
      });
      // While typing, only the changed stretch is compared again; it must never hold up a key press.
      m.reconfigure({ diffConfig: { timeout: 250 } });
      mv = { a: m.a, b: m.b, dom: m.dom, get chunks() { return m.chunks; }, collapse: (on) => m.reconfigure({ collapseUnchanged: collapseConf(on) }), destroy: () => m.destroy() };
      baseline.left = mv.a.state.doc;
      baseline.right = mv.b.state.doc;
    } else {
      // One column: the right side, with the left side's lines shown where they differ.
      const a = new EditorView({ state: EditorState.create({ doc: decoded.left.text, extensions: editor("left") }) });
      baseline.left = a.state.doc;
      if (carried.left != null) a.dispatch({ changes: { from: 0, to: a.state.doc.length, insert: carried.left } });
      const unified = new Compartment();
      const restore = "Put the left side's text back here";
      const conf = (on: boolean) =>
        unifiedMergeView({
          original: a.state.doc,
          gutter: true,
          highlightChanges: true,
          syntaxHighlightDeletions: !big,
          collapseUnchanged: collapseConf(on),
          diffConfig: { timeout: 1000 },
          // One button per change, where the right side can be edited: back to the left side's text.
          mergeControls: (type, action) => {
            if (type === "accept" || readOnly.right) {
              const none = document.createElement("span");
              none.hidden = true;
              return none;
            }
            const b = document.createElement("button");
            b.type = "button";
            b.className = "compare-revert";
            b.title = restore;
            b.setAttribute("aria-label", restore);
            b.textContent = "Use left";
            b.onmousedown = action;
            // From the keyboard (Enter or Space) there is no mouse press.
            b.onclick = (e) => e.detail === 0 && action(e);
            return b;
          },
        });
      const dom = document.createElement("div");
      dom.className = "cm-mergeView compare-unified";
      ref.current.appendChild(dom);
      const b = new EditorView({ parent: dom, state: EditorState.create({ doc: decoded.right.text, extensions: [editor("right"), unified.of(conf(collapsed))] }) });
      baseline.right = b.state.doc;
      mv = {
        a,
        b,
        dom,
        get chunks() {
          return getChunks(b.state)?.chunks ?? [];
        },
        collapse: (on) => b.dispatch({ effects: unified.reconfigure(conf(on)) }),
        destroy: () => {
          b.destroy();
          a.destroy();
          dom.remove();
        },
      };
    }
    viewsRef.current = { a: mv.a, b: mv.b };
    const view = (side: SideName) => (side === "left" ? mv.a : mv.b);
    // Unsaved edits from before the view was built again.
    for (const side of SIDES) {
      const t = carried[side];
      const v = view(side);
      if (t != null && (side === "right" || !narrow) && t !== v.state.doc.toString()) v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: t } });
    }

    // The two names sit at the top of the shared scroll, so they line up with their sides.
    const head = document.createElement("div");
    head.className = "compare-heads";
    mv.dom.prepend(head);
    setHeadHost(head);

    // Colours for code and notes, by the right side's name (both sides are usually the same kind).
    if (!big) {
      const kind = spec.right.kind === "markdown" || spec.left.kind === "markdown" ? "markdown" : spec.right.kind;
      if (kind === "markdown") {
        const md = markdown({ base: markdownLanguage });
        for (const v of [mv.a, mv.b]) v.dispatch({ effects: lang.reconfigure(md) });
      } else if (kind === "text") {
        const desc = detectLanguage(spec.right.label, decoded.right.text.slice(0, 200).split("\n")[0] ?? "");
        void loadLanguage(desc).then((l) => {
          if (l && viewsRef.current?.a === mv.a) for (const v of [mv.a, mv.b]) v.dispatch({ effects: lang.reconfigure(l) });
        });
      }
    }

    let lastSummary: DiffSummary | null = null;
    function updateStatus() {
      const chunks = mv.chunks;
      const sum = summarize(chunks);
      const v = view(focused);
      const head = v.state.selection.main.head;
      const at = chunkAt(chunks, focused === "left" ? "a" : "b", head);
      const line = v.state.doc.lineAt(head);
      // One spoken item: the number of changes, or which change the cursor is on.
      const where = at >= 0 ? `Change ${at + 1} of ${sum.total}` : countText(sum);
      host.setStatus([
        // At phone width only the number of changes shows (at the right, where there is room).
        { id: "changes", text: where, title: breakdownText(sum) || "The two texts are the same", live: true, ...(narrow ? { align: "right" as const } : {}) },
        ...(sum.total ? [{ id: "kinds", text: breakdownText(sum), title: `What ${spec!.right.label} (right) has compared with ${spec!.left.label} (left)` }] : []),
        { id: "pos", text: `${focused === "left" ? "Left" : "Right"}: line ${line.number}, column ${head - line.from + 1}`, onClick: () => openPalette(":") },
      ]);
      if (!lastSummary || lastSummary.total !== sum.total) {
        lastSummary = sum;
        if (sum.total) setSame(null);
        else {
          const fa = describeFormat(format.left), fb = describeFormat(format.right);
          const differ = [fa.encoding !== fb.encoding ? "text format" : "", fa.eol !== fb.eol ? "line endings" : ""].filter(Boolean).join(" and ");
          setSame(differ ? `The texts are the same. The files differ only in their ${differ} (${fa.encoding}, ${fa.eol} and ${fb.encoding}, ${fb.eol}).` : "The two texts are the same.");
        }
      }
    }

    /** Moves to the next or previous change on the side the keyboard is on, and shows it in the middle. */
    function go(dir: 1 | -1) {
      const side = focused === "left" ? "a" : "b";
      const v = view(focused);
      const r = nextChunk(mv.chunks, side, v.state.selection.main.head, dir);
      if (!r) {
        v.focus();
        updateStatus();
        return;
      }
      const c = mv.chunks[r.index];
      const pos = Math.min(side === "a" ? c.fromA : c.fromB, v.state.doc.length);
      const other = focused === "left" ? mv.b : mv.a;
      const otherPos = Math.min(side === "a" ? c.fromB : c.fromA, other.state.doc.length);
      other.dispatch({ selection: { anchor: otherPos } });
      v.dispatch({ selection: { anchor: pos }, effects: EditorView.scrollIntoView(pos, { y: "center" }), userEvent: "select.byChunk" });
      v.focus();
      // Said at once (not after the usual pause): "Change 1 of 3" also tells when it went round.
      clearTimeout(statusTimer);
      updateStatus();
    }

    function toggleCollapse() {
      collapsed = prefs.current.collapsed = !collapsed;
      mv.collapse(collapsed);
      setToolbar();
    }
    function toggleWrap() {
      wrapOn = prefs.current.wrapOn = !wrapOn;
      for (const v of [mv.a, mv.b]) v.dispatch({ effects: wrap.reconfigure(wrapOn ? EditorView.lineWrapping : []) });
      setToolbar();
    }
    function setToolbar() {
      const t = (id: string, label: string, icon: React.ReactNode, run: () => void, group: string, extra: Partial<ToolbarItem> = {}): ToolbarItem => ({ id, label, icon, run, group, ...extra });
      host.setToolbar([
        t("prev", "Previous change", <ArrowUp />, () => go(-1), "nav", { shortcut: "Shift+F7", text: "Previous" }),
        t("next", "Next change", <ArrowDown />, () => go(1), "nav", { shortcut: "F7", text: "Next" }),
        t("collapse", "Hide unchanged lines", <FoldVertical />, toggleCollapse, "view", { active: collapsed }),
        t("wrap", "Wrap long lines", <WrapText />, toggleWrap, "view", { active: wrapOn }),
        t("swap", "Swap sides", <ArrowLeftRight />, swap, "swap", { text: "Swap sides" }),
      ]);
    }
    setToolbar();

    /** The left side goes right and the right side left; unsaved edits stay with their files. */
    function swap() {
      swapping.current = true;
      swapCompare(host.tabId);
      setGen((g) => g + 1);
    }

    const commands: Command[] = [
      { id: "compare.swap", title: "Swap sides", group: "Compare", run: swap },
      { id: "compare.next", title: "Next change", group: "Compare", shortcut: "F7", run: () => go(1) },
      { id: "compare.prev", title: "Previous change", group: "Compare", shortcut: "Shift+F7", run: () => go(-1) },
      { id: "compare.collapse", title: "Hide or show unchanged lines", group: "Compare", run: toggleCollapse },
      { id: "compare.wrap", title: "Wrap long lines", group: "View", run: toggleWrap },
      { id: "compare.undo", title: "Undo", group: "Edit", shortcut: "Ctrl+Z", run: () => (undo(view(focused)), view(focused).focus()) },
      { id: "compare.redo", title: "Redo", group: "Edit", shortcut: "Ctrl+Y", run: () => (redo(view(focused)), view(focused).focus()) },
      { id: "compare.find", title: "Find", group: "Edit", shortcut: "Ctrl+F", run: () => openSearchPanel(view(focused)) },
    ];

    const sideName = (s: CompareSide) => (s.note ? `${s.label} (${s.note})` : s.path ?? s.label);
    host.register({
      // Export and copies use the right side, the one being worked on.
      async serialize() {
        const text = mv.b.state.doc.toString();
        return encodeSide("right", text, canEncode(text, format.right.encoding) ? format.right : { ...format.right, encoding: "utf-8", bom: false });
      },
      focus: () => view(focused).focus(),
      find: () => openSearchPanel(view(focused)),
      undo: () => (undo(view(focused)), view(focused).focus()),
      redo: () => (redo(view(focused)), view(focused).focus()),
      zoom: (d) => {
        zoomRef.current = d === 0 ? 0 : Math.max(-6, Math.min(16, zoomRef.current + d * 2));
        const theme = EditorView.theme({ ".cm-scroller": { fontSize: `${getState().settings.fontSize + zoomRef.current}px` } });
        for (const v of [mv.a, mv.b]) v.dispatch({ effects: font.current.reconfigure(theme) });
      },
      goTo: (loc) => {
        const v = view(focused);
        const n = Math.max(1, Math.min(v.state.doc.lines, parseInt(loc, 10) || 1));
        const line = v.state.doc.line(n);
        v.dispatch({ selection: { anchor: line.from }, effects: EditorView.scrollIntoView(line.from, { y: "center" }) });
        v.focus();
      },
      getText: () => mv.b.state.doc.toString(),
      commands: () => commands,
      exportFormats: () => [{ ext: "diff", label: "Differences (.diff)" }],
      convert: async () => new TextEncoder().encode(unifiedDiff(mv.a.state.doc.toString(), mv.b.state.doc.toString(), mv.chunks, sideName(spec.left), sideName(spec.right))),
    });

    const unregister = registerCompareControl(host.tabId, {
      dirtySides: () => SIDES.filter((s) => dirtyNow[s]),
      async serializeSide(side) {
        const doc = view(side).state.doc;
        const text = doc.toString();
        let f = format[side];
        if (mixedEol(side)) {
          const b = csv[side];
          const style = b ? `${eolName(b.row)} line endings between rows${b.cell !== b.row ? ` and ${eolName(b.cell)} inside values` : ""}` : `${eolName(f.eol)} line endings`;
          const choice = await ask(
            `${spec[side].label} mixes line-ending styles`,
            `Saving uses ${style} throughout, instead of the mix the file has now.`,
            ["Save", "Cancel"],
          );
          if (choice !== "Save") throw new Error("Save cancelled.");
          if (b) b.mixed = false;
          format[side] = f = { ...f, mixedEol: false };
        }
        if (!canEncode(text, f.encoding)) {
          const choice = await ask(
            `Some characters can't be saved as ${describeFormat(f).encoding}`,
            `${spec[side].label} uses an older text format that cannot hold some of the characters in it now. Saving as UTF-8 keeps them, but programs that expect the old format may show accented letters differently.`,
            ["Save as UTF-8", "Cancel"],
          );
          if (choice !== "Save as UTF-8") throw new Error("Save cancelled.");
          f = format[side] = { ...f, encoding: "utf-8", bom: false };
        }
        lastSerialized[side] = doc;
        return encodeSide(side, text, f);
      },
      copySide(side) {
        const text = view(side).state.doc.toString();
        return encodeSide(side, text, canEncode(text, format[side].encoding) ? format[side] : { ...format[side], encoding: "utf-8", bom: false });
      },
      markSideSaved(side) {
        const doc = lastSerialized[side];
        if (!doc) return;
        lastSerialized[side] = undefined;
        baseline[side] = doc;
        format[side] = { ...format[side], mixedEol: false };
        checkDirty(side, view(side).state.doc);
      },
    });

    updateStatus();
    // The keyboard starts on the side that can be edited, at the first change.
    if (mv.chunks.length) {
      const c = mv.chunks[0];
      const v = view(focused);
      v.dispatch({ selection: { anchor: Math.min(focused === "left" ? c.fromA : c.fromB, v.state.doc.length) } });
      requestAnimationFrame(() => v.dispatch({ effects: EditorView.scrollIntoView(v.state.selection.main.head, { y: "center" }) }));
      updateStatus();
    }
    // The keyboard goes to that side once the view is shown (F7 and typing work at once), unless
    // something else has it meanwhile (a dialog, the palette, a field).
    const focusRaf = requestAnimationFrame(() => {
      if (getState().activeId !== host.tabId) return;
      const a = document.activeElement as HTMLElement | null;
      const elsewhere = a && a !== document.body && !a.closest(".tabrow, .toolbar, section.doc-pane[hidden]") && !ref.current?.contains(a);
      if (!elsewhere) view(focused).focus();
    });

    return () => {
      cancelAnimationFrame(focusRaf);
      // Edits not saved yet go to the view built next (swapped sides, or another width).
      const keep: Partial<Record<SideName, string>> = {};
      for (const side of SIDES) if (dirtyNow[side]) keep[side] = view(side).state.doc.toString();
      carry.current = swapping.current ? { left: keep.right, right: keep.left } : keep;
      swapping.current = false;
      clearTimeout(statusTimer);
      unregister();
      viewsRef.current = null;
      setHeadHost(null);
      mv.destroy();
    };
    // One merge view per mount, swap or change of width; the font size is applied below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gen, narrow]);

  useEffect(() => {
    const v = viewsRef.current;
    if (!v) return;
    const theme = EditorView.theme({ ".cm-scroller": { fontSize: `${fontSize + zoomRef.current}px` } });
    for (const x of [v.a, v.b]) x.dispatch({ effects: font.current.reconfigure(theme) });
  }, [fontSize]);

  if (!spec) {
    return (
      <div className="center-note">
        <h3>This comparison is no longer available</h3>
        <div>Close this tab and compare the files again.</div>
      </div>
    );
  }
  return (
    <div className={`compare-view ${hasRevert && !narrow ? "with-revert" : ""} ${narrow ? "unified" : ""}`} ref={ref}>
      {headHost &&
        createPortal(
          <>
            <Head side={spec.left} which="left" dirty={dirty.left} />
            {hasRevert && !narrow && <span className="compare-gap" aria-hidden />}
            <Head side={spec.right} which="right" dirty={dirty.right} />
            {same && <div className="compare-same" role="note">{same}</div>}
          </>,
          headHost,
        )}
    </div>
  );
}
