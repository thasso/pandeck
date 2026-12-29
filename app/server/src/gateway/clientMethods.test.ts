/**
 * Gateway client 1.1 (Task-1463 P6a) and 1.2 (Task-1441 P7a, file answers in
 * `clientMethodsFiles.test.ts`), 1.4's `git.credential` and 1.5's
 * `git.pushTicket` (Task-1447): the version and its compatibility,
 * the edge's `tools.prepare`/`tools.apply` request decoders and the client's
 * shallow answer decoders with their byte caps. The caps mirror the edge's
 * own; this pins them equal. Every value is fake.
 */
import { randomBytes } from "node:crypto";
import { describe, expect, test } from "vitest";
import {
  PREPARE_ANSWER_MAX_BYTES as EDGE_PREPARE_MAX,
  RESULT_MAX_BYTES,
} from "../gatewayTools/twoPhase.ts";
import { WorkerMethodError } from "../workerProtocol/connection.ts";
import {
  openAiCompatibleApiKeyError,
  openAiCompatibleBaseUrlError,
} from "../../../shared/openAiCompatibleValidation.ts";
import {
  ACCOUNT_ROUTING_MINOR,
  ACCOUNT_UPDATE_MINOR,
  APPLY_ANSWER_MAX_BYTES,
  CLIENT_METHODS,
  FORGEJO_API_ANSWER_MAX,
  FORGEJO_API_BYTES_MAX,
  FORGEJO_KEYED_STATUS_MINOR,
  COMPAT_ACCOUNTS_MINOR,
  COMPAT_FAILURES,
  decodeAccountUpdate,
  decodeAccounts,
  decodeCompatSave,
  isCompatFailure,
  GATEWAY_CLIENT_PROTOCOL,
  GATEWAY_CLIENT_VERSION,
  GITHUB_API_FAILURES,
  GIT_CREDENTIAL_FAILURES,
  GMAIL_WATCH_MINOR,
  decodeGmailWatchAnswer,
  decodeGmailWatchRequest,
  LOGIN_CLEAR_MINOR,
  SCHEDULE_WAKE_MINOR,
  PREPARE_ANSWER_MAX_BYTES,
  TEMPO_API_MINOR,
  TOOLS_CHANGED_MINOR,
  base64Length,
  decodeApplyAnswer,
  decodeClientIdentity,
  decodeForgejoInstance,
  decodeForgejoStatusAnswer,
  decodeKeyedStatusAnswer,
  decodeForgejoApiAnswer,
  decodeForgejoApiRequest,
  encodeForgejoApiAnswer,
  gatewayClientSpeaks,
  shownClientVersion,
  decodeGitCredentialRequest,
  decodeGitPushTicketRequest,
  encodeGitCredential,
  encodeGitPushTicket,
  integrationFailure,
  isIntegrationFailure,
  decodePrepareAnswer,
  decodeToolApply,
  decodeToolCall,
  decodeToolAnswer,
  decodeToolPrepare,
  TOOL_CARD_PAYLOAD_MINOR,
  decodeGithubPatStatusAnswer,
  decodeGoogleStatusAnswer,
  decodeIntegration,
  decodeIntegrationSet,
  decodeIntegrationStatusRequest,
  decodeLoginClear,
  decodeSlackStatusAnswer,
  INTEGRATION_STATUS_MINOR,
  SETTINGS_FAILURES,
  SETTINGS_MINOR,
  decodeScheduleWakeSet,
  decodeScheduleWakeSetAnswer,
  decodeScheduleWakeAttended,
  decodeScheduleWakeAttendedAnswer,
  decodeScheduleWakeRelease,
  decodeScheduleWakeReleaseAnswer,
  decodeScheduleWakeProbe,
  decodeSettingsEventsFrame,
  decodeSettingsItems,
  decodeSettingsItemsAnswer,
  decodeSettingsSubscribe,
  decodeSettingsSubscribeAnswer,
  decodeSettingsWrite,
  decodeSettingsWriteAnswer,
  encodeSettingsWriteRequest,
} from "./clientMethods.ts";
import {
  SETTINGS_BATCH_MAX,
  SETTINGS_ENTRIES_MAX,
  SETTINGS_VALUE_MAX_BYTES,
  SETTINGS_VALUE_MAX_DEPTH,
} from "./settingsProfiles.ts";
import { MAX_COMPAT_MODELS } from "./compatEndpoint.ts";
import { isCompatAllowed, routeFor } from "./upstreams.ts";

function invalidParams(run: () => unknown): void {
  let thrown: unknown;
  try {
    run();
  } catch (err) {
    thrown = err;
  }
  expect(thrown).toBeInstanceOf(WorkerMethodError);
  expect((thrown as WorkerMethodError).code).toBe("invalid_params");
}

describe("tool card payloads (1.21)", () => {
  test("opts in only on JSON true, and not via tool arguments or prepare", () => {
    expect(TOOL_CARD_PAYLOAD_MINOR).toBe(21);
    const name = "google_calendar_list_events";
    for (const cardPayload of [false, null, "true", 1, {}])
      expect(decodeToolCall({ json: { name, cardPayload } })).toEqual({
        name,
        args: {},
      });
    expect(decodeToolCall({ json: { name, cardPayload: true } })).toEqual({
      name,
      args: {},
      cardPayload: true,
    });
    expect(
      decodeToolCall({ json: { name, args: { cardPayload: true } } }),
    ).toEqual({ name, args: { cardPayload: true } });
    expect(decodeToolPrepare({ json: { name, cardPayload: true } })).toEqual({
      name,
      args: {},
    });
  });

  test("takes a string if requested and drops unsolicited data regardless of shape", () => {
    const base = { ok: true, text: "{}" };
    const payload = { json: { ...base, cardPayload: '{"events":[]}' } };
    expect(decodeToolAnswer(payload)).toEqual(base);
    expect(decodeToolAnswer(payload, { cardPayload: true })).toEqual(
      payload.json,
    );
    const malformed = { json: { ...base, cardPayload: {} } };
    expect(decodeToolAnswer(malformed, { cardPayload: false })).toEqual(base);
    expect(() => decodeToolAnswer(malformed, { cardPayload: true })).toThrow();
  });
});

describe("gmail.watch (1.24)", () => {
  const binding = { mode: "gateway", digest: "ab".repeat(32) };
  const request = {
    kind: "thread",
    binding,
    threadId: "18c0ffee_Thread-1",
    sender: "first.last+tag@example.com",
  };
  test("minor, method and closed requests without streams or extra fields", () => {
    expect(GMAIL_WATCH_MINOR).toBe(24);
    expect(CLIENT_METHODS.gmailWatch).toBe("gmail.watch");
    expect(gatewayClientSpeaks("gateway-client/1.23", GMAIL_WATCH_MINOR)).toBe(
      false,
    );
    expect(gatewayClientSpeaks("gateway-client/1.24", GMAIL_WATCH_MINOR)).toBe(
      true,
    );
    expect(decodeGmailWatchRequest({ json: { kind: "identity" } })).toEqual({
      kind: "identity",
    });
    expect(decodeGmailWatchRequest({ json: request })).toEqual(request);
    for (const json of [
      { kind: "identity", binding },
      { ...request, path: "/gmail/v1/users/me/messages" },
      { ...request, url: "https://gmail.googleapis.com/" },
      { ...request, scope: "gmail.modify" },
      { ...request, query: { format: "full" } },
      { ...request, sender: "Name <first.last@example.com>" },
      { ...request, sender: "First.Last@example.com" },
      { ...request, sender: "a@example.com, b@example.com" },
      { ...request, threadId: "https://mail.google.com/mail/u/0/#inbox/x" },
      { ...request, threadId: "x".repeat(129) },
      { ...request, binding: { ...binding, subject: "s" } },
      { ...request, binding: { mode: "other", digest: binding.digest } },
      { kind: "messages", binding, threadId: request.threadId },
    ])
      invalidParams(() => decodeGmailWatchRequest({ json }));
    invalidParams(() =>
      decodeGmailWatchRequest({ json: request, text: { body: "x" } }),
    );
    invalidParams(() =>
      decodeGmailWatchRequest({
        json: request,
        bytes: { body: new Uint8Array(1) },
      }),
    );
  });
  test("answers: exact shape, distinct bounded IDs and closed codes; the largest fits 256 KiB", () => {
    const thread = {
      kind: "thread",
      binding,
      threadId: request.threadId,
      messages: [
        { id: "m1", qualifies: true },
        { id: "m2", qualifies: false },
      ],
    };
    expect(
      decodeGmailWatchAnswer({ json: { ok: true, result: thread } }),
    ).toEqual({ ok: true, result: thread });
    expect(
      decodeGmailWatchAnswer({
        json: { ok: false, code: "rate_limited", retryAfterSeconds: 30 },
      }),
    ).toEqual({ ok: false, code: "rate_limited", retryAfterSeconds: 30 });
    const ids = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        id: `m${i}`.padEnd(120, "x"),
        qualifies: false,
      }));
    expect(
      decodeGmailWatchAnswer({
        json: { ok: true, result: { ...thread, messages: ids(1000) } },
      }),
    ).toMatchObject({ ok: true });
    for (const json of [
      { ok: true, result: { ...thread, messages: ids(1001) } },
      { ok: true, result: { ...thread, messages: [] } },
      {
        ok: true,
        result: {
          ...thread,
          messages: [
            { id: "m1", qualifies: true },
            { id: "m1", qualifies: false },
          ],
        },
      },
      {
        ok: true,
        result: {
          ...thread,
          messages: [{ id: "m1", qualifies: true, from: "x" }],
        },
      },
      { ok: true, result: { ...thread, subject: "hello" } },
      { ok: true, result: { kind: "identity", binding, email: "a@b.example" } },
      { ok: false, code: "upstream text" },
      { ok: false, code: "not_found", retryAfterSeconds: 5 },
      { ok: false, code: "rate_limited", retryAfterSeconds: 3601 },
      { ok: false, code: "unavailable", message: "Google said" },
    ])
      expect(() => decodeGmailWatchAnswer({ json })).toThrow(
        "Invalid Gmail Watch answer",
      );
    expect(() =>
      decodeGmailWatchAnswer({
        json: { ok: true, result: thread },
        text: { body: "x" },
      }),
    ).toThrow("Invalid Gmail Watch answer");
    // The largest valid answer, 1,000 IDs of 128 characters, fits the cap.
    const huge = Array.from({ length: 1000 }, (_, i) => ({
      id: `${i}`.padStart(128, "y"),
      qualifies: false,
    }));
    const big = { ok: true, result: { ...thread, messages: huge } };
    expect(Buffer.byteLength(JSON.stringify(big))).toBeLessThan(256 * 1024);
    expect(decodeGmailWatchAnswer({ json: big })).toMatchObject({ ok: true });
  });
});

