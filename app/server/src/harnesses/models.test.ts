import assert from "node:assert/strict";
import type {
  AppSettings,
  CredentialProfileSummary,
  ModelOption,
} from "@assistant/shared";
import { beforeEach, test, vi } from "vitest";
import {
  claudeProfileEnvironment,
  claudeProfileHasCredential,
  credentialProfileById,
  listCredentialProfiles,
  subscribeCredentialProfileChanges,
  subscribeCredentialProfileDeleted,
} from "../credentialProfiles.ts";
import {
  findModel,
  findModelForProfile,
  listModels,
  listModelsForProfile,
  refreshModels,
  subscribePickerModelsChanged as subscribePiPickerModelsChanged,
  toModelOption,
} from "../piSdk/models.ts";
import { CLAUDE_SDK_MODELS } from "../claudeSdk/modelSettings.ts";
import { setClaudeCliModelsExecForTests } from "../claudeCliModels.ts";
import { resetClaudeAccountModelsForTests } from "./claudeAccountModels.ts";
import {
  markModelUnavailable,
  modelMarkedUnavailable,
  resetModelUnavailabilityForTests,
} from "./modelUnavailability.ts";
import {
  cliInitializeStdout,
  COMPANY,
  PRIVATE,
} from "../test/claudeListings.ts";
import { curatedModelOption } from "./curatedModels.ts";
import {
  accountLacksModel,
  accountOffersModel,
  modelsForAccount,
  pickerModels,
  refreshAllModels,
  storedSessionModelOption,
  subscribePickerModelsChanged,
} from "./models.ts";

let claudeEnabled = true;

vi.mock("../piSdk/models.ts", () => ({
  findModel: vi.fn(),
  findModelForProfile: vi.fn(),
  listModels: vi.fn(),
  listModelsForProfile: vi.fn(),
  refreshModels: vi.fn(),
  subscribePickerModelsChanged: vi.fn(),
  toModelOption: vi.fn(),
}));
vi.mock("../settings.ts", () => ({
  getSettings: () => ({ claudeSdk: { enabled: claudeEnabled } }),
}));
vi.mock("../credentialProfiles.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../credentialProfiles.ts")>()),
  // The CLI listing's environment: these accounts exist only in this mock.
  claudeProfileEnvironment: vi.fn(),
  claudeProfileHasCredential: vi.fn(),
  credentialProfileById: vi.fn(),
  listCredentialProfiles: vi.fn(),
  subscribeCredentialProfileChanges: vi.fn(),
  subscribeCredentialProfileDeleted: vi.fn(),
}));

/** The registry these tests see: Claude accounts by id. */
let profiles: CredentialProfileSummary[] = [];
const profileChanged: ((id: string) => void)[] = [];
const profileDeleted: ((id: string) => void)[] = [];
let piPickerChanged: (() => void) | undefined;

function claudeAccount(id: string, enabled = true): CredentialProfileSummary {
  return {
    id,
    name: id,
    provider: "claude",
    enabled,
  } as CredentialProfileSummary;
}

/** The curated alias ids, in curated order. */
const CURATED = CLAUDE_SDK_MODELS.map((model) => model.id);
const ALL_IDS = CLAUDE_SDK_MODELS.flatMap((model) => model.sdkModelIds);
const NO_HAIKU = ALL_IDS.filter((id) => id !== "claude-haiku-5-5");
/** What an unknown account offers: every alias but the entitlement-gated. */
const UNKNOWN_OFFERED = CURATED.filter((id) => id !== "mythos");

/** Give each listed account its snapshot, as a successful gateway read would. */
async function listings(
  byAccount: Record<string, string[] | undefined>,
): Promise<void> {
  const cache = resetClaudeAccountModelsForTests({
    read: async (id) => byAccount[id],
    readable: (id) => id in byAccount,
  });
  await cache.refresh({ profileIds: Object.keys(byAccount), force: true });
}

const claudeIds = (models: ModelOption[]): string[] =>
  models
    .filter((m) => m.provider === "claude-sdk" && !m.versionOf)
    .map((m) => m.id);

