/**
 * The gateway profile's seed from this box's raw files (Task-1652 PR3 AC5):
 * strict source readiness, the skip rules, faithfulness against local mode,
 * and the follow-up delta (AC6).
 */
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { valueAtPath } from "@assistant/shared/settingsRegistry";
import { afterEach, describe, test, vi } from "vitest";
import { APP_SETTINGS_PATH } from "./appSettingsFile.ts";
import { DATA_DIR } from "./config.ts";
import {
  INTEGRATION_SECTIONS,
  SHARED_APP_PATHS,
  SHARED_INTEGRATION_FIELDS,
  integrationSettingsFiles,
  overlayIntegrationFields,
  settingsResolutionActive,
  type GatewaySettingsView,
} from "./gatewaySettingsResolution.ts";
import {
  localSharedSeed,
  seedChanges,
  type LocalSharedSeed,
} from "./gatewaySettingsSeed.ts";
import { installGatewaySettings } from "./gatewaySettingsSync.ts";
import { getSettings } from "./settings.ts";

const SETTINGS = join(DATA_DIR, "settings");
const OVERRIDES_PATH = join(SETTINGS, "box-overrides.json");
const file = (section: string) => join(SETTINGS, `${section}.json`);
const PROFILE = { initialized: true };

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
  vi.restoreAllMocks();
  for (const path of [
    APP_SETTINGS_PATH,
    OVERRIDES_PATH,
    ...INTEGRATION_SECTIONS.map(file),
  ])
    rmSync(path, { force: true });
});

function putText(path: string, text: string): void {
  mkdirSync(SETTINGS, { recursive: true });
  writeFileSync(path, text);
}
const putApp = (value: unknown) =>
  putText(APP_SETTINGS_PATH, JSON.stringify(value));

function ok(seed: LocalSharedSeed) {
  assert.equal(seed.kind, "ok", JSON.stringify(seed));
  return seed as Extract<LocalSharedSeed, { kind: "ok" }>;
}
const ids = (seed: LocalSharedSeed) => ok(seed).upserts.map((u) => u.id);
const upserted = (seed: LocalSharedSeed) =>
  Object.fromEntries(ok(seed).upserts.map((u) => [u.id, u.value]));

function install(values: Record<string, unknown>): void {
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
      Object.entries({ "@profile": PROFILE, ...values }).map(([id, value]) => [
        id,
        { revision: ++revision, value },
      ]),
    ),
  };
  cleanups.push(
    installGatewaySettings({
      view: () => view,
      subscribe: () => () => {},
      write: () => Promise.reject(new Error("unexpected write")),
    }),
  );
}

/** Every shared leaf as this box resolves it now. */
function resolvedShared(): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const settings = getSettings();
  for (const path of SHARED_APP_PATHS) out[path] = valueAtPath(settings, path);
  for (const section of INTEGRATION_SECTIONS) {
    const hooks = integrationSettingsFiles().get(section)!;
    const parsed = hooks.readParsed();
    const shared = hooks.sharedOf(
      settingsResolutionActive()
        ? overlayIntegrationFields(section, parsed)
        : parsed,
    );
    for (const field of SHARED_INTEGRATION_FIELDS[section])
      out[`${section}.${field}`] = shared[field];
  }
  return out;
}

describe("AC5 source readiness", () => {
  test("a fresh box (no files) and an empty app.json seed nothing", () => {
    assert.deepEqual(ids(localSharedSeed()), []);
    putApp({});
    assert.deepEqual(ids(localSharedSeed()), []);
  });

  for (const [name, text] of [
    ["null", "null"],
    ["an array", "[]"],
    ["a number", "42"],
  ] as const)
    test(`app.json holding ${name} is unreadable`, () => {
      putText(APP_SETTINGS_PATH, text);
      assert.deepEqual(localSharedSeed(), {
        kind: "unreadable",
        reason: "app.json is not a JSON object",
      });
    });

  test("malformed app.json is unreadable, and the reason holds no content", () => {
    putText(APP_SETTINGS_PATH, '{"profile": {"displayName": "Secret Ann"');
    const seed = localSharedSeed();
    assert.deepEqual(seed, {
      kind: "unreadable",
      reason: "app.json is unreadable or malformed",
    });
  });

  test("a missing integration file is its defaults; a malformed one is unreadable", () => {
    putApp({});
    assert.equal(localSharedSeed().kind, "ok");
    putText(file("github"), "{not json");
    assert.deepEqual(localSharedSeed(), {
      kind: "unreadable",
      reason: "github.json is unreadable or malformed",
    });
  });

  for (const text of ["null", '"x"'])
    test(`jira.json holding ${text} is unreadable`, () => {
      putText(file("jira"), text);
      assert.deepEqual(localSharedSeed(), {
        kind: "unreadable",
        reason: "jira.json is not a JSON object",
      });
    });

  test("an integration that registered no file is unreadable", () => {
    const files = integrationSettingsFiles() as Map<string, unknown>;
    const hooks = files.get("slack");
    files.delete("slack");
    cleanups.push(() => files.set("slack", hooks));
    assert.deepEqual(localSharedSeed(), {
      kind: "unreadable",
      reason: "slack settings are not registered",
    });
  });
});

