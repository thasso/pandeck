import { vi } from "vitest";
import {
  edgeReadPolicy,
  LOCAL_POLICY,
  type GoogleReadContext,
} from "../googleApi.ts";
import type { CalendarMeetTimers } from "../googleCalendarMeetChains.ts";
import { fakeMeetCode, timedCalendarRow } from "./googleCalendarRangeFake.ts";

export function hold() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

export function meetRows(count: number) {
  return Array.from({ length: count }, (_, i) => {
    const code = fakeMeetCode(i);
    return timedCalendarRow(`e-${i}`, {
      conferenceData: { conferenceId: code },
      hangoutLink: `https://meet.google.com/${code}`,
    });
  });
}

export function testContext(
  controller = new AbortController(),
  edge = false,
): GoogleReadContext {
  const { signal } = controller;
  return {
    accessToken: "",
    cacheKey: "fixture",
    timeZone: "Europe/Berlin",
    policy: edge
      ? edgeReadPolicy({
          signal,
          maxRequests: 600,
          describeFailure: () => "fixed error",
        })
      : LOCAL_POLICY,
    signal,
  };
}

export function controlledClock() {
  let time = 0;
  let next = 0;
  const pending = new Map<number, { at: number; callback: () => void }>();
  const clearTimeout = vi.fn<CalendarMeetTimers["clearTimeout"]>((id) => {
    pending.delete(Number(id));
  });
  return {
    now: () => time,
    timers: {
      setTimeout(callback, delay) {
        const id = ++next;
        pending.set(id, { at: time + delay, callback });
        return id as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeout,
    } satisfies CalendarMeetTimers,
    advanceTo(to: number) {
      time = to;
      for (const [id, timer] of pending) {
        if (time < timer.at) continue;
        pending.delete(id);
        timer.callback();
      }
    },
  };
}
