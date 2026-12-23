import assert from "node:assert/strict";
import { test, vi } from "vitest";
import { USAGE_STALE_MS, type UsageIndicator } from "@assistant/shared/usage";
import {
  rankAccountCandidates,
  pickAccount,
  type AccountCandidate,
  type AccountPickRequest,
} from "./accountRouter.ts";
import { listCredentialProfiles } from "./credentialProfiles.ts";
import { accountLacksModel, modelsForAccount } from "./harnesses/models.ts";
import { cachedUsageIndicator } from "./usageCache.ts";

vi.mock("./credentialProfiles.ts", () => ({
  listCredentialProfiles: vi.fn(),
  DEFAULT_CLAUDE_PROFILE_ID: "claude-default",
  DEFAULT_OPENAI_PROFILE_ID: "default",
}));
vi.mock("./harnesses/models.ts", () => ({
  accountLacksModel: vi.fn(async () => false),
  modelsForAccount: vi.fn(),
  pinnedModelOption: vi.fn(),
}));
vi.mock("./usageCache.ts", () => ({ cachedUsageIndicator: vi.fn() }));
vi.mock("./settings.ts", () => ({
  getSettings: () => ({
    accountRouting: { fiveHourUsedThreshold: 90, weeklyUsedThreshold: 95 },
  }),
}));

const now = Date.parse("2030-01-01T00:00:00Z");
const thresholds = { fiveHourUsedThreshold: 90, weeklyUsedThreshold: 95 };
const request: AccountPickRequest = {
  model: { provider: "openai-codex", modelId: "codex" },
  thinkingLevel: "high",
};
function account(
  id: string,
  short: number | null = 20,
  long: number | null = 30,
  resetHours = 24,
): AccountCandidate {
  return {
    profile: {
      id,
      provider: "openai-codex",
      enabled: true,
      enterprise: false,
      health: { state: "ok", since: now },
    },
    offersModel: true,
    usage: {
      profileId: id,
      provider: "openai-codex",
      fetchedAt: now,
      refreshing: false,
      limitsAvailable: true,
      short: {
        usedPct: short,
        resetsAt: new Date(now + 5 * 3600_000).toISOString(),
      },
      long: {
        usedPct: long,
        resetsAt: new Date(now + resetHours * 3600_000).toISOString(),
      },
    },
  };
}
test("Automatic and its disabled-default policy do not read candidates for the reserved provider", async () => {
  const profiles = vi.mocked(listCredentialProfiles);
  profiles.mockClear().mockReturnValue([account("default").profile] as never);
  for (const enterprise of [false, true])
    assert.deepEqual(
      await pickAccount({
        model: { provider: "antigravity", modelId: "gemini-fixture" },
        requiresEnterprise: enterprise,
        allowDisabledDefault: true,
      }),
      {
        profileId: null,
        degraded: enterprise ? "no-enterprise-account" : "no-enabled-account",
      },
    );
  assert.equal(profiles.mock.calls.length, 0);
  profiles.mockReset();
});

test("applicable benches are hard-filtered despite better usage", () => {
  const benched = {
    ...account("limited", 0, 0),
    limited: { until: now + 60_000 },
  };
  const available = account("available", 99, 99);
  for (const candidates of [
    [benched, available],
    [available, benched],
  ])
    assert.equal(rank(candidates).profileId, "available");
});
test("degradation puts login last, then benches, and carries the limit time", () => {
  const until = now + 60_000;
  const benched = {
    ...account("limited", 0, 0),
    limited: { until, model: "codex" },
  };
  const unsupported = {
    ...account("unsupported", 100, 100),
    offersModel: false,
  };
  const login = account("login", 0, 0);
  login.profile.health = { state: "needs-login", since: now };
  assert.equal(rank([benched, unsupported, login]).profileId, "unsupported");
  assert.deepEqual(rank([login, benched]), {
    profileId: "limited",
    degraded: "no-eligible-account",
    limited: { until, model: "codex" },
  });
});

const rank = (
  candidates: AccountCandidate[],
  patch: Partial<AccountPickRequest> = {},
) =>
  rankAccountCandidates(
    candidates,
    { ...request, ...patch },
    thresholds,
    now,
    "default",
  );

