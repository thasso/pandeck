import assert from "node:assert/strict";
import { afterAll, beforeEach, test } from "vitest";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
  mkdtempSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The registry resolves DATA_DIR during import, so isolate it before loading the
// module and avoid sharing any provider state with the normal test runtime.
const tmp = mkdtempSync(join(tmpdir(), "credential-profiles-test-"));
const previousHome = process.env.HOME;
process.env.HOME = join(tmp, "home");
process.env.DATA_DIR = join(tmp, "data");

const {
  claudeConfigDir,
  claudeProfileEnvironment,
  claudeProfileRuntime,
  createCredentialProfile,
  deleteCredentialProfile,
  defaultClaudeProfileId,
  defaultOpenAiProfileId,
  legacyDefaultProfileId,
  listCredentialProfiles,
  piAgentDir,
  renameCredentialProfile,
  patchCredentialProfile,
  setCredentialProfileEnabled,
  setClaudeStoredLoginPresence,
  setCredentialProfileLoginState,
  credentialProfileLoginStateMark,
  subscribeCredentialProfileChanges,
  subscribeCredentialProfileDeleted,
  credentialProfileHasCredential,
  clearCredentialProfileLoginState,
  completeCredentialProfileLogin,
  credentialProfileSummaryById,
  credentialProfileById,
  mirrorRemoteCredentialProfiles,
  openAiProfileHasCredential,
  claudeProfileHasCredential,
  remoteOpenAiAccountReady,
} = await import("./credentialProfiles.ts");
const { setChildProcessEnvOverlay } = await import("./subprocessEnv.ts");
const { readOpenAiCompatibleEndpoint, writeOpenAiCompatibleEndpoint } =
  await import("./openAiCompatibleAccounts.ts");
const { seedLegacyDefaultAccounts } =
  await import("./test/legacyDefaultAccounts.ts");

const root = join(process.env.DATA_DIR, "credential-profiles");
/** A compatible key no client-mode write may store locally. */
const NEVER_STORED_KEY = "sk-never-here";
const mode = (path: string) => statSync(path).mode & 0o777;

/** The browser broadcasts account health sends; the store is initialized once. */
const healthBroadcasts: string[] = [];
async function initializeHealth() {
  const health = await import("./accountHealth.ts");
  health.initializeAccountHealth({
    profiles: listCredentialProfiles,
    hasCredential: credentialProfileHasCredential,
    broadcast: (message) => healthBroadcasts.push(message.type),
    push: async () => {},
    subscribeChanges: subscribeCredentialProfileChanges,
    subscribeDeleted: subscribeCredentialProfileDeleted,
  });
  return health;
}

beforeEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(process.env.HOME!, { recursive: true, force: true });
});

test("keeps profile metadata and provider directories private without exposing auth", () => {
  const openai = createCredentialProfile({
    name: "  Work   OpenAI ",
    provider: "openai-codex",
  });
  const claude = createCredentialProfile({
    name: "Claude work",
    provider: "claude",
  });
  const authPath = join(piAgentDir(openai.id), "auth.json");
  writeFileSync(
    authPath,
    JSON.stringify({ "openai-codex": { access: "secret-token" } }),
    { mode: 0o600 },
  );
  mkdirSync(claudeConfigDir(claude.id), { recursive: true });
  writeFileSync(
    join(claudeConfigDir(claude.id), ".credentials.json"),
    '{"token":"secret-token"}',
    { mode: 0o600 },
  );

  const profiles = listCredentialProfiles();
  assert.deepEqual(
    profiles.map((profile) => profile.name),
    ["Work OpenAI", "Claude work"],
  );
  assert.equal(
    profiles.find((profile) => profile.id === openai.id)?.status,
    "ready",
  );
  assert.equal(
    profiles.every((profile) => profile.enabled),
    true,
  );
  assert.equal(
    profiles.every((profile) => !profile.enterprise),
    true,
  );
  assert.equal(
    profiles.find((profile) => profile.id === claude.id)?.status,
    "ready",
  );
  assert.doesNotMatch(JSON.stringify(profiles), /secret-token/);
  assert.equal(mode(root), 0o700);
  assert.equal(mode(join(root, "profiles.json")), 0o600);
  assert.equal(mode(piAgentDir(openai.id)), 0o700);
  assert.equal(mode(claudeConfigDir(claude.id)), 0o700);
  assert.equal(mode(authPath), 0o600);
});

