/** The single command registry: shell commands plus the active engine's commands.
 *  Everything here appears in the palette; the menu and shortcuts use the same entries. */
import { platform } from "../platform";
import { getState, setState, activeTab, handles, toast } from "./store";
import {
  newFile, newOfficeFile, pickAndOpen, openFolder, closeFolder, saveTab, closeTab, reopenClosed, switchTab,
  switchToRecentTab, updateSettings, reopenAs, isTextual, openBytes, newTodoList, newStickyNote, openPath,
} from "./actions";
import type { Command } from "./editor-api";

/** Whether Word, Excel and PowerPoint files can be edited here (learned once at start). */
let officeEditing = false;
void platform.officePack().then((p) => (officeEditing = p.available)).catch(() => {});
import type { MenuItem } from "../shell/Menu";

const withTab = (f: (id: string) => void) => () => {
  const t = activeTab();
  if (t) f(t.id);
};

export function toggleFocusMode() {
  const on = !getState().focusMode;
  setState({ focusMode: on });
  if (on) toast(window.matchMedia("(hover: none)").matches ? "Focus mode. Use the back gesture to leave." : "Focus mode. Press F11 or Esc to leave.");
  // The hint about leaving is done once focus mode is.
  else setState((s) => ({ toasts: s.toasts.filter((t) => !t.text.startsWith("Focus mode.")) }));
  void platform.setFullscreen(on);
}

export function openPalette(query = "") {
  setState({ palette: { open: true, query } });
}

/** A searchable list of one kind of choice: the file's language, or the text tools. */
export function openPicker(picker: "language" | "textTools") {
  setState({ palette: { open: true, query: "", picker } });
}

/** "Compare with…": the palette lists the files to compare a tab with (open tabs, recent files,
 *  the folder's files, or any file on the computer). */
export function openCompareWith(tabId: string) {
  setState({ palette: { open: true, query: "", compareFrom: tabId } });
}

