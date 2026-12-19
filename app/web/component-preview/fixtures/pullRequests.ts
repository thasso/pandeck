/**
 * Pull request detail-page fixtures: what `GET /api/pull-requests/conversation`
 * answers. The two Pandeck pull requests are REAL reads of this repository's
 * own #120 and #121 (description and head checks as GitHub reported them); the
 * review conversation is written by hand, because this repository's pull
 * requests carry no review traffic to show threads and verdicts with.
 *
 * Real data from other repositories never goes here: it lives in the
 * git-ignored `fixtures/local/` and is loaded only when present.
 */
import type {
  PullRequestConversationResponse,
  PullRequestFollow,
  PullRequestInventoryItem,
  PullRequestReply,
  PullRequestReplyPart,
  PullRequestViewerReview,
} from "@assistant/shared";
import { featureWorktree, NOW, pullRequest } from "./worktree.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;

/** thasso/pandeck#120 as GitHub answered it: yours, open, all checks green. */
export const pandeck120Conversation: PullRequestConversationResponse = {
  number: 120,
  fetchedAt: 0,
  body: "Implement Recommendation 5 for peer batches, send-now, and steering: settle delivery from immutable per-run terminal outcomes rather than promise resolution or idle transitions. Fence stale claims and late callbacks, and close run waiters during supported session teardown.\n\nReserve every batch member durably before provider exposure and reconcile uncertain delivery against canonical logs and accepted-steer receipts. Admitted or potentially read prompts are never automatically resent. Add migration 0079 with nullable `reserved_at_ms`, preserving migration 0078 and leaving legacy rows unchanged.\n\nTreat requested Stop as interruption, not failure: requested replies remain owed and correlatable with unchanged deadlines, without failure notices or automatic replay. Preserve actual replies and genuine failures; expose interruption state in peer cards until a reply settles it.\n\nReported verification passed at published head `6ab5abf5b42e1872b31136281e208f2560286adc` after rebasing onto main: full shared, web, and server suites; focused delivery, teardown, restart, and migration-upgrade checks; and typecheck, formatting, build, lint, and release/config gates. Scripted real Claude SDK paths verified uncertain acceptance does not replay and emits one safe notice.",
  author: "thasso",
  createdAt: 1791887003000,
  assignees: [],
  requestedReviewers: {
    users: [],
    teams: [],
  },
  timeline: [],
  threads: [],
  checks: {
    headSha: "6ab5abf5b42e1872b31136281e208f2560286adc",
    state: "success",
    items: [
      {
        name: "ci",
        tone: "success",
        status: "success",
        url: "https://github.com/thasso/pandeck/actions/runs/38383019724/job/115248631273",
      },
      {
        name: "reproducible",
        tone: "success",
        status: "success",
        url: "https://github.com/thasso/pandeck/actions/runs/38383019724/job/115248590532",
      },
      {
        name: "check",
        tone: "success",
        status: "success",
        url: "https://github.com/thasso/pandeck/actions/runs/38383019724/job/115247861236",
      },
      {
        name: "test-server (1/3)",
        tone: "success",
        status: "success",
        url: "https://github.com/thasso/pandeck/actions/runs/38383019724/job/115247861125",
      },
      {
        name: "test-web (2/2)",
        tone: "success",
        status: "success",
        url: "https://github.com/thasso/pandeck/actions/runs/38383019724/job/115247861058",
      },
      {
        name: "test-server (2/3)",
        tone: "success",
        status: "success",
        url: "https://github.com/thasso/pandeck/actions/runs/38383019724/job/115247861019",
      },
      {
        name: "test-web (1/2)",
        tone: "success",
        status: "success",
        url: "https://github.com/thasso/pandeck/actions/runs/38383019724/job/115247861013",
      },
      {
        name: "nix-build",
        tone: "success",
        status: "success",
        url: "https://github.com/thasso/pandeck/actions/runs/38383019724/job/115247860985",
      },
      {
        name: "test-server (3/3)",
        tone: "success",
        status: "success",
        url: "https://github.com/thasso/pandeck/actions/runs/38383019724/job/115247860919",
      },
      {
        name: "nix-rebuild",
        tone: "success",
        status: "success",
        url: "https://github.com/thasso/pandeck/actions/runs/38383019724/job/115247860716",
      },
    ],
  },
};

