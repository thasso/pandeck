import { describe, expect, it } from "vitest";
import {
  applySettingsWrite,
  SETTING_MAP_PATHS,
  SETTING_ROW_PATHS,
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

  it("allows the entry form only on the map and row settings", () => {
    expect(SETTING_MAP_PATHS).toEqual([
      WINDOWS,
      "claudeSdk.aliasVersions",
      "skills",
    ]);
    expect(SETTING_ROW_PATHS).toEqual(["peerSpawnRuntimes"]);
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

describe("applySettingsWrite skills entries (Task-1661)", () => {
  const current = { skills: { a: "on", b: "off" }, memory: { maxCards: 3 } };

  it("sets one skill and keeps every other name, a stored off included", () => {
    const patch: Record<string, unknown> = {};
    applySettingsWrite(patch, current, {
      path: "skills",
      key: "c",
      value: "on",
    });
    applySettingsWrite(patch, current, {
      path: "skills",
      key: "a",
      value: "off",
    });
    expect(patch).toEqual({ skills: { a: "off", b: "off", c: "on" } });
    expect(Object.keys(patch.skills as object)).toEqual(["a", "b", "c"]);
    expect(current.skills).toEqual({ a: "on", b: "off" });
  });

  it("starts from an empty map when none is stored", () => {
    const patch: Record<string, unknown> = {};
    applySettingsWrite(patch, {}, { path: "skills", key: "a", value: "on" });
    expect(patch).toEqual({ skills: { a: "on" } });
  });
});

describe("applySettingsWrite peer rows by id (Task-1661 D1)", () => {
  const PEERS = "peerSpawnRuntimes";
  const row = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    relativeCost: "low",
    provider: "p",
    modelId: `m-${id}`,
    thinkingLevel: "high",
    enabled: true,
    ...extra,
  });
  const current = { [PEERS]: [row("x"), row("y"), row("z")] };
  const ids = (patch: Record<string, unknown>) =>
    (patch[PEERS] as { id: string }[]).map((r) => r.id);
  const apply = (value: unknown, key = "y", from: object = current) => {
    const patch: Record<string, unknown> = {};
    applySettingsWrite(patch, from, { path: PEERS, key, value });
    return patch;
  };

  it("appends a complete row with a new id, and replaces one in place", () => {
    expect(ids(apply(row("w"), "w"))).toEqual(["x", "y", "z", "w"]);
    const replaced = apply(row("y", { modelId: "new", name: "Y" }));
    expect(ids(replaced)).toEqual(["x", "y", "z"]);
    expect((replaced[PEERS] as unknown[])[1]).toEqual(
      row("y", { modelId: "new", name: "Y" }),
    );
  });

  it("merges fields over the row with that id and keeps its other fields", () => {
    const patch = apply({ description: "fast" });
    expect(patch[PEERS]).toEqual([
      row("x"),
      row("y", { description: "fast" }),
      row("z"),
    ]);
  });

  it("changes nothing for a field update of an id no row has", () => {
    const patch = apply({ description: "stale" }, "gone");
    expect(patch[PEERS]).toEqual(current[PEERS]);
  });

  it("removes the row for null, and removing a missing one changes nothing", () => {
    expect(ids(apply(null))).toEqual(["x", "z"]);
    expect(apply(null, "gone")[PEERS]).toEqual(current[PEERS]);
  });

  it("never changes the rows it starts from", () => {
    const before = structuredClone(current);
    apply({ enabled: false });
    apply(row("y", { modelId: "other" }));
    apply(null);
    expect(current).toEqual(before);
  });

  it("composes with an earlier write of the same save", () => {
    const patch: Record<string, unknown> = {};
    applySettingsWrite(patch, current, { path: PEERS, key: "x", value: null });
    applySettingsWrite(patch, current, {
      path: PEERS,
      key: "w",
      value: row("w"),
    });
    applySettingsWrite(patch, current, {
      path: PEERS,
      key: "y",
      value: { enabled: false },
    });
    expect(patch[PEERS]).toEqual([
      row("y", { enabled: false }),
      row("z"),
      row("w"),
    ]);
  });

  it("starts from an empty roster when none is stored", () => {
    expect(apply(row("w"), "w", {})[PEERS]).toEqual([row("w")]);
    expect(apply({ enabled: false }, "w", {})[PEERS]).toEqual([]);
  });

  it("refuses a value that is not null or an object, or an id other than its key", () => {
    for (const value of ["on", 3, [row("y")]])
      expect(() => apply(value)).toThrow(
        "peerSpawnRuntimes row y must be null or an object",
      );
    expect(() => apply(row("w"))).toThrow(
      "peerSpawnRuntimes row y id must equal its key",
    );
  });

  it("keeps a __proto__ field an own field of the row", () => {
    const value = JSON.parse('{"__proto__": {"polluted": true}}') as object;
    const merged = (apply(value)[PEERS] as object[])[1]!;
    expect(Object.getPrototypeOf(merged)).toBe(Object.prototype);
    expect(Object.keys(merged)).toContain("__proto__");
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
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
