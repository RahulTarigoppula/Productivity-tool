import { Share, MoreHorizontal } from "lucide-react";
import { Fragment, useLayoutEffect, useRef, useState } from "react";
import { useStore, setState, getState } from "../app/store";
import type { ToolbarItem } from "../app/editor-api";
import { openMenu, useMenuOpenerId } from "./Menu";

/** What React keeps of the engine's tools: everything but the handlers, which are looked up when a
 *  button is used. React holds on to its previous render, and a handler would keep a closed
 *  document's whole content alive. */
type ToolView = Omit<ToolbarItem, "run">;
const views = new WeakMap<ToolbarItem[], ToolView[]>();
const NONE: ToolView[] = [];
function toolViews(items: ToolbarItem[] | undefined): ToolView[] {
  if (!items) return NONE;
  let v = views.get(items);
  if (!v) views.set(items, (v = items.map(({ run: _run, ...view }) => view)));
  return v;
}
function runTool(id: string) {
  const s = getState();
  (s.activeId ? s.toolbar[s.activeId] : undefined)?.find((i) => i.id === id)?.run();
}

/** Per set of tools: the toolbar width it needs to show whole, and the narrowest width it fitted. */
const NEEDS = new Map<string, number>();
const FITS = new Map<string, number>();

export function Toolbar() {
  const activeId = useStore((s) => s.activeId);
  const items = useStore((s) => toolViews(s.activeId ? s.toolbar[s.activeId] : undefined));
  const tab = useStore((s) => s.tabs.find((t) => t.id === s.activeId));
  const menuOpener = useMenuOpenerId();
  // The tools scroll sideways when they do not fit, with soft edges where there are more; More and
  // Export stay in place at the end, so they can always be reached.
  const toolsRef = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ left: false, right: false });
  // Tools marked "overflow" move into the More menu when the full set does not fit. What each set
  // of tools needs is remembered (the narrowest toolbar it fitted in, the width it needs), so
  // switching tabs decides from memory instead of measuring the window again mid-update.
  const [collapsed, setCollapsed] = useState(false);
  const collapsedRef = useRef(false);
  const hasOverflow = items.some((i) => i.overflow);
  const toolSet = items.map((i) => `${i.id}:${i.text ?? ""}:${i.caption ?? ""}:${i.overflow ? 1 : 0}`).join();
  const width = useRef(0);
  const setCollapsedTo = (v: boolean) => {
    if (collapsedRef.current === v) return;
    collapsedRef.current = v;
    setCollapsed(v);
  };
  /** Decides from what is known; true when it could, false when a measurement is needed. */
  const decide = () => {
    if (!hasOverflow) return setCollapsedTo(false), true;
    const need = NEEDS.get(toolSet);
    if (need !== undefined && width.current) return setCollapsedTo(width.current < need), true;
    const fits = FITS.get(toolSet);
    if (fits !== undefined && width.current >= fits) return setCollapsedTo(false), true;
    return false;
  };
  /** Measures with the full set shown (reads layout; only when nothing is known yet). */
  const measure = () => {
    const el = toolsRef.current;
    const bar = el?.parentElement;
    if (!el || !bar || collapsedRef.current) return;
    width.current = bar.clientWidth;
    if (el.scrollWidth > el.clientWidth + 2) {
      NEEDS.set(toolSet, bar.clientWidth + (el.scrollWidth - el.clientWidth) + 1);
      setCollapsedTo(true);
    } else FITS.set(toolSet, Math.min(FITS.get(toolSet) ?? Infinity, bar.clientWidth));
  };
  const updateEdges = () => {
    const el = toolsRef.current;
    if (!el) return;
    const left = el.scrollLeft > 2, right = el.scrollLeft + el.clientWidth < el.scrollWidth - 2;
    setEdges((e) => (e.left === left && e.right === right ? e : { left, right }));
    // The fade ends where the first button that does not fit begins, so no button shows cut in
    // half at the edge (#20); scrolling brings it in.
    let cut = "";
    if (right) {
      const box = el.getBoundingClientRect();
      for (const btn of Array.from(el.querySelectorAll<HTMLElement>("button"))) {
        const r = btn.getBoundingClientRect();
        if (r.width && r.right > box.right + 1) {
          if (r.left > box.left) cut = `${Math.max(16, r.left - box.left)}px`;
          break;
        }
      }
    }
    el.style.setProperty("--tb-cut", cut || "calc(100% - 14px)");
  };
  const update = useRef({ decide, measure, updateEdges });
  update.current = { decide, measure, updateEdges };
  useLayoutEffect(() => {
    if (!update.current.decide()) {
      // Unknown set: show it whole, measure once, remember.
      collapsedRef.current = false;
      setCollapsed(false);
      update.current.measure();
    }
    // Fade edges after the frame is painted (reading layout then costs nothing extra).
    const raf = requestAnimationFrame(() => update.current.updateEdges());
    return () => cancelAnimationFrame(raf);
  }, [activeId, toolSet, tab?.error, tab?.loading]);
  useLayoutEffect(() => {
    const el = toolsRef.current;
    const bar = el?.parentElement;
    if (!bar) return;
    // Window size changes: the new width comes with the event, without reading layout.
    const ro = new ResizeObserver((entries) => {
      const w = Math.round(entries[0]?.contentRect.width ?? 0) + 20; // plus the 10px padding each side
      if (Math.abs(w - width.current) < 1) return;
      width.current = w;
      if (!update.current.decide()) update.current.measure();
      update.current.updateEdges();
    });
    ro.observe(bar);
    return () => ro.disconnect();
  }, [activeId, tab?.error, tab?.loading]);

  // One Tab stop for the whole toolbar; the arrow keys, Home and End move between its buttons
  // (the usual toolbar keys). The stop stays on the button last used.
  const barRef = useRef<HTMLDivElement>(null);
  const lastFocused = useRef<string | null>(null);
  // Which buttons show is known without reading layout: extra tools hide when collapsed (or in a
  // narrow window), the More button shows then.
  const toolButtons = () => {
    const narrow = collapsedRef.current || window.innerWidth < 840;
    return Array.from(barRef.current?.querySelectorAll<HTMLButtonElement>("button") ?? []).filter(
      (b) => !b.disabled && !(b.classList.contains("overflow-item") && narrow) && !(b.classList.contains("more-btn") && !narrow),
    );
  };
  useLayoutEffect(() => {
    const all = toolButtons();
    if (!all.length) return;
    const keep = all.find((b) => b.getAttribute("aria-label") === lastFocused.current) ?? all[0];
    for (const b of Array.from(barRef.current?.querySelectorAll("button") ?? [])) b.tabIndex = b === keep ? 0 : -1;
  });
  const onBarKey = (e: React.KeyboardEvent) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const all = toolButtons();
    const i = all.indexOf(document.activeElement as HTMLButtonElement);
    if (i < 0) return;
    const to = e.key === "ArrowRight" ? (i + 1) % all.length : e.key === "ArrowLeft" ? (i - 1 + all.length) % all.length : e.key === "Home" ? 0 : e.key === "End" ? all.length - 1 : -1;
    if (to < 0) return;
    e.preventDefault();
    for (const b of all) b.tabIndex = -1;
    all[to].tabIndex = 0;
    all[to].focus();
    all[to].scrollIntoView({ block: "nearest", inline: "nearest" });
  };
  const onBarFocus = (e: React.FocusEvent) => {
    const b = (e.target as HTMLElement).closest("button");
    if (b) lastFocused.current = b.getAttribute("aria-label");
  };

  if (!activeId || !tab) return <div className="toolbar" />;
  // A file that could not be opened has nothing to edit or export.
  if (tab.error || tab.loading) return <div className="toolbar empty" aria-hidden />;
  // Office files bring their own ribbon; an empty app toolbar above it would only take space.
  if (!items.length && (tab.kind === "docx" || tab.kind === "xlsx" || tab.kind === "pptx")) return <div className="toolbar empty" aria-hidden />;

  const groups: ToolView[][] = [];
  for (const it of items) {
    const last = groups[groups.length - 1];
    if (last && last[0].group === it.group) last.push(it);
    else groups.push([it]);
  }
  const overflow = items.filter((i) => i.overflow);

  return (
    <div className={`toolbar ${collapsed ? "collapsed" : ""}`} role="toolbar" aria-label={`${tab.name} tools`} ref={barRef} onKeyDown={onBarKey} onFocus={onBarFocus}>
      <div
        className={`tools ${edges.left ? "fade-left" : ""} ${edges.right ? "fade-right" : ""}`}
        ref={toolsRef}
        onScroll={updateEdges}
        onWheel={(e) => {
          if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) e.currentTarget.scrollLeft += e.deltaY;
        }}
      >
        {groups.map((g, gi) => (
          <Fragment key={gi}>
            {gi > 0 && <span className={`tb-divider ${g.every((i) => i.overflow) ? "overflow-item" : ""}`} />}
            <div className="group">
              {g[0].caption && <span className="tb-caption" aria-hidden>{g[0].caption}</span>}
              {g.map((it) => (
                <button
                  key={it.id}
                  className={`icon-btn ${it.active ? "active" : ""} ${it.overflow ? "overflow-item" : ""}`}
                  title={it.shortcut ? `${it.label} (${it.shortcut})` : it.label}
                  // The spoken name holds the words on the button (people using voice control say
                  // what they see); a label that does not is still the tooltip.
                  aria-label={it.text && !it.label.toLowerCase().includes(it.text.toLowerCase()) ? it.text : it.label}
                  aria-pressed={it.active}
                  disabled={it.disabled}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => runTool(it.id)}
                >
                  {it.icon}
                  {it.text && <span>{it.text}</span>}
                </button>
              ))}
            </div>
          </Fragment>
        ))}
      </div>
      {overflow.length > 0 && (
        <button
          id="toolbar-more-button"
          className="icon-btn more-btn"
          title="More"
          aria-label="More tools"
          aria-haspopup="menu"
          aria-expanded={menuOpener === "toolbar-more-button"}
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            openMenu(r.left - 160, r.bottom + 4, overflow.map((o) => ({ label: o.label, shortcut: o.shortcut, run: () => runTool(o.id), disabled: o.disabled })), { opener: e.currentTarget, label: "More tools" });
          }}
        >
          <MoreHorizontal />
        </button>
      )}
      <button className="icon-btn" title="Export (Ctrl+E)" aria-label="Export" aria-keyshortcuts="Control+E" onClick={() => setState({ dialog: { kind: "export" } })}>
        <Share /> <span className="export-label">Export</span>
      </button>
    </div>
  );
}
