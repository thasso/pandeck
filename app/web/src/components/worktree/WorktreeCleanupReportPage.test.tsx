// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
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

const report = () => ({ ...sample, checkedAt: Date.now() });
const show = (worktreeId = firstId) =>
  act(async () =>
    root.render(
      <WorktreeCleanupReportScreen
        worktreeId={worktreeId}
        registryMarker="loading"
        sessions={[]}
        sessionsFresh
        navigate={noop}
        advisory="Blocked"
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
