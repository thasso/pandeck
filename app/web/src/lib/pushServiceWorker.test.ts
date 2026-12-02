/**
 * `public/push-sw.js` is plain worker JavaScript with no build step, so it is
 * run here as the browser would: evaluated against a fake worker global, then
 * driven by the events the push service and a click deliver.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";

const source = readFileSync(
  fileURLToPath(new URL("../../public/push-sw.js", import.meta.url)),
  "utf8",
);

interface FakeClient {
  focused: boolean;
  focus: ReturnType<typeof vi.fn>;
  postMessage: ReturnType<typeof vi.fn>;
}

function worker(windows: FakeClient[] = []) {
  const listeners = new Map<string, (event: unknown) => void>();
  const showNotification = vi.fn(async () => {});
  const openWindow = vi.fn(async () => null);
  const self = {
    location: { origin: "https://pa.example.test" },
    registration: { showNotification },
    clients: { matchAll: vi.fn(async () => windows), openWindow },
    addEventListener: (type: string, fn: (event: unknown) => void) =>
      listeners.set(type, fn),
  };
  runInNewContext(source, { self, URL });
  async function dispatch(type: string, event: object) {
    const pending: Promise<unknown>[] = [];
    listeners.get(type)!({
      ...event,
      waitUntil: (p: Promise<unknown>) => pending.push(p),
    });
    await Promise.all(pending);
  }
  return { dispatch, showNotification, openWindow };
}

function client(focused = false): FakeClient {
  return { focused, focus: vi.fn(async () => {}), postMessage: vi.fn() };
}

const declarativePayload = {
  web_push: 8030,
  notification: {
    title: "Turn finished",
    body: "Implement Web Push",
    navigate: "https://pa.example.test/sessions/s1",
    silent: false,
  },
};

describe("push service worker", () => {
  it("shows the server's declarative payload", async () => {
    const sw = worker();
    await sw.dispatch("push", { data: { json: () => declarativePayload } });
    expect(sw.showNotification).toHaveBeenCalledWith("Turn finished", {
      body: "Implement Web Push",
      icon: "/icon.svg",
      data: { navigate: "https://pa.example.test/sessions/s1" },
    });
  });

  it("ignores a push it cannot read", async () => {
    const sw = worker();
    await sw.dispatch("push", {
      data: {
        json: () => {
          throw new SyntaxError("not JSON");
        },
      },
    });
    await sw.dispatch("push", { data: { json: () => ({}) } });
    await sw.dispatch("push", {});
    expect(sw.showNotification).not.toHaveBeenCalled();
  });

  it("routes a click into the focused open window", async () => {
    const background = client();
    const focused = client(true);
    const sw = worker([background, focused]);
    const close = vi.fn();
    await sw.dispatch("notificationclick", {
      notification: { close, data: declarativePayload.notification },
    });
    expect(close).toHaveBeenCalled();
    expect(focused.focus).toHaveBeenCalled();
    expect(focused.postMessage).toHaveBeenCalledWith({
      type: "pa-open-target",
      target: "/sessions/s1",
    });
    expect(background.postMessage).not.toHaveBeenCalled();
    expect(sw.openWindow).not.toHaveBeenCalled();
  });

  it("opens a window when none is open, and never leaves the origin", async () => {
    const sw = worker();
    await sw.dispatch("notificationclick", {
      notification: {
        close: vi.fn(),
        data: { navigate: "https://evil.example/phish" },
      },
    });
    expect(sw.openWindow).toHaveBeenCalledWith("/");
  });
});

// Review C2: a same-origin URL whose path starts `//` passes the origin check
// but would resolve to another host when handed on as a path.
describe("push service worker: protocol-relative paths", () => {
  const crafted = { navigate: "https://pa.example.test//evil.example/phish" };

  it("opens the root, not another host, when no window is open", async () => {
    const sw = worker();
    await sw.dispatch("notificationclick", {
      notification: { close: vi.fn(), data: crafted },
    });
    expect(sw.openWindow).toHaveBeenCalledWith("/");
  });

  it("hands an open window the root, not the crafted path", async () => {
    const open = client(true);
    const sw = worker([open]);
    await sw.dispatch("notificationclick", {
      notification: { close: vi.fn(), data: crafted },
    });
    expect(open.postMessage).toHaveBeenCalledWith({
      type: "pa-open-target",
      target: "/",
    });
  });
});
