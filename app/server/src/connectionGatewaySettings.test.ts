/**
 * The three gateway settings commands at the connection (Task-1652 PR3 AC1,
 * AC4, AC8, AC12): the validator's shapes, exactly one terminal per request
 * through `connection.handle`'s settlement, local mode's `settings` message
 * unchanged, and a refusal that touches no file.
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
import { inflateRawSync } from "node:zlib";
import { afterEach, describe, test, vi } from "vitest";
import type { ClientMessage, ServerMessage } from "@assistant/shared";
import { APP_SETTINGS_PATH } from "./appSettingsFile.ts";
import { DATA_DIR } from "./config.ts";
import { Connection } from "./connection.ts";
import {
  GatewaySettingsWriteError,
  OVERRIDE_INACTIVE_TEXT,
  REPLACE_OFFLINE_TEXT,
  REPLACE_REFUSED_TEXT,
  SHARED_SETTING_OFFLINE_TEXT,
  SHARED_SETTING_REFUSED_TEXT,
  type GatewaySettingsPort,
  type GatewaySettingsView,
} from "./gatewaySettingsResolution.ts";
import { installGatewaySettings } from "./gatewaySettingsSync.ts";
import { getSettings } from "./settings.ts";
import { validateClientMessage } from "./validateClientMessage.ts";

const OVERRIDES_PATH = join(DATA_DIR, "settings", "box-overrides.json");

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
  vi.restoreAllMocks();
  rmSync(OVERRIDES_PATH, { force: true });
  rmSync(APP_SETTINGS_PATH, { force: true });
});

function connect() {
  const sent: ServerMessage[] = [];
  const connection = new Connection({
    OPEN: 1,
    readyState: 1,
    // A frame at or above the compression threshold is raw DEFLATE.
    send: (raw: string | Buffer) =>
      sent.push(
        JSON.parse(
          typeof raw === "string" ? raw : inflateRawSync(raw).toString("utf8"),
        ) as ServerMessage,
      ),
  } as unknown as ConstructorParameters<typeof Connection>[0]);
  cleanups.push(() => connection.dispose());
  return { connection, sent };
}

/** The terminal messages for `requestId`: settles and errors. */
const terminals = (sent: ServerMessage[], requestId: string) =>
  sent.filter(
    (message) =>
      (message.type === "mutationSettled" || message.type === "error") &&
      message.requestId === requestId,
  );

/**
 * An installed port whose profile is initialized; every write fails with
 * `failure` (mode writes refused by default).
 */
function installActive(
  values: Record<string, unknown> = {},
  failure: "offline" | "refused" = "refused",
): void {
  let revision = 0;
  const view: GatewaySettingsView = {
    capability: "supported",
    state: "current",
    namespace: "ns",
    userId: "u1",
    connectedUserId: "u1",
    generation: 1,
    receivedAt: "2026-12-15T00:00:00.000Z",
    entries: new Map(
      Object.entries({ "@profile": { initialized: true }, ...values }).map(
        ([id, value]) => [id, { revision: ++revision, value }],
      ),
    ),
  };
  const port: GatewaySettingsPort = {
    view: () => view,
    subscribe: () => () => {},
    write: () => Promise.reject(new GatewaySettingsWriteError(failure)),
  };
  cleanups.push(installGatewaySettings(port));
}

const COMMANDS = [
  "setSettingOverride",
  "clearSettingOverride",
  "replaceGatewaySettings",
] as const;