describe("Schedule wake (1.23)", () => {
  const bootId = "a0".repeat(16);
  const buildId = "11111111-1111-4111-8111-111111111111";
  test("minor and exact JSON requests", () => {
    expect(SCHEDULE_WAKE_MINOR).toBe(23);
    expect(
      gatewayClientSpeaks("gateway-client/1.22", SCHEDULE_WAKE_MINOR),
    ).toBe(false);
    expect(
      gatewayClientSpeaks("gateway-client/1.23", SCHEDULE_WAKE_MINOR),
    ).toBe(true);
    for (const dueAtMs of [null, 0, Number.MAX_SAFE_INTEGER])
      expect(decodeScheduleWakeSet({ json: { bootId, dueAtMs } })).toEqual({
        bootId,
        dueAtMs,
      });
    for (const dueAtMs of [
      1.01,
      Infinity,
      "1",
      undefined,
      Number.MAX_SAFE_INTEGER + 1,
    ])
      invalidParams(() => decodeScheduleWakeSet({ json: { bootId, dueAtMs } }));
    invalidParams(() =>
      decodeScheduleWakeSet({
        json: { bootId, dueAtMs: null, workspaceId: buildId },
      }),
    );
    for (const id of ["A".repeat(32), `${bootId}\n`, "123", null])
      invalidParams(() => decodeScheduleWakeAttended({ json: { bootId: id } }));
    expect(decodeScheduleWakeAttended({ json: { bootId } })).toEqual({
      bootId,
    });
    invalidParams(() =>
      decodeScheduleWakeAttended({ json: { bootId, clientId: "someone" } }),
    );
    expect(decodeScheduleWakeRelease({ json: { bootId, buildId } })).toEqual({
      bootId,
      buildId,
    });
    invalidParams(() =>
      decodeScheduleWakeRelease({ json: { bootId, buildId: "manual" } }),
    );
    invalidParams(() =>
      decodeScheduleWakeRelease({
        json: { bootId, buildId },
        text: { body: "extra" },
      }),
    );
    expect(decodeScheduleWakeProbe({ json: {} })).toBeUndefined();
    invalidParams(() => decodeScheduleWakeProbe({ json: { bootId } }));
    invalidParams(() =>
      decodeScheduleWakeProbe({
        json: {},
        byteParts: { junk: [new Uint8Array(0)] },
      }),
    );
  });

  test("Schedule wake persistence fence answers carry no storage or release authority", () => {
    const answer = {
      support: "unavailable",
      reason: "state_write",
      stored: false,
    };
    const lastWake = { dueAtMs: 2000, outcome: "failed", code: "state_write" };
    expect(decodeScheduleWakeSetAnswer({ json: answer })).toEqual(answer);
    expect(
      decodeScheduleWakeSetAnswer({ json: { ...answer, lastWake } }),
    ).toEqual({
      ...answer,
      lastWake,
    });
    for (const json of [
      { ...answer, stored: true },
      {
        ...answer,
        scheduledStart: { buildId, dueAtMs: 2000, attended: false },
      },
      { ...answer, lastWake: { dueAtMs: 2000, outcome: "started" } },
      { ...answer, lastWake: { ...lastWake, code: "client_online" } },
      { ...answer, lastWake: { ...lastWake, workspaceStatus: "stopped" } },
    ])
      expect(() => decodeScheduleWakeSetAnswer({ json })).toThrow();
  });

  test("closed answers include only the outcome, IDs and instants", () => {
    const answer = {
      support: "available",
      stored: true,
      scheduledStart: { buildId, dueAtMs: 2000, attended: false },
      lastWake: {
        dueAtMs: 20,
        outcome: "failed",
        code: "coder_not_stopped",
        workspaceStatus: "dormant",
      },
    };
    expect(decodeScheduleWakeSetAnswer({ json: answer })).toEqual(answer);
    const locked = {
      stored: true,
      support: "unavailable",
      reason: "vault_unavailable",
    };
    expect(decodeScheduleWakeSetAnswer({ json: locked })).toEqual(locked);
    for (const value of [
      { ...locked, reason: "unknown" },
      { ...answer, reason: "rebind_needed" },
      { support: "unavailable", stored: false },
      { ...answer, token: "canary" },
      { ...answer, lastWake: { ...answer.lastWake, code: "CANARY" } },
      {
        ...answer,
        lastWake: { ...answer.lastWake, workspaceStatus: "CANARY" },
      },
      { ...answer, scheduledStart: { ...answer.scheduledStart, bootId } },
    ])
      expect(() => decodeScheduleWakeSetAnswer({ json: value })).toThrow();
    expect(
      decodeScheduleWakeAttendedAnswer({ json: { applied: false } }),
    ).toEqual({ applied: false });
    expect(() =>
      decodeScheduleWakeAttendedAnswer({ json: { applied: "true" } }),
    ).toThrow();
    expect(
      decodeScheduleWakeReleaseAnswer({ json: { released: true } }),
    ).toEqual({ released: true });
    expect(
      decodeScheduleWakeReleaseAnswer({ json: { refused: "not_owner" } }),
    ).toEqual({ refused: "not_owner" });
    expect(() =>
      decodeScheduleWakeReleaseAnswer({ json: { refused: "CANARY" } }),
    ).toThrow();
    expect(() =>
      decodeScheduleWakeReleaseAnswer({
        json: { refused: "used", released: true },
      }),
    ).toThrow();
  });
});

