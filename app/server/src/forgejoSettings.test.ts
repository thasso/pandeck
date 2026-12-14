import assert from "node:assert/strict";
import { readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test, vi } from "vitest";
import type { AppSettings } from "@assistant/shared";
import { DATA_DIR } from "./config.ts";
import type {
  ForgejoApiConfig,
  ForgejoGatewayRequest,
} from "./forgejoClient.ts";
import {
  forgetGatewayForgejoInstance,
  getForgejoBaseUrl,
  getForgejoConfigIfAvailable,
  getForgejoToolConfig,
  getForgejoSettings,
  isForgejoConfigured,
  rememberGatewayForgejoInstance,
  testForgejoSettings,
  updateForgejoSettings,
} from "./forgejoSettings.ts";
import { installRemoteForgejo } from "./remoteForgejo.ts";
import { announceSettingsWritten } from "./settingsService.ts";
import { settingsStatusReply } from "./settingsStatusReply.ts";
import { installTestGatewayStatusPort } from "./test/gatewayStatusPort.ts";

vi.mock("./settingsService.ts", () => ({ announceSettingsWritten: vi.fn() }));

/** The token a config carries; undefined for a gateway config. */
const tokenOf = (config: ForgejoApiConfig | null): string | undefined =>
  config && "token" in config ? config.token : undefined;

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, renameSync: vi.fn(fs.renameSync) };
});

let uninstall: (() => void) | undefined;

afterEach(() => {
  uninstall?.();
  uninstall = undefined;
  vi.restoreAllMocks();
  updateForgejoSettings({
    enabled: false,
    baseUrl: "",
    clearToken: true,
    defaultOwner: "",
  });
});

function configure(baseUrl: string): void {
  updateForgejoSettings({ enabled: true, baseUrl, token: "tok-1" });
}

test("the token survives a change within the same origin", () => {
  configure("https://git.example.com");
  updateForgejoSettings({ baseUrl: "https://git.example.com/forgejo" });
  assert.equal(tokenOf(getForgejoToolConfig()), "tok-1");
});

test("moving to another host drops the stored token", () => {
  configure("https://git.example.com");
  const settings = updateForgejoSettings({ baseUrl: "https://evil.test" });
  assert.equal(settings.tokenConfigured, false);
  assert.equal(tokenOf(getForgejoToolConfig()), "");
});

test("a token entered with the new host is kept", () => {
  configure("https://git.example.com");
  updateForgejoSettings({ baseUrl: "https://git.example.net", token: "tok-2" });
  assert.equal(tokenOf(getForgejoToolConfig()), "tok-2");
  assert.equal(getForgejoSettings().tokenConfigured, true);
});

test("a failed write leaves the cached settings unchanged", () => {
  configure("https://git.example.com");
  vi.mocked(renameSync).mockImplementationOnce(() => {
    throw new Error("rename failed");
  });
  assert.throws(
    () => updateForgejoSettings({ token: "tok-2", defaultOwner: "new-owner" }),
    /rename failed/,
  );
  assert.equal(tokenOf(getForgejoToolConfig()), "tok-1");
  assert.equal(getForgejoSettings().defaultOwner, "");
});

/** Client mode: a fake link that defaults to answering as `alice`. */
function clientMode(
  respond?: (path: string) => { status: number; body: string } | undefined,
): ForgejoGatewayRequest[] {
  const calls: ForgejoGatewayRequest[] = [];
  const handle = installRemoteForgejo({
    call: (request) => {
      calls.push(request);
      const { status, body } = respond?.(request.path) ?? {
        status: 200,
        body: JSON.stringify(
          request.path === "/version"
            ? { version: "15.0.11" }
            : { login: "alice" },
        ),
      };
      return Promise.resolve({
        ok: true,
        answer: {
          status,
          totalCount: null,
          location: null,
          body: Buffer.from(body),
          truncated: false,
          login: "alice",
        },
      });
    },
  });
  handle.connected(true);
  uninstall = handle.uninstall;
  return calls;
}

const SETTINGS_FILE = join(DATA_DIR, "settings", "forgejo.json");

