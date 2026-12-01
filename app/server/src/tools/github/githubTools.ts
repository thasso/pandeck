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
 * Payloads are compact JSON with null/empty keys dropped, bounded by
 * conservative limits. Mirrors the Jira family conventions (see `jiraTools.ts`).
 */
import { defineAgentTool, type ToolCallContext } from "../../mcp/tool.ts";
import {
  getGithubDefaultOwner,
  getGithubToolConfig,
} from "../../githubSettings.ts";
import { githubGatewayConfigFor } from "../../remoteGithub.ts";
import {
  githubPaginate,
  githubRefChecks,
  githubRateLimit,
  type GithubTokenConfig,
} from "../../githubClient.ts";
import {
  hostingProviderFor,
  githubRefChecksVerdict,
} from "../../gitHosting.ts";
import {
  clamp,
  DEFAULT_REPO_AFFILIATION,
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
  description:
    "Search GitHub issues and pull requests with GitHub's issue search syntax (is:issue/is:pr, is:open, org:/repo:, author:/assignee:/mentions:/review-requested:@me, label:, created:/updated:>=YYYY-MM-DD). Read-only. For 'what happened in an org today' this covers issues/PRs only — github_org_activity also has pushes and releases.",
  parameters: {
    type: "object",
    additionalProperties: false,
    required: ["q"],
    properties: {
      q: {
        type: "string",
        description:
          "GitHub issue/PR search query, e.g. 'org:acme is:pr is:open review-requested:@me'.",
      },
      sort: {
        type: "string",
        enum: ["comments", "reactions", "created", "updated"],
        description: "Sort field. Defaults to best match.",
      },
      order: {
        type: "string",
        enum: ["asc", "desc"],
        description: "Sort order. Defaults to desc.",
      },
      maxResults: {
        type: "number",
        description: "Maximum results to return. Defaults to 30, maximum 100.",
      },
    },
  },
  execute: (params, ctx) =>
    answer(
      (config) => githubSearchIssues(config, params, localDeps(ctx)),
      params,
    ),
});

