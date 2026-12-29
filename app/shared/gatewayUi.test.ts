import { describe, expect, test } from "vitest";
import type {
  GatewayUiApiKeyProblem,
  GatewayUiApiKeySetRequest,
  GatewayUiError,
} from "./gatewayUi.ts";
import {
  ATLASSIAN_AUTHORIZE_URL,
  decodeGatewayUiApiKey,
  decodeGatewayUiApiKeySetRequest,
  decodeGatewayUiAtlassian,
  decodeGatewayUiAccounts,
  decodeGatewayUiAtlassianConnectStart,
  decodeGatewayUiClients,
  decodeGatewayUiCoderConnection,
  decodeGatewayUiCompatSave,
  decodeGatewayUiCompatSaveRequest,
  decodeGatewayUiCompatTest,
  decodeGatewayUiCompatTestRequest,
  decodeGatewayUiEnrollmentCode,
  decodeGatewayUiEnrollmentRequest,
  decodeGatewayUiGithub,
  decodeGatewayUiGithubCheck,
  decodeGatewayUiGithubCheckRequest,
  decodeGatewayUiGithubConnectStart,
  decodeGatewayUiGithubPat,
  decodeGatewayUiGithubPatSetRequest,
  decodeGatewayUiGoogle,
  decodeGatewayUiGoogleConnectStart,
  decodeGatewayUiMcpToken,
  decodeGatewayUiMe,
  decodeGatewayUiPandeck,
  decodeGatewayUiPandeckOpenRequest,
  decodeGatewayUiSlack,
  decodeGatewayUiSlackConnectStart,
  GATEWAY_UI_API_KEY_MAX_CHARS,
  GATEWAY_UI_COMPAT_FIELD_MAX_CHARS,
  GATEWAY_UI_API_KEY_PROBLEMS,
  decodeGatewayUiSlackTokenSetRequest,
  decodeGatewayUiToolSet,
  decodeGatewayUiTools,
  GATEWAY_UI_ATLASSIAN_CONNECT_CODES,
  GATEWAY_UI_GITHUB_CONNECT_CODES,
  GATEWAY_UI_GOOGLE_AREAS,
  GATEWAY_UI_GOOGLE_CONNECT_CODES,
  GATEWAY_UI_SIGNIN_CODES,
  GATEWAY_UI_SLACK_CONNECT_CODES,
  GATEWAY_UI_SLACK_TOKEN_MAX_CHARS,
  gatewayUiGoogleAreas,
  GITHUB_AUTHORIZE_URL,
  GOOGLE_AUTHORIZE_URL,
  isGatewayUiDisplayText,
  isGatewayUiGithubLogin,
  isGatewayUiGithubRepoName,
  SLACK_AUTHORIZE_URL,
} from "./gatewayUi.ts";

/** A value no decoded GitHub answer may carry onward. */
const LEAK_SENTINEL = "fake-t1445-leak-sentinel";

test("Coder connection has only display fields and closed problems", () => {
  expect(
    decodeGatewayUiCoderConnection({ configured: false, token: LEAK_SENTINEL }),
  ).toEqual({ configured: false });
  expect(
    decodeGatewayUiCoderConnection({
      configured: true,
      username: "fixture-owner",
      problem: "rejected",
      token: LEAK_SENTINEL,
    }),
  ).toEqual({
    configured: true,
    username: "fixture-owner",
    problem: "rejected",
  });
  expect(
    decodeGatewayUiCoderConnection({
      configured: true,
      problem: "reconnect",
      username: LEAK_SENTINEL,
    }),
  ).toEqual({ configured: true, problem: "reconnect" });
  expect(
    decodeGatewayUiCoderConnection({
      configured: true,
      username: "fixture-owner",
      problem: LEAK_SENTINEL,
    }),
  ).toBeUndefined();
  expect(
    decodeGatewayUiCoderConnection({
      configured: true,
      username: "fixture-owner\n",
    }),
  ).toBeUndefined();
});

