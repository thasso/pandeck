import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, describe, test, vi } from "vitest";
import {
  SETTINGS_REGISTRY,
  settingDescriptor,
  valueAtPath,
} from "@assistant/shared/settingsRegistry";
import {
  peerRuntimeUnavailableReason,
  type AccountModelOption,
  type AppSettings,
  type ServerMessage,
} from "@assistant/shared";
import type { ScheduleTiming } from "@assistant/shared/schedules";
import { DATA_DIR } from "./config.ts";
import { setStateChangeSink } from "./db/changeSet.ts";
import { closeDb, getDb } from "./db/index.ts";
import { scheduleStore } from "./db/scheduleStore.ts";
import { subscribeIntegrationToolChanges } from "./integrationToolChanges.ts";
import { APP_SETTINGS_PATH, readStoredAppSettings } from "./appSettingsFile.ts";
import { getSettings } from "./settings.ts";
import {
  IntegrationRefusal,
  installRemoteIntegrationPort,
  type IntegrationStatus,
} from "./remoteIntegrations.ts";
import { listSettingsModelSlots } from "./settingsModelSlots.ts";
import {
  announceSettingsWritten,
  INTEGRATION_PATCH_FIELDS,
  onSettingsChanged,
  saveSettings,
  saveSettingsUpdate,
  settingsPatchForWrites,
  type SettingsChange,
} from "./settingsService.ts";

/** Dotted paths of every leaf in a settings object; arrays are leaves. */
function leafPaths(value: unknown, prefix = ""): string[] {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    return prefix ? [prefix] : [];
  return Object.entries(value).flatMap(([key, child]) =>
    leafPaths(child, prefix ? `${prefix}.${key}` : key),
  );
}

function valueAt(root: unknown, path: string): unknown {
  return path
    .split(".")
    .reduce<unknown>(
      (node, key) =>
        node && typeof node === "object"
          ? (node as Record<string, unknown>)[key]
          : undefined,
      root,
    );
}

/**
 * Current settings with every optional field filled in, since defaults leave
 * them out: the slots' account pins (`listSettingsModelSlots` is tested to
 * list every slot) and Confluence's client-mode `credentialStore`.
 */
function populatedSettings(): AppSettings {
  const settings = structuredClone(getSettings());
  for (const { slot } of listSettingsModelSlots(settings))
    slot.credentialProfileId = "cp_fixture";
  settings.confluence.credentialStore = "gateway";
  return settings;
}

describe("registry coverage", () => {
  test("every leaf the Settings page receives has a descriptor", () => {
    const settings = populatedSettings();
    const covered = (leaf: string) =>
      SETTINGS_REGISTRY.some(
        (d) =>
          d.path === leaf ||
          d.configuredBy === leaf ||
          ((d.value?.kind === "json" || d.access === "readonly") &&
            leaf.startsWith(`${d.path}.`)),
      );
    assert.deepEqual(
      leafPaths(settings).filter((leaf) => !covered(leaf)),
      [],
      "add a descriptor to app/shared/settingsRegistry.ts",
    );
  });

  test("every descriptor points at something real", () => {
    const settings = populatedSettings();
    for (const d of SETTINGS_REGISTRY) {
      const [section = "", ...rest] = d.path.split(".");
      const integration = Object.hasOwn(INTEGRATION_PATCH_FIELDS, section)
        ? (INTEGRATION_PATCH_FIELDS as Record<string, Record<string, true>>)[
            section
          ]
        : undefined;
      if (d.configuredBy)
        assert.equal(
          typeof valueAt(settings, d.configuredBy),
          "boolean",
          `${d.path} configuredBy ${d.configuredBy}`,
        );
      if (d.clearWith)
        assert.ok(integration?.[d.clearWith], `${d.path} clearWith`);
      if (d.access === "oauth") continue;
      if (integration && d.access !== "readonly") {
        assert.ok(integration[rest.join(".")], `${d.path} is a patch field`);
        continue;
      }
      if (d.access === "secret") continue;
      assert.notEqual(valueAt(settings, d.path), undefined, d.path);
    }
  });

  test("the shared integration sections are the server's integration writers", async () => {
    const { INTEGRATION_SETTINGS_SECTIONS } =
      await import("@assistant/shared/settingsRegistry");
    assert.deepEqual(
      [...INTEGRATION_SETTINGS_SECTIONS].sort(),
      Object.keys(INTEGRATION_PATCH_FIELDS).sort(),
    );
  });

  test("every integration patch field is written by some descriptor", () => {
    for (const [section, fields] of Object.entries(INTEGRATION_PATCH_FIELDS)) {
      for (const field of Object.keys(fields)) {
        const path = `${section}.${field}`;
        const byPath = settingDescriptor(path);
        const byClear = SETTINGS_REGISTRY.some(
          (d) => d.path.startsWith(`${section}.`) && d.clearWith === field,
        );
        assert.ok(
          (byPath && byPath.access !== "readonly") || byClear,
          `${path} has no descriptor`,
        );
      }
    }
  });
});

