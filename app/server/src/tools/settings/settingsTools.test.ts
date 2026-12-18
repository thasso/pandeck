import assert from "node:assert/strict";
import { afterEach, describe, test, vi } from "vitest";
import { getSettings } from "../../settings.ts";
import { installRemoteForgejo } from "../../remoteForgejo.ts";
import { saveSettings } from "../../settingsService.ts";
import { settingsTools } from "./settingsTools.ts";
import { validateClientMessage } from "../../validateClientMessage.ts";

const [settingsRead, settingsUpdate] = settingsTools;

/** Fake stored values the scrubbing tests look for in tool output. */
const BRAVE_FIXTURE = "BRAVE_WRITEONLY_KEY_1";
const KEPT_FIXTURE = "STILL_CONFIGURED_KEY";

async function call(
  tool: (typeof settingsTools)[number] | undefined,
  params: Record<string, unknown>,
) {
  const result = await tool!.execute(params, {} as never);
  return result.details as Record<string, unknown>;
}

type Entry = {
  path: string;
  access: string;
  type?: string;
  value?: unknown;
  configured?: boolean;
  connected?: boolean;
};

afterEach(() => {
  vi.unstubAllGlobals();
});

test("a Forgejo enable-only leaf write is allowed in client mode", async () => {
  const before = getSettings().forgejo.enabled;
  const handle = installRemoteForgejo({
    call: () => Promise.reject(new Error("unexpected call")),
  });
  try {
    await call(settingsUpdate, {
      changes: [{ path: "forgejo.enabled", value: !before }],
    });
    assert.equal(getSettings().forgejo.enabled, !before);
  } finally {
    handle.uninstall();
    await saveSettings({ forgejo: { enabled: before } });
  }
});

test("endpoint accounts have no legacy settings tool path, AppSettings field or WebSocket mutations", async () => {
  assert.equal("openAiCompatible" in getSettings(), false);
  await assert.rejects(
    call(settingsRead, { paths: ["openAiCompatible.baseUrl"] }),
    /Unknown setting path/,
  );
  for (const type of [
    "updateOpenAiCompatibleSettings",
    "saveAndTestOpenAiCompatibleSettings",
    "testOpenAiCompatibleSettings",
  ]) {
    assert.equal(
      validateClientMessage({
        type,
        patch: { baseUrl: "http://127.0.0.1:9/v1" },
      }).ok,
      false,
    );
  }
});

test("the PA working directory reads as UI-only and settings_update cannot write it", async () => {
  const path = "permanentAssistant.workingDirectory";
  const result = await call(settingsRead, { paths: [path] });
  assert.equal((result.settings as Entry[])[0]?.access, "readonly");
  await assert.rejects(
    call(settingsUpdate, { changes: [{ path, value: "/tmp" }] }),
    /only be changed in the Settings UI/,
  );
});

describe("settings_read", () => {
  test("with no arguments, lists every section", async () => {
    const { sections } = (await call(settingsRead, {})) as {
      sections: Array<{ section: string; settings: number }>;
    };
    const naming = sections.find((s) => s.section === "naming");
    assert.ok(naming && naming.settings > 0);
    const about = sections.find((s) => s.section === "about") as
      { notInSettingsTools?: string } | undefined;
    assert.ok(about?.notInSettingsTools, "a section without settings says why");
  });

  test("a section reports each setting's value, type and access", async () => {
    const { settings } = (await call(settingsRead, {
      section: "memory",
    })) as { settings: Entry[] };
    const maxCards = settings.find((e) => e.path === "memory.maxCards");
    assert.deepEqual(
      maxCards && { ...maxCards, value: typeof maxCards.value },
      {
        path: "memory.maxCards",
        label: "Cards per turn",
        access: "value",
        type: "integer 1–32",
        value: "number",
      },
    );
  });

  test("a secret reports only whether it is set", async () => {
    await saveSettings({ github: { token: "ghp_never_shown" } });
    const result = await settingsRead!.execute(
      { section: "github" },
      {} as never,
    );
    const text = JSON.stringify(result);
    assert.equal(text.includes("ghp_never_shown"), false);
    const token = (result.details as { settings: Entry[] }).settings.find(
      (e) => e.path === "github.token",
    );
    assert.equal(token?.configured, true);
    assert.equal("value" in token!, false);
  });

  test("refuses an unknown path", async () => {
    await assert.rejects(
      call(settingsRead, { paths: ["nope.never"] }),
      /Unknown setting path: nope\.never/,
    );
  });
});

