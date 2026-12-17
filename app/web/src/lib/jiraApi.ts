import type { JiraLinkedIssuesResponse } from "@assistant/shared";
import type { JiraUserSearchResponse } from "@assistant/shared/watches";
import { authHeaders, serverHttpOrigin } from "./serverOrigin.ts";

/** Resolve the display summaries for Jira issue keys linked to a Task. */
export async function fetchJiraLinkedIssues(
  keys: string[],
  signal?: AbortSignal,
): Promise<JiraLinkedIssuesResponse> {
  if (keys.length === 0) return { issues: [] };
  const params = new URLSearchParams({ keys: keys.join(",") });
  const res = await fetch(`${serverHttpOrigin()}/api/jira/issues?${params}`, {
    headers: { ...authHeaders() },
    ...(signal !== undefined ? { signal } : {}),
  });
  const text = await res.text();
  const body = text
    ? (JSON.parse(text) as JiraLinkedIssuesResponse & { error?: string })
    : { issues: [] };
  if (!res.ok)
    throw new Error(body.error ?? `Request failed (HTTP ${res.status}).`);
  return body;
}

/**
 * Up to ten Jira people matching `query`, for the Watch author picker, and
 * the site searched. Throws the server's reason.
 */
export async function searchJiraUsers(
  query: string,
  signal?: AbortSignal,
): Promise<JiraUserSearchResponse> {
  const params = new URLSearchParams({ query });
  const res = await fetch(`${serverHttpOrigin()}/api/jira/users?${params}`, {
    headers: { ...authHeaders() },
    ...(signal !== undefined ? { signal } : {}),
  });
  const text = await res.text();
  let body: (Partial<JiraUserSearchResponse> & { error?: string }) | undefined;
  try {
    body = text ? JSON.parse(text) : undefined;
  } catch {
    body = undefined;
  }
  if (!res.ok)
    throw new Error(
      body?.error ?? `People search failed (HTTP ${res.status}).`,
    );
  if (typeof body?.site !== "string" || !Array.isArray(body.users))
    throw new Error("The people search answer was incomplete. Try again.");
  return { site: body.site, users: body.users };
}