const piModel: ModelOption = {
  provider: "github-copilot",
  id: "gpt-test",
  name: "GPT Test",
  reasoning: false,
  contextWindow: 128_000,
};

beforeEach(() => {
  vi.resetAllMocks();
  claudeEnabled = true;
  vi.mocked(listModels).mockReturnValue([piModel]);
  vi.mocked(listModelsForProfile).mockResolvedValue([piModel]);
  profiles = [];
  profileChanged.length = 0;
  profileDeleted.length = 0;
  piPickerChanged = undefined;
  vi.mocked(listCredentialProfiles).mockImplementation(() => profiles);
  vi.mocked(credentialProfileById).mockImplementation((id) =>
    profiles.find((profile) => profile.id === id),
  );
  vi.mocked(subscribeCredentialProfileChanges).mockImplementation((fn) => {
    profileChanged.push(fn);
    return () => {};
  });
  vi.mocked(subscribeCredentialProfileDeleted).mockImplementation((fn) => {
    profileDeleted.push(fn);
    return () => {};
  });
  vi.mocked(subscribePiPickerModelsChanged).mockImplementation((fn) => {
    piPickerChanged = fn;
    return () => true;
  });
  resetModelUnavailabilityForTests();
  // Every account unknown, and nothing read: no gateway.
  resetClaudeAccountModelsForTests({
    read: async () => undefined,
    readable: () => false,
  });
});

test("the pickers offer pi's models plus the curated Claude list while it is enabled", () => {
  const models = pickerModels({
    claudeSdk: { enabled: true },
  } as AppSettings);
  assert.deepEqual(models[0], piModel);
  assert.ok(models.some((m) => m.provider === "claude-sdk" && m.id === "opus"));
  assert.ok(
    models.every((m) => !("sdkModelIds" in m) && !("offeredWhenUnknown" in m)),
  );

  assert.deepEqual(
    pickerModels({ claudeSdk: { enabled: false } } as AppSettings),
    [piModel],
  );
});

test("an account lists the models of the engine it signs in to", async () => {
  const claude = await modelsForAccount({ id: "c1", provider: "claude" });
  assert.ok(claude.length > 0);
  assert.ok(claude.every((m) => m.provider === "claude-sdk"));
  assert.equal(vi.mocked(listModelsForProfile).mock.calls.length, 0);

  claudeEnabled = false;
  assert.deepEqual(
    await modelsForAccount({ id: "c1", provider: "claude" }),
    [],
  );

  assert.deepEqual(
    await modelsForAccount({ id: "o1", provider: "openai-codex" }),
    [piModel],
  );
  assert.deepEqual(vi.mocked(listModelsForProfile).mock.calls[0], ["o1"]);
});

test("a pi registry failure reaches the caller", async () => {
  vi.mocked(listModelsForProfile).mockRejectedValue(new Error("no registry"));
  await assert.rejects(
    () => modelsForAccount({ id: "o1", provider: "openai-codex" }),
    /no registry/,
  );
});

test("an account offers exactly the model it can run", async () => {
  assert.equal(await accountOffersModel("c1", "claude-sdk", "opus"), true);
  assert.equal(await accountOffersModel("c1", "claude-sdk", "gpt-4"), false);
  // Exact ids only: display normalization never widens what an account offers.
  for (const id of ["claude-sonnet-5", "not-a-sonnet-model", "OPUS"])
    assert.equal(await accountOffersModel("c1", "claude-sdk", id), false, id);
  claudeEnabled = false;
  assert.equal(await accountOffersModel("c1", "claude-sdk", "opus"), false);

  vi.mocked(findModelForProfile).mockResolvedValue(undefined);
  assert.equal(
    await accountOffersModel("o1", "github-copilot", "gpt-test"),
    false,
  );
  vi.mocked(findModelForProfile).mockResolvedValue({ id: "gpt-test" } as never);
  assert.equal(
    await accountOffersModel("o1", "github-copilot", "gpt-test"),
    true,
  );
  assert.deepEqual(vi.mocked(findModelForProfile).mock.calls[0], [
    "o1",
    "github-copilot",
    "gpt-test",
  ]);
});