export const githubGetIssueTool = defineAgentTool<GetIssueParams>({
  name: "github_get_issue",
  label: "GitHub: Get Issue or PR",
  description:
    "Fetch one GitHub issue or pull request by repo and number. Read-only. Optionally include comments and (for PRs) the diff.",
  parameters: {
    type: "object",
    additionalProperties: false,
    required: ["repo", "number"],
    properties: {
      repo: {
        type: "string",
        description: "Repository as 'owner/repo', e.g. acme/dashboard.",
      },
      number: { type: "number", description: "Issue or pull-request number." },
      includeBody: {
        type: "boolean",
        description: "Include the issue/PR body Markdown. Defaults to true.",
      },
      includeComments: {
        type: "boolean",
        description: "Include recent comments. Defaults to false.",
      },
      maxComments: {
        type: "number",
        description:
          "Maximum comments when includeComments is true. Defaults to 10, maximum 50.",
      },
      includeDiff: {
        type: "boolean",
        description:
          "For pull requests, include the unified diff (bounded). Defaults to false.",
      },
      maxDiffChars: {
        type: "number",
        description:
          "Maximum diff characters when includeDiff is true. Defaults to 20000, maximum 100000.",
      },
    },
  },
  execute: (params, ctx) =>
    answer((config) => githubGetIssue(config, params, localDeps(ctx)), params),
});
export const githubGetPullRequestTool = defineAgentTool<GetPullRequestParams>({
  name: "github_get_pull_request",
  label: "GitHub: Get Pull Request",
  description:
    "Fetch one pull request's rich read model by repo and number: core metadata plus opt-in commits, changed files/patches, timeline comments, submitted reviews, and inline review-comment threads. Use this rather than github_get_issue whenever you need PR-specific detail — head/base refs and SHAs, requested reviewers, changed files, reviews, or inline threads. Read-only.",
  parameters: {
    type: "object",
    additionalProperties: false,
    required: ["repo", "number"],
    properties: {
      repo: {
        type: "string",
        description: "Repository as 'owner/repo', e.g. acme/app.",
      },
      number: { type: "number", description: "Pull-request number." },
      includeBody: {
        type: "boolean",
        description: "Include the PR body Markdown. Defaults to true.",
      },
      includeCommits: {
        type: "boolean",
        description:
          "Include the PR's commits (sha + first message line + author). Defaults to false.",
      },
      includeFiles: {
        type: "boolean",
        description:
          "Include changed files with per-file additions/deletions/status. Defaults to false.",
      },
      includePatch: {
        type: "boolean",
        description:
          "Include each changed file's unified patch (bounded). Requires includeFiles. Defaults to false.",
      },
      includeComments: {
        type: "boolean",
        description: "Include timeline (issue) comments. Defaults to false.",
      },
      includeReviews: {
        type: "boolean",
        description:
          "Include submitted reviews (verdict + summary body). Defaults to false.",
      },
      includeReviewThreads: {
        type: "boolean",
        description:
          "Include review threads with GraphQL thread ids for resolve/reopen, decimal-string comment ids for replies, and resolved state. Last 50 threads, first 20 comments each; truncation flagged. Defaults to false.",
      },
      maxCommits: {
        type: "number",
        description:
          "Maximum commits when includeCommits. Defaults to 30, maximum 100.",
      },
      maxFiles: {
        type: "number",
        description:
          "Maximum files when includeFiles. Defaults to 50, maximum 300.",
      },
      maxComments: {
        type: "number",
        description:
          "Maximum timeline comments when includeComments. Defaults to 20, maximum 100.",
      },
      maxReviews: {
        type: "number",
        description:
          "Maximum reviews/threads when includeReviews/includeReviewThreads. Defaults to 30, maximum 100.",
      },
      maxPatchChars: {
        type: "number",
        description:
          "Maximum characters per file patch when includePatch. Defaults to 6000, maximum 40000.",
      },
    },
  },
  execute: (params, ctx) =>
    answer(
      (config) => githubGetPullRequest(config, params, localDeps(ctx)),
      params,
    ),
});
export const githubOrgActivityTool = defineAgentTool<OrgActivityParams>({
  name: "github_org_activity",
  label: "GitHub: Org Activity",
  description:
    "Summarize what happened in a GitHub org on a given day from the org Events API (pushes, PRs, issues, releases, branches) — the tool for org-wide 'what happened' questions, where github_search_issues answers issue/PR-specific ones. Read-only. The Events API lags by seconds to hours, is capped at ~300 events / 90 days, and only returns events the token can see, so `exhausted: false` means the day was bigger than the scan budget and older events are missing.",
  parameters: {
    type: "object",
    additionalProperties: false,
    properties: {
      org: {
        type: "string",
        description:
          "Organization login, e.g. acme. Defaults to the configured default owner.",
      },
      date: {
        type: "string",
        description: "User-local day as YYYY-MM-DD. Defaults to today.",
      },
      maxEvents: {
        type: "number",
        description:
          "Maximum events to scan (newest first). Defaults to 300, maximum 300.",
      },
    },
  },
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
    description:
      "Enumerate repositories the authenticated user can access, including PRIVATE org/member/collaborator repos. Read-only. Use to discover repos without already knowing an owner/name; `exhausted: false` means more repos exist beyond the ones returned.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        org: {
          type: "string",
          description:
            "Limit to one organization (GET /orgs/{org}/repos). Omit for the user's cross-org inventory (GET /user/repos).",
        },
        affiliation: {
          type: "string",
          description: `Comma-separated affiliations for the user inventory: owner, collaborator, organization_member. Defaults to "${DEFAULT_REPO_AFFILIATION}". Ignored when org is set.`,
        },
        visibility: {
          type: "string",
          enum: ["all", "public", "private"],
          description: "Filter by visibility. Defaults to all.",
        },
        sort: {
          type: "string",
          enum: ["created", "updated", "pushed", "full_name"],
          description: "Sort field. Defaults to the API default.",
        },
        direction: {
          type: "string",
          enum: ["asc", "desc"],
          description: "Sort direction.",
        },
        maxResults: {
          type: "number",
          description:
            "Maximum repositories to return (paginated). Defaults to 50, maximum 200.",
        },
      },
    },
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
    description:
      "Search repository metadata/README with GitHub's repository search syntax (org:/user:, in:name,description,readme, topic:, language:, archived:false, fork:true). Read-only. Only surfaces repositories the token can access — this is not a public-web search.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["q"],
      properties: {
        q: {
          type: "string",
          description:
            "GitHub repository search query, e.g. 'org:acme in:name,readme web-player'.",
        },
        sort: {
          type: "string",
          enum: ["stars", "forks", "help-wanted-issues", "updated"],
          description: "Sort field. Defaults to best match.",
        },
        order: {
          type: "string",
          enum: ["asc", "desc"],
          description: "Sort order. Defaults to desc.",
        },
        maxResults: {
          type: "number",
          description:
            "Maximum results to return. Defaults to 30, maximum 100.",
        },
      },
    },
    execute: (params, ctx) =>
      answer(
        (config) => githubSearchRepositories(config, params, localDeps(ctx)),
        params,
      ),
  });

export const githubSearchCodeTool = defineAgentTool<SearchCodeParams>({
  name: "github_search_code",
  label: "GitHub: Search Code",
  description:
    "Search code across repositories the token can access with GitHub's code search syntax (repo:/org:/user:, path:, filename:, extension:, language:, in:file,path). Read-only. Returns matching paths with bounded text-match fragments; read a full file with github_get_content. Only the default branch and files under 384 KB are indexed, the endpoint allows ~10 requests/minute, and results may be reported incomplete — scope the query to keep it useful.",
  parameters: {
    type: "object",
    additionalProperties: false,
    required: ["q"],
    properties: {
      q: {
        type: "string",
        description:
          "GitHub code search query, e.g. 'repo:acme/app path:src createPlayer'.",
      },
      maxResults: {
        type: "number",
        description: "Maximum matches to return. Defaults to 20, maximum 50.",
      },
    },
  },
  execute: (params, ctx) =>
    answer(
      (config) => githubSearchCode(config, params, localDeps(ctx)),
      params,
    ),
});

