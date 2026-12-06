import { describe, it, expect } from "vitest";
import { toggleMarkdownTask, toggleTodoTxt, todoTokens, isTodoTxtName } from "./tasks";

describe("Markdown tasks", () => {
  it("flips a task box", () => {
    expect(toggleMarkdownTask("- [ ] Buy milk")).toBe("- [x] Buy milk");
    expect(toggleMarkdownTask("- [x] Buy milk")).toBe("- [ ] Buy milk");
    expect(toggleMarkdownTask("  * [X] nested")).toBe("  * [ ] nested");
    expect(toggleMarkdownTask("1. [ ] first")).toBe("1. [x] first");
    expect(toggleMarkdownTask("> - [ ] quoted")).toBe("> - [x] quoted");
    expect(toggleMarkdownTask("- [ ] ")).toBe("- [x] ");
  });
  it("turns list items and plain lines into tasks", () => {
    expect(toggleMarkdownTask("- item")).toBe("- [ ] item");
    expect(toggleMarkdownTask("Call Sam")).toBe("- [ ] Call Sam");
    expect(toggleMarkdownTask("   indented")).toBe("   - [ ] indented");
    expect(toggleMarkdownTask("")).toBe("- [ ] ");
  });
});

describe("todo.txt", () => {
  it("recognises todo.txt names", () => {
    expect(isTodoTxtName("todo.txt")).toBe(true);
    expect(isTodoTxtName("C:\\Users\\me\\Done.txt")).toBe(true);
    expect(isTodoTxtName("work.todo.txt")).toBe(true);
    expect(isTodoTxtName("mytodo.txt")).toBe(false);
    expect(isTodoTxtName("todo.md")).toBe(false);
  });

  it("marks a line done and back, keeping the priority", () => {
    const line = "(A) 2026-12-01 Call Mom +Family @phone due:2026-12-08";
    const done = toggleTodoTxt(line, "2026-12-06");
    expect(done).toBe("x 2026-12-06 2026-12-01 Call Mom +Family @phone due:2026-12-08 pri:A");
    expect(toggleTodoTxt(done)).toBe(line);
    expect(toggleTodoTxt("Water plants", "2026-12-06")).toBe("x 2026-12-06 Water plants");
    expect(toggleTodoTxt("x Water plants")).toBe("Water plants");
    expect(toggleTodoTxt("   ")).toBe("   ");
  });

  it("finds the parts to colour", () => {
    const line = "(B) 2026-12-01 Pay rent +Home @online due:2026-12-31 t:2026-12-20 https://bank.example";
    const types = todoTokens(line).map((t) => `${t.type}:${line.slice(t.from, t.to)}`);
    expect(types).toEqual(["priority:(B)", "date:2026-12-01", "project:+Home", "context:@online", "due:due:2026-12-31", "tag:t:2026-12-20"]);
    expect(todoTokens("x 2026-12-06 done thing +P")).toEqual([{ from: 0, to: 26, type: "done" }]);
    expect(todoTokens("")).toEqual([]);
  });
});
