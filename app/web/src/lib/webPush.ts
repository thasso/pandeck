import type {
  WebPushConfigResponse,
  WebPushSubscriptionInput,
} from "@assistant/shared";
import { authHeaders, serverHttpOrigin } from "./serverOrigin.ts";

interface DeclarativePushWindow extends Window {
  pushManager?: PushManager;
}

export type WebPushBrowserSupport =
  | { supported: true; pushManager: PushManager }
  | { supported: false; reason: string };

/**
 * The worker that receives pushes where the browser does not show Declarative
 * Web Push by itself. Production's `sw.js` imports the push handlers beside its
 * caching; dev registers them ALONE, since a caching worker would serve stale
 * modules under the Vite dev server.
 */
const PUSH_SERVICE_WORKER = import.meta.env.PROD ? "/sw.js" : "/push-sw.js";

/** Must match `PUSH_OPEN_TARGET_MESSAGE` in `public/push-sw.js`. */
const PUSH_OPEN_TARGET_MESSAGE = "pa-open-target";

/**
 * Where this browser takes push subscriptions, if anywhere.
 *
 * Safari 18.4+ offers Declarative Web Push on the window and needs no worker.
 * Chrome, Edge, Firefox and older Safari subscribe through a service worker,
 * which shows the same payload (`public/push-sw.js`).
 */
export async function webPushBrowserSupport(): Promise<WebPushBrowserSupport> {
  if (!window.isSecureContext)
    return {
      supported: false,
      reason: "Notifications require a secure HTTPS connection.",
    };
  if (!("Notification" in window))
    return {
      supported: false,
      reason: "This browser does not support notifications.",
    };
  const declarative = (window as DeclarativePushWindow).pushManager;
  if (declarative) return { supported: true, pushManager: declarative };
  if (!("serviceWorker" in navigator) || !("PushManager" in window))
    return {
      supported: false,
      reason:
        "This browser cannot receive push notifications. On iPhone, update iOS and open the app from its Home Screen icon.",
    };
  try {
    // Idempotent for the same script and scope: production has usually
    // registered it already at load.
    await navigator.serviceWorker.register(PUSH_SERVICE_WORKER, {
      updateViaCache: "none",
    });
    const registration = await navigator.serviceWorker.ready;
    return { supported: true, pushManager: registration.pushManager };
  } catch (error) {
    return {
      supported: false,
      reason: `Notifications could not be set up in this browser: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }
}

/**
 * A notification tapped while the app is open: the push worker focuses this
 * window and hands it the target instead of loading a fresh page. The target
 * still goes through `lib/openTarget.ts` like every outside open request.
 */
export function onPushOpenTarget(
  handler: (target: string) => void,
): () => void {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator))
    return () => {};
  const listener = (event: MessageEvent) => {
    const data = event.data as { type?: unknown; target?: unknown } | null;
    if (
      data?.type === PUSH_OPEN_TARGET_MESSAGE &&
      typeof data.target === "string"
    )
      handler(data.target);
  };
  navigator.serviceWorker.addEventListener("message", listener);
  // `addEventListener` alone does not enable the client's message queue.
  navigator.serviceWorker.startMessages();
  return () => navigator.serviceWorker.removeEventListener("message", listener);
}

async function jsonResponse<T>(response: Response): Promise<T> {
  const body = (await response.json().catch(() => ({}))) as { error?: unknown };
  if (!response.ok) {
    const message =
      typeof body.error === "string" && body.error.trim()
        ? body.error
        : `Request failed (${response.status}).`;
    throw new Error(message);
  }
  return body as T;
}

export async function fetchWebPushConfig(): Promise<WebPushConfigResponse> {
  const response = await fetch(`${serverHttpOrigin()}/api/web-push/config`, {
    headers: authHeaders(),
  });
  return jsonResponse<WebPushConfigResponse>(response);
}

export function applicationServerKeyBytes(
  value: string,
): Uint8Array<ArrayBuffer> {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=");
  const raw = window.atob(padded);
  const bytes = new Uint8Array(new ArrayBuffer(raw.length));
  for (let index = 0; index < raw.length; index += 1)
    bytes[index] = raw.charCodeAt(index);
  return bytes;
}

export function serializeWebPushSubscription(
  subscription: PushSubscription,
): WebPushSubscriptionInput {
  const json = subscription.toJSON();
  const endpoint = json.endpoint;
  const p256dh = json.keys?.p256dh;
  const auth = json.keys?.auth;
  if (!endpoint || !p256dh || !auth)
    throw new Error("The browser returned an incomplete push subscription.");
  return { endpoint, keys: { p256dh, auth } };
}

export async function registerWebPushSubscription(
  subscription: PushSubscription,
): Promise<void> {
  const response = await fetch(
    `${serverHttpOrigin()}/api/web-push/subscription`,
    {
      method: "POST",
      headers: { "content-type": "application/json", ...authHeaders() },
      body: JSON.stringify({
        ...serializeWebPushSubscription(subscription),
        // Where its notifications land: this page, whatever the API's origin.
        origin: window.location.origin,
      } satisfies WebPushSubscriptionInput),
    },
  );
  await jsonResponse<{ ok: true }>(response);
}

export async function enableWebPush(
  pushManager: PushManager,
  applicationServerKey: string,
): Promise<PushSubscription> {
  let permission = Notification.permission;
  if (permission === "default")
    permission = await Notification.requestPermission();
  if (permission !== "granted")
    throw new Error("Notification permission was not granted.");

  const existing = await pushManager.getSubscription();
  const subscription =
    existing ??
    (await pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: applicationServerKeyBytes(applicationServerKey),
    }));
  try {
    await registerWebPushSubscription(subscription);
    return subscription;
  } catch (error) {
    if (!existing) await subscription.unsubscribe().catch(() => false);
    throw error;
  }
}

export async function disableWebPush(
  subscription: PushSubscription,
): Promise<void> {
  // The local unsubscribe happens whether or not the server accepted the
  // delete, and a server failure still surfaces — `finally` says both.
  try {
    const response = await fetch(
      `${serverHttpOrigin()}/api/web-push/subscription`,
      {
        method: "DELETE",
        headers: { "content-type": "application/json", ...authHeaders() },
        body: JSON.stringify({ endpoint: subscription.endpoint }),
      },
    );
    await jsonResponse<{ ok: true }>(response);
  } finally {
    await subscription.unsubscribe();
  }
}
