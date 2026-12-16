/**
 * The reply to a Settings test or save-and-test of a gateway integration.
 * In client mode every request gets exactly one
 * complete `*Status` reply, a failure included, so the browser's gateway
 * check always settles: a thrown test answers `ok: false` with the
 * handler's failure text and the gateway's state `unavailable`
 * (`gateway_unavailable`). The request's `checkId` is echoed unchanged.
 * Server mode keeps its `error` reply. A client-mode settings read failure
 * carries bounded correlation so only the matching gateway check is retired.
 */
import type {
  AppSettings,
  BraveConnectionStatus,
  Context7ConnectionStatus,
  ForgejoConnectionStatus,
  GithubConnectionStatus,
  GoogleConnectionStatus,
  ServerMessage,
  SlackConnectionStatus,
} from "@assistant/shared";
import { saveFailureText } from "./gatewaySettingsResolution.ts";
import { forgejoGatewayTransport } from "./remoteForgejo.ts";
import {
  GATEWAY_STATUS_UNAVAILABLE,
  remoteIntegrationPort,
} from "./remoteIntegrations.ts";
import { keyedGatewayPort } from "./remoteKeyedApi.ts";

interface Statuses {
  github: GithubConnectionStatus;
  slack: SlackConnectionStatus;
  google: GoogleConnectionStatus;
  forgejo: ForgejoConnectionStatus;
  context7: Context7ConnectionStatus;
  brave: BraveConnectionStatus;
}

export type SettingsStatusIntegration = keyof Statuses;

/** Port presence decides client mode without reading any settings file. */
export function settingsCheckClientMode(
  integration: SettingsStatusIntegration,
): boolean {
  switch (integration) {
    case "forgejo":
      return forgejoGatewayTransport() !== null;
    case "context7":
    case "brave":
      return keyedGatewayPort() !== undefined;
    default:
      return remoteIntegrationPort() !== undefined;
  }
}

function failedStatus<K extends SettingsStatusIntegration>(
  integration: K,
  message: string,
): Statuses[K] {
  const failed = { ok: false, checkedAt: Date.now(), message };
  return (
    integration === "github"
      ? { ...failed, gatewayPat: GATEWAY_STATUS_UNAVAILABLE }
      : { ...failed, gateway: GATEWAY_STATUS_UNAVAILABLE }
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
 * `failure` is the handler's existing failure text, before `: <error>`; a
 * shared setting's S8 or G1 stands alone (Task-1652 D7).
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
    const message = saveFailureText(options.failure, err);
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
