/**
 * Task-1368 AC17 (RV-1368-02): a 401 after the gateway renewed a login is
 * transient, never a dead login. A real in-process link, health store and
 * usage cache; a Claude and a Codex account, each fake-expired; token hosts
 * that renew, and upstreams that answer 401 to every renewed token. The
 * sibling: a renewal answered `invalid_grant` is the gateway's needs-login.
 * Every upstream and token host is a fake; `fetch` answers anything off
 * loopback itself.
 *
 * Each test runs its own link and gateway, and closes them after it. The close
 * aborts and awaits every renewal still in flight. Without it, the first
 * test's forced renewal could reach a token host after the sibling had turned
 * it to `invalid_grant` and leave a third needs-login. Checks wait for the
 * renewal outcomes the gateway logs, never for elapsed time.
 */
import assert from "node:assert/strict";
import {
  closeSync,
  fstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerResponse } from "node:http";
import {
  afterAll,
  afterEach,
  beforeEach,
  onTestFinished,
  test,
  vi,
} from "vitest";

vi.mock("./accountHealth.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./accountHealth.ts")>();
  return {
    ...actual,
    reportAccountUsageFailure: vi.fn(actual.reportAccountUsageFailure),
  };
});

const CODEX_TOKEN_URL = "https://auth.openai.com/oauth/token";
const CODEX_MODEL_ID = "gpt-5.6-luna";
// Synthetic fixture values; none is a real credential.
const FAKE_ACCOUNT = "acct-renewed-unauthorized";
const CLAUDE_RENEWED = "fake-ac17-claude-renewed";
const CODEX_RENEWED = "renewed-ac17";

