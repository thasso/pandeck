/**
 * The activation gate, the resolver, the overrides store and the integration
 * file guard of gateway client mode (Task-1652 PR2, AC2, AC3, AC6, AC15).
 */
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, describe, test, vi } from "vitest";
import { APP_SETTINGS_PATH } from "./appSettingsFile.ts";
import { DATA_DIR } from "./config.ts";
import {
  installSettingsResolutionPort,
  rewriteBoxOverrides,
  settingSource,
  settingsResolutionActive,
  type GatewaySettingsView,
} from "./gatewaySettingsResolution.ts";
import { getSettings } from "./settings.ts";
import { saveSettings, settingsPatchForWrites } from "./settingsService.ts";
import { installGatewaySettings } from "./gatewaySettingsSync.ts";

const OVERRIDES_PATH = join(DATA_DIR, "settings", "box-overrides.json");
const GITHUB_PATH = join(DATA_DIR, "settings", "github.json");
const PROFILE = { initialized: true };

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
  for (const path of [OVERRIDES_PATH, APP_SETTINGS_PATH, GITHUB_PATH])
    rmSync(path, { force: true });
});

function view(
  values: Record<string, unknown>,
  patch: Partial<GatewaySettingsView> = {},
): GatewaySettingsView {
  let revision = 0;
  return {
    capability: "supported",
    state: "current",
    namespace: "ns",
    userId: "u1",
    connectedUserId: "u1",
    entries: new Map(
      Object.entries(values).map(([id, value]) => [
        id,
        { revision: ++revision, value },
      ]),
    ),
    ...patch,
  };
}

/** Installs a fixed view through the sync layer (caches, baseline). */
function install(current: GatewaySettingsView): void {
  cleanups.push(
    installGatewaySettings({
      view: () => current,
      subscribe: () => () => {},
      write: () => Promise.reject(new Error("unexpected write")),
    }),
  );
}

function writeOverrides(overrides: Record<string, unknown>): void {
  mkdirSync(join(DATA_DIR, "settings"), { recursive: true });
  writeFileSync(OVERRIDES_PATH, JSON.stringify({ v: 1, overrides }));
}

describe("AC2 activation gate", () => {
  test("inactive without a port", () => {
    assert.equal(settingsResolutionActive(), false);
  });

  const cases: [string, GatewaySettingsView, boolean][] = [
    [
      "unsupported",
      view({ "@profile": PROFILE }, { capability: "unsupported" }),
      false,
    ],
    ["no @profile", view({}), false],
    [
      "@profile not exactly initialized",
      view({ "@profile": { initialized: true, x: 1 } }),
      false,
    ],
    [
      "a copy of another user after a publication",
      view({ "@profile": PROFILE }, { userId: "u2" }),
      false,
    ],
    [
      "unknown with the cached @profile (boot window)",
      view(
        { "@profile": PROFILE },
        { capability: "unknown", state: "stale", connectedUserId: undefined },
      ),
      true,
    ],
    ["supported with @profile", view({ "@profile": PROFILE }), true],
  ];
  for (const [name, current, active] of cases)
    test(`${active ? "active" : "inactive"}: ${name}`, () => {
      const uninstall = installSettingsResolutionPort(
        {
          view: () => current,
          subscribe: () => () => {},
          write: async () => {},
        },
        () => {},
      );
      try {
        assert.equal(settingsResolutionActive(), active);
      } finally {
        uninstall();
      }
      assert.equal(settingsResolutionActive(), false);
    });
});

