import { Command as Cmdk } from "cmdk";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { pushLayer, popLayer, focusMain } from "./modalFocus";
import { Zap, Hash, CornerDownRight, FolderSearch, Keyboard, FolderOpen, Check, Code2, WandSparkles } from "lucide-react";
import { useStore, setState, getState, handles } from "../app/store";
import { allCommands } from "../app/commands";
import { activate, openPath, focusIfStranded, expectDocumentFocus, isTextual } from "../app/actions";
import { compareTabWith, pickAndCompareWith } from "../app/compare";
import type { Command } from "../app/editor-api";
import { rank, type Match } from "../lib/fuzzy";
import { basename, dirname, samePath } from "../lib/paths";
import { kindFromName } from "../lib/formats";
import { platform, type SearchHit } from "../platform";
import { KindIcon } from "./icons";
import { hitTarget } from "../lib/docSearch";
import { searchFolder } from "../app/folderSearch";
import { TOOL_GROUPS } from "../lib/textTools";

/** Languages listed first in the language picker, before the rest in A to Z order. */
const COMMON_LANGUAGES = ["Plain text", "JavaScript", "TypeScript", "Python", "JSON", "YAML", "TOML", "HTML", "CSS", "Markdown", "Rust", "Go", "Java", "C#", "C++", "C", "Shell", "PowerShell", "SQL", "XML", "PHP", "Ruby"];
/** The words shown for a picker's choice: its command title without the "Language: " or "Text: " part. */
const choiceName = (c: Command) => c.title.replace(/^(Language|Text): /, "");

/** Keys that are not commands, for the shortcuts list. */
const KEY_HELP: Command[] = [
  { id: "keys.regions", title: "Move between the tab bar, toolbar, document and status bar", shortcut: "F6, Shift+F6", run: () => {} },
  { id: "keys.tabs", title: "Move along the tabs in the tab bar (Enter opens one)", shortcut: "← →", run: () => {} },
  { id: "keys.closeTab", title: "Close the tab the tab bar is on", shortcut: "Delete", run: () => {} },
  { id: "keys.leaveEditor", title: "Leave a note or code editor (Tab indents inside it)", shortcut: "Esc, then Tab", run: () => {} },
  { id: "keys.formatBar", title: "Go to the format bar over selected text in a note (Escape goes back)", shortcut: "Alt+F10", run: () => {} },
];

/** A membership test for paths that matches as samePath does (drive-letter paths ignore case), built
 *  once so thousands of folder files can be checked on each key press. */
/** The long list of "Language: …" commands shows only once someone types "lang…", so it never
 *  crowds out everyday commands. */
function listable(commands: Command[], term: string): Command[] {
  return /^\s*lang/i.test(term) ? commands : commands.filter((c) => c.group !== "Language");
}

export function pathMatcher(paths: string[]): (p: string) => boolean {
  const n = (s: string) => s.replace(/\\/g, "/").replace(/\/+$/, "");
  const exact = new Set<string>();
  const folded = new Set<string>();
  for (const p of paths) {
    if (/^[a-zA-Z]:/.test(p)) folded.add(n(p).toLowerCase());
    else exact.add(n(p));
  }
  return (p) => exact.has(n(p)) || (folded.size > 0 && folded.has(n(p).toLowerCase()));
}

function Hl({ text, match }: { text: string; match?: Match }) {
  if (!match?.positions.length) return <>{text}</>;
  // Positions count UTF-16 units; characters are walked whole (an emoji is two units).
  const set = new Set(match.positions);
  const parts: React.ReactNode[] = [];
  let i = 0;
  for (const ch of text) {
    parts.push(set.has(i) ? <mark key={i}>{ch}</mark> : <span key={i}>{ch}</span>);
    i += ch.length;
  }
  return <>{parts}</>;
}

let workspaceFiles: { root: string; files: string[] } | null = null;

