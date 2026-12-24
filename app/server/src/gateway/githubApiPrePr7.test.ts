/**
 * V7 (Task-1450 plan-v03 §4): a FROZEN copy of the edge's `github.api`
 * matcher as gateway client 1.7 shipped it before Task-1450, at main
 * `4639178a` (`gateway/githubApi.ts`, the allowlist through
 * `matchGithubApi`): its 22 ids with their path, query and body rules, the
 * `%2F` refusal in every segment, no `{label}` exception and no thread
 * documents. Never edit it to follow the live matcher: it stands for an edge
 * that does not have Task-1450 yet. The two mutation documents are copied as
 * they were, so a change to what Pandeck sends shows here as a refusal.
 *
 * `tools/github/githubWritesGateway.test.ts` runs the write tools behind it;
 * this file's own tests pin that it is the old table, not the new one.
 */
import { expect, test } from "vitest";
import type { GithubApiMethod, GithubApiRequest } from "./clientMethods.ts";
import { GITHUB_API_IDS, matchGithubApi } from "./githubApi.ts";
import {
  RESOLVE_REVIEW_THREAD,
  REVIEW_THREAD_OF,
  UNRESOLVE_REVIEW_THREAD,
  WATCH_USER,
} from "../githubGraphqlDocuments.ts";
import { PULL_REQUEST_COMMENTS } from "../githubPullRequestCommentEvidence.ts";
import { githubSearchType } from "../githubSearchType.ts";

const MARK_READY =
  "mutation MarkReady($id: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $id }) { pullRequest { title } } }";
const DELETE_REF =
  "mutation($input: UpdateRefsInput!) { updateRefs(input: $input) { clientMutationId } }";

/** Each allowlist entry's id: what a log line shows. */
export const PRE_PR7_GITHUB_API_IDS = [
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
] as const;
type GithubApiId = (typeof PRE_PR7_GITHUB_API_IDS)[number];

const OWNER_RE = /^[A-Za-z0-9._-]{1,100}$/;
const NUMBER_RE = /^[0-9]{1,12}$/;
const UUID_RE =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
/** A commit id as Pandeck sends it: 40 lowercase hex, never SHA-256. */
const OID_RE = /^[0-9a-f]{40}$/;
const ZERO_OID = "0".repeat(40);
/** A GraphQL node id. */
const NODE_ID_RE = /^[A-Za-z0-9_=+/-]{1,256}$/;
const COUNT_RE = /^[1-9][0-9]{0,2}$/;
const BRANCH_MAX = 1024;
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

type Segment =
  | { literal: string }
  | { class: "o" | "r" | "n" | "id" | "uuid" | "oid" }
  /** One or more trailing segments, each a ref component. */
  | { class: "branch" };

function pattern(text: string): Segment[] {
  return text.split("/").map((part): Segment => {
    if (part === "{branch…}") return { class: "branch" };
    const name = /^\{(o|r|n|id|uuid|oid)\}$/.exec(part)?.[1];
    return name
      ? { class: name as "o" | "r" | "n" | "id" | "uuid" | "oid" }
      : { literal: part };
  });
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
];

const GRAPHQL_PATH = pattern("graphql");

/** The path's segments, percent-decoded one by one; undefined if unsafe. */
function decodedSegments(path: string): string[] | undefined {
  const values: string[] = [];
  for (const raw of path.slice(1).split("/")) {
    // An encoded slash would make one segment two after decoding.
    if (raw === "" || /%2f/i.test(raw)) return undefined;
    let value: string;
    try {
      value = decodeURIComponent(raw);
    } catch {
      return undefined;
    }
    if (value === "" || value.includes("/")) return undefined;
    values.push(value);
  }
  return values;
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
  return Buffer.byteLength(query) <= GRAPHQL_DOCUMENT_MAX_BYTES &&
    Object.keys(variables).length <= GRAPHQL_VARIABLES_MAX &&
    isReadQuery(query)
    ? "graphql.query"
    : undefined;
}