test("CLI-proven stored OAuth counts without a file and publishes presence changes", () => {
  const profile = createCredentialProfile({
    name: "Keychain",
    provider: "claude",
  });
  const changes: string[] = [];
  const unsubscribe = subscribeCredentialProfileChanges((id) =>
    changes.push(id),
  );
  try {
    assert.equal(credentialProfileHasCredential(profile.id), false);
    setClaudeStoredLoginPresence(profile.id, true);
    assert.equal(credentialProfileSummaryById(profile.id)?.status, "ready");
    assert.equal(
      existsSync(join(claudeConfigDir(profile.id), ".credentials.json")),
      false,
    );
    setClaudeStoredLoginPresence(profile.id, true);
    assert.deepEqual(changes, [profile.id]);
    setClaudeStoredLoginPresence(profile.id, false);
    assert.equal(
      credentialProfileSummaryById(profile.id)?.status,
      "disconnected",
    );
    assert.deepEqual(changes, [profile.id, profile.id]);
    deleteCredentialProfile(profile.id);
    setClaudeStoredLoginPresence(profile.id, true);
    assert.equal(credentialProfileSummaryById(profile.id), undefined);
  } finally {
    unsubscribe();
  }
});

test("stored OAuth that appears clears only the login error its probe observed", () => {
  const failed = createCredentialProfile({
    name: "Failed",
    provider: "claude",
  });
  setCredentialProfileLoginState(failed.id, {
    status: "error",
    error: "Claude login failed.",
  });
  setClaudeStoredLoginPresence(
    failed.id,
    true,
    credentialProfileLoginStateMark(failed.id),
  );
  const summary = credentialProfileSummaryById(failed.id);
  assert.equal(summary?.status, "ready");
  assert.equal(summary?.error, undefined);

  // A probe started during run A; A was cancelled and run B failed since.
  const raced = createCredentialProfile({
    name: "Raced",
    provider: "claude",
  });
  setCredentialProfileLoginState(raced.id, { status: "connecting" });
  const observedDuringA = credentialProfileLoginStateMark(raced.id);
  clearCredentialProfileLoginState(raced.id);
  setCredentialProfileLoginState(raced.id, { status: "connecting" });
  setCredentialProfileLoginState(raced.id, {
    status: "error",
    error: "Claude login exited with code 9.",
  });
  setClaudeStoredLoginPresence(raced.id, true, observedDuringA);
  assert.equal(
    credentialProfileSummaryById(raced.id)?.error,
    "Claude login exited with code 9.",
  );

  const connecting = createCredentialProfile({
    name: "Connecting",
    provider: "claude",
  });
  setCredentialProfileLoginState(connecting.id, { status: "connecting" });
  setClaudeStoredLoginPresence(
    connecting.id,
    true,
    credentialProfileLoginStateMark(connecting.id),
  );
  assert.equal(
    credentialProfileSummaryById(connecting.id)?.status,
    "connecting",
  );
});

test("a fresh registry stays empty after listing: no default account, no directory", () => {
  assert.deepEqual(listCredentialProfiles(), []);
  assert.deepEqual(listCredentialProfiles(), []);
  assert.equal(existsSync(join(root, "profiles.json")), false);
  assert.equal(existsSync(join(root, "default")), false);
  assert.equal(existsSync(join(root, "claude-default")), false);
  assert.equal(legacyDefaultProfileId("openai-codex"), undefined);
  assert.equal(legacyDefaultProfileId("claude"), undefined);
  assert.equal(defaultOpenAiProfileId(), undefined);
  assert.equal(defaultClaudeProfileId(), undefined);

  // The first account the user adds is the only one, and the login/usage
  // default; nothing else appears beside it.
  const claude = createCredentialProfile({ name: "Mine", provider: "claude" });
  assert.deepEqual(
    listCredentialProfiles().map((profile) => profile.id),
    [claude.id],
  );
  assert.equal(defaultClaudeProfileId(), claude.id);
  assert.equal(defaultOpenAiProfileId(), undefined);
  setCredentialProfileEnabled(claude.id, false);
  assert.equal(defaultClaudeProfileId(), undefined);
  assert.equal(existsSync(join(root, "claude-default")), false);
});