export function shellCommands(): Command[] {
  const tab = activeTab();
  const s = getState();
  // The theme on screen (System follows Windows).
  const shownDark = s.settings.theme === "dark" || (s.settings.theme === "system" && window.matchMedia("(prefers-color-scheme: dark)").matches);
  const cmds: Command[] = [
    { id: "file.newMarkdown", title: "New note", group: "File", shortcut: "Ctrl+N", run: () => void newFile("markdown") },
    { id: "file.newTodo", title: "New to-do list", group: "File", run: () => void newTodoList() },
    { id: "file.newSticky", title: "New sticky note", group: "File", run: () => void newStickyNote() },
    { id: "file.newText", title: "New text file", group: "File", run: () => void newFile("text") },
    { id: "file.newCsv", title: "New CSV table", group: "File", run: () => void newFile("csv") },
    // New Office files only where they can be edited (installer with the Office pack).
    ...(officeEditing
      ? [
          { id: "file.newDocx", title: "New Word document", group: "File", run: () => void newOfficeFile("docx") },
          { id: "file.newXlsx", title: "New spreadsheet (Excel)", group: "File", run: () => void newOfficeFile("xlsx") },
          { id: "file.newPptx", title: "New presentation (PowerPoint)", group: "File", run: () => void newOfficeFile("pptx") },
        ]
      : []),
    { id: "file.open", title: "Open file…", group: "File", shortcut: "Ctrl+O", run: () => void pickAndOpen() },
    ...(platform.folders ? [{ id: "file.openFolder", title: "Open folder…", group: "File", run: () => void openFolder() }] : []),
    { id: "file.reopenClosed", title: "Reopen closed tab", group: "File", shortcut: "Ctrl+Shift+T", run: () => void reopenClosed() },
    { id: "file.compareFiles", title: "Compare two files…", group: "File", run: () => void import("./compare").then((m) => m.pickAndCompareFiles()) },
    { id: "view.toggleSidebar", title: "Show or hide the sidebar", group: "View", shortcut: "Ctrl+\\", run: () => setState((st) => ({ leftOpen: !st.leftOpen })) },
    { id: "view.files", title: "Show files", group: "View", run: () => setState({ leftOpen: true, leftView: "files" }) },
    { id: "view.outline", title: "Show outline", group: "View", run: () => setState({ leftOpen: true, leftView: "outline" }) },
    { id: "view.search", title: "Search in folder", group: "View", shortcut: "Ctrl+Shift+F", run: () => setState({ leftOpen: true, leftView: "search" }) },
    { id: "view.focus", title: "Focus mode", group: "View", shortcut: "F11", run: toggleFocusMode },
    { id: "view.theme", title: `Switch to ${shownDark ? "light" : "dark"} theme`, group: "View", run: () => void updateSettings({ theme: shownDark ? "light" : "dark" }) },
    { id: "view.themeSystem", title: "Use system theme", group: "View", run: () => void updateSettings({ theme: "system" }) },
    { id: "view.density", title: `Use ${s.settings.density === "compact" ? "comfortable" : "compact"} density`, group: "View", run: () => void updateSettings({ density: s.settings.density === "compact" ? "comfortable" : "compact" }) },
    { id: "app.settings", title: "Settings", group: "App", shortcut: "Ctrl+,", run: () => setState({ dialog: { kind: "settings" } }) },
    { id: "app.shortcuts", title: "Keyboard shortcuts", group: "Help", run: () => openPalette("?") },
    { id: "app.about", title: "About Productivity", group: "Help", run: () => setState({ dialog: { kind: "about" } }) },
  ];
  cmds.push({ id: "file.today", title: "Today's note", group: "File", shortcut: "Ctrl+Alt+D", run: () => void openTodaysNote() });
  if (s.workspace) cmds.push({ id: "file.closeFolder", title: "Close folder", group: "File", run: closeFolder });
  if (tab) {
    cmds.push(
      { id: "file.save", title: "Save", group: "File", shortcut: "Ctrl+S", run: withTab((id) => void saveTab(id, { explicit: true })) },
      { id: "file.saveAs", title: "Save as…", group: "File", shortcut: "Ctrl+Shift+S", run: withTab((id) => void saveTab(id, { as: true, explicit: true })) },
      { id: "file.export", title: "Export…", group: "File", shortcut: "Ctrl+E", run: () => setState({ dialog: { kind: "export" } }) },
      { id: "file.print", title: "Print…", group: "File", run: () => void import("../shell/print").then((m) => m.printActive()) },
      { id: "file.close", title: "Close tab", group: "File", shortcut: "Ctrl+W", run: withTab((id) => void closeTab(id)) },
      { id: "tab.next", title: "Next tab", group: "View", shortcut: "Ctrl+PgDn", run: () => switchTab(1) },
      { id: "tab.prev", title: "Previous tab", group: "View", shortcut: "Ctrl+PgUp", run: () => switchTab(-1) },
      { id: "tab.recent", title: "Switch to last used tab", group: "View", shortcut: "Ctrl+Tab", run: switchToRecentTab },
      { id: "view.history", title: "Version history", group: "File", run: () => setState({ rightOpen: true, rightView: "history" }) },
      { id: "view.properties", title: "File properties", group: "File", run: () => setState({ rightOpen: true, rightView: "properties" }) },
      { id: "edit.find", title: "Find in file", group: "Edit", shortcut: "Ctrl+F", run: () => handles.get(tab.id)?.find?.() },
      { id: "edit.goto", title: "Go to line, page or row…", group: "Edit", shortcut: "Ctrl+G", run: () => openPalette(":") },
      { id: "edit.symbols", title: "Go to heading…", group: "Edit", run: () => openPalette("@") },
      { id: "view.zoomIn", title: "Zoom in", group: "View", shortcut: "Ctrl+=", run: () => handles.get(tab.id)?.zoom?.(1) },
      { id: "view.zoomOut", title: "Zoom out", group: "View", shortcut: "Ctrl+-", run: () => handles.get(tab.id)?.zoom?.(-1) },
      { id: "view.zoomReset", title: "Reset zoom", group: "View", shortcut: "Ctrl+0", run: () => handles.get(tab.id)?.zoom?.(0) },
    );
    if (tab.path) {
      const p = tab.path;
      if (platform.folders)
        cmds.push(
          { id: "file.reveal", title: "Show in folder", group: "File", run: () => void platform.reveal(p) },
          { id: "file.openExternal", title: "Open in default app", group: "File", run: () => void platform.openExternal(p).catch((e) => toast(String(e), "error")) },
          { id: "file.copyPath", title: "Copy file path", group: "File", run: () => void navigator.clipboard.writeText(p).then(() => toast("Path copied"), () => toast("The path could not be copied.", "error")) },
        );
    }
    // An SVG picture is code too: its source can be edited and saved.
    if (tab.kind === "image" && /\.svg$/i.test(tab.name)) cmds.push({ id: "file.openAsText", title: "Edit the SVG code", group: "File", run: () => void reopenAs(tab.id, "text") });
    if (isTextual(tab.kind)) cmds.push({ id: "file.compareWith", title: "Compare with…", group: "File", run: () => openCompareWith(tab.id) });
    if (tab.kind === "csv") {
      cmds.push({ id: "file.openAsText", title: "Open as plain text", group: "File", run: () => void reopenAs(tab.id, "text") });
      // Formulas, charts, pivot tables, conditional formatting: the full spreadsheet editor, on a copy.
      cmds.push({ id: "csv.toWorkbook", title: "Open in the spreadsheet editor (formulas, charts, pivot tables)", group: "Table", run: () => void openAsWorkbook(tab.id) });
    }
    // A note made from another app's export: the export itself can still be looked at as it is.
    if (tab.convertedFrom && !tab.path && !/\.sdocx$/i.test(tab.convertedFrom)) {
      const from = tab.convertedFrom;
      cmds.push({ id: "file.openOriginal", title: "Open the original export as plain text", group: "File", run: () => void openPath(from, { kind: "text" }) });
    }
    if (tab.kind === "text" && /\.(csv|tsv)$/i.test(tab.name)) cmds.push({ id: "file.openAsTable", title: "Open as table", group: "File", run: () => void reopenAs(tab.id, "csv") });
    if (isTextual(tab.kind) && tab.kind !== "text") cmds.push({ id: "file.openAsPlain", title: "Open as plain text", group: "File", run: () => void reopenAs(tab.id, "text") });
  }
  return cmds;
}