describe("AC5 what is seeded", () => {
  test("non-default leaves are seeded; default-equal, wrong-kind and invalid ones are not, an invalid one logged once without its value", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const defaults = getSettings();
    putApp({
      profile: { displayName: "Ann" },
      appearance: {
        turnStatsRow: defaults.appearance.turnStatsRow,
        separatorAtTurnEnd: "yes",
      },
      models: { hidden: [1], order: ["anthropic:m"] },
    });
    putText(
      file("github"),
      JSON.stringify({ enabled: true, defaultOwner: "acme" }),
    );
    assert.deepEqual(upserted(localSharedSeed()), {
      "profile.displayName": "Ann",
      "models.order": ["anthropic:m"],
      "github.enabled": true,
      "github.defaultOwner": "acme",
    });
    localSharedSeed();
    const lines = warn.mock.calls.map((call) => String(call[0]));
    assert.deepEqual(
      lines.filter((line) => line.includes("models.hidden")),
      [
        "[gateway-settings] not seeding an invalid local value for models.hidden",
      ],
    );
    assert.ok(!lines.some((line) => line.includes("[1]")));
  });

  test("the model windows seed like any shared json leaf: a valid map is seeded, an empty or invalid one is not, and the log holds no value", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    putApp({ models: { compactionWindows: { "anthropic:m": 150_000 } } });
    assert.deepEqual(upserted(localSharedSeed()), {
      "models.compactionWindows": { "anthropic:m": 150_000 },
    });
    putApp({ models: { order: ["anthropic:m"], compactionWindows: {} } });
    assert.deepEqual(upserted(localSharedSeed()), {
      "models.order": ["anthropic:m"],
    });
    putApp({ models: { compactionWindows: { "anthropic:m": -7 } } });
    assert.deepEqual(upserted(localSharedSeed()), {});
    const lines = warn.mock.calls.map((call) => String(call[0]));
    assert.deepEqual(
      lines.filter((line) => line.includes("models.compactionWindows")),
      [
        "[gateway-settings] not seeding an invalid local value for models.compactionWindows",
      ],
    );
    assert.ok(!lines.some((line) => line.includes("-7")));
  });

  test("a pinned slot is seeded as stored, with no account mirror to check it", () => {
    putApp({
      sessionNaming: {
        provider: "anthropic",
        modelId: "m",
        credentialProfileId: "cp_pinned",
      },
    });
    assert.deepEqual(upserted(localSharedSeed()), {
      "sessionNaming.provider": "anthropic",
      "sessionNaming.modelId": "m",
      "sessionNaming.credentialProfileId": "cp_pinned",
    });
  });

  test("an active box seeds its raw local values, never the gateway's or its overrides", () => {
    putApp({ profile: { displayName: "Local" } });
    putText(file("github"), JSON.stringify({ defaultOwner: "local-owner" }));
    const before = localSharedSeed();
    putText(
      OVERRIDES_PATH,
      JSON.stringify({
        v: 1,
        overrides: { "profile.timeZone": "Europe/Berlin" },
      }),
    );
    install({
      "profile.displayName": "Gateway",
      "github.defaultOwner": "gw-owner",
      "models.order": ["openai:x"],
    });
    assert.equal(getSettings().profile.displayName, "Gateway");
    assert.deepEqual(localSharedSeed(), before);
    assert.deepEqual(upserted(before), {
      "profile.displayName": "Local",
      "github.defaultOwner": "local-owner",
    });
  });

  test("faithful: a profile holding exactly the seed resolves every shared leaf as local mode does", () => {
    putApp({
      profile: { displayName: "Ann", timeZone: "Europe/Berlin" },
      appearance: { turnStatsRow: false, separatorAtTurnEnd: true },
      sessionNaming: { provider: "anthropic", credentialProfileId: "cp_x" },
      models: { order: ["anthropic:m"] },
      permanentAssistant: { name: "Pat" },
    });
    putText(file("forgejo"), JSON.stringify({ enabled: true }));
    putText(file("tempo"), JSON.stringify({ enabled: false }));
    const local = resolvedShared();
    assert.equal(local["forgejo.enabled"], true);
    // Only the non-default leaves (AC5): the model default a provider-only
    // `sessionNaming` resolves to is not uploaded, and needs not be.
    const seed = upserted(localSharedSeed());
    assert.deepEqual(seed, {
      "profile.displayName": "Ann",
      "profile.timeZone": "Europe/Berlin",
      "appearance.turnStatsRow": false,
      "sessionNaming.provider": "anthropic",
      "sessionNaming.credentialProfileId": "cp_x",
      "models.order": ["anthropic:m"],
      "permanentAssistant.name": "Pat",
      "forgejo.enabled": true,
    });
    install(seed);
    assert.equal(settingsResolutionActive(), true);
    assert.deepEqual(resolvedShared(), local);
  });
});

describe("AC6 the follow-up delta", () => {
  test("sends each valid leaf that changed: a reset one as its default, an absent optional one as empty", () => {
    putApp({
      profile: { displayName: "Ann" },
      sessionNaming: { provider: "anthropic", credentialProfileId: "cp_x" },
    });
    const before = ok(localSharedSeed());
    const defaults = (() => {
      rmSync(APP_SETTINGS_PATH);
      return getSettings();
    })();
    putApp({
      sessionNaming: { provider: "anthropic" },
      models: { hidden: [1], order: ["anthropic:m"] },
    });
    const after = ok(localSharedSeed());
    assert.deepEqual(
      Object.fromEntries(
        seedChanges(before, after).map((c) => [c.id, c.value]),
      ),
      {
        "profile.displayName": defaults.profile.displayName,
        "sessionNaming.credentialProfileId": "",
        "models.order": ["anthropic:m"],
      },
    );
    assert.deepEqual(seedChanges(after, after), []);
  });

  test("model windows removed locally are sent as the empty default", () => {
    putApp({ models: { compactionWindows: { "anthropic:m": 150_000 } } });
    const before = ok(localSharedSeed());
    putApp({ models: { compactionWindows: {} } });
    const after = ok(localSharedSeed());
    assert.deepEqual(seedChanges(before, after), [
      { id: "models.compactionWindows", value: {} },
    ]);
  });
});