// Root reads through any mode, so there is nothing to deny.
test.skipIf(process.getuid?.() === 0)(
  "an unreadable registry throws instead of reading as empty, so no save replaces it",
  () => {
    const kept = createCredentialProfile({ name: "Kept", provider: "claude" });
    // Without search permission existsSync calls the registry absent.
    chmodSync(root, 0o600);
    try {
      assert.equal(existsSync(join(root, "profiles.json")), false);
      assert.throws(() => listCredentialProfiles(), {
        message: /^Failed to read the account registry at .*: EACCES/,
      });
      assert.throws(
        () => createCredentialProfile({ name: "New", provider: "claude" }),
        /Failed to read the account registry/,
      );
    } finally {
      chmodSync(root, 0o700);
    }
    assert.deepEqual(
      listCredentialProfiles().map((profile) => profile.id),
      [kept.id],
    );
  },
);

test("an existing install keeps its default accounts exactly as they were", async () => {
  await seedLegacyDefaultAccounts();
  const before = readFileSync(join(root, "profiles.json"), "utf8");
  const listed = listCredentialProfiles();
  assert.deepEqual(
    listed.map((profile) => [profile.id, profile.name, profile.provider]),
    [
      ["default", "Default OpenAI", "openai-codex"],
      ["claude-default", "Default Claude", "claude"],
    ],
  );
  assert.equal(readFileSync(join(root, "profiles.json"), "utf8"), before);
  assert.equal(legacyDefaultProfileId("openai-codex"), "default");
  assert.equal(legacyDefaultProfileId("claude"), "claude-default");
  assert.equal(defaultOpenAiProfileId(), "default");
  assert.equal(defaultClaudeProfileId(), "claude-default");
  // Still protected.
  assert.throws(() => deleteCredentialProfile("default"), /default.*deleted/i);
  assert.throws(
    () => deleteCredentialProfile("claude-default"),
    /default.*deleted/i,
  );
  // Only the protected id of the right kind counts as the default.
  rmSync(join(root, "profiles.json"));
  assert.equal(legacyDefaultProfileId("claude"), undefined);
});

test("allows the protected default account to be disabled in favor of a secondary profile", async () => {
  await seedLegacyDefaultAccounts();
  const secondary = createCredentialProfile({
    name: "Secondary",
    provider: "openai-codex",
  });

  const disabled = setCredentialProfileEnabled("default", false);
  assert.equal(disabled.enabled, false);
  assert.equal(defaultOpenAiProfileId(), secondary.id);
  assert.equal(
    listCredentialProfiles().find((profile) => profile.id === "default")
      ?.enabled,
    false,
  );

  setCredentialProfileEnabled("default", true);
  assert.equal(defaultOpenAiProfileId(), "default");
});

test("enterprise metadata is explicit, durable, and change-notified", () => {
  const profile = createCredentialProfile({
    name: "Enterprise",
    provider: "claude",
  });
  assert.equal(profile.enterprise, false);
  let changed = "";
  const unsubscribe = subscribeCredentialProfileChanges((id) => {
    changed = id;
  });
  const enterprise = patchCredentialProfile(profile.id, { enterprise: true });
  assert.equal(enterprise.enterprise, true);
  assert.equal(changed, profile.id);
  assert.equal(
    listCredentialProfiles().find((item) => item.id === profile.id)?.enterprise,
    true,
  );
  assert.equal(
    patchCredentialProfile(profile.id, { enterprise: false }).enterprise,
    false,
  );
  unsubscribe();
  assert.throws(
    () => patchCredentialProfile("missing-profile", { enterprise: true }),
    /not found/i,
  );
});

