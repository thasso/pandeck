/**
 * Gateway client mode effects and write routing (Task-1652 PR2, AC5, AC7,
 * AC10, R4) against a fake settings port. The mirror applies a push before it
 * notifies, and so does this port.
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
import {
  afterEach,
  beforeEach,
  describe,
  test,
  vi,
  type MockInstance,
} from "vitest";
import {
  CLAUDE_SDK_PROVIDER,
  peerRuntimeUnavailableReason,
  type AccountModelOption,
} from "@assistant/shared";
import {
  settingDescriptor,
  settingOverrideUnit,
  valueAtPath,
} from "@assistant/shared/settingsRegistry";
import { APP_SETTINGS_PATH } from "./appSettingsFile.ts";
import { DATA_DIR } from "./config.ts";
import {
  GatewaySettingsWriteError,
  OVERRIDE_INACTIVE_TEXT,
  REPLACE_OFFLINE_TEXT,
  REPLACE_REFUSED_TEXT,
  REPLACE_UNREADABLE_TEXT,
  SHARED_SETTING_OFFLINE_TEXT,
  settingSource,
  validSharedValue,
  type GatewaySettingsPort,
  type GatewaySettingsView,
} from "./gatewaySettingsResolution.ts";
import {
  clearSettingOverrides,
  installGatewaySettings,
  replaceGatewaySettings,
  setSettingOverrides,
} from "./gatewaySettingsSync.ts";
import { subscribeIntegrationToolChanges } from "./integrationToolChanges.ts";
import type * as PermanentAssistant from "./permanentAssistant.ts";
import { getSettings } from "./settings.ts";
import {
  announceSettingsWritten,
  onSettingsChanged,
  saveSettings,
  saveSettingsUpdate,
  settingsPatchForWrites,
  type SettingsChange,
} from "./settingsService.ts";

type Upsert = { id: string; value: unknown };

const PROFILE = { revision: 1, value: { initialized: true } };
const OVERRIDES_PATH = join(DATA_DIR, "settings", "box-overrides.json");
const GOOGLE_PATH = join(DATA_DIR, "settings", "google.json");
const BRAVE_PATH = join(DATA_DIR, "settings", "brave.json");
const GITHUB_PATH = join(DATA_DIR, "settings", "github.json");

/** A fake mirror port: `push` applies entries, then notifies. */
function fakePort(initial: Record<string, unknown> = {}, profile = true) {
  let revision = 10;
  const entries = new Map<string, { revision: number; value: unknown }>(
    Object.entries(initial).map(([id, value]) => [
      id,
      { revision: ++revision, value },
    ]),
  );
  if (profile) entries.set("@profile", PROFILE);
  let view: GatewaySettingsView = {
    capability: "supported",
    state: "current",
    namespace: "ns",
    userId: "u1",
    connectedUserId: "u1",
    generation: 1,
    receivedAt: undefined,
    entries,
  };
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };
  const writes: Upsert[][] = [];
  const control = {
    /** `during`: the echo lands before the write resolves; `late`: never. */
    echo: "during" as "during" | "late",
    refuse: undefined as string | undefined,
    writes,
    modeWrites: [] as { mode: string; upserts: Upsert[] }[],
    /** How a mode write ends: the store's semantics, or a typed failure. */
    modes: "refused" as "refused" | "offline" | "accept",
    push(values: Record<string, unknown>) {
      const next = new Map(view.entries);
      for (const [id, value] of Object.entries(values))
        next.set(id, { revision: ++revision, value });
      view = { ...view, entries: next };
      notify();
    },
    set(patch: Partial<GatewaySettingsView>) {
      view = { ...view, ...patch };
      notify();
    },
    port: {
      view: () => view,
      subscribe(listener: () => void) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      async write(
        upserts: Upsert[],
        options?: { mode?: "initialize" | "replace" },
      ): Promise<{ applied: boolean }> {
        // Mode writes lose to another box unless a test takes them.
        if (options?.mode) {
          control.modeWrites.push({ mode: options.mode, upserts });
          if (control.modes !== "accept")
            throw new GatewaySettingsWriteError(control.modes);
          const next = new Map(
            options.mode === "replace"
              ? [...view.entries].filter(([id]) => id === "@profile")
              : view.entries,
          );
          next.set("@profile", PROFILE);
          for (const { id, value } of upserts)
            next.set(id, { revision: ++revision, value });
          view = { ...view, entries: next };
          notify();
          return { applied: true };
        }
        writes.push(upserts);
        if (control.refuse) throw new Error(control.refuse);
        if (control.echo === "during")
          control.push(Object.fromEntries(upserts.map((u) => [u.id, u.value])));
        return { applied: control.echo === "during" };
      },
    } satisfies GatewaySettingsPort,
  };
  return control;
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

const cleanups: Array<() => void> = [];
let rotations: MockInstance<
  typeof PermanentAssistant.rotatePermanentAssistantSession
>;
let heard: SettingsChange[];

beforeEach(async () => {
  const pa = await import("./permanentAssistant.ts");
  const spy = vi
    .spyOn(pa, "rotatePermanentAssistantSession")
    .mockResolvedValue();
  rotations = spy;
  cleanups.push(() => spy.mockRestore());
  heard = [];
  cleanups.push(onSettingsChanged((change) => heard.push(change)));
});

afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
  rmSync(OVERRIDES_PATH, { force: true });
  rmSync(APP_SETTINGS_PATH, { force: true });
  rmSync(GOOGLE_PATH, { force: true });
  rmSync(GITHUB_PATH, { force: true });
  rmSync(BRAVE_PATH, { recursive: true, force: true });
});

/** The bytes of each file, `undefined` for a missing one. */
const bytesOf = (...paths: string[]) =>
  paths.map((path) =>
    existsSync(path) ? readFileSync(path, "utf8") : undefined,
  );

/** A directory where `brave.json` belongs makes every Brave read throw. */
function breakBrave(): void {
  rmSync(BRAVE_PATH, { recursive: true, force: true });
  mkdirSync(BRAVE_PATH, { recursive: true });
}

function install(port: GatewaySettingsPort): void {
  const uninstall = installGatewaySettings(port);
  cleanups.push(uninstall);
}

/**
 * Holds the queue on a deferred effect of an earlier active task (the
 * package proxy reconcile of an announced `github`). Answers the release.
 */
async function holdQueue(): Promise<() => Promise<void>> {
  const proxy = await import("./packageProxy/packageProxy.ts");
  const gate = deferred();
  const spy = vi
    .spyOn(proxy, "reconcilePackageProxy")
    .mockImplementation(() => gate.promise.then(() => ({}) as never));
  cleanups.push(() => spy.mockRestore());
  const held = announceSettingsWritten(["github"]);
  await vi.waitFor(() => assert.equal(spy.mock.calls.length, 1));
  return async () => {
    gate.resolve();
    await held;
  };
}

/** Every call of the effects-and-announcement entry point. */
async function spyEffects() {
  const service = await import("./settingsService.ts");
  const spy = vi.spyOn(service, "runSettingsEffects");
  cleanups.push(() => spy.mockRestore());
  return spy;
}

/** Waits until every queued task has run (an active no-op announce). */
async function drain(): Promise<void> {
  await announceSettingsWritten([]);
}

const announced = (section: string) =>
  heard.filter((change) => change.sections.includes(section as never)).length;

const model = () => getSettings().permanentAssistant.modelId;

describe("AC10 effects", () => {
  test("(vii) boot install with gateway values unlike app.json runs no effect", async () => {
    await saveSettings({
      permanentAssistant: {
        ...getSettings().permanentAssistant,
        modelId: "model-a",
      },
    });
    rotations.mockClear();
    heard.length = 0;
    install(fakePort({ "permanentAssistant.modelId": "model-b" }).port);
    assert.equal(model(), "model-b");
    await drain();
    assert.equal(rotations.mock.calls.length, 0);
    assert.deepEqual(heard, []);
  });

  test("(v) a foreign push while the queue is held rotates once after it", async () => {
    const port = fakePort({ "permanentAssistant.modelId": "model-a" });
    install(port.port);
    const release = await holdQueue();
    port.push({ "permanentAssistant.modelId": "model-b" });
    // The reconcile has not started, yet reads already resolve the push.
    assert.equal(model(), "model-b");
    assert.equal(rotations.mock.calls.length, 0);
    heard.length = 0;
    await release();
    await drain();
    assert.equal(rotations.mock.calls.length, 1);
    assert.equal(announced("permanentAssistant"), 1);
  });

  test("(iv) a second push while the first's effect is held runs once after it", async () => {
    const port = fakePort({ "permanentAssistant.modelId": "model-a" });
    install(port.port);
    const gate = deferred();
    rotations.mockImplementationOnce(() => gate.promise);
    port.push({ "permanentAssistant.modelId": "model-b" });
    await vi.waitFor(() => assert.equal(rotations.mock.calls.length, 1));
    port.push({ "permanentAssistant.thinkingLevel": "high" });
    assert.equal(getSettings().permanentAssistant.thinkingLevel, "high");
    assert.equal(rotations.mock.calls.length, 1);
    gate.resolve();
    await drain();
    assert.equal(rotations.mock.calls.length, 2, "one rotation per change");
    assert.equal(announced("permanentAssistant"), 2);
  });

  test("(v-b) a late own echo rotates exactly once across save and reconcile", async () => {
    const port = fakePort({ "permanentAssistant.modelId": "model-a" });
    port.echo = "late";
    install(port.port);
    const saved = await saveSettings(
      settingsPatchForWrites([
        { path: "permanentAssistant.modelId", value: "model-b" },
      ]),
    );
    assert.equal(saved.permanentAssistant.modelId, "model-a");
    assert.deepEqual(port.writes, [
      [{ id: "permanentAssistant.modelId", value: "model-b" }],
    ]);
    assert.equal(rotations.mock.calls.length, 0);
    const release = await holdQueue();
    port.push({ "permanentAssistant.modelId": "model-b" });
    assert.equal(model(), "model-b");
    assert.equal(rotations.mock.calls.length, 0);
    await release();
    await drain();
    assert.equal(rotations.mock.calls.length, 1);
  });

  test("(iii) an own slot write with the echo during the save rotates once", async () => {
    const port = fakePort({ "permanentAssistant.modelId": "model-a" });
    install(port.port);
    await saveSettings(
      settingsPatchForWrites([
        { path: "permanentAssistant.modelId", value: "model-b" },
      ]),
    );
    assert.equal(model(), "model-b");
    await drain();
    assert.equal(rotations.mock.calls.length, 1);
  });

  test("(v-c) inactive → active rotates once from the local profile", async () => {
    await saveSettings({
      permanentAssistant: {
        ...getSettings().permanentAssistant,
        modelId: "model-a",
      },
    });
    rotations.mockClear();
    heard.length = 0;
    const port = fakePort({ "permanentAssistant.modelId": "model-b" }, false);
    install(port.port);
    assert.equal(model(), "model-a");
    port.push({ "@profile": { initialized: true } });
    // Synchronously after the notification: the reconcile has not started.
    assert.equal(model(), "model-b");
    assert.equal(rotations.mock.calls.length, 0);
    await drain();
    assert.equal(rotations.mock.calls.length, 1);
    assert.equal(announced("permanentAssistant"), 1);
  });

  test("(v-d) active → inactive rotates once back to the local profile", async () => {
    await saveSettings({
      permanentAssistant: {
        ...getSettings().permanentAssistant,
        modelId: "model-a",
      },
    });
    rotations.mockClear();
    const port = fakePort({ "permanentAssistant.modelId": "model-b" });
    install(port.port);
    assert.equal(model(), "model-b");
    const release = await holdQueue();
    heard.length = 0;
    // Reconnect to an edge without settings (1.18).
    port.set({ capability: "unsupported" });
    assert.equal(model(), "model-a", "already A before the reconcile starts");
    assert.equal(rotations.mock.calls.length, 0);
    await release();
    await vi.waitFor(() => assert.equal(rotations.mock.calls.length, 1));
    await vi.waitFor(() => assert.equal(announced("permanentAssistant"), 1));
    assert.equal(rotations.mock.calls.length, 1);
  });

  test("(vi) a state-only notification runs no effect, and clients hear the projection change once each way (PR3 AC3)", async () => {
    const port = fakePort({ "permanentAssistant.modelId": "model-a" });
    install(port.port);
    heard.length = 0;
    const effects = await spyEffects();
    port.set({ state: "stale" });
    await drain();
    assert.equal(rotations.mock.calls.length, 0);
    assert.deepEqual(heard, [{ sections: [] }]);
    // Nothing else changed: no second announcement.
    port.set({ state: "stale", connectedUserId: "u1" });
    await drain();
    assert.deepEqual(heard, [{ sections: [] }]);
    port.set({ state: "current" });
    await drain();
    assert.deepEqual(heard, [{ sections: [] }, { sections: [] }]);
    assert.equal(effects.mock.calls.length, 0);
    assert.equal(rotations.mock.calls.length, 0);
  });

  test("(i)/(ii) google.enabled notifies session tools once, echo during or late", async () => {
    let toolChanges = 0;
    cleanups.push(subscribeIntegrationToolChanges(() => toolChanges++));
    for (const echo of ["during", "late"] as const) {
      toolChanges = 0;
      heard.length = 0;
      const port = fakePort({ "google.enabled": false });
      port.echo = echo;
      const uninstall = installGatewaySettings(port.port);
      try {
        const googleBefore = existsSync(GOOGLE_PATH)
          ? readFileSync(GOOGLE_PATH)
          : undefined;
        await saveSettings(
          settingsPatchForWrites([{ path: "google.enabled", value: true }]),
        );
        if (echo === "late") port.push({ "google.enabled": true });
        await drain();
        assert.equal(toolChanges, 1, echo);
        assert.equal(announced("google"), 1, echo);
        assert.deepEqual(port.writes, [
          [{ id: "google.enabled", value: true }],
        ]);
        assert.deepEqual(
          existsSync(GOOGLE_PATH) ? readFileSync(GOOGLE_PATH) : undefined,
          googleBefore,
          "google.json untouched",
        );
      } finally {
        uninstall();
      }
    }
  });

  test("(ix) an active announce with no shared change runs the passed sections", async () => {
    install(fakePort().port);
    let toolChanges = 0;
    cleanups.push(subscribeIntegrationToolChanges(() => toolChanges++));
    await announceSettingsWritten(["brave"]);
    assert.deepEqual(heard, [{ sections: ["brave"] }]);
    assert.equal(toolChanges, 1);
  });
});

