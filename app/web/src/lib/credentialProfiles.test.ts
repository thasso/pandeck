// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AccountModelOption,
  CredentialProfileSummary,
  ModelOption,
} from "@assistant/shared";
import {
  automaticModels,
  automaticPreviewHint,
  isAutomaticModelOption,
  orderCredentialProfilesByProvider,
  pickerCredentialProfiles,
  renameCredentialProfile,
  setCredentialProfileEnterprise,
  slotModelOptions,
} from "./credentialProfiles.ts";

describe("credential profile provider order", () => {
  it("groups Claude before OpenAI without changing registry order within a provider", () => {
    const profiles = [
      { id: "openai-primary", provider: "openai-codex" },
      { id: "claude-default", provider: "claude" },
      { id: "openai-secondary", provider: "openai-codex" },
      { id: "claude-work", provider: "claude" },
    ] as CredentialProfileSummary[];
    expect(
      orderCredentialProfilesByProvider(profiles).map((profile) => profile.id),
    ).toEqual([
      "claude-default",
      "claude-work",
      "openai-primary",
      "openai-secondary",
    ]);
  });
});

describe("Automatic model choices", () => {
  const sonnet = {
    provider: "claude-sdk",
    id: "sonnet",
    name: "Sonnet",
    reasoning: true,
    contextWindow: 200_000,
  } satisfies ModelOption;
  const opus = { ...sonnet, id: "opus", name: "Opus" };
  const gpt = {
    ...sonnet,
    provider: "openai-codex",
    id: "gpt-6",
    name: "GPT-6",
  };
  const profile = (
    id: string,
    provider: CredentialProfileSummary["provider"],
    overrides: Partial<CredentialProfileSummary> = {},
  ) =>
    ({
      id,
      name: id,
      provider,
      enabled: true,
      enterprise: false,
      ...overrides,
    }) as CredentialProfileSummary;

  it("offers each model any enabled account offers, once", () => {
    const profiles = [
      profile("openai", "openai-codex"),
      profile("personal", "claude"),
      profile("work", "claude", { enterprise: true }),
      profile("off", "claude", { enabled: false }),
    ];
    const models = automaticModels(profiles, {
      openai: [gpt],
      personal: [sonnet],
      work: [sonnet, opus],
      off: [{ ...opus, id: "only-on-disabled" }],
    });
    expect(models.map((model) => `${model.provider}:${model.id}`)).toEqual([
      "claude-sdk:sonnet",
      "claude-sdk:opus",
      "openai-codex:gpt-6",
    ]);
  });

  it("offers only enterprise accounts' models when enterprise is required", () => {
    const profiles = [
      profile("personal", "claude"),
      profile("work", "claude", { enterprise: true }),
    ];
    const modelsByProfile = { personal: [sonnet, opus], work: [sonnet] };
    expect(
      automaticModels(profiles, modelsByProfile, {
        requiresEnterprise: true,
      }).map((model) => model.id),
    ).toEqual(["sonnet"]);
    expect(
      automaticModels([profile("personal", "claude")], modelsByProfile, {
        requiresEnterprise: true,
      }),
    ).toEqual([]);
  });

  it("omits an unavailable provider from Automatic and explicit account choices", () => {
    const reserved = { ...gpt, provider: "antigravity" };
    const standard = { ...gpt, provider: "google-antigravity" };
    const profiles = [profile("openai", "openai-codex")];
    const projection = { openai: [reserved, standard] };
    expect(
      automaticModels(profiles, projection).map(({ provider }) => provider),
    ).toEqual([standard.provider]);
    const options = slotModelOptions(
      [reserved, standard].map((model) => ({
        ...model,
        credentialProfileId: "openai",
        accountName: "OpenAI",
      })),
    );
    expect(options.map(({ provider }) => provider)).toEqual([
      standard.provider,
      standard.provider,
    ]);
  });

  it("puts Automatic first in a settings slot and keeps every explicit account choice", () => {
    const accountModels: AccountModelOption[] = [
      { ...sonnet, credentialProfileId: "personal", accountName: "Personal" },
      { ...sonnet, credentialProfileId: "work", accountName: "Work" },
      {
        ...opus,
        credentialProfileId: "old",
        accountName: "Old",
        accountDisabled: true,
      },
    ];
    const options = slotModelOptions(accountModels);
    const automatic = options.filter(isAutomaticModelOption);
    // A disabled account is listed only to keep a stale pin visible; it does
    // not make its model an Automatic choice.
    expect(automatic.map((model) => model.id)).toEqual(["sonnet"]);
    expect(automatic[0]).not.toHaveProperty("credentialProfileId");
    expect(options.slice(automatic.length)).toEqual(accountModels);
  });

  it("names the version an Automatic alias runs only while its accounts agree", () => {
    const runs = (id: string, account: string): AccountModelOption => ({
      ...opus,
      follows: { id, name: id, latest: true },
      credentialProfileId: account,
      accountName: account,
    });
    const automaticOpus = (models: AccountModelOption[]) =>
      slotModelOptions(models).filter(isAutomaticModelOption)[0];
    expect(
      automaticOpus([runs("Opus-5.6", "a"), runs("Opus-5.6", "b")])?.follows
        ?.name,
    ).toBe("Opus-5.6");
    expect(
      automaticOpus([runs("Opus-5.6", "a"), runs("Opus-5.5", "b")]),
    ).not.toHaveProperty("follows");
  });
});

