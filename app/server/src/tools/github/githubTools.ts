/**
 * GitHub integration tools (classic PAT via `githubSettings.getGithubToolConfig`,
 * gate `github`). Read-only, split into intent-based catalog groups so a
 * repository lookup does not load code/collaboration/activity schemas:
 *
 *  - `github-repositories`: github_list_repositories, github_search_repositories
 *  - `github-code`: github_search_code, github_get_content
 *  - `github-collaboration`: github_list_notifications, github_search_issues, github_get_issue
 *  - `github-activity`: github_org_activity
 *
 * In client mode (Task-1449) the catalog's `gateway-github` group replaces
 * those four with the gateway's reads, and `github-ci` keeps only the watch
 * and ref checks, both on `github.api` for a repository the gateway covers.
 *
 * Payloads are compact JSON with null/empty keys dropped, bounded by
 * conservative limits. Mirrors the Jira family conventions (see `jiraTools.ts`).
 */
import { defineAgentTool, type ToolCallContext } from "../../mcp/tool.ts";
import {
  getGithubDefaultOwner,
  getGithubToolConfig,
} from "../../githubSettings.ts";
import {
  githubGatewayConfigFor,
  githubGatewayPatConfig,
  githubToolConfig,
} from "../../remoteGithub.ts";
import {
  githubGraphql,
  githubPaginate,
  githubRefChecks,
  githubRateLimit,
  type GithubApiConfig,
  type GithubGatewayConfig,
  type GithubTokenConfig,
} from "../../githubClient.ts";
import {
  hostingProviderFor,
  githubRefChecksVerdict,
} from "../../gitHosting.ts";
import {
  clamp,
  dropNulls,
  githubGetIssue,
  githubGetPullRequest,
  githubListRepositories,
  GithubReadRefusal,
  githubRepoOf,
  githubSearchCode,
  githubSearchIssues,
  githubSearchRepositories,
  type GithubGetIssueParams,
  type GithubGetPullRequestParams,
  type GithubListRepositoriesParams,
  type GithubReadDeps,
  type GithubSearchCodeParams,
  type GithubSearchIssuesParams,
  type GithubSearchRepositoriesParams,
} from "../../githubRead.ts";
import {
  githubOrgActivity,
  type GithubOrgActivityParams,
} from "../../githubReadActivity.ts";
import {
  githubGetContent,
  type GithubGetContentParams,
} from "../../githubReadContent.ts";
import {
  githubGetActionsJobLog,
  githubGetActionsRun,
  githubListActionsRuns,
  type GithubGetActionsJobLogParams,
  type GithubGetActionsRunParams,
  type GithubListActionsRunsParams,
} from "../../githubReadActions.ts";
import {
  GITHUB_GET_ACTIONS_JOB_LOG_DESCRIPTION,
  GITHUB_GET_ACTIONS_RUN_DESCRIPTION,
  GITHUB_GET_CONTENT_DESCRIPTION,
  GITHUB_GET_ISSUE_DESCRIPTION,
  GITHUB_GET_PULL_REQUEST_DESCRIPTION,
  GITHUB_LIST_ACTIONS_RUNS_DESCRIPTION,
  GITHUB_LIST_REPOSITORIES_DESCRIPTION,
  GITHUB_ORG_ACTIVITY_DESCRIPTION,
  GITHUB_SEARCH_CODE_DESCRIPTION,
  GITHUB_SEARCH_ISSUES_DESCRIPTION,
  GITHUB_SEARCH_REPOSITORIES_DESCRIPTION,
  githubGetActionsJobLogParamsSchema,
  githubGetActionsRunParamsSchema,
  githubGetContentParamsSchema,
  githubGetIssueParamsSchema,
  githubGetPullRequestParamsSchema,
  githubListActionsRunsParamsSchema,
  githubListRepositoriesParamsSchema,
  githubOrgActivityParamsSchema,
  githubSearchCodeParamsSchema,
  githubSearchIssuesParamsSchema,
  githubSearchRepositoriesParamsSchema,
} from "../../githubReadSchemas.ts";
import {
  executeRefCheckWait,
  refCheckWaitParameters,
  type RefCheckWaitParams,
} from "../refCheckWait.ts";
import { userTimeZone } from "../../userProfile.ts";
import { stageSessionAttachment } from "../../sessionAttachments.ts";
import { createPullRequestCheckWatchTool } from "../pullRequestCheckWatch.ts";

