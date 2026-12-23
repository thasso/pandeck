/**
 * Runtime settings for the Forgejo integration. Forgejo is self-hosted, so the
 * instance base URL is user configuration (non-secret) alongside the access
 * token (a user-editable secret entered in Settings → Forgejo). Both are stored
 * privately under `DATA_DIR/settings/forgejo.json` (mode 0600); the token is
 * never echoed back to the browser (the public projection exposes only
 * `tokenConfigured`). This is the sole source of the config — no static/env
 * fallback. Mirrors `githubSettings.ts`.
 *
 * In gateway client mode (Task-1607, `remoteForgejo.ts` installed) the token
 * lives in the gateway's vault, entered on its page: both config getters
 * answer the gateway's transport, so the local token is never read for a
 * request, a token patch is refused and nothing is written, and the public
 * projection says `credentialStore: "gateway"`. The edge's instance is
 * remembered beside the local URL and used only in client mode. Enable and
 * default owner stay local.
 */
import { join } from "node:path";
import type {
  ForgejoConnectionStatus,
  ForgejoGatewayStatus,
  ForgejoSettings,
  ForgejoSettingsPatch,
} from "@assistant/shared";
import { normalizeForgejoInstance } from "@assistant/shared/forgejoInstance";
import { DATA_DIR } from "./config.ts";
import {
  type ForgejoApiConfig,
  forgejoRequest,
  knownForgejoLogin,
  normalizeForgejoBaseUrl,
} from "./forgejoClient.ts";
import { createIntegrationSettingsFile } from "./gatewaySettingsResolution.ts";
import { forgejoGatewayTransport } from "./remoteForgejo.ts";
import {
  GATEWAY_STATUS_UNAVAILABLE,
  remoteGatewayStatusPort,
} from "./remoteIntegrations.ts";
import { deadlineSignal } from "./httpRetry.ts";
import { sameOrigin } from "./urlOrigin.ts";

const FORGEJO_SETTINGS_PATH = join(DATA_DIR, "settings", "forgejo.json");

interface ForgejoConfigFile {
  enabled?: boolean;
  baseUrl?: string;
  gatewayBaseUrl?: string;
  token?: string;
  defaultOwner?: string;
}

type StoredForgejoSettings = {
  enabled: boolean;
  baseUrl: string;
  /** Absent means unlearned; empty means the gateway has no instance. */
  gatewayBaseUrl?: string;
  token: string;
  defaultOwner: string;
};

function normalizeStored(
  parsed: ForgejoConfigFile | undefined,
): StoredForgejoSettings {
  const gatewayBaseUrl = parsed?.gatewayBaseUrl;
  return {
    enabled: Boolean(parsed?.enabled),
    ...(typeof gatewayBaseUrl === "string" &&
    (gatewayBaseUrl === "" ||
      normalizeForgejoInstance(gatewayBaseUrl) === gatewayBaseUrl)
      ? { gatewayBaseUrl }
      : {}),
    baseUrl:
      typeof parsed?.baseUrl === "string"
        ? normalizeForgejoBaseUrl(parsed.baseUrl)
        : "",
    token: typeof parsed?.token === "string" ? parsed.token : "",
    defaultOwner:
      typeof parsed?.defaultOwner === "string" ? parsed.defaultOwner : "",
  };
}

/**
 * Parsed settings, kept in memory because `getForgejoBaseUrl()` sits on read
 * paths that run per Task link (external-link classification). In-process
 * writes refresh it; it does not track external file edits. It holds the
 * file's own normalized values: gateway client mode resolves the shared
 * fields over it on each behaviour read.
 */
let cached: StoredForgejoSettings | undefined;
// A learned value can take effect in memory even if writing it failed.
let gatewayBaseUrlPending = false;

const privateFile = createIntegrationSettingsFile(
  "forgejo",
  FORGEJO_SETTINGS_PATH,
  "Forgejo settings",
  (parsed) => {
    const { enabled, defaultOwner } = normalizeStored(
      parsed as ForgejoConfigFile | undefined,
    );
    return { enabled, defaultOwner };
  },
);

/** Writers' read-modify-write: the file's own values. */
function readStored(): StoredForgejoSettings {
  return (cached ??= privateFile.readRaw(normalizeStored));
}

/** Behaviour: the shared fields resolved in gateway client mode. */
function readPrivate(): StoredForgejoSettings {
  return privateFile.resolve(readStored(), normalizeStored);
}

function writePrivate(next: StoredForgejoSettings): void {
  privateFile.write(next);
  cached = next;
  gatewayBaseUrlPending = false;
}