describe("PR3 the validator", () => {
  test("accepts the three commands' shapes", () => {
    for (const type of ["setSettingOverride", "clearSettingOverride"])
      for (const paths of [
        ["profile.displayName"],
        ["permanentAssistant.modelId", "github.enabled"],
        Array.from({ length: 64 }, (_, i) =>
          i === 0 ? "profile.displayName" : `profile.displayName`,
        ).slice(0, 1),
      ])
        assert.deepEqual(
          validateClientMessage({ type, paths, requestId: "r" }).ok,
          true,
          `${type} ${paths.join()}`,
        );
    assert.equal(
      validateClientMessage({ type: "replaceGatewaySettings", requestId: "r" })
        .ok,
      true,
    );
  });

  test("refuses paths that are empty, too many, repeated or not shared, without echoing them", () => {
    const many = Array.from({ length: 65 }, (_, i) => `x${i}`);
    const cases: [unknown, string][] = [
      [[], "paths must name 1 to 64 settings"],
      [many, "paths must name 1 to 64 settings"],
      [
        ["profile.displayName", "profile.displayName"],
        "paths must be distinct",
      ],
      [["browserTools.headed"], "paths must name shared settings"],
      [["github.token"], "paths must name shared settings"],
      [["no.such.secret-path"], "paths must name shared settings"],
    ];
    for (const [paths, reason] of cases) {
      const result = validateClientMessage({
        type: "setSettingOverride",
        paths,
        requestId: "r",
      });
      assert.deepEqual(result.ok ? result : { reason: result.reason }, {
        reason,
      });
    }
    for (const raw of [
      { type: "setSettingOverride", paths: ["profile.displayName"] },
      {
        type: "clearSettingOverride",
        paths: "profile.displayName",
        requestId: "r",
      },
      { type: "replaceGatewaySettings" },
    ])
      assert.equal(validateClientMessage(raw).ok, false, JSON.stringify(raw));
  });
});

describe("PR3 local mode (no port)", () => {
  test("the settings message carries only the settings", async () => {
    const { connection, sent } = connect();
    await connection.handle({ type: "requestSettings" });
    const message = sent.find((m) => m.type === "settings");
    assert.deepEqual(Object.keys(message ?? {}).sort(), ["settings", "type"]);
  });

  test("each command gets exactly one terminal, a stamped error, and touches no file", async () => {
    mkdirSync(join(DATA_DIR, "settings"), { recursive: true });
    writeFileSync(
      APP_SETTINGS_PATH,
      JSON.stringify({ profile: { displayName: "A" } }),
    );
    const before = readFileSync(APP_SETTINGS_PATH, "utf8");
    const { connection, sent } = connect();
    const expected = {
      setSettingOverride: OVERRIDE_INACTIVE_TEXT,
      clearSettingOverride: OVERRIDE_INACTIVE_TEXT,
      replaceGatewaySettings: REPLACE_OFFLINE_TEXT,
    };
    for (const type of COMMANDS) {
      const requestId = `local-${type}`;
      await connection.handle({
        type,
        requestId,
        ...(type === "replaceGatewaySettings"
          ? {}
          : { paths: ["profile.displayName"] }),
      } as ClientMessage);
      const answer = terminals(sent, requestId);
      assert.equal(answer.length, 1, type);
      assert.deepEqual(answer[0], {
        type: "error",
        message: expected[type],
        requestId,
      });
    }
    assert.equal(existsSync(OVERRIDES_PATH), false);
    assert.equal(readFileSync(APP_SETTINGS_PATH, "utf8"), before);
  });
});

