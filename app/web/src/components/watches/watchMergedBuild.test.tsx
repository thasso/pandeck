// @vitest-environment jsdom
/**
 * Watch the resulting build (`docs/watches.md`): the button a confirmed
 * managed GitHub merge card offers in its own session's chat, and the create
 * form it opens, through the server's acknowledgement. Every value is fake;
 * opening, editing or cancelling sends nothing.
 *   cd app/web && pnpm exec vitest run src/components/watches/watchMergedBuild.test.tsx
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ApprovalCard as ApprovalCardData,
  ManagedPullRequestMergeApprovalBody,
} from "@assistant/shared";
import type { UIState } from "../../hooks/useAssistant.ts";
import { failed, loading, ready } from "../../lib/loadState.ts";
import {
  localDateTimeValue,
  type WatchMergedBuildSeed,
  type WatchRepliesOffer,
} from "../../lib/watches.ts";
import { ApprovalCard } from "../ApprovalCard.tsx";
import { DialogProvider } from "../common/dialogs.tsx";
import { WatchReplyDialog } from "./WatchCreateDialog.tsx";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const HEAD = "AB12".repeat(10);
let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function buttons(name: string) {
  return Array.from(document.querySelectorAll("button")).filter(
    (item) =>
      item.getAttribute("aria-label") === name ||
      item.textContent?.trim() === name,
  );
}

const body: ManagedPullRequestMergeApprovalBody = {
  kind: "managedPullRequestMerge",
  provider: "github",
  repo: "acme/web",
  worktreeId: "wt-1",
  number: 7,
  url: "https://github.com/acme/web/pull/7",
  title: "Fix the build",
  headBranch: "fix-build",
  baseBranch: "main",
  defaultBranch: "main",
  headSha: HEAD,
  method: "squash",
  supportedMethods: ["squash"],
  deleteRemoteBranch: true,
  checks: { state: "success", total: 2, finished: true },
  mergeable: true,
  draft: false,
  resultMerged: true,
  resultBranchDeleted: true,
};

/** A patch whose `undefined` values remove the key. */
type Patch<T> = { [K in keyof T]?: T[K] | undefined };

function patched<T extends object>(base: T, patch: Patch<T>): T {
  const out: Record<string, unknown> = { ...base, ...patch };
  for (const [key, value] of Object.entries(patch))
    if (value === undefined) delete out[key];
  return out as T;
}

const card = (
  patch: Patch<ApprovalCardData> = {},
  bodyPatch: Patch<ManagedPullRequestMergeApprovalBody> = {},
): ApprovalCardData => ({
  ...patched<Omit<ApprovalCardData, "body">>(
    {
      renderKind: "approval",
      id: "appr_merge",
      sessionId: "session-1",
      kind: "managedPullRequestMerge",
      status: "executed",
      decision: "approved",
      title: "Merge #7 into main",
      createdAt: 0,
      resultSummary: "Merged #7.",
      resultUrl: "https://github.com/acme/web/pull/7",
    },
    patch,
  ),
  body: patched(body, bodyPatch),
});

const seed: WatchMergedBuildSeed = {
  kind: "githubMergedBuild",
  sessionId: "session-1",
  approvalId: "appr_merge",
  repo: "acme/web",
  number: 7,
};

describe("a merge card's Watch the resulting build", () => {
  const open = vi.fn();
  const openMergedBuild = vi.fn<(seed: WatchMergedBuildSeed) => void>();
  const offer: WatchRepliesOffer = {
    sessionId: "session-1",
    open,
    openMergedBuild,
  };
  const LABEL = "Watch the resulting build of acme/web#7";
  function show(data: ApprovalCardData, replies?: WatchRepliesOffer) {
    act(() =>
      root.render(
        <ApprovalCard
          approval={data}
          {...(replies ? { watchReplies: replies } : {})}
        />,
      ),
    );
  }

  beforeEach(() => {
    open.mockClear();
    openMergedBuild.mockClear();
  });

  it.each<[string, ApprovalCardData]>([
    ["a confirmed merge", card()],
    ["an auto-approved one", card({ autoApproved: true })],
    [
      "one whose follow-ups warned",
      card(
        { error: "The outcome could not reach the agent." },
        {
          resultFollowUpWarnings: ["The worktree couldn't be removed."],
          resultWorktreeRemoved: false,
        },
      ),
    ],
  ])("offers it beside %s, and opening sends nothing", (_name, data) => {
    show(data, offer);
    const [action] = buttons(LABEL);
    expect(action).toBeDefined();
    // Outside the result link: a click opens the form, never the link.
    expect(action!.closest("a")).toBeNull();
    act(() => action!.click());
    expect(openMergedBuild).toHaveBeenCalledTimes(1);
    expect(openMergedBuild).toHaveBeenCalledWith(seed);
    expect(open).not.toHaveBeenCalled();
  });

  it.each<[string, ApprovalCardData, WatchRepliesOffer | undefined]>([
    ["where no chat can create Watches", card(), undefined],
    ["on another session's card", card({ sessionId: "session-2" }), offer],
    [
      "on a pending card",
      card({ status: "pending", decision: undefined }),
      offer,
    ],
    [
      "on a merge only requested, never confirmed",
      card({}, { resultMerged: undefined }),
      offer,
    ],
    ["on a failed merge", card({ status: "failed" }), offer],
    [
      "on a rejected card",
      card({ status: "rejected", decision: "rejected" }),
      offer,
    ],
    ["on a superseded card", card({ status: "superseded" }), offer],
    ["on a Forgejo merge", card({}, { provider: "forgejo" }), offer],
    ["with a short head", card({}, { headSha: "ab12ab12" }), offer],
    ["with a placeholder head", card({}, { headSha: "0".repeat(40) }), offer],
    ["with a malformed repository", card({}, { repo: "acme" }), offer],
    [
      "with a base that isn't the default branch",
      card({}, { baseBranch: "release" }),
      offer,
    ],
  ])("offers nothing %s", (_name, data, replies) => {
    show(data, replies);
    expect(buttons("Watch the resulting build")).toEqual([]);
  });
});

