import { afterEach, describe, expect, it, vi } from "vitest";
import { jiraGet, jiraPost, jiraPut } from "./jiraClient.ts";
import { installRemoteJiraPort } from "./remoteJira.ts";
import {
  installRemoteIntegrationPort,
  lastAtlassianStatus,
  requestAtlassianStatusRefresh,
} from "./remoteIntegrations.ts";

let uninstall = () => {};
afterEach(() => {
  uninstall();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
const config = { jiraHost: "a.atlassian.net", gateway: true as const };
describe("gateway Jira transport", () => {
  it("routes reads, splits repeated query keys and refuses writes without local fetch", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const call = vi.fn(async () => ({
      ok: true as const,
      body: '{"value":1}',
    }));
    uninstall = installRemoteJiraPort({ available: () => true, call });
    expect(
      await jiraGet(
        config,
        "/rest/api/3/user/bulk?accountId=a&accountId=b&startAt=0",
      ),
    ).toEqual({ value: 1 });
    expect(call.mock.calls[0]).toBeDefined();
    await jiraPost(config, "/rest/api/3/search/jql", { jql: "x" });
    await expect(jiraPut(config, "/rest/api/3/issue/A-1", {})).rejects.toThrow(
      "read-only",
    );
    expect(call).toHaveBeenCalledTimes(2);
    expect(fetch).not.toHaveBeenCalled();
  });
  it("queues 12 concurrent reads below eight active calls", async () => {
    let active = 0;
    let peak = 0;
    const call = vi.fn(async () => {
      active++;
      peak = Math.max(peak, active);
      if (active > 8) {
        active--;
        return { ok: false as const, code: "jira_busy" };
      }
      await new Promise((resolve) => setTimeout(resolve, 1));
      active--;
      return { ok: true as const, body: "{}" };
    });
    uninstall = installRemoteJiraPort({ available: () => true, call });
    await Promise.all(
      Array.from({ length: 12 }, () => jiraGet(config, "/rest/api/3/myself")),
    );
    expect(peak).toBe(8);
    expect(call).toHaveBeenCalledTimes(12);
  });
  it("bounds the waiting queue without sending overflow", async () => {
    const finish: Array<() => void> = [];
    const call = vi.fn(
      () =>
        new Promise<{ ok: true; body: string }>((resolve) =>
          finish.push(() => resolve({ ok: true, body: "{}" })),
        ),
    );
    uninstall = installRemoteJiraPort(
      { available: () => true, call },
      { inFlight: 1, waiting: 1 },
    );
    const first = jiraGet(config, "/rest/api/3/myself");
    const second = jiraGet(config, "/rest/api/3/myself");
    await expect(jiraGet(config, "/rest/api/3/myself")).rejects.toThrow(
      "Too many Jira",
    );
    expect(call).toHaveBeenCalledTimes(1);
    finish.shift()!();
    await first;
    expect(call).toHaveBeenCalledTimes(2);
    finish.shift()!();
    await second;
  });
  it("forces a status refresh after a not-connected answer", async () => {
    const status = vi.fn(async () => ({ connected: false }));
    const uninstallStatus = installRemoteIntegrationPort({
      status,
      set: async () => ({ connected: false }),
      clear: async () => {},
    });
    uninstall = installRemoteJiraPort({
      available: () => true,
      call: async () => ({ ok: false, code: "jira_not_connected" }),
    });
    try {
      await requestAtlassianStatusRefresh();
      await expect(jiraGet(config, "/rest/api/3/myself")).rejects.toThrow(
        "not connected",
      );
      expect(status).toHaveBeenCalledTimes(2);
      expect(lastAtlassianStatus().stored).toBe(false);
    } finally {
      uninstallStatus();
    }
  });
  it("retries busy only after 250, 500, 1000ms", async () => {
    vi.useFakeTimers();
    const call = vi.fn(async () => ({ ok: false as const, code: "jira_busy" }));
    uninstall = installRemoteJiraPort({ available: () => true, call });
    const result = jiraGet(config, "/rest/api/3/myself").catch(
      (err: Error) => err,
    );
    await vi.advanceTimersByTimeAsync(249);
    expect(call).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(call).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(500);
    expect(call).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await result).toHaveProperty(
      "message",
      expect.stringContaining("Too many Jira"),
    );
    expect(call).toHaveBeenCalledTimes(4);
  });
  it("bounds a call and aborts its port signal", async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    uninstall = installRemoteJiraPort(
      {
        available: () => true,
        call: (_r, s) => {
          signal = s;
          return new Promise(() => {});
        },
      },
      { callMs: 20 },
    );
    const result = jiraGet(config, "/rest/api/3/myself").catch(
      (err: Error) => err,
    );
    await vi.advanceTimersByTimeAsync(20);
    expect(await result).toHaveProperty(
      "message",
      expect.stringContaining("in time"),
    );
    expect(signal?.aborted).toBe(true);
  });
});
describe("Atlassian status refresh", () => {
  it("single flights vault unlock, throttles, and records a late settlement", async () => {
    vi.useFakeTimers();
    let finish!: (value: { connected: boolean; site: string }) => void;
    const status = vi.fn(
      () =>
        new Promise<{ connected: boolean; site: string }>((resolve) => {
          finish = resolve;
        }),
    );
    uninstall = installRemoteIntegrationPort({
      status,
      set: async () => ({ connected: false }),
      clear: async () => {},
    });
    const first = requestAtlassianStatusRefresh();
    expect(requestAtlassianStatusRefresh()).toBe(first);
    await vi.advanceTimersByTimeAsync(5000);
    await first;
    expect(lastAtlassianStatus().stored).toBe(false);
    finish({ connected: false, site: config.jiraHost });
    await vi.advanceTimersByTimeAsync(0);
    expect(lastAtlassianStatus()).toMatchObject({
      stored: true,
      site: config.jiraHost,
    });
    await requestAtlassianStatusRefresh();
    expect(status).toHaveBeenCalledTimes(1);
  });
});
