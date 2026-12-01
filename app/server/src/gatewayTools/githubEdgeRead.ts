/**
 * What the edge's GitHub reads share (Task-1449): the stateless config for
 * the calling user's token, input checks before the credential read, and
 * every failure as a fixed text keyed by its class and status only.
 *
 * The token is held for one call in a `stateless` config: the shared client
 * keeps no ETag, rate entry or login for it, sends it only to
 * `https://api.github.com`, and follows a redirect elsewhere only without it
 * (`githubClient.ts`). A caller sees only the texts below: never a GitHub
 * status line, body, URL, input string or the token.
 */
import {
  GITHUB_API_BASE,
  GithubGraphqlError,
  GithubHttpError,
  GithubOriginRefusal,
  type GithubTokenConfig,
} from "../githubClient.ts";
import { GithubReadRefusal } from "../githubRead.ts";
import { ToolError, type ToolContext } from "./descriptor.ts";
import type { GithubCredential } from "./github.ts";
import { GITHUB_REJECTED_TEXT } from "./toolCredential.ts";

const NOT_FOUND_TEXT =
  "GitHub found nothing there, or neither you nor the gateway's GitHub App can see it.";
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

/** The text for a GitHub HTTP status. */
function statusText(status: number): string {
  if (status === 401) return GITHUB_REJECTED_TEXT;
  if (status === 403 || status === 429) return REFUSED_TEXT;
  if (status === 404 || status === 410) return NOT_FOUND_TEXT;
  if (status >= 400 && status < 500) return UNPROCESSABLE_TEXT;
  return NO_ANSWER_TEXT;
}

/**
 * A read's failure as its fixed text. A core refusal keeps its own text,
 * which the core fixes without input; an abort is thrown on for the host,
 * which answers by its signal. Anything else, a network failure included,
 * did not get an answer.
 */
function githubFailure(err: unknown, signal: AbortSignal): never {
  if (signal.aborted) throw err;
  if (err instanceof GithubReadRefusal) throw new ToolError(err.message);
  if (err instanceof GithubHttpError)
    throw new ToolError(statusText(err.status));
  if (err instanceof GithubOriginRefusal)
    throw new ToolError(err.kind === "redirect" ? REDIRECT_TEXT : ORIGIN_TEXT);
  if (err instanceof GithubGraphqlError) throw new ToolError(GRAPHQL_TEXT);
  throw new ToolError(NO_ANSWER_TEXT);
}

/**
 * Runs one core read as the calling user: `check` first (input refusals,
 * D7), before the credential read and any request; then the vault's view,
 * then the read on a stateless config; failures become fixed texts.
 */
export async function runEdgeGithubRead<T>(
  ctx: ToolContext<GithubCredential>,
  read: (config: GithubTokenConfig, credential: GithubCredential) => Promise<T>,
  check?: () => void,
): Promise<T> {
  try {
    check?.();
  } catch (err) {
    githubFailure(err, ctx.signal);
  }
  const credential = await ctx.credential();
  try {
    return await read(
      {
        token: credential.accessToken,
        apiBaseUrl: GITHUB_API_BASE,
        stateless: true,
      },
      credential,
    );
  } catch (err) {
    githubFailure(err, ctx.signal);
  }
}
