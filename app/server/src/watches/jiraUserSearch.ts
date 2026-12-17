/**
 * The Watch author picker's people search (`docs/watches.md`): one bounded
 * Jira user search through the enabled Jira integration, local or gateway,
 * with no fallback between them. Answers carry the site searched and, per
 * person, only the account ID, display name and active flag. Nothing is
 * stored; a Watch keeps the chosen account ID alone.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  jiraSiteOf,
  type JiraUserOption,
  type JiraUserSearchResponse,
} from "@assistant/shared/watches";
import { AtlassianHttpError } from "../atlassian/atlassianFetch.ts";
import { sendJson, type HeaderFactory } from "../httpJson.ts";
import { deadlineSignal, raceAbort } from "../httpRetry.ts";
import { jiraGet } from "../jiraClient.ts";
import { getPinnedJiraReadConfig } from "../jiraSettings.ts";
import { accountIdPattern, jiraReadFence } from "./watchJira.ts";

const MAX_RESULTS = 10;
const MAX_QUERY = 100;
const MAX_NAME = 200;
const MAX_ACTIVE = 4;
const CALL_MS = 15_000;

let active = 0;

class JiraUserSearchError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

function people(answer: unknown): JiraUserOption[] {
  if (!Array.isArray(answer))
    throw new JiraUserSearchError(
      "Jira returned an unexpected people search answer.",
      502,
    );
  const seen = new Set<string>();
  const users: JiraUserOption[] = [];
  for (const row of answer.slice(0, MAX_RESULTS)) {
    if (!row || typeof row !== "object" || Array.isArray(row)) continue;
    const { accountId, displayName, active } = row as Record<string, unknown>;
    if (
      typeof accountId !== "string" ||
      !accountIdPattern.test(accountId) ||
      seen.has(accountId)
    )
      continue;
    const name =
      typeof displayName === "string"
        ? displayName.replace(/\s+/g, " ").trim().slice(0, MAX_NAME)
        : "";
    seen.add(accountId);
    users.push({ accountId, displayName: name, active: active === true });
  }
  return users;
}

function reason(error: unknown): JiraUserSearchError {
  if (error instanceof JiraUserSearchError) return error;
  if (error instanceof AtlassianHttpError) {
    if (error.status === 429)
      return new JiraUserSearchError(
        "Jira rate limited the search. Try again shortly.",
        502,
      );
    if (error.status === 401 || error.status === 403)
      return new JiraUserSearchError(
        "Jira didn't allow searching people with this connection. Enter the exact account ID instead.",
        502,
      );
  }
  return new JiraUserSearchError(
    "Couldn't search Jira people. Try again, or enter the exact account ID instead.",
    502,
  );
}

/** Up to ten people Jira finds for `query`, on the site it searched. */
export async function searchJiraUsers(
  query: string,
  signal?: AbortSignal,
): Promise<JiraUserSearchResponse> {
  const text = query.trim();
  if (!text || text.length > MAX_QUERY)
    throw new JiraUserSearchError(
      `Enter 1 to ${MAX_QUERY} characters to search.`,
      400,
    );
  if (active >= MAX_ACTIVE)
    throw new JiraUserSearchError(
      "Too many people searches at once. Try again shortly.",
      429,
    );
  active++;
  try {
    const bounded = deadlineSignal(CALL_MS, signal);
    bounded.throwIfAborted();
    const config = await raceAbort(getPinnedJiraReadConfig(), bounded);
    if (!config)
      throw new JiraUserSearchError(
        "Enable and connect Jira in Settings to search people.",
        409,
      );
    const site = jiraSiteOf(config.jiraHost);
    if (!site)
      throw new JiraUserSearchError(
        "Watches need a configured HTTPS Jira site.",
        409,
      );
    const isCurrent = jiraReadFence(config);
    const check = () => {
      bounded.throwIfAborted();
      if (!isCurrent())
        throw new JiraUserSearchError(
          "The Jira connection changed during the search. Search again or enter the exact account ID.",
          409,
        );
    };
    check();
    const answer = await jiraGet<unknown>(
      config,
      "/rest/api/3/user/search",
      { query: text, maxResults: String(MAX_RESULTS) },
      {
        retry: false,
        maxResponseBytes: 512 * 1024,
        signal: bounded,
        beforeGatewayDispatch: check,
      },
    );
    check();
    return { site, users: people(answer) };
  } catch (error) {
    throw reason(error);
  } finally {
    active--;
  }
}

/** `GET /api/jira/users?query=`, behind the usual `/api` token and origin gate. */
export async function handleJiraUserSearchApi(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  headers: HeaderFactory,
): Promise<void> {
  if (req.method !== "GET") {
    sendJson(req, res, headers, 405, { error: "Method not allowed" });
    return;
  }
  // A browser that moved on (a newer query, a closed form) stops the read.
  const gone = new AbortController();
  const onClose = () => gone.abort();
  res.once("close", onClose);
  try {
    const answer = await searchJiraUsers(
      url.searchParams.get("query") ?? "",
      gone.signal,
    );
    if (!gone.signal.aborted) sendJson(req, res, headers, 200, answer);
  } catch (error) {
    if (gone.signal.aborted) return;
    const failure = reason(error);
    sendJson(req, res, headers, failure.status, { error: failure.message });
  } finally {
    res.off("close", onClose);
  }
}
