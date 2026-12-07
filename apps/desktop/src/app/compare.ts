/** The Compare view: two texts side by side in a tab of their own ("a.md ↔ b.md"). This module
 *  gathers what each side shows (an open tab, a file, an earlier version), opens the comparison,
 *  and saves the sides edited in it back to their own files through the normal save path. */
import { platform, type SnapshotInfo } from "../platform";
import { basename, dirname, samePath } from "../lib/paths";
import { detectKind, type Kind } from "../lib/formats";
import { compareTabName } from "../lib/diff";
import { bytesEqual } from "../lib/textcodec";
import { getState, setState, updateTab, handles, tabBytes, toast, newId, savedTabs, type Tab } from "./store";
import { activate, isTextual, writeDocument, updateTitle, friendlyError, explainError, refreshRecovery } from "./actions";
import { ask } from "./dialogs";

/** Larger texts are not compared (the view would become slow to scroll and edit). */
export const MAX_COMPARE_BYTES = 5 * 1024 * 1024;

export type SideName = "left" | "right";

export interface CompareSide {
  /** The file's name. */
  label: string;
  /** The file this side is saved to; null when it has none (an unsaved tab, an earlier version). */
  path: string | null;
  bytes: Uint8Array;
  kind: Kind;
  /** One line under the name: the folder, or which version this is. */
  detail: string;
  /** Tells two sides of the same name apart in the tab's name (an earlier version's date). */
  note?: string;
  /** Why this side cannot be edited here; editable when not set. */
  readonlyReason?: string;
  /** The file's size and time when it was read or last saved from here, to notice changes made
   *  elsewhere before writing over them. */
  meta?: { size: number; modified: number };
}

export interface CompareSpec {
  left: CompareSide;
  right: CompareSide;
}

/** What the Compare view offers for saving, while it is shown. */
export interface CompareControl {
  dirtySides(): SideName[];
  /** The side's text, encoded as its file was (encoding, byte-order mark, line endings). */
  serializeSide(side: SideName): Promise<Uint8Array>;
  /** The bytes from the last serializeSide were written. */
  markSideSaved(side: SideName): void;
  /** The side's text as bytes for a recovery copy (asks nothing, changes nothing). */
  copySide(side: SideName): Uint8Array;
}

const specs = new Map<string, CompareSpec>();
const controls = new Map<string, CompareControl>();

export const compareSpec = (tabId: string): CompareSpec | undefined => specs.get(tabId);

export function registerCompareControl(tabId: string, c: CompareControl): () => void {
  controls.set(tabId, c);
  return () => {
    if (controls.get(tabId) === c) controls.delete(tabId);
  };
}

/** The comparison's tab was closed. */
export function forgetCompare(tabId: string) {
  specs.delete(tabId);
  controls.delete(tabId);
}

const mb = (n: number) => `${(n / 1048576).toFixed(1)} MB`;

/** Why a side cannot be compared, or null. */
function refusal(s: CompareSide): string | null {
  if (s.bytes.length > MAX_COMPARE_BYTES) return `${s.label} is ${mb(s.bytes.length)}. Compare works with text files of up to ${mb(MAX_COMPARE_BYTES)} each.`;
  if (!isTextual(s.kind)) return `${s.label} is not a text file. Compare works with notes, code and other plain text, CSV included.`;
  return null;
}

const sameFile = (a: CompareSide, b: CompareSide) => !!a.path && !!b.path && samePath(a.path, b.path) && !a.note && !b.note;

/** Opens the comparison in a tab of its own (or shows the one already open for the same two files). */
export function openCompare(left: CompareSide, right: CompareSide): string | null {
  for (const s of [left, right]) {
    const why = refusal(s);
    if (why) {
      toast(why, "error");
      return null;
    }
  }
  if (sameFile(left, right)) {
    toast(`That is ${left.label} itself. Choose another file to compare it with.`, "error");
    return null;
  }
  const existing = getState().tabs.find((t) => {
    const s = t.kind === "compare" ? specs.get(t.id) : undefined;
    return s && ((sameFile(s.left, left) && sameFile(s.right, right)) || (sameFile(s.left, right) && sameFile(s.right, left)));
  });
  if (existing) {
    activate(existing.id);
    return existing.id;
  }
  const id = newId();
  specs.set(id, { left, right });
  const editable = !left.readonlyReason || !right.readonlyReason;
  const tab: Tab = { id, path: null, name: compareTabName(left, right), kind: "compare", dirty: false, saveState: editable ? "saved" : "readonly", readonly: !editable, version: 0 };
  setState((s) => ({ tabs: [...s.tabs, tab] }));
  activate(id);
  return id;
}

/** A side showing an open tab: what is in the tab now. It can be edited here when the tab is a
 *  saved file without unsaved changes (otherwise there would be two different edits of one file). */