describe("PR3 an installed port", () => {
  test("the settings message adds the status, sources and gateway values", async () => {
    installActive({ "profile.displayName": "GW" });
    const { connection, sent } = connect();
    await connection.handle({ type: "requestSettings" });
    const message = sent.find((m) => m.type === "settings");
    assert.ok(message?.type === "settings");
    assert.deepEqual(message.sharedSettings, {
      state: "live",
      receivedAt: "2026-12-15T00:00:00.000Z",
    });
    assert.equal(message.settingSources?.["profile.displayName"], "gateway");
    assert.deepEqual(message.gatewayValues, {});
  });

  test("a successful override settles once; a failed one and a refused Replace each error once", async () => {
    installActive({ "profile.displayName": "GW" });
    const { connection, sent } = connect();
    await connection.handle({
      type: "setSettingOverride",
      paths: ["profile.displayName"],
      requestId: "ok",
    });
    assert.deepEqual(terminals(sent, "ok"), [
      { type: "mutationSettled", requestId: "ok" },
    ]);
    assert.deepEqual(
      JSON.parse(readFileSync(OVERRIDES_PATH, "utf8")).overrides,
      { "profile.displayName": "GW" },
    );
    assert.equal(statSync(OVERRIDES_PATH).mode & 0o777, 0o600);

    writeFileSync(OVERRIDES_PATH, "{broken");
    await connection.handle({
      type: "clearSettingOverride",
      paths: ["profile.displayName"],
      requestId: "bad-file",
    });
    assert.deepEqual(terminals(sent, "bad-file"), [
      {
        type: "error",
        message: "The box's setting overrides can't be read.",
        requestId: "bad-file",
      },
    ]);
    assert.equal(readFileSync(OVERRIDES_PATH, "utf8"), "{broken");

    await connection.handle({
      type: "replaceGatewaySettings",
      requestId: "refused",
    });
    assert.deepEqual(terminals(sent, "refused"), [
      { type: "error", message: REPLACE_REFUSED_TEXT, requestId: "refused" },
    ]);
  });

  test("a failed override write is a plain failed save: no internal text, logged only", async () => {
    installActive({ "profile.displayName": "GW" });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    // The private writer's temporary file cannot be created.
    mkdirSync(`${OVERRIDES_PATH}.tmp`, { recursive: true });
    cleanups.push(() =>
      rmSync(`${OVERRIDES_PATH}.tmp`, { recursive: true, force: true }),
    );
    const { connection, sent } = connect();
    await connection.handle({
      type: "setSettingOverride",
      paths: ["profile.displayName"],
      requestId: "write-failed",
    });
    assert.deepEqual(terminals(sent, "write-failed"), [
      {
        type: "error",
        message: "Failed to save settings",
        requestId: "write-failed",
      },
    ]);
    assert.equal(existsSync(OVERRIDES_PATH), false);
    const logged = warn.mock.calls.map((call) => call.join(" "));
    assert.ok(
      logged.some((line) =>
        /^\[gateway-settings\] a settings action failed \([A-Z]+\)$/.test(line),
      ),
      logged.join("\n"),
    );
    assert.ok(!logged.some((line) => line.includes(DATA_DIR)));
  });
});

describe("F020 an accepted Replace whose local effect fails", () => {
  test("is one settle, never a failed save, and its log holds no value", async () => {
    const { saveSettings } = await import("./settingsService.ts");
    const { getSettings } = await import("./settings.ts");
    await saveSettings({
      permanentAssistant: {
        ...getSettings().permanentAssistant,
        modelId: "synthetic-local-model",
      },
    });
    const pa = await import("./permanentAssistant.ts");
    const rotation = vi
      .spyOn(pa, "rotatePermanentAssistantSession")
      .mockRejectedValue(new Error("synthetic rotation failure"));
    let view: GatewaySettingsView = {
      capability: "supported",
      state: "current",
      namespace: "ns",
      userId: "u1",
      connectedUserId: "u1",
      generation: 1,
      receivedAt: "2026-12-15T00:00:00.000Z",
      entries: new Map<string, { revision: number; value: unknown }>([
        ["@profile", { revision: 1, value: { initialized: true } }],
        [
          "permanentAssistant.modelId",
          { revision: 2, value: "synthetic-gw-model" },
        ],
      ]),
    };
    const port: GatewaySettingsPort = {
      view: () => view,
      subscribe: () => () => {},
      write: (upserts, options) => {
        if (options?.mode !== "replace")
          return Promise.reject(new GatewaySettingsWriteError("refused"));
        view = {
          ...view,
          entries: new Map([
            ["@profile", { revision: 3, value: { initialized: true } }],
            ...upserts.map(
              ({ id, value }, index) =>
                [id, { revision: 4 + index, value }] as const,
            ),
          ]),
        };
        return Promise.resolve({ applied: true });
      },
    };
    cleanups.push(installGatewaySettings(port));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { connection, sent } = connect();
    await connection.handle({
      type: "replaceGatewaySettings",
      requestId: "settings:replace",
    });
    assert.deepEqual(terminals(sent, "settings:replace"), [
      { type: "mutationSettled", requestId: "settings:replace" },
    ]);
    assert.equal(rotation.mock.calls.length, 1);
    assert.equal(
      getSettings().permanentAssistant.modelId,
      "synthetic-local-model",
    );
    const logged = warn.mock.calls.map((call) => call.join(" "));
    for (const secret of [
      "synthetic rotation failure",
      "synthetic-local-model",
      "synthetic-gw-model",
    ])
      assert.ok(!logged.some((line) => line.includes(secret)), secret);
  });
});