test("a reserved provider has no offer, without recording an account refusal", async () => {
  const provider = "antigravity";
  const id = "gemini-fixture";
  vi.mocked(findModelForProfile).mockResolvedValue({ provider, id } as never);
  assert.equal(await accountOffersModel("o1", provider, id), false);
  assert.equal(await accountLacksModel("o1", provider, id), true);
  assert.equal(vi.mocked(findModelForProfile).mock.calls.length, 0);
  assert.equal(modelMarkedUnavailable("o1", provider, id), false);
});

test("only a curated harness resolves a model id to its option", () => {
  assert.equal(curatedModelOption("claude-sdk", "opus")?.id, "opus");
  assert.equal(
    curatedModelOption("claude-sdk", "not-a-claude-model"),
    undefined,
  );
  assert.equal(curatedModelOption("pi", "opus"), undefined);
});

test("a stored session's model renders from the harness that ran it", () => {
  // A Claude row stores the account kind as its provider; the alias decides.
  assert.equal(
    storedSessionModelOption("claude-sdk", "claude", "sonnet")?.id,
    "sonnet",
  );
  assert.equal(
    storedSessionModelOption("claude-sdk", "claude", undefined),
    undefined,
  );

  vi.mocked(findModel).mockReturnValue({ id: "gpt-test" } as never);
  vi.mocked(toModelOption).mockReturnValue(piModel);
  assert.deepEqual(
    storedSessionModelOption("pi", "github-copilot", "gpt-test"),
    piModel,
  );
  assert.deepEqual(vi.mocked(findModel).mock.calls[0], [
    "github-copilot",
    "gpt-test",
  ]);
  assert.equal(
    storedSessionModelOption("pi", undefined, "gpt-test"),
    undefined,
  );

  vi.mocked(findModel).mockReturnValue(undefined);
  assert.equal(
    storedSessionModelOption("pi", "github-copilot", "gone"),
    undefined,
  );
});

test("a Claude account offers the curated models its listing names; unknown keeps the curated list but mythos", async () => {
  await listings({ c1: ALL_IDS, c2: NO_HAIKU });
  assert.deepEqual(
    claudeIds(await modelsForAccount({ id: "c1", provider: "claude" })),
    CURATED,
  );
  assert.deepEqual(
    claudeIds(await modelsForAccount({ id: "c2", provider: "claude" })),
    CURATED.filter((id) => id !== "haiku"),
  );
  assert.deepEqual(
    claudeIds(await modelsForAccount({ id: "c3", provider: "claude" })),
    UNKNOWN_OFFERED,
    "an unknown account keeps every existing model, never the gated one",
  );
  assert.equal(await accountOffersModel("c1", "claude-sdk", "haiku"), true);
  assert.equal(await accountOffersModel("c2", "claude-sdk", "haiku"), false);
  assert.equal(await accountOffersModel("c3", "claude-sdk", "haiku"), true);

  assert.equal(await accountLacksModel("c2", "claude-sdk", "haiku"), true);
  assert.equal(
    await accountLacksModel("c2", "claude-sdk", "claude-haiku-5-5"),
    true,
  );
  assert.equal(await accountLacksModel("c1", "claude-sdk", "haiku"), false);
  assert.equal(await accountLacksModel("c3", "claude-sdk", "haiku"), false);
  assert.equal(await accountLacksModel("c2", "claude-sdk", "opus"), false);
  assert.equal(
    await accountLacksModel("c2", "claude-sdk", "not-curated"),
    false,
    "an unknown id runs as Sonnet, which c2 lists",
  );
  assert.equal(
    await accountLacksModel("o1", "github-copilot", "gpt-test"),
    false,
    "pi models are never lacking in PR A",
  );

  claudeEnabled = false;
  assert.deepEqual(
    await modelsForAccount({ id: "c1", provider: "claude" }),
    [],
  );
});