describe("settingsPatchForWrites", () => {
  test("a leaf write carries the rest of its section", () => {
    const current = getSettings();
    const patch = settingsPatchForWrites(
      [{ path: "sessionNaming.enabled", value: false }],
      current,
    );
    assert.deepEqual(patch.sessionNaming, {
      ...current.sessionNaming,
      enabled: false,
    });
  });

  test("several writes to one section combine", () => {
    const patch = settingsPatchForWrites([
      { path: "worktrees.namingAgent.provider", value: "pi" },
      { path: "worktrees.namingAgent.modelId", value: "model-x" },
    ]);
    assert.equal(patch.worktrees?.namingAgent?.provider, "pi");
    assert.equal(patch.worktrees?.namingAgent?.modelId, "model-x");
  });

  test("an empty optional field is removed", () => {
    const current = getSettings();
    current.commitAgent.credentialProfileId = "cp_x";
    const patch = settingsPatchForWrites(
      [{ path: "commitAgent.credentialProfileId", value: "" }],
      current,
    );
    assert.equal("credentialProfileId" in patch.commitAgent!, false);
  });

  test("top-level settings are written as is", () => {
    const patch = settingsPatchForWrites([
      { path: "projectsRoot", value: "/srv/projects" },
      { path: "skills", value: { notes: "on" } },
    ]);
    assert.equal(patch.projectsRoot, "/srv/projects");
    assert.deepEqual(patch.skills, { notes: "on" });
  });

  test("integration writes become patch fields; null clears a secret", () => {
    const patch = settingsPatchForWrites([
      { path: "github.defaultOwner", value: "thasso" },
      { path: "github.token", value: null },
      { path: "google.connection", value: null },
    ]);
    assert.deepEqual(patch.github, {
      defaultOwner: "thasso",
      clearToken: true,
    });
    assert.deepEqual(patch.google, { clearTokens: true });
    assert.deepEqual(
      settingsPatchForWrites([{ path: "slack.connection", value: null }]).slack,
      { disconnect: true },
    );
  });

  test("refuses what cannot be written", () => {
    const refuse = (path: string, value: unknown, pattern: RegExp) =>
      assert.throws(() => settingsPatchForWrites([{ path, value }]), pattern);
    refuse("nope.never", true, /Unknown setting: nope\.never/);
    refuse("jira.jiraHost", "x", /read-only: Set in the deployment config/);
    refuse("google.connection", true, /connected through the browser/);
    refuse("memory.maxCards", 99, /memory\.maxCards must be between 1 and 32/);
    refuse("worktrees.defaultMergeStrategy", "octopus", /must be one of/);
    refuse("peerSpawnRuntimes", "oops", /peerSpawnRuntimes must be an array/);
  });

  test("synthesis settings validate named voices and normalize persisted bounds", async () => {
    const before = getSettings().speechSynthesis;
    try {
      assert.equal(before.voice, "af_heart");
      assert.equal(before.numThreads, 8);
      assert.throws(
        () =>
          settingsPatchForWrites([
            { path: "speechSynthesis.voice", value: "unknown" },
          ]),
        /must be one of/,
      );
      assert.throws(
        () =>
          settingsPatchForWrites([{ path: "speechSynthesis.speed", value: 0 }]),
        /must be between/,
      );
      await saveSettings(
        settingsPatchForWrites([
          { path: "speechSynthesis.voice", value: "bm_lewis" },
          { path: "speechSynthesis.speed", value: 1.2 },
        ]),
      );
      assert.equal(getSettings().speechSynthesis.voice, "bm_lewis");
      assert.equal(getSettings().speechSynthesis.speed, 1.2);
      await saveSettings({
        speechSynthesis: {
          ...before,
          voice: "bad",
          speed: 99,
          numThreads: 99,
          idleShutdownSeconds: -1,
        },
      });
      assert.deepEqual(getSettings().speechSynthesis, {
        ...before,
        voice: "af_heart",
        speed: 2,
        numThreads: 32,
        idleShutdownSeconds: 0,
      });
    } finally {
      await saveSettings({ speechSynthesis: before });
    }
  });

  test("conversation settings have bounded registry writes and normalized persistence", async () => {
    const before = getSettings().speechConversation;
    try {
      assert.equal(before.numThreads, 4);
      assert.equal(before.endpointSilenceSeconds, 1.2);
      assert.throws(
        () =>
          settingsPatchForWrites([
            { path: "speechConversation.endpointSilenceSeconds", value: 0 },
          ]),
        /must be between/,
      );
      await saveSettings(
        settingsPatchForWrites([
          { path: "speechConversation.endpointSilenceSeconds", value: 1.8 },
        ]),
      );
      assert.equal(
        getSettings().speechConversation.endpointSilenceSeconds,
        1.8,
      );
      await saveSettings({
        speechConversation: {
          ...before,
          modelId: "  streaming  ",
          numThreads: 99,
          idleShutdownSeconds: -1,
          endpointSilenceSeconds: 99,
        },
      });
      assert.deepEqual(getSettings().speechConversation, {
        ...before,
        modelId: "streaming",
        numThreads: 32,
        idleShutdownSeconds: 0,
        endpointSilenceSeconds: 5,
      });
    } finally {
      await saveSettings({ speechConversation: before });
    }
  });

  test("schedule settings default, have bounded registry writes and normalized persistence", async () => {
    const before = getSettings().schedules;
    try {
      assert.deepEqual(before, {
        graceWindowMinutes: 60,
        cardlessLimit: 10,
        paused: false,
      });
      assert.throws(
        () =>
          settingsPatchForWrites([
            { path: "schedules.graceWindowMinutes", value: 1441 },
          ]),
        /must be between/,
      );
      await saveSettings(
        settingsPatchForWrites([{ path: "schedules.paused", value: true }]),
      );
      assert.deepEqual(getSettings().schedules, { ...before, paused: true });
      // Projected from the schedule store; the file keeps the rest only.
      assert.equal(scheduleStore.paused(), true);
      assert.deepEqual(readStoredAppSettings().schedules, {
        graceWindowMinutes: 60,
        cardlessLimit: 10,
      });
      await saveSettings({
        schedules: {
          graceWindowMinutes: -5,
          cardlessLimit: 500,
          paused: false,
        },
      });
      assert.deepEqual(getSettings().schedules, {
        graceWindowMinutes: 0,
        cardlessLimit: 100,
        paused: false,
      });
    } finally {
      await saveSettings({ schedules: before });
    }
  });

  test("a malformed vocabulary is refused before it can erase the current one", async () => {
    const vocabulary = [{ from: "pan deck", to: "Pandeck" }];
    await saveSettings(
      settingsPatchForWrites([
        { path: "speechToText.vocabulary", value: vocabulary },
      ]),
    );
    const refuse = (value: unknown, pattern: RegExp) =>
      assert.throws(
        () =>
          settingsPatchForWrites([{ path: "speechToText.vocabulary", value }]),
        pattern,
      );
    refuse("not an array", /vocabulary must be an array/);
    refuse([{ from: "a", to: 1 }], /vocabulary\[0\]\.to must be a string/);
    refuse(["a"], /vocabulary\[0\] must be an object/);
    refuse(
      Array.from({ length: 201 }, () => ({ from: "a", to: "b" })),
      /at most 200 entries/,
    );
    assert.deepEqual(getSettings().speechToText.vocabulary, vocabulary);
  });
});

test("working directory changes validate before persistence and rotate the PA", async () => {
  const pa = await import("./permanentAssistant.ts");
  const rotate = vi
    .spyOn(pa, "rotatePermanentAssistantSession")
    .mockResolvedValue();
  const before = getSettings().permanentAssistant;
  const cwd = join(DATA_DIR, "pa-settings-cwd");
  mkdirSync(cwd, { recursive: true });
  try {
    for (const workingDirectory of ["relative", join(cwd, "missing")]) {
      await assert.rejects(
        saveSettings({ permanentAssistant: { ...before, workingDirectory } }),
        /working directory.*(absolute path|existing directory)/,
      );
      assert.equal(
        getSettings().permanentAssistant.workingDirectory,
        before.workingDirectory,
      );
    }
    assert.equal(rotate.mock.calls.length, 0);
    await saveSettings({
      permanentAssistant: { ...before, workingDirectory: cwd },
    });
    assert.equal(getSettings().permanentAssistant.workingDirectory, cwd);
    assert.equal(rotate.mock.calls.length, 1);
    await saveSettings({
      permanentAssistant: getSettings().permanentAssistant,
    });
    assert.equal(rotate.mock.calls.length, 1);
    await saveSettings({
      permanentAssistant: {
        ...getSettings().permanentAssistant,
        workingDirectory: `${cwd}/../pa-settings-cwd/`,
      },
    });
    assert.equal(getSettings().permanentAssistant.workingDirectory, cwd);
    assert.equal(rotate.mock.calls.length, 1, "cosmetic paths do not rotate");
    assert.throws(
      () =>
        settingsPatchForWrites([
          { path: "permanentAssistant.workingDirectory", value: cwd },
        ]),
      /Settings UI/,
    );
    await saveSettings({
      permanentAssistant: { ...before, workingDirectory: "" },
    });
    assert.equal(getSettings().permanentAssistant.workingDirectory, "");
    assert.equal(rotate.mock.calls.length, 2);
  } finally {
    rotate.mockRestore();
    rmdirSync(cwd);
  }
});

test("a vanished cwd does not block UI profile edits, agent edits or account-delete unpinning", async () => {
  const pa = await import("./permanentAssistant.ts");
  const rotate = vi
    .spyOn(pa, "rotatePermanentAssistantSession")
    .mockResolvedValue();
  const { createCredentialProfile, deleteCredentialProfile } =
    await import("./credentialProfiles.ts");
  const { clearProfilePins } = await import("./credentialProfileUsage.ts");
  const before = getSettings().permanentAssistant;
  const account = createCredentialProfile({
    provider: "claude",
    name: "Vanished cwd account",
  });
  const cwd = join(DATA_DIR, "pa-vanished-cwd");
  mkdirSync(cwd, { recursive: true });
  try {
    await saveSettings({
      permanentAssistant: {
        ...before,
        credentialProfileId: account.id,
        workingDirectory: cwd,
      },
    });
    rmdirSync(cwd);
    await saveSettings({
      permanentAssistant: {
        ...getSettings().permanentAssistant,
        name: "Updated by UI",
      },
    });
    await saveSettings(
      settingsPatchForWrites([
        {
          path: "permanentAssistant.additionalInstructions",
          value: "Updated by agent",
        },
      ]),
    );
    assert.equal(getSettings().permanentAssistant.workingDirectory, cwd);
    deleteCredentialProfile(account.id);
    await clearProfilePins(account.id);
    assert.equal(
      getSettings().permanentAssistant.credentialProfileId,
      undefined,
    );
  } finally {
    await saveSettings({ permanentAssistant: before });
    rotate.mockRestore();
  }
});

