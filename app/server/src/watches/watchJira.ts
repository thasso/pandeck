import { jiraSiteOf } from "@assistant/shared/watches";
import { AtlassianHttpError } from "../atlassian/atlassianFetch.ts";
import { credentialForms, credentialMatcher } from "../credentialEcho.ts";
import { jiraGet, type JiraConfig } from "../jiraClient.ts";
import {
  cachedJiraReadConfig,
  getPinnedJiraReadConfig,
  type JiraReadConfig,
} from "../jiraSettings.ts";
import {
  isJiraWatch,
  type JiraWatchCursor,
  type JiraWatchDefinition,
  type WatchRecord,
} from "../db/watchStore.ts";

const JIRA_WATCH_PAGE_SIZE = 50;
const CALL_MS = 25_000;

export const jiraId = /^[1-9]\d{0,31}$/;
export const issueKeyPattern = /^[A-Z][A-Z0-9_]{0,62}-[1-9]\d{0,31}$/;
export const accountIdPattern = /^[A-Za-z0-9:_-]{1,128}$/;

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new WatchJiraError("Jira returned an incomplete comment response.");
  return value as Record<string, unknown>;
}

export class WatchJiraError extends Error {}

export function assertWatchJiraCurrent(isCurrent: () => boolean): void {
  if (!isCurrent())
    throw new WatchJiraError("The Jira connection changed during the check.");
}

export function watchJiraReason(error: unknown): string {
  if (error instanceof WatchJiraError) return error.message;
  if (error instanceof AtlassianHttpError) {
    if (error.status === 429)
      return "Jira rate limited the check. It will retry later.";
    if (error.status === 401 || error.status === 403)
      return "Jira denied access. Check the connection and issue permissions.";
    if (error.status === 404)
      return "Jira couldn't find the issue or comment, or it isn't visible to the connected account.";
  }
  return "Couldn't read Jira. Check the connection and try again. Gateway clients need an edge that supports comment reads.";
}

export interface JiraWatchComment extends Required<JiraWatchCursor> {
  authorAccountId?: string;
}

function parseComment(value: unknown): JiraWatchComment {
  const row = object(value);
  const author = row.author == null ? undefined : object(row.author).accountId;
  const createdAtMs =
    typeof row.created === "string" ? Date.parse(row.created) : NaN;
  if (
    typeof row.id !== "string" ||
    !jiraId.test(row.id) ||
    !Number.isSafeInteger(createdAtMs)
  )
    throw new WatchJiraError(
      "Jira returned a comment without a valid ID or creation time.",
    );
  return {
    commentId: row.id,
    createdAtMs,
    ...(typeof author === "string" && accountIdPattern.test(author)
      ? { authorAccountId: author }
      : {}),
  };
}

interface CommentPage {
  total: number;
  comments: JiraWatchComment[];
}

function parsePage(value: unknown, startAt: number): CommentPage {
  const body = object(value);
  const { total, comments, maxResults } = body;
  if (
    body.startAt !== startAt ||
    typeof total !== "number" ||
    !Number.isSafeInteger(total) ||
    total < 0 ||
    typeof maxResults !== "number" ||
    !Number.isSafeInteger(maxResults) ||
    maxResults < 1 ||
    !Array.isArray(comments) ||
    comments.length !==
      Math.min(maxResults, JIRA_WATCH_PAGE_SIZE, Math.max(0, total - startAt))
  )
    throw new WatchJiraError(
      "Jira returned an incomplete comment page. The Watch will retry without moving its cursor.",
    );
  return { total, comments: comments.map(parseComment) };
}

export interface WatchJira {
  site: string;
  authority: JiraWatchDefinition["authority"];
  assertCurrent(): Promise<void>;
  isCurrent(): boolean;
  issue(key: string): Promise<{ issueId: string; issueKey: string }>;
  page(issueId: string, startAt: number): Promise<CommentPage>;
  comment(issueId: string, commentId: string): Promise<JiraWatchComment>;
  excerpt(issueId: string, commentId: string): Promise<string>;
}

function normalizedSite(config: JiraConfig): string {
  const site = jiraSiteOf(config.jiraHost);
  if (!site)
    throw new WatchJiraError("Watches need a configured HTTPS Jira site.");
  return site;
}

function sameConfig(a: JiraReadConfig, b: JiraReadConfig): boolean {
  if (
    a.readGeneration !== b.readGeneration ||
    jiraSiteOf(a.jiraHost) !== jiraSiteOf(b.jiraHost)
  )
    return false;
  if ("gateway" in a) return "gateway" in b;
  if ("atlassianToken" in a)
    return (
      "atlassianToken" in b &&
      a.atlassianEmail === b.atlassianEmail &&
      a.atlassianToken === b.atlassianToken
    );
  return (
    "bearerToken" in b &&
    a.bearerToken === b.bearerToken &&
    a.cloudId === b.cloudId
  );
}

