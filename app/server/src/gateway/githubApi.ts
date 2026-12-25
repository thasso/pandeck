/**
 * The edge's `github.api` (gateway-client 1.6, Task-1448): Pandeck's own
 * GitHub REST and GraphQL calls, sent to `api.github.com` with the client's
 * user's own GitHub token, or with `credential: "pat"` (1.7, Task-1566) the
 * user's personal access token on the gateway; neither leaves the edge.
 *
 * Each call, in this order:
 *
 * 1. decodes the request's shape (`decodeGithubApiRequest`), else
 *    `invalid_params`;
 * 2. matches the closed allowlist below, on the decoded path segments and
 *    the query and body rules, else `github_not_allowed`; an encoded `/` is
 *    refused in every segment but `issues.labelRemove`'s last, the label
 *    name, where it is data (Task-1450);
 *    then, for a request tagged `tool` (1.13, Task-1551) with a tool the
 *    user turned off for Pandeck, `github_tool_off`;
 * 3. takes a slot, at most `perClient` per client and `perEdge` in all, else
 *    `github_busy`;
 * 4. reads the user's GitHub view from the vault (`integrations.get`, user
 *    from the client's registry entry, never the payload), bounded; with
 *    `credential: "pat"` and the edge's switch on, first the user's
 *    `github-pat` record, then the view, and sends with the token only when
 *    its identity is proven (the table at `patCredential`);
 * 5. sends one HTTPS request to `api.github.com`, its TLS name and `Host`
 *    fixed (a test endpoint moves only where to connect), its head rebuilt
 *    from scratch, its path re-encoded from the decoded segments;
 * 6. follows no redirect, stops at `deadlineMs` from the vault's answer to
 *    the last byte (`github_unreachable`) and at `maxAnswerBytes`
 *    (`github_too_large`);
 * 7. answers GitHub's status, five allowlisted headers, body and the
 *    login of the credential sent, whatever the status;
 * 8. logs one line, `github.api: <id|none> <status|code> <ms>ms via
 *    <user|pat|none>`: the credential sent, `none` when nothing was.
 *
 * Steps 1-3 refuse before any vault or GitHub call. A refusal is a typed
 * method failure (`GITHUB_API_FAILURES`), never a GitHub-shaped answer. No
 * owner, repository, number, branch, query value, body, header value or
 * token reaches a log line, and nothing is written.
 */
import https from "node:https";
import type { IncomingMessage } from "node:http";
import {
  CREDENTIAL_ECHO,
  credentialForms,
  credentialMatcher,
} from "../credentialEcho.ts";
import type { TokenEndpoint } from "./claudeRenewal.ts";
import {
  GITHUB_API_ANSWER_HEADERS,
  decodeGithubApiRequest,
  encodeGithubApiAnswer,
  githubApiFailure,
  type GithubApiFailure,
  type GithubApiMethod,
  type GithubApiRequest,
} from "./clientMethods.ts";
import { githubConnectionOf, githubPatOf } from "./githubPat.ts";
import { githubUserToken, type GithubUserProblem } from "./githubUserToken.ts";
import type { IntegrationRecord, VaultPort } from "./vaultPort.ts";
import {
  DELETE_REF,
  MARK_READY,
  RESOLVE_REVIEW_THREAD,
  REVIEW_THREAD_OF,
  UNRESOLVE_REVIEW_THREAD,
  WATCH_USER,
  WATCH_USER_LOGIN,
} from "../githubGraphqlDocuments.ts";
import { githubSearchType } from "../githubSearchType.ts";
import {
  WorkerMethodError,
  type MethodContext,
} from "../workerProtocol/connection.ts";
import type { Payload } from "../workerProtocol/codec.ts";

const API_HOST = "api.github.com";
const API_VERSION = "2022-11-28";
const ANSWER_HEADER_MAX = 2048;

export interface GithubApiLimits {
  /** Calls in flight per client; the next answers `github_busy`. */
  perClient: number;
  /** Calls in flight on this edge, all clients. */
  perEdge: number;
  /** The vault read's bound. */
  vaultMs: number;
  /** From the vault's answer to GitHub's last byte. */
  deadlineMs: number;
  /** GitHub's body, in bytes. */
  maxAnswerBytes: number;
  /**
   * How long a written answer may take to drain to the client. Its slot is
   * held until it has (or is discarded); a client that does not read it in
   * time is ended.
   */
  drainMs: number;
}

const LIMITS: GithubApiLimits = {
  perClient: 8,
  perEdge: 32,
  vaultMs: 10_000,
  deadlineMs: 15_000,
  maxAnswerBytes: 16 * 1024 * 1024,
  drainMs: 65_000,
};

// --- the allowlist ---------------------------------------------------------

/** Each allowlist entry's id: what a log line shows. */
export const GITHUB_API_IDS = [
  "repo.get",
  "pulls.list",
  "pulls.create",
  "pulls.get",
  "pulls.update",
  "pulls.merge",
  "pulls.mergeStatus",
  "pulls.reviewers",
  "pulls.reviews",
  "stacks.get",
  "checks.runs",
  "checks.status",
  "refs.delete",
  "issues.get",
  "issues.comment",
  "user.teams",
  "user.installations",
  "user.installationRepos",
  "search.issues",
  "graphql.query",
  "graphql.markReady",
  "graphql.deleteRef",
  // Pandeck's GitHub write tools in client mode (Task-1450).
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
  "actions.run",
  "actions.job",
  "actions.rerun",
  "graphql.reviewThread",
  "graphql.resolveThread",
  "graphql.unresolveThread",
  // One original inline discussion's replies, for reply Watches.
  "pulls.reviewComments",
  // One username's login and account ID, for comment Watches naming a user.
  "graphql.watchUser",
  // One workflow file's identity and its run pages, for workflow Watches.
  "actions.workflow",
  "actions.workflowRuns",
] as const;
type GithubApiId = (typeof GITHUB_API_IDS)[number];