test("entitlement judges the model a Claude run executes: case, snapshots, exact versions and unknown input", async () => {
  // Claude normalizes another spelling or a dated snapshot of a model to its
  // curated alias at execution, and an unknown id runs Sonnet. An exact
  // version (`claude-opus-4-1`) runs as itself: only where it is listed, or
  // on an unknown account while it is a curated candidate.
  await listings({ c2: NO_HAIKU, c4: ["claude-opus-5-5"] });
  for (const modelId of [
    "HAIKU",
    "Haiku",
    "claude-3-5-haiku-20241022",
    "CLAUDE-HAIKU-5-5",
  ]) {
    assert.equal(
      await accountLacksModel("c2", "claude-sdk", modelId),
      true,
      `${modelId} runs Haiku, which c2 does not list`,
    );
    assert.equal(
      await accountLacksModel("c3", "claude-sdk", modelId),
      false,
      `${modelId} on an unknown account`,
    );
  }
  assert.equal(await accountLacksModel("c2", "claude-sdk", "OPUS"), false);
  assert.equal(
    await accountLacksModel("c2", "claude-sdk", "claude-opus-5-5"),
    false,
    "a listed exact version runs",
  );
  for (const modelId of ["claude-opus-4-1", "claude-haiku-4-5"]) {
    assert.equal(
      await accountLacksModel("c2", "claude-sdk", modelId),
      true,
      `${modelId} is an exact version c2 does not list`,
    );
    assert.equal(
      await accountLacksModel("c3", "claude-sdk", modelId),
      true,
      `${modelId} is no curated candidate an unknown account runs`,
    );
  }
  assert.equal(
    await accountLacksModel("c3", "claude-sdk", "claude-opus-5-5"),
    false,
    "an unknown account runs a curated candidate",
  );
  for (const modelId of ["not-curated", "gpt-x", "sonnet", "claude-sonnet-4"])
    assert.equal(
      await accountLacksModel("c4", "claude-sdk", modelId),
      true,
      `${modelId} runs Sonnet, which c4 does not list`,
    );
  assert.equal(await accountLacksModel("c4", "claude-sdk", "opus"), false);
});

test("the port waits (bounded) for an account's first listing", async () => {
  let reads = 0;
  resetClaudeAccountModelsForTests({
    read: async () => {
      reads += 1;
      return NO_HAIKU;
    },
    readable: () => true,
  });
  assert.equal(await accountOffersModel("c9", "claude-sdk", "haiku"), false);
  assert.equal(await accountLacksModel("c9", "claude-sdk", "haiku"), true);
  assert.equal(reads, 1, "one read, then the snapshot answers");
});

test("the Claude picker is the union over enabled Claude accounts, in curated order", async () => {
  const settings = { claudeSdk: { enabled: true } } as AppSettings;
  assert.deepEqual(
    claudeIds(pickerModels(settings)),
    UNKNOWN_OFFERED,
    "no account: what an unknown account offers",
  );

  profiles = [claudeAccount("c1"), claudeAccount("c2")];
  await listings({ c1: NO_HAIKU, c2: ["claude-haiku-5-5"] });
  assert.deepEqual(
    claudeIds(pickerModels(settings)),
    CURATED,
    "an alias offered by only one account is still offered",
  );

  await listings({ c1: NO_HAIKU, c2: NO_HAIKU });
  assert.deepEqual(
    claudeIds(pickerModels(settings)),
    CURATED.filter((id) => id !== "haiku"),
  );

  profiles = [claudeAccount("c1"), claudeAccount("c2", false)];
  await listings({ c1: NO_HAIKU });
  assert.deepEqual(
    claudeIds(pickerModels(settings)),
    CURATED.filter((id) => id !== "haiku"),
    "a disabled account adds nothing",
  );

  profiles = [claudeAccount("c1"), claudeAccount("c3")];
  assert.deepEqual(
    claudeIds(pickerModels(settings)),
    CURATED,
    "an unknown enabled account offers the curated list",
  );
});

