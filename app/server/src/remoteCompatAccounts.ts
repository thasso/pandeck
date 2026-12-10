/**
 * Client mode's OpenAI-compatible accounts (Task-1610 D7, `docs/settings.md`
 * "Accounts"): the gateway owns them, its vault the key. Settings' create,
 * endpoint edit and test reach it as `compat.save` through the port
 * `gatewayClientLink.ts` installs; delete is `remoteLogins.ts`'s, like any
 * other account's.
 *
 * - The endpoint shown here is the mirror's (`credentialProfiles.ts`), never
 *   with a key; a save answers once the mirror shows it.
 * - A test lists the endpoint's models through the gateway's `/compat` relay
 *   with a server lease, so the key never reaches this server, then saves
 *   them for the revision it read. A save that crossed it is refused
 *   (`compat_stale`), and the account keeps the newer endpoint.
 * - A gateway older than client 1.8 is never sent a save: it is refused with
 *   {@link COMPAT_UNSUPPORTED_TEXT}.
 */
import type {
  OpenAiCompatibleConnectionStatus,
  OpenAiCompatibleModelInfo,
} from "@assistant/shared";
import {
  normalizeOpenAiCompatibleBaseUrl,
  openAiCompatibleApiKeyError,
  openAiCompatibleBaseUrlError,
} from "@assistant/shared/openAiCompatibleValidation";
import { credentialProfileById } from "./credentialProfiles.ts";
import { errorText } from "./errors.ts";
import { GATEWAY_LOGIN_UNAVAILABLE_TEXT } from "./gatewayLink.ts";
import {
  discoverOpenAiCompatibleModelsVia,
  mirroredOpenAiCompatibleEndpoint,
  type OpenAiCompatibleEndpointPatch,
} from "./openAiCompatibleAccounts.ts";
import type { EngineGatewayAccess } from "./workerProtocol/engineMethods.ts";

export const COMPAT_UNSUPPORTED_TEXT =
  "the gateway does not support OpenAI-compatible accounts yet; update it";

/** `compat.save`'s request; exactly one of `accountId` and `name`. */
interface RemoteCompatSave {
  accountId?: string;
  name?: string;
  baseUrl?: string;
  apiKey?: string;
  clearApiKey?: boolean;
  thinkingFormat?: OpenAiCompatibleEndpointPatch["thinkingFormat"];
  models?: { forRevision: number; list: OpenAiCompatibleModelInfo[] };
}

/** A save the gateway refused, with its fixed code and text. */
export class RemoteCompatRefusal extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** The gateway's compatible-account API, as the client link offers it. */
export interface RemoteCompatPort {
  /**
   * Sends `compat.save` and answers the account's id once the mirror shows
   * the save. Throws {@link RemoteCompatRefusal} for a refusal, and
   * {@link COMPAT_UNSUPPORTED_TEXT} without sending to an older gateway.
   */
  save(save: RemoteCompatSave): Promise<string>;
  /** A server lease for this account: `/compat` reaches its endpoint. */
  access(accountId: string): Promise<EngineGatewayAccess>;
}

let port: RemoteCompatPort | undefined;

/** Installs the client link's port; answers its uninstall. */
export function installRemoteCompatPort(next: RemoteCompatPort): () => void {
  port = next;
  return () => {
    if (port === next) port = undefined;
  };
}

/** Whether compatible accounts live on a remote gateway (client mode). */
export function remoteCompatActive(): boolean {
  return port !== undefined;
}

function activePort(): RemoteCompatPort {
  if (!port) throw new Error(GATEWAY_LOGIN_UNAVAILABLE_TEXT);
  return port;
}

function remoteCompatAccount(id: string): void {
  const profile = credentialProfileById(id);
  if (!profile) throw new Error("Credential profile not found.");
  if (profile.provider !== "openai-compatible")
    throw new Error("That account has no endpoint.");
}

/** Settings' create in client mode: the gateway registers the account. */
export function createRemoteCompatAccount(name: string): Promise<string> {
  return activePort().save({ name });
}

/**
 * Settings' endpoint edit in client mode, already validated in shape. Checked
 * like a local edit before anything is sent: a changed base URL and a new
 * key must be valid; a blank key sets none. The gateway checks it again.
 */
export async function patchRemoteCompatEndpoint(
  id: string,
  patch: OpenAiCompatibleEndpointPatch,
): Promise<void> {
  remoteCompatAccount(id);
  const target = activePort();
  const current = mirroredOpenAiCompatibleEndpoint(id)?.baseUrl ?? "";
  const baseUrl =
    patch.baseUrl !== undefined
      ? normalizeOpenAiCompatibleBaseUrl(patch.baseUrl)
      : undefined;
  if (baseUrl !== undefined && baseUrl !== current) {
    const error = openAiCompatibleBaseUrlError(baseUrl);
    if (error) throw new Error(error);
  }
  const apiKey = patch.apiKey?.trim();
  if (apiKey) {
    const error = openAiCompatibleApiKeyError(apiKey);
    if (error) throw new Error(error);
  }
  const save: RemoteCompatSave = {
    ...(baseUrl !== undefined ? { baseUrl } : {}),
    ...(apiKey ? { apiKey } : {}),
    ...(patch.clearApiKey !== undefined
      ? { clearApiKey: patch.clearApiKey }
      : {}),
    ...(patch.thinkingFormat !== undefined
      ? { thinkingFormat: patch.thinkingFormat }
      : {}),
  };
  if (Object.keys(save).length > 0)
    await target.save({ accountId: id, ...save });
}

/**
 * Settings' test in client mode: discovery through the gateway, then a save
 * for the revision it read. A status, not a throw, like the local test.
 */
export async function testRemoteCompatEndpoint(
  id: string,
  signal?: AbortSignal,
): Promise<OpenAiCompatibleConnectionStatus> {
  remoteCompatAccount(id);
  const target = activePort();
  const endpoint = mirroredOpenAiCompatibleEndpoint(id);
  const checkedAt = Date.now();
  const models = endpoint?.models ?? [];
  if (!endpoint?.baseUrl)
    return { ok: false, checkedAt, message: "A base URL is required.", models };
  let discovered: OpenAiCompatibleModelInfo[];
  try {
    discovered = await discoverOpenAiCompatibleModelsVia(
      await target.access(id),
      endpoint.baseUrl,
      endpoint.thinkingFormat,
      signal,
    );
  } catch (err) {
    signal?.throwIfAborted();
    return {
      ok: false,
      checkedAt,
      message: `Model discovery failed: ${errorText(err)}`,
      models,
    };
  }
  signal?.throwIfAborted();
  try {
    await target.save({
      accountId: id,
      models: { forRevision: endpoint.revision, list: discovered },
    });
  } catch (err) {
    if (!(err instanceof RemoteCompatRefusal)) throw err;
    return {
      ok: false,
      checkedAt,
      message: err.message,
      models: mirroredOpenAiCompatibleEndpoint(id)?.models ?? models,
    };
  }
  const saved = mirroredOpenAiCompatibleEndpoint(id)?.models ?? discovered;
  return {
    ok: true,
    checkedAt,
    message:
      saved.length === 1
        ? "Discovered 1 model."
        : `Discovered ${saved.length} models.`,
    models: saved,
  };
}