async function sideFromTab(tab: Tab): Promise<CompareSide> {
  let bytes: Uint8Array | undefined;
  let meta: CompareSide["meta"];
  if (tab.path && !tab.dirty && !tab.baselineUnsaved) {
    try {
      const [b, m] = await Promise.all([platform.readFile(tab.path), platform.stat(tab.path)]);
      bytes = b;
      meta = { size: m.size, modified: m.modified };
    } catch {
      /* shown from the tab instead */
    }
  }
  if (!bytes) {
    const h = handles.get(tab.id);
    bytes = h ? await h.serialize() : tabBytes.get(tab.id) ?? new Uint8Array();
  }
  const readonlyReason = !tab.path
    ? "Not saved to a file yet"
    : tab.dirty || tab.baselineUnsaved
      ? "It has unsaved changes in its own tab. Save them there to edit it here."
      : tab.readonly
        ? "The file is read-only"
        : undefined;
  return { label: tab.name, path: tab.path, bytes, kind: tab.kind, detail: tab.path ? dirname(tab.path) : "Not saved yet", readonlyReason, meta };
}

/** A side showing a file: the open tab's content if it is open, else the file as it is on disk. */
async function sideFromPath(path: string): Promise<CompareSide> {
  const open = getState().tabs.find((t) => t.path && samePath(t.path, path) && isTextual(t.kind));
  if (open) return sideFromTab(open);
  const meta = await platform.stat(path);
  if (!meta.exists) throw new Error(`${basename(path)} was not found. It may have been moved, renamed or deleted.`);
  // Not read at all when it is too large.
  if (meta.size > MAX_COMPARE_BYTES) throw new Error(`${basename(path)} is ${mb(meta.size)}. Compare works with text files of up to ${mb(MAX_COMPARE_BYTES)} each.`);
  const bytes = await platform.readFile(path);
  return {
    label: basename(path),
    path,
    bytes,
    kind: detectKind(path, bytes),
    detail: dirname(path),
    readonlyReason: meta.readonly ? "The file is read-only" : undefined,
    meta: { size: meta.size, modified: meta.modified },
  };
}

async function attempt(f: () => Promise<unknown>) {
  try {
    await f();
  } catch (e) {
    toast(`Could not compare: ${explainError(e instanceof Error ? e.message : String(e))}`, "error");
  }
}

/** An open tab with another tab or a file: the file chosen goes on the left, as the starting point,
 *  and the tab's own text on the right, so what the tab has that the other does not reads as added. */
export function compareTabWith(tabId: string, other: { tabId: string } | { path: string }) {
  return attempt(async () => {
    const tab = getState().tabs.find((t) => t.id === tabId);
    if (!tab) return;
    const otherTab = "tabId" in other ? getState().tabs.find((t) => t.id === other.tabId) : undefined;
    if ("tabId" in other && !otherTab) return;
    const base = otherTab ? await sideFromTab(otherTab) : await sideFromPath((other as { path: string }).path);
    openCompare(base, await sideFromTab(tab));
  });
}

/** Swap sides: the left becomes the right, and the other way round (the counts follow). */
export function swapCompare(tabId: string) {
  const spec = specs.get(tabId);
  if (!spec) return;
  specs.set(tabId, { left: spec.right, right: spec.left });
  updateTab(tabId, { name: compareTabName(spec.right, spec.left) });
  updateTitle();
}

/** Asks for a file to compare a tab with. */
export async function pickAndCompareWith(tabId: string) {
  const [p] = await platform.pickOpen({ multiple: false });
  if (p) await compareTabWith(tabId, { path: p });
}

export function compareFiles(a: string, b: string) {
  return attempt(async () => {
    openCompare(await sideFromPath(a), await sideFromPath(b));
  });
}

/** "Compare two files…": both chosen at once, or one after the other. */
export async function pickAndCompareFiles() {
  const first = await platform.pickOpen({ multiple: true });
  if (!first.length) return;
  let second = first[1];
  if (!second) {
    toast(`Now choose the file to compare ${basename(first[0])} with.`);
    [second] = await platform.pickOpen({ multiple: false });
    if (!second) return;
  }
  await compareFiles(first[0], second);
}

/** An earlier version from version history (on the left) with the tab's current text (on the right). */
export function compareWithVersion(tab: Tab, snap: SnapshotInfo) {
  return attempt(async () => {
    if (!tab.path) return;
    const bytes = await platform.snapshotRead(tab.path, snap.id);
    const when = new Date(snap.created).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
    const left: CompareSide = {
      label: tab.name,
      path: null,
      bytes,
      kind: tab.kind,
      detail: `Earlier version, ${when}`,
      note: when,
      readonlyReason: "An earlier version. To go back to it, use Restore in Version history.",
    };
    openCompare(left, await sideFromTab(tab));
  });
}