test("the protected Claude default is an isolated DATA_DIR account like any named one, never ~/.claude", async () => {
  await seedLegacyDefaultAccounts();
  const defaultConfig = join(root, "claude-default", "claude");
  assert.equal(claudeConfigDir("claude-default"), defaultConfig);
  assert.equal(mode(defaultConfig), 0o700);
  assert.deepEqual(claudeProfileRuntime("claude-default"), {
    configDir: defaultConfig,
  });

  // Logged out, its summary is a named account's but for id, name and path.
  const named = createCredentialProfile({
    name: "Claude named",
    provider: "claude",
  });
  const summaries = listCredentialProfiles();
  const disconnected = summaries.find(
    (profile) => profile.id === "claude-default",
  );
  const namedSummary = summaries.find((profile) => profile.id === named.id);
  assert.equal(disconnected?.status, "disconnected");
  assert.equal(disconnected?.setup?.path, defaultConfig);
  assert.equal(
    disconnected?.setup?.command,
    `CLAUDE_CONFIG_DIR='${defaultConfig}' claude`,
  );
  const comparable = (summary: (typeof summaries)[number] | undefined) => ({
    status: summary?.status,
    health: summary?.health,
    setup: {
      ...summary?.setup,
      path: summary?.setup?.path.replace(/[^/]+\/claude$/, "<id>/claude"),
      command: summary?.setup?.command.replace(/'[^']*'/, "<dir>"),
    },
  });
  assert.deepEqual(comparable(disconnected), comparable(namedSummary));
  assert.doesNotMatch(JSON.stringify(disconnected), /~\/\.claude/);

  writeFileSync(
    join(defaultConfig, ".credentials.json"),
    '{"token":"default-secret"}',
    { mode: 0o600 },
  );
  const ready = listCredentialProfiles().find(
    (profile) => profile.id === "claude-default",
  );
  assert.equal(ready?.status, "ready");
  assert.equal(ready?.setup, undefined);
  setChildProcessEnvOverlay({ ANTHROPIC_API_KEY: "ambient-api-key" });
  try {
    const environment = claudeProfileEnvironment("claude-default");
    assert.equal(environment.CLAUDE_CONFIG_DIR, defaultConfig);
    assert.equal(environment.ANTHROPIC_API_KEY, undefined);
  } finally {
    setChildProcessEnvOverlay(null);
  }
  assert.doesNotMatch(JSON.stringify(ready), /default-secret/);
  assert.equal(existsSync(join(process.env.HOME!, ".claude")), false);
});

test("scrubs ambient Claude credentials and manages non-default profile lifecycle", async () => {
  await seedLegacyDefaultAccounts();
  const profile = createCredentialProfile({
    name: "Claude personal",
    provider: "claude",
  });
  const previous = {
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
    CLAUDE_CODE_OAUTH_TOKEN: process.env.CLAUDE_CODE_OAUTH_TOKEN,
    CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
  };
  process.env.ANTHROPIC_API_KEY = "ambient-api-key";
  process.env.CLAUDE_CODE_OAUTH_TOKEN = "ambient-oauth";
  process.env.CLAUDE_CONFIG_DIR = "/ambient/claude";
  try {
    setChildProcessEnvOverlay({ HTTPS_PROXY: "http://127.0.0.1:9/profile" });
    const environment = claudeProfileEnvironment(profile.id);
    assert.equal(environment.ANTHROPIC_API_KEY, undefined);
    assert.equal(environment.CLAUDE_CODE_OAUTH_TOKEN, undefined);
    assert.equal(environment.CLAUDE_CONFIG_DIR, claudeConfigDir(profile.id));
    // One-shots, usage queries and the login terminal build on this env.
    assert.equal(environment.HTTPS_PROXY, "http://127.0.0.1:9/profile");
  } finally {
    setChildProcessEnvOverlay(null);
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }

  const renamed = renameCredentialProfile(profile.id, "  Claude  personal 2 ");
  assert.equal(renamed.name, "Claude personal 2");
  deleteCredentialProfile(profile.id);
  assert.equal(existsSync(join(root, profile.id)), false);
  assert.equal(
    listCredentialProfiles().some((item) => item.id === profile.id),
    false,
  );
  assert.throws(
    () => renameCredentialProfile("default", "Nope"),
    /default.*renamed/i,
  );
  assert.throws(() => deleteCredentialProfile("default"), /default.*deleted/i);
  assert.throws(
    () => renameCredentialProfile("claude-default", "Nope"),
    /default.*renamed/i,
  );
  assert.throws(
    () => deleteCredentialProfile("claude-default"),
    /default.*deleted/i,
  );
  assert.doesNotThrow(() => readFileSync(join(root, "profiles.json"), "utf8"));
});

