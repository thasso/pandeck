/**
 * Runtime settings for the Context7 docs-search tools (`context7_resolve_library`,
 * `context7_get_docs`). The API key is a user-editable secret entered in
 * Settings → Context7 and stored privately under `DATA_DIR/settings/context7.json`
 * (mode 0600); it is never echoed back to the browser (the public projection
 * exposes only `apiKeyConfigured`). This is the sole source of the key — there
 * is no static/env fallback. Its senders read it through the secret store
 * (`secretStore.ts`), which holds the one origin it may go to.
 *
 * In gateway client mode (Task-1609, `remoteKeyedApi.ts` installed) the key
 * lives in the gateway's vault, entered on its page: the tools and the Test
 * go through the gateway, the local key is never read for a request (the
 * secret store is not asked), a key patch is refused and nothing is
 * written, and the public projection says `credentialStore: "gateway"`.
 * Enable stays local; the local file's key stays where it is and can still
 * be cleared.
 */
import { applyPatch } from "@assistant/shared";
import { join } from "node:path";
import type {
  Context7ConnectionStatus,
  Context7Settings,
  Context7SettingsPatch,
} from "@assistant/shared";
import { DATA_DIR } from "./config.ts";
import { createIntegrationSettingsFile } from "./gatewaySettingsResolution.ts";
import { deadlineSignal } from "./httpRetry.ts";
import { keyedGatewayCall, keyedGatewayPort } from "./remoteKeyedApi.ts";
import {
  GATEWAY_STATUS_UNAVAILABLE,
  keyedGatewayTestResult,
  remoteGatewayStatusPort,
} from "./remoteIntegrations.ts";
import { secretStore } from "./secretStore.ts";

const CONTEXT7_SETTINGS_DIR = join(DATA_DIR, "settings");
const CONTEXT7_CONFIG_PATH = join(CONTEXT7_SETTINGS_DIR, "context7.json");

/** Shared base URL for the Context7 v2 REST API (tools + connection test). */
export const CONTEXT7_API_BASE = "https://context7.com/api/v2";

interface Context7ConfigFile {
  enabled?: boolean;
  apiKey?: string;
}

const privateFile = createIntegrationSettingsFile(
  "context7",
  CONTEXT7_CONFIG_PATH,
  "Context7 config",
  (parsed) => ({
    enabled: normalizeConfig((parsed as Context7ConfigFile | undefined) ?? {})
      .enabled,
  }),
);
const writeFile = privateFile.write;

/** Behaviour: `enabled` resolved in gateway client mode. */
function readFile(): Context7ConfigFile {
  return privateFile.read(
    (parsed: Context7ConfigFile | undefined) => parsed ?? {},
  );
}

function normalizeConfig(config: Context7ConfigFile): Context7ConfigFile {
  return {
    enabled: config.enabled === true,
    ...(typeof config.apiKey === "string" && config.apiKey.trim()
      ? { apiKey: config.apiKey.trim() }
      : {}),
  };
}

function publicSettings(config: Context7ConfigFile): Context7Settings {
  const normalized = normalizeConfig(config);
  return {
    enabled: normalized.enabled === true,
    apiKeyConfigured: Boolean(normalized.apiKey),
    credentialStore: keyedGatewayPort() ? "gateway" : "local",
  };
}

/** The fixed refusal of a key entered here in client mode. */
const GATEWAY_KEY_TEXT =
  "In client mode the Context7 API key lives on the gateway. Enter it on the gateway's page.";

export function getContext7Settings(): Context7Settings {
  return publicSettings(readFile());
}

export function updateContext7Settings(
  patch: Context7SettingsPatch,
): Context7Settings {
  if (keyedGatewayPort() && patch.apiKey?.trim())
    throw new Error(GATEWAY_KEY_TEXT);
  // The file as stored: a write keeps every shared field's raw value.
  const current = normalizeConfig(
    privateFile.readRaw(
      (parsed: Context7ConfigFile | undefined) => parsed ?? {},
    ),
  );
  // See braveSettings: `clearApiKey` must REMOVE the key, not blank it.
  const next: Context7ConfigFile = applyPatch(current, {
    ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
    ...(patch.clearApiKey ? { apiKey: undefined } : {}),
    ...(patch.apiKey && patch.apiKey.trim()
      ? { apiKey: patch.apiKey.trim() }
      : {}),
  });
  writeFile(normalizeConfig(next));
  return getContext7Settings();
}

/**
 * The real key for tool code to send to `destination`, or `{gateway: true}`
 * in client mode (the gateway adds its own), guarded by the enable+configured
 * gate. Throws a user-actionable error (surfaced to the agent) when Context7
 * is unusable.
 */
export async function getContext7ToolConfig(
  destination: URL,
): Promise<{ apiKey: string } | { gateway: true }> {
  const config = normalizeConfig(readFile());
  if (!config.enabled) {
    throw new Error(
      "Context7 docs search is disabled. Enable it in Settings → Context7.",
    );
  }
  if (keyedGatewayPort()) return { gateway: true };
  const apiKey = await secretStore.read("context7.apiKey", destination);
  if (!apiKey) {
    throw new Error(
      "Context7 is not configured: add a Context7 API key in Settings → Context7.",
    );
  }
  return { apiKey };
}

/** Validate the saved key with a minimal live library search. */
export async function testContext7Settings(
  signal?: AbortSignal,
): Promise<Context7ConnectionStatus> {
  const checkedAt = Date.now();
  const gateway = keyedGatewayPort()
    ? ((await remoteGatewayStatusPort()?.apiKey("context7", true)) ??
      GATEWAY_STATUS_UNAVAILABLE)
    : undefined;
  const result = { checkedAt, ...(gateway === undefined ? {} : { gateway }) };
  const config = normalizeConfig(readFile());
  if (!config.enabled) {
    return {
      ...result,
      ok: true,
      message: "Context7 docs search is disabled.",
    };
  }
  if (gateway?.state === "outdated") {
    try {
      await keyedGatewayCall(
        "context7",
        "libs.search",
        { libraryName: "react" },
        deadlineSignal(15_000, signal),
      );
    } catch (err) {
      return { ...result, ok: false, message: (err as Error).message };
    }
    return {
      ...result,
      ok: true,
      message: "The gateway's Context7 API key is valid.",
    };
  }
  if (gateway)
    return { ...result, ...keyedGatewayTestResult("context7", gateway) };
  const url = new URL(`${CONTEXT7_API_BASE}/libs/search`);
  url.searchParams.set("libraryName", "react");
  const apiKey = await secretStore.read("context7.apiKey", url);
  if (!apiKey) {
    return { ok: false, checkedAt, message: "A Context7 API key is required." };
  }
  const res = await fetch(url, {
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    signal: deadlineSignal(15_000, signal),
  });
  if (!res.ok) {
    const body = (await res.text().catch(() => "")).slice(0, 300);
    return {
      ok: false,
      checkedAt,
      message: `Context7 returned HTTP ${res.status}. ${body}`.trim(),
    };
  }
  return { ok: true, checkedAt, message: "Context7 API key is valid." };
}
