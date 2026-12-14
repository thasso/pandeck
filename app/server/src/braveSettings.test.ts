/**
 * Settings → Web Search in gateway client mode (Task-1609): the key lives on
 * the gateway, so the local one is never used, a key patch is refused with
 * nothing written, and the Test goes through the gateway. Server mode is
 * covered by the settings and tool tests.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test, vi } from "vitest";
import {
  getBraveSettings,
  getBraveToolConfig,
  testBraveSettings,
  updateBraveSettings,
} from "./braveSettings.ts";
import { DATA_DIR } from "./config.ts";
import {
  installRemoteKeyedApiPort,
  type KeyedAnswer,
  type KeyedRequest,
} from "./remoteKeyedApi.ts";
import { installTestGatewayStatusPort } from "./test/gatewayStatusPort.ts";

const FIXTURE_KEY = "fixture-brave-key";
const originalFetch = globalThis.fetch;

let uninstall = () => {};
afterEach(() => {
  uninstall();
  uninstall = () => {};
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
  updateBraveSettings({ enabled: false, clearApiKey: true });
});

/** A local key on disk, the port answering `answer`, `fetch` a sentinel. */
function gatewayMode(answer: KeyedAnswer): {
  seen: KeyedRequest[];
  fetchMock: ReturnType<typeof vi.fn>;
} {
  updateBraveSettings({ enabled: true, apiKey: FIXTURE_KEY });
  const seen: KeyedRequest[] = [];
  uninstall = installRemoteKeyedApiPort({
    state: () => "ready",
    call: async (request) => {
      seen.push(request);
      return answer;
    },
  });
  const fetchMock = vi.fn();
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  return { seen, fetchMock };
}

test("server mode: the tool config reads the local key and the projection says local", () => {
  updateBraveSettings({ enabled: true, apiKey: FIXTURE_KEY });
  assert.deepEqual(getBraveToolConfig(), { apiKey: FIXTURE_KEY });
  assert.equal(getBraveSettings().credentialStore, "local");
});

test("client mode: the tool config names the gateway, never the local key", () => {
  gatewayMode({ ok: true, body: "{}" });
  const config = getBraveToolConfig();
  assert.deepEqual(config, { gateway: true });
  assert.equal(JSON.stringify(config).includes(FIXTURE_KEY), false);
  assert.equal(getBraveSettings().credentialStore, "gateway");
  assert.equal(getBraveSettings().apiKeyConfigured, true);
  updateBraveSettings({ enabled: false });
  assert.throws(() => getBraveToolConfig(), /disabled/);
});

test("client mode: a key patch is refused with nothing written; clear and enable still apply", () => {
  gatewayMode({ ok: true, body: "{}" });
  const path = join(DATA_DIR, "settings", "brave.json");
  const before = readFileSync(path);
  assert.throws(
    () => updateBraveSettings({ enabled: false, apiKey: "another-key" }),
    {
      message:
        "In client mode the Brave Search API key lives on the gateway. Enter it on the gateway's page.",
    },
  );
  assert.deepEqual(readFileSync(path), before);
  assert.equal(updateBraveSettings({ enabled: false }).enabled, false);
  assert.equal(
    updateBraveSettings({ clearApiKey: true }).apiKeyConfigured,
    false,
  );
});

test("client mode: an old edge still gets the Brave probe when enabled", async () => {
  const removeStatus = installTestGatewayStatusPort({
    apiKey: async () => ({ state: "outdated" }),
  });
  try {
    const valid = gatewayMode({ ok: true, body: "{}" });
    const ok = await testBraveSettings();
    assert.deepEqual(ok.gateway, { state: "outdated" });
    assert.deepEqual(
      { ok: ok.ok, message: ok.message },
      { ok: true, message: "The gateway's Brave Search API key is valid." },
    );
    assert.deepEqual(valid.seen, [
      {
        service: "brave",
        route: "web.search",
        query: { q: "test", count: "1" },
      },
    ]);
    uninstall();
    const rejected = gatewayMode({ ok: false, code: "key_rejected" });
    const refused = await testBraveSettings();
    assert.deepEqual(
      { ok: refused.ok, message: refused.message },
      {
        ok: false,
        message:
          "Brave Search rejected the gateway's key; replace it on the gateway's page.",
      },
    );
    assert.equal(rejected.fetchMock.mock.calls.length, 0);
    updateBraveSettings({ enabled: false });
    const { checkedAt: _at, ...off } = await testBraveSettings();
    assert.deepEqual(off, {
      ok: true,
      message: "Web search is disabled.",
      gateway: { state: "outdated" },
    });
    assert.equal(rejected.seen.length, 1);
  } finally {
    removeStatus();
  }
});

test("client mode: the 1.15 Brave status supplies the result without a second probe", async () => {
  const { seen, fetchMock } = gatewayMode({ ok: true, body: "{}" });
  const cases = [
    [
      { state: "connected" },
      true,
      "The gateway's Brave Search API key is valid.",
    ],
    [{ state: "absent" }, false, "No Brave Search API key on your gateway."],
    [
      { state: "problem", problem: "rejected" },
      false,
      "Brave Search no longer accepts the API key on your gateway.",
    ],
    [
      { state: "problem", problem: "reconnect" },
      false,
      "The Brave Search API key on your gateway must be entered again.",
    ],
    [{ state: "off" }, false, "Your gateway does not serve Brave Search."],
    [
      { state: "unavailable", reason: "vault_locked" },
      false,
      "Could not check your gateway.",
    ],
  ] as const;
  let gateway: (typeof cases)[number][0] = cases[0][0];
  const apiKey = vi.fn(async () => gateway);
  const removeStatus = installTestGatewayStatusPort({ apiKey });
  try {
    for (const [view, ok, message] of cases) {
      gateway = view;
      const { checkedAt, ...status } = await testBraveSettings();
      assert.equal(typeof checkedAt, "number");
      assert.deepEqual(status, { ok, message, gateway });
    }
    updateBraveSettings({ enabled: false });
    const { checkedAt: _at, ...off } = await testBraveSettings();
    assert.deepEqual(off, {
      ok: true,
      message: "Web search is disabled.",
      gateway,
    });
    assert.deepEqual(
      apiKey.mock.calls,
      Array.from({ length: cases.length + 1 }, () => ["brave", true]),
    );
    assert.deepEqual(seen, []);
    assert.equal(fetchMock.mock.calls.length, 0);
  } finally {
    removeStatus();
  }
});
