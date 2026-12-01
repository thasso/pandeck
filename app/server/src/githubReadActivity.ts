/**
 * `github_org_activity`'s read core (Task-1449; see `githubRead.ts`): one
 * org's day from the Events API, as a per-repository digest.
 */
import { localDateOf, localDayBoundsMs } from "@assistant/shared/zonedTime";
import {
  GithubHttpError,
  githubRequest,
  resolveAuthenticatedLogin,
  type GithubResponse,
  type GithubTokenConfig,
} from "./githubClient.ts";
import {
  clamp,
  dropNulls,
  GithubReadRefusal,
  type GithubReadDeps,
} from "./githubRead.ts";

/** GitHub's Events API returns at most 300 events across 10 pages of 30. */
const GITHUB_EVENTS_HARD_CAP = 300;
/** Cap notable per-repo items so the digest stays compact. */
const MAX_ITEMS_PER_REPO = 20;

export type GithubOrgActivityParams = {
  org?: string;
  date?: string;
  maxEvents?: number;
};

export interface GithubOrgActivityDeps extends GithubReadDeps {
  /** The IANA zone whose day `date` names. */
  timeZone: string;
  /**
   * The token's login, when the caller knows it (the edge's vault view);
   * absent, it is asked of GitHub (`/user`), and null means unknown.
   */
  login?: string | null;
}

type RepoAggregate = {
  repo: string;
  events: number;
  actors: Set<string>;
  pushes: number;
  commits: number;
  prsOpened: number;
  prsMerged: number;
  prsClosed: number;
  issuesOpened: number;
  issuesClosed: number;
  comments: number;
  reviews: number;
  branchesCreated: number;
  tagsCreated: number;
  releases: number;
  items: Array<Record<string, unknown>>;
  itemsTruncated: boolean;
};

export async function githubOrgActivity(
  config: GithubTokenConfig,
  params: GithubOrgActivityParams,
  deps: GithubOrgActivityDeps,
) {
  const org = (params.org?.trim() || deps.defaultOwner?.() || "").trim();
  if (!org) throw new GithubReadRefusal("org", "Provide an org.");
  const timeZone = deps.timeZone;
  if (!isTimeZone(timeZone))
    throw new GithubReadRefusal(
      "zone",
      "timeZone must be an IANA time zone, e.g. Europe/Berlin.",
    );
  const date = normalizeDate(params.date, timeZone);
  const maxEvents = clamp(
    params.maxEvents,
    GITHUB_EVENTS_HARD_CAP,
    1,
    GITHUB_EVENTS_HARD_CAP,
  );
  const { startMs: fromMs, endMs: toMs } = localDayBoundsMs(date, timeZone);

  const scan = await scanOrgEvents(config, org, deps.login, {
    fromMs,
    toMs,
    maxEvents,
    ...(deps.signal !== undefined ? { signal: deps.signal } : {}),
  });
  const repos = new Map<string, RepoAggregate>();
  const byType: Record<string, number> = {};
  const actorTotals = new Map<string, number>();

  for (const event of scan.inWindow) {
    const type = event.type ?? "UnknownEvent";
    byType[type] = (byType[type] ?? 0) + 1;
    const actor = event.actor?.login ?? null;
    if (actor) actorTotals.set(actor, (actorTotals.get(actor) ?? 0) + 1);
    const repoName = event.repo?.name;
    if (!repoName) continue;
    aggregateEvent(getRepoAggregate(repos, repoName), event, actor);
  }

  const repoList = [...repos.values()]
    .sort((a, b) => b.events - a.events || a.repo.localeCompare(b.repo))
    .map((repo) =>
      dropNulls({
        repo: repo.repo,
        events: repo.events,
        actors: [...repo.actors].sort(),
        pushes: repo.pushes || null,
        commits: repo.commits || null,
        prsOpened: repo.prsOpened || null,
        prsMerged: repo.prsMerged || null,
        prsClosed: repo.prsClosed || null,
        issuesOpened: repo.issuesOpened || null,
        issuesClosed: repo.issuesClosed || null,
        comments: repo.comments || null,
        reviews: repo.reviews || null,
        branchesCreated: repo.branchesCreated || null,
        tagsCreated: repo.tagsCreated || null,
        releases: repo.releases || null,
        items: repo.items,
        itemsTruncated: repo.itemsTruncated ? true : null,
      }),
    );

  const notes = [
    "The Events API is delayed (seconds to hours) and capped at ~300 events / 90 days.",
    "Only events visible to the authenticated user are included; repos the user cannot access are omitted.",
  ];
  if (scan.source === "public-org") {
    notes.push(
      `Falling back to the org's PUBLIC events feed (${scan.fallbackReason ?? "user dashboard unavailable"}); private-repo activity is not included. This is usually sparse/stale.`,
    );
  }
  if (!scan.exhausted) {
    notes.push(
      `Scan budget (${maxEvents} events) was reached before the start of the day, so older ${date} activity is missing (a busy day can exceed the API's 300-event cap).`,
    );
  }

  return {
    org,
    date,
    timeZone,
    source: scan.source,
    window: {
      from: new Date(fromMs).toISOString(),
      to: new Date(toMs).toISOString(),
    },
    eventsScanned: scan.scanned,
    eventsInWindow: scan.inWindow.length,
    exhausted: scan.exhausted,
    byType,
    topActors: [...actorTotals.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 15)
      .map(([login, events]) => ({ login, events })),
    repos: repoList,
    notes,
  };
}

function isTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}

type OrgEventSource = "user-dashboard" | "public-org";

/** Raw org-feed event. */
type OrgEvent = {
  id?: string;
  type?: string;
  actor?: { login?: string };
  repo?: { name?: string };
  payload?: Record<string, any>;
  created_at?: string;
};

/**
 * Scan org events newest-first, keeping those inside [fromMs, toMs); stop once older.
 *
 * Prefers the authenticated user's org dashboard (`/users/{login}/events/orgs/{org}`),
 * which includes PRIVATE activity the user can see (pushes, PR reviews, etc.) and is
 * near-real-time. The public `/orgs/{org}/events` feed is only used as a fallback for
 * orgs the user is not a member of — it omits pushes and private repos and is stale.
 */
async function scanOrgEvents(
  config: GithubTokenConfig,
  org: string,
  knownLogin: string | null | undefined,
  opts: {
    fromMs: number;
    toMs: number;
    maxEvents: number;
    signal?: AbortSignal;
  },
): Promise<{
  inWindow: OrgEvent[];
  scanned: number;
  exhausted: boolean;
  source: OrgEventSource;
  fallbackReason?: string;
}> {
  const login =
    knownLogin !== undefined
      ? knownLogin
      : await resolveAuthenticatedLogin(config, opts.signal);
  if (login) {
    try {
      const scan = await pageEvents(
        config,
        `/users/${encodeURIComponent(login)}/events/orgs/${encodeURIComponent(org)}`,
        opts,
      );
      return { ...scan, source: "user-dashboard" };
    } catch (err) {
      // Not a member of the org (403/404) or dashboard unavailable — fall back to public.
      const scan = await pageEvents(
        config,
        `/orgs/${encodeURIComponent(org)}/events`,
        opts,
      );
      return {
        ...scan,
        source: "public-org",
        fallbackReason: config.stateless
          ? statelessFallbackReason(err)
          : shortError(err),
      };
    }
  }
  const scan = await pageEvents(
    config,
    `/orgs/${encodeURIComponent(org)}/events`,
    opts,
  );
  return {
    ...scan,
    source: "public-org",
    fallbackReason: "could not resolve the authenticated user",
  };
}

async function pageEvents(
  config: GithubTokenConfig,
  path: string,
  opts: {
    fromMs: number;
    toMs: number;
    maxEvents: number;
    signal?: AbortSignal;
  },
): Promise<{ inWindow: OrgEvent[]; scanned: number; exhausted: boolean }> {
  const inWindow: OrgEvent[] = [];
  let nextUrl: string | null = path;
  let query: Record<string, string | number | boolean | undefined> | undefined =
    { per_page: 100 };
  let scanned = 0;
  let reachedOlder = false;
  while (nextUrl && scanned < opts.maxEvents && !reachedOlder) {
    const res: GithubResponse<OrgEvent[]> = await githubRequest<OrgEvent[]>(
      config,
      "GET",
      nextUrl,
      {
        ...(query !== undefined ? { query } : {}),
        ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
      },
    );
    query = undefined;
    const batch = Array.isArray(res.data) ? res.data : [];
    if (batch.length === 0) {
      nextUrl = null;
      break;
    }
    for (const event of batch) {
      scanned += 1;
      const created = event.created_at ? Date.parse(event.created_at) : NaN;
      if (!Number.isFinite(created)) continue;
      if (created < opts.fromMs) {
        reachedOlder = true;
        break;
      }
      if (created >= opts.toMs) continue; // newer than the requested day
      inWindow.push(event);
      if (scanned >= opts.maxEvents) break;
    }
    nextUrl = res.nextUrl;
  }
  // Full day coverage when we saw an event older than the window or ran out of events.
  return { inWindow, scanned, exhausted: reachedOlder || !nextUrl };
}

/** Why the dashboard read failed, as the local tool has always said it. */
function shortError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  const status = msg.match(/HTTP (\d{3})/);
  return status ? `HTTP ${status[1]}` : msg.slice(0, 80);
}