describe("the version", () => {
  test("is 1.24; every 1.x peer is compatible, another major is not", () => {
    expect(GATEWAY_CLIENT_VERSION).toBe("gateway-client/1.24");
    const { compatible } = GATEWAY_CLIENT_PROTOCOL;
    expect(compatible("gateway-client/1.0")).toBe(true);
    expect(compatible("gateway-client/1.1")).toBe(true);
    expect(compatible("gateway-client/1.2")).toBe(true);
    expect(compatible("gateway-client/1.3")).toBe(true);
    expect(compatible("gateway-client/1.4")).toBe(true);
    expect(compatible("gateway-client/1.5")).toBe(true);
    expect(compatible("gateway-client/1.6")).toBe(true);
    expect(compatible("gateway-client/1.7")).toBe(true);
    expect(compatible("gateway-client/1.8")).toBe(true);
    expect(compatible("gateway-client/1.9")).toBe(true);
    expect(compatible("gateway-client/1.10")).toBe(true);
    expect(compatible("gateway-client/1.11")).toBe(true);
    expect(compatible("gateway-client/1.12")).toBe(true);
    expect(compatible("gateway-client/1.13")).toBe(true);
    expect(compatible("gateway-client/1.14")).toBe(true);
    expect(compatible("gateway-client/1.15")).toBe(true);
    expect(compatible("gateway-client/1.16")).toBe(true);
    expect(compatible("gateway-client/1.17")).toBe(true);
    expect(compatible("gateway-client/1.18")).toBe(true);
    expect(compatible("gateway-client/1.19")).toBe(true);
    expect(compatible("gateway-client/1.20")).toBe(true);
    expect(compatible("gateway-client/1.21")).toBe(true);
    expect(compatible("gateway-client/1.22")).toBe(true);
    expect(compatible("gateway-client/1.23")).toBe(true);
    expect(compatible("gateway-client/1.24")).toBe(true);
    expect(compatible("gateway-client/2.0")).toBe(false);
    expect(compatible("gateway-client/0.9")).toBe(false);
    expect(compatible("gateway-control/1.1")).toBe(false);
  });

  test("1.13 (Task-1551): tools.changed, its minor, and the shown handshake version", () => {
    expect(CLIENT_METHODS.toolsChanged).toBe("tools.changed");
    expect(TOOLS_CHANGED_MINOR).toBe(13);
    expect(
      gatewayClientSpeaks("gateway-client/1.13", TOOLS_CHANGED_MINOR),
    ).toBe(true);
    // 1.12 is Task-1608's `tempo.api` only: no policy capability.
    expect(TEMPO_API_MINOR).toBe(12);
    expect(
      gatewayClientSpeaks("gateway-client/1.12", TOOLS_CHANGED_MINOR),
    ).toBe(false);
    expect(GITHUB_API_FAILURES.github_tool_off).toBe(
      "This tool is turned off for Pandeck on the gateway page.",
    );
    expect(shownClientVersion("gateway-client/1.13")).toBe(
      "gateway-client/1.13",
    );
    expect(shownClientVersion("gateway-client/1.13 <script>")).toBe("unknown");
    expect(shownClientVersion("gateway-client/01.9")).toBe("unknown");
    expect(shownClientVersion(undefined)).toBe("unknown");
  });

  test("1.19 (Task-1652): the four settings methods and their minor", () => {
    expect([
      CLIENT_METHODS.settingsSubscribe,
      CLIENT_METHODS.settingsItems,
      CLIENT_METHODS.settingsWrite,
      CLIENT_METHODS.settingsEvents,
    ]).toEqual([
      "settings.subscribe",
      "settings.items",
      "settings.write",
      "settings.events",
    ]);
    expect(SETTINGS_MINOR).toBe(19);
    expect(gatewayClientSpeaks("gateway-client/1.19", SETTINGS_MINOR)).toBe(
      true,
    );
    expect(gatewayClientSpeaks("gateway-client/1.18", SETTINGS_MINOR)).toBe(
      false,
    );
    expect(gatewayClientSpeaks(GATEWAY_CLIENT_VERSION, SETTINGS_MINOR)).toBe(
      true,
    );
  });

  test("names both new methods", () => {
    expect([CLIENT_METHODS.toolsPrepare, CLIENT_METHODS.toolsApply]).toEqual([
      "tools.prepare",
      "tools.apply",
    ]);
  });
});

test("1.17 accounts retain loginRunning; old lists omit it and malformed flags are refused", () => {
  const account = {
    id: "claude-a",
    provider: "claude",
    name: "A",
    needsLogin: false,
    enabled: true,
  };
  const decode = (row: object) => decodeAccounts({ json: { accounts: [row] } });
  expect(decode(account)).toEqual([account]);
  for (const loginRunning of [true, false]) {
    const row = { ...account, loginRunning };
    expect(decode(row)).toEqual([row]);
  }
  for (const loginRunning of ["yes", 1, null])
    expect(() => decode({ ...account, loginRunning })).toThrow(
      "account list is malformed",
    );
});

test("1.18 accounts retain valid Enterprise and Priority; old lists omit them and malformed values are refused", () => {
  const login = {
    id: "claude-a",
    provider: "claude",
    name: "A",
    needsLogin: false,
    enabled: true,
  };
  const compat = {
    id: "openai-compatible-0123456789ab",
    provider: "openai-compatible",
    name: "Local",
    enabled: true,
    needsLogin: false,
    endpoint: {
      baseUrl: "https://llm.example.test/v1",
      apiKeyConfigured: false,
      thinkingFormat: "none",
      models: [],
      revision: 1,
    },
  };
  const decode = (row: object) => decodeAccounts({ json: { accounts: [row] } });
  for (const account of [login, compat]) {
    expect(decode(account)).toEqual([account]);
    for (const routing of [
      { enterprise: true, priority: 5 },
      { enterprise: false, priority: -3 },
      { enterprise: true },
      { priority: 0 },
    ]) {
      const row = { ...account, ...routing };
      expect(decode(row)).toEqual([row]);
    }
    for (const routing of [
      { enterprise: "yes" },
      { enterprise: 1 },
      { enterprise: null },
      { priority: 1.5 },
      { priority: "2" },
      { priority: 2 ** 53 },
      { priority: null },
    ])
      expect(() => decode({ ...account, ...routing })).toThrow(
        "account list is malformed",
      );
  }
});

describe("the edge's request decoders", () => {
  test("1.17 logins.clear takes just a valid account id", () => {
    expect(CLIENT_METHODS.loginClear).toBe("logins.clear");
    expect(LOGIN_CLEAR_MINOR).toBe(17);
    expect(gatewayClientSpeaks(GATEWAY_CLIENT_VERSION, LOGIN_CLEAR_MINOR)).toBe(
      true,
    );
    expect(gatewayClientSpeaks("gateway-client/1.16", LOGIN_CLEAR_MINOR)).toBe(
      false,
    );
    expect(decodeLoginClear({ json: { accountId: "claude-a" } })).toBe(
      "claude-a",
    );
    for (const json of [
      {},
      { accountId: "bad/id" },
      { accountId: "claude-a", userId: "u1" },
      { accountId: "claude-a", extra: false },
    ])
      invalidParams(() => decodeLoginClear({ json }));
    invalidParams(() =>
      decodeLoginClear({
        json: { accountId: "claude-a" },
        text: { extra: "" },
      }),
    );
  });

  test("1.16 accounts.update takes only an id and at least one typed field", () => {
    expect(CLIENT_METHODS.updateAccount).toBe("accounts.update");
    expect(ACCOUNT_UPDATE_MINOR).toBe(16);
    expect(
      gatewayClientSpeaks(GATEWAY_CLIENT_VERSION, ACCOUNT_UPDATE_MINOR),
    ).toBe(true);
    expect(
      gatewayClientSpeaks("gateway-client/1.15", ACCOUNT_UPDATE_MINOR),
    ).toBe(false);
    for (const json of [
      { accountId: "claude-a", name: "A" },
      { accountId: "claude-a", enabled: false },
      { accountId: "claude-a", name: "A", enabled: true },
    ])
      expect(decodeAccountUpdate({ json })).toEqual(json);
    for (const json of [
      { accountId: "claude-a" },
      { accountId: "claude-a", name: 7 },
      { accountId: "claude-a", enabled: "false" },
      { accountId: "bad/id", enabled: true },
      { accountId: "claude-a", enabled: true, extra: 7 },
      { accountId: "claude-a", enabled: true, userId: "u1" },
    ])
      invalidParams(() => decodeAccountUpdate({ json }));
  });

  test("1.18 accounts.update also takes a boolean Enterprise and a safe-integer Priority", () => {
    expect(ACCOUNT_ROUTING_MINOR).toBe(18);
    expect(
      gatewayClientSpeaks(GATEWAY_CLIENT_VERSION, ACCOUNT_ROUTING_MINOR),
    ).toBe(true);
    expect(
      gatewayClientSpeaks("gateway-client/1.17", ACCOUNT_ROUTING_MINOR),
    ).toBe(false);
    for (const json of [
      { accountId: "claude-a", enterprise: true },
      { accountId: "claude-a", enterprise: false },
      { accountId: "claude-a", priority: -3 },
      { accountId: "claude-a", priority: 0 },
      {
        accountId: "claude-a",
        name: "A",
        enabled: false,
        enterprise: true,
        priority: 7,
      },
    ])
      expect(decodeAccountUpdate({ json })).toEqual(json);
    for (const json of [
      { accountId: "claude-a" },
      { accountId: "claude-a", enterprise: "yes" },
      { accountId: "claude-a", enterprise: null },
      { accountId: "claude-a", priority: 1.5 },
      { accountId: "claude-a", priority: 2 ** 53 },
      { accountId: "claude-a", priority: "2" },
      { accountId: "claude-a", priority: 2, userId: "u1" },
    ])
      invalidParams(() => decodeAccountUpdate({ json }));
  });

  test("tools.prepare reads as tools.call", () => {
    expect(
      decodeToolPrepare({
        json: { name: "jira_mutate_issue", args: { a: 1 } },
      }),
    ).toEqual({ name: "jira_mutate_issue", args: { a: 1 } });
    expect(decodeToolPrepare({ json: { name: "jira_mutate_issue" } })).toEqual({
      name: "jira_mutate_issue",
      args: {},
    });
    invalidParams(() => decodeToolPrepare({ json: { name: "Bad" } }));
    invalidParams(() =>
      decodeToolPrepare({ json: { name: "jira_mutate_issue", args: [] } }),
    );
  });

  test("tools.apply takes a name, a site of at most 253 characters and an items array, unchecked", () => {
    const items = [{ clientId: "jira_0" }, "anything"];
    expect(
      decodeToolApply({
        json: { name: "jira_mutate_issue", site: "a.atlassian.net", items },
      }),
    ).toEqual({
      name: "jira_mutate_issue",
      request: { site: "a.atlassian.net", items },
    });
    for (const json of [
      { site: "a", items: [] },
      { name: "x-y", site: "a", items: [] },
      { name: "jira_mutate_issue", items: [] },
      { name: "jira_mutate_issue", site: "", items: [] },
      { name: "jira_mutate_issue", site: "a".repeat(254), items: [] },
      { name: "jira_mutate_issue", site: 1, items: [] },
      { name: "jira_mutate_issue", site: "a" },
      { name: "jira_mutate_issue", site: "a", items: {} },
    ])
      invalidParams(() => decodeToolApply({ json }));
    expect(
      decodeToolApply({
        json: { name: "jira_mutate_issue", site: "a".repeat(253), items: [] },
      }).request.site,
    ).toHaveLength(253);
  });
});

