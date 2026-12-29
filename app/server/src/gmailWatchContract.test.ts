import { describe, expect, test } from "vitest";
import {
  canonicalGmailWatchAddress,
  gmailWatchAnswerCorresponds,
  isGmailWatchAnswer,
  isGmailWatchRequest,
  normalizeGmailWatchSender,
  sameGmailWatchBinding,
  type GmailWatchBinding,
} from "./gmailWatchContract.ts";

const binding: GmailWatchBinding = { mode: "local", digest: "0f".repeat(32) };

describe("sender addresses", () => {
  test("accepts one ASCII dot-atom address and lowercases it, keeping tags and dots", () => {
    expect(canonicalGmailWatchAddress("First.Last+Tag@Example.COM")).toBe(
      "first.last+tag@example.com",
    );
    expect(canonicalGmailWatchAddress("o'neil_x-y@mail.example.co.uk")).toBe(
      "o'neil_x-y@mail.example.co.uk",
    );
    expect(canonicalGmailWatchAddress(`${"a".repeat(64)}@example.com`)).toBe(
      `${"a".repeat(64)}@example.com`,
    );
    const label = "b".repeat(63);
    const long = `a@${[label, label, label, "c".repeat(60)].join(".")}`;
    expect(long).toHaveLength(254);
    expect(canonicalGmailWatchAddress(long)).toBe(long);
  });

  test("refuses lists, names, quoting, bad labels and overlong parts", () => {
    for (const value of [
      "",
      "a",
      "@example.com",
      "a@",
      "a@@example.com",
      "a@b@example.com",
      "a@example",
      "a@-example.com",
      "a@example-.com",
      "a@exa_mple.com",
      "a@example..com",
      ".a@example.com",
      "a.@example.com",
      "a..b@example.com",
      '"a b"@example.com',
      "a b@example.com",
      "Name <a@example.com>",
      "a@example.com, b@example.com",
      "jürgen@example.com",
      "a@exämple.com",
      `${"a".repeat(65)}@example.com`,
      `a@${"b".repeat(64)}.com`,
      `a@${["b".repeat(63), "b".repeat(63), "b".repeat(63), "c".repeat(61)].join(".")}`,
    ])
      expect(canonicalGmailWatchAddress(value), value).toBeUndefined();
  });

  test("a form value: controls refuse it before outer spaces are trimmed", () => {
    expect(normalizeGmailWatchSender("  Boss@Example.com ")).toBe(
      "boss@example.com",
    );
    for (const value of [
      "boss@example.com\n",
      "\tboss@example.com",
      " boss@example.com\u0000",
      "boss@exa\u007fmple.com",
      "boss@example.com\r\nBcc: x@example.com",
      "boss @example.com",
      undefined,
      42,
      `${" ".repeat(305)}boss@example.com`,
    ])
      expect(normalizeGmailWatchSender(value)).toBeUndefined();
  });
});

describe("sender outer spaces", () => {
  test("only outer ASCII spaces are trimmed, around long internal runs; controls still refuse", () => {
    for (const [value, expected] of [
      [
        `${" ".repeat(150)}Boss@Example.com${" ".repeat(150)}`,
        "boss@example.com",
      ],
      [`boss${" ".repeat(290)}x@example.com`, undefined],
      [`boss@example.com${" ".repeat(290)}x`, undefined],
      [" ".repeat(320), undefined],
      [`${" ".repeat(100)}boss@example.com \u000b`, undefined],
      ["\u00a0boss@example.com", undefined],
      ["boss@example.com\u3000", undefined],
    ] as const)
      expect(
        normalizeGmailWatchSender(value),
        JSON.stringify(value.slice(0, 40)),
      ).toBe(expected);
  });
});

describe("requests and answers", () => {
  const thread = {
    kind: "thread",
    binding,
    threadId: "18c0ffee",
    sender: "boss@example.com",
  } as const;

  test("requests are closed, canonical and at most 4 KiB", () => {
    expect(isGmailWatchRequest({ kind: "identity" })).toBe(true);
    expect(isGmailWatchRequest(thread)).toBe(true);
    const { sender: _sender, ...unfiltered } = thread;
    expect(isGmailWatchRequest(unfiltered)).toBe(true);
    for (const value of [
      { kind: "identity", threadId: "x" },
      { ...thread, sender: "Boss@example.com" },
      { ...thread, sender: " boss@example.com" },
      { ...thread, threadId: "18c0ffee/../messages" },
      { ...thread, threadId: "" },
      { ...thread, binding: { mode: "local", digest: "0F".repeat(32) } },
      { ...thread, binding: { mode: "local", digest: "0f".repeat(31) } },
      { ...thread, format: "full" },
      { ...thread, sender: `${"a".repeat(64)}@${"b".repeat(4000)}.com` },
      null,
      [],
    ])
      expect(isGmailWatchRequest(value)).toBe(false);
  });

  test("answers name exact codes, a bounded retry for rate limits, distinct IDs", () => {
    const result = {
      kind: "thread",
      binding,
      threadId: "18c0ffee",
      sender: "boss@example.com",
      messages: [
        { id: "m1", qualifies: false },
        { id: "m2", qualifies: true },
      ],
    } as const;
    expect(isGmailWatchAnswer({ ok: true, result })).toBe(true);
    expect(
      isGmailWatchAnswer({ ok: true, result: { kind: "identity", binding } }),
    ).toBe(true);
    expect(
      isGmailWatchAnswer({
        ok: false,
        code: "rate_limited",
        retryAfterSeconds: 3600,
      }),
    ).toBe(true);
    for (const value of [
      { ok: true, result: { ...result, messages: [] } },
      {
        ok: true,
        result: {
          ...result,
          messages: [{ id: "m1", qualifies: "yes" }],
        },
      },
      { ok: true, result: { ...result, snippet: "x" } },
      { ok: false, code: "rate_limited", retryAfterSeconds: 0 },
      { ok: false, code: "rate_limited", retryAfterSeconds: 1.5 },
      { ok: false, code: "scope", retryAfterSeconds: 10 },
      { ok: false, code: "HTTP 500" },
    ])
      expect(isGmailWatchAnswer(value)).toBe(false);
  });

  test("an answer must correspond to the request's kind, binding, thread and filter", () => {
    const answer = {
      kind: "thread" as const,
      binding,
      threadId: thread.threadId,
      sender: thread.sender,
      messages: [{ id: "m1", qualifies: true }],
    };
    expect(gmailWatchAnswerCorresponds(thread, answer)).toBe(true);
    expect(
      gmailWatchAnswerCorresponds(thread, { ...answer, threadId: "other" }),
    ).toBe(false);
    const { sender: _sender, ...unfiltered } = answer;
    expect(gmailWatchAnswerCorresponds(thread, unfiltered)).toBe(false);
    expect(
      gmailWatchAnswerCorresponds(thread, {
        ...answer,
        binding: { ...binding, mode: "gateway" },
      }),
    ).toBe(false);
    expect(
      gmailWatchAnswerCorresponds(
        { kind: "identity" },
        { kind: "identity", binding },
      ),
    ).toBe(true);
    expect(gmailWatchAnswerCorresponds({ kind: "identity" }, answer)).toBe(
      false,
    );
    expect(
      gmailWatchAnswerCorresponds(thread, { kind: "identity", binding }),
    ).toBe(false);
    expect(
      sameGmailWatchBinding(binding, {
        mode: "gateway",
        digest: binding.digest,
      }),
    ).toBe(false);
  });
});