test("a Claude profile's runtime half is only its config directory, validated on the server", async () => {
  await seedLegacyDefaultAccounts();
  const claude = createCredentialProfile({
    name: "Claude runtime",
    provider: "claude",
  });
  const openai = createCredentialProfile({
    name: "OpenAI runtime",
    provider: "openai-codex",
  });
  assert.deepEqual(claudeProfileRuntime("claude-default"), {
    configDir: join(root, "claude-default", "claude"),
  });
  assert.deepEqual(claudeProfileRuntime(claude.id), {
    configDir: claudeConfigDir(claude.id),
  });
  for (const id of [openai.id, "missing-profile"]) {
    assert.throws(() => claudeProfileRuntime(id), {
      message: "That credential profile cannot run Claude.",
    });
    assert.throws(() => claudeProfileEnvironment(id), {
      message: "That credential profile cannot run Claude.",
    });
  }
});

test("metadata PATCH applies every field together and refuses invalid patches before effects", () => {
  const profile = createCredentialProfile({
    name: "Patch fixture",
    provider: "openai-codex",
  });
  const publications: Array<{ enabled: boolean; enterprise: boolean }> = [];
  const stop = subscribeCredentialProfileChanges((id) => {
    if (id !== profile.id) return;
    const current = credentialProfileSummaryById(id)!;
    publications.push({
      enabled: current.enabled,
      enterprise: current.enterprise,
    });
  });
  try {
    const patched = patchCredentialProfile(profile.id, {
      name: "  Enterprise  patch ",
      enabled: false,
      enterprise: true,
    });
    assert.equal(patched.name, "Enterprise patch");
    assert.equal(patched.enabled, false);
    assert.equal(patched.enterprise, true);
    assert.deepEqual(publications, [{ enabled: false, enterprise: true }]);
    const stored = readFileSync(join(root, "profiles.json"), "utf8");
    for (const invalid of [
      { enabled: true, enterprise: "true" },
      { enabled: "false", enterprise: false },
      { name: 10, enabled: true, enterprise: false },
      { name: " ", enabled: true, enterprise: false },
      {},
    ]) {
      assert.throws(() => patchCredentialProfile(profile.id, invalid));
      assert.equal(readFileSync(join(root, "profiles.json"), "utf8"), stored);
    }
    assert.equal(publications.length, 1);
    const reset = patchCredentialProfile(profile.id, {
      enabled: true,
      enterprise: false,
    });
    assert.equal(reset.enabled, true);
    assert.equal(reset.enterprise, false);
    assert.deepEqual(publications[1], { enabled: true, enterprise: false });
  } finally {
    stop();
  }
});

test("health follows registry deletion, disabling and completed login without leaking provider credentials", async () => {
  const {
    reportAccountRunFailure,
    readAccountHealth,
    sendAccountLoginAlertsTo,
  } = await initializeHealth();
  // A Claude-only older installation has enabled defaults, but no OpenAI
  // login alert.
  await seedLegacyDefaultAccounts();
  mkdirSync(claudeConfigDir("claude-default"), { recursive: true });
  writeFileSync(
    join(claudeConfigDir("claude-default"), ".credentials.json"),
    '{"token":"CLAUDE-SECRET"}',
  );
  const defaults = listCredentialProfiles();
  assert.equal(
    defaults.find((p) => p.id === "default")?.health.state,
    "needs-login",
  );
  let initialAlerts: string[] = [];
  sendAccountLoginAlertsTo({
    send: (message) => {
      if (message.type === "accountLoginAlerts")
        initialAlerts = message.accounts.map((a) => a.profileId);
    },
  });
  assert.deepEqual(initialAlerts, []);
  const profile = createCredentialProfile({
    name: "Private",
    provider: "openai-codex",
  });
  assert.equal(profile.health.state, "needs-login");
  writeFileSync(
    join(piAgentDir(profile.id), "auth.json"),
    JSON.stringify({ "openai-codex": { access: "SECRET" } }),
  );
  clearCredentialProfileLoginState(profile.id);
  assert.equal(
    credentialProfileSummaryById(profile.id)?.health.state,
    "unknown",
  );
  completeCredentialProfileLogin(profile.id);
  assert.equal(credentialProfileSummaryById(profile.id)?.health.state, "ok");
  reportAccountRunFailure(
    profile.id,
    { kind: "auth", loginDeath: true },
    "openai-codex",
  );
  assert.equal(
    credentialProfileSummaryById(profile.id)?.health.state,
    "needs-login",
  );
  const disabled = setCredentialProfileEnabled(profile.id, false);
  assert.equal(disabled.health.state, "needs-login");
  const accounts: string[] = [];
  sendAccountLoginAlertsTo({
    send: (message) => {
      if (message.type === "accountLoginAlerts")
        accounts.push(...message.accounts.map((a) => a.profileId));
    },
  });
  assert.equal(accounts.includes(profile.id), false);
  assert.doesNotMatch(JSON.stringify(disabled.health), /SECRET/);
  deleteCredentialProfile(profile.id);
  assert.equal(readAccountHealth(profile.id, true).state, "unknown");
});

