import assert from "node:assert/strict";
import { describe, test } from "vitest";
import {
  GATEWAY_REFUSAL_MARKER,
  refusalResponse,
  refusalText,
  type Refusal,
} from "./gateway/refusals.ts";
import { COMPAT_REDACTED, compatErrorNotice } from "./gateway/forward.ts";
import {
  analyzeProviderError,
  gatewayRefusalText,
  isLoginDeath,
  loginEnded,
  providerErrorDisplayText,
  runFailureFacts,
  shouldSuppressProviderRetry,
} from "./providerErrors.ts";
import {
  CLAUDE_REFUSAL_TEXTS,
  CLAUDE_REFUSAL_THROWN,
  CODEX_REFUSAL_MESSAGES,
  claudeRefusalText,
  codexRefusalText,
} from "./test/modelRefusalCaptures.ts";

test.each([
  "invalid_encrypted_content",
  "The encrypted content gAAAA could not be verified.",
  "Unable to decrypt the encrypted reasoning.",
  "The reasoning signature is invalid.",
])("explicit opaque-reasoning rejection is Codex-only: %s", (text) => {
  for (const provider of ["openai-codex", "openai", "claude-sdk"]) {
    const facts = runFailureFacts(
      analyzeProviderError(text, { provider, model: "gpt-5.5" }),
    );
    assert.equal(
      facts.encryptedReasoningRejected,
      provider === "openai-codex" ? true : undefined,
    );
  }
  assert.equal(
    runFailureFacts(
      analyzeProviderError("The encrypted reasoning is accepted", {
        provider: "openai-codex",
      }),
    ).encryptedReasoningRejected,
    undefined,
  );
});

const CODEX = { provider: "openai-codex", model: "gpt-6.1-sol" };

for (const text of [
  "OAuth token has been revoked",
  "access token expired",
  "refresh credential rejected",
  "credential was revoked",
]) {
  test(`Claude 403 requires explicit rejection: ${text}`, () => {
    const claude = analyzeProviderError(text, {
      provider: "anthropic",
      statusCode: 403,
    });
    assert.equal(runFailureFacts(claude).loginDeath, true);
    const codex = analyzeProviderError(text, { ...CODEX, statusCode: 403 });
    assert.equal(runFailureFacts(codex).loginDeath, undefined);
    const server = analyzeProviderError(text, {
      provider: "anthropic",
      statusCode: 503,
    });
    assert.equal(server.kind, "server");
    assert.equal(runFailureFacts(server).loginDeath, undefined);
  });
}

for (const text of [
  "Unauthorized",
  "authentication_error",
  "permission denied",
  "permission_error",
]) {
  test(`generic Claude 403 does not kill login: ${text}`, () => {
    assert.equal(
      runFailureFacts(
        analyzeProviderError(text, { provider: "anthropic", statusCode: 403 }),
      ).loginDeath,
      undefined,
    );
  });
}

test("structured Claude status overrides a conflicting text wrapper", () => {
  const info = analyzeProviderError("API Error: 401 Unauthorized", {
    provider: "anthropic",
    statusCode: 503,
  });
  assert.equal(info.statusCode, 503);
  assert.equal(info.kind, "server");
  assert.equal(runFailureFacts(info).loginDeath, undefined);
});

test.each([
  "Unauthorized",
  "authentication_error",
  "OAuth token has expired",
  "refresh credential rejected",
  "Invalid API key · Please run /login",
  "invalid_grant",
  "401 Unauthorized",
])("Codex prose without a known HTTP status never kills login: %s", (raw) => {
  const info = analyzeProviderError(raw, CODEX);
  assert.equal(info.kind, "auth");
  assert.equal(runFailureFacts(info).loginDeath, undefined);
});

test.each([401, 403, 503])(
  "a preserved Codex status %i overrides its wording",
  (statusCode) => {
    const info = analyzeProviderError("Unauthorized", { ...CODEX, statusCode });
    assert.equal(runFailureFacts(info).loginDeath === true, statusCode === 401);
  },
);

