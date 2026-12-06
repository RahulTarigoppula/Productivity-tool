import { useEffect, useState } from "react";
import { useStore, getState, setState } from "../app/store";
import { startup, openPath, handleExternalChange, flushAll, persistSession, openBytesOrNote } from "../app/actions";
import { installKeys } from "../app/keys";
import { toggleFocusMode } from "../app/commands";
import { platform } from "../platform";
import { TabBar } from "./TabBar";
import { Toolbar } from "./Toolbar";
import { StatusBar } from "./StatusBar";
import { Home } from "./Home";
import { Sidebar } from "./Sidebar";
import { RightPanel } from "./RightPanel";
import { Palette } from "./Palette";
import { ConfirmDialog, Dialogs, Toasts } from "./Dialogs";
import { DocPane } from "./DocPane";
import { MenuHost } from "./Menu";
import { Boundary } from "./Boundary";

function useTheme() {
  const theme = useStore((s) => s.settings.theme);
  const density = useStore((s) => s.settings.density);
  const [systemDark, setSystemDark] = useState(() => window.matchMedia("(prefers-color-scheme: dark)").matches);
  useEffect(() => {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const f = () => setSystemDark(mq.matches);
    mq.addEventListener("change", f);
    return () => mq.removeEventListener("change", f);
  }, []);
  const dark = theme === "dark" || (theme === "system" && systemDark);
  useEffect(() => {
    document.documentElement.dataset.theme = dark ? "dark" : "light";
    document.documentElement.dataset.density = density;
    document.documentElement.style.background = dark ? "#18181c" : "#f4f4f6";
  }, [dark, density]);
  // The Windows title bar follows the app's theme.
  useEffect(() => {
    void platform.setWindowTheme(theme === "system" ? null : theme);
  }, [theme]);
}

export function App() {
  useTheme();
  const tabs = useStore((s) => s.tabs);
  const activeId = useStore((s) => s.activeId);
  const leftOpen = useStore((s) => s.leftOpen);
  const rightOpen = useStore((s) => s.rightOpen);
  const focusMode = useStore((s) => s.focusMode);
  const [dragOver, setDragOver] = useState(false);

  // When the window becomes narrow (a small window, or zoomed to 200%), the side panels close so
  // the document keeps its room; they can be opened again, and then float over the document.
  useEffect(() => {
    let wide = window.innerWidth >= 800;
    const onResize = () => {
      const now = window.innerWidth >= 800;
      if (wide && !now) setState({ leftOpen: false, rightOpen: false });
      wide = now;
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  useEffect(() => {
    void startup().finally(() => void import("../app/warmup").then((m) => m.warmUp()));
    const offKeys = installKeys();
    const offChange = platform.onFileChanged(handleExternalChange);
    const offOpen = platform.onOpenFiles((paths) => paths.forEach((p) => void openPath(p)));
    const offClose = platform.onCloseRequested(flushAll);
    let offDrop = () => {};
    if (platform.kind === "tauri") {
      void import("@tauri-apps/api/webview").then(({ getCurrentWebview }) =>
        getCurrentWebview()
          .onDragDropEvent((e) => {
            if (e.payload.type === "enter" || e.payload.type === "over") setDragOver(true);
            else if (e.payload.type === "leave") setDragOver(false);
            else if (e.payload.type === "drop") {
              setDragOver(false);
              e.payload.paths.forEach((p) => void openPath(p));
            }
          })
          .then((f) => (offDrop = f)),
      );
    }
    const onUnload = () => void flushAll();
    window.addEventListener("beforeunload", onUnload);
    return () => {
      offKeys();
      offChange();
      offOpen();
      offClose();
      offDrop();
      window.removeEventListener("beforeunload", onUnload);
    };
  }, []);

  // Persist the session whenever the set of tabs or panels changes.
  useEffect(() => {
    if (getState().ready) persistSession();
  }, [tabs.length, activeId, leftOpen, rightOpen]);

  // In the browser build, accept dropped files (they have no path; open as unsaved copies).
  const onDrop = async (e: React.DragEvent) => {
    if (platform.kind === "tauri" || !e.dataTransfer.files.length) return;
    e.preventDefault();
    setDragOver(false);
    // A dropped note export (Google Keep, Evernote, Samsung Notes…) opens as a Markdown note.
    for (const f of Array.from(e.dataTransfer.files)) await openBytesOrNote(f.name, new Uint8Array(await f.arrayBuffer()));
  };

  return (
    <div
      className={`app ${focusMode ? "focus" : ""} ${dragOver ? "drag-over" : ""}`}
      onDragOver={(e) => {
        if (platform.kind !== "tauri" && e.dataTransfer.types.includes("Files")) {
          e.preventDefault();
          setDragOver(true);
        }
      }}
      onDragLeave={(e) => e.currentTarget === e.target && setDragOver(false)}
      onDrop={onDrop}
    >
      {/* The tab bar is the window's header (a landmark that screen readers can jump to). */}
      <header className="app-head">
        <Boundary name="tab bar"><TabBar /></Boundary>
      </header>
      <div className={`main ${leftOpen && !focusMode ? "with-left" : ""} ${rightOpen && !focusMode && tabs.length > 0 ? "with-right" : ""}`}>
        {leftOpen && !focusMode && <Boundary name="sidebar"><Sidebar /></Boundary>}
        {/* On narrow screens the side panels float over the document; tapping beside them closes them. */}
        {(leftOpen || (rightOpen && tabs.length > 0)) && !focusMode && <div className="side-backdrop" aria-hidden onClick={() => setState({ leftOpen: false, rightOpen: false })} />}
        {/* The document's canvas: its tools and the document itself, raised above the window frame. */}
        <div className="canvas">
          {tabs.length ? <Boundary name="toolbar"><Toolbar /></Boundary> : <div className="toolbar empty" aria-hidden />}
          <main className="doc-area">
            {tabs.map((t) => <DocPane key={t.id} tab={t} active={t.id === activeId} />)}
            {!tabs.length && <Boundary name="home screen"><Home /></Boundary>}
          </main>
        </div>
        {rightOpen && !focusMode && tabs.length > 0 && <Boundary name="side panel"><RightPanel /></Boundary>}
      </div>
      <Boundary name="status bar"><StatusBar /></Boundary>
      {/* A way out of focus mode for the mouse: it appears when the pointer reaches the top edge. */}
      {focusMode && (
        <div className="focus-exit-zone">
          <button className="btn sm focus-exit" onClick={toggleFocusMode}>Exit focus mode</button>
        </div>
      )}
      <Boundary name="command palette" variant="silent" onGiveUp={() => setState({ palette: { open: false, query: "" } })}><Palette /></Boundary>
      <Boundary name="dialog" variant="silent"><Dialogs /></Boundary>
      {/* Questions such as "Save changes?" have their own boundary: other dialogs failing never blocks them. */}
      <Boundary name="question" variant="silent"><ConfirmDialog /></Boundary>
      <Boundary name="notifications" variant="silent"><Toasts /></Boundary>
      <Boundary name="menu" variant="silent"><MenuHost /></Boundary>
    </div>
  );
}
