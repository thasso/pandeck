import type { ServerResponse } from "node:http";
import { errorText } from "./errors.ts";
import { remoteIntegrationPort } from "./remoteIntegrations.ts";
import {
  RemoteToolRefusal,
  remoteToolPort,
  remoteToolsConnected,
  remoteProductEnabled,
  remoteToolDispatchable,
} from "./remoteTools.ts";
import {
  DISABLED,
  NO_TOOLS,
  UNREACHABLE,
  failureText,
} from "./tools/gateway/remoteReadRules.ts";
import { userTimeZone } from "./userProfile.ts";
import { getGoogleDriveFileTextPreview } from "./tools/google/googleDriveTools.ts";
import { getGmailThreadTextPreview } from "./tools/google/googleGmailTools.ts";

const SUFFIX = "/preview";

/** The two routes: their prefix, default `maxChars` and the local preview. */
const ROUTES = [
  {
    prefix: "/api/google/drive/file/",
    defaultMaxChars: 20_000,
    tool: "google_drive_preview",
    idArg: "fileId",
    preview: getGoogleDriveFileTextPreview,
  },
  {
    prefix: "/api/google/gmail/thread/",
    defaultMaxChars: 30_000,
    tool: "google_gmail_thread_preview",
    idArg: "threadId",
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
 * Client mode uses server-only gateway reads, never the local Google token.
 * Server mode retains the local preview and its error handling.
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
  const clientMode = Boolean(remoteIntegrationPort());
  const port = clientMode ? remoteToolPort() : undefined;
  if (clientMode) {
    if (!port || !remoteToolsConnected()) {
      answer(503, { error: UNREACHABLE });
      return;
    }
    if (!remoteProductEnabled("google")) {
      answer(409, { error: DISABLED.google });
      return;
    }
    if (!remoteToolDispatchable(route.tool)) {
      answer(409, {
        error: "This credential gateway does not offer Google previews.",
      });
      return;
    }
  }
  try {
    const id = decodeURIComponent(
      requestUrl.pathname.slice(route.prefix.length, -SUFFIX.length),
    );
    const maxChars = Number(
      requestUrl.searchParams.get("maxChars") ?? route.defaultMaxChars,
    );
    if (!clientMode) {
      answer(200, await route.preview(id, maxChars));
      return;
    }
    const controller = new AbortController();
    const onClose = () => controller.abort();
    res.once("close", onClose);
    try {
      let result;
      try {
        result = await port!.call(
          route.tool,
          {
            [route.idArg]: id,
            maxChars: Number.isFinite(maxChars)
              ? maxChars
              : route.defaultMaxChars,
            timeZone: userTimeZone(),
          },
          controller.signal,
        );
      } catch (err) {
        answer(503, {
          error:
            err instanceof RemoteToolRefusal && err.code === "tools_unavailable"
              ? NO_TOOLS
              : UNREACHABLE,
        });
        return;
      }
      if (!result.ok) {
        answer(502, { error: failureText(route.tool, result) });
        return;
      }
      let payload: unknown;
      try {
        payload = JSON.parse(result.text);
      } catch {
        /* Invalid answers share the fixed shape error below. */
      }
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        answer(502, {
          error: "The gateway answered something this server can't show.",
        });
        return;
      }
      const { timeZone: _timeZone, ...preview } = payload as Record<
        string,
        unknown
      >;
      answer(200, preview);
    } finally {
      res.off("close", onClose);
    }
  } catch (err) {
    answer(500, { error: errorText(err) });
  }
}