export function allCommands(): Command[] {
  const tab = activeTab();
  const engine = tab ? handles.get(tab.id)?.commands?.() ?? [] : [];
  const seen = new Set<string>();
  return [...engine, ...shellCommands()].filter((c) => (seen.has(c.title) ? false : (seen.add(c.title), true)));
}

export function runCommand(id: string) {
  allCommands().find((c) => c.id === id)?.run();
}

export function appMenu(): MenuItem[] {
  const tab = activeTab();
  // Undo and Redo where the document supports them: the only way to undo on a phone.
  const h = tab ? handles.get(tab.id) : undefined;
  const edit: MenuItem[] = h?.undo
    ? [
        { label: "Undo", shortcut: "Ctrl+Z", run: () => h.undo?.() },
        { label: "Redo", shortcut: "Ctrl+Y", run: () => h.redo?.() },
        { divider: true },
      ]
    : [];
  const item = (id: string, label?: string): MenuItem => {
    const c = allCommands().find((x) => x.id === id);
    return c ? { label: label ?? c.title, shortcut: c.shortcut, run: () => void c.run() } : { label: label ?? id, disabled: true };
  };
  return [
    ...edit,
    item("file.newMarkdown", "New note"),
    item("file.open"),
    item("file.openFolder"),
    { divider: true },
    ...(tab ? [item("file.save"), item("file.saveAs"), item("file.export"), item("file.print"), ...(tab.path ? [item("view.history")] : []), { divider: true } as MenuItem] : []),
    item("view.toggleSidebar"),
    item("view.focus"),
    item("view.theme"),
    { divider: true },
    item("app.settings"),
    item("app.shortcuts"),
    item("app.about"),
  ];
}