test("AC8/AC11: a login account's summary says loginStuck while the gateway holds an unfinished login; an endpoint account's and an unlinked one's never do", async () => {
  const loginHolds = await import("./loginHolds.ts");
  const { LoginHeldError } = await import("./gatewayLink.ts");
  const { fakeLoginHoldLink } = await import("./test/fakeLoginHoldLink.ts");
  const fake = fakeLoginHoldLink();
  const claude = createCredentialProfile({
    name: "Claude stuck",
    provider: "claude",
  });
  const codex = createCredentialProfile({
    name: "OpenAI stuck",
    provider: "openai-codex",
  });
  const compatible = createCredentialProfile({
    name: "Endpoint never stuck",
    provider: "openai-compatible",
  });
  const stuck = (id: string) => credentialProfileSummaryById(id)?.loginStuck;
  try {
    loginHolds.setLoginHoldLinkForTests(fake.link);
    loginHolds.followLoginHoldStatuses();
    for (const { id } of [claude, codex, compatible])
      assert.equal(stuck(id), undefined);

    // From the gateway's status.
    fake.status(claude.id, { loginStuck: true, holdId: "hold-7" });
    fake.status(compatible.id, { loginStuck: true, holdId: "hold-8" });
    assert.equal(stuck(claude.id), true);
    assert.equal(stuck(compatible.id), undefined);
    const listed = listCredentialProfiles();
    assert.equal(listed.find((p) => p.id === claude.id)?.loginStuck, true);
    assert.equal(
      listed.find((p) => p.id === compatible.id)?.loginStuck,
      undefined,
    );
    assert.doesNotMatch(JSON.stringify(listed), /hold-7|hold-8/);
    fake.status(claude.id, { loginStuck: false, holdId: "hold-7" });
    assert.equal(stuck(claude.id), undefined);

    // From a login_stuck refusal, until Clear.
    fake.acquire = () =>
      Promise.reject(new LoginHeldError("login_stuck", "hold-9"));
    assert.deepEqual(await loginHolds.takeLoginHold(codex, () => {}), {
      kind: "stuck",
    });
    assert.equal(stuck(codex.id), true);
    await loginHolds.clearUnfinishedLogin(codex);
    assert.equal(stuck(codex.id), undefined);

    // Switch off: no link, so nothing is ever stuck.
    fake.status(claude.id, { loginStuck: true, holdId: "hold-7" });
    loginHolds.setLoginHoldLinkForTests(undefined);
    assert.equal(stuck(claude.id), undefined);
  } finally {
    loginHolds.setLoginHoldLinkForTests(null);
    for (const { id } of [claude, codex, compatible])
      deleteCredentialProfile(id);
  }
});

