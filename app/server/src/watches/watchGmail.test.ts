import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A configured OAuth client, so the local path really refreshes and the
// oracle's positive control can see it (`test/googleUseOracle.ts`).
const OAUTH = vi.hoisted(() => ({
  id: "test-client",
  value: "test-client-value",
}));
vi.mock("../config.ts", async (importActual) => ({
  ...(await importActual<typeof import("../config.ts")>()),
  GOOGLE_OAUTH_CLIENT_ID: OAUTH.id,
  GOOGLE_OAUTH_CLIENT_SECRET: OAUTH.value,
}));

const { DATA_DIR } = await import("../config.ts");
const { ensureGoogleAccessToken, getGoogleToolConfig, updateGoogleSettings } =
  await import("../googleSettings.ts");
const { installRemoteIntegrationPort } =
  await import("../remoteIntegrations.ts");
const { applyListing, markDisconnected } = await import("../remoteTools.ts");
const { localGmailWatchBinding, gatewayGmailWatchBinding } =
  await import("../gmailWatchRead.ts");
const { installGmailWatchPort } = await import("./gmailWatchPort.ts");
const { checkGmailWatchThread, identifyGmailWatch } =
  await import("./watchGmail.ts");
const {
  assertNoLocalGoogleUse,
  clearGoogleCredential,
  observeGoogleUse,
  seedStaleGoogleCredential,
} = await import("../test/googleUseOracle.ts");
type GmailWatchAnswer = import("../gmailWatchContract.ts").GmailWatchAnswer;
type GmailWatchRequest = import("../gmailWatchContract.ts").GmailWatchRequest;

const sentinel = (...parts: string[]) =>
  ["FAKE", "GMAIL", "WATCH", ...parts, "SENTINEL"].join("-");
const REFRESH = sentinel("REFRESH");
const ACCESS = sentinel("ACCESS");
const REFRESHED = sentinel("ACCESS", "REFRESHED");
const CANARY = "PRIVATE-CANARY-provider-9";
const ME = "me@example.com";
const THREAD = "18c0ffee";
const googleFile = () => join(DATA_DIR, "settings", "google.json");
const local = (refreshToken = REFRESH, email = ME) =>
  localGmailWatchBinding({ clientId: OAUTH.id, refreshToken, email });

function seed(patch: Record<string, unknown> = {}): void {
  mkdirSync(join(DATA_DIR, "settings"), { recursive: true });
  writeFileSync(
    googleFile(),
    JSON.stringify({
      enabled: true,
      accountEmail: ME,
      refreshToken: REFRESH,
      accessToken: ACCESS,
      accessTokenExpiresAt: Date.now() + 3_600_000,
      grantedScopes: ["https://www.googleapis.com/auth/gmail.modify"],
      ...patch,
    }),
  );
}

type Route = "token" | "profile" | "thread";
type Seen = { route: Route; url: string; auth: string | null; body?: string };

function fakeGoogle(
  answers: Partial<
    Record<Route, (Response | ((seen: Seen) => Response | Promise<Response>))[]>
  >,
): Seen[] {
  const seen: Seen[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    const route: Route = url.startsWith("https://oauth2.googleapis.com/token")
      ? "token"
      : url.endsWith("/users/me/profile")
        ? "profile"
        : "thread";
    const call: Seen = {
      route,
      url,
      auth: new Headers(init.headers).get("authorization"),
      ...(init.body ? { body: String(init.body) } : {}),
    };
    seen.push(call);
    const answer = answers[route]?.shift();
    if (!answer) throw new Error(`Unexpected synthetic Google call: ${route}`);
    return typeof answer === "function" ? answer(call) : answer;
  });
  return seen;
}

const profile = (email = ME) => Response.json({ emailAddress: email });
const threadJson = () =>
  Response.json({
    id: THREAD,
    snippet: CANARY,
    messages: [
      {
        id: "old",
        labelIds: ["INBOX"],
        payload: { headers: [{ name: "From", value: "boss@example.com" }] },
      },
      {
        id: "mine",
        labelIds: ["SENT"],
        payload: { headers: [{ name: "From", value: ME }] },
      },
      {
        id: "archived",
        payload: {
          headers: [{ name: "From", value: `"${CANARY}" <Boss@Example.com>` }],
        },
      },
    ],
  });