test("fresh room ranks by earliest weekly reset, not lowest weekly usage", () => {
  assert.equal(
    rank([account("low-weekly", 10, 1, 48), account("early", 80, 94, 1)])
      .profileId,
    "early",
  );
});
test("weekly reset ties prefer lower known 5-hour usage, then stable id", () => {
  assert.equal(rank([account("a", 80), account("b", 10)]).profileId, "b");
  assert.equal(rank([account("z"), account("a")]).profileId, "a");
  assert.equal(rank([account("a"), account("z")]).profileId, "a");
});
test("manual priority ranks first within a usage tier, higher wins", () => {
  const preferred = account("z-preferred", 80, 94, 48);
  preferred.profile.priority = 1;
  // Over the usual keys: earlier weekly reset, lower 5-hour use, id.
  assert.equal(
    rank([account("a-early", 10, 10, 1), preferred]).profileId,
    preferred.profile.id,
  );
  const missing = account("y-missing");
  missing.usage = null;
  missing.profile.priority = 2;
  const stale = account("x-stale");
  stale.usage!.fetchedAt = now - USAGE_STALE_MS["openai-codex"];
  stale.profile.priority = 3;
  // Never over fresh headroom.
  assert.equal(
    rank([missing, stale, preferred]).profileId,
    preferred.profile.id,
  );
  assert.equal(rank([missing, stale]).profileId, stale.profile.id);
  const demoted = account("a-demoted", 10, 10, 1);
  demoted.profile.priority = -1;
  assert.equal(
    rank([demoted, account("b-plain", 80, 94, 48)]).profileId,
    "b-plain",
  );
});

test("priority never overrides eligibility, exhaustion or enterprise", () => {
  const spent = account("spent", 95, 30);
  const benched = { ...account("benched"), limited: { until: now + 60_000 } };
  const login = account("login");
  login.profile.health = { state: "needs-login", since: now };
  const unoffered = { ...account("unoffered"), offersModel: false };
  const disabled = account("disabled");
  disabled.profile.enabled = false;
  const personal = account("personal");
  for (const top of [spent, benched, login, unoffered, disabled, personal])
    top.profile.priority = 10;
  const enterprise = account("z-enterprise", 80, 94, 48);
  enterprise.profile.enterprise = true;
  const pool = [spent, benched, login, unoffered, disabled, enterprise];
  assert.equal(rank(pool).profileId, enterprise.profile.id);
  assert.equal(
    rank([personal, enterprise], { requiresEnterprise: true }).profileId,
    enterprise.profile.id,
  );
});

