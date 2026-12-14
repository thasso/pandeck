import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test, vi } from "vitest";
import { DATA_DIR } from "./config.ts";
import {
  CONTEXT7_API_BASE,
  getContext7Settings,
  getContext7ToolConfig,
  testContext7Settings,
  updateContext7Settings,
} from "./context7Settings.ts";
import {
  installRemoteKeyedApiPort,
  type KeyedAnswer,
  type KeyedRequest,
} from "./remoteKeyedApi.ts";
import { SecretDestinationError, secretStore } from "./secretStore.ts";
import { installTestGatewayStatusPort } from "./test/gatewayStatusPort.ts";

const FIXTURE_KEY = "fixture-context7-key";
const SEARCH = new URL(`${CONTEXT7_API_BASE}/search`);
const originalFetch = globalThis.fetch;

let uninstall = () => {};
afterEach(() => {
  uninstall();
  uninstall = () => {};
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
  updateContext7Settings({ enabled: false, clearApiKey: true });
});

test("the tool config keeps its gate and reads the saved key", async () => {
  await assert.rejects(getContext7ToolConfig(SEARCH), {
    message:
      "Context7 docs search is disabled. Enable it in Settings → Context7.",
  });
  updateContext7Settings({ enabled: true });
  await assert.rejects(getContext7ToolConfig(SEARCH), {
    message:
      "Context7 is not configured: add a Context7 API key in Settings → Context7.",
  });
  updateContext7Settings({ apiKey: ` ${FIXTURE_KEY} ` });
  assert.deepEqual(await getContext7ToolConfig(SEARCH), {
    apiKey: FIXTURE_KEY,
  });
  await assert.rejects(
    getContext7ToolConfig(new URL("https://evil.example/")),
    SecretDestinationError,
  );
});

test("the connection test keeps its messages and sends the key to Context7", async () => {
  assert.equal(
    (await testContext7Settings()).message,
    "Context7 docs search is disabled.",
  );
  updateContext7Settings({ enabled: true });
  const missing = await testContext7Settings();
  assert.equal(missing.ok, false);
  assert.equal(missing.message, "A Context7 API key is required.");

  updateContext7Settings({ apiKey: FIXTURE_KEY });
  const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  const valid = await testContext7Settings();
  assert.deepEqual(
    { ok: valid.ok, message: valid.message },
    { ok: true, message: "Context7 API key is valid." },
  );
  assert.equal(fetchMock.mock.calls.length, 1);
  const [url, init] = fetchMock.mock.calls[0] as unknown as [URL, RequestInit];
  assert.equal(
    url.toString(),
    "https://context7.com/api/v2/libs/search?libraryName=react",
  );
  assert.equal(
    (init.headers as Record<string, string>).Authorization,
    `Bearer ${FIXTURE_KEY}`,
  );
});

/**
 * Client mode (Task-1609): a local key on disk, the port answering
 * `answer`, `fetch` and the secret store as sentinels that must not run.
 */
function gatewayMode(answer: KeyedAnswer): {
  seen: KeyedRequest[];
  fetchMock: ReturnType<typeof vi.fn>;
  read: ReturnType<typeof vi.spyOn>;
} {
  updateContext7Settings({ enabled: true, apiKey: FIXTURE_KEY });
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
  const read = vi.spyOn(secretStore, "read").mockImplementation(() => {
    throw new Error("the secret store must not be read in client mode");
  });
  return { seen, fetchMock, read };
}

test("client mode: the tool config names the gateway, never the local key, and the projection says so", async () => {
  const { read, fetchMock } = gatewayMode({ ok: true, body: "{}" });
  assert.deepEqual(await getContext7ToolConfig(SEARCH), { gateway: true });
  assert.equal(getContext7Settings().credentialStore, "gateway");
  // The local key stays where it is.
  assert.equal(getContext7Settings().apiKeyConfigured, true);
  updateContext7Settings({ enabled: false });
  await assert.rejects(getContext7ToolConfig(SEARCH), /disabled/);
  assert.equal(read.mock.calls.length, 0);
  assert.equal(fetchMock.mock.calls.length, 0);
  uninstall();
  read.mockRestore();
  assert.equal(getContext7Settings().credentialStore, "local");
});

