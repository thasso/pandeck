/**
 * Runtime settings for the `web_search` tool (Brave Search API). The API key is
 * a user-editable secret entered in Settings → Web Search and stored privately
 * under `DATA_DIR/settings/brave.json` (mode 0600); it is never echoed back to
 * the browser (the public projection exposes only `apiKeyConfigured`). This is
 * the sole source of the key — there is no static/env fallback.
 *
 * In gateway client mode (Task-1609, `remoteKeyedApi.ts` installed) the key
 * lives in the gateway's vault, entered on its page: `web_search` and the
 * Test go through the gateway, the local key is never used for a request, a
 * key patch is refused and nothing is written, and the public projection
 * says `credentialStore: "gateway"`. Enable stays local; the local file's
 * key stays where it is and can still be cleared.
 */
import { applyPatch } from "@assistant/shared";
import { join } from "node:path";
import type {
  BraveConnectionStatus,
  BraveSettings,
  BraveSettingsPatch,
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

const BRAVE_SETTINGS_DIR = join(DATA_DIR, "settings");
const BRAVE_CONFIG_PATH = join(BRAVE_SETTINGS_DIR, "brave.json");
const BRAVE_ENDPOINT = "https://api.search.brave.com/res/v1/web/search";

interface BraveConfigFile {
  enabled?: boolean;
  apiKey?: string;
}

const privateFile = createIntegrationSettingsFile(
  "brave",
  BRAVE_CONFIG_PATH,
  "Brave config",
  (parsed) => ({
    enabled: normalizeConfig((parsed as BraveConfigFile | undefined) ?? {})
      .enabled,
  }),
);
const writeFile = privateFile.write;

/** Behaviour: `enabled` resolved in gateway client mode. */
function readFile(): BraveConfigFile {
  return privateFile.read(
    (parsed: BraveConfigFile | undefined) => parsed ?? {},
  );
}

function normalizeConfig(config: BraveConfigFile): BraveConfigFile {
  return {
    enabled: config.enabled === true,
    ...(typeof config.apiKey === "string" && config.apiKey.trim()
      ? { apiKey: config.apiKey.trim() }
      : {}),
  };
}

function publicSettings(config: BraveConfigFile): BraveSettings {
  const normalized = normalizeConfig(config);
  return {
    enabled: normalized.enabled === true,
    apiKeyConfigured: Boolean(normalized.apiKey),
    credentialStore: keyedGatewayPort() ? "gateway" : "local",
  };
}

/** The fixed refusal of a key entered here in client mode. */
const GATEWAY_KEY_TEXT =
  "In client mode the Brave Search API key lives on the gateway. Enter it on the gateway's page.";

export function getBraveSettings(): BraveSettings {
  return publicSettings(readFile());
}

export function updateBraveSettings(patch: BraveSettingsPatch): BraveSettings {
  if (keyedGatewayPort() && patch.apiKey?.trim())
    throw new Error(GATEWAY_KEY_TEXT);
  // The file as stored: a write keeps every shared field's raw value.
  const current = normalizeConfig(
    privateFile.readRaw((parsed: BraveConfigFile | undefined) => parsed ?? {}),
  );
  // `applyPatch`, not a spread: `clearApiKey` must REMOVE the stored key, and a
  // plain spread would leave it present-and-undefined.
  const next: BraveConfigFile = applyPatch(current, {
    ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
    ...(patch.clearApiKey ? { apiKey: undefined } : {}),
    ...(patch.apiKey && patch.apiKey.trim()
      ? { apiKey: patch.apiKey.trim() }
      : {}),
  });
  writeFile(normalizeConfig(next));
  return getBraveSettings();
}

/**
 * The real key for tool code, or `{gateway: true}` in client mode (the
 * gateway adds its own), guarded by the enable+configured gate. Throws a
 * user-actionable error (surfaced to the agent) when web search is unusable.
 */
export function getBraveToolConfig(): { apiKey: string } | { gateway: true } {
  const config = normalizeConfig(readFile());
  if (!config.enabled) {
    throw new Error(
      "Web search is disabled. Enable it in Settings → Web Search.",
    );
  }
  if (keyedGatewayPort()) return { gateway: true };
  if (!config.apiKey) {
    throw new Error(
      "Web search is not configured: add a Brave Search API key in Settings → Web Search.",
    );
  }
  return { apiKey: config.apiKey };
}

/** Validate the saved key with a minimal live query. */
export async function testBraveSettings(
  signal?: AbortSignal,
): Promise<BraveConnectionStatus> {
  const checkedAt = Date.now();
  const gateway = keyedGatewayPort()
    ? ((await remoteGatewayStatusPort()?.apiKey("brave", true)) ??
      GATEWAY_STATUS_UNAVAILABLE)
    : undefined;
  const result = { checkedAt, ...(gateway === undefined ? {} : { gateway }) };
  const config = normalizeConfig(readFile());
  if (!config.enabled) {
    return { ...result, ok: true, message: "Web search is disabled." };
  }
  if (gateway?.state === "outdated") {
    try {
      await keyedGatewayCall(
        "brave",
        "web.search",
        { q: "test", count: "1" },
        deadlineSignal(15_000, signal),
      );
    } catch (err) {
      return { ...result, ok: false, message: (err as Error).message };
    }
    return {
      ...result,
      ok: true,
      message: "The gateway's Brave Search API key is valid.",
    };
  }
  if (gateway)
    return { ...result, ...keyedGatewayTestResult("brave", gateway) };
  if (!config.apiKey) {
    return {
      ok: false,
      checkedAt,
      message: "A Brave Search API key is required.",
    };
  }
  const url = new URL(BRAVE_ENDPOINT);
  url.searchParams.set("q", "test");
  url.searchParams.set("count", "1");
  const res = await fetch(url, {
    headers: {
      Accept: "application/json",
      "Accept-Encoding": "gzip",
      "X-Subscription-Token": config.apiKey,
    },
    signal: deadlineSignal(15_000, signal),
  });
  if (!res.ok) {
    const body = (await res.text().catch(() => "")).slice(0, 300);
    return {
      ok: false,
      checkedAt,
      message: `Brave Search returned HTTP ${res.status}. ${body}`.trim(),
    };
  }
  return { ok: true, checkedAt, message: "Brave Search API key is valid." };
}
