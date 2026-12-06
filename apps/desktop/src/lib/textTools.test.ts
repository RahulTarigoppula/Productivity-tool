import { describe, it, expect } from "vitest";
import { TEXT_TOOLS } from "./textTools";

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
    expect(run("jsonMinify", '{\n  "a": 1\n}\n')).toBe('{"a":1}');
    expect(() => run("jsonFormat", '{"a": 1,}')).toThrow(/not valid JSON/);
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
