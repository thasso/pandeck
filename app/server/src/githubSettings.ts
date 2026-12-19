/**
 * Runtime settings for the GitHub integration tools. The personal access token
 * (a classic PAT) is a user-editable secret entered in Settings → GitHub and
 * stored privately under `DATA_DIR/settings/github.json` (mode 0600); it is
 * never echoed back to the browser (the public projection exposes only
 * `tokenConfigured`). This is the sole source of the token — no static/env
 * fallback. Mirrors `jiraSettings.ts`/`context7Settings.ts`.
 */
import { join } from "node:path";
import type {
  GithubConnectionStatus,
  GithubSettings,
  GithubSettingsPatch,
} from "@assistant/shared";
import { DATA_DIR } from "./config.ts";
import {
  containerRuntimeStatus,
  type RegistryCredential,
} from "./containerImages.ts";
import {
  GITHUB_API_BASE,
  type GithubApiConfig,
  type GithubTokenConfig,
  githubRequest,
  knownGithubLogin,
  resolveAuthenticatedLogin,
} from "./githubClient.ts";
import { createIntegrationSettingsFile } from "./gatewaySettingsResolution.ts";
import {
  githubGatewayConfigFor,
  githubGatewayConfigIfCovering,
  githubGatewayCoverage,
  githubGatewayPatConfig,
  githubToolConfig,
} from "./remoteGithub.ts";
import { deadlineSignal } from "./httpRetry.ts";
import {
  GATEWAY_STATUS_UNAVAILABLE,
  remoteGatewayStatusPort,
} from "./remoteIntegrations.ts";

/** Scope a classic PAT needs so GHCR (`ghcr.io`) accepts a container pull. */
const PACKAGE_READ_SCOPE = "read:packages";

const GITHUB_SETTINGS_PATH = join(DATA_DIR, "settings", "github.json");

interface GithubConfigFile {
  enabled?: boolean;
  token?: string;
  defaultOwner?: string;
  packageProxyEnabled?: boolean;
}

type StoredGithubSettings = {
  enabled: boolean;
  token: string;
  defaultOwner: string;
  packageProxyEnabled: boolean;
};

function normalizeStored(
  parsed: GithubConfigFile | undefined,
): StoredGithubSettings {
  return {
    enabled: Boolean(parsed?.enabled),
    token: typeof parsed?.token === "string" ? parsed.token : "",
    defaultOwner:
      typeof parsed?.defaultOwner === "string" ? parsed.defaultOwner : "",
    // Defaults ON: the proxy is how builds reach private package registries
    // without a token, so it follows the integration unless switched off.
    packageProxyEnabled: parsed?.packageProxyEnabled !== false,
  };
}

const privateFile = createIntegrationSettingsFile(
  "github",
  GITHUB_SETTINGS_PATH,
  "GitHub settings",
  (parsed) => {
    const { enabled, defaultOwner, packageProxyEnabled } = normalizeStored(
      parsed as GithubConfigFile | undefined,
    );
    return { enabled, defaultOwner, packageProxyEnabled };
  },
);
const writePrivate = privateFile.write;

/** Behaviour: the shared fields resolved in gateway client mode. */
function readPrivate(): StoredGithubSettings {
  return privateFile.read(normalizeStored);
}

function publicSettings(settings: StoredGithubSettings): GithubSettings {
  return {
    enabled: settings.enabled,
    tokenConfigured: Boolean(settings.token),
    defaultOwner: settings.defaultOwner,
    packageProxyEnabled: settings.packageProxyEnabled,
    gatewayCoverage: githubGatewayCoverage(),
    // Client mode (Task-1631): the agents' GitHub work uses the gateway's.
    credentialStore: githubGatewayCoverage() !== null ? "gateway" : "local",
  };
}

export function getGithubSettings(): GithubSettings {
  return publicSettings(readPrivate());
}

export function updateGithubSettings(
  patch: GithubSettingsPatch,
): GithubSettings {
  // The file as stored: a write keeps every shared field's raw value.
  const current = privateFile.readRaw(normalizeStored);
  const next: StoredGithubSettings = {
    enabled: patch.enabled ?? current.enabled,
    token: patch.clearToken ? "" : patch.token?.trim() || current.token,
    defaultOwner: (patch.defaultOwner ?? current.defaultOwner).trim(),
    packageProxyEnabled:
      patch.packageProxyEnabled ?? current.packageProxyEnabled,
  };
  writePrivate(next);
  return publicSettings(next);
}