/** thasso/pandeck#121 as GitHub answered it: merged. */
export const pandeck121Conversation: PullRequestConversationResponse = {
  number: 121,
  fetchedAt: 0,
  body: "Show display names for assignees and user-valued fields on Jira create/edit approval cards while preserving account IDs in server-side values and execution payloads.\n\nExtract the shared bulk user resolver for Jira and Tempo. Unresolved names fall back to account IDs, cancelled lookups create no approval, and empty assignee IDs are rejected. Previously staged cards remain executable.\n\nTests cover display names versus payload IDs, lookup failures, unassignment, empty IDs, and cancellation. Reported verification passed: tests, typecheck, lint, dead-code lint, and formatting checks.",
  author: "thasso",
  createdAt: 1791899750000,
  assignees: [],
  requestedReviewers: {
    users: [],
    teams: [],
  },
  timeline: [],
  threads: [],
  checks: {
    headSha: "df8475d83daf8d72d1716a8256783d9092b74e9a",
    state: "success",
    items: [
      {
        name: "ci",
        tone: "success",
        status: "success",
        url: "https://github.com/thasso/pandeck/actions/runs/38409075933/job/115338086449",
      },
      {
        name: "reproducible",
        tone: "success",
        status: "success",
        url: "https://github.com/thasso/pandeck/actions/runs/38409075933/job/115338019709",
      },
      {
        name: "test-server (1/3)",
        tone: "success",
        status: "success",
        url: "https://github.com/thasso/pandeck/actions/runs/38409075933/job/115336965346",
      },
      {
        name: "nix-rebuild",
        tone: "success",
        status: "success",
        url: "https://github.com/thasso/pandeck/actions/runs/38409075933/job/115336965274",
      },
      {
        name: "check",
        tone: "success",
        status: "success",
        url: "https://github.com/thasso/pandeck/actions/runs/38409075933/job/115336965266",
      },
      {
        name: "test-web (2/2)",
        tone: "success",
        status: "success",
        url: "https://github.com/thasso/pandeck/actions/runs/38409075933/job/115336965212",
      },
      {
        name: "test-server (2/3)",
        tone: "success",
        status: "success",
        url: "https://github.com/thasso/pandeck/actions/runs/38409075933/job/115336965202",
      },
      {
        name: "nix-build",
        tone: "success",
        status: "success",
        url: "https://github.com/thasso/pandeck/actions/runs/38409075933/job/115336965188",
      },
      {
        name: "test-server (3/3)",
        tone: "success",
        status: "success",
        url: "https://github.com/thasso/pandeck/actions/runs/38409075933/job/115336965126",
      },
      {
        name: "test-web (1/2)",
        tone: "success",
        status: "success",
        url: "https://github.com/thasso/pandeck/actions/runs/38409075933/job/115336964780",
      },
    ],
  },
};

export const pandeck120: PullRequestInventoryItem = pullRequest({
  repositoryKey: "thasso/pandeck",
  repoWebUrl: "https://github.com/thasso/pandeck",
  number: 120,
  url: "https://github.com/thasso/pandeck/pull/120",
  title: "Record interrupted peer turns without replaying admitted work",
  headBranch: "peer-turn-interruptions",
  author: "thasso",
  ci: {
    state: "success",
    total: 10,
    url: "https://github.com/thasso/pandeck/runs/115247861236",
  },
  review: { changesRequested: false },
  headSha: "6ab5abf5b42e1872b31136281e208f2560286adc",
  taskIds: [],
});

/** #121 after its merge, with the checkout still on disk. */
export const pandeck121: PullRequestInventoryItem = pullRequest({
  repositoryKey: "thasso/pandeck",
  repoWebUrl: "https://github.com/thasso/pandeck",
  number: 121,
  url: "https://github.com/thasso/pandeck/pull/121",
  title: "Show Jira user display names on mutation approval cards",
  headBranch: "jira-user-display-names",
  author: "thasso",
  mine: false,
  state: "merged",
  sessionIds: [],
  taskIds: [],
});

/** Someone else's pull request, waiting on your review. */
export const reviewRequestedItem: PullRequestInventoryItem = pullRequest({
  number: 421,
  url: "https://github.com/pandeck/pandeck/pull/421",
  title: "Show the merge method the repository allows",
  headBranch: "merge-methods",
  mine: false,
  reviewRequested: true,
  teamReviewRequests: ["web-devs"],
  author: "sam-ortiz",
  ci: { state: "failure", total: 7 },
  review: { changesRequested: false, unresolvedThreads: 2 },
  mergeable: null,
  worktreeId: undefined,
  sessionIds: [],
  taskIds: [],
});

