/**
 * The integration modules in gateway client mode (Task-1652 PR2, AC4, AC6):
 * behaviour reads the resolved shared fields (`enabled`, `defaultOwner`,
 * `packageProxyEnabled`), and every private-file write while active keeps each
 * shared field's raw value or absence. Each test runs on fresh modules, so
 * module caches (Forgejo's) start from the files it writes.
 */
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, test, vi } from "vitest";
import { DATA_DIR } from "./config.ts";
import type { GatewaySettingsView } from "./gatewaySettingsResolution.ts";

const SETTINGS = join(DATA_DIR, "settings");
const file = (name: string) => join(SETTINGS, `${name}.json`);
const FILES = ["google", "github", "forgejo", "brave", "context7", "slack"];
const PROFILE = { initialized: true };

const cleanups: Array<() => void> = [];
beforeEach(() => {
  vi.resetModules();
  mkdirSync(SETTINGS, { recursive: true });
});
afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
  for (const name of FILES) rmSync(file(name), { force: true });
});

const put = (name: string, value: object): void =>
  writeFileSync(file(name), JSON.stringify(value));
const disk = (name: string): Record<string, unknown> =>
  JSON.parse(readFileSync(file(name), "utf8"));

/** Fresh modules for one test. */
async function load() {
  const { installGatewaySettings } = await import("./gatewaySettingsSync.ts");
  const { getSettings } = await import("./settings.ts");
  const { saveSettings, settingsPatchForWrites } =
    await import("./settingsService.ts");
  const { currentIntegrationToolGates } = await import("./tools/toolPolicy.ts");
  /** Installs a fixed gateway profile; answers the uninstall. */
  const install = (values: Record<string, unknown>): (() => void) => {
    let revision = 0;
    const view: GatewaySettingsView = {
      capability: "supported",
      state: "current",
      namespace: "ns",
      userId: "u1",
      connectedUserId: "u1",
      generation: 1,
      receivedAt: undefined,
      entries: new Map(
        Object.entries({ "@profile": PROFILE, ...values }).map(
          ([id, value]) => [id, { revision: ++revision, value }],
        ),
      ),
    };
    const uninstall = installGatewaySettings({
      view: () => view,
      subscribe: () => () => {},
      write: () => Promise.reject(new Error("unexpected gateway write")),
    });
    cleanups.push(uninstall);
    return uninstall;
  };
  const write = (path: string, value: unknown) =>
    saveSettings(settingsPatchForWrites([{ path, value }]));
  return { install, getSettings, currentIntegrationToolGates, write };
}

// AC4: behaviour reads the resolved shared fields.

test("AC4: google.enabled at the gateway reaches the projection, the tool gate and the operation guard; uninstall restores the file's", async () => {
  put("google", { enabled: false });
  const bytes = readFileSync(file("google"));
  const { install, getSettings, currentIntegrationToolGates } = await load();
  const { getGoogleToolConfig } = await import("./googleSettings.ts");
  const disabled = /Google Workspace tools are disabled/;
  assert.equal(getSettings().google.enabled, false);
  assert.equal(currentIntegrationToolGates().google, false);
  assert.throws(() => getGoogleToolConfig(), disabled);

  const uninstall = install({ "google.enabled": true });
  assert.equal(getSettings().google.enabled, true);
  assert.equal(currentIntegrationToolGates().google, true);
  // Past the enabled guard: it now stops at the missing OAuth client.
  assert.throws(
    () => getGoogleToolConfig(),
    (err: Error) => !disabled.test(err.message),
  );

  uninstall();
  assert.equal(getSettings().google.enabled, false);
  assert.equal(currentIntegrationToolGates().google, false);
  assert.throws(() => getGoogleToolConfig(), disabled);
  assert.deepEqual(readFileSync(file("google")), bytes);
});

test("AC4: GitHub's enabled, defaultOwner and packageProxyEnabled at the gateway reach the projection, the getters, the tool gate and the operation guard", async () => {
  put("github", {
    enabled: false,
    token: "fake-gh",
    defaultOwner: "local-org",
    packageProxyEnabled: false,
  });
  const bytes = readFileSync(file("github"));
  const { install, getSettings, currentIntegrationToolGates } = await load();
  const github = await import("./githubSettings.ts");
  assert.throws(() => github.getGithubToolConfig(), /disabled/i);

  const uninstall = install({
    "github.enabled": true,
    "github.defaultOwner": "gateway-org",
    "github.packageProxyEnabled": true,
  });
  const projected = getSettings().github;
  assert.equal(projected.enabled, true);
  assert.equal(projected.defaultOwner, "gateway-org");
  assert.equal(projected.packageProxyEnabled, true);
  assert.equal(github.getGithubSettings().packageProxyEnabled, true);
  assert.equal(github.getGithubDefaultOwner(), "gateway-org");
  assert.equal(currentIntegrationToolGates().github, true);
  assert.equal(github.getGithubToolConfig().token, "fake-gh");

  uninstall();
  assert.equal(github.getGithubDefaultOwner(), "local-org");
  assert.equal(github.getGithubSettings().packageProxyEnabled, false);
  assert.equal(currentIntegrationToolGates().github, false);
  assert.deepEqual(readFileSync(file("github")), bytes);
});

