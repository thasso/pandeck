import { afterEach, describe, expect, it, vi } from "vitest";
import {
  applicationServerKeyBytes,
  onPushOpenTarget,
  serializeWebPushSubscription,
  webPushBrowserSupport,
} from "./webPush.ts";

afterEach(() => vi.unstubAllGlobals());

describe("Web Push browser helpers", () => {
  it("decodes URL-safe VAPID public keys", () => {
    vi.stubGlobal("window", { atob });
    expect([...applicationServerKeyBytes("AQID-_8")]).toEqual([
      1, 2, 3, 251, 255,
    ]);
  });

  it("serializes only the server-required subscription capability fields", () => {
    const subscription = {
      endpoint: "https://push.example.test/one",
      toJSON: () => ({
        endpoint: "https://push.example.test/one",
        expirationTime: null,
        keys: { p256dh: "public-key", auth: "auth-key" },
      }),
    } as unknown as PushSubscription;

    expect(serializeWebPushSubscription(subscription)).toEqual({
      endpoint: "https://push.example.test/one",
      keys: { p256dh: "public-key", auth: "auth-key" },
    });
  });

  it("prefers the window-level Declarative PushManager and needs no worker", async () => {
    const pushManager = { getSubscription: vi.fn() };
    const register = vi.fn();
    vi.stubGlobal("window", {
      isSecureContext: true,
      Notification: {},
      pushManager,
    });
    vi.stubGlobal("navigator", { serviceWorker: { register } });
    const support = await webPushBrowserSupport();
    expect(support).toEqual({ supported: true, pushManager });
    expect(register).not.toHaveBeenCalled();
  });

  it("subscribes through the push service worker in Chrome and Firefox", async () => {
    const pushManager = { getSubscription: vi.fn() };
    const register = vi.fn(async () => ({}));
    vi.stubGlobal("window", {
      isSecureContext: true,
      Notification: {},
      PushManager: function PushManager() {},
    });
    vi.stubGlobal("navigator", {
      serviceWorker: { register, ready: Promise.resolve({ pushManager }) },
    });
    const support = await webPushBrowserSupport();
    expect(support).toEqual({ supported: true, pushManager });
    // Tests run the dev build: the push-only worker, never the caching one.
    expect(register).toHaveBeenCalledWith("/push-sw.js", {
      updateViaCache: "none",
    });
  });

  it("explains a browser with no push route at all", async () => {
    vi.stubGlobal("window", { isSecureContext: true, Notification: {} });
    vi.stubGlobal("navigator", {});
    const unsupported = await webPushBrowserSupport();
    expect(unsupported.supported).toBe(false);
    if (!unsupported.supported)
      expect(unsupported.reason).toMatch(/Home Screen/);
  });

  it("reports a worker that fails to register instead of hanging", async () => {
    vi.stubGlobal("window", {
      isSecureContext: true,
      Notification: {},
      PushManager: function PushManager() {},
    });
    vi.stubGlobal("navigator", {
      serviceWorker: {
        register: vi.fn(async () => {
          throw new Error("blocked by policy");
        }),
      },
    });
    const support = await webPushBrowserSupport();
    expect(support.supported).toBe(false);
    if (!support.supported) expect(support.reason).toMatch(/blocked by policy/);
  });

  it("hands only push-worker open-target messages to the handler", () => {
    const target = new EventTarget();
    const startMessages = vi.fn();
    vi.stubGlobal("navigator", {
      serviceWorker: Object.assign(target, { startMessages }),
    });
    const opened: string[] = [];
    const stop = onPushOpenTarget((value) => opened.push(value));
    expect(startMessages).toHaveBeenCalled();
    const post = (data: unknown) =>
      target.dispatchEvent(new MessageEvent("message", { data }));
    post({ type: "pa-open-target", target: "/sessions/s1" });
    post({ type: "something-else", target: "/elsewhere" });
    post({ type: "pa-open-target", target: 42 });
    post(null);
    stop();
    post({ type: "pa-open-target", target: "/after-stop" });
    expect(opened).toEqual(["/sessions/s1"]);
  });
});