describe("new-session picker accounts", () => {
  const compatible = {
    provider: "openai-compatible",
    id: "qwen",
    name: "qwen",
    reasoning: false,
    contextWindow: 128_000,
  } satisfies ModelOption;
  const codex = { ...compatible, provider: "openai-codex", id: "gpt-6" };
  const sonnet = { ...compatible, provider: "claude-sdk", id: "sonnet" };
  const profile = (
    id: string,
    provider: CredentialProfileSummary["provider"],
    status: CredentialProfileSummary["status"] = "disconnected",
  ) => ({ id, provider, status }) as CredentialProfileSummary;
  const ids = (profiles: CredentialProfileSummary[]) =>
    profiles.map(({ id }) => id);

  const second = "openai-compatible-0123456789ab";

  it("hides accounts with no models while an endpoint offers some", () => {
    expect(
      ids(
        pickerCredentialProfiles(
          [
            profile("default", "openai-codex"),
            profile("c", "claude", "ready"),
            profile("openai-compatible", "openai-compatible", "ready"),
          ],
          { default: [], c: [], "openai-compatible": [compatible] },
          null,
        ),
      ),
    ).toEqual(["openai-compatible"]);
  });

  it("lists every endpoint as its own account beside connected logins", () => {
    expect(
      ids(
        pickerCredentialProfiles(
          [
            profile("connected", "openai-codex", "ready"),
            profile("claude-api-key", "claude"),
            profile("openai-compatible", "openai-compatible", "ready"),
            profile(second, "openai-compatible", "ready"),
          ],
          {
            connected: [codex],
            "claude-api-key": [sonnet],
            "openai-compatible": [compatible],
            [second]: [{ ...compatible, provider: second }],
          },
          null,
        ),
      ),
    ).toEqual(["connected", "claude-api-key", "openai-compatible", second]);
  });

  it("keeps the staged pick visible even with nothing of its own", () => {
    expect(
      ids(
        pickerCredentialProfiles(
          [
            profile("default", "openai-codex"),
            profile("openai-compatible", "openai-compatible", "ready"),
          ],
          { default: [], "openai-compatible": [compatible] },
          "default",
        ),
      ),
    ).toEqual(["default", "openai-compatible"]);
  });

  it("keeps every account when nothing can run anywhere", () => {
    const profiles = [
      profile("default", "openai-codex"),
      profile("c", "claude"),
    ];
    expect(pickerCredentialProfiles(profiles, {}, null)).toEqual(profiles);
  });
});