test.each([
  "The request could not be processed",
  "Unauthorized",
  "OAuth token has expired",
  "content_policy",
  "provider server error",
])("Claude HTTP 429 remains a rate limit despite prose: %s", (text) => {
  for (const info of [
    analyzeProviderError(text, { provider: "claude-sdk", statusCode: 429 }),
    analyzeProviderError(`API Error: 429 ${text}`, { provider: "claude-sdk" }),
  ]) {
    assert.deepEqual(runFailureFacts(info), { kind: "rate_limit" });
  }
});

test.each([
  "Opus weekly limit reached ∙ resets Oct 20, 3pm",
  "You've hit your Opus limit · resets 3pm",
])("Claude CLI named quota uses only a matching model: %s", (raw) => {
  for (const model of ["claude-opus-5-5", "claude-sonnet-5-5", undefined]) {
    const facts = runFailureFacts(
      analyzeProviderError(raw, {
        provider: "claude-sdk",
        ...(model === undefined ? {} : { model }),
      }),
    );
    assert.equal(facts.kind, "quota");
    assert.equal(
      facts.limitModel,
      model === "claude-opus-5-5" ? "opus" : undefined,
    );
    assert.equal(
      facts.resetAtMs,
      undefined,
      "human reset text is never parsed",
    );
  }
});

test("Claude's legacy pipe reset is epoch seconds, not a fallback or human date", () => {
  assert.deepEqual(
    runFailureFacts(
      analyzeProviderError("Claude AI usage limit reached|1900000000", {
        provider: "claude-sdk",
        model: "claude-opus-5-5",
      }),
    ),
    { kind: "quota", resetAtMs: 1900000000000 },
  );
});

