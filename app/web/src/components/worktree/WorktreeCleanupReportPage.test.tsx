// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type {
  CleanupAssessmentResponse,
  PullRequestInventoryItem,
} from "@assistant/shared";
import {
  cleanUnverifiedFixture,
  cleanupReportFixture as sample,
} from "../../../component-preview/fixtures/worktreeCleanupReport.ts";
import {
  pullRequestPath,
  useSessionRouting,
  worktreeCleanupPath,
} from "../../hooks/useSessionRouting.ts";
import { WorktreeCleanupReportScreen } from "./WorktreeCleanupReportPage.tsx";
import { PullRequestInventoryStatus } from "../pullRequest/PullRequestInventoryStatus.tsx";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let host: HTMLDivElement;
const requests: Array<{
  url: string;
  init?: RequestInit;
  finish: (body: unknown, status?: number) => void;
}> = [];
const noop = () => {};
const firstId = sample.worktreeId;
const otherId = "other-worktree";

beforeEach(() => {
  requests.length = 0;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  vi.stubGlobal(
    "fetch",
    (url: string, init?: RequestInit) =>
      new Promise<Response>((resolve) => {
        requests.push({
          url,
          ...(init ? { init } : {}),
          finish: (body, status = 200) =>
            resolve(new Response(JSON.stringify(body), { status })),
        });
      }),
  );
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const evidenceId = "8e1c2a8b-65c7-4616-bccc-00e4a77d0f42";
const report = () => ({ ...sample, checkedAt: Date.now(), evidenceId });
const show = (
  worktreeId = firstId,
  extra: Partial<Parameters<typeof WorktreeCleanupReportScreen>[0]> = {},
) =>
  act(async () =>
    root.render(
      <WorktreeCleanupReportScreen
        worktreeId={worktreeId}
        registryMarker="loading"
        sessions={[]}
        sessionsFresh
        navigate={noop}
        advisory="Blocked"
        {...extra}
      />,
    ),
  );
async function answer(index: number, body: unknown, status = 200) {
  await act(async () => requests[index]!.finish(body, status));
}
function button(text: string, element: ParentNode = host) {
  const found = [...element.querySelectorAll("button")].find(
    (item) => item.textContent?.trim() === text,
  );
  if (!found) throw new Error(`Missing button ${text}`);
  return found;
}

const assessment: CleanupAssessmentResponse = {
  worktreeId: firstId,
  evidenceId,
  recommendation: "keep",
  completion: {
    state: "unknown",
    reasons: ["The related session has no recorded outcome here."],
  },
  reasons: ["The report found checkout-only files and local notes."],
  nextStep: "Back up the edited files before you remove the folder.",
  missingEvidence: ["One configured remote was unreachable."],
};

async function runAssessment() {
  await act(async () => button("Ask AI to assess").click());
  expect(host.querySelector<HTMLTextAreaElement>("textarea")?.value).toContain(
    "Does the work look finished?",
  );
  await act(async () => button("Run assessment").click());
}

it("runs only on confirmation, sends the edited question and evidence identity, and leaves removal independent", async () => {
  await show();
  await answer(0, report());
  expect(requests).toHaveLength(1);
  await act(async () => button("Ask AI to assess").click());
  expect(requests).toHaveLength(1);
  const question = host.querySelector<HTMLTextAreaElement>("textarea")!;
  expect(question.value).toContain("should I keep its local branch?");
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value",
    )!.set!.call(question, "Did the retry work finish?");
    question.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    button("Run assessment").click();
    button("Run assessment").click();
  });
  expect(requests).toHaveLength(2);
  expect(requests[1]!.url).toContain(
    `/api/worktrees/${firstId}/cleanup-assessment`,
  );
  expect(requests[1]!.init?.method).toBe("POST");
  expect(JSON.parse(String(requests[1]!.init?.body))).toEqual({
    evidenceId,
    question: "Did the retry work finish?",
  });
  expect(host.textContent).toContain("Assessing this report");
  expect(button("Remove worktree…").disabled).toBe(false);
  await answer(1, {
    ...assessment,
    completion: {
      state: "unknown",
      reasons: ["<img src=https://bad.invalid/pixel>"],
    },
  });
  expect(host.textContent).toContain("AI assessment: Keep the checkout");
  expect(host.textContent).toContain("One configured remote was unreachable.");
  expect(host.textContent).toContain("Completion is unclear");
  expect(host.textContent).toContain("Did the retry work finish?");
  expect(host.textContent).toContain("<img src=https://bad.invalid/pixel>");
  expect(host.querySelector('img[src*="bad.invalid"]')).toBeNull();
  expect(host.querySelector('a[href*="bad.invalid"]')).toBeNull();
  expect(button("Remove worktree…").disabled).toBe(false);
  expect(requests).toHaveLength(2);
});

