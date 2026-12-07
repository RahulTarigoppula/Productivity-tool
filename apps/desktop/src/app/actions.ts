/** File actions: open, create, save, close, auto-save, recovery, session restore and external changes. */
import { platform } from "../platform";
import { basename, dirname, extname, join, samePath, withExtension, resolveDocumentRef, documentFolder } from "../lib/paths";
import { detectKind, kindFromName, KIND_LABEL, modernSaveFormat, type Kind } from "../lib/formats";
import {
  getState, setState, updateTab, handles, tabBytes, knownMeta, toast, newId, savedTabs,
  DEFAULT_SETTINGS, type Tab, type Settings, type RecentItem,
} from "./store";
import { ask } from "./dialogs";
import { detectNoteFormat, convertNote } from "../lib/notes";

const MAX_OPEN_BYTES = 300 * 1024 * 1024;
const TEXT_KINDS: Kind[] = ["text", "markdown", "csv"];
export const isTextual = (k: Kind) => TEXT_KINDS.includes(k);
export const isEditable = (k: Kind) => isTextual(k) || k === "pdf";

// ---------- helpers ----------

const pendingGoTo = new Map<string, string>();
const lastSnapshotAt = new Map<string, number>();
const autoSaveTimers = new Map<string, number>();
const recoveryTimers = new Map<string, number>();
let mru: string[] = [];

export function takePendingGoTo(tabId: string): string | undefined {
  const loc = pendingGoTo.get(tabId);
  pendingGoTo.delete(tabId);
  return loc;
}

const isTsv = (p: string) => /\.(tsv|tab)$/i.test(p);

/** Recovery writes and clears for one tab run in order (a late write must never follow a clear). */
const recoveryChains = new Map<string, Promise<unknown>>();
function recoveryOp(id: string, op: () => Promise<unknown>): Promise<unknown> {
  const next = (recoveryChains.get(id) ?? Promise.resolve()).then(op, op).catch(() => {});
  recoveryChains.set(id, next);
  return next;
}
/** Comparisons that keep recovery copies of their sides (one entry per edited side, besides the tab's). */
const sideRecovery = new Set<string>();
const SIDES = ["left", "right"] as const;
const clearRecovery = (id: string) =>
  recoveryOp(id, async () => {
    await platform.recoveryClear(id);
    if (sideRecovery.delete(id)) for (const side of SIDES) await platform.recoveryClear(`${id}-${side}`);
  });

/** Counts edits per tab; a save knows it is complete only if no edit came in after it serialized. */
const editGen = new Map<string, number>();
const bumpEdit = (id: string) => editGen.set(id, (editGen.get(id) ?? 0) + 1);

/** Saves of one tab run one after another (an autosave and Ctrl+S never overlap). */
const saveChains = new Map<string, Promise<boolean>>();

/** Keys for remembered file info: the same file written two ways (slashes, letter case on
 *  Windows drives) is one entry. */
export function metaKey(p: string): string {
  const s = p.replace(/\\/g, "/");
  return /^[a-zA-Z]:\//.test(s) || s.startsWith("//") ? s.toLowerCase() : s;
}

/** Engines report clean/dirty; a tab whose starting content is not on disk stays dirty. */
export function engineSetDirty(id: string, dirty: boolean) {
  const t = getState().tabs.find((x) => x.id === id);
  if (!t) return;
  if (dirty) bumpEdit(id);
  if (!dirty && t.baselineUnsaved) return;
  if (t.dirty === dirty) return;
  // A comparison has no file of its own, but what it shows is on disk (each side is its file).
  const onDisk = !!t.path || t.kind === "compare";
  updateTab(id, { dirty, saveState: dirty ? "edited" : onDisk ? (t.readonly ? "readonly" : "saved") : "new" });
  if (!dirty) {
    clearTimeout(autoSaveTimers.get(id));
    clearTimeout(recoveryTimers.get(id));
    void clearRecovery(id);
  }
  updateTitle();
}

function findTabByPath(path: string, kind?: Kind): Tab | undefined {
  return getState().tabs.find((t) => t.path && samePath(t.path, path) && (!kind || t.kind === kind));
}

export function activate(id: string | null) {
  if (id) mru = [id, ...mru.filter((x) => x !== id)];
  setState({ activeId: id });
  updateTitle();
  if (id) setTimeout(() => handles.get(id)?.focus(), 0);
  // Keys must never keep going to a document that is no longer shown (an Office editor frame
  // keeps focus when its tab is hidden): move focus out at once; the new document takes it as
  // soon as it is ready (see focusIfStranded).
  setTimeout(() => {
    const a = document.activeElement as HTMLElement | null;
    if (a && a !== document.body && a.closest("section.doc-pane[hidden]")) a.blur();
  }, 0);
}

/** Called when a document's editor becomes ready: if it is the visible tab and the keyboard is
 *  nowhere useful (or still in a hidden document), the new document gets it. */
export function focusIfStranded(id: string) {
  if (getState().activeId !== id) return;
  const a = document.activeElement as HTMLElement | null;
  // After a choice in the palette the keyboard is only parked (on a tab or the home screen).
  const parked = Date.now() < docFocusUntil && !!a?.closest?.(".tabrow, .home");
  const stranded = !a || a === document.body || !!a.closest("section.doc-pane[hidden]") || parked;
  if (stranded) {
    docFocusUntil = 0;
    handles.get(id)?.focus();
  }
}

let docFocusUntil = 0;
/** A file chosen in the palette takes the keyboard once it is shown (within a few seconds). */
export function expectDocumentFocus() {
  docFocusUntil = Date.now() + 8000;
}

export function updateTitle() {
  const s = getState();
  const t = s.tabs.find((x) => x.id === s.activeId);
  void platform.setTitle(t ? `${t.dirty ? "● " : ""}${t.name} — Productivity` : "Productivity");
}

const VIEW_ONLY = new Set<Kind>(["binary", "image", "media", "archive"]);

const MODERN_LABEL = { docx: "Word document", xlsx: "Excel workbook", pptx: "PowerPoint presentation" } as const;

/** A new note's first save is named after its first heading or line ("Biology – Cell structure.md")
 *  rather than "Untitled-1.md". Tables and other files keep their name. */