/** A review in flight: verdicts, a reply, open and resolved threads, red CI. */
export const reviewConversation: PullRequestConversationResponse = {
  number: 421,
  fetchedAt: NOW,
  body: [
    "The merge dialog offered every method GitHub knows, so a squash-only repository refused the click after the fact.",
    "",
    "- Read `allow_squash_merge` / `allow_merge_commit` / `allow_rebase_merge` with the repository metadata",
    "- Offer **only** those methods, defaulting to the repository's own default",
    "- Say why nothing is offered while the capabilities are unknown",
    "",
    "Closes #402.",
  ].join("\n"),
  author: "sam-ortiz",
  createdAt: NOW - 26 * HOUR,
  assignees: ["sam-ortiz"],
  requestedReviewers: { users: ["thasso"], teams: ["web-devs"] },
  timeline: [
    {
      kind: "review",
      verdict: "changes-requested",
      id: "r1",
      author: "lee-novak",
      body: "The default method must come from the repository, not from the first entry of the list. See the two inline notes.",
      createdAt: NOW - 20 * HOUR,
      url: "https://github.com/pandeck/pandeck/pull/421#pullrequestreview-1",
      threadComments: 2,
    },
    {
      kind: "comment",
      id: "c1",
      author: "sam-ortiz",
      body: "Fixed in `3f2c1a9`: the default is `capabilities.defaultMergeMethod`, and an unknown set offers nothing.",
      createdAt: NOW - 5 * HOUR,
      url: "https://github.com/pandeck/pandeck/pull/421#issuecomment-1",
    },
    {
      kind: "review",
      verdict: "approved",
      id: "r2",
      author: "lee-novak",
      body: "",
      createdAt: NOW - 2 * HOUR,
      url: "https://github.com/pandeck/pandeck/pull/421#pullrequestreview-2",
    },
  ],
  threads: [
    {
      id: "t1",
      path: "app/web/src/components/pullRequest/PullRequestMergeDialog.tsx",
      line: 112,
      diffHunk: [
        "@@ -108,6 +108,9 @@ export function PullRequestMergeDialog({",
        "   const methods = item.capabilities?.mergeMethods ?? [];",
        "-  const [method, setMethod] = useState(methods[0]);",
        "+  const [method, setMethod] = useState(",
        "+    item.capabilities?.defaultMergeMethod ?? methods[0],",
        "+  );",
      ].join("\n"),
      url: "https://github.com/pandeck/pandeck/pull/421#discussion_r1",
      comments: [
        {
          id: "t1c1",
          author: "lee-novak",
          body: "`methods[0]` is still the fallback when the default is not in the allowed set. Should that offer nothing instead?",
          createdAt: NOW - 20 * HOUR,
        },
        {
          id: "t1c2",
          author: "sam-ortiz",
          body: "Good catch — a default outside the allowed set now falls back to *no* selection, so the button stays disabled with the reason.",
          createdAt: NOW - 5 * HOUR,
        },
      ],
    },
    {
      id: "t2",
      path: "app/server/src/gitHosting.ts",
      line: 431,
      url: "https://github.com/pandeck/pandeck/pull/421#discussion_r2",
      comments: [
        {
          id: "t2c1",
          author: "lee-novak",
          body: "This cache never expires when the repository settings change. Five minutes is fine for the picker, but the merge itself must read fresh.",
          createdAt: NOW - 20 * HOUR,
        },
      ],
    },
    {
      id: "t3",
      path: "app/web/src/lib/pullRequestInbox.ts",
      line: 340,
      resolved: true,
      outdated: true,
      url: "https://github.com/pandeck/pandeck/pull/421#discussion_r3",
      comments: [
        {
          id: "t3c1",
          author: "lee-novak",
          body: 'Typo: "mergable".',
          createdAt: NOW - 20 * HOUR,
        },
      ],
    },
  ],
  checks: {
    headSha: "3f2c1a9e0d4b5c6a7f8e9d0c1b2a3f4e5d6c7b8a",
    state: "failure",
    items: [
      { name: "check", tone: "success", status: "success" },
      {
        name: "test-web (1/2)",
        tone: "failure",
        status: "failure",
        summary: "2 failed, 1,284 passed — PullRequestMergeDialog.test.tsx",
        url: "https://github.com/pandeck/pandeck/actions/runs/1/job/1",
      },
      { name: "test-web (2/2)", tone: "success", status: "success" },
      {
        name: "test-server (1/3)",
        tone: "pending",
        status: "in_progress",
        url: "https://github.com/pandeck/pandeck/actions/runs/1/job/2",
      },
      { name: "test-server (2/3)", tone: "success", status: "success" },
      { name: "test-server (3/3)", tone: "success", status: "success" },
      { name: "nix-build", tone: "skipped", status: "skipped" },
    ],
  },
};

/* ----------------------- your own review (viewer evidence) ------------------ */

/** The authenticated user in these fixtures: the reviewer #421 asks for. */
const VIEWER = "thasso";
/** A head #421 had before its author pushed again. */
const EARLIER_HEAD = "9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a291807";

const viewerChanges = {
  id: "PRR_v1",
  verdict: "changes-requested" as const,
  submittedAt: NOW - 22 * HOUR,
  commitSha: EARLIER_HEAD,
};

/**
 * You asked for changes on an earlier head, then left a comment-only review;
 * the author has pushed since. The aggregate objection counts yours too.
 */
