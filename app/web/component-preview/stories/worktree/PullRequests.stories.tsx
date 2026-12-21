import { useState } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import type {
  ProjectRecord,
  PullRequestConversationResponse,
  PullRequestInventoryItem,
} from "@assistant/shared";
import type {
  PullRequestReviewJob,
  PullRequestReviewJobState,
} from "@assistant/shared/pullRequestReviewJobs";
import { PullRequestBrowser } from "../../../src/components/PullRequestBrowser.tsx";
import { PullRequestActionsProvider } from "../../../src/components/pullRequest/PullRequestActions.tsx";
import { PullRequestDetailPage } from "../../../src/components/pullRequest/PullRequestDetailPage.tsx";
import {
  pullRequestRowId,
  pullRequestTargetOf,
  type PullRequestJoinSources,
  type PullRequestTarget,
} from "../../../src/lib/pullRequestInbox.ts";
import {
  failed,
  loading,
  ready,
  type LoadState,
} from "../../../src/lib/loadState.ts";
import {
  dirtyStatus,
  featureWorktree,
  NOW,
  pullRequestInventory,
  worktreeProject,
} from "../../fixtures/worktree.ts";
import {
  followedItem,
  followedStaleItem,
  followingInventory,
  forgejoReviewedConversation,
  forgejoReviewedItem,
  forgejoUnreadItem,
  pandeck120,
  pandeck120Conversation,
  pandeck121,
  pandeck121Conversation,
  repliedItem,
  repliesCappedItem,
  repliesInventory,
  reviewConversation,
  reviewRequestedItem,
  turnInventory,
  viewerReviewInventory,
  youApprovedConversation,
  youApprovedItem,
  youCommentedVerdictUnknownItem,
  youRequestedChangesConversation,
  youRequestedChangesItem,
  yourReviewUnknownItem,
} from "../../fixtures/pullRequests.ts";
import { cleanupQueue } from "../../fixtures/worktreeCleanup.ts";

/**
 * Real data from other repositories, present only on the machine that pulled
 * it (`fixtures/local/` is git-ignored). Absent, the "real" cases fall back to
 * the committed fixtures, so the catalog builds anywhere.
 */
const local = import.meta.glob<unknown>("../../fixtures/local/*.json", {
  eager: true,
  import: "default",
});
const localInventory = local["../../fixtures/local/inventory.json"] as
  { items: PullRequestInventoryItem[]; projects: ProjectRecord[] } | undefined;
const localDetails = local["../../fixtures/local/details.json"] as
  | Array<{
      item: PullRequestInventoryItem;
      conversation: PullRequestConversationResponse;
    }>
  | undefined;

/** The row whose review draft is already staged: its button reads "Open review". */
const stagedReview = turnInventory.find((item) => item.number === 433);
const TURNS_REVIEWING = stagedReview ? pullRequestRowId(stagedReview) : null;

type BrowserState =
  | "populated"
  | "your-review"
  | "following"
  | "turns"
  | "replies"
  | "replies-cleanup"
  | "real"
  | "loading"
  | "empty"
  | "error";

type DetailState =
  | "open"
  | "review"
  | "you-requested-changes"
  | "you-approved"
  | "your-review-unknown"
  | "you-commented-verdict-unknown"
  | "forgejo-unread"
  | "forgejo-reviewed"
  | "following"
  | "following-stale"
  | "replied"
  | "replied-capped"
  | "merged"
  | "real"
  | "loading"
  | "joins-loading"
  | "conversation-loading"
  | "conversation-error";

/** A Start review job on the shown pull request(s); `mixed` spreads four over the rows. */
type ReviewJobCase = "none" | PullRequestReviewJobState | "mixed";

export interface PullRequestStoryProps {
  frameWidth: number;
  surface: "browser" | "detail";
  browserState: BrowserState;
  detailState: DetailState;
  /** Opens the quiet "Other" group, which starts closed. */
  openOther?: boolean;
  reviewJob?: ReviewJobCase;
}

const JOB_REASONS: Partial<Record<PullRequestReviewJobState, string>> = {
  refused:
    "The checkout on retry-backoff has uncommitted changes; commit or stash them, then retry.",
  failed:
    "The review session was created, but its prompt was not sent: the provider answered 529 Overloaded. Retry sends it to the same session.",
};