/**
 * Why the dashboard read failed, for a stateless (edge) caller: by class
 * only, its HTTP status or a fixed reason, never an error's text, which can
 * hold GitHub's body (Task-1449).
 */
function statelessFallbackReason(err: unknown): string {
  return err instanceof GithubHttpError
    ? `HTTP ${err.status}`
    : "user dashboard unavailable";
}

function getRepoAggregate(
  repos: Map<string, RepoAggregate>,
  repo: string,
): RepoAggregate {
  let agg = repos.get(repo);
  if (!agg) {
    agg = {
      repo,
      events: 0,
      actors: new Set(),
      pushes: 0,
      commits: 0,
      prsOpened: 0,
      prsMerged: 0,
      prsClosed: 0,
      issuesOpened: 0,
      issuesClosed: 0,
      comments: 0,
      reviews: 0,
      branchesCreated: 0,
      tagsCreated: 0,
      releases: 0,
      items: [],
      itemsTruncated: false,
    };
    repos.set(repo, agg);
  }
  return agg;
}

function pushItem(agg: RepoAggregate, item: Record<string, unknown>): void {
  if (agg.items.length >= MAX_ITEMS_PER_REPO) {
    agg.itemsTruncated = true;
    return;
  }
  agg.items.push(dropNulls(item));
}

function aggregateEvent(
  agg: RepoAggregate,
  event: OrgEvent,
  actor: string | null,
): void {
  agg.events += 1;
  if (actor) agg.actors.add(actor);
  const p = event.payload ?? {};
  switch (event.type) {
    case "PushEvent": {
      agg.pushes += 1;
      const size =
        typeof p.size === "number"
          ? p.size
          : Array.isArray(p.commits)
            ? p.commits.length
            : 0;
      agg.commits += size;
      pushItem(agg, {
        kind: "push",
        ref: refName(p.ref),
        commits: size || null,
        actor,
      });
      break;
    }
    case "PullRequestEvent": {
      const merged = p.pull_request?.merged === true;
      const action =
        p.action === "closed" ? (merged ? "merged" : "closed") : p.action;
      if (action === "opened" || action === "reopened") agg.prsOpened += 1;
      else if (action === "merged") agg.prsMerged += 1;
      else if (action === "closed") agg.prsClosed += 1;
      pushItem(agg, {
        kind: "pr",
        action,
        number: p.pull_request?.number ?? p.number ?? null,
        title: p.pull_request?.title ?? null,
        url: p.pull_request?.html_url ?? null,
        actor,
      });
      break;
    }
    case "PullRequestReviewEvent":
      agg.reviews += 1;
      pushItem(agg, {
        kind: "review",
        state: p.review?.state ?? null,
        number: p.pull_request?.number ?? null,
        url: p.review?.html_url ?? p.pull_request?.html_url ?? null,
        actor,
      });
      break;
    case "PullRequestReviewCommentEvent":
    case "IssueCommentEvent":
      agg.comments += 1;
      break;
    case "IssuesEvent": {
      if (p.action === "opened" || p.action === "reopened")
        agg.issuesOpened += 1;
      else if (p.action === "closed") agg.issuesClosed += 1;
      pushItem(agg, {
        kind: "issue",
        action: p.action ?? null,
        number: p.issue?.number ?? null,
        title: p.issue?.title ?? null,
        url: p.issue?.html_url ?? null,
        actor,
      });
      break;
    }
    case "ReleaseEvent":
      agg.releases += 1;
      pushItem(agg, {
        kind: "release",
        action: p.action ?? null,
        tag: p.release?.tag_name ?? null,
        name: p.release?.name ?? null,
        url: p.release?.html_url ?? null,
        actor,
      });
      break;
    case "CreateEvent": {
      if (p.ref_type === "branch") {
        agg.branchesCreated += 1;
        pushItem(agg, { kind: "branch", ref: p.ref ?? null, actor });
      } else if (p.ref_type === "tag") {
        agg.tagsCreated += 1;
        pushItem(agg, { kind: "tag", ref: p.ref ?? null, actor });
      } else if (p.ref_type === "repository")
        pushItem(agg, { kind: "repo-created", actor });
      break;
    }
    default:
      break;
  }
}

function refName(ref: unknown): string | null {
  if (typeof ref !== "string") return null;
  return ref.replace(/^refs\/(heads|tags)\//, "");
}

/** Local YYYY-MM-DD; defaults to today in `timeZone`. */
function normalizeDate(date: string | undefined, timeZone: string): string {
  const trimmed = date?.trim();
  if (trimmed && /^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
  if (trimmed) throw new GithubReadRefusal("date", "date must be YYYY-MM-DD.");
  return localDateOf(Date.now(), timeZone);
}