export interface SideRecovery {
  side: SideName;
  meta: { path: string | null; name: string; kind: Kind };
  bytes: Uint8Array;
}

/** What to keep of a comparison's unsaved edits if the app closes before they are saved: each
 *  edited side, as unsaved changes to its own file (one copy per side). Null when the comparison
 *  is not shown (nothing can be read from it). */
export function recoveryCopies(tabId: string): SideRecovery[] | null {
  const spec = specs.get(tabId);
  const ctl = controls.get(tabId);
  if (!spec || !ctl) return null;
  const dirty = ctl.dirtySides();
  return (["left", "right"] as const)
    .filter((name) => dirty.includes(name) && spec[name].path)
    .map((name) => {
      const s = spec[name];
      return { side: name, meta: { path: s.path, name: s.label, kind: s.kind }, bytes: ctl.copySide(name) };
    });
}

/** A compared file was renamed (F2) or its tab saved under a new name (Save As): the comparison
 *  saves to the new file from now on. `written` is what Save As wrote there: when it is the side's
 *  own text, the new file counts as unchanged since it was read, otherwise saving asks first. */
export function comparedFileMoved(from: string, to: string, written?: { bytes: Uint8Array; meta: { size: number; modified: number } }) {
  for (const [tabId, spec] of specs) {
    let changed = false;
    for (const s of [spec.left, spec.right]) {
      if (!s.path || s.note || !samePath(s.path, from)) continue;
      s.path = to;
      s.label = basename(to);
      s.detail = dirname(to);
      if (written && bytesEqual(written.bytes, s.bytes)) s.meta = { size: written.meta.size, modified: written.meta.modified };
      changed = true;
    }
    if (!changed) continue;
    updateTab(tabId, { name: compareTabName(spec.left, spec.right) });
    window.dispatchEvent(new CustomEvent("app:compare-changed", { detail: tabId }));
  }
}

// ---------- saving ----------

/** Whether a side may be written now: asks when its file changed or went away since it was read,
 *  or when another tab has unsaved changes to it. Never writes over someone else's work silently. */
async function mayWrite(s: CompareSide, tabId: string): Promise<boolean> {
  const path = s.path!;
  const meta = await platform.stat(path);
  if (!meta.exists) {
    if ((await ask(`${s.label} was moved or deleted`, "Saving writes it again where it was, with the text shown here.", ["Save it again", "Cancel"])) !== "Save it again") return false;
  } else if (s.meta && (meta.size !== s.meta.size || meta.modified !== s.meta.modified)) {
    const choice = await ask(
      `${s.label} changed since this comparison was opened`,
      "Saving replaces those changes with the text shown here. They are kept in version history either way.",
      ["Save mine", "Cancel"],
    );
    if (choice !== "Save mine") return false;
  }
  const other = getState().tabs.find((t) => t.id !== tabId && t.path && samePath(t.path, path) && t.dirty);
  if (other) {
    const choice = await ask(
      `${s.label} has unsaved changes in another tab`,
      "Saving here replaces the file. That tab then offers to keep its own version or to use this one.",
      ["Save here", "Cancel"],
    );
    if (choice !== "Save here") return false;
  }
  return true;
}

/** Saves each edited side of a comparison to its own file. True when nothing is left unsaved. */
export async function saveCompare(tabId: string, opts: { as?: boolean; explicit?: boolean }): Promise<boolean> {
  const tab = getState().tabs.find((t) => t.id === tabId);
  const spec = specs.get(tabId);
  const ctl = controls.get(tabId);
  if (!tab || !spec || !ctl) return false;
  if (opts.as) {
    toast("A comparison has no file of its own: Save writes each edited side back to its file. To keep the differences, use Export.");
    return false;
  }
  const sides = ctl.dirtySides();
  if (!sides.length) return true;
  updateTab(tabId, { saveState: "saving" });
  let failed = false;
  let saved = false;
  for (const name of sides) {
    const s = spec[name];
    if (!s.path || s.readonlyReason) continue;
    try {
      if (!(await mayWrite(s, tabId))) continue;
      const bytes = await ctl.serializeSide(name);
      s.meta = await writeDocument(s.path, bytes, { explicit: !!opts.explicit, fromTab: tabId });
      s.bytes = bytes;
      ctl.markSideSaved(name);
      saved = true;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (msg === "Save cancelled.") continue;
      failed = true;
      toast(`Could not save ${s.label}: ${friendlyError(msg)}`, "error");
    }
  }
  if (saved) savedTabs.add(tabId);
  const dirty = ctl.dirtySides().length > 0;
  updateTab(tabId, { dirty, saveState: failed ? "failed" : dirty ? "edited" : "saved" });
  updateTitle();
  // The recovery copies follow: a side saved now is no longer kept as unsaved work.
  if (saved) void refreshRecovery(tabId);
  return !dirty;
}