test("fresh room precedes missing and stale usage, which precede exhaustion", () => {
  const missing = account("a-missing");
  missing.usage = null;
  const stale = account("b-stale");
  stale.usage!.fetchedAt = now - USAGE_STALE_MS["openai-codex"];
  const spent = account("c-spent", 90, 30, 1);
  const fresh = account("z-fresh", 89, 94, 48);
  assert.equal(
    rank([missing, stale, spent, fresh]).profileId,
    fresh.profile.id,
  );
  assert.equal(rank([missing, stale, spent]).profileId, missing.profile.id);
  assert.equal(rank([stale, spent]).profileId, stale.profile.id);
  assert.equal(rank([spent]).profileId, spent.profile.id);
});
test("provider-specific stale boundary includes Claude's longer freshness", () => {
  const claude = account("claude");
  claude.profile.provider = "claude";
  claude.usage!.provider = "claude";
  claude.usage!.fetchedAt = now - USAGE_STALE_MS["openai-codex"];
  const missing = account("a");
  missing.profile.provider = "claude";
  missing.usage = null;
  const patch = { model: { provider: "claude-sdk", modelId: "sonnet" } };
  assert.equal(rank([missing, claude], patch).profileId, "claude");
  claude.usage!.fetchedAt = now - USAGE_STALE_MS.claude;
  assert.equal(rank([missing, claude], patch).profileId, "a");
});
test("unknown windows, unavailable limits and rolled-over cycles are not fresh headroom", () => {
  for (const candidate of [
    account("partial", null),
    account("rolled"),
    account("unavailable"),
  ]) {
    if (candidate.profile.id === "rolled")
      candidate.usage!.long!.resetsAt = new Date(now).toISOString();
    if (candidate.profile.id === "unavailable")
      candidate.usage!.limitsAvailable = false;
    assert.equal(rank([candidate, account("z-fresh")]).profileId, "z-fresh");
    assert.equal(
      rank([candidate, account("z-spent", 95)]).profileId,
      candidate.profile.id,
    );
  }
});
test("a window the fresh snapshot does not report is room, not unknown usage", () => {
  // Default Claude: both windows known with room, weekly resets later.
  const known = account("a-known", 46, 90, 68);
  // Claude Private: no 5-hour window reported, weekly resets sooner.
  const no5h = account("b-no-5h", null, 3, 41);
  no5h.usage!.short = null;
  assert.equal(rank([known, no5h]).profileId, no5h.profile.id);
  const noWeekly = account("b-no-weekly", 10, null, 41);
  noWeekly.usage!.long = null;
  assert.equal(
    rank([noWeekly, account("z-spent", 95)]).profileId,
    "b-no-weekly",
  );
  // The absent window carries no reset, so a known earlier reset still wins.
  assert.equal(rank([noWeekly, account("z-fresh")]).profileId, "z-fresh");
  // Stale or unavailable usage never turns an absent window into room.
  const stale = account("c-stale");
  stale.usage!.short = null;
  stale.usage!.fetchedAt = now - USAGE_STALE_MS["openai-codex"];
  assert.equal(rank([stale, account("z-fresh")]).profileId, "z-fresh");
  const unavailable = account("c-unavailable");
  unavailable.usage!.short = null;
  unavailable.usage!.limitsAvailable = false;
  assert.equal(rank([unavailable, account("z-fresh")]).profileId, "z-fresh");
  // The absent window still lets the other one exhaust the account.
  const spent = account("c-spent", null, 95);
  spent.usage!.short = null;
  assert.equal(rank([spent, stale]).profileId, stale.profile.id);
});
test("malformed cached percentages cannot count as fresh headroom", () => {
  const malformed = account("a-malformed", NaN);
  assert.equal(rank([malformed, account("z-fresh")]).profileId, "z-fresh");
});