/**
 * Whether Settings → GitHub is on, read synchronously from the settings file
 * on every call. {@link githubConfigForRepo} does not ask it for a gateway
 * route; a feature that must stop while GitHub is off asks it too.
 */
export function isGithubEnabled(): boolean {
  return readPrivate().enabled;
}

/** Optional default owner (org/user) for tool calls that omit one. */
export function getGithubDefaultOwner(): string {
  return readPrivate().defaultOwner;
}

/** GitHub config when enabled + configured, else null. For features that degrade silently (e.g. worktree CI). */
export function getGithubConfigIfAvailable(): GithubTokenConfig | null {
  const settings = readPrivate();
  if (!settings.enabled || !settings.token) return null;
  return { token: settings.token, apiBaseUrl: GITHUB_API_BASE };
}

/**
 * The config for `owner/repo`'s pull requests, CI, issues and ticket search:
 * in client mode the gateway's for a repository its GitHub App installation
 * covers (`remoteGithub.ts`), never falling back to the PAT; any other
 * repository through the gateway's personal access token config (an edge of
 * gateway client 1.7, Task-1566), never this server's token; else (server
 * mode, or an older edge) the Settings PAT when enabled and configured;
 * else null.
 */
export function githubConfigForRepo(
  owner: string,
  repo: string,
): GithubApiConfig | null {
  return (
    githubGatewayConfigFor(owner, repo) ??
    githubGatewayPatConfig() ??
    getGithubConfigIfAvailable()
  );
}

/**
 * Who "you" are on GitHub for `owner/repo` right now: the login proven for
 * the config {@link githubConfigForRepo} would use, or null when no config
 * serves it or nothing has proven its login yet. Evidence about "you" read
 * under another identity (a replaced PAT, a different gateway connection)
 * must not be served against it.
 */
export function currentGithubViewerLogin(
  owner: string,
  repo: string,
): string | null {
  const config = githubConfigForRepo(owner, repo);
  return config ? knownGithubLogin(config) : null;
}

/**
 * The config for a GitHub search scoped to no repository (`involves:@me`):
 * in client mode the gateway's personal access token config (1.7); else the
 * Settings PAT when configured, else the gateway when it covers anything.
 */
export function githubConfigForUnscopedSearch(): GithubApiConfig | null {
  return (
    githubGatewayPatConfig() ??
    getGithubConfigIfAvailable() ??
    githubGatewayConfigIfCovering()
  );
}

const TOOLS_DISABLED =
  "GitHub tools are disabled. Enable them in Settings → GitHub.";
const TOKEN_MISSING =
  "Missing GitHub token. Add a personal access token in Settings → GitHub.";

/** Full GitHub config for tools. Throws a Settings hint when disabled or missing the token. */
export function getGithubToolConfig(): GithubTokenConfig {
  const settings = readPrivate();
  if (!settings.enabled) throw new Error(TOOLS_DISABLED);
  if (!settings.token) throw new Error(TOKEN_MISSING);
  return { token: settings.token, apiBaseUrl: GITHUB_API_BASE };
}

/**
 * The config for a GitHub write tool's requests on `owner/repo`, proposal and
 * executor alike (Task-1450): {@link githubConfigForRepo}'s route, so in
 * client mode the gateway's (the App user token for a covered repository,
 * the gateway's personal access token for any other), and the Settings PAT
 * only in server mode or behind an older edge. Throws the Settings hints of
 * {@link getGithubToolConfig} when the integration is off or no route exists.
 * A gateway config names `tool` on its requests (`githubToolConfig`), so the
 * edge refuses them while the user turned that tool off for Pandeck.
 */
export function githubWriteConfigFor(
  owner: string,
  repo: string,
  tool: string,
): GithubApiConfig {
  if (!readPrivate().enabled) throw new Error(TOOLS_DISABLED);
  const config = githubConfigForRepo(owner, repo);
  if (!config) throw new Error(TOKEN_MISSING);
  return githubToolConfig(config, tool);
}

/**
 * GitHub registry credential for server-side use: container pulls
 * (`containerImages.ts`) and the package proxy (`packageProxy/`). Server-side
 * only: never projected to clients, tools, or agent environments. Returns null
 * when the GitHub integration is off or has no token.
 */
