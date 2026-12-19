import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, test, vi } from "vitest";
import { setAgentHandoffDeliveryStoppedForTests } from "../../agentHandoffs.ts";
import {
  claudeConfigDir,
  clearCredentialProfileLoginState,
  completeCredentialProfileLogin,
  createCredentialProfile,
  credentialProfileSummaryById,
  setCredentialProfileLoginState,
} from "../../credentialProfiles.ts";
import {
  approvalForId,
  approvalsForSession,
  resolveApproval,
} from "../../pendingApprovals.ts";
import { getSettings } from "../../settings.ts";
import { saveSettings } from "../../settingsService.ts";
import "../../settingsInput.ts";
import { setGatewayClientMode } from "../../gatewayStatus.ts";
import { settingsTools } from "./settingsTools.ts";
import { seedLegacyDefaultAccounts } from "../../test/legacyDefaultAccounts.ts";

const tool = (name: string) => settingsTools.find((t) => t.name === name)!;

function ctx(sessionId: string) {
  return { toolCallId: `call-${sessionId}`, session: { sessionId } } as never;
}

async function call(name: string, params: Record<string, unknown>) {
  const result = await tool(name).execute(params, ctx("s-accounts"));
  return result.details as Record<string, unknown>;
}

type Account = {
  id: string;
  name: string;
  provider: string;
  enabled: boolean;
  status: string;
  pinnedBy?: string[];
};

async function create(name: string, provider = "claude"): Promise<Account> {
  const { created } = (await call("accounts_update", {
    operation: "create",
    provider,
    name,
  })) as { created: Account };
  return created;
}

// Runs on an install that still has its protected default accounts.
await seedLegacyDefaultAccounts();

beforeAll(() => setAgentHandoffDeliveryStoppedForTests(true));
afterAll(() => setAgentHandoffDeliveryStoppedForTests(false));

describe("accounts_read and accounts_update", () => {
  test("creates, renames, disables and lists an account without its login details", async () => {
    const account = await create("Work Claude");
    assert.equal(account.status, "disconnected");
    await call("accounts_update", {
      operation: "rename",
      id: account.id,
      name: "Office Claude",
    });
    await call("accounts_update", { operation: "disable", id: account.id });
    // A login in progress: its device code travels only on the login
    // dialog's socket, so nothing of it can reach the agent.
    setCredentialProfileLoginState(account.id, { status: "connecting" });
    const result = await tool("accounts_read").execute({}, ctx("s-accounts"));
    assert.doesNotMatch(JSON.stringify(result), /verificationUri|userCode/);
    clearCredentialProfileLoginState(account.id);
    const listed = (result.details as { accounts: Account[] }).accounts.find(
      (a) => a.id === account.id,
    );
    assert.equal(listed?.name, "Office Claude");
    assert.equal(listed?.enabled, false);
  });

  test("deleting an account unpins it from every setting", async () => {
    const account = await create("Spare Claude");
    await saveSettings({
      commitAgent: {
        ...getSettings().commitAgent,
        provider: "claude-sdk",
        modelId: "sonnet",
        credentialProfileId: account.id,
      },
    });
    const { pinnedBy } = (
      (await call("accounts_read", {})) as { accounts: Account[] }
    ).accounts.find((a) => a.id === account.id)!;
    assert.deepEqual(pinnedBy, ["commitAgent"]);
    const deleted = await call("accounts_update", {
      operation: "delete",
      id: account.id,
    });
    assert.deepEqual(deleted, {
      deleted: account.id,
      unpinned: ["commitAgent"],
    });
    assert.equal(getSettings().commitAgent.credentialProfileId, undefined);
  });

  test("refuses what the Settings page refuses", async () => {
    await assert.rejects(
      call("accounts_update", { operation: "delete", id: "claude-default" }),
      /default profile cannot be deleted/,
    );
    await assert.rejects(
      call("accounts_update", { operation: "rename", id: "nope", name: "x" }),
      /No account nope/,
    );
    await assert.rejects(
      call("accounts_update", {
        operation: "create",
        provider: "x",
        name: "y",
      }),
      /provider must be one of claude, openai-codex/,
    );
    await assert.rejects(
      call("accounts_update", { operation: "explode" }),
      /operation must be/,
    );
  });
});