describe("gateway UI wire model", () => {
  test("decodes a well-formed signed-in user and drops extra fields", () => {
    expect(
      decodeGatewayUiMe({
        userId: "u_abc",
        email: "person@example.org",
        label: "Person",
        extra: true,
      }),
    ).toEqual({
      userId: "u_abc",
      email: "person@example.org",
      label: "Person",
    });
  });

  test("keeps the Open Pandeck flag only as true", () => {
    const me = { userId: "u_abc", email: "p@example.org", label: "P" };
    expect(decodeGatewayUiMe({ ...me, pandeck: true })).toEqual({
      ...me,
      pandeck: true,
    });
    expect(decodeGatewayUiMe({ ...me, pandeck: "true" })).toEqual(me);
  });

  test("Open Pandeck requires a workspace id only on polls", () => {
    const request = { userId: "u_abc", poll: false };
    const poll = { userId: request.userId, poll: true, workspaceId: "ws-1" };
    for (const valid of [request, poll])
      expect(decodeGatewayUiPandeckOpenRequest(valid)).toEqual(valid);
    for (const value of [
      null,
      {},
      { userId: "u_abc" },
      { userId: 1, poll: false },
      { userId: "", poll: false },
      { userId: "x".repeat(257), poll: false },
      { ...request, poll: "true" },
      { ...request, poll: true },
      { ...request, workspaceId: "ws-1" },
      { ...poll, workspaceId: "" },
      { ...poll, workspaceId: 1 },
      { ...poll, workspaceId: "x".repeat(257) },
      { ...poll, owner: "bob" },
      { ...request, owner: "bob" },
    ])
      expect(decodeGatewayUiPandeckOpenRequest(value)).toBeUndefined();
  });

  test("an Open Pandeck answer links only when ready, and only over https", () => {
    const step = { workspaceId: "ws-1", workspaceName: "pandeck" };
    const url = "https://pandeck--pandeck--p.apps.example.org/";
    expect(decodeGatewayUiPandeck({ state: "ready", ...step, url })).toEqual({
      state: "ready",
      ...step,
      url,
    });
    expect(
      decodeGatewayUiPandeck({ state: "preparing", ...step, url }),
    ).toEqual({ state: "preparing", ...step });
    for (const value of [
      { state: "ready", ...step },
      { state: "ready", ...step, url: "javascript:alert(1)" },
      { state: "ready", ...step, url: "http://p.example.org/" },
      { state: "done", ...step, url },
      { state: "preparing", workspaceId: "", workspaceName: "pandeck" },
      { error: "pandeck_denied" },
    ])
      expect(
        decodeGatewayUiPandeck(value),
        JSON.stringify(value),
      ).toBeUndefined();
  });

  test("rejects a body with a missing or non-string field", () => {
    for (const value of [
      undefined,
      null,
      "u_abc",
      { error: "signed_out" },
      { email: "a@example.org", label: "a" },
      { userId: "", email: "a@example.org", label: "a" },
      { userId: "u_abc", label: "a" },
      { userId: "u_abc", email: 1, label: "a" },
      { userId: "u_abc", email: "a@example.org" },
      { userId: 7, email: "a@example.org", label: "a" },
    ])
      expect(decodeGatewayUiMe(value), JSON.stringify(value)).toBeUndefined();
  });

  test("the sign-in codes are fixed", () => {
    expect([...GATEWAY_UI_SIGNIN_CODES]).toEqual([
      "denied",
      "expired",
      "failed",
      "busy",
    ]);
  });

  test("decodes an Atlassian status; an unknown problem or kind drops; never a token", () => {
    expect(
      decodeGatewayUiAtlassian({ connected: false, connectWith: "token" }),
    ).toEqual({ connected: false, connectWith: "token" });
    expect(
      decodeGatewayUiAtlassian({
        connected: true,
        kind: "token",
        connectWith: "oauth",
        site: "x.atlassian.net",
        email: "a@x.test",
        displayName: "A",
        token: "never",
        accountId: "acc",
      }),
    ).toEqual({
      connected: true,
      kind: "token",
      connectWith: "oauth",
      site: "x.atlassian.net",
      email: "a@x.test",
      displayName: "A",
    });
    expect(
      decodeGatewayUiAtlassian({
        connected: true,
        kind: "oauth",
        connectWith: "oauth",
        site: "x.atlassian.net",
      }),
    ).toEqual({
      connected: true,
      kind: "oauth",
      connectWith: "oauth",
      site: "x.atlassian.net",
    });
    expect(
      decodeGatewayUiAtlassian({
        connected: false,
        connectWith: "token",
        problem: "vault_locked",
      }),
    ).toEqual({
      connected: false,
      connectWith: "token",
      problem: "vault_locked",
    });
    expect(
      decodeGatewayUiAtlassian({
        connected: false,
        kind: "oauth",
        connectWith: "oauth",
        problem: "rejected",
      }),
    ).toEqual({
      connected: false,
      kind: "oauth",
      connectWith: "oauth",
      problem: "rejected",
    });
    expect(
      decodeGatewayUiAtlassian({
        connected: false,
        kind: "saml",
        connectWith: "token",
        problem: "on_fire",
      }),
    ).toEqual({ connected: false, connectWith: "token" });
    for (const value of [
      undefined,
      null,
      {},
      { connected: false },
      { connected: false, connectWith: "saml" },
      { connected: "yes", connectWith: "token" },
      { connected: true, connectWith: "token", site: 1 },
      { connected: true, connectWith: "token", email: false },
      { connected: true, connectWith: "token", displayName: {} },
    ])
      expect(decodeGatewayUiAtlassian(value)).toBeUndefined();
  });

  test("a connect start decodes only with Atlassian's authorization endpoint", () => {
    expect(ATLASSIAN_AUTHORIZE_URL).toBe(
      "https://auth.atlassian.com/authorize",
    );
    const ok =
      "https://auth.atlassian.com/authorize?audience=api.atlassian.com&client_id=FAKE_ID&state=FAKE_STATE";
    expect(decodeGatewayUiAtlassianConnectStart({ authorizeUrl: ok })).toEqual({
      authorizeUrl: ok,
    });
    for (const authorizeUrl of [
      "http://auth.atlassian.com/authorize?x=1",
      "https://auth.atlassian.com.evil.test/authorize?x=1",
      "https://auth.atlassian.com/authorize/x?x=1",
      "https://auth.atlassian.com/other?x=1",
      "https://user@auth.atlassian.com/authorize?x=1",
      "https://auth.atlassian.com:8443/authorize?x=1",
      "https://auth.atlassian.com/authorize#x",
      "javascript:alert(1)",
      "/authorize",
      "",
      7,
    ])
      expect(
        decodeGatewayUiAtlassianConnectStart({ authorizeUrl }),
        String(authorizeUrl),
      ).toBeUndefined();
    expect(decodeGatewayUiAtlassianConnectStart(null)).toBeUndefined();
  });

  test("the Atlassian connect codes are fixed", () => {
    expect([...GATEWAY_UI_ATLASSIAN_CONNECT_CODES]).toEqual([
      "rejected",
      "unreachable",
      "site_missing",
      "site_ambiguous",
      "not_configured",
      "vault_locked",
      "vault_unavailable",
      "busy",
      "tools_unavailable",
      "signed_out",
      "expired",
      "failed",
      "denied",
    ]);
  });

  test("decodes the client list; one malformed client rejects it", () => {
    const client = { id: "c1", label: "laptop", createdAt: 5, mcpToken: true };
    expect(
      decodeGatewayUiClients({ clients: [{ ...client, extra: 1 }] }),
    ).toEqual({ clients: [client] });
    expect(decodeGatewayUiClients({ clients: [] })).toEqual({ clients: [] });
    for (const bad of [
      { ...client, id: "" },
      { ...client, label: 3 },
      { ...client, createdAt: "today" },
      { ...client, createdAt: Number.NaN },
      { ...client, mcpToken: "yes" },
      { id: "c1", label: "l", createdAt: 5 },
    ])
      expect(decodeGatewayUiClients({ clients: [bad] })).toBeUndefined();
    expect(decodeGatewayUiClients({})).toBeUndefined();
    expect(decodeGatewayUiClients(null)).toBeUndefined();
  });

  test("decodes an enrollment code and an MCP token", () => {
    expect(
      decodeGatewayUiEnrollmentCode({ code: "abc", validForSeconds: 900 }),
    ).toEqual({ code: "abc", validForSeconds: 900 });
    for (const value of [
      { code: "", validForSeconds: 900 },
      { code: "abc" },
      { code: "abc", validForSeconds: 0 },
      { code: "abc", validForSeconds: 1.5 },
      { code: 1, validForSeconds: 900 },
      null,
    ])
      expect(decodeGatewayUiEnrollmentCode(value)).toBeUndefined();
    expect(decodeGatewayUiMcpToken({ token: "pgmcp_x" })).toEqual({
      token: "pgmcp_x",
    });
    for (const value of [{ token: "" }, { token: 5 }, {}, "pgmcp_x"])
      expect(decodeGatewayUiMcpToken(value)).toBeUndefined();
  });

  test("decodes an enrollment request and drops extra fields (Task-1410)", () => {
    const request = {
      name: "devbox-7",
      kind: "devbox",
      from: "100.64.0.7",
      createdAt: 1_000,
      expiresAt: 601_000,
    };
    expect(
      decodeGatewayUiEnrollmentRequest({
        ...request,
        userCode: "BCDF-GHJK",
        requestId: "secret",
        mcpTokenHash: "a".repeat(64),
      }),
    ).toEqual(request);
    for (const kind of ["laptop", "other"])
      expect(decodeGatewayUiEnrollmentRequest({ ...request, kind })).toEqual({
        ...request,
        kind,
      });
  });

  test("rejects an enrollment request with a missing or malformed field", () => {
    const request = {
      name: "devbox-7",
      kind: "devbox",
      from: "100.64.0.7",
      createdAt: 1_000,
      expiresAt: 601_000,
    };
    for (const value of [
      undefined,
      null,
      "devbox-7",
      [],
      { ...request, name: "" },
      { ...request, name: 7 },
      { ...request, kind: "server" },
      { ...request, kind: undefined },
      { ...request, from: undefined },
      { ...request, from: 1 },
      { ...request, createdAt: "1000" },
      { ...request, createdAt: Number.NaN },
      { ...request, expiresAt: Number.POSITIVE_INFINITY },
      { ...request, expiresAt: undefined },
    ])
      expect(
        decodeGatewayUiEnrollmentRequest(value),
        JSON.stringify(value),
      ).toBeUndefined();
  });

  test("a display text is 1-256 UTF-16 units, not only whitespace, with no control, format or separator character", () => {
    for (const value of ["castLabs", "Équipe ☃ 東京", "x".repeat(256), "😀"])
      expect(isGatewayUiDisplayText(value), value).toBe(true);
    for (const value of [
      "",
      "   ",
      "\t\n",
      "x".repeat(257),
      "a\u0000b",
      "a\u0007b",
      "a\u001b[2Jb",
      "a\u007fb",
      "a\u0085b",
      "a\u00adb",
      "a\u200bb",
      "a\u200eb",
      "a\u202eb",
      "a\u2066b",
      "a\u2028b",
      "a\u2029b",
      "a\ufeffb",
      "a\ud800b",
      "a\ue000b",
      undefined,
      null,
      7,
    ])
      expect(isGatewayUiDisplayText(value), JSON.stringify(value)).toBe(false);
  });

  test("a Slack status needs both booleans; an unknown problem and an undisplayable team name drop", () => {
    expect(
      decodeGatewayUiSlack({
        offered: true,
        connected: true,
        teamName: "Fake Workspace",
        extra: "x",
      }),
    ).toEqual({ offered: true, connected: true, teamName: "Fake Workspace" });
    expect(decodeGatewayUiSlack({ offered: false, connected: false })).toEqual({
      offered: false,
      connected: false,
    });
    for (const problem of [
      "vault_locked",
      "vault_unavailable",
      "invalid",
      "rejected",
    ])
      expect(
        decodeGatewayUiSlack({ offered: true, connected: false, problem }),
      ).toEqual({ offered: true, connected: false, problem });
    expect(
      decodeGatewayUiSlack({
        offered: true,
        connected: true,
        teamName: "Fake\u001b[2JWork\u202espace",
        problem: "exploded",
      }),
    ).toEqual({ offered: true, connected: true });
    expect(
      decodeGatewayUiSlack({ offered: true, connected: true, teamName: 7 }),
    ).toEqual({ offered: true, connected: true });
    for (const value of [
      null,
      [],
      { connected: true },
      { offered: true },
      { offered: "true", connected: false },
      { offered: true, connected: 1 },
    ])
      expect(
        decodeGatewayUiSlack(value),
        JSON.stringify(value),
      ).toBeUndefined();
  });

  test("a Slack status keeps paste only when it is true (Task-1620)", () => {
    expect(
      decodeGatewayUiSlack({
        offered: true,
        paste: true,
        connected: true,
        teamName: "Fake Workspace",
      }),
    ).toEqual({
      offered: true,
      paste: true,
      connected: true,
      teamName: "Fake Workspace",
    });
    for (const paste of [false, "true", 1, null])
      expect(
        decodeGatewayUiSlack({ offered: true, paste, connected: false }),
        JSON.stringify(paste),
      ).toEqual({ offered: true, connected: false });
  });

  test("a Slack token paste takes exactly a bounded token string (Task-1620)", () => {
    expect(GATEWAY_UI_SLACK_TOKEN_MAX_CHARS).toBe(300);
    expect(decodeGatewayUiSlackTokenSetRequest({ token: "abc" })).toEqual({
      token: "abc",
    });
    expect(
      decodeGatewayUiSlackTokenSetRequest({ token: "x".repeat(300) }),
    ).toEqual({ token: "x".repeat(300) });
    for (const value of [
      undefined,
      null,
      [],
      "abc",
      {},
      { token: "" },
      { token: 7 },
      { token: null },
      { token: "x".repeat(301) },
      { token: "abc", team: "TFAKE0001" },
      { token: "abc", userId: "u2" },
    ])
      expect(
        decodeGatewayUiSlackTokenSetRequest(value),
        JSON.stringify(value)?.slice(0, 40),
      ).toBeUndefined();
  });

  test("a Slack connect start decodes only with Slack's authorization endpoint", () => {
    expect(SLACK_AUTHORIZE_URL).toBe("https://slack.com/oauth/v2/authorize");
    const ok =
      "https://slack.com/oauth/v2/authorize?client_id=FAKE_ID&user_scope=search%3Aread&state=FAKE_STATE";
    expect(decodeGatewayUiSlackConnectStart({ authorizeUrl: ok })).toEqual({
      authorizeUrl: ok,
    });
    for (const authorizeUrl of [
      "http://slack.com/oauth/v2/authorize?x=1",
      "https://slack.com.evil.example/oauth/v2/authorize?x=1",
      "https://u:p@slack.com/oauth/v2/authorize?x=1",
      "https://slack.com/oauth/v2/authorize#x",
      "https://slack.com/oauth/v2/authorize/x?x=1",
      "https://slack.com:8443/oauth/v2/authorize?x=1",
      "https://auth.atlassian.com/authorize?x=1",
      "javascript:alert(1)",
      "",
      7,
    ])
      expect(
        decodeGatewayUiSlackConnectStart({ authorizeUrl }),
        String(authorizeUrl),
      ).toBeUndefined();
    expect(decodeGatewayUiSlackConnectStart(null)).toBeUndefined();
  });

  test("the Slack connect codes are fixed", () => {
    expect([...GATEWAY_UI_SLACK_CONNECT_CODES]).toEqual([
      "rejected",
      "unreachable",
      "team_mismatch",
      "not_configured",
      "vault_locked",
      "vault_unavailable",
      "busy",
      "tools_unavailable",
      "signed_out",
      "expired",
      "failed",
      "denied",
    ]);
  });

  test("a GitHub status needs both booleans; an unknown problem, a bad login and any token drop", () => {
    expect(
      decodeGatewayUiGithub({
        offered: true,
        connected: true,
        login: "fake-user",
        token: LEAK_SENTINEL,
        accessToken: LEAK_SENTINEL,
      }),
    ).toEqual({ offered: true, connected: true, login: "fake-user" });
    expect(decodeGatewayUiGithub({ offered: false, connected: false })).toEqual(
      { offered: false, connected: false },
    );
    for (const problem of [
      "vault_locked",
      "vault_unavailable",
      "invalid",
      "rejected",
    ])
      expect(
        decodeGatewayUiGithub({ offered: true, connected: false, problem }),
      ).toEqual({ offered: true, connected: false, problem });
    expect(
      decodeGatewayUiGithub({ offered: true, connected: false, problem: "x" }),
    ).toEqual({ offered: true, connected: false });
    for (const login of ["a".repeat(40), "a b", "a\u0007", "", 7])
      expect(
        decodeGatewayUiGithub({ offered: true, connected: true, login }),
      ).toEqual({ offered: true, connected: true });
    for (const value of [
      null,
      "x",
      { offered: true },
      { connected: true },
      { offered: "true", connected: true },
    ])
      expect(decodeGatewayUiGithub(value)).toBeUndefined();
  });

  test("a GitHub connect start decodes only with GitHub's authorization endpoint", () => {
    expect(GITHUB_AUTHORIZE_URL).toBe(
      "https://github.com/login/oauth/authorize",
    );
    const ok =
      "https://github.com/login/oauth/authorize?client_id=FAKE_ID&redirect_uri=https%3A%2F%2Fgw.example%2Fauth%2Fgithub%2Fcallback&state=FAKE_STATE";
    expect(
      decodeGatewayUiGithubConnectStart({ authorizeUrl: ok, token: "x" }),
    ).toEqual({ authorizeUrl: ok });
    for (const authorizeUrl of [
      "http://github.com/login/oauth/authorize?x=1",
      "https://github.com.evil.example/login/oauth/authorize?x=1",
      "https://u:p@github.com/login/oauth/authorize?x=1",
      "https://github.com/login/oauth/authorize#x",
      "https://github.com/login/oauth/authorize/x?x=1",
      "https://github.com:8443/login/oauth/authorize?x=1",
      "https://api.github.com/login/oauth/authorize?x=1",
      "https://slack.com/oauth/v2/authorize?x=1",
      "not a url",
      7,
    ])
      expect(
        decodeGatewayUiGithubConnectStart({ authorizeUrl }),
        String(authorizeUrl),
      ).toBeUndefined();
    expect(decodeGatewayUiGithubConnectStart(null)).toBeUndefined();
  });

  test("the GitHub connect codes are fixed", () => {
    expect([...GATEWAY_UI_GITHUB_CONNECT_CODES]).toEqual([
      "rejected",
      "unreachable",
      "not_configured",
      "vault_locked",
      "vault_unavailable",
      "busy",
      "signed_out",
      "expired",
      "failed",
      "denied",
    ]);
  });

  test("GitHub names follow the vault's rules", () => {
    for (const login of ["a", "fake-user", "A-1", "a".repeat(39)])
      expect(isGatewayUiGithubLogin(login), login).toBe(true);
    for (const login of ["", "a".repeat(40), "a_b", "a.b", "a/b", " a", 7])
      expect(isGatewayUiGithubLogin(login), String(login)).toBe(false);
    for (const repo of ["r", "a.b", "a_b-c", ".github", "...", "r".repeat(100)])
      expect(isGatewayUiGithubRepoName("owner", repo), repo).toBe(true);
    for (const repo of [".", "..", "", "a/b", "r".repeat(101), "a b", 7])
      expect(isGatewayUiGithubRepoName("owner", repo), String(repo)).toBe(
        false,
      );
    expect(isGatewayUiGithubRepoName("a_b", "repo")).toBe(false);
  });

  test("a GitHub check request is exactly owner and repo", () => {
    expect(
      decodeGatewayUiGithubCheckRequest({ owner: "castlabs", repo: "r" }),
    ).toEqual({ owner: "castlabs", repo: "r" });
    for (const value of [
      null,
      [],
      "castlabs/r",
      { owner: "castlabs" },
      { repo: "r" },
      { owner: "castlabs", repo: "r", access: "write" },
      { owner: "castlabs", repo: "r", token: "x" },
      { owner: "castlabs", repo: "r", userId: "u2" },
      { owner: "castlabs", repo: 7 },
      { owner: "castlabs", repo: ".." },
      { owner: "a".repeat(40), repo: "r" },
      { owner: "castlabs", repo: "a/b" },
    ])
      expect(
        decodeGatewayUiGithubCheckRequest(value),
        JSON.stringify(value),
      ).toBeUndefined();
  });

  test("a GitHub check answer keeps the repository and expiry, never a token", () => {
    expect(
      decodeGatewayUiGithubCheck({
        repository: "castlabs/r",
        expiresAt: 1_800_000_000_000,
        token: LEAK_SENTINEL,
      }),
    ).toEqual({ repository: "castlabs/r", expiresAt: 1_800_000_000_000 });
    for (const value of [
      null,
      { repository: "castlabs/r" },
      { repository: "castlabs/r", expiresAt: "1" },
      { repository: "castlabs/r", expiresAt: Number.NaN },
      { repository: "castlabs/r", expiresAt: 0 },
      { repository: "castlabs", expiresAt: 1 },
      { repository: "castlabs/a/b", expiresAt: 1 },
      { repository: "castlabs/..", expiresAt: 1 },
      { repository: 7, expiresAt: 1 },
    ])
      expect(
        decodeGatewayUiGithubCheck(value),
        JSON.stringify(value),
      ).toBeUndefined();
  });

  test("a GitHub status keeps patProblem only as other_user (Task-1566)", () => {
    expect(
      decodeGatewayUiGithub({
        offered: true,
        connected: true,
        login: "acme-dev",
        patProblem: "other_user",
      }),
    ).toEqual({
      offered: true,
      connected: true,
      login: "acme-dev",
      patProblem: "other_user",
    });
    for (const patProblem of ["rejected", "x", true])
      expect(
        decodeGatewayUiGithub({ offered: true, connected: true, patProblem }),
      ).toEqual({ offered: true, connected: true });
  });

  test("a personal access token status: configured required; unknown or unsafe fields and any token drop (Task-1566)", () => {
    expect(decodeGatewayUiGithubPat({ configured: false })).toEqual({
      configured: false,
    });
    // Not configured carries nothing else.
    expect(
      decodeGatewayUiGithubPat({
        configured: false,
        login: "acme-dev",
        problem: "rejected",
      }),
    ).toEqual({ configured: false });
    const full = {
      configured: true,
      login: "acme-dev",
      tokenKind: "fine-grained",
      addedAt: 1_900_000_000_000,
    };
    for (const problem of ["rejected", "other_user", "identity_unproven"])
      expect(
        decodeGatewayUiGithubPat({
          ...full,
          problem,
          token: LEAK_SENTINEL,
        }),
      ).toEqual({ ...full, problem });
    expect(
      decodeGatewayUiGithubPat({
        configured: true,
        login: "a b",
        tokenKind: "oauth",
        addedAt: -1,
        problem: "x",
      }),
    ).toEqual({ configured: true });
    for (const value of [undefined, null, [], "x", { configured: "true" }])
      expect(decodeGatewayUiGithubPat(value)).toBeUndefined();
  });

  test("a personal access token set takes exactly a bounded token string (Task-1566)", () => {
    expect(decodeGatewayUiGithubPatSetRequest({ token: "abc" })).toEqual({
      token: "abc",
    });
    expect(
      decodeGatewayUiGithubPatSetRequest({ token: "x".repeat(300) }),
    ).toEqual({ token: "x".repeat(300) });
    for (const value of [
      undefined,
      null,
      [],
      {},
      { token: "" },
      { token: 7 },
      { token: "x".repeat(301) },
      { token: "abc", userId: "u2" },
    ])
      expect(
        decodeGatewayUiGithubPatSetRequest(value),
        JSON.stringify(value)?.slice(0, 40),
      ).toBeUndefined();
  });
});