describe("saveSettings", () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    while (cleanups.length) cleanups.pop()?.();
  });

  test("persists an app section before its first await", async () => {
    // First run's conditional naming (`onboarding.ts`) reads the stored name
    // and writes in one synchronous step; it relies on exactly this.
    const before = getSettings().sessionStatus;
    const next = {
      ...before,
      thinkingLevel: before.thinkingLevel === "high" ? "low" : "high",
    } as const;
    const pending = saveSettings({ sessionStatus: next });
    assert.deepEqual(readStoredAppSettings().sessionStatus, next);
    await pending;
    await saveSettings({ sessionStatus: before });
  });

  test("saving Google's toggle tells live sessions their tools changed (Task-1575 AC2)", async () => {
    const before = getSettings().google.enabled;
    let changes = 0;
    cleanups.push(subscribeIntegrationToolChanges(() => changes++));
    await saveSettings({ google: { enabled: !before } });
    assert.equal(changes, 1);
    assert.equal(getSettings().google.enabled, !before);
    await saveSettings({ google: { enabled: before } });
    assert.equal(changes, 2);
  });

  test("a failing effect or listener skips nothing after it", async () => {
    cleanups.push(
      subscribeIntegrationToolChanges(() => {
        throw new Error("subscriber failure");
      }),
    );
    cleanups.push(
      onSettingsChanged(() => {
        throw new Error("listener failure");
      }),
    );
    const heard: SettingsChange[] = [];
    cleanups.push(onSettingsChanged((change) => heard.push(change)));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    cleanups.push(() => vi.restoreAllMocks());

    await assert.rejects(
      saveSettings({ brave: { enabled: true } }),
      /Settings saved, but updating session tools failed: subscriber failure/,
    );
    assert.equal(getSettings().brave.enabled, true);
    assert.deepEqual(heard, [{ sections: ["brave"] }]);
  });

  test("a failed write throws its own error after announcing what landed", async () => {
    const appearance = getSettings().appearance;
    const heard: SettingsChange[] = [];
    cleanups.push(onSettingsChanged((change) => heard.push(change)));
    // A directory where the Brave file belongs makes every full read throw.
    // Whatever file was there is moved aside and put back afterwards.
    const bravePath = join(DATA_DIR, "settings", "brave.json");
    const saved = `${bravePath}.test-saved`;
    const hadFile = existsSync(bravePath);
    if (hadFile) renameSync(bravePath, saved);
    mkdirSync(bravePath, { recursive: true });
    try {
      await assert.rejects(
        saveSettings({
          appearance: { ...appearance, separatorAtTurnEnd: false },
          brave: { enabled: true },
        }),
        (err: Error) =>
          !err.message.startsWith("Settings saved") &&
          /Brave config/.test(err.message),
      );
    } finally {
      rmdirSync(bravePath);
      if (hadFile) renameSync(saved, bravePath);
    }
    // `updateSettings` persisted appearance, then threw re-reading the broken
    // Brave file, so the Brave writer never ran: appearance alone is announced.
    assert.deepEqual(heard, [{ sections: ["appearance"] }]);
    assert.equal(getSettings().appearance.separatorAtTurnEnd, false);
  });

  test("an async writer is awaited: nothing is announced until it settles, and its rejection throws after the announcement", async () => {
    let settle!: {
      resolve(s: IntegrationStatus): void;
      reject(e: Error): void;
    };
    cleanups.push(
      installRemoteIntegrationPort({
        set: () =>
          new Promise<IntegrationStatus>((resolve, reject) => {
            settle = { resolve, reject };
          }),
        clear: () => Promise.resolve(),
        status: () => Promise.resolve({ connected: false }),
      }),
    );
    const heard: SettingsChange[] = [];
    cleanups.push(onSettingsChanged((change) => heard.push(change)));
    let done = false;
    const saving = saveSettings({
      jira: { atlassianToken: "fake-deferred-token" },
    }).finally(() => {
      done = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(done, false);
    assert.deepEqual(heard, []);
    settle.resolve({
      connected: true,
      site: "example.atlassian.net",
      email: "",
    });
    const settings = await saving;
    assert.deepEqual(heard, [{ sections: ["jira"] }]);
    assert.equal(settings.jira.credentialStore, "gateway");
    assert.equal(settings.jira.atlassianTokenConfigured, true);

    const failing = saveSettings({ jira: { atlassianToken: "fake-again" } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(heard.length, 1);
    settle.reject(new IntegrationRefusal("vault_locked"));
    await assert.rejects(
      failing,
      /^Error: Jira: the gateway's vault is locked\.$/,
    );
    assert.deepEqual(heard, [{ sections: ["jira"] }, { sections: ["jira"] }]);
  });

  test("announcing a write made elsewhere reaches every listener", async () => {
    const heard: SettingsChange[] = [];
    cleanups.push(onSettingsChanged((change) => heard.push(change)));
    await announceSettingsWritten(["brave"]);
    assert.deepEqual(heard, [{ sections: ["brave"] }]);
  });

  test("persists, then tells every listener which sections changed", async () => {
    const heard: SettingsChange[] = [];
    const stop = onSettingsChanged((change) => heard.push(change));
    try {
      await saveSettings(
        settingsPatchForWrites([
          { path: "appearance.turnStatsRow", value: false },
          { path: "brave.apiKey", value: "brave-key" },
        ]),
      );
    } finally {
      stop();
    }
    const settings = getSettings();
    assert.equal(settings.appearance.turnStatsRow, false);
    assert.equal(settings.brave.apiKeyConfigured, true);
    assert.deepEqual(heard, [{ sections: ["appearance", "brave"] }]);
  });
});

/**
 * Task-1656 locally: the updater runs synchronously in the call and its
 * writes persist before the first `await`, as `saveSettings` does.
 */
describe("saveSettingsUpdate without a gateway", () => {
  const cleanups: Array<() => unknown> = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()?.();
  });

  /** The settings file's bytes, `undefined` when there is none. */
  const fileBytes = () =>
    existsSync(APP_SETTINGS_PATH)
      ? readFileSync(APP_SETTINGS_PATH, "utf8")
      : undefined;

  function listen(): SettingsChange[] {
    const heard: SettingsChange[] = [];
    cleanups.push(onSettingsChanged((change) => heard.push(change)));
    return heard;
  }

  /** An account that serves the slot below, removed afterwards. */
  async function account(name: string) {
    const profiles = await import("./credentialProfiles.ts");
    const profile = profiles.createCredentialProfile({
      name,
      provider: "openai-codex",
    });
    cleanups.push(() => {
      if (profiles.credentialProfileSummaryById(profile.id))
        profiles.deleteCredentialProfile(profile.id);
    });
    return {
      id: profile.id,
      remove: () => profiles.deleteCredentialProfile(profile.id),
    };
  }

  test("T4a an account's pins are cleared before the first await and reported", async () => {
    const { clearProfilePins } = await import("./credentialProfileUsage.ts");
    const pinned = await account("T4a account");
    const before = getSettings().commitAgent;
    cleanups.push(() => saveSettings({ commitAgent: before }));
    await saveSettings({
      commitAgent: {
        provider: "github-copilot",
        modelId: "gpt-4.1",
        thinkingLevel: "off",
        credentialProfileId: pinned.id,
      },
    });
    assert.equal(getSettings().commitAgent.credentialProfileId, pinned.id);
    pinned.remove();
    const heard = listen();
    const pending = clearProfilePins(pinned.id);
    assert.equal(
      valueAt(readStoredAppSettings(), "commitAgent.credentialProfileId"),
      undefined,
      "cleared before the first await",
    );
    const cleared = await pending;
    assert.deepEqual(
      cleared.map((slot) => slot.key),
      ["commitAgent"],
    );
    assert.equal(getSettings().commitAgent.credentialProfileId, undefined);
    assert.deepEqual(heard, [{ sections: ["commitAgent"] }]);
  });

  test("T4b nothing pinned: no write, no announcement, nothing reported", async () => {
    const { clearProfilePins } = await import("./credentialProfileUsage.ts");
    const unpinned = await account("T4b account");
    const file = fileBytes();
    const heard = listen();
    assert.deepEqual(await clearProfilePins(unpinned.id), []);
    assert.equal(fileBytes(), file);
    assert.deepEqual(heard, []);
  });

  test("T4c the updater runs in the call against current sections; its throw rejects with nothing written", async () => {
    const before = getSettings().appearance.turnStatsRow;
    cleanups.push(() =>
      saveSettings(
        settingsPatchForWrites([
          { path: "appearance.turnStatsRow", value: before },
        ]),
      ),
    );
    const seen: boolean[] = [];
    const pending = saveSettingsUpdate((current) => {
      seen.push(current.appearance.turnStatsRow);
      return {
        writes: [
          {
            path: "appearance.turnStatsRow",
            value: !current.appearance.turnStatsRow,
          },
        ],
        result: "saved",
      };
    });
    assert.deepEqual(seen, [before], "evaluated synchronously, once");
    assert.equal(
      valueAt(readStoredAppSettings(), "appearance.turnStatsRow"),
      !before,
      "persisted before the first await",
    );
    assert.equal(await pending, "saved");
    assert.deepEqual(seen, [before]);

    const file = fileBytes();
    const heard = listen();
    let failing: Promise<unknown> | undefined;
    assert.doesNotThrow(() => {
      failing = saveSettingsUpdate(() => {
        throw new Error("updater failed");
      });
    });
    await assert.rejects(failing!, /updater failed/);
    assert.equal(fileBytes(), file);
    assert.deepEqual(heard, []);
  });

  test("T4d a valid write followed by an invalid one rejects with nothing written", async () => {
    const before = getSettings().appearance.turnStatsRow;
    const file = fileBytes();
    const heard = listen();
    await assert.rejects(
      saveSettingsUpdate(() => ({
        writes: [
          { path: "appearance.turnStatsRow", value: !before },
          { path: "appearance.noSuchSetting", value: true },
        ],
        result: "invalid",
      })),
      /Unknown setting: appearance.noSuchSetting/,
    );
    assert.equal(fileBytes(), file);
    assert.equal(getSettings().appearance.turnStatsRow, before);
    assert.deepEqual(heard, []);
  });
});