test("client mode: both getters answer the gateway, never the local token (AC4)", () => {
  configure("https://git.example.com");
  clientMode();
  const tool = getForgejoToolConfig();
  const available = getForgejoConfigIfAvailable();
  assert.ok("gateway" in tool);
  assert.equal(tokenOf(tool), undefined);
  assert.ok(available && "gateway" in available);
  assert.equal(tokenOf(available), undefined);
  assert.equal(tool.baseUrl, "https://git.example.com");
  const settings = getForgejoSettings();
  assert.equal(settings.credentialStore, "gateway");
  // The local file keeps its token, unused.
  assert.equal(settings.tokenConfigured, true);
});

test("client mode: a token patch is refused and writes nothing (AC4)", () => {
  configure("https://git.example.com");
  clientMode();
  const before = readFileSync(SETTINGS_FILE, "utf8");
  assert.throws(
    () => updateForgejoSettings({ token: "tok-2", defaultOwner: "other" }),
    {
      message:
        "In client mode the Forgejo token lives on the gateway. Enter it on the gateway's page.",
    },
  );
  assert.equal(readFileSync(SETTINGS_FILE, "utf8"), before);
  // Default owner stays editable here.
  updateForgejoSettings({ defaultOwner: "acme" });
  assert.equal(getForgejoSettings().defaultOwner, "acme");
});

test("client mode: Test asks an old edge for /version and /user when enabled, no fetch", async () => {
  configure("https://git.example.com");
  const calls = clientMode();
  const fetchSpy = vi.spyOn(globalThis, "fetch");
  const removeStatus = installTestGatewayStatusPort({
    forgejo: async () => ({ state: "outdated" }),
  });
  try {
    const status = await testForgejoSettings();
    assert.deepEqual(status.gateway, { state: "outdated" });
    assert.equal(status.ok, true);
    assert.equal(status.login, "alice");
    assert.equal(status.version, "15.0.11");
    assert.deepEqual(
      calls.map((call) => [call.instance, call.method, call.path]),
      [
        ["https://git.example.com", "GET", "/version"],
        ["https://git.example.com", "GET", "/user"],
      ],
    );
    updateForgejoSettings({ enabled: false });
    const { checkedAt: _at, ...off } = await testForgejoSettings();
    assert.deepEqual(off, {
      ok: true,
      message: "Forgejo tools are disabled.",
      gateway: { state: "outdated" },
    });
    assert.equal(calls.length, 2);
    assert.equal(fetchSpy.mock.calls.length, 0);
  } finally {
    removeStatus();
  }
});

test.each(["/version", "/user"])(
  "client mode: an old edge's %s failure keeps HTTP status without response detail",
  async (path) => {
    updateForgejoSettings({
      enabled: true,
      baseUrl: "https://git.example.com",
    });
    const calls = clientMode((asked) =>
      asked === path
        ? { status: 502, body: JSON.stringify({ message: "Proxy diagnostic" }) }
        : undefined,
    );
    const removeStatus = installTestGatewayStatusPort({
      forgejo: async () => ({ state: "outdated" }),
    });
    try {
      const settings = { forgejo: getForgejoSettings() } as AppSettings;
      const reply = await settingsStatusReply("forgejo", testForgejoSettings, {
        clientMode: true,
        settings: () => settings,
        failure: "Forgejo test failed",
        checkId: 7,
      });
      assert.equal(reply.type, "forgejoStatus");
      assert.equal(reply.checkId, 7);
      assert.equal(reply.settings.forgejo.tokenConfigured, false);
      assert.deepEqual(
        calls.map((call) => call.path),
        path === "/version" ? ["/version"] : ["/version", "/user"],
      );
      const { checkedAt: _at, ...status } = reply.status;
      assert.deepEqual(status, {
        ok: false,
        message: `Forgejo check failed: ForgejoHttpError: Forgejo API returned HTTP 502 for GET /api/v1${path}`,
        gateway: { state: "outdated" },
      });
    } finally {
      removeStatus();
    }
  },
);

