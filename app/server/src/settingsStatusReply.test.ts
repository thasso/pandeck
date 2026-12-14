/**
 * The one reply to a Settings → GitHub, Slack or Google test or save-and-test
 * (Task-1631 plan v03 AC15): a complete `*Status` envelope echoing the
 * request's `checkId`, a thrown test included in client mode; server mode
 * keeps its `error` reply.
 */
import assert from "node:assert/strict";
import { test } from "vitest";
import type { AppSettings } from "@assistant/shared";
import { settingsStatusReply } from "./settingsStatusReply.ts";

const SETTINGS = { marker: "settings" } as unknown as AppSettings;
const settings = () => SETTINGS;

test("a test's status is the reply, with settings and the checkId", async () => {
  const status = {
    ok: true,
    checkedAt: 1,
    message: "Slack is connected on your gateway.",
  };
  assert.deepEqual(
    await settingsStatusReply("slack", () => Promise.resolve(status), {
      clientMode: true,
      settings,
      failure: "Slack test failed",
      checkId: 7,
    }),
    { type: "slackStatus", status, settings: SETTINGS, checkId: 7 },
  );
  assert.deepEqual(
    await settingsStatusReply("google", () => Promise.resolve(status), {
      clientMode: false,
      settings,
      failure: "Google test failed",
    }),
    { type: "googleStatus", status, settings: SETTINGS },
  );
});

test("client mode: a thrown test is a complete failed status, the gateway unavailable", async () => {
  for (const integration of ["github", "slack", "google"] as const) {
    const before = Date.now();
    const reply = await settingsStatusReply(
      integration,
      () => Promise.reject(new Error("disk full")),
      { clientMode: true, settings, failure: "Save failed", checkId: 3 },
    );
    assert.equal(reply.type, `${integration}Status`);
    const { status, ...envelope } = reply as unknown as {
      status: { checkedAt: number } & Record<string, unknown>;
    };
    assert.deepEqual(envelope, {
      type: `${integration}Status`,
      settings: SETTINGS,
      checkId: 3,
    });
    assert.ok(status.checkedAt >= before);
    const { checkedAt: _at, ...rest } = status;
    const unavailable = { state: "unavailable", reason: "gateway_unavailable" };
    assert.deepEqual(rest, {
      ok: false,
      message: "Save failed: disk full",
      ...(integration === "github"
        ? { gatewayPat: unavailable }
        : { gateway: unavailable }),
    });
  }
});

test("server mode keeps its error reply; client settings-read failures retain gateway correlation", async () => {
  assert.deepEqual(
    await settingsStatusReply(
      "github",
      () => Promise.reject(new Error("offline")),
      {
        clientMode: false,
        settings,
        failure: "GitHub test failed",
        checkId: 2,
      },
    ),
    { type: "error", message: "GitHub test failed: offline" },
  );
  assert.deepEqual(
    await settingsStatusReply(
      "slack",
      () => Promise.reject(new Error("offline")),
      {
        clientMode: true,
        settings: () => {
          throw new Error("unreadable");
        },
        failure: "Slack test failed",
        checkId: 5,
      },
    ),
    {
      type: "error",
      message: "Slack test failed: offline",
      integration: "slack",
      checkId: 5,
    },
  );
});
