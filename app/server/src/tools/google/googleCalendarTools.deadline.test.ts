import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ensureGoogleAccessToken } from "../../googleSettings.ts";
import { hold, meetRows } from "../../test/googleCalendarChainFixtures.ts";
import { calendarRangeFake } from "../../test/googleCalendarRangeFake.ts";
import { assistantGoogleCalendarTools } from "./googleCalendarTools.ts";

vi.mock("../../googleSettings.ts", () => ({
  getGoogleToolConfig: () => ({}),
  ensureGoogleAccessToken: vi.fn(),
}));
vi.mock("../../userProfile.ts", () => ({
  userTimeZone: () => "Europe/Berlin",
}));

const token = vi.mocked(ensureGoogleAccessToken);
const tool = assistantGoogleCalendarTools[0]!;
const args = { date: "2026-07-06", render: true };
const context = (signal?: AbortSignal) => ({
  toolCallId: "calendar-deadline-test",
  session: {
    sessionId: "calendar-deadline-test",
    harness: "pi" as const,
    agentType: "assistant" as const,
  },
  ...(signal ? { signal } : {}),
});

beforeEach(() => {
  vi.useFakeTimers();
  token.mockReset().mockResolvedValue("calendar-test");
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

test("the tool times out at 120 seconds even if token acquisition never settles", async () => {
  let signal: AbortSignal | undefined;
  token.mockImplementation((_config, received) => {
    signal = received;
    return new Promise(() => {});
  });
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const result = tool.execute(args, context());
  let done = false;
  const observed = result
    .catch((err: unknown) => err)
    .finally(() => {
      done = true;
    });
  await vi.advanceTimersByTimeAsync(119_999);
  expect(signal?.aborted).toBe(false);
  expect(done).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(await observed).toEqual(new Error("The tool timed out."));
  expect(signal?.aborted).toBe(true);
  expect(fetch).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

test("a hung Calendar listing gets only the time left after token acquisition", async () => {
  let allowToken!: (token: string) => void;
  token.mockImplementation(
    () =>
      new Promise((resolve) => {
        allowToken = resolve;
      }),
  );
  const holdListing = hold();
  let aborted = false;
  const fake = calendarRangeFake({
    rows: [],
    gate: (_url, signal) => {
      signal?.addEventListener(
        "abort",
        () => {
          aborted = true;
        },
        { once: true },
      );
      return holdListing.promise;
    },
  });
  fake.install();
  const result = tool.execute(args, context());
  const observed = result.catch((err: unknown) => err);
  await vi.advanceTimersByTimeAsync(119_000);
  allowToken("calendar-test");
  await vi.advanceTimersByTimeAsync(999);
  expect(fake.inFlight).toBe(1);
  expect(aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(await observed).toEqual(new Error("The tool timed out."));
  expect(aborted).toBe(true);
  expect(fake.inFlight).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});

test.each(["before deadline", "same tick as deadline"])(
  "caller abort keeps its reason %s",
  async (ordering) => {
    const caller = new AbortController();
    const reason = new Error("caller canceled the Calendar tool");
    token.mockImplementation((_config, signal) => {
      if (ordering === "same tick as deadline")
        signal?.addEventListener("abort", () => caller.abort(reason), {
          once: true,
        });
      return new Promise(() => {});
    });
    const observed = tool
      .execute(args, context(caller.signal))
      .catch((err: unknown) => err);
    if (ordering === "before deadline") caller.abort(reason);
    else await vi.advanceTimersByTimeAsync(120_000);
    expect(await observed).toBe(reason);
    expect(vi.getTimerCount()).toBe(0);
  },
);

test("a successful card clears both its chain timer and its tool timer", async () => {
  calendarRangeFake({ rows: [] }).install();
  const result = await tool.execute(args, context());
  expect(result).toHaveProperty("cardPayload");
  expect(vi.getTimerCount()).toBe(0);
});

test("a caller abort at the last event's artifact read never returns a card", async () => {
  const caller = new AbortController();
  const reason = new Error("caller canceled during the artifact listing");
  const entered = hold();
  const held = hold();
  const fake = calendarRangeFake({
    rows: meetRows(2),
    records: ["e-1"],
    gate: (url) => {
      if (!url.pathname.endsWith("/e-1/transcripts")) return Promise.resolve();
      entered.resolve();
      return held.promise;
    },
  });
  fake.install();
  const observed = tool
    .execute(args, context(caller.signal))
    .catch((err: unknown) => err);
  await entered.promise;
  caller.abort(reason);
  expect(await observed).toBe(reason);
  expect(fake.inFlight).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});