it("opens Edit outside the submit form, keeps the question and focuses it before another explicit run", async () => {
  await show();
  await answer(0, report());
  await runAssessment();
  await answer(1, assessment);
  const edit = button("Edit question");
  expect(edit.form).toBeNull();
  await act(async () => edit.click());
  const question = host.querySelector<HTMLTextAreaElement>("textarea")!;
  expect(document.activeElement).toBe(question);
  expect(question.value).toContain("Does the work look finished?");
  expect(requests).toHaveLength(2);
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value",
    )!.set!.call(question, "Was the retry released?");
    question.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(requests).toHaveLength(2);
  await act(async () => button("Run assessment").click());
  expect(requests).toHaveLength(3);
  expect(JSON.parse(String(requests[2]?.init?.body))).toEqual({
    evidenceId,
    question: "Was the retry released?",
  });
});

it.each([
  "recheck failure",
  "new head",
  "navigation",
  "registry removal",
] as const)(
  "keeps a received answer on expiry but discards it on %s",
  async (event) => {
    vi.useFakeTimers();
    await show();
    const viewed = report();
    await answer(0, viewed);
    await runAssessment();
    await act(async () => vi.advanceTimersByTime(40_000));
    await answer(1, assessment);
    expect(host.textContent).toContain("AI assessment: Keep the checkout");
    await act(async () => vi.advanceTimersByTime(20_000));
    const advice = host.querySelector('[aria-label="Optional assessment"]');
    expect(advice?.textContent).toContain("AI assessment: Keep the checkout");
    expect(advice?.textContent).toContain("Outdated assessment");
    expect(button("Remove worktree…").disabled).toBe(true);
    expect(advice?.querySelector("form")).toBeNull();
    if (event === "recheck failure") {
      await act(async () => button("Recheck").click());
      expect(host.textContent).not.toContain("AI assessment: Keep");
      await answer(2, { error: "Report failed to refresh" }, 500);
    }
    if (event === "new head")
      await show(firstId, {
        observedHead: "e".repeat(40),
        observedHeadAt: viewed.checkedAt + 1,
      });
    if (event === "navigation") await show(otherId);
    if (event === "registry removal") {
      await show(firstId, { registryMarker: "absent" });
      expect(host.textContent).not.toContain("AI assessment: Keep");
      await answer(2, {
        status: "unavailable",
        worktreeId: firstId,
        checkedAt: Date.now(),
      });
    }
    expect(host.textContent).not.toContain("AI assessment: Keep");
    expect(host.textContent).not.toContain("Outdated assessment");
  },
);

it("keeps the report after a missing model, retries, and requires a recheck on an obsolete answer", async () => {
  await show();
  await answer(0, report());
  await runAssessment();
  await answer(1, { error: "No model is available for assessment." }, 503);
  expect(host.querySelector('[role="alert"]')?.textContent).toContain(
    "No model is available",
  );
  expect(host.textContent).toContain("Exact commit history on a remote");
  expect(button("Remove worktree…").disabled).toBe(false);
  await act(async () => button("Retry assessment").click());
  await answer(2, { error: "Recheck before running it again." }, 409);
  expect(button("Run assessment").disabled).toBe(true);
  expect(host.textContent).not.toContain("AI assessment: Keep");
});