export const youRequestedChangesItem: PullRequestInventoryItem = {
  ...reviewRequestedItem,
  review: { changesRequested: true, unresolvedThreads: 2 },
  viewerReview: {
    login: VIEWER,
    latest: {
      id: "PRR_v2",
      verdict: "commented",
      submittedAt: NOW - 21 * HOUR,
      commitSha: EARLIER_HEAD,
    },
    standing: viewerChanges,
  },
};

export const youRequestedChangesConversation: PullRequestConversationResponse =
  {
    ...reviewConversation,
    timeline: [
      {
        kind: "review",
        verdict: "changes-requested",
        id: "PRR_v1",
        author: VIEWER,
        body: "The picker must not offer a method the repository refuses.",
        createdAt: viewerChanges.submittedAt,
      },
      {
        kind: "review",
        verdict: "commented",
        id: "PRR_v2",
        author: VIEWER,
        body: "One more: the tooltip should name the setting.",
        createdAt: NOW - 21 * HOUR,
      },
      ...(reviewConversation.timeline ?? []),
    ],
  };

const viewerApproval = {
  id: "PRR_v3",
  verdict: "approved" as const,
  submittedAt: NOW - 90 * MIN,
  commitSha: reviewRequestedItem.headSha!,
};

/** You approved the current head. */
export const youApprovedItem: PullRequestInventoryItem = {
  ...reviewRequestedItem,
  viewerReview: {
    login: VIEWER,
    latest: viewerApproval,
    standing: viewerApproval,
  },
};

export const youApprovedConversation: PullRequestConversationResponse = {
  ...reviewConversation,
  timeline: [
    ...(reviewConversation.timeline ?? []),
    {
      kind: "review",
      verdict: "approved",
      id: "PRR_v3",
      author: VIEWER,
      body: "",
      createdAt: viewerApproval.submittedAt,
    },
  ],
};

/** A pending draft of yours hides what you last submitted: unknown. */
export const yourReviewUnknownItem: PullRequestInventoryItem = {
  ...reviewRequestedItem,
  viewerReview: { login: VIEWER, standing: null, incomplete: "pending-draft" },
};

/** #421 on a Forgejo repository: same pull request, Forgejo's identity. */
const forgejoReviewRequested: PullRequestInventoryItem = {
  ...direct(reviewRequestedItem),
  provider: "forgejo",
  repositoryKey: "pandeck/infra",
  repoWebUrl: "https://forge.example/pandeck/infra",
  number: 52,
  url: "https://forge.example/pandeck/infra/pulls/52",
  title: "Rotate the runner registration token",
  headBranch: "rotate-runner-token",
  review: { changesRequested: true },
};

/**
 * A Forgejo pull request whose review evidence was not read for you — the
 * login was not proven yet, or the snapshot predates Forgejo evidence — which
 * is what every Forgejo pull request showed before it.
 */
export const forgejoUnreadItem: PullRequestInventoryItem =
  forgejoReviewRequested;

/**
 * The same Forgejo pull request with your evidence read from its reviews: you
 * asked for changes on an earlier head, and the request Forgejo keeps beside
 * it is no re-request.
 */
export const forgejoReviewedItem: PullRequestInventoryItem = {
  ...forgejoReviewRequested,
  viewerReview: {
    login: VIEWER,
    latest: { ...viewerChanges, id: "381" },
    standing: { ...viewerChanges, id: "381" },
  },
};

export const forgejoReviewedConversation: PullRequestConversationResponse = {
  ...reviewConversation,
  number: 52,
  requestedReviewers: { users: [VIEWER], teams: [] },
  timeline: [
    {
      kind: "review",
      verdict: "changes-requested",
      id: "381",
      author: VIEWER,
      body: "Rotate the token before the old one is revoked, not after.",
      createdAt: viewerChanges.submittedAt,
    },
  ],
};

/**
 * #421's history (a change request, then a comment), read when GitHub's list of
 * opinionated reviewers was cut before yours: the comment is proven, whether
 * your change request still stands is not, so the aggregate objection is
 * nobody's in particular.
 */
export const youCommentedVerdictUnknownItem: PullRequestInventoryItem = {
  ...youRequestedChangesItem,
  viewerReview: {
    login: VIEWER,
    latest: youRequestedChangesItem.viewerReview!.latest!,
    incomplete: "truncated",
  },
};

/** Drop the team request #421 carries: these rows ask for YOU directly. */
function direct(item: PullRequestInventoryItem): PullRequestInventoryItem {
  const { teamReviewRequests: _team, ...rest } = item;
  return rest;
}

/**
 * The browser's "your review" case: one row per viewer state, all asking for
 * your review, plus a Forgejo row whose evidence was not read for you.
 */