/** Pin the enabled Jira read config; once a change is seen, this read cannot resume. */
export function jiraReadFence(config: JiraReadConfig): () => boolean {
  let changed = false;
  return () => {
    if (changed) return false;
    const current = cachedJiraReadConfig();
    changed = current === null || !sameConfig(config, current);
    return !changed;
  };
}

export function sameWatchAuthority(row: WatchRecord, jira: WatchJira): boolean {
  if (!isJiraWatch(row)) return false;
  const { source, authority } = row.definition;
  return (
    source.site === jira.site &&
    authority.mode === jira.authority.mode &&
    authority.accountId === jira.authority.accountId
  );
}

/** A bounded plaintext excerpt. Don't traverse arbitrary properties, links or ADF attrs. */
function excerptOf(body: unknown): string {
  if (typeof body === "string") return body.slice(0, 2000);
  let result = "";
  const stack: unknown[] = [body];
  for (
    let visited = 0;
    stack.length && result.length < 2000 && visited < 2048;
    visited++
  ) {
    const node = stack.pop();
    if (!node || typeof node !== "object" || Array.isArray(node)) continue;
    const { type, text, content } = node as Record<string, unknown>;
    if (type === "text" && typeof text === "string")
      result += text.slice(0, 2000 - result.length);
    if (type === "paragraph" || type === "heading" || type === "hardBreak")
      result += "\n";
    if (Array.isArray(content))
      for (
        let i = Math.min(content.length, 2048 - stack.length) - 1;
        i >= 0;
        i--
      )
        stack.push(content[i]);
  }
  return result.trim().slice(0, 2000);
}

export async function connectWatchJira(
  signal?: AbortSignal,
  beforeDispatch?: () => void,
): Promise<WatchJira> {
  const config = await getPinnedJiraReadConfig();
  if (!config)
    throw new WatchJiraError(
      "Enable and connect Jira in Settings to use this Watch.",
    );
  const site = normalizedSite(config);
  const settingsCurrent = jiraReadFence(config);
  let accountChanged = false;
  const isCurrent = () => !accountChanged && settingsCurrent();
  const checkConnection = () => assertWatchJiraCurrent(isCurrent);
  const checkDispatch = () => {
    checkConnection();
    beforeDispatch?.();
  };
  const read = (path: string, query?: Record<string, string | number>) => {
    checkDispatch();
    const timeout = AbortSignal.timeout(CALL_MS);
    return jiraGet<unknown>(config, `/rest/api/3/${path}`, query, {
      retry: false,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      maxResponseBytes: 4 * 1024 * 1024,
      beforeGatewayDispatch: checkDispatch,
    });
  };
  const myself = async () => {
    const accountId = object(await read("myself")).accountId;
    if (typeof accountId !== "string" || !accountIdPattern.test(accountId))
      throw new WatchJiraError("Jira didn't identify the connected account.");
    return accountId;
  };
  const accountId = await myself();
  const edgeBinding =
    "gateway" in config ? { watchAccountId: accountId } : undefined;
  const scrub =
    "gateway" in config
      ? undefined
      : credentialMatcher(
          "atlassianToken" in config
            ? credentialForms(config.atlassianToken, config.atlassianEmail)
            : credentialForms(config.bearerToken),
        );
  const readComment = async (issueId: string, commentId: string) => {
    const data = object(
      await read(`issue/${issueId}/comment/${commentId}`, edgeBinding),
    );
    const comment = parseComment(data);
    if (comment.commentId !== commentId)
      throw new WatchJiraError("Jira returned the wrong comment ID.");
    return { data, comment };
  };
  return {
    site,
    authority: { mode: "gateway" in config ? "gateway" : "local", accountId },
    isCurrent,
    async assertCurrent() {
      if ("gateway" in config && (await myself()) !== accountId)
        accountChanged = true;
      checkConnection();
    },
    async issue(key) {
      const row = object(await read(`issue/${key}`, { fields: "key" }));
      if (
        typeof row.id !== "string" ||
        !jiraId.test(row.id) ||
        typeof row.key !== "string" ||
        !issueKeyPattern.test(row.key)
      )
        throw new WatchJiraError("Jira didn't identify the selected issue.");
      return { issueId: row.id, issueKey: row.key };
    },
    async page(issueId, startAt) {
      return parsePage(
        await read(`issue/${issueId}/comment`, {
          startAt,
          maxResults: JIRA_WATCH_PAGE_SIZE,
          orderBy: "-created",
          ...edgeBinding,
        }),
        startAt,
      );
    },
    async comment(issueId, commentId) {
      return (await readComment(issueId, commentId)).comment;
    },
    async excerpt(issueId, commentId) {
      try {
        const excerpt = excerptOf(
          (await readComment(issueId, commentId)).data.body,
        );
        if (!scrub) return excerpt;
        const result = scrub.scrubText(Buffer.from(excerpt), 8_000);
        return "body" in result ? result.body.slice(0, 2000) : "";
      } catch (error) {
        if (error instanceof AtlassianHttpError && error.status === 404)
          return "";
        throw error;
      }
    },
  };
}