describe("F013 an ordinary settings save", () => {
  for (const [failure, text] of [
    ["offline", SHARED_SETTING_OFFLINE_TEXT],
    ["refused", SHARED_SETTING_REFUSED_TEXT],
  ] as const)
    test(`a shared edit the gateway write fails ${failure} answers that fixed text as it is, once`, async () => {
      installActive({ "profile.displayName": "GW" }, failure);
      const { connection, sent } = connect();
      await connection.handle({
        type: "writeSettings",
        writes: [{ path: "profile.displayName", value: "Box" }],
        requestId: "save",
      });
      assert.deepEqual(terminals(sent, "save"), [
        { type: "error", message: text, requestId: "save" },
      ]);
    });

  test("any other failure keeps the generic prefix", async () => {
    // Local mode: app.json cannot be written (its temporary file is a
    // directory).
    mkdirSync(`${APP_SETTINGS_PATH}.tmp`, { recursive: true });
    cleanups.push(() =>
      rmSync(`${APP_SETTINGS_PATH}.tmp`, { recursive: true, force: true }),
    );
    const { connection, sent } = connect();
    await connection.handle({
      type: "writeSettings",
      writes: [{ path: "profile.displayName", value: "Box" }],
      requestId: "local",
    });
    const [terminal, ...rest] = terminals(sent, "local");
    assert.deepEqual(rest, []);
    assert.equal(terminal?.type, "error");
    assert.match(
      (terminal as { message: string }).message,
      /^Failed to save settings: /,
    );
  });
});