describe("gateway UI Google wire model (Task-1573)", () => {
  const auth = (name: string) => `https://www.googleapis.com/auth/${name}`;

  test("the granted areas come from the granted scope string only", () => {
    expect([...GATEWAY_UI_GOOGLE_AREAS]).toEqual([
      "gmail",
      "drive",
      "calendar",
      "meet",
    ]);
    // AC10's partial-grant fixture: Drive and Calendar, not Gmail or Meet.
    expect(
      gatewayUiGoogleAreas(
        `openid email ${auth("drive.readonly")} ${auth("calendar.readonly")}`,
      ),
    ).toEqual(["drive", "calendar"]);
    expect(
      gatewayUiGoogleAreas(
        [
          "openid",
          "email",
          "profile",
          auth("meetings.space.readonly"),
          auth("gmail.modify"),
          auth("drive.readonly"),
          auth("calendar.readonly"),
        ].join(" "),
      ),
    ).toEqual(["gmail", "drive", "calendar", "meet"]);
    expect(gatewayUiGoogleAreas(auth("gmail.readonly"))).toEqual(["gmail"]);
    // Drive's full scope, the edge's default since Task-1713, alone covers
    // Drive; a grant with both counts once.
    expect(gatewayUiGoogleAreas(auth("drive"))).toEqual(["drive"]);
    expect(
      gatewayUiGoogleAreas(`${auth("drive")} ${auth("drive.readonly")}`),
    ).toEqual(["drive"]);
    for (const scope of [
      "",
      "openid email",
      // Short names, other scopes and near misses do not count.
      "gmail.modify drive.readonly",
      "drive",
      auth("drivex"),
      `${auth("drive")}x`,
      auth("drive").toUpperCase(),
      auth("drive.file"),
      auth("calendar"),
      `${auth("drive.readonly")}x`,
      `x${auth("drive.readonly")}`,
      auth("drive.readonly").toUpperCase(),
    ])
      expect(gatewayUiGoogleAreas(scope), scope).toEqual([]);
  });

  test("a Google status needs both booleans; unknown problems and areas, an unsafe email, the scope and any token drop", () => {
    const LEAK = "fake-t1573-leak-sentinel";
    expect(
      decodeGatewayUiGoogle({
        offered: true,
        connected: true,
        email: "fake.user@example.test",
        granted: ["calendar", "drive", "drive", "docs", 7],
        scope: LEAK,
        accessToken: LEAK,
        refreshToken: LEAK,
      }),
    ).toEqual({
      offered: true,
      connected: true,
      email: "fake.user@example.test",
      granted: ["drive", "calendar"],
    });
    expect(
      decodeGatewayUiGoogle({ offered: true, connected: true, granted: [] }),
    ).toEqual({ offered: true, connected: true, granted: [] });
    expect(
      decodeGatewayUiGoogle({ offered: true, connected: true, granted: "x" }),
    ).toEqual({ offered: true, connected: true });
    expect(decodeGatewayUiGoogle({ offered: false, connected: false })).toEqual(
      { offered: false, connected: false },
    );
    for (const problem of [
      "vault_locked",
      "vault_unavailable",
      "invalid",
      "rejected",
    ])
      expect(
        decodeGatewayUiGoogle({ offered: true, connected: false, problem }),
      ).toEqual({ offered: true, connected: false, problem });
    expect(
      decodeGatewayUiGoogle({ offered: true, connected: false, problem: "x" }),
    ).toEqual({ offered: true, connected: false });
    for (const email of ["", "  ", "a\u202e@b", "x".repeat(257), 7])
      expect(
        decodeGatewayUiGoogle({ offered: true, connected: true, email }),
      ).toEqual({ offered: true, connected: true });
    for (const value of [
      null,
      "x",
      { offered: true },
      { connected: true },
      { offered: "true", connected: true },
    ])
      expect(decodeGatewayUiGoogle(value)).toBeUndefined();
  });

  test("a Google connect start decodes only with Google's authorization endpoint", () => {
    expect(GOOGLE_AUTHORIZE_URL).toBe(
      "https://accounts.google.com/o/oauth2/v2/auth",
    );
    const ok =
      "https://accounts.google.com/o/oauth2/v2/auth?client_id=FAKE_ID&state=FAKE_STATE&access_type=offline";
    expect(
      decodeGatewayUiGoogleConnectStart({ authorizeUrl: ok, token: "x" }),
    ).toEqual({ authorizeUrl: ok });
    for (const authorizeUrl of [
      "http://accounts.google.com/o/oauth2/v2/auth?x=1",
      "https://accounts.google.com.evil.example/o/oauth2/v2/auth?x=1",
      "https://u:p@accounts.google.com/o/oauth2/v2/auth?x=1",
      "https://accounts.google.com/o/oauth2/v2/auth#x",
      "https://accounts.google.com/o/oauth2/auth?x=1",
      "https://accounts.google.com:8443/o/oauth2/v2/auth?x=1",
      "https://oauth2.googleapis.com/o/oauth2/v2/auth?x=1",
      "https://github.com/login/oauth/authorize?x=1",
      "not a url",
      7,
    ])
      expect(
        decodeGatewayUiGoogleConnectStart({ authorizeUrl }),
        String(authorizeUrl),
      ).toBeUndefined();
    expect(decodeGatewayUiGoogleConnectStart(null)).toBeUndefined();
  });

  test("the Google connect codes are fixed", () => {
    expect([...GATEWAY_UI_GOOGLE_CONNECT_CODES]).toEqual([
      "account_mismatch",
      "not_configured",
      "unavailable",
      "signed_out",
      "expired",
      "failed",
      "denied",
    ]);
  });
});

