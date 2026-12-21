// @vitest-environment jsdom
import { act, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { Prefs } from "../../hooks/usePrefs.ts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DiffCommentBarProvider, type CommentActions } from "./comments.tsx";
import { DiffSurface } from "./DiffSurface.tsx";
import { FileSurface } from "./FileSurface.tsx";

/**
 * What a re-render of the review page is allowed to cost the diff under it.
 *
 * Pierre's render effect has no dependency array: it runs on every render of its
 * React wrapper and compares the `options`, file and annotation objects it was
 * handed BY IDENTITY, rebuilding the code DOM and re-running highlighting when
 * any of them is new.
 *
 * Our callers all build those objects inline, under pages that re-render on
 * every socket broadcast, so the counts below are the contract: a parent render
 * that changed nothing hands pierre the SAME objects. They are counts, never
 * durations — a regression here means work came back.
 */

const pierreProps: Record<string, unknown>[] = [];

function recordPierreProps(props: Record<string, unknown>) {
  pierreProps.push(props);
  return null;
}

vi.mock("@pierre/diffs/react", () => ({
  File: recordPierreProps,
  FileDiff: () => null,
  MultiFileDiff: recordPierreProps,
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

beforeEach(() => {
  pierreProps.length = 0;
  container = document.createElement("div");
  document.body.append(container);
  reactRoot = createRoot(container);
});

afterEach(async () => {
  await act(async () => reactRoot.unmount());
  container.remove();
});

const PREFS = { diffStyle: "unified", theme: "dark" } as Prefs;
const ACTIONS: CommentActions = {
  onAddComment: () => {},
  onResolveComment: () => {},
  onDeleteComment: () => {},
};
const NO_COMMENTS: never[] = [];

/**
 * The host as the app really writes it: every object the surface receives is
 * built inline in the host's render, and the host re-renders for reasons of its
 * own (a broadcast).
 */
function Host({
  kind,
  onBump,
}: {
  kind: "diff" | "file";
  onBump: (bump: () => void) => void;
}) {
  const [tick, setTick] = useState(0);
  onBump(() => setTick((value) => value + 1));
  return (
    <DiffCommentBarProvider pendingCount={0} onSubmitReview={() => {}}>
      <div data-tick={tick}>
        {kind === "diff" ? (
          <DiffSurface
            prefs={PREFS}
            patch="diff"
            oldFile={{ name: "a.ts", contents: "one\ntwo\n" }}
            newFile={{ name: "a.ts", contents: "one\ntwo\nthree\n" }}
            cacheKey="k1"
            comments={{ comments: NO_COMMENTS, path: "a.ts", actions: ACTIONS }}
          />
        ) : (
          <FileSurface
            prefs={PREFS}
            name="a.ts"
            contents="one\ntwo\nthree\n"
            cacheKey="k1"
            comments={{ comments: NO_COMMENTS, path: "a.ts", actions: ACTIONS }}
          />
        )}
      </div>
    </DiffCommentBarProvider>
  );
}

it.each(["diff", "file"] as const)(
  "keeps %s identities across a parent re-render",
  async (kind) => {
    let bump = () => {};
    await act(async () =>
      reactRoot.render(<Host kind={kind} onBump={(next) => (bump = next)} />),
    );
    const afterMount = pierreProps.length;

    await act(async () => bump());
    await act(async () => bump());

    // The wrapper re-renders with the host (nothing memoizes it), but everything
    // pierre compares must be the object it already holds.
    expect(pierreProps).toHaveLength(afterMount + 2);
    const propNames = [
      "options",
      "lineAnnotations",
      ...(kind === "diff" ? ["oldFile", "newFile"] : ["file"]),
    ];
    for (const name of propNames) {
      expect(pierreProps[0]?.[name]).toBeDefined();
      expect(new Set(pierreProps.map((props) => props[name])).size).toBe(1);
    }
  },
);