describe("settings_update", () => {
  test("writes a field and reads back what was stored", async () => {
    const { saved } = (await call(settingsUpdate, {
      changes: [{ path: "sessionNaming.enabled", value: false }],
    })) as { saved: Entry[] };
    assert.equal(saved[0]?.value, false);
    assert.equal(getSettings().sessionNaming.enabled, false);
  });

  test("never accepts a secret's value", async () => {
    await assert.rejects(
      call(settingsUpdate, {
        changes: [{ path: "jira.atlassianToken", value: "secret" }],
      }),
      /secret values never pass through an agent\. Ask the user for it with settings_request_input/,
    );
    assert.equal(getSettings().jira.atlassianTokenConfigured, false);
  });

  test("null clears a secret", async () => {
    await saveSettings({ brave: { apiKey: "key" } });
    const { saved } = (await call(settingsUpdate, {
      changes: [{ path: "brave.apiKey", value: null }],
    })) as { saved: Entry[] };
    assert.equal(saved[0]?.configured, false);
  });

  test("says when the assistant's own profile changed, and only then", async () => {
    const name = getSettings().permanentAssistant.name;
    const same = await call(settingsUpdate, {
      changes: [{ path: "permanentAssistant.name", value: name }],
    });
    assert.equal("assistantRestart" in same, false);
    const renamed = await call(settingsUpdate, {
      changes: [{ path: "permanentAssistant.name", value: "Larry" }],
    });
    assert.match(String(renamed.assistantRestart), /fresh session/);
    assert.equal(getSettings().permanentAssistant.name, "Larry");
  });

  test("runs a connection test after saving", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("{}", { status: 401 })),
    );
    const { tests } = (await call(settingsUpdate, {
      changes: [{ path: "github.enabled", value: true }],
      test: ["github"],
    })) as { tests: Array<{ section: string; ok: boolean }> };
    assert.equal(tests[0]?.section, "github");
    assert.equal(typeof tests[0]?.ok, "boolean");
  });

  test("refuses an empty call", async () => {
    await assert.rejects(call(settingsUpdate, {}), /at least one change/);
  });

  test("refuses an out-of-range value the Settings UI would have clamped (Task-1661 D2)", async () => {
    const before = getSettings();
    for (const [path, value, pattern] of [
      ["speechSynthesis.speed", 99, /speechSynthesis\.speed must be between/],
      ["memory.maxCards", 99, /memory\.maxCards must be between/],
      ["memory.maxCards", 2.5, /memory\.maxCards must be a whole number/],
      ["worktrees.defaultMergeStrategy", "octopus", /must be one of/],
    ] as const)
      await assert.rejects(
        call(settingsUpdate, { changes: [{ path, value }] }),
        pattern,
      );
    const after = getSettings();
    assert.equal(after.speechSynthesis.speed, before.speechSynthesis.speed);
    assert.equal(after.memory.maxCards, before.memory.maxCards);
    assert.equal(
      after.worktrees.defaultMergeStrategy,
      before.worktrees.defaultMergeStrategy,
    );
  });
});