describe("AC5/AC7 write routing", () => {
  test("a shared and a box leaf: one upsert, only the box leaf in app.json", async () => {
    const port = fakePort();
    install(port.port);
    const before = existsSync(APP_SETTINGS_PATH)
      ? JSON.parse(readFileSync(APP_SETTINGS_PATH, "utf8"))
      : {};
    await saveSettings(
      settingsPatchForWrites([
        { path: "appearance.turnStatsRow", value: false },
        { path: "browserTools.headed", value: true },
      ]),
    );
    assert.deepEqual(port.writes, [
      [{ id: "appearance.turnStatsRow", value: false }],
    ]);
    const disk = JSON.parse(readFileSync(APP_SETTINGS_PATH, "utf8"));
    assert.equal(disk.browserTools.headed, true);
    assert.deepEqual(disk.appearance, before.appearance);
    assert.equal(getSettings().appearance.turnStatsRow, false);
  });

  test("an unchanged shared leaf sends nothing", async () => {
    const port = fakePort({ "appearance.turnStatsRow": false });
    install(port.port);
    await saveSettings(
      settingsPatchForWrites([
        { path: "appearance.turnStatsRow", value: false },
      ]),
    );
    assert.deepEqual(port.writes, []);
  });

  test("an overridden path writes the override file only", async () => {
    mkdirSync(join(DATA_DIR, "settings"), { recursive: true });
    writeFileSync(
      OVERRIDES_PATH,
      JSON.stringify({ v: 1, overrides: { "appearance.turnStatsRow": true } }),
    );
    const port = fakePort({ "appearance.turnStatsRow": true });
    install(port.port);
    await saveSettings(
      settingsPatchForWrites([
        { path: "appearance.turnStatsRow", value: false },
      ]),
    );
    assert.deepEqual(port.writes, []);
    assert.deepEqual(JSON.parse(readFileSync(OVERRIDES_PATH, "utf8")), {
      v: 1,
      overrides: { "appearance.turnStatsRow": false },
    });
    assert.equal(getSettings().appearance.turnStatsRow, false);
  });

  test("F002: an invalid override is absent for routing as for reads", async () => {
    mkdirSync(join(DATA_DIR, "settings"), { recursive: true });
    const overrides = JSON.stringify({
      v: 1,
      overrides: { "appearance.turnStatsRow": "not-a-boolean" },
    });
    writeFileSync(OVERRIDES_PATH, overrides);
    const port = fakePort({ "appearance.turnStatsRow": true });
    install(port.port);
    assert.equal(getSettings().appearance.turnStatsRow, true);
    await saveSettings(
      settingsPatchForWrites([
        { path: "appearance.turnStatsRow", value: false },
      ]),
    );
    assert.deepEqual(port.writes, [
      [{ id: "appearance.turnStatsRow", value: false }],
    ]);
    assert.equal(readFileSync(OVERRIDES_PATH, "utf8"), overrides);
    assert.equal(getSettings().appearance.turnStatsRow, false);
  });

  test("a refused gateway write leaves every local file and B alone", async () => {
    mkdirSync(join(DATA_DIR, "settings"), { recursive: true });
    writeFileSync(
      OVERRIDES_PATH,
      JSON.stringify({
        v: 1,
        overrides: { "appearance.separatorAtTurnEnd": true },
      }),
    );
    const port = fakePort();
    port.refuse = SHARED_SETTING_OFFLINE_TEXT;
    install(port.port);
    const files = () =>
      [APP_SETTINGS_PATH, OVERRIDES_PATH].map((path) =>
        existsSync(path) ? readFileSync(path, "utf8") : undefined,
      );
    const before = files();
    heard.length = 0;
    await assert.rejects(
      saveSettings(
        settingsPatchForWrites([
          { path: "appearance.turnStatsRow", value: false },
          { path: "browserTools.headed", value: true },
        ]),
      ),
      (err: Error) => err.message === SHARED_SETTING_OFFLINE_TEXT,
    );
    assert.deepEqual(files(), before);
    assert.deepEqual(heard, []);
  });

  test("R2: clearing a gateway pin sends an empty string and resolves to Automatic", async () => {
    const { createCredentialProfile, deleteCredentialProfile } =
      await import("./credentialProfiles.ts");
    const account = createCredentialProfile({
      provider: "claude",
      name: "Gateway pin",
    });
    cleanups.push(() => deleteCredentialProfile(account.id));
    const port = fakePort({
      "permanentAssistant.provider": "claude",
      "permanentAssistant.credentialProfileId": account.id,
    });
    install(port.port);
    assert.equal(
      getSettings().permanentAssistant.credentialProfileId,
      account.id,
    );
    await saveSettings(
      settingsPatchForWrites([
        { path: "permanentAssistant.credentialProfileId", value: "" },
      ]),
    );
    assert.deepEqual(port.writes, [
      [{ id: "permanentAssistant.credentialProfileId", value: "" }],
    ]);
    assert.equal(
      getSettings().permanentAssistant.credentialProfileId,
      undefined,
    );
  });
});

describe("AC5 pins and overrides", () => {
  async function accounts() {
    const { createCredentialProfile, deleteCredentialProfile } =
      await import("./credentialProfiles.ts");
    const make = (name: string) => {
      const account = createCredentialProfile({ provider: "claude", name });
      cleanups.push(() => deleteCredentialProfile(account.id));
      return account.id;
    };
    return { gateway: make("Gateway pin"), box: make("Box pin") };
  }
  const pin = () => getSettings().permanentAssistant.credentialProfileId;

  test("R2: a UI section save without the pin clears it at the gateway", async () => {
    const { gateway } = await accounts();
    const port = fakePort({
      "permanentAssistant.provider": "claude",
      "permanentAssistant.credentialProfileId": gateway,
    });
    install(port.port);
    assert.equal(pin(), gateway);
    const { credentialProfileId: _pin, ...section } =
      getSettings().permanentAssistant;
    await saveSettings({ permanentAssistant: section });
    assert.deepEqual(port.writes, [
      [{ id: "permanentAssistant.credentialProfileId", value: "" }],
    ]);
    assert.equal(pin(), undefined);
    assert.equal(existsSync(APP_SETTINGS_PATH), false, "no box leaf changed");
  });

  for (const how of ["settings_update", "UI section"] as const)
    test(`R2: clearing an overridden pin (${how}) keeps the override as an empty string and never uses or writes the gateway pin`, async () => {
      const { gateway, box } = await accounts();
      mkdirSync(join(DATA_DIR, "settings"), { recursive: true });
      writeFileSync(
        OVERRIDES_PATH,
        JSON.stringify({
          v: 1,
          overrides: {
            "permanentAssistant.credentialProfileId": box,
            "permanentAssistant.name": "Box name",
          },
        }),
      );
      const port = fakePort({
        "permanentAssistant.provider": "claude",
        "permanentAssistant.credentialProfileId": gateway,
      });
      install(port.port);
      assert.equal(pin(), box);
      const before = getSettings().permanentAssistant;
      if (how === "settings_update")
        await saveSettings(
          settingsPatchForWrites([
            { path: "permanentAssistant.credentialProfileId", value: "" },
          ]),
        );
      else {
        const { credentialProfileId: _pin, ...section } =
          getSettings().permanentAssistant;
        await saveSettings({ permanentAssistant: section });
      }
      assert.deepEqual(port.writes, [], "the gateway pin is not written");
      // Still overridden, now to Automatic; the other override is intact.
      // The slot is one unit (F008): its other leaves are kept on the box at
      // the values the box used.
      assert.deepEqual(JSON.parse(readFileSync(OVERRIDES_PATH, "utf8")), {
        v: 1,
        overrides: {
          "permanentAssistant.credentialProfileId": "",
          "permanentAssistant.name": "Box name",
          "permanentAssistant.provider": "claude",
          "permanentAssistant.modelId": before.modelId ?? "",
          "permanentAssistant.thinkingLevel": before.thinkingLevel,
        },
      });
      assert.equal(pin(), undefined, "the gateway pin is not used");
      assert.equal(getSettings().permanentAssistant.name, "Box name");
      const { settingSource } = await import("./gatewaySettingsResolution.ts");
      assert.deepEqual(
        settingSource("permanentAssistant.credentialProfileId"),
        {
          source: "box",
          gatewayValue: gateway,
        },
      );
    });

  test("a pin the sanitizer drops is sent as an empty string", async () => {
    const { gateway } = await accounts();
    const port = fakePort({
      "permanentAssistant.provider": "claude",
      "permanentAssistant.modelId": "model-a",
      "permanentAssistant.credentialProfileId": gateway,
    });
    install(port.port);
    // A Claude account does not serve another provider's model.
    await saveSettings(
      settingsPatchForWrites([
        { path: "permanentAssistant.provider", value: "openai-codex" },
      ]),
    );
    assert.deepEqual(port.writes, [
      [
        { id: "permanentAssistant.provider", value: "openai-codex" },
        { id: "permanentAssistant.credentialProfileId", value: "" },
      ],
    ]);
    assert.equal(pin(), undefined);
  });

  test("rewriting one override keeps every other valid override as it was", async () => {
    mkdirSync(join(DATA_DIR, "settings"), { recursive: true });
    writeFileSync(
      OVERRIDES_PATH,
      JSON.stringify({
        v: 1,
        overrides: {
          "appearance.turnStatsRow": true,
          "permanentAssistant.name": "Box name",
          "memory.loadingEnabled": false,
        },
      }),
    );
    const port = fakePort({ "appearance.turnStatsRow": true });
    install(port.port);
    await saveSettings(
      settingsPatchForWrites([
        { path: "appearance.turnStatsRow", value: false },
      ]),
    );
    assert.deepEqual(port.writes, []);
    assert.deepEqual(JSON.parse(readFileSync(OVERRIDES_PATH, "utf8")), {
      v: 1,
      overrides: {
        "appearance.turnStatsRow": false,
        "permanentAssistant.name": "Box name",
        "memory.loadingEnabled": false,
      },
    });
    assert.equal(getSettings().permanentAssistant.name, "Box name");
    assert.equal(getSettings().memory.loadingEnabled, false);
  });

  test("a refused gateway write leaves the integration files byte-identical", async () => {
    mkdirSync(join(DATA_DIR, "settings"), { recursive: true });
    writeFileSync(GITHUB_PATH, JSON.stringify({ token: "fake-gh-a" }));
    const port = fakePort();
    port.refuse = SHARED_SETTING_OFFLINE_TEXT;
    install(port.port);
    const before = bytesOf(GITHUB_PATH, GOOGLE_PATH, APP_SETTINGS_PATH);
    heard.length = 0;
    await assert.rejects(
      saveSettings(
        settingsPatchForWrites([
          { path: "google.enabled", value: true },
          { path: "github.token", value: "fixture-github-b" },
        ]),
      ),
      (err: Error) => err.message === SHARED_SETTING_OFFLINE_TEXT,
    );
    assert.deepEqual(
      bytesOf(GITHUB_PATH, GOOGLE_PATH, APP_SETTINGS_PATH),
      before,
    );
    assert.deepEqual(heard, []);
  });
});

describe("AC10 (viii) a local write that fails", () => {
  /** The original failed-write test (`settingsService.test.ts`), verbatim. */
  async function failedWrite(): Promise<void> {
    const appearance = getSettings().appearance;
    breakBrave();
    await assert.rejects(
      saveSettings({
        appearance: { ...appearance, separatorAtTurnEnd: false },
        brave: { enabled: true },
      }),
      (err: Error) =>
        !err.message.startsWith("Settings saved") &&
        /Brave config/.test(err.message),
    );
    rmSync(BRAVE_PATH, { recursive: true });
  }

  test("with an installed but inactive port: announces what landed, as today", async () => {
    const port = fakePort({}, false);
    install(port.port);
    await failedWrite();
    assert.deepEqual(heard, [{ sections: ["appearance"] }]);
    assert.equal(getSettings().appearance.separatorAtTurnEnd, false);
    assert.deepEqual(port.writes, []);
  });

  test("while active, after the gateway accepted: the landed and reached sections are announced once, then the writer's own error", async () => {
    const port = fakePort({ "google.enabled": false });
    install(port.port);
    const patch = settingsPatchForWrites([
      { path: "browserTools.headed", value: true },
      { path: "google.enabled", value: true },
      { path: "brave.apiKey", value: null },
    ]);
    breakBrave();
    heard.length = 0;
    await assert.rejects(
      saveSettings(patch),
      (err: Error) =>
        !err.message.startsWith("Settings saved") &&
        /Brave config/.test(err.message),
    );
    rmSync(BRAVE_PATH, { recursive: true });
    assert.deepEqual(port.writes, [[{ id: "google.enabled", value: true }]]);
    // app.json's box leaf landed; the gateway value landed; Brave's writer ran.
    assert.equal(
      JSON.parse(readFileSync(APP_SETTINGS_PATH, "utf8")).browserTools.headed,
      true,
    );
    assert.equal(heard.length, 1);
    assert.deepEqual([...heard[0]!.sections].sort(), [
      "brave",
      "browserTools",
      "google",
    ]);
    // `B` was set: nothing is announced again.
    await drain();
    assert.equal(heard.length, 1);
    assert.equal(rotations.mock.calls.length, 0);
  });
});

describe("AC6 a sparse app.json", () => {
  const sparse = { permanentAssistant: { name: "Local" } };
  /** The Settings page's save of whole sections; accountRouting is all shared. */
  const save = () =>
    saveSettings({
      permanentAssistant: {
        ...getSettings().permanentAssistant,
        workingDirectory: DATA_DIR,
        name: "Remote",
      },
      accountRouting: {
        ...getSettings().accountRouting,
        openAiResetAutoRedeemHours: 3,
      },
    });

  test("an active save keeps a shared leaf's raw value and every absent section absent", async () => {
    mkdirSync(join(DATA_DIR, "settings"), { recursive: true });
    writeFileSync(APP_SETTINGS_PATH, JSON.stringify(sparse));
    const port = fakePort();
    install(port.port);
    await save();
    assert.deepEqual(port.writes, [
      [
        { id: "accountRouting.openAiResetAutoRedeemHours", value: 3 },
        { id: "permanentAssistant.name", value: "Remote" },
      ],
    ]);
    const disk = JSON.parse(readFileSync(APP_SETTINGS_PATH, "utf8"));
    assert.equal(disk.permanentAssistant.workingDirectory, DATA_DIR);
    assert.equal(disk.permanentAssistant.name, "Local");
    assert.equal("accountRouting" in disk, false);
    assert.equal(getSettings().permanentAssistant.name, "Remote");
    assert.equal(getSettings().accountRouting.openAiResetAutoRedeemHours, 3);
  });

  test("inactive, the same save writes both leaves to app.json as today", async () => {
    mkdirSync(join(DATA_DIR, "settings"), { recursive: true });
    writeFileSync(APP_SETTINGS_PATH, JSON.stringify(sparse));
    await save();
    const disk = JSON.parse(readFileSync(APP_SETTINGS_PATH, "utf8"));
    assert.equal(disk.permanentAssistant.workingDirectory, DATA_DIR);
    assert.equal(disk.permanentAssistant.name, "Remote");
    assert.equal(disk.accountRouting.openAiResetAutoRedeemHours, 3);
  });
});

describe("R4: an installed but inactive port", () => {
  test("saves persist synchronously and announce as today", async () => {
    const port = fakePort({}, false);
    install(port.port);
    const saving = saveSettings({
      browserTools: { headed: true, rawMcpEnabled: false },
    });
    // Persisted before the first await, as without a port.
    assert.equal(
      JSON.parse(readFileSync(APP_SETTINGS_PATH, "utf8")).browserTools.headed,
      true,
    );
    await saving;
    assert.deepEqual(port.writes, []);
    assert.deepEqual(heard, [{ sections: ["browserTools"] }]);
    await announceSettingsWritten(["brave"]);
    assert.deepEqual(heard.at(-1), { sections: ["brave"] });
  });
});