test("mythos is offered once where a company account lists it, never by private, unknown or failed accounts", async () => {
  const settings = { claudeSdk: { enabled: true } } as AppSettings;
  const mythosCount = () =>
    claudeIds(pickerModels(settings)).filter((id) => id === "mythos").length;
  profiles = [claudeAccount("company"), claudeAccount("private")];
  await listings({ company: [...COMPANY], private: [...PRIVATE] });
  assert.equal(mythosCount(), 1);
  profiles = [claudeAccount("private")];
  assert.equal(mythosCount(), 0);
  profiles = [];
  assert.equal(mythosCount(), 0, "none enabled: the flag-true aliases only");

  assert.equal(
    await accountLacksModel("private", "claude-sdk", "mythos"),
    true,
  );
  assert.equal(
    await accountOffersModel("private", "claude-sdk", "mythos"),
    false,
  );
  assert.equal(
    await accountLacksModel("company", "claude-sdk", "mythos"),
    false,
  );
  // A failed read leaves the account unknown, where mythos never runs.
  resetClaudeAccountModelsForTests({
    read: async () => {
      throw new Error("listing failed");
    },
    readable: () => true,
  });
  assert.equal(await accountLacksModel("failed", "claude-sdk", "mythos"), true);
  assert.equal(await accountLacksModel("failed", "claude-sdk", "fable"), false);
  assert.equal(
    await accountLacksModel("failed", "claude-sdk", "opus", {
      pinnedModelId: "claude-mythos-5-1",
      persistedPinnedModelId: "claude-mythos-5-1",
    }),
    true,
  );
});

test("without a gateway an account's CLI listing offers mythos where the subscription has it", async () => {
  const settings = { claudeSdk: { enabled: true } } as AppSettings;
  profiles = [claudeAccount("subscription")];
  // The default reader: the gateway is off here, so the CLI is asked.
  resetClaudeAccountModelsForTests({ readable: (id) => id === "subscription" });
  vi.mocked(claudeProfileEnvironment).mockReturnValue({});
  vi.mocked(claudeProfileHasCredential).mockReturnValue(true);
  setClaudeCliModelsExecForTests(async () => ({
    error: null,
    stdout: cliInitializeStdout([
      { value: "opus", resolvedModel: "claude-opus-5-5" },
      ...COMPANY.map((value) => ({ value })),
    ]),
    stderr: "",
  }));
  try {
    const offered = claudeIds(
      await modelsForAccount({ id: "subscription", provider: "claude" }),
    );
    assert.ok(offered.includes("mythos"));
    assert.ok(claudeIds(pickerModels(settings)).includes("mythos"));
    assert.equal(
      await accountOffersModel("subscription", "claude-sdk", "mythos"),
      true,
    );
  } finally {
    setClaudeCliModelsExecForTests(undefined);
  }
});

test("without a gateway generic CLI rows neither narrow an account nor grant mythos, logged in or out", async () => {
  const generic = [
    { value: "default", resolvedModel: "claude-opus-5-5" },
    { value: "fable", resolvedModel: "claude-fable-5-2" },
    { value: "sonnet", resolvedModel: "claude-sonnet-5-5" },
    { value: "haiku", resolvedModel: "claude-haiku-5-5" },
  ];
  vi.mocked(claudeProfileEnvironment).mockReturnValue({});
  vi.mocked(claudeProfileHasCredential).mockReturnValue(true);
  try {
    for (const login of [{}, { subscriptionType: "Claude Team" }]) {
      profiles = [claudeAccount("generic")];
      resetClaudeAccountModelsForTests({ readable: (id) => id === "generic" });
      setClaudeCliModelsExecForTests(async () => ({
        error: null,
        stdout: cliInitializeStdout(generic, login),
        stderr: "",
      }));
      const offered = claudeIds(
        await modelsForAccount({ id: "generic", provider: "claude" }),
      );
      assert.deepEqual(offered, UNKNOWN_OFFERED);
      // An ungated candidate the rows omit stays runnable as a pin.
      assert.equal(
        await accountLacksModel("generic", "claude-sdk", "fable", {
          pinnedModelId: "claude-fable-5-1",
        }),
        false,
      );
      assert.equal(
        await accountLacksModel("generic", "claude-sdk", "mythos"),
        true,
      );
    }
  } finally {
    setClaudeCliModelsExecForTests(undefined);
  }
});