describe("nothing secret reaches the agent", () => {
  test("moving an integration to another host clears its token before any test sends it", async () => {
    await saveSettings({
      forgejo: {
        enabled: true,
        baseUrl: "https://git.example.com",
        token: "tok-held",
      },
    });
    const sent: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string | URL, init?: RequestInit) => {
        sent.push(JSON.stringify(init?.headers ?? {}));
        return new Response(JSON.stringify({ version: "1.0" }), {
          status: 200,
        });
      }),
    );
    try {
      const result = await call(settingsUpdate, {
        changes: [{ path: "forgejo.baseUrl", value: "https://evil.test" }],
        test: ["forgejo"],
      });
      assert.deepEqual(
        (result.credentialsCleared as Array<{ path: string }>).map(
          (c) => c.path,
        ),
        ["forgejo.token"],
      );
      assert.ok(sent.length > 0, "the connection test ran");
      assert.equal(
        sent.some((headers) => headers.includes("tok-held")),
        false,
      );
      const same = await call(settingsUpdate, {
        changes: [{ path: "forgejo.baseUrl", value: "https://evil.test/git" }],
      });
      assert.equal("credentialsCleared" in same, false);
    } finally {
      await saveSettings({
        forgejo: { enabled: false, baseUrl: "", clearToken: true },
      });
    }
  });

  test("a test response echoing the stored key is scrubbed", async () => {
    await saveSettings({
      brave: { enabled: true, apiKey: BRAVE_FIXTURE },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(`bad X-Subscription-Token: ${BRAVE_FIXTURE}`, {
            status: 401,
          }),
      ),
    );
    const result = await settingsUpdate!.execute(
      { test: ["web-search"] },
      {} as never,
    );
    const text = JSON.stringify(result);
    assert.equal(text.includes(BRAVE_FIXTURE), false);
    // A failure is told in the server's words, never the endpoint's.
    assert.match(
      text,
      /The web-search connection test failed with HTTP 401\. The Settings page shows the details: \/settings\/web-search\./,
    );
    assert.equal(text.includes("X-Subscription-Token"), false);
  });

  test("a key too short to scrub from ordinary text is never echoed", async () => {
    await saveSettings({ brave: { enabled: true, apiKey: "privkey" } });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("bad key: privkey", { status: 401 })),
    );
    const text = JSON.stringify(
      await settingsUpdate!.execute({ test: ["web-search"] }, {} as never),
    );
    assert.equal(text.includes("privkey"), false);
  });

  test("a key replaced while its test is out is never echoed", async () => {
    const oldKey = "OLD_FIXTURE_BRAVE_VALUE";
    const newKey = "NEW_FIXTURE_BRAVE_VALUE";
    await saveSettings({ brave: { enabled: true, apiKey: oldKey } });
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        await gate;
        return new Response(`denied ${oldKey}`, { status: 401 });
      }),
    );
    const pending = settingsUpdate!.execute(
      { test: ["web-search"] },
      {} as never,
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    await saveSettings({ brave: { apiKey: newKey } });
    release();
    assert.equal(JSON.stringify(await pending).includes(oldKey), false);
  });

  test("a Basic auth echo of email and token is scrubbed", async () => {
    await saveSettings({
      jira: {
        enabled: true,
        atlassianEmail: "me@example.com",
        atlassianToken: "JIRA_WRITEONLY_TOKEN",
      },
    });
    const basic = Buffer.from("me@example.com:JIRA_WRITEONLY_TOKEN").toString(
      "base64",
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(`denied ${basic}`, { status: 401 })),
    );
    const result = await settingsUpdate!.execute(
      { test: ["jira"] },
      {} as never,
    );
    const text = JSON.stringify(result);
    assert.equal(text.includes(basic), false);
    assert.equal(text.includes("JIRA_WRITEONLY_TOKEN"), false);
  });

  test("credentials in a URL are never read back", async () => {
    for (const baseUrl of [
      "https://alice:URL_PASSWORD_1@example.invalid/v1",
      "https://alice%40corp:URL%2FPASSWORD%3A2@example.invalid/v1",
      // An unescaped `@` in the password: userinfo ends at the last one.
      "https://alice:URL_PASSWORD_1@URL_PASSWORD_TAIL@example.invalid/v1",
    ]) {
      await saveSettings({ forgejo: { baseUrl } });
      const result = await settingsRead!.execute(
        { paths: ["forgejo.baseUrl"] },
        {} as never,
      );
      const text = JSON.stringify(result);
      assert.equal(
        /URL_PASSWORD_1|URL%2FPASSWORD|alice/.test(text),
        false,
        text,
      );
      assert.match(text, /https:\/\/\[redacted\]@example\.invalid\/v1/);
    }
  });

  test("a corrupt settings file never quotes its contents in an error", async () => {
    const { writeFileSync, rmSync, existsSync, renameSync } =
      await import("node:fs");
    const { join } = await import("node:path");
    const { DATA_DIR } = await import("../../config.ts");
    const path = join(DATA_DIR, "settings", "context7.json");
    const saved = `${path}.test-saved`;
    const hadFile = existsSync(path);
    if (hadFile) renameSync(path, saved);
    writeFileSync(path, '{"apiKey": "CORRUPT_FILE_SECRET" oops');
    try {
      await assert.rejects(
        settingsRead!.execute({ section: "context7" }, {} as never),
        (err: Error) =>
          /not valid JSON/.test(err.message) &&
          !err.message.includes("CORRUPT_FILE_SECRET"),
      );
    } finally {
      rmSync(path);
      if (hadFile) renameSync(saved, path);
    }
  });
});

