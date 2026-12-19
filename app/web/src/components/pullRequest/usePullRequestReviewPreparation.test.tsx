// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type {
  PullRequestInventoryItem,
  PullRequestViewCheckoutRequest,
  PullRequestViewCheckoutResponse,
} from "@assistant/shared";
import type { ReadyCheckout } from "../../lib/pullRequestReviewPreparation.ts";

/**
 * Review on a pull request opens its draft AT ONCE and prepares the checkout
 * behind it. What must hold: the draft is staged before any answer, Send waits
 * for the server's verified checkout and that checkout is what gets staged,
 * one request runs per pull request whatever the clicking, and an answer whose
 * draft is gone is a toast naming the pull request. It never navigates.
 */

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

interface Pending {
  request: PullRequestViewCheckoutRequest;
  resolve: (response: PullRequestViewCheckoutResponse) => void;
  reject: (error: Error) => void;
}

const pending: Pending[] = [];
const toasts: {
  message: string;
  tone?: string;
  action?: { label: string; onClick: () => void };
}[] = [];

vi.mock("../../lib/toast.ts", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  showToast: (
    message: string,
    opts?: { tone?: string; action?: { label: string; onClick: () => void } },
  ) =>
    toasts.push({
      message,
      ...(opts?.tone ? { tone: opts.tone } : {}),
      ...(opts?.action ? { action: opts.action } : {}),
    }),
}));

vi.mock("../../lib/pullRequestsApi.ts", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  checkoutPullRequestFromView: (request: PullRequestViewCheckoutRequest) =>
    new Promise<PullRequestViewCheckoutResponse>((resolve, reject) =>
      pending.push({ request, resolve, reject }),
    ),
}));

const { usePullRequestReviewPreparation } =
  await import("./usePullRequestReviewPreparation.ts");

function pr(number: number): PullRequestInventoryItem {
  return {
    projectId: "pa",
    provider: "forgejo",
    repositoryKey: "acme/pa",
    repoWebUrl: "https://forge/acme/pa",
    number,
    url: `https://forge/acme/pa/pulls/${number}`,
    title: `Pull ${number}`,
    headBranch: `feature-${number}`,
    baseBranch: "main",
    mine: true,
    reviewRequested: false,
    state: "open",
    sessionIds: [],
    taskIds: [],
  };
}

function ready(number: number): ReadyCheckout {
  return {
    status: "created",
    worktreeId: `wt-${number}`,
    branch: `feature-${number}`,
    path: `/checkouts/feature-${number}`,
    head: "a".repeat(40),
    base: {
      branch: "main",
      pullRequestBase: "main",
      matchesPullRequestBase: true,
    },
    taskIds: [],
  };
}

/** What the App would show; the hook's model of the draft. */
interface Draft {
  token: number | null;
  number: number | null;
  worktreeId: string | null;
  projectId: string | null;
}

let draft: Draft;
let onDraftRoute: boolean;
let staged: number[];
let bound: { number: number; worktreeId: string }[];
let opened: number;
let reloads: number;
let released: number;
let api: ReturnType<typeof usePullRequestReviewPreparation>;
let setDraft: (next: Draft) => void;
let setRoute: (next: boolean) => void;
let host: HTMLDivElement;
let root: Root | undefined;

function Harness() {
  const [current, setCurrent] = useState<Draft>(draft);
  const [route, setRouteState] = useState(onDraftRoute);
  draft = current;
  setDraft = setCurrent;
  setRoute = setRouteState;
  api = usePullRequestReviewPreparation({
    view: {
      draftToken: current.token,
      worktreeId: current.worktreeId,
      newWorktree: false,
      projectId: current.projectId,
    },
    onDraftRoute: route,
    stage: (item) => {
      staged.push(item.number);
      const token = (draft.token ?? 0) + 1;
      setCurrent({
        token,
        number: item.number,
        worktreeId: null,
        projectId: item.projectId,
      });
      setRouteState(true);
      return { draftToken: token, provisionalTaskId: null };
    },
    bind: (item, outcome) => {
      bound.push({ number: item.number, worktreeId: outcome.worktreeId });
      setCurrent((now) => ({ ...now, worktreeId: outcome.worktreeId }));
    },
    openDraft: () => {
      opened += 1;
      setRouteState(true);
    },
    inventoryChanged: () => {
      reloads += 1;
    },
    release: () => {
      released += 1;
      // The App drops the review draft; its text stays in the composer.
      setCurrent((now) => ({ ...now, token: null }));
    },
  });
  return null;
}