it.each([
  "recheck",
  "expiry",
  "new head",
  "navigation",
  "registry removal",
] as const)("discards a late assessment after %s", async (event) => {
  if (event === "expiry") vi.useFakeTimers();
  await show();
  const viewed = report();
  await answer(0, viewed);
  await runAssessment();
  const pending = requests[1]!;
  if (event === "recheck") await act(async () => button("Recheck").click());
  if (event === "expiry") await act(async () => vi.advanceTimersByTime(60_000));
  if (event === "new head")
    await show(firstId, {
      observedHead: "e".repeat(40),
      observedHeadAt: viewed.checkedAt + 1,
    });
  if (event === "navigation") await show(otherId);
  if (event === "registry removal")
    await show(firstId, { registryMarker: "absent" });
  expect(pending.init?.signal?.aborted).toBe(true);
  await answer(1, assessment);
  if (event === "recheck")
    await answer(2, { error: "Report failed to refresh" }, 500);
  if (event === "registry removal")
    await answer(2, {
      status: "unavailable",
      worktreeId: firstId,
      checkedAt: Date.now(),
    });
  expect(host.textContent).not.toContain("AI assessment: Keep");
  expect(host.textContent).not.toContain("Back up the edited files");
});

it("keeps provider recovery and full saved PR links alongside independent report evidence", async () => {
  const onRefresh = vi.fn();
  const item: PullRequestInventoryItem = {
    projectId: sample.details.projectId,
    provider: "github",
    repositoryKey: "example/fork",
    number: 213,
    title: "A different repository's PR",
    repoWebUrl: "https://example.invalid/example/fork",
    url: "https://example.invalid/example/fork/pull/213",
    headBranch: "fix/reconnect-timeout",
    baseBranch: "main",
    mine: true,
    reviewRequested: false,
    state: "merged",
    sessionIds: [],
    taskIds: [],
    worktreeId: firstId,
  };
  const extra = (notice: "disabled" | "failed") => ({
    inventoryLinks: [item],
    inventoryStatus: (
      <PullRequestInventoryStatus
        refresh={{ notice, refreshing: false, onRefresh }}
        hasSnapshot={notice === "failed"}
        readError={undefined}
        onReload={noop}
      />
    ),
  });
  await show(firstId, extra("disabled"));
  expect(host.textContent).toContain("Automatic pull request refresh is off");
  await act(async () => button("Refresh").click());
  expect(onRefresh).toHaveBeenCalledOnce();
  await answer(0, report());
  await show(firstId, extra("failed"));
  expect(host.textContent).toContain("Showing the saved results");
  expect(host.textContent).toContain("example/pandeck #213");
  const link = [...host.querySelectorAll("a")].find((a) =>
    a.textContent?.includes("A different repository's PR"),
  );
  expect(link?.getAttribute("href")).toBe(pullRequestPath(item));
  expect(requests).toHaveLength(1);
});

it("retains known losses and verified refs while a Recheck fails, without offering removal on old evidence", async () => {
  await show();
  expect(host.textContent).toContain("Checking this worktree");
  expect(host.textContent).not.toContain("No checkout-only edits");
  expect(requests[0]?.url).toContain(
    `/api/worktrees/${firstId}/cleanup-report`,
  );
  await answer(0, report());
  const text = host.textContent ?? "";
  expect(text.indexOf("What would be lost?")).toBeLessThan(
    text.indexOf("Where is the work preserved?"),
  );
  expect(text).toContain(".env.local");
  expect(text).toContain("Exact commit history on a remote");
  expect(text.indexOf("origin/fix/reconnect-timeout")).toBeLessThan(
    text.indexOf(".env.local"),
  );
  expect(text.indexOf("Use and blockers.")).toBeLessThan(
    text.indexOf(".env.local"),
  );
  expect(
    host.querySelector('[aria-labelledby="cleanup-losses"]')?.textContent,
  ).toContain("Removing the folder loses local files and review notes.");
  expect(host.querySelector("details")?.open).toBe(false);
  expect(text).toContain("Main checkout threads attached to this branch");
  expect(text).toContain("Queue at last refresh: Blocked");
  expect(button("Remove worktree…").disabled).toBe(false);
  await act(async () => button("Recheck").click());
  expect(host.textContent).toContain("Showing earlier evidence");
  expect(button("Remove worktree…").disabled).toBe(true);
  await answer(1, { error: "Could not inspect this worktree." }, 500);
  expect(host.textContent).toContain("Could not inspect this worktree.");
  expect(host.textContent).toContain(".env.local");
  expect(button("Remove worktree…").disabled).toBe(true);
  await act(async () => button("Recheck").click());
  await answer(2, {
    status: "changed",
    worktreeId: firstId,
    checkedAt: Date.now(),
  });
  expect(host.textContent).toContain("changed during the check");
  expect(host.textContent).not.toContain(".env.local");
  expect(host.textContent).not.toContain("Remove worktree…");
});

