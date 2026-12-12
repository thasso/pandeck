/**
 * `tempo.api`'s wire (Task-1608 AC3): the request's exact shape (route, id,
 * query, body; no method or path member), its 1 MiB bound, the answer's
 * exact members and bounds, the fixed failure codes, and the minor Pandeck
 * compares numerically. `keyed.api` stays closed to Tempo.
 */
import { expect, it } from "vitest";
import {
  CLIENT_METHODS,
  decodeKeyedApiRequest,
  decodeTempoApiAnswer,
  decodeTempoApiRequest,
  encodeClientMessage,
  gatewayClientSpeaks,
  TEMPO_API_ANSWER_MAX,
  TEMPO_API_FAILURES,
  TEMPO_API_MAX_BODY_BYTES,
  TEMPO_API_MAX_REQUEST_BYTES,
  TEMPO_API_MINOR,
} from "./clientMethods.ts";
import { WorkerMethodError } from "../workerProtocol/connection.ts";

const MiB = 1024 * 1024;
const list = {
  route: "worklogs.list",
  query: { from: "2026-11-01", to: "2026-11-30", offset: "0", limit: "1000" },
};
const update = {
  route: "worklogs.update",
  id: "424242",
  query: {},
  body: { issueId: 10001, timeSpentSeconds: 3600 },
};

function invalidParams(json: unknown): WorkerMethodError {
  let thrown: unknown;
  try {
    decodeTempoApiRequest({ json });
  } catch (err) {
    thrown = err;
  }
  expect(thrown, JSON.stringify(json)?.slice(0, 80)).toBeInstanceOf(
    WorkerMethodError,
  );
  expect((thrown as WorkerMethodError).code).toBe("invalid_params");
  return thrown as WorkerMethodError;
}

it("decodes exactly route, id, query and body; the body is any JSON, kept as sent", () => {
  expect(CLIENT_METHODS.tempoApi).toBe("tempo.api");
  expect(decodeTempoApiRequest(encodeClientMessage(list))).toEqual(list);
  expect(decodeTempoApiRequest(encodeClientMessage(update))).toEqual(update);
  // The shape only: the host's allowlist judges routes, ids and bodies.
  for (const body of [null, [1], "text", 0, { nested: { a: [true] } }])
    expect(
      decodeTempoApiRequest(encodeClientMessage({ ...list, body })),
    ).toEqual({ ...list, body });
  const unknown = { route: "worklogs.delete", id: "abc", query: { x: "y" } };
  expect(decodeTempoApiRequest(encodeClientMessage(unknown))).toEqual(unknown);
});

it("refuses method or path members, a non-string id or query value, and any other shape as invalid_params", () => {
  for (const json of [
    null,
    [],
    "worklogs.list",
    { ...list, method: "DELETE" },
    { ...list, path: "/worklogs/1/../accounts" },
    { ...list, url: "https://elsewhere.test/4/worklogs" },
    { ...list, userId: "other" },
    { ...list, headers: { authorization: "x" } },
    { query: list.query },
    { ...list, route: 5 },
    { ...list, route: "" },
    { ...list, route: "r".repeat(65) },
    { route: "worklogs.list" },
    { ...list, query: null },
    { ...list, query: ["from"] },
    { ...list, query: { limit: 1000 } },
    { ...list, query: { from: ["2026-11-01"] } },
    { ...update, id: 424242 },
    { ...update, id: "" },
    { ...update, id: "1".repeat(65) },
    { ...update, id: null },
  ])
    invalidParams(json);
  // A stream beside the JSON is refused too.
  for (const payload of [
    { json: list, bytes: { file: new Uint8Array(1) } },
    { json: list, text: { body: "{}" } },
  ])
    expect(() => decodeTempoApiRequest(payload)).toThrow(WorkerMethodError);
});

it("refuses a serialized request over 1 MiB, naming the bound", () => {
  expect(TEMPO_API_MAX_REQUEST_BYTES).toBe(MiB);
  const near = { ...update, body: { description: "" } };
  const room = MiB - Buffer.byteLength(JSON.stringify(near));
  const fits = { ...update, body: { description: "a".repeat(room) } };
  expect(Buffer.byteLength(JSON.stringify(fits))).toBe(MiB);
  expect(decodeTempoApiRequest(encodeClientMessage(fits))).toEqual(fits);
  const over = { ...update, body: { description: "a".repeat(room + 1) } };
  expect(invalidParams(over).message).toMatch(/1 MiB/);
});

