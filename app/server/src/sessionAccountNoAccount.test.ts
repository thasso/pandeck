import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, test, vi } from "vitest";

const tmp = mkdtempSync(join(tmpdir(), "session-account-no-account-"));
process.env.ASSISTANT_CWD = tmp;
process.env.DATA_DIR = join(tmp, "data");

const { updateSettings } = await import("./settings.ts");
const profiles = await import("./credentialProfiles.ts");
const accountRouter = await import("./accountRouter.ts");
const { resolveSessionAccount } = await import("./sessionAccount.ts");
updateSettings({ claudeSdk: { enabled: true } });

afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const claude = { modelProvider: "claude-sdk", modelId: "sonnet" };

/**
 * Interactive creation's Automatic refusal, through the real router: a Claude
 * refusal names where its accounts are added, enabled and marked enterprise.
 */
test("a Claude session with no enabled Claude account says where to add or enable one", async () => {
  const pick = vi.spyOn(accountRouter, "pickAccount");
  try {
    await assert.rejects(resolveSessionAccount("claude-sdk", claude), {
      message:
        "No enabled Claude account is available. Add or enable one in Settings > Claude SDK > Claude profiles.",
    });
    // A disabled account is still no pick: interactive creation never asks
    // for the disabled-default fallback.
    const disabled = profiles.createCredentialProfile({
      name: "Disabled",
      provider: "claude",
    });
    profiles.setCredentialProfileEnabled(disabled.id, false);
    await assert.rejects(resolveSessionAccount("claude-sdk", claude), {
      message:
        "No enabled Claude account is available. Add or enable one in Settings > Claude SDK > Claude profiles.",
    });
    assert.ok(
      pick.mock.calls.every(
        ([request]) => request.allowDisabledDefault === undefined,
      ),
    );
    assert.equal(pick.mock.calls.length, 2);
  } finally {
    pick.mockRestore();
  }
});

test("an enterprise Claude session keeps the enterprise distinction and the location", async () => {
  const personal = profiles.createCredentialProfile({
    name: "Personal",
    provider: "claude",
  });
  await assert.rejects(
    resolveSessionAccount("claude-sdk", {
      ...claude,
      requiresEnterprise: true,
    }),
    {
      message:
        "No enabled enterprise Claude account is available. Add or enable one in Settings > Claude SDK > Claude profiles.",
    },
  );
  // Without the enterprise requirement the same account routes as before.
  assert.equal(await resolveSessionAccount("claude-sdk", claude), personal.id);
});

test("other account kinds keep their refusal", async () => {
  await assert.rejects(
    resolveSessionAccount("pi", { requiresEnterprise: true }),
    {
      message: "No enabled enterprise OpenAI account is available.",
    },
  );
});
