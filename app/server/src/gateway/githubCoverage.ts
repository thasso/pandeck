/**
 * Rule C′ (Task-1567 plan v02 §3): whether the gateway's GitHub App covers a
 * repository, asked of GitHub by the edge itself with the user's App user
 * access token, which sees private repositories only through an
 * installation of the App and public ones regardless.
 *
 * 1. `GET /repos/{owner}/{repo}`: 404 → `uncovered`; 200 naming the same
 *    repository, private, with `pull` → `covered`; 200 naming it, public →
 *    step 2; anything else (401, 403, a redirect, 5xx, another status, a
 *    timeout or connection error, an oversize, unparsable or other-shaped
 *    body, another name, private without `pull`) → `unknown`.
 * 2. Public: `GET /user/installations`, then each installation's
 *    repositories, until the repository's id is listed (`covered`). Every
 *    listing complete without it → `uncovered`. A listing is complete only
 *    when its pages reach `total_count` and no page names a `rel="next"`:
 *    a short page never overrides either (O5). Any non-200, malformed page,
 *    missing, invalid or repeated id, or a bound reached → `unknown`.
 *
 * Only `uncovered` may admit the personal access token; `unknown` never
 * does. Fixed host and TLS name (`endpoint` moves only where to connect,
 * for tests), no redirect followed, 8 s per request, 20 s and 40 requests
 * per check. Never rejects; nothing here logs, and a result is one word.
 */
import https from "node:https";
import type { TokenEndpoint } from "./claudeRenewal.ts";
import { isGithubId } from "./githubUserToken.ts";

export type GithubCoverage = "covered" | "uncovered" | "unknown";

const API_HOST = "api.github.com";
const API_VERSION = "2022-11-28";
const PER_PAGE = 100;

/** The bounds of one check (plan v02 §3); tests shrink them. */
export interface GithubCoverageLimits {
  requestMs: number;
  totalMs: number;
  requests: number;
  repoBytes: number;
  pageBytes: number;
  installationPages: number;
  repositoryPages: number;
}

const LIMITS: GithubCoverageLimits = {
  requestMs: 8_000,
  totalMs: 20_000,
  requests: 40,
  repoBytes: 1024 * 1024,
  pageBytes: 2 * 1024 * 1024,
  installationPages: 5,
  repositoryPages: 30,
};

export interface GithubCoverageOptions {
  endpoint?: TokenEndpoint | undefined;
  /** Cancels the check (an edge-owned socket): the result is `unknown`. */
  signal?: AbortSignal | undefined;
  limits?: Partial<GithubCoverageLimits> | undefined;
}

/** One answer: status, the `link` field, and the parsed body (or not). */
type Answer =
  | { status: number; link: string; body: unknown; parsed: true }
  | { status: number; link: string; parsed: false }
  /** No answer: error, timeout, cancel, oversize. */
  | undefined;

class Stop extends Error {}

export async function githubCoverage(
  accessToken: string,
  name: { owner: string; repo: string },
  options: GithubCoverageOptions = {},
): Promise<GithubCoverage> {
  const limits = { ...LIMITS, ...options.limits };
  const deadline = AbortSignal.timeout(limits.totalMs);
  const signal = options.signal
    ? AbortSignal.any([options.signal, deadline])
    : deadline;
  let requests = 0;

  const get = (path: string, maxBytes: number): Promise<Answer> => {
    if (++requests > limits.requests || signal.aborted) throw new Stop();
    return request(
      accessToken,
      path,
      maxBytes,
      limits.requestMs,
      signal,
      options.endpoint,
    );
  };

  try {
    // Step 1: the repository as the user's App token sees it.
    const repoPath = `/repos/${encodeURIComponent(name.owner)}/${encodeURIComponent(name.repo)}`;
    const repo = await get(repoPath, limits.repoBytes);
    if (!repo) return "unknown";
    if (repo.status === 404) return "uncovered";
    if (repo.status !== 200 || !repo.parsed || !isObject(repo.body))
      return "unknown";
    const {
      full_name: fullName,
      private: isPrivate,
      permissions,
      id,
    } = repo.body;
    if (
      typeof fullName !== "string" ||
      fullName.toLowerCase() !== `${name.owner}/${name.repo}`.toLowerCase()
    )
      return "unknown";
    if (isPrivate === true)
      return isObject(permissions) && permissions.pull === true
        ? "covered"
        : "unknown";
    if (isPrivate !== false || !isGithubId(id)) return "unknown";

    // Step 2: a public repository, listed under one of the user's
    // installations of the App, or under none.
    const installations = await listAll(
      (page) =>
        get(
          `/user/installations?per_page=${PER_PAGE}&page=${page}`,
          limits.pageBytes,
        ),
      "installations",
      limits.installationPages,
    );
    if (!installations) return "unknown";
    for (const installation of installations) {
      let found = false;
      const listed = await listAll(
        (page) =>
          get(
            `/user/installations/${installation}/repositories?per_page=${PER_PAGE}&page=${page}`,
            limits.pageBytes,
          ),
        "repositories",
        limits.repositoryPages,
        (one) => {
          if (one === id) found = true;
          return found;
        },
      );
      if (found) return "covered";
      if (!listed) return "unknown";
    }
    return "uncovered";
  } catch {
    // A bound reached, or a cancel.
    return "unknown";
  }
}