/** A job as the `pullRequestReviewJobs` topic carries it, for this pull request. */
function reviewJobFixture(
  item: PullRequestInventoryItem,
  state: PullRequestReviewJobState,
  patch: Partial<PullRequestReviewJob> = {},
): PullRequestReviewJob {
  const reason = JOB_REASONS[state];
  return {
    id: `job-${item.number}-${state}`,
    projectId: item.projectId,
    provider: item.provider,
    repositoryKey: item.repositoryKey,
    number: item.number,
    headSha: item.headSha ?? "4c1d9e2a7b3f5e6d8c9a0b1c2d3e4f5a6b7c8d9e",
    title: item.title,
    state,
    ...(reason ? { reason } : {}),
    retryable: true,
    ...(state === "started" || state === "failed"
      ? { sessionId: "s-review" }
      : {}),
    ...(state === "starting" || state === "started" || state === "failed"
      ? { worktreeId: featureWorktree.id }
      : {}),
    createdAt: NOW - 60_000,
    updatedAt: NOW - 30_000,
    ...patch,
  };
}

/** Every row outcome, one per open row: each stage, started, and both failures. */
const MIXED: [PullRequestReviewJobState, Partial<PullRequestReviewJob>?][] = [
  ["queued"],
  ["preparing"],
  ["starting"],
  ["started"],
  ["failed"],
  [
    "refused",
    {
      reason:
        "The pull request moved to a new head before its review started. Start review on the new head.",
      retryable: false,
    },
  ],
];

function reviewJobsFor(
  items: readonly PullRequestInventoryItem[],
  job: ReviewJobCase,
): PullRequestReviewJob[] {
  if (job === "none") return [];
  if (job === "mixed")
    return items
      .filter((item) => item.state === "open" && !item.draft && !item.stale)
      .slice(0, MIXED.length)
      .map((item, index) => reviewJobFixture(item, ...MIXED[index]!));
  return items[0] ? [reviewJobFixture(items[0], job)] : [];
}

function inventoryState(
  state: BrowserState,
): LoadState<PullRequestInventoryItem[]> {
  switch (state) {
    case "populated":
      return ready(pullRequestInventory);
    case "your-review":
      return ready(viewerReviewInventory);
    case "following":
      return ready(followingInventory);
    case "turns":
      return ready(turnInventory);
    case "replies":
      return ready(repliesInventory);
    case "replies-cleanup": {
      const finished = cleanupQueue[0]!.worktree;
      return ready([
        ...repliesInventory.slice(0, 3),
        {
          ...pandeck121,
          number: 312,
          projectId: finished.projectId,
          url: `${pandeck121.repoWebUrl}/pull/312`,
          worktreeId: finished.id,
          headBranch: finished.branch,
          title: "Align compact inbox row density",
        },
      ]);
    }
    case "real":
      return ready(localInventory?.items ?? pullRequestInventory);
    case "loading":
      return loading();
    case "empty":
      return ready([]);
    case "error":
      return failed("The pull request inventory could not be read (502).");
  }
}

const freshJoins: PullRequestJoinSources = {
  worktrees: { rows: [featureWorktree], fresh: true },
  sessions: {
    rows: [
      {
        id: "s-impl",
        harness: "pi",
        agentType: "developer",
        title: "Record interrupted peer turns",
        createdAt: NOW - 5 * 3_600_000,
        updatedAt: NOW - 120_000,
        messageCount: 42,
        isStreaming: true,
      },
      {
        id: "s-review",
        harness: "pi",
        agentType: "developer",
        title: "Review the peer turn change",
        createdAt: NOW - 3_600_000,
        updatedAt: NOW - 600_000,
        messageCount: 12,
      },
    ],
    fresh: true,
  },
  tasks: {
    rows: [
      {
        id: "812",
        title: "Back off between provider retries",
        status: "doing",
        projectId: "pandeck",
        sessionRefs: [{ sessionId: "s-impl" }],
        source: { createdBy: "user" },
        createdAt: NOW - 86_400_000,
        updatedAt: NOW - 600_000,
      },
    ],
    fresh: true,
  },
};

const coldJoins: PullRequestJoinSources = {
  worktrees: { rows: null, fresh: false },
  sessions: { rows: null, fresh: false },
  tasks: { rows: null, fresh: false },
};