test("client mode: an account's readiness comes from the gateway, not from a local file", () => {
  assert.equal(remoteOpenAiAccountReady(), false);
  const account = {
    name: "Gateway",
    enabled: true,
    needsLogin: false,
  };
  try {
    mirrorRemoteCredentialProfiles([
      { ...account, id: "codex-ready", provider: "openai-codex" },
      { ...account, id: "claude-ready", provider: "claude" },
      {
        ...account,
        id: "codex-login",
        provider: "openai-codex",
        needsLogin: true,
      },
    ]);
    assert.equal(openAiProfileHasCredential("codex-ready"), true);
    assert.equal(claudeProfileHasCredential("claude-ready"), true);
    assert.equal(credentialProfileHasCredential("codex-ready"), true);
    assert.equal(openAiProfileHasCredential("codex-login"), false);
    assert.equal(openAiProfileHasCredential("not-mirrored"), false);
    assert.equal(remoteOpenAiAccountReady(), true);

    mirrorRemoteCredentialProfiles([
      { ...account, id: "claude-ready", provider: "claude" },
      {
        ...account,
        id: "codex-login",
        provider: "openai-codex",
        needsLogin: true,
      },
    ]);
    assert.equal(remoteOpenAiAccountReady(), false);
  } finally {
    mirrorRemoteCredentialProfiles(undefined);
  }
  assert.equal(remoteOpenAiAccountReady(), false);
  assert.equal(openAiProfileHasCredential("codex-ready"), false);
});

test("client mode: gateway login activity is a profile change, separate from a local connecting run and loginStuck", () => {
  const account = {
    id: "claude-gateway",
    provider: "claude" as const,
    name: "Gateway",
    enabled: true,
    needsLogin: false,
  };
  const changes: string[] = [];
  const unsubscribe = subscribeCredentialProfileChanges((id) =>
    changes.push(id),
  );
  const summary = () => credentialProfileSummaryById(account.id);
  try {
    mirrorRemoteCredentialProfiles([account]);
    changes.length = 0;
    assert.equal(summary()?.gatewayLoginRunning, undefined);
    mirrorRemoteCredentialProfiles([{ ...account, loginRunning: true }]);
    assert.equal(summary()?.gatewayLoginRunning, true);
    assert.equal(summary()?.loginStuck, undefined);
    assert.deepEqual(changes, [account.id]);

    setCredentialProfileLoginState(account.id, { status: "connecting" });
    assert.equal(summary()?.status, "connecting");
    assert.equal(summary()?.gatewayLoginRunning, undefined);
    clearCredentialProfileLoginState(account.id);
    assert.equal(summary()?.gatewayLoginRunning, true);

    changes.length = 0;
    mirrorRemoteCredentialProfiles([{ ...account, loginRunning: true }]);
    assert.deepEqual(changes, []);
    mirrorRemoteCredentialProfiles([{ ...account, loginRunning: false }]);
    assert.equal(summary()?.gatewayLoginRunning, undefined);
    assert.deepEqual(changes, [account.id]);
  } finally {
    unsubscribe();
    clearCredentialProfileLoginState(account.id);
    mirrorRemoteCredentialProfiles(undefined);
  }
});

test.each([
  ["an Enterprise-only flip", { enterprise: true }],
  ["a Priority-only change", { priority: 4 }],
] as const)(
  "client mode (1.18): %s is mirrored, a profile change and a card invalidation; the same list again is neither",
  async (_case, routing) => {
    await initializeHealth();
    const account = {
      id: "claude-gateway-routing",
      provider: "claude" as const,
      name: "Gateway",
      enabled: true,
      needsLogin: false,
      enterprise: false,
      priority: 0,
    };
    const changes: string[] = [];
    const unsubscribe = subscribeCredentialProfileChanges((id) =>
      changes.push(id),
    );
    const cards = () =>
      healthBroadcasts.filter((type) => type === "accountHealthChanged").length;
    try {
      mirrorRemoteCredentialProfiles([account]);
      changes.length = 0;
      const cardsBefore = cards();
      mirrorRemoteCredentialProfiles([{ ...account, ...routing }]);
      const expected = { ...account, ...routing };
      const summary = credentialProfileSummaryById(account.id);
      assert.equal(summary?.enterprise, expected.enterprise);
      assert.equal(summary?.priority, expected.priority);
      const listed = listCredentialProfiles().find((p) => p.id === account.id);
      assert.equal(listed?.enterprise, expected.enterprise);
      assert.equal(listed?.priority, expected.priority);
      assert.deepEqual(changes, [account.id]);
      assert.equal(cards(), cardsBefore + 1);

      mirrorRemoteCredentialProfiles([{ ...account, ...routing }]);
      assert.deepEqual(changes, [account.id]);
      assert.equal(cards(), cardsBefore + 1);
    } finally {
      unsubscribe();
      mirrorRemoteCredentialProfiles(undefined);
    }
  },
);