describe("accounts_sign_in", () => {
  test("raises a sign-in card that resolves once the account is signed in", async () => {
    const account = await create("New Claude");
    const result = await tool("accounts_sign_in").execute(
      { id: account.id, reason: "For the reviews." },
      ctx("s-sign-in"),
    );
    assert.equal(result.terminate, true);
    const card = approvalsForSession("s-sign-in").find(
      (c) => c.status === "pending",
    )!;
    assert.deepEqual(card.body, {
      kind: "settingsInput",
      path: `accounts.${account.id}`,
      label: "New Claude",
      section: "claude-sdk",
      mode: "signIn",
      account: { id: account.id, provider: "claude" },
      reason: "For the reviews.",
      wasConfigured: false,
    });
    await assert.rejects(
      resolveApproval(card.id, "approved"),
      /not signed in yet/,
    );
    // The Claude CLI login finishing: credentials on disk, login state cleared.
    writeFileSync(join(claudeConfigDir(account.id), ".credentials.json"), "{}");
    clearCredentialProfileLoginState(account.id);
    // The first approval broadcast loads the hub, slow in a cold process.
    await vi.waitFor(
      () => assert.equal(approvalForId(card.id)?.status, "executed"),
      { timeout: 15_000 },
    );
    assert.equal(
      approvalForId(card.id)?.resultSummary,
      "New Claude: signed in.",
    );
  });

  test("refuses an endpoint account, whose endpoint only Settings sets", async () => {
    const endpoint = createCredentialProfile({
      name: "Team LLM",
      provider: "openai-compatible",
    });
    await assert.rejects(
      tool("accounts_sign_in").execute({ id: endpoint.id }, ctx("s-endpoint")),
      /Team LLM has no sign-in: its endpoint is set on the Settings page \(\/settings\/openai-compatible\)/,
    );
    assert.deepEqual(approvalsForSession("s-endpoint"), []);
    await assert.rejects(create("Another endpoint", "openai-compatible"));
  });

  test("refuses a disabled account", async () => {
    const account = await create("Off Claude");
    await call("accounts_update", { operation: "disable", id: account.id });
    await assert.rejects(
      tool("accounts_sign_in").execute({ id: account.id }, ctx("s-off")),
      /disabled; enable it with accounts_update first/,
    );
  });
});

describe("review fixes", () => {
  test("a login error never reaches the agent, whatever it quotes", async () => {
    const { created } = (await call("accounts_update", {
      operation: "create",
      provider: "openai-codex",
      name: "Errored OpenAI",
    })) as { created: Account };
    const leaked = [
      "WXYZ-9876",
      "https://example.invalid/device?code=fixture",
      "fixture-oauth-value",
      Buffer.from("fixture-oauth-value").toString("base64"),
    ];
    setCredentialProfileLoginState(created.id, {
      status: "error",
      error: `login failed: ${leaked.join(" ")}`,
    });
    try {
      const result = await tool("accounts_read").execute({}, ctx("s-err"));
      const text = JSON.stringify(result);
      for (const value of leaked) assert.equal(text.includes(value), false);
      const entry = (
        result.details as { accounts: Array<Account & { note?: string }> }
      ).accounts.find((a) => a.id === created.id);
      assert.equal(entry?.status, "error");
      assert.match(entry?.note ?? "", /\/settings\/openai/);
    } finally {
      clearCredentialProfileLoginState(created.id);
    }
  });

  test("an account already signed in gets no card", async () => {
    const account = await create("Ready Claude");
    writeFileSync(join(claudeConfigDir(account.id), ".credentials.json"), "{}");
    const result = await tool("accounts_sign_in").execute(
      { id: account.id },
      ctx("s-ready"),
    );
    assert.equal(result.terminate, undefined);
    assert.equal(
      (result.details as { alreadySignedIn?: string }).alreadySignedIn,
      account.id,
    );
    assert.equal(approvalsForSession("s-ready").length, 0);
  });

  test("an OpenAI flow's own credential commit resolves the card before its post-login refresh settles", async () => {
    const { mkdirSync } = await import("node:fs");
    const { piAgentDir } = await import("../../credentialProfiles.ts");
    const { setSignInReconcileIntervalForTests } =
      await import("../../settingsInput.ts");
    setSignInReconcileIntervalForTests(50);
    try {
      const { created } = (await call("accounts_update", {
        operation: "create",
        provider: "openai-codex",
        name: "Quiet OpenAI",
      })) as { created: Account };
      await tool("accounts_sign_in").execute(
        { id: created.id },
        ctx("s-quiet"),
      );
      const card = approvalsForSession("s-quiet").find(
        (c) => c.status === "pending",
      )!;
      // File mutation alone cannot conclude a connecting flow. Its own commit
      // signal completes the login while post-login synchronization is pending.
      setCredentialProfileLoginState(created.id, { status: "connecting" });
      mkdirSync(piAgentDir(created.id), { recursive: true });
      writeFileSync(
        join(piAgentDir(created.id), "auth.json"),
        JSON.stringify({ "openai-codex": { type: "oauth" } }),
      );
      assert.equal(approvalForId(card.id)?.status, "pending");
      assert.equal(
        credentialProfileSummaryById(created.id)?.status,
        "connecting",
      );
      completeCredentialProfileLogin(created.id);
      await vi.waitFor(
        () => assert.equal(approvalForId(card.id)?.status, "executed"),
        { timeout: 15_000 },
      );
    } finally {
      setSignInReconcileIntervalForTests(3_000);
    }
  });
});

describe("accounts_update on a gateway client", () => {
  test("create points to Settings and the gateway's page instead of failing on the registry", async () => {
    setGatewayClientMode(() => "https://gateway.example");
    try {
      await assert.rejects(
        call("accounts_update", {
          operation: "create",
          provider: "claude",
          name: "Work Claude",
        }),
        /kept on its gateway[\s\S]*\/settings\/claude-sdk[\s\S]*https:\/\/gateway\.example/,
      );
    } finally {
      setGatewayClientMode(undefined);
    }
  });
});