describe("content policy refusals", () => {
  test("a Codex cybersecurity flag is a non-retryable refusal, not unknown", () => {
    const info = analyzeProviderError(
      "Codex error: This content was flagged for possible cybersecurity risk. If this seems wrong, try rephrasing your request. If you’re doing authorized security work that requires more cyber permissive safeguards, apply for Daybreak access via https://platform.openai.com/settings/organization/status-and-access before retrying.",
      CODEX,
    );
    assert.equal(info.kind, "content_policy");
    assert.equal(info.refusalCategory, "cyber");
    assert.equal(runFailureFacts(info).cyberRefusal, true);
    assert.equal(shouldSuppressProviderRetry(info), true);
    assert.match(
      providerErrorDisplayText(info),
      /^Provider flagged possible cybersecurity risk \(openai-codex\/gpt-6\.1-sol\): The provider flagged this conversation for possible cybersecurity risk, so sending it again on the same account will likely be refused again\./,
    );
    // The classifier cannot know the account it ran on, so its advice holds
    // for an enterprise account too and points at no action already spent.
    assert.match(
      info.detail ?? "",
      /already on an enterprise account, narrow the request/,
    );
    assert.doesNotMatch(
      providerErrorDisplayText(info),
      /an enterprise account can run|Require enterprise account/,
    );
    assert.match(
      providerErrorDisplayText(info),
      /Provider message: Codex error: This content was flagged/,
      "the provider's own reason travels with the display text",
    );
  });

  test("usage-policy and content-filter refusals classify the same way", () => {
    for (const raw of [
      "Invalid prompt: your prompt was flagged as potentially violating our usage policy.",
      '400 {"error":{"code":"invalid_prompt","message":"Invalid prompt"}}',
      "The response was filtered due to the prompt triggering the content_filter policy.",
    ]) {
      const info = analyzeProviderError(raw);
      assert.equal(info.kind, "content_policy", raw);
      assert.equal(info.refusalCategory, undefined, raw);
      assert.equal(runFailureFacts(info).cyberRefusal, undefined, raw);
      assert.match(
        providerErrorDisplayText(info),
        /^Provider refused the content/,
        raw,
      );
    }
  });

  test("a Codex cyber_policy code is the same cybersecurity refusal", () => {
    const info = analyzeProviderError(
      '400 {"error":{"code":"cyber_policy","message":"Request blocked"}}',
      CODEX,
    );
    assert.equal(info.kind, "content_policy");
    assert.equal(runFailureFacts(info).cyberRefusal, true);
  });

  test("a structured refusal is a content refusal whatever its prose says", () => {
    const plain = analyzeProviderError("I can't help with that.", {
      provider: "anthropic",
      structuredRefusal: true,
    });
    assert.equal(plain.kind, "content_policy");
    assert.equal(plain.refusalCategory, undefined);
    assert.equal(runFailureFacts(plain).cyberRefusal, undefined);
    const cyber = analyzeProviderError("I can't help with that.", {
      provider: "anthropic",
      structuredRefusal: true,
      refusalCategory: "Cyber",
    });
    assert.equal(cyber.kind, "content_policy");
    assert.equal(cyber.refusalCategory, "cyber");
    assert.equal(runFailureFacts(cyber).cyberRefusal, true);
    const bio = analyzeProviderError("I can't help with that.", {
      provider: "anthropic",
      structuredRefusal: true,
      refusalCategory: "bio",
    });
    assert.equal(bio.refusalCategory, "bio");
    assert.equal(runFailureFacts(bio).cyberRefusal, undefined);
  });

  test("a category-less structured refusal never reads a category from the model's prose", () => {
    for (const refusalCategory of [undefined, "", "  "]) {
      const info = analyzeProviderError(
        "I cannot help explain the cyber_policy filter or anything flagged for possible cybersecurity risk.",
        {
          provider: "anthropic",
          structuredRefusal: true,
          ...(refusalCategory !== undefined ? { refusalCategory } : {}),
        },
      );
      assert.equal(info.kind, "content_policy");
      assert.equal(info.refusalCategory, undefined);
      assert.equal(runFailureFacts(info).cyberRefusal, undefined);
      assert.match(
        providerErrorDisplayText(info),
        /^Provider refused the content/,
      );
    }
  });

  test("the cyber flag is never read from other failures' prose", () => {
    const info = analyzeProviderError(
      "Rate limit reached while checking cyber_policy",
      { ...CODEX, statusCode: 429 },
    );
    assert.equal(info.kind, "rate_limit");
    assert.equal(info.refusalCategory, undefined);
    assert.equal(runFailureFacts(info).cyberRefusal, undefined);
  });
});

describe("unclassified errors", () => {
  test("show the provider's own message instead of a generic summary", () => {
    const info = analyzeProviderError("Codex error: something new", CODEX);
    assert.equal(info.kind, "unknown");
    assert.equal(
      providerErrorDisplayText(info),
      "Provider error (openai-codex/gpt-6.1-sol): Codex error: something new",
    );
  });

  test("truncate a long provider message", () => {
    const text = providerErrorDisplayText(
      analyzeProviderError(`odd failure ${"x".repeat(1000)}`),
    );
    assert.ok(text.length < 450);
    assert.ok(text.endsWith("…"));
  });
});