const viewerReviewRows: PullRequestInventoryItem[] = [
  { ...youRequestedChangesItem, number: 421, updatedAt: NOW - 20 * MIN },
  {
    ...youRequestedChangesItem,
    number: 433,
    url: "https://github.com/pandeck/pandeck/pull/433",
    title: "Retry the gateway token refresh once",
    headBranch: "token-refresh-retry",
    author: "lee-novak",
    updatedAt: NOW - 35 * MIN,
    // Unchanged head: your change request is the latest word.
    viewerReview: {
      login: VIEWER,
      latest: { ...viewerChanges, commitSha: reviewRequestedItem.headSha! },
      standing: { ...viewerChanges, commitSha: reviewRequestedItem.headSha! },
    },
  },
  {
    ...youApprovedItem,
    number: 436,
    url: "https://github.com/pandeck/pandeck/pull/436",
    title: "Name the merge method in the success toast",
    headBranch: "merge-toast",
    author: "mia-schulz",
    updatedAt: NOW - 50 * MIN,
    // Others still object: the aggregate chip is theirs, not yours.
    review: { changesRequested: true },
  },
  {
    ...yourReviewUnknownItem,
    number: 438,
    url: "https://github.com/pandeck/pandeck/pull/438",
    title: "Drop the legacy worktree route",
    headBranch: "drop-legacy-route",
    author: "ari-kim",
    updatedAt: NOW - 70 * MIN,
  },
  {
    ...reviewRequestedItem,
    provider: "forgejo",
    repositoryKey: "pandeck/infra",
    repoWebUrl: "https://forge.example/pandeck/infra",
    number: 52,
    url: "https://forge.example/pandeck/infra/pulls/52",
    title: "Rotate the runner registration token",
    headBranch: "rotate-runner-token",
    author: "sam-ortiz",
    updatedAt: NOW - 90 * MIN,
    review: { changesRequested: true },
  },
];

export const viewerReviewInventory = viewerReviewRows.map(direct);

/* ------------------------------- follows ---------------------------------- */

/**
 * When a last-known row was last confirmed, pinned to the REAL clock: the
 * "Last known 3h" signal reads its age against now, so a `NOW`-relative time
 * would age with the calendar (it read "73d" two months after `NOW`).
 */
function staleAgo(ms: number): number {
  return Date.now() - ms;
}

/** A last-known row: built from the follow record, so no CI, review or acts. */
function lastKnown(item: PullRequestInventoryItem): PullRequestInventoryItem {
  const {
    ci: _ci,
    review: _review,
    mergeable: _mergeable,
    capabilities: _capabilities,
    ...rest
  } = direct(item);
  return rest;
}

/**
 * #436 after you approved it: GitHub cleared the request, so the list no
 * longer names it for you, and a direct re-read keeps it in the inventory.
 */
export const followedItem: PullRequestInventoryItem = direct({
  ...youApprovedItem,
  number: 436,
  url: "https://github.com/pandeck/pandeck/pull/436",
  title: "Name the merge method in the success toast",
  headBranch: "merge-toast",
  author: "mia-schulz",
  reviewRequested: false,
  updatedAt: NOW - 40 * MIN,
  followed: {
    since: NOW - 26 * HOUR,
    reasons: ["review-requested", "reviewed"],
    unlisted: true,
  },
});

/**
 * #433, followed after your change request, whose re-read failed this build:
 * shown from the follow record, with no CI, mergeability or acts.
 */
export const followedStaleItem: PullRequestInventoryItem = lastKnown({
  ...youRequestedChangesItem,
  number: 433,
  url: "https://github.com/pandeck/pandeck/pull/433",
  title: "Retry the gateway token refresh once",
  headBranch: "token-refresh-retry",
  author: "lee-novak",
  reviewRequested: false,
  updatedAt: NOW - 5 * HOUR,
  followed: {
    since: NOW - 30 * HOUR,
    reasons: ["review-requested", "reviewed"],
    unlisted: true,
  },
  stale: { observedAt: staleAgo(3 * HOUR), reason: "failed" },
});

/**
 * The browser's "following" case: one request still waiting on you, then the
 * pull requests you reviewed that only the follow keeps — one re-read, one
 * last-known, and a Forgejo one whose provider was not configured this build.
 */
export const followingInventory: PullRequestInventoryItem[] = [
  direct({ ...reviewRequestedItem, updatedAt: NOW - 20 * MIN }),
  followedItem,
  followedStaleItem,
  lastKnown({
    ...reviewRequestedItem,
    provider: "forgejo",
    repositoryKey: "pandeck/infra",
    repoWebUrl: "https://forge.example/pandeck/infra",
    number: 52,
    url: "https://forge.example/pandeck/infra/pulls/52",
    title: "Rotate the runner registration token",
    headBranch: "rotate-runner-token",
    author: "sam-ortiz",
    updatedAt: NOW - 9 * HOUR,
    followed: {
      since: NOW - 2 * 24 * HOUR,
      reasons: ["review-requested"],
      unlisted: true,
    },
    stale: { observedAt: staleAgo(9 * HOUR), reason: "unavailable" },
  }),
];

