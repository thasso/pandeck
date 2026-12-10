import assert from "node:assert/strict";
import { readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test, vi } from "vitest";
import { DATA_DIR } from "./config.ts";
import type {
  ForgejoApiConfig,
  ForgejoGatewayRequest,
} from "./forgejoClient.ts";
import {
  getForgejoConfigIfAvailable,
  getForgejoToolConfig,
  getForgejoSettings,
  testForgejoSettings,
  updateForgejoSettings,
} from "./forgejoSettings.ts";
import { installRemoteForgejo } from "./remoteForgejo.ts";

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
  updateForgejoSettings({ enabled: false, baseUrl: "", clearToken: true });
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

/** Client mode: a fake link that answers every call as `alice`. */
function clientMode(): ForgejoGatewayRequest[] {
  const calls: ForgejoGatewayRequest[] = [];
  const handle = installRemoteForgejo({
    call: (request) => {
      calls.push(request);
      const body =
        request.path === "/version"
          ? { version: "15.0.11" }
          : { login: "alice" };
      return Promise.resolve({
        ok: true,
        answer: {
          status: 200,
          totalCount: null,
          location: null,
          body: Buffer.from(JSON.stringify(body)),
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
  // Enable, base URL and default owner stay editable here.
  updateForgejoSettings({ defaultOwner: "acme" });
  assert.equal(getForgejoSettings().defaultOwner, "acme");
});

test("client mode: Test asks the gateway for /version and /user, no fetch", async () => {
  configure("https://git.example.com");
  const calls = clientMode();
  const fetchSpy = vi.spyOn(globalThis, "fetch");
  const status = await testForgejoSettings();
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
  assert.equal(fetchSpy.mock.calls.length, 0);
});

test("server mode: the local token and store", () => {
  configure("https://git.example.com");
  assert.equal(getForgejoSettings().credentialStore, "local");
  assert.equal(tokenOf(getForgejoToolConfig()), "tok-1");
});
