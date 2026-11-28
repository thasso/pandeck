/**
 * An approved runtime, settled (`approvedRuntime.ts`): the account, model and
 * effort a user approved on a card are proven runnable as they stand now, on
 * exactly that account — never another one — with the caller's own refusal
 * texts. Real credential profiles; only each account's model list is faked.
 *
 * Run with:
 *   pnpm --filter @assistant/server test src/approvedRuntime.test.ts
 */
import type { ModelOption, ThinkingLevel } from "@assistant/shared";
import { beforeEach, expect, test, vi } from "vitest";
import {
  createCredentialProfile,
  patchCredentialProfile,
} from "./credentialProfiles.ts";

/** The models each account id offers; absent means the listing failed. */
const offers = vi.hoisted(() => new Map<string, unknown[]>());
vi.mock("./harnesses/models.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./harnesses/models.ts")>()),
  modelsForAccount: vi.fn(async (profile: { id: string }) => {
    const listed = offers.get(profile.id);
    if (!listed) throw new Error("listing failed");
    return listed;
  }),
}));

const { settleApprovedRuntime } = await import("./approvedRuntime.ts");

function model(id: string, levels: ThinkingLevel[]): ModelOption {
  return {
    provider: "claude-sdk",
    id,
    name: `Claude ${id}`,
    reasoning: true,
    supportedThinkingLevels: levels,
    contextWindow: 200_000,
  };
}

const OPUS = model("opus", ["low", "medium", "high", "xhigh"]);
const SONNET = model("sonnet", ["low", "medium", "high"]);

const refusals = {
  accountUnavailable: () => "account unavailable",
  notEnterprise: () => "not enterprise",
  providerUnsupported: (account: string) => `${account}: wrong provider`,
  modelUnavailable: (account: string) => `${account}: model gone`,
};
const exactEffort = {
  effort: "exact" as const,
  effortUnsupported: (account: string, modelName: string) =>
    `${account}: ${modelName} effort`,
};

let work: { id: string; name: string };
let other: { id: string; name: string };
let codex: { id: string; name: string };

beforeEach(() => {
  offers.clear();
  work = createCredentialProfile({ name: "Work Claude", provider: "claude" });
  other = createCredentialProfile({ name: "Other Claude", provider: "claude" });
  codex = createCredentialProfile({ name: "Codex", provider: "openai-codex" });
  offers.set(work.id, [OPUS, SONNET]);
  offers.set(other.id, [OPUS, SONNET]);
  offers.set(codex.id, []);
});

const runtime = (
  credentialProfileId: string,
  modelId = "sonnet",
  thinkingLevel: ThinkingLevel = "high",
) => ({ credentialProfileId, provider: "claude-sdk", modelId, thinkingLevel });

test("an enabled account offering the model settles with its own names", async () => {
  await expect(
    settleApprovedRuntime(runtime(work.id), {
      requiresEnterprise: false,
      refusals,
      ...exactEffort,
    }),
  ).resolves.toEqual({
    accountName: "Work Claude",
    model: SONNET,
    thinkingLevel: "high",
  });
});

test("a disabled or missing account is refused, never swapped for another that runs the model", async () => {
  patchCredentialProfile(work.id, { enabled: false });
  for (const id of [work.id, "no-such-account"])
    await expect(
      settleApprovedRuntime(runtime(id), {
        requiresEnterprise: false,
        refusals,
        effort: "clamp",
      }),
    ).rejects.toThrow(/^account unavailable$/);
});

test("an enterprise requirement refuses a personal account and settles an enterprise one", async () => {
  await expect(
    settleApprovedRuntime(runtime(work.id), {
      requiresEnterprise: true,
      refusals,
      ...exactEffort,
    }),
  ).rejects.toThrow(/^not enterprise$/);

  patchCredentialProfile(work.id, { enterprise: true });
  await expect(
    settleApprovedRuntime(runtime(work.id), {
      requiresEnterprise: true,
      refusals,
      ...exactEffort,
    }),
  ).resolves.toMatchObject({ accountName: "Work Claude" });
});

test("a disabled account is refused as unavailable before its enterprise mark is read", async () => {
  patchCredentialProfile(work.id, { enabled: false });
  await expect(
    settleApprovedRuntime(runtime(work.id), {
      requiresEnterprise: true,
      refusals,
      effort: "clamp",
    }),
  ).rejects.toThrow(/^account unavailable$/);
});

test("an account of another provider family is refused by name", async () => {
  await expect(
    settleApprovedRuntime(runtime(codex.id), {
      requiresEnterprise: false,
      refusals,
      effort: "clamp",
    }),
  ).rejects.toThrow(/^Codex: wrong provider$/);
});

test("a model the account no longer offers is refused, as is an account whose listing failed", async () => {
  await expect(
    settleApprovedRuntime(runtime(work.id, "haiku"), {
      requiresEnterprise: false,
      refusals,
      effort: "clamp",
    }),
  ).rejects.toThrow(/^Work Claude: model gone$/);

  offers.delete(work.id);
  await expect(
    settleApprovedRuntime(runtime(work.id), {
      requiresEnterprise: false,
      refusals,
      effort: "clamp",
    }),
  ).rejects.toThrow(/^Work Claude: model gone$/);
});

test("clamp fits the effort down to the model; exact refuses anything the model cannot run", async () => {
  await expect(
    settleApprovedRuntime(runtime(work.id, "sonnet", "xhigh"), {
      requiresEnterprise: false,
      refusals,
      effort: "clamp",
    }),
  ).resolves.toMatchObject({ thinkingLevel: "high" });

  await expect(
    settleApprovedRuntime(runtime(work.id, "sonnet", "xhigh"), {
      requiresEnterprise: false,
      refusals,
      ...exactEffort,
    }),
  ).rejects.toThrow(/^Work Claude: Claude sonnet effort$/);

  await expect(
    settleApprovedRuntime(runtime(work.id, "opus", "xhigh"), {
      requiresEnterprise: false,
      refusals,
      ...exactEffort,
    }),
  ).resolves.toMatchObject({ model: OPUS, thinkingLevel: "xhigh" });
});
