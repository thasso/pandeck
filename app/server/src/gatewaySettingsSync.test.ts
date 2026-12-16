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
import { CLAUDE_SDK_PROVIDER } from "@assistant/shared";
import { settingDescriptor } from "@assistant/shared/settingsRegistry";
import { APP_SETTINGS_PATH } from "./appSettingsFile.ts";
import { DATA_DIR } from "./config.ts";
import {
  SHARED_SETTING_OFFLINE_TEXT,
  type GatewaySettingsPort,
  type GatewaySettingsView,
} from "./gatewaySettingsResolution.ts";
import { installGatewaySettings } from "./gatewaySettingsSync.ts";
import { subscribeIntegrationToolChanges } from "./integrationToolChanges.ts";
import type * as PermanentAssistant from "./permanentAssistant.ts";
import { getSettings } from "./settings.ts";
import {
  announceSettingsWritten,
  onSettingsChanged,
  saveSettings,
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
      async write(upserts: Upsert[]) {
        writes.push(upserts);
        if (control.refuse) throw new Error(control.refuse);
        if (control.echo === "during")
          control.push(Object.fromEntries(upserts.map((u) => [u.id, u.value])));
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

  test("(vi) a state-only notification runs no effect", async () => {
    const port = fakePort({ "permanentAssistant.modelId": "model-a" });
    install(port.port);
    heard.length = 0;
    port.set({ state: "stale" });
    await drain();
    assert.equal(rotations.mock.calls.length, 0);
    assert.deepEqual(heard, []);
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
      assert.deepEqual(JSON.parse(readFileSync(OVERRIDES_PATH, "utf8")), {
        v: 1,
        overrides: {
          "permanentAssistant.credentialProfileId": "",
          "permanentAssistant.name": "Box name",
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
    await saveSettings(
      settingsPatchForWrites([
        { path: "permanentAssistant.credentialProfileId", value: "" },
      ]),
    );
    assert.deepEqual(port.writes, []);
    assert.deepEqual(JSON.parse(readFileSync(OVERRIDES_PATH, "utf8")), {
      v: 1,
      overrides: { "permanentAssistant.credentialProfileId": "" },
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