type ListNotificationsParams = {
  all?: boolean;
  participating?: boolean;
  maxResults?: number;
};

type SearchIssuesParams = GithubSearchIssuesParams;
type GetIssueParams = GithubGetIssueParams;
type GetPullRequestParams = GithubGetPullRequestParams;
type OrgActivityParams = GithubOrgActivityParams;
type ListRepositoriesParams = GithubListRepositoriesParams;
type SearchRepositoriesParams = GithubSearchRepositoriesParams;
type SearchCodeParams = GithubSearchCodeParams;
type GetContentParams = GithubGetContentParams;
type ListActionsRunsParams = GithubListActionsRunsParams;
type GetActionsRunParams = GithubGetActionsRunParams;
type GetActionsJobLogParams = GithubGetActionsJobLogParams;

type GetRefChecksParams = RefCheckWaitParams & {
  repo: string;
  ref: string;
};

/** Resolve `owner/repo` (or bare `repo` with the configured default owner) into its parts. */
export function resolveRepo(repo: string): { owner: string; repo: string } {
  try {
    return githubRepoOf(repo, getGithubDefaultOwner);
  } catch (err) {
    throw localRefusal(err, { repo });
  }
}

/** What the local tools hand the read core: the call's signal, Settings' default owner. */
function localDeps(ctx: ToolCallContext): GithubReadDeps {
  return {
    ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
    defaultOwner: getGithubDefaultOwner,
  };
}

/** The call's parameters, whose `repo` or `date` a refusal echoes. */
type RefusalInput = { readonly [key: string]: unknown };

/**
 * A core refusal in the local tools' words, which point at Settings and echo
 * the input; any other failure passes through unchanged.
 */
function localRefusal(err: unknown, input: RefusalInput): unknown {
  if (!(err instanceof GithubReadRefusal)) return err;
  switch (err.kind) {
    case "repo":
      return new Error(
        `Could not resolve repository "${input.repo as string}". Pass it as "owner/repo" or set a default owner in Settings → GitHub.`,
      );
    case "org":
      return new Error(
        "Provide an org, or set a default owner in Settings → GitHub.",
      );
    case "date":
      return new Error(
        `date must be YYYY-MM-DD, got "${input.date as string}".`,
      );
    default:
      return new Error(err.message);
  }
}

/**
 * Run one read on the Settings PAT (read first, so its settings hint leads)
 * and answer the payload as compact JSON text.
 */
async function answer<T>(
  read: (config: GithubTokenConfig) => Promise<T>,
  input: RefusalInput,
) {
  const config = getGithubToolConfig();
  let payload: T;
  try {
    payload = await read(config);
  } catch (err) {
    throw localRefusal(err, input);
  }
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload) }],
    details: payload,
  };
}

export const githubListNotificationsTool =
  defineAgentTool<ListNotificationsParams>({
    name: "github_list_notifications",
    label: "GitHub: List Notifications",
    description:
      "List the authenticated user's GitHub notifications (review requests, mentions, assignments, subscribed threads). Read-only.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        all: {
          type: "boolean",
          description:
            "Include read notifications too. Defaults to false (unread only).",
        },
        participating: {
          type: "boolean",
          description:
            "Only notifications the user directly participates in (mentions/review-requests/assignments). Defaults to false.",
        },
        maxResults: {
          type: "number",
          description:
            "Maximum notifications to return. Defaults to 30, maximum 100.",
        },
      },
    },
    async execute(params, ctx) {
      const config = getGithubToolConfig();
      const maxResults = clamp(params.maxResults, 30, 1, 100);
      const { items } = await githubPaginate<Record<string, any>>(
        config,
        "/notifications",
        {
          query: {
            all: params.all === true,
            participating: params.participating === true,
          },
          maxItems: maxResults,
          ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
        },
      );
      const notifications = items.map((n) =>
        dropNulls({
          id: n.id ?? null,
          unread: n.unread === true,
          reason: n.reason ?? null,
          updatedAt: n.updated_at ?? null,
          repo: n.repository?.full_name ?? null,
          repoUrl: n.repository?.html_url ?? null,
          subjectType: n.subject?.type ?? null,
          subjectTitle: n.subject?.title ?? null,
          subjectUrl:
            subjectWebUrl(n.subject?.url, n.repository?.html_url) ??
            n.subject?.url ??
            null,
        }),
      );
      const payload = {
        returned: notifications.length,
        maxResults,
        notifications,
      };
      return {
        content: [{ type: "text", text: JSON.stringify(payload) }],
        details: payload,
      };
    },
  });