describe("F005: overlapping path-addressed writes", () => {
  const appearance = () => getSettings().appearance;
  const write = (path: string, value: unknown) =>
    saveSettings(settingsPatchForWrites([{ path, value }]));

  for (const active of [true, false])
    test(`two concurrent settings_update writes to one section keep both fields (${active ? "active" : "inactive control"})`, async () => {
      const port = fakePort();
      if (active) install(port.port);
      const before = appearance();
      // The reporter's scenario: both patches are built before either runs.
      const first = write("appearance.turnStatsRow", !before.turnStatsRow);
      const second = write(
        "appearance.separatorAtTurnEnd",
        !before.separatorAtTurnEnd,
      );
      await Promise.all([first, second]);
      assert.equal(appearance().separatorAtTurnEnd, !before.separatorAtTurnEnd);
      assert.equal(
        appearance().turnStatsRow,
        !before.turnStatsRow,
        "the second path-only write reverted the first",
      );
      if (active)
        assert.deepEqual(port.writes, [
          [{ id: "appearance.turnStatsRow", value: !before.turnStatsRow }],
          [
            {
              id: "appearance.separatorAtTurnEnd",
              value: !before.separatorAtTurnEnd,
            },
          ],
        ]);
    });

  test("mixed sections and a box leaf beside a shared one keep every overlapping write", async () => {
    const port = fakePort();
    install(port.port);
    const before = getSettings();
    const bump = (path: "ownerSessionCap" | "taskLifetimeMinutes") => {
      const spec = settingDescriptor(`backgroundWork.${path}`)!.value as {
        min: number;
        max: number;
      };
      const now = before.backgroundWork[path];
      return now < spec.max ? now + 1 : spec.min;
    };
    const cap = bump("ownerSessionCap");
    const lifetime = bump("taskLifetimeMinutes");
    const first = saveSettings(
      settingsPatchForWrites([
        {
          path: "appearance.turnStatsRow",
          value: !before.appearance.turnStatsRow,
        },
        { path: "permanentAssistant.name", value: "First name" },
        { path: "backgroundWork.ownerSessionCap", value: cap },
      ]),
    );
    const second = saveSettings(
      settingsPatchForWrites([
        {
          path: "appearance.separatorAtTurnEnd",
          value: !before.appearance.separatorAtTurnEnd,
        },
        { path: "permanentAssistant.additionalInstructions", value: "Second" },
        { path: "backgroundWork.taskLifetimeMinutes", value: lifetime },
      ]),
    );
    await Promise.all([first, second]);
    const after = getSettings();
    assert.equal(
      after.appearance.turnStatsRow,
      !before.appearance.turnStatsRow,
    );
    assert.equal(
      after.appearance.separatorAtTurnEnd,
      !before.appearance.separatorAtTurnEnd,
    );
    assert.equal(after.permanentAssistant.name, "First name");
    assert.equal(after.permanentAssistant.additionalInstructions, "Second");
    assert.equal(after.backgroundWork.ownerSessionCap, cap, "box leaf kept");
    assert.equal(after.backgroundWork.taskLifetimeMinutes, lifetime);
    const disk = JSON.parse(readFileSync(APP_SETTINGS_PATH, "utf8"));
    assert.equal(disk.backgroundWork.ownerSessionCap, cap);
    assert.equal(port.writes.length, 2);
    assert.deepEqual(
      port.writes[1]!.map((upsert) => upsert.id).sort(),
      [
        "appearance.separatorAtTurnEnd",
        "backgroundWork.taskLifetimeMinutes",
        "permanentAssistant.additionalInstructions",
      ],
      "the second write sends only its own leaves",
    );
  });

  test("overlapping writes to one field apply in call order, an optional clear included", async () => {
    const { createCredentialProfile, deleteCredentialProfile } =
      await import("./credentialProfiles.ts");
    const account = createCredentialProfile({
      provider: "claude",
      name: "Pin",
    });
    cleanups.push(() => deleteCredentialProfile(account.id));
    const port = fakePort({
      "permanentAssistant.provider": CLAUDE_SDK_PROVIDER,
    });
    install(port.port);
    await Promise.all([
      write("permanentAssistant.name", "First"),
      write("permanentAssistant.name", "Second"),
      write("permanentAssistant.credentialProfileId", account.id),
      write("permanentAssistant.credentialProfileId", ""),
    ]);
    assert.equal(getSettings().permanentAssistant.name, "Second");
    assert.equal(
      getSettings().permanentAssistant.credentialProfileId,
      undefined,
    );
    assert.deepEqual(port.writes, [
      [{ id: "permanentAssistant.name", value: "First" }],
      [{ id: "permanentAssistant.name", value: "Second" }],
      [{ id: "permanentAssistant.credentialProfileId", value: account.id }],
      [{ id: "permanentAssistant.credentialProfileId", value: "" }],
    ]);
  });

  test("writes queued while active that run after deactivation keep both fields locally", async () => {
    const port = fakePort();
    install(port.port);
    const before = appearance();
    const release = await holdQueue();
    const first = write("appearance.turnStatsRow", !before.turnStatsRow);
    const second = write(
      "appearance.separatorAtTurnEnd",
      !before.separatorAtTurnEnd,
    );
    // The profile goes away before either queued save runs.
    port.set({ entries: new Map() });
    await release();
    await Promise.all([first, second]);
    assert.deepEqual(port.writes, [], "both fell back to the local save");
    const disk = JSON.parse(readFileSync(APP_SETTINGS_PATH, "utf8"));
    assert.equal(disk.appearance.turnStatsRow, !before.turnStatsRow);
    assert.equal(
      disk.appearance.separatorAtTurnEnd,
      !before.separatorAtTurnEnd,
    );
  });
});

describe("F006: a save leaves untouched shared pins alone", () => {
  /** An account this box does not list, as in the boot window. */
  const UNLISTED = "acct-unlisted";
  const pin = () => getSettings().permanentAssistant.credentialProfileId;
  const gatewayPin = () =>
    fakePort({
      "permanentAssistant.provider": CLAUDE_SDK_PROVIDER,
      "permanentAssistant.credentialProfileId": UNLISTED,
    });
  const writeOverrides = (overrides: Record<string, unknown>): string => {
    mkdirSync(join(DATA_DIR, "settings"), { recursive: true });
    const text = JSON.stringify({ v: 1, overrides });
    writeFileSync(OVERRIDES_PATH, text);
    return text;
  };
  const headed = () =>
    saveSettings(
      settingsPatchForWrites([
        {
          path: "browserTools.headed",
          value: !getSettings().browserTools.headed,
        },
      ]),
    );
  /** The Settings page's save of the Assistant section, a box leaf changed. */
  const workingDirectory = () =>
    saveSettings({
      permanentAssistant: {
        ...getSettings().permanentAssistant,
        workingDirectory: DATA_DIR,
      },
    });

  const STATES: [string, Partial<GatewaySettingsView>][] = [
    ["current", {}],
    ["the boot window", { capability: "unknown", connectedUserId: undefined }],
    ["disconnected", { state: "stale" }],
    ["a catch-up", { state: "syncing" }],
  ];
  for (const [name, state] of STATES)
    for (const [what, save] of [
      ["a box leaf in another section", headed],
      ["the working directory beside the slot", workingDirectory],
    ] as const)
      test(`a gateway-held pin to an unlisted account survives ${what} during ${name}, with no gateway request`, async () => {
        const port = gatewayPin();
        install(port.port);
        port.set(state);
        // Offline, any gateway write would be refused.
        if (name !== "current") port.refuse = SHARED_SETTING_OFFLINE_TEXT;
        assert.equal(pin(), UNLISTED);
        await save();
        assert.deepEqual(port.writes, []);
        assert.equal(pin(), UNLISTED);
        const disk = JSON.parse(readFileSync(APP_SETTINGS_PATH, "utf8"));
        if (save === headed) {
          assert.deepEqual(Object.keys(disk), ["browserTools"]);
        } else {
          assert.deepEqual(Object.keys(disk), ["permanentAssistant"]);
          assert.equal(disk.permanentAssistant.workingDirectory, DATA_DIR);
          assert.equal("credentialProfileId" in disk.permanentAssistant, false);
          assert.equal("provider" in disk.permanentAssistant, false);
        }
      });

  for (const [what, save] of [
    ["a box leaf in another section", headed],
    ["the working directory beside the slot", workingDirectory],
  ] as const)
    test(`an overridden pin to an unlisted account survives ${what} in the boot window, its override bytes unchanged`, async () => {
      const text = writeOverrides({
        "permanentAssistant.credentialProfileId": UNLISTED,
        "appearance.turnStatsRow": true,
      });
      const port = fakePort({
        "permanentAssistant.provider": CLAUDE_SDK_PROVIDER,
      });
      install(port.port);
      port.set({ capability: "unknown", connectedUserId: undefined });
      port.refuse = SHARED_SETTING_OFFLINE_TEXT;
      await save();
      assert.deepEqual(port.writes, []);
      assert.equal(readFileSync(OVERRIDES_PATH, "utf8"), text);
      assert.equal(pin(), UNLISTED);
    });

  test("an override-only write rewrites its own entry and leaves an unlisted pin's entry as it was", async () => {
    writeOverrides({
      "permanentAssistant.credentialProfileId": UNLISTED,
      "permanentAssistant.name": "Box name",
    });
    const port = fakePort({
      "permanentAssistant.provider": CLAUDE_SDK_PROVIDER,
    });
    install(port.port);
    port.set({ capability: "unknown", connectedUserId: undefined });
    port.refuse = SHARED_SETTING_OFFLINE_TEXT;
    await saveSettings(
      settingsPatchForWrites([
        { path: "permanentAssistant.name", value: "New box name" },
      ]),
    );
    assert.deepEqual(port.writes, []);
    assert.deepEqual(JSON.parse(readFileSync(OVERRIDES_PATH, "utf8")), {
      v: 1,
      overrides: {
        "permanentAssistant.credentialProfileId": UNLISTED,
        "permanentAssistant.name": "New box name",
      },
    });
    assert.equal(existsSync(APP_SETTINGS_PATH), false);
  });

  test("an explicit clear of an overridden unlisted pin still writes its override in the boot window", async () => {
    writeOverrides({ "permanentAssistant.credentialProfileId": UNLISTED });
    const port = fakePort({
      "permanentAssistant.provider": CLAUDE_SDK_PROVIDER,
    });
    install(port.port);
    port.set({ capability: "unknown", connectedUserId: undefined });
    port.refuse = SHARED_SETTING_OFFLINE_TEXT;
    const before = getSettings().permanentAssistant;
    await saveSettings(
      settingsPatchForWrites([
        { path: "permanentAssistant.credentialProfileId", value: "" },
      ]),
    );
    assert.deepEqual(port.writes, []);
    // The slot is one unit (F008): the edit keeps its other leaves on the box.
    assert.deepEqual(JSON.parse(readFileSync(OVERRIDES_PATH, "utf8")), {
      v: 1,
      overrides: {
        "permanentAssistant.credentialProfileId": "",
        "permanentAssistant.provider": CLAUDE_SDK_PROVIDER,
        "permanentAssistant.modelId": before.modelId ?? "",
        "permanentAssistant.thinkingLevel": before.thinkingLevel,
      },
    });
    assert.equal(pin(), undefined);
  });

  test("a multi-slot section: a box leaf leaves both unlisted pins alone", async () => {
    const port = fakePort({
      "worktrees.namingAgent.provider": CLAUDE_SDK_PROVIDER,
      "worktrees.namingAgent.credentialProfileId": UNLISTED,
      "worktrees.mergeAgent.provider": CLAUDE_SDK_PROVIDER,
      "worktrees.mergeAgent.credentialProfileId": "acct-unlisted-2",
    });
    install(port.port);
    port.set({ capability: "unknown", connectedUserId: undefined });
    port.refuse = SHARED_SETTING_OFFLINE_TEXT;
    await saveSettings(
      settingsPatchForWrites([{ path: "worktrees.root", value: DATA_DIR }]),
    );
    assert.deepEqual(port.writes, []);
    const { worktrees } = getSettings();
    assert.equal(worktrees.namingAgent.credentialProfileId, UNLISTED);
    assert.equal(worktrees.mergeAgent.credentialProfileId, "acct-unlisted-2");
    const disk = JSON.parse(readFileSync(APP_SETTINGS_PATH, "utf8"));
    assert.deepEqual(Object.keys(disk), ["worktrees"]);
    assert.equal(disk.worktrees.root, DATA_DIR);
    // The raw restore leaves an empty slot container; no slot leaf is written.
    assert.deepEqual(disk.worktrees.namingAgent ?? {}, {});
    assert.deepEqual(disk.worktrees.mergeAgent ?? {}, {});
  });

  test("online, a deliberate slot change still clears its own invalidated pin, and only that one", async () => {
    const { createCredentialProfile, deleteCredentialProfile } =
      await import("./credentialProfiles.ts");
    const account = createCredentialProfile({
      provider: "claude",
      name: "Pin",
    });
    cleanups.push(() => deleteCredentialProfile(account.id));
    const port = fakePort({
      "worktrees.namingAgent.provider": CLAUDE_SDK_PROVIDER,
      "worktrees.namingAgent.credentialProfileId": account.id,
      "worktrees.mergeAgent.provider": CLAUDE_SDK_PROVIDER,
      "worktrees.mergeAgent.credentialProfileId": UNLISTED,
    });
    install(port.port);
    // A Claude account does not serve another provider's model.
    await saveSettings(
      settingsPatchForWrites([
        { path: "worktrees.namingAgent.provider", value: "openai-codex" },
      ]),
    );
    assert.deepEqual(port.writes, [
      [
        { id: "worktrees.namingAgent.provider", value: "openai-codex" },
        { id: "worktrees.namingAgent.credentialProfileId", value: "" },
      ],
    ]);
    const { worktrees } = getSettings();
    assert.equal(worktrees.namingAgent.credentialProfileId, undefined);
    assert.equal(worktrees.mergeAgent.credentialProfileId, UNLISTED);
  });
});

// ---------------------------------------------------------------------------
// Task-1652 PR3: overrides (AC4), automatic initialization (AC6) and Replace
// (AC8) against the fake port.

const SLOT = [
  "permanentAssistant.provider",
  "permanentAssistant.modelId",
  "permanentAssistant.thinkingLevel",
  "permanentAssistant.credentialProfileId",
];

/** The override file's entries, or `undefined` when it does not exist. */
const storedOverrides = (): Record<string, unknown> | undefined =>
  existsSync(OVERRIDES_PATH)
    ? (
        JSON.parse(readFileSync(OVERRIDES_PATH, "utf8")) as {
          overrides: Record<string, unknown>;
        }
      ).overrides
    : undefined;