test("one fresh exhausted window remains exhausted when the other is unknown", () => {
  const unknown = account("z-unknown");
  unknown.usage = null;
  assert.equal(
    rank([account("a-spent", null, 95), unknown]).profileId,
    "z-unknown",
  );
  assert.equal(
    rank([account("a-spent", 90, null), unknown]).profileId,
    "z-unknown",
  );
});
test("thresholds are strict and configurable", () => {
  const changed = { fiveHourUsedThreshold: 40, weeklyUsedThreshold: 50 };
  const unknown = account("z-unknown");
  unknown.usage = null;
  assert.equal(
    rankAccountCandidates(
      [account("at-short", 40, 10), unknown],
      request,
      changed,
      now,
      "default",
    ).profileId,
    "z-unknown",
  );
  assert.equal(
    rankAccountCandidates(
      [account("at-weekly", 10, 50), unknown],
      request,
      changed,
      now,
      "default",
    ).profileId,
    "z-unknown",
  );
  assert.equal(
    rankAccountCandidates(
      [account("room", 39, 49), unknown],
      request,
      changed,
      now,
      "default",
    ).profileId,
    "room",
  );
});
test("providers never mix, even for degradation and protected-default fallback", () => {
  const other = account("claude-default");
  other.profile.provider = "claude";
  assert.deepEqual(rank([other], { allowDisabledDefault: true }), {
    profileId: null,
    degraded: "no-enabled-account",
  });
});
test("unrestricted sessions include enterprise accounts without special ranking", () => {
  const enterprise = account("work", 20, 30, 1);
  enterprise.profile.enterprise = true;
  assert.equal(rank([account("personal"), enterprise]).profileId, "work");
});
test("enterprise is never relaxed, including health/model/disabled degradation", () => {
  const personal = account("default", 1, 1, 1);
  assert.deepEqual(
    rank([personal], { requiresEnterprise: true, allowDisabledDefault: true }),
    { profileId: null, degraded: "no-enterprise-account" },
  );
  const work = account("work");
  work.profile.enterprise = true;
  work.offersModel = false;
  assert.deepEqual(rank([personal, work], { requiresEnterprise: true }), {
    profileId: "work",
    degraded: "no-eligible-account",
  });
  work.profile.enabled = false;
  assert.deepEqual(rank([personal, work], { requiresEnterprise: true }), {
    profileId: null,
    degraded: "no-enterprise-account",
  });
});
for (const filter of ["disabled", "login", "model", "bench"] as const) {
  test(`hard filter ${filter} excludes a better-ranked account`, () => {
    const filtered = account("early", 1, 1, 1);
    if (filter === "disabled") filtered.profile.enabled = false;
    if (filter === "login") filtered.profile.health.state = "needs-login";
    if (filter === "model") filtered.offersModel = false;
    if (filter === "bench") filtered.limited = { until: now + 60_000 };
    assert.equal(rank([filtered, account("good")]).profileId, "good");
  });
}
test("unknown health remains usable", () => {
  const candidate = account("unknown");
  candidate.profile.health.state = "unknown";
  assert.deepEqual(rank([candidate]), { profileId: "unknown" });
});
test("degradation prefers healthy accounts over needs-login despite exhausted usage", () => {
  const a = account("a", 99, 99, 2);
  a.offersModel = false;
  const b = account("b", 10, 30, 1);
  b.profile.health.state = "needs-login";
  assert.deepEqual(rank([a, b]), {
    profileId: "a",
    degraded: "no-eligible-account",
  });
  a.profile.health.state = "unknown";
  assert.equal(rank([a, b]).profileId, "a");
  a.profile.health.state = "needs-login";
  assert.deepEqual(rank([a, b]), {
    profileId: "b",
    degraded: "no-eligible-account",
  });
});
test("all-login degradation prefers the offered model before better usage", () => {
  const missing = account("a-missing-model", 10, 30, 1);
  missing.offersModel = false;
  missing.profile.health.state = "needs-login";
  const offered = account("z-offered-model", 99, 99, 48);
  offered.profile.health.state = "needs-login";
  for (const candidates of [
    [missing, offered],
    [offered, missing],
  ]) {
    assert.deepEqual(rank(candidates), {
      profileId: offered.profile.id,
      degraded: "no-eligible-account",
    });
  }
});
test("all-disabled background fallback is explicit; interactive gets no account", () => {
  const fallback = account("default");
  fallback.profile.enabled = false;
  const another = account("other");
  another.profile.enabled = false;
  assert.deepEqual(rank([fallback, another]), {
    profileId: null,
    degraded: "no-enabled-account",
  });
  assert.deepEqual(rank([fallback, another], { allowDisabledDefault: true }), {
    profileId: "default",
    degraded: "disabled-default",
  });
});
test("retry exclusions also constrain degradation and disabled-default fallback", () => {
  const failed = account("default");
  assert.deepEqual(
    rank([failed], {
      excludeProfileIds: ["default"],
      allowDisabledDefault: true,
    }),
    { profileId: null, degraded: "no-enabled-account" },
  );
  const next = account("next");
  next.offersModel = false;
  assert.deepEqual(rank([failed, next], { excludeProfileIds: ["default"] }), {
    profileId: "next",
    degraded: "no-eligible-account",
  });
});

