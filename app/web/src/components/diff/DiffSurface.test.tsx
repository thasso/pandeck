// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { Prefs } from "../../hooks/usePrefs.ts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DiffCommentBarProvider } from "./comments.tsx";
import { DiffSurface } from "./DiffSurface.tsx";
import { FileSurface } from "./FileSurface.tsx";
import { PageHeader } from "../PageHeader.tsx";
import { CommentActuationProvider } from "../review/CommentActuation.tsx";

const recordPierreProps =
  vi.fn<(options: Record<string, unknown>, selectedLines: unknown) => void>();

type Annotation = { lineNumber: number; side?: string };

// Stand in for Pierre's host and light-DOM annotation slots. Tests supply
// shadow rows and composed ranges because jsdom can't select inside the host.
function PierreSurface({
  className,
  options,
  lineAnnotations,
  renderAnnotation,
  selectedLines,
}: {
  className: string;
  options: Record<string, unknown>;
  lineAnnotations: Annotation[];
  renderAnnotation: (annotation: Annotation) => ReactNode;
  selectedLines: unknown;
}) {
  recordPierreProps(options, selectedLines);
  return (
    <div className={className}>
      {lineAnnotations.map((annotation, index) => (
        <div
          key={index}
          data-annotation-line={annotation.lineNumber}
          data-side={annotation.side}
        >
          {renderAnnotation(annotation)}
        </div>
      ))}
    </div>
  );
}

vi.mock("@pierre/diffs/react", () => ({
  File: PierreSurface,
  FileDiff: PierreSurface,
  MultiFileDiff: PierreSurface,
}));

vi.mock("./DiffWorkerProvider.tsx", () => ({
  DiffWorkerProvider: ({ children }: { children: ReactNode }) => children,
  useDiffWorkerCompletionVersion: () => 0,
  useDiffWorkerReady: () => true,
}));

vi.mock("./useDiffScrollRestoration.ts", () => ({
  useDiffScrollRestoration: () => undefined,
}));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let reactRoot: Root;
const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;

beforeEach(() => {
  vi.useFakeTimers();
  recordPierreProps.mockClear();
  container = document.createElement("div");
  document.body.append(container);
  reactRoot = createRoot(container);
});