const OWNER_RE = /^[A-Za-z0-9._-]{1,100}$/;
const NUMBER_RE = /^[0-9]{1,12}$/;
/** A workflow ID as Pandeck sends one: positive canonical decimal, 12 digits. */
const WORKFLOW_ID_RE = /^[1-9][0-9]{0,11}$/;
/**
 * A workflow file name as Pandeck sends one: one ASCII segment, no leading
 * dot, ending `.yml` or `.yaml`. Mirrors Pandeck's own grammar
 * (`githubActionsWorkflowEvidence.ts`), which the gateway may not import.
 */
const WORKFLOW_FILE_RE = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,90}\.ya?ml$/;
const UUID_RE =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
/** A commit id as Pandeck sends it: 40 lowercase hex, never SHA-256. */
const OID_RE = /^[0-9a-f]{40}$/;
const ZERO_OID = "0".repeat(40);
/** A GraphQL node id. */
const NODE_ID_RE = /^[A-Za-z0-9_=+/-]{1,256}$/;
const COUNT_RE = /^[1-9][0-9]{0,2}$/;
const BRANCH_MAX = 1024;
const LABEL_MAX = 256;
const SEARCH_Q_MAX = 1024;
const GRAPHQL_DOCUMENT_MAX_BYTES = 64 * 1024;
const GRAPHQL_VARIABLES_MAX = 64;
const GRAPHQL_ROOTS = new Set(["repository", "viewer"]);

/** What git refuses in a ref name, besides controls and space. */
const REF_FORBIDDEN = new Set(["~", "^", ":", "?", "*", "[", "\\"]);

const isName = (value: string): boolean =>
  OWNER_RE.test(value) && value !== "." && value !== "..";

/**
 * One component of a branch name by git's ref rules, a little stricter:
 * non-empty, no leading `.` or `-`, no trailing `.` or `.lock`, no `..` or
 * `@{`, no control character, space or any of `~^:?*[\`, never `@`.
 */
function isRefComponent(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= 255 &&
    value !== "@" &&
    !value.startsWith(".") &&
    !value.startsWith("-") &&
    !value.endsWith(".") &&
    !value.endsWith(".lock") &&
    !value.includes("..") &&
    !value.includes("@{") &&
    ![...value].some((ch) => {
      const code = ch.charCodeAt(0);
      return code <= 0x20 || code === 0x7f || REF_FORBIDDEN.has(ch);
    })
  );
}

/** A branch name of one or more ref components joined by `/`. */
function isBranch(value: string): boolean {
  return value.length <= BRANCH_MAX && value.split("/").every(isRefComponent);
}

/**
 * A label name as a path segment: 1-256 characters, any `/` in it data, no
 * C0 control character or DEL, never `.` or `..` (a URL parser collapses
 * those, encoded or not, into another endpoint).
 */
function isLabel(value: string): boolean {
  const length = [...value].length;
  return (
    length >= 1 &&
    length <= LABEL_MAX &&
    value !== "." &&
    value !== ".." &&
    ![...value].some((ch) => {
      const code = ch.charCodeAt(0);
      return code <= 0x1f || code === 0x7f;
    })
  );
}

type SegmentClass =
  | "o"
  | "r"
  | "n"
  | "id"
  | "uuid"
  | "oid"
  | "label"
  | "workflowId"
  | "workflowFile";

type Segment =
  | { literal: string }
  | { class: SegmentClass }
  /** One or more trailing segments, each a ref component. */
  | { class: "branch" };

function pattern(text: string): Segment[] {
  return text.split("/").map((part): Segment => {
    if (part === "{branch…}") return { class: "branch" };
    const name = /^\{(o|r|n|id|uuid|oid|label|workflowId|workflowFile)\}$/.exec(
      part,
    )?.[1];
    return name ? { class: name as SegmentClass } : { literal: part };
  });
}

/** Whether `segments` ends in `{label}`, the one place a `/` is data. */
function endsInLabel(segments: Segment[]): boolean {
  const last = segments.at(-1);
  return !!last && "class" in last && last.class === "label";
}

function segmentMatches(
  segment: Exclude<Segment, { class: "branch" }>,
  value: string,
): boolean {
  if ("literal" in segment) return value === segment.literal;
  switch (segment.class) {
    case "o":
    case "r":
      return isName(value);
    case "n":
    case "id":
      return NUMBER_RE.test(value);
    case "uuid":
      return UUID_RE.test(value);
    case "oid":
      return OID_RE.test(value);
    case "label":
      return isLabel(value);
    case "workflowId":
      return WORKFLOW_ID_RE.test(value);
    case "workflowFile":
      return WORKFLOW_FILE_RE.test(value);
  }
}

/** Whether decoded `values` fill `segments` exactly. */
function pathMatches(segments: Segment[], values: string[]): boolean {
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i]!;
    if ("class" in segment && segment.class === "branch")
      return (
        i === segments.length - 1 &&
        values.length > i &&
        isBranch(values.slice(i).join("/"))
      );
    if (i >= values.length || !segmentMatches(segment, values[i]!))
      return false;
  }
  return values.length === segments.length;
}

type QueryRule = (value: string) => boolean;
const count =
  (max: number): QueryRule =>
  (value) =>
    COUNT_RE.test(value) && Number(value) <= max;
const oneOf =
  (...values: string[]): QueryRule =>
  (value) =>
    values.includes(value);
/** `owner:branch`, GitHub's `head` filter. */
const headFilter: QueryRule = (value) => {
  const colon = value.indexOf(":");
  return (
    colon > 0 &&
    isName(value.slice(0, colon)) &&
    isBranch(value.slice(colon + 1))
  );
};
/**
 * A search with a standalone issue or pull request type qualifier outside
 * any quoted phrase; ambiguous quoting is refused.
 */