test("entitlement is hard: an entitled but benched account beats an unentitled healthy one", () => {
  const entitled = {
    ...account("a-entitled", 99, 99),
    limited: { until: now + 60_000 },
  };
  const unentitled = { ...account("b-unentitled", 0, 0), lacksModel: true };
  for (const candidates of [
    [entitled, unentitled],
    [unentitled, entitled],
  ])
    assert.deepEqual(rank(candidates), {
      profileId: "a-entitled",
      degraded: "no-eligible-account",
      limited: { until: now + 60_000 },
    });
});
test("every in-scope account lacking the model is model-unavailable, enterprise included", () => {
  const a = { ...account("a"), lacksModel: true };
  const b = { ...account("b"), lacksModel: true };
  assert.deepEqual(rank([a, b]), {
    profileId: null,
    degraded: "model-unavailable",
  });
  a.profile = { ...a.profile, enterprise: true };
  assert.deepEqual(rank([a, b], { requiresEnterprise: true }), {
    profileId: null,
    degraded: "model-unavailable",
  });
  // An account excluded for another reason is not what made the pick fail.
  assert.deepEqual(rank([account("c")], { excludeProfileIds: ["c"] }), {
    profileId: null,
    degraded: "no-enabled-account",
  });
});
test("the disabled default is never returned when its listing lacks the model", () => {
  const fallback = { ...account("default"), lacksModel: true };
  fallback.profile.enabled = false;
  assert.deepEqual(rank([fallback], { allowDisabledDefault: true }), {
    profileId: null,
    degraded: "model-unavailable",
  });
  const unknown = account("default");
  unknown.profile.enabled = false;
  assert.deepEqual(rank([unknown], { allowDisabledDefault: true }), {
    profileId: "default",
    degraded: "disabled-default",
  });
});
test("model-unavailable only when a lacking account would otherwise have been usable", () => {
  const disabled = (candidate: AccountCandidate): AccountCandidate => ({
    ...candidate,
    profile: { ...candidate.profile, enabled: false },
  });
  const d = disabled({ ...account("d"), lacksModel: true });
  assert.deepEqual(rank([d]), {
    profileId: null,
    degraded: "no-enabled-account",
  });
  const e = { ...account("e"), lacksModel: true };
  assert.deepEqual(rank([d, e]), {
    profileId: null,
    degraded: "model-unavailable",
  });
  assert.deepEqual(rank([disabled(account("x")), e]), {
    profileId: null,
    degraded: "model-unavailable",
  });
  // The protected default it may fall back to, lacking: entitlement decided.
  const fallback = disabled({ ...account("default"), lacksModel: true });
  assert.deepEqual(rank([fallback], { allowDisabledDefault: true }), {
    profileId: null,
    degraded: "model-unavailable",
  });
  assert.deepEqual(rank([d], { requiresEnterprise: true }), {
    profileId: null,
    degraded: "no-enterprise-account",
  });
  const enterpriseDisabled = disabled({
    ...account("f"),
    lacksModel: true,
  });
  enterpriseDisabled.profile.enterprise = true;
  assert.deepEqual(rank([enterpriseDisabled], { requiresEnterprise: true }), {
    profileId: null,
    degraded: "no-enterprise-account",
  });
});

test("a pinned request routes only to accounts that run the pin (X runs 5-2, Y does not)", () => {
  // The gather marks Y lacking for `fable` pinned to `claude-fable-5-2`.
  const x = account("x", 50, 50);
  const y = { ...account("y", 0, 0), lacksModel: true };
  const both = (a: AccountCandidate, b: AccountCandidate) => [
    [a, b],
    [b, a],
  ];
  for (const candidates of both(x, y))
    assert.deepEqual(rank(candidates), { profileId: "x" });
  const benched = { ...x, limited: { until: now + 60_000 } };
  for (const candidates of both(benched, y))
    assert.deepEqual(rank(candidates), {
      profileId: "x",
      degraded: "no-eligible-account",
      limited: { until: now + 60_000 },
    });
  // A disabled X stays in scope but is never ranked; Y lacks the pin.
  const off = { ...x, profile: { ...x.profile, enabled: false } };
  for (const candidates of both(off, y))
    assert.deepEqual(rank(candidates), {
      profileId: null,
      degraded: "model-unavailable",
    });
  assert.deepEqual(rank([y]), {
    profileId: null,
    degraded: "model-unavailable",
  });
  // X is the disabled protected default this request may fall back to.
  const protectedDefault = {
    ...account("default"),
    profile: { ...account("default").profile, enabled: false },
  };
  for (const candidates of both(protectedDefault, y))
    assert.deepEqual(rank(candidates, { allowDisabledDefault: true }), {
      profileId: "default",
      degraded: "disabled-default",
    });
});