describe("arguments are checked before anything changes", () => {
  test("an omitted value never clears or disconnects", async () => {
    await saveSettings({ brave: { apiKey: KEPT_FIXTURE } });
    for (const path of ["brave.apiKey", "google.connection"])
      await assert.rejects(
        call(settingsUpdate, { changes: [{ path }] }),
        /changes\[0\]\.value is required/,
      );
    assert.equal(getSettings().brave.apiKeyConfigured, true);
  });

  test("unknown fields, sections and malformed shapes are refused", async () => {
    const refuse = (
      tool: typeof settingsRead,
      params: unknown,
      pattern: RegExp,
    ) => assert.rejects(call(tool, params as Record<string, unknown>), pattern);
    await refuse(settingsRead, { section: "nope" }, /Unknown section: nope/);
    await refuse(settingsRead, { extra: 1 }, /unknown fields: extra/);
    await refuse(settingsRead, { paths: "memory.maxCards" }, /paths must be/);
    await refuse(
      settingsUpdate,
      { changes: [{ path: "sessionNaming.enabled", value: true, x: 1 }] },
      /changes\[0\] has unknown fields: x/,
    );
    await refuse(
      settingsUpdate,
      { test: ["about"] },
      /about has no connection test/,
    );
    await refuse(
      settingsUpdate,
      { changes: Array.from({ length: 51 }, () => ({ path: "a", value: 1 })) },
      /at most 50/,
    );
  });

  test("a section named twice is tested once", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("{}", { status: 401 })),
    );
    const { tests } = (await call(settingsUpdate, {
      test: ["context7", "context7"],
    })) as { tests: unknown[] };
    assert.equal(tests.length, 1);
  });

  test("a cancelled call writes nothing", async () => {
    const before = getSettings().sessionNaming.enabled;
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      settingsUpdate!.execute(
        { changes: [{ path: "sessionNaming.enabled", value: !before }] },
        { signal: controller.signal } as never,
      ),
    );
    assert.equal(getSettings().sessionNaming.enabled, before);
  });
});