it("leads with conditional commit risk when the file scan is clean and no copy is verified", async () => {
  await show();
  await answer(0, { ...cleanUnverifiedFixture, checkedAt: Date.now() });
  const lead = host.querySelector('[aria-labelledby="cleanup-losses"]');
  expect(lead?.textContent).toContain(
    "Deleting the local branch could lose committed work.",
  );
  expect(lead?.classList.contains("border-warning")).toBe(true);
  expect(lead?.textContent).not.toContain("2 commits");
  expect(lead?.textContent).not.toContain("No checkout-only edits");
});

it.each(["earlier", "exact"] as const)(
  "keeps the scope of an %s merge receipt visible",
  async (delivered) => {
    await show();
    const current = sample.details.pullRequests.sample[0]!;
    await answer(0, {
      ...cleanUnverifiedFixture,
      checkedAt: Date.now(),
      preservation: delivered === "earlier" ? "partial" : "delivered",
      details: {
        ...cleanUnverifiedFixture.details,
        pullRequests: {
          count: 1,
          sample: [
            {
              ...current,
              delivered,
              current: { ...current.current, state: "merged" },
            },
          ],
        },
      },
    });
    const loss = host.querySelector('[aria-labelledby="cleanup-losses"]');
    const preservation = host.querySelector(
      '[aria-labelledby="cleanup-preservation"]',
    );
    expect(preservation?.textContent).toContain(
      "example/pandeck #213 merged into main",
    );
    if (delivered === "earlier") {
      expect(preservation?.textContent).toContain(
        "That merge does not cover later local commits.",
      );
      expect(loss?.classList.contains("border-warning")).toBe(true);
      expect(loss?.textContent).toContain(
        "Deleting the local branch could lose committed work.",
      );
    } else {
      expect(preservation?.textContent).toContain(
        "The original commits are not verified on a remote ref.",
      );
    }
  },
);

it("does not equate an unreadable source with a missing copy or a clean checkout", async () => {
  await show();
  await answer(0, {
    ...cleanUnverifiedFixture,
    checkedAt: Date.now(),
    preservation: "unknown",
    content: undefined,
  });
  const loss = host.querySelector('[aria-labelledby="cleanup-losses"]');
  expect(loss?.classList.contains("border-warning")).toBe(true);
  expect(loss?.textContent).toContain(
    "Deleting the local branch could lose committed work.",
  );
  expect(loss?.textContent).toContain("The file check was incomplete.");
  expect(
    host.querySelector('[aria-labelledby="cleanup-preservation"]')?.textContent,
  ).toContain("That does not prove a copy is missing.");
});