test("a write reaches every connected viewer, not only the writer", async () => {
  const { hub } = await import("./hub.ts");
  const changes: SettingsChange[][] = [[], []];
  const viewers = changes.map((heard) => ({
    send: () => {},
    settingsChanged: (change: SettingsChange) => heard.push(change),
  }));
  for (const viewer of viewers) hub.register(viewer);
  try {
    await saveSettings({
      browserTools: { headed: true, rawMcpEnabled: false },
    });
  } finally {
    for (const viewer of viewers) hub.unregister(viewer);
  }
  assert.deepEqual(changes, [
    [{ sections: ["browserTools"] }],
    [{ sections: ["browserTools"] }],
  ]);
});

test("models an account's Test discovers reach every client", async () => {
  const { hub } = await import("./hub.ts");
  const { Connection } = await import("./connection.ts");
  const {
    createCredentialProfile,
    deleteCredentialProfile,
    patchOpenAiCompatibleEndpoint,
    testOpenAiCompatibleProfile,
  } = await import("./credentialProfiles.ts");
  const { id } = createCredentialProfile({
    name: "Discovery",
    provider: "openai-compatible",
  });
  patchOpenAiCompatibleEndpoint(id, { baseUrl: "http://models.invalid/v1" });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = vi.fn(
    async () =>
      new Response(JSON.stringify({ data: [{ id: "new-model" }] }), {
        status: 200,
      }),
  ) as typeof fetch;
  const sent: ServerMessage[][] = [[], []];
  const connections = sent.map((messages) => {
    const connection = new Connection({
      OPEN: 1,
      readyState: 1,
      send: (raw: string) => messages.push(JSON.parse(raw) as ServerMessage),
    } as unknown as ConstructorParameters<typeof Connection>[0]);
    hub.register(connection);
    return connection;
  });
  try {
    await testOpenAiCompatibleProfile(id);
  } finally {
    globalThis.fetch = originalFetch;
    for (const connection of connections) connection.dispose();
    deleteCredentialProfile(id);
  }
  for (const messages of sent) {
    const models = messages.filter((m) => m.type === "models").at(-1);
    assert.ok(models?.type === "models", "every client got a model list");
    assert.ok(
      models.models.some(
        (model) => model.provider === id && model.id === "new-model",
      ),
    );
  }
});

describe("the settings message checks come from the registry", () => {
  test("every json setting has a deep check, and every deep check a setting", async () => {
    const { JSON_SETTING_VALIDATORS } =
      await import("./validateClientMessage.ts");
    const jsonPaths = SETTINGS_REGISTRY.filter(
      (d) => d.access === "value" && d.value?.kind === "json",
    )
      .map((d) => d.path)
      .sort();
    assert.deepEqual(Object.keys(JSON_SETTING_VALIDATORS).sort(), jsonPaths);
  });

  test("every JSON setting's representative legitimate shape stays within eight levels", async () => {
    const { JSON_SETTING_VALIDATORS } =
      await import("./validateClientMessage.ts");
    const shapes: Record<string, unknown> = {
      "models.hidden": ["anthropic:claude"],
      "models.order": ["anthropic:claude"],
      "models.compactionWindows": { "claude-sdk:opus": 400_000 },
      "claudeSdk.aliasVersions": { opus: "claude-opus-5-5" },
      "speechToText.vocabulary": [{ from: "colour", to: "color" }],
      skills: { notes: "on" },
      peerSpawnRuntimes: [{ id: "runtime", modelId: "model" }],
    };
    const depth = (value: unknown, level = 1): number =>
      value !== null && typeof value === "object"
        ? Math.max(
            level,
            ...Object.values(value).map((child) => depth(child, level + 1)),
          )
        : 0;
    const jsonSettings = SETTINGS_REGISTRY.filter(
      (descriptor) =>
        descriptor.access === "value" && descriptor.value?.kind === "json",
    );
    assert.deepEqual(
      Object.keys(shapes).sort(),
      jsonSettings.map((d) => d.path).sort(),
    );
    for (const descriptor of jsonSettings) {
      const value = shapes[descriptor.path];
      assert.equal(
        JSON_SETTING_VALIDATORS[descriptor.path]?.(value),
        null,
        descriptor.path,
      );
      assert.ok(depth(value) <= 8, descriptor.path);
    }
  });

  test("checks kinds the registry declares, including ones the old list missed", async () => {
    const { appSettingsPatchError } =
      await import("./validateClientMessage.ts");
    const cases: Array<[unknown, string | null]> = [
      [
        { worktrees: { namingAgent: "x" } },
        "patch.worktrees.namingAgent must be an object",
      ],
      [
        { worktrees: { namingAgent: { provider: 1 } } },
        "patch.worktrees.namingAgent.provider must be a string",
      ],
      [
        { sessionNaming: { credentialProfileId: 7 } },
        "patch.sessionNaming.credentialProfileId must be a string",
      ],
      [
        { backgroundWork: { ownerSessionCap: "many" } },
        "patch.backgroundWork.ownerSessionCap must be a finite number",
      ],
      [{ memory: "on" }, "patch.memory must be an object"],
      [{ skills: { notes: "ON" } }, 'patch.skills.notes must be "on" or "off"'],
      [
        { speechToText: { vocabulary: [{ from: "a", to: 1 }] } },
        "patch.speechToText.vocabulary[0].to must be a string",
      ],
      [
        { peerSpawnRuntimes: "oops" },
        "patch.peerSpawnRuntimes must be an array",
      ],
      [
        { models: { hidden: [1] } },
        "patch.models.hidden must be a string array",
      ],
      [
        { models: { compactionWindows: { "claude-sdk:opus": 0 } } },
        "patch.models.compactionWindows.claude-sdk:opus must be a positive whole number of tokens",
      ],
      [
        { models: { compactionWindows: { opus: 400_000 } } },
        'patch.models.compactionWindows.opus must be a model key ("provider:modelId")',
      ],
      // Bounds and vocabularies stay with the normalizers, which clamp.
      [{ backgroundWork: { ownerSessionCap: 10_000 } }, null],
      [{ worktrees: { defaultMergeStrategy: "octopus" } }, null],
      // A read-only projection echoed back must still be its kind.
      [
        { profile: { effectiveTimeZone: 3 } },
        "patch.profile.effectiveTimeZone must be a string",
      ],
      [{ profile: { effectiveTimeZone: "UTC" } }, null],
    ];
    for (const [patch, expected] of cases)
      assert.equal(
        appSettingsPatchError(patch),
        expected,
        JSON.stringify(patch),
      );
  });
});

