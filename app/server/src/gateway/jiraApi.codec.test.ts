import { expect, it } from "vitest";
import {
  decodeJiraApiAnswer,
  decodeJiraApiRequest,
  encodeClientMessage,
  gatewayClientSpeaks,
  JIRA_API_MINOR,
} from "./clientMethods.ts";
const request = {
  site: "a.atlassian.net",
  method: "GET",
  path: "/rest/api/3/user/bulk",
  query: { accountId: ["a", "b"] },
};
it("decodes exact bounded request keys and string or array query values", () => {
  expect(decodeJiraApiRequest(encodeClientMessage(request))).toEqual(request);
  expect(
    decodeJiraApiRequest(
      encodeClientMessage({ ...request, query: { accountId: "a" } }),
    ).query,
  ).toEqual({ accountId: "a" });
  for (const invalid of [
    { ...request, userId: "other" },
    { ...request, method: "DELETE" },
    { ...request, body: {} },
    { ...request, path: "/rest/api/3/issue/A%2fB" },
    { ...request, query: { accountId: Array(101).fill("a") } },
    { ...request, query: { x: 5 } },
    { ...request, query: { x: "x".repeat(65536) } },
  ])
    expect(() => decodeJiraApiRequest(encodeClientMessage(invalid))).toThrow();
  expect(gatewayClientSpeaks("gateway-client/1.7", JIRA_API_MINOR)).toBe(false);
  expect(gatewayClientSpeaks("gateway-client/1.8", JIRA_API_MINOR)).toBe(false);
  expect(gatewayClientSpeaks("gateway-client/1.9", JIRA_API_MINOR)).toBe(false);
  expect(gatewayClientSpeaks("gateway-client/1.10", JIRA_API_MINOR)).toBe(true);
  expect(gatewayClientSpeaks("gateway-client/1.11", JIRA_API_MINOR)).toBe(true);
  expect(gatewayClientSpeaks("gateway-client/2.0", JIRA_API_MINOR)).toBe(false);
});
it("decodes exact answer members and maps unknown codes to failed", () => {
  expect(
    decodeJiraApiAnswer(encodeClientMessage({ ok: false, code: "unknown" })),
  ).toEqual({ ok: false, code: "failed" });
  for (const value of [
    { ok: true, body: "{}", token: "x" },
    { ok: false, code: "jira_http", status: "404" },
    { ok: true, body: "a".repeat(4 * 1024 * 1024 + 1) },
  ])
    expect(() => decodeJiraApiAnswer(encodeClientMessage(value))).toThrow();
});
