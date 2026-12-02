import type { IncomingMessage, ServerResponse } from "node:http";
import type { WebPushSubscriptionInput } from "@assistant/shared";
import {
  readJsonBody,
  sendJson as json,
  type HeaderFactory,
} from "./httpJson.ts";
import { getWebPushConfig } from "./webPush.ts";
import {
  normalizeWebPushOrigin,
  removeWebPushSubscription,
  upsertWebPushSubscription,
} from "./webPushStore.ts";

const MAX_BODY_BYTES = 16_384;

/**
 * The origin a subscription's notifications navigate within: the INSTALLATION
 * that subscribed, not the server that stored it. Those differ whenever the
 * page and the API are on different origins (the Vite dev server beside the
 * API), and a click target on the API's origin is one the push worker must
 * refuse.
 *
 * The page states its origin in the request body ({@link subscriptionOrigin}),
 * because `VITE_SERVER_PROXY` rewrites `Origin` to the API's own. This is the
 * fallback for a client that does not: the browser-set `Origin` when the CORS
 * guard admitted it, else the request's public base URL.
 */
export function webPushInstallationOrigin(
  originHeader: string | string[] | undefined,
  originAllowed: boolean,
  requestBaseUrl: string | undefined,
): string | undefined {
  const value = Array.isArray(originHeader) ? originHeader[0] : originHeader;
  if (value && value !== "null" && originAllowed) {
    try {
      const origin = new URL(value).origin;
      if (origin !== "null") return origin;
    } catch {
      // Malformed: fall back to the request's own base URL.
    }
  }
  return requestBaseUrl;
}

/**
 * The origin to store: the page's own claim, validated as any stored origin
 * is (HTTPS, or HTTP on loopback), else the request's. Trusting the claim is
 * safe because it only aims the caller's OWN subscription: the request is
 * already token-authenticated, delivery goes to the caller's push endpoint,
 * and the push worker refuses any target outside its own origin. An invalid
 * claim is refused rather than ignored.
 */
export function subscriptionOrigin(
  claimed: unknown,
  requestOrigin: string | undefined,
): string | undefined {
  if (claimed === undefined) return requestOrigin;
  return normalizeWebPushOrigin(claimed);
}

/** Authenticated HTTP surface for one installation's Declarative Web Push subscription. */
export async function handleWebPushApi(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  headers: HeaderFactory,
  requestOrigin: string | undefined,
): Promise<void> {
  if (url.pathname === "/api/web-push/config") {
    if (req.method !== "GET") {
      json(req, res, headers, 405, { error: "Method not allowed" });
      return;
    }
    try {
      json(req, res, headers, 200, getWebPushConfig());
    } catch (error) {
      json(req, res, headers, 500, {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return;
  }

  if (url.pathname !== "/api/web-push/subscription") {
    json(req, res, headers, 404, { error: "Not found" });
    return;
  }

  if (req.method !== "POST" && req.method !== "DELETE") {
    json(req, res, headers, 405, { error: "Method not allowed" });
    return;
  }

  try {
    const body = await readJsonBody(req, MAX_BODY_BYTES);
    if (!body || typeof body !== "object" || Array.isArray(body))
      throw new Error("Request body must be an object.");
    if (req.method === "POST") {
      const origin = subscriptionOrigin(
        (body as { origin?: unknown }).origin,
        requestOrigin,
      );
      if (!origin)
        throw new Error("Could not determine this app installation's origin.");
      upsertWebPushSubscription(body as WebPushSubscriptionInput, origin);
      json(req, res, headers, 200, { ok: true });
      return;
    }
    const endpoint = (body as { endpoint?: unknown }).endpoint;
    const removed = removeWebPushSubscription(endpoint);
    json(req, res, headers, 200, { ok: true, removed });
  } catch (error) {
    json(req, res, headers, 400, {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