it("decodes a status answer with its body and Retry-After; failures by fixed code, unknown as failed", () => {
  expect(TEMPO_API_MAX_BODY_BYTES).toBe(16 * MiB);
  expect(TEMPO_API_ANSWER_MAX).toBe(56 * MiB);
  for (const answer of [
    { ok: true, status: 200, body: '{"results":[]}', retryAfter: null },
    { ok: true, status: 302, body: "", retryAfter: null },
    { ok: true, status: 400, body: '{"errors":[]}', retryAfter: null },
    { ok: true, status: 429, body: "", retryAfter: "30" },
    {
      ok: true,
      status: 503,
      body: "",
      retryAfter: "Fri, 11 Dec 2026 10:00:00 GMT",
    },
  ])
    expect(decodeTempoApiAnswer(encodeClientMessage(answer))).toEqual(answer);
  expect(
    decodeTempoApiAnswer(
      encodeClientMessage({
        ok: true,
        status: 200,
        body: "a".repeat(TEMPO_API_MAX_BODY_BYTES),
        retryAfter: null,
      }),
    ).ok,
  ).toBe(true);
  expect([...TEMPO_API_FAILURES].sort()).toEqual(
    [
      "tempo_not_allowed",
      "tempo_not_offered",
      "tempo_busy",
      "key_not_connected",
      "vault_locked",
      "vault_unavailable",
      "result_too_large",
      "timeout",
      "cancelled",
      "failed",
    ].sort(),
  );
  for (const code of TEMPO_API_FAILURES)
    expect(
      decodeTempoApiAnswer(encodeClientMessage({ ok: false, code })),
    ).toEqual({ ok: false, code });
  expect(
    decodeTempoApiAnswer(encodeClientMessage({ ok: false, code: "upstream" })),
  ).toEqual({ ok: false, code: "failed" });
});

it("refuses a malformed answer", () => {
  const ok = { ok: true, status: 200, body: "{}", retryAfter: null };
  for (const value of [
    { ...ok, token: "x" },
    { ok: true, status: 200, body: "{}" },
    { ...ok, status: "200" },
    { ...ok, status: 99 },
    { ...ok, status: 600 },
    { ...ok, status: 200.5 },
    { ...ok, body: 5 },
    { ...ok, retryAfter: "1".repeat(33) },
    { ...ok, retryAfter: "30;x" },
    { ...ok, retryAfter: 30 },
    { ...ok, body: "a".repeat(TEMPO_API_MAX_BODY_BYTES + 1) },
    { ok: false, code: "failed", status: 503 },
    { ok: false, code: 5 },
    { ok: "true", status: 200, body: "{}", retryAfter: null },
  ])
    expect(
      () => decodeTempoApiAnswer(encodeClientMessage(value)),
      JSON.stringify(value).slice(0, 80),
    ).toThrow();
});

it("is spoken from gateway-client/1.12, compared numerically", () => {
  expect(TEMPO_API_MINOR).toBe(12);
  for (const [version, speaks] of [
    ["gateway-client/1.1", false],
    ["gateway-client/1.2", false],
    ["gateway-client/1.11", false],
    ["gateway-client/1.12", true],
    ["gateway-client/1.13", true],
    ["gateway-client/1.100", true],
    ["gateway-client/2.12", false],
    [undefined, false],
  ] as const)
    expect(gatewayClientSpeaks(version, TEMPO_API_MINOR), version).toBe(speaks);
});

it("keyed.api stays closed to Tempo", () => {
  let thrown: unknown;
  try {
    decodeKeyedApiRequest(
      encodeClientMessage({
        service: "tempo",
        route: "worklogs.list",
        query: list.query,
      }),
    );
  } catch (err) {
    thrown = err;
  }
  expect(thrown).toBeInstanceOf(WorkerMethodError);
  expect((thrown as WorkerMethodError).code).toBe("invalid_params");
});
