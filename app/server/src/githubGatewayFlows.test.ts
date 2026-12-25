/**
 * V4 (Task-1448, AC6): allowlist completeness. Every GitHub request the
 * in-scope flows make in client mode passes the REAL edge: the request is
 * encoded and decoded as on the wire, matched by `matchGithubApi`, answered by
 * a fake GitHub keyed by allowlist id, and the answer encoded and decoded
 * back. Expected: no request refused, and every allowlist id hit at least
 * once.
 *
 * V5 (Task-1566): the edge speaks gateway client 1.7, so a repository the
 * coverage does not hold, and an unscoped search, go through the same
 * allowlist with `credential: "pat"`; a covered one never carries the key.
 */
import { applyPatch, type PullRequestCard } from "@assistant/shared";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import {
  decodeGithubApiAnswer,
  decodeGithubApiRequest,
  encodeClientMessage,
  encodeGithubApiAnswer,
} from "./gateway/clientMethods.ts";
import {
  GITHUB_API_IDS,
  matchGithubApi,
  type GithubApiMatch,
} from "./gateway/githubApi.ts";
import type { WorktreeRow } from "./db/worktreeStore.ts";
import type { WorkflowRunRow, WorkflowStepRow } from "./db/workflowStore.ts";
import {
  githubActionsRun,
  githubActionsWorkflow,
  githubActionsWorkflowRunsPage,
  githubIssueComments,
  githubIssueState,
  githubPullRequestComments,
  githubPullRequestReviewComments,
  githubReviewRequestRepository,
  githubReviewRequests,
  githubTeamMembership,
  githubUserAccountId,
  githubWorkflowRepository,
  hostingProviderFor,
  repositoryCapabilitiesFor,
  setGithubMergeWaitForTests,
  type GitHostingProvider,
} from "./gitHosting.ts";
import { githubAnswerIsFrom } from "./githubClient.ts";
import {
  DELETE_REF,
  MARK_READY,
  WATCH_USER,
} from "./githubGraphqlDocuments.ts";
import { PULL_REQUEST_COMMENTS } from "./githubPullRequestCommentEvidence.ts";
import {
  GITHUB_ISSUE_STATE,
  GithubIssueRefusal,
} from "./githubIssueEvidence.ts";
import { GITHUB_ISSUE_COMMENTS } from "./githubIssueCommentEvidence.ts";
import {
  GITHUB_REVIEW_REQUESTS,
  GITHUB_REVIEW_REQUEST_REPOSITORY,
} from "./githubReviewRequestEvidence.ts";
import { resolveGithubLinkedIssues } from "./githubLinkedIssues.ts";
import {
  githubConfigForRepo,
  githubConfigForUnscopedSearch,
  updateGithubSettings,
} from "./githubSettings.ts";
import { resetPendingMergesForTests } from "./pendingMerges.ts";
import {
  createPullRequestCard,
  resetPullRequestCardsStoreForTests,
} from "./pullRequestCards.ts";
import {
  runPullRequestCardAction,
  type PullRequestActionOperations,
} from "./pullRequestActions.ts";
import {
  resetPullRequestWatcherForTests,
  setPullRequestWatcherProviderResolverForTests,
  sweepPullRequestWatcherForTests,
} from "./pullRequestWatcher.ts";
import { resolvePushLinks } from "./pushLinks.ts";
import {
  githubGatewayConfigFor,
  installRemoteGithub,
  type RemoteGithubHandle,
} from "./remoteGithub.ts";
import { reserveWorktreeForRemoval } from "./session/sessionRunLease.ts";
import { searchTickets } from "./ticketSearch.ts";
import { githubWatchPullRequestChecksTool } from "./tools/github/githubTools.ts";
import {
  CI_OBSERVATION_OPERATION_ID,
  operationIdempotencyKey,
  PUBLISH_PULL_REQUEST_OPERATION_ID,
} from "./workflow/codeDeliveryRecipe.ts";
import {
  createCiObservationOperation,
  createPublishPullRequestOperation,
} from "./workflow/deliveryOperations.ts";
import type { WorkflowStepContext } from "./workflow/executors.ts";

/** A commit id as GitHub answers it: lowercase 40-hex. */
const HEAD = "0123456789abcdef0123456789abcdef01234567";
const MERGE_UUID = "6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f";
const OID_PATH = /\/commits\/([^/]+)\//;

// --- the fake edge and the fake GitHub -------------------------------------

const hits = new Map<string, number>();
/**
 * The GitHub write tools' ids (Task-1450): those tools send them, never the
 * flows here, so a flow that sends one fails. Their V2 inventory
 * (`tools/github/githubWritesGateway.test.ts`) hits each.
 */
const WRITE_TOOL_IDS = new Set<(typeof GITHUB_API_IDS)[number]>([
  "user.get",
  "pulls.reviewCreate",
  "pulls.commentReply",
  "pulls.reviewersSet",
  "issues.assignees",
  "issues.create",
  "issues.update",
  "issues.labelsAdd",
  "issues.labelRemove",
  "repo.labels",
  "branches.get",
  "actions.job",
  "actions.rerun",
  "graphql.reviewThread",
  "graphql.resolveThread",
  "graphql.unresolveThread",
]);
/**
 * Ids added after Task-1450 that the pull-request provider sends: the reply
 * Watch's review comment pages and the comment Watch's username read, each
 * hit by its own flow below; a write tool's id the provider now also
 * sends, the workflow run read (`githubActionsRun`); and the workflow
 * Watch's file read and run pages (`githubActionsWorkflow`,
 * `githubActionsWorkflowRunsPage`).
 */
const LATER_PROVIDER_IDS = new Set<(typeof GITHUB_API_IDS)[number]>([
  "pulls.reviewComments",
  "graphql.watchUser",
  "actions.run",
  "actions.workflow",
  "actions.workflowRuns",
]);
const refusals: string[] = [];
/** Each admitted request: its repository path and whether it asked for the PAT. */
const sent: Array<{ id: string; path: string; pat: boolean }> = [];
/** Each admitted request's query string, as the edge rebuilt it. */
const searches: string[] = [];
const oidPaths: string[] = [];
let login = "octo-user";
/** When set, `/user/teams` answers under this login (an account switch). */
let teamsLogin: string | undefined;

interface FakePull {
  number: number;
  state: "open" | "closed";
  merged: boolean;
  draft: boolean;
  base: string;
  body: string;
}
const pulls = new Map<number, FakePull>();
let nextNumber = 7;

const headBranchOf = (number: number) => `feature/n${number}`;

function pullOf(number: number): FakePull {
  let pull = pulls.get(number);
  if (!pull) {
    pull = {
      number,
      state: "open",
      merged: false,
      draft: false,
      base: "main",
      body: "",
    };
    pulls.set(number, pull);
  }
  return pull;
}

function pullJson(pull: FakePull) {
  return {
    number: pull.number,
    title: `Pull ${pull.number}`,
    state: pull.state,
    draft: pull.draft,
    merged: pull.merged,
    merged_at: pull.merged ? "2026-11-30T10:00:00Z" : null,
    mergeable: true,
    node_id: `PR_${pull.number}`,
    body: pull.body,
    html_url: `https://github.com/acme/web/pull/${pull.number}`,
    user: { login },
    head: {
      ref: headBranchOf(pull.number),
      sha: HEAD,
      repo: { full_name: "acme/web", node_id: "R_1" },
    },
    base: { ref: pull.base, repo: { full_name: "acme/web" } },
  };
}

