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

test("client mode: the Test asks the gateway with today's probe query and shows its fixed text", async () => {
  const valid = gatewayMode({ ok: true, body: "{}" });
  const ok = await testBraveSettings();
  assert.deepEqual(
    { ok: ok.ok, message: ok.message },
    { ok: true, message: "The gateway's Brave Search API key is valid." },
  );
  assert.deepEqual(valid.seen, [
    { service: "brave", route: "web.search", query: { q: "test", count: "1" } },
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
});