function effectiveBaseUrl(settings: StoredForgejoSettings): {
  baseUrl: string;
  baseUrlFrom: ForgejoSettings["baseUrlFrom"];
} {
  return forgejoGatewayTransport() && settings.gatewayBaseUrl !== undefined
    ? { baseUrl: settings.gatewayBaseUrl, baseUrlFrom: "gateway" }
    : { baseUrl: settings.baseUrl, baseUrlFrom: "local" };
}

function setGatewayBaseUrl(gatewayBaseUrl: string | undefined): void {
  const current = readStored();
  const changed = current.gatewayBaseUrl !== gatewayBaseUrl;
  if (!changed && !gatewayBaseUrlPending) return;
  const next = { ...current };
  if (gatewayBaseUrl === undefined) delete next.gatewayBaseUrl;
  else next.gatewayBaseUrl = gatewayBaseUrl;
  cached = next;
  try {
    writePrivate(next);
  } catch {
    gatewayBaseUrlPending = true;
    console.warn(
      "[forgejo-settings] could not save the remembered gateway instance",
    );
  }
  if (changed) {
    void import("./settingsService.ts")
      .then(({ announceSettingsWritten }) =>
        announceSettingsWritten(["forgejo"]),
      )
      .catch(() =>
        console.warn(
          "[forgejo-settings] could not announce the gateway instance",
        ),
      );
  }
}

/** Remember the canonical URL (or no instance) named in the gateway's hello. */
export function rememberGatewayForgejoInstance(url: string): void {
  setGatewayBaseUrl(url);
}

/** A gateway below 1.15 cannot name its instance. Restore the local fallback. */
export function forgetGatewayForgejoInstance(): void {
  setGatewayBaseUrl(undefined);
}

function publicSettings(settings: StoredForgejoSettings): ForgejoSettings {
  return {
    enabled: settings.enabled,
    ...effectiveBaseUrl(settings),
    tokenConfigured: Boolean(settings.token),
    defaultOwner: settings.defaultOwner,
    credentialStore: forgejoGatewayTransport() ? "gateway" : "local",
  };
}

/** The fixed refusal of a token entered here in client mode. */
const GATEWAY_TOKEN_TEXT =
  "In client mode the Forgejo token lives on the gateway. Enter it on the gateway's page.";
const GATEWAY_BASE_URL_TEXT =
  "In client mode Forgejo uses your gateway's instance; its base URL is not set here.";

/** The request config: the gateway's transport in client mode, else the token. */
function configOf(settings: StoredForgejoSettings): ForgejoApiConfig {
  const gateway = forgejoGatewayTransport();
  const { baseUrl } = effectiveBaseUrl(settings);
  return gateway ? { baseUrl, gateway } : { baseUrl, token: settings.token };
}

export function getForgejoSettings(): ForgejoSettings {
  return publicSettings(readPrivate());
}

export function updateForgejoSettings(
  patch: ForgejoSettingsPatch,
): ForgejoSettings {
  const clientMode = forgejoGatewayTransport() !== null;
  if (clientMode && patch.token?.trim()) throw new Error(GATEWAY_TOKEN_TEXT);
  const current = readStored();
  const askedUrl =
    patch.baseUrl === undefined
      ? undefined
      : normalizeForgejoBaseUrl(patch.baseUrl);
  if (clientMode && askedUrl !== undefined) {
    const { baseUrl } = effectiveBaseUrl(current);
    if (askedUrl !== baseUrl && normalizeForgejoInstance(askedUrl) !== baseUrl)
      throw new Error(GATEWAY_BASE_URL_TEXT);
    if (
      patch.enabled === undefined &&
      patch.defaultOwner === undefined &&
      !patch.clearToken
    )
      return publicSettings(current);
  }
  const baseUrl = clientMode ? current.baseUrl : (askedUrl ?? current.baseUrl);
  // The stored token stays with the origin it was entered for (urlOrigin.ts).
  const keptToken =
    clientMode || sameOrigin(current.baseUrl, baseUrl) ? current.token : "";
  const next: StoredForgejoSettings = {
    ...current,
    enabled: patch.enabled ?? current.enabled,
    baseUrl,
    token: patch.clearToken ? "" : patch.token?.trim() || keptToken,
    defaultOwner: (patch.defaultOwner ?? current.defaultOwner).trim(),
  };
  writePrivate(next);
  return publicSettings(next);
}

export function isForgejoConfigured(): boolean {
  const settings = readPrivate();
  return settings.enabled && Boolean(effectiveBaseUrl(settings).baseUrl);
}

/** Configured instance base URL (normalized, no trailing slash), or empty. */
export function getForgejoBaseUrl(): string {
  return effectiveBaseUrl(readPrivate()).baseUrl;
}

/** Optional default owner (org/user) for tool calls that omit one. */
export function getForgejoDefaultOwner(): string {
  return readPrivate().defaultOwner;
}

