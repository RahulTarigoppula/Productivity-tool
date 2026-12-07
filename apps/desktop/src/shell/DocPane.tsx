import { Suspense, useMemo, useEffect, useRef, useState, Component, type ReactNode } from "react";
import { Info, TriangleAlert, FileWarning } from "lucide-react";
import { setState, updateTab, handles, tabBytes, knownMeta, toast, type Tab } from "../app/store";
import { focusIfStranded, openBytes, removeRecent, metaKey, contentChanged, keepMine, reloadFromDisk, saveTab, closeTab, openLink, reopenAs, takePendingGoTo, engineSetDirty } from "../app/actions";
import type { EngineHost } from "../app/editor-api";
import { engineFor } from "../engines";
import { platform } from "../platform";
import { touch, setAwake, forget, shouldSleep } from "../app/hibernation";

class EngineBoundary extends Component<{ children: ReactNode; tab: Tab }, { error: string | null }> {
  state = { error: null as string | null };
  static getDerivedStateFromError(e: unknown) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
  render() {
    if (!this.state.error) return this.props.children;
    const { tab } = this.props;
    return (
      <div className="center-note">
        <FileWarning size={28} />
        <h3>This file could not be shown</h3>
        <div>{this.state.error}</div>
        <div className="acts">
          {tab.kind !== "text" && <button className="btn" onClick={() => void reopenAs(tab.id, "text")}>Open as text</button>}
          {tab.path && platform.folders && <button className="btn" onClick={() => void platform.openExternal(tab.path!)}>Open in default app</button>}
          <button className="btn subtle" onClick={() => void closeTab(tab.id)}>Close</button>
        </div>
      </div>
    );
  }
}

function Banner({ tab }: { tab: Tab }) {
  if (tab.conflict === "changed")
    return (
      <div className="banner warn wrap" role="alert">
        <TriangleAlert />
        <span className="msg">Another program changed this file while you had unsaved edits here.</span>
        <span className="banner-acts">
        <button className="btn primary sm" onClick={() => keepMine(tab.id)}>Keep my version</button>
        <button className="btn sm" onClick={() => void reloadFromDisk(tab.id)}>Use the other version</button>
        {tab.path && (
          <button
            className="btn sm"
            title="Open the other version in a new tab, to compare before choosing"
            onClick={() =>
              void platform
                .readFile(tab.path!)
                .then((b) => {
                  const id = openBytes(`${tab.name} (other version)`, b, { kind: tab.kind, notice: { text: "The other version, as it is on disk, for comparing. Close it when you are done.", tone: "info" } });
                  updateTab(id, { readonly: true, saveState: "readonly" });
                })
                .catch((e) => toast(String(e), "error"))
            }
          >
            Compare
          </button>
        )}
        </span>
      </div>
    );
  if (tab.conflict === "deleted")
    return (
      <div className="banner warn wrap" role="alert">
        <TriangleAlert />
        <span className="msg">This file was moved or deleted outside the app. Your content is still here.</span>
        <span className="banner-acts">
          <button className="btn primary sm" onClick={() => void saveTab(tab.id, { explicit: true })}>Save it again</button>
          <button className="btn sm" onClick={() => void saveTab(tab.id, { as: true, explicit: true })}>Save as…</button>
        </span>
      </div>
    );
  if (tab.notice && tab.saveState === "recovered" && tab.path)
    return (
      <div className="banner wrap">
        <Info />
        <span className="msg">{tab.notice.text}</span>
        <span className="banner-acts">
          <button className="btn primary sm" onClick={() => void saveTab(tab.id, { explicit: true })}>Save them</button>
          <button className="btn sm" onClick={() => void reloadFromDisk(tab.id, false)}>Discard them</button>
        </span>
      </div>
    );
  // Recovered work that never had a file: offer to save it somewhere, or to let it go.
  if (tab.notice && tab.saveState === "recovered")
    return (
      <div className="banner wrap">
        <Info />
        <span className="msg">{tab.notice.text}</span>
        <span className="banner-acts">
          <button className="btn primary sm" onClick={() => void saveTab(tab.id, { explicit: true })}>Save…</button>
          <button className="btn sm" onClick={() => void closeTab(tab.id, { discard: true })}>Discard</button>
        </span>
      </div>
    );
  if (tab.notice)
    return (
      <div className={`banner ${tab.notice.tone === "warn" ? "warn" : ""}`}>
        <Info />
        <span className="msg">{tab.notice.text}</span>
        <button className="btn subtle" onClick={() => updateTab(tab.id, { notice: undefined })}>Dismiss</button>
      </div>
    );
  return null;
}