test("client mode: an older edge's list without Enterprise or Priority mirrors the defaults, and local setters stay refused", () => {
  const account = {
    id: "claude-gateway-old",
    provider: "claude" as const,
    name: "Gateway",
    enabled: true,
    needsLogin: false,
  };
  try {
    mirrorRemoteCredentialProfiles([
      { ...account, enterprise: true, priority: 3 },
    ]);
    mirrorRemoteCredentialProfiles([account]);
    const summary = credentialProfileSummaryById(account.id);
    assert.equal(summary?.enterprise, false);
    assert.equal(summary?.priority, 0);
    assert.throws(
      () => renameCredentialProfile(account.id, "Renamed"),
      /gateway manages/,
    );
    assert.throws(
      () => setCredentialProfileEnabled(account.id, false),
      /gateway manages/,
    );
    assert.throws(
      () => patchCredentialProfile(account.id, { enterprise: true }),
      /gateway manages/,
    );
  } finally {
    mirrorRemoteCredentialProfiles(undefined);
  }
});

test("client mode: a gateway compatible account is mirrored keyless; a revision change alone is a change, a removal a delete", () => {
  const endpoint = (revision: number, apiKeyConfigured: boolean) => ({
    baseUrl: "https://llm.example.test/v1",
    apiKeyConfigured,
    thinkingFormat: "openai" as const,
    models: [],
    revision,
  });
  const compat = (revision: number, apiKeyConfigured = true) => ({
    id: "openai-compatible-0123456789ab",
    provider: "openai-compatible" as const,
    name: "Gateway LLM",
    enabled: true,
    needsLogin: false as const,
    endpoint: endpoint(revision, apiKeyConfigured),
  });
  const changes: string[] = [];
  const deleted: string[] = [];
  const unsubscribe = [
    subscribeCredentialProfileChanges((id) => changes.push(id)),
    subscribeCredentialProfileDeleted((id) => deleted.push(id)),
  ];
  try {
    mirrorRemoteCredentialProfiles([compat(1)]);
    assert.deepEqual(changes, [compat(1).id]);
    assert.equal(
      credentialProfileById(compat(1).id)?.provider,
      "openai-compatible",
    );
    const summary = credentialProfileSummaryById(compat(1).id);
    // Direct local registry methods cannot write the gateway's mirror.
    assert.throws(
      () => renameCredentialProfile(compat(1).id, "Renamed"),
      /gateway manages/,
    );
    assert.throws(
      () => setCredentialProfileEnabled(compat(1).id, false),
      /gateway manages/,
    );
    assert.equal(summary?.endpoint?.apiKeyConfigured, true);
    assert.equal(summary?.endpoint?.baseUrl, endpoint(1, true).baseUrl);
    // The server never holds the key: the read is the mirror's, keyless.
    const read = readOpenAiCompatibleEndpoint(compat(1).id);
    assert.equal(read.baseUrl, endpoint(1, true).baseUrl);
    assert.equal(read.apiKey, undefined);
    assert.throws(() =>
      writeOpenAiCompatibleEndpoint(compat(1).id, {
        ...read,
        apiKey: NEVER_STORED_KEY,
      }),
    );

    // The same listing again changes nothing; a new revision alone does,
    // within the same millisecond as well.
    changes.length = 0;
    mirrorRemoteCredentialProfiles([compat(1)]);
    assert.deepEqual(changes, []);
    mirrorRemoteCredentialProfiles([compat(2, false)]);
    mirrorRemoteCredentialProfiles([compat(3, false)]);
    assert.deepEqual(changes, [compat(1).id, compat(1).id]);
    assert.equal(
      credentialProfileSummaryById(compat(1).id)?.endpoint?.apiKeyConfigured,
      false,
    );

    changes.length = 0;
    mirrorRemoteCredentialProfiles([]);
    assert.deepEqual(deleted, [compat(1).id]);
    assert.deepEqual(changes, [compat(1).id]);
    assert.equal(credentialProfileById(compat(1).id), undefined);
  } finally {
    for (const stop of unsubscribe) stop();
    mirrorRemoteCredentialProfiles(undefined);
  }
});

afterAll(() => {
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  rmSync(tmp, { recursive: true, force: true });
});
