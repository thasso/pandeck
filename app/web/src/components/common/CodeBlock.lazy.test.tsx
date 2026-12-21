// @vitest-environment jsdom
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { mount } from "../../test/mount.tsx";
import { CodeBlock } from "./CodeBlock.tsx";

const chunk = vi.hoisted(() => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => (release = resolve));
  let imported!: () => void;
  const ready = new Promise<void>((resolve) => (imported = resolve));
  return { pending, release, ready, imported, requested: vi.fn() };
});
vi.mock("./highlighter.ts", async (load) => {
  chunk.requested();
  await chunk.pending;
  return load().finally(chunk.imported);
});

afterEach(() => vi.unstubAllGlobals());

it("keeps the numbered, wrapped preview and controls usable before Shiki loads", async () => {
  const idleTasks: Array<() => void> = [];
  vi.stubGlobal("requestIdleCallback", (task: () => void) =>
    idleTasks.push(task),
  );
  vi.stubGlobal("cancelIdleCallback", () => {});

  const code = '{"a":1}\n\n{"b":2}\n{"c":3}\n';
  const view = mount();
  const render = (filename: string) =>
    view.render(
      <CodeBlock
        code={code}
        filename={filename}
        startLine={48}
        showLineNumbers
        wrap
        copyable
        collapsedLines={2}
      />,
    );
  render("file.txt");
  await vi.dynamicImportSettled();
  expect(chunk.requested).not.toHaveBeenCalled();

  render("file.json");
  const preview = view.container.querySelector("pre")!;
  const gutter = view.container.querySelector<HTMLElement>(
    ".cb-numbered.cb-wrap",
  )!;
  expect(preview.textContent).toBe('{"a":1}\n');
  expect(preview.querySelectorAll(".line")).toHaveLength(2);
  expect(gutter.dataset.codeFirstLine).toBe("48");
  expect(gutter.style.getPropertyValue("--cb-line-start")).toBe("47");
  const copy = view.container.querySelector('button[aria-label="Copy code"]');
  expect(copy).not.toBeNull();
  const show = [...view.container.querySelectorAll("button")].find(
    (button) => button.textContent === "Show 3 more",
  )!;
  act(() => show.click());
  expect(preview.textContent).toBe(code);
  expect(preview.querySelectorAll(".line")).toHaveLength(5);
  expect(preview.querySelector(".line span")).toBeNull();
  await vi.waitFor(() => expect(chunk.requested).toHaveBeenCalledOnce());

  await act(async () => {
    chunk.release();
    await chunk.ready;
    await vi.dynamicImportSettled();
  });
  expect(idleTasks).toHaveLength(1);
  expect(preview.querySelector(".line span")).toBeNull();
  act(() => idleTasks[0]!());
  expect(view.container.querySelector("pre")).toBe(preview);
  expect(view.container.querySelector(".cb-numbered.cb-wrap")).toBe(gutter);
  expect(view.container.querySelector('button[aria-label="Copy code"]')).toBe(
    copy,
  );
  expect(preview.querySelector(".line span")).not.toBeNull();
  expect(preview.querySelectorAll(".line")).toHaveLength(5);
  expect(preview.textContent).toBe(code);
}, 15_000);