afterEach(async () => {
  await act(async () => reactRoot.unmount());
  container.remove();
  HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("starts comments from a text selection, never from Pierre's gutter", async () => {
  const prefs = { diffStyle: "unified", theme: "dark" } as Prefs;
  await act(async () =>
    reactRoot.render(
      <CommentActuationProvider>
        <DiffCommentBarProvider pendingCount={0} onSubmitReview={vi.fn()}>
          <DiffSurface
            prefs={prefs}
            oldFile={{ name: "file.ts", contents: "old\n" }}
            newFile={{ name: "file.ts", contents: "new\n" }}
            comments={{
              path: "file.ts",
              comments: [],
              actions: {
                onAddComment: vi.fn(),
                onResolveComment: vi.fn(),
                onDeleteComment: vi.fn(),
              },
            }}
          />
        </DiffCommentBarProvider>
      </CommentActuationProvider>,
    ),
  );

  const options = recordPierreProps.mock.lastCall?.[0];
  expect(options).toBeDefined();
  for (const key of [
    "enableGutterUtility",
    "enableLineSelection",
    "onGutterUtilityClick",
    "onLineSelectionChange",
  ])
    expect(options).not.toHaveProperty(key);
});

const CONTENTS = "zero\nalpha beta\ngamma delta\n";
const PREFS = { diffStyle: "unified", theme: "dark" } as Prefs;
const LINE_ANCHOR = { start: 1, end: 2 };

function shadowRows(host: HTMLElement) {
  const shadow = host.attachShadow({ mode: "open" });
  return CONTENTS.trimEnd()
    .split("\n")
    .map((text, index) => {
      const line = document.createElement("div");
      line.dataset.line = String(index + 1);
      line.textContent = text;
      shadow.append(line);
      return line.firstChild!;
    });
}

async function select(from: Node, start: number, to: Node, end: number) {
  const range = document.createRange();
  range.setStart(from, start);
  range.setEnd(to, end);
  const removeAllRanges = vi.fn();
  vi.spyOn(window, "getSelection").mockReturnValue({
    rangeCount: 1,
    getComposedRanges: () => [range],
    removeAllRanges,
  } as unknown as Selection);
  await act(async () => {
    document.dispatchEvent(new Event("selectionchange"));
    vi.advanceTimersByTime(150);
  });
  return removeAllRanges;
}

function button(label: string) {
  return container.querySelector<HTMLButtonElement>(
    `button[aria-label="${label}"]`,
  )!;
}

function textarea() {
  return container.querySelector<HTMLTextAreaElement>("textarea");
}

async function tapOutside() {
  await act(async () =>
    document.body.dispatchEvent(
      new MouseEvent("pointerdown", { bubbles: true }),
    ),
  );
}

function renderReview(surfaces: ReactNode) {
  return act(async () =>
    reactRoot.render(
      <CommentActuationProvider>
        <DiffCommentBarProvider pendingCount={2} onSubmitReview={vi.fn()}>
          <PageHeader title="Review" />
          {surfaces}
        </DiffCommentBarProvider>
      </CommentActuationProvider>,
    ),
  );
}

it.each([
  { kind: "current file", path: "src/file.ts", refOid: undefined },
  { kind: "committed diff", path: "src/change.ts", refOid: "a1b2c3" },
])("composes a selected comment in a $kind", async ({ path, refOid }) => {
  const actions = {
    onAddComment: vi.fn(),
    onResolveComment: vi.fn(),
    onDeleteComment: vi.fn(),
  };
  const props = {
    prefs: PREFS,
    lineAnchor: LINE_ANCHOR,
    comments: { path, comments: [], actions, ...(refOid ? { refOid } : {}) },
  };
  // jsdom has no layout or scrollIntoView for the linked line marker.
  const scrollIntoView = vi.fn();
  HTMLElement.prototype.scrollIntoView = scrollIntoView;
  await renderReview(
    refOid ? (
      <DiffSurface
        {...props}
        oldFile={{ name: path, contents: "zero\ngamma delta\n" }}
        newFile={{ name: path, contents: CONTENTS }}
      />
    ) : (
      <FileSurface {...props} name={path} contents={CONTENTS} />
    ),
  );
  const host = container.querySelector<HTMLElement>(".app-diff-host")!;
  const [first, second, third] = shadowRows(host);
  expect(recordPierreProps.mock.lastCall?.[1]).toEqual({
    ...LINE_ANCHOR,
    ...(refOid ? { side: "additions" } : {}),
  });
  expect(scrollIntoView).toHaveBeenCalledWith({ block: "center" });
  expect(button("Select text to comment").disabled).toBe(true);

  await select(first!, 0, first!, 4);
  await act(async () => button("Add comment").click());
  expect(textarea()).not.toBeNull();
  await tapOutside();
  expect(textarea()).toBeNull();
  expect(actions.onAddComment).not.toHaveBeenCalled();

  const removeAllRanges = await select(second!, 6, third!, 5);
  await act(async () => button("Add comment").click());
  expect(removeAllRanges).toHaveBeenCalledOnce();
  expect(recordPierreProps.mock.lastCall?.[1]).toBeNull();
  const field = textarea()!;
  expect(
    field
      .closest("[data-annotation-line]")
      ?.getAttribute("data-annotation-line"),
  ).toBe("3");
  expect(
    field.closest("[data-annotation-line]")?.getAttribute("data-side"),
  ).toBe(refOid ? "additions" : null);
  await act(async () => vi.advanceTimersByTime(32));
  expect(document.activeElement).toBe(field);
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value",
    )!.set!.call(field, "Keep this draft");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await tapOutside();
  expect(textarea()?.value).toBe("Keep this draft");
  expect(button("Submit review (2 pending)").disabled).toBe(false);
  await select(first!, 0, first!, 4);
  expect(button("Select text to comment").disabled).toBe(true);

  await act(async () => button("Comment on this line").click());
  expect(actions.onAddComment).toHaveBeenCalledExactlyOnceWith({
    body: "Keep this draft",
    path,
    line: 3,
    ...(refOid ? { ref: refOid } : {}),
    selectors: {
      quote: {
        exact: "beta\ngamma",
        prefix: "zero\nalpha ",
        suffix: " delta\n",
      },
      position: { start: 11, end: 21 },
      block: { id: "3", occurrence: 1 },
    },
  });
  expect(textarea()).toBeNull();

  await select(first!, 0, first!, 4);
  await act(async () => button("Add comment").click());
  expect(textarea()?.value).toBe("");
  await act(async () => button("Cancel comment").click());
  expect(textarea()).toBeNull();
  expect(actions.onAddComment).toHaveBeenCalledOnce();
});

it("keeps the active selection when another surface unmounts", async () => {
  const actions = {
    onAddComment: vi.fn(),
    onResolveComment: vi.fn(),
    onDeleteComment: vi.fn(),
  };
  const left = (
    <FileSurface
      key="left"
      prefs={PREFS}
      name="left.ts"
      contents={CONTENTS}
      comments={{ path: "left.ts", comments: [], actions }}
    />
  );
  const right = (
    <DiffSurface
      key="right"
      prefs={PREFS}
      oldFile={{ name: "right.ts", contents: "zero\n" }}
      newFile={{ name: "right.ts", contents: CONTENTS }}
      comments={{ path: "right.ts", comments: [], actions }}
    />
  );
  await renderReview([left, right]);
  const [leftHost, rightHost] =
    container.querySelectorAll<HTMLElement>(".app-diff-host");
  const [first] = shadowRows(leftHost!);
  shadowRows(rightHost!);
  await select(first!, 0, first!, 4);
  // The other view rejects this range, then its selection listener cleans up.
  // Neither can clear the owning view's target.
  await renderReview([left]);
  await act(async () => button("Add comment").click());
  expect(leftHost!.contains(textarea())).toBe(true);
});
