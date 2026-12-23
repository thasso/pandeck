import { describe, expect, it } from "vitest";
import {
  diffMarkdownLines,
  diffMarkdownWords,
} from "./knowledgeMarkdownDiff.ts";

describe("diffMarkdownLines", () => {
  it("marks added and removed lines while keeping shared context equal", () => {
    const runs = diffMarkdownLines("a\nb\nc", "a\nB\nc");
    expect(runs).toEqual([
      { type: "equal", lines: ["a"] },
      { type: "del", lines: ["b"] },
      { type: "add", lines: ["B"] },
      { type: "equal", lines: ["c"] },
    ]);
  });

  it("treats a pure addition as one add run", () => {
    const runs = diffMarkdownLines("a\nb", "a\nx\ny\nb");
    expect(runs).toEqual([
      { type: "equal", lines: ["a"] },
      { type: "add", lines: ["x", "y"] },
      { type: "equal", lines: ["b"] },
    ]);
  });

  it("handles creation from empty text", () => {
    expect(diffMarkdownLines("", "hello\nworld")).toEqual([
      { type: "add", lines: ["hello", "world"] },
    ]);
  });

  it("handles deletion to empty text", () => {
    expect(diffMarkdownLines("hello\nworld", "")).toEqual([
      { type: "del", lines: ["hello", "world"] },
    ]);
  });

  it("returns only equal runs when nothing changed", () => {
    expect(diffMarkdownLines("same\ntext", "same\ntext")).toEqual([
      { type: "equal", lines: ["same", "text"] },
    ]);
  });

  it("normalizes CRLF line endings", () => {
    const runs = diffMarkdownLines("a\r\nb", "a\r\nc");
    expect(runs).toEqual([
      { type: "equal", lines: ["a"] },
      { type: "del", lines: ["b"] },
      { type: "add", lines: ["c"] },
    ]);
  });

  it("hides whitespace-only line changes when ignoreWhitespace is set", () => {
    const oldText = "keep\n  indented";
    const newText = "keep\nindented";
    expect(
      diffMarkdownLines(oldText, newText, { ignoreWhitespace: true }),
    ).toEqual([{ type: "equal", lines: ["keep", "  indented"] }]);
    // Without the option, the reindented line is a real change.
    expect(
      diffMarkdownLines(oldText, newText, { ignoreWhitespace: false }),
    ).toEqual([
      { type: "equal", lines: ["keep"] },
      { type: "del", lines: ["  indented"] },
      { type: "add", lines: ["indented"] },
    ]);
  });
});

describe("diffMarkdownWords", () => {
  it("produces inline word-level segments preserving spacing", () => {
    const segments = diffMarkdownWords("the quick fox", "the slow fox");
    expect(segments).toEqual([
      { type: "equal", text: "the " },
      { type: "del", text: "quick" },
      { type: "add", text: "slow" },
      { type: "equal", text: " fox" },
    ]);
  });

  it("treats whitespace-only differences as equal when ignoreWhitespace is set", () => {
    const segments = diffMarkdownWords("a  b", "a b", {
      ignoreWhitespace: true,
    });
    expect(segments.every((segment) => segment.type === "equal")).toBe(true);
  });
});