test("a pin is judged exactly: offered and lacking are complements on an enabled account", async () => {
  await listings({ y: PRIVATE.filter((id) => id !== "claude-fable-5-2") });
  for (const [pin, lacking] of [
    ["claude-fable-5-2", true],
    ["claude-fable-5-1", false],
  ] as const) {
    assert.equal(
      await accountLacksModel("y", "claude-sdk", "fable", {
        pinnedModelId: pin,
      }),
      lacking,
      pin,
    );
    assert.equal(
      await accountOffersModel("y", "claude-sdk", "fable", {
        pinnedModelId: pin,
      }),
      !lacking,
      pin,
    );
  }
});

test("a known listing naming a session's exact legacy pin offers it, though not the alias's current candidate", async () => {
  const legacy = ["claude-opus-5", "claude-sonnet-5-5"];
  await listings({ legacy, unknown: undefined });
  const stored = {
    pinnedModelId: "claude-opus-5",
    persistedPinnedModelId: "claude-opus-5",
  };
  // Complements with the pin: the account runs exactly that version.
  for (const pin of [stored, { pinnedModelId: "claude-opus-5" }]) {
    assert.equal(
      await accountLacksModel("legacy", "claude-sdk", "opus", pin),
      false,
    );
    assert.equal(
      await accountOffersModel("legacy", "claude-sdk", "opus", pin),
      true,
    );
  }
  // Unpinned, the alias's current candidate is what counts: not listed.
  assert.equal(await accountLacksModel("legacy", "claude-sdk", "opus"), true);
  assert.equal(await accountOffersModel("legacy", "claude-sdk", "opus"), false);
  // An unknown account keeps only the session's own stored legacy pin (D1-legacy).
  assert.equal(
    await accountOffersModel("unknown", "claude-sdk", "opus", stored),
    true,
  );
  assert.equal(
    await accountOffersModel("unknown", "claude-sdk", "opus", {
      pinnedModelId: "claude-opus-5",
    }),
    false,
  );
  // An alias or an exact version of that provider, and only with the
  // integration on: the listed version is offered as itself.
  assert.equal(
    await accountOffersModel("legacy", "claude-sdk", "claude-opus-5"),
    true,
  );
  assert.equal(
    await accountOffersModel("legacy", "claude-sdk", "not-a-model", stored),
    false,
  );
  claudeEnabled = false;
  assert.equal(
    await accountOffersModel("legacy", "claude-sdk", "opus", stored),
    false,
  );
});

test("picker change notification: a listing change with an unchanged union, and a Claude account's enable, disable or deletion", async () => {
  profiles = [claudeAccount("c1"), claudeAccount("c2")];
  const cache = resetClaudeAccountModelsForTests({
    read: async (id) => (id === "c1" ? ALL_IDS : NO_HAIKU),
    readable: () => true,
  });
  let pushes = 0;
  const stop = subscribePickerModelsChanged(() => {
    pushes += 1;
  });

  // c1 keeps haiku in the union, so the union is unchanged by c2's listing.
  await cache.refresh({ profileIds: ["c1", "c2"], force: true });
  assert.equal(pushes, 2, "each account's first listing is a change");
  await cache.refresh({ profileIds: ["c1", "c2"], force: true });
  assert.equal(pushes, 2, "an unchanged listing pushes nothing");

  piPickerChanged!();
  assert.equal(pushes, 3, "a pi catalog change still pushes");

  profiles = [claudeAccount("c1"), claudeAccount("c2", false)];
  for (const fn of profileChanged) fn("c2");
  assert.equal(pushes, 4, "disabling a Claude account pushes");
  for (const fn of profileChanged) fn("c2");
  assert.equal(pushes, 4, "a change that keeps it disabled does not");

  profiles = [claudeAccount("c1")];
  for (const fn of profileDeleted) fn("c2");
  for (const fn of profileChanged) fn("c2");
  assert.equal(pushes, 5, "deleting a Claude account pushes once here");

  profiles = [claudeAccount("c1"), claudeAccount("c4")];
  for (const fn of profileChanged) fn("c4");
  assert.equal(pushes, 6, "a new enabled Claude account pushes");
  stop();
});