describe("credential gateway refusals (C16)", () => {
  const unreachable: Refusal = {
    case: "unreachable",
    upstream: "Anthropic",
    reason: "ECONNREFUSED",
  };
  const refusals: Refusal[] = [
    { case: "unknown-lease" },
    { case: "revoked-lease", reason: "profile-removed" },
    { case: "revoked-lease", reason: "account-switch" },
    { case: "revoked-lease", reason: "session-ended" },
    { case: "forbidden" },
    { case: "unknown-prefix" },
    { case: "websocket" },
    { case: "credential", problem: "missing" },
    { case: "credential", problem: "unreadable" },
    { case: "credential", problem: "malformed" },
    { case: "needs-login", name: "Work Claude" },
    unreachable,
    { case: "unreachable", upstream: "ChatGPT", reason: "connection failed" },
  ];
  const CLAUDE_401 = { provider: "anthropic", statusCode: 401 };

  /** The shapes the spike saw engines report a gateway 401 in. */
  function renderings(text: string, claudeBody: string) {
    return [
      analyzeProviderError(
        `Failed to authenticate. API Error: 401 ${text}`,
        CLAUDE_401,
      ),
      analyzeProviderError(
        `Failed to authenticate. API Error: 401 ${claudeBody}`,
        CLAUDE_401,
      ),
      analyzeProviderError(text, { ...CODEX, statusCode: 401 }),
    ];
  }

  test.each(refusals.map((refusal) => [refusalText(refusal), refusal]))(
    "a marked refusal is never a dead login: %s",
    (text, refusal) => {
      const [claude, claudeBody, codex] = renderings(
        text,
        refusalResponse(refusal, "claude").body,
      );
      for (const info of [claude!, claudeBody!, codex!]) {
        // Directly too: the Claude engine passes the 401 as `statusCode`.
        assert.equal(isLoginDeath(info.rawMessage, info), false);
        assert.equal(runFailureFacts(info).loginDeath, undefined);
        assert.ok(
          !["auth", "quota", "content_policy"].includes(info.kind),
          `${info.rawMessage} classified as ${info.kind}`,
        );
      }
      assert.ok(providerErrorDisplayText(claude!).includes(text));
    },
  );

  test("an unreachable upstream is a retryable server error", () => {
    const info = analyzeProviderError(
      `API Error: 502 ${refusalText(unreachable)}`,
      { provider: "anthropic", statusCode: 502 },
    );
    assert.equal(info.kind, "server");
    assert.equal(info.retryable, true);
  });

  test.each(refusals.map((refusal) => [refusalText(refusal), refusal]))(
    "the same text without the marker is classified as before: %s",
    (text, refusal) => {
      const unmark = (value: string) =>
        value.replaceAll(GATEWAY_REFUSAL_MARKER, "spike gateway:");
      for (const info of renderings(
        unmark(text),
        unmark(refusalResponse(refusal, "claude").body),
      )) {
        assert.equal(info.kind, "auth", info.rawMessage);
        assert.equal(runFailureFacts(info).loginDeath, true, info.rawMessage);
      }
      assert.equal(
        analyzeProviderError(`API Error: 502 ${unmark(text)}`, {
          provider: "anthropic",
          statusCode: 502,
        }).kind,
        "server",
      );
    },
  );
});

describe("1368 AC9: a gateway-served login ends only on the gateway's needs-login", () => {
  const CLAUDE_401 = { provider: "anthropic", statusCode: 401 };
  const facts = {
    "401": runFailureFacts(
      analyzeProviderError(
        'API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"Invalid bearer token"}}',
        CLAUDE_401,
      ),
    ),
    "needs-login refusal": runFailureFacts(
      analyzeProviderError(
        `API Error: 401 ${refusalText({ case: "needs-login", name: "Work" })}`,
        CLAUDE_401,
      ),
    ),
    "other refusal": runFailureFacts(
      analyzeProviderError(
        `API Error: 401 ${refusalText({ case: "unknown-lease" })}`,
        CLAUDE_401,
      ),
    ),
  };

  test("only the needs-login refusal carries gatewayNeedsLogin", () => {
    assert.equal(facts["401"].gatewayNeedsLogin, undefined);
    assert.equal(facts["401"].loginDeath, true);
    assert.equal(facts["needs-login refusal"].gatewayNeedsLogin, true);
    assert.equal(facts["needs-login refusal"].loginDeath, undefined);
    assert.equal(facts["other refusal"].gatewayNeedsLogin, undefined);
    // Codex's shape too.
    assert.equal(
      runFailureFacts(
        analyzeProviderError(
          refusalText({ case: "needs-login", name: "Codex" }),
          { ...CODEX, statusCode: 401 },
        ),
      ).gatewayNeedsLogin,
      true,
    );
  });

  test.each([
    ["401", true, false],
    ["401", false, true],
    ["needs-login refusal", true, true],
    ["needs-login refusal", false, false],
    ["other refusal", true, false],
    ["other refusal", false, false],
  ] as const)("%s, served %s: login ended %s", (kind, served, ended) => {
    assert.equal(loginEnded(facts[kind], served), ended);
  });

  test("no facts end no login", () => {
    assert.equal(loginEnded(undefined, true), false);
    assert.equal(loginEnded(undefined, false), false);
  });
});