describe("gateway UI API key wire model (Task-1609)", () => {
  test("a status keeps only its fixed members, never a key", () => {
    expect(decodeGatewayUiApiKey({ configured: false, key: "k" })).toEqual({
      configured: false,
    });
    expect(
      decodeGatewayUiApiKey({
        configured: true,
        addedAt: 1700000000000,
        problem: "rejected",
        key: "secret",
      }),
    ).toEqual({
      configured: true,
      addedAt: 1700000000000,
      problem: "rejected",
    });
    expect(
      decodeGatewayUiApiKey({ configured: true, addedAt: -1, problem: "x" }),
    ).toEqual({ configured: true });
    expect(decodeGatewayUiApiKey({ addedAt: 1 })).toBeUndefined();
    const problems: readonly GatewayUiApiKeyProblem[] =
      GATEWAY_UI_API_KEY_PROBLEMS;
    for (const problem of problems)
      expect(decodeGatewayUiApiKey({ configured: true, problem })).toEqual({
        configured: true,
        problem,
      });
  });

  test("a set request is exactly a bounded key", () => {
    const request: GatewayUiApiKeySetRequest = { key: "k" };
    expect(decodeGatewayUiApiKeySetRequest(request)).toEqual(request);
    expect(
      decodeGatewayUiApiKeySetRequest({
        key: "k".repeat(GATEWAY_UI_API_KEY_MAX_CHARS),
      }),
    ).toBeDefined();
    for (const bad of [
      { key: "" },
      { key: "k".repeat(GATEWAY_UI_API_KEY_MAX_CHARS + 1) },
      { key: "k", userId: "u" },
      { token: "k" },
      { key: 1 },
      "k",
    ])
      expect(decodeGatewayUiApiKeySetRequest(bad)).toBeUndefined();
  });
});