describe("the merged-build form", () => {
  let nextRequest = 0;
  const changeWatch = vi.fn(() => `request-${++nextRequest}`);
  const claimWatchControls = vi.fn();
  const onClose = vi.fn();

  function show(mutations: UIState["watchMutations"] = {}, connected = true) {
    act(() =>
      root.render(
        <DialogProvider>
          <WatchReplyDialog
            seed={seed}
            connected={connected}
            mutations={mutations}
            actions={{ changeWatch, claimWatchControls }}
            onClose={onClose}
          />
        </DialogProvider>,
      ),
    );
  }
  const form = () => document.querySelector("form")!;
  const submit = () =>
    act(() => {
      form().dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true }),
      );
    });
  const field = (name: string) =>
    form().elements.namedItem(name) as
      HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | null;
  const OPENED = new Date(2026, 11, 18, 9, 30).getTime();

  beforeEach(() => {
    vi.clearAllMocks();
    nextRequest = 0;
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(OPENED);
  });

  it("shows the fixed pull request, no commit, and the editable defaults", () => {
    show();
    const dialog = document.querySelector("[role=dialog]")!;
    expect(dialog.textContent).toContain("Watch the resulting build");
    expect(dialog.textContent).toContain("acme/web#7");
    expect(dialog.textContent).toContain(
      "Start Watch asks GitHub which commit that is. A failure already showing counts.",
    );
    expect(dialog.textContent).toContain(
      "A passing build doesn’t end this Watch",
    );
    // The target is the card's: nothing to choose and no commit shown.
    for (const name of ["repo", "number", "sha", "source", "start", "event"])
      expect(field(name)).toBeNull();
    expect(dialog.textContent).not.toMatch(/[0-9a-f]{40}/i);
    expect(field("name")!.value).toBe("Build after #7");
    expect(field("prompt")!.value).toBe(
      "Investigate the failed build and report back here.",
    );
    expect(field("frequency")!.value).toBe("once");
    expect(field("expiry")!.value).toBe(
      localDateTimeValue(OPENED + 24 * 60 * 60_000),
    );
    expect(changeWatch).not.toHaveBeenCalled();
  });

  it("sends exactly the card's locator and the user's settings, shows a refusal in place, and closes on its own success", () => {
    show();
    field("name")!.value = "Main build";
    field("prompt")!.value = "Find the cause.";
    field("frequency")!.value = "continuous";
    field("expiry")!.value = "2026-12-20T08:15";
    submit();
    expect(changeWatch).toHaveBeenCalledTimes(1);
    expect(changeWatch).toHaveBeenLastCalledWith({
      kind: "create",
      sessionId: "session-1",
      source: "githubMergedBuild",
      approvalId: "appr_merge",
      repo: "acme/web",
      number: 7,
      name: "Main build",
      prompt: "Find the cause.",
      frequency: "continuous",
      expiresAtMs: new Date("2026-12-20T08:15").getTime(),
    });
    show({ "create:session-1": { requestId: "request-1", load: loading() } });
    expect(field("prompt")!.matches(":disabled")).toBe(true);
    // A second submit while pending sends nothing.
    submit();
    expect(changeWatch).toHaveBeenCalledTimes(1);
    expect(claimWatchControls).toHaveBeenLastCalledWith("reply:session-1", [
      "create:session-1",
    ]);
    show({
      "create:session-1": {
        requestId: "request-1",
        load: failed("GitHub didn't name the commit this merge landed."),
      },
    });
    expect(document.querySelector("[role=dialog]")!.textContent).toContain(
      "GitHub didn't name the commit this merge landed.",
    );
    expect(onClose).not.toHaveBeenCalled();
    expect(field("prompt")!.value).toBe("Find the cause.");
    // A re-render never sends again on its own.
    show({
      "create:session-1": {
        requestId: "request-1",
        load: failed("GitHub didn't name the commit this merge landed."),
      },
    });
    expect(changeWatch).toHaveBeenCalledTimes(1);
    // Another surface's create for the session is not this form's answer.
    show({ "create:session-1": { requestId: "elsewhere", load: ready(true) } });
    expect(onClose).not.toHaveBeenCalled();
    submit();
    expect(changeWatch).toHaveBeenCalledTimes(2);
    show({ "create:session-1": { requestId: "request-2", load: ready(true) } });
    expect(onClose).toHaveBeenCalled();
  });

  it("omits a cleared expiry", () => {
    show();
    field("expiry")!.value = "";
    submit();
    expect(changeWatch).toHaveBeenCalledTimes(1);
    expect(changeWatch.mock.calls[0]).not.toHaveProperty("0.expiresAtMs");
  });

  it("can't start a Watch while disconnected, and Cancel sends nothing", () => {
    show({}, false);
    submit();
    expect(changeWatch).not.toHaveBeenCalled();
    const [cancel] = buttons("Cancel");
    act(() => cancel!.click());
    expect(onClose).toHaveBeenCalled();
    expect(changeWatch).not.toHaveBeenCalled();
  });
});