describe("the client's answer decoders", () => {
  test("their caps are the edge's", () => {
    expect(APPLY_ANSWER_MAX_BYTES).toBe(RESULT_MAX_BYTES);
    expect(PREPARE_ANSWER_MAX_BYTES).toBe(EDGE_PREPARE_MAX);
  });

  test("a prepare answer: the proposal as sent, or a failure with a known code", () => {
    const proposal = {
      ok: true,
      site: "a.atlassian.net",
      items: [{ clientId: "jira_0" }],
      warnings: ["w"],
    };
    expect(decodePrepareAnswer({ json: proposal })).toEqual(proposal);
    expect(
      decodePrepareAnswer({
        json: { ok: false, code: "weird", message: "x".repeat(600) },
      }),
    ).toEqual({ ok: false, code: "failed", message: "x".repeat(500) });
    for (const json of [
      { ...proposal, ok: "yes" },
      { ...proposal, site: 1 },
      { ...proposal, items: "x" },
      { ...proposal, items: [1] },
      { ...proposal, items: Array.from({ length: 201 }, () => ({})) },
      { ...proposal, warnings: [1] },
      { ...proposal, warnings: Array.from({ length: 11 }, () => "w") },
      { ...proposal, warnings: undefined },
      null,
    ])
      expect(() => decodePrepareAnswer({ json })).toThrow(/malformed/);
  });

  test("decodes 200 records for prepare, apply, and failure item effects", () => {
    const items = Array.from({ length: 200 }, (_, index) => ({ index }));
    const prepared = decodePrepareAnswer({
      json: { ok: true, site: "google", items, warnings: [] },
    });
    expect(prepared.ok).toBe(true);
    if (prepared.ok) expect(prepared.items).toHaveLength(200);

    const applied = decodeApplyAnswer({
      json: {
        ok: true,
        results: items.map((item) => ({ ...item, effects: "none" })),
        effects: "none",
      },
    });
    expect(applied.ok).toBe(true);
    if (applied.ok) expect(applied.results).toHaveLength(200);

    const failed = decodeApplyAnswer({
      json: {
        ok: false,
        code: "timeout",
        message: "late",
        effects: "none",
        itemEffects: Array.from({ length: 200 }, () => "none"),
      },
    });
    expect(failed.ok).toBe(false);
    if (!failed.ok) expect(failed.itemEffects).toHaveLength(200);
  });

  test("an apply answer: the records as sent, or a failure whose effects read possible unless none", () => {
    const results = [{ effects: "possible", resultIssueKey: "STAR-1" }];
    const unwritten = [{ effects: "none", error: "Not applied" }];
    for (const json of [
      { ok: true, results, effects: "possible" },
      { ok: true, results: unwritten, effects: "none", trimmed: true },
    ])
      expect(decodeApplyAnswer({ json })).toEqual(json);
    expect(
      decodeApplyAnswer({
        json: {
          ok: false,
          code: "timeout",
          message: "late",
          effects: "possible",
          itemEffects: ["possible", "none", "bogus"],
        },
      }),
    ).toEqual({
      ok: false,
      code: "timeout",
      message: "late",
      effects: "possible",
      itemEffects: ["possible", "none", "possible"],
    });
    expect(
      decodeApplyAnswer({ json: { ok: false, code: "failed", message: "x" } }),
    ).toEqual({ ok: false, code: "failed", message: "x", effects: "possible" });
    expect(
      decodeApplyAnswer({
        json: { ok: false, code: "invalid_params", effects: "none" },
      }),
    ).toEqual({
      ok: false,
      code: "invalid_params",
      message: "",
      effects: "none",
    });
    for (const json of [
      { ok: true, results, effects: "maybe" },
      { ok: true, results },
      // The root never says none beside a possible record (v03).
      { ok: true, results, effects: "none" },
      { ok: true, results, effects: "none", trimmed: false },
      { ok: true, results: [1], effects: "none" },
      {
        ok: true,
        results: Array.from({ length: 201 }, () => ({})),
        effects: "none",
      },
      { ok: "true", results, effects: "none" },
      "text",
    ])
      expect(() => decodeApplyAnswer({ json })).toThrow(/malformed/);
  });

  test("a failure after the apply started: its records, trimmed and item effects, when well formed", () => {
    const results = [
      { effects: "possible", resultIssueKey: "STAR-200" },
      { effects: "possible", error: "interrupted" },
    ];
    const failure = {
      ok: false,
      code: "timeout",
      message: "late",
      effects: "possible",
      itemEffects: ["possible", "possible"],
    };
    expect(decodeApplyAnswer({ json: { ...failure, results } })).toEqual({
      ...failure,
      results,
    });
    expect(
      decodeApplyAnswer({ json: { ...failure, results, trimmed: true } }),
    ).toEqual({ ...failure, results, trimmed: true });
    // Records that are not records are left out; the failure stays.
    for (const bad of ["x", [1], Array.from({ length: 201 }, () => ({}))])
      expect(
        decodeApplyAnswer({
          json: { ...failure, results: bad, trimmed: true },
        }),
      ).toEqual(failure);
    // A root none beside a possible record or item is undecodable.
    for (const json of [
      { ...failure, effects: "none", results },
      { ...failure, effects: "none", itemEffects: ["none", "possible"] },
      { ...failure, effects: "none", itemEffects: ["bogus"] },
    ])
      expect(() => decodeApplyAnswer({ json })).toThrow(/effects disagree/);
    expect(
      decodeApplyAnswer({
        json: {
          ...failure,
          effects: "none",
          itemEffects: ["none"],
          results: [{ effects: "none" }],
        },
      }),
    ).toMatchObject({ effects: "none", results: [{ effects: "none" }] });
  });

  test("an answer over its cap is refused, whatever its shape", () => {
    const over = (max: number, base: object) => {
      const bytes = Buffer.byteLength(JSON.stringify({ ...base, pad: "" }));
      return { ...base, pad: "a".repeat(max - bytes + 1) };
    };
    expect(() =>
      decodeApplyAnswer({
        json: over(APPLY_ANSWER_MAX_BYTES, {
          ok: true,
          results: [],
          effects: "none",
        }),
      }),
    ).toThrow(/over its size/);
    expect(() =>
      decodePrepareAnswer({
        json: over(PREPARE_ANSWER_MAX_BYTES, {
          ok: false,
          code: "failed",
          message: "x",
        }),
      }),
    ).toThrow(/over its size/);
  });
});

describe("git.credential (1.4, Task-1446)", () => {
  test("its name, and its failure texts are its own, never the integration table's", () => {
    expect(CLIENT_METHODS.gitCredential).toBe("git.credential");
    const integrationTexts = [
      "integration_invalid",
      "integration_rejected",
      "integration_unreachable",
      "vault_unavailable",
      "tools_unavailable",
      "integration_busy",
      "integration_sign_in_required",
    ].map((code) => {
      expect(isIntegrationFailure(code)).toBe(true);
      try {
        integrationFailure(code as Parameters<typeof integrationFailure>[0]);
      } catch (err) {
        return (err as WorkerMethodError).message;
      }
      throw new Error("no refusal");
    });
    expect(Object.keys(GIT_CREDENTIAL_FAILURES).sort()).toEqual([
      "git_busy",
      "git_denied",
      "git_not_connected",
      "git_reconnect",
      "vault_locked",
      "vault_unavailable",
    ]);
    // `vault_locked` is the one code whose plain text both tables share by
    // design (plan v03 §2); every other git text is its own.
    for (const [code, text] of Object.entries(GIT_CREDENTIAL_FAILURES))
      if (code !== "vault_locked") expect(integrationTexts).not.toContain(text);
  });

  test("the decoder takes exactly host, path and access as strings and no stream", () => {
    const ok = { host: "github.com", path: "o/r", access: "read" };
    expect(decodeGitCredentialRequest({ json: ok })).toEqual(ok);
    for (const json of [
      { host: "github.com", path: "o/r" },
      { ...ok, userId: "u2" },
      { ...ok, host: 1 },
      { ...ok, path: null },
      { ...ok, access: ["read"] },
      null,
      [],
      "o/r",
    ])
      invalidParams(() => decodeGitCredentialRequest({ json }));
    invalidParams(() =>
      decodeGitCredentialRequest({ json: ok, text: { message: "x" } }),
    );
    invalidParams(() =>
      decodeGitCredentialRequest({
        json: ok,
        bytes: { chunk: Buffer.from("x") },
      }),
    );
  });

  test("the answer is a fresh object of exactly token and expiresAt", () => {
    const vault = { ok: true, token: "fake-t", expiresAt: 5, extra: "x" };
    const payload = encodeGitCredential(vault);
    expect(payload.json).toEqual({ token: "fake-t", expiresAt: 5 });
    expect(payload.json).not.toBe(vault);
  });
});

