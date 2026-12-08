import type { ServerResponse } from "node:http";
import { errorText } from "./errors.ts";
import { remoteIntegrationPort } from "./remoteIntegrations.ts";
import { getGoogleDriveFileTextPreview } from "./tools/google/googleDriveTools.ts";
import { getGmailThreadTextPreview } from "./tools/google/googleGmailTools.ts";

/** The client-mode answer of both previews (Task-1575, U3). */
export const GOOGLE_PREVIEW_UNAVAILABLE =
  "Google previews are not available in client mode.";

const SUFFIX = "/preview";

/** The two routes: their prefix, default `maxChars` and the local preview. */
const ROUTES = [
  {
    prefix: "/api/google/drive/file/",
    defaultMaxChars: 20_000,
    preview: getGoogleDriveFileTextPreview,
  },
  {
    prefix: "/api/google/gmail/thread/",
    defaultMaxChars: 30_000,
    preview: getGmailThreadTextPreview,
  },
] as const;

function routeOf(pathname: string) {
  return pathname.endsWith(SUFFIX)
    ? ROUTES.find((route) => pathname.startsWith(route.prefix))
    : undefined;
}

/** Whether `pathname` is the Drive file or the Gmail thread preview. */
export function isGooglePreviewPath(pathname: string): boolean {
  return routeOf(pathname) !== undefined;
}

/**
 * The Drive file and Gmail thread text previews the web's Google cards open.
 * They run with the local Google token, so in client mode (Task-1575) both
 * answer 409 with {@link GOOGLE_PREVIEW_UNAVAILABLE} before reading the id:
 * the gateway holds the Google connection there, and previews through it are
 * Task-1577. Otherwise 200 with the preview, or 500 with the error's text.
 */
export async function handleGooglePreviewRequest(
  res: ServerResponse,
  requestUrl: URL,
  jsonHeaders: Record<string, string>,
): Promise<void> {
  const answer = (status: number, body: unknown) => {
    res.writeHead(status, jsonHeaders);
    res.end(JSON.stringify(body));
  };
  const route = routeOf(requestUrl.pathname);
  if (!route) throw new Error("Not a Google preview route.");
  if (remoteIntegrationPort()) {
    answer(409, { error: GOOGLE_PREVIEW_UNAVAILABLE });
    return;
  }
  try {
    const id = decodeURIComponent(
      requestUrl.pathname.slice(route.prefix.length, -SUFFIX.length),
    );
    const maxChars = Number(
      requestUrl.searchParams.get("maxChars") ?? route.defaultMaxChars,
    );
    answer(200, await route.preview(id, maxChars));
  } catch (err) {
    answer(500, { error: errorText(err) });
  }
}
