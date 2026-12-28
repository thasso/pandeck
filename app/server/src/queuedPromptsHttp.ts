/**
 * HTTP surface of the user's prompt queue for clients that must know a message
 * was taken (`promptQueue.ts`): POST `/api/sessions/<id>/queued-prompts` with
 * `{ text, clientRequestId }` answers `{ queuedId }` only once the row is
 * persisted. The browser's comment outbox sends through it and retries with the
 * same `clientRequestId` until it gets an answer; the key makes those retries
 * queue the message once. Auth and CORS are applied centrally in `index.ts`
 * before this handler runs.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type {
  QueuedPromptCreateRequest,
  QueuedPromptCreateResponse,
} from "@assistant/shared";
import { sessionStore } from "./db/sessionStore.ts";
import { errorText } from "./errors.ts";
import { sessionDriveRefusal } from "./harnesses/sessionDrive.ts";
import {
  readJsonBody,
  sendJson as json,
  type HeaderFactory,
} from "./httpJson.ts";
import { isPermanentAssistantSession } from "./permanentAssistant.ts";
import { queuedPromptForRequest, queuePromptOnce } from "./promptQueue.ts";
import { cleanSessionId } from "./tools/sessions/sessionInspection.ts";

const PATH = /^\/api\/sessions\/([^/]+)\/queued-prompts$/;
/** A long review bundle fits; anything larger is not a prompt. */
const MAX_TEXT_CHARS = 200_000;
const MAX_BODY_BYTES = 1024 * 1024;
const CLIENT_REQUEST_ID = /^[A-Za-z0-9._:-]{8,128}$/;

/** Whether `pathname` is this handler's. */
export function isQueuedPromptsPath(pathname: string): boolean {
  return PATH.test(pathname);
}

export async function handleQueuedPromptsApi(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  headers: HeaderFactory,
): Promise<void> {
  const match = PATH.exec(url.pathname);
  if (!match) {
    json(req, res, headers, 404, { error: "Not found" });
    return;
  }
  if (req.method !== "POST") {
    json(req, res, headers, 405, { error: "Method not allowed" });
    return;
  }
  let sessionId: string;
  let request: QueuedPromptCreateRequest;
  try {
    sessionId = cleanSessionId(decodeURIComponent(match[1] ?? ""));
    request = parseRequest(await readJsonBody(req, MAX_BODY_BYTES));
  } catch (err) {
    json(req, res, headers, 400, { error: errorText(err) });
    return;
  }

  // A retry of a request already taken answers what it queued, whatever has
  // happened to the session since: the message was delivered or is waiting.
  const kept = queuedPromptForRequest(request.clientRequestId);
  if (kept) {
    answer(req, res, headers, sessionId, kept);
    return;
  }

  const meta = sessionStore.get(sessionId);
  if (
    !meta ||
    meta.scope !== "user" ||
    meta.archivedAt !== undefined ||
    isPermanentAssistantSession(sessionId)
  ) {
    json(req, res, headers, 404, {
      error: "That session cannot take queued messages.",
    });
    return;
  }
  const refusal = sessionDriveRefusal(sessionId);
  if (refusal) {
    json(req, res, headers, 409, { error: refusal });
    return;
  }
  try {
    answer(
      req,
      res,
      headers,
      sessionId,
      queuePromptOnce(sessionId, request.text, request.clientRequestId),
    );
  } catch (err) {
    json(req, res, headers, 500, { error: errorText(err) });
  }
}

function answer(
  req: IncomingMessage,
  res: ServerResponse,
  headers: HeaderFactory,
  sessionId: string,
  record: { sessionId: string; queuedId: string },
): void {
  if (record.sessionId !== sessionId) {
    json(req, res, headers, 409, {
      error: "That request id was already used for another session.",
    });
    return;
  }
  const response: QueuedPromptCreateResponse = { queuedId: record.queuedId };
  json(req, res, headers, 200, response);
}

function parseRequest(body: unknown): QueuedPromptCreateRequest {
  const value = (body ?? {}) as Partial<Record<string, unknown>>;
  const text = typeof value.text === "string" ? value.text.trim() : "";
  if (!text) throw new Error("text is required.");
  if (text.length > MAX_TEXT_CHARS)
    throw new Error(`text is longer than ${MAX_TEXT_CHARS} characters.`);
  const clientRequestId = value.clientRequestId;
  if (
    typeof clientRequestId !== "string" ||
    !CLIENT_REQUEST_ID.test(clientRequestId)
  )
    throw new Error("clientRequestId must be 8-128 letters, digits or ._:-");
  return { text, clientRequestId };
}