type Answer = [status: number, body: unknown, headers?: Record<string, string>];

const pullNumber = (path: string) => Number(/\/pulls\/(\d+)/.exec(path)![1]);

function linkTo(path: string, page: number): Record<string, string> {
  return {
    link: `<https://api.github.com${path}?per_page=100&page=${page}>; rel="next"`,
  };
}

/**
 * One page of a comment Watch's general comment list: 101 comments, IDs
 * past 32 bits, written in turn by a User, a Bot and a deleted account.
 */
function generalComments(variables: Record<string, unknown>) {
  const from = variables.after === null ? 0 : 100;
  const count = from === 0 ? 100 : 1;
  return {
    data: {
      repository: {
        nameWithOwner: `${String(variables.owner)}/${String(variables.name)}`,
        pullRequest: {
          id: `PR_${String(variables.number)}`,
          number: variables.number,
          comments: {
            totalCount: 101,
            pageInfo: {
              hasNextPage: from === 0,
              endCursor: from === 0 ? "Y3Vyc29yOnYyOpK5" : null,
            },
            nodes: Array.from({ length: count }, (_, i) => {
              const n = from + i;
              return {
                fullDatabaseId: String(4_294_967_296 + n),
                createdAt: "2026-11-30T09:30:00Z",
                author:
                  n % 3 === 0
                    ? { __typename: "User", databaseId: 500 + n }
                    : n % 3 === 1
                      ? { __typename: "Bot" }
                      : null,
              };
            }),
          },
        },
      },
    },
  };
}

/**
 * An issue Watch's state read: number 8 is a pull request (only its type
 * comes back), any other number a closed issue of the repository asked for.
 */
function issueState(variables: Record<string, unknown>) {
  const repo = `${String(variables.owner)}/${String(variables.name)}`;
  return {
    data: {
      repository: {
        nameWithOwner: repo,
        issueOrPullRequest:
          variables.number === 8
            ? { __typename: "PullRequest" }
            : {
                __typename: "Issue",
                id: `I_${String(variables.number)}`,
                number: variables.number,
                state: "CLOSED",
                repository: { nameWithOwner: repo },
              },
      },
    },
  };
}

/**
 * An issue comment Watch's list page: number 8 is a pull request (only its
 * type comes back), any other number a closed issue of the repository asked
 * for with the general comment pages' 101 comments.
 */
function issueComments(variables: Record<string, unknown>) {
  const answer = issueState(variables);
  const node = answer.data.repository.issueOrPullRequest;
  if (node.__typename !== "Issue") return answer;
  const comments =
    generalComments(variables).data.repository.pullRequest.comments;
  return {
    data: {
      repository: {
        ...answer.data.repository,
        issueOrPullRequest: { ...node, comments },
      },
    },
  };
}

/** The review request scan without Team fields, as a Me Watch sends it. */
const DIRECT_REVIEW_REQUESTS = GITHUB_REVIEW_REQUESTS.replace(
  " ... on Team{databaseId}",
  "",
);
/** Every review request scan document upstream answered, in order. */
const reviewRequestDocs: string[] = [];

/**
 * A review request Watch's repository preview and scan pages: 101 open
 * pull requests over two pages; the first asks User 7, Team 7 and a Bot
 * (Team 7 by its type alone without Team fields).
 */
function reviewRequests(query: string, variables: Record<string, unknown>) {
  const repository = {
    id: "R_kgDOFlows",
    nameWithOwner: `${String(variables.owner)}/${String(variables.name)}`,
  };
  if (query === GITHUB_REVIEW_REQUEST_REPOSITORY)
    return { data: { repository } };
  reviewRequestDocs.push(query === DIRECT_REVIEW_REQUESTS ? "direct" : "full");
  const from = variables.after === null ? 0 : 100;
  const count = from === 0 ? 100 : 1;
  return {
    data: {
      repository: {
        ...repository,
        pullRequests: {
          totalCount: 101,
          pageInfo: {
            hasNextPage: from === 0,
            endCursor: from === 0 ? "Y3Vyc29yOnYyOpK5" : null,
          },
          nodes: Array.from({ length: count }, (_, i) => {
            const number = from + i + 1;
            const nodes =
              number === 1
                ? [
                    { __typename: "User", databaseId: 7 },
                    query === DIRECT_REVIEW_REQUESTS
                      ? { __typename: "Team" }
                      : { __typename: "Team", databaseId: 7 },
                    { __typename: "Bot" },
                  ].map((requestedReviewer, k) => ({
                    id: `RR_${k}`,
                    requestedReviewer,
                  }))
                : [];
            return {
              id: `PR_${number}`,
              number,
              state: "OPEN",
              reviewRequests: {
                totalCount: nodes.length,
                pageInfo: { hasNextPage: false },
                nodes,
              },
            };
          }),
        },
      },
    },
  };
}

function graphqlQuery(query: string, variables: Record<string, unknown>) {
  if (
    query === GITHUB_REVIEW_REQUEST_REPOSITORY ||
    query === GITHUB_REVIEW_REQUESTS ||
    query === DIRECT_REVIEW_REQUESTS
  )
    return reviewRequests(query, variables);
  if (query === PULL_REQUEST_COMMENTS) return generalComments(variables);
  if (query === GITHUB_ISSUE_COMMENTS) return issueComments(variables);
  if (query === GITHUB_ISSUE_STATE) return issueState(variables);
  if (query.includes("reviewThreads"))
    return {
      data: {
        repository: {
          pullRequest: {
            body: "The description",
            createdAt: "2026-11-30T09:00:00Z",
            headRefOid: HEAD,
            author: { login },
            assignees: { nodes: [] },
            reviewRequests: { nodes: [] },
            comments: { totalCount: 0, nodes: [] },
            reviews: { totalCount: 0, nodes: [] },
            reviewThreads: {
              totalCount: 1,
              nodes: [
                {
                  id: "T1",
                  isResolved: false,
                  isOutdated: false,
                  path: "src/a.ts",
                  line: 3,
                  originalLine: 3,
                  comments: {
                    totalCount: 1,
                    nodes: [
                      {
                        databaseId: 5,
                        author: { login: "ada" },
                        body: "Why?",
                        createdAt: "2026-11-30T09:30:00Z",
                        url: "https://github.com/acme/web/pull/7#discussion_r5",
                      },
                    ],
                  },
                },
              ],
            },
          },
        },
      },
    };
  if (/\bviewer\b/.test(query))
    return {
      data: {
        viewer: { login },
        repository: {
          pullRequests: {
            nodes: [
              {
                number: 9,
                title: "Pull 9",
                url: "https://github.com/acme/web/pull/9",
                isDraft: false,
                updatedAt: "2026-11-30T09:00:00Z",
                mergeable: "MERGEABLE",
                headRefName: headBranchOf(9),
                headRefOid: HEAD,
                baseRefName: "main",
                author: { login: "someone" },
                // More requests than listed: settled by the paged REST list.
                reviewRequests: {
                  totalCount: 150,
                  nodes: [{ requestedReviewer: { login: "someone-else" } }],
                },
                latestOpinionatedReviews: { nodes: [] },
                commits: { nodes: [{ commit: { oid: HEAD } }] },
              },
            ],
          },
        },
      },
    };
  // Branch statuses: one `bN` alias per branch, one `cN` per commit.
  const repository: Record<string, unknown> = {};
  for (const key of Object.keys(variables)) {
    if (/^b\d+$/.test(key))
      repository[key] = { nodes: [], pageInfo: { hasNextPage: false } };
    if (/^c\d+$/.test(key)) repository[key] = null;
  }
  return { data: { repository } };
}