function EngineMount({ tab }: { tab: Tab }) {
  // Chosen once per kind: the editor list hands back the loaded component once its code arrives,
  // and switching from the lazy one to it mid-way would remount the editor (losing a keystroke).
  const Engine = useMemo(() => engineFor(tab.kind), [tab.kind]);
  const host = useMemo<EngineHost>(
    () => ({
      tabId: tab.id,
      path: tab.path,
      convertedFrom: tab.convertedFrom,
      name: tab.name,
      kind: tab.kind,
      bytes: tabBytes.get(tab.id) ?? new Uint8Array(),
      viewState: tab.viewState,
      setDirty: (dirty) => engineSetDirty(tab.id, dirty),
      changed: () => contentChanged(tab.id),
      setToolbar: (items) => setState((s) => ({ toolbar: { ...s.toolbar, [tab.id]: items } })),
      setStatus: (items) => setState((s) => ({ status: { ...s.status, [tab.id]: items } })),
      setOutline: (items) => setState((s) => ({ outline: { ...s.outline, [tab.id]: items } })),
      register: (h) => {
        handles.set(tab.id, h);
        setTimeout(() => focusIfStranded(tab.id), 0);
        const loc = takePendingGoTo(tab.id);
        if (loc) setTimeout(() => h.goTo?.(loc), 30);
      },
      openLink: (target) => openLink(tab, target),
      toast: (m, k) => toast(m, k),
      openAs: (kind) => void reopenAs(tab.id, kind),
      save: () => void saveTab(tab.id, { explicit: true }),
    }),
    // Recreate the host when the engine is remounted with new content.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [tab.id, tab.version, tab.kind],
  );
  // Keep host path/name current without remounting (after Save As).
  host.path = tab.path;
  host.convertedFrom = tab.convertedFrom;
  host.name = tab.name;
  return (
    <EngineBoundary tab={tab}>
      <Suspense fallback={<div className="center-note"><div className="spinner" /></div>}>
        <Engine key={`${tab.version}-${tab.kind}`} host={host} />
      </Suspense>
    </EngineBoundary>
  );
}

/** Keeps a heavy background tab asleep (no editor mounted) until it is shown again. */
function useHibernation(tab: Tab, active: boolean): { asleep: boolean; waking: boolean } {
  const [asleep, setAsleep] = useState(false);
  const [waking, setWaking] = useState(false);
  const tabRef = useRef(tab);
  tabRef.current = tab;

  useEffect(() => () => forget(tab.id), [tab.id]);
  // Remember when the tab was last shown or left.
  useEffect(() => touch(tab.id), [active, tab.id]);
  useEffect(() => setAwake(tab.id, !asleep && !tab.loading && !tab.error), [asleep, tab.id, tab.loading, tab.error]);

  // Fall asleep: checked every 15 seconds while in the background.
  useEffect(() => {
    if (active || asleep) return;
    const check = () => {
      if (shouldSleep(tabRef.current, false)) {
        handles.delete(tab.id);
        setAsleep(true);
      }
    };
    const timer = window.setInterval(check, 15000);
    check();
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, asleep, tab.id, tab.dirty, tab.saveState]);

  // Wake up: the tab's content is the file on disk (it had no unsaved changes), so read it again.
  useEffect(() => {
    if (!active || !asleep || waking) return;
    setWaking(true);
    const path = tab.path!;
    void Promise.all([platform.readFile(path), platform.stat(path)])
      .then(([bytes, meta]) => {
        if (meta.exists) knownMeta.set(metaKey(path), { size: meta.size, modified: meta.modified });
        tabBytes.set(tab.id, bytes);
        updateTab(tab.id, (t) => ({ version: t.version + 1 }));
      })
      .catch((e) => updateTab(tab.id, { error: e instanceof Error ? e.message : String(e) }))
      .finally(() => {
        setAsleep(false);
        setWaking(false);
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, asleep]);

  return { asleep, waking };
}

export function DocPane({ tab, active }: { tab: Tab; active: boolean }) {
  const { asleep } = useHibernation(tab, active);
  return (
    <section className="doc-pane" id={`panel-${tab.id}`} role="tabpanel" hidden={!active} aria-labelledby={`tab-${tab.id}`}>
      <Banner tab={tab} />
      <div className="engine">
        {tab.loading ? (
          <div className="center-note"><div className="spinner" /></div>
        ) : tab.error ? (
          <div className="center-note">
            <FileWarning size={28} />
            <h3>{tab.name} could not be opened</h3>
            <div>{tab.error}</div>
            <div className="acts">
              {tab.path && platform.folders && <button className="btn" onClick={() => void platform.reveal(tab.path!)}>Show in folder</button>}
              {tab.path && (
                <button className="btn" onClick={() => { void removeRecent(tab.path!); void closeTab(tab.id); }}>Remove from Recent</button>
              )}
              <button className="btn subtle" onClick={() => void closeTab(tab.id)}>Close</button>
            </div>
          </div>
        ) : tab.damaged ? (
          <div className="center-note">
            <FileWarning size={28} />
            <h3>{tab.name} can't be opened</h3>
            <div>It may be damaged, or it isn't really a {tab.damaged} file.</div>
            <div className="acts">
              {tab.path && platform.folders && <button className="btn" onClick={() => void platform.openExternal(tab.path!)}>Open with another app</button>}
              <button className="btn" onClick={() => updateTab(tab.id, { damaged: undefined })}>Show raw data</button>
              <button className="btn subtle" onClick={() => void closeTab(tab.id)}>Close</button>
            </div>
          </div>
        ) : asleep ? (
          <div className="center-note"><div className="spinner" /></div>
        ) : (
          <EngineMount tab={tab} />
        )}
      </div>
    </section>
  );
}