beforeEach(async () => {
  pending.length = 0;
  toasts.length = 0;
  draft = { token: null, number: null, worktreeId: null, projectId: null };
  onDraftRoute = false;
  staged = [];
  bound = [];
  opened = 0;
  reloads = 0;
  released = 0;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root?.render(<Harness />));
});

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  host.remove();
});

async function press(number: number): Promise<void> {
  await act(async () => api.review(pr(number)));
}

async function answer(
  index: number,
  response: PullRequestViewCheckoutResponse | Error,
): Promise<void> {
  const call = pending[index]!;
  await act(async () => {
    if (response instanceof Error) call.reject(response);
    else call.resolve(response);
    await Promise.resolve();
    await Promise.resolve();
  });
}

function created(number: number): PullRequestViewCheckoutResponse {
  return { number, headBranch: `feature-${number}`, outcome: ready(number) };
}

function refused(number: number, reason: string) {
  return {
    number,
    headBranch: `feature-${number}`,
    outcome: { status: "refused", kind: "dirty", reason },
  } as PullRequestViewCheckoutResponse;
}

it("stages the draft before the checkout answers, and holds Send until it does", async () => {
  await press(7);

  // The draft is there NOW, with nothing answered yet.
  expect(staged).toEqual([7]);
  expect(draft.number).toBe(7);
  expect(pending.map((call) => call.request)).toEqual([
    {
      projectId: "pa",
      provider: "forgejo",
      repositoryKey: "acme/pa",
      number: 7,
    },
  ]);
  expect(api.preparation?.phase.status).toBe("loading");
  expect(api.blocksSend).toBe(true);
  expect(draft.worktreeId).toBeNull();

  await answer(0, created(7));

  // The SERVER's checkout is what the draft runs in, and Send unlocks.
  expect(bound).toEqual([{ number: 7, worktreeId: "wt-7" }]);
  expect(draft.worktreeId).toBe("wt-7");
  expect(api.preparation?.phase.status).toBe("ready");
  expect(api.blocksSend).toBe(false);
  // The inventory is refetched for its join; success on screen is silent.
  expect(reloads).toBe(1);
  expect(toasts).toEqual([]);
});

it("keeps a refusal on the draft, and Retry prepares it again", async () => {
  await press(7);
  await answer(0, refused(7, "The checkout on feature-7 is dirty."));

  expect(bound).toEqual([]);
  expect(api.preparation?.phase).toEqual({
    status: "error",
    error: "The checkout on feature-7 is dirty.",
  });
  expect(api.blocksSend).toBe(true);
  // Rendered on the draft, which the user is looking at: no toast.
  expect(toasts).toEqual([]);

  await act(async () => api.retry());
  expect(api.preparation?.phase.status).toBe("loading");
  expect(pending).toHaveLength(2);
  await answer(1, created(7));
  expect(draft.worktreeId).toBe("wt-7");
  expect(api.blocksSend).toBe(false);
});

it("states a failure without claiming which side it happened on", async () => {
  await press(7);
  await answer(0, new Error("network down."));

  const phase = api.preparation?.phase;
  expect(phase?.status).toBe("error");
  expect(phase?.status === "error" && phase.error).toBe(
    "network down. Trying again picks up a checkout that was created.",
  );
  // Pressing Review again is a retry, of the same draft.
  await press(7);
  expect(staged).toEqual([7]);
  expect(pending).toHaveLength(2);
});

it("runs one checkout for a double click, and returns to the draft", async () => {
  await press(7);
  await press(7);

  expect(staged).toEqual([7]);
  expect(pending).toHaveLength(1);
  expect(opened).toBe(1);
});

it("says a first pull request's checkout on a toast once a second one's draft replaced it", async () => {
  await press(7);
  await press(9);
  expect(staged).toEqual([7, 9]);
  expect(pending.map((call) => call.request.number)).toEqual([7, 9]);

  await answer(0, created(7));
  // The draft on screen is #9's: #7's answer neither binds into it nor moves
  // the user anywhere.
  expect(bound).toEqual([]);
  expect(draft.number).toBe(9);
  expect(api.preparation?.item.number).toBe(9);
  expect(toasts.map((toast) => toast.message)).toEqual([
    "#7: the checkout of feature-7 is ready.",
  ]);
  expect(toasts[0]?.action?.label).toBe("Review it");

  // The action is the user's own choice to switch drafts.
  await act(async () => toasts[0]?.action?.onClick());
  expect(staged).toEqual([7, 9, 7]);
  expect(bound).toEqual([{ number: 7, worktreeId: "wt-7" }]);
  expect(api.preparation?.phase.status).toBe("ready");
  expect(api.blocksSend).toBe(false);
});