function firstSaveName(tab: Tab, handle: { getText?(): string }): string {
  if (tab.path || !/^Untitled-\d+\./.test(tab.name) || (tab.kind !== "markdown" && tab.kind !== "text")) return tab.name;
  const text = (handle.getText?.() ?? "").slice(0, 4000);
  const line = /^#{1,6}[ \t]+(.+)$/m.exec(text)?.[1] ?? text.split("\n").find((l) => l.trim()) ?? "";
  const name = line
    .replace(/[*_`~[\]()#>|]/g, "")
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60)
    .replace(/[. ]+$/, "");
  // Names Windows reserves for devices cannot be used for files.
  if (!name || /^(con|prn|aux|nul|com\d|lpt\d)$/i.test(name)) return tab.name;
  return `${name}${tab.name.slice(tab.name.lastIndexOf("."))}`;
}

function untitledName(kind: Kind): string {
  const ext = kind === "markdown" ? "md" : kind === "csv" ? "csv" : "txt";
  const used = new Set(getState().tabs.map((t) => t.name));
  for (let i = 1; ; i++) {
    const n = `Untitled-${i}.${ext}`;
    if (!used.has(n)) return n;
  }
}

function filtersFor(kind: Kind, name: string) {
  const ext = extname(name);
  const label: Record<string, string> = { md: "Markdown", csv: "CSV", tsv: "TSV", txt: "Text", pdf: "PDF" };
  return ext ? [{ name: label[ext] ?? ext.toUpperCase(), extensions: [ext] }, { name: "All files", extensions: ["*"] }] : kind === "text" ? [{ name: "All files", extensions: ["*"] }] : undefined;
}

// ---------- recent files and settings ----------

export async function addRecent(path: string, kind: Kind) {
  const recent: RecentItem[] = [{ path, kind, opened: Date.now() }, ...getState().recent.filter((r) => !samePath(r.path, path))].slice(0, 40);
  setState({ recent });
  await platform.stateSet("recent", JSON.stringify(recent)).catch(() => {});
}

export async function removeRecent(path: string) {
  const recent = getState().recent.filter((r) => !samePath(r.path, path));
  setState({ recent });
  await platform.stateSet("recent", JSON.stringify(recent)).catch(() => {});
}

export async function togglePin(path: string) {
  const pinned = getState().pinned.some((p) => samePath(p, path)) ? getState().pinned.filter((p) => !samePath(p, path)) : [path, ...getState().pinned];
  setState({ pinned });
  await platform.stateSet("pinned", JSON.stringify(pinned)).catch(() => {});
}

export async function updateSettings(patch: Partial<Settings>) {
  const settings = { ...getState().settings, ...patch };
  setState({ settings });
  await platform.stateSet("settings", JSON.stringify(settings)).catch(() => {});
}

// ---------- open and create ----------

export interface OpenOptions {
  kind?: Kind;
  activate?: boolean;
  goTo?: string;
  viewState?: unknown;
  /** Use these bytes instead of reading the file (recovered content). */
  bytes?: Uint8Array;
  dirty?: boolean;
  notice?: Tab["notice"];
}

/** Set while the previous session is being restored; a file the user opens meanwhile wins focus. */
let restoringSession = false;
let openedDuringRestore = false;

export async function openPath(path: string, opts: OpenOptions = {}): Promise<string | null> {
  if (restoringSession && opts.activate !== false) openedDuringRestore = true;
  // A note export opened before is shown again (it is open as a note made from it).
  const existing = findTabByPath(path, opts.kind) ?? (opts.kind ? undefined : getState().tabs.find((t) => !t.path && t.convertedFrom && samePath(t.convertedFrom, path)));
  if (existing && !opts.bytes) {
    if (opts.activate !== false) activate(existing.id);
    if (opts.goTo) {
      // After the tab is shown (a hidden PDF viewer cannot scroll), or once a sleeping tab wakes.
      const loc = opts.goTo;
      if (handles.has(existing.id)) setTimeout(() => handles.get(existing.id)?.goTo?.(loc), 30);
      else pendingGoTo.set(existing.id, loc);
    }
    return existing.id;
  }
  const id = newId();
  const tab: Tab = { id, path, name: basename(path), kind: opts.kind ?? kindFromName(path), dirty: false, saveState: "saved", version: 0, loading: true, viewState: opts.viewState };
  setState((s) => ({ tabs: [...s.tabs, tab] }));
  if (opts.activate !== false) activate(id);
  if (opts.goTo) pendingGoTo.set(id, opts.goTo);
  try {
    const meta = await platform.stat(path);
    if (!meta.exists && !opts.bytes) throw new Error("The file was not found. It may have been moved, renamed or deleted.");
    if (meta.size > MAX_OPEN_BYTES) throw new Error(`The file is ${(meta.size / 1048576).toFixed(0)} MB, larger than this version can open.`);
    const diskBytes = opts.bytes ? null : await platform.readFile(path);
    let bytes = opts.bytes ?? diskBytes!;
    if (meta.exists) knownMeta.set(metaKey(path), { size: meta.size, modified: meta.modified });
    const emptyNamed = !opts.kind && !bytes.length ? kindFromName(path) : null;
    if (emptyNamed === "pdf") throw new Error("This PDF is empty (0 bytes), so there is nothing to show.");
    // Windows' "New > Word Document" makes an empty file: it opens as a blank document, which is
    // what Word does too, and the first save writes a real one.
    const blank = emptyNamed && /^(docx|xlsx|pptx)$/.test(extname(path)) ? (emptyNamed as "docx" | "xlsx" | "pptx") : null;
    if (blank) bytes = await blankOffice(blank);
    // Notes exported from another app (Google Keep, Evernote, Samsung Notes…) open as a new
    // Markdown note; the export itself is never written to.
    const noteFormat = !opts.kind && !opts.bytes ? detectNoteFormat(path, bytes) : null;
    const note = noteFormat ? await convertNote(basename(path), bytes, noteFormat) : null;
    if (note) {
      tabBytes.set(id, new TextEncoder().encode(note.markdown));
      updateTab(id, { path: null, name: note.name, kind: "markdown", convertedFrom: path, loading: false, dirty: false, saveState: "new", notice: { text: note.notice, tone: "info" } });
      void addRecent(path, "markdown");
      updateTitle();
      return id;
    }
    const kind = opts.kind ?? detectKind(path, bytes);
    const named = kindFromName(path);
    const mismatch = !opts.kind && named !== kind && ["pdf", "docx", "xlsx", "pptx"].includes(named) && bytes.length > 0;
    // Not really the document its name says, and not readable as text either: explain, don't show bytes.
    const damaged = mismatch && kind === "binary" ? KIND_LABEL[named] : undefined;
    // An older .doc, .xls or .ppt opens in the editor, and its changes go to a new modern file.
    const modern = (kind === "docx" || kind === "xlsx" || kind === "pptx") && !opts.kind ? modernSaveFormat(path) : null;
    tabBytes.set(id, bytes);
    updateTab(id, {
      kind,
      loading: false,
      dirty: !!opts.dirty,
      readonly: meta.readonly,
      baselineUnsaved: !!opts.dirty,
      damaged,
      saveAsModern: modern ?? undefined,
      // Pictures, audio, video, archives and raw data are only shown, never saved back: read-only, not "Saved".
      saveState: opts.dirty ? "recovered" : meta.readonly || VIEW_ONLY.has(kind) ? "readonly" : "saved",
      notice:
        opts.notice ??
        (mismatch && !damaged
          ? { text: `${basename(path)} does not contain a valid ${KIND_LABEL[named]} file (it may be damaged or misnamed), so it is shown as text.`, tone: "warn" }
          : modern
            ? { text: `${basename(path)} is in an older format. Your changes are saved as a new ${MODERN_LABEL[modern]} (.${modern}); the original stays as it is.`, tone: "info" }
            : meta.readonly
            ? { text: "This file is read-only. Use Save As to keep your changes elsewhere.", tone: "info" }
            : undefined),
    });
    if (meta.exists) void platform.watch(path).catch(() => {});
    if (!opts.notice && !meta.readonly) void warnIfOpenInOffice(id, path);
    void addRecent(path, kind);
    updateTitle();
    return id;
  } catch (e) {
    updateTab(id, { loading: false, error: explainError(e instanceof Error ? e.message : String(e)) });
    return id;
  }
}

/** Microsoft Office's owner-file names for a document: "~$" plus the name, and (Word, for longer
 *  names) "~$" in place of the first one or two characters. */
export function officeLockNames(name: string): string[] {
  const names = [`~$${name}`];
  const dot = name.lastIndexOf(".");
  const stemLen = dot < 0 ? name.length : dot;
  if (stemLen > 7) names.push(`~$${name.slice(2)}`);
  if (stemLen > 6) names.push(`~$${name.slice(1)}`);
  return names;
}

/** Warn when the file seems to be open in Microsoft Office too (its lock file exists next to it):
 *  saving from both places would overwrite one set of changes. */
async function warnIfOpenInOffice(id: string, path: string) {
  if (!platform.folders || !/\.(docx|xlsx|pptx|doc|xls|ppt)$/i.test(path)) return;
  const dir = dirname(path);
  for (const n of officeLockNames(basename(path))) {
    const m = await platform.stat(join(dir, n)).catch(() => null);
    if (m?.exists) {
      updateTab(id, (t) => (t.notice ? {} : { notice: { text: "This file looks open in Microsoft Office too. Save in one place only, or one set of changes will replace the other.", tone: "warn" } }));
      return;
    }
  }
}

export function openBytes(name: string, bytes: Uint8Array, opts: { kind?: Kind; dirty?: boolean; notice?: Tab["notice"]; path?: string | null; viewState?: unknown } = {}): string {
  const id = newId();
  const kind = opts.kind ?? detectKind(name, bytes);
  tabBytes.set(id, bytes);
  const tab: Tab = { id, path: opts.path ?? null, name, kind, dirty: !!opts.dirty, baselineUnsaved: !!opts.dirty, saveState: opts.dirty ? "recovered" : "new", version: 0, notice: opts.notice, viewState: opts.viewState };
  setState((s) => ({ tabs: [...s.tabs, tab] }));
  activate(id);
  return id;
}

/** Like openBytes, but a note exported from another app (a Google Keep note in a Takeout ZIP, an
 *  Evernote export…) opens as a Markdown note made from it. */
export async function openBytesOrNote(name: string, bytes: Uint8Array, opts: { notice?: Tab["notice"] } = {}): Promise<string | null> {
  const format = detectNoteFormat(name, bytes);
  if (format) {
    try {
      const note = await convertNote(name, bytes, format);
      if (note) return openBytes(note.name, new TextEncoder().encode(note.markdown), { kind: "markdown", notice: { text: note.notice, tone: "info" } });
    } catch (e) {
      toast(`${name} could not be opened as a note: ${e instanceof Error ? e.message : String(e)}`, "error");
      return null;
    }
  }
  return openBytes(name, bytes, opts);
}

const TEMPLATES: Partial<Record<Kind, string>> = {
  markdown: "",
  text: "",
  csv: "Column 1,Column 2,Column 3\n,,\n",
};

export function newFile(kind: Kind = "markdown", content?: string) {
  const name = untitledName(kind);
  return openBytes(name, new TextEncoder().encode(content ?? TEMPLATES[kind] ?? ""), { kind });
}

/** A new to-do list: a title and a few empty tasks, the cursor in the first one. */
export function newTodoList() {
  const head = "# To-do list\n\n- [ ] ";
  return openBytes(freeName("To-do list", "md"), new TextEncoder().encode(`${head}\n- [ ] \n- [ ] \n`), { kind: "markdown", viewState: { anchor: head.length } });
}

/** A new sticky note: a short note shown as a coloured card, ready to type in. It is plain Markdown;
 *  the first line, an HTML comment other apps do not show, holds its colour. */
export function newStickyNote() {
  const head = "<!-- sticky: yellow -->\n";
  return openBytes(freeName("Sticky note", "md"), new TextEncoder().encode(head), { kind: "markdown", viewState: { anchor: head.length } });
}

/** "Base.ext", or "Base 2.ext" and so on when a tab already has that name. */
function freeName(base: string, ext: string): string {
  const used = new Set(getState().tabs.map((t) => t.name));
  let name = `${base}.${ext}`;
  for (let i = 2; used.has(name); i++) name = `${base} ${i}.${ext}`;
  return name;
}

const OFFICE_TEMPLATES = {
  docx: () => import("../assets/templates/blank.docx?url"),
  xlsx: () => import("../assets/templates/blank.xlsx?url"),
  pptx: () => import("../assets/templates/blank.pptx?url"),
};

async function blankOffice(kind: "docx" | "xlsx" | "pptx"): Promise<Uint8Array> {
  const url = (await OFFICE_TEMPLATES[kind]()).default;
  return new Uint8Array(await (await fetch(url)).arrayBuffer());
}

/** New blank Word, Excel or PowerPoint document (opens in the Office editor). */
export async function newOfficeFile(kind: "docx" | "xlsx" | "pptx") {
  const bytes = await blankOffice(kind);
  const base = { docx: "Document", xlsx: "Workbook", pptx: "Presentation" }[kind];
  const used = new Set(getState().tabs.map((t) => t.name));
  let name = `${base}.${kind}`;
  for (let i = 2; used.has(name); i++) name = `${base} ${i}.${kind}`;
  return openBytes(name, bytes, { kind });
}

export async function pickAndOpen() {
  const paths = await platform.pickOpen({ multiple: true });
  for (const p of paths) await openPath(p);
}

export async function openFolder(path?: string) {
  const dir = path ?? (await platform.pickOpen({ directory: true }))[0];
  if (!dir) return;
  setState({ workspace: dir, leftOpen: true, leftView: "files" });
  persistSession();
}

export function closeFolder() {
  setState({ workspace: null });
  persistSession();
}

/** Open the same file again in a different engine (for example a CSV as plain text). */
export async function reopenAs(tabId: string, kind: Kind) {
  const tab = getState().tabs.find((t) => t.id === tabId);
  if (!tab) return;
  if (tab.path && !tab.dirty) {
    await openPath(tab.path, { kind });
    return;
  }
  const bytes = (await handles.get(tabId)?.serialize()) ?? tabBytes.get(tabId);
  if (bytes) openBytes(tab.name, bytes, { kind, path: null, notice: { text: `Opened as ${kind} from unsaved content.`, tone: "info" } });
}

export function openLink(fromTab: Tab, target: string) {
  if (/^(https?:|mailto:)/i.test(target)) {
    void platform.openExternal(target);
    return;
  }
  if (target.startsWith("#")) {
    handles.get(fromTab.id)?.goTo?.(decodeURIComponent(target.slice(1)));
    return;
  }
  const [rawPath, loc] = target.split("#");
  const base = documentFolder(fromTab, getState().workspace);
  if (!base) {
    toast("Save this file first so relative links have a folder to start from.");
    return;
  }
  let decoded = rawPath;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    /* keep as written */
  }
  // Links inside documents may only point to other files by relative path. Network shares,
  // absolute paths and other URL schemes are refused so a document cannot make the app
  // contact another machine or open arbitrary system files.
  const abs = resolveDocumentRef(base, decoded);
  if (!abs) {
    toast(`This link was not opened because it points outside the document's folder or to another computer: ${target.slice(0, 120)}`, "error");
    return;
  }
  void openPath(abs, { goTo: loc ? decodeURIComponent(loc) : undefined });
}

// ---------- save ----------

function wantSnapshot(path: string, explicit: boolean): boolean {
  const last = lastSnapshotAt.get(path) ?? 0;
  const gap = explicit ? 30_000 : 5 * 60_000;
  if (Date.now() - last < gap) return false;
  lastSnapshotAt.set(path, Date.now());
  return true;
}

export function saveTab(id: string, opts: { as?: boolean; explicit?: boolean } = {}): Promise<boolean> {
  const run = (saveChains.get(id) ?? Promise.resolve(true)).then(
    () => saveTabNow(id, opts),
    () => saveTabNow(id, opts),
  );
  saveChains.set(id, run);
  return run;
}

async function saveTabNow(id: string, opts: { as?: boolean; explicit?: boolean }): Promise<boolean> {
  const handle = handles.get(id);
  handle?.flush?.();
  const tab = getState().tabs.find((t) => t.id === id);
  if (!tab || !handle) return false;
  // A comparison writes each edited side back to its own file.
  if (tab.kind === "compare") return (await import("./compare")).saveCompare(id, opts);
  if (handle.canSave === false) {
    toast("This preview is read-only. Use Export to save it in another format.");
    return false;
  }
  if (tab.conflict === "changed" && !opts.as) {
    // Auto-save never asks: the banner above the document already offers the choice.
    if (!opts.explicit) return cancelSave(handle);
    const choice = await ask("This file changed outside the app", "Saving now replaces the other changes. They are kept in version history either way.", ["Save mine", "Cancel"]);
    if (choice !== "Save mine") return cancelSave(handle);
  }
  // Nothing to write: a clean tab already matches the file (keeps unedited files byte-identical).
  if (!opts.as && tab.path && !tab.dirty && !tab.conflict && tab.saveState !== "new") {
    cancelSave(handle);
    return true;
  }
  let path = tab.path;
  if (!path || opts.as || tab.readonly || tab.saveAsModern) {
    const modern = tab.saveAsModern;
    // A note made from another app's export is offered a place beside that export.
    const def = modern && tab.path ? withExtension(tab.path, modern) : tab.path ?? (tab.convertedFrom ? join(dirname(tab.convertedFrom), tab.name) : join(getState().workspace ?? "", firstSaveName(tab, handle)));
    path = await platform.pickSave({ defaultPath: def, filters: modern ? filtersFor(tab.kind, `x.${modern}`) : filtersFor(tab.kind, tab.name) });
    if (!path) return cancelSave(handle);
    // Saving keeps the file's own kind of content: a note named .docx would still be plain text,
    // which Word cannot open. Making another format is what Export does.
    const targetKind = kindFromName(path);
    if (!isTextual(targetKind) && targetKind !== tab.kind && targetKind !== "binary") {
      toast(`To make a ${KIND_LABEL[targetKind]} (.${extname(path)}) from ${tab.name}, use Export.`, "error", { label: "Export…", run: () => setState({ dialog: { kind: "export" } }) });
      return cancelSave(handle);
    }
    const other = getState().tabs.find((t) => t.id !== id && t.path && samePath(t.path, path!));
    if (other) {
      toast(`${basename(path)} is open in another tab. Close it first, or choose another name.`, "error");
      return cancelSave(handle);
    }
  }
  clearTimeout(autoSaveTimers.get(id));
  updateTab(id, { saveState: "saving" });
  try {
    const genAtSerialize = editGen.get(id) ?? 0;
    let bytes = await handle.serialize({ forSave: true, targetExt: extname(path) });
    // Save As between .csv and .tsv changes the delimiter so the new file reads correctly.
    const fromTab = tab.kind === "csv" && tab.path ? isTsv(tab.path) : isTsv(tab.name);
    let remountBytes: Uint8Array | null = null;
    if (tab.kind === "csv" && isTsv(path) !== fromTab) {
      const { loadCsv, toTable } = await import("../lib/csv");
      const { tableToDelimited } = await import("./exporters");
      const doc = loadCsv(bytes, fromTab ? "tsv" : "csv");
      bytes = new TextEncoder().encode(tableToDelimited(toTable(doc), isTsv(path) ? "\t" : ",", doc.eol));
      remountBytes = bytes;
    }
    const meta = await platform.writeFile(path, bytes, { snapshot: wantSnapshot(path, !!opts.explicit) });
    knownMeta.set(metaKey(path), { size: meta.size, modified: meta.modified });
    const current = getState().tabs.find((t) => t.id === id);
    const pathChanged = !tab.path || !samePath(tab.path, path);
    if (pathChanged) {
      if (tab.path && !getState().tabs.some((t) => t.id !== id && t.path && samePath(t.path, tab.path!))) void platform.unwatch(tab.path);
      void platform.watch(path).catch(() => {});
      // Comparisons showing the file save to its new name from now on.
      if (tab.path) (await import("./compare")).comparedFileMoved(tab.path, path, { bytes, meta });
    }
    savedTabs.add(id);
    const newKind = pathChanged ? kindFromName(path) : tab.kind;
    // Still dirty if the user kept typing after the content was taken for this save.
    const stillDirty = (editGen.get(id) ?? 0) !== genAtSerialize;
    updateTab(id, {
      path,
      name: basename(path),
      readonly: false,
      saveAsModern: undefined,
      baselineUnsaved: false,
      dirty: stillDirty,
      saveState: stillDirty ? "edited" : "saved",
      conflict: undefined,
      // Notes about the old file (an older format, a damaged one, recovered work) are done with now.
      notice: tab.saveAsModern || (tab.convertedFrom && !tab.path) || current?.notice?.tone === "warn" ? undefined : current?.notice?.text.startsWith("Recovered") ? undefined : current?.notice,
      error: undefined,
    });
    if (remountBytes || (pathChanged && newKind !== tab.kind && isTextual(newKind) && isTextual(tab.kind))) {
      tabBytes.set(id, bytes);
      updateTab(id, (t) => ({ kind: newKind, version: t.version + 1 }));
    }
    if (!stillDirty) void clearRecovery(id);
    // Engines adopt what was written as their baseline (and stay dirty themselves if the content
    // has changed since); stillDirty lets engines that cannot compare (Office) keep their state.
    handle.markSaved?.({ stillDirty });
    syncTabsAfterWrite(path, id);
    void addRecent(path, newKind);
    if (pathChanged) filesChanged();
    updateTitle();
    // An earlier "Could not save" message for this file is out of date now.
    setState((s) => ({ toasts: s.toasts.filter((x) => !x.text.startsWith(`Could not save ${tab.name}:`)) }));
    return true;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (msg === "Save cancelled.") {
      // The person chose Cancel in a question during the save: nothing went wrong.
      updateTab(id, { saveState: "edited", dirty: true });
      return cancelSave(handle);
    }
    // A failed save leaves the tab unsaved, so closing it still asks.
    updateTab(id, { saveState: "failed", dirty: true, error: undefined });
    toast(`Could not save ${tab.name}: ${friendlyError(msg)}`, "error", { label: "Save a copy", run: () => void saveTab(id, { as: true }) });
    return false;
  }
}

/** Other tabs showing a file that was just written (for example a CSV also open as text) must not
 *  keep stale content: unchanged ones reload it, ones with unsaved edits are told of the conflict. */
function syncTabsAfterWrite(path: string, exceptId: string) {
  for (const t of getState().tabs) {
    if (t.id === exceptId || !t.path || !samePath(t.path, path)) continue;
    if (t.dirty) updateTab(t.id, { conflict: "changed" });
    else void reloadFromDisk(t.id, false);
  }
}

/** Writes a document to its file as every save does, for views that save something other than
 *  their own tab's file (a side of a comparison): the previous content is kept in version history,
 *  the app knows the write is its own, and other tabs on the file follow. */
export async function writeDocument(path: string, bytes: Uint8Array, opts: { explicit: boolean; fromTab: string }): Promise<{ size: number; modified: number }> {
  const meta = await platform.writeFile(path, bytes, { snapshot: wantSnapshot(path, opts.explicit) });
  knownMeta.set(metaKey(path), { size: meta.size, modified: meta.modified });
  syncTabsAfterWrite(path, opts.fromTab);
  void addRecent(path, kindFromName(path));
  return { size: meta.size, modified: meta.modified };
}

/** Operating-system error codes in plain words. */
/** Messages from libraries, in plain words (they are written for programmers). */
export function explainError(msg: string): string {
  const m = msg.toLowerCase();
  // Android: a file shared for one visit cannot be opened again after the app restarts.
  if (/permission denial|securityexception|no persistable permission|not have permission to access|requires that you obtain access/.test(m)) return "Android let the app open this file only once. Open it again from where it is (Files, Drive or the app that shared it).";
  if (/maximum call stack|too much recursion|excessive node nesting/.test(m)) return "This document is nested too deeply to read or convert.";
  if (/invalid string length|array buffer allocation|out of memory|allocation failed/.test(m)) return "This document is too large to convert here.";
  if (/uncompressed data size mismatch|invalid (length\/literal|distance|stored block|code lengths)|corrupted zip|end of central directory|crc32/.test(m)) return "This file is damaged: its packed contents cannot be read.";
  if (/invalid pdf structure|invalid xref|no pdf header|missing pdf|bad xref|invalid root reference/.test(m)) return "This PDF is damaged and cannot be read.";
  if (/is this a zip file|not a zip|invalid signature|unsupported (compression|encryption)/.test(m)) return "This file is damaged or is not really a ZIP archive.";
  if (/encrypted zip|password/.test(m) && /zip/.test(m)) return "This archive is protected with a password, which is not supported here.";
  // Library messages sometimes ask to file a report with them; that is not for the person here.
  return msg.replace(/\s*please report this to \S+\.?/i, "").trim();
}

export function friendlyError(msg: string): string {
  const m = msg.toLowerCase();
  if (/eacces|eperm|access is denied|permission denied|os error 5\b|os error 13\b/.test(m)) return "you do not have permission to change this file, or it is open in another program. Try Save As to keep a copy.";
  if (/enospc|no space|os error 28\b|os error 112\b/.test(m)) return "the disk is full.";
  if (/enoent|not found|os error 2\b|os error 3\b/.test(m)) return "its folder no longer exists.";
  if (/ebusy|being used by another process|os error 32\b|os error 33\b/.test(m)) return "another program is using the file. Close it there and try again.";
  if (/erofs|read-only file system/.test(m)) return "the drive is read-only.";
  return explainError(msg);
}

/** A save that stopped before writing: engines drop anything they prepared for it. */
function cancelSave(handle: { cancelSave?: () => void } | undefined): false {
  handle?.cancelSave?.();
  return false;
}

/** Called by engines whenever content changes. */
export function contentChanged(id: string) {
  const tab = getState().tabs.find((t) => t.id === id);
  if (!tab) return;
  bumpEdit(id);
  if (!tab.dirty || tab.saveState === "saved" || tab.saveState === "saving") updateTab(id, { dirty: true, saveState: "edited" });
  updateTitle();
  const { autoSave } = getState().settings;
  // Saving a very large file takes a moment of work each time, so it waits for a longer pause in typing.
  const big = (tabBytes.get(id)?.length ?? 0) > 20 * 1024 * 1024;
  if (autoSave && tab.path && isTextual(tab.kind) && !tab.conflict && !tab.readonly) {
    clearTimeout(autoSaveTimers.get(id));
    autoSaveTimers.set(id, window.setTimeout(() => void saveTab(id), big ? 4000 : 900));
  }
  scheduleRecovery(id, big ? 8000 : 1500);
}

function scheduleRecovery(id: string, delay: number) {
  clearTimeout(recoveryTimers.get(id));
  recoveryTimers.set(id, window.setTimeout(() => void writeRecovery(id), delay));
}

async function writeRecovery(id: string, fresh = false) {
  const tab = getState().tabs.find((t) => t.id === id);
  const handle = handles.get(id);
  if (!tab || !handle || !tab.dirty || handle.canSave === false) return;
  // A save is writing this document right now; take the copy afterwards only if it is still unsaved.
  if (tab.saveState === "saving" && !fresh) return scheduleRecovery(id, 1500);
  try {
    if (tab.kind === "compare") {
      // A comparison's unsaved edits come back as unsaved edits of the files edited in it: one
      // copy per edited side; a side saved since then is no longer kept.
      const copies = (await import("./compare")).recoveryCopies(id);
      const now = getState().tabs.find((t) => t.id === id);
      if (!copies || !now || !now.dirty || now.saveState === "saving") return;
      await recoveryOp(id, async () => {
        sideRecovery.add(id);
        for (const side of SIDES) {
          const c = copies.find((x) => x.side === side);
          if (c) await platform.recoveryWrite(`${id}-${side}`, JSON.stringify(c.meta), c.bytes);
          else await platform.recoveryClear(`${id}-${side}`);
        }
      });
      return;
    }
    const bytes = await handle.serialize({ fresh });
    // The tab may have been saved, cleaned or closed while serializing.
    const now = getState().tabs.find((t) => t.id === id);
    if (!now || !now.dirty || now.saveState === "saving") return;
    const meta = { path: now.path, name: now.name, kind: now.kind };
    await recoveryOp(id, () => platform.recoveryWrite(id, JSON.stringify(meta), bytes));
  } catch {
    /* recovery is best effort */
  }
}

/** Takes the tab's recovery copy again now (after part of it was saved), or drops it when clean. */
export function refreshRecovery(id: string): Promise<void> {
  clearTimeout(recoveryTimers.get(id));
  const tab = getState().tabs.find((t) => t.id === id);
  if (!tab?.dirty) return clearRecovery(id).then(() => {});
  return writeRecovery(id, true);
}

export async function flushAll() {
  const tabs = getState().tabs.filter((t) => t.dirty);
  // On quit, recovery copies are taken now (not from a recent cache).
  await Promise.all(tabs.map((t) => writeRecovery(t.id, true)));
  await persistSessionNow();
}

// ---------- close ----------

/** Closes a tab, asking about unsaved changes unless the person already chose to discard them. */
/** Gives the tab's file a new name in its folder (an unsaved tab, the name its first save suggests).
 *  Typed without an extension, the old one is kept.
 *  Tabs on the same file, the recent and pinned lists, and the file's version history follow it. */
export async function renameTab(id: string, typed: string): Promise<boolean> {
  // A save already running for this file finishes first (it writes to the old name), and saves
  // asked for meanwhile wait until the file has its new name.
  const run = (saveChains.get(id) ?? Promise.resolve(true)).then(
    () => renameNow(id, typed),
    () => renameNow(id, typed),
  );
  saveChains.set(id, run.then(() => true, () => true));
  return run;
}

/** Whether what follows the last dot is an extension ("notes v1.2" has none: "2" is part of the name). */
const looksLikeExtension = (e: string) => /^[a-z0-9]{1,8}$/i.test(e) && /[a-z]/i.test(e);

async function renameNow(id: string, typed: string): Promise<boolean> {
  const tab = getState().tabs.find((t) => t.id === id);
  if (!tab) return false;
  let name = typed.trim();
  const ext = extname(tab.name);
  if (name && ext && !looksLikeExtension(extname(name))) name = `${name}.${ext}`;
  if (!name || name === tab.name) return true;
  if (!tab.path) {
    // Not saved yet: the name is what the first save suggests.
    if (/[\\/:*?"<>|\u0000-\u001f]|\.$/.test(name)) {
      toast("A file name cannot contain / \\ : * ? \" < > | or end with a dot.", "error");
      return false;
    }
    updateTab(id, { name });
    updateTitle();
    return true;
  }
  const from = tab.path;
  // Other tabs on the same file finish their saves too.
  await Promise.all(getState().tabs.filter((t) => t.id !== id && t.path && samePath(t.path, from)).map((t) => saveChains.get(t.id)?.catch(() => false)));
  // As File Explorer does: a different extension can make the file unusable, so it is asked about.
  if (extname(name) !== ext) {
    const choice = await ask(
      `Change the extension to .${extname(name) || "(none)"}?`,
      `${tab.name} is a ${KIND_LABEL[tab.kind]} file. With another extension it may not open correctly. To make a different kind of file from it, use Export.`,
      ["Change it", "Cancel"],
    );
    if (choice !== "Change it") return false;
  }
  let to: string;
  try {
    to = await platform.rename(from, name);
  } catch (e) {
    toast(`Could not rename ${tab.name}: ${explainError(e instanceof Error ? e.message : String(e))}`, "error");
    return false;
  }
  const known = knownMeta.get(metaKey(from));
  if (known) knownMeta.set(metaKey(to), known);
  void platform.unwatch(from).catch(() => {});
  void platform.watch(to).catch(() => {});
  const oldKind = kindFromName(from);
  const kind = kindFromName(to);
  for (const t of getState().tabs) {
    if (!t.path || !samePath(t.path, from)) continue;
    updateTab(t.id, { path: to, name: basename(to) });
    // A text file renamed to another text kind (notes.txt → notes.md) is shown as its new kind;
    // a tab that was reopened as something else on purpose keeps that.
    if (!t.dirty && t.kind === oldKind && kind !== t.kind && isTextual(kind) && isTextual(t.kind)) {
      const bytes = await platform.readFile(to).catch(() => null);
      if (bytes) {
        tabBytes.set(t.id, bytes);
        updateTab(t.id, (x) => ({ kind, version: x.version + 1 }));
      }
    }
  }
  // Recent and Pinned follow in the same step as the tab (nothing awaited in between).
  const recent = getState().recent.map((r) => (samePath(r.path, from) ? { ...r, path: to, kind } : r));
  const pinned = getState().pinned.map((p) => (samePath(p, from) ? to : p));
  setState({ recent, pinned });
  (await import("./compare")).comparedFileMoved(from, to);
  void platform.stateSet("recent", JSON.stringify(recent)).catch(() => {});
  void platform.stateSet("pinned", JSON.stringify(pinned)).catch(() => {});
  filesChanged();
  updateTitle();
  toast(`Renamed to ${basename(to)}`);
  return true;
}

/** Lists of a folder's files kept elsewhere (the palette's) are out of date. */
export function filesChanged() {
  window.dispatchEvent(new Event("app:files-changed"));
}

export async function closeTab(id: string, opts: { discard?: boolean } = {}): Promise<boolean> {
  handles.get(id)?.flush?.();
  const tab = getState().tabs.find((t) => t.id === id);
  if (!tab) return true;
  if (tab.dirty && !opts.discard) {
    const autoSaves = getState().settings.autoSave && tab.path && isTextual(tab.kind) && !tab.conflict;
    const saved = autoSaves ? await saveTab(id) : false;
    if (!saved) {
      const choice = await ask(`Save changes to ${tab.name}?`, "Your changes will be lost if you don't save them.", ["Save", "Don't save", "Cancel"]);
      if (choice === "Cancel" || choice === null) return false;
      if (choice === "Save" && !(await saveTab(id, { explicit: true }))) return false;
    }
  }
  clearTimeout(autoSaveTimers.get(id));
  clearTimeout(recoveryTimers.get(id));
  void clearRecovery(id);
  if (tab.kind === "compare") void import("./compare").then((m) => m.forgetCompare(id));
  editGen.delete(id);
  handles.delete(id);
  tabBytes.delete(id);
  savedTabs.delete(id);
  mru = mru.filter((x) => x !== id);
  setState((s) => {
    const idx = s.tabs.findIndex((t) => t.id === id);
    const tabs = s.tabs.filter((t) => t.id !== id);
    const { [id]: _a, ...toolbar } = s.toolbar;
    const { [id]: _b, ...status } = s.status;
    const { [id]: _c, ...outline } = s.outline;
    const nextActive = s.activeId === id ? mru.find((m) => tabs.some((t) => t.id === m)) ?? tabs[Math.min(idx, tabs.length - 1)]?.id ?? null : s.activeId;
    return {
      tabs,
      toolbar,
      status,
      outline,
      activeId: nextActive,
      closed: tab.path ? [{ path: tab.path, kind: tab.kind, index: idx }, ...s.closed].slice(0, 20) : s.closed,
    };
  });
  if (tab.path && !getState().tabs.some((t) => t.path && samePath(t.path, tab.path!))) void platform.unwatch(tab.path);
  if (!getState().tabs.length) lastTabClosed = true;
  activate(getState().activeId);
  persistSession();
  return true;
}

let lastTabClosed = false;
/** True once after the last tab was closed (the home screen then takes the keyboard; at startup it
 *  does not, so nothing looks chosen before the person has done anything). */
export function takeLastTabClosed(): boolean {
  const v = lastTabClosed;
  lastTabClosed = false;
  return v;
}

export async function reopenClosed() {
  const [first, ...rest] = getState().closed;
  if (!first) return;
  setState({ closed: rest });
  const id = await openPath(first.path, { kind: first.kind });
  // Back where it was in the tab strip.
  if (id && first.index !== undefined) moveTab(id, Math.min(first.index, getState().tabs.length - 1));
}

export function switchTab(delta: number) {
  const s = getState();
  if (!s.tabs.length) return;
  const idx = s.tabs.findIndex((t) => t.id === s.activeId);
  activate(s.tabs[(idx + delta + s.tabs.length) % s.tabs.length].id);
}

export function switchToRecentTab() {
  const other = mru.find((m) => m !== getState().activeId && getState().tabs.some((t) => t.id === m));
  if (other) activate(other);
  else switchTab(1);
}

export function moveTab(id: string, toIndex: number) {
  setState((s) => {
    const tabs = s.tabs.slice();
    const from = tabs.findIndex((t) => t.id === id);
    if (from < 0) return {};
    const [t] = tabs.splice(from, 1);
    tabs.splice(Math.max(0, Math.min(toIndex, tabs.length)), 0, t);
    return { tabs };
  });
  persistSession();
}

// ---------- external changes ----------

const changeTimers = new Map<string, number>();

export function handleExternalChange(path: string) {
  clearTimeout(changeTimers.get(path));
  changeTimers.set(path, window.setTimeout(() => void checkExternal(path), 350));
}

async function checkExternal(path: string) {
  const tabs = getState().tabs.filter((t) => t.path && samePath(t.path, path));
  if (!tabs.length) return;
  const meta = await platform.stat(path);
  const known = knownMeta.get(metaKey(path));
  if (meta.exists && known && known.size === meta.size && known.modified === meta.modified) return;
  for (const tab of tabs) {
    if (!meta.exists) {
      updateTab(tab.id, { conflict: "deleted", notice: undefined });
      continue;
    }
    if (tab.dirty) {
      updateTab(tab.id, { conflict: "changed" });
    } else {
      await reloadFromDisk(tab.id, false);
      toast(`${tab.name} was updated by another program and reloaded.`);
    }
  }
}

export async function reloadFromDisk(id: string, keepMineAsVersion = true) {
  const tab = getState().tabs.find((t) => t.id === id);
  if (!tab?.path) return;
  const handle = handles.get(id);
  try {
    if (keepMineAsVersion && handle && tab.dirty && handle.canSave !== false) {
      await platform.snapshotWrite(tab.path, await handle.serialize(), "kept before reload");
    }
    const bytes = await platform.readFile(tab.path);
    const meta = await platform.stat(tab.path);
    knownMeta.set(metaKey(tab.path), { size: meta.size, modified: meta.modified });
    tabBytes.set(id, bytes);
    updateTab(id, (t) => ({ version: t.version + 1, dirty: false, saveState: "saved", conflict: undefined, viewState: handle?.viewState?.() }));
    void clearRecovery(id);
    updateTitle();
  } catch (e) {
    toast(`Could not reload: ${e instanceof Error ? e.message : e}`, "error");
  }
}

export function keepMine(id: string) {
  updateTab(id, { conflict: undefined, dirty: true, saveState: "edited" });
}

/** Replace a tab's content with other bytes (restore a version) as an unsaved edit. */
export function replaceContent(id: string, bytes: Uint8Array, note: string) {
  tabBytes.set(id, bytes);
  updateTab(id, (t) => ({ version: t.version + 1, dirty: true, baselineUnsaved: true, saveState: "edited", notice: { text: note, tone: "info" } }));
  contentChanged(id);
}

// ---------- session ----------

let sessionTimer = 0;
export function persistSession() {
  clearTimeout(sessionTimer);
  sessionTimer = window.setTimeout(() => void persistSessionNow(), 400);
}

async function persistSessionNow() {
  const s = getState();
  if (!s.ready) return;
  const session = {
    tabs: s.tabs.filter((t) => t.path).map((t) => ({ path: t.path, kind: t.kind, viewState: handles.get(t.id)?.viewState?.() })),
    active: s.tabs.find((t) => t.id === s.activeId)?.path ?? null,
    workspace: s.workspace,
    leftOpen: s.leftOpen,
    leftView: s.leftView,
    rightOpen: s.rightOpen,
    rightView: s.rightView,
  };
  await platform.stateSet("session", JSON.stringify(session)).catch(() => {});
}

async function readJson<T>(name: string, fallback: T): Promise<T> {
  try {
    const raw = await platform.stateGet(name);
    return raw ? { ...(fallback as object), ...JSON.parse(raw) } as T : fallback;
  } catch {
    return fallback;
  }
}

export async function startup() {
  const settings = await readJson<Settings>("settings", DEFAULT_SETTINGS);
  const list = async <T,>(name: string): Promise<T[]> => {
    try {
      const raw = await platform.stateGet(name);
      const v = raw ? JSON.parse(raw) : [];
      return Array.isArray(v) ? v : [];
    } catch {
      return []; // a damaged state file must never stop the app from starting
    }
  };
  setState({ settings, recent: await list("recent"), pinned: await list("pinned") });

  const session = await readJson<{ tabs: { path: string; kind: Kind; viewState?: unknown }[]; active: string | null; workspace: string | null; leftOpen?: boolean; leftView?: State["leftView"]; rightOpen?: boolean; rightView?: State["rightView"] }>("session", { tabs: [], active: null, workspace: null });
  setState({
    workspace: session.workspace ?? null,
    leftOpen: !!session.leftOpen,
    leftView: session.leftView ?? "files",
    rightOpen: !!session.rightOpen,
    rightView: session.rightView ?? "preview",
  });
  restoringSession = true;
  for (const t of session.tabs ?? []) {
    const meta = await platform.stat(t.path).catch(() => null);
    if (meta?.exists) await openPath(t.path, { kind: t.kind, activate: false, viewState: t.viewState });
  }

  // Recover unsaved work from the last run (crash or quit with unsaved changes).
  const recovered = await platform.recoveryList().catch(() => []);
  /** Tabs given recovered changes in this loop. */
  const filled = new Set<string>();
  for (const r of recovered) {
    try {
      let meta = JSON.parse(r.meta) as { path: string | null; name: string; kind: Kind };
      const bytes = await platform.recoveryRead(r.id);
      const notice = { text: "Recovered unsaved changes from your last session.", tone: "info" as const };
      const existing = meta.path ? findTabByPath(meta.path, meta.kind) : undefined;
      const taken = meta.path ? getState().tabs.find((t) => filled.has(t.id) && t.path && samePath(t.path, meta.path!)) : undefined;
      let newTabId: string | null;
      if (taken) {
        // A second set of unsaved changes to one file (its own tab's and a comparison's): neither
        // replaces the other; this one opens in a tab of its own, not saved to a file yet.
        const name = basename(meta.path!);
        meta = { ...meta, path: null, name };
        newTabId = openBytes(name, bytes, {
          kind: meta.kind,
          dirty: true,
          path: null,
          notice: { text: `Recovered other unsaved changes to ${name} from your last session. The file's own tab has the rest; save this copy under another name or copy what you need from it.`, tone: "info" },
        });
      } else if (existing) {
        tabBytes.set(existing.id, bytes);
        updateTab(existing.id, (t) => ({ version: t.version + 1, dirty: true, baselineUnsaved: true, saveState: "recovered", notice }));
        newTabId = existing.id;
      } else if (meta.path && (await platform.stat(meta.path)).exists) {
        newTabId = await openPath(meta.path, { kind: meta.kind, bytes, dirty: true, notice, activate: false });
      } else {
        newTabId = openBytes(meta.path ? basename(meta.path) : meta.name, bytes, { kind: meta.kind, dirty: true, notice, path: null });
      }
      if (newTabId !== r.id) await platform.recoveryClear(r.id);
      if (newTabId) {
        filled.add(newTabId);
        await platform.recoveryWrite(newTabId, JSON.stringify(meta), bytes);
      }
    } catch {
      await platform.recoveryClear(r.id);
    }
  }

  const activePath = session.active;
  const active = (activePath && findTabByPath(activePath)) || getState().tabs[getState().tabs.length - 1];
  restoringSession = false;
  setState({ ready: true });
  // Do not take focus away from a file opened while the session was coming back.
  if (!openedDuringRestore || !getState().activeId) activate(active?.id ?? null);

  for (const p of await platform.launchFiles().catch(() => [])) await openPath(p);
}

type State = ReturnType<typeof getState>;

// ---------- export helpers ----------

export function suggestExportPath(tab: Tab, ext: string, suffix = ""): string {
  // A note converted from another file (a Keep page) sits, unsaved, next to the file it came from.
  const base = tab.path ?? (tab.convertedFrom ? join(dirname(tab.convertedFrom), tab.name) : join(getState().workspace ?? "", tab.name));
  // Never suggest the file being exported (a misnamed report.pdf exported to PDF), nor the file
  // it was converted from (Shop.html, read as the note Shop.md, exported to HTML).
  const p0 = withExtension(base, ext);
  if (!suffix && [tab.path, tab.convertedFrom].some((f) => f && samePath(p0, f))) suffix = " (exported)";
  return suffix ? p0.replace(new RegExp(`\\.${ext}$`), `${suffix}.${ext}`) : p0;
}

/** Whether an export may write to a path: never over the file it comes from. */
export function exportTargetOk(tab: Tab, target: string): boolean {
  if (tab.path && samePath(tab.path, target)) {
    toast(`${basename(target)} is the file you are exporting from. Choose another name.`, "error");
    return false;
  }
  if (tab.convertedFrom && samePath(tab.convertedFrom, target)) {
    toast(`${basename(target)} is the file this note was made from. Choose another name.`, "error");
    return false;
  }
  return true;
}