describe("F013 every integration section's ordinary save", () => {
  const SECTIONS = [
    ["jira", "updateJiraSettings"],
    ["confluence", "updateConfluenceSettings"],
    ["tempo", "updateTempoSettings"],
    ["google", "updateGoogleSettings"],
    ["slack", "updateSlackSettings"],
    ["brave", "updateBraveSettings"],
    ["context7", "updateContext7Settings"],
    ["github", "updateGithubSettings"],
    ["forgejo", "updateForgejoSettings"],
  ] as const;
  for (const [section, type] of SECTIONS)
    for (const [failure, text] of [
      ["offline", SHARED_SETTING_OFFLINE_TEXT],
      ["refused", SHARED_SETTING_REFUSED_TEXT],
    ] as const)
      test(`${type}: a shared edit the gateway write fails ${failure} answers that fixed text as it is, once`, async () => {
        installActive({ [`${section}.enabled`]: false }, failure);
        const { connection, sent } = connect();
        const message = { type, patch: { enabled: true }, requestId: "save" };
        const valid = validateClientMessage(message);
        assert.equal(valid.ok, true);
        await connection.handle(message as ClientMessage);
        assert.deepEqual(terminals(sent, "save"), [
          { type: "error", message: text, requestId: "save" },
        ]);
      });

  test("save-and-test's shared save says the fixed text as it is, once", async () => {
    installActive({ "jira.enabled": false }, "offline");
    const { connection, sent } = connect();
    await connection.handle({
      type: "saveAndTestJiraSettings",
      patch: { enabled: true },
      requestId: "save-test",
    } as ClientMessage);
    assert.deepEqual(terminals(sent, "save-test"), [
      {
        type: "error",
        message: SHARED_SETTING_OFFLINE_TEXT,
        requestId: "save-test",
      },
    ]);
  });

  test("Jira, Confluence and Tempo's Save and test validate only a string request id", () => {
    for (const integration of ["Jira", "Confluence", "Tempo"])
      for (const [requestId, ok] of [
        [undefined, true],
        ["settings:synthetic", true],
        [5, false],
      ] as const)
        assert.equal(
          validateClientMessage({
            type: `saveAndTest${integration}Settings`,
            patch: { enabled: true },
            ...(requestId !== undefined ? { requestId } : {}),
          }).ok,
          ok,
          `${integration} ${String(requestId)}`,
        );
  });

  for (const integration of ["Jira", "Confluence", "Tempo"] as const)
    for (const [failure, text] of [
      ["offline", SHARED_SETTING_OFFLINE_TEXT],
      ["refused", SHARED_SETTING_REFUSED_TEXT],
    ] as const)
      test(`saveAndTest${integration}Settings: a shared save the gateway write fails ${failure}, before any test, is one error stamped with its request`, async () => {
        const section = integration.toLowerCase();
        installActive({ [`${section}.enabled`]: false }, failure);
        const { connection, sent } = connect();
        const message = {
          type: `saveAndTest${integration}Settings`,
          patch: { enabled: true },
          requestId: "settings:save-test",
        };
        assert.equal(validateClientMessage(message).ok, true);
        await connection.handle(message as ClientMessage);
        // The only error, and the only frame: no status, no settle.
        assert.deepEqual(sent, [
          { type: "error", message: text, requestId: "settings:save-test" },
        ]);
      });

  for (const [integration, module, tester] of [
    ["Jira", "./jiraSettings.ts", "testJiraSettings"],
    ["Confluence", "./confluenceSettings.ts", "testConfluenceSettings"],
    ["Tempo", "./tempoSettings.ts", "testTempoSettings"],
  ] as const)
    test(`saveAndTest${integration}Settings: a save that lands keeps its status message, then settles once`, async () => {
      const status = { ok: true, checkedAt: 1, message: "Synthetic" };
      vi.spyOn(
        await import("./settingsService.ts"),
        "saveSettings",
      ).mockResolvedValueOnce(getSettings());
      vi.spyOn(
        (await import(module)) as Record<string, () => Promise<unknown>>,
        tester,
      ).mockResolvedValueOnce(status);
      const { connection, sent } = connect();
      await connection.handle({
        type: `saveAndTest${integration}Settings`,
        patch: { enabled: true },
        requestId: "settings:save-test",
      } as ClientMessage);
      assert.deepEqual(
        sent.map((message) => message.type),
        [`${integration.toLowerCase()}Status`, "mutationSettled"],
      );
      assert.deepEqual((sent[0] as { status: unknown }).status, status);
      assert.equal("requestId" in sent[0]!, false);
      assert.deepEqual(terminals(sent, "settings:save-test"), [
        { type: "mutationSettled", requestId: "settings:save-test" },
      ]);
    });

  test("any other failure keeps the section's prefix", async () => {
    installActive({ "google.enabled": false });
    vi.spyOn(
      await import("./settingsService.ts"),
      "saveSettings",
    ).mockRejectedValueOnce(new Error("synthetic disk failure"));
    const { connection, sent } = connect();
    await connection.handle({
      type: "updateGoogleSettings",
      patch: { enabled: true },
      requestId: "local",
    });
    assert.deepEqual(terminals(sent, "local"), [
      {
        type: "error",
        message:
          "Failed to save Google Workspace settings: synthetic disk failure",
        requestId: "local",
      },
    ]);
  });
});