/* ------------------------------ whose turn -------------------------------- */

/**
 * The browser's "turns" case: a realistic inbox with pull requests in every
 * turn, as the inventory sends them. Times are relative to the REAL clock
 * (`staleAgo`), so rows read "20m" rather than a fixed date.
 */
const HEAD_NOW = "b7e4c2a19d3f5e6a8c0b1d2e3f4a5b6c7d8e9f01";
const HEAD_BEFORE = "1f0e9d8c7b6a5f4e3d2c1b0a9f8e7d6c5b4a3921";

function turnRow(
  overrides: Parameters<typeof pullRequest>[0],
): PullRequestInventoryItem {
  const number = overrides?.number ?? 0;
  return pullRequest({
    url: `https://github.com/pandeck/pandeck/pull/${number}`,
    headSha: HEAD_NOW,
    mine: false,
    worktreeId: undefined,
    sessionIds: [],
    taskIds: [],
    review: { changesRequested: false },
    ci: { state: "success", total: 9 },
    ...overrides,
  });
}

/** Your one review on a pull request, as the open list reports it. */
function reviewed(
  verdict: "approved" | "changes-requested" | "commented",
  commitSha: string,
  agoMs: number,
): PullRequestViewerReview {
  const entry = {
    id: `PRR_${verdict}_${commitSha.slice(0, 4)}`,
    submittedAt: staleAgo(agoMs),
    commitSha,
  };
  return verdict === "commented"
    ? { login: VIEWER, latest: { ...entry, verdict }, standing: null }
    : {
        login: VIEWER,
        latest: { ...entry, verdict },
        standing: { ...entry, verdict },
      };
}

const followedReview: PullRequestFollow = {
  since: staleAgo(30 * HOUR),
  reasons: ["review-requested", "reviewed"],
  unlisted: true,
};