describe("Pause all through saveSettings", () => {
  const DEC1 = Date.parse("2026-12-01T09:00:00Z");
  const DEC2 = DEC1 + 24 * 60 * 60_000;
  const DAILY: ScheduleTiming = {
    kind: "daily",
    time: "09:00",
    timeZone: "UTC",
  };
  const cleanups: Array<() => void> = [];
  afterEach(async () => {
    while (cleanups.length) cleanups.pop()?.();
    vi.useRealTimers();
    vi.restoreAllMocks();
    // Back to defaults, then no row: the next read starts it unpaused.
    await saveSettings({
      schedules: { graceWindowMinutes: 60, cardlessLimit: 10, paused: false },
    });
    getDb().exec(
      "DELETE FROM schedule_occurrences; DELETE FROM schedules; DELETE FROM schedule_pause;",
    );
  });

  /** Dec 2 09:00 due and unticked, Dec 1 claimed and owed; now 09:00:15. */
  function dueWithOwed(): { id: string; owedId: string } {
    vi.useFakeTimers({ toFake: ["Date"] });
    getDb().exec(
      "DELETE FROM schedule_occurrences; DELETE FROM schedules; DELETE FROM schedule_pause;",
    );
    const { id } = scheduleStore.create(
      {
        name: "Daily check",
        prompt: "Check CI",
        timing: DAILY,
        target: { kind: "session", sessionId: "settings-target" },
        createdBy: { kind: "user" },
      },
      DEC1 - 60_000,
    );
    const owedId = scheduleStore.claimDue(id, DEC1, { graceMs: 3_600_000 })
      .claimed!.id;
    vi.setSystemTime(DEC2 + 15_000);
    return { id, owedId };
  }

  function states(id: string): string[] {
    return scheduleStore
      .history(id)
      .map((o) => `${new Date(o.dueAtMs).toISOString()} ${o.state}`);
  }

  /** Announcements, schedules topic reports and claims while it runs. */
  function record() {
    const heard = {
      sections: [] as SettingsChange[],
      reports: 0,
      claims: [] as string[],
    };
    cleanups.push(onSettingsChanged((change) => heard.sections.push(change)));
    const previous = setStateChangeSink((topic, ids) => {
      if (topic === "schedules" && ids.length) heard.reports += 1;
    });
    cleanups.push(() => setStateChangeSink(previous));
    cleanups.push(scheduleStore.onClaimed((o) => heard.claims.push(o.id)));
    return heard;
  }

  test("a switch that fails before commit leaves nothing of it; the grace in the same patch is saved (T2)", async () => {
    const { id, owedId } = dueWithOwed();
    const revision = scheduleStore.revision(id);
    const heard = record();
    getDb().exec(`CREATE TEMP TRIGGER fail_schedule_stamp
      BEFORE UPDATE OF revision ON schedules
      BEGIN SELECT RAISE(ABORT, 'stamp failed'); END`);
    cleanups.push(() => getDb().exec("DROP TRIGGER temp.fail_schedule_stamp"));
    await assert.rejects(
      saveSettings({
        schedules: { graceWindowMinutes: 90, cardlessLimit: 10, paused: true },
      }),
      /stamp failed/,
    );
    assert.equal(scheduleStore.paused(), false);
    assert.deepEqual(states(id), ["2026-12-01T09:00:00.000Z claimed"]);
    assert.equal(scheduleStore.getOccurrence(owedId)?.state, "claimed");
    assert.equal(scheduleStore.get(id)?.nextDueAtMs, DEC2);
    assert.equal(scheduleStore.revision(id), revision);
    assert.equal(heard.reports, 0);
    assert.deepEqual(heard.claims, []);
    assert.deepEqual(heard.sections, [{ sections: ["schedules"] }]);
    assert.deepEqual(getSettings().schedules, {
      graceWindowMinutes: 90,
      cardlessLimit: 10,
      paused: false,
    });
  });

  test("a failure after commit keeps the switch and its claims, still announces, and rejects (T3)", async () => {
    const { id, owedId } = dueWithOwed();
    const heard = record();
    const pause = settingsPatchForWrites([
      { path: "schedules.paused", value: true },
    ]);
    // A directory where the Brave file belongs makes every full read throw.
    const bravePath = join(DATA_DIR, "settings", "brave.json");
    const saved = `${bravePath}.test-saved`;
    const hadFile = existsSync(bravePath);
    if (hadFile) renameSync(bravePath, saved);
    mkdirSync(bravePath, { recursive: true });
    try {
      await assert.rejects(
        saveSettings(pause),
        (err: Error) =>
          !err.message.startsWith("Settings saved") &&
          /Brave config/.test(err.message),
      );
    } finally {
      rmdirSync(bravePath);
      if (hadFile) renameSync(saved, bravePath);
    }
    assert.deepEqual(heard.sections, [{ sections: ["schedules"] }]);
    assert.equal(scheduleStore.paused(), true);
    assert.deepEqual(states(id), [
      "2026-12-02T09:00:00.000Z claimed",
      "2026-12-01T09:00:00.000Z superseded",
    ]);
    assert.equal(scheduleStore.getOccurrence(owedId)?.state, "superseded");
    assert.equal(heard.claims.length, 1);
    assert.equal(heard.reports, 1);
    closeDb();
    assert.equal(getSettings().schedules.paused, true);
  });

  test("a failed file write switches nothing (T4)", async () => {
    const { id, owedId } = dueWithOwed();
    const revision = scheduleStore.revision(id);
    const heard = record();
    const tmp = `${APP_SETTINGS_PATH}.tmp`;
    mkdirSync(tmp, { recursive: true });
    cleanups.push(() => rmSync(tmp, { recursive: true, force: true }));
    await assert.rejects(
      saveSettings(
        settingsPatchForWrites([{ path: "schedules.paused", value: true }]),
      ),
      /EISDIR|illegal operation on a directory/,
    );
    assert.equal(scheduleStore.paused(), false);
    assert.deepEqual(states(id), ["2026-12-01T09:00:00.000Z claimed"]);
    assert.equal(scheduleStore.getOccurrence(owedId)?.state, "claimed");
    assert.equal(scheduleStore.revision(id), revision);
    assert.deepEqual(heard.claims, []);
    assert.equal(heard.reports, 0);
    assert.deepEqual(heard.sections, [{ sections: ["schedules"] }]);
  });

  test("an unreadable settings file rejects the save and switches nothing", async () => {
    const { id, owedId } = dueWithOwed();
    const heard = record();
    const { readFileSync, writeFileSync } = await import("node:fs");
    const original = readFileSync(APP_SETTINGS_PATH, "utf8");
    writeFileSync(APP_SETTINGS_PATH, "{ not json");
    cleanups.push(() => writeFileSync(APP_SETTINGS_PATH, original));
    await assert.rejects(
      saveSettings({
        schedules: { graceWindowMinutes: 60, cardlessLimit: 10, paused: true },
      }),
      /Failed to read app settings/,
    );
    assert.equal(scheduleStore.paused(), false);
    assert.deepEqual(states(id), ["2026-12-01T09:00:00.000Z claimed"]);
    assert.equal(scheduleStore.getOccurrence(owedId)?.state, "claimed");
    assert.deepEqual(heard.claims, []);
    assert.equal(heard.reports, 0);
    assert.deepEqual(heard.sections, [{ sections: ["schedules"] }]);
  });

  test("a paused key in the settings file is never read, and a save drops it", async () => {
    getDb().exec("DELETE FROM schedule_pause");
    const { writeStoredAppSettings } = await import("./appSettingsFile.ts");
    const stale = (paused: boolean) =>
      writeStoredAppSettings({
        ...readStoredAppSettings(),
        schedules: { graceWindowMinutes: 60, cardlessLimit: 10, paused },
      });
    stale(true);
    // No row: the stored state starts unpaused; the file's `true` is ignored.
    await saveSettings(
      settingsPatchForWrites([
        { path: "schedules.graceWindowMinutes", value: 45 },
      ]),
    );
    assert.equal("paused" in (readStoredAppSettings().schedules ?? {}), false);
    assert.deepEqual(getSettings().schedules, {
      graceWindowMinutes: 45,
      cardlessLimit: 10,
      paused: false,
    });
    await saveSettings(
      settingsPatchForWrites([{ path: "schedules.paused", value: true }]),
    );
    assert.equal("paused" in (readStoredAppSettings().schedules ?? {}), false);
    stale(false);
    closeDb();
    assert.equal(getSettings().schedules.paused, true);
  });
});