export async function getGithubRegistryCredential(
  signal?: AbortSignal,
): Promise<RegistryCredential | null> {
  const settings = readPrivate();
  if (!settings.enabled || !settings.token) return null;
  const login = await resolveAuthenticatedLogin(
    { token: settings.token, apiBaseUrl: GITHUB_API_BASE },
    signal,
  );
  // The registries authenticate by token; the login only makes it attributable.
  return { username: login ?? "x-access-token", token: settings.token };
}

/**
 * Validate the saved token with a minimal `/user` call. In client mode
 * (Task-1631) the answer also carries `gatewayPat`, the gateway's personal
 * access token checked at GitHub, read even while GitHub is off here; `ok`
 * and `message` stay about this machine's token, which client mode does not
 * require.
 */
export async function testGithubSettings(
  signal?: AbortSignal,
): Promise<GithubConnectionStatus> {
  if (githubGatewayCoverage() === null) return testLocalToken(false, signal);
  const statusPort = remoteGatewayStatusPort();
  const [local, gatewayPat] = await Promise.all([
    testLocalToken(true, signal),
    statusPort ? statusPort.githubPat(true) : GATEWAY_STATUS_UNAVAILABLE,
  ]);
  return { ...local, gatewayPat };
}

async function testLocalToken(
  clientMode: boolean,
  signal?: AbortSignal,
): Promise<GithubConnectionStatus> {
  const settings = readPrivate();
  const checkedAt = Date.now();
  if (!settings.enabled)
    return { ok: true, checkedAt, message: "GitHub tools are disabled." };
  if (!settings.token)
    return clientMode
      ? { ok: true, checkedAt, message: "No token on this machine." }
      : {
          ok: false,
          checkedAt,
          message: "A GitHub personal access token is required.",
        };
  try {
    const res = await githubRequest<{ login?: string }>(
      { token: settings.token, apiBaseUrl: GITHUB_API_BASE },
      "GET",
      "/user",
      { signal: deadlineSignal(15_000, signal) },
    );
    const login = res.data?.login;
    const base = login
      ? `Authenticated as ${login}.`
      : "GitHub token is valid.";
    return {
      ok: true,
      checkedAt,
      message: `${base} ${await containerPullReadiness(res.scopes)} ${await packageProxyReadiness()}`,
      ...(login ? { login } : {}),
      ...(res.scopes ? { scopes: res.scopes } : {}),
    };
  } catch (err) {
    return {
      ok: false,
      checkedAt,
      message: `GitHub token check failed: ${String(err)}`,
    };
  }
}

/**
 * One sentence about server-side GHCR container pulls (`container_image_pull`):
 * whether a container runtime is reachable and whether the token carries the
 * package-read scope. Reported here so the same token check diagnoses both.
 */
async function containerPullReadiness(
  scopes: string[] | null,
): Promise<string> {
  const runtime = await containerRuntimeStatus();
  if (!runtime.available) {
    return `Container image pulls unavailable: ${runtime.reason || "no container runtime on the server"}.`;
  }
  const version = runtime.version ? ` ${runtime.version}` : "";
  if (!scopes)
    return `Container image pulls ready (docker${version}); the token reports no scopes, so ${PACKAGE_READ_SCOPE} could not be verified.`;
  return scopes.includes(PACKAGE_READ_SCOPE)
    ? `Container image pulls ready (docker${version}, token has ${PACKAGE_READ_SCOPE}).`
    : `Container image pulls will fail for private GHCR images: the token is missing the ${PACKAGE_READ_SCOPE} scope.`;
}

/**
 * One sentence about the package proxy (`packageProxy/`). Imported lazily so
 * this settings module stays free of a cycle with the proxy, which reads the
 * credential from here.
 */
async function packageProxyReadiness(): Promise<string> {
  try {
    const { packageProxyStatus } =
      await import("./packageProxy/packageProxy.ts");
    const status = packageProxyStatus();
    if (!status.running)
      return `Package proxy off: ${status.reason ?? "not running"}.`;
    const jvm = status.jvmConfigured
      ? ""
      : ` JVM builds are NOT proxied (${status.reason ?? "no JVM truststore"}).`;
    return `Package proxy on ${status.url} for ${status.hosts?.join(", ")}.${jvm}`;
  } catch (err) {
    return `Package proxy status unavailable: ${String(err)}.`;
  }
}