describe("git.pushTicket (1.5, Task-1447)", () => {
  test("is named git.pushTicket", () => {
    expect(CLIENT_METHODS.gitPushTicket).toBe("git.pushTicket");
  });

  test("the decoder takes exactly host and path as strings and no stream", () => {
    const ok = { host: "github.com", path: "o/r.git" };
    expect(decodeGitPushTicketRequest({ json: ok })).toEqual(ok);
    // The values are the edge's to check (`gitPush.ts`), not the decoder's.
    expect(
      decodeGitPushTicketRequest({ json: { host: "x", path: "y" } }),
    ).toEqual({ host: "x", path: "y" });
    for (const json of [
      { host: "github.com" },
      { ...ok, access: "write" },
      { ...ok, access: "read" },
      { ...ok, userId: "u2" },
      { ...ok, host: 1 },
      { ...ok, path: ["o/r"] },
      null,
      [],
      "o/r",
    ])
      invalidParams(() => decodeGitPushTicketRequest({ json }));
    invalidParams(() =>
      decodeGitPushTicketRequest({ json: ok, text: { message: "x" } }),
    );
    invalidParams(() =>
      decodeGitPushTicketRequest({
        json: ok,
        bytes: { chunk: Buffer.from("x") },
      }),
    );
  });

  test("the answer is a fresh object of exactly ticket and expiresAt", () => {
    // A fresh in-memory value; no ticket literal is committed.
    const ticket = `pdpt_${randomBytes(32).toString("base64url")}`;
    const minted = { ticket, expiresAt: 5, extra: "x" };
    const payload = encodeGitPushTicket(minted);
    expect(payload.json).toEqual({ ticket, expiresAt: 5 });
    expect(payload.json).not.toBe(minted);
  });
});

describe("forgejo.api's codecs (1.8, Task-1607)", () => {
  const instance = "https://git.example.test";
  const decode = (json: unknown) => decodeForgejoApiRequest({ json });

  test("the method is forgejo.api and the bounds are the plan's", () => {
    expect(CLIENT_METHODS.forgejoApi).toBe("forgejo.api");
    expect(FORGEJO_API_BYTES_MAX).toBe(25 * 1024 * 1024);
    expect(FORGEJO_API_ANSWER_MAX).toBe(56 * 1024 * 1024);
    // The largest valid body (contents.get, 40 MiB) fits with room to spare.
    expect(base64Length(40 * 1024 * 1024)).toBeLessThan(
      FORGEJO_API_ANSWER_MAX - 1024 * 1024,
    );
  });

  test("a request decodes to exactly its fields, json mode by default, repeated keys as lists", () => {
    expect(
      decode({
        instance,
        method: "GET",
        path: "/notifications",
        query: { "status-types": ["unread", "pinned"], all: "true" },
      }),
    ).toEqual({
      instance,
      method: "GET",
      path: "/notifications",
      query: { "status-types": ["unread", "pinned"], all: ["true"] },
      mode: "json",
    });
    expect(
      decode({
        instance,
        method: "GET",
        path: "/o/r/raw/a",
        mode: "bytes",
        maxBytes: 25 * 1024 * 1024,
      }),
    ).toMatchObject({ mode: "bytes", maxBytes: 25 * 1024 * 1024 });
    expect(
      decode({ instance, method: "POST", path: "/x", body: { a: 1 } }).body,
    ).toEqual({ value: { a: 1 }, text: '{"a":1}' });
    // `__proto__` is no query key Forgejo reads: refused, never dropped.
    invalidParams(() =>
      decode({
        instance,
        method: "GET",
        path: "/x",
        query: JSON.parse('{"__proto__":"x"}'),
      }),
    );
  });

  test("every other shape is invalid_params", () => {
    const base = { instance, method: "GET", path: "/user" };
    for (const json of [
      null,
      [],
      { ...base, extra: 1 },
      { ...base, userId: "u2" },
      { method: "GET", path: "/user" },
      { ...base, instance: "" },
      { ...base, instance: "x".repeat(2049) },
      { ...base, instance: 1 },
      { ...base, method: "get" },
      { ...base, path: "user" },
      { ...base, path: "//evil.test/user" },
      { ...base, path: "/user#x" },
      { ...base, path: "/user?x=1" },
      { ...base, path: "/u ser" },
      { ...base, query: [] },
      { ...base, query: { q: 1 } },
      { ...base, query: { q: ["a", 1] } },
      { ...base, query: { q: Array(17).fill("a") } },
      { ...base, query: { q: "x".repeat(2049) } },
      { ...base, query: { "1q": "x" } },
      {
        ...base,
        query: Object.fromEntries(
          Array.from({ length: 17 }, (_, i) => [`k${i}`, "v"]),
        ),
      },
      { ...base, body: "x".repeat(1024 * 1024) },
      { ...base, mode: "raw" },
      { ...base, mode: "text", maxBytes: 1 },
      { ...base, mode: "bytes" },
      { ...base, mode: "bytes", maxBytes: 0 },
      { ...base, mode: "bytes", maxBytes: 1.5 },
      { ...base, mode: "bytes", maxBytes: 25 * 1024 * 1024 + 1 },
    ])
      invalidParams(() => decode(json));
    invalidParams(() =>
      decodeForgejoApiRequest({ json: base, text: { s: "x" } }),
    );
  });

  const answer = {
    status: 200,
    totalCount: 3,
    location: null,
    body: Buffer.from([0, 255, 0xc3, 0x28]),
    truncated: false,
    login: "fake.user-1",
  };

  test("an answer round-trips with its body as standard base64", () => {
    const payload = encodeForgejoApiAnswer(answer);
    expect((payload.json as { body: string }).body).toBe("AP/DKA==");
    expect(decodeForgejoApiAnswer(payload, 4)).toEqual(answer);
    const moved = {
      ...answer,
      status: 302,
      location: "https://elsewhere.example/x",
      body: Buffer.alloc(0),
    };
    expect(decodeForgejoApiAnswer(encodeForgejoApiAnswer(moved), 0)).toEqual(
      moved,
    );
  });

  test("a malformed answer is refused: keys, status, totalCount, location only on a 3xx, base64 alphabet and length, the bound, login", () => {
    const json = encodeForgejoApiAnswer(answer).json as Record<string, unknown>;
    for (const bad of [
      { ...json, extra: 1 },
      { ...json, status: 99 },
      { ...json, status: 600 },
      { ...json, totalCount: -1 },
      { ...json, totalCount: "3" },
      { ...json, location: "https://x" },
      { ...json, status: 301, location: "x".repeat(2049) },
      { ...json, body: "AP/DKA=" },
      { ...json, body: "AP_DKA==" },
      { ...json, body: "AP/D\nKA==" },
      { ...json, body: 1 },
      { ...json, truncated: "no" },
      { ...json, login: "" },
      { ...json, login: "a b" },
      { ...json, token: "x" },
    ])
      expect(() => decodeForgejoApiAnswer({ json: bad }, 4)).toThrow(
        /forgejo\.api answer is malformed/,
      );
    // Over the caller's bound, encoded or decoded.
    expect(() => decodeForgejoApiAnswer({ json }, 3)).toThrow(/malformed/);
    expect(() =>
      decodeForgejoApiAnswer({ json, bytes: { b: new Uint8Array(1) } }, 4),
    ).toThrow(/malformed/);
  });
});