describe("gateway UI tool switches (Task-1551 V7)", () => {
  const ON = {
    available: true,
    enabled: true,
    source: "default",
    defaultEnabled: true,
  } as const;
  const ROW = {
    name: "jira_get_issue",
    effect: "read",
    pandeck: ON,
    mcp: { available: false },
  } as const;

  test("a set is exactly name, channel and value", () => {
    const set = { name: "jira_get_issue", channel: "mcp", enabled: false };
    expect(decodeGatewayUiToolSet(set)).toEqual(set);
    expect(decodeGatewayUiToolSet({ ...set, enabled: null })).toEqual({
      ...set,
      enabled: null,
    });
    expect(
      decodeGatewayUiToolSet({ ...set, channel: "pandeck", enabled: true }),
    ).toEqual({ ...set, channel: "pandeck", enabled: true });
    for (const bad of [
      null,
      [],
      "jira_get_issue",
      { name: "jira_get_issue", channel: "mcp" },
      { ...set, userId: "u2" },
      { ...set, enabled: "off" },
      { ...set, enabled: 0 },
      { ...set, channel: "both" },
      { ...set, name: "Jira_get_issue" },
      { ...set, name: "jira-get-issue" },
      { ...set, name: "1jira" },
      { ...set, name: "" },
      { ...set, name: `a${"b".repeat(128)}` },
    ])
      expect(decodeGatewayUiToolSet(bad), JSON.stringify(bad)).toBeUndefined();
    expect(
      decodeGatewayUiToolSet({ ...set, name: `a${"b".repeat(127)}` }),
    ).toBeDefined();
  });

  test("the list decodes its cells and drops extra fields; one malformed row rejects it", () => {
    expect(decodeGatewayUiTools({ tools: [] })).toEqual({ tools: [] });
    expect(
      decodeGatewayUiTools({
        tools: [
          { ...ROW, extra: 1, pandeck: { ...ON, extra: 1 } },
          {
            name: "jira_mutate_issue",
            effect: "write",
            pandeck: { ...ON, enabled: false, source: "set" },
            mcp: { available: false, enabled: true },
          },
        ],
      }),
    ).toEqual({
      tools: [
        ROW,
        {
          name: "jira_mutate_issue",
          effect: "write",
          pandeck: { ...ON, enabled: false, source: "set" },
          mcp: { available: false },
        },
      ],
    });
    for (const bad of [
      null,
      {},
      { tools: {} },
      { tools: [{ ...ROW, name: "Bad" }] },
      { tools: [{ ...ROW, effect: "delete" }] },
      { tools: [{ ...ROW, mcp: undefined }] },
      { tools: [{ ...ROW, pandeck: { ...ON, source: "user" } }] },
      { tools: [{ ...ROW, pandeck: { ...ON, enabled: "yes" } }] },
      { tools: [{ ...ROW, pandeck: { ...ON, defaultEnabled: undefined } }] },
      { tools: [{ ...ROW, pandeck: { available: "true" } }] },
      { tools: [ROW, null] },
    ])
      expect(decodeGatewayUiTools(bad), JSON.stringify(bad)).toBeUndefined();
  });
});