export const githubSearchIssuesTool = defineAgentTool<SearchIssuesParams>({
  name: "github_search_issues",
  label: "GitHub: Search Issues",
  description: GITHUB_SEARCH_ISSUES_DESCRIPTION,
  parameters: githubSearchIssuesParamsSchema,
  execute: (params, ctx) =>
    answer(
      (config) => githubSearchIssues(config, params, localDeps(ctx)),
      params,
    ),
});

export const githubGetIssueTool = defineAgentTool<GetIssueParams>({
  name: "github_get_issue",
  label: "GitHub: Get Issue or PR",
  description: GITHUB_GET_ISSUE_DESCRIPTION,
  parameters: githubGetIssueParamsSchema,
  execute: (params, ctx) =>
    answer((config) => githubGetIssue(config, params, localDeps(ctx)), params),
});
export const githubGetPullRequestTool = defineAgentTool<GetPullRequestParams>({
  name: "github_get_pull_request",
  label: "GitHub: Get Pull Request",
  description: GITHUB_GET_PULL_REQUEST_DESCRIPTION,
  parameters: githubGetPullRequestParamsSchema,
  execute: (params, ctx) =>
    answer(
      (config) => githubGetPullRequest(config, params, localDeps(ctx)),
      params,
    ),
});
export const githubOrgActivityTool = defineAgentTool<OrgActivityParams>({
  name: "github_org_activity",
  label: "GitHub: Org Activity",
  description: GITHUB_ORG_ACTIVITY_DESCRIPTION,
  parameters: githubOrgActivityParamsSchema,
  execute: (params, ctx) =>
    answer(
      (config) =>
        githubOrgActivity(config, params, {
          ...localDeps(ctx),
          timeZone: userTimeZone(),
        }),
      params,
    ),
});

/** Best-effort convert a notification subject API URL into a github.com web URL. */
function subjectWebUrl(apiUrl: unknown, repoHtmlUrl: unknown): string | null {
  if (typeof apiUrl !== "string" || typeof repoHtmlUrl !== "string")
    return null;
  const issueMatch = apiUrl.match(/\/(issues|pulls)\/(\d+)$/);
  if (issueMatch) {
    const kind = issueMatch[1] === "pulls" ? "pull" : "issues";
    return `${repoHtmlUrl}/${kind}/${issueMatch[2]}`;
  }
  return null;
}

export const githubListRepositoriesTool =
  defineAgentTool<ListRepositoriesParams>({
    name: "github_list_repositories",
    label: "GitHub: List Repositories",
    description: GITHUB_LIST_REPOSITORIES_DESCRIPTION,
    parameters: githubListRepositoriesParamsSchema,
    execute: (params, ctx) =>
      answer(
        (config) => githubListRepositories(config, params, localDeps(ctx)),
        params,
      ),
  });

export const githubSearchRepositoriesTool =
  defineAgentTool<SearchRepositoriesParams>({
    name: "github_search_repositories",
    label: "GitHub: Search Repositories",
    description: GITHUB_SEARCH_REPOSITORIES_DESCRIPTION,
    parameters: githubSearchRepositoriesParamsSchema,
    execute: (params, ctx) =>
      answer(
        (config) => githubSearchRepositories(config, params, localDeps(ctx)),
        params,
      ),
  });

export const githubSearchCodeTool = defineAgentTool<SearchCodeParams>({
  name: "github_search_code",
  label: "GitHub: Search Code",
  description: GITHUB_SEARCH_CODE_DESCRIPTION,
  parameters: githubSearchCodeParamsSchema,
  execute: (params, ctx) =>
    answer(
      (config) => githubSearchCode(config, params, localDeps(ctx)),
      params,
    ),
});

export const githubGetContentTool = defineAgentTool<GetContentParams>({
  name: "github_get_content",
  label: "GitHub: Get Content",
  description: GITHUB_GET_CONTENT_DESCRIPTION,
  parameters: githubGetContentParamsSchema,
  execute: (params, ctx) =>
    answer(
      (config) =>
        githubGetContent(config, params, {
          ...localDeps(ctx),
          stageBinary: (name, bytes) =>
            stageSessionAttachment(ctx.session.sessionId, {
              name,
              mimeType: "",
              bytes,
              source: "agent",
            }),
        }),
      params,
    ),
});

