import { useEffect, useRef, useState } from "react";
import { EditorState, Compartment, Prec, type Text } from "@codemirror/state";
import {
  EditorView, keymap, lineNumbers, highlightActiveLineGutter, highlightSpecialChars, drawSelection, dropCursor,
  rectangularSelection, crosshairCursor, highlightActiveLine, placeholder,
} from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentWithTab, undo, redo } from "@codemirror/commands";
import { indentOnInput, syntaxHighlighting, bracketMatching, foldGutter, foldKeymap, indentUnit, syntaxTree, LanguageDescription } from "@codemirror/language";
import { searchKeymap, highlightSelectionMatches, openSearchPanel, search } from "@codemirror/search";
import { autocompletion, completionKeymap, closeBrackets, closeBracketsKeymap } from "@codemirror/autocomplete";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { Bold, Italic, Heading1, Heading2, List, ListOrdered, ListTodo, Link2, Code, Quote, Table, Columns2, WrapText, Minus, WandSparkles, Search, CornerDownRight } from "lucide-react";
import type { EngineHost, ToolbarItem, OutlineItem, Command } from "../../app/editor-api";
import { decodeText, encodeText, describeFormat, canEncode, type TextFormat } from "../../lib/textcodec";
import { useStore, getState } from "../../app/store";
import { baseTheme, proseTheme, highlight } from "./theme";
import { livePreview, livePreviewTheme } from "./livePreview";
import { toggleWrap, setHeading, toggleLinePrefix, insertLink, insertBlock, exitListOnEmptyItem, tableNextCell, tableEnter, noteIndent } from "./markdownCommands";
import { detectLanguage, loadLanguage, ALL_LANGUAGES, detectIndent } from "./language";
import { MarkdownPreview } from "./MarkdownPreview";
import { slashCompletions } from "./slashCommands";
import { toggleTask, toggleTodoDone, todoTxt } from "./tasks";
import { isTodoTxtName } from "../../lib/notes/tasks";
import { TEXT_TOOLS, toolDone, type TextTool } from "../../lib/textTools";
import { selectionBar } from "./selectionBar";
import { stickyNote, stickyColour, setStickyColour, toggleSticky, STICKY_COLOURS, STICKY_NAMES, type StickyColour } from "./sticky";
import { platform } from "../../platform";
import { documentFolder, relative, resolveDocumentRef } from "../../lib/paths";
import { openMenu } from "../../shell/Menu";
import { openPalette, openPicker } from "../../app/commands";

const LARGE = 5_000_000;
/** Above this, a note is not parsed as Markdown while typing (re-parsing 1.5 MB on every key made
 *  typing lag): it is edited as plain text, and its headings are listed from their # marks. */
const HEAVY_MD = 1_500_000;
const defaultEol = (): TextFormat["eol"] => (navigator.userAgent.includes("Windows") ? "\r\n" : "\n");

const WORD = /[\p{L}\p{N}][\p{L}\p{N}'’_-]*/gu;

/** The find bar with the cursor in "Replace with". */
function openReplace(view: EditorView): boolean {
  openSearchPanel(view);
  // The panel is usually drawn at once; if not, on the next frame.
  const focus = () => {
    const input = view.dom.querySelector<HTMLInputElement>(".cm-search input[name=replace]");
    input?.focus();
    return !!input;
  };
  if (!focus()) requestAnimationFrame(focus);
  return true;
}

/** A very long paragraph packed with emphasis or link marks (thousands of unmatched * _ [ ):
 *  formatting it takes the Markdown parser minutes, so such a note is shown as plain text. */
function denseMarkers(text: string): boolean {
  if (text.length < 20_000) return false;
  for (let start = 0; start < text.length; ) {
    let end = text.indexOf("\n\n", start);
    if (end < 0) end = text.length;
    if (end - start > 20_000) {
      let marks = 0;
      for (let i = start; i < end; i++) {
        const c = text.charCodeAt(i);
        if ((c === 42 || c === 95 || c === 91) && ++marks > 2000) return true;
      }
    }
    start = end + 2;
  }
  return false;
}

/** Whether a character occurs at least `count` times (stops counting as soon as it does). */
function manyOf(text: string, ch: string, count: number): boolean {
  for (let i = text.indexOf(ch), n = 0; i >= 0; i = text.indexOf(ch, i + 1)) if (++n >= count) return true;
  return false;
}

function countWords(text: string): number {
  const m = text.match(WORD);
  return m ? m.length : 0;
}

/** Words in a whole document, read line by line (no giant string for large files). Lines are
 *  joined with a space, so a word never spans two lines. */
function countDocWords(doc: EditorState["doc"]): number {
  let n = 0;
  for (const it = doc.iterLines(); !it.next().done; ) n += lineWords(it.value);
  return n;
}

/** Words on one line. A line that is only an HTML comment (a sticky note's colour) is not read. */
function lineWords(text: string): number {
  if (text.startsWith("<!--") && /^<!--.*-->\s*$/.test(text)) return 0;
  const m = text.match(WORD);
  return m ? m.length : 0;
}

/** Words on the lines from..to (line by line, as countDocWords counts them). */
function countRangeWords(doc: EditorState["doc"], from: number, to: number): number {
  let n = 0;
  for (let ln = doc.lineAt(from).number, last = doc.lineAt(to).number; ln <= last; ln++) n += lineWords(doc.line(ln).text);
  return n;
}

const SWATCH: Record<StickyColour, string> = { yellow: "#f2c94c", green: "#62c370", blue: "#5aa2ea", pink: "#ee7aa6", purple: "#a385ea" };
/** A colour dot for the sticky note's colour buttons. */
function Swatch({ colour }: { colour: StickyColour }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden className="swatch">
      <circle cx="12" cy="12" r="7.5" style={{ fill: SWATCH[colour], stroke: "var(--border-strong)" }} strokeWidth="1" />
    </svg>
  );
}