const typedSearch: QueryRule = (value) =>
  value.length <= SEARCH_Q_MAX && githubSearchType(value) === "typed";

type BodyRule = (body: unknown) => boolean;

function plain(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Exactly `keys`, each own. */
function keysExactly(
  value: Record<string, unknown>,
  keys: readonly string[],
): boolean {
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((key) => own.includes(key));
}

const createBody: BodyRule = (body) => {
  const value = plain(body);
  if (!value) return false;
  const types: Record<string, string> = {
    title: "string",
    body: "string",
    head: "string",
    base: "string",
    draft: "boolean",
  };
  return Object.keys(value).every(
    (key) => Object.hasOwn(types, key) && typeof value[key] === types[key],
  );
};
const updateBody: BodyRule = (body) => {
  const value = plain(body);
  if (!value || Object.keys(value).length !== 1) return false;
  if (Object.hasOwn(value, "base")) return typeof value.base === "string";
  if (Object.hasOwn(value, "body")) return typeof value.body === "string";
  return value.state === "closed";
};
const mergeBody: BodyRule = (body) => {
  const value = plain(body);
  return (
    !!value &&
    keysExactly(value, ["merge_method", "sha", "merge_action"]) &&
    ["merge", "squash", "rebase"].includes(value.merge_method as string) &&
    typeof value.sha === "string" &&
    OID_RE.test(value.sha) &&
    value.merge_action === "direct_merge"
  );
};
const commentBody: BodyRule = (body) => {
  const value = plain(body);
  return (
    !!value && keysExactly(value, ["body"]) && typeof value.body === "string"
  );
};

/** Every own key among `keys`. */
function keysWithin(
  value: Record<string, unknown>,
  keys: readonly string[],
): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}

/** An array of `min` to `max` strings, each passing `each`. */
function stringsOf(
  value: unknown,
  min: number,
  max: number,
  each: (item: string) => boolean = () => true,
): boolean {
  return (
    Array.isArray(value) &&
    value.length >= min &&
    value.length <= max &&
    value.every((item) => typeof item === "string" && each(item))
  );
}

/** Absent, or a string. */
const optionalString = (value: Record<string, unknown>, key: string) =>
  !Object.hasOwn(value, key) || typeof value[key] === "string";

/** One inline review comment: a path, a positive line, an optional side. */
const reviewComment = (item: unknown): boolean => {
  const value = plain(item);
  return (
    !!value &&
    keysWithin(value, ["path", "line", "side", "body"]) &&
    typeof value.path === "string" &&
    typeof value.body === "string" &&
    Number.isSafeInteger(value.line) &&
    (value.line as number) >= 1 &&
    (!Object.hasOwn(value, "side") ||
      value.side === "LEFT" ||
      value.side === "RIGHT")
  );
};
/** A submitted review: its event always, never a pending draft. */
const reviewBody: BodyRule = (body) => {
  const value = plain(body);
  return (
    !!value &&
    keysWithin(value, ["event", "body", "comments"]) &&
    ["COMMENT", "APPROVE", "REQUEST_CHANGES"].includes(value.event as string) &&
    optionalString(value, "body") &&
    (!Object.hasOwn(value, "comments") ||
      (Array.isArray(value.comments) &&
        value.comments.length >= 1 &&
        value.comments.length <= 100 &&
        value.comments.every(reviewComment)))
  );
};
/** Users, teams or both to request or cancel; each list 1-100 names. */
const reviewersBody: BodyRule = (body) => {
  const value = plain(body);
  return (
    !!value &&
    Object.keys(value).length > 0 &&
    keysWithin(value, ["reviewers", "team_reviewers"]) &&
    Object.values(value).every((list) => stringsOf(list, 1, 100, isName))
  );
};
const assigneesBody: BodyRule = (body) => {
  const value = plain(body);
  return (
    !!value &&
    keysExactly(value, ["assignees"]) &&
    stringsOf(value.assignees, 1, 10, isName)
  );
};
const issueCreateBody: BodyRule = (body) => {
  const value = plain(body);
  return (
    !!value &&
    keysWithin(value, ["title", "body", "labels", "assignees"]) &&
    typeof value.title === "string" &&
    optionalString(value, "body") &&
    (!Object.hasOwn(value, "labels") || stringsOf(value.labels, 0, 100)) &&
    (!Object.hasOwn(value, "assignees") ||
      stringsOf(value.assignees, 0, 10, isName))
  );
};
const issueUpdateBody: BodyRule = (body) => {
  const value = plain(body);
  return (
    !!value &&
    Object.keys(value).length > 0 &&
    keysWithin(value, ["title", "body", "state", "state_reason"]) &&
    optionalString(value, "title") &&
    optionalString(value, "body") &&
    (!Object.hasOwn(value, "state") ||
      value.state === "open" ||
      value.state === "closed") &&
    (!Object.hasOwn(value, "state_reason") ||
      ["completed", "not_planned", "reopened"].includes(
        value.state_reason as string,
      ))
  );
};
const labelsAddBody: BodyRule = (body) => {
  const value = plain(body);
  return (
    !!value && keysExactly(value, ["labels"]) && stringsOf(value.labels, 1, 100)
  );
};
/** Exactly `{}`: a re-run takes no options. */
const emptyBody: BodyRule = (body) => {
  const value = plain(body);
  return !!value && Object.keys(value).length === 0;
};

interface Entry {
  id: Exclude<GithubApiId, `graphql.${string}`>;
  method: GithubApiMethod;
  path: Segment[];
  query: Readonly<Record<string, QueryRule>>;
  /** Keys the query must hold. */
  required?: readonly string[];
  /** Without one, the request carries no body. */
  body?: BodyRule;
}

const PAGED_10 = { per_page: count(100), page: count(10) };

