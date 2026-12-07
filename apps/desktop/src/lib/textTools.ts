/** Text tools, as in Notepad++ and VS Code: each takes text (the selection, or the whole file)
 *  and returns the new text, or throws an Error whose message says in plain words why not. */

export interface TextTool {
  id: string;
  title: string;
  run: (text: string) => string;
}

const lines = (t: string) => t.split(/\r?\n/);
/** Keeps the text's own line ending (and a final one if it had one). */
function relines(original: string, out: string[]): string {
  const eol = original.includes("\r\n") ? "\r\n" : "\n";
  return out.join(eol);
}
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

function withoutFinal(t: string): { body: string; final: string } {
  const m = /(\r?\n)$/.exec(t);
  return m ? { body: t.slice(0, -m[1].length), final: m[1] } : { body: t, final: "" };
}
function onLines(t: string, f: (ls: string[]) => string[]): string {
  const { body, final } = withoutFinal(t);
  return relines(body, f(lines(body))) + final;
}

const titleCase = (s: string) => s.toLowerCase().replace(/(^|[\s\-_/([{"'“‘])(\p{L})/gu, (_m, a: string, b: string) => a + b.toUpperCase());
const sentenceCase = (s: string) => s.toLowerCase().replace(/(^\s*|[.!?]\s+)(\p{L})/gu, (_m, a: string, b: string) => a + b.toUpperCase());

function base64Encode(s: string): string {
  const bytes = new TextEncoder().encode(s);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
function base64Decode(s: string): string {
  const clean = s.replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/");
  let bin: string;
  try {
    bin = atob(clean + "=".repeat((4 - (clean.length % 4)) % 4));
  } catch {
    throw new Error("This is not Base64 text.");
  }
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error("This Base64 holds binary data, not text.");
  }
}

/** Re-indents (indent given) or minifies JSON token by token: strings and numbers are copied exactly
 *  as written (no rounding of big or precise numbers, escapes kept) and repeated keys are all kept,
 *  in their order. Invalid JSON is refused with the line and column of the first problem. The
 *  nesting is tracked with a stack, so deeply nested files cannot exhaust the call stack. */
function json(t: string, indent: number | undefined): string {
  const n = t.length;
  let i = 0;
  const out: string[] = [];
  /** The brackets open at this point: "{" or "[". */
  const stack: string[] = [];
  const pad = indent === undefined ? null : " ".repeat(indent);
  const eol = t.includes("\r\n") ? "\r\n" : "\n";
  const newline = () => {
    if (pad !== null) out.push(eol + pad.repeat(stack.length));
  };
  const space = () => {
    while (i < n) {
      const c = t.charCodeAt(i);
      if (c === 32 || c === 9 || c === 10 || c === 13) i++;
      else break;
    }
  };
  const fail = (): never => {
    const before = t.slice(0, i);
    const line = before.split("\n").length, col = i - before.lastIndexOf("\n");
    throw new Error(`This is not valid JSON (line ${line}, column ${col}).`);
  };
  const string = () => {
    const from = i++;
    for (;;) {
      if (i >= n) fail();
      const c = t.charCodeAt(i);
      if (c === 34) break;
      if (c < 32) fail();
      if (c === 92) {
        const e = t[i + 1];
        if (e === "u") {
          if (!/^[0-9a-fA-F]{4}$/.test(t.slice(i + 2, i + 6))) {
            i++;
            fail();
          }
          i += 6;
        } else if (e !== undefined && '"\\/bfnrt'.includes(e)) i += 2;
        else {
          i++;
          fail();
        }
      } else i++;
    }
    i++;
    out.push(t.slice(from, i));
  };
  const NUMBER = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;
  /** One value; true when it opened an object or array (its contents follow). */
  const value = (): boolean => {
    space();
    const c = t[i];
    if (c === '"') {
      string();
      return false;
    }
    if (c === "{" || c === "[") {
      out.push(c);
      stack.push(c);
      i++;
      return true;
    }
    for (const w of ["true", "false", "null"]) {
      if (t.startsWith(w, i)) {
        out.push(w);
        i += w.length;
        return false;
      }
    }
    NUMBER.lastIndex = i;
    const m = NUMBER.exec(t);
    if (!m) return fail();
    out.push(m[0]);
    i += m[0].length;
    return false;
  };
  /** One entry of the open object ("key": value) or array (value). */
  const entry = (): boolean => {
    if (stack[stack.length - 1] === "{") {
      space();
      if (t[i] !== '"') fail();
      string();
      space();
      if (t[i] !== ":") fail();
      i++;
      out.push(pad === null ? ":" : ": ");
    }
    return value();
  };
  let opened = value();
  while (stack.length) {
    space();
    const close = stack[stack.length - 1] === "{" ? "}" : "]";
    if (opened) {
      opened = false;
      if (t[i] === close) {
        // Empty: {} and [] stay on one line.
        i++;
        stack.pop();
        out.push(close);
        continue;
      }
      newline();
      opened = entry();
    } else if (t[i] === ",") {
      i++;
      out.push(",");
      newline();
      opened = entry();
    } else if (t[i] === close) {
      i++;
      stack.pop();
      newline();
      out.push(close);
    } else fail();
  }
  space();
  if (i < n) fail();
  return out.join("");
}

/** Keeps a final line break, as the text had one. */
const finalBreak = (t: string) => (t.endsWith("\n") ? (t.endsWith("\r\n") ? "\r\n" : "\n") : "");

export const TEXT_TOOLS: TextTool[] = [
  { id: "sortAsc", title: "Sort lines A to Z", run: (t) => onLines(t, (ls) => [...ls].sort(collator.compare)) },
  { id: "sortDesc", title: "Sort lines Z to A", run: (t) => onLines(t, (ls) => [...ls].sort((a, b) => collator.compare(b, a))) },
  { id: "sortLength", title: "Sort lines by length", run: (t) => onLines(t, (ls) => [...ls].sort((a, b) => a.length - b.length || collator.compare(a, b))) },
  { id: "reverse", title: "Reverse line order", run: (t) => onLines(t, (ls) => [...ls].reverse()) },
  {
    id: "dedupe",
    title: "Remove duplicate lines",
    run: (t) =>
      onLines(t, (ls) => {
        const seen = new Set<string>();
        return ls.filter((l) => (seen.has(l) ? false : (seen.add(l), true)));
      }),
  },
  { id: "removeEmpty", title: "Remove empty lines", run: (t) => onLines(t, (ls) => ls.filter((l) => l.trim() !== "")) },
  { id: "trim", title: "Trim spaces at line ends", run: (t) => onLines(t, (ls) => ls.map((l) => l.replace(/[ \t]+$/, ""))) },
  { id: "join", title: "Join lines", run: (t) => withoutFinal(t).body.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).join(" ") + withoutFinal(t).final },
  { id: "number", title: "Number lines", run: (t) => onLines(t, (ls) => ls.map((l, i) => `${String(i + 1).padStart(String(ls.length).length, " ")}. ${l}`)) },
  { id: "upper", title: "UPPER CASE", run: (t) => t.toUpperCase() },
  { id: "lower", title: "lower case", run: (t) => t.toLowerCase() },
  { id: "title", title: "Title Case", run: titleCase },
  { id: "sentence", title: "Sentence case", run: sentenceCase },
  { id: "jsonFormat", title: "Format JSON", run: (t) => json(t, 2) + finalBreak(t) },
  { id: "jsonMinify", title: "Minify JSON", run: (t) => json(t, undefined) + finalBreak(t) },
  { id: "b64enc", title: "Base64 encode", run: base64Encode },
  { id: "b64dec", title: "Base64 decode", run: base64Decode },
  { id: "urlenc", title: "URL encode", run: (t) => encodeURIComponent(t) },
  {
    id: "urldec",
    title: "URL decode",
    run: (t) => {
      try {
        return decodeURIComponent(t.replace(/\+/g, " "));
      } catch {
        throw new Error("This is not URL-encoded text.");
      }
    },
  },
  { id: "tabsToSpaces", title: "Tabs to spaces", run: (t) => t.replace(/\t/g, "    ") },
  { id: "spacesToTabs", title: "Leading spaces to tabs", run: (t) => onLines(t, (ls) => ls.map((l) => l.replace(/^( {4})+/, (m) => "\t".repeat(m.length / 4)))) },
];