/** A request the allowlist admits: its id and what goes to GitHub. */
interface GithubApiMatch {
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
export function matchGithubApiPrePr7(
  request: GithubApiRequest,
): GithubApiMatch | undefined {
  const values = decodedSegments(request.path);
  if (!values) return undefined;
  if (request.ifNoneMatch !== undefined && request.method !== "GET")
    return undefined;
  const path = `/${values.map(encodeURIComponent).join("/")}`;
  const search = new URLSearchParams(Object.entries(request.query)).toString();
  if (request.method === "POST" && pathMatches(GRAPHQL_PATH, values)) {
    if (Object.keys(request.query).length > 0 || !request.body)
      return undefined;
    const id = graphqlId(request.body.value);
    return id ? { id, path, search } : undefined;
  }
  for (const entry of REST) {
    if (entry.method !== request.method || !pathMatches(entry.path, values))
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

// --- the fixture's own checks ----------------------------------------------

function request(
  method: GithubApiMethod,
  path: string,
  query: Record<string, string> = {},
  body?: unknown,
): GithubApiRequest {
  return {
    method,
    path,
    query,
    ...(body !== undefined
      ? { body: { value: body, text: JSON.stringify(body) } }
      : {}),
  };
}

const graphql = (query: string, variables: Record<string, unknown>) =>
  request("POST", "/graphql", {}, { query, variables });

/** One real request per id Task-1450 adds, as the write tools send it. */
const NEW_ID_REQUESTS: ReadonlyArray<[string, GithubApiRequest]> = [
  ["user.get", request("GET", "/user")],
  [
    "pulls.reviewCreate",
    request(
      "POST",
      "/repos/acme/web/pulls/7/reviews",
      {},
      {
        event: "COMMENT",
        body: "Looks fine",
      },
    ),
  ],
  [
    "pulls.commentReply",
    request(
      "POST",
      "/repos/acme/web/pulls/7/comments/5/replies",
      {},
      {
        body: "Done",
      },
    ),
  ],
  [
    "pulls.reviewersSet",
    request(
      "POST",
      "/repos/acme/web/pulls/7/requested_reviewers",
      {},
      {
        reviewers: ["ada"],
      },
    ),
  ],
  [
    "issues.assignees",
    request(
      "DELETE",
      "/repos/acme/web/issues/7/assignees",
      {},
      {
        assignees: ["ada"],
      },
    ),
  ],
  [
    "issues.create",
    request("POST", "/repos/acme/web/issues", {}, { title: "T", body: "" }),
  ],
  [
    "issues.update",
    request("PATCH", "/repos/acme/web/issues/7", {}, { title: "T" }),
  ],
  [
    "issues.labelsAdd",
    request("POST", "/repos/acme/web/issues/7/labels", {}, { labels: ["bug"] }),
  ],
  [
    "issues.labelRemove",
    request("DELETE", "/repos/acme/web/issues/7/labels/bug"),
  ],
  [
    "repo.labels",
    request("GET", "/repos/acme/web/labels", { per_page: "100", page: "1" }),
  ],
  ["branches.get", request("GET", "/repos/acme/web/branches/feature/x")],
  ["actions.run", request("GET", "/repos/acme/web/actions/runs/55")],
  ["actions.job", request("GET", "/repos/acme/web/actions/jobs/66")],
  [
    "actions.rerun",
    request(
      "POST",
      "/repos/acme/web/actions/runs/55/rerun-failed-jobs",
      {},
      {},
    ),
  ],
  ["graphql.reviewThread", graphql(REVIEW_THREAD_OF, { id: "PRRT_1" })],
  [
    "graphql.resolveThread",
    graphql(RESOLVE_REVIEW_THREAD, { threadId: "PRRT_1" }),
  ],
  [
    "graphql.unresolveThread",
    graphql(UNRESOLVE_REVIEW_THREAD, { threadId: "PRRT_1" }),
  ],
];

/**
 * One real request per id added after Task-1450, as Pandeck sends it: the
 * reply Watch's review comment pages (`githubPullRequestReviewComments`),
 * the comment Watch's username read (`githubUserAccountId`) and the workflow
 * Watch's file read and run page (`githubActionsWorkflow`,
 * `githubActionsWorkflowRunsPage`).
 */
const LATER_ID_REQUESTS: ReadonlyArray<[string, GithubApiRequest]> = [
  [
    "pulls.reviewComments",
    request("GET", "/repos/acme/web/pulls/7/comments", {
      per_page: "100",
      page: "1",
    }),
  ],
  ["graphql.watchUser", graphql(WATCH_USER, { login: "ada" })],
  [
    "actions.workflow",
    request("GET", "/repos/acme/web/actions/workflows/ci.yml"),
  ],
  [
    "actions.workflowRuns",
    request("GET", "/repos/acme/web/actions/workflows/3160/runs", {
      per_page: "100",
      page: "1",
    }),
  ],
];

test("the frozen table is the 22 ids before Task-1450, in the live table's order", () => {
  expect(PRE_PR7_GITHUB_API_IDS).toHaveLength(22);
  expect([...PRE_PR7_GITHUB_API_IDS]).toEqual(GITHUB_API_IDS.slice(0, 22));
});

test("every id Task-1450 adds is refused by the frozen matcher and admitted by the live one", () => {
  expect(NEW_ID_REQUESTS).toHaveLength(17);
  expect(NEW_ID_REQUESTS.map(([id]) => id)).toEqual(
    GITHUB_API_IDS.slice(22, 39),
  );
  for (const [id, sent] of NEW_ID_REQUESTS) {
    expect(matchGithubApiPrePr7(sent), id).toBeUndefined();
    expect(matchGithubApi(sent)?.id, id).toBe(id);
  }
});

test("every id added after Task-1450 is refused by the frozen matcher and admitted by the live one", () => {
  expect(LATER_ID_REQUESTS.map(([id]) => id)).toEqual(GITHUB_API_IDS.slice(39));
  expect(GITHUB_API_IDS).toHaveLength(
    PRE_PR7_GITHUB_API_IDS.length +
      NEW_ID_REQUESTS.length +
      LATER_ID_REQUESTS.length,
  );
  for (const [id, sent] of LATER_ID_REQUESTS) {
    expect(matchGithubApiPrePr7(sent), id).toBeUndefined();
    expect(matchGithubApi(sent)?.id, id).toBe(id);
  }
  // The frozen table's own review list stays as it was beside it.
  const reviews = request("GET", "/repos/acme/web/pulls/7/reviews", {
    per_page: "100",
    page: "1",
  });
  expect(matchGithubApiPrePr7(reviews)?.id).toBe("pulls.reviews");
  expect(matchGithubApi(reviews)?.id).toBe("pulls.reviews");
  // An older edge reads a comment Watch's general comment pages as any
  // repository read; only its username read is new, so only a Watch naming
  // a user needs a newer edge.
  for (const after of [null, "Y3Vyc29yOnYyOpK5"]) {
    const page = graphql(PULL_REQUEST_COMMENTS, {
      owner: "acme",
      name: "web",
      number: 7,
      after,
    });
    expect(matchGithubApiPrePr7(page)?.id).toBe("graphql.query");
    expect(matchGithubApi(page)?.id).toBe("graphql.query");
  }
});

test("the frozen matcher keeps the old rules: existing ids pass, an extra key and `%2F` in any segment are refused", () => {
  const existing: ReadonlyArray<[string, GithubApiRequest]> = [
    ["repo.get", request("GET", "/repos/acme/web")],
    [
      "pulls.create",
      request(
        "POST",
        "/repos/acme/web/pulls",
        {},
        {
          title: "T",
          head: "feature/x",
          base: "main",
          body: "",
          draft: true,
        },
      ),
    ],
    [
      "pulls.update",
      request("PATCH", "/repos/acme/web/pulls/7", {}, { body: "B" }),
    ],
    [
      "issues.comment",
      request("POST", "/repos/acme/web/issues/7/comments", {}, { body: "C" }),
    ],
    ["graphql.markReady", graphql(MARK_READY, { id: "PR_7" })],
  ];
  for (const [id, sent] of existing) {
    expect(matchGithubApiPrePr7(sent)?.id, id).toBe(id);
    expect(matchGithubApi(sent)?.id, id).toBe(id);
  }
  // An extra body key stays refused, as it was.
  expect(
    matchGithubApiPrePr7(
      request(
        "PATCH",
        "/repos/acme/web/pulls/7",
        {},
        { body: "B", title: "T" },
      ),
    ),
  ).toBeUndefined();
  expect(
    matchGithubApiPrePr7(
      request("DELETE", "/repos/acme/web/issues/7/labels/area%2Fui"),
    ),
  ).toBeUndefined();
  expect(
    matchGithubApiPrePr7(request("GET", "/repos/acme/web/branches/a%2Fb")),
  ).toBeUndefined();
});