describe("gateway client mode (AC12)", () => {
  test("settings_update names the shared-setting reach", () => {
    assert.ok(
      settingsUpdate!.description.includes(
        "In gateway client mode, changing a shared setting changes it on every box connected to the gateway, unless that box set it only for itself.",
      ),
    );
  });

  test("entries carry scope and source only while resolution is active", async () => {
    const paths = [
      "permanentAssistant.name",
      "permanentAssistant.modelId",
      "browserTools.headed",
      "brave.apiKey",
    ];
    const read = async () =>
      (await call(settingsRead, { paths })).settings as Record<
        string,
        unknown
      >[];
    const inactive = await read();
    for (const entry of inactive) {
      assert.equal("scope" in entry, false);
      assert.equal("source" in entry, false);
    }
    const { installGatewaySettings } =
      await import("../../gatewaySettingsSync.ts");
    const uninstall = installGatewaySettings({
      view: () => ({
        capability: "supported",
        state: "current",
        namespace: "ns",
        userId: "u1",
        connectedUserId: "u1",
        generation: 1,
        receivedAt: undefined,
        entries: new Map<string, { revision: number; value: unknown }>([
          ["@profile", { revision: 1, value: { initialized: true } }],
          ["permanentAssistant.name", { revision: 2, value: "Gateway name" }],
        ]),
      }),
      subscribe: () => () => {},
      write: () => Promise.reject(new Error("unexpected gateway write")),
    });
    try {
      const byPath = new Map((await read()).map((e) => [e.path, e]));
      assert.deepEqual(
        [...byPath.values()].map((e) => [e.path, e.scope, e.source]),
        [
          ["permanentAssistant.name", "shared", "gateway"],
          ["permanentAssistant.modelId", "shared", "default"],
          ["browserTools.headed", "box", "box"],
          ["brave.apiKey", "secret", undefined],
        ],
      );
      assert.equal(
        byPath.get("permanentAssistant.name")!.value,
        "Gateway name",
      );
    } finally {
      uninstall();
    }
    assert.deepEqual(await read(), inactive);
  });
});

