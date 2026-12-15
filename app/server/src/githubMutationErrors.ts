/** Typed failures shared by the local GitHub writes and the edge. */
import { GithubGraphqlError, GithubHttpError } from "./githubClient.ts";

/** A refusal or a composed failure. The upstream part, if any, was described by the caller. */
export class GithubMutationError extends Error {}

export interface GithubApplyHooks {
  /** Format a failing step before the core combines it with other outcomes. May rethrow an abort. */
  describeError(error: unknown): string;
  /** Checked before a new step or row; refusal text stops it without a write. */
  stopBefore?(): string | undefined;
  /**
   * Vet a URL GitHub returned before a core composes it into text; undefined
   * drops it. Without this hook the URL is used as received.
   */
  projectUrl?(url: string): string | undefined;
}

/** A failed REST write, not a read made during preparation or application. */
export class GithubWriteHttpError extends GithubHttpError {
  /** Untrusted upstream `message` and `errors[].message`, in that order. */
  declare readonly reasons: readonly string[];

  constructor(error: GithubHttpError) {
    super(error.status, error.message, error.responseText);
    Object.defineProperty(this, "reasons", {
      value: responseReasons(error.responseText),
    });
  }
}

/** A GraphQL rejection of a write, not a failure of a GraphQL read. */
export class GithubWriteGraphqlError extends GithubGraphqlError {}

function responseReasons(text: string | undefined): string[] {
  if (!text) return [];
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return [];
  }
  if (!body || typeof body !== "object") return [];
  const reasons = [];
  if ("message" in body && typeof body.message === "string")
    reasons.push(body.message);
  if ("errors" in body && Array.isArray(body.errors)) {
    for (const error of body.errors as unknown[]) {
      if (
        error &&
        typeof error === "object" &&
        "message" in error &&
        typeof error.message === "string"
      )
        reasons.push(error.message);
    }
  }
  return reasons;
}

/** Mark only the upstream rejection of an actual write. Do not wrap other failures. */
export async function githubWrite<T>(
  send: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  signal?.throwIfAborted();
  try {
    return await send();
  } catch (error) {
    if (signal?.aborted) throw error;
    if (
      error instanceof GithubWriteHttpError ||
      error instanceof GithubWriteGraphqlError
    )
      throw error;
    if (error instanceof GithubHttpError) throw new GithubWriteHttpError(error);
    if (error instanceof GithubGraphqlError)
      throw new GithubWriteGraphqlError(error.message, error.reasons);
    throw error;
  }
}
