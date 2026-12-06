import { useEffect, useRef, useState } from "react";
import { Info, ExternalLink, ZoomIn, ZoomOut, FileWarning } from "lucide-react";
import { isOtherOffice } from "../../lib/formats";
import type { EngineHost } from "../../app/editor-api";
import { readXlsx, readPptx, colName, openZip, readPart, type SheetData, type SlideText } from "./ooxml";
import { explainError } from "../../app/actions";
import { platform } from "../../platform";
import { OfficeEditor } from "./OfficeEditor";
import { updateTab } from "../../app/store";

const MAX_ROWS = 5000;

function Notice({ host }: { host: EngineHost }) {
  return (
    <div className="banner">
      <Info />
      <span className="msg">
        <strong>Preview only.</strong> {platform.folders ? "To edit, install the full version of the app, or open the file in another program." : "Editing these files is not available on this device yet."}
      </span>
      {host.path && platform.folders && <button className="btn sm" onClick={() => void platform.openExternal(host.path!)}><ExternalLink /> Open in default app</button>}
    </div>
  );
}

function DocxView({ bytes, zoom, onLink }: { bytes: Uint8Array; zoom: number; onLink: (href: string) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [err, setErr] = useState<string | null>(null);
  // On a window narrower than the page, the page is scaled down to fit (never up).
  const [fit, setFit] = useState(1);
  const pageW = useRef(0);
  useEffect(() => {
    const el = ref.current?.parentElement;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width ?? 0;
      if (pageW.current && w) setFit(Math.min(1, (w - 32) / pageW.current));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  useEffect(() => {
    let live = true;
    void import("docx-preview").then(async ({ renderAsync }) => {
      if (!ref.current || !live) return;
      ref.current.innerHTML = "";
      try {
        // The previewer unpacks the file itself: check first what it really unpacks to.
        await readPart(await openZip(bytes), "word/document.xml", 60 * 1024 * 1024);
        await renderAsync(new Blob([bytes.slice()]), ref.current, undefined, {
          inWrapper: true, ignoreLastRenderedPageBreak: false, breakPages: true, renderHeaders: true, renderFooters: true, renderFootnotes: true, useBase64URL: true,
          // Embedded HTML chunks would render in a same-origin frame; never allow them.
          renderAltChunks: false,
        });
        // Strip anything that could load remote content or navigate the window.
        ref.current.querySelectorAll("iframe, object, embed, form, base, meta, link, script").forEach((el) => el.remove());
        ref.current.querySelectorAll("img").forEach((img) => {
          if (!/^(data:|blob:)/i.test(img.getAttribute("src") ?? "")) img.remove();
        });
        const page = ref.current.querySelector<HTMLElement>("section.docx");
        const host = ref.current.parentElement;
        if (page && host && live) {
          pageW.current = page.offsetWidth + 48;
          setFit(Math.min(1, (host.clientWidth - 32) / pageW.current));
        }
      } catch (e) {
        if (live) setErr(explainError(e instanceof Error ? e.message : String(e)));
      }
    });
    return () => {
      live = false;
    };
  }, [bytes]);
  if (err) return <div className="center-note"><h3>Preview failed</h3><div>{err}</div></div>;
  return (
    <div
      className="docx-host"
      data-links="app"
      style={{ zoom: zoom * Math.max(0.3, fit) }}
      ref={ref}
      onClickCapture={(e) => {
        const a = (e.target as HTMLElement).closest("a");
        if (!a) return;
        e.preventDefault();
        e.stopPropagation();
        const href = a.getAttribute("href") ?? "";
        if (href.startsWith("#")) {
          const target = ref.current?.querySelector(`[id="${CSS.escape(href.slice(1))}"], a[name="${CSS.escape(href.slice(1))}"]`);
          target?.scrollIntoView({ block: "start" });
        } else onLink(href);
      }}
    />
  );
}

function XlsxView({ sheets }: { sheets: SheetData[] }) {
  const [i, setI] = useState(0);
  const [cell, setCell] = useState<{ r: number; c: number } | null>(null);
  const s = sheets[i];
  if (!s) return <div className="center-note">This workbook has no sheets.</div>;
  const ref = cell ? `${colName(cell.c)}${cell.r + 1}` : "";
  const formula = cell ? s.formulas.get(ref) : undefined;
  // The preview draws at most about 100,000 cells (a sparse sheet can describe millions of empty ones).
  const shownCols = Math.min(s.maxCol, 500);
  const shownRows = Math.min(s.rows.length, MAX_ROWS, Math.max(1, Math.floor(100_000 / Math.max(1, shownCols))));
  return (
    <div className="xlsx">
      <div className="xlsx-bar">
        <span className="ref">{ref || " "}</span>
        <span className="val">{cell ? (formula ? `=${formula}` : s.rows[cell.r]?.[cell.c] ?? "") : ""}</span>
      </div>
      <div className="xlsx-scroll">
        <table className="xlsx-table">
          <thead>
            <tr>
              <th />
              {Array.from({ length: shownCols }, (_, c) => <th key={c}>{colName(c)}</th>)}
            </tr>
          </thead>
          <tbody>
            {s.rows.slice(0, shownRows).map((row, r) => (
              <tr key={r}>
                <th>{r + 1}</th>
                {row.slice(0, shownCols).map((v, c) => (
                  <td key={c} className={`${cell?.r === r && cell?.c === c ? "cur" : ""} ${v && !isNaN(Number(v)) ? "num" : ""}`} onClick={() => setCell({ r, c })} title={s.formulas.get(`${colName(c)}${r + 1}`) ? `=${s.formulas.get(`${colName(c)}${r + 1}`)}` : undefined}>
                    {v.length > 1000 ? `${v.slice(0, 1000)}…` : v}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
        {(s.rows.length > shownRows || s.maxCol > shownCols) && (
          <div className="empty-note">Showing the first {shownRows.toLocaleString()} of {s.rows.length.toLocaleString()} rows and {shownCols.toLocaleString()} of {s.maxCol.toLocaleString()} columns.</div>
        )}
        {s.truncated && <div className="empty-note">This sheet is larger than the preview limits; some cells are not shown.</div>}
      </div>
      <div className="xlsx-tabs" role="tablist">
        {sheets.map((sh, k) => (
          <button key={k} role="tab" aria-selected={k === i} className={`icon-btn ${k === i ? "active" : ""}`} onClick={() => { setI(k); setCell(null); }}>{sh.name}</button>
        ))}
      </div>
    </div>
  );
}

function PptxView({ slides }: { slides: SlideText[] }) {
  return (
    <div className="pptx">
      {slides.map((s) => (
        <section key={s.index} className="slide-card" aria-label={`Slide ${s.index}`}>
          <div className="slide-num">{s.index}</div>
          <div className="slide-body">
            {s.paragraphs.length ? s.paragraphs.map((p, i) => <div key={i} className={i === 0 ? "slide-title" : "slide-p"}>{p}</div>) : <div className="slide-p muted">No text on this slide</div>}
            {s.notes.length > 0 && <div className="slide-notes">Notes: {s.notes.join(" ")}</div>}
          </div>
        </section>
      ))}
      {!slides.length && <div className="center-note">This presentation has no slides.</div>}
    </div>
  );
}

function OfficePreview({ host }: { host: EngineHost }) {
  const [sheets, setSheets] = useState<SheetData[] | null>(null);
  const [slides, setSlides] = useState<SlideText[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [zoom, setZoom] = useState(1);

  useEffect(() => {
    if (host.kind === "xlsx") readXlsx(host.bytes).then(setSheets).catch((e) => setErr(explainError(String(e?.message ?? e))));
    if (host.kind === "pptx") readPptx(host.bytes).then(setSlides).catch((e) => setErr(explainError(String(e?.message ?? e))));
  }, [host]);

  useEffect(() => {
    const text = () =>
      host.kind === "xlsx" ? (sheets ?? []).map((s) => `${s.name}\n${s.rows.map((r) => r.join("\t")).join("\n")}`).join("\n\n")
      : host.kind === "pptx" ? (slides ?? []).map((s) => `Slide ${s.index}\n${s.paragraphs.join("\n")}`).join("\n\n")
      : "";
    host.register({
      canSave: false,
      serialize: async () => host.bytes,
      focus: () => {},
      zoom: (d) => setZoom((z) => (d === 0 ? 1 : Math.max(0.5, Math.min(2.5, z + d * 0.1)))),
      getText: text,
    });
    const label = { docx: "Word document", xlsx: "Excel workbook", pptx: "PowerPoint presentation" }[host.kind as "docx"];
    host.setStatus([
      { id: "kind", text: label },
      ...(sheets ? [{ id: "sheets", text: `${sheets.length} sheet${sheets.length === 1 ? "" : "s"}` }] : []),
      ...(slides ? [{ id: "slides", text: `${slides.length} slide${slides.length === 1 ? "" : "s"}` }] : []),
    ]);
    // Every preview has the same tools (zoom, and Export from the toolbar's end).
    host.setToolbar([
      { id: "zout", label: "Zoom out", icon: <ZoomOut />, run: () => setZoom((z) => Math.max(0.5, z - 0.1)), group: "z" },
      { id: "zin", label: "Zoom in", icon: <ZoomIn />, run: () => setZoom((z) => Math.min(2.5, z + 0.1)), group: "z" },
    ]);
    // A preview cannot be saved: the status bar says so instead of "Saved".
    updateTab(host.tabId, { readonly: true, saveState: "readonly" });
  }, [host, sheets, slides]);

  return (
    <div className="office">
      <Notice host={host} />
      <div className="office-body">
        {err ? (
          <div className="center-note"><h3>This file could not be previewed</h3><div>{err}</div></div>
        ) : host.kind === "docx" ? (
          <DocxView bytes={host.bytes} zoom={zoom} onLink={(href) => host.openLink(href)} />
        ) : host.kind === "xlsx" ? (
          sheets ? <div style={{ zoom }}><XlsxView sheets={sheets} /></div> : <div className="center-note"><div className="spinner" /></div>
        ) : slides ? (
          <div style={{ zoom }}><PptxView slides={slides} /></div>
        ) : (
          <div className="center-note"><div className="spinner" /></div>
        )}
      </div>
    </div>
  );
}

/** Older (.doc, .xls, .ppt) and OpenDocument files need the full editor; without it, say so plainly. */
function NeedsEditor({ host }: { host: EngineHost }) {
  useEffect(() => {
    host.register({ canSave: false, serialize: async () => host.bytes, focus: () => {} });
    updateTab(host.tabId, { readonly: true, saveState: "readonly", saveAsModern: undefined, notice: undefined });
  }, [host]);
  return (
    <div className="center-note">
      <FileWarning size={28} />
      <h3>{host.name} needs the Office editor</h3>
      <div>
        {platform.folders
          ? "Older Word, Excel and PowerPoint files and OpenDocument files open in the Office editor, which comes with the installer version of the app."
          : "Older Word, Excel and PowerPoint files and OpenDocument files can't be opened on this device yet."}
      </div>
      {host.path && platform.folders && (
        <div className="acts">
          <button className="btn" onClick={() => void platform.openExternal(host.path!)}><ExternalLink size={14} /> Open in default app</button>
        </div>
      )}
    </div>
  );
}

/** Office files open in the full editor when the Office pack is installed, otherwise as a preview. */
export default function OfficeEngine({ host }: { host: EngineHost }) {
  const [mode, setMode] = useState<"checking" | "editor" | "preview">("checking");
  const [failure, setFailure] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    platform
      .officePack()
      .then((p) => live && setMode(p.available ? "editor" : "preview"))
      .catch(() => live && setMode("preview"));
    return () => {
      live = false;
    };
  }, []);
  if (mode === "checking") return <div className="center-note"><div className="spinner" /></div>;
  if ((mode === "preview" || failure) && isOtherOffice(host.name)) return <NeedsEditor host={host} />;
  if (mode === "editor" && !failure)
    return (
      <OfficeEditor
        host={host}
        onFailed={(reason) => {
          setFailure(reason);
          host.toast(`The Office editor could not open this file, so it is shown as a preview: ${reason}`, "error");
        }}
      />
    );
  return <OfficePreview host={host} />;
}