describe("OpenAI-compatible accounts (1.9, Task-1610)", () => {
  const endpoint = {
    baseUrl: "https://llm.example.test/v1",
    apiKeyConfigured: true,
    thinkingFormat: "openai",
    models: [
      {
        id: "m1",
        name: "M1",
        input: ["text"],
        contextWindow: 8192,
        maxTokens: 1024,
        reasoning: true,
      },
    ],
    revision: 3,
  };
  const compat = {
    id: "openai-compatible-0123456789ab",
    provider: "openai-compatible",
    name: "Local",
    enabled: true,
    needsLogin: false,
    endpoint,
  };
  const login = {
    id: "claude-gw",
    provider: "claude",
    name: "Claude",
    enabled: true,
    needsLogin: false,
  };

  test("1.9 speaks compatible accounts; 1.8 and 1.7 do not", () => {
    expect(COMPAT_ACCOUNTS_MINOR).toBe(9);
    expect(
      gatewayClientSpeaks("gateway-client/1.9", COMPAT_ACCOUNTS_MINOR),
    ).toBe(true);
    expect(
      gatewayClientSpeaks("gateway-client/1.8", COMPAT_ACCOUNTS_MINOR),
    ).toBe(false);
    expect(
      gatewayClientSpeaks("gateway-client/1.7", COMPAT_ACCOUNTS_MINOR),
    ).toBe(false);
    expect(CLIENT_METHODS.compatSave).toBe("compat.save");
  });

  test("the compatible minor compares numerically: 1.10 speaks it, and 1.9 is not 1.10", () => {
    expect(
      gatewayClientSpeaks("gateway-client/1.10", COMPAT_ACCOUNTS_MINOR),
    ).toBe(true);
    expect(gatewayClientSpeaks("gateway-client/1.9", 10)).toBe(false);
    expect(gatewayClientSpeaks("gateway-client/1.10", 10)).toBe(true);
  });

  test("the account list carries a compatible entry's endpoint, never a key", () => {
    expect(decodeAccounts({ json: { accounts: [login, compat] } })).toEqual([
      login,
      compat,
    ]);
    // A compatible entry needs its endpoint, and never needs a login.
    const { endpoint: _dropped, ...bare } = compat;
    expect(() => decodeAccounts({ json: { accounts: [bare] } })).toThrow();
    expect(() =>
      decodeAccounts({ json: { accounts: [{ ...compat, needsLogin: true }] } }),
    ).toThrow();
    // A key anywhere on an entry refuses the answer.
    expect(() =>
      decodeAccounts({ json: { accounts: [{ ...compat, apiKey: "sk-x" }] } }),
    ).toThrow();
    expect(() =>
      decodeAccounts({
        json: {
          accounts: [{ ...compat, endpoint: { ...endpoint, apiKey: "sk-x" } }],
        },
      }),
    ).not.toThrow();
    expect(
      JSON.stringify(
        decodeAccounts({
          json: {
            accounts: [
              { ...compat, endpoint: { ...endpoint, apiKey: "sk-x" } },
            ],
          },
        }),
      ),
    ).not.toContain("sk-x");
    // A login entry may not carry an endpoint.
    expect(() =>
      decodeAccounts({ json: { accounts: [{ ...login, endpoint }] } }),
    ).toThrow();
    expect(() =>
      decodeAccounts({
        json: {
          accounts: [
            {
              ...compat,
              endpoint: {
                ...endpoint,
                baseUrl: `https://x.test/${"p".repeat(2048)}`,
              },
            },
          ],
        },
      }),
    ).toThrow();
  });

  test("compat.save decodes exact keys, a create XOR an edit, and bounded models", () => {
    expect(decodeCompatSave({ json: { name: "Local" } })).toEqual({
      name: "Local",
    });
    expect(
      decodeCompatSave({
        json: {
          accountId: compat.id,
          baseUrl: "https://x.test",
          apiKey: "sk-x",
          clearApiKey: false,
          thinkingFormat: "qwen",
          models: { forRevision: 3, list: endpoint.models },
        },
      }),
    ).toEqual({
      accountId: compat.id,
      baseUrl: "https://x.test",
      apiKey: "sk-x",
      clearApiKey: false,
      thinkingFormat: "qwen",
      models: { forRevision: 3, list: endpoint.models },
    });
    invalidParams(() => decodeCompatSave({ json: { name: "x", extra: 1 } }));
    invalidParams(() => decodeCompatSave({ json: {} }));
    invalidParams(() =>
      decodeCompatSave({ json: { name: "x", accountId: compat.id } }),
    );
    invalidParams(() => decodeCompatSave({ json: { name: "  " } }));
    invalidParams(() =>
      decodeCompatSave({
        json: { accountId: compat.id, thinkingFormat: "weird" },
      }),
    );
    invalidParams(() =>
      decodeCompatSave({
        json: { accountId: compat.id, apiKey: "k".repeat(8193) },
      }),
    );
    invalidParams(() =>
      decodeCompatSave({
        json: { name: "x", models: { forRevision: 0, list: [] } },
      }),
    );
    invalidParams(() =>
      decodeCompatSave({
        json: {
          accountId: compat.id,
          models: { forRevision: 0, list: [], more: 1 },
        },
      }),
    );
    let thrown: unknown;
    try {
      decodeCompatSave({
        json: {
          accountId: compat.id,
          models: {
            forRevision: 0,
            list: Array.from({ length: MAX_COMPAT_MODELS + 1 }, (_, i) => ({
              ...endpoint.models[0],
              id: `m${i}`,
            })),
          },
        },
      });
    } catch (err) {
      thrown = err;
    }
    expect((thrown as WorkerMethodError).code).toBe("compat_invalid_models");
    expect(() =>
      decodeCompatSave({
        json: {
          accountId: compat.id,
          models: {
            forRevision: 0,
            list: [{ ...endpoint.models[0], id: "x".repeat(513) }],
          },
        },
      }),
    ).toThrow(COMPAT_FAILURES.compat_invalid_models);
  });

  test("its failures are fixed codes and texts; the URL and key texts are the shared validators'", () => {
    expect(isCompatFailure("compat_stale")).toBe(true);
    expect(isCompatFailure("weird")).toBe(false);
    expect(COMPAT_FAILURES.compat_invalid_url).toBe(
      openAiCompatibleBaseUrlError("ftp://x"),
    );
    expect(COMPAT_FAILURES.compat_invalid_key).toBe(
      openAiCompatibleApiKeyError("two words"),
    );
  });

  test("a server lease may list models; an engine lease only posts completions", () => {
    const route = (path: string) => routeFor(`/compat${path}`)!;
    expect(
      isCompatAllowed(route("/v1/chat/completions"), "POST", "/v1", "engine"),
    ).toBe(true);
    expect(isCompatAllowed(route("/v1/models"), "GET", "/v1", "server")).toBe(
      true,
    );
    expect(isCompatAllowed(route("/v1/models"), "GET", "/v1", "engine")).toBe(
      false,
    );
    expect(isCompatAllowed(route("/v1/models"), "POST", "/v1", "server")).toBe(
      false,
    );
    expect(isCompatAllowed(route("/v2/models"), "GET", "/v1", "server")).toBe(
      false,
    );
    expect(
      isCompatAllowed(route("/v1/embeddings"), "POST", "/v1", "server"),
    ).toBe(false);
  });
});

describe("1.15 Forgejo instance and status answers", () => {
  test("the minor gates hello and the three new status integrations", () => {
    expect(FORGEJO_KEYED_STATUS_MINOR).toBe(15);
    expect(
      gatewayClientSpeaks("gateway-client/1.14", FORGEJO_KEYED_STATUS_MINOR),
    ).toBe(false);
    expect(
      gatewayClientSpeaks(GATEWAY_CLIENT_VERSION, FORGEJO_KEYED_STATUS_MINOR),
    ).toBe(true);
  });

  test("hello accepts null and canonical HTTPS only without affecting identity", () => {
    const identity = { clientId: "client", userId: "user" };
    for (const value of ["https://g.test/forgejo", null]) {
      const answer = { json: { ...identity, forgejoInstance: value } };
      expect(decodeForgejoInstance(answer)).toBe(value);
      expect(decodeClientIdentity(answer)).toEqual(identity);
    }
    expect(decodeClientIdentity({ json: identity })).toEqual(identity);
    expect(decodeForgejoInstance({ json: identity })).toBeUndefined();
    for (const value of [
      42,
      {},
      "",
      "https://Git.example.test/",
      "http://g.test",
      "https://user@g.test",
      "https://g.test?x=y",
      "https://g.test#f",
    ]) {
      expect(
        decodeForgejoInstance({ json: { forgejoInstance: value } }),
      ).toBeUndefined();
    }
  });

  test("credential status decoders project only known fields", () => {
    expect(
      decodeForgejoStatusAnswer({
        json: {
          token: {
            configured: true,
            login: "alice._-",
            problem: "reconnect",
            addedAt: 123,
            secret: "fake",
          },
        },
      }),
    ).toEqual({
      token: { configured: true, login: "alice._-", problem: "reconnect" },
    });
    expect(
      decodeKeyedStatusAnswer({
        json: {
          key: {
            configured: true,
            problem: "rejected",
            addedAt: 123,
            secret: "fake",
          },
        },
      }),
    ).toEqual({ key: { configured: true, problem: "rejected" } });
  });
});

