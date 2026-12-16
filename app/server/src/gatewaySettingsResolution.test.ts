/**
 * The activation gate, the resolver, the overrides store and the integration
 * file guard of gateway client mode (Task-1652 PR2, AC2, AC3, AC6, AC15).
 */
import assert from "node:assert/strict";
import {
  chmodSync,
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
  sharedSettingsProjection,
  type GatewaySettingsView,
} from "./gatewaySettingsResolution.ts";
import { getSettings } from "./settings.ts";
import { saveSettings, settingsPatchForWrites } from "./settingsService.ts";
import { installGatewaySettings } from "./gatewaySettingsSync.ts";

const OVERRIDES_PATH = join(DATA_DIR, "settings", "box-overrides.json");
const GITHUB_PATH = join(DATA_DIR, "settings", "github.json");
const FORGEJO_PATH = join(DATA_DIR, "settings", "forgejo.json");
const TEMPO_PATH = join(DATA_DIR, "settings", "tempo.json");
const PROFILE = { initialized: true };

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
  for (const path of [
    OVERRIDES_PATH,
    APP_SETTINGS_PATH,
    GITHUB_PATH,
    FORGEJO_PATH,
    TEMPO_PATH,
  ])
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
    generation: 1,
    receivedAt: undefined,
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
          write: async () => ({ applied: true }),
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

describe("F001: an active write never replaces raw shared fields it could not read", () => {
  test("a cached Forgejo writer refuses an unreadable file and leaves it alone", async () => {
    const { getForgejoSettings, updateForgejoSettings } =
      await import("./forgejoSettings.ts");
    mkdirSync(join(DATA_DIR, "settings"), { recursive: true });
    const local = JSON.stringify({
      enabled: true,
      defaultOwner: "local-owner",
      token: "fixture-forgejo-local",
    });
    writeFileSync(FORGEJO_PATH, local);
    getForgejoSettings(); // fills the module's raw cache
    install(
      view({
        "@profile": PROFILE,
        "forgejo.enabled": false,
        "forgejo.defaultOwner": "gateway-owner",
      }),
    );
    chmodSync(FORGEJO_PATH, 0o000);
    try {
      assert.throws(
        () => updateForgejoSettings({ clearToken: true }),
        /Failed to read Forgejo settings/,
      );
    } finally {
      chmodSync(FORGEJO_PATH, 0o600);
    }
    assert.equal(readFileSync(FORGEJO_PATH, "utf8"), local);
  });

  for (const [name, text] of [
    ["invalid JSON", '{"enabled": true, "token": '],
    ["a JSON array", "[]"],
    ["JSON null", "null"],
  ] as const)
    test(`a cached Forgejo writer refuses ${name} on disk and keeps its bytes`, async () => {
      const { getForgejoSettings, updateForgejoSettings } =
        await import("./forgejoSettings.ts");
      mkdirSync(join(DATA_DIR, "settings"), { recursive: true });
      writeFileSync(
        FORGEJO_PATH,
        JSON.stringify({ enabled: true, token: "fixture-forgejo-local" }),
      );
      getForgejoSettings();
      install(view({ "@profile": PROFILE, "forgejo.enabled": false }));
      writeFileSync(FORGEJO_PATH, text);
      assert.throws(
        () => updateForgejoSettings({ clearToken: true }),
        /Failed to read Forgejo settings/,
      );
      assert.equal(readFileSync(FORGEJO_PATH, "utf8"), text);
    });

  test("a box-leaf save refuses an app.json that is not an object and keeps its bytes", async () => {
    mkdirSync(join(DATA_DIR, "settings"), { recursive: true });
    writeFileSync(APP_SETTINGS_PATH, "[]");
    install(view({ "@profile": PROFILE }));
    await assert.rejects(
      saveSettings(
        settingsPatchForWrites([{ path: "browserTools.headed", value: true }]),
      ),
      /Failed to read app settings/,
    );
    assert.equal(readFileSync(APP_SETTINGS_PATH, "utf8"), "[]");
  });
});

