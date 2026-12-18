import { describe, expect, it } from "vitest";
import {
  applySettingsWrite,
  SETTING_MAP_PATHS,
  SETTINGS_OUTSIDE_REGISTRY,
  SETTINGS_REGISTRY,
  SETTINGS_SECTION_IDS,
  settingBounds,
  settingDescriptor,
  settingOverrideUnit,
  settingValueError,
  writeAppSettingAt,
} from "./settingsRegistry.ts";

describe("settings registry", () => {
  it("names each path once", () => {
    const paths = SETTINGS_REGISTRY.map((d) => d.path);
    expect(new Set(paths).size).toBe(paths.length);
  });

  it("accounts for every Settings page section", () => {
    const withDescriptors = new Set(SETTINGS_REGISTRY.map((d) => d.section));
    const unaccounted = SETTINGS_SECTION_IDS.filter(
      (id) => !withDescriptors.has(id) && !SETTINGS_OUTSIDE_REGISTRY[id],
    );
    expect(unaccounted).toEqual([]);
  });

  it("gives every access class the fields it needs", () => {
    for (const d of SETTINGS_REGISTRY) {
      if (d.access === "value" || d.access === "secret")
        expect(d.value, d.path).toBeDefined();
      // A read-only setting may declare the kind it reads as, never a bound.
      if (d.access === "readonly" && d.value)
        expect(["boolean", "string"], d.path).toContain(d.value.kind);
      if (d.access === "secret" || d.access === "oauth") {
        expect(d.configuredBy, d.path).toBeDefined();
        expect(d.clearWith, d.path).toBeDefined();
      }
    }
  });

  it("gives every descriptor a scope that fits its access (Task-1652 B1)", () => {
    for (const d of SETTINGS_REGISTRY) {
      expect(["shared", "box", "secret"], d.path).toContain(d.scope);
      if (d.access === "secret" || d.access === "oauth")
        expect(d.scope, d.path).toBe("secret");
      if (d.access === "readonly") expect(d.scope, d.path).toBe("box");
      if (d.uiOnly) expect(d.scope, d.path).toBe("box");
      if (d.scope === "shared") expect(d.access, d.path).toBe("value");
    }
  });

  it("follows the design brief's scope table on its non-obvious rows", () => {
    const scopes: Record<string, string> = {
      peerSpawnRuntimes: "shared",
      skills: "box",
      "schedules.paused": "box",
      "schedules.graceWindowMinutes": "shared",
      "taskIntakeAgent.projectId": "box",
      "taskIntakeAgent.additionalInstructions": "shared",
      "browserTools.headed": "box",
      "browserTools.rawMcpEnabled": "shared",
      "knowledgeBase.path": "box",
      "knowledgeBase.enabled": "shared",
      "knowledgeBase.effectivePath": "box",
      "profile.timeZone": "shared",
      "profile.effectiveTimeZone": "box",
      "speechToText.modelId": "box",
      "speechToText.numThreads": "box",
      "speechToText.vocabulary": "shared",
      "speechConversation.idleShutdownSeconds": "box",
      "speechSynthesis.voice": "shared",
      "permanentAssistant.workingDirectory": "box",
      "permanentAssistant.name": "shared",
      "permanentAssistant.provider": "shared",
      "permanentAssistant.modelId": "shared",
      "permanentAssistant.thinkingLevel": "shared",
      "permanentAssistant.credentialProfileId": "shared",
      "worktrees.root": "box",
      projectsRoot: "box",
      "worktrees.remoteFetchMinutes": "shared",
      "backgroundWork.ownerSessionCap": "box",
      "backgroundWork.claudeEmptyHostGraceSeconds": "box",
      "backgroundWork.taskLifetimeMinutes": "shared",
      "memory.maxCallsPerHour": "shared",
      "claudeSdk.enabled": "shared",
      "github.packageProxyEnabled": "shared",
      "github.defaultOwner": "shared",
      "forgejo.defaultOwner": "shared",
      "google.enabled": "shared",
      "accountRouting.openAiResetAutoRedeemHours": "shared",
      "jira.atlassianEmail": "secret",
      "tempo.apiBaseUrl": "secret",
      "forgejo.baseUrl": "secret",
      "github.token": "secret",
      "google.connection": "secret",
      "slack.socketMode": "box",
    };
    for (const [path, scope] of Object.entries(scopes))
      expect(settingDescriptor(path)?.scope, path).toBe(scope);
  });

  it("keeps scope out of the patches it builds (Task-1652 AC17)", () => {
    const patch: Record<string, unknown> = {};
    writeAppSettingAt(
      patch,
      { permanentAssistant: { name: "A", credentialProfileId: "x" } },
      "permanentAssistant.credentialProfileId",
      "",
    );
    expect(JSON.stringify(patch)).not.toContain("scope");
    expect(patch).toEqual({ permanentAssistant: { name: "A" } });
  });

  it("checks kind and bounds of a write", () => {
    const maxCards = settingDescriptor("memory.maxCards")!;
    expect(settingValueError(maxCards, 8)).toBeNull();
    expect(settingValueError(maxCards, 8.5)).toBe("must be a whole number");
    expect(settingValueError(maxCards, 99)).toBe("must be between 1 and 32");
    expect(settingValueError(maxCards, "8")).toBe("must be a number");

    const strategy = settingDescriptor("worktrees.defaultMergeStrategy")!;
    expect(settingValueError(strategy, "rebase")).toBeNull();
    expect(settingValueError(strategy, "octopus")).toBe(
      "must be one of squash, merge, rebase",
    );

    const host = settingDescriptor("jira.jiraHost")!;
    expect(settingValueError(host, "x")).toBe(
      "jira.jiraHost cannot be written",
    );
  });

  it("gives a numeric setting's bounds and refuses any other", () => {
    expect(settingBounds("memory.maxCards")).toEqual({ min: 1, max: 32 });
    expect(() => settingBounds("sessionNaming.enabled")).toThrow(
      "sessionNaming.enabled is not a numeric setting",
    );
  });

  it("writes an app setting into a section patch that keeps the rest", () => {
    const current = {
      worktrees: { root: "/w", namingAgent: { modelId: "m" } },
      commitAgent: { modelId: "m", credentialProfileId: "cp_1" },
    };
    const patch: Record<string, unknown> = {};
    writeAppSettingAt(patch, current, "worktrees.namingAgent.modelId", "n");
    writeAppSettingAt(patch, current, "worktrees.root", "/x");
    writeAppSettingAt(patch, current, "commitAgent.credentialProfileId", "");
    writeAppSettingAt(patch, current, "projectsRoot", "/p");
    expect(patch).toEqual({
      worktrees: { root: "/x", namingAgent: { modelId: "n" } },
      commitAgent: { modelId: "m" },
      projectsRoot: "/p",
    });
    // The current settings are never modified.
    expect(current.worktrees.root).toBe("/w");
  });
});

