import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test, vi } from "vitest";
import {
  disableClaudeSdkForTests,
  enableClaudeSdkForTests,
} from "../test/claudeSdkEnabled.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CredentialProfileSummary } from "@assistant/shared";
import { runClaudeSdkOneShot } from "../claudeSdk/oneShot.ts";
import { sessionStore } from "../db/sessionStore.ts";
import {
  EnterpriseAccountRequiredError,
  resolveSlotAccount,
} from "../settingsModelSlots.ts";
import { credentialProfileById } from "../credentialProfiles.ts";
import { pickAccount } from "../accountRouter.ts";
import {
  AccountHealthStore,
  observeAccountHealth,
  reportAccountRunWorking,
  reportAccountRunFailure,
} from "../accountHealth.ts";
import {
  findPiModelExact,
  PiGatewayModelUnavailableError,
  runPiOneShot,
  selectPiModelWithFallback,
} from "../piSdk/oneShot.ts";
import {
  GATEWAY_UNAVAILABLE_TEXT,
  installGatewayLink,
  serverGatewayAccess,
  type GatewayLink,
} from "../gatewayLink.ts";
import { refusalText } from "../gateway/refusals.ts";
import { resetClaudeAccountModelsForTests } from "./claudeAccountModels.ts";
import {
  COMPANY,
  MYTHOS_LESS_READS,
  PRIVATE,
  Y,
} from "../test/claudeListings.ts";
import { isLoginDeath } from "../providerErrors.ts";
import {
  claudeRefusalText,
  codexRefusalText,
} from "../test/modelRefusalCaptures.ts";
import {
  modelMarkedUnavailable,
  resetModelUnavailabilityForTests,
} from "./modelUnavailability.ts";
import {
  completeAnswerText,
  EmptyAnswerError,
  NoHelperModelError,
  OneShotError,
  runOneShot,
  type OneShotRequest,
} from "./oneShot.ts";

vi.mock("../claudeSdk/oneShot.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../claudeSdk/oneShot.ts")>()),
  runClaudeSdkOneShot: vi.fn(),
}));
vi.mock("../piSdk/oneShot.ts", () => ({
  findPiModelExact: vi.fn(),
  runPiOneShot: vi.fn(),
  selectPiModelWithFallback: vi.fn(),
  PiGatewayModelUnavailableError: class PiGatewayModelUnavailableError extends Error {},
}));
vi.mock("../accountHealth.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../accountHealth.ts")>()),
  observeAccountHealth: vi.fn(),
  reportAccountRunWorking: vi.fn(),
  reportAccountRunFailure: vi.fn(),
}));
vi.mock("../settingsModelSlots.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../settingsModelSlots.ts")>()),
  resolveSlotAccount: vi.fn(),
}));
vi.mock("../credentialProfiles.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../credentialProfiles.ts")>()),
  credentialProfileById: vi.fn(),
}));
vi.mock("../accountRouter.ts", () => ({ pickAccount: vi.fn() }));
// Reset to undefined before each test: the switch off, unless a test says.
vi.mock("../gatewayLink.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../gatewayLink.ts")>()),
  serverGatewayAccess: vi.fn(),
}));
vi.mock("../db/sessionStore.ts", () => ({
  sessionStore: {
    createInternalUsageSession: vi.fn(),
    getIncludingDeleted: vi.fn(),
  },
}));