test("an account with no known listing takes part as before", () => {
  const unknown = { ...account("unknown", 1, 1, 1), lacksModel: false };
  assert.deepEqual(rank([unknown, account("other")]), {
    profileId: "unknown",
  });
});
test("real gather asks the port whether each account lacks the model, including a disabled one", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
  try {
    const lacking = account("a-lacking", 1, 1, 1);
    const entitled = account("b-entitled", 99, 99);
    const disabled = account("c-disabled");
    disabled.profile.enabled = false;
    const candidates = [lacking, entitled, disabled];
    vi.mocked(listCredentialProfiles).mockReturnValue(
      candidates.map(({ profile }) => ({
        ...profile,
        name: profile.id,
        status: "ready",
        createdAt: 0,
        updatedAt: 0,
      })),
    );
    vi.mocked(modelsForAccount).mockImplementation(async () => [
      {
        provider: "openai-codex",
        id: "codex",
        name: "Codex",
        reasoning: true,
        contextWindow: 1000,
        supportedThinkingLevels: ["high"],
      },
    ]);
    vi.mocked(cachedUsageIndicator).mockImplementation(
      (profile) =>
        candidates.find((candidate) => candidate.profile.id === profile.id)!
          .usage as UsageIndicator,
    );
    vi.mocked(accountLacksModel).mockImplementation(
      async (id) => id === "a-lacking",
    );
    assert.deepEqual(await pickAccount(request), { profileId: "b-entitled" });
    assert.deepEqual(
      vi.mocked(accountLacksModel).mock.calls.map(([id]) => id),
      ["a-lacking", "b-entitled", "c-disabled"],
    );
    // A port failure is no proof of absence.
    vi.mocked(accountLacksModel).mockRejectedValue(new Error("no snapshot"));
    assert.deepEqual(await pickAccount(request), { profileId: "a-lacking" });
  } finally {
    vi.mocked(accountLacksModel).mockImplementation(async () => false);
    vi.mocked(accountLacksModel).mockClear();
    vi.mocked(modelsForAccount).mockClear();
    vi.mocked(cachedUsageIndicator).mockClear();
    vi.useRealTimers();
  }
});

test("real gather asks each account's model/effort snapshot and reads cache only", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
  try {
    const noModel = account("a-no-model");
    const noEffort = account("b-no-effort");
    const good = account("good");
    const disabled = account("disabled");
    disabled.profile.enabled = false;
    const other = account("other-provider");
    other.profile.provider = "claude";
    const candidates = [noModel, noEffort, good, disabled, other];
    vi.mocked(listCredentialProfiles).mockReturnValue(
      candidates.map(({ profile }) => ({
        ...profile,
        name: profile.id,
        status: "ready",
        createdAt: 0,
        updatedAt: 0,
      })),
    );
    vi.mocked(modelsForAccount).mockImplementation(async (profile) =>
      profile.id === "a-no-model"
        ? []
        : [
            {
              provider: "openai-codex",
              id: "codex",
              name: "Codex",
              reasoning: true,
              contextWindow: 1000,
              supportedThinkingLevels:
                profile.id === "b-no-effort" ? ["low"] : ["high"],
            },
          ],
    );
    vi.mocked(cachedUsageIndicator).mockImplementation(
      (profile) =>
        candidates.find((candidate) => candidate.profile.id === profile.id)!
          .usage as UsageIndicator,
    );
    assert.deepEqual(await pickAccount(request), { profileId: "good" });
    assert.deepEqual(
      vi.mocked(modelsForAccount).mock.calls.map(([profile]) => profile.id),
      ["a-no-model", "b-no-effort", "good"],
    );
    assert.equal(vi.mocked(cachedUsageIndicator).mock.calls.length, 3);
    vi.mocked(cachedUsageIndicator).mockImplementation(() => {
      throw new Error("malformed cached usage");
    });
    assert.deepEqual(await pickAccount(request), { profileId: "good" });
    vi.mocked(modelsForAccount).mockImplementation(async () => {
      throw new Error("bad account catalog");
    });
    assert.deepEqual(await pickAccount(request), {
      profileId: "a-no-model",
      degraded: "no-eligible-account",
    });
    noModel.profile.health.state = "needs-login";
    good.profile.health.state = "needs-login";
    noEffort.profile.health.state = "unknown";
    noEffort.usage!.short!.usedPct = 99;
    vi.mocked(cachedUsageIndicator).mockImplementation(
      (profile) =>
        candidates.find((candidate) => candidate.profile.id === profile.id)!
          .usage as UsageIndicator,
    );
    assert.deepEqual(await pickAccount(request), {
      profileId: "b-no-effort",
      degraded: "no-eligible-account",
    });
  } finally {
    vi.useRealTimers();
  }
});