describe("integrations.status for GitHub, Slack and Google (1.14, Task-1631)", () => {
  test("is spoken from 1.14, compared numerically", () => {
    expect(INTEGRATION_STATUS_MINOR).toBe(14);
    expect(
      gatewayClientSpeaks("gateway-client/1.13", INTEGRATION_STATUS_MINOR),
    ).toBe(false);
    expect(
      gatewayClientSpeaks("gateway-client/1.14", INTEGRATION_STATUS_MINOR),
    ).toBe(true);
    expect(
      gatewayClientSpeaks(GATEWAY_CLIENT_VERSION, INTEGRATION_STATUS_MINOR),
    ).toBe(true);
  });

  test("status takes the seven integrations; set and clear stay Atlassian-only", () => {
    for (const integration of [
      "atlassian",
      "github",
      "slack",
      "google",
      "forgejo",
      "context7",
      "brave",
    ])
      expect(
        decodeIntegrationStatusRequest({ json: { integration, check: true } }),
      ).toEqual({ integration, check: true });
    expect(
      decodeIntegrationStatusRequest({ json: { integration: "slack" } }),
    ).toEqual({ integration: "slack", check: false });
    for (const integration of ["tempo", "", 1, undefined])
      invalidParams(() =>
        decodeIntegrationStatusRequest({ json: { integration } }),
      );
    invalidParams(() =>
      decodeIntegrationStatusRequest({
        json: { integration: "github", check: "yes" },
      }),
    );
    for (const integration of [
      "slack",
      "github",
      "google",
      "forgejo",
      "context7",
      "brave",
    ]) {
      invalidParams(() =>
        decodeIntegrationSet({
          json: { integration, site: "x", email: "y", token: "z" },
        }),
      );
      invalidParams(() => decodeIntegration({ json: { integration } }));
    }
  });

  test("a GitHub answer is the closed shape or malformed", () => {
    expect(decodeGithubPatStatusAnswer({ json: { pat: null } })).toEqual({
      pat: null,
    });
    expect(
      decodeGithubPatStatusAnswer({ json: { pat: { configured: false } } }),
    ).toEqual({ pat: { configured: false } });
    expect(
      decodeGithubPatStatusAnswer({
        json: {
          pat: {
            configured: true,
            login: "a".repeat(39),
            problem: "other_user",
            tokenKind: "classic",
          },
        },
      }),
    ).toEqual({
      pat: { configured: true, login: "a".repeat(39), problem: "other_user" },
    });
    for (const json of [
      {},
      { pat: {} },
      { pat: { configured: true } },
      { pat: { configured: true, login: "a".repeat(40) } },
      { pat: { configured: true, login: "a b" } },
      { pat: { configured: true, login: "acme", problem: "vault_locked" } },
      [],
    ])
      expect(() => decodeGithubPatStatusAnswer({ json })).toThrow(/malformed/);
  });

  test("a Slack answer: an empty name is none, a long one or unknown problem malformed", () => {
    expect(
      decodeSlackStatusAnswer({ json: { connected: true, teamName: "Acme" } }),
    ).toEqual({ connected: true, teamName: "Acme" });
    expect(
      decodeSlackStatusAnswer({ json: { connected: true, teamName: "" } }),
    ).toEqual({ connected: true });
    expect(
      decodeSlackStatusAnswer({
        json: { connected: true, teamName: "a".repeat(200) },
      }),
    ).toEqual({ connected: true, teamName: "a".repeat(200) });
    expect(
      decodeSlackStatusAnswer({
        json: { connected: false, problem: "vault_locked" },
      }),
    ).toEqual({ connected: false, problem: "vault_locked" });
    for (const json of [
      {},
      { connected: true, teamName: "a".repeat(201) },
      { connected: true, teamName: 1 },
      { connected: false, problem: "other" },
    ])
      expect(() => decodeSlackStatusAnswer({ json })).toThrow(/malformed/);
  });

  test("a Google answer carries an email, never the scope", () => {
    expect(
      decodeGoogleStatusAnswer({
        json: { connected: true, email: "a@b.test", scope: "openid" },
      }),
    ).toEqual({ connected: true, email: "a@b.test" });
    expect(decodeGoogleStatusAnswer({ json: { connected: false } })).toEqual({
      connected: false,
    });
    for (const json of [
      { connected: true },
      { connected: true, email: "" },
      { connected: true, email: "a".repeat(255) },
      { connected: false, problem: "nope" },
      { connected: "yes" },
    ])
      expect(() => decodeGoogleStatusAnswer({ json })).toThrow(/malformed/);
  });
});