describe("AC3 resolver", () => {
  test("override beats gateway, gateway beats default, app.json shared leaves fall away", () => {
    mkdirSync(join(DATA_DIR, "settings"), { recursive: true });
    writeFileSync(
      APP_SETTINGS_PATH,
      JSON.stringify({
        appearance: { turnStatsRow: false, separatorAtTurnEnd: true },
        browserTools: { headed: true },
      }),
    );
    writeOverrides({ "permanentAssistant.name": "Box name" });
    install(
      view({
        "@profile": PROFILE,
        "permanentAssistant.name": "Gateway name",
        "permanentAssistant.modelId": "gateway-model",
      }),
    );
    const settings = getSettings();
    assert.equal(settings.permanentAssistant.name, "Box name");
    assert.equal(settings.permanentAssistant.modelId, "gateway-model");
    // Present only in app.json: the code default, not the local value (B7).
    const defaults = (() => {
      cleanups.pop()?.();
      rmSync(APP_SETTINGS_PATH);
      return getSettings();
    })();
    assert.equal(
      settings.appearance.turnStatsRow,
      defaults.appearance.turnStatsRow,
    );
    assert.equal(
      settings.appearance.separatorAtTurnEnd,
      defaults.appearance.separatorAtTurnEnd,
    );
    // A box leaf still comes from app.json.
    assert.equal(settings.browserTools.headed, true);
  });

  test("a json gateway value replaces whole; an invalid one is the default, logged once without its value", () => {
    mkdirSync(join(DATA_DIR, "settings"), { recursive: true });
    writeFileSync(
      APP_SETTINGS_PATH,
      JSON.stringify({ models: { hidden: ["claude:local"] } }),
    );
    install(view({ "@profile": PROFILE, "models.hidden": ["pi:gateway"] }));
    assert.deepEqual(getSettings().models.hidden, ["pi:gateway"]);
    cleanups.pop()?.();

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    cleanups.push(() => warn.mockRestore());
    install(view({ "@profile": PROFILE, "models.hidden": [1, "secret-ish"] }));
    getSettings();
    getSettings();
    const hidden = getSettings().models.hidden;
    assert.notDeepEqual(hidden, [1, "secret-ish"]);
    const lines = warn.mock.calls
      .map((call) => call.join(" "))
      .filter((line) => line.includes("models.hidden"));
    assert.equal(lines.length, 1, lines.join("\n"));
    assert.ok(!lines[0]!.includes("secret-ish"));
  });

  test("an empty pin is no pin; an override empty pin beats a gateway pin", () => {
    install(
      view({
        "@profile": PROFILE,
        "permanentAssistant.credentialProfileId": "",
      }),
    );
    assert.equal(
      getSettings().permanentAssistant.credentialProfileId,
      undefined,
    );
    cleanups.pop()?.();
    writeOverrides({ "permanentAssistant.credentialProfileId": "" });
    install(
      view({
        "@profile": PROFILE,
        "permanentAssistant.credentialProfileId": "cp_gateway",
      }),
    );
    assert.equal(
      getSettings().permanentAssistant.credentialProfileId,
      undefined,
    );
  });

  test("settingSource names default, gateway and box, with the gateway value under an override", () => {
    writeOverrides({ "permanentAssistant.name": "Box name" });
    install(
      view({
        "@profile": PROFILE,
        "permanentAssistant.name": "Gateway name",
        "permanentAssistant.modelId": "gateway-model",
      }),
    );
    assert.deepEqual(settingSource("permanentAssistant.name"), {
      source: "box",
      gatewayValue: "Gateway name",
    });
    assert.deepEqual(settingSource("permanentAssistant.modelId"), {
      source: "gateway",
    });
    assert.deepEqual(settingSource("appearance.separatorAtTurnEnd"), {
      source: "default",
    });
    assert.deepEqual(settingSource("browserTools.headed"), { source: "box" });
    assert.equal(settingSource("github.token"), undefined);
    assert.equal(settingSource("jira.atlassianEmail"), undefined);
  });
});

describe("AC15 overrides store", () => {
  test("missing means none; a malformed file is none, logged once and untouched", () => {
    install(view({ "@profile": PROFILE, "permanentAssistant.name": "G" }));
    assert.equal(getSettings().permanentAssistant.name, "G");
    mkdirSync(join(DATA_DIR, "settings"), { recursive: true });
    const malformed =
      '{"v":1,"overrides":{"permanentAssistant.name":"B"},"x":1}';
    writeFileSync(OVERRIDES_PATH, malformed);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    cleanups.push(() => warn.mockRestore());
    assert.equal(getSettings().permanentAssistant.name, "G");
    getSettings();
    assert.throws(() =>
      rewriteBoxOverrides(new Map([["permanentAssistant.name", "C"]])),
    );
    const logged = warn.mock.calls
      .map((call) => call.join(" "))
      .filter((line) => line.includes("overrides"));
    assert.equal(logged.length, 1, logged.join("\n"));
    assert.ok(!logged[0]!.includes('"B"'));
    assert.equal(readFileSync(OVERRIDES_PATH, "utf8"), malformed);
  });

  test("a rewrite changes existing entries only and leaves the file 0600", () => {
    writeOverrides({ "permanentAssistant.name": "B" });
    install(view({ "@profile": PROFILE }));
    assert.throws(
      () =>
        rewriteBoxOverrides(
          new Map<string, unknown>([["appearance.separatorAtTurnEnd", true]]),
        ),
      /Only an existing override/,
    );
    rewriteBoxOverrides(new Map([["permanentAssistant.name", "C"]]));
    assert.deepEqual(JSON.parse(readFileSync(OVERRIDES_PATH, "utf8")), {
      v: 1,
      overrides: { "permanentAssistant.name": "C" },
    });
    assert.equal(statSync(OVERRIDES_PATH).mode & 0o777, 0o600);
    assert.equal(getSettings().permanentAssistant.name, "C");
  });
});

describe("AC6 integration files", () => {
  test("a sparse github.json keeps its shared fields absent through a writer", async () => {
    mkdirSync(join(DATA_DIR, "settings"), { recursive: true });
    writeFileSync(
      GITHUB_PATH,
      JSON.stringify({ token: "fixture-github-local" }),
    );
    install(
      view({
        "@profile": PROFILE,
        "github.enabled": true,
        "github.defaultOwner": "gateway-org",
      }),
    );
    assert.equal(getSettings().github.enabled, true);
    assert.equal(getSettings().github.defaultOwner, "gateway-org");
    await saveSettings(
      settingsPatchForWrites([
        { path: "github.token", value: "fixture-github-next" },
      ]),
    );
    const disk = JSON.parse(readFileSync(GITHUB_PATH, "utf8"));
    assert.equal("enabled" in disk, false);
    assert.equal("defaultOwner" in disk, false);
    assert.equal(getSettings().github.enabled, true);
    assert.ok(existsSync(GITHUB_PATH));
  });
});