function detailCase(state: DetailState): {
  item: PullRequestInventoryItem;
  conversation: LoadState<PullRequestConversationResponse>;
} {
  switch (state) {
    case "review":
      return {
        item: reviewRequestedItem,
        conversation: ready(reviewConversation),
      };
    case "you-requested-changes":
      return {
        item: youRequestedChangesItem,
        conversation: ready(youRequestedChangesConversation),
      };
    case "you-approved":
      return {
        item: youApprovedItem,
        conversation: ready(youApprovedConversation),
      };
    case "your-review-unknown":
      return {
        item: yourReviewUnknownItem,
        conversation: ready(reviewConversation),
      };
    // The conversation is still loading, so the aggregate fact stands alone.
    case "you-commented-verdict-unknown":
      return { item: youCommentedVerdictUnknownItem, conversation: loading() };
    case "forgejo-unread":
      return {
        item: forgejoUnreadItem,
        conversation: ready(forgejoReviewedConversation),
      };
    case "forgejo-reviewed":
      return {
        item: forgejoReviewedItem,
        conversation: ready(forgejoReviewedConversation),
      };
    case "following":
      return {
        item: followedItem,
        conversation: ready(youApprovedConversation),
      };
    case "following-stale":
      return {
        item: followedStaleItem,
        conversation: ready(youRequestedChangesConversation),
      };
    case "replied":
      return {
        item: repliedItem,
        conversation: ready(youRequestedChangesConversation),
      };
    case "replied-capped":
      return {
        item: repliesCappedItem,
        conversation: ready(youApprovedConversation),
      };
    case "merged":
      return { item: pandeck121, conversation: ready(pandeck121Conversation) };
    case "real": {
      const real = localDetails?.[0];
      return real
        ? { item: real.item, conversation: ready(real.conversation) }
        : {
            item: reviewRequestedItem,
            conversation: ready(reviewConversation),
          };
    }
    case "conversation-loading":
      return { item: pandeck120, conversation: loading() };
    case "conversation-error":
      return {
        item: pandeck120,
        conversation: failed("GitHub answered 502 Bad Gateway."),
      };
    default:
      return { item: pandeck120, conversation: ready(pandeck120Conversation) };
  }
}

/**
 * The Pull Requests section: the sidebar browser over the inventory, and the
 * detail page one row opens, each in its load states. The detail page sits
 * under the real `PullRequestActionsProvider`, so its inline buttons are the
 * ones the app renders; nothing here reaches a server until one is clicked.
 */
export function PullRequestStory({
  frameWidth,
  surface,
  browserState,
  detailState,
  openOther = false,
  reviewJob = "none",
}: PullRequestStoryProps) {
  const [selected, setSelected] = useState<PullRequestTarget | null>(null);
  // Seeded before the first render so the group reads it as its saved state.
  useState(() => {
    window.sessionStorage.setItem("list-group-open:other", String(openOther));
  });
  const { item, conversation } = detailCase(detailState);
  const inventory = inventoryState(browserState);
  const projects =
    browserState === "real" && localInventory
      ? localInventory.projects
      : [worktreeProject];
  return (
    <div className="h-screen bg-background p-2">
      <div className="h-full max-w-full" style={{ width: frameWidth }}>
        {surface === "browser" ? (
          <PullRequestBrowser
            inventory={inventory}
            onReload={() => {}}
            projects={projects}
            selected={selected}
            onOpen={setSelected}
            onReview={() => {}}
            reviewing={browserState === "turns" ? TURNS_REVIEWING : null}
            density="comfortable"
            cleanup={
              browserState === "populated" ||
              browserState === "turns" ||
              browserState === "replies-cleanup"
                ? {
                    state: ready(
                      browserState === "replies-cleanup"
                        ? [cleanupQueue[0]!, cleanupQueue[3]!, cleanupQueue[7]!]
                        : cleanupQueue,
                    ),
                    fetchedAt: NOW,
                    onReload: () => {},
                    onOpenReport: () => {},
                  }
                : undefined
            }
            reviewJobs={reviewJobsFor(
              inventory.status === "ready" ? inventory.data : [],
              reviewJob,
            )}
            onRetryReviewJob={() => {}}
            onOpenSession={() => {}}
          />
        ) : (
          <PullRequestActionsProvider
            item={item}
            onReload={() => {}}
            onStartSession={() => {}}
            onReview={() => {}}
            onStartReview={() => {}}
            onRetryReviewJob={() => {}}
            reviewJobs={reviewJobsFor([item], reviewJob)}
          >
            <PullRequestDetailPage
              target={pullRequestTargetOf(item)}
              state={detailState === "loading" ? loading() : ready(item)}
              onReload={() => {}}
              projects={[worktreeProject]}
              joins={detailState === "joins-loading" ? coldJoins : freshJoins}
              status={dirtyStatus}
              conversation={conversation}
              onReloadConversation={() => {}}
              onOpenWorktree={() => {}}
              onOpenSession={() => {}}
              onOpenTask={() => {}}
            />
          </PullRequestActionsProvider>
        )}
      </div>
    </div>
  );
}