function github(match: GithubApiMatch, body: unknown): Answer {
  const query = new URLSearchParams(match.search);
  const page = Number(query.get("page") ?? "1");
  const input = (body ?? {}) as Record<string, unknown>;
  switch (match.id) {
    case "repo.get":
      return [
        200,
        {
          id: 4_001,
          node_id: "R_kgDOFlows",
          full_name: "acme/web",
          default_branch: "main",
          allow_squash_merge: true,
          allow_merge_commit: true,
          allow_rebase_merge: true,
          delete_branch_on_merge: false,
        },
      ];
    case "pulls.list": {
      const state = query.get("state");
      const head = query.get("head");
      const base = query.get("base");
      const listed = [...pulls.values()].filter(
        (pull) =>
          (state === "all" || pull.state === state) &&
          (!head || head === `acme:${headBranchOf(pull.number)}`) &&
          (!base || base === pull.base),
      );
      return [200, listed.map(pullJson)];
    }
    case "pulls.create": {
      const pull = pullOf(nextNumber++);
      pull.draft = input.draft === true;
      pull.base = String(input.base);
      return [201, pullJson(pull)];
    }
    case "pulls.get":
      return [200, pullJson(pullOf(pullNumber(match.path)))];
    case "pulls.update": {
      const pull = pullOf(pullNumber(match.path));
      if (input.state === "closed") pull.state = "closed";
      if (typeof input.base === "string") pull.base = input.base;
      if (typeof input.body === "string") pull.body = input.body;
      return [200, pullJson(pull)];
    }
    case "pulls.merge":
      expect(input.sha).toBe(HEAD);
      return [
        202,
        {
          status: "pending",
          details: {
            uuid: MERGE_UUID,
            merge_method: input.merge_method,
            merge_action: "direct_merge",
            expected_head_sha: HEAD,
            message: "Merge request enqueued.",
          },
        },
      ];
    case "pulls.mergeStatus": {
      const pull = pullOf(pullNumber(match.path));
      pull.merged = true;
      pull.state = "closed";
      return [200, { status: "merged", details: { uuid: MERGE_UUID } }];
    }
    case "pulls.reviewers":
      // A full first page, then the rest.
      return [
        200,
        {
          users:
            page === 1
              ? Array.from({ length: 100 }, (_, i) => ({ login: `user-${i}` }))
              : [{ login }],
          teams: [],
        },
      ];
    case "pulls.reviews":
      return page === 1
        ? [
            200,
            [
              {
                id: 1,
                user: { login: "ada" },
                state: "CHANGES_REQUESTED",
                submitted_at: "2026-11-30T08:00:00Z",
              },
            ],
            linkTo(match.path, 2),
          ]
        : [
            200,
            [
              {
                id: 2,
                user: { login: "ada" },
                state: "APPROVED",
                submitted_at: "2026-11-30T09:00:00Z",
              },
            ],
          ];
    case "pulls.reviewComments": {
      // A full first page of originals, then one reply to the first.
      const pullUrl = `https://api.github.com${match.path.replace(/\/comments$/, "")}`;
      const of = (id: number, parent?: number) => ({
        id,
        user: { id: 500 + (id % 2), login },
        body: "fake",
        path: "src/a.ts",
        created_at: "2026-11-30T09:30:00Z",
        pull_request_url: pullUrl,
        html_url: `https://github.com/acme/web/pull/7#discussion_r${id}`,
        ...(parent !== undefined ? { in_reply_to_id: parent } : {}),
      });
      return page === 1
        ? [
            200,
            Array.from({ length: 100 }, (_, i) => of(i + 1)),
            linkTo(match.path, 2),
          ]
        : [200, [of(101, 1)]];
    }
    case "stacks.get":
      return [200, { pull_requests: [{ number: 7, state: "open" }] }];
    case "checks.runs":
      oidPaths.push(match.path);
      return [
        200,
        {
          total_count: 1,
          check_runs: [
            {
              id: 91,
              name: "test",
              status: "completed",
              conclusion: "success",
              html_url: "https://github.com/acme/web/runs/91",
              details_url: "https://github.com/acme/web/runs/91",
            },
          ],
        },
      ];
    case "checks.status":
      oidPaths.push(match.path);
      return [200, { state: "success", total_count: 0, statuses: [] }];
    case "refs.delete":
      return [204, null];
    case "issues.get":
      return [
        200,
        {
          number: 5,
          title: "Fix it",
          state: "open",
          html_url: "https://github.com/acme/web/issues/5",
        },
      ];
    case "issues.comment":
      return [
        201,
        { html_url: "https://github.com/acme/web/pull/13#issuecomment-1" },
      ];
    case "user.teams":
      return [200, [{ id: 11, slug: "core", organization: { login: "acme" } }]];
    case "user.installations":
      return page === 1
        ? [
            200,
            {
              installations: [
                {
                  id: 1,
                  account: { login: "acme" },
                  repository_selection: "all",
                },
              ],
            },
            linkTo("/user/installations", 2),
          ]
        : [
            200,
            {
              installations: [
                {
                  id: 2,
                  account: { login: "beta" },
                  repository_selection: "selected",
                },
              ],
            },
          ];
    case "user.installationRepos":
      return page === 1
        ? [
            200,
            { repositories: [{ full_name: "beta/one" }] },
            linkTo(match.path, 2),
          ]
        : [200, { repositories: [{ full_name: "beta/two" }] }];
    case "search.issues":
      return [
        200,
        {
          items: [
            {
              number: 5,
              title: "Fix it",
              state: "open",
              html_url: "https://github.com/acme/web/issues/5",
              repository_url: "https://api.github.com/repos/acme/web",
              updated_at: "2026-11-30T09:00:00Z",
            },
          ],
        },
      ];
    case "graphql.query":
      return [
        200,
        graphqlQuery(
          String(input.query),
          (input.variables ?? {}) as Record<string, unknown>,
        ),
      ];
    case "graphql.markReady": {
      expect(input.query).toBe(MARK_READY);
      const number = Number(
        /^PR_(\d+)$/.exec(String((input.variables as { id: string }).id))![1],
      );
      pullOf(number).draft = false;
      return [
        200,
        {
          data: {
            markPullRequestReadyForReview: {
              pullRequest: { title: `Pull ${number}` },
            },
          },
        },
      ];
    }
    case "graphql.deleteRef":
      expect(input.query).toBe(DELETE_REF);
      return [200, { data: { updateRefs: { clientMutationId: null } } }];
    case "graphql.watchUser": {
      expect(input.query).toBe(WATCH_USER);
      const { login: named } = input.variables as { login: string };
      return [
        200,
        { data: { user: { login: named.toLowerCase(), databaseId: 9_001 } } },
      ];
    }
    case "actions.run": {
      const [, owner, repo, id] =
        /^\/repos\/([^/]+)\/([^/]+)\/actions\/runs\/(\d+)$/.exec(match.path)!;
      return [
        200,
        {
          id: Number(id),
          node_id: "WFR_kwLOFlows",
          name: "CI",
          status: "completed",
          conclusion: "timed_out",
          run_attempt: 3,
          html_url: `https://github.com/${owner}/${repo}/actions/runs/${id}`,
          repository: {
            id: 4_001,
            node_id: "R_kgDOFlows",
            full_name: `${owner}/${repo}`,
          },
        },
      ];
    }
    case "actions.workflow": {
      const [, owner, repo, file] =
        /^\/repos\/([^/]+)\/([^/]+)\/actions\/workflows\/([^/]+)$/.exec(
          match.path,
        )!;
      return [
        200,
        {
          id: 3_160,
          node_id: "W_kwDOFlows",
          name: "CI",
          path: `.github/workflows/${file}`,
          state: "active",
          url: `https://api.github.com/repos/${owner}/${repo}/actions/workflows/3160`,
        },
      ];
    }
    case "actions.workflowRuns": {
      const [, owner, repo] =
        /^\/repos\/([^/]+)\/([^/]+)\/actions\/workflows\/3160\/runs$/.exec(
          match.path,
        )!;
      // 150 runs, numbered 150 down to 1: 100 on page 1, 50 on page 2.
      const from = (page - 1) * 100;
      const rows = Array.from({ length: Math.min(100, 150 - from) }, (_, i) => {
        const number = 150 - from - i;
        return {
          id: 7_000_000_000 + number,
          node_id: `WFR_flows${number}`,
          run_number: number,
          run_attempt: 1,
          status: "completed",
          conclusion: "failure",
          workflow_id: 3_160,
          path: ".github/workflows/ci.yml",
          html_url: `https://github.com/${owner}/${repo}/actions/runs/${7_000_000_000 + number}`,
          repository: {
            id: 4_001,
            node_id: "R_kgDOFlows",
            full_name: `${owner}/${repo}`,
          },
        };
      });
      return [
        200,
        { total_count: 150, workflow_runs: rows },
        page === 1
          ? {
              link: `<https://api.github.com/repositories/4001/actions/workflows/3160/runs?per_page=100&page=2>; rel="next", <https://api.github.com/repositories/4001/actions/workflows/3160/runs?per_page=100&page=2>; rel="last"`,
            }
          : {},
      ];
    }
    case "user.get":
    case "pulls.reviewCreate":
    case "pulls.commentReply":
    case "pulls.reviewersSet":
    case "issues.assignees":
    case "issues.create":
    case "issues.update":
    case "issues.labelsAdd":
    case "issues.labelRemove":
    case "repo.labels":
    case "branches.get":
    case "actions.job":
    case "actions.rerun":
    case "graphql.reviewThread":
    case "graphql.resolveThread":
    case "graphql.unresolveThread":
      throw new Error(
        `${match.id} is a write tool's request, not a pull-request flow's`,
      );
  }
}