export const turnInventory: PullRequestInventoryItem[] = [
  // Your turn: a first request, nothing of yours on it yet.
  turnRow({
    number: 452,
    title: "Show the merge method the repository allows",
    headBranch: "merge-methods",
    author: "sam-ortiz",
    reviewRequested: true,
    updatedAt: staleAgo(20 * MIN),
    ci: { state: "pending", total: 9 },
    viewerReview: { login: VIEWER, latest: null, standing: null },
  }),
  // Your turn: you asked for changes, the author pushed since.
  turnRow({
    number: 433,
    title: "Retry the gateway token refresh once",
    headBranch: "token-refresh-retry",
    author: "lee-novak",
    updatedAt: staleAgo(45 * MIN),
    review: { changesRequested: true, unresolvedThreads: 2 },
    viewerReview: reviewed("changes-requested", HEAD_BEFORE, 22 * HOUR),
    followed: followedReview,
  }),
  // Your turn: asked again after your comment-only review; CI is red.
  turnRow({
    number: 446,
    title: "Name the merge method in the success toast",
    headBranch: "merge-toast",
    author: "mia-schulz",
    reviewRequested: true,
    updatedAt: staleAgo(70 * MIN),
    ci: { state: "failure", total: 9 },
    viewerReview: reviewed("commented", HEAD_BEFORE, 26 * HOUR),
    followed: followedReview,
  }),
  // Your turn on Forgejo: you asked for changes on an earlier head. Forgejo
  // keeps the request through a review, so it is no re-request; the moved
  // head decides.
  turnRow({
    provider: "forgejo",
    repositoryKey: "pandeck/infra",
    repoWebUrl: "https://forge.example/pandeck/infra",
    number: 61,
    url: "https://forge.example/pandeck/infra/pulls/61",
    title: "Rotate the runner registration token",
    headBranch: "rotate-runner-token",
    author: "ari-kim",
    reviewRequested: true,
    updatedAt: staleAgo(3 * HOUR),
    review: { changesRequested: true },
    viewerReview: reviewed("changes-requested", HEAD_BEFORE, 20 * HOUR),
  }),
  // Yours: a reviewer requested changes.
  turnRow({
    number: 418,
    title: "Back off between provider retries",
    headBranch: "retry-backoff",
    author: VIEWER,
    mine: true,
    updatedAt: staleAgo(35 * MIN),
    review: { changesRequested: true, unresolvedThreads: 3 },
    worktreeId: featureWorktree.id,
  }),
  // Yours: CI failed and the base moved under it.
  turnRow({
    number: 425,
    title: "Keep the composer draft when a session is archived",
    headBranch: "keep-archived-drafts",
    author: VIEWER,
    mine: true,
    updatedAt: staleAgo(2 * HOUR),
    ci: { state: "failure", total: 9 },
    mergeable: false,
  }),
  // Their turn: your change request stands on this head.
  turnRow({
    number: 440,
    title: "Stream tool output into the transcript while it runs",
    headBranch: "stream-tool-output",
    author: "alex-chen",
    updatedAt: staleAgo(5 * HOUR),
    review: { changesRequested: true, unresolvedThreads: 4 },
    viewerReview: reviewed("changes-requested", HEAD_NOW, 5 * HOUR),
    followed: followedReview,
  }),
  // Their turn: yours, green, waiting for a reviewer.
  turnRow({
    number: 420,
    title: "Record interrupted peer turns without replaying admitted work",
    headBranch: "peer-turn-interruptions",
    author: VIEWER,
    mine: true,
    updatedAt: staleAgo(4 * HOUR),
    worktreeId: featureWorktree.id,
  }),
  // Waiting on CI: yours, nothing else in the way.
  turnRow({
    number: 450,
    title: "Cache repository capabilities per project",
    headBranch: "capability-cache",
    author: VIEWER,
    mine: true,
    updatedAt: staleAgo(8 * MIN),
    ci: { state: "pending", total: 9 },
  }),
  // Done for now: you approved this exact head.
  turnRow({
    number: 415,
    title: "Settle sessions when their worktree is retired",
    headBranch: "settle-on-retire",
    author: "ari-kim",
    updatedAt: staleAgo(90 * MIN),
    ci: { state: "pending", total: 9 },
    viewerReview: reviewed("approved", HEAD_NOW, 80 * MIN),
    followed: followedReview,
  }),
  // Other: team requests, nobody asked you directly.
  ...(
    [
      [430, "Bump vite from 7.3.1 to 7.3.2", "dependabot"],
      [427, "Translate the settings page into German", "mia-schulz"],
    ] as const
  ).map(([number, title, author]) =>
    turnRow({
      number,
      title,
      headBranch: `branch-${number}`,
      author,
      teamReviewRequests: ["web-devs"],
      updatedAt: staleAgo(number * MIN),
      viewerReview: { login: VIEWER, latest: null, standing: null },
    }),
  ),
  // Other: your own draft.
  turnRow({
    number: 409,
    title: "Show review threads inline in the diff",
    headBranch: "inline-threads",
    author: VIEWER,
    mine: true,
    draft: true,
    updatedAt: staleAgo(26 * HOUR),
    ci: { state: "failure", total: 9 },
  }),
  // Other: your review is unknown (a pending draft of yours hides it).
  turnRow({
    number: 438,
    title: "Drop the legacy worktree route",
    headBranch: "drop-legacy-route",
    author: "ari-kim",
    updatedAt: staleAgo(6 * HOUR),
    viewerReview: {
      login: VIEWER,
      standing: null,
      incomplete: "pending-draft",
    },
    followed: followedReview,
  }),
  // Other: a follow whose re-read failed, shown from its last-known record.
  lastKnown(
    turnRow({
      number: 401,
      title: "Tell revoked gateway clients to re-enroll",
      headBranch: "gateway-reenroll",
      author: "lee-novak",
      updatedAt: staleAgo(9 * HOUR),
      viewerReview: reviewed("approved", HEAD_BEFORE, 10 * HOUR),
      followed: followedReview,
      stale: { observedAt: staleAgo(3 * HOUR), reason: "failed" },
    }),
  ),
  // Cleanup: merged upstream, the checkout is still here.
  turnRow({
    number: 397,
    title: "Settle sessions when their worktree is retired",
    headBranch: "settle-on-retire",
    author: VIEWER,
    // A terminal pull request can no longer say whose it was.
    mine: false,
    state: "merged",
    updatedAt: staleAgo(2 * 24 * HOUR),
    worktreeId: featureWorktree.id,
    review: undefined,
    mergeable: undefined,
    capabilities: undefined,
    headSha: undefined,
    ci: { state: "success", total: 8 },
  }),
];

/* ------------------------------ replies to you ----------------------------- */

function replyOf(
  number: number,
  id: string,
  author: string,
  agoMs: number,
  kind: "discussion" | "issuecomment",
  seen = false,
): PullRequestReply {
  return {
    id,
    author,
    at: staleAgo(agoMs),
    url: `https://github.com/pandeck/pandeck/pull/${number}#${kind === "discussion" ? "discussion_r" : "issuecomment-"}${id.replace(/\D/g, "")}`,
    ...(seen ? { seen: true as const } : {}),
  };
}

function part(replies: PullRequestReply[]): PullRequestReplyPart {
  return { replies, count: replies.length };
}

const NONE: PullRequestReplyPart = part([]);