const codexModel: ModelOption = {
  provider: "openai-codex",
  id: "gpt-4o",
  name: "GPT-4o",
  reasoning: false,
  contextWindow: 128_000,
};

test("a refused pi model is lacking and unoffered on that account only", async () => {
  vi.mocked(listModelsForProfile).mockResolvedValue([piModel, codexModel]);
  vi.mocked(findModelForProfile).mockResolvedValue(codexModel as never);
  markModelUnavailable("o1", "openai-codex", "gpt-4o");
  assert.equal(await accountLacksModel("o1", "openai-codex", "gpt-4o"), true);
  assert.equal(await accountLacksModel("o2", "openai-codex", "gpt-4o"), false);
  assert.equal(
    await accountLacksModel("o1", "github-copilot", "gpt-4o"),
    false,
    "another provider's id is not the refused one",
  );
  assert.equal(await accountOffersModel("o1", "openai-codex", "gpt-4o"), false);
  assert.equal(await accountOffersModel("o2", "openai-codex", "gpt-4o"), true);
  assert.deepEqual(
    await modelsForAccount({ id: "o1", provider: "openai-codex" }),
    [piModel],
  );
  assert.deepEqual(
    await modelsForAccount({ id: "o2", provider: "openai-codex" }),
    [piModel, codexModel],
  );
});

test("a refused Claude candidate falls back to the next; a refused pin lacks; all refused is not offered", async () => {
  profiles = [claudeAccount("c1")];
  await listings({ c1: [...COMPANY] });
  markModelUnavailable("c1", "claude-sdk", "claude-fable-5-2");
  assert.equal(await accountLacksModel("c1", "claude-sdk", "fable"), false);
  assert.equal(await accountOffersModel("c1", "claude-sdk", "fable"), true);
  const pin52 = { pinnedModelId: "claude-fable-5-2" };
  assert.equal(
    await accountLacksModel("c1", "claude-sdk", "fable", pin52),
    true,
  );
  assert.equal(
    await accountOffersModel("c1", "claude-sdk", "fable", pin52),
    false,
  );
  assert.ok(
    claudeIds(
      await modelsForAccount({ id: "c1", provider: "claude" }),
    ).includes("fable"),
  );

  markModelUnavailable("c1", "claude-sdk", "claude-fable-5-1");
  assert.equal(await accountLacksModel("c1", "claude-sdk", "fable"), true);
  assert.equal(await accountOffersModel("c1", "claude-sdk", "fable"), false);
  assert.ok(
    !claudeIds(
      await modelsForAccount({ id: "c1", provider: "claude" }),
    ).includes("fable"),
  );
  assert.ok(!claudeIds(pickerModels()).includes("fable"));
});

test("a refused Claude candidate on an unknown account falls back too", async () => {
  markModelUnavailable("u1", "claude-sdk", "claude-fable-5-2");
  assert.equal(await accountLacksModel("u1", "claude-sdk", "fable"), false);
  assert.equal(
    await accountLacksModel("u1", "claude-sdk", "fable", {
      pinnedModelId: "claude-fable-5-2",
    }),
    true,
  );
  assert.equal(
    await accountLacksModel("u1", "claude-sdk", "fable", {
      pinnedModelId: "claude-fable-5-1",
    }),
    false,
  );
});

test("a remembered refusal notifies the pickers once per actual change", async () => {
  let pushes = 0;
  const stop = subscribePickerModelsChanged(() => {
    pushes += 1;
  });
  markModelUnavailable("o1", "openai-codex", "gpt-4o");
  assert.equal(pushes, 1);
  markModelUnavailable("o1", "openai-codex", "gpt-4o");
  assert.equal(pushes, 1, "a repeated mark pushes nothing");
  vi.mocked(refreshModels).mockResolvedValue(undefined as never);
  await refreshAllModels();
  assert.equal(pushes, 2, "forgetting it pushes once");
  stop();
  markModelUnavailable("o1", "openai-codex", "gpt-4o");
  assert.equal(pushes, 2, "an unsubscribed listener hears nothing");
});