/** Every `[gateway-settings]` line logged from now on. */
function logLines(): string[] {
  const lines: string[] = [];
  const spy = vi.spyOn(console, "warn").mockImplementation((line: unknown) => {
    lines.push(String(line));
  });
  cleanups.push(() => spy.mockRestore());
  return lines;
}

/**
 * Waits until every task queued so far has run, active or not: an empty
 * clear goes through the queue and changes nothing (refused while inactive).
 */
const queued = () => clearSettingOverrides([]).catch(() => {});

const effectCalls = (spy: MockInstance) =>
  spy.mock.calls.filter((call) => (call[0] as string[]).length > 0);

describe("PR3 AC4 overrides", () => {
  test("set keeps the value in use, a later gateway change does not reach it, and clear follows the gateway with its effects", async () => {
    const port = fakePort({ "profile.displayName": "GW" });
    install(port.port);
    const effects = await spyEffects();
    await setSettingOverrides(["profile.displayName"]);
    assert.deepEqual(storedOverrides(), { "profile.displayName": "GW" });
    assert.equal(
      effectCalls(effects).length,
      0,
      "nothing resolved differently",
    );
    assert.deepEqual(settingSource("profile.displayName"), {
      source: "box",
      gatewayValue: "GW",
    });
    assert.ok(heard.some((change) => change.sections.length === 0));
    port.push({ "profile.displayName": "GW2" });
    await drain();
    assert.equal(getSettings().profile.displayName, "GW");
    await clearSettingOverrides(["profile.displayName"]);
    assert.deepEqual(storedOverrides(), {});
    assert.equal(getSettings().profile.displayName, "GW2");
    assert.ok(announced("profile") >= 1);
  });

  test("a defaulted path keeps its default as the override", async () => {
    install(fakePort().port);
    const fallback = getSettings().profile.timeZone;
    await setSettingOverrides(["profile.timeZone"]);
    assert.deepEqual(storedOverrides(), { "profile.timeZone": fallback });
  });

  test("a model slot is set and cleared as its four leaves, an unpinned slot keeping an empty pin; clearing rotates once", async () => {
    const port = fakePort({
      "permanentAssistant.provider": CLAUDE_SDK_PROVIDER,
      "permanentAssistant.modelId": "model-a",
    });
    install(port.port);
    const thinking = getSettings().permanentAssistant.thinkingLevel;
    rotations.mockClear();
    await setSettingOverrides(["permanentAssistant.modelId"]);
    assert.deepEqual(storedOverrides(), {
      "permanentAssistant.provider": CLAUDE_SDK_PROVIDER,
      "permanentAssistant.modelId": "model-a",
      "permanentAssistant.thinkingLevel": thinking,
      "permanentAssistant.credentialProfileId": "",
    });
    assert.equal(rotations.mock.calls.length, 0);
    port.push({ "permanentAssistant.modelId": "model-b" });
    await drain();
    assert.equal(model(), "model-a");
    assert.equal(rotations.mock.calls.length, 0);
    await clearSettingOverrides(["permanentAssistant.credentialProfileId"]);
    assert.deepEqual(storedOverrides(), {});
    assert.equal(model(), "model-b");
    assert.equal(rotations.mock.calls.length, 1);
    for (const path of SLOT)
      assert.notEqual(settingSource(path)?.source, "box", path);
  });

  test("works offline, from the cached profile", async () => {
    const port = fakePort({ "profile.displayName": "GW" });
    install(port.port);
    port.set({ state: "stale", connectedUserId: undefined });
    await drain();
    await setSettingOverrides(["profile.displayName"]);
    assert.deepEqual(storedOverrides(), { "profile.displayName": "GW" });
    const { statSync } = await import("node:fs");
    assert.equal(statSync(OVERRIDES_PATH).mode & 0o777, 0o600);
  });

  test("inactive: refused with C7, and no file is written", async () => {
    install(fakePort({}, false).port);
    await drain();
    for (const operation of [setSettingOverrides, clearSettingOverrides])
      await assert.rejects(operation(["profile.displayName"]), {
        message: OVERRIDE_INACTIVE_TEXT,
      });
    assert.equal(existsSync(OVERRIDES_PATH), false);
  });

  test("a malformed overrides file is refused and keeps its bytes", async () => {
    install(fakePort({ "profile.displayName": "GW" }).port);
    logLines();
    mkdirSync(join(DATA_DIR, "settings"), { recursive: true });
    writeFileSync(OVERRIDES_PATH, "{broken");
    for (const operation of [setSettingOverrides, clearSettingOverrides])
      await assert.rejects(operation(["profile.displayName"]), {
        message: "The box's setting overrides can't be read.",
      });
    assert.equal(readFileSync(OVERRIDES_PATH, "utf8"), "{broken");
  });
});

describe("F008 unit write routing", () => {
  const LIST = ["models.hidden", "models.order"];
  const NAMING = [
    "sessionNaming.provider",
    "sessionNaming.modelId",
    "sessionNaming.thinkingLevel",
    "sessionNaming.credentialProfileId",
  ];

  function overrides(values: Record<string, unknown>): void {
    mkdirSync(join(DATA_DIR, "settings"), { recursive: true });
    writeFileSync(OVERRIDES_PATH, JSON.stringify({ v: 1, overrides: values }));
  }

  async function account(name: string): Promise<string> {
    const { createCredentialProfile, deleteCredentialProfile } =
      await import("./credentialProfiles.ts");
    const created = createCredentialProfile({ provider: "claude", name });
    cleanups.push(() => deleteCredentialProfile(created.id));
    return created.id;
  }

  test("set or clear of either list path covers both", async () => {
    install(
      fakePort({ "models.hidden": ["a:1"], "models.order": ["b:2"] }).port,
    );
    await setSettingOverrides(["models.hidden"]);
    assert.deepEqual(storedOverrides(), {
      "models.hidden": ["a:1"],
      "models.order": ["b:2"],
    });
    await clearSettingOverrides(["models.order"]);
    assert.deepEqual(storedOverrides(), {});
    await setSettingOverrides(["models.order"]);
    assert.deepEqual(Object.keys(storedOverrides()!).sort(), LIST);
  });

  for (const [kept, edited] of [
    ["models.order", "models.hidden"],
    ["models.hidden", "models.order"],
    ["models.hidden", "models.hidden"],
  ] as const)
    test(`a partial list (${kept} only), then an edit of ${edited}: box writes only, the missing leaf kept at the gateway value it showed`, async () => {
      overrides({ [kept]: ["box:kept"] });
      const port = fakePort({
        "models.hidden": ["gw:hidden"],
        "models.order": ["gw:order"],
      });
      install(port.port);
      const other = LIST.find((path) => path !== kept)!;
      // Reads create no override: the missing leaf follows the gateway.
      assert.equal(settingSource(kept)?.source, "box");
      assert.equal(settingSource(other)?.source, "gateway");
      getSettings();
      assert.deepEqual(storedOverrides(), { [kept]: ["box:kept"] });

      await saveSettings(
        settingsPatchForWrites([{ path: edited, value: ["box:edit"] }]),
      );
      assert.deepEqual(port.writes, [], "no gateway write");
      const gatewayValue = other === "models.hidden" ? "gw:hidden" : "gw:order";
      assert.deepEqual(storedOverrides(), {
        [kept]: edited === kept ? ["box:edit"] : ["box:kept"],
        [other]: edited === other ? ["box:edit"] : [gatewayValue],
      });
      for (const path of LIST)
        assert.equal(settingSource(path)?.source, "box", path);
      // A later gateway change no longer reaches either leaf.
      port.push({ "models.hidden": ["gw:2"], "models.order": ["gw:2"] });
      await drain();
      assert.deepEqual(storedOverrides()?.[other], [
        edited === other ? "box:edit" : gatewayValue,
      ]);
    });

  test("partial list offline: the edit still lands on the box", async () => {
    overrides({ "models.order": ["box:kept"] });
    const port = fakePort({ "models.hidden": ["gw:hidden"] });
    install(port.port);
    port.set({ state: "stale", connectedUserId: undefined });
    await drain();
    await saveSettings(
      settingsPatchForWrites([{ path: "models.hidden", value: ["box:x"] }]),
    );
    assert.deepEqual(port.writes, []);
    assert.deepEqual(storedOverrides(), {
      "models.order": ["box:kept"],
      "models.hidden": ["box:x"],
    });
  });

  test("an unpartnered list edit still goes to the gateway", async () => {
    const port = fakePort({ "models.order": ["gw:order"] });
    install(port.port);
    await saveSettings(
      settingsPatchForWrites([{ path: "models.hidden", value: ["gw:x"] }]),
    );
    assert.deepEqual(port.writes, [[{ id: "models.hidden", value: ["gw:x"] }]]);
    assert.equal(storedOverrides(), undefined);
  });

  for (const [kept, edit] of [
    ["sessionNaming.thinkingLevel", { modelId: "synthetic-after" }],
    ["sessionNaming.thinkingLevel", { provider: CLAUDE_SDK_PROVIDER }],
    ["sessionNaming.modelId", { thinkingLevel: "high" }],
    ["sessionNaming.credentialProfileId", { modelId: "synthetic-after" }],
  ] as const)
    test(`a slot overriding only ${kept}: a whole-slot edit of ${Object.keys(edit)[0]} goes to the box as the four leaves`, async () => {
      overrides({
        [kept]:
          kept === "sessionNaming.thinkingLevel"
            ? "low"
            : kept === "sessionNaming.modelId"
              ? "synthetic-box"
              : "",
      });
      const port = fakePort({
        "sessionNaming.provider": "claude",
        "sessionNaming.modelId": "synthetic-before",
        "sessionNaming.thinkingLevel": "medium",
      });
      install(port.port);
      const before = getSettings().sessionNaming;
      assert.equal(settingSource(kept)?.source, "box");
      await saveSettings({ sessionNaming: { ...before, ...edit } });
      assert.deepEqual(port.writes, [], "no gateway write");
      const after = getSettings().sessionNaming;
      for (const [leaf, value] of Object.entries(edit))
        assert.equal(after[leaf as keyof typeof after], value, leaf);
      const stored = storedOverrides()!;
      assert.deepEqual(Object.keys(stored).sort(), [...NAMING].sort());
      for (const path of NAMING) {
        const leaf = path.slice("sessionNaming.".length) as keyof typeof after;
        assert.equal(stored[path], after[leaf] ?? "", path);
      }
    });

  test("a slot overriding only its thinking level: clearing the gateway's pin is captured on the box with the gateway's provider and model", async () => {
    const pin = await account("Gateway pin");
    overrides({ "permanentAssistant.thinkingLevel": "low" });
    const port = fakePort({
      "permanentAssistant.provider": "claude",
      "permanentAssistant.credentialProfileId": pin,
    });
    install(port.port);
    const before = getSettings().permanentAssistant;
    assert.equal(before.credentialProfileId, pin);
    await saveSettings(
      settingsPatchForWrites([
        { path: "permanentAssistant.credentialProfileId", value: "" },
      ]),
    );
    assert.deepEqual(port.writes, [], "no gateway write");
    assert.deepEqual(storedOverrides(), {
      "permanentAssistant.provider": "claude",
      "permanentAssistant.modelId": before.modelId ?? "",
      "permanentAssistant.thinkingLevel": "low",
      "permanentAssistant.credentialProfileId": "",
    });
    assert.equal(
      getSettings().permanentAssistant.credentialProfileId,
      undefined,
    );
  });

  test("a partial slot offline: a model edit lands on the box", async () => {
    overrides({ "sessionNaming.thinkingLevel": "low" });
    const port = fakePort({
      "sessionNaming.provider": "claude",
      "sessionNaming.modelId": "synthetic-before",
    });
    install(port.port);
    port.set({ state: "stale", connectedUserId: undefined });
    await drain();
    await saveSettings(
      settingsPatchForWrites([
        { path: "sessionNaming.modelId", value: "synthetic-after" },
      ]),
    );
    assert.deepEqual(port.writes, []);
    assert.equal(
      storedOverrides()?.["sessionNaming.modelId"],
      "synthetic-after",
    );
    assert.equal(storedOverrides()?.["sessionNaming.provider"], "claude");
  });

  // An entry that is there but invalid is ignored exactly like a missing one
  // (resolution and routing); the first edit replaces it with the value the
  // box shows, so no leaf of the unit keeps following the gateway.
  for (const [label, stored, edited, gateway, pushed] of [
    [
      "valid order, invalid hidden; edit order",
      { "models.order": ["box:order"], "models.hidden": [17] },
      { "models.order": ["box:edit"] },
      { "models.hidden": ["gw:hidden"], "models.order": ["gw:order"] },
      { "models.hidden": ["gw:after"], "models.order": ["gw:after"] },
    ],
    [
      "valid hidden, invalid order; edit hidden",
      { "models.hidden": ["box:hidden"], "models.order": [123] },
      { "models.hidden": ["box:edit"] },
      { "models.hidden": ["gw:hidden"], "models.order": ["gw:before"] },
      { "models.hidden": ["gw:after"], "models.order": ["gw:after"] },
    ],
    [
      "valid hidden, invalid order; edit the invalid order",
      { "models.hidden": ["box:hidden"], "models.order": [123] },
      { "models.order": ["box:edit"] },
      { "models.hidden": ["gw:hidden"], "models.order": ["gw:before"] },
      { "models.hidden": ["gw:after"], "models.order": ["gw:after"] },
    ],
    [
      "valid thinking level, invalid provider, missing model",
      {
        "sessionNaming.thinkingLevel": "low",
        "sessionNaming.provider": 17,
      },
      { "sessionNaming.thinkingLevel": "high" },
      {
        "sessionNaming.provider": "claude",
        "sessionNaming.modelId": "synthetic-before",
      },
      {
        "sessionNaming.provider": CLAUDE_SDK_PROVIDER,
        "sessionNaming.modelId": "synthetic-after",
      },
    ],
    [
      "valid thinking level, invalid model",
      {
        "sessionNaming.thinkingLevel": "low",
        "sessionNaming.modelId": 123,
      },
      { "sessionNaming.thinkingLevel": "high" },
      {
        "sessionNaming.provider": "claude",
        "sessionNaming.modelId": "synthetic-before",
      },
      { "sessionNaming.modelId": "synthetic-after" },
    ],
    [
      "valid model, invalid pin and thinking level",
      {
        "sessionNaming.modelId": "synthetic-box",
        "sessionNaming.credentialProfileId": 5,
        "sessionNaming.thinkingLevel": "extreme",
      },
      { "sessionNaming.modelId": "synthetic-edit" },
      {
        "sessionNaming.provider": "claude",
        "sessionNaming.modelId": "synthetic-before",
        "sessionNaming.thinkingLevel": "medium",
      },
      {
        "sessionNaming.modelId": "synthetic-after",
        "sessionNaming.thinkingLevel": "high",
      },
    ],
  ] as const)
    test(`a partial unit with an invalid entry (${label}): the first edit makes every leaf a valid box override`, async () => {
      overrides(stored);
      const port = fakePort(gateway);
      install(port.port);
      const unit = settingOverrideUnit(Object.keys(edited)[0]!);
      // Reads create no override and leave the invalid entry as it is.
      const shown = Object.fromEntries(
        unit.map((path) => [path, valueAtPath(getSettings(), path) ?? ""]),
      );
      assert.deepEqual(storedOverrides(), stored);

      await saveSettings(
        settingsPatchForWrites(
          Object.entries(edited).map(([path, value]) => ({ path, value })),
        ),
      );
      assert.deepEqual(port.writes, [], "no gateway write");
      const expected = { ...shown, ...edited };
      assert.deepEqual(storedOverrides(), expected);
      for (const path of unit) {
        assert.equal(settingSource(path)?.source, "box", path);
        assert.ok(validSharedValue(path, storedOverrides()![path]), path);
      }
      assert.equal(statSync(OVERRIDES_PATH).mode & 0o777, 0o600);

      // A later gateway change reaches no leaf of the unit.
      port.push(pushed);
      await drain();
      for (const path of unit)
        assert.deepEqual(
          valueAtPath(getSettings(), path) ?? "",
          expected[path as keyof typeof expected],
          path,
        );
      assert.deepEqual(storedOverrides(), expected);
    });

  test("a unit whose only entries are invalid is not overridden: the edit goes to the gateway and the entry is left alone", async () => {
    overrides({ "models.order": [123] });
    const port = fakePort({ "models.hidden": ["gw:hidden"] });
    install(port.port);
    await saveSettings(
      settingsPatchForWrites([{ path: "models.hidden", value: ["gw:x"] }]),
    );
    assert.deepEqual(port.writes, [[{ id: "models.hidden", value: ["gw:x"] }]]);
    assert.deepEqual(storedOverrides(), { "models.order": [123] });
  });
});