let handle: RemoteGithubHandle;

beforeAll(async () => {
  // No PAT: everything below can only have gone through the gateway.
  updateGithubSettings({ enabled: true, clearToken: true });
  setGithubMergeWaitForTests({ delaysMs: [1], pause: async () => true });
  handle = installRemoteGithub(
    {
      async call(request) {
        let decoded;
        try {
          decoded = decodeGithubApiRequest(encodeClientMessage(request));
        } catch {
          refusals.push(`invalid ${JSON.stringify(request)}`);
          return { ok: false, code: "invalid_params" };
        }
        const match = matchGithubApi(decoded);
        if (!match) {
          refusals.push(
            `${decoded.method} ${decoded.path}?${new URLSearchParams(decoded.query).toString()} ${decoded.body?.text ?? ""}`,
          );
          return { ok: false, code: "github_not_allowed" };
        }
        hits.set(match.id, (hits.get(match.id) ?? 0) + 1);
        sent.push({
          id: match.id,
          path: match.path,
          pat: decoded.credential === "pat",
        });
        searches.push(match.search);
        const [status, body, headers = {}] = github(match, decoded.body?.value);
        return {
          ok: true,
          answer: decodeGithubApiAnswer(
            encodeGithubApiAnswer({
              status,
              headers,
              body: body === null ? "" : JSON.stringify(body),
              login:
                match.id === "user.teams" && teamsLogin ? teamsLogin : login,
            }),
          ),
        };
      },
    },
    { limits: { refreshMs: 1e9, disconnectedRefreshMs: 1e9 } },
  );
  handle.connected(true);
  // The coverage read: an `all` installation and a `selected` one, each listed
  // over two pages.
  await vi.waitFor(() => {
    if (!githubGatewayConfigFor("beta", "two"))
      throw new Error("the coverage read has not completed");
  });
});

afterAll(() => {
  handle.uninstall();
  setGithubMergeWaitForTests();
  resetPendingMergesForTests();
  resetPullRequestWatcherForTests();
  resetPullRequestCardsStoreForTests();
});

function provider(): GitHostingProvider {
  const config = githubConfigForRepo("acme", "web");
  expect(config && "gateway" in config).toBe(true);
  return hostingProviderFor(
    { service: "github", owner: "acme", repo: "web" },
    undefined,
    config!,
  );
}

// --- the flows --------------------------------------------------------------

test("the coverage read covers the `all` owner and both pages of the `selected` one", () => {
  expect(githubGatewayConfigFor("acme", "anything")).not.toBeNull();
  expect(githubGatewayConfigFor("beta", "one")).not.toBeNull();
  expect(githubGatewayConfigFor("beta", "two")).not.toBeNull();
  expect(githubGatewayConfigFor("beta", "three")).toBeNull();
});

test("create (draft and not), update body, retarget, mark ready", async () => {
  const hosted = provider();
  const draft = await hosted.createPullRequest({
    title: "Draft",
    head: "feature/n7",
    base: "main",
    draft: true,
  });
  const ready = await hosted.createPullRequest({
    title: "Ready",
    head: "feature/n8",
    base: "main",
  });
  expect([draft.number, ready.number]).toEqual([7, 8]);
  await hosted.editPullRequestBody(8, "New body");
  await hosted.retargetPullRequest(8, "release");
  expect(await hosted.pullRequestBody(8)).toBe("New body");
  await hosted.markPullRequestReady(7);
  expect(pullOf(7).draft).toBe(false);
});

test("finish merge with and without delete, polled at least once", async () => {
  const hosted = provider();
  const deleted = await hosted.mergePullRequest(11, {
    method: "squash",
    deleteBranch: true,
    expectedHeadSha: HEAD,
  });
  expect(deleted).toMatchObject({ outcome: "merged", branchDeleted: true });
  const kept = await hosted.mergePullRequest(12, {
    method: "merge",
    expectedHeadSha: HEAD,
  });
  expect(kept).toMatchObject({ outcome: "merged", branchDeleted: false });
  expect(await hosted.mergeRequestStatus!(12, MERGE_UUID)).toEqual({
    status: "merged",
  });
});