describe("1.19 settings profile codecs (Task-1652 AC7, AC10)", () => {
  const MARKER = "value-marker-7f3c";
  const NAMESPACE = "0123456789abcdef0123456789abcdef";
  const json = (value: unknown) => ({ json: value });

  function refusedWith(code: string, run: () => unknown): void {
    let thrown: unknown;
    try {
      run();
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(WorkerMethodError);
    const failure = thrown as WorkerMethodError;
    expect(failure.code).toBe(code);
    // A fixed text: never the request's path or value.
    expect(failure.message).not.toContain(MARKER);
    expect(failure.message).not.toContain("ui.theme");
  }

  test("each refusal has one fixed text", () => {
    expect(Object.keys(SETTINGS_FAILURES).sort()).toEqual([
      "already_initialized",
      "not_initialized",
      "settings_too_large",
      "settings_unavailable",
    ]);
  });

  test("settings.subscribe takes {} or a boolean digest, nothing else", () => {
    expect(decodeSettingsSubscribe(json({}))).toBe(false);
    expect(decodeSettingsSubscribe(json({ digest: true }))).toBe(true);
    expect(decodeSettingsSubscribe(json({ digest: false }))).toBe(false);
    for (const body of [null, [], { digest: "yes" }, { digest: true, x: 1 }])
      invalidParams(() => decodeSettingsSubscribe(json(body)));
    invalidParams(() =>
      decodeSettingsSubscribe({ json: {}, text: { extra: "x" } }),
    );
  });

  test("settings.items takes 1-512 distinct ids, @profile included", () => {
    expect(
      decodeSettingsItems(json({ ids: ["ui.theme", "@profile"] })),
    ).toEqual(["ui.theme", "@profile"]);
    const ids = Array.from({ length: SETTINGS_BATCH_MAX }, (_, i) => `p${i}`);
    expect(decodeSettingsItems(json({ ids }))).toHaveLength(512);
    refusedWith("settings_too_large", () =>
      decodeSettingsItems(json({ ids: [...ids, "one.more"] })),
    );
    for (const body of [
      { ids: [] },
      { ids: ["ui.theme", "ui.theme"] },
      { ids: ["bad path"] },
      { ids: ["a.b.c.d.e.f"] },
      { ids: ["@other"] },
      { ids: [1] },
      { ids: "ui.theme" },
      { ids: ["ui.theme"], userId: "u2" },
      {},
    ])
      refusedWith("invalid_params", () => decodeSettingsItems(json(body)));
  });

  test("settings.write: plain, initialize and replace events within their bounds", () => {
    expect(
      decodeSettingsWrite(
        json({
          events: [
            { kind: "upsert", id: "ui.theme", value: { a: [1] } },
            { kind: "delete", id: "memory.enabled" },
          ],
        }),
      ),
    ).toEqual({
      events: [
        { kind: "upsert", id: "ui.theme", value: { a: [1] } },
        { kind: "delete", id: "memory.enabled" },
      ],
    });
    expect(
      decodeSettingsWrite(json({ events: [], mode: "initialize" })),
    ).toEqual({ events: [], mode: "initialize" });
    expect(
      decodeSettingsWrite(
        json({
          events: [{ kind: "upsert", id: "a", value: null }],
          mode: "replace",
        }),
      ),
    ).toEqual({
      events: [{ kind: "upsert", id: "a", value: null }],
      mode: "replace",
    });
    const events = Array.from({ length: SETTINGS_BATCH_MAX }, (_, i) => ({
      kind: "upsert",
      id: `p${i}`,
      value: i,
    }));
    expect(decodeSettingsWrite(json({ events })).events).toHaveLength(512);
    refusedWith("settings_too_large", () =>
      decodeSettingsWrite(
        json({ events: [...events, { kind: "delete", id: "one.more" }] }),
      ),
    );
    const overflowing = JSON.parse(
      '{"events":[{"kind":"upsert","id":"number.value","value":{"nested":[1e400]}}]}',
    );
    refusedWith("settings_too_large", () =>
      decodeSettingsWrite(json(overflowing)),
    );
    const atSize = "x".repeat(SETTINGS_VALUE_MAX_BYTES - 2);
    expect(
      decodeSettingsWrite(
        json({ events: [{ kind: "upsert", id: "big", value: atSize }] }),
      ).events,
    ).toHaveLength(1);
    refusedWith("settings_too_large", () =>
      decodeSettingsWrite(
        json({
          events: [{ kind: "upsert", id: "ui.theme", value: `${atSize}y` }],
        }),
      ),
    );
    const nested = (depth: number): unknown =>
      depth === 0 ? MARKER : { a: nested(depth - 1) };
    expect(
      decodeSettingsWrite(
        json({
          events: [
            {
              kind: "upsert",
              id: "deep",
              value: nested(SETTINGS_VALUE_MAX_DEPTH),
            },
          ],
        }),
      ).events,
    ).toHaveLength(1);
    refusedWith("settings_too_large", () =>
      decodeSettingsWrite(
        json({
          events: [
            {
              kind: "upsert",
              id: "ui.theme",
              value: nested(SETTINGS_VALUE_MAX_DEPTH + 1),
            },
          ],
        }),
      ),
    );
    for (const body of [
      {},
      { events: {} },
      { events: [], mode: "merge" },
      { events: [], userId: "u2" },
      // @profile is written only by initialize and replace.
      {
        events: [
          { kind: "upsert", id: "@profile", value: { initialized: true } },
        ],
      },
      { events: [{ kind: "delete", id: "@profile" }] },
      // No revision from a client.
      { events: [{ kind: "upsert", id: "ui.theme", value: 1, revision: 3 }] },
      { events: [{ kind: "upsert", id: "ui.theme" }] },
      { events: [{ kind: "delete", id: "ui.theme", value: MARKER }] },
      { events: [{ kind: "move", id: "ui.theme" }] },
      { events: [{ kind: "upsert", id: "1bad", value: MARKER }] },
      {
        events: [
          { kind: "upsert", id: "ui.theme", value: 1 },
          { kind: "delete", id: "ui.theme" },
        ],
      },
      // Replace takes upserts only.
      { events: [{ kind: "delete", id: "ui.theme" }], mode: "replace" },
    ])
      refusedWith("invalid_params", () => decodeSettingsWrite(json(body)));
    refusedWith("invalid_params", () =>
      decodeSettingsWrite({
        json: { events: [] },
        bytes: { extra: new Uint8Array(1) },
      }),
    );
  });

  test("snapshot and replacement-frame limits include the metadata id", () => {
    const revision = 1;
    const profile = {
      kind: "upsert",
      id: "@profile",
      revision,
      value: { initialized: true },
    };
    const paths = Array.from({ length: SETTINGS_ENTRIES_MAX }, (_, i) => ({
      id: `p${i}`,
      revision,
    }));
    const snapshotEvents = [
      profile,
      ...paths.map(({ id }) => ({ kind: "upsert", id, revision, value: id })),
    ];
    expect(
      decodeSettingsSubscribeAnswer(
        json({ namespace: NAMESPACE, seq: 0, events: snapshotEvents }),
        false,
      ).events,
    ).toHaveLength(SETTINGS_ENTRIES_MAX + 1);
    expect(
      decodeSettingsSubscribeAnswer(
        json({
          namespace: NAMESPACE,
          seq: 0,
          entries: [
            { id: "@profile", revision },
            ...paths.map(({ id }) => ({ id, revision })),
          ],
        }),
        true,
      ).entries,
    ).toHaveLength(SETTINGS_ENTRIES_MAX + 1);

    const frameEvents = [
      profile,
      ...paths.map(({ id }) => ({ kind: "upsert", id, revision, value: id })),
      ...Array.from({ length: SETTINGS_ENTRIES_MAX }, (_, i) => ({
        kind: "delete",
        id: `d${i}`,
        revision,
      })),
    ];
    expect(
      decodeSettingsEventsFrame(
        json({ namespace: NAMESPACE, seq: 1, events: frameEvents }),
      ).events,
    ).toHaveLength(2 * SETTINGS_ENTRIES_MAX + 1);
    expect(() =>
      decodeSettingsEventsFrame(
        json({
          namespace: NAMESPACE,
          seq: 1,
          events: [...frameEvents, { kind: "delete", id: "extra", revision }],
        }),
      ),
    ).toThrow(/is malformed/);
  });

  test("the box's answer and frame decoders take exactly the edge's shapes", () => {
    const profile = {
      kind: "upsert",
      id: "@profile",
      revision: 1,
      value: { initialized: true },
    };
    const theme = { kind: "upsert", id: "ui.theme", revision: 2, value: "x" };
    expect(
      decodeSettingsSubscribeAnswer(
        json({ namespace: NAMESPACE, seq: 0, events: [profile, theme] }),
        false,
      ),
    ).toEqual({ namespace: NAMESPACE, seq: 0, events: [profile, theme] });
    expect(
      decodeSettingsSubscribeAnswer(
        json({
          namespace: NAMESPACE,
          seq: 4,
          entries: [{ id: "ui.theme", revision: 2 }],
        }),
        true,
      ),
    ).toEqual({
      namespace: NAMESPACE,
      seq: 4,
      entries: [{ id: "ui.theme", revision: 2 }],
    });
    expect(
      decodeSettingsItemsAnswer(
        json({ namespace: NAMESPACE, events: [theme] }),
      ),
    ).toEqual({ namespace: NAMESPACE, events: [theme] });
    const deleted = { kind: "delete", id: "ui.theme", revision: 3 };
    expect(
      decodeSettingsEventsFrame(
        json({ namespace: NAMESPACE, seq: 1, events: [deleted] }),
      ),
    ).toEqual({ namespace: NAMESPACE, seq: 1, events: [deleted] });

    const malformed = (run: () => unknown) =>
      expect(run).toThrow(/is malformed/);
    const overflowing = JSON.parse(
      `{"namespace":"${NAMESPACE}","seq":1,"events":[{"kind":"upsert","id":"number.value","revision":1,"value":{"nested":[1e400]}}]}`,
    );
    malformed(() => decodeSettingsEventsFrame(json(overflowing)));
    malformed(() =>
      decodeSettingsSubscribeAnswer(
        json({ namespace: NAMESPACE, seq: 0, events: [overflowing.events[0]] }),
        false,
      ),
    );
    // A digest asked, a snapshot answered, and the other way around.
    malformed(() =>
      decodeSettingsSubscribeAnswer(
        json({ namespace: NAMESPACE, seq: 0, events: [] }),
        true,
      ),
    );
    malformed(() =>
      decodeSettingsSubscribeAnswer(
        json({ namespace: NAMESPACE, seq: 0, entries: [] }),
        false,
      ),
    );
    for (const answer of [
      { namespace: "gateway-a", seq: 0, events: [] },
      { namespace: NAMESPACE, seq: -1, events: [] },
      { namespace: NAMESPACE, events: [] },
      { namespace: NAMESPACE, seq: 0, events: [theme, theme] },
      { namespace: NAMESPACE, seq: 0, events: [deleted] },
      { namespace: NAMESPACE, seq: 0, events: [{ ...profile, value: true }] },
      { namespace: NAMESPACE, seq: 0, events: [{ ...theme, revision: 0 }] },
      { namespace: NAMESPACE, seq: 0, events: [{ ...theme, extra: 1 }] },
    ])
      malformed(() => decodeSettingsSubscribeAnswer(json(answer), false));
    malformed(() =>
      decodeSettingsItemsAnswer(
        json({ namespace: NAMESPACE, seq: 1, events: [] }),
      ),
    );
    for (const frame of [
      { namespace: NAMESPACE, seq: 0, events: [deleted] },
      { namespace: NAMESPACE, seq: 1, events: [] },
      {
        namespace: NAMESPACE,
        seq: 1,
        events: [{ ...deleted, id: "@profile" }],
      },
      { namespace: NAMESPACE, seq: 1, events: [deleted], extra: 1 },
    ])
      malformed(() => decodeSettingsEventsFrame(json(frame)));
  });
});

describe("a box's settings.write with a mode (Task-1652 PR3 AC7)", () => {
  const json = (value: unknown) => ({ json: value });
  const revisions = (count: number) =>
    Array.from({ length: count }, (_, i) => ({
      id: `path.leaf${i}`,
      revision: 7,
    }));

  test("encodes mode, and zero upserts only with a mode", () => {
    expect(
      encodeSettingsWriteRequest([{ id: "ui.theme", value: "dark" }]).json,
    ).toEqual({ events: [{ kind: "upsert", id: "ui.theme", value: "dark" }] });
    expect(encodeSettingsWriteRequest([], "initialize").json).toEqual({
      events: [],
      mode: "initialize",
    });
    expect(
      encodeSettingsWriteRequest([{ id: "ui.theme", value: "dark" }], "replace")
        .json,
    ).toEqual({
      events: [{ kind: "upsert", id: "ui.theme", value: "dark" }],
      mode: "replace",
    });
    // A plain write still needs a path; `@profile` is never written.
    expect(() => encodeSettingsWriteRequest([])).toThrow(/out of bounds/);
    expect(() =>
      encodeSettingsWriteRequest(
        [{ id: "@profile", value: { initialized: true } }],
        "initialize",
      ),
    ).toThrow(/path refused/);
    // What the edge decodes is what the box encodes.
    expect(
      decodeSettingsWrite(encodeSettingsWriteRequest([], "initialize")),
    ).toEqual({ events: [], mode: "initialize" });
  });

  test("an answer names @profile and up to a replace frame's 2 × 512 + 1 ids", () => {
    expect(
      decodeSettingsWriteAnswer(
        json({
          revisions: [
            { id: "@profile", revision: 1 },
            { id: "ui.theme", revision: 1 },
          ],
        }),
      ),
    ).toEqual({
      revisions: [
        { id: "@profile", revision: 1 },
        { id: "ui.theme", revision: 1 },
      ],
    });
    const max = 2 * SETTINGS_ENTRIES_MAX + 1;
    expect(max).toBe(1025);
    expect(
      decodeSettingsWriteAnswer(json({ revisions: revisions(max) })).revisions,
    ).toHaveLength(max);
    expect(() =>
      decodeSettingsWriteAnswer(json({ revisions: revisions(max + 1) })),
    ).toThrow(/is malformed/);
    // Duplicate, id and revision checks stay.
    for (const bad of [
      [
        { id: "ui.theme", revision: 1 },
        { id: "ui.theme", revision: 1 },
      ],
      [{ id: "@other", revision: 1 }],
      [{ id: "ui.theme", revision: 0 }],
      [{ id: "ui.theme", revision: 1, extra: 1 }],
    ])
      expect(() => decodeSettingsWriteAnswer(json({ revisions: bad }))).toThrow(
        /is malformed/,
      );
  });
});