const meta = {
  excludeStories: /.*Story$/,
  id: "pull-requests",
  title: "App/Worktree/Pull requests",
  component: PullRequestStory,
  parameters: { layout: "fullscreen" },
  args: {
    frameWidth: 320,
    surface: "browser",
    browserState: "populated",
    detailState: "open",
    reviewJob: "none",
  },
  argTypes: {
    reviewJob: {
      control: "inline-radio",
      options: [
        "none",
        "queued",
        "preparing",
        "starting",
        "started",
        "refused",
        "failed",
        "mixed",
      ],
    },
    frameWidth: { control: { type: "range", min: 240, max: 1024, step: 1 } },
    surface: { control: "inline-radio", options: ["browser", "detail"] },
    browserState: {
      control: "inline-radio",
      options: [
        "populated",
        "your-review",
        "following",
        "turns",
        "replies",
        "replies-cleanup",
        "real",
        "loading",
        "empty",
        "error",
      ],
    },
    detailState: {
      control: "inline-radio",
      options: [
        "open",
        "review",
        "you-requested-changes",
        "you-approved",
        "your-review-unknown",
        "you-commented-verdict-unknown",
        "forgejo-unread",
        "forgejo-reviewed",
        "following",
        "following-stale",
        "replied",
        "replied-capped",
        "merged",
        "real",
        "loading",
        "joins-loading",
        "conversation-loading",
        "conversation-error",
      ],
    },
  },
} satisfies Meta<typeof PullRequestStory>;

export default meta;
type Story = StoryObj<typeof meta>;

const phone = {
  globals: { viewport: { value: "paPhone", isRotated: false } },
} as const;

export const Browser: Story = {};
export const BrowserDark: Story = { globals: { theme: "dark" } };
export const BrowserReal: Story = { args: { browserState: "real" } };
export const BrowserPhone: Story = {
  args: { frameWidth: 390, browserState: "real" },
  ...phone,
};
/** Your own review on each row, apart from the aggregate chip. */
export const BrowserYourReview: Story = {
  args: { browserState: "your-review" },
};
export const BrowserYourReviewPhone: Story = {
  args: { frameWidth: 390, browserState: "your-review" },
  ...phone,
};
/** Pull requests you reviewed, kept after the list stopped naming them. */
export const BrowserFollowing: Story = {
  args: { browserState: "following" },
};
export const BrowserFollowingPhone: Story = {
  args: { frameWidth: 390, browserState: "following" },
  ...phone,
};
/**
 * A realistic inbox: your turn, their turn, waiting on CI, done for now, team
 * requests, a draft, an unknown review, a stale follow and cleanup.
 */
export const BrowserTurns: Story = {
  args: { browserState: "turns" },
};
export const BrowserTurnsPhone: Story = {
  args: { frameWidth: 390, browserState: "turns" },
  ...phone,
};
/** The same inbox with the quiet "Other" group opened. */
export const BrowserTurnsOther: Story = {
  args: { browserState: "turns", openOther: true },
};
export const BrowserTurnsOtherPhone: Story = {
  args: { frameWidth: 390, browserState: "turns", openOther: true },
  ...phone,
};
/** The populated browser on a phone, scrolled to the cleanup queue. */
export const BrowserCleanupPhone: Story = {
  args: { frameWidth: 390 },
  ...phone,
};
/**
 * Replies to you: a reply in your review thread and a new top-level comment
 * (your turn), one already read (its usual group), one unproven (no claim).
 */
