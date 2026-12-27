/**
 * The Gmail Watch cursor rules (`docs/watches.md`): a baseline is every
 * visible message ID, qualifying or not; a check counts only IDs it has
 * never seen that qualify, and the cursor is the lifetime union, bounded at
 * 1,000. A saved set is one only if a check could have written it: it is
 * never empty, and always holds more than the messages a match counted, which
 * were all new. Pure functions; no store, reader or clock.
 *   cd app/server && CI=1 pnpm exec vitest run src/watches/watchGmailState.test.ts
 */
import { describe, expect, it } from "vitest";
import type { WatchDelivery } from "@assistant/shared/watches";
import { GmailWatchError } from "../gmailWatchRead.ts";
import { gmailBinding } from "../test/gmailWatchFake.ts";
import {
  GMAIL_WATCH_TEXTS,
  gmailBaseline,
  gmailObservation,
  isGmailWatchText,
  savedGmailState,
} from "./watchGmailState.ts";

const m = (id: string, qualifies = true) => ({ id, qualifies });

describe("gmailBaseline", () => {
  it("saves every visible ID once, sorted, excluded mail included", () => {
    expect(gmailBaseline([m("b"), m("a", false), m("b")])).toEqual({
      gmailSeen: ["a", "b"],
    });
    expect(gmailBaseline([m("a", false)])).toEqual({ gmailSeen: ["a"] });
  });

  it("refuses an answer without a message: no thread read has one", () => {
    expect(() => gmailBaseline([])).toThrow(
      new GmailWatchError("invalid_answer"),
    );
  });

  it("takes 1,000 IDs and refuses 1,001", () => {
    const ids = (n: number) =>
      Array.from({ length: n }, (_, i) => m(`x${String(i).padStart(4, "0")}`));
    expect(gmailBaseline(ids(1000))).toMatchObject({
      gmailSeen: expect.any(Array),
    });
    expect(gmailBaseline(ids(1001))).toBe("overflow");
  });
});

describe("gmailObservation", () => {
  const cursor = { gmailSeen: ["a", "b"] };

  it("counts only unseen qualifying IDs, in any answer order, and keeps every seen ID", () => {
    expect(
      gmailObservation(cursor, [m("c"), m("b"), m("d", false)], "continuous"),
    ).toEqual({
      cursor: { gmailSeen: ["a", "b", "c", "d"] },
      match: { ids: ["c"], count: 1 },
    });
    // A vanished ID stays seen; a reordered answer is silent.
    expect(gmailObservation(cursor, [m("b"), m("a")], "continuous")).toEqual({
      cursor,
    });
    expect(gmailObservation(cursor, [], "continuous")).toEqual({ cursor });
  });

  it("an ID seen excluded never counts later, whatever it qualifies as now", () => {
    expect(gmailObservation(cursor, [m("a", true)], "continuous")).toEqual({
      cursor,
    });
  });

  it("Continuous counts every new qualifying ID; Once owes one", () => {
    const answer = [m("d"), m("c"), m("e")];
    expect(gmailObservation(cursor, answer, "continuous")).toMatchObject({
      match: { ids: ["c", "d", "e"], count: 3 },
    });
    expect(gmailObservation(cursor, answer, "once")).toMatchObject({
      match: { count: 1 },
    });
  });

  it("refuses a union past 1,000, counting the lifetime cursor, not just the answer", () => {
    const full = {
      gmailSeen: Array.from(
        { length: 999 },
        (_, i) => `x${String(i).padStart(4, "0")}`,
      ),
    };
    expect(gmailObservation(full, [m("y1")], "continuous")).toMatchObject({
      cursor: { gmailSeen: expect.any(Array) },
      match: { count: 1 },
    });
    expect(gmailObservation(full, [m("y1"), m("y2")], "continuous")).toBe(
      "overflow",
    );
  });
});