test("close with comment and delete", async () => {
  const result = await provider().closePullRequest(13, {
    expectedHeadSha: HEAD,
    comment: "Superseded.",
    deleteBranch: true,
  });
  expect(result).toMatchObject({ closed: true, branchDeleted: true });
});

test("conversation, threads, open pulls with teams, branch statuses in two chunks, stacks", async () => {
  const hosted = provider();
  expect((await hosted.pullRequestConversation(7)).threads).toHaveLength(1);
  await hosted.pullRequestConversation(7, { threadsOnly: true });
  const open = await hosted.listOpenPullRequests();
  expect(open?.find((pull) => pull.number === 9)?.reviewRequested).toBe(true);
  const before = hits.get("graphql.query") ?? 0;
  const statuses = await hosted.branchStatuses!(
    Array.from({ length: 11 }, (_, i) => ({
      branch: `feature/b${i}`,
      headSha: HEAD,
    })),
  );
  expect(statuses).toHaveLength(11);
  expect((hits.get("graphql.query") ?? 0) - before).toBe(2);
  expect(await hosted.stackMembers!(3)).toEqual({
    number: 3,
    members: [{ number: 7, state: "open" }],
  });
});

test("ciStatus and refChecks with an uppercase oid ask for it lowercase", async () => {
  const hosted = provider();
  await hosted.ciStatus(HEAD.toUpperCase());
  expect((await hosted.refChecks(HEAD.toUpperCase())).state).toBe("success");
  expect(oidPaths.length).toBeGreaterThan(0);
  for (const path of oidPaths)
    expect(OID_PATH.exec(path)?.[1]).toMatch(/^[0-9a-f]{40}$/);
});

test("capabilities, reviewers and reviews paging", async () => {
  const hosted = provider();
  expect(
    await repositoryCapabilitiesFor(hosted, { fresh: true }),
  ).toMatchObject({ defaultBranch: "main" });
  // The later approval on page 2 withdraws page 1's objection.
  expect(await hosted.pullRequestReview(7)).not.toBeNull();
});

// --- Workflow code delivery -------------------------------------------------

const WORKTREE: WorktreeRow = {
  id: "wt-gateway",
  projectId: "project-one",
  mainRepoRoot: "/repo/main",
  path: "/repo/run",
  branch: headBranchOf(15),
  baseBranch: "main",
  baseCommit: "c".repeat(40),
  status: "active",
  mergeStateJson: null,
  createdAt: 1,
  updatedAt: 1,
  removedAt: null,
};

const RUN: WorkflowRunRow = {
  id: 31,
  taskId: 371,
  projectId: WORKTREE.projectId,
  recipeId: "code-delivery",
  recipeVersion: 4,
  worktreeId: WORKTREE.id,
  branch: WORKTREE.branch,
  lifecycle: "active",
  maxIterations: 3,
  maxReviewPasses: 1,
  createdAt: 1,
  updatedAt: 1,
};

function stepContext(
  operation:
    | typeof CI_OBSERVATION_OPERATION_ID
    | typeof PUBLISH_PULL_REQUEST_OPERATION_ID,
  reviewedHeadCommit: string,
): WorkflowStepContext {
  const step: WorkflowStepRow = {
    id: 41,
    runId: RUN.id,
    kind: "host-operation",
    payload: {
      operation,
      idempotencyKey: operationIdempotencyKey(RUN.id, operation, 40),
      reviewedHeadCommit,
    },
    status: "running",
    executor: { kind: "operation", id: operation },
    attempt: 1,
    predecessorId: 40,
    createdAt: 1,
    updatedAt: 1,
  };
  return { run: RUN, step, actor: { kind: "system" } };
}

function inspection(head: string) {
  return {
    worktree: () => WORKTREE,
    branch: async () => WORKTREE.branch,
    status: async () => "",
    head: async () => head,
  };
}

const WORKFLOW_CARD: PullRequestCard = {
  renderKind: "pullRequest",
  id: "pr-gateway",
  sessionId: "implementer-session",
  status: "open",
  provider: "github",
  number: 15,
  url: "https://github.com/acme/web/pull/15",
  title: "Task-371",
  headBranch: WORKTREE.branch,
  baseBranch: "main",
  warnings: [],
  worktreeId: WORKTREE.id,
  draft: true,
  createdAt: 1,
  updatedAt: 1,
};

test("Workflow code delivery: CI observation on an uppercase reviewed head, then detail and mark ready", async () => {
  const upper = HEAD.toUpperCase();
  const before = oidPaths.length;
  const observe = createCiObservationOperation({
    ...inspection(upper),
    push: async () => ({
      status: "pushed",
      forced: false,
      setUpstream: true,
      output: "pushed",
    }),
    cards: () => [WORKFLOW_CARD],
    card: () => WORKFLOW_CARD,
    provider: async () => provider(),
  });
  const observed = await observe.execute(
    stepContext(CI_OBSERVATION_OPERATION_ID, upper),
  );
  expect(observed.payload).toMatchObject({ outcome: "green" });
  expect(oidPaths.length).toBeGreaterThan(before);
  for (const path of oidPaths.slice(before))
    expect(OID_PATH.exec(path)?.[1]).toBe(HEAD);

  pullOf(15).draft = true;
  let card = WORKFLOW_CARD;
  const publish = createPublishPullRequestOperation({
    ...inspection(HEAD),
    push: async () => ({
      status: "up-to-date",
      forced: false,
      setUpstream: false,
      output: "",
    }),
    cards: () => [card],
    card: () => card,
    beginCard: async () => {
      throw new Error("must not create another card");
    },
    provider: async () => provider(),
    updateCard: (_id, patch) => (card = applyPatch(card, patch)),
  });
  const published = await publish.execute(
    stepContext(PUBLISH_PULL_REQUEST_OPERATION_ID, HEAD),
  );
  expect(published.status).toBe("completed");
  expect(pullOf(15).draft).toBe(false);
});

// --- push links, card actions, the watcher ----------------------------------

test("push links find the branch's pull request", async () => {
  const links = await resolvePushLinks(
    "server",
    {
      status: "pushed",
      repoRoot: "/repo/main",
      remote: "origin",
      branch: "HEAD",
      publishedBranch: headBranchOf(7),
      forced: false,
      setUpstream: false,
      output: "",
    },
    { provider: async () => provider() },
  );
  expect(links?.pullRequest?.number).toBe(7);
});