export const githubWatchPullRequestChecksTool = createPullRequestCheckWatchTool(
  {
    name: "github_watch_pull_request_checks",
    label: "GitHub: Watch Pull Request Checks",
    providerName: "GitHub",
    repoDescription: "Repository as 'owner/repo'.",
    resolve(repoInput, signal) {
      let target: { owner: string; repo: string };
      try {
        target = resolveRepo(repoInput);
      } catch (err) {
        // The settings hint comes first, as it did before routing.
        getGithubToolConfig();
        throw err;
      }
      const { owner, repo } = target;
      // A repository the gateway covers (client mode) is watched through it,
      // like the rest of its pull request work; any other in client mode
      // through the gateway's personal access token (1.7, Task-1566), and
      // on the PAT otherwise.
      const gateway =
        githubGatewayConfigFor(owner, repo) ?? githubGatewayPatConfig();
      if (!gateway) getGithubToolConfig();
      const canonicalRepo = `${owner}/${repo}`;
      return {
        repo: canonicalRepo,
        provider: hostingProviderFor(
          { service: "github", owner, repo },
          signal,
          gateway ?? undefined,
        ),
        pullRequestUrl: (number) =>
          `https://github.com/${canonicalRepo}/pull/${number}`,
      };
    },
  },
);

/** A commit id as the gateway forwards it in a checks path (`OID_RE`). */
const COMMIT_OID = /^[0-9a-f]{40}$/i;

/**
 * The commit `ref` names, by its expression: a commit, or an annotated tag
 * pointing at one. One read-only document the gateway's `graphql.query`
 * admits (top-level field `repository`).
 */
const REF_OID_QUERY =
  "query($owner:String!,$name:String!,$expr:String!){repository(owner:$owner,name:$name){object(expression:$expr){__typename ... on Commit{oid} ... on Tag{target{__typename ... on Commit{oid}}}}}}";

const REF_NOT_A_COMMIT = "That ref does not name a commit in this repository.";

/** The answer's object: a Commit, a Tag, or another type (tree, blob). */
interface RefObject {
  __typename?: string;
  oid?: string;
  target?: { __typename?: string; oid?: string } | null;
}

/**
 * The 40-hex commit id for `ref` through the gateway, whose checks paths take
 * only a lowercase commit id (PD2): a commit id is lowercased and used as is;
 * anything else is resolved by {@link REF_OID_QUERY}. A missing object, a
 * tag of a tag, a tree or a blob is refused.
 */
async function gatewayRefOid(
  gateway: GithubGatewayConfig,
  owner: string,
  repo: string,
  ref: string,
  signal: AbortSignal | undefined,
): Promise<string> {
  if (COMMIT_OID.test(ref)) return ref.toLowerCase();
  const data = await githubGraphql<{
    repository?: { object?: RefObject | null } | null;
  }>(gateway, REF_OID_QUERY, { owner, name: repo, expr: ref }, signal);
  const object = data.repository?.object;
  const commit =
    object?.__typename === "Tag" ? object.target : (object ?? undefined);
  const oid = commit?.__typename === "Commit" ? commit.oid : undefined;
  if (typeof oid !== "string" || !COMMIT_OID.test(oid))
    throw new Error(REF_NOT_A_COMMIT);
  return oid.toLowerCase();
}