it("states a refusal whose draft is gone on a toast naming the pull request", async () => {
  await press(7);
  // Any other fresh draft, or the user closing this one, retires its token.
  await act(async () => setDraft({ ...draft, token: null }));
  expect(api.preparation).toBeNull();
  expect(api.blocksSend).toBe(false);

  await answer(0, refused(7, "The checkout on feature-7 is dirty."));
  expect(bound).toEqual([]);
  expect(toasts.map((toast) => toast.message)).toEqual([
    "#7: The checkout on feature-7 is dirty.",
  ]);
});

it("binds while the user is elsewhere, says so, and never navigates", async () => {
  await press(7);
  await act(async () => setRoute(false));

  await answer(0, created(7));
  expect(draft.worktreeId).toBe("wt-7");
  expect(opened).toBe(0);
  expect(toasts.map((toast) => toast.message)).toEqual([
    "#7: the checkout of feature-7 is ready.",
  ]);
  expect(toasts[0]?.action?.label).toBe("Open draft");
  await act(async () => toasts[0]?.action?.onClick());
  expect(opened).toBe(1);
});

it("holds the draft for its checkout whatever its worktree slot shows, and binds it", async () => {
  await press(7);
  expect(api.lock?.item.number).toBe(7);
  // The App refuses picks while locked; even a slot that changed anyway
  // never releases Send (B1 final review, C1).
  await act(async () => setDraft({ ...draft, worktreeId: "wt-mine" }));
  expect(api.blocksSend).toBe(true);
  expect(api.preparation?.phase.status).toBe("loading");

  // ...and the answer lands on the draft rather than in a toast that would
  // leave the preparation loading for good (C2).
  await answer(0, created(7));
  expect(bound).toEqual([{ number: 7, worktreeId: "wt-7" }]);
  expect(draft.worktreeId).toBe("wt-7");
  expect(api.lock).toBeNull();
  expect(api.blocksSend).toBe(false);
  expect(toasts).toEqual([]);
});

it("unlocks once ready: a later pick is the user's, and the line stands down", async () => {
  await press(7);
  await answer(0, created(7));
  await act(async () => setDraft({ ...draft, worktreeId: "wt-mine" }));
  expect(api.lock).toBeNull();
  expect(api.preparation).toBeNull();
  expect(api.blocksSend).toBe(false);
  // Clearing the pick again never brings a preparation back.
  await act(async () => setDraft({ ...draft, worktreeId: null }));
  expect(api.preparation).toBeNull();
  expect(api.blocksSend).toBe(false);
});

it("retires a preparation whose draft is gone when its answer comes", async () => {
  await press(7);
  const token = draft.token;
  await act(async () => setDraft({ ...draft, token: null }));
  await answer(0, created(7));
  expect(toasts[0]?.action?.label).toBe("Review it");
  // The same draft coming back finds nothing still preparing.
  await act(async () => setDraft({ ...draft, token }));
  expect(api.preparation).toBeNull();
  expect(api.blocksSend).toBe(false);
});

it("cancels the review checkout: the draft goes on, and the late answer is silent", async () => {
  await press(7);
  await act(async () => api.cancel());
  expect(released).toBe(1);
  expect(api.lock).toBeNull();
  expect(api.blocksSend).toBe(false);

  await answer(0, created(7));
  expect(bound).toEqual([]);
  expect(toasts).toEqual([]);
  expect(reloads).toBe(1);
});

it("cancels a failed checkout too, and Review after a cancel wants the answer again", async () => {
  await press(7);
  await answer(0, refused(7, "dirty"));
  await act(async () => api.cancel());
  expect(released).toBe(1);
  expect(api.blocksSend).toBe(false);

  await press(9);
  await act(async () => api.cancel());
  await press(9);
  // #9's first request is still running, so the new draft waits on it.
  expect(pending.map((call) => call.request.number)).toEqual([7, 9]);
  await answer(1, created(9));
  expect(bound).toEqual([{ number: 9, worktreeId: "wt-9" }]);
});

it("shares one request across A, B, A, and the last draft takes its answer", async () => {
  await press(7);
  await press(9);
  await press(7);

  // #7's checkout is already running: the server's lock would refuse a second.
  expect(pending.map((call) => call.request.number)).toEqual([7, 9]);
  expect(staged).toEqual([7, 9, 7]);

  await answer(0, created(7));
  expect(bound).toEqual([{ number: 7, worktreeId: "wt-7" }]);
  expect(draft.worktreeId).toBe("wt-7");
  expect(toasts).toEqual([]);
});
