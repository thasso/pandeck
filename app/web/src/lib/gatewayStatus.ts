/**
 * Client-mode Settings checks of the gateway's credentials (Task-1631,
 * Task-1464, Task-1632): the GitHub personal access token, the Slack and
 * Google connections, the Forgejo access token and the Context7 and Brave
 * Search API keys. `useAssistant` keeps one canonical `LoadState` per
 * integration; only a reply that carries the integration's newest `checkId`
 * settles it, so an older overlapping check never retires a newer one. An
 * `unavailable` answer is the state's error, kept beside the last good answer.
 *
 * Framework-free by the `lib/` contract.
 */
import type {
  ForgejoGatewayView,
  GatewayCheckUnavailable,
  GithubGatewayPatView,
  GoogleGatewayView,
  KeyedGatewayView,
  SlackGatewayView,
} from "@assistant/shared";
import { failFrom, idle, ready, type LoadState } from "./loadState.ts";

export type GatewayIntegration =
  "github" | "slack" | "google" | "forgejo" | "context7" | "brave";

export interface GatewayStatusSlices {
  github: LoadState<GithubGatewayPatView>;
  slack: LoadState<SlackGatewayView>;
  google: LoadState<GoogleGatewayView>;
  forgejo: LoadState<ForgejoGatewayView>;
  context7: LoadState<KeyedGatewayView>;
  brave: LoadState<KeyedGatewayView>;
}

export function idleGatewayStatus(): GatewayStatusSlices {
  return {
    github: idle(),
    slack: idle(),
    google: idle(),
    forgejo: idle(),
    context7: idle(),
    brave: idle(),
  };
}

/** The newest `checkId` sent per integration; 0 before the first. */
export type GatewayCheckIds = Record<GatewayIntegration, number>;

export const NO_GATEWAY_CHECKS: GatewayCheckIds = {
  github: 0,
  slack: 0,
  google: 0,
  forgejo: 0,
  context7: 0,
  brave: 0,
};

/**
 * A disconnect retires a check whose reply can never arrive: the web-only
 * reason, so the line keeps its data and "Check again" works again.
 */
export const CONNECTION_LOST = "connection_lost";

/** Passed by a client-mode section to its test or save-and-test action. */
export interface GatewayCheckOptions {
  gatewayCheck?: boolean;
}

/**
 * Settles a slice with a matching reply's gateway field: a view is ready, an
 * `unavailable` answer is an error with its reason, and a reply without the
 * field (a server that did not check) is `gateway_unavailable`.
 */
export function settleGatewayCheck<T>(
  slice: LoadState<T>,
  answer: T | GatewayCheckUnavailable | undefined,
): LoadState<T> {
  if (answer === undefined) return failFrom(slice, "gateway_unavailable");
  if (isUnavailable(answer)) return failFrom(slice, answer.reason);
  return ready(answer);
}

function isUnavailable(answer: unknown): answer is GatewayCheckUnavailable {
  return (
    typeof answer === "object" &&
    answer !== null &&
    (answer as { state?: unknown }).state === "unavailable"
  );
}

const SERVICE: Record<GatewayIntegration, string> = {
  github: "GitHub",
  slack: "Slack",
  google: "Google",
  forgejo: "Forgejo",
  context7: "Context7",
  brave: "Brave Search",
};

/** What an `unreachable` check could not reach: the service, where it probes one. */
const UNREACHABLE: Record<GatewayIntegration, string> = {
  github: "GitHub could not be reached",
  slack: "the gateway is unreachable",
  google: "the gateway is unreachable",
  forgejo: "your Forgejo instance could not be reached",
  context7: "Context7 could not be reached",
  brave: "Brave Search could not be reached",
};

/**
 * The fixed text for a failed check's reason code; an unknown code reads as
 * an unreachable gateway. Never the gateway's own text.
 */
export function gatewayCheckReasonText(
  reason: string,
  integration: GatewayIntegration,
): string {
  switch (reason) {
    case "vault_locked":
      return "the gateway's vault is locked";
    case "vault_unavailable":
      return "the gateway's vault did not answer";
    case "unreachable":
      return UNREACHABLE[integration];
    case "busy":
      return "another change is running";
    case "not_served":
      return `your gateway does not serve ${SERVICE[integration]}`;
    case CONNECTION_LOST:
      return "the connection to Pandeck was lost";
    default:
      return "the gateway is unreachable";
  }
}