const piModel = { id: "fallback-model", provider: "openai-codex" };
const directories: string[] = [];
afterEach(() => {
  for (const dir of directories.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

function request(overrides: Partial<OneShotRequest> = {}): OneShotRequest {
  return {
    model: { provider: "openai-codex", modelId: "gpt-test" },
    thinkingLevel: "low",
    credentialProfileId: "profile-1",
    noModelMessage: "No model for this helper.",
    systemPrompt: "system",
    prompt: "prompt",
    timeoutMs: 1_000,
    timeoutMessage: "Timed out.",
    ...overrides,
  };
}

beforeEach(async () => {
  // These suites drive Claude runs; the integration is off by default.
  await enableClaudeSdkForTests();
  vi.resetAllMocks();
  vi.mocked(credentialProfileById).mockReturnValue({
    enterprise: true,
  } as never);
  vi.mocked(sessionStore.getIncludingDeleted).mockReturnValue({
    requiresEnterprise: false,
  } as never);
  vi.mocked(resolveSlotAccount).mockImplementation(async (slot) => ({
    profileId: slot.credentialProfileId?.trim() || "automatic-1",
  }));
  vi.mocked(pickAccount).mockResolvedValue({ profileId: "automatic-2" });
  vi.mocked(selectPiModelWithFallback).mockResolvedValue(piModel as never);
});

test("unavailable helpers refuse before provenance, account lookup, attempts or accounting", async () => {
  const model = { provider: "antigravity", modelId: "gemini-fixture" };
  const automatic = request({
    model,
    requiresEnterprise: true,
    sourceSessionIds: ["source"],
  });
  delete automatic.credentialProfileId;
  for (const req of [
    request({ model }),
    automatic,
    request({ model, modelFallback: "none" }),
  ])
    await assert.rejects(
      runOneShot(req),
      /Antigravity is not available in Pandeck yet/,
    );
  for (const spy of [
    resolveSlotAccount,
    pickAccount,
    credentialProfileById,
    selectPiModelWithFallback,
    findPiModelExact,
    runPiOneShot,
    runClaudeSdkOneShot,
    observeAccountHealth,
    reportAccountRunWorking,
    reportAccountRunFailure,
    sessionStore.getIncludingDeleted,
    sessionStore.createInternalUsageSession,
  ])
    assert.equal(vi.mocked(spy).mock.calls.length, 0);
});

test.each(["success", "returned-failure", "thrown-failure"] as const)(
  "health registry errors cannot replace a one-shot %s",
  async (outcome) => {
    const dir = mkdtempSync(join(tmpdir(), "one-shot-health-best-effort-"));
    directories.push(dir);
    const row: CredentialProfileSummary = {
      id: "profile-1",
      name: "Own",
      provider: "openai-codex",
      enabled: true,
      enterprise: false,
      status: "ready",
      health: { state: "unknown", since: null },
      createdAt: 1,
      updatedAt: 1,
    };
    let broken = false;
    const deps = {
      profiles: () => {
        if (broken) throw new Error("SECRET registry error");
        return health.summaries(() => [
          { ...row, health: health.read(row.id, true) },
        ]);
      },
      hasCredential: () => true,
      now: Date.now,
      persistPath: join(dir, "health.json"),
      push: async () => {},
    };
    const health: AccountHealthStore = new AccountHealthStore(deps);
    deps.profiles();
    vi.mocked(observeAccountHealth).mockImplementation(
      health.observe.bind(health),
    );
    vi.mocked(reportAccountRunWorking).mockImplementation(
      health.runWorking.bind(health),
    );
    vi.mocked(reportAccountRunFailure).mockImplementation(
      health.runFailure.bind(health),
    );
    const error = new Error("Unauthorized");
    if (outcome === "thrown-failure")
      vi.mocked(runPiOneShot).mockRejectedValue(error);
    else
      vi.mocked(runPiOneShot).mockResolvedValue({
        text: "partial",
        usage: {},
        ...(outcome === "returned-failure"
          ? { stopReason: "error", errorMessage: error.message }
          : {}),
      });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    broken = true;
    try {
      if (outcome === "thrown-failure")
        await assert.rejects(
          runOneShot(request()),
          (err: unknown) => err === error,
        );
      else {
        const result = await runOneShot(request());
        assert.equal(result.text, "partial");
        assert.equal(
          result.failure,
          outcome === "returned-failure" ? error.message : undefined,
        );
      }
      assert.equal(warn.mock.calls.length, 1);
    } finally {
      warn.mockRestore();
    }
  },
);

test.each(["returned", "thrown"] as const)(
  "a slow one-shot's %s login death beats intervening usage but not a completed login",
  async (outcome) => {
    const dir = mkdtempSync(join(tmpdir(), "one-shot-health-"));
    directories.push(dir);
    const rows: CredentialProfileSummary[] = [
      {
        id: "profile-1",
        name: "Own",
        provider: "claude",
        enabled: true,
        enterprise: false,
        status: "ready",
        health: { state: "unknown", since: null },
        createdAt: 1,
        updatedAt: 1,
      },
    ];
    const push = vi.fn(async () => {});
    const deps = {
      profiles: () =>
        health.summaries(() =>
          rows.map((row) => ({ ...row, health: health.read(row.id, true) })),
        ),
      hasCredential: () => true,
      now: Date.now,
      persistPath: join(dir, "health.json"),
      push,
    };
    const health: AccountHealthStore = new AccountHealthStore(deps);
    deps.profiles();
    vi.mocked(observeAccountHealth).mockImplementation(
      health.observe.bind(health),
    );
    vi.mocked(reportAccountRunFailure).mockImplementation(
      health.runFailure.bind(health),
    );
    vi.mocked(reportAccountRunWorking).mockImplementation(
      health.runWorking.bind(health),
    );
    for (const loginCompleted of [false, true]) {
      let release!: () => void;
      let began!: () => void;
      const pending = new Promise<void>((resolve) => {
        release = resolve;
      });
      const started = new Promise<void>((resolve) => {
        began = resolve;
      });
      vi.mocked(runClaudeSdkOneShot).mockImplementation(async () => {
        began();
        await pending;
        if (outcome === "thrown") throw new Error("refresh token revoked");
        return { text: "partial", usage: {}, failure: "refresh token revoked" };
      });
      const run = runOneShot(
        request({ model: { provider: "claude-sdk", modelId: "sonnet" } }),
      );
      const finished = run.then(
        (result) => result,
        (error: unknown) => error,
      );
      await started;
      health.usageSnapshot("profile-1", {
        fetchedAt: 0,
        rateLimitsAvailable: true,
      });
      if (loginCompleted) health.loginCompleted("profile-1");
      release();
      await finished;
      assert.equal(
        health.read("profile-1", true).state,
        loginCompleted ? "ok" : "needs-login",
      );
    }
    assert.equal(push.mock.calls.length, 1);
  },
);

test("a Claude model runs on the Claude engine with its usage normalized", async () => {
  vi.mocked(runClaudeSdkOneShot).mockResolvedValue({
    text: "hello",
    usage: { inputTokens: 3, outputTokens: 2, cacheWriteTokens: 5 },
  });

  const result = await runOneShot(
    request({
      model: { provider: "claude-sdk", modelId: "sonnet" },
      tools: [],
      maxTurns: 4,
    }),
  );

  assert.deepEqual(result, {
    text: "hello",
    usage: { inputTokens: 3, outputTokens: 2, cacheCreationTokens: 5 },
  });
  const call = vi.mocked(runClaudeSdkOneShot).mock.calls[0]?.[0];
  assert.equal(call?.modelId, "sonnet");
  assert.equal(call?.credentialProfileId, "profile-1");
  assert.equal(call?.maxTurns, 4);
  assert.equal(vi.mocked(runPiOneShot).mock.calls.length, 0);
});

test("a pinned Claude one-shot on an account whose listing lacks the model never reaches the SDK or another account", async () => {
  const actual = await vi.importActual<
    typeof import("../settingsModelSlots.ts")
  >("../settingsModelSlots.ts");
  vi.mocked(resolveSlotAccount).mockImplementation(actual.resolveSlotAccount);
  vi.mocked(credentialProfileById).mockReturnValue({
    id: "profile-1",
    name: "Private",
    provider: "claude",
    enabled: true,
    enterprise: false,
  } as never);
  vi.mocked(runClaudeSdkOneShot).mockResolvedValue({ text: "ok", usage: {} });
  const haiku = request({
    model: { provider: "claude-sdk", modelId: "haiku" },
  });
  try {
    resetClaudeAccountModelsForTests({
      read: async () => ["claude-opus-5-5", "claude-sonnet-5-5"],
    });
    await assert.rejects(runOneShot(haiku), (err: Error) => {
      assert.equal(err.name, "ModelUnavailableOnAccountError");
      assert.equal(
        err.message,
        "Private can't run Haiku. Refresh the model list or sign in again to retry.",
      );
      return true;
    });
    assert.equal(vi.mocked(runClaudeSdkOneShot).mock.calls.length, 0);
    assert.equal(vi.mocked(pickAccount).mock.calls.length, 0);
    assert.equal(vi.mocked(reportAccountRunFailure).mock.calls.length, 0);

    // The same pin on an account with no known listing runs as today.
    resetClaudeAccountModelsForTests({ read: async () => undefined });
    assert.equal((await runOneShot(haiku)).text, "ok");
    assert.equal(vi.mocked(runClaudeSdkOneShot).mock.calls.length, 1);
    assert.equal(
      vi.mocked(runClaudeSdkOneShot).mock.calls[0]?.[0].credentialProfileId,
      "profile-1",
    );
  } finally {
    resetClaudeAccountModelsForTests();
  }
});

/** Profile `profile-1` as an enabled personal Claude account named Private. */
function claudeProfile(): void {
  vi.mocked(credentialProfileById).mockReturnValue({
    id: "profile-1",
    name: "Private",
    provider: "claude",
    enabled: true,
    enterprise: false,
  } as never);
}

test("a Claude one-shot runs the concrete id its account resolves", async () => {
  claudeProfile();
  vi.mocked(runClaudeSdkOneShot).mockResolvedValue({ text: "ok", usage: {} });
  const fable = request({
    model: { provider: "claude-sdk", modelId: "fable" },
  });
  try {
    for (const [listing, expected] of [
      [Y, "claude-fable-5-1"],
      [COMPANY, "claude-fable-5-2"],
    ] as const) {
      vi.mocked(runClaudeSdkOneShot).mockClear();
      resetClaudeAccountModelsForTests({ read: async () => [...listing] });
      await runOneShot(fable);
      assert.equal(
        vi.mocked(runClaudeSdkOneShot).mock.calls[0]?.[0].sdkModelId,
        expected,
      );
    }
  } finally {
    resetClaudeAccountModelsForTests();
  }
});

test.each(MYTHOS_LESS_READS)(
  "a mythos helper pinned to a %s account is refused before the SDK; other models run",
  async (_cause, deps) => {
    const actual = await vi.importActual<
      typeof import("../settingsModelSlots.ts")
    >("../settingsModelSlots.ts");
    vi.mocked(resolveSlotAccount).mockImplementation(actual.resolveSlotAccount);
    claudeProfile();
    vi.mocked(runClaudeSdkOneShot).mockResolvedValue({
      text: "ok",
      usage: {},
    });
    resetClaudeAccountModelsForTests(deps);
    try {
      await assert.rejects(
        runOneShot(
          request({ model: { provider: "claude-sdk", modelId: "mythos" } }),
        ),
        (err: Error) => {
          assert.equal(err.name, "ModelUnavailableOnAccountError");
          assert.equal(
            err.message,
            "Private can't run Mythos. Refresh the model list or sign in again to retry.",
          );
          return true;
        },
      );
      assert.equal(vi.mocked(runClaudeSdkOneShot).mock.calls.length, 0);
      assert.equal(vi.mocked(pickAccount).mock.calls.length, 0);
      for (const modelId of ["opus", "sonnet", "haiku", "fable"])
        assert.equal(
          (
            await runOneShot(
              request({ model: { provider: "claude-sdk", modelId } }),
            )
          ).text,
          "ok",
          modelId,
        );
    } finally {
      resetClaudeAccountModelsForTests();
    }
  },
);

test("a helper pinned to a Claude account runs nothing while the Claude SDK is disabled", async () => {
  const actual = await vi.importActual<
    typeof import("../settingsModelSlots.ts")
  >("../settingsModelSlots.ts");
  vi.mocked(resolveSlotAccount).mockImplementation(actual.resolveSlotAccount);
  claudeProfile();
  vi.mocked(runClaudeSdkOneShot).mockResolvedValue({ text: "ok", usage: {} });
  resetClaudeAccountModelsForTests({ read: async () => [...PRIVATE] });
  try {
    await disableClaudeSdkForTests();
    // The slot keeps its explicit account after the integration is turned off.
    for (const modelId of ["sonnet", "fable"])
      await assert.rejects(
        runOneShot(request({ model: { provider: "claude-sdk", modelId } })),
        (err: Error) =>
          err.name === "ModelUnavailableOnAccountError" &&
          err.message ===
            'Claude SDK is disabled in settings. Turn on "Enable Claude SDK sessions" in Settings > Claude SDK to run Claude models.',
        modelId,
      );
    assert.equal(vi.mocked(runClaudeSdkOneShot).mock.calls.length, 0);
    assert.equal(vi.mocked(observeAccountHealth).mock.calls.length, 0);
    assert.equal(vi.mocked(reportAccountRunFailure).mock.calls.length, 0);
    assert.equal(vi.mocked(pickAccount).mock.calls.length, 0);
    await enableClaudeSdkForTests();
    assert.equal(
      (
        await runOneShot(
          request({ model: { provider: "claude-sdk", modelId: "sonnet" } }),
        )
      ).text,
      "ok",
    );
  } finally {
    resetClaudeAccountModelsForTests();
  }
});

test("an Automatic mythos helper whose account stops listing it after the pick is a local refusal, never a retry", async () => {
  claudeProfile();
  // The pick (mocked) chose automatic-1; its listing then lacks mythos.
  vi.mocked(runClaudeSdkOneShot).mockResolvedValue({ text: "ok", usage: {} });
  resetClaudeAccountModelsForTests({ read: async () => [...PRIVATE] });
  try {
    await assert.rejects(
      runOneShot(
        request({
          model: { provider: "claude-sdk", modelId: "mythos" },
          credentialProfileId: undefined,
        }),
      ),
      (err: Error) => err.name === "ModelUnavailableOnAccountError",
    );
    assert.equal(vi.mocked(resolveSlotAccount).mock.calls.length, 1);
    assert.equal(vi.mocked(runClaudeSdkOneShot).mock.calls.length, 0);
    assert.equal(vi.mocked(reportAccountRunFailure).mock.calls.length, 0);
    assert.equal(vi.mocked(observeAccountHealth).mock.calls.length, 0);
    assert.equal(vi.mocked(pickAccount).mock.calls.length, 0);
  } finally {
    resetClaudeAccountModelsForTests();
  }
});

test("any other model runs on pi through the helper fallback", async () => {
  vi.mocked(runPiOneShot).mockResolvedValue({
    text: "hi",
    usage: { inputTokens: 1 },
  });

  const result = await runOneShot(request());

  assert.deepEqual(result, { text: "hi", usage: { inputTokens: 1 } });
  assert.deepEqual(vi.mocked(selectPiModelWithFallback).mock.calls[0], [
    { provider: "openai-codex", modelId: "gpt-test" },
    "profile-1",
  ]);
  assert.equal(vi.mocked(runPiOneShot).mock.calls[0]?.[0].model, piModel);
});

test("modelFallback none requires the exact model", async () => {
  vi.mocked(findPiModelExact).mockResolvedValue(undefined);

  await assert.rejects(
    () => runOneShot(request({ modelFallback: "none" })),
    (err: unknown) =>
      err instanceof NoHelperModelError &&
      err.message === "No model for this helper.",
  );
  assert.deepEqual(vi.mocked(findPiModelExact).mock.calls[0], [
    { provider: "openai-codex", modelId: "gpt-test" },
    "profile-1",
  ]);
  assert.equal(vi.mocked(selectPiModelWithFallback).mock.calls.length, 0);
  assert.equal(vi.mocked(runPiOneShot).mock.calls.length, 0);
});

test("an account with no usable pi model refuses", async () => {
  vi.mocked(selectPiModelWithFallback).mockResolvedValue(undefined);

  await assert.rejects(() => runOneShot(request()), NoHelperModelError);
  assert.equal(vi.mocked(runPiOneShot).mock.calls.length, 0);
});

test("a failed run with no text throws naming the model and the failure, with its usage, on either engine", async () => {
  vi.mocked(runPiOneShot).mockResolvedValue({
    text: "  ",
    usage: { inputTokens: 7 },
    stopReason: "error",
    errorMessage: "rate limited",
  });
  await assert.rejects(
    () => runOneShot(request()),
    (err: unknown) =>
      err instanceof OneShotError &&
      !(err instanceof EmptyAnswerError) &&
      err.message ===
        "openai-codex/fallback-model stopped without an answer: rate limited" &&
      err.usage.inputTokens === 7,
  );

  // The configured alias and the id its account actually ran.
  vi.mocked(runClaudeSdkOneShot).mockResolvedValue({
    text: "",
    usage: { outputTokens: 7 },
    failure: "upstream disconnected",
  });
  await assert.rejects(
    () =>
      runOneShot(
        request({ model: { provider: "claude-sdk", modelId: "sonnet" } }),
      ),
    (err: unknown) =>
      err instanceof OneShotError &&
      !(err instanceof EmptyAnswerError) &&
      err.message ===
        "claude-sdk/sonnet (claude-sonnet-5-6) stopped without an answer: upstream disconnected" &&
      err.usage.outputTokens === 7,
  );
});

test("a failed empty Codex answer preserves the structured provider error", async () => {
  const raw =
    'Codex error: {"status_code":429,"error":{"type":"usage_limit_reached","resets_at":1900000000}}';
  vi.mocked(runPiOneShot).mockResolvedValue({
    text: "",
    usage: {},
    stopReason: "error",
    errorMessage: raw,
  });
  await assert.rejects(
    () => runOneShot(request()),
    (err: unknown) => {
      assert.ok(err instanceof OneShotError);
      assert.equal(
        err.message,
        `openai-codex/fallback-model stopped without an answer: ${raw}`,
      );
      assert.equal(err.providerError?.rawMessage, raw);
      assert.equal(err.providerError?.statusCode, 429);
      assert.equal(err.providerError?.kind, "quota");
      assert.equal(err.providerError?.resetAt, 1900000000);
      return true;
    },
  );
});

test("a failed run that wrote text returns it with the failure", async () => {
  vi.mocked(runPiOneShot).mockResolvedValue({
    text: "partial",
    usage: {},
    stopReason: "aborted",
    errorMessage: "",
  });

  const result = await runOneShot(request());

  assert.equal(result.text, "partial");
  assert.equal(result.failure, "The model stopped with aborted.");
});

test("a run that finished without any text throws naming the model, with its usage recorded, on either engine", async () => {
  // Synthetic reachable shape (Task-1654): a completed answer holding only
  // reasoning used to reach the commit agent as "", a JSON parse error.
  vi.mocked(runPiOneShot).mockResolvedValue({
    text: " \n",
    usage: { inputTokens: 10, outputTokens: 7, costUSD: 0.01 },
  });
  await assert.rejects(
    () => runOneShot(request({ record: { purpose: "p", title: "T" } })),
    (err: unknown) =>
      err instanceof EmptyAnswerError &&
      err instanceof OneShotError &&
      err.message ===
        "openai-codex/fallback-model finished its answer without any text, so there is no answer to use." &&
      err.usage.outputTokens === 7 &&
      err.usage.costUSD === 0.01,
  );
  assert.deepEqual(
    vi.mocked(sessionStore.createInternalUsageSession).mock.calls[0]?.[0].usage,
    { inputTokens: 10, outputTokens: 7, costUSD: 0.01 },
  );
  // The account answered: an empty answer is not an account failure.
  assert.equal(vi.mocked(reportAccountRunFailure).mock.calls.length, 0);
  assert.equal(vi.mocked(reportAccountRunWorking).mock.calls.length, 1);

  vi.mocked(runClaudeSdkOneShot).mockResolvedValue({
    text: "",
    usage: { outputTokens: 3 },
  });
  await assert.rejects(
    () =>
      runOneShot(
        request({ model: { provider: "claude-sdk", modelId: "sonnet" } }),
      ),
    (err: unknown) =>
      err instanceof EmptyAnswerError &&
      err.message.startsWith(
        "claude-sdk/sonnet (claude-sonnet-5-6) finished its answer",
      ) &&
      err.usage.outputTokens === 3,
  );
});

test("an empty answer after an automatic retry names the replacement's model and carries both attempts' usage", async () => {
  // The replacement account falls back to another model: the error names it.
  vi.mocked(selectPiModelWithFallback)
    .mockResolvedValueOnce(piModel as never)
    .mockResolvedValueOnce({
      id: "replacement-model",
      provider: "openai-codex",
    } as never);
  vi.mocked(runPiOneShot)
    .mockResolvedValueOnce({
      text: "",
      usage: { inputTokens: 3 },
      stopReason: "error",
      errorMessage: "rate limited",
    })
    .mockResolvedValueOnce({ text: "", usage: { inputTokens: 5 } });
  await assert.rejects(
    runOneShot(request({ credentialProfileId: undefined })),
    (err) =>
      err instanceof EmptyAnswerError &&
      err.message.startsWith("openai-codex/replacement-model finished") &&
      err.usage.inputTokens === 8,
  );
});

test("completeAnswerText refuses partial text with its failure and usage", () => {
  assert.equal(completeAnswerText({ text: "whole", usage: {} }), "whole");
  assert.throws(
    () =>
      completeAnswerText({
        text: '{"status":"com',
        usage: { outputTokens: 5 },
        failure: "Our servers are currently overloaded",
      }),
    (err: unknown) =>
      err instanceof OneShotError &&
      !(err instanceof EmptyAnswerError) &&
      err.message === "Our servers are currently overloaded" &&
      err.usage.outputTokens === 5,
  );
});

test("a pi run cut off at its output limit fails with the text it wrote", async () => {
  vi.mocked(runPiOneShot).mockResolvedValue({
    text: "**Half a card",
    usage: { outputTokens: 4096 },
    stopReason: "length",
    errorMessage: "",
  });

  const result = await runOneShot(request());

  assert.equal(result.text, "**Half a card");
  assert.equal(
    result.failure,
    "The model reached its output limit before finishing.",
  );
});

test("documents need a Claude model", async () => {
  await assert.rejects(
    () =>
      runOneShot(
        request({
          documents: [{ mimeType: "application/pdf", dataBase64: "" }],
        }),
      ),
    /Claude model/,
  );
  assert.equal(vi.mocked(runPiOneShot).mock.calls.length, 0);
});

test("a recorded run is stored under the engine that ran it, failed or not", async () => {
  vi.mocked(runPiOneShot).mockResolvedValue({
    text: "",
    usage: { outputTokens: 4 },
    stopReason: "error",
    errorMessage: "boom",
  });
  await assert.rejects(
    () =>
      runOneShot(
        request({
          record: { purpose: "p", title: "T", parentSessionId: "parent" },
        }),
      ),
    OneShotError,
  );
  const piRecord = vi.mocked(sessionStore.createInternalUsageSession).mock
    .calls[0]?.[0];
  assert.equal(piRecord?.harness, "pi");
  assert.equal(piRecord?.provider, "pi");
  assert.equal(piRecord?.model, "fallback-model");
  assert.equal(piRecord?.parentSessionId, "parent");
  assert.deepEqual(piRecord?.usage, { outputTokens: 4 });

  vi.mocked(runClaudeSdkOneShot).mockResolvedValue({ text: "ok", usage: {} });
  await runOneShot(
    request({
      model: { provider: "claude-sdk", modelId: "haiku" },
      record: { purpose: "p", title: "T" },
    }),
  );
  const claudeRecord = vi.mocked(sessionStore.createInternalUsageSession).mock
    .calls[1]?.[0];
  assert.equal(claudeRecord?.harness, "claude-sdk");
  assert.equal(claudeRecord?.provider, "claude");
  assert.equal(claudeRecord?.model, "haiku");
  assert.equal("parentSessionId" in (claudeRecord ?? {}), false);
});

test("an unrecorded run stores nothing", async () => {
  vi.mocked(runPiOneShot).mockResolvedValue({ text: "x", usage: {} });
  await runOneShot(request());
  assert.equal(
    vi.mocked(sessionStore.createInternalUsageSession).mock.calls.length,
    0,
  );
});

test("one-shots report health for their actual account on success, partial failure and thrown login failure", async () => {
  vi.mocked(runPiOneShot).mockResolvedValue({ text: "ok", usage: {} });
  await runOneShot(request());
  assert.deepEqual(vi.mocked(reportAccountRunWorking).mock.calls, [
    ["profile-1", "openai-codex", undefined, "fallback-model"],
  ]);
  vi.mocked(runClaudeSdkOneShot).mockResolvedValue({
    text: "partial",
    usage: {},
    failure: "Invalid API key · Please run /login",
  });
  await runOneShot(
    request({
      credentialProfileId: "claude-account",
      model: { provider: "claude-sdk", modelId: "sonnet" },
    }),
  );
  assert.deepEqual(vi.mocked(reportAccountRunFailure).mock.calls[0], [
    "claude-account",
    { kind: "auth", loginDeath: true },
    "claude-sdk",
    undefined,
  ]);
  vi.mocked(runPiOneShot).mockRejectedValue(
    new Error("OpenAI Codex token refresh failed (401): details"),
  );
  await assert.rejects(() => runOneShot(request()), /token refresh failed/);
  assert.deepEqual(vi.mocked(reportAccountRunFailure).mock.calls[1], [
    "profile-1",
    { kind: "auth", loginDeath: true },
    "openai-codex",
    undefined,
  ]);
  assert.equal(vi.mocked(reportAccountRunWorking).mock.calls.length, 1);
});

test.each(["github-copilot", "openai-compatible"])(
  "reports the actual %s model rather than its bound Codex profile on either outcome",
  async (provider) => {
    vi.mocked(selectPiModelWithFallback).mockResolvedValue({
      ...piModel,
      provider,
    } as never);
    const observation = { startedAt: 1, order: 2, generation: 0 };
    vi.mocked(observeAccountHealth).mockReturnValue(observation);
    vi.mocked(runPiOneShot).mockResolvedValue({ text: "ok", usage: {} });
    await runOneShot(request());
    assert.deepEqual(vi.mocked(reportAccountRunWorking).mock.calls[0], [
      "profile-1",
      provider,
      observation,
      "fallback-model",
    ]);
    vi.mocked(runPiOneShot).mockRejectedValue(new Error("401 unauthorized"));
    await assert.rejects(() => runOneShot(request()), /401/);
    assert.deepEqual(vi.mocked(reportAccountRunFailure).mock.calls[0], [
      "profile-1",
      { kind: "auth", loginDeath: true },
      provider,
      observation,
    ]);
  },
);

test("a thrown engine error passes through unchanged and is not recorded", async () => {
  vi.mocked(runPiOneShot).mockRejectedValue(new Error("Timed out."));

  await assert.rejects(
    () => runOneShot(request({ record: { purpose: "p", title: "T" } })),
    (err: unknown) =>
      err instanceof Error &&
      !(err instanceof OneShotError) &&
      err.message === "Timed out.",
  );
  assert.equal(
    vi.mocked(sessionStore.createInternalUsageSession).mock.calls.length,
    0,
  );
});

test("documents reach the Claude engine and tools reach either engine", async () => {
  const documents = [{ mimeType: "application/pdf", dataBase64: "QQ==" }];
  const tools = [{ name: "kb_read" }] as unknown as NonNullable<
    OneShotRequest["tools"]
  >;
  vi.mocked(runClaudeSdkOneShot).mockResolvedValue({ text: "ok", usage: {} });
  await runOneShot(
    request({
      model: { provider: "claude-sdk", modelId: "sonnet" },
      documents,
      tools,
    }),
  );
  const claudeCall = vi.mocked(runClaudeSdkOneShot).mock.calls[0]?.[0];
  assert.equal(claudeCall?.documents, documents);
  assert.equal(claudeCall?.tools, tools);

  vi.mocked(runPiOneShot).mockResolvedValue({ text: "ok", usage: {} });
  await runOneShot(request({ tools }));
  assert.equal(vi.mocked(runPiOneShot).mock.calls[0]?.[0].tools, tools);
});

test.each([
  [
    "openai-codex",
    "quota exceeded",
    "sonnet",
    "quota",
    undefined,
    undefined,
    undefined,
  ],
  [
    "claude-sdk",
    "quota exceeded",
    "sonnet",
    "quota",
    undefined,
    undefined,
    undefined,
  ],
  [
    "claude-sdk",
    "The request could not be processed",
    "opus",
    "rate_limit",
    undefined,
    undefined,
    429,
  ],
  [
    "claude-sdk",
    "API Error: 429 Unauthorized",
    "opus",
    "rate_limit",
    undefined,
    undefined,
    undefined,
  ],
  [
    "claude-sdk",
    "Opus weekly limit reached ∙ resets Oct 20, 3pm",
    "opus",
    "quota",
    "opus",
    undefined,
    429,
  ],
  [
    "claude-sdk",
    "You've hit your Opus limit · resets 3pm",
    "opus",
    "quota",
    "opus",
    undefined,
    429,
  ],
  [
    "claude-sdk",
    "Opus weekly limit reached ∙ resets Oct 20, 3pm",
    "sonnet",
    "quota",
    undefined,
    undefined,
    429,
  ],
  [
    "claude-sdk",
    "You've hit your Opus limit · resets 3pm",
    "sonnet",
    "quota",
    undefined,
    undefined,
    429,
  ],
  [
    "claude-sdk",
    "You've hit your session limit · resets 3pm",
    "opus",
    "quota",
    undefined,
    undefined,
    429,
  ],
  [
    "claude-sdk",
    "You've hit your weekly limit · resets Oct 20, 3pm",
    "opus",
    "quota",
    undefined,
    undefined,
    429,
  ],
  [
    "claude-sdk",
    "Claude AI usage limit reached|1900000000",
    "opus",
    "quota",
    undefined,
    1900000000000,
    429,
  ],
] as const)(
  "an automatic %s retry benches exact limit evidence before the next pick: %s",
  async (provider, message, modelId, kind, limitModel, resetAtMs, status) => {
    const dir = mkdtempSync(join(tmpdir(), "one-shot-bench-"));
    directories.push(dir);
    const now = Date.UTC(2025, 0, 1);
    const profiles = ["automatic-1", "automatic-2"].map((id) => ({
      id,
      name: id,
      provider: provider === "claude-sdk" ? "claude" : "openai-codex",
      enabled: true,
      enterprise: false,
      health: { state: "unknown", since: null },
    })) as CredentialProfileSummary[];
    const store = new AccountHealthStore({
      now: () => now,
      persistPath: join(dir, "health.json"),
      push: async () => {},
      hasCredential: () => true,
      profiles: () =>
        store.summaries(() =>
          profiles.map((profile) => ({
            ...profile,
            health: store.read(profile.id, true),
          })),
        ),
    });
    store.alerts();
    vi.mocked(observeAccountHealth).mockImplementation(
      store.observe.bind(store),
    );
    vi.mocked(reportAccountRunFailure).mockImplementation(
      store.runFailure.bind(store),
    );
    vi.mocked(reportAccountRunWorking).mockImplementation(
      store.runWorking.bind(store),
    );
    vi.mocked(pickAccount).mockImplementation(async (input) => {
      assert.deepEqual(input.excludeProfileIds, ["automatic-1"]);
      const bench = store.bench("automatic-1", modelId);
      assert.ok(bench);
      assert.equal(bench.source, kind);
      assert.equal(bench.model, limitModel);
      assert.equal(
        bench.until,
        resetAtMs ?? now + (kind === "quota" ? 30 * 60_000 : 5 * 60_000),
      );
      assert.equal(!!store.bench("automatic-1", "claude-haiku-5"), !limitModel);
      return { profileId: "automatic-2" };
    });
    if (provider === "claude-sdk")
      vi.mocked(runClaudeSdkOneShot)
        .mockResolvedValueOnce({
          text: "partial",
          usage: {},
          failure: message,
          ...(status === undefined ? {} : { failureStatus: status }),
        })
        .mockResolvedValueOnce({ text: "complete", usage: {} });
    else
      vi.mocked(runPiOneShot)
        .mockResolvedValueOnce({
          text: "partial",
          usage: {},
          stopReason: "error",
          errorMessage: message,
        })
        .mockResolvedValueOnce({ text: "complete", usage: {} });
    try {
      await runOneShot(
        request({
          model: { provider, modelId },
          credentialProfileId: undefined,
        }),
      );
      assert.ok(store.bench("automatic-1", modelId));
      assert.equal(store.bench("automatic-2", modelId), undefined);
    } finally {
      store.dispose();
    }
  },
);

test.each(["quota", "rate_limit"] as const)(
  "an automatic %s failure retries once, records both attempts and sums usage",
  async (kind) => {
    vi.mocked(runPiOneShot)
      .mockResolvedValueOnce({
        text: "discarded partial",
        usage: {
          inputTokens: 3,
          outputTokens: 2,
          costUSD: 0.2,
          contextTokens: 9,
        },
        stopReason: "error",
        errorMessage: kind === "quota" ? "quota exceeded" : "rate limited",
      })
      .mockResolvedValueOnce({
        text: "complete",
        usage: {
          inputTokens: 5,
          outputTokens: 4,
          costUSD: 0.3,
          contextTokens: 11,
        },
      });
    const result = await runOneShot(
      request({
        credentialProfileId: undefined,
        record: { purpose: "p", title: "T" },
      }),
    );
    assert.deepEqual(result, {
      text: "complete",
      usage: {
        inputTokens: 8,
        outputTokens: 6,
        costUSD: 0.5,
        contextTokens: 11,
      },
    });
    assert.deepEqual(
      vi
        .mocked(runPiOneShot)
        .mock.calls.map(([input]) => input.credentialProfileId),
      ["automatic-1", "automatic-2"],
    );
    assert.deepEqual(vi.mocked(pickAccount).mock.calls[0]?.[0], {
      model: { provider: "openai-codex", modelId: "gpt-test" },
      thinkingLevel: "low",
      excludeProfileIds: ["automatic-1"],
      requiresEnterprise: false,
      allowDisabledDefault: true,
    });
    assert.deepEqual(
      vi
        .mocked(sessionStore.createInternalUsageSession)
        .mock.calls.map(([input]) => input.usage?.inputTokens),
      [3, 5],
    );
    assert.equal(
      vi.mocked(reportAccountRunFailure).mock.calls[0]?.[1]?.kind,
      kind,
    );
    assert.equal(
      vi.mocked(reportAccountRunWorking).mock.calls[0]?.[0],
      "automatic-2",
    );
  },
);

test.each(["returned", "thrown"] as const)(
  "automatic Claude %s 401 retries with raw status before wrapping",
  async (outcome) => {
    const engine = vi.mocked(runClaudeSdkOneShot);
    if (outcome === "returned")
      engine.mockResolvedValueOnce({
        text: "",
        usage: { inputTokens: 3 },
        failure: "Request failed without auth prose",
        failureStatus: 401,
      });
    else
      engine.mockRejectedValueOnce(
        Object.assign(new Error("Request failed without auth prose"), {
          status: 401,
        }),
      );
    engine.mockResolvedValueOnce({ text: "ok", usage: { inputTokens: 5 } });
    const result = await runOneShot(
      request({
        credentialProfileId: undefined,
        model: { provider: "claude-sdk", modelId: "sonnet" },
      }),
    );
    assert.equal(result.text, "ok");
    assert.equal(engine.mock.calls.length, 2);
    assert.deepEqual(vi.mocked(reportAccountRunFailure).mock.calls[0]?.[1], {
      kind: "auth",
      loginDeath: true,
    });
  },
);

test.each([
  ["the gateway's needs-login refusal", true],
  ["a 401 after the gateway's renewal", false],
] as const)(
  "1368 AC10: an automatic gateway-served Claude one-shot falls back on %s: %s",
  async (_case, fallsBack) => {
    vi.mocked(credentialProfileById).mockReturnValue({
      enterprise: true,
      provider: "claude",
    } as never);
    // Only `gatewayServesProfile` reads the link here.
    const uninstall = installGatewayLink({
      reportsCredentialStatus: true,
    } as unknown as GatewayLink);
    try {
      const engine = vi.mocked(runClaudeSdkOneShot);
      engine.mockResolvedValueOnce({
        text: "",
        usage: { inputTokens: 3 },
        failure: fallsBack
          ? `API Error: 401 ${refusalText({ case: "needs-login", name: "Work" })}`
          : "Request failed without auth prose",
        failureStatus: 401,
      });
      engine.mockResolvedValueOnce({ text: "ok", usage: { inputTokens: 5 } });
      const run = runOneShot(
        request({
          credentialProfileId: undefined,
          model: { provider: "claude-sdk", modelId: "sonnet" },
        }),
      );
      if (fallsBack) assert.equal((await run).text, "ok");
      else await assert.rejects(run, OneShotError);
      assert.equal(engine.mock.calls.length, fallsBack ? 2 : 1);
      assert.equal(vi.mocked(pickAccount).mock.calls.length, fallsBack ? 1 : 0);
    } finally {
      uninstall();
    }
  },
);

test.each([
  "Unauthorized",
  "permission denied",
  "overloaded",
  "timed out",
  "content policy",
])(
  "automatic Codex failure %s does not cross-account retry",
  async (message) => {
    vi.mocked(runPiOneShot).mockResolvedValue({
      text: "",
      usage: {},
      stopReason: "error",
      errorMessage: message,
    });
    await assert.rejects(
      runOneShot(request({ credentialProfileId: undefined })),
      OneShotError,
    );
    assert.equal(vi.mocked(pickAccount).mock.calls.length, 0);
    assert.equal(vi.mocked(runPiOneShot).mock.calls.length, 1);
  },
);

test.each(["returned", "thrown"] as const)(
  "an explicit account's %s login death alerts that account and never retries",
  async (outcome) => {
    const engine = vi.mocked(runClaudeSdkOneShot);
    if (outcome === "returned")
      engine.mockResolvedValue({
        text: "",
        usage: { inputTokens: 2 },
        failure: "Request failed",
        failureStatus: 401,
      });
    else
      engine.mockRejectedValue(
        Object.assign(new Error("Request failed"), { status: 401 }),
      );
    await assert.rejects(
      runOneShot(
        request({
          credentialProfileId: "needs-login-pin",
          model: { provider: "claude-sdk", modelId: "sonnet" },
        }),
      ),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /Request failed/);
        if (outcome === "returned") {
          assert.ok(err instanceof OneShotError);
          assert.equal(err.providerError?.rawMessage, "Request failed");
          assert.equal(err.providerError?.statusCode, 401);
          assert.equal(err.providerError?.kind, "auth");
        }
        return true;
      },
    );
    assert.equal(
      engine.mock.calls[0]?.[0].credentialProfileId,
      "needs-login-pin",
    );
    assert.equal(engine.mock.calls.length, 1);
    assert.equal(vi.mocked(pickAccount).mock.calls.length, 0);
    assert.deepEqual(
      vi.mocked(reportAccountRunFailure).mock.calls[0]?.slice(0, 3),
      ["needs-login-pin", { kind: "auth", loginDeath: true }, "claude-sdk"],
    );
  },
);

test.each(["profile-1", "unusable-pin"])(
  "explicit %s never cross-account retries, including degraded pins",
  async (pin) => {
    vi.mocked(resolveSlotAccount).mockResolvedValue({
      profileId: "fallback-account",
      degraded: "disabled",
      pinnedProfileId: pin,
    });
    vi.mocked(runPiOneShot).mockResolvedValue({
      text: "",
      usage: { inputTokens: 3 },
      stopReason: "error",
      errorMessage: "quota exceeded",
    });
    await assert.rejects(
      runOneShot(request({ credentialProfileId: pin })),
      OneShotError,
    );
    assert.equal(vi.mocked(pickAccount).mock.calls.length, 0);
    assert.equal(
      vi.mocked(runPiOneShot).mock.calls[0]?.[0].credentialProfileId,
      "fallback-account",
    );
  },
);

test.each([null, "automatic-1"])(
  "no distinct replacement %s preserves partial output and original usage",
  async (replacement) => {
    vi.mocked(pickAccount).mockResolvedValue({ profileId: replacement });
    vi.mocked(runPiOneShot).mockResolvedValue({
      text: "partial",
      usage: { outputTokens: 4 },
      stopReason: "error",
      errorMessage: "quota exceeded",
    });
    assert.deepEqual(
      await runOneShot(request({ credentialProfileId: undefined })),
      {
        text: "partial",
        usage: { outputTokens: 4 },
        failure: "quota exceeded",
      },
    );
    assert.equal(vi.mocked(runPiOneShot).mock.calls.length, 1);
  },
);

test("no replacement preserves the original thrown error even if selection fails", async () => {
  const original = Object.assign(new Error("Request failed"), { status: 401 });
  vi.mocked(runClaudeSdkOneShot).mockRejectedValue(original);
  vi.mocked(pickAccount).mockRejectedValue(new Error("Registry failed"));
  await assert.rejects(
    runOneShot(
      request({
        credentialProfileId: undefined,
        model: { provider: "claude-sdk", modelId: "sonnet" },
      }),
    ),
    (error) => error === original,
  );
});

test("a second limit failure stops with summed consumption, never a third attempt", async () => {
  vi.mocked(runPiOneShot)
    .mockResolvedValueOnce({
      text: "",
      usage: { inputTokens: 3 },
      stopReason: "error",
      errorMessage: "quota exceeded",
    })
    .mockResolvedValueOnce({
      text: "",
      usage: { inputTokens: 5 },
      stopReason: "error",
      errorMessage: "rate limited",
    });
  await assert.rejects(
    runOneShot(request({ credentialProfileId: undefined })),
    (error) =>
      error instanceof OneShotError &&
      error.message ===
        "openai-codex/fallback-model stopped without an answer: rate limited" &&
      error.providerError?.kind === "rate_limit" &&
      error.usage.inputTokens === 8,
  );
  assert.equal(vi.mocked(runPiOneShot).mock.calls.length, 2);
  assert.equal(vi.mocked(pickAccount).mock.calls.length, 1);
});

test("a replacement engine exception preserves already measured consumption", async () => {
  vi.mocked(runPiOneShot)
    .mockResolvedValueOnce({
      text: "partial",
      usage: { costUSD: 0.5 },
      stopReason: "error",
      errorMessage: "quota exceeded",
    })
    .mockRejectedValueOnce(new Error("Timed out."));
  await assert.rejects(
    runOneShot(request({ credentialProfileId: undefined })),
    (error) =>
      error instanceof OneShotError &&
      error.message === "Timed out." &&
      error.usage.costUSD === 0.5,
  );
});

test.each(["source", "parent"] as const)(
  "enterprise %s provenance survives caller false and deletion before retry",
  async (provenance) => {
    let sourceExists = true;
    vi.mocked(sessionStore.getIncludingDeleted).mockImplementation(() =>
      sourceExists ? ({ requiresEnterprise: true } as never) : undefined,
    );
    vi.mocked(resolveSlotAccount).mockImplementation(async (slot) => {
      assert.equal(slot.requiresEnterprise, true);
      sourceExists = false;
      return { profileId: "enterprise-1" };
    });
    vi.mocked(pickAccount).mockResolvedValue({ profileId: "enterprise-2" });
    vi.mocked(runPiOneShot)
      .mockResolvedValueOnce({
        text: "",
        usage: { inputTokens: 1 },
        stopReason: "error",
        errorMessage: "quota exceeded",
      })
      .mockResolvedValueOnce({ text: "ok", usage: { inputTokens: 2 } });
    const result = await runOneShot(
      request({
        credentialProfileId: undefined,
        requiresEnterprise: false,
        ...(provenance === "source"
          ? { sourceSessionIds: ["work-source"] }
          : {}),
        record: {
          purpose: "p",
          title: "T",
          ...(provenance === "parent"
            ? { parentSessionId: "work-source" }
            : {}),
        },
      }),
    );
    assert.equal(result.text, "ok");
    assert.equal(
      vi.mocked(pickAccount).mock.calls[0]?.[0].requiresEnterprise,
      true,
    );
    assert.equal(
      vi.mocked(pickAccount).mock.calls[0]?.[0].allowDisabledDefault,
      false,
    );
    assert.deepEqual(
      vi
        .mocked(sessionStore.createInternalUsageSession)
        .mock.calls.map(([input]) => input.requiresEnterprise),
      [true, true],
    );
  },
);

test("a degraded enterprise retry preserves the original failure and consumption", async () => {
  vi.mocked(pickAccount).mockResolvedValue({
    profileId: "enterprise-unhealthy",
    degraded: "no-eligible-account",
  });
  vi.mocked(runPiOneShot).mockResolvedValue({
    text: "partial",
    usage: { inputTokens: 3 },
    stopReason: "error",
    errorMessage: "quota exceeded",
  });
  assert.deepEqual(
    await runOneShot(
      request({ credentialProfileId: undefined, requiresEnterprise: true }),
    ),
    { text: "partial", usage: { inputTokens: 3 }, failure: "quota exceeded" },
  );
  assert.equal(vi.mocked(runPiOneShot).mock.calls.length, 1);
});

test.each(["claude-sdk", "pi"] as const)(
  "enterprise account demotion after pick prevents %s dispatch",
  async (engine) => {
    vi.mocked(resolveSlotAccount).mockImplementation(async () => {
      vi.mocked(credentialProfileById).mockReturnValue({
        enterprise: false,
      } as never);
      return { profileId: "enterprise" };
    });
    await assert.rejects(
      runOneShot(
        request({
          requiresEnterprise: true,
          model: {
            provider: engine === "claude-sdk" ? "claude" : "openai-codex",
            modelId: "test",
          },
        }),
      ),
      EnterpriseAccountRequiredError,
    );
    assert.equal(vi.mocked(runPiOneShot).mock.calls.length, 0);
    assert.equal(vi.mocked(runClaudeSdkOneShot).mock.calls.length, 0);
    assert.equal(vi.mocked(reportAccountRunFailure).mock.calls.length, 0);
  },
);

test("enterprise account demotion during model lookup prevents dispatch", async () => {
  vi.mocked(selectPiModelWithFallback).mockImplementation(async () => {
    vi.mocked(credentialProfileById).mockReturnValue({
      enterprise: false,
    } as never);
    return piModel as never;
  });
  await assert.rejects(
    runOneShot(request({ requiresEnterprise: true })),
    EnterpriseAccountRequiredError,
  );
  assert.equal(vi.mocked(runPiOneShot).mock.calls.length, 0);
});

test.each(["pick", "model"] as const)(
  "an enterprise replacement demoted during %s preserves the original measured failure",
  async (seam) => {
    let demoted = false;
    vi.mocked(credentialProfileById).mockImplementation(
      (id) => ({ enterprise: id !== "automatic-2" || !demoted }) as never,
    );
    vi.mocked(pickAccount).mockImplementation(async () => {
      if (seam === "pick") demoted = true;
      return { profileId: "automatic-2" };
    });
    vi.mocked(selectPiModelWithFallback).mockImplementation(
      async (_model, id) => {
        if (id === "automatic-2" && seam === "model") demoted = true;
        return piModel as never;
      },
    );
    vi.mocked(runPiOneShot).mockResolvedValue({
      text: "original partial",
      stopReason: "error",
      errorMessage: "429 rate limit exceeded",
      usage: { inputTokens: 7, costUSD: 0.2 },
    });
    const result = await runOneShot(
      request({
        credentialProfileId: undefined,
        requiresEnterprise: true,
        record: { purpose: "naming", title: "Test" },
      }),
    );
    assert.deepEqual(result, {
      text: "original partial",
      failure: "429 rate limit exceeded",
      usage: { inputTokens: 7, costUSD: 0.2 },
    });
    assert.equal(vi.mocked(runPiOneShot).mock.calls.length, 1);
    assert.equal(
      vi.mocked(sessionStore.createInternalUsageSession).mock.calls.length,
      1,
    );
    assert.equal(vi.mocked(reportAccountRunFailure).mock.calls.length, 1);
  },
);

test("an enterprise replacement removed after pick preserves the original exception", async () => {
  const original = new Error("429 rate limit exceeded");
  vi.mocked(runPiOneShot).mockRejectedValue(original);
  vi.mocked(pickAccount).mockImplementation(async () => {
    vi.mocked(credentialProfileById).mockReturnValue(undefined);
    return { profileId: "automatic-2" };
  });
  await assert.rejects(
    runOneShot(
      request({ credentialProfileId: undefined, requiresEnterprise: true }),
    ),
    (err) => err === original,
  );
  assert.equal(vi.mocked(runPiOneShot).mock.calls.length, 1);
});

test("unknown source provenance fails closed to enterprise scope", async () => {
  vi.mocked(sessionStore.getIncludingDeleted).mockReturnValue(undefined);
  vi.mocked(runPiOneShot).mockResolvedValue({ text: "ok", usage: {} });
  await runOneShot(
    request({
      sourceSessionIds: ["deleted-source"],
      requiresEnterprise: false,
    }),
  );
  assert.equal(
    vi.mocked(resolveSlotAccount).mock.calls[0]?.[0].requiresEnterprise,
    true,
  );
});

test("the missing-model message defaults when the caller gives none", async () => {
  vi.mocked(selectPiModelWithFallback).mockResolvedValue(undefined);
  const { noModelMessage: _omitted, ...withoutMessage } = request();

  await assert.rejects(
    () => runOneShot(withoutMessage),
    (err: unknown) =>
      err instanceof NoHelperModelError &&
      err.message === "No model is available for this helper run.",
  );
});

test.each(["failed", "not ready"] as const)(
  "AC7: a %s gateway link fails either engine's one-shot with U7's text, never on the account's own credential",
  async (state) => {
    const actual =
      await vi.importActual<typeof import("../gatewayLink.ts")>(
        "../gatewayLink.ts",
      );
    vi.mocked(serverGatewayAccess).mockImplementation(
      actual.serverGatewayAccess,
    );
    if (state === "not ready")
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const lines: string[] = [];
    let endStart = (): void => {};
    const dir = mkdtempSync(join(tmpdir(), "one-shot-link-"));
    directories.push(dir);
    const link = actual.startGatewayLink({
      stateDir: join(dir, "state"),
      port: 0,
      log: (line) => lines.push(line),
      start: () =>
        state === "failed"
          ? Promise.reject(new Error("the fixture's gateway did not start"))
          : new Promise((_resolve, reject) => {
              endStart = () => reject(new Error("the test ends the start"));
            }),
    });
    try {
      for (const provider of ["claude-sdk", "openai-codex"]) {
        vi.mocked(reportAccountRunFailure).mockClear();
        const run = runOneShot(
          request({
            credentialProfileId: undefined,
            model: { provider, modelId: "model-1" },
          }),
        );
        let outcome: { err: unknown } | undefined;
        void run.then(
          () => (outcome = { err: undefined }),
          (err: unknown) => (outcome = { err }),
        );
        // The link loads on the run's first need: wait for its 10 s timer.
        while (!outcome) {
          await new Promise<void>((resolve) => setImmediate(resolve));
          if (state === "not ready") await vi.advanceTimersByTimeAsync(1_000);
        }
        const { err } = outcome;
        assert.ok(err instanceof Error, provider);
        assert.equal(err.message, GATEWAY_UNAVAILABLE_TEXT);
        assert.equal(isLoginDeath(err.message, { provider }), false);
        const failure = vi.mocked(reportAccountRunFailure).mock.calls[0]?.[1];
        assert.equal(failure?.loginDeath, undefined, provider);
        assert.ok(
          failure?.kind !== "quota" && failure?.kind !== "rate_limit",
          provider,
        );
      }
      assert.equal(vi.mocked(pickAccount).mock.calls.length, 0);
      assert.equal(vi.mocked(runClaudeSdkOneShot).mock.calls.length, 0);
      assert.equal(vi.mocked(runPiOneShot).mock.calls.length, 0);
    } finally {
      vi.useRealTimers();
      endStart();
      await link.close();
    }
  },
);

test("AC13: with the switch off the engines get exactly today's inputs", async () => {
  vi.mocked(runClaudeSdkOneShot).mockResolvedValue({ text: "ok", usage: {} });
  vi.mocked(runPiOneShot).mockResolvedValue({ text: "ok", usage: {} });
  await runOneShot(
    request({ model: { provider: "claude-sdk", modelId: "sonnet" } }),
  );
  await runOneShot(request());
  assert.deepEqual(vi.mocked(runClaudeSdkOneShot).mock.calls[0]?.[0], {
    modelId: "sonnet",
    sdkModelId: "claude-sonnet-5-6",
    thinkingLevel: "low",
    credentialProfileId: "profile-1",
    systemPrompt: "system",
    prompt: "prompt",
    timeoutMs: 1_000,
    timeoutMessage: "Timed out.",
  });
  assert.deepEqual(vi.mocked(runPiOneShot).mock.calls[0]?.[0], {
    model: piModel,
    credentialProfileId: "profile-1",
    thinkingLevel: "low",
    systemPrompt: "system",
    prompt: "prompt",
    timeoutMs: 1_000,
    timeoutMessage: "Timed out.",
  });
});

test.each(["claude-sdk", "openai-codex"])(
  "AC13: under the switch each %s attempt spends its own account's server lease, the retry too",
  async (provider) => {
    vi.mocked(serverGatewayAccess).mockImplementation(async (profileId) => ({
      baseUrl: "http://127.0.0.1:9",
      leaseToken: `lease-of-${profileId}`,
    }));
    const quota = { text: "", usage: {}, failure: "quota exceeded" };
    vi.mocked(runClaudeSdkOneShot)
      .mockResolvedValueOnce(quota)
      .mockResolvedValueOnce({ text: "ok", usage: {} });
    vi.mocked(runPiOneShot)
      .mockResolvedValueOnce({
        text: "",
        usage: {},
        stopReason: "error",
        errorMessage: "quota exceeded",
      })
      .mockResolvedValueOnce({ text: "ok", usage: {} });
    const result = await runOneShot(
      request({
        credentialProfileId: undefined,
        model: { provider, modelId: "model-1" },
      }),
    );
    assert.equal(result.text, "ok");
    const calls = (
      provider === "claude-sdk"
        ? vi.mocked(runClaudeSdkOneShot).mock.calls
        : vi.mocked(runPiOneShot).mock.calls
    ).map(([input]) => [input.credentialProfileId, input.gateway]);
    assert.deepEqual(calls, [
      [
        "automatic-1",
        { baseUrl: "http://127.0.0.1:9", leaseToken: "lease-of-automatic-1" },
      ],
      [
        "automatic-2",
        { baseUrl: "http://127.0.0.1:9", leaseToken: "lease-of-automatic-2" },
      ],
    ]);
    assert.deepEqual(vi.mocked(serverGatewayAccess).mock.calls, [
      ["automatic-1"],
      ["automatic-2"],
    ]);
  },
);

test.each([
  ["No model for this helper.", "No model for this helper."],
  [undefined, "No model is available for this helper run."],
])(
  "AC13: a model the gateway does not serve is the helper's no-model refusal (%s)",
  async (noModelMessage, expected) => {
    vi.mocked(serverGatewayAccess).mockResolvedValue({
      baseUrl: "http://127.0.0.1:9",
      leaseToken: "lease",
    });
    vi.mocked(runPiOneShot).mockRejectedValue(
      new PiGatewayModelUnavailableError(),
    );
    const { noModelMessage: _omitted, ...rest } = request();
    await assert.rejects(
      () =>
        runOneShot(
          noModelMessage === undefined ? rest : { ...rest, noModelMessage },
        ),
      (err: unknown) =>
        err instanceof NoHelperModelError && err.message === expected,
    );
  },
);

// Task-1483: a one-shot the provider refused the model on marks its account
// through account health, and an Automatic one retries once elsewhere.
describe("model refused on the account", () => {
  const rows = (
    entries: ReadonlyArray<
      readonly [string, CredentialProfileSummary["provider"]]
    >,
  ): CredentialProfileSummary[] =>
    entries.map(([id, provider]) => ({
      id,
      name: id,
      provider,
      enabled: true,
      enterprise: false,
      status: "ready",
      health: { state: "unknown", since: null },
      createdAt: 1,
      updatedAt: 1,
    }));

  /** Real account health over these accounts, behind the module's mocks. */
  function realHealth(accounts: CredentialProfileSummary[]): void {
    const dir = mkdtempSync(join(tmpdir(), "one-shot-model-refusal-"));
    directories.push(dir);
    const health: AccountHealthStore = new AccountHealthStore({
      profiles: () => health.summaries(() => accounts),
      hasCredential: () => true,
      now: Date.now,
      persistPath: join(dir, "health.json"),
      push: async () => {},
    });
    health.summaries(() => accounts);
    vi.mocked(observeAccountHealth).mockImplementation(
      health.observe.bind(health),
    );
    vi.mocked(reportAccountRunWorking).mockImplementation(
      health.runWorking.bind(health),
    );
    vi.mocked(reportAccountRunFailure).mockImplementation(
      health.runFailure.bind(health),
    );
    vi.mocked(credentialProfileById).mockImplementation(
      (id) => accounts.find((row) => row.id === id) as never,
    );
  }

  const claudeRefusal = () =>
    Object.assign(new Error(claudeRefusalText("claude-fable-5-2")), {
      status: 404,
      modelUnavailable: true as const,
    });

  afterEach(() => {
    resetClaudeAccountModelsForTests();
    resetModelUnavailabilityForTests();
  });

  test("an Automatic Claude one-shot marks the refused account and its one retry runs on another", async () => {
    realHealth(
      rows([
        ["automatic-1", "claude"],
        ["automatic-2", "claude"],
      ]),
    );
    resetClaudeAccountModelsForTests({ read: async () => [...COMPANY] });
    const engine = vi.mocked(runClaudeSdkOneShot);
    engine.mockRejectedValueOnce(claudeRefusal());
    engine.mockResolvedValueOnce({ text: "second", usage: {} });
    const result = await runOneShot(
      request({
        credentialProfileId: undefined,
        model: { provider: "claude-sdk", modelId: "fable" },
      }),
    );
    assert.equal(result.text, "second");
    assert.deepEqual(
      engine.mock.calls.map(([input]) => [
        input.credentialProfileId,
        input.sdkModelId,
      ]),
      [
        ["automatic-1", "claude-fable-5-2"],
        ["automatic-2", "claude-fable-5-2"],
      ],
    );
    assert.deepEqual(
      vi.mocked(pickAccount).mock.calls[0]?.[0].excludeProfileIds,
      ["automatic-1"],
    );
    assert.deepEqual(vi.mocked(reportAccountRunFailure).mock.calls[0]?.[1], {
      kind: "model_unavailable",
      unavailableModelId: "claude-fable-5-2",
    });
    assert.equal(
      modelMarkedUnavailable("automatic-1", "claude-sdk", "claude-fable-5-2"),
      true,
    );
    assert.equal(
      modelMarkedUnavailable("automatic-2", "claude-sdk", "claude-fable-5-2"),
      false,
    );
  });

  test.each(["thrown", "returned"] as const)(
    "a pinned Claude one-shot %s refusal runs once, fails with the provider's error and marks",
    async (outcome) => {
      realHealth(rows([["profile-1", "claude"]]));
      resetClaudeAccountModelsForTests({ read: async () => [...COMPANY] });
      const engine = vi.mocked(runClaudeSdkOneShot);
      const error = claudeRefusal();
      if (outcome === "thrown") engine.mockRejectedValueOnce(error);
      else
        engine.mockResolvedValueOnce({
          text: "",
          usage: {},
          failure: error.message,
          failureStatus: 404,
          failureModelUnavailable: true,
        });
      await assert.rejects(
        runOneShot(
          request({ model: { provider: "claude-sdk", modelId: "fable" } }),
        ),
        (err: Error) => {
          if (outcome === "thrown") assert.equal(err, error);
          else
            assert.equal(
              err.message,
              `claude-sdk/fable (claude-fable-5-2) stopped without an answer: ${error.message}`,
            );
          return true;
        },
      );
      assert.equal(engine.mock.calls.length, 1);
      assert.equal(vi.mocked(pickAccount).mock.calls.length, 0);
      assert.equal(
        modelMarkedUnavailable("profile-1", "claude-sdk", "claude-fable-5-2"),
        true,
      );
    },
  );

  test("a pi one-shot the Codex refusal failed marks its concrete id", async () => {
    realHealth(rows([["profile-1", "openai-codex"]]));
    vi.mocked(selectPiModelWithFallback).mockResolvedValue({
      id: "gpt-4o",
      provider: "openai-codex",
    } as never);
    vi.mocked(runPiOneShot).mockResolvedValue({
      text: "",
      usage: {},
      stopReason: "error",
      errorMessage: codexRefusalText("gpt-4o"),
    });
    await assert.rejects(
      runOneShot(
        request({ model: { provider: "openai-codex", modelId: "gpt-4o" } }),
      ),
    );
    assert.deepEqual(vi.mocked(reportAccountRunFailure).mock.calls[0]?.[1], {
      kind: "model_unavailable",
      unavailableModelId: "gpt-4o",
    });
    assert.equal(
      modelMarkedUnavailable("profile-1", "openai-codex", "gpt-4o"),
      true,
    );
  });
});
