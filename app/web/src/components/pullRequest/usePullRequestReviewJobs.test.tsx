// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PullRequestInventoryItem } from "@assistant/shared";
import type {
  PullRequestReviewJob,
  PullRequestReviewJobResponse,
} from "@assistant/shared/pullRequestReviewJobs";

/**
 * A Start review press is never a silent no-op. The server answers a press on
 * a head whose job already exists with that job (running a retryable one
 * again); the press must then say something the pull request itself would
 * not: a started review is offered (never opened), and a job that cannot run
 * again states why.
 */

const api = vi.hoisted(() => ({
  startPullRequestReviewJob: vi.fn(),
  retryPullRequestReviewJob: vi.fn(),
}));
vi.mock("../../lib/pullRequestsApi.ts", () => api);
const toast = vi.hoisted(() => ({ showToast: vi.fn() }));
vi.mock("../../lib/toast.ts", () => ({
  showToast: toast.showToast,
  TOAST_DWELL_MS: 8000,
}));
const { usePullRequestReviewJobs } =
  await import("./usePullRequestReviewJobs.ts");

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const HEAD = "d".repeat(40);
let root: Root | null = null;
let container: HTMLDivElement | null = null;
let actions: ReturnType<typeof usePullRequestReviewJobs> | null = null;
const onOpenSession = vi.fn();
const onCustomize = vi.fn();

function Probe() {
  actions = usePullRequestReviewJobs({
    jobs: [],
    defaultsSaved: true,
    onCustomize,
    onOpenSession,
  });
  return null;
}

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  act(() => root!.render(<Probe />));
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  vi.clearAllMocks();
});

const ITEM = {
  projectId: "pa",
  provider: "forgejo",
  repositoryKey: "acme/pa",
  number: 7,
  title: "Fix widgets",
  headSha: HEAD,
} as PullRequestInventoryItem;

function job(patch: Partial<PullRequestReviewJob>): PullRequestReviewJob {
  return {
    id: "job-7",
    projectId: "pa",
    provider: "forgejo",
    repositoryKey: "acme/pa",
    number: 7,
    headSha: HEAD,
    title: "Fix widgets",
    state: "started",
    retryable: true,
    createdAt: 1,
    updatedAt: 2,
    ...patch,
  };
}

async function press(reply: PullRequestReviewJobResponse) {
  api.startPullRequestReviewJob.mockResolvedValueOnce(reply);
  await act(async () => {
    actions!.start(ITEM);
    await Promise.resolve();
  });
}

function lastToast() {
  const call = toast.showToast.mock.calls.at(-1);
  expect(call).toBeDefined();
  return {
    message: call![0] as string,
    options: call![1] as {
      tone: string;
      action?: { label: string; onClick: () => void };
    },
  };
}

describe("a Start review press that found the head's job", () => {
  it("offers a started review without opening it", async () => {
    await press({
      job: job({ state: "started", sessionId: "s-7" }),
      created: false,
    });
    const { message, options } = lastToast();
    expect(message).toMatch(/#7 Fix widgets .* already started/);
    expect(options.action?.label).toBe("Open review");
    expect(onOpenSession).not.toHaveBeenCalled();
    options.action!.onClick();
    expect(onOpenSession).toHaveBeenCalledWith("s-7");
  });

  it("states why a job that cannot run again will not, with no Retry", async () => {
    await press({
      job: job({
        state: "failed",
        retryable: false,
        reason: "Review session s-7 was deleted.",
      }),
      created: false,
    });
    const { message, options } = lastToast();
    expect(options.tone).toBe("error");
    expect(message).toContain("Review session s-7 was deleted.");
    expect(options.action).toBeUndefined();
  });

  it("offers Retry for a failure the server left retryable", async () => {
    api.retryPullRequestReviewJob.mockResolvedValue({
      job: job({ state: "queued" }),
      created: false,
    });
    await press({
      job: job({ state: "refused", retryable: true, reason: "Busy." }),
      created: false,
    });
    const { options } = lastToast();
    expect(options.action?.label).toBe("Retry");
    options.action!.onClick();
    expect(api.retryPullRequestReviewJob).toHaveBeenCalledWith({
      id: "job-7",
    });
  });

  it("says nothing extra for a new job or one in flight: its state is shown", async () => {
    await press({ job: job({ state: "queued" }), created: true });
    await press({ job: job({ state: "preparing" }), created: false });
    expect(toast.showToast).not.toHaveBeenCalled();
  });
});