describe("savedGmailState", () => {
  const BATCH = "3f2b8c1e-5d4a-4b6c-9e7f-0a1b2c3d4e5f";
  const AT = 1_700_000_000_000;
  const ids = (n: number) =>
    Array.from({ length: n }, (_, i) => `x${String(i).padStart(4, "0")}`);

  type Row = Parameters<typeof savedGmailState>[0];
  interface Saved {
    seen: string[];
    frequency?: "once" | "continuous";
    count?: number;
    owed?: string[];
    delivery?: WatchDelivery["state"];
    state?: Row["state"];
  }

  /** A row exactly as a check writes it, but for the numbers named here. */
  function row({
    seen,
    frequency = "continuous",
    count = 1,
    owed,
    delivery,
    state = "active",
  }: Saved): Row {
    const binding = gmailBinding("me");
    return {
      sessionId: "s1",
      state,
      definition: {
        name: "QA reply",
        source: { kind: "gmailThreadReply", threadId: "t1" },
        reaction: { kind: "promptSession", prompt: "Look." },
        frequency,
        authority: binding,
      },
      progress: {
        cursor: { gmailSeen: seen },
        gmailSessionId: "s1",
        lastCheckedAtMs: AT,
        ...(delivery
          ? {
              lastMatch: {
                id: BATCH,
                count,
                matchedAtMs: AT,
                gmailThread: { kind: "gmailThreadReply", threadId: "t1" },
              },
              delivery: { state: delivery, atMs: AT },
            }
          : {}),
        ...(owed
          ? {
              gmailOwed: {
                batchId: BATCH,
                matchedAtMs: AT,
                count,
                ids: owed,
                threadId: "t1",
                frequency,
                binding,
                sessionId: "s1",
              },
            }
          : {}),
      },
    };
  }

  it.each<[string, Saved]>([
    ["a one-message baseline", { seen: ["a"] }],
    ["a full lifetime with nothing matched", { seen: ids(1000) }],
    [
      "one new message beside the baseline's one",
      { seen: ["a", "b"], owed: ["b"], delivery: "pending" },
    ],
    [
      "Once owing one of several new messages",
      {
        seen: ["a", "b", "c"],
        owed: ["b", "c"],
        frequency: "once",
        delivery: "delivering",
      },
    ],
    [
      "new messages, most of them not counted",
      { seen: ["a", "b", "c", "d"], owed: ["c"], delivery: "pending" },
    ],
    [
      "the largest match there can be: all but the baseline's one",
      {
        seen: ids(1000),
        owed: ids(1000).slice(1),
        count: 999,
        delivery: "pending",
      },
    ],
    [
      "the largest match, settled",
      { seen: ids(1000), count: 999, delivery: "delivered" },
    ],
    [
      "a settled match of three on a Watch edited to Once since",
      {
        seen: ["a", "b", "c", "d"],
        count: 3,
        frequency: "once",
        delivery: "delivered",
      },
    ],
    [
      "a completed Once Watch",
      {
        seen: ["a", "b"],
        frequency: "once",
        delivery: "delivered",
        state: "completed",
      },
    ],
    [
      "an expired match",
      { seen: ["a", "b"], delivery: "expired", state: "expired" },
    ],
  ])("reads %s", (_name, saved) => {
    expect(savedGmailState(row(saved))).toMatchObject({
      cursor: { gmailSeen: saved.seen },
    });
  });

  it.each<[string, Saved]>([
    ["no message at all", { seen: [] }],
    ["no message and a settled match", { seen: [], delivery: "delivered" }],
    [
      "a pending match that is everything it saw",
      { seen: ["b"], owed: ["b"], delivery: "pending" },
    ],
    [
      "a delivering Once match that is everything it saw",
      {
        seen: ["b", "c"],
        owed: ["b", "c"],
        frequency: "once",
        delivery: "delivering",
      },
    ],
    [
      "an owed match of a whole lifetime",
      { seen: ids(1000), owed: ids(1000), count: 1000, delivery: "pending" },
    ],
    ...(["delivered", "interrupted", "failed", "uncertain"] as const).map(
      (delivery): [string, Saved] => [
        `a ${delivery} match counting everything it saw`,
        { seen: ["b", "c"], count: 2, delivery },
      ],
    ),
    [
      "a settled match counting more than it saw",
      { seen: ["a", "b"], count: 3, delivery: "delivered" },
    ],
    [
      "a completed Once Watch that only ever saw its match",
      {
        seen: ["b"],
        frequency: "once",
        delivery: "delivered",
        state: "completed",
      },
    ],
    [
      "an expired match counting everything it saw",
      { seen: ["b"], delivery: "expired", state: "expired" },
    ],
  ])(
    "never reads %s: a match's messages were all new to the set",
    (_name, saved) => {
      expect(savedGmailState(row(saved))).toEqual({ error: "progress" });
    },
  );
});

it("the fixed texts are the only ones a Gmail Watch shows of its own", () => {
  expect(isGmailWatchText(GMAIL_WATCH_TEXTS.progress)).toBe(true);
  expect(isGmailWatchText(GMAIL_WATCH_TEXTS.overflow)).toBe(true);
  expect(isGmailWatchText("PRIVATE upstream text")).toBe(false);
});