const REST: readonly Entry[] = [
  { id: "repo.get", method: "GET", path: pattern("repos/{o}/{r}"), query: {} },
  {
    id: "pulls.list",
    method: "GET",
    path: pattern("repos/{o}/{r}/pulls"),
    query: {
      state: oneOf("open", "all"),
      base: isBranch,
      head: headFilter,
      per_page: count(100),
      page: count(20),
      sort: oneOf("created", "updated"),
      direction: oneOf("asc", "desc"),
    },
  },
  {
    id: "pulls.create",
    method: "POST",
    path: pattern("repos/{o}/{r}/pulls"),
    query: {},
    body: createBody,
  },
  {
    id: "pulls.get",
    method: "GET",
    path: pattern("repos/{o}/{r}/pulls/{n}"),
    query: {},
  },
  {
    id: "pulls.update",
    method: "PATCH",
    path: pattern("repos/{o}/{r}/pulls/{n}"),
    query: {},
    body: updateBody,
  },
  {
    id: "pulls.merge",
    method: "PUT",
    path: pattern("repos/{o}/{r}/pulls/{n}/merge-async"),
    query: {},
    body: mergeBody,
  },
  {
    id: "pulls.mergeStatus",
    method: "GET",
    path: pattern("repos/{o}/{r}/pulls/{n}/merge-async/{uuid}"),
    query: {},
  },
  {
    id: "pulls.reviewers",
    method: "GET",
    path: pattern("repos/{o}/{r}/pulls/{n}/requested_reviewers"),
    query: PAGED_10,
  },
  {
    id: "pulls.reviews",
    method: "GET",
    path: pattern("repos/{o}/{r}/pulls/{n}/reviews"),
    query: PAGED_10,
  },
  {
    id: "stacks.get",
    method: "GET",
    path: pattern("repos/{o}/{r}/stacks/{n}"),
    query: {},
  },
  {
    id: "checks.runs",
    method: "GET",
    path: pattern("repos/{o}/{r}/commits/{oid}/check-runs"),
    query: { per_page: count(100) },
  },
  {
    id: "checks.status",
    method: "GET",
    path: pattern("repos/{o}/{r}/commits/{oid}/status"),
    query: { per_page: count(100) },
  },
  {
    id: "refs.delete",
    method: "DELETE",
    path: pattern("repos/{o}/{r}/git/refs/heads/{branch…}"),
    query: {},
  },
  {
    id: "issues.get",
    method: "GET",
    path: pattern("repos/{o}/{r}/issues/{n}"),
    query: {},
  },
  {
    id: "issues.comment",
    method: "POST",
    path: pattern("repos/{o}/{r}/issues/{n}/comments"),
    query: {},
    body: commentBody,
  },
  {
    id: "user.teams",
    method: "GET",
    path: pattern("user/teams"),
    query: { per_page: count(100) },
  },
  {
    id: "user.installations",
    method: "GET",
    path: pattern("user/installations"),
    query: { per_page: count(100), page: count(5) },
  },
  {
    id: "user.installationRepos",
    method: "GET",
    path: pattern("user/installations/{id}/repositories"),
    query: { per_page: count(100), page: count(30) },
  },
  {
    id: "search.issues",
    method: "GET",
    path: pattern("search/issues"),
    query: {
      q: typedSearch,
      sort: oneOf("updated"),
      order: oneOf("desc"),
      per_page: count(10),
    },
    required: ["q"],
  },
  // Pandeck's GitHub write tools in client mode (Task-1450): their cards'
  // writes and the reads their proposals and executors make.
  { id: "user.get", method: "GET", path: pattern("user"), query: {} },
  {
    id: "pulls.reviewCreate",
    method: "POST",
    path: pattern("repos/{o}/{r}/pulls/{n}/reviews"),
    query: {},
    body: reviewBody,
  },
  {
    id: "pulls.commentReply",
    method: "POST",
    path: pattern("repos/{o}/{r}/pulls/{n}/comments/{id}/replies"),
    query: {},
    body: commentBody,
  },
  ...(["POST", "DELETE"] as const).map((method): Entry => ({
    id: "pulls.reviewersSet",
    method,
    path: pattern("repos/{o}/{r}/pulls/{n}/requested_reviewers"),
    query: {},
    body: reviewersBody,
  })),
  ...(["POST", "DELETE"] as const).map((method): Entry => ({
    id: "issues.assignees",
    method,
    path: pattern("repos/{o}/{r}/issues/{n}/assignees"),
    query: {},
    body: assigneesBody,
  })),
  {
    id: "issues.create",
    method: "POST",
    path: pattern("repos/{o}/{r}/issues"),
    query: {},
    body: issueCreateBody,
  },
  {
    id: "issues.update",
    method: "PATCH",
    path: pattern("repos/{o}/{r}/issues/{n}"),
    query: {},
    body: issueUpdateBody,
  },
  {
    id: "issues.labelsAdd",
    method: "POST",
    path: pattern("repos/{o}/{r}/issues/{n}/labels"),
    query: {},
    body: labelsAddBody,
  },
  {
    id: "issues.labelRemove",
    method: "DELETE",
    path: pattern("repos/{o}/{r}/issues/{n}/labels/{label}"),
    query: {},
  },
  {
    id: "repo.labels",
    method: "GET",
    path: pattern("repos/{o}/{r}/labels"),
    query: { per_page: count(100), page: count(5) },
  },
  {
    id: "branches.get",
    method: "GET",
    path: pattern("repos/{o}/{r}/branches/{branch…}"),
    query: {},
  },
  {
    id: "actions.run",
    method: "GET",
    path: pattern("repos/{o}/{r}/actions/runs/{id}"),
    query: {},
  },
  {
    id: "actions.job",
    method: "GET",
    path: pattern("repos/{o}/{r}/actions/jobs/{id}"),
    query: {},
  },
  ...[
    "repos/{o}/{r}/actions/runs/{id}/rerun",
    "repos/{o}/{r}/actions/runs/{id}/rerun-failed-jobs",
    "repos/{o}/{r}/actions/jobs/{id}/rerun",
  ].map((path): Entry => ({
    id: "actions.rerun",
    method: "POST",
    path: pattern(path),
    query: {},
    body: emptyBody,
  })),
  {
    id: "pulls.reviewComments",
    method: "GET",
    path: pattern("repos/{o}/{r}/pulls/{n}/comments"),
    query: PAGED_10,
    required: ["per_page", "page"],
  },
  // Workflow Watches: one workflow by its file name, never a catalog, and
  // its run pages by the numeric workflow ID the file read proved, always
  // exactly 100 rows a page and at most ten pages.
  {
    id: "actions.workflow",
    method: "GET",
    path: pattern("repos/{o}/{r}/actions/workflows/{workflowFile}"),
    query: {},
  },
  {
    id: "actions.workflowRuns",
    method: "GET",
    path: pattern("repos/{o}/{r}/actions/workflows/{workflowId}/runs"),
    query: { per_page: oneOf("100"), page: count(10) },
    required: ["per_page", "page"],
  },
];