/**
 * `models.compactionWindows` (main #474) is its own shared `json` path, apart
 * from the model list's unit. Settings -> Models saves the whole model
 * section (`{ ...settings.models, ... }`), so each case sends the section as
 * the browser holds it, changing only one part: the other part is never
 * routed, to the gateway or to the box.
 */
describe("models.compactionWindows routes apart from the model list", () => {
  const LIST = ["models.hidden", "models.order"];
  const WINDOWS = "models.compactionWindows";
  const GATEWAY = {
    "models.hidden": ["gw:hidden"],
    "models.order": ["gw:order"],
    [WINDOWS]: { "gw:order": 150_000 },
  };

  function overrides(values: Record<string, unknown>): void {
    mkdirSync(join(DATA_DIR, "settings"), { recursive: true });
    writeFileSync(OVERRIDES_PATH, JSON.stringify({ v: 1, overrides: values }));
  }

  /** The whole model section as Settings -> Models sends it. */
  const sectionSave = (part: Record<string, unknown>) =>
    saveSettings({ models: { ...getSettings().models, ...part } });

  test("overriding either part leaves the other alone, and a read creates nothing", async () => {
    const port = fakePort(GATEWAY);
    install(port.port);
    assert.equal(settingSource(WINDOWS)?.source, "gateway");
    getSettings();
    assert.equal(storedOverrides(), undefined);
    await setSettingOverrides([WINDOWS]);
    assert.deepEqual(storedOverrides(), { [WINDOWS]: GATEWAY[WINDOWS] });
    await setSettingOverrides(["models.hidden"]);
    assert.deepEqual(Object.keys(storedOverrides()!).sort(), [
      WINDOWS,
      ...LIST,
    ]);
    await clearSettingOverrides(["models.order"]);
    assert.deepEqual(storedOverrides(), { [WINDOWS]: GATEWAY[WINDOWS] });
    await clearSettingOverrides([WINDOWS]);
    assert.deepEqual(storedOverrides(), {});
    assert.deepEqual(port.writes, []);
  });

  for (const [name, boxed] of [
    ["no overrides", {}],
    [
      "the whole list on the box",
      { "models.hidden": ["box:h"], "models.order": ["box:o"] },
    ],
    ["only the order on the box", { "models.order": ["box:o"] }],
  ] as const)
    test(`a window edit with ${name} goes to the gateway alone`, async () => {
      if (Object.keys(boxed).length > 0) overrides(boxed);
      const port = fakePort(GATEWAY);
      install(port.port);
      const list = LIST.map((path) => valueAtPath(getSettings(), path));
      await sectionSave({ compactionWindows: { "gw:order": 120_000 } });
      assert.deepEqual(port.writes, [
        [{ id: WINDOWS, value: { "gw:order": 120_000 } }],
      ]);
      assert.deepEqual(
        storedOverrides(),
        Object.keys(boxed).length > 0 ? boxed : undefined,
        "the list's overrides neither move nor grow",
      );
      assert.deepEqual(
        LIST.map((path) => valueAtPath(getSettings(), path)),
        list,
      );
    });

  test("a window edit while the windows are on the box stays on the box", async () => {
    overrides({ [WINDOWS]: { "box:m": 90_000 } });
    const port = fakePort(GATEWAY);
    install(port.port);
    assert.deepEqual(getSettings().models.compactionWindows, {
      "box:m": 90_000,
    });
    await sectionSave({
      compactionWindows: { "box:m": 90_000, "box:n": 100_000 },
    });
    assert.deepEqual(port.writes, []);
    assert.deepEqual(storedOverrides(), {
      [WINDOWS]: { "box:m": 90_000, "box:n": 100_000 },
    });
    assert.equal(settingSource("models.hidden")?.source, "gateway");
  });

  test("a hide with the windows on the box sends only the list's change to the gateway", async () => {
    overrides({ [WINDOWS]: { "box:m": 90_000 } });
    const port = fakePort(GATEWAY);
    install(port.port);
    await sectionSave({ hidden: ["gw:hidden", "gw:other"] });
    assert.deepEqual(port.writes, [
      [{ id: "models.hidden", value: ["gw:hidden", "gw:other"] }],
    ]);
    assert.deepEqual(storedOverrides(), { [WINDOWS]: { "box:m": 90_000 } });
  });

  test("a hide with a partial list on the box stays on the box and leaves the windows following the gateway", async () => {
    overrides({ "models.order": ["box:o"] });
    const port = fakePort(GATEWAY);
    install(port.port);
    await sectionSave({ hidden: ["box:h"] });
    assert.deepEqual(port.writes, []);
    assert.deepEqual(storedOverrides(), {
      "models.order": ["box:o"],
      "models.hidden": ["box:h"],
    });
    assert.equal(settingSource(WINDOWS)?.source, "gateway");
    // A later gateway change still reaches the windows.
    port.push({ [WINDOWS]: { "gw:order": 110_000 } });
    await drain();
    assert.deepEqual(getSettings().models.compactionWindows, {
      "gw:order": 110_000,
    });
  });

  test("a patch naming only the windows (a models patch keeps what it omits) routes only them", async () => {
    const port = fakePort(GATEWAY);
    install(port.port);
    await saveSettings({
      models: { compactionWindows: {} },
    } as unknown as Parameters<typeof saveSettings>[0]);
    assert.deepEqual(port.writes, [[{ id: WINDOWS, value: {} }]]);
    assert.deepEqual(getSettings().models.hidden, ["gw:hidden"]);
    assert.deepEqual(getSettings().models.order, ["gw:order"]);
  });
});

describe("PR3 AC6 automatic initialization", () => {
  test("one attempt per copy: a refusal is not retried until the copy changes", async () => {
    const lines = logLines();
    const port = fakePort({}, false);
    install(port.port);
    await queued();
    assert.deepEqual(
      port.modeWrites.map((w) => w.mode),
      ["initialize"],
    );
    assert.ok(
      lines.includes(
        "[gateway-settings] initializing the settings profile failed (refused)",
      ),
    );
    port.push({ "profile.displayName": "GW" });
    port.set({ state: "syncing" });
    port.set({ state: "current" });
    await queued();
    assert.equal(port.modeWrites.length, 1);
    port.set({ generation: 2 });
    await queued();
    assert.equal(port.modeWrites.length, 2);
  });

  test("an unreadable source sends nothing and logs its reason once", async () => {
    const lines = logLines();
    mkdirSync(join(DATA_DIR, "settings"), { recursive: true });
    writeFileSync(APP_SETTINGS_PATH, "null");
    const port = fakePort({}, false);
    install(port.port);
    await queued();
    port.push({ "profile.displayName": "GW" });
    await queued();
    assert.equal(port.modeWrites.length, 0);
    assert.deepEqual(
      lines.filter((line) => line.includes("not initializing")),
      [
        "[gateway-settings] not initializing the settings profile: app.json is not a JSON object",
      ],
    );
  });

  test("an attempt queued for a copy that changed before it ran is abandoned", async () => {
    const lines = logLines();
    const port = fakePort({}, false);
    const release = await holdQueue();
    install(port.port);
    port.set({ generation: 2 });
    await release();
    await queued();
    assert.ok(
      lines.includes(
        "[gateway-settings] initialize abandoned: the settings copy changed",
      ),
    );
    assert.equal(port.modeWrites.length, 1, "only the generation-2 attempt");
  });

  test("an accepted initialize activates with the seed and no effect or rotation", async () => {
    await saveSettings({
      profile: { ...getSettings().profile, displayName: "Local" },
    });
    const port = fakePort({}, false);
    port.modes = "accept";
    const effects = await spyEffects();
    rotations.mockClear();
    install(port.port);
    await queued();
    await queued();
    assert.deepEqual(port.modeWrites, [
      {
        mode: "initialize",
        upserts: [{ id: "profile.displayName", value: "Local" }],
      },
    ]);
    assert.equal(settingSource("profile.displayName")?.source, "gateway");
    assert.equal(effectCalls(effects).length, 0);
    assert.equal(rotations.mock.calls.length, 0);
    assert.deepEqual(port.writes, [], "no follow-up: nothing changed");
  });
});

describe("PR3 AC8 Replace", () => {
  test("without a port, and while not live, is C2 and writes nothing", async () => {
    await assert.rejects(replaceGatewaySettings(), {
      message: REPLACE_OFFLINE_TEXT,
    });
    const port = fakePort({ "profile.displayName": "GW" });
    install(port.port);
    port.set({ state: "stale" });
    await assert.rejects(replaceGatewaySettings(), {
      message: REPLACE_OFFLINE_TEXT,
    });
    port.set({ state: "current", capability: "unsupported" });
    await assert.rejects(replaceGatewaySettings(), {
      message: REPLACE_OFFLINE_TEXT,
    });
    assert.equal(port.modeWrites.length, 0);
  });

  test("an unreadable source is C5 and sends nothing", async () => {
    const port = fakePort({ "profile.displayName": "GW" });
    install(port.port);
    logLines();
    mkdirSync(join(DATA_DIR, "settings"), { recursive: true });
    writeFileSync(APP_SETTINGS_PATH, "[]");
    await assert.rejects(replaceGatewaySettings(), {
      message: REPLACE_UNREADABLE_TEXT,
    });
    assert.equal(port.modeWrites.length, 0);
  });

  test("a refusal is C4 and a lost link is C2, both with the files untouched", async () => {
    const port = fakePort({ "profile.displayName": "GW" });
    install(port.port);
    logLines();
    const before = bytesOf(APP_SETTINGS_PATH, OVERRIDES_PATH);
    await assert.rejects(replaceGatewaySettings(), {
      message: REPLACE_REFUSED_TEXT,
    });
    port.modes = "offline";
    await assert.rejects(replaceGatewaySettings(), {
      message: REPLACE_OFFLINE_TEXT,
    });
    assert.deepEqual(bytesOf(APP_SETTINGS_PATH, OVERRIDES_PATH), before);
    assert.equal(getSettings().profile.displayName, "GW");
  });

  test("the profile becomes this box's raw values, overrides stay, and effects run once", async () => {
    await saveSettings({
      profile: { ...getSettings().profile, displayName: "Local" },
    });
    const port = fakePort({
      "profile.displayName": "GW",
      "models.order": ["openai:x"],
      "permanentAssistant.name": "GW name",
    });
    install(port.port);
    await setSettingOverrides(["permanentAssistant.name"]);
    port.modes = "accept";
    const effects = await spyEffects();
    await replaceGatewaySettings();
    await queued();
    assert.deepEqual(port.modeWrites, [
      {
        mode: "replace",
        upserts: [{ id: "profile.displayName", value: "Local" }],
      },
    ]);
    assert.deepEqual([...port.port.view().entries.keys()].sort(), [
      "@profile",
      "profile.displayName",
    ]);
    assert.equal(getSettings().profile.displayName, "Local");
    assert.equal(getSettings().permanentAssistant.name, "GW name");
    assert.deepEqual(storedOverrides(), {
      "permanentAssistant.name": "GW name",
    });
    const ran = effectCalls(effects);
    assert.equal(ran.length, 1);
    assert.ok((ran[0]![0] as string[]).includes("profile"));
  });

  test("F020: an accepted Replace whose local effect fails still succeeds, runs its effects once, and logs no value", async () => {
    await saveSettings({
      permanentAssistant: {
        ...getSettings().permanentAssistant,
        modelId: "synthetic-local-model",
      },
    });
    const port = fakePort({
      "permanentAssistant.modelId": "synthetic-gw-model",
    });
    install(port.port);
    port.modes = "accept";
    const lines = logLines();
    const effects = await spyEffects();
    rotations.mockClear();
    rotations.mockRejectedValueOnce(
      new Error("synthetic rotation failure synthetic-secret"),
    );
    await replaceGatewaySettings();
    await queued();
    assert.equal(port.modeWrites.length, 1);
    assert.equal(model(), "synthetic-local-model");
    assert.equal(rotations.mock.calls.length, 1);
    assert.equal(effectCalls(effects).length, 1);
    // A later notification of the applied copy runs nothing again.
    port.set({});
    await drain();
    assert.equal(rotations.mock.calls.length, 1);
    assert.equal(effectCalls(effects).length, 1);
    assert.ok(
      lines.includes(
        "[gateway-settings] replaced the settings profile, but 1 local effects failed",
      ),
      lines.join("\n"),
    );
    for (const secret of [
      "synthetic rotation failure",
      "synthetic-secret",
      "synthetic-local-model",
      "synthetic-gw-model",
    ])
      assert.ok(!lines.some((line) => line.includes(secret)), secret);
  });

  test("F020: an override whose local effect fails still answers a failed save", async () => {
    const port = fakePort({
      "permanentAssistant.modelId": "synthetic-gw-model",
    });
    install(port.port);
    await setSettingOverrides(["permanentAssistant.modelId"]);
    port.push({ "permanentAssistant.modelId": "synthetic-gw-model-2" });
    await drain();
    assert.equal(model(), "synthetic-gw-model");
    rotations.mockClear();
    rotations.mockRejectedValueOnce(new Error("synthetic rotation failure"));
    await assert.rejects(clearSettingOverrides(["permanentAssistant.modelId"]));
    assert.equal(rotations.mock.calls.length, 1);
    assert.equal(model(), "synthetic-gw-model-2");
  });

  test("the model windows go with this box's raw values: a custom map replaces the gateway's, an overridden one stays on the box", async () => {
    await saveSettings({
      models: {
        ...getSettings().models,
        compactionWindows: { "anthropic:m": 150_000 },
      },
    });
    const port = fakePort({
      "models.compactionWindows": { "gw:m": 100_000 },
    });
    install(port.port);
    port.modes = "accept";
    await replaceGatewaySettings();
    await queued();
    assert.deepEqual(port.modeWrites, [
      {
        mode: "replace",
        upserts: [
          {
            id: "models.compactionWindows",
            value: { "anthropic:m": 150_000 },
          },
        ],
      },
    ]);
    assert.deepEqual(getSettings().models.compactionWindows, {
      "anthropic:m": 150_000,
    });
    assert.equal(storedOverrides(), undefined);
  });

  test("default-equal model windows are left out of a Replace", async () => {
    await saveSettings({
      models: { ...getSettings().models, compactionWindows: {} },
    });
    const port = fakePort({
      "models.compactionWindows": { "gw:m": 100_000 },
    });
    install(port.port);
    port.modes = "accept";
    await replaceGatewaySettings();
    await queued();
    assert.deepEqual(port.modeWrites, [{ mode: "replace", upserts: [] }]);
    assert.deepEqual(getSettings().models.compactionWindows, {});
  });
});