test("a PR card merge goes through the gateway provider", async () => {
  pullOf(14);
  const worktree: WorktreeRow = {
    ...WORKTREE,
    id: "wt-card",
    branch: headBranchOf(14),
  };
  const card = createPullRequestCard(
    {
      sessionId: "session-1",
      status: "open",
      title: "Pull 14",
      headBranch: headBranchOf(14),
      baseBranch: "main",
      provider: "github",
      number: 14,
      url: "https://github.com/acme/web/pull/14",
      worktreeId: worktree.id,
    },
    {
      repoRoot: "/repo/main",
      sessionKind: "developer",
      sessionId: "session-1",
      headBranch: headBranchOf(14),
      baseBranch: "main",
      draft: false,
    },
  );
  const operations: PullRequestActionOperations = {
    resolveProvider: async () => provider(),
    worktreeRow: async () => worktree,
    mainRow: async () => ({ ...worktree, id: "main:proj", path: "/repo/main" }),
    sync: async () => "updated",
    refreshBase: async () => "refreshed-base-oid",
    branchContained: async () => true,
    removeWorktree: async () => {},
    pushBranch: async () => ({ status: "pushed" }),
    headCommit: async () => HEAD,
    sessionSettleBlocker: async () => undefined,
    reserveWorktreeForRemoval,
    liveSessionsForWorktree: () => [],
    settleWorktreeSessions: () => {},
  };
  const { card: merged } = await runPullRequestCardAction(
    card.id,
    "merge",
    { mergeMethod: "squash", expectedBaseBranch: "main" },
    operations,
  );
  expect(merged.status).toBe("merged");
});

test("one watcher poll reads the card's pull request through the gateway", async () => {
  const before = hits.get("pulls.get") ?? 0;
  createPullRequestCard(
    {
      sessionId: "session-1",
      status: "open",
      title: "Pull 7",
      headBranch: headBranchOf(7),
      baseBranch: "main",
      provider: "github",
      number: 7,
      url: "https://github.com/acme/web/pull/7",
    },
    {
      repoRoot: "/repo/watched",
      sessionKind: "developer",
      sessionId: "session-1",
      headBranch: headBranchOf(7),
      baseBranch: "main",
      draft: false,
    },
  );
  setPullRequestWatcherProviderResolverForTests(async () => provider());
  await sweepPullRequestWatcherForTests();
  expect(hits.get("pulls.get") ?? 0).toBeGreaterThan(before);
});

// --- linked issues, ticket search, the watch tool ---------------------------

test("linked issues and ticket search (text, empty, ref, two repositories near the cap)", async () => {
  const issues = await resolveGithubLinkedIssues(githubConfigForRepo, [
    "acme/web#5",
  ]);
  expect(issues.map((issue) => issue.ref)).toEqual(["acme/web#5"]);
  const configs = {
    forRepo: githubConfigForRepo,
    unscoped: githubConfigForUnscopedSearch(),
  };
  const search = (q: string, repos: string[]) =>
    searchTickets({ q, jiraProjects: [], repos }, null, configs);
  for (const [q, repos] of [
    ["flaky", ["acme/web"]],
    ["", ["acme/web"]],
    ["", []],
    ["acme/web#5", []],
    // Two repositories, the longer typed query exactly at 1,024 characters.
    [
      "a".repeat(1024 - " repo:acme/web repo:beta/one is:issue".length),
      ["acme/web", "beta/one"],
    ],
  ] as const) {
    const { errors } = await search(q, [...repos]);
    expect(errors).toEqual([]);
  }
});

test("the watch tool's provider for a covered repository", async () => {
  const result = await githubWatchPullRequestChecksTool.execute(
    { repo: "acme/web", number: 7 },
    {
      toolCallId: "call",
      session: { sessionId: "watch", harness: "pi", agentType: "assistant" },
      signal: new AbortController().signal,
    },
  );
  const text = result.content
    .map((part) => ("text" in part ? part.text : ""))
    .join("");
  expect(text).toContain('"state"');
});

test("the viewer's teams are cached per gateway login", async () => {
  const hosted = provider();
  await hosted.listOpenPullRequests();
  const before = hits.get("user.teams") ?? 0;
  await hosted.listOpenPullRequests();
  expect(hits.get("user.teams")).toBe(before);
  login = "other-user";
  // One answer under the new login moves the transport's principal.
  await hosted.pullRequestDetail(7);
  await hosted.listOpenPullRequests();
  expect(hits.get("user.teams")).toBe(before + 1);
  login = "octo-user";
});

test("F005: teams answered under another login are not kept for the asked one", async () => {
  const hosted = provider();
  login = "alice-user";
  await hosted.pullRequestDetail(7);
  // Asked as Alice; the gateway's account switched, so Bob's teams answer.
  teamsLogin = "bob-user";
  const before = hits.get("user.teams") ?? 0;
  await hosted.listOpenPullRequests();
  expect(hits.get("user.teams")).toBe(before + 1);
  teamsLogin = undefined;
  // Back to Alice: her teams are asked afresh, never served from Bob's answer.
  await hosted.pullRequestDetail(7);
  await hosted.listOpenPullRequests();
  expect(hits.get("user.teams")).toBe(before + 2);
  // And now cached as hers.
  await hosted.listOpenPullRequests();
  expect(hits.get("user.teams")).toBe(before + 2);
  login = "octo-user";
});

// --- V5: the gateway's personal access token (1.7) ---------------------------

test("V5: a covered repository's requests never carry the key; an uncovered one's and an unscoped search's always do", async () => {
  sent.length = 0;
  const covered = githubConfigForRepo("acme", "web")!;
  const uncovered = githubConfigForRepo("gamma", "app")!;
  expect("gateway" in covered && covered.credential).toBe(undefined);
  expect("gateway" in uncovered && uncovered.credential).toBe("pat");
  const issues = await resolveGithubLinkedIssues(githubConfigForRepo, [
    "acme/web#5",
    "gamma/app#5",
  ]);
  expect(issues.map((issue) => issue.ref).sort()).toEqual([
    "acme/web#5",
    "gamma/app#5",
  ]);
  const { errors } = await searchTickets(
    { q: "flaky", jiraProjects: [], repos: [] },
    null,
    { forRepo: githubConfigForRepo, unscoped: githubConfigForUnscopedSearch() },
  );
  expect(errors).toEqual([]);
  expect(sent.length).toBeGreaterThan(2);
  for (const request of sent)
    expect([request.path, request.pat]).toEqual([
      request.path,
      !request.path.startsWith("/repos/acme/"),
    ]);
  expect(sent.some((r) => r.id === "search.issues" && r.pat)).toBe(true);
});

test("V5: the watch tool on an uncovered repository goes through the PAT config", async () => {
  sent.length = 0;
  const result = await githubWatchPullRequestChecksTool.execute(
    { repo: "gamma/app", number: 7 },
    {
      toolCallId: "call",
      session: {
        sessionId: "watch-pat",
        harness: "pi",
        agentType: "assistant",
      },
      signal: new AbortController().signal,
    },
  );
  const text = result.content
    .map((part) => ("text" in part ? part.text : ""))
    .join("");
  expect(text).toContain('"state"');
  expect(sent.length).toBeGreaterThan(0);
  expect(
    sent.every((r) => r.pat && r.path.startsWith("/repos/gamma/app")),
  ).toBe(true);
});

// --- reply Watches: one pull request's review comments ---------------------