export const githubGetContentTool = defineAgentTool<GetContentParams>({
  name: "github_get_content",
  label: "GitHub: Get Content",
  description:
    "Read a file or list a directory in a repository at an optional ref via the Contents API. Read-only. Text files return bounded UTF-8 content with `contentTruncated`; binary files return status 'saved_attachment' plus an id for read_attachment/kb_write (bytes stay off-context); oversized files return status 'too_large'.",
  parameters: {
    type: "object",
    additionalProperties: false,
    required: ["repo"],
    properties: {
      repo: {
        type: "string",
        description: "Repository as 'owner/repo', e.g. acme/player-docs.",
      },
      path: {
        type: "string",
        description:
          "File or directory path within the repo. Defaults to the repository root.",
      },
      ref: {
        type: "string",
        description:
          "Branch, tag, or commit SHA. Defaults to the repository's default branch.",
      },
      maxChars: {
        type: "number",
        description:
          "Maximum text-file characters. Defaults to 20,000; maximum 200,000.",
      },
      maxDownloadBytes: {
        type: "number",
        description:
          "Maximum bytes fetched for a file. Defaults to 10 MiB; maximum 25 MiB.",
      },
    },
  },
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
      // like the rest of its pull request work; any other on the PAT.
      const gateway = githubGatewayConfigFor(owner, repo);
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
    return executeRefCheckWait(params, ctx, {
      toolName: "github_get_ref_checks",
      providerName: "GitHub",
      repo: `${owner}/${repo}`,
      ref,
      read: (signal) =>
        githubRefChecks(getGithubToolConfig(), owner, repo, ref, signal),
      observe: (summary) => {
        const config = getGithubToolConfig();
        const remaining = githubRateLimit(config)?.remaining;
        return {
          headSha: summary.sha || ref,
          checks: githubRefChecksVerdict(summary, config, { owner, repo }),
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
    description:
      "List GitHub Actions workflow runs for a repository, filterable by branch, head SHA, event, status, and date. Read-only. Follow a run up with github_get_actions_run for jobs/steps, then github_get_actions_job_log for a failed job.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["repo"],
      properties: {
        repo: { type: "string", description: "Repository as 'owner/repo'." },
        branch: { type: "string", description: "Filter to a head branch." },
        headSha: {
          type: "string",
          description: "Filter to a head commit SHA.",
        },
        event: {
          type: "string",
          description:
            "Filter by triggering event, e.g. push, pull_request, schedule.",
        },
        status: {
          type: "string",
          description:
            "Filter by status (queued/in_progress/completed) or conclusion (success/failure/cancelled/...).",
        },
        created: {
          type: "string",
          description:
            "Filter by created date range, e.g. '>=2026-07-01' or '2026-07-01..2026-07-10'.",
        },
        maxResults: {
          type: "number",
          description: "Maximum runs to return. Defaults to 20, maximum 100.",
        },
      },
    },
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
  description:
    "Fetch one GitHub Actions run with its jobs/steps and, on demand, failed-job annotations — the tool for 'which jobs/steps failed'. Read a failed job's full log with github_get_actions_job_log. Read-only. Bounded.",
  parameters: {
    type: "object",
    additionalProperties: false,
    required: ["repo", "runId"],
    properties: {
      repo: { type: "string", description: "Repository as 'owner/repo'." },
      runId: {
        type: "number",
        description: "Actions run id (from github_list_actions_runs).",
      },
      includeJobs: {
        type: "boolean",
        description: "Include jobs with their steps. Defaults to true.",
      },
      includeAnnotations: {
        type: "boolean",
        description:
          "Include bounded error annotations for failed jobs. Defaults to false.",
      },
      maxJobs: {
        type: "number",
        description: "Maximum jobs to return. Defaults to 30, maximum 100.",
      },
    },
  },
  execute: (params, ctx) =>
    answer(
      (config) => githubGetActionsRun(config, params, localDeps(ctx)),
      params,
    ),
});

const githubGetActionsJobLogTool = defineAgentTool<GetActionsJobLogParams>({
  name: "github_get_actions_job_log",
  label: "GitHub: Actions Job Log",
  description:
    "Fetch one Actions job's log as bounded text (the failing tail by default, since the failure is usually at the end). Takes a JOB id from github_get_actions_run, not a run id. Read-only. Never returns a whole run ZIP.",
  parameters: {
    type: "object",
    additionalProperties: false,
    required: ["repo", "jobId"],
    properties: {
      repo: { type: "string", description: "Repository as 'owner/repo'." },
      jobId: {
        type: "number",
        description: "Actions job id (from github_get_actions_run jobs).",
      },
      maxChars: {
        type: "number",
        description:
          "Maximum log characters. Defaults to 20,000; maximum 100,000.",
      },
      fromEnd: {
        type: "boolean",
        description: "Return the tail (end) of the log. Defaults to true.",
      },
    },
  },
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