describe("gateway UI compatible accounts (Task-1617)", () => {
  const LOGIN = {
    id: "claude-a",
    provider: "claude",
    name: "Work",
    needsLogin: false,
  };
  const COMPAT = {
    id: "openai-compatible-000000000001",
    provider: "openai-compatible",
    name: "Local",
    endpoint: {
      baseUrl: "http://127.0.0.1:4000/v1",
      apiKeyConfigured: true,
      thinkingFormat: "qwen",
      models: [{ id: "qwen", name: "Qwen", contextWindow: 32_768 }],
      revision: 2,
    },
  };

  test("decodes both kinds; a login entry drops extra members", () => {
    expect(
      decodeGatewayUiAccounts({
        accounts: [{ ...LOGIN, token: "never" }, COMPAT],
      }),
    ).toEqual({ accounts: [LOGIN, COMPAT] });
    const empty = {
      ...COMPAT,
      endpoint: { ...COMPAT.endpoint, baseUrl: "", models: [], revision: 0 },
    };
    expect(decodeGatewayUiAccounts({ accounts: [empty] })).toEqual({
      accounts: [empty],
    });
  });

  test("refuses the whole list for an unknown provider, a missing endpoint or any key member", () => {
    const endpoint = COMPAT.endpoint;
    for (const entry of [
      { ...LOGIN, provider: "gemini" },
      { ...COMPAT, provider: "openai" },
      { id: COMPAT.id, provider: COMPAT.provider, name: COMPAT.name },
      { ...COMPAT, endpoint: null },
      { ...COMPAT, apiKey: LEAK_SENTINEL },
      { ...COMPAT, needsLogin: false },
      { ...COMPAT, endpoint: { ...endpoint, apiKey: LEAK_SENTINEL } },
      { ...COMPAT, endpoint: { ...endpoint, revision: undefined } },
      { ...COMPAT, endpoint: { ...endpoint, revision: -1 } },
      { ...COMPAT, endpoint: { ...endpoint, apiKeyConfigured: "yes" } },
      { ...COMPAT, endpoint: { ...endpoint, thinkingFormat: "" } },
      { ...COMPAT, endpoint: { ...endpoint, models: {} } },
      {
        ...COMPAT,
        endpoint: {
          ...endpoint,
          models: [{ id: "m", name: "m", contextWindow: 0 }],
        },
      },
      {
        ...COMPAT,
        endpoint: {
          ...endpoint,
          models: [
            { id: "m", name: "m", contextWindow: 1, apiKey: LEAK_SENTINEL },
          ],
        },
      },
    ])
      expect(
        decodeGatewayUiAccounts({ accounts: [LOGIN, entry] }),
        JSON.stringify(entry),
      ).toBeUndefined();
  });

  test("a save request keeps exactly its own members, each typed and bounded", () => {
    const full = {
      accountId: COMPAT.id,
      name: "Local",
      baseUrl: "https://llm.test/v1",
      apiKey: "sk-fake",
      clearApiKey: false,
      thinkingFormat: "none",
    };
    expect(decodeGatewayUiCompatSaveRequest(full)).toEqual(full);
    expect(decodeGatewayUiCompatSaveRequest({})).toEqual({});
    // Structure only: the edge judges names, URLs, keys and formats.
    expect(
      decodeGatewayUiCompatSaveRequest({ name: " ", thinkingFormat: "x" }),
    ).toEqual({ name: " ", thinkingFormat: "x" });
    expect(
      decodeGatewayUiCompatSaveRequest({
        apiKey: "k".repeat(GATEWAY_UI_COMPAT_FIELD_MAX_CHARS),
      }),
    ).toBeDefined();
    for (const value of [
      undefined,
      null,
      "x",
      [],
      { userId: "u2" },
      { name: "a", userId: "u2" },
      { accountId: COMPAT.id, models: { forRevision: 2, list: [] } },
      { accountId: "" },
      { accountId: "a".repeat(129) },
      { accountId: 1 },
      { name: 1 },
      { baseUrl: null },
      { apiKey: 7 },
      { apiKey: "k".repeat(GATEWAY_UI_COMPAT_FIELD_MAX_CHARS + 1) },
      { clearApiKey: "true" },
      { thinkingFormat: false },
    ])
      expect(
        decodeGatewayUiCompatSaveRequest(value),
        JSON.stringify(value),
      ).toBeUndefined();
  });

  test("a save answer is exactly the account's id", () => {
    expect(decodeGatewayUiCompatSave({ accountId: COMPAT.id })).toEqual({
      accountId: COMPAT.id,
    });
    for (const value of [
      undefined,
      null,
      [],
      {},
      { accountId: "" },
      { accountId: 1 },
      { accountId: "a".repeat(129) },
      { accountId: COMPAT.id, apiKey: "sk-fake" },
    ])
      expect(
        decodeGatewayUiCompatSave(value),
        JSON.stringify(value),
      ).toBeUndefined();
  });

  // S-T (Task-1617 PR2): model discovery's request and answer.
  test("a discovery request is exactly {accountId}, the id bounded", () => {
    expect(decodeGatewayUiCompatTestRequest({ accountId: COMPAT.id })).toEqual({
      accountId: COMPAT.id,
    });
    expect(
      decodeGatewayUiCompatTestRequest({ accountId: "a".repeat(128) }),
    ).toEqual({ accountId: "a".repeat(128) });
    for (const value of [
      undefined,
      null,
      [],
      "x",
      {},
      { accountId: "" },
      { accountId: 1 },
      { accountId: "a".repeat(129) },
      { accountId: COMPAT.id, userId: "u2" },
      { accountId: COMPAT.id, models: [] },
    ])
      expect(
        decodeGatewayUiCompatTestRequest(value),
        JSON.stringify(value),
      ).toBeUndefined();
  });

  test("a discovery answer is exactly {models}, a count 0..1000", () => {
    for (const models of [0, 1, 1000])
      expect(decodeGatewayUiCompatTest({ models })).toEqual({ models });
    for (const value of [
      undefined,
      null,
      [],
      {},
      { models: -1 },
      { models: 1001 },
      { models: 1.5 },
      { models: "2" },
      { models: 2, accountId: COMPAT.id },
    ])
      expect(
        decodeGatewayUiCompatTest(value),
        JSON.stringify(value),
      ).toBeUndefined();
  });

  test("the error union carries the discovery codes", () => {
    const codes: GatewayUiError["error"][] = [
      "compat_unreachable",
      "compat_tls",
      "compat_rejected",
      "compat_not_found",
      "compat_failed",
      "compat_timeout",
      "compat_invalid_models",
      "compat_credential_echo",
      "compat_key_missing",
    ];
    expect(new Set(codes).size).toBe(9);
  });
});