export const BrowserReplies: Story = {
  args: { browserState: "replies" },
};
export const BrowserRepliesPhone: Story = {
  args: { frameWidth: 390, browserState: "replies" },
  ...phone,
};
export const BrowserRepliesAndCleanup: Story = {
  args: { frameWidth: 410, browserState: "replies-cleanup" },
};
export const BrowserRepliesAndCleanupPhone: Story = {
  args: { frameWidth: 390, browserState: "replies-cleanup" },
  ...phone,
};
/**
 * A reply and a Start review job on the same row: the job on the current head
 * takes the line and the one action (Open while preparing); the row stays on
 * Your turn, and the other reply rows keep View reply/View comment.
 */
export const BrowserRepliesReviewJob: Story = {
  args: { browserState: "replies", reviewJob: "preparing" },
};
export const BrowserRepliesReviewJobPhone: Story = {
  args: { frameWidth: 390, browserState: "replies", reviewJob: "preparing" },
  ...phone,
};
export const BrowserLoading: Story = { args: { browserState: "loading" } };
export const BrowserEmpty: Story = { args: { browserState: "empty" } };
export const BrowserError: Story = { args: { browserState: "error" } };
export const Detail: Story = {
  args: { surface: "detail", frameWidth: 760 },
};
export const DetailDark: Story = {
  args: { surface: "detail", frameWidth: 760 },
  globals: { theme: "dark" },
};
export const DetailReview: Story = {
  args: { surface: "detail", frameWidth: 760, detailState: "review" },
};
export const DetailMerged: Story = {
  args: { surface: "detail", frameWidth: 760, detailState: "merged" },
};
/** You asked for changes, commented later, and the head has moved since. */
export const DetailYouRequestedChanges: Story = {
  args: {
    surface: "detail",
    frameWidth: 760,
    detailState: "you-requested-changes",
  },
};
export const DetailYouRequestedChangesPhone: Story = {
  args: {
    surface: "detail",
    frameWidth: 390,
    detailState: "you-requested-changes",
  },
  ...phone,
};
export const DetailYouApproved: Story = {
  args: { surface: "detail", frameWidth: 760, detailState: "you-approved" },
};
export const DetailYouApprovedPhone: Story = {
  args: { surface: "detail", frameWidth: 390, detailState: "you-approved" },
  ...phone,
};
/** A pending draft of yours hides what you submitted: unknown, not "none". */
export const DetailYourReviewUnknown: Story = {
  args: {
    surface: "detail",
    frameWidth: 760,
    detailState: "your-review-unknown",
  },
};
export const DetailYourReviewUnknownPhone: Story = {
  args: {
    surface: "detail",
    frameWidth: 390,
    detailState: "your-review-unknown",
  },
  ...phone,
};
/** A comment is known, your standing verdict is not: no attribution. */
export const DetailYouCommentedVerdictUnknown: Story = {
  args: {
    surface: "detail",
    frameWidth: 760,
    detailState: "you-commented-verdict-unknown",
  },
};
export const DetailYouCommentedVerdictUnknownPhone: Story = {
  args: {
    surface: "detail",
    frameWidth: 390,
    detailState: "you-commented-verdict-unknown",
  },
  ...phone,
};
/** A Forgejo pull request whose review evidence was not read for you. */
export const DetailForgejoUnread: Story = {
  args: { surface: "detail", frameWidth: 760, detailState: "forgejo-unread" },
};
export const DetailForgejoUnreadPhone: Story = {
  args: { surface: "detail", frameWidth: 390, detailState: "forgejo-unread" },
  ...phone,
};
/** The same Forgejo pull request with your review read from its reviews. */
export const DetailForgejoReviewed: Story = {
  args: { surface: "detail", frameWidth: 760, detailState: "forgejo-reviewed" },
};
export const DetailForgejoReviewedPhone: Story = {
  args: { surface: "detail", frameWidth: 390, detailState: "forgejo-reviewed" },
  ...phone,
};
/** Followed after your approval: the Following property and Unfollow. */
export const DetailFollowing: Story = {
  args: { surface: "detail", frameWidth: 760, detailState: "following" },
};
export const DetailFollowingPhone: Story = {
  args: { surface: "detail", frameWidth: 390, detailState: "following" },
  ...phone,
};
/** Followed, but this build's re-read failed: last-known data and its age. */
export const DetailFollowingStale: Story = {
  args: { surface: "detail", frameWidth: 760, detailState: "following-stale" },
};
export const DetailFollowingStalePhone: Story = {
  args: { surface: "detail", frameWidth: 390, detailState: "following-stale" },
  ...phone,
};
/** Unread replies to your review listed on the detail page, with Mark as read. */
export const DetailReplied: Story = {
  args: { surface: "detail", frameWidth: 760, detailState: "replied" },
};
export const DetailRepliedPhone: Story = {
  args: { surface: "detail", frameWidth: 390, detailState: "replied" },
  ...phone,
};
/**
 * Replies to you beside a Start review job in flight: the card under the
 * heading, the job's progress under Sessions with Start review.
 */