const GRAPHQL_PATH = pattern("graphql");

/**
 * The path's segments, percent-decoded one by one; undefined if unsafe. An
 * encoded slash would make one segment two after decoding, so it is refused
 * in every segment but the last; there it is marked (`slashInLast`), and only
 * an entry ending in `{label}` takes it, as data.
 */
function decodedSegments(
  path: string,
): { values: string[]; slashInLast: boolean } | undefined {
  const raws = path.slice(1).split("/");
  const values: string[] = [];
  let slashInLast = false;
  for (const [i, raw] of raws.entries()) {
    if (raw === "") return undefined;
    if (/%2f/i.test(raw)) {
      if (i !== raws.length - 1) return undefined;
      slashInLast = true;
    }
    let value: string;
    try {
      value = decodeURIComponent(raw);
    } catch {
      return undefined;
    }
    if (value === "") return undefined;
    values.push(value);
  }
  return { values, slashInLast };
}

function queryMatches(
  entry: Entry,
  query: Readonly<Record<string, string>>,
): boolean {
  for (const [key, value] of Object.entries(query)) {
    const rule = Object.hasOwn(entry.query, key) ? entry.query[key] : undefined;
    if (!rule || !rule(value)) return false;
  }
  return (entry.required ?? []).every((key) => Object.hasOwn(query, key));
}

// --- GraphQL ---------------------------------------------------------------

type Token =
  | { kind: "name"; value: string }
  | { kind: "punct"; value: string }
  | { kind: "value" };

/**
 * GraphQL's tokens, skipping whitespace, commas, comments, strings and block
 * strings (as one `value` token each, like numbers); undefined for a
 * character GraphQL has no token for.
 */
function lex(source: string): Token[] | undefined {
  const tokens: Token[] = [];
  let i = 0;
  while (i < source.length) {
    const c = source[i]!;
    if (
      c === " " ||
      c === "\t" ||
      c === "\n" ||
      c === "\r" ||
      c === "," ||
      c === "﻿"
    ) {
      i++;
    } else if (c === "#") {
      while (i < source.length && source[i] !== "\n" && source[i] !== "\r") i++;
    } else if (source.startsWith('"""', i)) {
      i += 3;
      for (;;) {
        if (i >= source.length) return undefined;
        if (source.startsWith('\\"""', i)) i += 4;
        else if (source.startsWith('"""', i)) {
          i += 3;
          break;
        } else i++;
      }
      tokens.push({ kind: "value" });
    } else if (c === '"') {
      i++;
      for (;;) {
        if (i >= source.length) return undefined;
        const d = source[i]!;
        if (d === "\n" || d === "\r") return undefined;
        if (d === "\\") i += 2;
        else if (d === '"') {
          i++;
          break;
        } else i++;
      }
      tokens.push({ kind: "value" });
    } else if (/[_A-Za-z]/.test(c)) {
      const start = i;
      while (i < source.length && /[_0-9A-Za-z]/.test(source[i]!)) i++;
      tokens.push({ kind: "name", value: source.slice(start, i) });
    } else if (/[-0-9]/.test(c)) {
      i++;
      while (i < source.length && /[0-9.eE+-]/.test(source[i]!)) i++;
      tokens.push({ kind: "value" });
    } else if (source.startsWith("...", i)) {
      i += 3;
      tokens.push({ kind: "punct", value: "..." });
    } else if ("!$&():=@[]{|}".includes(c)) {
      i++;
      tokens.push({ kind: "punct", value: c });
    } else return undefined;
  }
  return tokens;
}

const isPunct = (token: Token | undefined, value: string): boolean =>
  token?.kind === "punct" && token.value === value;

/** The index after the group opening at `start`; undefined if unbalanced. */
function skipGroup(
  tokens: Token[],
  start: number,
  open: string,
  close: string,
): number | undefined {
  let depth = 0;
  for (let i = start; i < tokens.length; i++) {
    if (isPunct(tokens[i], open)) depth++;
    else if (isPunct(tokens[i], close) && --depth === 0) return i + 1;
  }
  return undefined;
}

/** The index after any directives (`@name(args)`) from `i`. */
function skipDirectives(tokens: Token[], i: number): number | undefined {
  let at: number | undefined = i;
  while (at !== undefined && isPunct(tokens[at], "@")) {
    if (tokens[at + 1]?.kind !== "name") return undefined;
    at += 2;
    if (isPunct(tokens[at], "(")) at = skipGroup(tokens, at, "(", ")");
  }
  return at;
}

/**
 * A read-only document: exactly one operation, `query` or an anonymous
 * selection set, and no other definition (no `mutation`, `subscription` or
 * `fragment`); its top-level selections only `repository` and `viewer`
 * fields, aliased or not, never a fragment spread or inline fragment.
 */