/**
 * F015 and its sweep (Task-1652 PR3): a server-built save names only the
 * leaves its action changes. Each case holds the real settings queue behind
 * an earlier task, lets another box change a shared value meanwhile, then
 * releases it, as the reviewers' independent probes did.
 */
describe("F015 a queued server-built save sends only its own leaves", () => {
  /** A real `Connection` whose sent frames are decoded and kept. */
  async function connectionProbe() {
    const { Connection } = await import("./connection.ts");
    const { inflateRawSync } = await import("node:zlib");
    const sent: { type: string; requestId?: string; message?: string }[] = [];
    const connection = new Connection({
      OPEN: 1,
      readyState: 1,
      send: (raw: string | Buffer) =>
        sent.push(
          JSON.parse(
            typeof raw === "string"
              ? raw
              : inflateRawSync(raw).toString("utf8"),
          ) as (typeof sent)[number],
        ),
    } as unknown as ConstructorParameters<typeof Connection>[0]);
    cleanups.push(() => connection.dispose());
    return { connection, sent };
  }

  /** Pause all as the browser sends it, through the real validator. */
  async function pauseAll(requestId: string) {
    const { validateClientMessage } =
      await import("./validateClientMessage.ts");
    const { scheduleStore } = await import("./db/scheduleStore.ts");
    const wasPaused = scheduleStore.paused();
    cleanups.push(() =>
      scheduleStore.setPaused(wasPaused, Date.now(), 5 * 60_000),
    );
    scheduleStore.setPaused(false, Date.now(), 5 * 60_000);
    const message = {
      type: "setSchedulesPaused",
      paused: true,
      requestId,
    } as const;
    assert.equal(validateClientMessage(message).ok, true);
    const probe = await connectionProbe();
    return { ...probe, message, paused: () => scheduleStore.paused() };
  }

  /** What the connection answered the request: its one terminal. */
  const terminals = (
    sent: { type: string; requestId?: string }[],
    requestId: string,
  ) =>
    sent.filter(
      (m) =>
        (m.type === "error" || m.type === "mutationSettled") &&
        m.requestId === requestId,
    );

  for (const outcome of ["accepted", "offline", "refused"] as const)
    test(`Pause all while another box changes the grace window (gateway ${outcome}): only paused changes`, async () => {
      const port = fakePort({
        "schedules.graceWindowMinutes": 5,
        "schedules.cardlessLimit": 3,
      });
      install(port.port);
      await drain();
      const write = vi.spyOn(port.port, "write");
      cleanups.push(() => write.mockRestore());
      if (outcome !== "accepted")
        write.mockRejectedValue(new GatewaySettingsWriteError(outcome));
      const release = await holdQueue();
      const { connection, sent, message, paused } =
        await pauseAll("pause-queued");
      let answered = false;
      const pending = connection.handle(message).then(() => {
        answered = true;
      });
      await Promise.resolve();
      assert.equal(answered, false, "the save waits behind earlier work");
      port.push({ "schedules.graceWindowMinutes": 7 });
      assert.equal(getSettings().schedules.graceWindowMinutes, 7);
      await release();
      await pending;
      await drain();
      assert.deepEqual(write.mock.calls, [], "nothing goes to the gateway");
      assert.equal(paused(), true);
      assert.equal(getSettings().schedules.paused, true);
      assert.equal(getSettings().schedules.graceWindowMinutes, 7);
      assert.equal(getSettings().schedules.cardlessLimit, 3);
      assert.equal(
        port.port.view().entries.get("schedules.graceWindowMinutes")?.value,
        7,
      );
      assert.deepEqual(terminals(sent, message.requestId), [
        { type: "mutationSettled", requestId: message.requestId },
      ]);
    });

  test("Pause all keeps the newer grace window in the gateway's own store, reopened from disk", async () => {
    const { openSettingsProfiles } =
      await import("./gateway/settingsProfiles.ts");
    const dir = join(DATA_DIR, "f015-gateway-store");
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const gateway = openSettingsProfiles(dir, () => {});
    const user = "f015-user";
    assert.equal(
      gateway.apply(
        user,
        [{ kind: "upsert", id: "schedules.graceWindowMinutes", value: 5 }],
        "initialize",
      ).ok,
      true,
    );
    const port = fakePort({ "schedules.graceWindowMinutes": 5 });
    install(port.port);
    await drain();
    // Every write this box sends goes into the real store, as the client
    // encodes it, then echoes.
    port.port.write = async (upserts) => {
      port.writes.push(upserts);
      const events = upserts.map(({ id, value }) => ({
        kind: "upsert" as const,
        id,
        value,
      }));
      assert.equal(gateway.apply(user, events).ok, true);
      port.push(Object.fromEntries(upserts.map((u) => [u.id, u.value])));
      return { applied: true };
    };
    const release = await holdQueue();
    const { connection, sent, message, paused } = await pauseAll("pause-store");
    const pending = connection.handle(message);
    // Another box saves 10, and the gateway pushes it to this one.
    assert.equal(
      gateway.apply(user, [
        { kind: "upsert", id: "schedules.graceWindowMinutes", value: 10 },
      ]).ok,
      true,
    );
    port.push({ "schedules.graceWindowMinutes": 10 });
    await release();
    await pending;
    await drain();
    // The gateway's own store, read back from disk, kept the newer value.
    const reopened = openSettingsProfiles(dir, () => {});
    const snapshot = reopened.snapshot(user);
    assert.equal(snapshot.ok, true);
    const grace = snapshot.ok
      ? snapshot.events.find((e) => e.id === "schedules.graceWindowMinutes")
      : undefined;
    assert.deepEqual(
      grace && {
        kind: grace.kind,
        value: "value" in grace ? grace.value : undefined,
      },
      {
        kind: "upsert",
        value: 10,
      },
    );
    assert.deepEqual(port.writes, [], "no shared upsert");
    assert.equal(paused(), true, "this box is paused");
    assert.deepEqual(terminals(sent, message.requestId), [
      { type: "mutationSettled", requestId: message.requestId },
    ]);
    assert.equal(getSettings().schedules.graceWindowMinutes, 10);
  });

  test("an account's deletion clears only its pin, not the rest of the slot's section as read", async () => {
    const port = fakePort({
      "permanentAssistant.name": "Before",
      "sessionNaming.credentialProfileId": "f015-deleted-account",
    });
    install(port.port);
    await drain();
    assert.equal(
      getSettings().sessionNaming.credentialProfileId,
      "f015-deleted-account",
    );
    const { clearProfilePins } = await import("./credentialProfileUsage.ts");
    const release = await holdQueue();
    const pending = clearProfilePins("f015-deleted-account");
    port.push({ "permanentAssistant.name": "After" });
    await release();
    const cleared = await pending;
    await drain();
    assert.deepEqual(
      cleared.map((slot) => slot.key),
      ["sessionNaming"],
    );
    assert.deepEqual(port.writes, [
      [{ id: "sessionNaming.credentialProfileId", value: "" }],
    ]);
    assert.equal(getSettings().permanentAssistant.name, "After");
    assert.equal(getSettings().sessionNaming.credentialProfileId, undefined);
  });
});

/**
 * Task-1656: an account cleanup queued behind earlier work decides which pins
 * to clear from the settings it finds when it runs (F016), against the
 * gateway's real store, reopened from disk.
 */
describe("Task-1656 a queued account cleanup clears the pins it finds when it runs", () => {
  const SLOT = {
    provider: "github-copilot",
    modelId: "gpt-4.1",
    thinkingLevel: "off",
  };
  /** Gateway entries for an unpinned slot, or one pinned to `account`. */
  const slot = (key: string, account?: string): Record<string, unknown> => ({
    [`${key}.provider`]: SLOT.provider,
    [`${key}.modelId`]: SLOT.modelId,
    [`${key}.thinkingLevel`]: SLOT.thinkingLevel,
    ...(account ? { [`${key}.credentialProfileId`]: account } : {}),
  });

  /** Accounts A and B whose provider serves the slots' model. */
  async function accounts() {
    const profiles = await import("./credentialProfiles.ts");
    const create = (name: string) => {
      const profile = profiles.createCredentialProfile({
        name,
        provider: "openai-codex",
      });
      cleanups.push(() => {
        if (profiles.credentialProfileSummaryById(profile.id))
          profiles.deleteCredentialProfile(profile.id);
      });
      return profile.id;
    };
    return {
      a: create("T1656 A"),
      b: create("T1656 B"),
      deleteAccount: (id: string) => profiles.deleteCredentialProfile(id),
    };
  }

  /**
   * A real gateway store initialized with `initial`, this box installed on
   * it: every write this box sends goes into the store and echoes back.
   */
  async function realStore(initial: Record<string, unknown>) {
    const { openSettingsProfiles } =
      await import("./gateway/settingsProfiles.ts");
    const dir = join(DATA_DIR, "t1656-gateway-store");
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const gateway = openSettingsProfiles(dir, () => {});
    const user = "t1656-user";
    const upserts = (values: Record<string, unknown>) =>
      Object.entries(values).map(([id, value]) => ({
        kind: "upsert" as const,
        id,
        value,
      }));
    assert.equal(gateway.apply(user, upserts(initial), "initialize").ok, true);
    const port = fakePort(initial);
    install(port.port);
    await drain();
    port.port.write = async (sent) => {
      port.writes.push(sent);
      assert.equal(
        gateway.apply(
          user,
          upserts(Object.fromEntries(sent.map((u) => [u.id, u.value]))),
        ).ok,
        true,
      );
      port.push(Object.fromEntries(sent.map((u) => [u.id, u.value])));
      return { applied: true };
    };
    return {
      port,
      /** Another box saves `values`; the gateway pushes them to this box. */
      foreign(values: Record<string, unknown>) {
        assert.equal(gateway.apply(user, upserts(values)).ok, true);
        port.push(values);
      },
      /** The store's upserts as read back from disk. */
      reopened(): Record<string, unknown> {
        const snapshot = openSettingsProfiles(dir, () => {}).snapshot(user);
        assert.equal(snapshot.ok, true);
        return Object.fromEntries(
          (snapshot.ok ? snapshot.events : []).flatMap((e) =>
            e.kind === "upsert" ? [[e.id, e.value]] : [],
          ),
        );
      },
    };
  }

  const sortedIds = (writes: Upsert[][]) =>
    writes.map((batch) =>
      batch
        .map((u) => ({ id: u.id, value: u.value }))
        .sort((x, y) => x.id.localeCompare(y.id)),
    );

  test("T1 (F016) a slot another box repinned to B meanwhile keeps B and is not reported", async () => {
    const { a, b, deleteAccount } = await accounts();
    const store = await realStore({
      ...slot("sessionNaming", a),
      ...slot("commitAgent", a),
    });
    assert.equal(getSettings().sessionNaming.credentialProfileId, a);
    const { clearProfilePins } = await import("./credentialProfileUsage.ts");
    const release = await holdQueue();
    deleteAccount(a);
    const pending = clearProfilePins(a);
    store.foreign({ "sessionNaming.credentialProfileId": b });
    assert.equal(getSettings().sessionNaming.credentialProfileId, b);
    await release();
    const cleared = await pending;
    await drain();
    assert.deepEqual(
      cleared.map((s) => s.key),
      ["commitAgent"],
    );
    assert.deepEqual(store.port.writes, [
      [{ id: "commitAgent.credentialProfileId", value: "" }],
    ]);
    const reopened = store.reopened();
    assert.equal(reopened["sessionNaming.credentialProfileId"], b);
    assert.equal(reopened["commitAgent.credentialProfileId"], "");
    assert.equal(getSettings().sessionNaming.credentialProfileId, b);
    assert.equal(getSettings().commitAgent.credentialProfileId, undefined);
  });

  test("T2a a pin to the account that landed while queued is cleared and reported", async () => {
    const { a, b, deleteAccount } = await accounts();
    const store = await realStore({
      ...slot("sessionNaming", a),
      ...slot("promptRefinement"),
      ...slot("commitAgent", a),
    });
    const { clearProfilePins } = await import("./credentialProfileUsage.ts");
    const release = await holdQueue();
    deleteAccount(a);
    const pending = clearProfilePins(a);
    store.foreign({
      "sessionNaming.credentialProfileId": b,
      "promptRefinement.credentialProfileId": a,
    });
    assert.equal(getSettings().promptRefinement.credentialProfileId, a);
    await release();
    const cleared = await pending;
    await drain();
    assert.deepEqual(
      cleared.map((s) => s.key),
      ["promptRefinement", "commitAgent"],
    );
    assert.deepEqual(sortedIds(store.port.writes), [
      [
        { id: "commitAgent.credentialProfileId", value: "" },
        { id: "promptRefinement.credentialProfileId", value: "" },
      ],
    ]);
    const reopened = store.reopened();
    assert.equal(reopened["sessionNaming.credentialProfileId"], b);
    assert.equal(reopened["promptRefinement.credentialProfileId"], "");
    assert.equal(reopened["commitAgent.credentialProfileId"], "");
    assert.equal(getSettings().promptRefinement.credentialProfileId, undefined);
  });

  test("T2b a pin that landed while queued is cleared when nothing named the account at the call", async () => {
    const { a, deleteAccount } = await accounts();
    const store = await realStore({ ...slot("promptRefinement") });
    const { clearProfilePins } = await import("./credentialProfileUsage.ts");
    const release = await holdQueue();
    deleteAccount(a);
    const pending = clearProfilePins(a);
    store.foreign({ "promptRefinement.credentialProfileId": a });
    assert.equal(getSettings().promptRefinement.credentialProfileId, a);
    await release();
    const cleared = await pending;
    await drain();
    assert.deepEqual(
      cleared.map((s) => s.key),
      ["promptRefinement"],
    );
    assert.deepEqual(store.port.writes, [
      [{ id: "promptRefinement.credentialProfileId", value: "" }],
    ]);
    assert.equal(store.reopened()["promptRefinement.credentialProfileId"], "");
    assert.equal(getSettings().promptRefinement.credentialProfileId, undefined);
  });

  test("T3 nothing left to clear when it runs: no gateway write, nothing reported", async () => {
    const { a, b, deleteAccount } = await accounts();
    const store = await realStore({ ...slot("sessionNaming", a) });
    const { clearProfilePins } = await import("./credentialProfileUsage.ts");
    const release = await holdQueue();
    deleteAccount(a);
    const pending = clearProfilePins(a);
    store.foreign({ "sessionNaming.credentialProfileId": b });
    await release();
    const cleared = await pending;
    await drain();
    assert.deepEqual(cleared, []);
    assert.deepEqual(store.port.writes, []);
    assert.equal(store.reopened()["sessionNaming.credentialProfileId"], b);
    assert.equal(getSettings().sessionNaming.credentialProfileId, b);
  });
});

