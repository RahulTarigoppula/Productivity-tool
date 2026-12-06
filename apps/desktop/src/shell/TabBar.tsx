import { useEffect, useRef, useState } from "react";
import { X, Plus, PanelLeft, Search, Ellipsis, Layers } from "lucide-react";
import { useStore, setState, getState, type Tab } from "../app/store";
import { activate, closeTab, moveTab, newFile, renameTab, saveTab, isTextual } from "../app/actions";
import { platform } from "../platform";
import { toast } from "../app/store";
import { KindIcon } from "./icons";
import { openMenu, useMenuOpenerId } from "./Menu";
import { appMenu, openCompareWith } from "../app/commands";

const tabElement = (id: string) => document.getElementById(`tab-${id}`);

export function TabBar() {
  const tabs = useStore((s) => s.tabs);
  const activeId = useStore((s) => s.activeId);
  const leftOpen = useStore((s) => s.leftOpen);
  const menuOpener = useMenuOpenerId();
  const [dragId, setDragId] = useState<string | null>(null);
  // Arrow keys move the keyboard along the tabs without opening them (a large file takes a moment
  // to open); Enter opens one. The tab the keyboard is on is the strip's one Tab stop, otherwise
  // the open tab is.
  const [keyId, setKeyId] = useState<string | null>(null);
  const stopId = keyId && tabs.some((t) => t.id === keyId) ? keyId : activeId;
  const tabsRef = useRef<HTMLDivElement>(null);
  // The tab whose name is being edited in place (Rename… in its menu, or F2).
  const [renaming, setRenaming] = useState<string | null>(null);
  // A comparison has no file of its own to rename.
  const canRename = (t: Tab) => (t.kind === "compare" ? false : t.path ? platform.folders : true);
  // F2 anywhere in the window (see app/keys.ts) renames the open file here, in its tab.
  useEffect(() => {
    const on = (e: Event) => {
      const t = getState().tabs.find((x) => x.id === (e as CustomEvent<string>).detail);
      if (t && canRename(t)) setRenaming(t.id);
    };
    window.addEventListener("app:rename-tab", on);
    return () => window.removeEventListener("app:rename-tab", on);
  }, []);
  const finishRename = (t: Tab, value: string | null) => {
    setRenaming(null);
    window.setTimeout(() => tabElement(t.id)?.focus(), 0);
    if (value !== null && value.trim() && value.trim() !== t.name) void renameTab(t.id, value);
  };
  // More tabs than fit: the active one is kept in view, soft edges show there are more, and the
  // all-tabs button appears.
  const [edges, setEdges] = useState({ left: false, right: false });
  const updateEdges = () => {
    const el = tabsRef.current;
    if (!el) return;
    const left = el.scrollLeft > 2, right = el.scrollLeft + el.clientWidth < el.scrollWidth - 2;
    setEdges((e) => (e.left === left && e.right === right ? e : { left, right }));
  };
  useEffect(() => {
    // After layout (a reopened tab moves into place first).
    const raf = requestAnimationFrame(() => {
      tabsRef.current?.querySelector<HTMLElement>(".tab.active")?.scrollIntoView({ block: "nearest", inline: "nearest" });
      updateEdges();
    });
    return () => cancelAnimationFrame(raf);
  }, [activeId, tabs]);
  useEffect(() => {
    const el = tabsRef.current;
    if (!el) return;
    // When the strip narrows (the open-files count appears as tabs start to overflow, or the window
    // shrinks), the open tab is brought back into view, close button and all.
    const ro = new ResizeObserver(() => {
      el.querySelector<HTMLElement>(".tab.active")?.scrollIntoView({ block: "nearest", inline: "nearest" });
      updateEdges();
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const focusTab = (t: Tab | undefined) => {
    if (!t) return;
    setKeyId(t.id);
    tabElement(t.id)?.focus();
  };

  const tabMenu = (t: Tab, i: number, x: number, y: number) =>
    openMenu(x, y, [
      ...(canRename(t) ? [{ label: "Rename…", shortcut: "F2", run: () => setRenaming(t.id) }] : []),
      // Nor can it be saved under another name.
      ...(t.kind !== "compare" ? [{ label: "Save as…", run: () => void saveTab(t.id, { as: true, explicit: true }) }] : []),
      ...(isTextual(t.kind) ? [{ label: "Compare with…", run: () => openCompareWith(t.id) }] : []),
      ...(t.path && platform.folders
        ? [
            { label: "Show in folder", run: () => void platform.reveal(t.path!).catch(() => toast("This file cannot be shown in its folder.", "error")) },
            { label: "Copy file path", run: () => void navigator.clipboard.writeText(t.path!).then(() => toast("Path copied"), () => toast("The path could not be copied.", "error")) },
          ]
        : []),
      { divider: true },
      { label: "Close", shortcut: "Ctrl+W", run: () => void closeTab(t.id) },
      // Cancel on any "Save changes?" question stops closing the rest.
      { label: "Close others", disabled: tabs.length < 2, run: async () => { for (const o of tabs) if (o.id !== t.id && !(await closeTab(o.id))) break; } },
      { label: "Close tabs to the right", disabled: i === tabs.length - 1, run: async () => { for (const o of tabs.slice(i + 1)) if (!(await closeTab(o.id))) break; } },
      { label: "Close all", run: async () => { for (const o of tabs) if (!(await closeTab(o.id))) break; } },
    ], { label: t.name });

  const onTabKey = (e: React.KeyboardEvent<HTMLElement>, t: Tab, i: number) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === "ArrowRight") focusTab(tabs[(i + 1) % tabs.length]);
    else if (e.key === "ArrowLeft") focusTab(tabs[(i - 1 + tabs.length) % tabs.length]);
    else if (e.key === "Home") focusTab(tabs[0]);
    else if (e.key === "End") focusTab(tabs[tabs.length - 1]);
    else if (e.key === "Enter" || e.key === " ") activate(t.id);
    else if (e.key === "F2" && canRename(t)) setRenaming(t.id);
    else if (e.key === "Delete") {
      // Closing sends the keyboard to the document; stay on the strip, next to the closed tab, so
      // several can be closed in a row. With none left, the home screen takes it.
      const next = tabs[i + 1] ?? tabs[i - 1];
      void closeTab(t.id).then((closed) => closed && next && window.setTimeout(() => focusTab(next), 0));
    } else return;
    e.preventDefault();
  };

  return (
    <div className={`tabrow ${edges.left || edges.right ? "overflowing" : ""}`}>
      <div className="left">
        <button className={`icon-btn ${leftOpen ? "active" : ""}`} title="Show or hide the sidebar (Ctrl+\)" aria-label="Show or hide the sidebar" aria-pressed={leftOpen} onClick={() => setState((s) => ({ leftOpen: !s.leftOpen }))}>
          <PanelLeft />
        </button>
        {tabs.length > 0 && (
          <button className="icon-btn tab-count" title="All open files" aria-label={`All open files: ${tabs.length}`} onClick={() => setState({ palette: { open: true, query: "" } })}>
            <Layers /> {tabs.length}
          </button>
        )}
      </div>
      <div
        className={`tabs ${edges.left ? "fade-left" : ""} ${edges.right ? "fade-right" : ""}`}
        role="tablist"
        aria-label="Open files"
        ref={tabsRef}
        onScroll={updateEdges}
        onWheel={(e) => {
          if (tabsRef.current && Math.abs(e.deltaY) > Math.abs(e.deltaX)) tabsRef.current.scrollLeft += e.deltaY;
        }}
        onDoubleClick={(e) => {
          if (e.target === tabsRef.current) newFile("markdown");
        }}
        onBlur={(e) => {
          // Coming back to the strip later starts at the open tab again.
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setKeyId(null);
        }}
      >
        {tabs.map((t, i) => (
          <div
            key={t.id}
            className={`tab ${t.id === activeId ? "active" : ""} ${t.dirty ? "dirty" : ""} ${dragId === t.id ? "dragging" : ""}`}
            draggable={renaming !== t.id}
            onDragStart={(e) => {
              setDragId(t.id);
              e.dataTransfer.effectAllowed = "move";
              e.dataTransfer.setData("text/x-tab", t.id);
            }}
            onDragEnd={() => setDragId(null)}
            onDragOver={(e) => {
              if (dragId) e.preventDefault();
            }}
            onDrop={(e) => {
              const id = e.dataTransfer.getData("text/x-tab");
              if (id) {
                e.preventDefault();
                e.stopPropagation();
                moveTab(id, i);
              }
            }}
            onMouseDown={(e) => {
              if (e.button === 1) {
                e.preventDefault();
                void closeTab(t.id);
              } else if (e.button === 0 && !(e.target as HTMLElement).closest(".close")) activate(t.id);
            }}
            onContextMenu={(e) => {
              e.preventDefault();
              // From the keyboard (Shift+F10 or the menu key) the menu opens below the tab.
              const r = e.currentTarget.getBoundingClientRect();
              const atPointer = e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
              tabMenu(t, i, atPointer ? e.clientX : r.left, atPointer ? e.clientY : r.bottom);
            }}
          >
            {renaming === t.id ? (
              // While renaming, the text box stands in for the tab (a text box inside a tab would
              // be hidden from screen readers, which treat a tab's contents as its name).
              <div className="tab-main">
                <KindIcon kind={t.kind} name={t.name} />
                <RenameInput name={t.name} onDone={(v) => finishRename(t, v)} />
              </div>
            ) : (
            <div
              role="tab"
              id={`tab-${t.id}`}
              className="tab-main"
              aria-selected={t.id === activeId}
              aria-controls={`panel-${t.id}`}
              aria-keyshortcuts={canRename(t) ? "Delete F2" : "Delete"}
              tabIndex={t.id === stopId ? 0 : -1}
              title={t.path ?? t.name}
              onKeyDown={(e) => onTabKey(e, t, i)}
            >
              <KindIcon kind={t.kind} name={t.name} />
              <span className="name">{t.name}</span>
              {t.dirty && <span className="sr-only">, unsaved changes</span>}
            </div>
            )}
            {/* For the mouse and touch (a dot while there are unsaved changes); the keyboard closes
                the tab with Delete or Ctrl+W, so this is not a second stop inside the tab. */}
            <button type="button" className="close" tabIndex={-1} aria-hidden="true" title="Close" onMouseDown={(e) => e.preventDefault()} onClick={() => void closeTab(t.id)}>
              <X />
            </button>
          </div>
        ))}
      </div>
      <div className="right">
        <button className="icon-btn" title="New file…" aria-label="New file" onClick={() => setState({ dialog: { kind: "newFile" } })}>
          <Plus />
        </button>
        <button className="icon-btn" title="Search and commands (Ctrl+K)" aria-label="Search and commands" onClick={() => setState({ palette: { open: true, query: "" } })}>
          <Search />
        </button>
        <button
          id="app-menu-button"
          className="icon-btn"
          title="Menu"
          aria-label="Menu"
          aria-haspopup="menu"
          aria-expanded={menuOpener === "app-menu-button"}
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            openMenu(r.right - 220, r.bottom + 4, appMenu(), { opener: e.currentTarget, label: "Menu" });
          }}
        >
          <Ellipsis />
        </button>
      </div>
    </div>
  );
}

/** The tab's name as a text box: the part before the extension is selected, Enter or leaving the box
 *  renames, Escape keeps the old name. */
function RenameInput({ name, onDone }: { name: string; onDone: (value: string | null) => void }) {
  const ref = useRef<HTMLInputElement>(null);
  const done = useRef(false);
  const finish = (v: string | null) => {
    if (done.current) return;
    done.current = true;
    onDone(v);
  };
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.focus();
    const dot = name.lastIndexOf(".");
    el.setSelectionRange(0, dot > 0 ? dot : name.length);
  }, [name]);
  return (
    <input
      ref={ref}
      className="tab-rename"
      aria-label={`New name for ${name}`}
      defaultValue={name}
      spellCheck={false}
      size={Math.max(8, name.length + 2)}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Enter") finish(e.currentTarget.value);
        else if (e.key === "Escape") finish(null);
      }}
      onBlur={(e) => finish(e.currentTarget.value)}
      onMouseDown={(e) => e.stopPropagation()}
      onDragStart={(e) => e.preventDefault()}
    />
  );
}