export const githubGetRefChecksTool = defineAgentTool<GetRefChecksParams>({
  name: "github_get_ref_checks",
  label: "GitHub: Ref Checks",
  description:
    "Aggregate CI for a branch/tag/SHA — 'is CI green on this branch?'. Checks API check-runs plus legacy commit statuses, with an overall state: failure if any check failed, pending while any is still running, success only when all passed. Read-only. Supports wait and background modes with the PR check watch's bounds and stop rules.",
  parameters: {
    type: "object",
    additionalProperties: false,
    required: ["repo", "ref"],
    properties: {
      repo: { type: "string", description: "Repository as 'owner/repo'." },
      ref: { type: "string", description: "Branch name, tag, or commit SHA." },
      ...refCheckWaitParameters("GitHub"),
    },
  },
  async execute(params, ctx) {
    const { owner, repo } = resolveRepo(params.repo);
    const ref = params.ref.trim();
    if (!ref)
      throw new Error("ref must be a non-empty branch, tag, or commit SHA.");
    // A repository the gateway covers (client mode) is read through it, like
    // the watch, for the whole call, and any other in client mode through
    // the gateway's personal access token (1.7, Task-1566); otherwise on the
    // PAT, read per poll.
    // Its requests name the tool, so the gateway refuses them while it is
    // turned off for Pandeck (Task-1551).
    const route =
      githubGatewayConfigFor(owner, repo) ?? githubGatewayPatConfig();
    const gateway = route && githubToolConfig(route, "github_get_ref_checks");
    const config = (): GithubApiConfig => gateway ?? getGithubToolConfig();
    return executeRefCheckWait(params, ctx, {
      toolName: "github_get_ref_checks",
      providerName: "GitHub",
      repo: `${owner}/${repo}`,
      ref,
      read: async (signal) =>
        gateway
          ? githubRefChecks(
              gateway,
              owner,
              repo,
              // Resolved on every poll, so a branch follows new pushes.
              await gatewayRefOid(gateway, owner, repo, ref, signal),
              signal,
            )
          : githubRefChecks(getGithubToolConfig(), owner, repo, ref, signal),
      observe: (summary) => {
        const current = config();
        const remaining = githubRateLimit(current)?.remaining;
        return {
          headSha: summary.sha || ref,
          checks: githubRefChecksVerdict(summary, current, { owner, repo }),
          ...(remaining !== undefined ? { rateLimitRemaining: remaining } : {}),
        };
      },
      payload: (summary) => ({
        repo: `${owner}/${repo}`,
        ref,
        state: summary.state,
        total: summary.total,
        ...(summary.truncated ? { truncated: true } : {}),
        url: summary.url,
        checkRuns: summary.checkRuns.map((r) => dropNulls(r)),
        statuses: summary.statuses.map((s) => dropNulls(s)),
      }),
    });
  },
});

export const githubListActionsRunsTool = defineAgentTool<ListActionsRunsParams>(
  {
    name: "github_list_actions_runs",
    label: "GitHub: List Actions Runs",
    description: GITHUB_LIST_ACTIONS_RUNS_DESCRIPTION,
    parameters: githubListActionsRunsParamsSchema,
    execute: (params, ctx) =>
      answer(
        (config) => githubListActionsRuns(config, params, localDeps(ctx)),
        params,
      ),
  },
);

export const githubGetActionsRunTool = defineAgentTool<GetActionsRunParams>({
  name: "github_get_actions_run",
  label: "GitHub: Get Actions Run",
  description: GITHUB_GET_ACTIONS_RUN_DESCRIPTION,
  parameters: githubGetActionsRunParamsSchema,
  execute: (params, ctx) =>
    answer(
      (config) => githubGetActionsRun(config, params, localDeps(ctx)),
      params,
    ),
});

const githubGetActionsJobLogTool = defineAgentTool<GetActionsJobLogParams>({
  name: "github_get_actions_job_log",
  label: "GitHub: Actions Job Log",
  description: GITHUB_GET_ACTIONS_JOB_LOG_DESCRIPTION,
  parameters: githubGetActionsJobLogParamsSchema,
  execute: (params, ctx) =>
    answer(
      (config) => githubGetActionsJobLog(config, params, localDeps(ctx)),
      params,
    ),
});
/** Repository enumeration and metadata/README search (catalog group `github-repositories`). */
export const githubRepositoryTools = [
  githubListRepositoriesTool,
  githubSearchRepositoriesTool,
];

/** Code search and bounded file/directory reads (catalog group `github-code`). */
export const githubCodeTools = [githubSearchCodeTool, githubGetContentTool];

/** Notifications, issue/PR search, and issue/PR reads (catalog group `github-collaboration`). */
export const githubCollaborationTools = [
  githubListNotificationsTool,
  githubSearchIssuesTool,
  githubGetIssueTool,
  githubGetPullRequestTool,
];

/** Org/day activity digest (catalog group `github-activity`). */
export const githubActivityTools = [githubOrgActivityTool];

/** PR check watching, ref checks, Actions runs/jobs, and bounded job logs. */
export const githubCiTools = [
  githubWatchPullRequestChecksTool,
  githubGetRefChecksTool,
  githubListActionsRunsTool,
  githubGetActionsRunTool,
  githubGetActionsJobLogTool,
];
