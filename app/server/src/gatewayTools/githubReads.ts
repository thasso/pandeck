/**
 * The edge's 11 GitHub reads (Task-1449): Pandeck's own `github_*` reads,
 * with the same schemas, descriptions and payloads where the contracts are
 * the same (`githubReadSchemas.ts`), run as the calling user with one
 * credential per call: their GitHub connection's token or, under the
 * identity rule, their personal access token (Task-1566, `githubRoute` in
 * `github.ts`). The six repository-scoped reads name their repository so the
 * route can preflight it; the five unscoped ones route without. Read-only,
 * no approval.
 *
 * Where the edge differs from the local tools (plan-v02 §3):
 * - `github_search_issues` refuses a query that names no type (D7), before
 *   the credential read;
 * - a bare repository name is refused: the edge has no default owner;
 * - `github_org_activity` needs `org` and reads the day in `timeZone`, UTC
 *   unless given, as the routed credential's login;
 * - `github_get_content` answers a binary file with status `binary` and its
 *   metadata, never the bytes (PR6-D2), and names `github_download_file`,
 *   the edge's file tool (`githubDownload.ts`), for them;
 * - failures are fixed texts (`githubEdgeRead.ts`).
 */
import {
  githubGetIssue,
  githubGetPullRequest,
  githubIssueQueryOf,
  githubListRepositories,
  githubSearchCode,
  githubSearchIssues,
  githubSearchRepositories,
  type GithubGetIssueParams,
  type GithubGetPullRequestParams,
  type GithubListRepositoriesParams,
  type GithubSearchCodeParams,
  type GithubSearchIssuesParams,
  type GithubSearchRepositoriesParams,
} from "../githubRead.ts";
import {
  githubGetActionsJobLog,
  githubGetActionsRun,
  githubListActionsRuns,
  type GithubGetActionsJobLogParams,
  type GithubGetActionsRunParams,
  type GithubListActionsRunsParams,
} from "../githubReadActions.ts";
import { githubOrgActivity } from "../githubReadActivity.ts";
import {
  githubGetContent,
  type GithubGetContentParams,
} from "../githubReadContent.ts";
import {
  GITHUB_GET_ACTIONS_JOB_LOG_DESCRIPTION,
  GITHUB_GET_ACTIONS_RUN_DESCRIPTION,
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
} from "../githubReadSchemas.ts";
import type { GithubToolDescriptor, ObjectSchema } from "./descriptor.ts";
import { runEdgeGithubRead } from "./githubEdgeRead.ts";

/** Answers with file content or patches up to 200,000 characters. */
const CONTENT_RESULT_CHARS = 450_000;
/** Answers with a diff or a log up to 100,000 characters. */
const DIFF_RESULT_CHARS = 250_000;
/** Long lists. */
const LIST_RESULT_CHARS = 150_000;

const READ = {
  effect: "read",
  actionKey: "github:read",
  integration: "github",
} as const;

/** The D7 rule, which a description of the edge's issue search states. */
export const GITHUB_EDGE_SEARCH_ISSUES_DESCRIPTION = `${GITHUB_SEARCH_ISSUES_DESCRIPTION} Through the gateway the query must name its type, is:issue or is:pr, one search per type.`;

const githubSearchIssuesEdge: GithubToolDescriptor = {
  ...READ,
  name: "github_search_issues",
  description: GITHUB_EDGE_SEARCH_ISSUES_DESCRIPTION,
  inputSchema: githubSearchIssuesParamsSchema,
  execute: (params, ctx) =>
    runEdgeGithubRead(
      ctx,
      (config) =>
        githubSearchIssues(config, params as GithubSearchIssuesParams, {
          signal: ctx.signal,
          requireSearchType: true,
        }),
      {
        check: () => {
          githubIssueQueryOf(params.q as string, true);
        },
      },
    ),
};

const githubGetIssueEdge: GithubToolDescriptor = {
  ...READ,
  name: "github_get_issue",
  description: GITHUB_GET_ISSUE_DESCRIPTION,
  inputSchema: githubGetIssueParamsSchema,
  maxResultChars: DIFF_RESULT_CHARS,
  execute: (params, ctx) =>
    runEdgeGithubRead(
      ctx,
      (config) =>
        githubGetIssue(config, params as GithubGetIssueParams, {
          signal: ctx.signal,
        }),
      { repo: params.repo as string },
    ),
};

const githubGetPullRequestEdge: GithubToolDescriptor = {
  ...READ,
  name: "github_get_pull_request",
  description: GITHUB_GET_PULL_REQUEST_DESCRIPTION,
  inputSchema: githubGetPullRequestParamsSchema,
  maxResultChars: CONTENT_RESULT_CHARS,
  execute: (params, ctx) =>
    runEdgeGithubRead(
      ctx,
      (config) =>
        githubGetPullRequest(config, params as GithubGetPullRequestParams, {
          signal: ctx.signal,
        }),
      { repo: params.repo as string },
    ),
};

/** The local schema with `org` required, no default owner, and a zone. */
export const githubOrgActivityEdgeSchema = {
  type: "object",
  additionalProperties: false,
  required: ["org"],
  properties: {
    org: { type: "string", description: "Organization login, e.g. acme." },
    date: {
      type: "string",
      description: "Day as YYYY-MM-DD in timeZone. Defaults to today there.",
    },
    timeZone: {
      type: "string",
      description:
        "IANA time zone the day is read in, e.g. Europe/Berlin. Defaults to UTC.",
    },
    maxEvents: githubOrgActivityParamsSchema.properties.maxEvents,
  },
} as const satisfies ObjectSchema;