beforeEach(() => seed());
afterEach(() => {
  clearGoogleCredential();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("local Gmail Watch reads", () => {
  it("discovers the pin from Gmail's profile, then reads the thread with the same bearer", async () => {
    const seen = fakeGoogle({
      profile: [profile(), profile()],
      thread: [threadJson()],
    });
    const identity = await identifyGmailWatch();
    expect(identity.binding).toEqual(local());
    expect(identity.isCurrent()).toBe(true);
    const check = await checkGmailWatchThread({
      expected: identity.binding,
      thread: { threadId: THREAD, sender: "boss@example.com" },
    });
    expect(check.messages).toEqual([
      { id: "old", qualifies: true },
      { id: "mine", qualifies: false },
      { id: "archived", qualifies: true },
    ]);
    expect(check.sender).toBe("boss@example.com");
    expect(check.isCurrent()).toBe(true);
    expect(seen.map((s) => [s.route, s.auth])).toEqual([
      ["profile", `Bearer ${ACCESS}`],
      ["profile", `Bearer ${ACCESS}`],
      ["thread", `Bearer ${ACCESS}`],
    ]);
    expect(seen[2]?.url).toContain("metadataHeaders=From");
    expect(JSON.stringify(check)).not.toContain(CANARY);
    expect(JSON.stringify(check)).not.toContain(REFRESH);
  });

  it("a baseline omits the sender even for a filtered Watch and selects only Date", async () => {
    const seen = fakeGoogle({ profile: [profile()], thread: [threadJson()] });
    const check = await checkGmailWatchThread({
      expected: local(),
      thread: { threadId: THREAD },
    });
    expect(check).not.toHaveProperty("sender");
    expect(check.messages.map((m) => m.id)).toEqual([
      "old",
      "mine",
      "archived",
    ]);
    expect(seen[1]?.url).toBe(
      `https://gmail.googleapis.com/gmail/v1/users/me/threads/${THREAD}?format=metadata&metadataHeaders=Date`,
    );
  });

  it("an ordinary refresh works across checks and keeps earlier results current", async () => {
    const first =
      (fakeGoogle({ profile: [profile()] }), await identifyGmailWatch());
    seed({ accessTokenExpiresAt: Date.now() - 60_000 });
    // A seed is a grant-preserving file write here: it bumps no generation.
    const seen = fakeGoogle({
      token: [Response.json({ access_token: REFRESHED, expires_in: 3600 })],
      profile: [profile(), profile()],
      thread: [threadJson(), threadJson()],
    });
    const a = await checkGmailWatchThread({
      expected: first.binding,
      thread: { threadId: THREAD },
    });
    const b = await checkGmailWatchThread({
      expected: first.binding,
      thread: { threadId: THREAD },
    });
    expect(seen.map((s) => [s.route, s.auth])).toEqual([
      ["token", null],
      ["profile", `Bearer ${REFRESHED}`],
      ["thread", `Bearer ${REFRESHED}`],
      ["profile", `Bearer ${REFRESHED}`],
      ["thread", `Bearer ${REFRESHED}`],
    ]);
    expect(seen[0]?.body).toContain("grant_type=refresh_token");
    expect(JSON.parse(readFileSync(googleFile(), "utf8")).accessToken).toBe(
      REFRESHED,
    );
    expect([first.isCurrent(), a.isCurrent(), b.isCurrent()]).toEqual([
      true,
      true,
      true,
    ]);
  });

  it("requires an actual Gmail grant, not a requested scope, and a refresh that narrows it ends the pin's reads", async () => {
    seed({
      grantedScopes: ["https://www.googleapis.com/auth/calendar.readonly"],
    });
    let seen = fakeGoogle({});
    await expect(identifyGmailWatch()).rejects.toMatchObject({ code: "scope" });
    expect(seen).toEqual([]);
    seed({ grantedScopes: ["https://www.googleapis.com/auth/gmail.readonly"] });
    seen = fakeGoogle({ profile: [profile()] });
    const first = await identifyGmailWatch();
    expect(first.binding).toEqual(local());
    seed({
      grantedScopes: ["https://www.googleapis.com/auth/gmail.readonly"],
      accessTokenExpiresAt: Date.now() - 60_000,
    });
    seen = fakeGoogle({
      token: [
        Response.json({
          access_token: REFRESHED,
          expires_in: 3600,
          scope: "https://www.googleapis.com/auth/calendar.readonly",
        }),
      ],
    });
    await expect(
      checkGmailWatchThread({
        expected: first.binding,
        thread: { threadId: THREAD },
      }),
    ).rejects.toMatchObject({ code: "scope" });
    expect(seen.map((s) => s.route)).toEqual(["token"]);
    expect(first.isCurrent()).toBe(false);
  });

  it("a different grant with the same address, or a different mailbox behind the same cached address, is refused before the thread", async () => {
    let seen = fakeGoogle({ profile: [profile()] });
    await expect(
      checkGmailWatchThread({
        expected: local(sentinel("OTHER", "REFRESH")),
        thread: { threadId: THREAD },
      }),
    ).rejects.toMatchObject({ code: "identity_changed" });
    expect(seen.map((s) => s.route)).toEqual(["profile"]);
    // The file still says me@; the bearer reads another mailbox.
    seen = fakeGoogle({ profile: [profile("someone.else@example.com")] });
    await expect(
      checkGmailWatchThread({
        expected: local(),
        thread: { threadId: THREAD },
      }),
    ).rejects.toMatchObject({ code: "identity_changed" });
    expect(seen.map((s) => s.route)).toEqual(["profile"]);
    // A gateway pin cannot be read locally.
    seen = fakeGoogle({});
    await expect(
      checkGmailWatchThread({
        expected: gatewayGmailWatchBinding("s"),
        thread: { threadId: THREAD },
      }),
    ).rejects.toMatchObject({ code: "identity_changed" });
    expect(seen).toEqual([]);
  });

  it("a refresh displaced by a grant change cannot read the old grant's mailbox", async () => {
    seed({ accessTokenExpiresAt: Date.now() - 60_000 });
    const seen = fakeGoogle({
      token: [
        () => {
          updateGoogleSettings({ clearTokens: true });
          seed({ refreshToken: sentinel("NEW", "REFRESH") });
          return Response.json({ access_token: REFRESHED, expires_in: 3600 });
        },
      ],
    });
    await expect(
      checkGmailWatchThread({
        expected: local(),
        thread: { threadId: THREAD },
      }),
    ).rejects.toMatchObject({ code: "identity_changed" });
    expect(seen.map((s) => s.route)).toEqual(["token"]);
  });

  it("a disconnect and restore of the same grant invalidates results in flight and after return", async () => {
    let restoreDuringRead = true;
    const seen = fakeGoogle({
      profile: [profile(), profile(), profile()],
      thread: [
        () => {
          if (restoreDuringRead) {
            const bytes = readFileSync(googleFile());
            updateGoogleSettings({ clearTokens: true });
            writeFileSync(googleFile(), bytes);
          }
          return threadJson();
        },
        threadJson(),
      ],
    });
    await expect(
      checkGmailWatchThread({
        expected: local(),
        thread: { threadId: THREAD },
      }),
    ).rejects.toMatchObject({ code: "identity_changed" });
    restoreDuringRead = false;
    const done = await checkGmailWatchThread({
      expected: local(),
      thread: { threadId: THREAD },
    });
    expect(done.isCurrent()).toBe(true);
    const bytes = readFileSync(googleFile());
    updateGoogleSettings({ clearTokens: true });
    writeFileSync(googleFile(), bytes);
    // The synchronous check after return sees the change and never recovers.
    expect(done.isCurrent()).toBe(false);
    expect(done.isCurrent()).toBe(false);
    // A fresh operation under the restored grant proves it again.
    const again = await identifyGmailWatch({ expected: local() });
    expect(again.isCurrent()).toBe(true);
    expect(seen.map((s) => s.route)).toEqual([
      "profile",
      "thread",
      "profile",
      "thread",
      "profile",
    ]);
  });

  it("invalid input, no demand, cancellation, disabled and disconnected read nothing", async () => {
    const seen = fakeGoogle({});
    const expected = local();
    for (const thread of [
      { threadId: "a/b" },
      { threadId: THREAD, sender: "Boss <boss@example.com>" },
      { threadId: THREAD, sender: "Boss@example.com" },
      { threadId: THREAD, sender: "a@example.com, b@example.com" },
    ])
      await expect(
        checkGmailWatchThread({ expected, thread }),
      ).rejects.toMatchObject({ code: "invalid" });
    await expect(
      checkGmailWatchThread({
        expected: { mode: "local", digest: "x" },
        thread: { threadId: THREAD },
      }),
    ).rejects.toMatchObject({ code: "invalid" });
    await expect(
      checkGmailWatchThread({
        expected,
        thread: { threadId: THREAD },
        demand: () => false,
      }),
    ).rejects.toMatchObject({ code: "cancelled" });
    const abort = new AbortController();
    abort.abort();
    await expect(
      identifyGmailWatch({ signal: abort.signal }),
    ).rejects.toMatchObject({ code: "cancelled" });
    seed({ enabled: false });
    await expect(identifyGmailWatch()).rejects.toMatchObject({
      code: "disabled",
    });
    seed({ refreshToken: "" });
    await expect(identifyGmailWatch()).rejects.toMatchObject({
      code: "not_connected",
    });
    expect(seen).toEqual([]);
  });

  it("demand lost while waiting stops before the next dispatch", async () => {
    let wanted = true;
    const seen = fakeGoogle({
      profile: [
        () => {
          wanted = false;
          return profile();
        },
      ],
    });
    await expect(
      checkGmailWatchThread({
        expected: local(),
        thread: { threadId: THREAD },
        demand: () => wanted,
      }),
    ).rejects.toMatchObject({ code: "cancelled" });
    expect(seen.map((s) => s.route)).toEqual(["profile"]);
  });

  it("maps the token endpoint and Gmail failures to fixed codes without provider text", async () => {
    seed({ accessTokenExpiresAt: 0 });
    fakeGoogle({
      token: [
        new Response(
          JSON.stringify({ error: "invalid_grant", error_description: CANARY }),
          { status: 400 },
        ),
      ],
    });
    const rejected = (await identifyGmailWatch().then(
      () => undefined,
      (e: unknown) => e,
    )) as Error & { code: string };
    expect(rejected).toMatchObject({ code: "rejected" });
    expect(rejected.message).not.toContain(CANARY);
    seed();
    fakeGoogle({
      profile: [profile()],
      thread: [
        new Response(CANARY, { status: 429, headers: { "retry-after": "90" } }),
      ],
    });
    await expect(
      checkGmailWatchThread({
        expected: local(),
        thread: { threadId: THREAD },
      }),
    ).rejects.toMatchObject({ code: "rate_limited", retryAfterSeconds: 90 });
  });

  it("bounds an operation at 60 s, answers cancelled for the caller's abort, and allows four at once", async () => {
    const signals: AbortSignal[] = [];
    vi.stubGlobal(
      "fetch",
      (_url: string, init: RequestInit) =>
        new Promise<Response>(() => {
          signals.push(init.signal as AbortSignal);
        }),
    );
    const deadline = new AbortController();
    const timer = vi
      .spyOn(AbortSignal, "timeout")
      .mockReturnValueOnce(deadline.signal);
    const timing = identifyGmailWatch();
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    expect(timer).toHaveBeenCalledWith(60_000);
    deadline.abort();
    await expect(timing).rejects.toMatchObject({ code: "timeout" });
    expect(signals[0]?.aborted).toBe(true);
    timer.mockRestore();
    const abort = new AbortController();
    const running = [0, 1, 2, 3].map(() =>
      identifyGmailWatch({ signal: abort.signal }),
    );
    await vi.waitFor(() => expect(signals).toHaveLength(5));
    await expect(identifyGmailWatch()).rejects.toMatchObject({ code: "busy" });
    abort.abort();
    for (const op of running)
      await expect(op).rejects.toMatchObject({ code: "cancelled" });
    expect(signals.slice(1).every((s) => s.aborted)).toBe(true);
  });
});

describe("local bearer and Gmail permission freshness", () => {
  const GMAIL_READONLY = "https://www.googleapis.com/auth/gmail.readonly";
  const GMAIL_MODIFY = "https://www.googleapis.com/auth/gmail.modify";
  const CALENDAR = "https://www.googleapis.com/auth/calendar.readonly";
  let clock = 0;
  let issued = 0;
  /** One token endpoint answer; each issues a new bearer. */
  const token =
    (expiresIn = 3600, scope = GMAIL_READONLY) =>
    () =>
      Response.json({
        access_token: sentinel("ACCESS", "ISSUED", String(++issued)),
        expires_in: expiresIn,
        scope,
      });
  /** Another same-grant refresh, as a concurrent tool call would run it. */
  const refreshNow = () =>
    ensureGoogleAccessToken({
      ...getGoogleToolConfig(),
      accessTokenExpiresAt: 0,
    });
  /** The outcome and every request sent; spare answers expose a stray GET. */
  const run = async (promise: Promise<unknown>, seen: Seen[]) => ({
    outcome: await promise.then(
      () => "accepted",
      (error: { code?: string }) => error.code ?? "unexpected",
    ),
    routes: seen.map((s) => s.route),
  });
  const read = () =>
    checkGmailWatchThread({ expected: local(), thread: { threadId: THREAD } });
  const expired = () => seed({ accessTokenExpiresAt: clock - 1000 });
  const later = (ms: number, answer: () => Response) => () => {
    clock += ms;
    return answer();
  };
  const afterRefresh =
    (answer: () => Response, refreshes = 1) =>
    async () => {
      for (let i = 0; i < refreshes; i++) await refreshNow();
      return answer();
    };

  beforeEach(() => {
    clock = Date.UTC(2026, 0, 5, 9);
    issued = 0;
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    seed({ grantedScopes: [GMAIL_READONLY] });
  });

  it("never uses a refresh answer that is already expired, not even for identity", async () => {
    expired();
    const seen = fakeGoogle({ token: [token(-1)], profile: [profile()] });
    expect(await run(identifyGmailWatch(), seen)).toEqual({
      outcome: "unavailable",
      routes: ["token"],
    });
  });

  it("stops before the thread when the bearer expires while the profile is out", async () => {
    expired();
    const seen = fakeGoogle({
      token: [token(5)],
      profile: [later(5000, profile)],
      thread: [threadJson()],
    });
    expect(await run(read(), seen)).toEqual({
      outcome: "unavailable",
      routes: ["token", "profile"],
    });
  });

  it("refuses final acceptance when the bearer expires while the thread is out", async () => {
    expired();
    const seen = fakeGoogle({
      token: [token(5)],
      profile: [profile()],
      thread: [later(5000, threadJson)],
    });
    expect(await run(read(), seen)).toEqual({
      outcome: "unavailable",
      routes: ["token", "profile", "thread"],
    });
  });

  it("does not send the thread GET with a bearer replaced while the profile is out", async () => {
    const seen = fakeGoogle({
      token: [token()],
      profile: [afterRefresh(profile)],
      thread: [threadJson()],
    });
    expect(await run(read(), seen)).toEqual({
      outcome: "unavailable",
      routes: ["profile", "token"],
    });
  });

  it("refuses final acceptance when the bearer is replaced while the thread is out", async () => {
    const seen = fakeGoogle({
      token: [token()],
      profile: [profile()],
      thread: [afterRefresh(threadJson)],
    });
    expect(await run(read(), seen)).toEqual({
      outcome: "unavailable",
      routes: ["profile", "thread", "token"],
    });
  });

  it("an identity-only read is refused when its bearer is replaced or expires while the profile is out", async () => {
    let seen = fakeGoogle({
      token: [token()],
      profile: [afterRefresh(profile)],
    });
    expect(await run(identifyGmailWatch(), seen)).toEqual({
      outcome: "unavailable",
      routes: ["profile", "token"],
    });
    expired();
    seen = fakeGoogle({ token: [token(5)], profile: [later(5000, profile)] });
    expect(await run(identifyGmailWatch(), seen)).toEqual({
      outcome: "unavailable",
      routes: ["token", "profile"],
    });
  });

  it("a Gmail-preserving refresh or a later expiry between operations keeps completed proof current, and the next read uses the new bearer", async () => {
    const seen = fakeGoogle({
      profile: [profile(), profile()],
      token: [
        token(),
        token(3600, `${GMAIL_MODIFY} ${CALENDAR}`),
        token(3600, GMAIL_READONLY),
      ],
      thread: [threadJson()],
    });
    const proof = await identifyGmailWatch();
    await refreshNow();
    expect(proof.isCurrent()).toBe(true);
    const check = await checkGmailWatchThread({
      expected: proof.binding,
      thread: { threadId: THREAD },
    });
    // Readonly to modify and back is still Gmail; other scopes do not matter.
    await refreshNow();
    await refreshNow();
    clock += 2 * 3_600_000;
    expect([proof.isCurrent(), check.isCurrent()]).toEqual([true, true]);
    const issued1 = `Bearer ${sentinel("ACCESS", "ISSUED", "1")}`;
    expect(seen.map((s) => [s.route, s.auth])).toEqual([
      ["profile", `Bearer ${ACCESS}`],
      ["token", null],
      ["profile", issued1],
      ["thread", issued1],
      ["token", null],
      ["token", null],
    ]);
  });

  it("Gmail lost and restored by same-grant refreshes while the profile is out stops the read", async () => {
    const seen = fakeGoogle({
      token: [token(3600, CALENDAR), token(3600, GMAIL_READONLY)],
      profile: [afterRefresh(profile, 2)],
      thread: [threadJson()],
    });
    // identity_changed, not unavailable: the loss itself is recorded.
    expect(await run(read(), seen)).toEqual({
      outcome: "identity_changed",
      routes: ["profile", "token", "token"],
    });
  });

  it("Gmail lost and restored after return makes completed proof stale, with no isCurrent call in between", async () => {
    const seen = fakeGoogle({
      profile: [profile(), profile()],
      token: [token(3600, CALENDAR), token(3600, GMAIL_READONLY)],
    });
    const proof = await identifyGmailWatch();
    await refreshNow();
    await refreshNow();
    expect(proof.isCurrent()).toBe(false);
    // The restored grant proves itself again on the next operation.
    expect((await identifyGmailWatch()).isCurrent()).toBe(true);
    expect(seen.map((s) => s.route)).toEqual([
      "profile",
      "token",
      "token",
      "profile",
    ]);
  });
});

describe("gateway Gmail Watch reads", () => {
  const offer = {
    name: "google_gmail_read",
    product: "google",
    actionKey: "google:read",
    effect: "read",
    description: "Read Gmail",
    inputSchema: { type: "object" },
  } as const;
  const binding = gatewayGmailWatchBinding(sentinel("SUB"));
  const thread = { threadId: THREAD, sender: "boss@example.com" };
  const threadResult = {
    kind: "thread" as const,
    binding,
    ...thread,
    messages: [{ id: "m1", qualifies: true }],
  };

  function gateway(
    answers: (
      | GmailWatchAnswer
      | ((r: GmailWatchRequest) => GmailWatchAnswer | Promise<GmailWatchAnswer>)
    )[],
    peer: object | "unsupported" = {},
  ) {
    const install = installRemoteIntegrationPort({
      status: async () => ({ connected: false }),
      set: async () => ({ connected: false }),
      clear: async () => {},
    });
    const call = vi.fn(
      async (
        _peer: object,
        request: GmailWatchRequest,
        _signal: AbortSignal,
      ) => {
        const answer = answers.shift();
        if (!answer) throw new Error("Unexpected gateway call");
        return typeof answer === "function" ? answer(request) : answer;
      },
    );
    const unport = installGmailWatchPort({ peer: () => peer, call });
    applyListing([offer]);
    return {
      call,
      peer,
      close() {
        unport();
        install();
        markDisconnected();
      },
    };
  }

  it("uses only the gateway: no local refresh, profile, request or write, even with a stale local grant", async () => {
    // Positive control: outside client mode the same stale grant is used.
    seedStaleGoogleCredential();
    const control = await observeGoogleUse(() => identifyGmailWatch());
    expect(control.googleRequests[0]).toMatch(
      /^POST https:\/\/oauth2\.googleapis\.com\/token/,
    );
    seedStaleGoogleCredential();
    const g = gateway([
      { ok: true, result: { kind: "identity", binding } },
      { ok: true, result: threadResult },
    ]);
    try {
      const use = await observeGoogleUse(async () => {
        const identity = await identifyGmailWatch();
        const check = await checkGmailWatchThread({
          expected: identity.binding,
          thread,
        });
        return { identity, check };
      });
      assertNoLocalGoogleUse(use);
      expect(use.requests).toEqual([]);
      expect(use.outcome.ok).toBe(true);
      if (!use.outcome.ok) return;
      expect(use.outcome.value.identity.binding).toEqual(binding);
      expect(use.outcome.value.check.messages).toEqual([
        { id: "m1", qualifies: true },
      ]);
      expect(use.outcome.value.check.isCurrent()).toBe(true);
      expect(g.call.mock.calls).toEqual([
        [g.peer, { kind: "identity" }, expect.any(AbortSignal)],
        [
          g.peer,
          { kind: "thread", binding, ...thread },
          expect.any(AbortSignal),
        ],
      ]);
    } finally {
      g.close();
    }
  });

  it("refuses an old peer, an unlisted read or a local pin without dispatch", async () => {
    const old = gateway([], "unsupported");
    try {
      await expect(identifyGmailWatch()).rejects.toMatchObject({
        code: "unsupported",
      });
      expect(old.call).not.toHaveBeenCalled();
    } finally {
      old.close();
    }
    const g = gateway([]);
    try {
      applyListing([]);
      await expect(identifyGmailWatch()).rejects.toMatchObject({
        code: "not_allowed",
      });
      applyListing([offer]);
      await expect(
        checkGmailWatchThread({ expected: local(), thread }),
      ).rejects.toMatchObject({ code: "identity_changed" });
      expect(g.call).not.toHaveBeenCalled();
    } finally {
      g.close();
    }
  });

  it("requires a corresponding answer, the saved pin and a current link, listing and setting", async () => {
    const other = gatewayGmailWatchBinding(sentinel("OTHER"));
    const g = gateway([
      { ok: true, result: { kind: "identity", binding: other } },
      { ok: true, result: { ...threadResult, threadId: "other" } },
      { ok: true, result: { ...threadResult, sender: undefined } as never },
      {
        ok: true,
        result: { kind: "identity", binding: { ...binding, mode: "local" } },
      },
      () => {
        applyListing([]);
        return { ok: true, result: threadResult };
      },
      () => {
        updateGoogleSettings({ enabled: false });
        return { ok: true, result: threadResult };
      },
    ]);
    try {
      await expect(
        identifyGmailWatch({ expected: binding }),
      ).rejects.toMatchObject({ code: "identity_changed" });
      await expect(
        checkGmailWatchThread({ expected: binding, thread }),
      ).rejects.toMatchObject({ code: "invalid_answer" });
      await expect(
        checkGmailWatchThread({ expected: binding, thread }),
      ).rejects.toMatchObject({ code: "invalid_answer" });
      await expect(identifyGmailWatch()).rejects.toMatchObject({
        code: "invalid_answer",
      });
      await expect(
        checkGmailWatchThread({ expected: binding, thread }),
      ).rejects.toMatchObject({ code: "identity_changed" });
      applyListing([offer]);
      await expect(
        checkGmailWatchThread({ expected: binding, thread }),
      ).rejects.toMatchObject({ code: "identity_changed" });
      expect(g.call).toHaveBeenCalledTimes(6);
    } finally {
      g.close();
    }
  });

  it("passes closed failures with retry, and a finished result goes stale when the listing changes", async () => {
    const g = gateway([
      { ok: false, code: "rate_limited", retryAfterSeconds: 30 },
      { ok: false, code: "not_connected" },
      { ok: true, result: threadResult },
      { ok: false, code: "unavailable", message: CANARY } as never,
    ]);
    try {
      await expect(
        checkGmailWatchThread({ expected: binding, thread }),
      ).rejects.toMatchObject({
        code: "rate_limited",
        retryAfterSeconds: 30,
      });
      await expect(
        checkGmailWatchThread({ expected: binding, thread }),
      ).rejects.toMatchObject({ code: "not_connected" });
      const done = await checkGmailWatchThread({ expected: binding, thread });
      expect(done.isCurrent()).toBe(true);
      applyListing([]);
      expect(done.isCurrent()).toBe(false);
      applyListing([offer]);
      expect(done.isCurrent()).toBe(false);
      const bad = (await checkGmailWatchThread({
        expected: binding,
        thread,
      }).then(
        () => undefined,
        (e: unknown) => e,
      )) as Error & { code: string };
      expect(bad.code).toBe("invalid_answer");
      expect(bad.message).not.toContain(CANARY);
    } finally {
      g.close();
    }
  });
});
