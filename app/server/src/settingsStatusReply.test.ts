/**
 * The one reply to a Settings → GitHub, Slack or Google test or save-and-test
 * (Task-1631 plan v03 AC15): a complete `*Status` envelope echoing the
 * request's `checkId`, a thrown test included in client mode; server mode
 * keeps its `error` reply.
 */
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "vitest";
import type { AppSettings } from "@assistant/shared";
import { DATA_DIR } from "./config.ts";
import {
  GatewaySettingsWriteError,
  SHARED_SETTING_OFFLINE_TEXT,
  SHARED_SETTING_REFUSED_TEXT,
} from "./gatewaySettingsResolution.ts";
import { getBraveSettings } from "./braveSettings.ts";
import { getContext7Settings } from "./context7Settings.ts";
import {
  getForgejoSettings,
  updateForgejoSettings,
} from "./forgejoSettings.ts";
import { installRemoteForgejo } from "./remoteForgejo.ts";
import { installRemoteKeyedApiPort } from "./remoteKeyedApi.ts";
import {
  settingsCheckClientMode,
  settingsStatusReply,
} from "./settingsStatusReply.ts";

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
  for (const integration of [
    "github",
    "slack",
    "google",
    "forgejo",
    "context7",
    "brave",
  ] as const) {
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

test.each([
  ["offline", SHARED_SETTING_OFFLINE_TEXT],
  ["refused", SHARED_SETTING_REFUSED_TEXT],
] as const)(
  "a save-and-test whose shared save the gateway write fails %s says that fixed text as it is (Task-1652 F013)",
  async (failure, text) => {
    const save = () => Promise.reject(new GatewaySettingsWriteError(failure));
    const client = await settingsStatusReply("google", save, {
      clientMode: true,
      settings,
      failure: "Failed to save/test Google Workspace settings",
    });
    assert.equal(
      (client as { status: { message: string } }).status.message,
      text,
    );
    assert.deepEqual(
      await settingsStatusReply("slack", save, {
        clientMode: false,
        settings,
        failure: "Failed to save/test Slack settings",
      }),
      { type: "error", message: text },
    );
  },
);

test.each(["forgejo", "context7", "brave"] as const)(
  "%s settings check has one correlated terminal reply",
  async (integration) => {
    const status = {
      ok: true,
      checkedAt: 1,
      message: "Saved",
      gateway: { state: "connected" },
    } as const;
    const test = () => Promise.resolve(status);
    const failedTest = () => Promise.reject(new Error("offline"));
    const unusable = () => {
      throw new Error("unreadable");
    };
    const opts = {
      clientMode: true,
      settings,
      failure: "Test failed",
      checkId: 7,
    };
    assert.deepEqual(await settingsStatusReply(integration, test, opts), {
      type: `${integration}Status`,
      status,
      settings: SETTINGS,
      checkId: 7,
    });
    assert.deepEqual(
      await settingsStatusReply(integration, failedTest, {
        ...opts,
        settings: unusable,
      }),
      {
        type: "error",
        message: "Test failed: offline",
        integration,
        checkId: 7,
      },
    );
    assert.deepEqual(
      await settingsStatusReply(integration, test, {
        ...opts,
        settings: unusable,
      }),
      {
        type: "error",
        message: "Test failed: unreadable",
        integration,
        checkId: 7,
      },
    );
    assert.deepEqual(
      await settingsStatusReply(integration, failedTest, {
        ...opts,
        clientMode: false,
      }),
      {
        type: "error",
        message: "Test failed: offline",
      },
    );
  },
);

test.each([
  ["forgejo", getForgejoSettings],
  ["context7", getContext7Settings],
  ["brave", getBraveSettings],
] as const)(
  "%s mode is determined by the installed transport even with a corrupt file",
  (integration, read) => {
    const dir = join(DATA_DIR, "settings");
    const path = join(dir, `${integration}.json`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path, "not JSON", { mode: 0o600 });
    const call = () => Promise.reject(new Error("unexpected call"));
    const uninstall =
      integration === "forgejo"
        ? installRemoteForgejo({ call }).uninstall
        : installRemoteKeyedApiPort({ state: () => "ready", call });
    try {
      if (integration === "forgejo")
        assert.throws(
          () => updateForgejoSettings({ token: "local-test-fixture" }),
          {
            message:
              "In client mode the Forgejo token lives on the gateway. Enter it on the gateway's page.",
          },
        );
      assert.throws(read, /Failed to read/);
      assert.equal(settingsCheckClientMode(integration), true);
    } finally {
      uninstall();
      rmSync(path);
    }
    assert.equal(settingsCheckClientMode(integration), false);
  },
);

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
