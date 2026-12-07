import { describe, it, expect } from "vitest";
import { TEXT_TOOLS, TOOL_GROUPS, toolDone } from "./textTools";

const run = (id: string, t: string) => TEXT_TOOLS.find((x) => x.id === id)!.run(t);

describe("text tools", () => {
  it("sorts naturally, keeps the final line ending and CRLF", () => {
    expect(run("sortAsc", "b\nitem 10\nitem 2\na\n")).toBe("a\nb\nitem 2\nitem 10\n");
    expect(run("sortDesc", "a\r\nc\r\nb")).toBe("c\r\nb\r\na");
    expect(run("sortLength", "ccc\na\nbb")).toBe("a\nbb\nccc");
  });

  it("removes duplicates and empty lines, trims and joins", () => {
    expect(run("dedupe", "x\ny\nx\ny\nz\n")).toBe("x\ny\nz\n");
    expect(run("removeEmpty", "a\n\n  \nb")).toBe("a\nb");
    expect(run("trim", "a  \nb\t\n")).toBe("a\nb\n");
    expect(run("join", "one\n two \n\nthree\n")).toBe("one two three\n");
  });

  it("changes case, including letters beyond English", () => {
    expect(run("title", "hello wORLD, élan vital")).toBe("Hello World, Élan Vital");
    expect(run("sentence", "HELLO THERE. how are you? fine")).toBe("Hello there. How are you? Fine");
    expect(run("upper", "straße")).toBe("STRASSE");
  });

  it("formats JSON and says where it is broken", () => {
    expect(run("jsonFormat", '{"a":[1,2],"b":"x"}')).toBe('{\n  "a": [\n    1,\n    2\n  ],\n  "b": "x"\n}');
    expect(run("jsonMinify", '{\n  "a": 1\n}\n')).toBe('{"a":1}\n');
    expect(() => run("jsonFormat", '{"a": 1,}')).toThrow(/not valid JSON \(line 1, column 9\)/);
  });

  it("keeps numbers, strings and repeated keys of JSON exactly as written", () => {
    const src = '{"id": 12345678901234567890, "price": 1.10, "e": 1E+400, "a":1, "a":2, "s": "caf\\u00e9 \\/ \\"x\\"", "n": -0.0}';
    expect(run("jsonMinify", src)).toBe('{"id":12345678901234567890,"price":1.10,"e":1E+400,"a":1,"a":2,"s":"caf\\u00e9 \\/ \\"x\\"","n":-0.0}');
    expect(run("jsonFormat", src + "\n")).toBe(
      '{\n  "id": 12345678901234567890,\n  "price": 1.10,\n  "e": 1E+400,\n  "a": 1,\n  "a": 2,\n  "s": "caf\\u00e9 \\/ \\"x\\"",\n  "n": -0.0\n}\n',
    );
    // Empty containers stay on one line; a top-level scalar is fine; CRLF text keeps CRLF.
    expect(run("jsonFormat", '{"a":{},"b":[ ],"c":[{}]}')).toBe('{\n  "a": {},\n  "b": [],\n  "c": [\n    {}\n  ]\n}');
    expect(run("jsonMinify", " 42 ")).toBe("42");
    expect(run("jsonFormat", '{"a":[1]}\r\n')).toBe('{\r\n  "a": [\r\n    1\r\n  ]\r\n}\r\n');
    // A formatted file minifies back to the same tokens and formats back to itself.
    const pretty = run("jsonFormat", src);
    expect(run("jsonMinify", pretty)).toBe(run("jsonMinify", src));
    expect(run("jsonFormat", pretty)).toBe(pretty);
  });

  it("says where JSON is broken, and copes with deep nesting", () => {
    const where = (t: string) => {
      try {
        run("jsonFormat", t);
        return "valid";
      } catch (e) {
        return (e as Error).message;
      }
    };
    expect(where('{\n  "a": 01\n}')).toMatch(/line 2, column 9/);
    expect(where('{"a" 1}')).toMatch(/line 1, column 6/);
    expect(where('{"a": "x\ny"}')).toMatch(/line 1, column 9/);
    expect(where('{"a": "\\q"}')).toMatch(/line 1, column 9/);
    expect(where('[1, 2')).toMatch(/line 1, column 6/);
    expect(where('[1] 2')).toMatch(/line 1, column 5/);
    expect(where("")).toMatch(/not valid JSON/);
    expect(where("nul")).toMatch(/not valid JSON/);
    expect(where("[1,]")).toMatch(/line 1, column 4/);
    expect(where("{,}")).toMatch(/line 1, column 2/);
    const deep = "[".repeat(100000) + "]".repeat(100000);
    expect(run("jsonMinify", deep)).toBe(deep);
  });

  it("encodes and decodes Base64 and URLs, with any language", () => {
    expect(run("b64enc", "héllo ✓")).toBe("aMOpbGxvIOKckw==");
    expect(run("b64dec", "aMOpbGxvIOKckw==")).toBe("héllo ✓");
    expect(() => run("b64dec", "!!!")).toThrow(/not Base64/);
    expect(run("urlenc", "a b&c=ü")).toBe("a%20b%26c%3D%C3%BC");
    expect(run("urldec", "a+b%26c")).toBe("a b&c");
    expect(() => run("urldec", "%E0%A4%A")).toThrow(/not URL-encoded/);
  });

  it("numbers lines and converts indentation", () => {
    expect(run("number", "a\nb")).toBe("1. a\n2. b");
    expect(run("tabsToSpaces", "\tx")).toBe("    x");
    expect(run("spacesToTabs", "        x\n  y")).toBe("\t\tx\n  y");
  });
});

describe("text tools say what they did (#32, #24)", () => {
  const tool = (id: string) => TEXT_TOOLS.find((x) => x.id === id)!;
  const done = (id: string, t: string) => toolDone(tool(id), t, tool(id).run(t));
  it("counts lines removed or changed", () => {
    expect(done("dedupe", "a\nb\na\na\nc\n")).toBe("Removed 2 duplicate lines");
    expect(done("dedupe", "a\nb\na\n")).toBe("Removed 1 duplicate line");
    expect(done("removeEmpty", "a\n\n\nb")).toBe("Removed 2 empty lines");
    expect(done("trim", "a \nb\nc\t\n")).toBe("Trimmed spaces at the end of 2 lines");
    expect(done("sortAsc", "b\na\nc\n")).toBe("Sorted 3 lines A to Z");
    expect(done("upper", "a\nB\nc")).toBe("Changed 2 lines to UPPER CASE");
    expect(done("join", "a\nb\nc\n")).toBe("Joined 3 lines into one");
    expect(done("jsonFormat", '{"a":1}')).toBe("Formatted the JSON (3 lines)");
  });
  it("are listed in fixed groups, in order", () => {
    const order = TEXT_TOOLS.map((t) => TOOL_GROUPS.indexOf(t.group));
    expect(order.every((g, i) => g >= 0 && (i === 0 || g >= order[i - 1]))).toBe(true);
    expect(new Set(TEXT_TOOLS.map((t) => t.group))).toEqual(new Set(TOOL_GROUPS));
  });
  it("always gives the line and column of broken JSON, and explains empty text", () => {
    expect(() => tool("jsonFormat").run('{\n  "a": 1\n  "b": 2\n}')).toThrow(/line 3, column 3/);
    expect(() => tool("jsonMinify").run("[1, 2")).toThrow(/line 1, column 6/);
    expect(() => tool("jsonFormat").run("  \n")).toThrow(/not valid JSON: there is no text/);
  });
});