/**
 * Task-1657: two browser windows, one holding a stale copy. Each save names
 * only what its action changes (the writes `ModelsSection` emits), so the
 * stale window never restores a sibling another window already changed.
 * Expected values come from the evidence scenarios, read back from disk.
 */
describe("Settings UI writes get kind checks; other writes stay strict (Task-1661 D2)", () => {
  const ui = (writes: Parameters<typeof settingsPatchForWrites>[0]) =>
    settingsPatchForWrites(writes, getSettings(), { settingsUi: true });
  let before: AppSettings;
  afterEach(async () => {
    await saveSettings({
      speechSynthesis: before.speechSynthesis,
      memory: before.memory,
      worktrees: before.worktrees,
    });
  });

  test("an out-of-range Settings UI value saves as the normalizer clamps it", async () => {
    before = structuredClone(getSettings());
    await saveSettings(
      ui([
        { path: "speechSynthesis.speed", value: 99 },
        { path: "memory.maxCards", value: 0 },
      ]),
    );
    assert.equal(getSettings().speechSynthesis.speed, 2);
    assert.equal(readStoredAppSettings().speechSynthesis?.speed, 2);
    assert.equal(getSettings().memory.maxCards, 1);
    assert.equal(readStoredAppSettings().memory?.maxCards, 1);
    // A sibling of the clamped leaf keeps its stored value.
    assert.equal(
      readStoredAppSettings().speechSynthesis?.voice,
      before.speechSynthesis.voice,
    );
  });

  test("a wrong-kind Settings UI value is refused before anything is written", () => {
    before = structuredClone(getSettings());
    const stored = readStoredAppSettings();
    assert.throws(
      () => ui([{ path: "memory.maxCards", value: "x" }]),
      /memory\.maxCards/,
    );
    assert.throws(
      () => ui([{ path: "speechSynthesis.enabled", value: "yes" }]),
      /speechSynthesis\.enabled/,
    );
    assert.throws(
      () => ui([{ path: "peerSpawnRuntimes", value: "oops" }]),
      /peerSpawnRuntimes/,
    );
    assert.deepEqual(readStoredAppSettings(), stored);
  });

  test("default options refuse the same values strictly", () => {
    before = structuredClone(getSettings());
    for (const [path, value, pattern] of [
      [
        "speechSynthesis.speed",
        99,
        /speechSynthesis\.speed must be between 0\.5 and 2/,
      ],
      ["memory.maxCards", 99, /memory\.maxCards must be between 1 and 32/],
      ["worktrees.defaultMergeStrategy", "octopus", /must be one of/],
    ] as const)
      assert.throws(() => settingsPatchForWrites([{ path, value }]), pattern);
  });

  test("an integration write stays strict even from the Settings UI", () => {
    before = structuredClone(getSettings());
    assert.throws(
      () => ui([{ path: "github.defaultOwner", value: 5 }]),
      /github\.defaultOwner must be a string/,
    );
    assert.throws(
      () => ui([{ path: "github.enabled", value: "yes" }]),
      /github\.enabled must be true or false/,
    );
  });
});