function isReadQuery(source: string): boolean {
  const tokens = lex(source);
  if (!tokens) return false;
  let i: number | undefined = 0;
  const first = tokens[0];
  if (first?.kind === "name") {
    if (first.value !== "query") return false;
    i = 1;
    if (tokens[i]?.kind === "name") i++;
    if (isPunct(tokens[i], "(")) i = skipGroup(tokens, i, "(", ")");
    if (i !== undefined) i = skipDirectives(tokens, i);
  }
  if (i === undefined || !isPunct(tokens[i], "{")) return false;
  const end = skipGroup(tokens, i, "{", "}");
  // Exactly one definition: nothing after the operation's selection set.
  if (end === undefined || end !== tokens.length) return false;
  // The top-level selections, between the outer braces.
  let at: number | undefined = i + 1;
  while (at !== undefined && at < end - 1) {
    let field = tokens[at];
    if (field?.kind !== "name") return false;
    if (isPunct(tokens[at + 1], ":")) {
      at += 2;
      field = tokens[at];
      if (field?.kind !== "name") return false;
    }
    if (!GRAPHQL_ROOTS.has(field.value)) return false;
    at++;
    if (isPunct(tokens[at], "(")) at = skipGroup(tokens, at, "(", ")");
    if (at !== undefined) at = skipDirectives(tokens, at);
    if (at !== undefined && isPunct(tokens[at], "{"))
      at = skipGroup(tokens, at, "{", "}");
  }
  return at === end - 1;
}

/** `graphql.deleteRef`'s variables: exactly one branch deletion. */
function isDeleteRefVariables(variables: Record<string, unknown>): boolean {
  if (!keysExactly(variables, ["input"])) return false;
  const input = plain(variables.input);
  if (
    !input ||
    !keysExactly(input, ["repositoryId", "refUpdates"]) ||
    typeof input.repositoryId !== "string" ||
    !NODE_ID_RE.test(input.repositoryId) ||
    !Array.isArray(input.refUpdates) ||
    input.refUpdates.length !== 1
  )
    return false;
  const update = plain(input.refUpdates[0]);
  return (
    !!update &&
    keysExactly(update, ["name", "beforeOid", "afterOid", "force"]) &&
    typeof update.name === "string" &&
    update.name.startsWith("refs/heads/") &&
    isBranch(update.name.slice("refs/heads/".length)) &&
    typeof update.beforeOid === "string" &&
    OID_RE.test(update.beforeOid) &&
    update.afterOid === ZERO_OID &&
    update.force === true
  );
}

/** The exact thread documents: their id and their one node-id variable. */
const THREAD_DOCUMENTS = new Map<
  string,
  { id: GithubApiId; variable: "id" | "threadId" }
>([
  [REVIEW_THREAD_OF, { id: "graphql.reviewThread", variable: "id" }],
  [
    RESOLVE_REVIEW_THREAD,
    { id: "graphql.resolveThread", variable: "threadId" },
  ],
  [
    UNRESOLVE_REVIEW_THREAD,
    { id: "graphql.unresolveThread", variable: "threadId" },
  ],
]);

function graphqlId(body: unknown): GithubApiId | undefined {
  const value = plain(body);
  if (!value || !keysExactly(value, ["query", "variables"])) return undefined;
  const { query } = value;
  const variables = plain(value.variables);
  if (typeof query !== "string" || !variables) return undefined;
  if (query === MARK_READY)
    return keysExactly(variables, ["id"]) &&
      typeof variables.id === "string" &&
      NODE_ID_RE.test(variables.id)
      ? "graphql.markReady"
      : undefined;
  if (query === DELETE_REF)
    return isDeleteRefVariables(variables) ? "graphql.deleteRef" : undefined;
  // The thread and user documents, by exact text before the read lexer: the
  // lexer admits no `node` or `user` root, and no other such query is
  // forwarded.
  if (query === WATCH_USER)
    return keysExactly(variables, ["login"]) &&
      typeof variables.login === "string" &&
      WATCH_USER_LOGIN.test(variables.login)
      ? "graphql.watchUser"
      : undefined;
  const thread = THREAD_DOCUMENTS.get(query);
  if (thread)
    return keysExactly(variables, [thread.variable]) &&
      typeof variables[thread.variable] === "string" &&
      NODE_ID_RE.test(variables[thread.variable] as string)
      ? thread.id
      : undefined;
  return Buffer.byteLength(query) <= GRAPHQL_DOCUMENT_MAX_BYTES &&
    Object.keys(variables).length <= GRAPHQL_VARIABLES_MAX &&
    isReadQuery(query)
    ? "graphql.query"
    : undefined;
}

/** A request the allowlist admits: its id and what goes to GitHub. */
export interface GithubApiMatch {
  id: GithubApiId;
  /** The path, re-encoded from its decoded segments. */
  path: string;
  /** The query string, without `?`; empty for none. */
  search: string;
}

/**
 * The allowlist entry `request` matches, or undefined. The path is matched
 * decoded, segment by segment, never by prefix; only the listed query keys
 * pass, each by its rule; a body only where the entry takes one, by its
 * rule; `ifNoneMatch` only on a GET.
 */
export function matchGithubApi(
  request: GithubApiRequest,
): GithubApiMatch | undefined {
  const decoded = decodedSegments(request.path);
  if (!decoded) return undefined;
  const { values, slashInLast } = decoded;
  if (request.ifNoneMatch !== undefined && request.method !== "GET")
    return undefined;
  const path = `/${values.map(encodeURIComponent).join("/")}`;
  const search = new URLSearchParams(Object.entries(request.query)).toString();
  if (
    request.method === "POST" &&
    !slashInLast &&
    pathMatches(GRAPHQL_PATH, values)
  ) {
    if (Object.keys(request.query).length > 0 || !request.body)
      return undefined;
    const id = graphqlId(request.body.value);
    return id ? { id, path, search } : undefined;
  }
  for (const entry of REST) {
    if (
      entry.method !== request.method ||
      (slashInLast && !endsInLabel(entry.path)) ||
      !pathMatches(entry.path, values)
    )
      continue;
    if (!queryMatches(entry, request.query)) return undefined;
    if (
      entry.body
        ? !request.body || !entry.body(request.body.value)
        : request.body
    )
      return undefined;
    return { id: entry.id, path, search };
  }
  return undefined;
}

