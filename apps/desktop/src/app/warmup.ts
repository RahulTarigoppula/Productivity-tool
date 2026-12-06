/** Speed: once the window is shown and idle, the editors people open most are loaded in the
 *  background, one small step at a time, so the first note, table or PDF opens at once instead
 *  of waiting for its code. Nothing is loaded while the person is busy (idle callbacks only), and
 *  phones load only the note editor. */
import { platform } from "../platform";
import { preloadEngine } from "../engines";

type Step = () => Promise<unknown>;

const idle = (fn: () => void) => {
  const ric = (window as unknown as { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number }).requestIdleCallback;
  if (ric) ric(fn, { timeout: 2000 });
  else window.setTimeout(fn, 200);
};

let started = false;
export function warmUp(): void {
  if (started) return;
  started = true;
  const phone = /Android/i.test(navigator.userAgent);
  const steps: Step[] = [
    // Number and date formatting set themselves up on first use (tens of milliseconds).
    async () => {
      (1234.5).toLocaleString();
      new Date().toLocaleString();
      new Intl.NumberFormat().format(1);
    },
    () => preloadEngine("text"),
    // A hidden editor, mounted once and removed: the editor's styles and code paths are ready
    // before the first real note opens.
    () =>
      Promise.all([import("@codemirror/view"), import("@codemirror/state"), import("@codemirror/lang-markdown")]).then(([v, st, md]) => {
        const host = document.createElement("div");
        host.style.cssText = "position:fixed;left:-10000px;top:0;width:600px;height:200px;visibility:hidden";
        document.body.appendChild(host);
        const view = new v.EditorView({ parent: host, state: st.EditorState.create({ doc: "# Warm\n\nSome **text** and a [link](x).\n", extensions: [md.markdown()] }) });
        view.dispatch({ changes: { from: view.state.doc.length, insert: "x" } });
        requestAnimationFrame(() => {
          view.destroy();
          host.remove();
        });
      }),
    ...(phone
      ? []
      : [
          () => preloadEngine("csv"),
          () => preloadEngine("pdf"),
          // PDF.js itself and its worker: the worker is started once and shared by every PDF.
          () => import("../engines/pdf/pdfjs").then((m) => m.loadViewer().then(() => m.sharedWorker())),
          () => preloadEngine("office"),
          () => preloadEngine("archive"),
          () => preloadEngine("media"),
          () => import("../shell/Palette"),
        ]),
  ];
  const next = () => {
    const step = steps.shift();
    if (!step) return;
    idle(() => void step().catch(() => {}).finally(next));
  };
  // After the first screen has been painted.
  window.setTimeout(next, platform.kind === "tauri" ? 300 : 600);
}
