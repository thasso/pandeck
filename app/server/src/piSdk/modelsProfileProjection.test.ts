import assert from "node:assert/strict";
import { afterAll, test, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { seedLegacyDefaultAccounts } from "../test/legacyDefaultAccounts.ts";

const tmp = mkdtempSync(join(tmpdir(), "pi-profile-models-test-"));
process.env.ASSISTANT_CWD = tmp;
process.env.DATA_DIR = join(tmp, "data");

interface FakeModel {
  id: string;
  name: string;
  provider: string;
  reasoning: boolean;
  contextWindow: number;
}

const reserved: FakeModel = {
  id: "gemini-fixture",
  name: "Colliding registry entry",
  provider: "antigravity",
  reasoning: true,
  contextWindow: 100_000,
};
const modelsByAuthPath = new Map<string, FakeModel[]>();
const staleAvailableAuthPaths = new Set<string>();

vi.mock("@earendil-works/pi-coding-agent", () => {
  class FakeModelRuntime {
    readonly authPath: string;
    readonly models: FakeModel[];

    constructor(options: { authPath: string }) {
      this.authPath = options.authPath;
      this.models = [
        ...(modelsByAuthPath.get(options.authPath) ?? []),
        reserved,
      ];
    }

    static async create(options: { authPath: string }) {
      return new FakeModelRuntime(options);
    }

    // The server's credential guard wraps it (`serverCredentialPairing.ts`).
    async getAuth() {
      return undefined;
    }
    async refresh() {}
    getModels(provider: string) {
      return this.models.filter((model) => model.provider === provider);
    }
    getError() {
      return undefined;
    }
    async login() {}
  }

  class FakeModelRegistry {
    constructor(private readonly runtime: FakeModelRuntime) {}
    getAvailable() {
      return staleAvailableAuthPaths.has(this.runtime.authPath)
        ? []
        : this.runtime.models;
    }
    getAll() {
      return this.runtime.models;
    }
    find(provider: string, id: string) {
      return this.runtime.models.find(
        (model) => model.provider === provider && model.id === id,
      );
    }
    registerProvider() {}
    unregisterProvider() {}
  }

  return {
    ModelRegistry: FakeModelRegistry,
    ModelRuntime: FakeModelRuntime,
    DefaultResourceLoader: vi.fn(),
    SessionManager: vi.fn(),
    defineTool: vi.fn(),
    createAgentSession: vi.fn(() => {
      throw new Error("This fixture only resolves models.");
    }),
  };
});

const { createCredentialProfile, piAgentDir } =
  await import("../credentialProfiles.ts");
const secondary = createCredentialProfile({
  name: "Secondary",
  provider: "openai-codex",
});
const defaultModel: FakeModel = {
  id: "default-only",
  name: "Default only",
  provider: "openai-codex",
  reasoning: true,
  contextWindow: 100_000,
};
const secondaryModel: FakeModel = {
  id: "secondary-only",
  name: "Secondary only",
  provider: "openai-codex",
  reasoning: true,
  contextWindow: 100_000,
};
modelsByAuthPath.set(join(piAgentDir("default"), "auth.json"), [defaultModel]);
modelsByAuthPath.set(join(piAgentDir(secondary.id), "auth.json"), [
  secondaryModel,
]);

const {
  availableModelsForProfile,
  findModel,
  findModelForProfile,
  listModels,
  listModelsForProfile,
  modelRegistry,
} = await import("./models.ts");
const { selectPiModelWithFallback } = await import("./oneShot.ts");

// Runs on an install that still has its protected default accounts.
await seedLegacyDefaultAccounts();

test("profile model projection and lookup use the selected isolated runtime", async () => {
  assert.deepEqual(
    (await listModelsForProfile("default")).map((model) => model.id),
    ["default-only"],
  );
  assert.deepEqual(
    (await listModelsForProfile(secondary.id)).map((model) => model.id),
    ["secondary-only"],
  );
  assert.equal(
    await findModelForProfile(secondary.id, "openai-codex", "default-only"),
    undefined,
  );
  assert.equal(
    (await findModelForProfile(secondary.id, "openai-codex", "secondary-only"))
      ?.id,
    "secondary-only",
  );
});

test("persisted OpenAI auth projects models before the SDK availability refresh settles", async () => {
  const authPath = join(piAgentDir(secondary.id), "auth.json");
  writeFileSync(authPath, '{"openai-codex":{}}', { mode: 0o600 });
  staleAvailableAuthPaths.add(authPath);
  try {
    assert.deepEqual(
      (await listModelsForProfile(secondary.id)).map((model) => model.id),
      ["secondary-only"],
    );
  } finally {
    staleAvailableAuthPaths.delete(authPath);
  }
});

test("a catalog collision is neither displayed nor available as an exact or fallback model", async () => {
  const upstream = { ...reserved, provider: "google-antigravity" };
  const entries = [reserved, upstream] as ReturnType<
    typeof modelRegistry.getAvailable
  >;
  const global = vi
    .spyOn(modelRegistry, "getAvailable")
    .mockReturnValue(entries);
  const lookup = vi.spyOn(modelRegistry, "find");
  try {
    assert.deepEqual(
      listModels().map(({ provider }) => provider),
      [upstream.provider, defaultModel.provider],
    );
    assert.equal(findModel(reserved.provider, reserved.id), undefined);
    assert.equal(lookup.mock.calls.length, 0);
    assert.deepEqual(
      (await availableModelsForProfile(secondary.id)).map(({ id }) => id),
      [secondaryModel.id],
    );
    assert.equal(
      await findModelForProfile(secondary.id, reserved.provider, reserved.id),
      undefined,
    );
    // An unknown profile normally reaches runtime creation; this must refuse first.
    assert.equal(
      await findModelForProfile(
        "unknown-account",
        reserved.provider,
        reserved.id,
      ),
      undefined,
    );
    await assert.rejects(
      selectPiModelWithFallback(
        { provider: reserved.provider, modelId: reserved.id },
        secondary.id,
      ),
      /Antigravity is not available in Pandeck yet/,
    );
    const ordinaryMiss = await selectPiModelWithFallback(
      { provider: "openai-codex", modelId: "missing" },
      secondary.id,
    );
    assert.equal(ordinaryMiss?.id, secondaryModel.id);
  } finally {
    global.mockRestore();
    lookup.mockRestore();
  }
});

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});