describe("F003: a stale combined tempo.json", () => {
  const stale = JSON.stringify({
    tempoToken: "fixture-obsolete",
    enabled: false,
    refreshToken: "fixture-obsolete-refresh",
    authorAccountId: "fixture-obsolete-author",
  });

  test("while active, the gateway's enabled wins and nothing obsolete revives", async () => {
    const { getTempoSettings } = await import("./tempoSettings.ts");
    mkdirSync(join(DATA_DIR, "settings"), { recursive: true });
    writeFileSync(TEMPO_PATH, stale);
    install(view({ "@profile": PROFILE, "tempo.enabled": true }));
    const tempo = getTempoSettings();
    assert.equal(tempo.enabled, true);
    assert.equal(getSettings().tempo.enabled, true);
    assert.equal(tempo.refreshTokenConfigured, false);
    assert.equal(tempo.authorAccountId, "");
    assert.equal(readFileSync(TEMPO_PATH, "utf8"), stale);
  });

  test("inactive, it is still discarded whole", async () => {
    const { getTempoSettings } = await import("./tempoSettings.ts");
    mkdirSync(join(DATA_DIR, "settings"), { recursive: true });
    writeFileSync(
      TEMPO_PATH,
      stale.replace('"enabled":false', '"enabled":true'),
    );
    const tempo = getTempoSettings();
    assert.equal(tempo.enabled, false);
    assert.equal(tempo.refreshTokenConfigured, false);
    assert.equal(tempo.authorAccountId, "");
  });
});

describe("AC15 an unreadable overrides file", () => {
  test("is none, logged once by code without content, routes shared writes to the gateway and is never rewritten", async (context) => {
    writeOverrides({ "permanentAssistant.name": "Box name" });
    chmodSync(OVERRIDES_PATH, 0o000);
    cleanups.push(() => chmodSync(OVERRIDES_PATH, 0o600));
    try {
      readFileSync(OVERRIDES_PATH);
      context.skip(); // The platform (or root) reads mode 000 anyway.
    } catch {
      // Unreadable, as intended.
    }
    const before = statSync(OVERRIDES_PATH);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    cleanups.push(() => warn.mockRestore());
    const writes: { id: string; value: unknown }[][] = [];
    const current = view({
      "@profile": PROFILE,
      "permanentAssistant.name": "Gateway name",
    });
    cleanups.push(
      installGatewaySettings({
        view: () => current,
        subscribe: () => () => {},
        write: async (upserts) => {
          writes.push(upserts);
          return { applied: true };
        },
      }),
    );
    assert.equal(getSettings().permanentAssistant.name, "Gateway name");
    assert.equal(settingSource("permanentAssistant.name")?.source, "gateway");
    await saveSettings(
      settingsPatchForWrites([
        { path: "permanentAssistant.name", value: "Next name" },
      ]),
    );
    assert.deepEqual(writes, [
      [{ id: "permanentAssistant.name", value: "Next name" }],
    ]);
    assert.throws(() =>
      rewriteBoxOverrides(new Map([["permanentAssistant.name", "C"]])),
    );
    const logged = warn.mock.calls
      .map((call) => call.join(" "))
      .filter((line) => line.includes("overrides"));
    assert.deepEqual(logged, [
      "[gateway-settings] the box's setting overrides are unreadable (EACCES); using none",
    ]);
    chmodSync(OVERRIDES_PATH, 0o600);
    const after = statSync(OVERRIDES_PATH);
    assert.equal(after.mtimeMs, before.mtimeMs);
    assert.equal(after.ino, before.ino);
    assert.deepEqual(JSON.parse(readFileSync(OVERRIDES_PATH, "utf8")), {
      v: 1,
      overrides: { "permanentAssistant.name": "Box name" },
    });
  });
});

describe("AC13 local mode (no port)", () => {
  const CACHE_PATH = join(DATA_DIR, "settings", "gateway-settings.json");

  test("both new files, with conflicting values, are never read: getSettings, settings_read and today's save are as without them, and their bytes stay", async () => {
    const privateJson = await import("./privateJsonFile.ts");
    const { settingsTools } = await import("./tools/settings/settingsTools.ts");
    const { readStoredAppSettings } = await import("./appSettingsFile.ts");
    const settingsRead = settingsTools[0]!;
    mkdirSync(join(DATA_DIR, "settings"), { recursive: true });
    writeFileSync(
      APP_SETTINGS_PATH,
      JSON.stringify({ permanentAssistant: { name: "Local name" } }),
    );
    const outputs = async () => {
      const sections = (
        (await settingsRead.execute({}, {} as never)).details as {
          sections: { section: string }[];
        }
      ).sections;
      const read = [];
      for (const { section } of sections)
        read.push(
          (await settingsRead.execute({ section }, {} as never)).details,
        );
      return JSON.stringify({ settings: getSettings(), read });
    };
    const without = await outputs();

    const conflicting = {
      "@profile": PROFILE,
      "permanentAssistant.name": "Gateway name",
      "appearance.turnStatsRow": false,
    };
    writeFileSync(
      CACHE_PATH,
      JSON.stringify({
        v: 1,
        namespace: "a".repeat(32),
        userId: "u1",
        receivedAt: "2026-12-15T00:00:00.000Z",
        entries: Object.entries(conflicting).map(([id, value]) => ({
          id,
          revision: 1,
          value,
        })),
      }),
    );
    cleanups.push(() => rmSync(CACHE_PATH, { force: true }));
    writeOverrides({ "permanentAssistant.name": "Box name" });
    const files = () =>
      [CACHE_PATH, OVERRIDES_PATH].map((path) => ({
        bytes: readFileSync(path, "utf8"),
        mtime: statSync(path).mtimeMs,
      }));
    const before = files();
    const reads = vi.spyOn(privateJson, "readTextIfPresent");
    cleanups.push(() => reads.mockRestore());

    assert.equal(await outputs(), without);
    // Today's save: persisted before its first await, to app.json.
    const saving = saveSettings(
      settingsPatchForWrites([
        { path: "permanentAssistant.name", value: "Saved name" },
      ]),
    );
    assert.equal(
      readStoredAppSettings().permanentAssistant?.name,
      "Saved name",
    );
    await saving;
    assert.deepEqual(
      reads.mock.calls.filter(([path]) =>
        [CACHE_PATH, OVERRIDES_PATH].includes(path),
      ),
      [],
    );
    assert.deepEqual(files(), before);
    // Control: the spy does see an active box read its overrides.
    install(view(conflicting));
    assert.equal(getSettings().permanentAssistant.name, "Box name");
    assert.ok(reads.mock.calls.some(([path]) => path === OVERRIDES_PATH));
  });
});

