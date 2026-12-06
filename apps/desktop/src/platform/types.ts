/** Everything the interface needs from the operating system goes through this interface.
 *  Paths are treated as opaque document handles by the rest of the app. */

export interface FileMeta {
  exists: boolean;
  size: number;
  /** Milliseconds since the Unix epoch. */
  modified: number;
  readonly: boolean;
}

export interface DirEntry {
  name: string;
  path: string;
  isDir: boolean;
  size: number;
}

export interface SearchHit {
  path: string;
  line: number;
  col: number;
  text: string;
  /** Where a hit inside a document is: "Page 3" (PDF), "Paragraph 2" (Word), "Budget!B4"
   *  (Excel), "Slide 1" (PowerPoint). Absent for text files, whose hits are by line. */
  loc?: string;
  /** For a PDF hit, the page to open at. */
  page?: number;
}

export interface SearchOptions {
  caseSensitive: boolean;
  regex: boolean;
  wholeWord: boolean;
  maxHits?: number;
  /** Names the search so that cancelSearch can stop it. */
  searchId?: number;
}

export interface SnapshotInfo {
  id: string;
  path: string;
  created: number;
  size: number;
  reason: string;
}

export interface RecoveryInfo {
  id: string;
  meta: string;
  size: number;
  updated: number;
}

export interface FileFilter {
  name: string;
  extensions: string[];
}

export interface OfficePackInfo {
  available: boolean;
  version?: string | null;
  bytes?: number | null;
  /** Folder the pack is installed in (desktop app only). */
  location?: string | null;
}

export interface Platform {
  kind: "tauri" | "browser";
  /** Append a line to the app's local log file (no network). */
  log(level: "error" | "warn" | "info", message: string): Promise<void>;
  /** False on Android: documents come one at a time from the system picker, with no folders. */
  folders: boolean;
  /** Whether the Office editing pack is installed. */
  officePack(): Promise<OfficePackInfo>;
  /** URL of a page in the Office pack. `session` gives the page an origin of its own (one per tab). */
  officeUrl(path: string, session?: string): string;
  readFile(path: string): Promise<Uint8Array>;
  /** Safe write. With snapshot=true the previous content is kept as a version first. */
  writeFile(path: string, bytes: Uint8Array, opts?: { snapshot?: boolean }): Promise<FileMeta>;
  stat(path: string): Promise<FileMeta>;
  pickOpen(opts: { multiple?: boolean; directory?: boolean; filters?: FileFilter[] }): Promise<string[]>;
  pickSave(opts: { defaultPath?: string; filters?: FileFilter[] }): Promise<string | null>;
  listDir(path: string): Promise<DirEntry[]>;
  findFiles(root: string, max?: number): Promise<string[]>;
  searchFolder(root: string, query: string, opts: SearchOptions): Promise<SearchHit[]>;
  /** Stops a search started with this `searchId` that is still running (where the platform can). */
  cancelSearch?(searchId: number): Promise<void>;
  watch(path: string): Promise<void>;
  unwatch(path: string): Promise<void>;
  onFileChanged(cb: (path: string) => void): () => void;
  onOpenFiles(cb: (paths: string[]) => void): () => void;
  launchFiles(): Promise<string[]>;
  stateGet(name: string): Promise<string | null>;
  stateSet(name: string, value: string): Promise<void>;
  snapshotList(path: string): Promise<SnapshotInfo[]>;
  snapshotRead(path: string, id: string): Promise<Uint8Array>;
  snapshotWrite(path: string, bytes: Uint8Array, reason: string): Promise<SnapshotInfo>;
  recoveryWrite(id: string, meta: string, bytes: Uint8Array): Promise<void>;
  recoveryList(): Promise<RecoveryInfo[]>;
  recoveryRead(id: string): Promise<Uint8Array>;
  recoveryClear(id: string): Promise<void>;
  reveal(path: string): Promise<void>;
  /** Gives a file a new name in its own folder; returns the new path. Never replaces another file. */
  rename(path: string, name: string): Promise<string>;
  /** Makes a folder and its parents; false if it was already there. */
  createFolder(path: string): Promise<boolean>;
  openExternal(target: string): Promise<void>;
  setTitle(title: string): Promise<void>;
  setFullscreen(on: boolean): Promise<void>;
  /** Title bar and window chrome theme; null follows the system. */
  setWindowTheme(theme: "light" | "dark" | null): Promise<void>;
  /** Called before the window closes; the app finishes saving recovery data, then the window closes. */
  onCloseRequested(cb: () => Promise<void>): () => void;
}
