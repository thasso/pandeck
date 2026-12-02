import assert from "node:assert/strict";
import { test } from "vitest";
import { declarativeWebPushPayload } from "./webPush.ts";
import { webPushInstallationOrigin } from "./webPushHttp.ts";

const API_BASE = "http://localhost:8787";
const DEV_PAGE = "http://localhost:5173";

test("a subscription belongs to the page that subscribed, not the API host", () => {
  // The Vite dev server beside the API: the browser names the page's origin.
  assert.equal(webPushInstallationOrigin(DEV_PAGE, true, API_BASE), DEV_PAGE);
  // Normalized to an origin, whatever else the header carried.
  assert.equal(
    webPushInstallationOrigin("https://pa.example.test", true, undefined),
    "https://pa.example.test",
  );
});

test("an Origin the CORS guard refused, an opaque one, or none falls back", () => {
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
  assert.equal(
    webPushInstallationOrigin(undefined, true, undefined),
    undefined,
  );
});

// The reviewer's reproduction: a tap must land on the page's own origin, which
// is the only one its push worker accepts.
test("split-origin dev payloads navigate within the subscribing page", () => {
  const origin = webPushInstallationOrigin(DEV_PAGE, true, API_BASE);
  assert.ok(origin);
  const payload = declarativeWebPushPayload(
    { title: "Turn finished", body: "s", navigatePath: "/sessions/s1" },
    origin,
  );
  assert.equal(payload.notification.navigate, `${DEV_PAGE}/sessions/s1`);
});