describe("PR3 AC1/AC2 the settings projection", () => {
  test("local mode (no port) adds nothing", () => {
    assert.deepEqual(sharedSettingsProjection(), {});
  });

  const states: [string, Partial<GatewaySettingsView>, string][] = [
    ["an older edge", { capability: "unsupported" }, "unsupported"],
    [
      "the boot window",
      { capability: "unknown", state: "stale", connectedUserId: undefined },
      "offline",
    ],
    ["a stale copy", { state: "stale" }, "offline"],
    ["another user's copy", { connectedUserId: "u2" }, "offline"],
    ["a copy being caught up", { state: "syncing" }, "live"],
    ["a current copy", {}, "live"],
  ];
  for (const [name, patch, state] of states)
    test(`${name} is ${state}`, () => {
      install(view({ "@profile": PROFILE }, patch));
      assert.equal(sharedSettingsProjection().sharedSettings?.state, state);
    });

  test("receivedAt is carried when the copy has one", () => {
    install(
      view({ "@profile": PROFILE }, { receivedAt: "2026-12-15T00:00:00.000Z" }),
    );
    assert.deepEqual(sharedSettingsProjection().sharedSettings, {
      state: "live",
      receivedAt: "2026-12-15T00:00:00.000Z",
    });
  });

  test("inactive: only the status, no sources or gateway values", () => {
    writeOverrides({ "permanentAssistant.name": "Box name" });
    install(view({}, { receivedAt: "2026-12-15T00:00:00.000Z" }));
    assert.equal(settingsResolutionActive(), false);
    assert.deepEqual(sharedSettingsProjection(), {
      sharedSettings: { state: "live", receivedAt: "2026-12-15T00:00:00.000Z" },
    });
  });

  test("active: every value setting's source; gateway values only under an override with a valid one", () => {
    writeOverrides({
      "permanentAssistant.name": "Box name",
      "profile.displayName": "Box display",
      "models.hidden": ["anthropic:m"],
    });
    install(
      view({
        "@profile": PROFILE,
        "permanentAssistant.name": "Gateway name",
        "permanentAssistant.modelId": "gateway-model",
        "models.hidden": [1],
      }),
    );
    const { sharedSettings, settingSources, gatewayValues } =
      sharedSettingsProjection();
    assert.equal(sharedSettings?.state, "live");
    assert.equal(settingSources?.["permanentAssistant.name"], "box");
    assert.equal(settingSources?.["permanentAssistant.modelId"], "gateway");
    assert.equal(settingSources?.["profile.displayName"], "box");
    assert.equal(settingSources?.["models.hidden"], "box");
    assert.equal(settingSources?.["appearance.separatorAtTurnEnd"], "default");
    assert.equal(settingSources?.["browserTools.headed"], "box");
    assert.equal(settingSources?.["github.token"], undefined);
    assert.equal(settingSources?.["jira.atlassianEmail"], undefined);
    assert.deepEqual(gatewayValues, {
      "permanentAssistant.name": "Gateway name",
    });
    for (const [path, source] of Object.entries(settingSources ?? {}))
      assert.deepEqual(settingSource(path)?.source, source, path);
  });
});
