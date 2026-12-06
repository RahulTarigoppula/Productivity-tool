/** Plain helpers for the Compare view: what kind of change each changed block is, how many there
 *  are, which one the cursor is on, the next one to go to, the tab's name, and the differences as a
 *  unified diff. They work on the merge view's chunks but need no editor. */

/** A changed block as the merge view reports it: character ranges in the left (A) and right (B)
 *  text, each from the start of its first line to one past the end of its last line (an empty range
 *  where the block has no lines on that side). */
export interface ChunkLike {
  fromA: number;
  toA: number;
  fromB: number;
  toB: number;
}

export type ChunkKind = "added" | "removed" | "changed";
export type Side = "a" | "b";

/** Lines only on the right are added, lines only on the left removed, lines on both changed. */
export function chunkKind(c: ChunkLike): ChunkKind {
  if (c.fromA === c.toA) return "added";
  if (c.fromB === c.toB) return "removed";
  return "changed";
}

export interface DiffSummary {
  total: number;
  added: number;
  removed: number;
  changed: number;
}

export function summarize(chunks: readonly ChunkLike[]): DiffSummary {
  const s: DiffSummary = { total: chunks.length, added: 0, removed: 0, changed: 0 };
  for (const c of chunks) s[chunkKind(c)]++;
  return s;
}

/** "No differences", "1 change", "12 changes". */
export function countText(s: DiffSummary): string {
  return s.total === 0 ? "No differences" : `${s.total.toLocaleString()} ${s.total === 1 ? "change" : "changes"}`;
}

/** "2 added, 1 removed, 3 changed" (only the kinds there are). */
export function breakdownText(s: DiffSummary): string {
  const parts: string[] = [];
  if (s.added) parts.push(`${s.added} added`);
  if (s.removed) parts.push(`${s.removed} removed`);
  if (s.changed) parts.push(`${s.changed} changed`);
  return parts.join(", ");
}

const range = (c: ChunkLike, side: Side): [number, number] => (side === "a" ? [c.fromA, c.toA] : [c.fromB, c.toB]);

/** The changed block a position on one side is in, or -1. A block with no lines on that side sits
 *  at one position (the start of the line after it), and the cursor there is on it. */
export function chunkAt(chunks: readonly ChunkLike[], side: Side, pos: number): number {
  for (let i = 0; i < chunks.length; i++) {
    const [from, to] = range(chunks[i], side);
    if (from > pos) break;
    if (from === to ? pos === from : pos < to) return i;
  }
  return -1;
}

/** The block to go to from a position: the next one (dir 1) or the previous one (dir -1), going
 *  round from the last to the first and back. Null when there are none. */
export function nextChunk(chunks: readonly ChunkLike[], side: Side, pos: number, dir: 1 | -1): { index: number; wrapped: boolean } | null {
  const n = chunks.length;
  if (!n) return null;
  const cur = chunkAt(chunks, side, pos);
  let index: number;
  if (cur >= 0) index = cur + dir;
  else if (dir > 0) {
    index = chunks.findIndex((c) => range(c, side)[0] > pos);
    if (index < 0) index = n;
  } else {
    index = -1;
    for (let i = n - 1; i >= 0; i--) if (range(chunks[i], side)[0] < pos) { index = i; break; }
  }
  if (index >= n) return { index: 0, wrapped: true };
  if (index < 0) return { index: n - 1, wrapped: true };
  return { index, wrapped: false };
}

/** The name of a comparison tab, "a.md ↔ b.md". Two files of the same name are told apart by their
 *  folder, or by the note given for one of them (an earlier version's date). */