test("client mode: a malformed legacy Forgejo reply gets a fixed diagnostic", async () => {
  updateForgejoSettings({ enabled: true, baseUrl: "https://git.example.com" });
  clientMode((path) =>
    path === "/user" ? { status: 200, body: "Not a JSON response" } : undefined,
  );
  const removeStatus = installTestGatewayStatusPort({
    forgejo: async () => ({ state: "outdated" }),
  });
  try {
    const { checkedAt: _at, ...status } = await testForgejoSettings();
    assert.deepEqual(status, {
      ok: false,
      message: "Could not check your gateway.",
      gateway: { state: "outdated" },
    });
  } finally {
    removeStatus();
  }
});

test("client mode: a legacy Forgejo refusal keeps the gateway guidance", async () => {
  updateForgejoSettings({ enabled: true, baseUrl: "https://git.example.com" });
  const handle = installRemoteForgejo({
    call: async () => ({ ok: false, code: "vault_locked" }),
  });
  handle.connected(true);
  uninstall = handle.uninstall;
  const removeStatus = installTestGatewayStatusPort({
    forgejo: async () => ({ state: "outdated" }),
  });
  try {
    const { checkedAt: _at, ...status } = await testForgejoSettings();
    assert.deepEqual(status, {
      ok: false,
      message:
        "Forgejo check failed: ForgejoGatewayError: The vault is locked.",
      gateway: { state: "outdated" },
    });
  } finally {
    removeStatus();
  }
});

test("client mode: 1.15 Forgejo status supplies the result without forgejo.api", async () => {
  configure("https://git.example.com");
  const calls = clientMode();
  const cases = [
    [{ state: "connected", login: "alice" }, true, "Authenticated as alice."],
    [{ state: "connected" }, true, "Forgejo token is valid."],
    [{ state: "absent" }, false, "No Forgejo token on your gateway."],
    [
      { state: "problem", problem: "rejected", login: "alice" },
      false,
      "Forgejo no longer accepts the token on your gateway.",
    ],
    [
      { state: "problem", problem: "reconnect" },
      false,
      "The Forgejo token on your gateway must be entered again.",
    ],
    [
      { state: "off" },
      false,
      "The gateway has no Forgejo instance configured; ask its operator to set one.",
    ],
    [
      { state: "unavailable", reason: "vault_locked" },
      false,
      "Could not check your gateway.",
    ],
  ] as const;
  let gateway: (typeof cases)[number][0] = cases[0][0];
  const forgejo = vi.fn(async () => gateway);
  const removeStatus = installTestGatewayStatusPort({ forgejo });
  try {
    for (const [view, ok, message] of cases) {
      gateway = view;
      const { checkedAt, ...status } = await testForgejoSettings();
      assert.equal(typeof checkedAt, "number");
      assert.deepEqual(status, {
        ok,
        message,
        gateway,
        ...(view.state === "connected" && "login" in view
          ? { login: view.login }
          : {}),
      });
    }
    updateForgejoSettings({ enabled: false });
    const { checkedAt: _at, ...off } = await testForgejoSettings();
    assert.deepEqual(off, {
      ok: true,
      message: "Forgejo tools are disabled.",
      gateway,
    });
    assert.deepEqual(
      forgejo.mock.calls,
      Array.from({ length: cases.length + 1 }, () => [true]),
    );
    assert.deepEqual(calls, []);
  } finally {
    removeStatus();
  }
});

