import { AtlassianHttpError } from "../atlassian/atlassianFetch.ts";
import {
  CREDENTIAL_ECHO,
  credentialForms,
  credentialMatcher,
} from "../credentialEcho.ts";
import { jiraGet, jiraPost } from "../jiraClient.ts";
import { jiraConfigOf } from "./atlassian.ts";
import type { ToolCaller } from "./host.ts";
import { atlassianCredentialOutcome } from "./toolCredential.ts";

export interface JiraApiRequest {
  site: string;
  method: "GET" | "POST";
  path: string;
  query?: Record<string, string | string[]>;
  body?: unknown;
}
export type JiraApiAnswer =
  { ok: true; body: string } | { ok: false; code: string; status?: number };

// The body bound of decodeJiraApiAnswer in gateway/clientMethods.ts.
const MAX_BODY_BYTES = 4 * 1024 * 1024;

function route(r: JiraApiRequest): string | undefined {
  if (!/^[a-z0-9][a-z0-9-]{0,62}\.atlassian\.net$/.test(r.site)) return;
  if (r.method === "GET" && r.body === undefined) {
    const { watchAccountId, ...query } = r.query ?? {};
    if (
      typeof watchAccountId === "string" &&
      /^[A-Za-z0-9:_-]{1,128}$/.test(watchAccountId)
    ) {
      if (
        /^\/rest\/api\/3\/issue\/[1-9]\d{0,31}\/comment\/[1-9]\d{0,31}$/.test(
          r.path,
        ) &&
        !Object.keys(query).length
      )
        return "comment.get";
      if (/^\/rest\/api\/3\/issue\/[1-9]\d{0,31}\/comment$/.test(r.path)) {
        const { startAt, maxResults, orderBy, ...rest } = query;
        if (
          !Object.keys(rest).length &&
          typeof startAt === "string" &&
          /^(0|[1-9]\d{0,5})$/.test(startAt) &&
          maxResults === "50" &&
          orderBy === "-created"
        )
          return "comment.page";
      }
    }
  }
  // The Watch author picker's people search: a short query, ten answers.
  if (
    r.method === "GET" &&
    r.body === undefined &&
    r.path === "/rest/api/3/user/search"
  ) {
    const { query, maxResults, ...rest } = r.query ?? {};
    return !Object.keys(rest).length &&
      typeof query === "string" &&
      query.trim().length > 0 &&
      query.length <= 100 &&
      maxResults === "10"
      ? "user.search"
      : undefined;
  }
  const routes: [string, string, RegExp, string[]][] = [
    [
      "issue.get",
      "GET",
      /^\/rest\/api\/3\/issue\/[A-Za-z0-9_-]{1,100}$/,
      ["fields"],
    ],
    [
      "issue.editmeta",
      "GET",
      /^\/rest\/api\/3\/issue\/[A-Za-z0-9_-]{1,100}\/editmeta$/,
      [],
    ],
    ["issue.bulkfetch", "POST", /^\/rest\/api\/3\/issue\/bulkfetch$/, []],
    ["search.jql", "POST", /^\/rest\/api\/3\/search\/jql$/, []],
    [
      "project.get",
      "GET",
      /^\/rest\/api\/3\/project\/[A-Za-z0-9_-]{1,100}$/,
      [],
    ],
    ["myself", "GET", /^\/rest\/api\/3\/myself$/, []],
    ["field.list", "GET", /^\/rest\/api\/3\/field$/, []],
    [
      "user.bulk",
      "GET",
      /^\/rest\/api\/3\/user\/bulk$/,
      ["accountId", "startAt", "maxResults"],
    ],
  ];
  return routes.find(
    ([, method, path, keys]) =>
      method === r.method &&
      path.test(r.path) &&
      Object.keys(r.query ?? {}).every((k) => keys.includes(k)),
  )?.[0];
}

function commentFields(value: unknown, includeBody: boolean): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { id, created, author, body } = value as Record<string, unknown>;
  const accountId =
    author && typeof author === "object" && !Array.isArray(author)
      ? (author as Record<string, unknown>).accountId
      : undefined;
  return {
    id: typeof id === "string" ? id : null,
    created: typeof created === "string" ? created : null,
    ...(typeof accountId === "string" ? { author: { accountId } } : {}),
    ...(includeBody ? { body } : {}),
  };
}

/** Each found person's account ID, display name and active flag; nothing else. */
function userFields(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { accountId, displayName, active } = value as Record<string, unknown>;
  return {
    accountId: typeof accountId === "string" ? accountId : null,
    displayName: typeof displayName === "string" ? displayName : null,
    active: active === true,
  };
}