describe("model unavailable on the account (Task-1483)", () => {
  const CLAUDE = { provider: "anthropic" };
  const CODEX_PROVIDER = { provider: "openai-codex" };
  const MODEL_UNAVAILABLE = { modelUnavailable: true };

  test("the Claude capture with its structured signal is model_unavailable, never login or limit evidence", () => {
    for (const text of CLAUDE_REFUSAL_TEXTS) {
      const info = analyzeProviderError(text, {
        ...CLAUDE,
        statusCode: 404,
        ...MODEL_UNAVAILABLE,
      });
      assert.equal(info.kind, "model_unavailable");
      assert.equal(info.retryable, false);
      assert.equal(shouldSuppressProviderRetry(info), true);
      const facts = runFailureFacts(info);
      assert.equal(facts.loginDeath, undefined);
      assert.equal(facts.gatewayNeedsLogin, undefined);
      assert.equal(loginEnded(facts, true), false);
      assert.equal(loginEnded(facts, false), false);
    }
  });

  test("a status naming another fault keeps its kind, signal or not", () => {
    const text = CLAUDE_REFUSAL_TEXTS[0];
    for (const [statusCode, kind] of [
      [401, "auth"],
      [429, "rate_limit"],
      [503, "server"],
    ] as const)
      assert.equal(
        analyzeProviderError(text, {
          ...CLAUDE,
          statusCode,
          ...MODEL_UNAVAILABLE,
        }).kind,
        kind,
      );
    assert.notEqual(
      analyzeProviderError(text, {
        ...CLAUDE,
        statusCode: 403,
        ...MODEL_UNAVAILABLE,
      }).kind,
      "model_unavailable",
    );
  });

  test("the Claude wording alone is a fallback, whole and with only the SDK's rethrow wrapper", () => {
    for (const text of [...CLAUDE_REFUSAL_TEXTS, ...CLAUDE_REFUSAL_THROWN])
      for (const provider of ["anthropic", "claude-sdk"])
        assert.equal(
          analyzeProviderError(text, { provider }).kind,
          "model_unavailable",
          `${provider}: ${text}`,
        );
    for (const text of [
      `API Error: ${CLAUDE_REFUSAL_TEXTS[0]}`,
      `${CLAUDE_REFUSAL_TEXTS[0]} Try again.`,
      claudeRefusalText(""),
    ])
      assert.notEqual(
        analyzeProviderError(text, CLAUDE).kind,
        "model_unavailable",
        text,
      );
    // Another provider's failure never reads Claude's wording.
    assert.notEqual(
      analyzeProviderError(CLAUDE_REFUSAL_TEXTS[0], CODEX_PROVIDER).kind,
      "model_unavailable",
    );
  });

  test("both captured Codex refusals classify by their exact wording", () => {
    for (const text of CODEX_REFUSAL_MESSAGES) {
      const info = analyzeProviderError(text, {
        ...CODEX_PROVIDER,
        model: "gpt-4o",
      });
      assert.equal(info.kind, "model_unavailable", text);
      assert.equal(info.retryable, false);
      const facts = runFailureFacts(info);
      assert.equal(facts.loginDeath, undefined);
      assert.equal(loginEnded(facts, false), false);
      assert.equal(loginEnded(facts, true), false);
    }
    // The sentence without pi's prefix is the same refusal.
    assert.equal(
      analyzeProviderError(
        CODEX_REFUSAL_MESSAGES[0].replace(/^Codex error: /, ""),
        CODEX_PROVIDER,
      ).kind,
      "model_unavailable",
    );
  });

  test.each([
    [
      "a different trailing phrase",
      "Codex error: The 'gpt-4o' model is not supported when using Codex with an API key.",
    ],
    [
      "the sentence after other text",
      `Tool output: ${CODEX_REFUSAL_MESSAGES[0]}`,
    ],
    [
      "the sentence before other text",
      `${CODEX_REFUSAL_MESSAGES[0]} (quoted from a log)`,
    ],
    ["an empty id", codexRefusalText("")],
    [
      "double quotes",
      CODEX_REFUSAL_MESSAGES[0].replace("'gpt-4o'", '"gpt-4o"'),
    ],
    ["the rest cut off", "Codex error: The 'gpt-x' model is not supported."],
    ["a generic Codex error", "Codex error: Something went wrong."],
  ])("a near-miss Codex message is not model_unavailable: %s", (_, text) => {
    const info = analyzeProviderError(text, CODEX_PROVIDER);
    assert.notEqual(info.kind, "model_unavailable");
    assert.equal(
      info.kind,
      analyzeProviderError(text, { provider: "openai" }).kind,
      "today's classification",
    );
    assert.equal(
      runFailureFacts(info, { executingModelId: "gpt-4o" }).unavailableModelId,
      undefined,
    );
  });

  test("the exact Codex sentence from another provider, or none, is not model_unavailable", () => {
    for (const context of [{ provider: "github-copilot" }, {}])
      assert.notEqual(
        analyzeProviderError(CODEX_REFUSAL_MESSAGES[0], context).kind,
        "model_unavailable",
      );
  });

  test("a gateway refusal, a bare 404, a structured refusal and known statuses keep their kinds", () => {
    const unknownPrefix = refusalText({ case: "unknown-prefix" });
    assert.ok(unknownPrefix.includes(GATEWAY_REFUSAL_MARKER));
    const { status, body } = refusalResponse(
      { case: "unknown-prefix" },
      "claude",
    );
    assert.equal(status, 400);
    for (const text of [unknownPrefix, `API Error: ${status} ${body}`]) {
      const info = analyzeProviderError(text, {
        ...CLAUDE,
        statusCode: status,
        ...MODEL_UNAVAILABLE,
      });
      assert.equal(info.kind, "unknown", text);
      assert.equal(isLoginDeath(text), false);
      assert.equal(
        info.kind,
        analyzeProviderError(text, { ...CLAUDE, statusCode: status }).kind,
      );
    }
    const bare = analyzeProviderError("API Error: 404 Not Found", {
      ...CLAUDE,
      statusCode: 404,
    });
    assert.notEqual(bare.kind, "model_unavailable");
    assert.equal(
      analyzeProviderError(CLAUDE_REFUSAL_TEXTS[0], {
        ...CLAUDE,
        ...MODEL_UNAVAILABLE,
        structuredRefusal: true,
      }).kind,
      "content_policy",
    );
    for (const [statusCode, kind] of [
      [401, "auth"],
      [403, "auth"],
      [429, "rate_limit"],
      [500, "server"],
    ] as const)
      assert.equal(
        analyzeProviderError(`API Error: ${statusCode}`, {
          ...CLAUDE,
          statusCode,
        }).kind,
        kind,
      );
  });

  test("the facts name the executing id only when the wording names it or none", () => {
    const claude = analyzeProviderError(claudeRefusalText("claude-fable-5-2"), {
      ...CLAUDE,
      ...MODEL_UNAVAILABLE,
    });
    assert.deepEqual(
      runFailureFacts(claude, { executingModelId: "claude-fable-5-2" }),
      { kind: "model_unavailable", unavailableModelId: "claude-fable-5-2" },
    );
    // The structured signal without wording names nothing to disagree with.
    const signalOnly = analyzeProviderError("Claude returned an error.", {
      ...CLAUDE,
      ...MODEL_UNAVAILABLE,
    });
    assert.equal(
      runFailureFacts(signalOnly, { executingModelId: "claude-fable-5-2" })
        .unavailableModelId,
      "claude-fable-5-2",
    );
    assert.equal(runFailureFacts(claude).unavailableModelId, undefined);
    assert.equal(
      runFailureFacts(claude, { executingModelId: "  " }).unavailableModelId,
      undefined,
    );
    assert.equal(
      runFailureFacts(
        analyzeProviderError("rate limit exceeded", { statusCode: 429 }),
        { executingModelId: "claude-fable-5-2" },
      ).unavailableModelId,
      undefined,
    );
    // Claude's wording naming another id than the one executed marks nothing.
    assert.equal(
      runFailureFacts(claude, { executingModelId: "claude-fable-5-1" })
        .unavailableModelId,
      undefined,
    );
    const codex = analyzeProviderError(CODEX_REFUSAL_MESSAGES[0], {
      ...CODEX_PROVIDER,
      model: "gpt-4o",
    });
    assert.deepEqual(
      runFailureFacts(codex, { executingModelId: "gpt-6.1-sol" }),
      { kind: "model_unavailable" },
    );
    assert.deepEqual(runFailureFacts(codex, { executingModelId: "gpt-4o" }), {
      kind: "model_unavailable",
      unavailableModelId: "gpt-4o",
    });
  });
});