describe("Settings → Models path-addressed writes without a gateway (Task-1657)", () => {
  const CLAUDE = "claude-sdk:claude-sonnet-4-6";
  const GPT = "openai-codex:gpt-5.4";
  const LIST = ["models.hidden", "models.order"];
  let before: AppSettings["models"];
  const save = (writes: Parameters<typeof settingsPatchForWrites>[0]) =>
    saveSettings(
      settingsPatchForWrites(writes, getSettings(), { settingsUi: true }),
    );
  // The state both windows loaded: A's copy stays this.
  const start = async () => {
    before = structuredClone(getSettings().models);
    await saveSettings({
      models: {
        hidden: [],
        order: [],
        compactionWindows: { [CLAUDE]: 150_000 },
        compactionSummaryTokenCap: 32_000,
      },
    });
  };
  afterEach(async () => {
    await saveSettings({ models: before });
  });

  test("direction W: A's window Apply keeps B's hide and reorder", async () => {
    await start();
    // B hides Claude; GPT is the visible order.
    await save([
      { path: LIST[0]!, value: [CLAUDE] },
      { path: LIST[1]!, value: [GPT] },
    ]);
    // A, still showing hidden [] and order [], applies GPT's window.
    await save([
      { path: "models.compactionWindows", key: GPT, value: 255_616 },
    ]);
    assert.deepEqual(readStoredAppSettings().models, {
      hidden: [CLAUDE],
      order: [GPT],
      compactionWindows: { [CLAUDE]: 150_000, [GPT]: 255_616 },
      compactionSummaryTokenCap: 32_000,
    });
  });

  test("direction H: A's Hide keeps B's window", async () => {
    await start();
    // B sets Claude's window to 200000.
    await save([
      { path: "models.compactionWindows", key: CLAUDE, value: 200_000 },
    ]);
    // A, still showing Claude at 150000, hides Claude.
    await save([
      { path: LIST[0]!, value: [CLAUDE] },
      { path: LIST[1]!, value: [] },
    ]);
    const stored = readStoredAppSettings().models!;
    assert.deepEqual(stored.compactionWindows, { [CLAUDE]: 200_000 });
    assert.deepEqual(stored.hidden, [CLAUDE]);
  });

  test("two windows editing different models' windows both survive, and a clear removes one", async () => {
    await start();
    await save([{ path: "models.compactionWindows", key: GPT, value: 90_000 }]);
    await save([
      { path: "models.compactionWindows", key: CLAUDE, value: 120_000 },
    ]);
    assert.deepEqual(readStoredAppSettings().models?.compactionWindows, {
      [CLAUDE]: 120_000,
      [GPT]: 90_000,
    });
    await save([
      { path: "models.compactionWindows", key: CLAUDE, value: null },
    ]);
    assert.deepEqual(readStoredAppSettings().models?.compactionWindows, {
      [GPT]: 90_000,
    });
  });

  test("a bad window entry is refused before anything is written", async () => {
    await start();
    for (const [key, value] of [
      [GPT, 0],
      [GPT, 1.5],
      ["no-colon", 1_000],
    ] as const)
      assert.throws(
        () =>
          settingsPatchForWrites(
            [{ path: "models.compactionWindows", key, value }],
            getSettings(),
            { settingsUi: true },
          ),
        /models\.compactionWindows/,
      );
    assert.deepEqual(readStoredAppSettings().models?.compactionWindows, {
      [CLAUDE]: 150_000,
    });
  });

  test("a Settings UI write may change a uiOnly setting; a default one may not (AC7)", async () => {
    const pa = await import("./permanentAssistant.ts");
    const rotate = vi
      .spyOn(pa, "rotatePermanentAssistantSession")
      .mockResolvedValue();
    const previous = getSettings().permanentAssistant.workingDirectory;
    const cwd = join(DATA_DIR, "pa-settings-ui-cwd");
    mkdirSync(cwd, { recursive: true });
    const write = [{ path: "permanentAssistant.workingDirectory", value: cwd }];
    try {
      assert.throws(
        () => settingsPatchForWrites(write),
        /permanentAssistant\.workingDirectory can only be changed in the Settings UI\./,
      );
      await saveSettings(
        settingsPatchForWrites(write, getSettings(), { settingsUi: true }),
      );
      assert.equal(
        readStoredAppSettings().permanentAssistant?.workingDirectory,
        cwd,
      );
    } finally {
      await saveSettings({
        permanentAssistant: {
          ...getSettings().permanentAssistant,
          workingDirectory: previous,
        },
      });
      rotate.mockRestore();
      rmdirSync(cwd);
    }
  });
});

/**
 * Every Settings section saved by path from a stale window (Task-1661), local
 * mode. Window B saves one leaf; window A, whose copy still shows the value B
 * replaced, then saves a different leaf of the same section. A sends only its
 * own leaves, so B's value survives in `app.json`.
 */
describe("Settings sections path-addressed without a gateway (Task-1661)", () => {
  type Write = { path: string; value: unknown };
  const slot = (prefix: string, provider: string, modelId: string): Write[] => [
    { path: `${prefix}.provider`, value: provider },
    { path: `${prefix}.modelId`, value: modelId },
    { path: `${prefix}.credentialProfileId`, value: "" },
  ];
  // B's writes, from the settings both windows loaded.
  type Writes = Write[] | ((loaded: AppSettings) => Write[]);
  const CASES: { section: string; b: Writes; a: Write[] }[] = [
    {
      section: "appearance",
      b: (loaded) => [
        {
          path: "appearance.separatorAtTurnEnd",
          value: !loaded.appearance.separatorAtTurnEnd,
        },
      ],
      a: [{ path: "appearance.turnStatsRow", value: false }],
    },
    {
      section: "accountRouting",
      b: [{ path: "accountRouting.fiveHourUsedThreshold", value: 61 }],
      a: [{ path: "accountRouting.weeklyUsedThreshold", value: 77 }],
    },
    {
      section: "claudeSdk and profile",
      b: [{ path: "profile.timeZone", value: "Europe/Berlin" }],
      a: [
        { path: "profile.displayName", value: "Ada" },
        { path: "claudeSdk.enabled", value: true },
      ],
    },
    {
      section: "sessionNaming slot",
      b: [{ path: "sessionNaming.enabled", value: false }],
      a: slot("sessionNaming", "openai-codex", "gpt-t1661"),
    },
    {
      section: "commitAgent level kept by a level-less slot change",
      b: [{ path: "commitAgent.thinkingLevel", value: "high" }],
      a: slot("commitAgent", "openai-codex", "gpt-t1661"),
    },
    {
      section: "prAgent, sessionStatus and promptRefinement slots",
      b: [{ path: "prAgent.modelId", value: "b-model" }],
      a: [
        ...slot("sessionStatus", "openai-codex", "gpt-t1661"),
        ...slot("promptRefinement", "openai-codex", "gpt-t1661"),
      ],
    },
    {
      section: "worktrees leaves and slots",
      b: [
        { path: "worktrees.root", value: "/srv/t1661-worktrees" },
        ...slot("worktrees.mergeAgent", "openai-codex", "merge-t1661"),
      ],
      a: [
        { path: "worktrees.defaultMergeStrategy", value: "rebase" },
        ...slot("worktrees.namingAgent", "openai-codex", "name-t1661"),
      ],
    },
    {
      section: "projectsRoot beside worktrees",
      b: [{ path: "worktrees.remoteFetchMinutes", value: 9 }],
      a: [{ path: "projectsRoot", value: "/srv/t1661-projects" }],
    },
    {
      section: "knowledgeBase",
      b: [{ path: "knowledgeBase.path", value: "/srv/t1661-kb" }],
      a: [{ path: "knowledgeBase.enabled", value: false }],
    },
    {
      section: "pdfConversion",
      b: [{ path: "pdfConversion.timeoutMs", value: 45_000 }],
      a: [
        { path: "pdfConversion.fallbackEnabled", value: false },
        ...slot("pdfConversion", "openai-codex", "pdf-t1661"),
      ],
    },
    {
      section: "speechToText and its whole vocabulary",
      b: [{ path: "speechToText.maxUtteranceSeconds", value: 90 }],
      a: [
        {
          path: "speechToText.vocabulary",
          value: [{ from: "pan deck", to: "Pandeck" }],
        },
      ],
    },
    {
      section: "speechConversation and speechSynthesis",
      b: [
        { path: "speechConversation.endpointSilenceSeconds", value: 2 },
        { path: "speechSynthesis.voice", value: "bm_lewis" },
      ],
      a: [
        { path: "speechConversation.enabled", value: true },
        { path: "speechSynthesis.enabled", value: true },
        { path: "speechSynthesis.speed", value: 1.3 },
      ],
    },
    {
      section: "taskIntakeAgent",
      b: [
        { path: "taskIntakeAgent.additionalInstructions", value: "B's rule." },
      ],
      a: slot("taskIntakeAgent", "openai-codex", "intake-t1661"),
    },
    {
      section: "browserTools",
      b: [{ path: "browserTools.rawMcpEnabled", value: true }],
      a: [{ path: "browserTools.headed", value: true }],
    },
    {
      section: "backgroundWork",
      b: [{ path: "backgroundWork.taskLifetimeMinutes", value: 90 }],
      a: [{ path: "backgroundWork.enabled", value: false }],
    },
    {
      section: "memory and its processor slot",
      b: [{ path: "memory.maxCards", value: 7 }],
      a: [
        ...slot("memory.processor", "openai-codex", "memory-t1661"),
        { path: "memory.processor.thinkingLevel", value: "low" },
      ],
    },
    {
      section: "peer-prompt limits",
      b: [{ path: "sessionPeerPromptMaxHops", value: 11 }],
      a: [{ path: "sessionPeerPromptReminderLimit", value: 4 }],
    },
  ];

  const save = (writes: Write[]) =>
    saveSettings(
      settingsPatchForWrites(writes, getSettings(), { settingsUi: true }),
    );
  let original: string | undefined;
  afterEach(() => {
    if (original === undefined) rmSync(APP_SETTINGS_PATH, { force: true });
    else writeFileSync(APP_SETTINGS_PATH, original);
  });

  /** The stored value of `path` as `app.json` holds it, `""` pins included. */
  const stored = (path: string): unknown => {
    const value = valueAtPath(readStoredAppSettings(), path);
    return path.endsWith(".credentialProfileId") ? (value ?? "") : value;
  };

  for (const { section, b: bWrites, a } of CASES)
    test(`${section}: A's stale save keeps B's newer leaf`, async () => {
      original = existsSync(APP_SETTINGS_PATH)
        ? readFileSync(APP_SETTINGS_PATH, "utf8")
        : undefined;
      // A's window loaded before B saved; its copy still shows these.
      const aCopy = structuredClone(getSettings());
      const b = typeof bWrites === "function" ? bWrites(aCopy) : bWrites;
      await save(b);
      for (const write of b)
        assert.notDeepEqual(
          valueAtPath(aCopy, write.path),
          write.value,
          `${write.path}: B must change what A's window shows`,
        );
      await save(a);
      for (const write of [...b, ...a])
        assert.deepEqual(stored(write.path), write.value, write.path);
    });

  test("permanentAssistant: a stale slot change keeps B's name, and each change restarts once", async () => {
    original = existsSync(APP_SETTINGS_PATH)
      ? readFileSync(APP_SETTINGS_PATH, "utf8")
      : undefined;
    const pa = await import("./permanentAssistant.ts");
    const rotate = vi
      .spyOn(pa, "rotatePermanentAssistantSession")
      .mockResolvedValue();
    try {
      await save([{ path: "permanentAssistant.name", value: "Bea" }]);
      assert.equal(rotate.mock.calls.length, 1);
      await save(slot("permanentAssistant", "openai-codex", "pa-t1661"));
      assert.equal(rotate.mock.calls.length, 2);
      assert.equal(stored("permanentAssistant.name"), "Bea");
      assert.equal(stored("permanentAssistant.modelId"), "pa-t1661");
      // A save that changes nothing restarts nothing.
      await save([{ path: "permanentAssistant.name", value: "Bea" }]);
      assert.equal(rotate.mock.calls.length, 2);
    } finally {
      rotate.mockRestore();
    }
  });
});