describe("Task-1657 writeSettings at the connection", () => {
  const WINDOWS = "models.compactionWindows";
  const GPT = "openai-codex:gpt-5.4";

  test("a save echoes the settings, then settles its request once", async () => {
    const before = getSettings().models;
    const { connection, sent } = connect();
    // The echo is the hub's broadcast to every client, the writer included.
    const { hub } = await import("./hub.ts");
    hub.register(connection);
    cleanups.push(() => hub.unregister(connection));
    const message: ClientMessage = {
      type: "writeSettings",
      writes: [{ path: WINDOWS, key: GPT, value: 255_616 }],
      requestId: "write",
    };
    assert.equal(validateClientMessage(message).ok, true);
    await connection.handle(message);
    const echo = sent.findIndex(
      (m) =>
        m.type === "settings" &&
        m.settings.models.compactionWindows[GPT] === 255_616,
    );
    const settled = sent.findIndex(
      (m) => m.type === "mutationSettled" && m.requestId === "write",
    );
    assert.ok(echo >= 0, "the settings echo carries the entry");
    assert.ok(settled > echo, "settled after the echo");
    assert.deepEqual(terminals(sent, "write"), [
      { type: "mutationSettled", requestId: "write" },
    ]);
    assert.deepEqual(
      JSON.parse(readFileSync(APP_SETTINGS_PATH, "utf8")).models
        .compactionWindows,
      { ...before.compactionWindows, [GPT]: 255_616 },
    );
  });

  test("a peer row write echoes the settings, then settles (Task-1661)", async () => {
    const { connection, sent } = connect();
    const { hub } = await import("./hub.ts");
    hub.register(connection);
    cleanups.push(() => hub.unregister(connection));
    const row = {
      id: "t1661-row",
      relativeCost: "low",
      provider: "claude-sdk",
      modelId: "t1661-model",
      thinkingLevel: "high",
      enabled: true,
    };
    const message: ClientMessage = {
      type: "writeSettings",
      writes: [{ path: "peerSpawnRuntimes", key: row.id, value: row }],
      requestId: "row",
    };
    assert.equal(validateClientMessage(message).ok, true);
    await connection.handle(message);
    const echo = sent.findIndex(
      (m) =>
        m.type === "settings" &&
        m.settings.peerSpawnRuntimes.some((r) => r.id === row.id),
    );
    const settled = sent.findIndex(
      (m) => m.type === "mutationSettled" && m.requestId === "row",
    );
    assert.ok(echo >= 0, "the settings echo carries the row");
    assert.ok(settled > echo, "settled after the echo");
    assert.deepEqual(terminals(sent, "row"), [
      { type: "mutationSettled", requestId: "row" },
    ]);
    assert.deepEqual(
      JSON.parse(readFileSync(APP_SETTINGS_PATH, "utf8")).peerSpawnRuntimes,
      [row],
    );
  });

  for (const [name, write] of [
    ["a zero window", { path: WINDOWS, key: GPT, value: 0 }],
    ["a fractional window", { path: WINDOWS, key: GPT, value: 1.5 }],
    ["a key without a provider", { path: WINDOWS, key: "gpt", value: 1_000 }],
    ["a value of the wrong kind", { path: "sessionNaming.enabled", value: 3 }],
  ] as const)
    test(`${name} is one stamped error and touches no file`, async () => {
      const { connection, sent } = connect();
      const message = {
        type: "writeSettings",
        writes: [write],
        requestId: "bad",
      };
      assert.equal(validateClientMessage(message).ok, true);
      const bytes = existsSync(APP_SETTINGS_PATH)
        ? readFileSync(APP_SETTINGS_PATH, "utf8")
        : undefined;
      await connection.handle(message as ClientMessage);
      const [terminal, ...rest] = terminals(sent, "bad");
      assert.deepEqual(rest, []);
      assert.equal(terminal?.type, "error");
      assert.match(
        (terminal as { message: string }).message,
        /^Failed to save settings: /,
      );
      assert.equal(
        existsSync(APP_SETTINGS_PATH)
          ? readFileSync(APP_SETTINGS_PATH, "utf8")
          : undefined,
        bytes,
      );
    });

  for (const [failure, text] of [
    ["offline", SHARED_SETTING_OFFLINE_TEXT],
    ["refused", SHARED_SETTING_REFUSED_TEXT],
  ] as const)
    test(`a shared write the gateway fails ${failure} answers that fixed text as it is, once`, async () => {
      installActive({ [WINDOWS]: {} }, failure);
      const { connection, sent } = connect();
      await connection.handle({
        type: "writeSettings",
        writes: [{ path: WINDOWS, key: GPT, value: 255_616 }],
        requestId: "shared",
      });
      assert.deepEqual(terminals(sent, "shared"), [
        { type: "error", message: text, requestId: "shared" },
      ]);
    });
});