/** Forgejo config when enabled + a base URL is set, else null. For features that degrade silently (e.g. worktree CI). */
export function getForgejoConfigIfAvailable(): ForgejoApiConfig | null {
  const settings = readPrivate();
  const config = configOf(settings);
  return settings.enabled && config.baseUrl ? config : null;
}

/**
 * Who "you" are on the Forgejo repository at `repoWebUrl` right now: the
 * login proven for the config {@link getForgejoConfigIfAvailable} gives, or
 * null when Forgejo is off, the repository sits on another instance, or
 * nothing has proven the login yet. Evidence about "you" read under another
 * identity (a replaced token, another gateway account) must not be served
 * against it (`bindForgejoViewerReviews`).
 */
export function currentForgejoViewerLogin(repoWebUrl: string): string | null {
  const config = getForgejoConfigIfAvailable();
  if (!config) return null;
  const base = normalizeForgejoBaseUrl(config.baseUrl);
  if (!base || !repoWebUrl.startsWith(`${base}/`)) return null;
  return knownForgejoLogin(config);
}

/** Full Forgejo config for tools. Throws a Settings hint when disabled or missing the base URL. */
export function getForgejoToolConfig(): ForgejoApiConfig {
  const settings = readPrivate();
  if (!settings.enabled)
    throw new Error(
      "Forgejo tools are disabled. Enable them in Settings → Forgejo.",
    );
  const config = configOf(settings);
  if (!config.baseUrl)
    throw new Error("Missing Forgejo base URL. Set it in Settings → Forgejo.");
  return config;
}

function gatewayTestResult(
  status: Exclude<ForgejoGatewayStatus, { state: "outdated" }>,
): { ok: boolean; message: string; login?: string } {
  switch (status.state) {
    case "connected":
      return status.login
        ? {
            ok: true,
            message: `Authenticated as ${status.login}.`,
            login: status.login,
          }
        : { ok: true, message: "Forgejo token is valid." };
    case "absent":
      return { ok: false, message: "No Forgejo token on your gateway." };
    case "problem":
      return {
        ok: false,
        message:
          status.problem === "rejected"
            ? "Forgejo no longer accepts the token on your gateway."
            : "The Forgejo token on your gateway must be entered again.",
      };
    case "off":
      return {
        ok: false,
        message:
          "The gateway has no Forgejo instance configured; ask its operator to set one.",
      };
    case "unavailable":
      return { ok: false, message: "Could not check your gateway." };
  }
}

/** Check the gateway's token; older edges cannot safely run a legacy probe. */
export async function testForgejoSettings(
  signal?: AbortSignal,
): Promise<ForgejoConnectionStatus> {
  const checkedAt = Date.now();
  const gateway = forgejoGatewayTransport()
    ? ((await remoteGatewayStatusPort()?.forgejo(true)) ??
      GATEWAY_STATUS_UNAVAILABLE)
    : undefined;
  const result = { checkedAt, ...(gateway === undefined ? {} : { gateway }) };
  const settings = readPrivate();
  if (!settings.enabled)
    return { ...result, ok: true, message: "Forgejo tools are disabled." };
  if (gateway?.state === "outdated")
    return { ...result, ...gatewayTestResult(GATEWAY_STATUS_UNAVAILABLE) };
  if (gateway) return { ...result, ...gatewayTestResult(gateway) };
  const config = configOf(settings);
  if (!config.baseUrl)
    return {
      ...result,
      ok: false,
      message: "A Forgejo instance base URL is required.",
    };
  const anonymous = !("gateway" in config) && !config.token;
  try {
    const versionRes = await forgejoRequest<{ version?: string }>(
      config,
      "GET",
      "/version",
      {
        signal: deadlineSignal(15_000, signal),
      },
    );
    const version = versionRes.data?.version;
    if (anonymous) {
      return {
        ...result,
        ok: true,
        message: version
          ? `Reached Forgejo ${version} (no token — anonymous read only).`
          : "Reached Forgejo (no token — anonymous read only).",
        ...(version ? { version } : {}),
      };
    }
    const userRes = await forgejoRequest<{ login?: string; username?: string }>(
      config,
      "GET",
      "/user",
      {
        signal: deadlineSignal(15_000, signal),
      },
    );
    const login = userRes.data?.login ?? userRes.data?.username;
    return {
      ...result,
      ok: true,
      message: login ? `Authenticated as ${login}.` : "Forgejo token is valid.",
      ...(login ? { login } : {}),
      ...(version ? { version } : {}),
    };
  } catch (err) {
    return {
      ...result,
      ok: false,
      message: `Forgejo check failed: ${String(err)}`,
    };
  }
}
