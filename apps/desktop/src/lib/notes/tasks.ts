/** Task lines: Markdown "- [ ] " items and todo.txt lines, marked done or not done. */

const MD_TASK = /^(\s*(?:[-*+]|\d+[.)])\s+)\[([ xX])\](\s|$)/;
const MD_ITEM = /^(\s*(?:[-*+]|\d+[.)])\s+)/;

/** A Markdown line with its task box flipped. A list item becomes a task and a plain line becomes
 *  "- [ ] line"; quotes keep their "> ". Returns the new line and how far the text after the box moved. */
export function toggleMarkdownTask(line: string): string {
  const quote = /^(\s*(?:>\s?)*)/.exec(line)![1];
  const rest = line.slice(quote.length);
  const t = MD_TASK.exec(rest);
  if (t) return quote + t[1] + `[${t[2] === " " ? "x" : " "}]` + rest.slice(t[1].length + 3);
  const item = MD_ITEM.exec(rest);
  if (item) return quote + item[1] + "[ ] " + rest.slice(item[1].length);
  const indent = /^\s*/.exec(rest)![0];
  return quote + indent + "- [ ] " + rest.slice(indent.length);
}

// ---------- todo.txt (https://github.com/todotxt/todo.txt) ----------

/** Whether a file name is a todo.txt list ("todo.txt", "done.txt", "work.todo.txt"). */
export function isTodoTxtName(name: string): boolean {
  return /(^|[\\/])(todo|done)\.txt$|\.todo\.txt$/i.test(name);
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;

const today = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

/** A todo.txt line marked done ("x 2026-12-06 …", its priority kept as "pri:A") or, if done,
 *  marked not done again (the priority put back). Blank lines stay blank. */
export function toggleTodoTxt(line: string, date = today()): string {
  if (!line.trim()) return line;
  const done = /^x (\d{4}-\d{2}-\d{2} )?/.exec(line);
  if (done) {
    let rest = line.slice(done[0].length);
    const pri = / pri:([A-Z])\b/.exec(rest);
    if (pri) rest = `(${pri[1]}) ` + rest.replace(pri[0], "");
    return rest;
  }
  let rest = line;
  let pri = "";
  const p = /^\(([A-Z])\) /.exec(rest);
  if (p) {
    pri = ` pri:${p[1]}`;
    rest = rest.slice(p[0].length);
  }
  return `x ${date} ${rest}${pri}`;
}

export type TodoToken = { from: number; to: number; type: "done" | "priority" | "project" | "context" | "due" | "date" | "tag" };

/** The parts of a todo.txt line to colour: a completed line, priority, dates, +project,
 *  @context and key:value tags (due: stands out). Offsets are within the line. */
export function todoTokens(line: string): TodoToken[] {
  const out: TodoToken[] = [];
  if (/^x /.test(line)) {
    out.push({ from: 0, to: line.length, type: "done" });
    return out;
  }
  let i = 0;
  const p = /^\(([A-Z])\) /.exec(line);
  if (p) {
    out.push({ from: 0, to: 3, type: "priority" });
    i = 4;
  }
  const d = /^(\d{4}-\d{2}-\d{2})(?= |$)/.exec(line.slice(i));
  if (d) out.push({ from: i, to: i + 10, type: "date" });
  const re = /(^|\s)([+@][^\s]+|[^\s:]+:[^\s:]+)/g;
  for (let m; (m = re.exec(line)); ) {
    const word = m[2];
    const from = m.index + m[1].length;
    if (from < i) continue;
    if (word[0] === "+") out.push({ from, to: from + word.length, type: "project" });
    else if (word[0] === "@") out.push({ from, to: from + word.length, type: "context" });
    else if (/^https?:/i.test(word)) continue;
    else {
      const [k, v] = word.split(":");
      out.push({ from, to: from + word.length, type: k.toLowerCase() === "due" && DATE.test(v) ? "due" : "tag" });
    }
  }
  return out;
}