function projection(routeId: string, value: unknown): unknown {
  if (routeId === "user.search")
    return Array.isArray(value) ? value.slice(0, 10).map(userFields) : null;
  if (routeId === "comment.get") return commentFields(value, true);
  if (
    routeId !== "comment.page" ||
    !value ||
    typeof value !== "object" ||
    Array.isArray(value)
  )
    return value;
  const { total, startAt, maxResults, comments } = value as Record<
    string,
    unknown
  >;
  return {
    total,
    startAt,
    maxResults,
    comments: Array.isArray(comments)
      ? comments.map((comment) => commentFields(comment, false))
      : null,
  };
}

export function createJiraApi(
  log: (line: string) => void,
  deadlineMs = 30_000,
) {
  const slots = new Map<string, number>();
  return async (
    request: JiraApiRequest,
    caller: Omit<ToolCaller, "exposed">,
  ): Promise<JiraApiAnswer> => {
    const id = route(request);
    if (!id) return { ok: false, code: "jira_not_allowed" };
    const active = slots.get(caller.clientId) ?? 0;
    if (active >= 8) return { ok: false, code: "jira_busy" };
    slots.set(caller.clientId, active + 1);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      const n = (slots.get(caller.clientId) ?? 1) - 1;
      if (n) slots.set(caller.clientId, n);
      else slots.delete(caller.clientId);
    };
    caller.onSettled?.(release);
    const deadline = AbortSignal.timeout(deadlineMs);
    const signal = caller.signal
      ? AbortSignal.any([deadline, caller.signal])
      : deadline;
    const start = Date.now();
    let answer: JiraApiAnswer = { ok: false, code: "failed" };
    let credentialEcho = false;
    try {
      const outcome = await atlassianCredentialOutcome(caller, signal);
      if (!outcome.ok) {
        const codes = {
          absent: "jira_not_connected",
          invalid: "jira_rejected",
          rejected: "jira_rejected",
          locked: "jira_vault_unavailable",
          unavailable: "jira_vault_unavailable",
        };
        answer = { ok: false, code: codes[outcome.reason] };
      } else if (outcome.credential.site !== request.site) {
        answer = { ok: false, code: "jira_other_site" };
      } else {
        const query = new URLSearchParams();
        for (const [k, v] of Object.entries(request.query ?? {})) {
          if (k === "watchAccountId") continue;
          for (const value of Array.isArray(v) ? v : [v])
            query.append(k, value);
        }
        const path = request.path + (query.size ? `?${query}` : "");
        const config = jiraConfigOf(outcome.credential);
        const isWatchRead = id.startsWith("comment.");
        const strict = {
          signal,
          maxResponseBytes: MAX_BODY_BYTES,
          retry: false,
        };
        // Both reads use the exact credential this request acquired. A gateway
        // connection changed between pages must not mix two authors' authority.
        if (isWatchRead) {
          const user = await jiraGet<{ accountId?: unknown }>(
            config,
            "/rest/api/3/myself",
            undefined,
            strict,
          );
          if (user?.accountId !== request.query?.watchAccountId)
            throw new AtlassianHttpError("Jira Watch account mismatch", 403);
        }
        const json =
          request.method === "GET"
            ? await jiraGet(
                config,
                path,
                undefined,
                isWatchRead || id === "user.search" ? strict : { signal },
              )
            : await jiraPost(config, path, request.body, undefined, {
                signal,
                retry: true,
              });
        const text = JSON.stringify(projection(id, json) ?? {});
        // The Atlassian transport parses JSON before this call gets it. Keep
        // the existing cap on that result, both to bound the new byte scan and
        // to avoid allocating a second copy of an already oversized answer.
        if (Buffer.byteLength(text) > MAX_BODY_BYTES)
          answer = { ok: false, code: "result_too_large" };
        else {
          const credential = outcome.credential;
          const forms =
            "accessToken" in credential
              ? credentialForms(credential.accessToken)
              : credentialForms(credential.token, credential.email);
          const scrubbed = credentialMatcher(forms).scrubText(
            Buffer.from(text),
            MAX_BODY_BYTES,
          );
          if ("body" in scrubbed) answer = { ok: true, body: scrubbed.body };
          else {
            credentialEcho =
              scrubbed.kind === "unsafe" || scrubbed.credentialEcho;
            answer = {
              ok: false,
              code: scrubbed.kind === "unsafe" ? "failed" : "result_too_large",
            };
          }
        }
      }
    } catch (err) {
      answer = caller.signal?.aborted
        ? { ok: false, code: "cancelled" }
        : deadline.aborted
          ? { ok: false, code: "timeout" }
          : err instanceof AtlassianHttpError
            ? err.status === 401 || err.status === 403
              ? { ok: false, code: "jira_rejected" }
              : { ok: false, code: "jira_http", status: err.status }
            : { ok: false, code: "failed" };
    } finally {
      if (!caller.onSettled) release();
    }
    log(
      `jira.api: ${id} ${credentialEcho ? CREDENTIAL_ECHO : answer.ok ? 200 : answer.code} ${Date.now() - start}ms`,
    );
    return answer;
  };
}