/**
 * Task-1656: `saveSettingsUpdate` evaluates its updater once, inside the
 * queue task, against the settings found when the task starts.
 */
describe("Task-1656 a queued settings updater runs against the settings found at its turn", () => {
  const grace = (value: number) => ({
    path: "schedules.graceWindowMinutes",
    value,
  });

  test("T5a/T5b the updater sees a value pushed while it waited, and runs exactly once", async () => {
    const port = fakePort({ "schedules.graceWindowMinutes": 5 });
    install(port.port);
    await drain();
    const release = await holdQueue();
    const seen: number[] = [];
    const pending = saveSettingsUpdate((current) => {
      seen.push(current.schedules.graceWindowMinutes);
      return {
        writes: [grace(current.schedules.graceWindowMinutes + 1)],
        result: current.schedules.graceWindowMinutes,
      };
    });
    await Promise.resolve();
    assert.deepEqual(seen, [], "not evaluated while it waits");
    port.push({ "schedules.graceWindowMinutes": 7 });
    await release();
    assert.equal(await pending, 7);
    await drain();
    assert.deepEqual(seen, [7]);
    assert.deepEqual(port.writes, [
      [{ id: "schedules.graceWindowMinutes", value: 8 }],
    ]);
    assert.equal(getSettings().schedules.graceWindowMinutes, 8);
  });

  test("T5c a throwing updater rejects with nothing written, and the next save runs", async () => {
    const port = fakePort({ "schedules.graceWindowMinutes": 5 });
    install(port.port);
    await drain();
    const files = bytesOf(APP_SETTINGS_PATH, OVERRIDES_PATH);
    const release = await holdQueue();
    const failing = saveSettingsUpdate<string>(() => {
      throw new Error("updater failed");
    });
    const next = saveSettingsUpdate((current) => ({
      writes: [grace(current.schedules.graceWindowMinutes + 4)],
      result: "next",
    }));
    await release();
    await assert.rejects(failing, /updater failed/);
    assert.equal(await next, "next");
    await drain();
    assert.deepEqual(port.writes, [
      [{ id: "schedules.graceWindowMinutes", value: 9 }],
    ]);
    assert.deepEqual(bytesOf(APP_SETTINGS_PATH, OVERRIDES_PATH), files);
  });

  test("T5d an empty updater leaves a foreign change's effects to its reconcile", async () => {
    const port = fakePort({ "permanentAssistant.modelId": "model-a" });
    install(port.port);
    await drain();
    // Nothing to save and nothing pending: no write, no announcement.
    heard.length = 0;
    assert.equal(
      await saveSettingsUpdate(() => ({ writes: [], result: "idle" })),
      "idle",
    );
    assert.deepEqual(heard, []);
    rotations.mockRejectedValue(new Error("rotation failed"));
    const release = await holdQueue();
    const pending = saveSettingsUpdate(() => ({ writes: [], result: "empty" }));
    // Queued after the updater: the push's reconcile.
    port.push({ "permanentAssistant.modelId": "model-b" });
    heard.length = 0;
    await release();
    // A save that ran the effects itself would reject with "Settings saved,
    // but restarting the Personal Assistant failed".
    assert.equal(await pending, "empty");
    await drain();
    assert.deepEqual(port.writes, []);
    assert.equal(rotations.mock.calls.length, 1, "rotated by the reconcile");
    assert.equal(announced("permanentAssistant"), 1);
  });

  test("T5e a task that finds resolution inactive evaluates then and saves locally", async () => {
    await saveSettings({
      permanentAssistant: {
        ...getSettings().permanentAssistant,
        name: "Local",
      },
    });
    const port = fakePort({ "permanentAssistant.name": "Gateway" });
    install(port.port);
    await drain();
    assert.equal(getSettings().permanentAssistant.name, "Gateway");
    const release = await holdQueue();
    const seen: string[] = [];
    const pending = saveSettingsUpdate((current) => {
      seen.push(current.permanentAssistant.name);
      return {
        writes: [
          {
            path: "permanentAssistant.additionalInstructions",
            value: `from ${current.permanentAssistant.name}`,
          },
        ],
        result: current.permanentAssistant.name,
      };
    });
    port.set({ capability: "unsupported" });
    await release();
    assert.equal(await pending, "Local");
    await drain();
    assert.deepEqual(seen, ["Local"]);
    assert.deepEqual(port.writes, []);
    assert.equal(
      getSettings().permanentAssistant.additionalInstructions,
      "from Local",
    );
  });

  test("T5f a valid write followed by an invalid one writes nothing, and the next save runs", async () => {
    const port = fakePort({
      "schedules.graceWindowMinutes": 5,
      "permanentAssistant.name": "Before",
    });
    install(port.port);
    await drain();
    const files = bytesOf(APP_SETTINGS_PATH, OVERRIDES_PATH);
    const release = await holdQueue();
    const invalid = saveSettingsUpdate(() => ({
      writes: [grace(9), { path: "schedules.noSuchSetting", value: 1 }],
      result: "invalid",
    }));
    const next = saveSettingsUpdate(() => ({
      writes: [{ path: "permanentAssistant.name", value: "Next" }],
      result: "next",
    }));
    heard.length = 0;
    await release();
    await assert.rejects(invalid, /Unknown setting: schedules.noSuchSetting/);
    assert.equal(await next, "next");
    await drain();
    assert.deepEqual(port.writes, [
      [{ id: "permanentAssistant.name", value: "Next" }],
    ]);
    assert.equal(getSettings().schedules.graceWindowMinutes, 5);
    assert.equal(announced("schedules"), 0);
    assert.deepEqual(bytesOf(APP_SETTINGS_PATH, OVERRIDES_PATH), files);
  });
});

/**
 * Task-1657: two browser windows on this box, A holding a stale copy. Each
 * sends only what its action changes (the writes `ModelsSection` emits, see
 * `SettingsPage.test.tsx`), through the validator and the connection, both
 * waiting in the settings queue, so A's save is rebuilt against B's result
 * when it runs. The gateway's real store and `box-overrides.json` are read
 * back from disk. Values follow the evidence scenarios (report.json C1).
 */
