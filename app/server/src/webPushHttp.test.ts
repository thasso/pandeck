import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterAll, test } from "vitest";

const dataDir = mkdtempSync(join(tmpdir(), "web-push-http-test-"));
process.env.DATA_DIR = dataDir;
process.env.ASSISTANT_CWD = dataDir;

const { declarativeWebPushPayload } = await import("./webPush.ts");
const { handleWebPushApi, subscriptionOrigin, webPushInstallationOrigin } =
  await import("./webPushHttp.ts");
const { listWebPushSubscriptions } = await import("./webPushStore.ts");

afterAll(() => rmSync(dataDir, { recursive: true, force: true }));

const API_BASE = "http://127.0.0.1:8787";
const DEV_PAGE = "http://localhost:5173";

const subscription = {
  endpoint: "https://push.example.test/one",
  keys: { p256dh: "public-key", auth: "auth-key" },
};

/** POST through the real handler and store, as the API route does. */
async function subscribe(body: object, requestOrigin: string | undefined) {
  const req = Object.assign(
    Readable.from([Buffer.from(JSON.stringify(body))]),
    {
      method: "POST",
      headers: {},
    },
  ) as unknown as IncomingMessage;
  let status = 0;
  let sent = "";
  const res = {
    writeHead: (code: number) => {
      status = code;
    },
    end: (text: string) => {
      sent = text;
    },
  } as unknown as ServerResponse;
  await handleWebPushApi(
    req,
    res,
    new URL(`${API_BASE}/api/web-push/subscription`),
    () => ({}),
    requestOrigin,
  );
  return { status, body: JSON.parse(sent) as Record<string, unknown> };
}

test("without a claim: the admitted browser Origin, else the request's base URL", () => {
  assert.equal(webPushInstallationOrigin(DEV_PAGE, true, API_BASE), DEV_PAGE);
  assert.equal(
    webPushInstallationOrigin("https://evil.example", false, API_BASE),
    API_BASE,
  );
  assert.equal(webPushInstallationOrigin("null", true, API_BASE), API_BASE);
  assert.equal(
    webPushInstallationOrigin("not a url", true, API_BASE),
    API_BASE,
  );
  assert.equal(webPushInstallationOrigin(undefined, true, API_BASE), API_BASE);
});

test("the page's own claim wins, validated like any stored origin", () => {
  assert.equal(subscriptionOrigin(DEV_PAGE, API_BASE), DEV_PAGE);
  assert.equal(subscriptionOrigin(undefined, API_BASE), API_BASE);
  assert.throws(() => subscriptionOrigin("http://lan-host:5173", API_BASE));
  assert.throws(() => subscriptionOrigin(42, API_BASE));
});

/**
 * The review's reproduction: `VITE_SERVER_PROXY` rewrites the browser's
 * `Origin` to the API target, which the CORS guard admits, so the header alone
 * names the API. The page's claim in the body must still win, and the payload
 * must navigate within the page, the only origin its push worker accepts.
 */
test("through the Vite proxy, the subscription still belongs to the page", async () => {
  const proxiedRequestOrigin = webPushInstallationOrigin(
    API_BASE, // what the proxy's rewritten Origin header says
    true,
    API_BASE,
  );
  const reply = await subscribe(
    { ...subscription, origin: DEV_PAGE },
    proxiedRequestOrigin,
  );
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  const stored = listWebPushSubscriptions().find(
    (item) => item.endpoint === subscription.endpoint,
  );
  assert.equal(stored?.origin, DEV_PAGE);
  const payload = declarativeWebPushPayload(
    { title: "Turn finished", body: "s", navigatePath: "/sessions/s1" },
    stored!.origin,
  );
  assert.equal(payload.notification.navigate, `${DEV_PAGE}/sessions/s1`);
});

test("an invalid claimed origin is refused, not silently replaced", async () => {
  const reply = await subscribe(
    { ...subscription, endpoint: "https://push.example.test/two", origin: "x" },
    API_BASE,
  );
  assert.equal(reply.status, 400);
  assert.equal(
    listWebPushSubscriptions().some(
      (item) => item.endpoint === "https://push.example.test/two",
    ),
    false,
  );
});