test("the effective gateway instance leaves the local URL and token on disk", async () => {
  configure("https://old.test");
  clientMode();
  assert.equal(getForgejoBaseUrl(), "https://old.test");
  assert.equal(getForgejoSettings().baseUrlFrom, "local");
  try {
    rememberGatewayForgejoInstance("https://g.test");
    assert.equal(getForgejoBaseUrl(), "https://g.test");
    assert.equal(getForgejoConfigIfAvailable()?.baseUrl, "https://g.test");
    assert.equal(getForgejoToolConfig().baseUrl, "https://g.test");
    assert.equal(getForgejoSettings().baseUrl, "https://g.test");
    assert.equal(getForgejoSettings().baseUrlFrom, "gateway");
    updateForgejoSettings({ enabled: false });
    updateForgejoSettings({ enabled: true });
    assert.deepEqual(JSON.parse(readFileSync(SETTINGS_FILE, "utf8")), {
      enabled: true,
      baseUrl: "https://old.test",
      gatewayBaseUrl: "https://g.test",
      token: "tok-1",
      defaultOwner: "",
    });
    rememberGatewayForgejoInstance("");
    assert.equal(getForgejoSettings().baseUrlFrom, "gateway");
    assert.equal(getForgejoBaseUrl(), "");
    assert.equal(isForgejoConfigured(), false);
    assert.equal(getForgejoConfigIfAvailable(), null);
    assert.throws(() => getForgejoToolConfig(), {
      message: "Missing Forgejo base URL. Set it in Settings → Forgejo.",
    });
    uninstall?.();
    assert.equal(getForgejoSettings().baseUrlFrom, "local");
    assert.equal(getForgejoBaseUrl(), "https://old.test");
    assert.equal(tokenOf(getForgejoToolConfig()), "tok-1");
  } finally {
    forgetGatewayForgejoInstance();
  }
  await vi.dynamicImportSettled();
});

test("learning and forgetting write and announce only the changes", async () => {
  configure("https://old.test");
  const announce = vi.mocked(announceSettingsWritten);
  const write = vi.mocked(renameSync);
  announce.mockClear();
  write.mockClear();
  rememberGatewayForgejoInstance("https://g.test");
  rememberGatewayForgejoInstance("https://g.test");
  await vi.dynamicImportSettled();
  assert.equal(write.mock.calls.length, 1);
  assert.deepEqual(announce.mock.calls, [[["forgejo"]]]);
  assert.equal(
    JSON.parse(readFileSync(SETTINGS_FILE, "utf8")).gatewayBaseUrl,
    "https://g.test",
  );
  forgetGatewayForgejoInstance();
  forgetGatewayForgejoInstance();
  await vi.dynamicImportSettled();
  assert.equal(write.mock.calls.length, 2);
  assert.deepEqual(announce.mock.calls, [[["forgejo"]], [["forgejo"]]]);
  assert.equal(
    Object.hasOwn(
      JSON.parse(readFileSync(SETTINGS_FILE, "utf8")),
      "gatewayBaseUrl",
    ),
    false,
  );
});

test("a client-mode URL patch is a no-op if equal and otherwise refused before any effects", async () => {
  configure("https://old.test");
  clientMode();
  const refusal = {
    message:
      "In client mode Forgejo uses your gateway's instance; its base URL is not set here.",
  };
  try {
    const unlearned = readFileSync(SETTINGS_FILE);
    assert.throws(
      () => updateForgejoSettings({ baseUrl: "https://g.test" }),
      refusal,
    );
    assert.deepEqual(readFileSync(SETTINGS_FILE), unlearned);
    rememberGatewayForgejoInstance("https://g.test");
    const learned = readFileSync(SETTINGS_FILE);
    const write = vi.mocked(renameSync);
    write.mockClear();
    assert.equal(
      updateForgejoSettings({ baseUrl: "https://G.test:443/api/v1/" }).baseUrl,
      "https://g.test",
    );
    assert.throws(
      () =>
        updateForgejoSettings({
          baseUrl: "https://old.test",
          enabled: false,
          clearToken: true,
        }),
      refusal,
    );
    assert.deepEqual(readFileSync(SETTINGS_FILE), learned);
    assert.equal(write.mock.calls.length, 0);
    assert.equal(
      updateForgejoSettings({ baseUrl: "https://g.test", enabled: false })
        .enabled,
      false,
    );
    const stored = JSON.parse(readFileSync(SETTINGS_FILE, "utf8"));
    assert.equal(stored.baseUrl, "https://old.test");
    assert.equal(stored.token, "tok-1");
    assert.equal(stored.gatewayBaseUrl, "https://g.test");
  } finally {
    forgetGatewayForgejoInstance();
    await vi.dynamicImportSettled();
  }
});

test("server mode: the local token and store", () => {
  configure("https://git.example.com");
  assert.equal(getForgejoSettings().credentialStore, "local");
  assert.equal(tokenOf(getForgejoToolConfig()), "tok-1");
});