it.each([false, true])(
  "names only the surviving local copy and flags the doomed backup (file remote: %s)",
  async (fileRemote) => {
    await show();
    await answer(0, {
      ...report(),
      preservation: fileRemote ? "remote-history" : "local-base",
      localBase: {
        ref: "refs/heads/main",
        relation: fileRemote ? "behind" : "contains",
        tip: sample.head,
      },
      remotes: {
        count: fileRemote ? 2 : 1,
        sample: [
          {
            name: "nested-backup",
            local: true,
            state: "inside-checkout",
            checkedAt: Date.now(),
            refs: [],
          },
          ...(fileRemote
            ? [{ ...sample.remotes!.sample[0], local: true }]
            : []),
        ],
      },
    });
    const loss = host.querySelector('[aria-labelledby="cleanup-losses"]');
    const preservation = host.querySelector(
      '[aria-labelledby="cleanup-preservation"]',
    );
    expect(loss?.textContent).toContain("storage for the backup nested-backup");
    expect(loss?.textContent).toContain("It is not a surviving copy.");
    expect(preservation?.textContent).not.toContain("nested-backup");
    expect(preservation?.textContent).toContain(
      fileRemote
        ? "This copy is local, not hosted upstream."
        : "main contains the branch tip locally. No upstream copy was verified.",
    );
  },
);

it("rejects mismatched and delayed answers after the checkout changes", async () => {
  await show();
  await answer(0, report());
  await act(async () => button("Recheck").click());
  await show(otherId);
  expect(requests[1]?.init?.signal?.aborted).toBe(true);
  expect(host.textContent).not.toContain(".env.local");
  await answer(1, report());
  expect(host.textContent).not.toContain(".env.local");
  await answer(2, report());
  expect(host.textContent).toContain(
    "did not contain the requested cleanup report",
  );
  await act(async () => button("Recheck").click());
  await answer(3, {
    status: "unavailable",
    worktreeId: otherId,
    checkedAt: Date.now(),
  });
  expect(host.textContent).toContain("no longer available");
  expect(host.textContent).not.toContain("Remove worktree…");
});

it.each([-90_000, 0, 90_000])(
  "counts report latency without comparing server and browser clocks (server offset %i ms)",
  async (serverOffset) => {
    vi.useFakeTimers({
      toFake: ["Date", "performance", "setTimeout", "clearTimeout"],
    });
    const checkedAt = Date.now() + serverOffset;
    await show();
    await act(async () => vi.advanceTimersByTime(10_000));
    await answer(0, { ...report(), checkedAt });
    await act(async () => vi.advanceTimersByTime(0));
    expect(button("Remove worktree…").disabled).toBe(false);
    expect(button("Ask AI to assess").disabled).toBe(false);
    await act(async () => vi.advanceTimersByTime(49_999));
    expect(button("Remove worktree…").disabled).toBe(false);
    await act(async () => vi.advanceTimersByTime(1));
    expect(button("Remove worktree…").disabled).toBe(true);
    expect(requests).toHaveLength(1);
    await act(async () => button("Recheck").click());
    await answer(1, {
      ...report(),
      checkedAt: Date.now() + serverOffset,
      evidenceId: "next-check",
    });
    await act(async () => vi.advanceTimersByTime(0));
    expect(button("Remove worktree…").disabled).toBe(false);
  },
);

it("does not offer stale actions when the browser request takes its entire budget", async () => {
  vi.useFakeTimers({
    toFake: ["Date", "performance", "setTimeout", "clearTimeout"],
  });
  const checkedAt = Date.now() + 90_000;
  await show();
  await act(async () => vi.advanceTimersByTime(60_000));
  await answer(0, { ...report(), checkedAt });
  expect(host.textContent).toContain("Showing earlier evidence");
  expect(button("Remove worktree…").disabled).toBe(true);
  expect(host.textContent).not.toContain("Ask AI to assess");
});

it.each(["before", "after"] as const)(
  "handles assessment receipt just %s expiry even if the device wall clock jumps",
  async (receipt) => {
    vi.useFakeTimers({
      toFake: ["Date", "performance", "setTimeout", "clearTimeout"],
    });
    await show();
    await answer(0, report());
    await runAssessment();
    await act(async () => vi.advanceTimersByTime(59_999));
    vi.setSystemTime(Date.now() + (receipt === "before" ? 90_000 : -90_000));
    // Force the late-response path before the expiry timer gets its next turn.
    const clock =
      receipt === "after"
        ? vi.spyOn(performance, "now").mockReturnValue(60_001)
        : undefined;
    try {
      await answer(1, assessment);
    } finally {
      clock?.mockRestore();
    }
    expect(host.textContent?.includes("AI assessment: Keep the checkout")).toBe(
      receipt === "before",
    );
    await act(async () => vi.advanceTimersByTime(1));
    expect(host.textContent?.includes("Outdated assessment")).toBe(
      receipt === "before",
    );
    expect(button("Remove worktree…").disabled).toBe(true);
  },
);