const githubOrgActivityEdge: GithubToolDescriptor = {
  ...READ,
  name: "github_org_activity",
  description: GITHUB_ORG_ACTIVITY_DESCRIPTION,
  inputSchema: githubOrgActivityEdgeSchema,
  maxResultChars: LIST_RESULT_CHARS,
  execute: (params, ctx) => {
    const { org, date, timeZone, maxEvents } = params as {
      org: string;
      date?: string;
      timeZone?: string;
      maxEvents?: number;
    };
    return runEdgeGithubRead(ctx, (config, route) =>
      githubOrgActivity(
        config,
        {
          org,
          ...(date !== undefined ? { date } : {}),
          ...(maxEvents !== undefined ? { maxEvents } : {}),
        },
        {
          signal: ctx.signal,
          timeZone: timeZone?.trim() || "UTC",
          login: route.login,
        },
      ),
    );
  },
};

const githubListRepositoriesEdge: GithubToolDescriptor = {
  ...READ,
  name: "github_list_repositories",
  description: GITHUB_LIST_REPOSITORIES_DESCRIPTION,
  inputSchema: githubListRepositoriesParamsSchema,
  maxResultChars: LIST_RESULT_CHARS,
  execute: (params, ctx) =>
    runEdgeGithubRead(ctx, (config) =>
      githubListRepositories(config, params as GithubListRepositoriesParams, {
        signal: ctx.signal,
      }),
    ),
};

const githubSearchRepositoriesEdge: GithubToolDescriptor = {
  ...READ,
  name: "github_search_repositories",
  description: GITHUB_SEARCH_REPOSITORIES_DESCRIPTION,
  inputSchema: githubSearchRepositoriesParamsSchema,
  execute: (params, ctx) =>
    runEdgeGithubRead(ctx, (config) =>
      githubSearchRepositories(
        config,
        params as GithubSearchRepositoriesParams,
        { signal: ctx.signal },
      ),
    ),
};

const githubSearchCodeEdge: GithubToolDescriptor = {
  ...READ,
  name: "github_search_code",
  description: GITHUB_SEARCH_CODE_DESCRIPTION,
  inputSchema: githubSearchCodeParamsSchema,
  execute: (params, ctx) =>
    runEdgeGithubRead(ctx, (config) =>
      githubSearchCode(config, params as GithubSearchCodeParams, {
        signal: ctx.signal,
      }),
    ),
};

/** The local description, with what a binary file answers here. */
export const GITHUB_EDGE_GET_CONTENT_DESCRIPTION =
  "Read a file or list a directory in a repository at an optional ref via the Contents API. Read-only. Text files return bounded UTF-8 content with `contentTruncated`; binary files return status 'binary' with their metadata and no contents (download them with github_download_file); oversized files return status 'too_large'.";

const githubGetContentEdge: GithubToolDescriptor = {
  ...READ,
  name: "github_get_content",
  description: GITHUB_EDGE_GET_CONTENT_DESCRIPTION,
  inputSchema: githubGetContentParamsSchema,
  maxResultChars: CONTENT_RESULT_CHARS,
  execute: (params, ctx) =>
    runEdgeGithubRead(
      ctx,
      (config) =>
        githubGetContent(config, params as GithubGetContentParams, {
          signal: ctx.signal,
        }),
      { repo: params.repo as string },
    ),
};

const githubListActionsRunsEdge: GithubToolDescriptor = {
  ...READ,
  name: "github_list_actions_runs",
  description: GITHUB_LIST_ACTIONS_RUNS_DESCRIPTION,
  inputSchema: githubListActionsRunsParamsSchema,
  maxResultChars: LIST_RESULT_CHARS,
  execute: (params, ctx) =>
    runEdgeGithubRead(
      ctx,
      (config) =>
        githubListActionsRuns(config, params as GithubListActionsRunsParams, {
          signal: ctx.signal,
        }),
      { repo: params.repo as string },
    ),
};

const githubGetActionsRunEdge: GithubToolDescriptor = {
  ...READ,
  name: "github_get_actions_run",
  description: GITHUB_GET_ACTIONS_RUN_DESCRIPTION,
  inputSchema: githubGetActionsRunParamsSchema,
  maxResultChars: LIST_RESULT_CHARS,
  execute: (params, ctx) =>
    runEdgeGithubRead(
      ctx,
      (config) =>
        githubGetActionsRun(config, params as GithubGetActionsRunParams, {
          signal: ctx.signal,
        }),
      { repo: params.repo as string },
    ),
};

const githubGetActionsJobLogEdge: GithubToolDescriptor = {
  ...READ,
  name: "github_get_actions_job_log",
  description: GITHUB_GET_ACTIONS_JOB_LOG_DESCRIPTION,
  inputSchema: githubGetActionsJobLogParamsSchema,
  maxResultChars: DIFF_RESULT_CHARS,
  execute: (params, ctx) =>
    runEdgeGithubRead(
      ctx,
      (config) =>
        githubGetActionsJobLog(config, params as GithubGetActionsJobLogParams, {
          signal: ctx.signal,
        }),
      { repo: params.repo as string },
    ),
};

/** The 11, in the local groups' order. */
export const GITHUB_EDGE_READS: readonly GithubToolDescriptor[] = [
  githubListRepositoriesEdge,
  githubSearchRepositoriesEdge,
  githubSearchCodeEdge,
  githubGetContentEdge,
  githubSearchIssuesEdge,
  githubGetIssueEdge,
  githubGetPullRequestEdge,
  githubOrgActivityEdge,
  githubListActionsRunsEdge,
  githubGetActionsRunEdge,
  githubGetActionsJobLogEdge,
];