test("an endpoint model routes only to its own account, never metered or across", async () => {
  const second = "openai-compatible-0123456789ab";
  const summary = (
    id: string,
    provider: "openai-codex" | "openai-compatible",
    extra: { enabled?: boolean; enterprise?: boolean; status?: string } = {},
  ) =>
    ({
      id,
      name: id,
      provider,
      enabled: extra.enabled ?? true,
      enterprise: extra.enterprise ?? false,
      status: extra.status ?? "ready",
      health: { state: "unknown", since: null },
      createdAt: 0,
      updatedAt: 0,
    }) as ReturnType<typeof listCredentialProfiles>[number];
  const llama = (provider: string) => ({
    provider,
    id: "llama3",
    name: "llama3",
    reasoning: false,
    contextWindow: 1000,
    supportedThinkingLevels: ["off" as const],
  });
  const login = summary("default", "openai-codex", { status: "disconnected" });
  const endpoint = summary("openai-compatible", "openai-compatible");
  const other = summary(second, "openai-compatible");
  vi.mocked(modelsForAccount).mockImplementation(async (profile) =>
    profile.provider === "openai-compatible" ? [llama(profile.id)] : [],
  );
  vi.mocked(cachedUsageIndicator).mockClear();
  const pick = (provider: string, requiresEnterprise = false) =>
    pickAccount({
      model: { provider, modelId: "llama3" },
      thinkingLevel: "off",
      requiresEnterprise,
    });

  // (a) With only an unconnected OpenAI login beside it: its own account,
  // not degraded, and no usage read for it.
  vi.mocked(listCredentialProfiles).mockReturnValue([login, endpoint]);
  assert.deepEqual(await pick("openai-compatible"), {
    profileId: "openai-compatible",
  });
  assert.equal(vi.mocked(cachedUsageIndicator).mock.calls.length, 0);

  // (b) Disabled: refused on that account, never an OpenAI one.
  vi.mocked(listCredentialProfiles).mockReturnValue([
    login,
    { ...endpoint, enabled: false },
  ]);
  const disabled = await pick("openai-compatible");
  assert.notEqual(disabled.profileId, "default");
  assert.equal(disabled.degraded, "no-enabled-account");

  // (c) A personal endpoint under the enterprise requirement.
  vi.mocked(listCredentialProfiles).mockReturnValue([
    { ...login, enterprise: true },
    endpoint,
  ]);
  assert.deepEqual(await pick("openai-compatible", true), {
    profileId: null,
    degraded: "no-enterprise-account",
  });

  // (d) Two endpoints listing the same model id: each model is its own.
  vi.mocked(listCredentialProfiles).mockReturnValue([login, endpoint, other]);
  assert.deepEqual(await pick("openai-compatible"), {
    profileId: "openai-compatible",
  });
  assert.deepEqual(await pick(second), { profileId: second });
});

test("an endpoint account never changes what an OpenAI model routes to", async () => {
  const login = {
    id: "default",
    name: "Default OpenAI",
    provider: "openai-codex",
    enabled: true,
    enterprise: false,
    status: "disconnected",
    health: { state: "unknown", since: null },
    createdAt: 0,
    updatedAt: 0,
  } as ReturnType<typeof listCredentialProfiles>[number];
  const endpoint = {
    ...login,
    id: "openai-compatible",
    name: "Team LLM",
    provider: "openai-compatible",
    status: "ready",
  } as ReturnType<typeof listCredentialProfiles>[number];
  vi.mocked(modelsForAccount).mockResolvedValue([]);
  vi.mocked(cachedUsageIndicator).mockImplementation(
    (profile) =>
      ({
        profileId: profile.id,
        provider: "openai-codex",
        refreshing: false,
        fetchedAt: null,
      }) as unknown as UsageIndicator,
  );
  vi.mocked(listCredentialProfiles).mockReturnValue([login]);
  const alone = await pickAccount(request);
  // The web hides the unconnected login's card; it stays the router's
  // candidate with the same degraded answer.
  vi.mocked(listCredentialProfiles).mockReturnValue([login, endpoint]);
  assert.deepEqual(await pickAccount(request), alone);
  assert.equal(alone.profileId, "default");
});
