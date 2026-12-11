import { afterEach, expect, it, vi } from "vitest";
import { jiraGet } from "./jiraClient.ts";
import { installRemoteJiraPort } from "./remoteJira.ts";
import {
  atlassianStatusReceiver,
  forgetAtlassianStatus,
  installRemoteIntegrationPort,
  lastAtlassianStatus,
  rememberAtlassianStatus,
  remoteIntegrationPort,
  requestAtlassianStatusRefresh,
  type IntegrationStatus,
} from "./remoteIntegrations.ts";

const stored: IntegrationStatus = {
  connected: true,
  kind: "token",
  site: "a.atlassian.net",
};
const config = { jiraHost: "a.atlassian.net", gateway: true as const };
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  vi.useRealTimers();
});
function deferredPort() {
  const answers: Array<(status: IntegrationStatus) => void> = [];
  const status = vi.fn(
    () => new Promise<IntegrationStatus>((resolve) => answers.push(resolve)),
  );
  const port = {
    status,
    set: async () => ({ connected: false }),
    clear: async () => {},
  };
  cleanups.push(installRemoteIntegrationPort(port));
  return { port, status, answers };
}

it.each(["jira_not_connected", "jira_other_site"])(
  "%s queues a fresh read and discards a pre-refusal answer",
  async (code) => {
    const { status, answers } = deferredPort();
    rememberAtlassianStatus(stored);
    const first = requestAtlassianStatusRefresh();
    cleanups.push(
      installRemoteJiraPort({
        available: () => true,
        call: async () => ({ ok: false, code }),
      }),
    );
    await expect(jiraGet(config, "/rest/api/3/myself")).rejects.toThrow();
    expect(lastAtlassianStatus().stored).toBe(false);
    expect(status).toHaveBeenCalledTimes(1);
    answers.shift()!(stored);
    await vi.waitFor(() => expect(status).toHaveBeenCalledTimes(2));
    expect(lastAtlassianStatus().stored).toBe(false);
    const next = requestAtlassianStatusRefresh();
    answers.shift()!({ connected: false });
    await Promise.all([first, next]);
    expect(lastAtlassianStatus().stored).toBe(false);
    await requestAtlassianStatusRefresh();
    expect(status).toHaveBeenCalledTimes(2);
  },
);

it("keeps single flight past the wait bound and bounds a queued forced wait too", async () => {
  vi.useFakeTimers();
  const { status, answers } = deferredPort();
  const first = requestAtlassianStatusRefresh();
  await vi.advanceTimersByTimeAsync(5000);
  await first;
  forgetAtlassianStatus();
  const forced = requestAtlassianStatusRefresh({ force: true });
  let settled = false;
  void forced.then(() => {
    settled = true;
  });
  await vi.advanceTimersByTimeAsync(4999);
  expect(settled).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  await forced;
  await vi.advanceTimersByTimeAsync(60000);
  await requestAtlassianStatusRefresh();
  expect(status).toHaveBeenCalledTimes(1);
  answers.shift()!(stored);
  await vi.advanceTimersByTimeAsync(0);
  expect(status).toHaveBeenCalledTimes(2);
  expect(lastAtlassianStatus().stored).toBe(false);
  answers.shift()!({ connected: false });
  await vi.advanceTimersByTimeAsync(0);
  expect(lastAtlassianStatus().stored).toBe(false);
});

it.each(["clear", "replace"])(
  "a late refresh cannot overwrite a newer %s",
  async (action) => {
    const { answers } = deferredPort();
    const first = requestAtlassianStatusRefresh();
    if (action === "clear") forgetAtlassianStatus();
    else rememberAtlassianStatus({ ...stored, site: "b.atlassian.net" });
    answers.shift()!(stored);
    await first;
    expect(lastAtlassianStatus()).toMatchObject(
      action === "clear" ? { stored: false } : { site: "b.atlassian.net" },
    );
  },
);

it("connect and Settings receivers cannot resurrect invalidated status or cross port lifetimes", () => {
  const { port } = deferredPort();
  const receive = atlassianStatusReceiver();
  forgetAtlassianStatus();
  receive(stored);
  expect(lastAtlassianStatus().stored).toBe(false);
  const priorPortReceive = atlassianStatusReceiver();
  cleanups.pop()!();
  cleanups.push(installRemoteIntegrationPort(port));
  priorPortReceive(stored);
  expect(lastAtlassianStatus().stored).toBe(false);
  atlassianStatusReceiver()(stored);
  expect(lastAtlassianStatus().stored).toBe(true);
});

it("an older cleanup cannot uninstall a newer installation of the same port", () => {
  const { port } = deferredPort();
  const oldCleanup = cleanups.pop()!;
  cleanups.push(installRemoteIntegrationPort(port));
  oldCleanup();
  expect(remoteIntegrationPort()).toBe(port);
});

it("old answers and queued refreshes cannot cross uninstall/reinstall, even with the same port", async () => {
  const { port, answers, status } = deferredPort();
  const first = requestAtlassianStatusRefresh();
  const forced = requestAtlassianStatusRefresh({ force: true });
  cleanups.pop()!();
  cleanups.push(installRemoteIntegrationPort(port));
  const second = requestAtlassianStatusRefresh();
  answers.shift()!(stored);
  await Promise.all([first, forced]);
  expect(lastAtlassianStatus().stored).toBe(false);
  expect(status).toHaveBeenCalledTimes(2);
  answers.shift()!({ connected: false });
  await second;
  expect(lastAtlassianStatus().stored).toBe(false);
});