test("reply Watch: the review comment pages pass the real edge on the App user route and the PAT-request route, numbered from 1 with exactly per_page and page", async () => {
  sent.length = 0;
  const before = hits.get("pulls.reviewComments") ?? 0;
  for (const [owner, repo, pat] of [
    ["acme", "web", false],
    ["gamma", "app", true],
  ] as const) {
    const config = githubConfigForRepo(owner, repo)!;
    expect("gateway" in config && config.credential === "pat").toBe(pat);
    const comments = await githubPullRequestReviewComments(
      config,
      { owner, repo },
      7,
      {
        accountId: 501,
        confirm: true,
        answeredBy: (principal) => githubAnswerIsFrom(config, principal, login),
      },
    );
    expect(comments).toHaveLength(101);
    expect(comments.at(-1)).toEqual({
      id: 101,
      inReplyTo: 1,
      createdAt: Date.UTC(2026, 10, 30, 9, 30),
      byOther: false,
    });
    expect(comments[1]).toMatchObject({ id: 2, byOther: true });
    expect(JSON.stringify(comments)).not.toContain(login);
  }
  // Two pages and the full first page confirmed, on each route.
  expect(hits.get("pulls.reviewComments")).toBe(before + 6);
  expect(sent).toEqual(
    [
      ["/repos/acme/web/pulls/7/comments", false],
      ["/repos/gamma/app/pulls/7/comments", true],
    ].flatMap(([path, pat]) =>
      Array.from({ length: 3 }, () => ({
        id: "pulls.reviewComments",
        path,
        pat,
      })),
    ),
  );
});

// --- comment Watches: general comments and a named user -------------------

test("comment Watch: the general comment pages and the username read pass the real edge on the App user route and the PAT-request route, exactly as sent", async () => {
  sent.length = 0;
  const pages = hits.get("graphql.query") ?? 0;
  const users = hits.get("graphql.watchUser") ?? 0;
  for (const [owner, repo, pat] of [
    ["acme", "web", false],
    ["gamma", "app", true],
  ] as const) {
    const config = githubConfigForRepo(owner, repo)!;
    expect("gateway" in config && config.credential === "pat").toBe(pat);
    const options = {
      answeredBy: (principal: string) =>
        githubAnswerIsFrom(config, principal, login),
    };
    const comments = await githubPullRequestComments(
      config,
      { owner, repo, number: 7, nodeId: "PR_7" },
      options,
    );
    expect(comments).toHaveLength(101);
    expect(comments.slice(0, 3)).toEqual([
      {
        id: 4_294_967_296,
        createdAt: Date.UTC(2026, 10, 30, 9, 30),
        author: { kind: "user", accountId: 500 },
      },
      {
        id: 4_294_967_297,
        createdAt: Date.UTC(2026, 10, 30, 9, 30),
        author: { kind: "bot" },
      },
      {
        id: 4_294_967_298,
        createdAt: Date.UTC(2026, 10, 30, 9, 30),
        author: { kind: "other" },
      },
    ]);
    expect(
      await githubUserAccountId(config, "Ada-Lovelace", 501, options),
    ).toBe(9_001);
  }
  // Two list pages and one username read, on each route.
  expect(hits.get("graphql.query")).toBe(pages + 4);
  expect(hits.get("graphql.watchUser")).toBe(users + 2);
  expect(sent).toEqual(
    [false, true].flatMap((pat) => [
      { id: "graphql.query", path: "/graphql", pat },
      { id: "graphql.query", path: "/graphql", pat },
      { id: "graphql.watchUser", path: "/graphql", pat },
    ]),
  );
});

test("issue Watch: the issue state read passes the real edge on the App user route and the PAT-request route, exactly as sent; a pull request number is refused, never read", async () => {
  sent.length = 0;
  const reads = hits.get("graphql.query") ?? 0;
  for (const [owner, repo, pat] of [
    ["acme", "web", false],
    ["gamma", "app", true],
  ] as const) {
    const config = githubConfigForRepo(owner, repo)!;
    expect("gateway" in config && config.credential === "pat").toBe(pat);
    const options = {
      answeredBy: (principal: string) =>
        githubAnswerIsFrom(config, principal, login),
    };
    expect(
      await githubIssueState(config, { owner, repo, number: 26_242 }, options),
    ).toEqual({ number: 26_242, nodeId: "I_26242", state: "closed" });
    const pull = await githubIssueState(
      config,
      { owner, repo, number: 8 },
      options,
    ).catch((err: unknown) => err);
    expect(pull).toBeInstanceOf(GithubIssueRefusal);
    expect((pull as GithubIssueRefusal).kind).toBe("pullRequest");
  }
  // Two state reads on each route, nothing else.
  expect(hits.get("graphql.query")).toBe(reads + 4);
  expect(sent).toEqual(
    [false, true].flatMap((pat) => [
      { id: "graphql.query", path: "/graphql", pat },
      { id: "graphql.query", path: "/graphql", pat },
    ]),
  );
});

test("issue comment Watch: the issue comment pages pass the real edge on the App user route and the PAT-request route, exactly as sent, each proving the closed issue; a pull request number is refused on the first page, never read", async () => {
  sent.length = 0;
  const reads = hits.get("graphql.query") ?? 0;
  for (const [owner, repo, pat] of [
    ["acme", "web", false],
    ["gamma", "app", true],
  ] as const) {
    const config = githubConfigForRepo(owner, repo)!;
    expect("gateway" in config && config.credential === "pat").toBe(pat);
    const options = {
      answeredBy: (principal: string) =>
        githubAnswerIsFrom(config, principal, login),
    };
    const observed: unknown[] = [];
    const comments = await githubIssueComments(
      config,
      { owner, repo, number: 26_242, nodeId: "I_26242" },
      options,
      (issue) => observed.push(issue),
    );
    expect(comments).toHaveLength(101);
    expect(comments.slice(0, 3).map((comment) => comment.author)).toEqual([
      { kind: "user", accountId: 500 },
      { kind: "bot" },
      { kind: "other" },
    ]);
    expect(observed).toEqual([
      { number: 26_242, nodeId: "I_26242", state: "closed" },
    ]);
    const pull = await githubIssueComments(
      config,
      { owner, repo, number: 8, nodeId: "I_8" },
      options,
    ).catch((err: unknown) => err);
    expect(pull).toBeInstanceOf(GithubIssueRefusal);
    expect((pull as GithubIssueRefusal).kind).toBe("pullRequest");
  }
  // Two list pages and one refused first page on each route, nothing else.
  expect(hits.get("graphql.query")).toBe(reads + 6);
  expect(sent).toEqual(
    [false, true].flatMap((pat) =>
      Array.from({ length: 3 }, () => ({
        id: "graphql.query",
        path: "/graphql",
        pat,
      })),
    ),
  );
});