describe("applySettingsWrite (Task-1657)", () => {
  const WINDOWS = "models.compactionWindows";
  const current = {
    models: {
      hidden: ["p:x"],
      order: ["p:a", "p:b"],
      compactionWindows: { "p:a": 150_000, "p:b": 90_000 },
    },
    commitAgent: { modelId: "m", credentialProfileId: "cp_1" },
  };

  it("allows the entry form only on models.compactionWindows", () => {
    expect(SETTING_MAP_PATHS).toEqual([WINDOWS]);
    expect(() =>
      applySettingsWrite({}, current, {
        path: "models.order",
        key: "p:a",
        value: 1,
      }),
    ).toThrow("models.order has no entries to write one of.");
  });

  it("sets one entry and keeps every other key, section and the current copy", () => {
    const patch: Record<string, unknown> = {};
    applySettingsWrite(patch, current, {
      path: WINDOWS,
      key: "p:c",
      value: 255_616,
    });
    expect(patch).toEqual({
      models: {
        hidden: ["p:x"],
        order: ["p:a", "p:b"],
        compactionWindows: { "p:a": 150_000, "p:b": 90_000, "p:c": 255_616 },
      },
    });
    // A replaced entry keeps its place.
    applySettingsWrite(patch, current, {
      path: WINDOWS,
      key: "p:a",
      value: 200_000,
    });
    expect(
      Object.entries(
        (patch.models as { compactionWindows: object }).compactionWindows,
      ),
    ).toEqual([
      ["p:a", 200_000],
      ["p:b", 90_000],
      ["p:c", 255_616],
    ]);
    expect(current.models.compactionWindows).toEqual({
      "p:a": 150_000,
      "p:b": 90_000,
    });
  });

  it("removes one entry for null, and removing a missing one changes nothing", () => {
    const patch: Record<string, unknown> = {};
    applySettingsWrite(patch, current, {
      path: WINDOWS,
      key: "p:a",
      value: null,
    });
    expect(
      (patch.models as { compactionWindows: object }).compactionWindows,
    ).toEqual({ "p:b": 90_000 });
    const none: Record<string, unknown> = {};
    applySettingsWrite(none, current, {
      path: WINDOWS,
      key: "p:z",
      value: null,
    });
    expect(
      (none.models as { compactionWindows: object }).compactionWindows,
    ).toEqual(current.models.compactionWindows);
  });

  it("composes with an earlier write of the same save to the same section", () => {
    const patch: Record<string, unknown> = {};
    applySettingsWrite(patch, current, { path: "models.hidden", value: [] });
    applySettingsWrite(patch, current, {
      path: WINDOWS,
      key: "p:b",
      value: null,
    });
    applySettingsWrite(patch, current, {
      path: WINDOWS,
      key: "p:c",
      value: 1_000,
    });
    expect(patch).toEqual({
      models: {
        hidden: [],
        order: ["p:a", "p:b"],
        compactionWindows: { "p:a": 150_000, "p:c": 1_000 },
      },
    });
  });

  it("never edits a map value an earlier plain write of the same save holds", () => {
    const stated = { "p:a": 1 };
    const patch: Record<string, unknown> = {};
    applySettingsWrite(patch, current, { path: WINDOWS, value: stated });
    applySettingsWrite(patch, current, { path: WINDOWS, key: "p:b", value: 2 });
    expect(stated).toEqual({ "p:a": 1 });
    expect(
      (patch.models as { compactionWindows: object }).compactionWindows,
    ).toEqual({ "p:a": 1, "p:b": 2 });
  });

  it("keeps a __proto__ key an own entry", () => {
    const patch: Record<string, unknown> = {};
    applySettingsWrite(patch, current, {
      path: WINDOWS,
      key: "__proto__",
      value: { polluted: true },
    });
    const windows = (patch.models as { compactionWindows: object })
      .compactionWindows;
    expect(Object.getPrototypeOf(windows)).toBe(Object.prototype);
    expect(Object.keys(windows)).toContain("__proto__");
  });

  it('delegates a plain write to writeAppSettingAt, "" removing an optional leaf', () => {
    const viaHelper: Record<string, unknown> = {};
    const viaLeaf: Record<string, unknown> = {};
    applySettingsWrite(viaHelper, current, {
      path: "commitAgent.credentialProfileId",
      value: "",
    });
    writeAppSettingAt(viaLeaf, current, "commitAgent.credentialProfileId", "");
    expect(viaHelper).toEqual(viaLeaf);
    expect(viaHelper).toEqual({ commitAgent: { modelId: "m" } });
  });
});