test("AC4: Forgejo's enabled and defaultOwner at the gateway resolve over the module's cached object", async () => {
  put("forgejo", {
    enabled: false,
    baseUrl: "https://forgejo.example",
    defaultOwner: "local-owner",
  });
  const { install, getSettings, currentIntegrationToolGates } = await load();
  const forgejo = await import("./forgejoSettings.ts");
  // Fills the module's cache with the file's values.
  assert.equal(forgejo.getForgejoDefaultOwner(), "local-owner");
  assert.equal(forgejo.isForgejoConfigured(), false);

  const uninstall = install({
    "forgejo.enabled": true,
    "forgejo.defaultOwner": "gateway-owner",
  });
  assert.equal(forgejo.getForgejoDefaultOwner(), "gateway-owner");
  assert.equal(forgejo.isForgejoConfigured(), true);
  assert.equal(getSettings().forgejo.enabled, true);
  assert.equal(getSettings().forgejo.defaultOwner, "gateway-owner");
  assert.equal(currentIntegrationToolGates().forgejo, true);
  assert.equal(
    forgejo.getForgejoToolConfig().baseUrl,
    "https://forgejo.example",
  );

  uninstall();
  assert.equal(forgejo.getForgejoDefaultOwner(), "local-owner");
  assert.equal(forgejo.isForgejoConfigured(), false);
  assert.equal(currentIntegrationToolGates().forgejo, false);
});

// AC6: writes keep each shared field's raw value or absence.

for (const section of ["brave", "context7"] as const)
  test(`AC6: a ${section} key clear keeps a sparse file without enabled while active; inactive it materializes enabled as today`, async () => {
    for (const active of [true, false]) {
      vi.resetModules();
      put(section, { apiKey: "fake-key" });
      const { install, getSettings, write } = await load();
      const uninstall = active
        ? install({ [`${section}.enabled`]: true })
        : () => {};
      await write(`${section}.apiKey`, null);
      assert.deepEqual(
        disk(section),
        active ? {} : { enabled: false },
        active ? "active" : "inactive",
      );
      assert.equal(getSettings()[section].enabled, active);
      assert.equal(getSettings()[section].apiKeyConfigured, false);
      uninstall();
    }
  });

test("AC6: an active Forgejo write leaves a sparse file sparse, keeps the module's cache normalized, and after uninstall reads exactly as local mode", async () => {
  const sparse = { baseUrl: "https://forgejo.example" };
  put("forgejo", sparse);
  const { install, write } = await load();
  const forgejo = await import("./forgejoSettings.ts");
  const uninstall = install({
    "forgejo.enabled": true,
    "forgejo.defaultOwner": "gateway-owner",
  });
  await write("forgejo.token", "fake-fj");
  const written = disk("forgejo");
  assert.equal("enabled" in written, false);
  assert.equal("defaultOwner" in written, false);
  assert.equal(written.token, "fake-fj");
  const active = forgejo.getForgejoSettings();
  assert.equal(active.enabled, true);
  assert.equal(active.defaultOwner, "gateway-owner");
  assert.equal(active.tokenConfigured, true);

  uninstall();
  const afterUninstall = forgejo.getForgejoSettings();
  assert.equal(afterUninstall.enabled, false);
  assert.equal(afterUninstall.defaultOwner, "");
  // A local-mode run with the same file, on fresh modules.
  vi.resetModules();
  const local = await import("./forgejoSettings.ts");
  assert.deepEqual(afterUninstall, local.getForgejoSettings());
});

test("AC6: an active Forgejo write keeps a raw enabled: true over the gateway's false", async () => {
  put("forgejo", { enabled: true, baseUrl: "https://forgejo.example" });
  const { install, write, getSettings } = await load();
  install({ "forgejo.enabled": false });
  await write("forgejo.token", "fake-fj");
  assert.equal(disk("forgejo").enabled, true);
  assert.equal("defaultOwner" in disk("forgejo"), false);
  assert.equal(getSettings().forgejo.enabled, false);
});

test("AC6: an inactive Forgejo write materializes the shared fields as today", async () => {
  put("forgejo", { baseUrl: "https://forgejo.example" });
  const { write } = await load();
  await write("forgejo.token", "fake-fj");
  assert.equal(disk("forgejo").enabled, false);
  assert.equal(disk("forgejo").defaultOwner, "");
});

for (const [name, raw] of [
  ["a sparse slack.json", {}],
  ["a slack.json with enabled: false", { enabled: false }],
] as const)
  test(`AC6: a Slack self-write of enabled keeps ${name} as it was while active; inactive it writes enabled as today`, async () => {
    for (const active of [true, false]) {
      vi.resetModules();
      put("slack", { ...raw, botToken: "fake-bot" });
      await load().then(({ install }) =>
        active ? install({ "slack.enabled": false }) : undefined,
      );
      const slack = await import("./slackSettings.ts");
      // The module's own write, as its OAuth callback makes on connect.
      slack.updateSlackSettings({ enabled: true, clearBotToken: true });
      const written = disk("slack");
      assert.equal(written.botToken, "");
      if (active) {
        assert.deepEqual("enabled" in written, "enabled" in raw);
        if ("enabled" in raw) assert.equal(written.enabled, false);
        assert.equal(slack.getSlackRuntimeSettings().enabled, false);
      } else {
        assert.equal(written.enabled, true);
        assert.equal(slack.getSlackRuntimeSettings().enabled, true);
      }
      cleanups.pop()?.();
      assert.ok(existsSync(file("slack")));
    }
  });
