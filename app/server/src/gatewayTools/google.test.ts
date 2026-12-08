/**
 * The vault's Google access view on the edge (Task-1574 plan v03 AC2): the
 * decoder's bounds, each at and past its limit, and every credential outcome
 * as a fixed text with no Google request. Every value is fake.
 */
import assert from "node:assert/strict";
import { afterEach, describe, test, vi } from "vitest";
import { decodeGoogleAccessView, googleExpiryText } from "./google.ts";
import { ToolError } from "./descriptor.ts";
import {
  googleCredentialFor,
  type CredentialOutcome,
  type CredentialSource,
} from "./toolCredential.ts";

const FAKE_TOKEN = "fake-google-access-token";
const VIEW = {
  kind: "google-oauth",
  subject: "1234567890",
  email: "ada@example.test",
  scope: "openid https://www.googleapis.com/auth/drive.readonly",
  accessToken: FAKE_TOKEN,
  expiresAt: 1_780_000_000_000,
};

const decode = (overrides: Record<string, unknown>) =>
  decodeGoogleAccessView(JSON.stringify({ ...VIEW, ...overrides }));

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("decodeGoogleAccessView", () => {
  test("a well-formed view decodes, without its kind", () => {
    const { kind: _kind, ...rest } = VIEW;
    assert.deepEqual(decodeGoogleAccessView(JSON.stringify(VIEW)), rest);
  });

  const accepted: Array<[string, Record<string, unknown>]> = [
    ["a 255-char subject", { subject: "s".repeat(255) }],
    ["a 320-char email", { email: `${"a".repeat(307)}@example.test` }],
    ["a 2,048-char scope", { scope: "s".repeat(2_048) }],
    ["an empty scope", { scope: "" }],
    ["an 8,192-char token", { accessToken: "t".repeat(8_192) }],
    ["an expiry of 0", { expiresAt: 0 }],
    ["an email with non-ASCII letters", { email: "zoë@exämple.test" }],
  ];
  for (const [label, overrides] of accepted)
    test(`accepts ${label}`, () => {
      assert.ok(decode(overrides), label);
    });

  const refused: Array<[string, Record<string, unknown>]> = [
    ["a Slack view", { kind: "slack-oauth" }],
    ["a GitHub view", { kind: "github-oauth" }],
    ["no kind", { kind: undefined }],
    ["an empty subject", { subject: "" }],
    ["a 256-char subject", { subject: "s".repeat(256) }],
    ["a subject with a space", { subject: "a b" }],
    ["a subject with a control", { subject: "a\u0001" }],
    ["a non-string subject", { subject: 5 }],
    ["a 321-char email", { email: `${"a".repeat(308)}@example.test` }],
    ["an email without @", { email: "ada.example.test" }],
    ["an email with two @", { email: "a@b@example.test" }],
    ["an email with a space", { email: "ada @example.test" }],
    ["an email with a control", { email: "ada\u0085@example.test" }],
    ["a missing email", { email: undefined }],
    ["a 2,049-char scope", { scope: "s".repeat(2_049) }],
    ["a non-string scope", { scope: ["openid"] }],
    ["an empty token", { accessToken: "" }],
    ["an 8,193-char token", { accessToken: "t".repeat(8_193) }],
    ["a token with a space", { accessToken: "a b" }],
    ["a token with a newline", { accessToken: "a\nb" }],
    ["a token with non-ASCII", { accessToken: "tökén" }],
    ["a string expiry", { expiresAt: "1780000000000" }],
    ["a missing expiry", { expiresAt: undefined }],
  ];
  for (const [label, overrides] of refused)
    test(`refuses ${label}`, () => {
      assert.equal(decode(overrides), undefined, label);
    });

  test("refuses what is not a JSON object", () => {
    for (const text of ["", "{", "null", "[]", '"view"', "5"])
      assert.equal(decodeGoogleAccessView(text), undefined, text);
  });
});

describe("googleExpiryText", () => {
  test("UTC to the second", () => {
    assert.equal(
      googleExpiryText(Date.UTC(2026, 11, 4, 13, 5, 7, 999)),
      "2026-12-04T13:05:07Z",
    );
    assert.equal(googleExpiryText(0), "1970-01-01T00:00:00Z");
  });

  test("unknown past Date's range", () => {
    assert.equal(googleExpiryText(8.64e15 + 1), "unknown");
    assert.equal(googleExpiryText(Number.MAX_VALUE), "unknown");
  });
});

describe("googleCredentialFor", () => {
  const sourceOf = (outcome: CredentialOutcome) => {
    const asked: string[] = [];
    const source: CredentialSource = {
      credential: (integration) => {
        asked.push(integration);
        return Promise.resolve(outcome);
      },
    };
    return { source, asked };
  };

  const rows: Array<[string, CredentialOutcome, string]> = [
    [
      "absent",
      { ok: false, absent: true },
      "Google is not connected for this user; connect it on the gateway's page.",
    ],
    [
      "rejected",
      { ok: false, rejected: true },
      "Google rejected the credential; connect Google again on the gateway's page.",
    ],
    ["locked", { ok: false, locked: true }, "The vault is locked."],
    [
      "unavailable",
      { ok: false, unavailable: true },
      "The vault did not answer; try again.",
    ],
    [
      "undecodable",
      { ok: true, credential: "{not json" },
      "The stored Google credential is invalid; connect Google again on the gateway's page.",
    ],
    [
      "a Slack view",
      {
        ok: true,
        credential: JSON.stringify({ ...VIEW, kind: "slack-oauth" }),
      },
      "The stored Google credential is invalid; connect Google again on the gateway's page.",
    ],
  ];
  for (const [label, outcome, message] of rows)
    test(`${label} → its fixed text, with no Google request`, async () => {
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);
      const { source, asked } = sourceOf(outcome);
      await assert.rejects(
        googleCredentialFor(source, new AbortController().signal),
        (err: unknown) => err instanceof ToolError && err.message === message,
      );
      assert.deepEqual(asked, ["google"]);
      assert.equal(fetchMock.mock.calls.length, 0);
    });

  test("ok → the decoded view", async () => {
    const { source } = sourceOf({ ok: true, credential: JSON.stringify(VIEW) });
    const view = await googleCredentialFor(
      source,
      new AbortController().signal,
    );
    assert.equal(view.subject, VIEW.subject);
    assert.equal(view.accessToken, VIEW.accessToken);
  });
});