describe("settingOverrideUnit (Task-1652 PR3)", () => {
  const slot = (prefix: string) =>
    ["provider", "modelId", "thinkingLevel", "credentialProfileId"].map(
      (leaf) => `${prefix}.${leaf}`,
    );

  it("widens any model slot leaf to the slot's four leaves", () => {
    for (const path of slot("permanentAssistant"))
      expect(settingOverrideUnit(path)).toEqual(slot("permanentAssistant"));
    expect(settingOverrideUnit("memory.processor.thinkingLevel")).toEqual(
      slot("memory.processor"),
    );
  });

  it("keeps any other path alone, a lone leaf named like a slot's included", () => {
    expect(settingOverrideUnit("permanentAssistant.name")).toEqual([
      "permanentAssistant.name",
    ]);
    expect(settingOverrideUnit("speechToText.modelId")).toEqual([
      "speechToText.modelId",
    ]);
    expect(settingOverrideUnit("profile")).toEqual(["profile"]);
  });

  it("pairs the model list's hidden models with their order", () => {
    const list = ["models.hidden", "models.order"];
    expect(settingOverrideUnit("models.hidden")).toEqual(list);
    expect(settingOverrideUnit("models.order")).toEqual(list);
  });

  it("keeps the model windows out of the model list's unit", () => {
    expect(settingOverrideUnit("models.compactionWindows")).toEqual([
      "models.compactionWindows",
    ]);
  });

  it("every shared slot leaf's unit is four shared paths", () => {
    for (const { path, scope } of SETTINGS_REGISTRY) {
      if (scope !== "shared") continue;
      const unit = settingOverrideUnit(path);
      expect(unit).toContain(path);
      for (const member of unit)
        expect(settingDescriptor(member)?.scope).toBe("shared");
      expect([1, 2, 4]).toContain(unit.length);
    }
  });
});
