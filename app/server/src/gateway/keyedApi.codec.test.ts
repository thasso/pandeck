import { expect, it } from "vitest";
import {
  CLIENT_METHODS,
  decodeKeyedApiAnswer,
  decodeKeyedApiRequest,
  encodeClientMessage,
  gatewayClientSpeaks,
  KEYED_API_FAILURES,
  KEYED_API_MAX_ANSWER_BYTES,
  KEYED_API_MAX_REQUEST_BYTES,
  KEYED_API_MINOR,
} from "./clientMethods.ts";
import { WorkerMethodError } from "../workerProtocol/connection.ts";

const request = {
  service: "context7",
  route: "context",
  query: { libraryId: "/facebook/react", query: "state", type: "json" },
};

it("decodes exactly service, route and string query values, any characters included", () => {
  expect(CLIENT_METHODS.keyedApi).toBe("keyed.api");
  expect(decodeKeyedApiRequest(encodeClientMessage(request))).toEqual(request);
  const free = {
    ...request,
    query: { ...request.query, query: "routing\ncache\tinvalidation\u0000é" },
  };
  expect(decodeKeyedApiRequest(encodeClientMessage(free))).toEqual(free);
  const brave = { service: "brave", route: "web.search", query: { q: "x" } };
  expect(decodeKeyedApiRequest(encodeClientMessage(brave))).toEqual(brave);
  for (const invalid of [
    { ...request, userId: "other" },
    { ...request, url: "https://elsewhere.test/" },
    { ...request, service: "github" },
    { ...request, route: 5 },
    { ...request, route: "" },
    { ...request, route: "r".repeat(65) },
    { service: "context7", route: "context" },
    { ...request, query: { x: 5 } },
    { ...request, query: { x: ["a"] } },
    { ...request, query: "q=x" },
  ])
    expect(() => decodeKeyedApiRequest(encodeClientMessage(invalid))).toThrow(
      WorkerMethodError,
    );
});

it("bounds the serialized request at 1 MiB and names the bound", () => {
  const overhead = JSON.stringify({
    ...request,
    query: { ...request.query, query: "" },
  }).length;
  const at = {
    ...request,
    query: {
      ...request.query,
      query: "a".repeat(KEYED_API_MAX_REQUEST_BYTES - overhead),
    },
  };
  expect(Buffer.byteLength(JSON.stringify(at))).toBe(
    KEYED_API_MAX_REQUEST_BYTES,
  );
  expect(decodeKeyedApiRequest(encodeClientMessage(at))).toEqual(at);
  const over = {
    ...at,
    query: { ...at.query, query: `${at.query.query}a` },
  };
  let thrown: unknown;
  try {
    decodeKeyedApiRequest(encodeClientMessage(over));
  } catch (err) {
    thrown = err;
  }
  expect(thrown).toBeInstanceOf(WorkerMethodError);
  expect((thrown as WorkerMethodError).code).toBe("invalid_params");
  expect((thrown as Error).message).toContain("1 MiB");
});

it("decodes exact answer members and maps unknown codes to failed", () => {
  expect(
    decodeKeyedApiAnswer(encodeClientMessage({ ok: true, body: "{}" })),
  ).toEqual({ ok: true, body: "{}" });
  expect(
    decodeKeyedApiAnswer(
      encodeClientMessage({ ok: false, code: "upstream_http", status: 429 }),
    ),
  ).toEqual({ ok: false, code: "upstream_http", status: 429 });
  for (const code of KEYED_API_FAILURES)
    expect(
      decodeKeyedApiAnswer(encodeClientMessage({ ok: false, code })),
    ).toEqual({ ok: false, code });
  expect(
    decodeKeyedApiAnswer(encodeClientMessage({ ok: false, code: "unknown" })),
  ).toEqual({ ok: false, code: "failed" });
  for (const value of [
    { ok: true, body: "{}", key: "x" },
    { ok: false, code: "upstream_http", status: "404" },
    { ok: false, code: "upstream_http", status: 99 },
    { ok: true, body: "a".repeat(KEYED_API_MAX_ANSWER_BYTES + 1) },
  ])
    expect(() => decodeKeyedApiAnswer(encodeClientMessage(value))).toThrow();
});

it("is spoken from gateway-client/1.11, compared numerically", () => {
  expect(KEYED_API_MINOR).toBe(11);
  expect(gatewayClientSpeaks("gateway-client/1.1", KEYED_API_MINOR)).toBe(
    false,
  );
  expect(gatewayClientSpeaks("gateway-client/1.10", KEYED_API_MINOR)).toBe(
    false,
  );
  expect(gatewayClientSpeaks("gateway-client/1.11", KEYED_API_MINOR)).toBe(
    true,
  );
  expect(gatewayClientSpeaks("gateway-client/1.12", KEYED_API_MINOR)).toBe(
    true,
  );
  expect(gatewayClientSpeaks("gateway-client/2.11", KEYED_API_MINOR)).toBe(
    false,
  );
});
