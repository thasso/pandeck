/**
 * The reply to a Settings → GitHub, Slack or Google test or save-and-test
 * (Task-1631, Task-1464). In client mode every request gets exactly one
 * complete `*Status` reply, a failure included, so the browser's gateway
 * check always settles: a thrown test answers `ok: false` with the
 * handler's failure text and the gateway's state `unavailable`
 * (`gateway_unavailable`). The request's `checkId` is echoed unchanged.
 * Server mode keeps its `error` reply. A client-mode settings read failure
 * carries bounded correlation so only the matching gateway check is retired.
 */
import type {
  AppSettings,
  GithubConnectionStatus,
  GoogleConnectionStatus,
  ServerMessage,
  SlackConnectionStatus,
} from "@assistant/shared";
import { errorText } from "./errors.ts";

interface Statuses {
  github: GithubConnectionStatus;
  slack: SlackConnectionStatus;
  google: GoogleConnectionStatus;
}

export type SettingsStatusIntegration = keyof Statuses;

const UNAVAILABLE = {
  state: "unavailable",
  reason: "gateway_unavailable",
} as const;

function failedStatus<K extends SettingsStatusIntegration>(
  integration: K,
  message: string,
): Statuses[K] {
  const failed = { ok: false, checkedAt: Date.now(), message };
  return (
    integration === "github"
      ? { ...failed, gatewayPat: UNAVAILABLE }
      : { ...failed, gateway: UNAVAILABLE }
  ) as Statuses[K];
}

function statusMessage<K extends SettingsStatusIntegration>(
  integration: K,
  status: Statuses[K],
  settings: AppSettings,
  checkId: number | undefined,
): ServerMessage {
  return {
    type: `${integration}Status`,
    status,
    settings,
    ...(checkId !== undefined ? { checkId } : {}),
  } as ServerMessage;
}

/**
 * Runs `test` (the save, if any, and the test) and builds the one reply.
 * `failure` is the handler's existing failure text, before `: <error>`.
 */
export async function settingsStatusReply<K extends SettingsStatusIntegration>(
  integration: K,
  test: () => Promise<Statuses[K]>,
  options: {
    clientMode: boolean;
    settings: () => AppSettings;
    failure: string;
    checkId?: number | undefined;
  },
): Promise<ServerMessage> {
  let status: Statuses[K];
  try {
    status = await test();
    return statusMessage(
      integration,
      status,
      options.settings(),
      options.checkId,
    );
  } catch (err) {
    const message = `${options.failure}: ${errorText(err)}`;
    if (!options.clientMode) return { type: "error", message };
    try {
      return statusMessage(
        integration,
        failedStatus(integration, message),
        options.settings(),
        options.checkId,
      );
    } catch {
      return {
        type: "error",
        message,
        integration,
        ...(options.checkId !== undefined ? { checkId: options.checkId } : {}),
      };
    }
  }
}
