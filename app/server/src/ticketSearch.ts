import {
  normalizeGithubIssueRef,
  parseJiraIssueKey,
  type TicketSearchResponse,
  type TicketSearchResult,
} from "@assistant/shared";
import { githubSearchType } from "./githubSearchType.ts";
import {
  jiraIssueUrl,
  jiraPost,
  type JiraConfig as JiraApiConfig,
} from "./jiraClient.ts";
import {
  githubPrincipal,
  githubRequest,
  type GithubApiConfig,
} from "./githubClient.ts";
import {
  resolveGithubLinkedIssues,
  type GithubConfigForRepo,
} from "./githubLinkedIssues.ts";

/** How many results each source offers: a picker, not a search page. */
const LIMIT = 10;

/** GitHub's longest search query that the gateway forwards. */
const GITHUB_QUERY_MAX = 1024;
const GITHUB_QUERY_TOO_LONG =
  "The GitHub search is too long; shorten the text or the Project's repositories.";
const GITHUB_QUERY_QUOTES =
  'The GitHub search has an unmatched or escaped quote; close each " phrase.';

/**
 * Which config each GitHub search uses: per repository (the gateway for one
 * it covers in client mode, else the PAT), and for a search scoped to no
 * repository.
 */
export interface GithubSearchConfigs {
  forRepo: GithubConfigForRepo;
  unscoped: GithubApiConfig | null;
}

export interface TicketSearchQuery {
  /** Free text, a Jira key, a GitHub `owner/repo#123`, or a pasted link. */
  q: string;
  /** Jira project keys to search in (the Task's Project's Jira projects). */
  jiraProjects: string[];
  /** `owner/repo` repositories to search in (the Task's Project's repo). */
  repos: string[];
}

/**
 * The Task inspector's ticket search: Jira and GitHub in parallel, each
 * skipped when it is not configured. An exact key, ref or link resolves to
 * that one ticket; anything else is a text search scoped to the Project's Jira
 * projects and repository when it has them, and to the user's own work when
 * it does not. An empty query lists recent tickets in the same scope.
 */
export async function searchTickets(
  query: TicketSearchQuery,
  jira: JiraApiConfig | null,
  github: GithubSearchConfigs,
): Promise<TicketSearchResponse> {
  const q = query.q.trim();
  const jiraKey = parseJiraIssueKey(q);
  const githubRef = normalizeGithubIssueRef(q);
  const errors: TicketSearchResponse["errors"] = [];
  const settle = async (
    source: "jira" | "github",
    run: () => Promise<TicketSearchResult[]>,
  ): Promise<TicketSearchResult[]> => {
    try {
      return await run();
    } catch (error) {
      errors.push({
        source,
        message: error instanceof Error ? error.message : String(error),
      });
      return [];
    }
  };
  const [jiraResults, githubResults] = await Promise.all([
    // A GitHub ref is not a Jira search, and the reverse.
    jira && !githubRef
      ? settle("jira", () =>
          searchJira(jira, q, jiraKey, validJiraProjects(query.jiraProjects)),
        )
      : Promise.resolve([]),
    !jiraKey
      ? settle("github", () =>
          searchGithub(github, q, githubRef, validRepos(query.repos)),
        )
      : Promise.resolve([]),
  ]);
  return { results: [...jiraResults, ...githubResults], errors };
}

type JiraSearchPage = {
  issues?: Array<{
    key?: string;
    fields?: { summary?: unknown; status?: { name?: unknown } };
  }>;
};

async function searchJira(
  config: JiraApiConfig,
  q: string,
  key: string | null,
  projects: string[],
): Promise<TicketSearchResult[]> {
  const scope = projects.length ? `project in (${projects.join(", ")})` : "";
  // A query of nothing but operators is no text at all.
  const text = jqlString(q);
  const jql = key
    ? `key = "${key}"`
    : text
      ? `${scope ? `${scope} AND ` : ""}text ~ "${text}*" ORDER BY updated DESC`
      : `${scope || "(assignee = currentUser() OR reporter = currentUser())"} ORDER BY updated DESC`;
  const page = await jiraPost<JiraSearchPage>(
    config,
    "/rest/api/3/search/jql",
    {
      jql,
      maxResults: LIMIT,
      fields: ["summary", "status"],
    },
  );
  return (page.issues ?? []).flatMap((issue) =>
    issue.key
      ? [
          {
            source: "jira" as const,
            ref: issue.key,
            title: String(issue.fields?.summary ?? ""),
            status: String(issue.fields?.status?.name ?? ""),
            url: jiraIssueUrl(config.jiraHost, issue.key),
          },
        ]
      : [],
  );
}