// V1c (Task-1610 D9, r2 R6): a `/compat` error the gateway redacted or
// withheld classifies as the endpoint's own answer: same status, same kind,
// same login verdict, and never a gateway refusal.
describe("a scrubbed or withheld compatible error keeps its classification", () => {
  const key = "sk-SENTINEL-parity-0123456789";
  const bodies = {
    401: JSON.stringify({
      error: {
        message: `Incorrect API key provided: ${key}.`,
        type: "invalid_request_error",
        code: "invalid_api_key",
      },
    }),
    429: JSON.stringify({
      error: {
        message: `Rate limit reached for key ${key}. Please try again later.`,
        type: "rate_limit_error",
        code: "rate_limit_exceeded",
      },
    }),
  } as const;
  for (const status of [401, 429] as const) {
    const original = bodies[status];
    const variants = {
      redacted: original.split(key).join(COMPAT_REDACTED),
      withheld: compatErrorNotice(status),
    };
    for (const [label, text] of Object.entries(variants))
      test(`${status} ${label}`, () => {
        const context = { statusCode: status, api: "openai-completions" };
        assert.ok(!text.includes(key));
        assert.ok(!text.includes(GATEWAY_REFUSAL_MARKER));
        assert.equal(
          isLoginDeath(text, context),
          isLoginDeath(original, context),
        );
        const ours = analyzeProviderError(text, context);
        const theirs = analyzeProviderError(original, context);
        assert.equal(ours.statusCode, status);
        assert.equal(ours.kind, theirs.kind);
        assert.equal(ours.retryable, theirs.retryable);
        const ourFacts = runFailureFacts(ours);
        const theirFacts = runFailureFacts(theirs);
        assert.equal(ourFacts.loginDeath, theirFacts.loginDeath);
        assert.equal(ourFacts.gatewayNeedsLogin, undefined);
        assert.equal(
          loginEnded(ourFacts, false),
          loginEnded(theirFacts, false),
        );
        // Without a structured status, pi's "<status> <body>" text keeps it.
        const prefixed = analyzeProviderError(`${status} ${text}`);
        assert.equal(
          prefixed.statusCode,
          analyzeProviderError(`${status} ${original}`).statusCode,
        );
        assert.equal(
          prefixed.kind,
          analyzeProviderError(`${status} ${original}`).kind,
        );
      });
  }
  test("the notice is no gateway refusal and keeps the status", () => {
    assert.equal(gatewayRefusalText(compatErrorNotice(401)), undefined);
    assert.match(compatErrorNotice(429), /answered 429/);
  });
});