/**
 * #440, where your change request stands on this head ("their turn" before):
 * the author answered two of your review threads.
 */
export const repliedItem: PullRequestInventoryItem = turnRow({
  number: 440,
  title: "Keep the composer draft across reconnects",
  headBranch: "composer-draft",
  author: "ana-ruiz",
  updatedAt: staleAgo(12 * MIN),
  review: { changesRequested: true, unresolvedThreads: 2 },
  viewerReview: reviewed("changes-requested", HEAD_NOW, 5 * HOUR),
  followed: followedReview,
  viewerReplies: {
    login: VIEWER,
    threads: part([
      replyOf(440, "PRRC_1801", "ana-ruiz", 40 * MIN, "discussion"),
      replyOf(440, "PRRC_1802", "ana-ruiz", 12 * MIN, "discussion"),
    ]),
    comments: NONE,
  },
});

/**
 * #436, approved on this head, with more replies than the read lists: 57
 * found, the newest 50 listed, all read but the newest. The 7 older ones are
 * not listed and not read on this head: counted, read on GitHub, and marked by
 * Mark as read server-side.
 */
export const repliesCappedItem: PullRequestInventoryItem = turnRow({
  number: 436,
  title: "Split the session list projection by persona",
  headBranch: "split-session-projection",
  author: "lee-novak",
  updatedAt: staleAgo(8 * MIN),
  viewerReview: reviewed("approved", HEAD_NOW, 9 * HOUR),
  followed: followedReview,
  viewerReplies: {
    login: VIEWER,
    threads: {
      replies: Array.from({ length: 50 }, (_, n) =>
        replyOf(
          436,
          `PRRC_${2000 + n}`,
          n % 3 === 0 ? "lee-novak" : "mia-schulz",
          (8 + (49 - n) * 6) * MIN,
          "discussion",
          n < 49,
        ),
      ),
      count: 57,
      incomplete: "truncated",
    },
    comments: NONE,
  },
});

/**
 * The browser's "replies" case: a reply in your thread, a new top-level
 * comment, more replies than the read lists, a reply you already read (back to
 * its usual group), and evidence the provider could not prove (no claim either
 * way).
 */
export const repliesInventory: PullRequestInventoryItem[] = [
  repliedItem,
  // Your turn: a new top-level comment after you approved this head.
  turnRow({
    number: 415,
    title: "Drop the legacy worktree route",
    headBranch: "drop-legacy-route",
    author: "sam-ortiz",
    updatedAt: staleAgo(25 * MIN),
    viewerReview: reviewed("approved", HEAD_NOW, 3 * HOUR),
    followed: followedReview,
    viewerReplies: {
      login: VIEWER,
      threads: NONE,
      comments: part([
        replyOf(415, "IC_9021", "sam-ortiz", 25 * MIN, "issuecomment"),
      ]),
    },
  }),
  // Every LISTED reply read, 7 more found, unlisted and unread: still your
  // turn, and the row's action is Open on GitHub.
  turnRow({
    number: 433,
    title: "Retry the gateway handshake with backoff",
    headBranch: "gateway-backoff",
    author: "ana-ruiz",
    updatedAt: staleAgo(50 * MIN),
    viewerReview: reviewed("approved", HEAD_NOW, 7 * HOUR),
    followed: followedReview,
    viewerReplies: {
      login: VIEWER,
      threads: {
        replies: Array.from({ length: 50 }, (_, n) =>
          replyOf(
            433,
            `PRRC_${3000 + n}`,
            "ana-ruiz",
            (50 + (49 - n) * 5) * MIN,
            "discussion",
            true,
          ),
        ),
        count: 57,
        incomplete: "truncated",
      },
      comments: NONE,
    },
  }),
  // Read already, on this head: back to "you approved" (done for now).
  turnRow({
    number: 412,
    title: "Show the session's account in the header",
    headBranch: "session-account",
    author: "mia-schulz",
    updatedAt: staleAgo(2 * HOUR),
    viewerReview: reviewed("approved", HEAD_NOW, 4 * HOUR),
    followed: followedReview,
    viewerReplies: {
      login: VIEWER,
      threads: part([
        replyOf(412, "PRRC_1750", "mia-schulz", 2 * HOUR, "discussion", true),
      ]),
      comments: NONE,
    },
  }),
  // Unknown: a long thread the read could not see whole. No claim.
  turnRow({
    number: 410,
    title: "Batch the worktree status reads",
    headBranch: "batch-status",
    author: "lee-novak",
    updatedAt: staleAgo(3 * HOUR),
    viewerReview: reviewed("commented", HEAD_NOW, 6 * HOUR),
    followed: followedReview,
    viewerReplies: {
      login: VIEWER,
      threads: { replies: [], count: 0, incomplete: "truncated" },
      comments: NONE,
    },
  }),
];