describe("Task-1657 a stale window's path-addressed save in gateway client mode", () => {
  const CLAUDE = "claude-sdk:claude-sonnet-4-6";
  const GPT = "openai-codex:gpt-5.4";
  const WINDOWS = "models.compactionWindows";
  const HIDDEN = "models.hidden";
  const ORDER = "models.order";
  /** What both windows loaded: hidden [], order [], windows {claude:150000}. */
  const START = {
    [HIDDEN]: [],
    [ORDER]: [],
    [WINDOWS]: { [CLAUDE]: 150_000 },
  };
  type Write =
    | { path: string; value: unknown }
    | { path: string; key: string; value: unknown };

  /** This box on a real gateway store; `stored()` reopens it from disk. */
  async function realStore(
    name: string,
    initial: Record<string, unknown>,
    boxed: Record<string, unknown> = {},
  ) {
    const { openSettingsProfiles } =
      await import("./gateway/settingsProfiles.ts");
    const dir = join(DATA_DIR, `t1657-${name}`);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const gateway = openSettingsProfiles(dir, () => {});
    const user = "t1657-user";
    const upserts = (values: Record<string, unknown>) =>
      Object.entries(values).map(([id, value]) => ({
        kind: "upsert" as const,
        id,
        value,
      }));
    assert.equal(gateway.apply(user, upserts(initial), "initialize").ok, true);
    if (Object.keys(boxed).length > 0) {
      mkdirSync(join(DATA_DIR, "settings"), { recursive: true });
      writeFileSync(OVERRIDES_PATH, JSON.stringify({ v: 1, overrides: boxed }));
    }
    const port = fakePort(initial);
    port.port.write = async (sent) => {
      port.writes.push(sent);
      assert.equal(
        gateway.apply(
          user,
          upserts(Object.fromEntries(sent.map((u) => [u.id, u.value]))),
        ).ok,
        true,
      );
      port.push(Object.fromEntries(sent.map((u) => [u.id, u.value])));
      return { applied: true };
    };
    install(port.port);
    await drain();
    return {
      port,
      /** Another box's save: into the store, then pushed here. */
      foreign(values: Record<string, unknown>) {
        assert.equal(gateway.apply(user, upserts(values)).ok, true);
        port.push(values);
      },
      stored(): Record<string, unknown> {
        const snapshot = openSettingsProfiles(dir, () => {}).snapshot(user);
        assert.equal(snapshot.ok, true);
        return snapshot.ok
          ? Object.fromEntries(
              snapshot.events.flatMap((event) =>
                event.kind === "upsert" && event.id !== "@profile"
                  ? [[event.id, event.value]]
                  : [],
              ),
            )
          : {};
      },
    };
  }

  /** One window's save as the browser sends it; resolves once answered. */
  async function send(writes: Write[], requestId: string) {
    const { validateClientMessage } =
      await import("./validateClientMessage.ts");
    const { Connection } = await import("./connection.ts");
    const { inflateRawSync } = await import("node:zlib");
    const message = { type: "writeSettings", writes, requestId } as const;
    assert.equal(validateClientMessage(message).ok, true);
    const sent: { type: string; requestId?: string; message?: string }[] = [];
    const connection = new Connection({
      OPEN: 1,
      readyState: 1,
      send: (raw: string | Buffer) =>
        sent.push(
          JSON.parse(
            typeof raw === "string"
              ? raw
              : inflateRawSync(raw).toString("utf8"),
          ) as (typeof sent)[number],
        ),
    } as unknown as ConstructorParameters<typeof Connection>[0]);
    cleanups.push(() => connection.dispose());
    await connection.handle(message);
    return sent.filter(
      (m) =>
        (m.type === "error" || m.type === "mutationSettled") &&
        m.requestId === requestId,
    );
  }

  const settled = (requestId: string) => [
    { type: "mutationSettled", requestId },
  ];

  const DIRECTIONS = {
    // B hides Claude (GPT stays visible); A, showing hidden [] and order [],
    // then applies GPT's window 255616.
    W: {
      b: [
        { path: HIDDEN, value: [CLAUDE] },
        { path: ORDER, value: [GPT] },
      ],
      a: [{ path: WINDOWS, key: GPT, value: 255_616 }],
      final: {
        [HIDDEN]: [CLAUDE],
        [ORDER]: [GPT],
        [WINDOWS]: { [CLAUDE]: 150_000, [GPT]: 255_616 },
      },
    },
    // B sets Claude's window to 200000; A, showing 150000, hides Claude.
    H: {
      b: [{ path: WINDOWS, key: CLAUDE, value: 200_000 }],
      a: [
        { path: HIDDEN, value: [CLAUDE] },
        { path: ORDER, value: [GPT] },
      ],
      final: {
        [HIDDEN]: [CLAUDE],
        [ORDER]: [GPT],
        [WINDOWS]: { [CLAUDE]: 200_000 },
      },
    },
  } satisfies Record<
    string,
    { b: Write[]; a: Write[]; final: Record<string, unknown> }
  >;

  /** Where each unit lives: the paths kept on this box, at their START values. */
  const DESTINATIONS = {
    "the gateway (shared)": [],
    "the list on this box, windows shared": [HIDDEN, ORDER],
    "the windows on this box, list shared": [WINDOWS],
  } satisfies Record<string, (keyof typeof START)[]>;

  for (const [direction, scenario] of Object.entries(DIRECTIONS))
    for (const [destination, boxedPaths] of Object.entries(DESTINATIONS))
      test(`direction ${direction}, ${destination}: A's save keeps B's change`, async () => {
        const boxed = Object.fromEntries(
          boxedPaths.map((path) => [path, START[path]]),
        );
        const store = await realStore(
          `${direction}-${boxedPaths.length}-${boxedPaths[0] ?? "shared"}`,
          START,
          boxed,
        );
        // Both saves wait in the queue; A's was built before B's ran.
        const release = await holdQueue();
        const b = send(scenario.b, "b");
        const a = send(scenario.a, "a");
        await release();
        assert.deepEqual(await b, settled("b"));
        assert.deepEqual(await a, settled("a"));
        await drain();

        const final = scenario.final as Record<string, unknown>;
        const gateway = store.stored();
        const overrides = storedOverrides();
        for (const path of [HIDDEN, ORDER, WINDOWS] as const) {
          const onBox = (boxedPaths as string[]).includes(path);
          assert.deepEqual(
            onBox ? overrides?.[path] : gateway[path],
            final[path],
            `${path} where it lives`,
          );
          // The other side keeps what it had.
          if (onBox) assert.deepEqual(gateway[path], START[path], path);
          else assert.equal(overrides?.[path], undefined, path);
          assert.deepEqual(valueAtPath(getSettings(), path), final[path]);
        }
      });

  for (const [name, initial, entry, expected] of [
    [
      "a set",
      { [WINDOWS]: { [CLAUDE]: 150_000 } },
      { path: WINDOWS, key: GPT, value: 255_616 },
      { [CLAUDE]: 200_000, [GPT]: 255_616 },
    ],
    [
      "a clear",
      { [WINDOWS]: { [CLAUDE]: 150_000, [GPT]: 255_616 } },
      { path: WINDOWS, key: GPT, value: null },
      { [CLAUDE]: 200_000 },
    ],
  ] as const)
    test(`${name} of one window that waits in the queue keeps another box's newer window (AC6)`, async () => {
      const store = await realStore(`ac6-${name.slice(2)}`, initial);
      const release = await holdQueue();
      const pending = send([entry], "entry");
      // Another box changes Claude's window while this save waits.
      const foreign = {
        ...(initial[WINDOWS] as Record<string, number>),
        [CLAUDE]: 200_000,
      };
      store.foreign({ [WINDOWS]: foreign });
      assert.deepEqual(getSettings().models.compactionWindows, foreign);
      await release();
      assert.deepEqual(await pending, settled("entry"));
      await drain();
      assert.deepEqual(store.stored()[WINDOWS], expected);
      assert.deepEqual(getSettings().models.compactionWindows, expected);
    });

  for (const fallback of [false, true])
    test(`a queued Settings UI write of a uiOnly setting saves${fallback ? " after resolution goes inactive" : ""} (AC7)`, async () => {
      const port = fakePort();
      install(port.port);
      await drain();
      const cwd = join(DATA_DIR, "t1657-ui-cwd");
      mkdirSync(cwd, { recursive: true });
      cleanups.push(() => rmSync(cwd, { recursive: true, force: true }));
      const release = await holdQueue();
      const pending = send(
        [{ path: "permanentAssistant.workingDirectory", value: cwd }],
        "ui",
      );
      // The profile goes away before the queued save runs.
      if (fallback) port.set({ entries: new Map() });
      await release();
      assert.deepEqual(await pending, settled("ui"));
      await drain();
      assert.equal(
        JSON.parse(readFileSync(APP_SETTINGS_PATH, "utf8")).permanentAssistant
          .workingDirectory,
        cwd,
      );
      assert.equal(getSettings().permanentAssistant.workingDirectory, cwd);
      assert.deepEqual(
        port.writes,
        [],
        "a box setting never reaches the gateway",
      );
      // The same write with default options, as an agent's, is refused.
      assert.throws(
        () =>
          settingsPatchForWrites([
            { path: "permanentAssistant.workingDirectory", value: cwd },
          ]),
        /can only be changed in the Settings UI\./,
      );
    });

  for (const fallback of [false, true])
    test(`a queued Settings UI write out of range saves clamped${fallback ? " after resolution goes inactive" : ""} (Task-1661 D2)`, async () => {
      const port = fakePort();
      install(port.port);
      await drain();
      const release = await holdQueue();
      const pending = send(
        [{ path: "speechSynthesis.speed", value: 99 }],
        "clamp",
      );
      if (fallback) port.set({ entries: new Map() });
      await release();
      assert.deepEqual(await pending, settled("clamp"));
      await drain();
      assert.equal(getSettings().speechSynthesis.speed, 2);
      if (fallback) {
        assert.equal(
          JSON.parse(readFileSync(APP_SETTINGS_PATH, "utf8")).speechSynthesis
            .speed,
          2,
        );
        assert.deepEqual(port.writes, []);
      } else
        assert.deepEqual(port.writes, [
          [{ id: "speechSynthesis.speed", value: 2 }],
        ]);
      // The same write with default options, as an agent's, is refused.
      assert.throws(
        () =>
          settingsPatchForWrites([
            { path: "speechSynthesis.speed", value: 99 },
          ]),
        /speechSynthesis\.speed must be between 0\.5 and 2/,
      );
    });

  test("a wrong-kind Settings UI write is refused and writes nothing (Task-1661 D2)", async () => {
    const port = fakePort();
    install(port.port);
    await drain();
    // Refused while its patch is built, before it reaches the queue: one
    // stamped error and no settle.
    const answered = await send(
      [{ path: "memory.maxCards", value: "x" }],
      "kind",
    );
    assert.equal(answered.length, 1);
    assert.equal(answered[0]?.type, "error");
    assert.equal(answered[0]?.requestId, "kind");
    assert.match(String(answered[0]?.message), /memory\.maxCards/);
    await drain();
    assert.deepEqual(port.writes, []);
    assert.equal(existsSync(APP_SETTINGS_PATH), false);
  });

  /**
   * Task-1661: every converted Settings section saves by path. Another box
   * (B) changes one leaf at the gateway; this box's window (A), whose copy
   * still shows the old value, saves a different leaf of the same section.
   * Each destination is read back from disk: the reopened gateway store, this
   * box's `app.json` or its `box-overrides.json`.
   */
  describe("Task-1661 settings sections", () => {
    const SHARED: {
      section: string;
      initial: Record<string, unknown>;
      b: Record<string, unknown>;
      a: Write[];
    }[] = [
      {
        section: "appearance",
        initial: {
          "appearance.separatorAtTurnEnd": true,
          "appearance.turnStatsRow": true,
        },
        b: { "appearance.separatorAtTurnEnd": false },
        a: [{ path: "appearance.turnStatsRow", value: false }],
      },
      {
        section: "accountRouting",
        initial: {
          "accountRouting.fiveHourUsedThreshold": 90,
          "accountRouting.weeklyUsedThreshold": 95,
        },
        b: { "accountRouting.fiveHourUsedThreshold": 60 },
        a: [{ path: "accountRouting.weeklyUsedThreshold", value: 70 }],
      },
      {
        section: "speechSynthesis",
        initial: { "speechSynthesis.voice": "af_heart" },
        b: { "speechSynthesis.voice": "bm_lewis" },
        a: [{ path: "speechSynthesis.speed", value: 1.3 }],
      },
      {
        section: "memory and its processor slot",
        initial: { "memory.maxCards": 12 },
        b: { "memory.maxCards": 7 },
        a: [
          { path: "memory.processor.provider", value: "claude-sdk" },
          { path: "memory.processor.modelId", value: "t1661-memory" },
          { path: "memory.processor.credentialProfileId", value: "" },
          { path: "memory.processor.thinkingLevel", value: "low" },
        ],
      },
      {
        section: "peer-prompt limits",
        initial: { sessionPeerPromptMaxHops: 50 },
        b: { sessionPeerPromptMaxHops: 11 },
        a: [{ path: "sessionPeerPromptReminderLimit", value: 4 }],
      },
    ];

    /** The writes A's save sent to the gateway, pin removals as `""`. */
    const sentBy = (store: { port: { writes: Upsert[][] } }) =>
      Object.fromEntries(store.port.writes.flat().map((u) => [u.id, u.value]));

    for (const { section, initial, b, a } of SHARED)
      test(`${section}: a stale window's shared leaf keeps another box's newer one (gateway store)`, async () => {
        const store = await realStore(
          `t1661-${section.split(" ")[0]}`,
          initial,
        );
        store.foreign(b);
        assert.deepEqual(await send(a, "a"), settled("a"));
        await drain();
        const after = store.stored();
        for (const [path, value] of Object.entries(b))
          assert.deepEqual(after[path], value, path);
        const sent = sentBy(store);
        for (const write of a) {
          if (write.path.endsWith(".credentialProfileId")) continue;
          assert.deepEqual(after[write.path], write.value, write.path);
        }
        // Only A's own leaves travel, never B's.
        for (const path of Object.keys(b))
          assert.equal(path in sent, false, `${path} was sent by A`);
      });

    test("a box leaf of a mixed section lands in app.json and keeps another box's shared leaf", async () => {
      const store = await realStore("t1661-box-leaf", {
        "speechToText.enabled": true,
      });
      store.foreign({ "speechToText.enabled": false });
      assert.deepEqual(
        await send(
          [{ path: "speechToText.modelId", value: "t1661-parakeet" }],
          "box",
        ),
        settled("box"),
      );
      await drain();
      assert.equal(store.stored()["speechToText.enabled"], false);
      assert.equal(
        JSON.parse(readFileSync(APP_SETTINGS_PATH, "utf8")).speechToText
          .modelId,
        "t1661-parakeet",
      );
      assert.deepEqual(store.port.writes, [], "a box leaf never travels");
      assert.equal(getSettings().speechToText.enabled, false);
      assert.equal(getSettings().speechToText.modelId, "t1661-parakeet");
    });

    test("an overridden slot change lands in box-overrides.json and keeps another box's enabled switch", async () => {
      const slotStart = {
        "sessionNaming.provider": "claude",
        "sessionNaming.modelId": "t1661-before",
        "sessionNaming.thinkingLevel": "off",
      };
      const store = await realStore(
        "t1661-override",
        { ...slotStart, "sessionNaming.enabled": true },
        slotStart,
      );
      store.foreign({ "sessionNaming.enabled": false });
      assert.deepEqual(
        await send(
          [
            { path: "sessionNaming.provider", value: "openai-codex" },
            { path: "sessionNaming.modelId", value: "t1661-after" },
            { path: "sessionNaming.credentialProfileId", value: "" },
          ],
          "slot",
        ),
        settled("slot"),
      );
      await drain();
      const overrides = storedOverrides()!;
      assert.equal(overrides["sessionNaming.provider"], "openai-codex");
      assert.equal(overrides["sessionNaming.modelId"], "t1661-after");
      // The omitted level keeps the box's value.
      assert.equal(overrides["sessionNaming.thinkingLevel"], "off");
      assert.equal("sessionNaming.enabled" in overrides, false);
      const shared = store.stored();
      assert.equal(shared["sessionNaming.enabled"], false);
      assert.equal(shared["sessionNaming.modelId"], "t1661-before");
      assert.deepEqual(store.port.writes, [], "an overridden unit stays here");
      assert.equal(getSettings().sessionNaming.enabled, false);
      assert.equal(getSettings().sessionNaming.modelId, "t1661-after");
    });

    test("a save that waits in the queue keeps the leaf another box saved meanwhile", async () => {
      const store = await realStore("t1661-queued", {
        "pdfConversion.fallbackEnabled": true,
        "pdfConversion.timeoutMs": 120_000,
      });
      const release = await holdQueue();
      const pending = send(
        [{ path: "pdfConversion.timeoutMs", value: 45_000 }],
        "queued",
      );
      // B lands while A's save waits.
      store.foreign({ "pdfConversion.fallbackEnabled": false });
      await release();
      assert.deepEqual(await pending, settled("queued"));
      await drain();
      const after = store.stored();
      assert.equal(after["pdfConversion.fallbackEnabled"], false);
      assert.equal(after["pdfConversion.timeoutMs"], 45_000);
      assert.deepEqual(sentBy(store), { "pdfConversion.timeoutMs": 45_000 });
    });
  });

  /**
   * Task-1661 PR-B: a skill toggle writes one entry of `skills`, a box
   * setting kept in this box's `app.json`; a peer roster edit writes one row
   * by id (D1) of the shared roster, read back from the reopened gateway
   * store. A's save waits in the settings queue while B's lands, so it is
   * rebuilt against B's result when it runs.
   */
  describe("Task-1661 skills entries and peer rows", () => {
    const PEERS = "peerSpawnRuntimes";
    const row = (id: string, extra: Record<string, unknown> = {}) => ({
      id,
      relativeCost: "low",
      provider: CLAUDE_SDK_PROVIDER,
      modelId: `t1661-${id}`,
      thinkingLevel: "high",
      enabled: true,
      ...extra,
    });
    const peer = (key: string, value: unknown): Write => ({
      path: PEERS,
      key,
      value,
    });

    test("two windows turning different skills on or off both land in app.json", async () => {
      const store = await realStore("t1661-skills", {});
      await saveSettings({ skills: { "t1661-a": "on", "t1661-c": "off" } });
      const release = await holdQueue();
      // B turns b on; A, still showing only a and c, turns a off.
      const b = send([{ path: "skills", key: "t1661-b", value: "on" }], "b");
      const a = send([{ path: "skills", key: "t1661-a", value: "off" }], "a");
      await release();
      assert.deepEqual(await b, settled("b"));
      assert.deepEqual(await a, settled("a"));
      await drain();
      assert.deepEqual(
        JSON.parse(readFileSync(APP_SETTINGS_PATH, "utf8")).skills,
        { "t1661-a": "off", "t1661-c": "off", "t1661-b": "on" },
      );
      assert.deepEqual(store.port.writes, [], "a box setting never travels");
    });

    /** Another box (B) lands while A's row write waits in the queue. */
    async function queuedAgainstForeign(
      name: string,
      initial: unknown[],
      a: Write[],
      foreign: unknown[],
    ) {
      const store = await realStore(`t1661-peers-${name}`, {
        [PEERS]: initial,
      });
      const release = await holdQueue();
      const pending = send(a, "a");
      store.foreign({ [PEERS]: foreign });
      await release();
      assert.deepEqual(await pending, settled("a"));
      await drain();
      return store;
    }

    test("(i) a queued stale field edit keeps a row another box added", async () => {
      const store = await queuedAgainstForeign(
        "added",
        [row("x")],
        [peer("x", { description: "A's note" })],
        [row("x"), row("y")],
      );
      const expected = [row("x", { description: "A's note" }), row("y")];
      assert.deepEqual(store.stored()[PEERS], expected);
      assert.deepEqual(getSettings().peerSpawnRuntimes, expected);
    });

    test("(ii) a queued stale field edit of a row deleted elsewhere changes nothing", async () => {
      const store = await queuedAgainstForeign(
        "deleted",
        [row("x"), row("y")],
        [peer("y", { description: "A's note" })],
        [row("x")],
      );
      assert.deepEqual(store.stored()[PEERS], [row("x")]);
      assert.deepEqual(getSettings().peerSpawnRuntimes, [row("x")]);
    });

    test("(iii) a queued stale field edit keeps another box's switch of the same row", async () => {
      const store = await queuedAgainstForeign(
        "switched",
        [row("x")],
        [peer("x", { description: "A's note" })],
        [row("x", { enabled: false })],
      );
      assert.deepEqual(store.stored()[PEERS], [
        row("x", { enabled: false, description: "A's note" }),
      ]);
    });

    test("(iv) a queued stale model change writes the level its window shows, never another box's repair (exact pair)", async () => {
      const unknown = row("x", { thinkingLevel: "future-level" });
      // A's window shows X with the level this build does not know, and picks
      // model Y without a level: the tuple carries A's level verbatim.
      const store = await queuedAgainstForeign(
        "repaired",
        [unknown],
        [
          peer("x", {
            provider: CLAUDE_SDK_PROVIDER,
            modelId: "t1661-y",
            credentialProfileId: "",
            thinkingLevel: unknown.thinkingLevel,
          }),
        ],
        // B repairs X's level at the gateway meanwhile.
        [row("x")],
      );
      const expected = row("x", {
        modelId: "t1661-y",
        thinkingLevel: "future-level",
      });
      const [stored] = getSettings().peerSpawnRuntimes;
      assert.deepEqual(stored, expected);
      const reopened = (store.stored()[PEERS] as Record<string, unknown>[])[0]!;
      assert.equal(reopened.modelId, "t1661-y");
      assert.equal(reopened.thinkingLevel, "future-level");
      const options: AccountModelOption[] = [
        {
          provider: CLAUDE_SDK_PROVIDER,
          id: "t1661-y",
          name: "Y",
          reasoning: true,
          contextWindow: 200_000,
          credentialProfileId: "cp_t1661",
          accountName: "Personal",
        },
      ];
      // Never runnable on a pair nobody chose: {Y, high} would be.
      assert.match(
        String(peerRuntimeUnavailableReason(stored!, options)),
        /future-level/,
      );
      assert.equal(
        peerRuntimeUnavailableReason(
          { ...stored!, thinkingLevel: "high" },
          options,
        ),
        undefined,
      );
    });

    test("(v) a queued row write replays its key and value whole after this box's earlier one", async () => {
      const store = await realStore("t1661-peers-replay", {
        [PEERS]: [row("x"), row("z")],
      });
      // Both windows of this box wait in the queue; A's was built first.
      const release = await holdQueue();
      const b = send([peer("y", row("y"))], "b");
      const a = send(
        [peer("z", null), peer("x", row("x", { name: "A's X" }))],
        "a",
      );
      await release();
      assert.deepEqual(await b, settled("b"));
      assert.deepEqual(await a, settled("a"));
      await drain();
      const expected = [row("x", { name: "A's X" }), row("y")];
      assert.deepEqual(store.stored()[PEERS], expected);
      assert.deepEqual(getSettings().peerSpawnRuntimes, expected);
      assert.equal(existsSync(APP_SETTINGS_PATH), false, "shared, not boxed");
    });
  });
});
