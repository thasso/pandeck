/**
 * What the edge's GitHub reads share (Task-1449, Task-1566): input checks
 * before any credential read, the call's one route (`github.ts`), and every
 * failure as a fixed text keyed by its class, its status and the route
 * only.
 *
 * The routed token is held for one call in a `stateless` config: the shared
 * client keeps no ETag, rate entry or login for it, sends it only to
 * `https://api.github.com`, and follows a redirect elsewhere only without it
 * (`githubClient.ts`). A caller sees only the texts below: never a GitHub
 * status line, body, URL, input string or a token.
 */
import {
  GithubGraphqlError,
  GithubHttpError,
  GithubOriginRefusal,
  type GithubTokenConfig,
} from "../githubClient.ts";
import { GithubReadRefusal, githubRepoOf } from "../githubRead.ts";
import { ToolError, type GithubToolContext } from "./descriptor.ts";
import {
  GITHUB_NOT_FOUND_PAT_UNAVAILABLE_TEXT,
  GITHUB_NOT_FOUND_TEXT,
  GITHUB_PAT_REJECTED_TEXT,
  GITHUB_REJECTED_TEXT,
  githubPatRoute,
  githubRoute,
  type GithubRoute,
} from "./github.ts";

const REFUSED_TEXT =
  "GitHub refused the request: permission, SSO or rate limit.";
const UNPROCESSABLE_TEXT =
  "GitHub could not process the request; check the query or parameters.";
const NO_ANSWER_TEXT = "GitHub did not answer; try again.";
const REDIRECT_TEXT =
  "GitHub answered with a redirect the gateway does not follow.";
const ORIGIN_TEXT = "The gateway sends the GitHub token only to GitHub's API.";
const GRAPHQL_TEXT =
  "GitHub's GraphQL API refused the read; try again, or leave out reviews and review threads.";

/**
 * The text for a GitHub HTTP status under `route`: a 401 names the token
 * that GitHub refused (T1), a 404 the unusable personal access token when
 * the user token stood in for it (T5); otherwise credential-neutral (T6).
 */
function statusText(status: number, route: GithubRoute | undefined): string {
  if (status === 401)
    return route?.via === "pat"
      ? GITHUB_PAT_REJECTED_TEXT
      : GITHUB_REJECTED_TEXT;
  if (status === 403 || status === 429) return REFUSED_TEXT;
  if (status === 404 || status === 410)
    return route?.patUnavailable
      ? GITHUB_NOT_FOUND_PAT_UNAVAILABLE_TEXT
      : GITHUB_NOT_FOUND_TEXT;
  if (status >= 400 && status < 500) return UNPROCESSABLE_TEXT;
  return NO_ANSWER_TEXT;
}

/**
 * A read's failure as its fixed text. A core refusal keeps its own text,
 * which the core fixes without input; an abort is thrown on for the host,
 * which answers by its signal. Anything else, a network failure included,
 * did not get an answer.
 */
function githubFailure(
  err: unknown,
  signal: AbortSignal,
  route?: GithubRoute,
  statusTexts?: Readonly<Record<number, string>>,
): never {
  if (signal.aborted) throw err;
  if (err instanceof ToolError) throw err;
  if (err instanceof GithubReadRefusal) throw new ToolError(err.message);
  if (err instanceof GithubHttpError)
    throw new ToolError(
      statusTexts?.[err.status] ?? statusText(err.status, route),
    );
  if (err instanceof GithubOriginRefusal)
    throw new ToolError(err.kind === "redirect" ? REDIRECT_TEXT : ORIGIN_TEXT);
  if (err instanceof GithubGraphqlError) throw new ToolError(GRAPHQL_TEXT);
  throw new ToolError(NO_ANSWER_TEXT);
}

/**
 * Runs one core read as the calling user: `check` first (input refusals,
 * D7), before any credential read and request; then the call's one route
 * (`repo` makes it repository-scoped, R1; `patOnly` the personal access
 * token's own route, `githubPatRoute`), then the read on its stateless
 * config; failures become fixed texts, a status in `statusTexts` the read's
 * own. A preflight's own failure answers the user token's PR6 text.
 */
export async function runEdgeGithubRead<T>(
  ctx: GithubToolContext,
  read: (config: GithubTokenConfig, route: GithubRoute) => Promise<T>,
  options: {
    check?: () => void;
    repo?: string;
    patOnly?: true;
    statusTexts?: Readonly<Record<number, string>>;
  } = {},
): Promise<T> {
  let target: { owner: string; repo: string } | undefined;
  try {
    options.check?.();
    if (options.repo !== undefined) target = githubRepoOf(options.repo);
  } catch (err) {
    githubFailure(err, ctx.signal);
  }
  let route: GithubRoute;
  try {
    route = options.patOnly
      ? await githubPatRoute(ctx.github, ctx.signal)
      : await githubRoute(ctx.github, ctx.signal, target);
  } catch (err) {
    githubFailure(err, ctx.signal);
  }
  try {
    return await read(route.config, route);
  } catch (err) {
    githubFailure(err, ctx.signal, route, options.statusTexts);
  }
}