/** Commands used lately come first (most recent highest), remembered on this device. */
const USED_KEY = "palette.used";
let used: string[] = (() => {
  try {
    return JSON.parse(localStorage.getItem(USED_KEY) ?? "[]") as string[];
  } catch {
    return [];
  }
})();
function noteUsed(id: string) {
  used = [id, ...used.filter((x) => x !== id)].slice(0, 20);
  try {
    localStorage.setItem(USED_KEY, JSON.stringify(used));
  } catch {
    // Not remembered; nothing else depends on it.
  }
}
const usedBoost = (c: { id: string }) => {
  const i = used.indexOf(c.id);
  return i < 0 ? 0 : 400 - i * 15;
};

function close() {
  setState({ palette: { open: false, query: "" } });
}

export function Palette() {
  const { open, query: initial, compareFrom, picker } = useStore((s) => s.palette);
  const [q, setQ] = useState(initial);
  const [files, setFiles] = useState<string[]>([]);
  const [hits, setHits] = useState<SearchHit[]>([]);
  const workspace = useStore((s) => s.workspace);

  useEffect(() => {
    if (open) setQ(initial);
  }, [open, initial]);

  useEffect(() => {
    if (!open || !workspace) return;
    if (workspaceFiles?.root === workspace) {
      setFiles(workspaceFiles.files);
      return;
    }
    void platform.findFiles(workspace, 20000).then((f) => {
      workspaceFiles = { root: workspace, files: f };
      setFiles(f);
    });
  }, [open, workspace]);

  // Choosing a file to compare with and no folder is open: the files next to the tab's own are offered.
  const [siblings, setSiblings] = useState<{ path: string; name: string }[]>([]);
  const comparePath = compareFrom ? getState().tabs.find((t) => t.id === compareFrom)?.path ?? null : null;
  useEffect(() => {
    setSiblings([]);
    if (!open || !comparePath || workspace) return;
    let live = true;
    void platform
      .listDir(dirname(comparePath))
      .then((es) => live && setSiblings(es.filter((e) => !e.isDir).map((e) => ({ path: e.path, name: e.name }))))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [open, comparePath, workspace]);

  // (Not deferred: Enter right after typing must choose from the list for what was typed.)
  const shownQ = q;
  const folderFiles = useMemo(() => files.map((path) => ({ path, name: basename(path) })), [files]);
  // Choosing a file to compare with: everything typed is the file's name.
  const mode = compareFrom || picker ? "" : shownQ.startsWith(">") ? ">" : shownQ.startsWith("@") ? "@" : shownQ.startsWith(":") ? ":" : shownQ.startsWith("#") ? "#" : shownQ.startsWith("?") ? "?" : "";
  const term = mode ? shownQ.slice(1).trim() : shownQ.trim();

  useEffect(() => {
    if (mode !== "#" || !workspace || term.length < 2) {
      setHits([]);
      return;
    }
    let cancel = () => {};
    const t = setTimeout(() => {
      cancel = searchFolder(workspace, term, { caseSensitive: false, regex: false, wholeWord: false, maxHits: 200 }, (u) => setHits(u.hits));
    }, 180);
    return () => {
      clearTimeout(t);
      cancel();
    };
  }, [mode, term, workspace]);

  // React keeps its previous render, closures and all, so this render holds on to nothing that holds
  // a document: only the state's plain data (its toolbar and status entries are handlers over the
  // open documents), and the commands are not memoized.
  const { tabs: openTabs, activeId, outline, recent: recentFiles } = getState();
  const s = { tabs: openTabs, activeId, outline, recent: recentFiles };
  const active = s.tabs.find((t) => t.id === s.activeId);
  const commands = open ? allCommands() : [];

  // Focus returns to where the person was when the palette closes (Esc or after a choice that
  // does not move focus itself).
  const overlayRef = useRef<HTMLDivElement>(null);
  const focusBefore = useRef<HTMLElement | null>(null);
  const openingFile = useRef(false);
  useLayoutEffect(() => {
    if (open) {
      // Noted before the search box takes the keyboard (which is why it has no autoFocus).
      focusBefore.current = document.activeElement as HTMLElement | null;
      overlayRef.current?.querySelector<HTMLElement>("[cmdk-input]")?.focus();
      // While the palette is open it is the top layer: dialogs below ignore Tab and Escape, Tab
      // stays in the palette, Escape closes it wherever focus is, and the window behind is inert.
      const layer = pushLayer(overlayRef.current);
      const onKey = (e: KeyboardEvent) => {
        const box = overlayRef.current;
        if (!box) return;
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          setState({ palette: { open: false, query: "" } });
        } else if (e.key === "Tab") {
          e.preventDefault();
          box.querySelector<HTMLElement>("[cmdk-input]")?.focus();
        }
      };
      window.addEventListener("keydown", onKey, true);
      // Screen readers follow the highlighted result through aria-activedescendant. The list
      // library sets it only when its own value changes, but results are replaced as one types, so
      // it is kept in step with whichever item is highlighted now.
      const box = overlayRef.current;
      const sync = () => {
        const input = box?.querySelector<HTMLElement>("[cmdk-input]");
        const item = box?.querySelector<HTMLElement>('[cmdk-item][aria-selected="true"]');
        if (!input) return;
        const want = item?.id ?? null;
        if (input.getAttribute("aria-activedescendant") !== want) {
          if (want) input.setAttribute("aria-activedescendant", want);
          else input.removeAttribute("aria-activedescendant");
        }
      };
      const mo = new MutationObserver(sync);
      if (box) mo.observe(box, { subtree: true, childList: true, attributes: true, attributeFilter: ["aria-selected"] });
      sync();
      return () => {
        mo.disconnect();
        window.removeEventListener("keydown", onKey, true);
        popLayer(layer);
      };
    }
    const prev = focusBefore.current;
    // Not opened yet (the first render).
    if (!prev) return;
    focusBefore.current = null;
    // A file was chosen: the keyboard goes to it once it is shown, not back where it was.
    if (openingFile.current) {
      openingFile.current = false;
      window.setTimeout(() => {
        const id = getState().activeId;
        if (id) focusIfStranded(id);
        if (!document.activeElement || document.activeElement === document.body) focusMain();
      }, 0);
      return;
    }
    window.setTimeout(() => {
      if (document.activeElement && document.activeElement !== document.body) return;
      if (prev.isConnected && prev !== document.body) prev.focus();
      else focusMain();
    }, 0);
  }, [open]);

  if (!open) return null;

  const run = (f: () => void) => {
    close();
    setTimeout(f, 0);
  };
  const runOpen = (f: () => void) => {
    openingFile.current = true;
    expectDocumentFocus();
    // The keyboard is parked on the tab strip meanwhile, never left in the old document.
    (document.activeElement as HTMLElement | null)?.blur();
    run(f);
  };

  // The tab a file is being chosen for ("Compare with…").
  const source = compareFrom ? s.tabs.find((t) => t.id === compareFrom) : undefined;

  let body: React.ReactNode;
  // A list of one kind of choice (a file's language, the text tools), searched by name.
  const pickerChoices = picker ? commands.filter((c) => c.group === (picker === "language" ? "Language" : "Text")) : [];
  const currentChoice = pickerChoices.find((c) => c.current);
  const choiceItem = (item: Command, match?: Match) => (
    <Cmdk.Item key={item.id} value={item.id} onSelect={() => run(() => { noteUsed(item.id); void item.run(); })} aria-current={item.current ? "true" : undefined}>
      {item.current ? <Check /> : picker === "language" ? <Code2 /> : <WandSparkles />}
      <span className="label"><Hl text={choiceName(item)} match={match} /></span>
      {item.current && <span className="hint">Current</span>}
    </Cmdk.Item>
  );
  if (picker === "language") {
    if (term) {
      // The common languages win a close match ("c" finds C before Cobol).
      const r = rank(pickerChoices, term, choiceName, (c) => (COMMON_LANGUAGES.includes(choiceName(c)) ? 30 : 0), 60);
      body = <Cmdk.Group heading="Languages">{r.map(({ item, match }) => choiceItem(item, match))}</Cmdk.Group>;
    } else {
      const byName = new Map(pickerChoices.map((c) => [choiceName(c), c]));
      const common = COMMON_LANGUAGES.map((n) => byName.get(n)).filter((c): c is Command => !!c && c !== currentChoice);
      const rest = pickerChoices.filter((c) => c !== currentChoice && !COMMON_LANGUAGES.includes(choiceName(c))).sort((a, b) => choiceName(a).localeCompare(choiceName(b)));
      body = (
        <>
          {currentChoice && <Cmdk.Group heading="Current language">{choiceItem(currentChoice)}</Cmdk.Group>}
          <Cmdk.Group heading="Common">{common.map((c) => choiceItem(c))}</Cmdk.Group>
          <Cmdk.Group heading="All languages">{rest.map((c) => choiceItem(c))}</Cmdk.Group>
        </>
      );
    }
  } else if (picker === "textTools") {
    // Always in the same groups and order, so the tools are where they were last time.
    const matches = new Map(term ? rank(pickerChoices, term, choiceName, undefined, 100).map((r) => [r.item, r.match]) : []);
    const shown = term ? pickerChoices.filter((c) => matches.has(c)) : pickerChoices;
    body = TOOL_GROUPS.map((g) => {
      const items = shown.filter((c) => c.section === g);
      return items.length ? <Cmdk.Group key={g} heading={g}>{items.map((c) => choiceItem(c, matches.get(c)))}</Cmdk.Group> : null;
    });
  } else if (source) {
    const isText = (p: string) => isTextual(kindFromName(p));
    const tabs = rank(s.tabs.filter((t) => t.id !== source.id && isTextual(t.kind)), term, (t) => t.name, undefined, 20);
    const openPaths = s.tabs.map((t) => t.path).filter(Boolean) as string[];
    const listed = pathMatcher(openPaths);
    const recent = rank(s.recent.filter((r) => !listed(r.path) && isText(r.path)), term, (r) => basename(r.path), (r) => Math.max(0, 60 - (Date.now() - r.opened) / 3.6e6), term ? 15 : 8);
    const listedAll = pathMatcher([...openPaths, ...s.recent.map((r) => r.path)]);
    // The open folder's files once something is typed (there may be thousands), or the files next
    // to this one.
    const pool = workspace ? (term ? folderFiles : []) : siblings;
    const ws = rank(pool.filter((f) => isText(f.path)), term, (f) => f.name, undefined, 40)
      .filter((r) => !listedAll(r.item.path) && !(source.path && samePath(r.item.path, source.path)))
      .slice(0, 20);
    const pick = (other: { tabId: string } | { path: string }) => runOpen(() => void compareTabWith(source.id, other));
    body = (
      <>
        {tabs.length > 0 && (
          <Cmdk.Group heading="Open files">
            {tabs.map(({ item, match }) => (
              <Cmdk.Item key={item.id} value={`tab-${item.id}`} onSelect={() => pick({ tabId: item.id })}>
                <KindIcon kind={item.kind} name={item.name} className="" />
                <span className="label"><Hl text={item.name} match={match} />{item.dirty ? " ●" : ""}</span>
                <span className="hint">{item.path ? dirname(item.path) : "Unsaved"}</span>
              </Cmdk.Item>
            ))}
          </Cmdk.Group>
        )}
        {recent.length > 0 && (
          <Cmdk.Group heading="Recent">
            {recent.map(({ item, match }) => (
              <Cmdk.Item key={item.path} value={`r-${item.path}`} onSelect={() => pick({ path: item.path })}>
                <KindIcon kind={item.kind} name={item.path} className="" />
                <span className="label"><Hl text={basename(item.path)} match={match} /></span>
                <span className="hint">{dirname(item.path)}</span>
              </Cmdk.Item>
            ))}
          </Cmdk.Group>
        )}
        {ws.length > 0 && (
          <Cmdk.Group heading={workspace ? "In this folder" : `Next to ${source.name}`}>
            {ws.map(({ item, match }) => (
              <Cmdk.Item key={item.path} value={`f-${item.path}`} onSelect={() => pick({ path: item.path })}>
                <KindIcon kind={kindFromName(item.path)} name={item.path} className="" />
                <span className="label"><Hl text={item.name} match={match} /></span>
                <span className="hint">{dirname(item.path)}</span>
              </Cmdk.Item>
            ))}
          </Cmdk.Group>
        )}
        <Cmdk.Group heading="Other">
          <Cmdk.Item value="pick-file" onSelect={() => runOpen(() => void pickAndCompareWith(source.id))}>
            <FolderOpen />
            <span className="label">Choose a file…</span>
          </Cmdk.Item>
        </Cmdk.Group>
      </>
    );
  } else if (mode === ">") {
    const r = rank(listable(commands, term), term, (c) => c.title, usedBoost, 80);
    body = (
      <Cmdk.Group heading="Commands">
        {r.map(({ item, match }) => (
          <Cmdk.Item key={item.id} value={item.id} onSelect={() => run(() => { noteUsed(item.id); void item.run(); })}>
            <Zap />
            <span className="label"><Hl text={item.title} match={match} /></span>
            {item.shortcut && <span className="kbd keys-only">{item.shortcut}</span>}
          </Cmdk.Item>
        ))}
      </Cmdk.Group>
    );
  } else if (mode === "@") {
    const outline = active ? s.outline[active.id] ?? [] : [];
    const r = rank(outline, term, (o) => o.text, undefined, 200);
    body = (
      <Cmdk.Group heading={outline.length ? "Headings in this file" : "No headings in this file"}>
        {r.map(({ item, match }, i) => (
          <Cmdk.Item key={i} value={`o${i}`} onSelect={() => run(() => active && handles.get(active.id)?.goTo?.(item.loc))}>
            <Hash />
            <span className="label" style={{ paddingLeft: (item.level - 1) * 12 }}><Hl text={item.text} match={match} /></span>
          </Cmdk.Item>
        ))}
      </Cmdk.Group>
    );
  } else if (mode === ":") {
    const unit = active?.kind === "pdf" ? "page" : active?.kind === "csv" ? "row" : "line";
    body = (
      <Cmdk.Group heading="Go to">
        <Cmdk.Item value="goto" disabled={!active || !/^\d+$/.test(term)} onSelect={() => run(() => active && handles.get(active.id)?.goTo?.(term))}>
          <CornerDownRight />
          <span className="label">{/^\d+$/.test(term) ? `Go to ${unit} ${term}` : `Type a ${unit} number`}</span>
        </Cmdk.Item>
      </Cmdk.Group>
    );
  } else if (mode === "#") {
    const byFile = new Map<string, SearchHit[]>();
    for (const h of hits) byFile.set(h.path, [...(byFile.get(h.path) ?? []), h]);
    body = !workspace ? (
      <Cmdk.Empty>Open a folder to search inside its files.</Cmdk.Empty>
    ) : term.length < 2 ? (
      <Cmdk.Empty>Type at least two letters to search inside the files of {basename(workspace)}.</Cmdk.Empty>
    ) : byFile.size === 0 ? (
      <Cmdk.Empty>Nothing found in {basename(workspace)} yet. Keep typing, or check the spelling.</Cmdk.Empty>
    ) : (
      [...byFile.entries()].slice(0, 40).map(([path, hs]) => (
        <Cmdk.Group key={path} heading={basename(path)}>
          {hs.slice(0, 8).map((h, i) => (
            <Cmdk.Item key={`${path}:${i}`} value={`${path}:${i}`} onSelect={() => runOpen(() => void openPath(path, { goTo: hitTarget(h) }))}>
              <FolderSearch />
              <span className="label">{h.text.trim()}</span>
              <span className="hint">{h.loc ?? `line ${h.line}`}</span>
            </Cmdk.Item>
          ))}
        </Cmdk.Group>
      ))
    );
  } else if (mode === "?") {
    const seen = new Set<string>();
    const unique = commands.filter((c) => c.shortcut && !seen.has(c.shortcut) && (seen.add(c.shortcut), true));
    const r = rank([...unique, ...KEY_HELP], term, (c) => c.title, undefined, 200);
    body = (
      <Cmdk.Group heading="Keyboard shortcuts">
        {r.map(({ item }) => (
          <Cmdk.Item key={item.id} value={item.id} onSelect={() => run(() => { noteUsed(item.id); void item.run(); })}>
            <Keyboard />
            <span className="label">{item.title}</span>
            <span className="kbd keys-only">{item.shortcut}</span>
          </Cmdk.Item>
        ))}
      </Cmdk.Group>
    );
  } else {
    const tabs = rank(s.tabs, term, (t) => t.name, (t) => (t.id === s.activeId ? -50 : 100), 20);
    const openPaths = s.tabs.map((t) => t.path).filter(Boolean) as string[];
    const isOpen = pathMatcher(openPaths);
    const recent = rank(
      s.recent.filter((r) => !isOpen(r.path)),
      term,
      (r) => basename(r.path),
      (r) => Math.max(0, 60 - (Date.now() - r.opened) / 3.6e6),
      term ? 15 : 8,
    );
    // Open and recent files are listed above, so the folder's own list leaves them out.
    const listedPaths = [...openPaths, ...s.recent.map((r) => r.path)];
    const listed = pathMatcher(listedPaths);
    // Ranked first and filtered after: only the best few are checked, not every file in the folder.
    const ws = term
      ? rank(folderFiles, term, (f) => f.name, undefined, 20 + listedPaths.length)
          .filter((r) => !listed(r.item.path))
          .slice(0, 20)
          .map(({ item, match }) => ({ item: item.path, match }))
      : [];
    const cmds = term ? rank(listable(commands, term), term, (c) => c.title, usedBoost, 8) : [];
    body = (
      <>
        {tabs.length > 0 && (
          <Cmdk.Group heading="Open files">
            {tabs.map(({ item, match }) => (
              <Cmdk.Item key={item.id} value={`tab-${item.id}`} onSelect={() => runOpen(() => activate(item.id))}>
                <KindIcon kind={item.kind} name={item.name} className="" />
                <span className="label"><Hl text={item.name} match={match} />{item.dirty ? " ●" : ""}</span>
                <span className="hint">{item.path ? dirname(item.path) : "Unsaved"}</span>
              </Cmdk.Item>
            ))}
          </Cmdk.Group>
        )}
        {recent.length > 0 && (
          <Cmdk.Group heading="Recent">
            {recent.map(({ item, match }) => (
              <Cmdk.Item key={item.path} value={`r-${item.path}`} onSelect={() => runOpen(() => void openPath(item.path))}>
                <KindIcon kind={item.kind} name={item.path} className="" />
                <span className="label"><Hl text={basename(item.path)} match={match} /></span>
                <span className="hint">{dirname(item.path)}</span>
              </Cmdk.Item>
            ))}
          </Cmdk.Group>
        )}
        {ws.length > 0 && (
          <Cmdk.Group heading="In this folder">
            {ws.map(({ item, match }) => (
              <Cmdk.Item key={item} value={`f-${item}`} onSelect={() => runOpen(() => void openPath(item))}>
                <KindIcon kind={kindFromName(item)} name={item} className="" />
                <span className="label"><Hl text={basename(item)} match={match} /></span>
                <span className="hint">{workspace ? dirname(item).slice(workspace.length).replace(/^[\\/]/, "") || basename(workspace) : dirname(item)}</span>
              </Cmdk.Item>
            ))}
          </Cmdk.Group>
        )}
        {cmds.length > 0 && (
          <Cmdk.Group heading="Commands">
            {cmds.map(({ item, match }) => (
              <Cmdk.Item key={item.id} value={item.id} onSelect={() => run(() => { noteUsed(item.id); void item.run(); })}>
                <Zap />
                <span className="label"><Hl text={item.title} match={match} /></span>
                {item.shortcut && <span className="kbd keys-only">{item.shortcut}</span>}
              </Cmdk.Item>
            ))}
          </Cmdk.Group>
        )}
        {!term && (
          <Cmdk.Group heading="Suggestions">
            {[
              // What was used lately first, then the everyday starting points.
              ...used.map((id) => commands.find((c) => c.id === id)).filter((c): c is Command => !!c).slice(0, 3),
              ...commands.filter((c) => ["file.newMarkdown", "file.open", "file.openFolder", "file.export", "view.focus"].includes(c.id) && !used.slice(0, 3).includes(c.id)),
            ]
              .slice(0, 6)
              .map((item) => (
                <Cmdk.Item key={item.id} value={item.id} onSelect={() => run(() => { noteUsed(item.id); void item.run(); })}>
                  <Zap />
                  <span className="label">{item.title}</span>
                  {item.shortcut && <span className="kbd keys-only">{item.shortcut}</span>}
                </Cmdk.Item>
              ))}
          </Cmdk.Group>
        )}
      </>
    );
  }

  const title = picker === "language" ? "Choose a language" : picker === "textTools" ? "Text tools" : source ? `Compare ${source.name} with` : "Search files and commands";
  const placeholder = picker === "language" ? "Find a language" : picker === "textTools" ? "Text tools: sort, change case, JSON…" : source ? `Compare ${source.name} with…` : "Search files and commands";
  return (
    <div className="overlay" ref={overlayRef} onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <Cmdk className="palette" role="dialog" aria-modal="true" aria-label={title} shouldFilter={false} loop label={title} onKeyDown={(e) => e.key === "Escape" && close()}>
        <Cmdk.Input value={q} onValueChange={setQ} placeholder={placeholder} />
        <Cmdk.List>
          {/* Folder search has its own messages. */}
          {mode !== "#" && <Cmdk.Empty>No matches.</Cmdk.Empty>}
          {body}
        </Cmdk.List>
        <div className="foot">
          {picker === "language" ? (
            <span>{currentChoice ? `Now: ${choiceName(currentChoice)}. ` : ""}Sets the colours and indentation for this file. {pickerChoices.filter((c) => c.id !== "text.lang.current").length} languages.</span>
          ) : picker === "textTools" ? (
            <span>Works on the selected text, or the whole file when nothing is selected. Ctrl+Z undoes.</span>
          ) : source ? (
            <span>Choose the file to compare {source.name} with. It goes on the left, as the starting point; {source.name} stays on the right.</span>
          ) : mode ? (
            <span>
              {{ ">": "Commands", "#": "Searching inside the folder's files", ":": "Go to a line, page or row", "@": "Headings in this file", "?": "Keyboard shortcuts" }[mode]}
            </span>
          ) : (
            <span>
              Tip: start with <span className="kbd">&gt;</span> for commands, <span className="kbd">#</span> to search inside files<span className="keys-only">, <span className="kbd">?</span> for shortcuts</span>
            </span>
          )}
        </div>
      </Cmdk>
    </div>
  );
}

export function invalidateWorkspaceFiles() {
  workspaceFiles = null;
}
// A file renamed or saved under a new name: the folder's list is read again next time.
window.addEventListener("app:files-changed", invalidateWorkspaceFiles);