/** Tab on a paragraph explains itself once per session. */
let tabHinted = false;

/** Documents above this size get their word count after a pause in typing, not on every key. */
const WORDS_SYNC_LIMIT = 200_000;

export default function TextEngine({ host }: { host: EngineHost }) {
  const ref = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const settings = useStore((s) => s.settings);
  const [preview, setPreview] = useState(false);
  const [previewText, setPreviewText] = useState("");
  const isMd = host.kind === "markdown";
  /** A todo.txt list (todo.txt, done.txt, *.todo.txt): coloured, and Ctrl+Enter marks a line done. */
  const isTodo = !isMd && isTodoTxtName(host.name);
  const comps = useRef({ lang: new Compartment(), wrap: new Compartment(), gutter: new Compartment(), live: new Compartment(), font: new Compartment(), indent: new Compartment() });
  const formatRef = useRef<TextFormat>({ encoding: "utf-8", bom: false, eol: defaultEol(), mixedEol: false });
  const baseline = useRef<Text | null>(null);
  /** True when the encoding or line endings were changed (content may be unchanged). */
  const formatDirty = useRef(false);
  const lastSerialized = useRef<Text | null>(null);
  const langName = useRef<string>(isMd ? "Markdown" : "Plain text");
  const imageCache = useRef(new Map<string, string>());
  const wrapOn = useRef(isMd || settings.wordWrapCode);
  const previewOpen = useRef(false);

  // Resolve images in Markdown relative to the file's folder (for a converted note, the export's).
  const resolveImage = async (src: string): Promise<string | null> => {
    // Remote images are never loaded (privacy: a document must not report that it was opened).
    if (/^data:image\//i.test(src)) return src;
    const cached = imageCache.current.get(src);
    if (cached) return cached;
    const base = documentFolder(host, getState().workspace);
    if (!base) return null;
    let target: string | null;
    try {
      target = resolveDocumentRef(base, decodeURIComponent(src));
    } catch {
      return null;
    }
    if (!target) return null;
    try {
      const bytes = await platform.readFile(target);
      const ext = src.split(".").pop()?.toLowerCase();
      const type = ext === "svg" ? "image/svg+xml" : ext === "png" ? "image/png" : ext === "gif" ? "image/gif" : ext === "webp" ? "image/webp" : "image/jpeg";
      const url = URL.createObjectURL(new Blob([bytes.slice()], { type }));
      imageCache.current.set(src, url);
      return url;
    } catch {
      return null;
    }
  };

  useEffect(() => {
    const decoded = host.bytes.length ? decodeText(host.bytes) : { text: "", format: formatRef.current, lossless: true };
    formatRef.current = decoded.format;
    if (decoded.format.encoding === "windows-1252" && host.bytes.length) host.toast(`${host.name} was opened with an older Windows character set. If letters look wrong, choose another text format under Details.`);
    if (decoded.format.mixedEol) {
      formatDirty.current = false;
      host.toast(`${host.name} mixes line-ending styles. Saving will use one style consistently.`);
    }
    const text = decoded.text;
    // Extremely deep nesting (hostile or broken files) is shown as plain text: the Markdown
    // parser would exhaust the stack on it.
    const tooDeep = isMd && ((manyOf(text, ">", 200) && /^(?:[ \t]*>){200}/m.test(text)) || /^[ \t]{400,}(?:[-*+]|\d+[.)]) /m.test(text) || denseMarkers(text));
    if (tooDeep) host.toast(`${host.name} is nested too deeply to format, so it is shown as plain text.`);
    const large = text.length > LARGE || tooDeep;
    const indent = detectIndent(text, getState().settings.tabSize);
    const c = comps.current;
    const s = getState().settings;
    const heavy = isMd && text.length > HEAVY_MD;
    const mdExt = isMd && !tooDeep && !heavy ? [markdown({ base: markdownLanguage, codeLanguages: ALL_LANGUAGES })] : [];

    const updateOutline = (state: EditorState) => {
      if (!isMd) return;
      const items: OutlineItem[] = [];
      if (!mdExt.length) {
        // No syntax tree for a very large note: headings from lines that start with # marks.
        for (let n = 1; n <= state.doc.lines && items.length < 2000; n++) {
          const m = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(state.doc.line(n).text);
          if (m) items.push({ level: m[1].length, text: m[2], loc: String(n) });
        }
        host.setOutline(items);
        return;
      }
      syntaxTree(state).iterate({
        enter: (n) => {
          const m = /^ATXHeading(\d)$/.exec(n.name) ?? /^SetextHeading(\d)$/.exec(n.name);
          if (m) {
            const line = state.doc.lineAt(n.from);
            items.push({ level: Number(m[1]), text: line.text.replace(/^#{1,6}\s+/, "").replace(/\s+#+\s*$/, ""), loc: String(line.number) });
            return false;
          }
        },
      });
      host.setOutline(items);
    };

    // Word count: cached per document version; large documents are counted after typing pauses.
    let words: { doc: EditorState["doc"]; n: number } | null = null;
    let wordsTimer = 0;
    const wordCount = (state: EditorState): number | null => {
      if (words?.doc === state.doc) return words.n;
      if (state.doc.length <= WORDS_SYNC_LIMIT) {
        words = { doc: state.doc, n: countDocWords(state.doc) };
        return words.n;
      }
      clearTimeout(wordsTimer);
      wordsTimer = window.setTimeout(() => {
        const v = viewRef.current;
        if (!v || v.state.doc !== state.doc) return;
        words = { doc: state.doc, n: countDocWords(state.doc) };
        updateStatus(v.state);
      }, 600);
      return words ? words.n : null;
    };
    /** After an ordinary edit (one changed place), the count moves by the words on the changed lines,
     *  so long notes are not recounted from the start after every pause in typing. */
    const trackWords = (u: { startState: EditorState; state: EditorState; changes: { iterChangedRanges(f: (fromA: number, toA: number, fromB: number, toB: number) => void): void } }) => {
      if (words?.doc !== u.startState.doc) return;
      let ranges = 0, delta = 0;
      u.changes.iterChangedRanges((fromA, toA, fromB, toB) => {
        ranges++;
        delta += countRangeWords(u.state.doc, fromB, toB) - countRangeWords(u.startState.doc, fromA, toA);
      });
      words = ranges === 1 ? { doc: u.state.doc, n: words.n + delta } : null;
    };

    const updateStatus = (state: EditorState) => {
      const sel = state.selection.main;
      const line = state.doc.lineAt(sel.head);
      const f = describeFormat(formatRef.current);
      // Notes show words; code shows the line. File-format details sit behind one "Details" item
      // and appear in the bar only when they are unusual.
      const items: { id: string; text: string; onClick?: () => void; align?: string; title?: string }[] = isMd
        ? []
        : [{ id: "pos", text: `Line ${line.number}, column ${sel.head - line.from + 1}`, onClick: () => openPalette(":") }];
      if (!sel.empty && sel.to - sel.from <= 2_000_000) {
        const t = state.sliceDoc(sel.from, sel.to);
        const w = countWords(t);
        items.push({ id: "sel", text: `${t.length.toLocaleString()} selected${isMd || host.kind === "text" ? `, ${w.toLocaleString()} ${w === 1 ? "word" : "words"}` : ""}`, onClick: undefined as never });
      }
      if (isMd || /\.(txt|text)$/i.test(host.name) || langName.current === "Plain text") {
        const n = wordCount(state);
        // Notes also say how long they take to read (about 230 words a minute).
        if (n !== null) items.push({ id: "words", text: `${n.toLocaleString()} ${n === 1 ? "word" : "words"}${isMd && n >= 200 ? ` · ${Math.max(1, Math.round(n / 230))} min read` : ""}`, onClick: undefined as never });
      }
      const fmt = formatRef.current;
      // A byte-order mark is common (Windows Notepad writes one) and changes nothing for the reader.
      const unusual = fmt.encoding !== "utf-8" || fmt.mixedEol;
      const showDetails = () =>
        openMenu(window.innerWidth - 270, window.innerHeight - 40, [
          { label: `Language: ${langName.current}`, run: chooseLanguage },
          { label: `Text format: ${f.encoding}`, run: chooseEncoding },
          { label: `Line endings: ${f.eol === "CRLF" ? "Windows (CRLF)" : f.eol === "LF" ? "Unix (LF)" : f.eol}`, run: toggleEol },
          { label: `Indentation: ${indentLabel}`, disabled: true },
        ]);
      host.setStatus([
        ...items,
        ...(!isMd ? [{ id: "lang", text: langName.current, align: "right", title: "Set language", onClick: chooseLanguage }] : []),
        ...(unusual ? [{ id: "enc", text: f.encoding, align: "right", title: "Text format", onClick: chooseEncoding }] : []),
        { id: "details", text: "Details", align: "right", title: "Language, text format, line endings and indentation", onClick: showDetails },
      ] as never);
    };
    const indentLabel = indent.unit === "\t" ? "Tabs" : `${indent.size} spaces`;

    const tabHint = () => {
      if (!tabHinted) {
        tabHinted = true;
        host.toast("Tab moves list items in and out. Paragraphs stay as they are. To leave the note, press Esc, then Tab.");
      }
      return true;
    };
    let outlineTimer = 0;
    const view = new EditorView({
      parent: ref.current!,
      state: EditorState.create({
        doc: text,
        extensions: [
          c.gutter.of(!isMd && s.lineNumbers ? [lineNumbers(), foldGutter(), highlightActiveLineGutter()] : []),
          highlightSpecialChars(),
          history(),
          drawSelection(),
          dropCursor(),
          EditorState.allowMultipleSelections.of(true),
          indentOnInput(),
          syntaxHighlighting(highlight),
          bracketMatching(),
          closeBrackets(),
          // Notes: the "/" menu (headings, lists, tables…); code: word completion on request.
          isMd ? autocompletion({ activateOnTyping: true, override: [slashCompletions], icons: false, interactionDelay: 0, activateOnTypingDelay: 0, optionClass: () => "slash-item" }) : autocompletion({ activateOnTyping: false }),
          rectangularSelection(),
          crosshairCursor(),
          isMd ? [] : highlightActiveLine(),
          large ? [] : highlightSelectionMatches(),
          search({ top: true }),
          // Plain words in the find bar.
          EditorState.phrases.of({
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
          }),
          isMd ? placeholder("Start writing, or type / for headings, lists, tables and more…") : [],
          isMd ? selectionBar : [],
          // A note whose first line is <!-- sticky: yellow --> shows as a coloured card.
          isMd ? stickyNote : [],
          c.indent.of([indentUnit.of(indent.unit), EditorState.tabSize.of(indent.size)]),
          // Lists and tables come before the Markdown keymap's own Enter and the Tab that indents.
          isMd
            ? Prec.highest(
                keymap.of([
                  { key: "Enter", run: (v: EditorView) => tableEnter(v) || exitListOnEmptyItem(v) },
                  // Tab moves list items in or out a level; on a paragraph it changes nothing, as four
                  // spaces there would make it a code block (Esc, then Tab, still leaves the note).
                  { key: "Tab", run: (v: EditorView) => tableNextCell(v, 1) || noteIndent(v, 1) || tabHint(), shift: (v: EditorView) => tableNextCell(v, -1) || noteIndent(v, -1) || true },
                ]),
              )
            : [],
          isTodo ? todoTxt : [],
          keymap.of([
            { key: "Mod-h", run: openReplace },
            // Done or not done: the task on the current line (before Ctrl+Enter's "new line below").
            ...(isMd ? [{ key: "Mod-Enter", run: toggleTask }] : isTodo ? [{ key: "Mod-Enter", run: toggleTodoDone }] : []),
            ...(isMd
              ? [
                  { key: "Mod-b", run: (v: EditorView) => toggleWrap(v, "**") },
                  { key: "Mod-i", run: (v: EditorView) => toggleWrap(v, "*") },
                  { key: "Mod-Shift-x", run: (v: EditorView) => toggleWrap(v, "~~") },
                  { key: "Mod-Shift-k", run: (v: EditorView) => insertLink(v) },
                  { key: "Mod-Alt-1", run: (v: EditorView) => setHeading(v, 1) },
                  { key: "Mod-Alt-2", run: (v: EditorView) => setHeading(v, 2) },
                  { key: "Mod-Alt-3", run: (v: EditorView) => setHeading(v, 3) },
                ]
              : []),
            ...closeBracketsKeymap,
            ...defaultKeymap,
            ...searchKeymap,
            ...historyKeymap,
            ...foldKeymap,
            ...completionKeymap,
            indentWithTab,
          ]),
          baseTheme,
          isMd ? Prec.high(proseTheme) : [],
          c.font.of(EditorView.theme({ ".cm-scroller": { fontSize: `${s.fontSize + (isMd ? 2 : 0)}px` } })),
          c.wrap.of(isMd || s.wordWrapCode ? EditorView.lineWrapping : []),
          c.lang.of(mdExt),
          c.live.of(isMd && s.markdownLivePreview && !large ? [livePreview(resolveImage), livePreviewTheme] : []),
          EditorView.contentAttributes.of({ "aria-label": host.name, spellcheck: isMd || /\.(txt|text)$/i.test(host.name) ? "true" : "false" }),
          EditorView.domEventHandlers({
            mousedown: (e, v) => {
              if (!(e.ctrlKey || e.metaKey) || !isMd) return false;
              const pos = v.posAtCoords({ x: e.clientX, y: e.clientY });
              if (pos == null) return false;
              let n = syntaxTree(v.state).resolveInner(pos, 1) as ReturnType<ReturnType<typeof syntaxTree>["resolveInner"]> | null;
              while (n && n.name !== "Link" && n.name !== "Image" && n.name !== "URL") n = n.parent;
              if (!n) return false;
              const urlNode = n.name === "URL" ? n : n.getChild("URL");
              if (!urlNode) return false;
              e.preventDefault();
              host.openLink(v.state.sliceDoc(urlNode.from, urlNode.to).replace(/^<|>$/g, ""));
              return true;
            },
          }),
          EditorView.updateListener.of((u) => {
            if (u.docChanged) {
              const dirty = formatDirty.current || !u.state.doc.eq(baseline.current!);
              host.setDirty(dirty);
              if (dirty) host.changed();
              clearTimeout(outlineTimer);
              outlineTimer = window.setTimeout(() => {
                updateOutline(u.state);
                if (previewOpen.current) setPreviewText(u.state.doc.toString());
              }, 250);
            }
            if (u.docChanged) trackWords(u);
            if (u.docChanged || u.selectionSet) updateStatus(u.state);
            // A sticky note's colour changed (or the note became one): its toolbar follows.
            if (isMd && u.docChanged && stickyColour(u.startState) !== stickyColour(u.state)) setToolbar();
          }),
        ],
      }),
    });
    viewRef.current = view;
    baseline.current = view.state.doc;

    // Language for non-Markdown files is loaded lazily.
    if (!isMd) {
      const desc = large ? null : detectLanguage(host.name, text.slice(0, 200).split("\n")[0] ?? "");
      if (desc) {
        langName.current = desc.name;
        void loadLanguage(desc).then((lang) => {
          if (lang && viewRef.current === view) view.dispatch({ effects: c.lang.reconfigure(lang) });
        });
      }
    }

    function setLang(name: string) {
      if (name === "Plain text") {
        langName.current = name;
        view.dispatch({ effects: c.lang.reconfigure([]) });
        updateStatus(view.state);
        return;
      }
      const d = LanguageDescription.matchLanguageName(ALL_LANGUAGES, name, true);
      if (!d) return;
      langName.current = d.name;
      void loadLanguage(d).then((lang) => lang && view.dispatch({ effects: c.lang.reconfigure(lang) }));
      updateStatus(view.state);
    }
    /** Every language, found by typing its name; the current one is marked. */
    function chooseLanguage() {
      openPicker("language");
    }
    function chooseEncoding() {
      const f = formatRef.current;
      const set = (patch: Partial<TextFormat>) => {
        formatRef.current = { ...f, ...patch };
        formatDirty.current = true;
        host.setDirty(true);
        host.changed();
        updateStatus(view.state);
      };
      openMenu(window.innerWidth - 300, window.innerHeight - 170, [
        { label: "Save as UTF-8", run: () => set({ encoding: "utf-8", bom: false }) },
        { label: "Save as UTF-8 with BOM", run: () => set({ encoding: "utf-8", bom: true }) },
        { label: "Save as UTF-16 LE", run: () => set({ encoding: "utf-16le", bom: true }) },
        { label: "Save as Windows 1252", run: () => set({ encoding: "windows-1252", bom: false }) },
      ]);
    }
    function toggleEol() {
      formatRef.current = { ...formatRef.current, eol: formatRef.current.eol === "\r\n" ? "\n" : "\r\n", mixedEol: false };
      formatDirty.current = true;
      host.setDirty(true);
      host.changed();
      updateStatus(view.state);
    }

    const applyTool = (tool: TextTool) => {
      const { state } = view;
      const ranges = state.selection.ranges.filter((r) => !r.empty);
      const targets = ranges.length ? ranges.map((r) => ({ from: r.from, to: r.to })) : [{ from: 0, to: state.doc.length }];
      try {
        const changes = targets.map((r) => ({ ...r, insert: tool.run(state.sliceDoc(r.from, r.to)) }));
        if (changes.every((c, i) => c.insert === state.sliceDoc(targets[i].from, targets[i].to))) {
          host.toast(tool.none ?? `${tool.title}: nothing to change.`);
          return;
        }
        view.dispatch({ changes, userEvent: "input", scrollIntoView: true });
        // Says what changed, counted ("Removed 3 duplicate lines").
        const before = targets.map((r) => state.sliceDoc(r.from, r.to)).join("\n");
        const after = changes.map((c) => c.insert).join("\n");
        host.toast(`${toolDone(tool, before, after)}${ranges.length ? " in the selection" : ""}. Ctrl+Z undoes it.`);
      } catch (e) {
        host.toast(e instanceof Error ? e.message : String(e), "error");
      }
      view.focus();
    };
    const md = (f: (v: EditorView) => boolean) => () => f(view);
    const commands: Command[] = [
      { id: "text.undo", title: "Undo", group: "Edit", shortcut: "Ctrl+Z", run: () => (undo(view), view.focus()) },
      { id: "text.redo", title: "Redo", group: "Edit", shortcut: "Ctrl+Y", run: () => (redo(view), view.focus()) },
      { id: "text.find", title: "Find", group: "Edit", shortcut: "Ctrl+F", run: () => openSearchPanel(view) },
      { id: "text.replace", title: "Find and replace", group: "Edit", shortcut: "Ctrl+H", run: () => openReplace(view) },
      { id: "text.wrap", title: "Wrap long lines", group: "View", run: () => toggleWrapLines() },
      // A note is always Markdown with ordinary line endings; these are for code and plain text.
      ...(isMd
        ? []
        : [
            { id: "text.language", title: "Set language (for colours and indentation)…", group: "View", run: chooseLanguage },
            { id: "text.lang.plain", title: "Language: Plain text", group: "Language", run: () => setLang("Plain text") },
            ...ALL_LANGUAGES.map((l) => ({ id: `text.lang.${l.name}`, title: `Language: ${l.name}`, group: "Language", run: () => setLang(l.name) })),
            // Rarely needed; grouped as Advanced so everyday lists stay short.
            { id: "text.eol", title: `Use ${formatRef.current.eol === "\r\n" ? "Unix (LF)" : "Windows (CRLF)"} line endings`, group: "Advanced", run: toggleEol },
          ]),
      { id: "text.encoding", title: "Reopen or save with another text format…", group: "Advanced", run: chooseEncoding },
      // Text tools (Notepad++ / VS Code): on the selection, or the whole file when nothing is selected.
      ...TEXT_TOOLS.map((t) => ({ id: `tool.${t.id}`, title: `Text: ${t.title}`, group: "Text", section: t.group, run: () => applyTool(t) })),
    ];
    if (isMd) {
      commands.push(
        { id: "md.bold", title: "Bold", group: "Format", shortcut: "Ctrl+B", run: md((v) => toggleWrap(v, "**")) },
        { id: "md.italic", title: "Italic", group: "Format", shortcut: "Ctrl+I", run: md((v) => toggleWrap(v, "*")) },
        { id: "md.strike", title: "Strikethrough", group: "Format", shortcut: "Ctrl+Shift+X", run: md((v) => toggleWrap(v, "~~")) },
        { id: "md.code", title: "Inline code", group: "Format", run: md((v) => toggleWrap(v, "`")) },
        { id: "md.h1", title: "Heading 1", group: "Format", shortcut: "Ctrl+Alt+1", run: md((v) => setHeading(v, 1)) },
        { id: "md.h2", title: "Heading 2", group: "Format", shortcut: "Ctrl+Alt+2", run: md((v) => setHeading(v, 2)) },
        { id: "md.h3", title: "Heading 3", group: "Format", shortcut: "Ctrl+Alt+3", run: md((v) => setHeading(v, 3)) },
        { id: "md.bullets", title: "Bulleted list", group: "Format", run: md((v) => toggleLinePrefix(v, "- ")) },
        { id: "md.numbers", title: "Numbered list", group: "Format", run: md((v) => toggleLinePrefix(v, "1. ")) },
        { id: "md.tasks", title: "Task list", group: "Format", run: md((v) => toggleLinePrefix(v, "- [ ] ")) },
        { id: "md.toggleTask", title: "Mark task done or not done", group: "Format", shortcut: "Ctrl+Enter", run: md(toggleTask) },
        { id: "md.quote", title: "Quote", group: "Format", run: md((v) => toggleLinePrefix(v, "> ")) },
        { id: "md.link", title: "Insert link", group: "Insert", shortcut: "Ctrl+Shift+K", run: md((v) => insertLink(v)) },
        { id: "md.linkFile", title: "Insert link to a file…", group: "Insert", run: () => void linkToFile() },
        { id: "md.table", title: "Insert table", group: "Insert", run: md((v) => insertBlock(v, "| Column | Column |\n| --- | --- |\n|  |  |\n", 2, 6)) },
        { id: "md.codeblock", title: "Insert code block", group: "Insert", run: md((v) => insertBlock(v, "```\n\n```\n", 4)) },
        { id: "md.hr", title: "Insert divider", group: "Insert", run: md((v) => insertBlock(v, "---\n")) },
        { id: "md.preview", title: "Toggle side-by-side preview", group: "View", run: () => togglePreview() },
        { id: "md.live", title: "Toggle live formatting", group: "View", run: () => void import("../../app/actions").then((a) => a.updateSettings({ markdownLivePreview: !getState().settings.markdownLivePreview })) },
      );
    }

    if (isMd) {
      commands.push(
        ...STICKY_COLOURS.map((c) => ({ id: `sticky.${c}`, title: `Sticky note colour: ${STICKY_NAMES[c]}`, group: "Sticky note", run: () => (setStickyColour(view, c), view.focus()) })),
        { id: "sticky.toggle", title: "Make this a sticky note", group: "Sticky note", run: () => (toggleSticky(view), view.focus()) },
      );
    }
    if (isTodo) commands.push({ id: "todo.toggle", title: "Mark task done or not done (todo.txt)", group: "Edit", shortcut: "Ctrl+Enter", run: () => (toggleTodoDone(view), view.focus()) });

    async function linkToFile() {
      const [p] = await platform.pickOpen({ multiple: false });
      if (!p) return;
      const folder = documentFolder(host, null);
      const target = folder ? relative(folder, p) : p.replace(/\\/g, "/");
      insertLink(view, encodeURI(target));
    }
    function toggleWrapLines() {
      wrapOn.current = !wrapOn.current;
      view.dispatch({ effects: c.wrap.reconfigure(wrapOn.current ? EditorView.lineWrapping : []) });
    }
    function togglePreview() {
      previewOpen.current = !previewOpen.current;
      setPreview(previewOpen.current);
      if (previewOpen.current) setPreviewText(view.state.doc.toString());
      setToolbar();
    }

    const setToolbar = () => {
      const g = (id: string, label: string, icon: React.ReactNode, run: () => void, group: string, extra: Partial<ToolbarItem> = {}): ToolbarItem => ({ id, label, icon, run, group, ...extra });
      const sticky = isMd ? stickyColour(view.state) : null;
      if (sticky) {
        // A sticky note keeps a short toolbar: its colour, then the few formats a quick note needs.
        host.setToolbar([
          ...STICKY_COLOURS.map((c) => g(`sticky-${c}`, `${STICKY_NAMES[c]} note`, <Swatch colour={c} />, () => (setStickyColour(view, c), view.focus()), "colour", { active: c === sticky })),
          g("b", "Bold", <Bold />, md((v) => toggleWrap(v, "**")), "b", { shortcut: "Ctrl+B" }),
          g("i", "Italic", <Italic />, md((v) => toggleWrap(v, "*")), "b", { shortcut: "Ctrl+I" }),
          g("ul", "Bulleted list", <List />, md((v) => toggleLinePrefix(v, "- ")), "c"),
          g("task", "Task list", <ListTodo />, md((v) => toggleLinePrefix(v, "- [ ] ")), "c"),
        ]);
      } else if (isMd) {
        host.setToolbar([
          g("h1", "Heading 1", <Heading1 />, md((v) => setHeading(v, 1)), "a", { shortcut: "Ctrl+Alt+1" }),
          g("h2", "Heading 2", <Heading2 />, md((v) => setHeading(v, 2)), "a", { shortcut: "Ctrl+Alt+2" }),
          g("b", "Bold", <Bold />, md((v) => toggleWrap(v, "**")), "b", { shortcut: "Ctrl+B" }),
          g("i", "Italic", <Italic />, md((v) => toggleWrap(v, "*")), "b", { shortcut: "Ctrl+I" }),
          g("code", "Inline code", <Code />, md((v) => toggleWrap(v, "`")), "b", { overflow: true }),
          g("ul", "Bulleted list", <List />, md((v) => toggleLinePrefix(v, "- ")), "c"),
          g("ol", "Numbered list", <ListOrdered />, md((v) => toggleLinePrefix(v, "1. ")), "c"),
          g("task", "Task list", <ListTodo />, md((v) => toggleLinePrefix(v, "- [ ] ")), "c"),
          g("quote", "Quote", <Quote />, md((v) => toggleLinePrefix(v, "> ")), "c", { overflow: true }),
          g("link", "Insert link", <Link2 />, md((v) => insertLink(v)), "d", { shortcut: "Ctrl+Shift+K" }),
          g("table", "Insert table", <Table />, md((v) => insertBlock(v, "| Column | Column |\n| --- | --- |\n|  |  |\n", 2, 6)), "d", { overflow: true }),
          g("hr", "Insert divider", <Minus />, md((v) => insertBlock(v, "---\n")), "d", { overflow: true }),
          g("preview", "Side-by-side preview", <Columns2 />, togglePreview, "e", { active: previewOpen.current }),
          g("tools", "Text tools: sort, case, JSON, Base64…", <WandSparkles />, () => openPicker("textTools"), "e", { overflow: true }),
        ]);
      } else {
        host.setToolbar([
          g("wrap", "Word wrap", <WrapText />, toggleWrapLines, "a", { active: wrapOn.current }),
          g("find", "Find and replace", <Search />, () => openReplace(view), "b", { shortcut: "Ctrl+H" }),
          g("goto", "Go to line", <CornerDownRight />, () => openPalette(":"), "b", { shortcut: "Ctrl+G" }),
          // Sort lines, change case, format JSON, Base64…: a list of its own, in groups.
          g("tools", "Text tools: sort, case, JSON, Base64…", <WandSparkles />, () => openPicker("textTools"), "c", { text: "Text tools" }),
        ]);
      }
    };
    setToolbar();

    /** The language list with the one in effect marked. A file shown with a relative's colours
     *  ("Zig", coloured as Rust) is listed under its own name too. */
    const withCurrentLanguage = (all: Command[]): Command[] => {
      const title = `Language: ${langName.current}`;
      const marked = all.map((c) => (c.group === "Language" && c.title === title ? { ...c, current: true } : c));
      return marked.some((c) => c.current) ? marked : [...marked, { id: "text.lang.current", title, group: "Language", current: true, run: () => {} }];
    };
    /** The sticky-note commands that fit: colours for a sticky note, and the way in or out. */
    const stickyCommands = (all: Command[]) => {
      const c = stickyColour(view.state);
      return all
        .filter((x) => x.group !== "Sticky note" || x.id === "sticky.toggle" || (c && x.id !== `sticky.${c}`))
        .map((x) => (x.id === "sticky.toggle" && c ? { ...x, title: "Make this an ordinary note (not a sticky note)" } : x));
    };
    host.register({
      undo: () => (undo(view), view.focus()),
      redo: () => (redo(view), view.focus()),
      async serialize(opts) {
        const doc = view.state.doc;
        const textNow = doc.toString();
        let f = formatRef.current;
        if (!canEncode(textNow, f.encoding)) {
          if (!opts?.forSave) return encodeText(textNow, { ...f, encoding: "utf-8", bom: false });
          const { ask } = await import("../../app/dialogs");
          const choice = await ask(
            `Some characters can't be saved as ${describeFormat(f).encoding}`,
            "This file uses an older encoding that cannot hold some of the characters you typed. Saving as UTF-8 keeps them, but programs that expect the old encoding may show accented letters differently.",
            ["Save as UTF-8", "Replace them with ?", "Cancel"],
          );
          if (choice === "Save as UTF-8") f = formatRef.current = { ...f, encoding: "utf-8", bom: false };
          else if (choice !== "Replace them with ?") throw new Error("Save cancelled.");
          formatDirty.current = true;
        }
        // Only a real save may become the "saved" baseline (recovery and export copies must not).
        if (opts?.forSave) lastSerialized.current = doc;
        return encodeText(textNow, f);
      },
      markSaved() {
        if (!lastSerialized.current) return;
        baseline.current = lastSerialized.current;
        lastSerialized.current = null;
        formatRef.current = { ...formatRef.current, mixedEol: false };
        formatDirty.current = false;
        const dirty = !view.state.doc.eq(baseline.current!);
        if (dirty) {
          host.setDirty(true);
          host.changed();
        }
        updateStatus(view.state);
      },
      focus: () => view.focus(),
      find: () => openSearchPanel(view),
      zoom: (d) => {
        const cur = Number(ref.current?.dataset.zoom ?? 0);
        const next = d === 0 ? 0 : Math.max(-6, Math.min(16, cur + d * 2));
        if (ref.current) ref.current.dataset.zoom = String(next);
        view.dispatch({ effects: c.font.reconfigure(EditorView.theme({ ".cm-scroller": { fontSize: `${getState().settings.fontSize + (isMd ? 2 : 0) + next}px` } })) });
      },
      goTo: (loc) => {
        const n = Math.max(1, Math.min(view.state.doc.lines, parseInt(loc, 10) || 1));
        const line = view.state.doc.line(n);
        view.dispatch({ selection: { anchor: line.from }, effects: EditorView.scrollIntoView(line.from, { y: "center" }) });
        view.focus();
      },
      getText: () => view.state.doc.toString(),
      viewState: () => ({ anchor: view.state.selection.main.anchor, scroll: view.scrollDOM.scrollTop }),
      // The language in effect is marked in the language list.
      commands: () => (isMd ? stickyCommands(commands) : withCurrentLanguage(commands)),
    });

    // Restore cursor and scroll from the last session.
    const vs = host.viewState as { anchor?: number; scroll?: number } | undefined;
    if (vs?.anchor != null && vs.anchor <= view.state.doc.length) {
      view.dispatch({ selection: { anchor: vs.anchor } });
      requestAnimationFrame(() => (view.scrollDOM.scrollTop = vs.scroll ?? 0));
    }
    updateOutline(view.state);
    updateStatus(view.state);
    if (!host.bytes.length || !host.path) view.focus();

    return () => {
      clearTimeout(outlineTimer);
      view.destroy();
      viewRef.current = null;
      imageCache.current.forEach((u) => URL.revokeObjectURL(u));
    };
    // The editor is created once per mount; settings are applied below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Apply settings changes without recreating the editor.
  useEffect(() => {
    const v = viewRef.current;
    if (!v) return;
    const c = comps.current;
    const zoom = Number(ref.current?.dataset.zoom ?? 0);
    v.dispatch({
      effects: [
        c.font.reconfigure(EditorView.theme({ ".cm-scroller": { fontSize: `${settings.fontSize + (isMd ? 2 : 0) + zoom}px` } })),
        c.gutter.reconfigure(!isMd && settings.lineNumbers ? [lineNumbers(), foldGutter(), highlightActiveLineGutter()] : []),
        c.live.reconfigure(isMd && settings.markdownLivePreview && v.state.doc.length < LARGE ? [livePreview(resolveImage), livePreviewTheme] : []),
      ],
    });
  }, [settings.fontSize, settings.lineNumbers, settings.markdownLivePreview, isMd]);

  return (
    <div style={{ position: "absolute", inset: 0, display: "flex" }}>
      <div ref={ref} style={{ flex: 1, minWidth: 0, height: "100%" }} />
      {preview && (
        <MarkdownPreview
          text={previewText}
          basePath={host.path}
          onLink={(t) => host.openLink(t)}
          resolveImage={resolveImage}
          scrollSource={viewRef.current?.scrollDOM ?? null}
        />
      )}
    </div>
  );
}