test("D-2: marks survive the background refreshes and clear on the user's Refresh", async () => {
  profiles = [claudeAccount("c1")];
  const cache = resetClaudeAccountModelsForTests({
    read: async () => [...PRIVATE],
    readable: () => true,
  });
  await cache.refresh({ profileIds: ["c1"], force: true });
  markModelUnavailable("o1", "openai-codex", "gpt-4o");
  // An id the account's listing lacks: only a listing naming it would clear.
  markModelUnavailable("c1", "claude-sdk", "claude-mythos-5-2");

  // pi's periodic catalog refresh, as the pickers hear it, and Claude's
  // hourly background read.
  piPickerChanged?.();
  await cache.refresh({ force: false });
  assert.equal(modelMarkedUnavailable("o1", "openai-codex", "gpt-4o"), true);
  assert.equal(
    modelMarkedUnavailable("c1", "claude-sdk", "claude-mythos-5-2"),
    true,
  );

  vi.mocked(refreshModels).mockResolvedValue(undefined as never);
  await refreshAllModels();
  assert.equal(modelMarkedUnavailable("o1", "openai-codex", "gpt-4o"), false);
  assert.equal(
    modelMarkedUnavailable("c1", "claude-sdk", "claude-mythos-5-2"),
    false,
  );
});

test("each alias names the version it runs, and the pickers offer every exact version it runs", async () => {
  const opus = ["claude-opus-5-5", "claude-opus-5-6", "claude-opus-5-7"];
  // A plausible listing names at least one curated id.
  const extra = ["claude-opus-5-8", "claude-sonnet-5-6"];
  profiles = [claudeAccount("c1"), claudeAccount("c2")];
  await listings({ c1: [...opus, "claude-sonnet-5-5"], c2: extra });
  const settings = { claudeSdk: { enabled: true } } as AppSettings;
  const claude = pickerModels(settings).filter(
    (model) => model.provider === "claude-sdk",
  );
  const alias = claude.find((model) => model.id === "opus");
  assert.deepEqual(alias?.follows, {
    id: "claude-opus-5-8",
    name: "Opus-5.8",
    latest: true,
  });
  // Every version over all accounts, newest first, each a version of its
  // alias: none ages out while an account still runs it.
  assert.deepEqual(
    claude
      .filter((model) => model.versionOf === "opus")
      .map((model) => [model.id, model.name]),
    [
      ["claude-opus-5-8", "Opus-5.8"],
      ["claude-opus-5-7", "Opus-5.7"],
      ["claude-opus-5-6", "Opus-5.6"],
      ["claude-opus-5-5", "Opus-5.5"],
    ],
  );
  // One account names only what it runs, and what checks a saved runtime
  // against it reads the same list.
  const c1 = await modelsForAccount({ id: "c1", provider: "claude" });
  assert.equal(
    c1.find((model) => model.id === "opus")?.follows?.id,
    "claude-opus-5-7",
  );
  assert.deepEqual(
    c1.filter((model) => model.versionOf === "opus").map((model) => model.id),
    ["claude-opus-5-7", "claude-opus-5-6", "claude-opus-5-5"],
  );

  // A version fixed in Settings is what the alias follows where it runs.
  const fixed = {
    claudeSdk: { enabled: true, aliasVersions: { opus: "claude-opus-5-5" } },
  } as unknown as AppSettings;
  assert.deepEqual(
    pickerModels(fixed).find((model) => model.id === "opus")?.follows,
    { id: "claude-opus-5-5", name: "Opus-5.5", latest: false },
  );
  // Exact versions are model ids a session can run.
  assert.equal(
    await accountOffersModel("c1", "claude-sdk", "claude-opus-5-5"),
    true,
  );
  assert.equal(
    await accountOffersModel("c2", "claude-sdk", "claude-opus-5-5"),
    false,
  );
});