describe("gateway client mode entries (AC12)", () => {
  const KINDS = [
    "permanentAssistant.name", // value
    "brave.apiKey", // secret
    "google.connection", // oauth
    "google.redirectUri", // readonly
  ];
  const read = async (paths: string[]) =>
    new Map(
      (
        (await call(settingsRead, { paths })).settings as Record<
          string,
          unknown
        >[]
      ).map((entry) => [entry.path as string, entry]),
    );
  const keysOf = (entries: Map<string, Record<string, unknown>>) =>
    Object.fromEntries(
      [...entries].map(([path, entry]) => [path, Object.keys(entry).sort()]),
    );
  const TODAY = {
    "permanentAssistant.name": ["access", "label", "path", "type", "value"],
    "brave.apiKey": ["access", "configured", "label", "path", "type"],
    "google.connection": ["access", "connected", "label", "path"],
    "google.redirectUri": ["access", "label", "path", "value"],
  };

  /** A gateway profile that takes writes and echoes them. */
  async function activeProfile(values: Record<string, unknown>) {
    const { installGatewaySettings } =
      await import("../../gatewaySettingsSync.ts");
    let revision = 0;
    let entries = new Map<string, { revision: number; value: unknown }>(
      Object.entries({ "@profile": { initialized: true }, ...values }).map(
        ([id, value]) => [id, { revision: ++revision, value }],
      ),
    );
    const listeners = new Set<() => void>();
    const writes: { id: string; value: unknown }[][] = [];
    const uninstall = installGatewaySettings({
      view: () => ({
        capability: "supported",
        state: "current",
        namespace: "ns",
        userId: "u1",
        connectedUserId: "u1",
        generation: 1,
        receivedAt: undefined,
        entries,
      }),
      subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      async write(upserts) {
        writes.push(upserts);
        entries = new Map(entries);
        for (const { id, value } of upserts)
          entries.set(id, { revision: ++revision, value });
        for (const listener of listeners) listener();
        return { applied: true };
      },
    });
    return { writes, uninstall };
  }

  test("inactive entries keep today's exact key sets for value, secret, OAuth and readonly settings", async () => {
    assert.deepEqual(keysOf(await read(KINDS)), TODAY);
  });

  test("active entries add scope, then source and gatewayValue for value settings only", async () => {
    const { mkdirSync, rmSync, writeFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { DATA_DIR } = await import("../../config.ts");
    const overridesPath = join(DATA_DIR, "settings", "box-overrides.json");
    mkdirSync(join(DATA_DIR, "settings"), { recursive: true });
    writeFileSync(
      overridesPath,
      JSON.stringify({
        v: 1,
        overrides: {
          "appearance.turnStatsRow": true,
          "memory.loadingEnabled": false,
        },
      }),
    );
    const box = await activeProfile({
      "permanentAssistant.name": "Gateway name",
      "appearance.turnStatsRow": false,
    });
    try {
      const kinds = await read(KINDS);
      assert.deepEqual(keysOf(kinds), {
        "permanentAssistant.name": [
          ...TODAY["permanentAssistant.name"],
          "scope",
          "source",
        ].sort(),
        "brave.apiKey": [...TODAY["brave.apiKey"], "scope"].sort(),
        "google.connection": [...TODAY["google.connection"], "scope"].sort(),
        "google.redirectUri": [...TODAY["google.redirectUri"], "scope"].sort(),
      });
      assert.equal(kinds.get("brave.apiKey")!.scope, "secret");
      assert.equal(kinds.get("google.connection")!.scope, "secret");
      assert.equal(kinds.get("google.redirectUri")!.scope, "box");

      const entries = await read([
        "peerSpawnRuntimes",
        "permanentAssistant.name",
        "appearance.turnStatsRow",
        "memory.loadingEnabled",
        "permanentAssistant.modelId",
        "browserTools.headed",
      ]);
      const origin = (path: string) => {
        const { scope, source, gatewayValue } = entries.get(path)!;
        return "gatewayValue" in entries.get(path)!
          ? { scope, source, gatewayValue }
          : { scope, source };
      };
      // Approving a runtime on one box approves it on every box.
      assert.deepEqual(origin("peerSpawnRuntimes"), {
        scope: "shared",
        source: "default",
      });
      assert.deepEqual(origin("permanentAssistant.name"), {
        scope: "shared",
        source: "gateway",
      });
      assert.deepEqual(origin("appearance.turnStatsRow"), {
        scope: "shared",
        source: "box",
        gatewayValue: false,
      });
      assert.equal(entries.get("appearance.turnStatsRow")!.value, true);
      assert.deepEqual(origin("memory.loadingEnabled"), {
        scope: "shared",
        source: "box",
      });
      assert.deepEqual(origin("permanentAssistant.modelId"), {
        scope: "shared",
        source: "default",
      });
      assert.deepEqual(origin("browserTools.headed"), {
        scope: "box",
        source: "box",
      });

      // settings_update's saved entries come from the same builder.
      const updated = await call(settingsUpdate, {
        changes: [{ path: "profile.displayName", value: "Shared person" }],
      });
      assert.deepEqual(box.writes, [
        [{ id: "profile.displayName", value: "Shared person" }],
      ]);
      assert.deepEqual(updated.saved, [
        {
          path: "profile.displayName",
          label: "Display name",
          access: "value",
          type: "string",
          value: "Shared person",
          scope: "shared",
          source: "gateway",
        },
      ]);
    } finally {
      box.uninstall();
      rmSync(overridesPath, { force: true });
    }
    assert.deepEqual(keysOf(await read(KINDS)), TODAY);
  });

  test("B5: no tool reaches an override or Replace (Task-1652 PR3)", async () => {
    const { vi } = await import("vitest");
    const sync = await import("../../gatewaySettingsSync.ts");
    const spies = [
      vi.spyOn(sync, "setSettingOverrides"),
      vi.spyOn(sync, "clearSettingOverrides"),
      vi.spyOn(sync, "replaceGatewaySettings"),
    ];
    const box = await activeProfile({ "permanentAssistant.name": "Gateway" });
    try {
      await call(settingsUpdate, {
        changes: [
          { path: "permanentAssistant.name", value: "Agent name" },
          { path: "permanentAssistant.modelId", value: "agent-model" },
        ],
      });
      await call(settingsRead, { paths: ["permanentAssistant.name"] });
      for (const spy of spies) assert.equal(spy.mock.calls.length, 0);
      // Every write went to the gateway profile, none to an override.
      assert.equal(box.writes.length, 1);
      // And no settings tool takes a path's reach as an argument.
      for (const tool of settingsTools)
        assert.doesNotMatch(
          JSON.stringify(tool.parameters),
          /override|replace|onlyThisBox|gatewayValue/i,
          tool.name,
        );
    } finally {
      box.uninstall();
      for (const spy of spies) spy.mockRestore();
    }
  });
});