/** A table as an Excel workbook in the full spreadsheet editor (formulas, charts, pivot tables).
 *  The CSV stays as it is; the workbook is a new, unsaved file next to it. */
async function openAsWorkbook(tabId: string) {
  const tab = getState().tabs.find((t) => t.id === tabId);
  const handle = handles.get(tabId);
  if (!tab || !handle) return;
  const pack = await platform.officePack().catch(() => ({ available: false }));
  if (!pack.available) {
    toast("The spreadsheet editor is part of the full version of the app. Export to Excel (Ctrl+E) to open the table in another program.", "error");
    return;
  }
  const { getRegistry } = await import("./exporters");
  const reg = getRegistry();
  const route = reg.routes("csv").find((r) => r.to === "xlsx");
  if (!route) return;
  try {
    const out = await reg.run(route, { bytes: await handle.serialize(), name: tab.name, hints: handle.exportHints?.() });
    const name = tab.name.replace(/\.[^.]+$/, "") + ".xlsx";
    openBytes(name, out.files[0].bytes, { kind: "xlsx", notice: { text: `A workbook made from ${tab.name}: formulas, charts and pivot tables work here. Save it to keep it; ${tab.name} stays as it is.`, tone: "info" } });
  } catch (e) {
    toast(`Could not make a workbook: ${e instanceof Error ? e.message : String(e)}`, "error");
  }
}

/** Where daily notes are kept is said once per session. */
let dailyExplained = false;

/** Today's note: in an open folder, Daily/2026-12-06.md (made on first use, then reopened all day);
 *  without a folder, a new note named by the date. A short template: the day, tasks and notes. */
export async function openTodaysNote() {
  const d = new Date();
  const iso = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const title = d.toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long", year: "numeric" });
  const template = `# ${title}\n\n## Tasks\n\n- [ ] \n\n## Notes\n\n`;
  const ws = getState().workspace;
  if (!ws || !platform.folders) {
    // Without a folder the day's note is an unsaved tab: asked for again, that tab is shown.
    const { openBytes: open, activate } = await import("./actions");
    const same = getState().tabs.find((t) => t.kind === "markdown" && !t.path && t.name === `${iso}.md`);
    if (same) {
      activate(same.id);
      return;
    }
    open(`${iso}.md`, new TextEncoder().encode(template), { kind: "markdown", viewState: { anchor: template.indexOf("- [ ] ") + 6 } });
    if (!dailyExplained) {
      dailyExplained = true;
      toast(
        platform.folders
          ? "Today's note is not saved yet. Open a folder to keep daily notes together in its Daily folder, or press Ctrl+S to save this one anywhere."
          : "Today's note is not saved yet. Press Ctrl+S to keep it.",
      );
    }
    return;
  }
  const { join } = await import("../lib/paths");
  const dir = join(ws, "Daily");
  const path = join(dir, `${iso}.md`);
  const { openPath, friendlyError } = await import("./actions");
  const why = (e: unknown) => friendlyError(e instanceof Error ? e.message : String(e)).replace(/\.?$/, ".");
  // The template is written only when the day's note is known not to exist: a failed check must
  // never write over a note that is there but could not be looked at.
  let meta;
  try {
    meta = await platform.stat(path);
  } catch (e) {
    toast(`Could not open today's note: ${why(e)}`, "error");
    return;
  }
  if (meta.exists === false) {
    try {
      await platform.createFolder(dir);
    } catch (e) {
      const inTheWay = /in the way|not a directory|already exists|os error (17|20|183)\b/i.test(e instanceof Error ? e.message : String(e));
      toast(
        inTheWay
          ? "Could not make today's note: there is a file named Daily in this folder, where the folder of daily notes goes. Rename or move that file and try again."
          : `Could not make the Daily folder for today's note: ${why(e)}`,
        "error",
      );
      return;
    }
    try {
      // A version is kept of anything that might be there after all.
      await platform.writeFile(path, new TextEncoder().encode(template), { snapshot: true });
    } catch (e) {
      toast(`Could not make today's note: ${why(e)}`, "error");
      return;
    }
  }
  await openPath(path);
}