it("expires the report without polling and does not reopen removal until rechecked", async () => {
  vi.useFakeTimers();
  await show();
  await answer(0, report());
  expect(button("Remove worktree…").disabled).toBe(false);
  await act(async () => {
    vi.advanceTimersByTime(60_001);
  });
  expect(requests).toHaveLength(1);
  expect(host.textContent).toContain("earlier evidence");
  expect(button("Remove worktree…").disabled).toBe(true);
  await act(async () => button("Recheck").click());
  await answer(1, report());
  expect(button("Remove worktree…").disabled).toBe(false);
});

it("opens the existing verification dialog without treating the report as force consent", async () => {
  await show();
  await answer(0, report());
  await act(async () => button("Remove worktree…").click());
  expect(requests).toHaveLength(1);
  const dialog =
    document.querySelector<HTMLElement>('[role="alertdialog"]') ??
    document.querySelector<HTMLElement>('[role="dialog"]');
  expect(dialog?.textContent).toContain("Also delete the branch");
  expect(dialog?.textContent).toContain("verifies this branch is delivered");
  await act(async () => button("Remove worktree", dialog!).click());
  expect(requests[1]?.url).toContain(`/api/worktrees/${firstId}/retire`);
  expect(JSON.parse(String(requests[1]?.init?.body))).toEqual({
    deleteBranch: true,
    force: false,
  });
  await answer(1, {
    status: "refused",
    refusalKind: "sessions",
    refusal: "A session is still running.",
  });
  expect(dialog?.textContent).toContain("A session is still running.");
  expect(dialog?.textContent).not.toContain("remove anyway");
});

function RouteHarness() {
  const { route, navigate } = useSessionRouting({
    connected: true,
    hydrated: true,
    sessions: [],
    currentId: "unrelated-session",
    hasMessages: true,
    sessionListFresh: true,
    viewedIdentity: true,
    loadSession: noop,
    openPermanentAssistant: noop,
  });
  if (route.name === "pullRequests" && route.cleanupId)
    return (
      <WorktreeCleanupReportScreen
        worktreeId={route.cleanupId}
        registryMarker="loading"
        sessions={[]}
        sessionsFresh
        navigate={navigate}
        back={{
          label: "Pull Requests",
          onClick: () => navigate(pullRequestPath()),
        }}
      />
    );
  return <h1>Pull Requests index</h1>;
}

it("loads the checkout on the deep link, returns to the index and resolves again on history Back", async () => {
  window.history.replaceState(null, "", worktreeCleanupPath(firstId));
  await act(async () => root.render(<RouteHarness />));
  await answer(0, report());
  expect(window.location.pathname).toBe(worktreeCleanupPath(firstId));
  expect(host.textContent).toContain("fix/reconnect-timeout");
  const back = host.querySelector<HTMLButtonElement>(
    '[aria-label="Back to Pull Requests"]',
  );
  expect(back).not.toBeNull();
  await act(async () => back!.click());
  expect(window.location.pathname).toBe(pullRequestPath());
  expect(host.textContent).toContain("Pull Requests index");
  await act(async () => {
    const popped = new Promise((resolve) =>
      window.addEventListener("popstate", resolve, { once: true }),
    );
    window.history.back();
    await popped;
  });
  expect(window.location.pathname).toBe(worktreeCleanupPath(firstId));
  expect(requests[1]?.url).toContain(
    `/api/worktrees/${firstId}/cleanup-report`,
  );
  expect(host.textContent).not.toContain(".env.local");
});