test("client mode: a key patch is refused with nothing written; clear and enable still apply", () => {
  gatewayMode({ ok: true, body: "{}" });
  const path = join(DATA_DIR, "settings", "context7.json");
  const before = readFileSync(path);
  assert.throws(
    () => updateContext7Settings({ enabled: false, apiKey: "another-key" }),
    {
      message:
        "In client mode the Context7 API key lives on the gateway. Enter it on the gateway's page.",
    },
  );
  assert.deepEqual(readFileSync(path), before);
  assert.equal(updateContext7Settings({ enabled: false }).enabled, false);
  assert.equal(
    updateContext7Settings({ clearApiKey: true }).apiKeyConfigured,
    false,
  );
});

test("client mode: an old edge still gets the Context7 probe when enabled", async () => {
  const removeStatus = installTestGatewayStatusPort({
    apiKey: async () => ({ state: "outdated" }),
  });
  try {
    const valid = gatewayMode({ ok: true, body: '{"results":[]}' });
    const status = await testContext7Settings();
    assert.deepEqual(status.gateway, { state: "outdated" });
    assert.deepEqual(pick(status), {
      ok: true,
      message: "The gateway's Context7 API key is valid.",
    });
    assert.deepEqual(valid.seen, [
      {
        service: "context7",
        route: "libs.search",
        query: { libraryName: "react" },
      },
    ]);
    uninstall();
    const rejected = gatewayMode({ ok: false, code: "key_rejected" });
    assert.deepEqual(pick(await testContext7Settings()), {
      ok: false,
      message:
        "Context7 rejected the gateway's key; replace it on the gateway's page.",
    });
    assert.equal(rejected.read.mock.calls.length, 0);
    assert.equal(rejected.fetchMock.mock.calls.length, 0);
    updateContext7Settings({ enabled: false });
    const { checkedAt: _at, ...off } = await testContext7Settings();
    assert.deepEqual(off, {
      ok: true,
      message: "Context7 docs search is disabled.",
      gateway: { state: "outdated" },
    });
    assert.equal(rejected.seen.length, 1);
  } finally {
    removeStatus();
  }
});

test("client mode: the 1.15 Context7 status supplies the result without a second probe", async () => {
  const { seen, fetchMock, read } = gatewayMode({ ok: true, body: "{}" });
  const cases = [
    [{ state: "connected" }, true, "The gateway's Context7 API key is valid."],
    [{ state: "absent" }, false, "No Context7 API key on your gateway."],
    [
      { state: "problem", problem: "rejected" },
      false,
      "Context7 no longer accepts the API key on your gateway.",
    ],
    [
      { state: "problem", problem: "reconnect" },
      false,
      "The Context7 API key on your gateway must be entered again.",
    ],
    [{ state: "off" }, false, "Your gateway does not serve Context7."],
    [
      { state: "unavailable", reason: "vault_locked" },
      false,
      "Could not check your gateway.",
    ],
  ] as const;
  const apiKey = vi.fn(async () => gateway);
  let gateway: (typeof cases)[number][0] = cases[0][0];
  const removeStatus = installTestGatewayStatusPort({ apiKey });
  try {
    for (const [view, ok, message] of cases) {
      gateway = view;
      const { checkedAt, ...status } = await testContext7Settings();
      assert.equal(typeof checkedAt, "number");
      assert.deepEqual(status, { ok, message, gateway });
    }
    updateContext7Settings({ enabled: false });
    const { checkedAt: _at, ...off } = await testContext7Settings();
    assert.deepEqual(off, {
      ok: true,
      message: "Context7 docs search is disabled.",
      gateway,
    });
    assert.deepEqual(
      apiKey.mock.calls,
      Array.from({ length: cases.length + 1 }, () => ["context7", true]),
    );
    assert.deepEqual(seen, []);
    assert.equal(fetchMock.mock.calls.length, 0);
    assert.equal(read.mock.calls.length, 0);
  } finally {
    removeStatus();
  }
});

function pick(status: { ok: boolean; message: string }) {
  return { ok: status.ok, message: status.message };
}