export const DetailRepliedReviewJob: Story = {
  args: {
    surface: "detail",
    frameWidth: 760,
    detailState: "replied",
    reviewJob: "preparing",
  },
};
export const DetailRepliedReviewJobPhone: Story = {
  args: {
    surface: "detail",
    frameWidth: 390,
    detailState: "replied",
    reviewJob: "preparing",
  },
  ...phone,
};
/**
 * More replies than the read lists: the newest unread one listed, the older
 * unlisted ones counted with "N more on GitHub".
 */
export const DetailRepliedCapped: Story = {
  args: { surface: "detail", frameWidth: 760, detailState: "replied-capped" },
};
export const DetailRepliedCappedPhone: Story = {
  args: { surface: "detail", frameWidth: 390, detailState: "replied-capped" },
  ...phone,
};
export const DetailReal: Story = {
  args: { surface: "detail", frameWidth: 760, detailState: "real" },
};
export const DetailPhone: Story = {
  args: { surface: "detail", frameWidth: 390, detailState: "review" },
  ...phone,
};
export const DetailMergedPhone: Story = {
  args: { surface: "detail", frameWidth: 390, detailState: "merged" },
  ...phone,
};
export const DetailJoinsLoading: Story = {
  args: { surface: "detail", frameWidth: 760, detailState: "joins-loading" },
};
export const DetailConversationLoading: Story = {
  args: {
    surface: "detail",
    frameWidth: 760,
    detailState: "conversation-loading",
  },
};
export const DetailConversationError: Story = {
  args: {
    surface: "detail",
    frameWidth: 760,
    detailState: "conversation-error",
  },
};
export const DetailLoading: Story = {
  args: { surface: "detail", frameWidth: 760, detailState: "loading" },
};
/**
 * Start review jobs on the rows, in each line and action: queued, preparing
 * and starting (Open), started (Open review), failed (Retry), and a refusal
 * a retry cannot help (the turn's own action).
 */
export const BrowserReviewJobs: Story = {
  args: { browserState: "turns", reviewJob: "mixed" },
};
export const BrowserReviewJobsPhone: Story = {
  args: { frameWidth: 390, browserState: "turns", reviewJob: "mixed" },
  ...phone,
};
/** Start review beside Customize…, no job yet. */
export const DetailStartReview: Story = {
  args: { surface: "detail", frameWidth: 760, detailState: "review" },
};
export const DetailStartReviewPhone: Story = {
  args: { surface: "detail", frameWidth: 390, detailState: "review" },
  ...phone,
};
export const DetailReviewQueued: Story = {
  args: { surface: "detail", frameWidth: 760, reviewJob: "queued" },
};
export const DetailReviewQueuedPhone: Story = {
  args: { surface: "detail", frameWidth: 390, reviewJob: "queued" },
  ...phone,
};
export const DetailReviewPreparing: Story = {
  args: { surface: "detail", frameWidth: 760, reviewJob: "preparing" },
};
export const DetailReviewPreparingPhone: Story = {
  args: { surface: "detail", frameWidth: 390, reviewJob: "preparing" },
  ...phone,
};
export const DetailReviewStarted: Story = {
  args: { surface: "detail", frameWidth: 760, reviewJob: "started" },
};
export const DetailReviewStartedPhone: Story = {
  args: { surface: "detail", frameWidth: 390, reviewJob: "started" },
  ...phone,
};
export const DetailReviewFailed: Story = {
  args: { surface: "detail", frameWidth: 760, reviewJob: "failed" },
};
export const DetailReviewFailedPhone: Story = {
  args: { surface: "detail", frameWidth: 390, reviewJob: "failed" },
  ...phone,
};