test("review request Watch: the repository preview, the scan pages and the team page pass the real edge on the App user route and the PAT-request route, exactly as sent; nothing else is read", async () => {
  sent.length = 0;
  for (const [owner, repo, pat] of [
    ["acme", "web", false],
    ["gamma", "app", true],
  ] as const) {
    const config = githubConfigForRepo(owner, repo)!;
    expect("gateway" in config && config.credential === "pat").toBe(pat);
    const options = {
      answeredBy: (principal: string) =>
        githubAnswerIsFrom(config, principal, login),
    };
    expect(
      await githubReviewRequestRepository(config, { owner, repo }, options),
    ).toBe("R_kgDOFlows");
    const scan = await githubReviewRequests(
      config,
      { owner, repo, repositoryNodeId: "R_kgDOFlows" },
      options,
    );
    expect(scan.pulls).toHaveLength(101);
    expect(scan.pulls[0]!.requests.map((request) => request.reviewer)).toEqual([
      { kind: "user", id: 7 },
      { kind: "team", id: 7 },
      { kind: "other" },
    ]);
    const membership = await githubTeamMembership(config, options);
    expect([membership.has(11), membership.has(7)]).toEqual([true, false]);
  }
  // One preview, two scan pages and one team page on each route.
  expect(sent).toEqual(
    [false, true].flatMap((pat) => [
      { id: "graphql.query", path: "/graphql", pat },
      { id: "graphql.query", path: "/graphql", pat },
      { id: "graphql.query", path: "/graphql", pat },
      { id: "user.teams", path: "/user/teams", pat },
    ]),
  );
});

test("U8 review request Watch: a Me scan's team-free pages pass the real edge on both routes as ordinary repository reads, a Team known only by its type", async () => {
  sent.length = 0;
  reviewRequestDocs.length = 0;
  for (const [owner, repo] of [
    ["acme", "web"],
    ["gamma", "app"],
  ] as const) {
    const config = githubConfigForRepo(owner, repo)!;
    const options = {
      answeredBy: (principal: string) =>
        githubAnswerIsFrom(config, principal, login),
    };
    const unavailable = () => {
      throw new Error("No team detail was asked for.");
    };
    const scan = await (
      githubReviewRequests as (
        ...args: unknown[]
      ) => ReturnType<typeof githubReviewRequests>
    )(config, { owner, repo, repositoryNodeId: "R_kgDOFlows" }, options, {
      teams: () => false,
      unavailable,
    });
    expect(scan.pulls[0]!.requests.map((request) => request.reviewer)).toEqual([
      { kind: "user", id: 7 },
      { kind: "other" },
      { kind: "other" },
    ]);
  }
  expect(reviewRequestDocs).toEqual(["direct", "direct", "direct", "direct"]);
  expect(sent).toEqual(
    [false, true].flatMap((pat) => [
      { id: "graphql.query", path: "/graphql", pat },
      { id: "graphql.query", path: "/graphql", pat },
    ]),
  );
});

test("Actions run read: the one run GET passes the real edge on the App user route and the PAT-request route, exactly as sent, with no query; nothing else is read", async () => {
  sent.length = 0;
  for (const [owner, repo, pat] of [
    ["acme", "web", false],
    ["gamma", "app", true],
  ] as const) {
    const config = githubConfigForRepo(owner, repo)!;
    expect("gateway" in config && config.credential === "pat").toBe(pat);
    const run = await githubActionsRun(
      config,
      { owner, repo },
      999_999_999_999,
      {
        answeredBy: (principal: string) =>
          githubAnswerIsFrom(config, principal, login),
      },
    );
    expect(run).toEqual({
      runId: 999_999_999_999,
      nodeId: "WFR_kwLOFlows",
      repositoryId: 4_001,
      repositoryNodeId: "R_kgDOFlows",
      attempt: 3,
      status: "completed",
      conclusion: "timed_out",
    });
  }
  expect(sent).toEqual([
    {
      id: "actions.run",
      path: "/repos/acme/web/actions/runs/999999999999",
      pat: false,
    },
    {
      id: "actions.run",
      path: "/repos/gamma/app/actions/runs/999999999999",
      pat: true,
    },
  ]);
});

test("workflow Watch: the repository read, the file read and both run pages pass the real edge on the App user route and the PAT-request route, exactly as sent; nothing else is read", async () => {
  sent.length = 0;
  searches.length = 0;
  for (const [owner, repo, pat] of [
    ["acme", "web", false],
    ["gamma", "app", true],
  ] as const) {
    const config = githubConfigForRepo(owner, repo)!;
    expect("gateway" in config && config.credential === "pat").toBe(pat);
    const options = {
      answeredBy: (principal: string) =>
        githubAnswerIsFrom(config, principal, login),
    };
    if (!pat)
      expect(
        await githubWorkflowRepository(config, { owner, repo }, options),
      ).toEqual({ repositoryId: 4_001, repositoryNodeId: "R_kgDOFlows" });
    const locator = { owner, repo, file: "ci.yml" };
    const workflow = await githubActionsWorkflow(config, locator, options);
    expect(workflow).toEqual({
      workflowId: 3_160,
      workflowNodeId: "W_kwDOFlows",
    });
    const pins = {
      repositoryId: 4_001,
      repositoryNodeId: "R_kgDOFlows",
      ...workflow,
    };
    const first = await githubActionsWorkflowRunsPage(
      config,
      locator,
      pins,
      1,
      options,
    );
    const second = await githubActionsWorkflowRunsPage(
      config,
      locator,
      pins,
      2,
      options,
    );
    expect([first.total, first.runs.length, first.next]).toEqual([
      150,
      100,
      true,
    ]);
    expect([second.total, second.runs.length, second.next]).toEqual([
      150,
      50,
      false,
    ]);
    expect([first.runs[0]!.runNumber, second.runs.at(-1)!.runNumber]).toEqual([
      150, 1,
    ]);
  }
  const runs = (owner: string, repo: string, pat: boolean) => ({
    id: "actions.workflowRuns",
    path: `/repos/${owner}/${repo}/actions/workflows/3160/runs`,
    pat,
  });
  expect(sent).toEqual([
    { id: "repo.get", path: "/repos/acme/web", pat: false },
    {
      id: "actions.workflow",
      path: "/repos/acme/web/actions/workflows/ci.yml",
      pat: false,
    },
    runs("acme", "web", false),
    runs("acme", "web", false),
    {
      id: "actions.workflow",
      path: "/repos/gamma/app/actions/workflows/ci.yml",
      pat: true,
    },
    runs("gamma", "app", true),
    runs("gamma", "app", true),
  ]);
  expect(searches).toEqual([
    "",
    "",
    "per_page=100&page=1",
    "per_page=100&page=2",
    "",
    "per_page=100&page=1",
    "per_page=100&page=2",
  ]);
});

// --- the verdict ------------------------------------------------------------

test("no request was refused, and every allowlist id was hit", () => {
  expect(refusals).toEqual([]);
  // PR5's 22 ids and the later provider ids, each hit here; the write
  // tools' other 16 belong to their V2.
  expect(WRITE_TOOL_IDS.size).toBe(16);
  expect([...LATER_PROVIDER_IDS]).toEqual([
    "pulls.reviewComments",
    "graphql.watchUser",
    "actions.run",
    "actions.workflow",
    "actions.workflowRuns",
  ]);
  expect(
    GITHUB_API_IDS.filter(
      (id) => !WRITE_TOOL_IDS.has(id) && !LATER_PROVIDER_IDS.has(id),
    ),
  ).toHaveLength(22);
  expect(GITHUB_API_IDS).toHaveLength(22 + 16 + 5);
  expect(
    GITHUB_API_IDS.filter((id) => !hits.has(id) && !WRITE_TOOL_IDS.has(id)),
  ).toEqual([]);
  expect([...WRITE_TOOL_IDS].filter((id) => hits.has(id))).toEqual([]);
});