type GithubSearchItem = {
  number?: number;
  title?: string;
  state?: string;
  html_url?: string;
  repository_url?: string;
  updated_at?: string;
  pull_request?: { merged_at?: string | null };
};

type GithubSearchPage = { items?: GithubSearchItem[] };

/**
 * GitHub's half: an exact ref resolves that one ticket; anything else is a
 * typed search per config group (a covered repository takes the gateway, any
 * other the PAT, one with neither is skipped), issues and pull requests
 * asked apart unless the text names a type, merged newest first. One
 * failing request fails the source.
 */
async function searchGithub(
  configs: GithubSearchConfigs,
  q: string,
  ref: string | null,
  repos: string[],
): Promise<TicketSearchResult[]> {
  if (ref) {
    const issues = await resolveGithubLinkedIssues(configs.forRepo, [ref]);
    return issues.map((issue) => ({
      source: "github",
      ref: issue.ref,
      title: issue.title,
      status: issue.state,
      url: issue.url,
      isPullRequest: issue.isPullRequest,
    }));
  }
  const groups = new Map<
    string,
    { config: GithubApiConfig; scope: string[] }
  >();
  if (repos.length) {
    for (const repo of repos) {
      const [owner = "", name = ""] = repo.split("/");
      const config = configs.forRepo(owner, name);
      if (!config) continue;
      const key = githubPrincipal(config);
      const group = groups.get(key) ?? { config, scope: [] };
      group.scope.push(`repo:${repo}`);
      groups.set(key, group);
    }
  } else if (configs.unscoped) {
    groups.set("", { config: configs.unscoped, scope: ["involves:@me"] });
  }
  // The gateway's rule (D7): a type outside quotes counts, and quoting it
  // could read two ways is asked of no one.
  const type = githubSearchType(q);
  if (type === "ambiguous" && groups.size) throw new Error(GITHUB_QUERY_QUOTES);
  const queries = [...groups.values()].flatMap(({ config, scope }) => {
    const base = `${q ? `${q} ` : ""}${scope.join(" ")}${q ? "" : " is:open"}`;
    return (
      type === "typed" ? [base] : [`${base} is:issue`, `${base} is:pr`]
    ).map((text) => ({ config, text }));
  });
  if (queries.some(({ text }) => text.length > GITHUB_QUERY_MAX))
    throw new Error(GITHUB_QUERY_TOO_LONG);
  const pages = await Promise.all(
    queries.map(({ config, text }) =>
      githubRequest<GithubSearchPage>(config, "GET", "/search/issues", {
        query: { q: text, sort: "updated", order: "desc", per_page: LIMIT },
      }),
    ),
  );
  return pages
    .flatMap(({ data }) => data.items ?? [])
    .sort((a, b) => (b.updated_at ?? "").localeCompare(a.updated_at ?? ""))
    .slice(0, LIMIT)
    .flatMap((item) => {
      // `repository_url` is `…/repos/owner/repo`; the ref is built from it.
      const repo = /\/repos\/([^/]+\/[^/]+)$/.exec(item.repository_url ?? "");
      if (!repo || !item.number) return [];
      return [
        {
          source: "github" as const,
          ref: `${repo[1]}#${item.number}`,
          title: item.title ?? "",
          status: item.pull_request?.merged_at
            ? "merged"
            : item.state === "closed"
              ? "closed"
              : "open",
          url:
            item.html_url ??
            `https://github.com/${repo[1]}/issues/${item.number}`,
          isPullRequest: item.pull_request !== undefined,
        },
      ];
    });
}

/** Text inside a JQL string literal: quotes and backslashes escaped, and the
 *  characters Lucene treats as operators dropped. */
function jqlString(value: string): string {
  return value
    .replace(/[+\-&|!(){}[\]^~*?:\\/"]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function validJiraProjects(values: string[]): string[] {
  return values
    .map((value) => value.trim().toUpperCase())
    .filter((value) => /^[A-Z][A-Z0-9_]+$/.test(value))
    .slice(0, 10);
}

function validRepos(values: string[]): string[] {
  return values
    .map((value) => value.trim())
    .filter((value) => /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(value))
    .slice(0, 5);
}
