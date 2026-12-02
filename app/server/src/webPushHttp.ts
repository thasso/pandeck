import type { IncomingMessage, ServerResponse } from "node:http";
import type { WebPushSubscriptionInput } from "@assistant/shared";
import {
  readJsonBody,
  sendJson as json,
  type HeaderFactory,
} from "./httpJson.ts";
import { getWebPushConfig } from "./webPush.ts";
import {
  removeWebPushSubscription,
  upsertWebPushSubscription,
} from "./webPushStore.ts";

const MAX_BODY_BYTES = 16_384;

/**
 * The origin a subscription's notifications navigate within: the INSTALLATION
 * that subscribed, not the server that stored it. Those differ whenever the
 * page and the API are on different origins (the Vite dev server beside the
 * API), and a click target on the API's origin is one the push worker must
 * refuse. The browser sets `Origin` on the subscribe request, so it names the
 * installation; it is used only when the CORS guard admitted it. Without one
 * (same-origin requests may omit it) the request's public base URL stands in.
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
      if (!requestOrigin)
        throw new Error("Could not determine this app installation's origin.");
      upsertWebPushSubscription(
        body as WebPushSubscriptionInput,
        requestOrigin,
      );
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