// --- the call --------------------------------------------------------------

export interface GithubApiDeps {
  vault: Pick<VaultPort, "integrationGet">;
  /**
   * The edge's `githubPersonalTokens` switch (Task-1566), read at edge
   * start: off, `credential: "pat"` is served exactly as without it and no
   * `github-pat` record is read.
   */
  githubPersonalTokens?: boolean;
  /**
   * Whether the user turned the Pandeck-hosted `tool` off for Pandeck
   * (Task-1551, the edge's tool exposure store): a request tagged with it is
   * refused `github_tool_off` before its slot and any vault read.
   */
  toolOff: (userId: string, tool: string) => boolean;
  log: (line: string) => void;
  /** Test seam: where to connect for api.github.com; TLS still checks it. */
  endpoint?: TokenEndpoint | undefined;
  /** Test seam: shorter bounds. */
  limits?: Partial<GithubApiLimits> | undefined;
}

export interface GithubApi {
  /** One `github.api` call for `client`, its user from the registry. */
  call(
    payload: Payload,
    client: { id: string; userId: string },
    signal: AbortSignal,
    /**
     * The response's settle hook. With it, a call's slot is held until its
     * answer has drained to the client (or was discarded), so a client that
     * stops reading holds at most its slots' answers, and is ended after
     * `drainMs`. Without it (a direct caller), the slot ends with the call.
     */
    output?: MethodContext,
  ): Promise<Payload>;
  /** Calls holding a slot, all clients. */
  readonly inFlight: number;
}

const VAULT_FAILURES: Record<GithubUserProblem, GithubApiFailure> = {
  not_connected: "github_not_connected",
  reconnect: "github_reconnect",
  vault_locked: "vault_locked",
  vault_unavailable: "vault_unavailable",
};

/** Ends a call with `code`; `shown` is what the log line says instead. */
class CallEnd extends Error {
  constructor(
    readonly code: GithubApiFailure,
    readonly shown: string = code,
  ) {
    super(code);
  }
}

type Upstream = {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
};

function answerHeaders(response: IncomingMessage): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const name of GITHUB_API_ANSWER_HEADERS) {
    const value = response.headers[name];
    if (typeof value === "string" && value.length <= ANSWER_HEADER_MAX)
      headers[name] = value;
  }
  return headers;
}