describe("Automatic effort levels", () => {
  const lowOnly: ModelOption = {
    provider: "claude-sdk",
    id: "sonnet",
    name: "Sonnet",
    reasoning: true,
    supportedThinkingLevels: ["off", "low"],
    contextWindow: 200_000,
  };
  const highToo: ModelOption = {
    ...lowOnly,
    supportedThinkingLevels: ["high", "low", "xhigh"],
  };
  const account = (id: string, enterprise = false) =>
    ({
      id,
      name: id,
      provider: "claude",
      enabled: true,
      enterprise,
    }) as CredentialProfileSummary;

  it("offers every effort any contributing account can run, in ladder order", () => {
    const [merged] = automaticModels([account("a"), account("b")], {
      a: [lowOnly],
      b: [highToo],
    });
    expect(merged?.supportedThinkingLevels).toEqual([
      "off",
      "low",
      "high",
      "xhigh",
    ]);
  });

  it("merges only accounts Automatic may use", () => {
    const [merged] = automaticModels(
      [account("a", true), account("b")],
      { a: [lowOnly], b: [highToo] },
      { requiresEnterprise: true },
    );
    expect(merged?.supportedThinkingLevels).toEqual(["off", "low"]);
  });

  it("merges a slot's Automatic option the same way and leaves explicit options alone", () => {
    const explicit: AccountModelOption[] = [
      { ...lowOnly, credentialProfileId: "a", accountName: "A" },
      { ...highToo, credentialProfileId: "b", accountName: "B" },
      {
        ...lowOnly,
        supportedThinkingLevels: ["max"],
        credentialProfileId: "old",
        accountName: "Old",
        accountDisabled: true,
      },
    ];
    const options = slotModelOptions(explicit);
    const automatic = options.filter(isAutomaticModelOption);
    expect(automatic).toHaveLength(1);
    expect(automatic[0]?.supportedThinkingLevels).toEqual([
      "off",
      "low",
      "high",
      "xhigh",
    ]);
    expect(options.slice(1)).toEqual(explicit);
  });
});

describe("Automatic preview hint", () => {
  const profiles = [{ id: "work", name: "Work" }] as CredentialProfileSummary[];

  it("does not give a stale unavailable slot an account label", () => {
    expect(
      automaticPreviewHint({ profileId: "work" }, profiles, "antigravity"),
    ).toEqual({
      text: "Antigravity is not available in Pandeck yet.",
      warning: true,
    });
  });

  it("shows the limited fallback's time and optional model", () => {
    const hint = automaticPreviewHint(
      {
        profileId: "work",
        degraded: "no-eligible-account",
        limited: { until: Date.now() + 60_000, model: "opus" },
      },
      profiles,
      "claude-sdk",
    );
    expect(hint).toMatchObject({
      warning: true,
      text: expect.stringContaining("Limited until "),
    });
    expect(hint?.text).toContain("for opus");
    expect(hint?.text).toContain("“Work”");
  });

  it("names a clean pick and flags degraded ones", () => {
    expect(
      automaticPreviewHint({ profileId: "work" }, profiles, "claude-sdk"),
    ).toEqual({
      text: "Automatic runs this on “Work” right now.",
      warning: false,
    });
    expect(
      automaticPreviewHint(
        { profileId: "work", degraded: "no-eligible-account" },
        profiles,
        "claude-sdk",
      ),
    ).toMatchObject({
      warning: true,
      text: expect.stringContaining("(login, limits or model/effort)"),
    });
    expect(
      automaticPreviewHint(
        { profileId: null, degraded: "no-enabled-account" },
        profiles,
        "claude-sdk",
      )?.text,
    ).toBe("No enabled Claude account.");
    expect(
      automaticPreviewHint(
        { profileId: null, degraded: "no-enterprise-account" },
        profiles,
        "openai-codex",
      )?.text,
    ).toBe("No enabled enterprise OpenAI account.");
    expect(
      automaticPreviewHint(
        { profileId: null, degraded: "model-unavailable" },
        profiles,
        "claude-sdk",
      ),
    ).toEqual({
      text: "No Claude account can run this model. Refresh the model list or sign in again to retry.",
      warning: true,
    });
  });
});

describe("account metadata PATCH", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("patches only the enterprise flag of the account", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ profile: { id: "work", enterprise: true } }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    );
    vi.stubGlobal("fetch", fetchMock);
    const profile = await setCredentialProfileEnterprise("work", true);
    expect(profile).toMatchObject({ enterprise: true });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toMatch(/\/api\/credential-profiles\/work$/);
    expect(init.method).toBe("PATCH");
    expect(JSON.parse(init.body as string)).toEqual({ enterprise: true });
  });

  it("accepts a confirmed rename even if the mirror has no summary", async () => {
    vi.stubGlobal("fetch", async () => Response.json({ profile: null }));
    await expect(
      renameCredentialProfile("work", "Renamed"),
    ).resolves.toBeNull();
  });
});