/**
 * Every item id of a paginated listing (`{ total_count, <field>: [{ id }] }`),
 * or undefined when it is not provably complete. `stop` ends early (its
 * caller's match); the listing then counts as found, not complete.
 */
async function listAll(
  page: (n: number) => Promise<Answer>,
  field: "installations" | "repositories",
  maxPages: number,
  stop?: (id: number) => boolean,
): Promise<number[] | undefined> {
  const ids: number[] = [];
  // Completeness counts distinct ids: a repeat (within a page or across
  // pages, which moving pagination produces) means some item went unseen.
  const seen = new Set<number>();
  let total: number | undefined;
  for (let n = 1; ; n++) {
    if (n > maxPages) return undefined;
    const answer = await page(n);
    if (!answer || answer.status !== 200 || !answer.parsed) return undefined;
    const body = answer.body;
    if (!isObject(body)) return undefined;
    const count = body.total_count;
    const items = body[field];
    if (
      typeof count !== "number" ||
      !Number.isSafeInteger(count) ||
      count < 0 ||
      !Array.isArray(items) ||
      items.length > PER_PAGE
    )
      return undefined;
    // The count must not move between pages.
    if (total !== undefined && count !== total) return undefined;
    total = count;
    for (const item of items) {
      const id = isObject(item) ? item.id : undefined;
      if (!isGithubId(id) || seen.has(id)) return undefined;
      seen.add(id);
      ids.push(id);
      if (stop?.(id)) return ids;
    }
    if (ids.length > total) return undefined;
    const next = hasNext(answer.link);
    const more = next || ids.length < total;
    if (!more) return ids;
    // A short page while GitHub says more remain contradicts itself.
    if (items.length < PER_PAGE) return undefined;
  }
}

/** Whether a `link` field names a `rel="next"` page. */
function hasNext(link: string): boolean {
  for (const match of link.matchAll(/;\s*rel\s*=\s*(?:"([^"]*)"|([^\s;,]+))/gi))
    if (
      (match[1] ?? match[2] ?? "").toLowerCase().split(/\s+/).includes("next")
    )
      return true;
  return false;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** One GET; undefined for no usable answer. Never rejects. */
function request(
  token: string,
  path: string,
  maxBytes: number,
  timeoutMs: number,
  signal: AbortSignal,
  endpoint: TokenEndpoint | undefined,
): Promise<Answer> {
  return new Promise((resolve) => {
    let settled = false;
    const req = https.request({
      host: endpoint?.connect.host ?? API_HOST,
      port: endpoint?.connect.port ?? 443,
      servername: API_HOST,
      ...(endpoint?.ca ? { ca: endpoint.ca } : {}),
      agent: false,
      method: "GET",
      path,
      headers: {
        Host: API_HOST,
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": API_VERSION,
        "User-Agent": "pandeck-gateway",
      },
    });
    const finish = (answer: Answer): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", fail);
      req.destroy();
      resolve(answer);
    };
    const fail = (): void => finish(undefined);
    const timer = setTimeout(fail, timeoutMs);
    signal.addEventListener("abort", fail, { once: true });
    if (signal.aborted) fail();
    req.on("error", fail);
    req.on("response", (response) => {
      const status = response.statusCode ?? 0;
      const linkField = response.headers.link;
      const link = Array.isArray(linkField)
        ? linkField.join(",")
        : (linkField ?? "");
      const chunks: Buffer[] = [];
      let size = 0;
      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxBytes) fail();
        else chunks.push(chunk);
      });
      response.on("error", fail);
      response.on("aborted", fail);
      response.on("end", () => {
        let body: unknown;
        try {
          body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {
          return finish({ status, link, parsed: false });
        }
        finish({ status, link, body, parsed: true });
      });
    });
    req.end();
  });
}