export function createGithubApi(deps: GithubApiDeps): GithubApi {
  const limits = { ...LIMITS, ...deps.limits };
  const perClient = new Map<string, number>();
  let inFlight = 0;

  const take = (clientId: string): (() => void) | undefined => {
    const held = perClient.get(clientId) ?? 0;
    if (held >= limits.perClient || inFlight >= limits.perEdge)
      return undefined;
    perClient.set(clientId, held + 1);
    inFlight++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      inFlight--;
      const left = (perClient.get(clientId) ?? 1) - 1;
      if (left > 0) perClient.set(clientId, left);
      else perClient.delete(clientId);
    };
  };

  /** The vault's record, bounded and settled however the vault behaves. */
  const readVault = (
    userId: string,
    signal: AbortSignal,
    integration: "github" | "github-pat" = "github",
  ): Promise<IntegrationRecord> => {
    const bound = AbortSignal.any([
      signal,
      AbortSignal.timeout(limits.vaultMs),
    ]);
    return new Promise((resolve) => {
      const done = (record: IntegrationRecord): void => {
        bound.removeEventListener("abort", onAbort);
        resolve(record);
      };
      const onAbort = (): void => done({ ok: false, unavailable: true });
      if (bound.aborted) return onAbort();
      bound.addEventListener("abort", onAbort, { once: true });
      deps.vault
        .integrationGet(userId, integration, { signal: bound })
        .catch((): IntegrationRecord => ({ ok: false, unavailable: true }))
        .then(done, () => done({ ok: false, unavailable: true }));
    });
  };

  /**
   * The credential a `credential: "pat"` call sends (plan-v03 §4), read
   * after the slot. The token's record first:
   *
   * | token record          | GitHub connection   | answer                   |
   * | --------------------- | ------------------- | ------------------------ |
   * | absent (or vault 1.3) | any                 | the connection, as today |
   * | locked                | any                 | `vault_locked`           |
   * | unavailable/malformed | any                 | `vault_unavailable`      |
   * | ok                    | ok, same id         | the token                |
   * | ok                    | absent              | the token                |
   * | ok                    | ok, other id        | `github_pat_other_user`  |
   * | ok                    | rejected            | `github_identity_unproven` |
   * | ok                    | locked              | `vault_locked`           |
   * | ok                    | unavailable/malformed | `vault_unavailable`    |
   *
   * A refusal sends nothing, and never falls back to the user's token (PD11).
   */
  const patCredential = async (
    userId: string,
    signal: AbortSignal,
  ): Promise<{ login: string; token: string; via: "user" | "pat" }> => {
    const pat = githubPatOf(await readVault(userId, signal, "github-pat"));
    if (signal.aborted) throw new CallEnd("github_unreachable", "cancelled");
    if (pat.kind === "locked") throw new CallEnd("vault_locked");
    if (pat.kind === "unavailable") throw new CallEnd("vault_unavailable");
    const record = await readVault(userId, signal);
    if (signal.aborted) throw new CallEnd("github_unreachable", "cancelled");
    if (pat.kind === "absent") return userCredential(record);
    const connection = githubConnectionOf(record);
    switch (connection.kind) {
      case "absent":
        break;
      case "ok":
        if (connection.githubUserId !== pat.record.githubUserId)
          throw new CallEnd("github_pat_other_user");
        break;
      case "rejected":
        throw new CallEnd("github_identity_unproven");
      case "locked":
        throw new CallEnd("vault_locked");
      case "malformed":
      case "unavailable":
        throw new CallEnd("vault_unavailable");
    }
    return { login: pat.record.login, token: pat.record.token, via: "pat" };
  };

  /** The user's own token from the connection's record, as PR5 reads it. */
  const userCredential = (
    record: IntegrationRecord,
  ): { login: string; token: string; via: "user" } => {
    const view = githubUserToken(record);
    if (!view.ok) throw new CallEnd(VAULT_FAILURES[view.problem]);
    return { login: view.login, token: view.accessToken, via: "user" };
  };

  /** One request to GitHub; settles once, whatever happens. */
  const send = (
    request: GithubApiRequest,
    match: GithubApiMatch,
    accessToken: string,
    signal: AbortSignal,
  ): Promise<Upstream> =>
    new Promise((resolve, reject) => {
      let settled = false;
      const body =
        request.body !== undefined
          ? Buffer.from(request.body.text, "utf8")
          : undefined;
      const req = https.request({
        host: deps.endpoint?.connect.host ?? API_HOST,
        port: deps.endpoint?.connect.port ?? 443,
        servername: API_HOST,
        ...(deps.endpoint?.ca ? { ca: deps.endpoint.ca } : {}),
        agent: false,
        method: request.method,
        path: match.search ? `${match.path}?${match.search}` : match.path,
        // Rebuilt from scratch: nothing of the client's head is copied.
        headers: {
          Host: API_HOST,
          Authorization: `Bearer ${accessToken}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": API_VERSION,
          "User-Agent": "pandeck-gateway",
          ...(request.ifNoneMatch !== undefined
            ? { "If-None-Match": request.ifNoneMatch }
            : {}),
          ...(body
            ? {
                "Content-Type": "application/json",
                "Content-Length": body.length,
              }
            : {}),
        },
      });
      const finish = (outcome: { ok: Upstream } | { end: CallEnd }): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        req.destroy();
        if ("ok" in outcome) resolve(outcome.ok);
        else reject(outcome.end);
      };
      const onAbort = (): void =>
        finish({ end: new CallEnd("github_unreachable", "cancelled") });
      const timer = setTimeout(
        () => finish({ end: new CallEnd("github_unreachable", "timeout") }),
        limits.deadlineMs,
      );
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) onAbort();
      req.on("error", () => finish({ end: new CallEnd("github_unreachable") }));
      req.on("response", (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > limits.maxAnswerBytes)
            finish({ end: new CallEnd("github_too_large") });
          else chunks.push(chunk);
        });
        response.on("aborted", () =>
          finish({ end: new CallEnd("github_unreachable") }),
        );
        response.on("error", () =>
          finish({ end: new CallEnd("github_unreachable") }),
        );
        response.on("end", () =>
          finish({
            ok: {
              status: response.statusCode ?? 0,
              headers: answerHeaders(response),
              body: Buffer.concat(chunks),
            },
          }),
        );
      });
      req.end(body);
    });

  return {
    async call(payload, client, signal, output) {
      const started = performance.now();
      let id: GithubApiId | undefined;
      let shown = "failed";
      let via: "user" | "pat" | "none" = "none";
      let release: (() => void) | undefined;
      try {
        let request: GithubApiRequest;
        try {
          request = decodeGithubApiRequest(payload);
        } catch (err) {
          if (err instanceof WorkerMethodError) shown = err.code;
          throw err;
        }
        const match = matchGithubApi(request);
        if (!match) throw new CallEnd("github_not_allowed");
        id = match.id;
        // Attribution only: the tag never changes routing or credential.
        if (
          request.tool !== undefined &&
          deps.toolOff(client.userId, request.tool)
        )
          throw new CallEnd("github_tool_off");
        release = take(client.id);
        if (!release) throw new CallEnd("github_busy");
        if (output) {
          // The response, whatever it is, now owns the slot until it settles.
          output.onSettled(release, {
            ms: limits.drainMs,
            reason: "a github.api answer did not drain",
          });
          release = undefined;
        }
        let credential: { login: string; token: string; via: "user" | "pat" };
        if (request.credential === "pat" && deps.githubPersonalTokens) {
          credential = await patCredential(client.userId, signal);
        } else {
          const record = await readVault(client.userId, signal);
          if (signal.aborted)
            throw new CallEnd("github_unreachable", "cancelled");
          credential = userCredential(record);
        }
        via = credential.via;
        const answer = await send(request, match, credential.token, signal);
        const matcher = credentialMatcher(credentialForms(credential.token));
        // The decoder caps UTF-16 length. The raw byte cap also bounds that
        // length, even when UTF-8 decoding replaces an ill-formed sequence.
        const scrubbed = matcher.scrubText(
          answer.body,
          limits.maxAnswerBytes,
          false,
        );
        if (scrubbed.kind === "unsafe")
          throw new CallEnd("github_unreachable", CREDENTIAL_ECHO);
        if (scrubbed.kind === "too_large")
          throw new CallEnd("github_too_large", CREDENTIAL_ECHO);
        for (const [name, value] of Object.entries(answer.headers))
          if (matcher.holds(value)) delete answer.headers[name];
        shown = String(answer.status);
        return encodeGithubApiAnswer({
          ...answer,
          body: scrubbed.body,
          login: credential.login,
        });
      } catch (err) {
        if (err instanceof CallEnd) {
          shown = err.shown;
          githubApiFailure(err.code);
        }
        throw err;
      } finally {
        release?.();
        deps.log(
          `github.api: ${id ?? "none"} ${shown} ${Math.round(performance.now() - started)}ms via ${via}`,
        );
      }
    },
    get inFlight() {
      return inFlight;
    },
  };
}
