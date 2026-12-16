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
});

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