export function compareTabName(a: { label: string; path: string | null; note?: string }, b: { label: string; path: string | null; note?: string }): string {
  if (a.label !== b.label) return `${a.label} ↔ ${b.label}`;
  if (a.note || b.note) return `${a.note ? `${a.label} (${a.note})` : a.label} ↔ ${b.note ? `${b.label} (${b.note})` : b.label}`;
  const folder = (p: string | null) => (p ? p.replace(/\\/g, "/").split("/").slice(-2, -1)[0] ?? "" : "");
  const fa = folder(a.path), fb = folder(b.path);
  if (fa && fb && fa !== fb) return `${fa}/${a.label} ↔ ${fb}/${b.label}`;
  return `${a.label} ↔ ${b.label}`;
}

// ---------- unified diff ----------

/** Where each line starts (a text ending in a line break has no empty line after it). */
function lineStarts(text: string): number[] {
  const starts = text.length ? [0] : [];
  for (let i = text.indexOf("\n"); i >= 0 && i + 1 < text.length; i = text.indexOf("\n", i + 1)) starts.push(i + 1);
  return starts;
}

/** Index of the first line starting at or after pos. */
function lineIndex(starts: number[], pos: number): number {
  let lo = 0, hi = starts.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (starts[mid] < pos) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

interface LineRange {
  a: [number, number];
  b: [number, number];
}

function lineRanges(chunks: readonly ChunkLike[], sa: number[], sb: number[]): LineRange[] {
  return chunks.map((c) => ({
    a: [lineIndex(sa, c.fromA), c.toA > c.fromA ? lineIndex(sa, c.toA) : lineIndex(sa, c.fromA)],
    b: [lineIndex(sb, c.fromB), c.toB > c.fromB ? lineIndex(sb, c.toB) : lineIndex(sb, c.fromB)],
  }));
}

/** The differences in the unified format that code review and version control tools read
 *  ("diff -u"), with `context` unchanged lines around each change. */
export function unifiedDiff(a: string, b: string, chunks: readonly ChunkLike[], nameA: string, nameB: string, context = 3): string {
  if (!chunks.length) return "";
  const sa = lineStarts(a), sb = lineStarts(b);
  const lineOf = (text: string, starts: number[], i: number) => {
    const end = text.indexOf("\n", starts[i]);
    return { text: end < 0 ? text.slice(starts[i]) : text.slice(starts[i], end), eol: end >= 0 };
  };
  const ranges = lineRanges(chunks, sa, sb);
  // Changes whose surrounding lines meet are one hunk.
  const hunks: LineRange[][] = [];
  for (const r of ranges) {
    const last = hunks[hunks.length - 1];
    if (last && r.a[0] - last[last.length - 1].a[1] <= context * 2) last.push(r);
    else hunks.push([r]);
  }
  const out = [`--- ${nameA}`, `+++ ${nameB}`];
  for (const h of hunks) {
    const first = h[0], last = h[h.length - 1];
    const startA = Math.max(0, first.a[0] - context);
    const startB = first.b[0] - (first.a[0] - startA);
    const endA = Math.min(sa.length, last.a[1] + context);
    const endB = last.b[1] + (endA - last.a[1]);
    const body: string[] = [];
    const push = (prefix: string, text: string, starts: number[], i: number) => {
      const l = lineOf(text, starts, i);
      body.push(prefix + l.text);
      if (!l.eol) body.push("\\ No newline at end of file");
    };
    let ia = startA, ib = startB;
    for (const r of h) {
      for (; ia < r.a[0]; ia++, ib++) push(" ", a, sa, ia);
      for (; ia < r.a[1]; ia++) push("-", a, sa, ia);
      for (; ib < r.b[1]; ib++) push("+", b, sb, ib);
    }
    for (; ia < endA; ia++, ib++) push(" ", a, sa, ia);
    const countA = endA - startA, countB = endB - startB;
    // An empty side names the line before the hunk, as diff does.
    const fmt = (start: number, count: number) => `${count ? start + 1 : start}${count === 1 ? "" : `,${count}`}`;
    out.push(`@@ -${fmt(startA, countA)} +${fmt(startB, countB)} @@`, ...body);
  }
  return out.join("\n") + "\n";
}
