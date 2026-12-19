/**
 * The one place a gateway credential outcome becomes a tool's credential
 * (Task-1397), per integration (Task-1454); GitHub's two credentials are
 * routed per call in `github.ts` (Task-1566), Google's view decoded here
 * (Task-1574). The gateway hands typed outcomes and never builds a tool
 * error; this module turns each into a fixed `ToolError` text or the decoded
 * credential. The wait is raced against the call's signal: a credential that
 * arrives after the abort is dropped unread, before any upstream request.
 */
import { decodeAtlassianCredential } from "./atlassian.ts";
import {
  ToolError,
  abortError,
  raceAbort,
  type AtlassianCredential,
} from "./descriptor.ts";
import { decodeGoogleAccessView, type GoogleAccessView } from "./google.ts";
import { decodeSlackAccessView, type SlackAccessView } from "./slack.ts";

/** Structurally `gateway/edgeTools.ts`'s; nothing here imports `gateway/`. */
export type CredentialOutcome =
  | { ok: true; credential: string }
  | { ok: false; absent: true }
  | { ok: false; rejected: true }
  | { ok: false; locked: true }
  | { ok: false; unavailable: true };

export interface CredentialSource {
  /** Asks the vault once; never rejects. */
  credential(
    integration: "atlassian" | "slack" | "github" | "google",
    signal: AbortSignal,
  ): Promise<CredentialOutcome>;
  /**
   * The user's GitHub personal access token record (Task-1566), asked of
   * the vault once; never rejects. Present exactly when the edge's
   * `githubPersonalTokens` switch is on: without it the GitHub reads route
   * as PR6 did and nothing reads a token record.
   */
  githubPat?(signal: AbortSignal): Promise<CredentialOutcome>;
  /** Rule C′, present with the PAT switch. A visibility preflight is not write coverage. */
  githubCoverage?(
    accessToken: string,
    target: { owner: string; repo: string },
    signal: AbortSignal,
  ): Promise<"covered" | "uncovered" | "unknown">;
}

/**
 * The vault's outcome for `integration`, raced against `signal`; the shared
 * `locked`/`unavailable` texts are thrown here, the integration's own
 * outcomes are left to the caller.
 */
async function outcomeFor(
  source: CredentialSource,
  integration: "atlassian" | "slack" | "github" | "google",
  signal: AbortSignal,
): Promise<
  | { ok: true; credential: string }
  | { ok: false; absent: true }
  | { ok: false; rejected: true }
> {
  if (signal.aborted) throw abortError();
  const outcome = await raceAbort(
    source.credential(integration, signal),
    signal,
  );
  if (signal.aborted) throw abortError();
  if (outcome.ok || "absent" in outcome || "rejected" in outcome)
    return outcome;
  if ("locked" in outcome) throw new ToolError("The vault is locked.");
  throw new ToolError("The vault did not answer; try again.");
}

export async function atlassianCredentialOutcome(
  source: CredentialSource,
  signal: AbortSignal,
): Promise<
  | { ok: true; credential: AtlassianCredential }
  | {
      ok: false;
      reason: "absent" | "rejected" | "invalid" | "locked" | "unavailable";
    }
> {
  if (signal.aborted) throw abortError();
  const outcome = await raceAbort(
    source.credential("atlassian", signal),
    signal,
  );
  if (signal.aborted) throw abortError();
  if (outcome.ok) {
    const credential = decodeAtlassianCredential(outcome.credential);
    return credential
      ? { ok: true, credential }
      : { ok: false, reason: "invalid" };
  }
  return {
    ok: false,
    reason:
      "absent" in outcome
        ? "absent"
        : "rejected" in outcome
          ? "rejected"
          : "locked" in outcome
            ? "locked"
            : "unavailable",
  };
}

export async function atlassianCredentialFor(
  source: CredentialSource,
  signal: AbortSignal,
): Promise<AtlassianCredential> {
  const outcome = await atlassianCredentialOutcome(source, signal);
  if (outcome.ok) return outcome.credential;
  if (outcome.reason === "locked") throw new ToolError("The vault is locked.");
  if (outcome.reason === "unavailable")
    throw new ToolError("The vault did not answer; try again.");
  if (outcome.reason === "invalid")
    throw new ToolError(
      "The stored Jira credential is invalid; reconnect Jira in Pandeck's Settings.",
    );
  if (outcome.reason === "absent")
    throw new ToolError(
      "Jira is not connected for this user; connect it in Pandeck's Settings.",
    );
  throw new ToolError(
    "Atlassian rejected the refresh; use Sign in with Atlassian on the gateway's page.",
  );
}

/** Slack's `rejected` text; the Slack tools also answer it for a dead token. */
export const SLACK_REJECTED_TEXT =
  "Slack rejected the credential; reconnect Slack on the gateway's page.";

export async function slackCredentialFor(
  source: CredentialSource,
  signal: AbortSignal,
): Promise<SlackAccessView> {
  const outcome = await outcomeFor(source, "slack", signal);
  if (outcome.ok) {
    const view = decodeSlackAccessView(outcome.credential);
    if (!view)
      throw new ToolError(
        "The stored Slack credential is invalid; reconnect Slack on the gateway's page.",
      );
    return view;
  }
  if ("absent" in outcome)
    throw new ToolError(
      "Slack is not connected for this user; connect it on the gateway's page.",
    );
  throw new ToolError(SLACK_REJECTED_TEXT);
}

/** Google's `rejected` text; the Google reads also answer it for a 401. */
export const GOOGLE_REJECTED_TEXT =
  "Google rejected the credential; connect Google again on the gateway's page.";

export async function googleCredentialFor(
  source: CredentialSource,
  signal: AbortSignal,
): Promise<GoogleAccessView> {
  const outcome = await outcomeFor(source, "google", signal);
  if (outcome.ok) {
    const view = decodeGoogleAccessView(outcome.credential);
    if (!view)
      throw new ToolError(
        "The stored Google credential is invalid; connect Google again on the gateway's page.",
      );
    return view;
  }
  if ("absent" in outcome)
    throw new ToolError(
      "Google is not connected for this user; connect it on the gateway's page.",
    );
  throw new ToolError(GOOGLE_REJECTED_TEXT);
}