/**
 * Task-1661 PR-B, local mode: a skill toggle writes its one entry and a peer
 * roster edit its one row by id (D1). Window B saves first; window A, whose
 * copy still shows the roster both loaded, saves after it. Every result is
 * read back from `app.json`.
 */
describe("Skills and peer rows path-addressed without a gateway (Task-1661)", () => {
  const PEERS = "peerSpawnRuntimes";
  type Write = { path: string; key: string; value: unknown };
  const save = (writes: Write[]) =>
    saveSettings(
      settingsPatchForWrites(writes, getSettings(), { settingsUi: true }),
    );
  const row = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    relativeCost: "low",
    provider: "claude-sdk",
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
  const storedRows = () => readStoredAppSettings().peerSpawnRuntimes ?? [];
  let original: string | undefined;
  const begin = async (rows: ReturnType<typeof row>[]) => {
    original = existsSync(APP_SETTINGS_PATH)
      ? readFileSync(APP_SETTINGS_PATH, "utf8")
      : undefined;
    await saveSettings({ peerSpawnRuntimes: rows as never });
  };
  afterEach(() => {
    if (original === undefined) rmSync(APP_SETTINGS_PATH, { force: true });
    else writeFileSync(APP_SETTINGS_PATH, original);
    original = undefined;
  });

  test("two windows turning different skills on or off both survive", async () => {
    original = existsSync(APP_SETTINGS_PATH)
      ? readFileSync(APP_SETTINGS_PATH, "utf8")
      : undefined;
    await saveSettings({ skills: { "t1661-a": "on", "t1661-c": "off" } });
    // B turns b on; A, still showing only a and c, turns a off.
    await save([{ path: "skills", key: "t1661-b", value: "on" }]);
    await save([{ path: "skills", key: "t1661-a", value: "off" }]);
    assert.deepEqual(readStoredAppSettings().skills, {
      "t1661-a": "off",
      "t1661-c": "off",
      "t1661-b": "on",
    });
  });

  test("(i) a stale field edit keeps a row another window added", async () => {
    await begin([row("x")]);
    await save([peer("y", row("y"))]);
    await save([peer("x", { description: "A's note" })]);
    assert.deepEqual(storedRows(), [
      row("x", { description: "A's note" }),
      row("y"),
    ]);
  });

  test("(ii) a stale field edit of a row deleted elsewhere changes nothing", async () => {
    await begin([row("x"), row("y")]);
    await save([peer("y", null)]);
    const afterB = storedRows();
    assert.deepEqual(afterB, [row("x")]);
    await save([peer("y", { description: "A's note" })]);
    assert.deepEqual(storedRows(), afterB);
  });

  test("(iii) a stale field edit keeps another window's switch of the same row", async () => {
    await begin([row("x")]);
    await save([peer("x", { enabled: false })]);
    await save([peer("x", { description: "A's note" })]);
    assert.deepEqual(storedRows(), [
      row("x", { enabled: false, description: "A's note" }),
    ]);
  });

  test("(iv) a stale model change writes the level its window shows, never a repaired one (exact pair)", async () => {
    await begin([row("x", { thinkingLevel: "future-level" })]);
    // A loaded the row with the level this build does not know.
    const aRow = structuredClone(getSettings().peerSpawnRuntimes[0]!);
    assert.equal(aRow.thinkingLevel, "future-level");
    // B repairs the level: its picker sends the whole tuple.
    await save([
      peer("x", {
        provider: "claude-sdk",
        modelId: "t1661-x",
        credentialProfileId: "",
        thinkingLevel: "high",
      }),
    ]);
    assert.equal(storedRows()[0]?.thinkingLevel, "high");
    // A picks model Y; the picker gives no level, so A sends its own.
    await save([
      peer("x", {
        provider: "claude-sdk",
        modelId: "t1661-y",
        credentialProfileId: "",
        thinkingLevel: aRow.thinkingLevel,
      }),
    ]);
    const stored = storedRows()[0]!;
    assert.deepEqual(
      stored,
      row("x", { modelId: "t1661-y", thinkingLevel: "future-level" }),
    );
    const options: AccountModelOption[] = [
      {
        provider: "claude-sdk",
        id: "t1661-y",
        name: "Y",
        reasoning: true,
        contextWindow: 200_000,
        credentialProfileId: "cp_t1661",
        accountName: "Personal",
      },
    ];
    // Never runnable on a level nobody chose; the pair B repaired would be.
    assert.match(
      String(peerRuntimeUnavailableReason(stored, options)),
      /future-level/,
    );
    assert.equal(
      peerRuntimeUnavailableReason(
        { ...stored, thinkingLevel: "high" },
        options,
      ),
      undefined,
    );
  });

  test("a row write that would store an invalid row is refused before anything is written", async () => {
    await begin([row("x")]);
    const before = readFileSync(APP_SETTINGS_PATH, "utf8");
    for (const write of [
      peer("x", { relativeCost: "cheap" }),
      peer("x", { enabled: "no" }),
      peer("w", { id: "w" }),
    ])
      assert.throws(
        () =>
          settingsPatchForWrites([write], getSettings(), { settingsUi: true }),
        /peerSpawnRuntimes/,
        JSON.stringify(write),
      );
    assert.equal(readFileSync(APP_SETTINGS_PATH, "utf8"), before);
  });
});