function fakeJwt(tag: string): string {
  const part = (value: object): string =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${part({ alg: "none" })}.${part({
    tag,
    "https://api.openai.com/auth": { chatgpt_account_id: FAKE_ACCOUNT },
  })}.sig`;
}

/** Whether the token hosts renew or reject with `invalid_grant`. */
let renews = true;
let codexRenewals = 0;
const realFetch = globalThis.fetch;
vi.stubGlobal(
  "fetch",
  async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(
      typeof input === "string" || input instanceof URL ? input : input.url,
    );
    if (url.hostname === "127.0.0.1") return realFetch(input, init);
    if (url.href !== CODEX_TOKEN_URL)
      return new Response("{}", { status: 404 });
    codexRenewals += 1;
    return renews
      ? Response.json({
          access_token: fakeJwt(`${CODEX_RENEWED}-${codexRenewals}`),
          refresh_token: `fake-ac17-codex-refresh-${codexRenewals}`,
          expires_in: 3600,
        })
      : Response.json({ error: "invalid_grant" }, { status: 400 });
  },
);

const health = await import("./accountHealth.ts");
const { analyzeProviderError, loginEnded, runFailureFacts } =
  await import("./providerErrors.ts");
const profiles = await import("./credentialProfiles.ts");
const { rotatingClaudeTokens, startFakeUpstreams } =
  await import("./test/gatewayFixtures.ts");
const { startGatewayLink } = await import("./gatewayLink.ts");
const { followGatewayCredentialStatuses } = await import("./gatewayHealth.ts");
const { renewCodexCredential } = await import("./piSdk/codexRenewal.ts");
const { runPiOneShot } = await import("./piSdk/oneShot.ts");
const { readUsageSnapshot, resetUsageCacheForTests } =
  await import("./usageCache.ts");

/** Every bearer an upstream saw. */
const bearers: string[] = [];
const unauthorized = (
  seen: { headers: Record<string, string | string[] | undefined> },
  res: ServerResponse,
): void => {
  bearers.push(String(seen.headers.authorization));
  res.writeHead(401, { "content-type": "application/json" });
  res.end(
    JSON.stringify({
      type: "error",
      error: { type: "authentication_error", message: "Invalid bearer token" },
    }),
  );
};
/** Issues `-access-1`, `-access-2`, …; a fresh one for each test. */
let claudeRenewal = rotatingClaudeTokens(CLAUDE_RENEWED);
const upstreams = await startFakeUpstreams({
  claude: unauthorized,
  codex: unauthorized,
  claudeToken: (seen, res) => {
    if (renews) return claudeRenewal(seen, res);
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "invalid_grant" }));
  },
});

const push = vi.fn(async () => {});
health.initializeAccountHealth({
  broadcast: () => {},
  push,
  profiles: profiles.listCredentialProfiles,
  hasCredential: profiles.credentialProfileHasCredential,
  subscribeChanges: profiles.subscribeCredentialProfileChanges,
  subscribeDeleted: profiles.subscribeCredentialProfileDeleted,
});

let link: ReturnType<typeof startGatewayLink>;
let stateRoot = "";
/** Every line this test's gateway logged. */
let lines: string[] = [];
/** Each re-checks the lines whenever one is logged. */
const lineWaiters = new Set<() => void>();
/** Every status this test's link reported, in order. */
let reported: [string, boolean][] = [];
let unfollow: () => void = () => {};

beforeEach(async () => {
  renews = true;
  codexRenewals = 0;
  claudeRenewal = rotatingClaudeTokens(CLAUDE_RENEWED);
  upstreams.reset();
  bearers.length = 0;
  push.mockClear();
  resetUsageCacheForTests();
  const logged: string[] = (lines = []);
  const statuses: [string, boolean][] = (reported = []);
  stateRoot = mkdtempSync(join(tmpdir(), "renewed401"));
  link = startGatewayLink({
    stateDir: join(stateRoot, "state"),
    port: 0,
    log: (line) => {
      logged.push(line);
      for (const wake of [...lineWaiters]) wake();
    },
    upstreams: upstreams.overrides,
    claudeTokenEndpoint: upstreams.tokenEndpoint,
    renewCodex: renewCodexCredential,
  });
  link.onCredentialStatus((id, needsLogin) => statuses.push([id, needsLogin]));
  assert.equal(await link.ready, true, logged.join("\n"));
  unfollow = followGatewayCredentialStatuses(link);
});
afterEach(async () => {
  unfollow();
  // Aborts and awaits the renewals in flight, each settled in its lane.
  await link.close();
  lineWaiters.clear();
  resetUsageCacheForTests();
  rmSync(stateRoot, { recursive: true, force: true });
});
afterAll(async () => {
  await upstreams.close();
  vi.unstubAllGlobals();
});

/** The renewal outcomes this test's gateway logged for a profile, in order. */
function renewalOutcomes(profileId: string): string[] {
  const prefix = `renewal ${profileId} `;
  return lines.flatMap((line) =>
    line.startsWith(prefix) ? [line.slice(line.indexOf(": ") + 2)] : [],
  );
}

/** Resolves once the gateway has logged `count` renewal outcomes for a profile. */
function renewalsSettled(profileId: string, count: number): Promise<string[]> {
  return new Promise((resolve) => {
    const check = (): void => {
      const outcomes = renewalOutcomes(profileId);
      if (outcomes.length < count) return;
      lineWaiters.delete(check);
      resolve(outcomes);
    };
    lineWaiters.add(check);
    check();
  });
}

const EXPIRED = Date.now() - 3_600_000;

function claudeAccount(name: string): { id: string; file: string } {
  const id = profiles.createCredentialProfile({ name, provider: "claude" }).id;
  const file = join(profiles.claudeConfigDir(id), ".credentials.json");
  writeFileSync(
    file,
    JSON.stringify({
      claudeAiOauth: {
        accessToken: `fake-ac17-claude-expired-${id}`,
        refreshToken: `fake-ac17-claude-refresh-${id}`,
        expiresAt: EXPIRED,
        subscriptionType: "max",
      },
    }),
  );
  return { id, file };
}

function codexAccount(name: string): { id: string; file: string } {
  const id = profiles.createCredentialProfile({
    name,
    provider: "openai-codex",
  }).id;
  const file = join(profiles.piAgentDir(id), "auth.json");
  writeFileSync(
    file,
    JSON.stringify({
      "openai-codex": {
        type: "oauth",
        access: fakeJwt(`expired-${id}`),
        refresh: `fake-ac17-codex-refresh-${id}`,
        expires: EXPIRED,
        accountId: FAKE_ACCOUNT,
      },
    }),
  );
  return { id, file };
}

/** A Codex one-shot on the server lease, through the gateway's pi port. */
async function codexOneShot(profileId: string): Promise<string> {
  const access = await link.serverAccess(profileId);
  const result = await runPiOneShot({
    model: {
      id: CODEX_MODEL_ID,
      name: CODEX_MODEL_ID,
      api: "openai-codex-responses",
      provider: "openai-codex",
      baseUrl: "https://chatgpt.com/backend-api",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 200_000,
      maxTokens: 32_000,
    } as Parameters<typeof runPiOneShot>[0]["model"],
    credentialProfileId: profileId,
    thinkingLevel: "off",
    systemPrompt: "system",
    prompt: "prompt",
    timeoutMs: 20_000,
    timeoutMessage: "The fixture timed out.",
    gateway: { baseUrl: link.gateway!.url, leaseToken: access.leaseToken },
  });
  // A pi turn reports its end in the result; success fails the proof.
  assert.equal(result.stopReason, "error", "the one-shot must fail");
  return result.errorMessage ?? "";
}

const state = (id: string) => health.readAccountHealth(id, true).state;

test("1368 AC17: a 401 on a renewed token is transient for both usage providers and the pi engine", async () => {
  const claude = claudeAccount("AC17 Claude");
  const codex = codexAccount("AC17 Codex");
  // Each original file stays open, so no later save can be handed its inode:
  // two renames in a row may otherwise end on the inode they started from.
  const originals = [claude, codex].map(({ file }) => {
    const fd = openSync(file, "r");
    onTestFinished(() => closeSync(fd));
    return { fd, text: readFileSync(file, "utf8") };
  });
  const usageFailure = vi.mocked(health.reportAccountUsageFailure);
  usageFailure.mockClear();

  await assert.rejects(
    readUsageSnapshot(claude.id, "claude", { force: true }),
    {
      message: "Claude did not accept the usage request.",
    },
  );
  await assert.rejects(
    readUsageSnapshot(codex.id, "openai-codex", { force: true }),
    { message: "OpenAI usage request failed (HTTP 401)." },
  );
  // Each request waited for its renewal; the upstream 401 then forced one
  // more of the token it rejected (`gateway/renewal.ts`). Both have settled
  // before anything below is read.
  for (const id of [claude.id, codex.id])
    assert.deepEqual(
      await renewalsSettled(id, 2),
      ["renewed", "renewed"],
      `${id} renewed, then renewed on the 401`,
    );
  assert.equal(upstreams.platform.length, 2, "Claude's token host, twice");
  assert.equal(codexRenewals, 2, "Codex's token host, twice");
  // Each save renamed a new file in: the original is unlinked, unchanged,
  // and the file holds the last token renewed.
  for (const [index, file] of [claude.file, codex.file].entries()) {
    const original = originals[index]!;
    const held = fstatSync(original.fd);
    assert.equal(held.nlink, 0, `${file} was replaced, never rewritten`);
    assert.notEqual(statSync(file).ino, held.ino);
    assert.equal(readFileSync(original.fd, "utf8"), original.text);
  }
  assert.equal(claudeAccessToken(claude.file), `${CLAUDE_RENEWED}-access-2`);
  assert.equal(codexAccessTag(codex.file), `${CODEX_RENEWED}-2`);
  // No upstream ever saw a token but a renewed one: each the first renewal's.
  assert.ok(
    bearers[0]?.startsWith("Bearer "),
    "Claude bearer uses Bearer scheme",
  );
  assert.deepEqual(bearers.map(bearerTag), [
    `${CLAUDE_RENEWED}-access-1`,
    `${CODEX_RENEWED}-1`,
  ]);
  assert.ok(
    usageFailure.mock.calls.some(
      ([id, text]) =>
        id === claude.id && text === "Claude did not accept the usage request.",
    ),
    "Claude's failure reached health",
  );

  // The pi engine on the same 401, reported as a run's failure is; it
  // spends the token the forced renewal saved.
  const text = await codexOneShot(codex.id);
  assert.equal(bearerTag(bearers.at(-1) ?? ""), `${CODEX_RENEWED}-2`);
  const facts = runFailureFacts(
    analyzeProviderError(text, { provider: "openai-codex", statusCode: 401 }),
  );
  health.reportAccountRunFailure(codex.id, facts, "openai-codex");
  assert.equal(loginEnded(facts, true), false);

  for (const id of [claude.id, codex.id]) {
    assert.notEqual(state(id), "needs-login", `${id} is not needs-login`);
    // The one-shot's 401 forced none: one forced renewal per 5 min.
    assert.deepEqual(renewalOutcomes(id), ["renewed", "renewed"]);
  }
  assert.equal(push.mock.calls.length, 0);
  assert.deepEqual(
    reported.filter(([, needsLogin]) => needsLogin),
    [],
    "the link never heard needsLogin:true",
  );
  assert.deepEqual(link.needsLoginProfiles(), []);
});

/** What a bearer names: a Claude access token, or a Codex JWT's tag. */
function bearerTag(bearer: string): string {
  const token = bearer.replace(/^Bearer /, "");
  return jwtTag(token) ?? token;
}

function jwtTag(token: string): string | undefined {
  const payload = token.split(".")[1];
  if (payload === undefined) return undefined;
  try {
    return (
      JSON.parse(Buffer.from(payload, "base64url").toString()) as {
        tag?: string;
      }
    ).tag;
  } catch {
    return undefined;
  }
}

function claudeAccessToken(file: string): string | undefined {
  return (
    JSON.parse(readFileSync(file, "utf8")) as {
      claudeAiOauth?: { accessToken?: string };
    }
  ).claudeAiOauth?.accessToken;
}

function codexAccessTag(file: string): string | undefined {
  const access = (
    JSON.parse(readFileSync(file, "utf8")) as {
      "openai-codex"?: { access?: string };
    }
  )["openai-codex"]?.access;
  return access === undefined ? undefined : jwtTag(access);
}

test("1368 AC17 sibling: a renewal answered invalid_grant is the gateway's needs-login", async () => {
  renews = false;
  let offReceipt = () => {};
  try {
    const claude = claudeAccount("AC17 Claude rejected");
    const codex = codexAccount("AC17 Codex rejected");
    const pending = new Set([claude.id, codex.id]);
    // The health follower runs first. HTTP usage completion isn't a receipt
    // for the separately delivered credential status.
    const received = new Promise<void>((resolve) => {
      offReceipt = link.onCredentialStatus((id, needsLogin) => {
        if (needsLogin === true && pending.delete(id) && pending.size === 0)
          resolve();
      });
    });
    onTestFinished(offReceipt);
    await readUsageSnapshot(claude.id, "claude", { force: true }).catch(
      () => {},
    );
    await readUsageSnapshot(codex.id, "openai-codex", { force: true }).catch(
      () => {},
    );
    await received;
    for (const id of [claude.id, codex.id]) {
      assert.equal(state(id), "needs-login", `${id} needs a login`);
      assert.ok(reported.some(([seen, needs]) => seen === id && needs));
    }
    assert.deepEqual(
      link.needsLoginProfiles().sort(),
      [claude.id, codex.id].sort(),
    );
    assert.equal(push.mock.calls.length, 2, "one push per account");
    // The engine's turn is refused with the needs-login text.
    const text = await codexOneShot(codex.id);
    const facts = runFailureFacts(analyzeProviderError(text));
    assert.equal(facts.gatewayNeedsLogin, true, text);
    assert.equal(loginEnded(facts, true), true);
  } finally {
    offReceipt();
    renews = true;
  }
});
