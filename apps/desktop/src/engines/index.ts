import { lazy, type ComponentType } from "react";
import type { Kind } from "../lib/formats";
import type { EngineHost } from "../app/editor-api";

export type EngineComponent = ComponentType<{ host: EngineHost }>;

/** An editor whose code loads on demand. Once loaded (by the warm-up or a first file), the
 *  component itself is handed to React: a lazy component that has to suspend makes React hold
 *  the new screen back for up to 300 ms, even when its code is already there. */
function engine(load: () => Promise<{ default: EngineComponent }>) {
  let loaded: EngineComponent | null = null;
  let pending: Promise<{ default: EngineComponent }> | null = null;
  const preload = () =>
    (pending ??= load().then((m) => {
      loaded = m.default;
      return m;
    }));
  const Lazy = lazy(preload);
  return { get: (): EngineComponent => loaded ?? Lazy, preload };
}

const ENGINES = {
  text: engine(() => import("./text/TextEngine")),
  csv: engine(() => import("./csv/CsvEngine")),
  pdf: engine(() => import("./pdf/PdfEngine")),
  office: engine(() => import("./office/OfficeEngine")),
  media: engine(() => import("./media/MediaEngine")),
  archive: engine(() => import("./archive/ArchiveEngine")),
  compare: engine(() => import("./compare/CompareEngine")),
};
export type EngineName = keyof typeof ENGINES;

function nameFor(kind: Kind): EngineName {
  switch (kind) {
    case "text":
    case "markdown":
      return "text";
    case "csv":
      return "csv";
    case "pdf":
      return "pdf";
    case "docx":
    case "xlsx":
    case "pptx":
      return "office";
    case "archive":
      return "archive";
    case "compare":
      return "compare";
    default:
      return "media";
  }
}

export function engineFor(kind: Kind): EngineComponent {
  return ENGINES[nameFor(kind)].get();
}

/** Loads an editor's code ahead of time (see app/warmup.ts). */
export function preloadEngine(name: EngineName): Promise<unknown> {
  return ENGINES[name].preload();
}
