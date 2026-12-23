import type { IncomingMessage, ServerResponse } from "node:http";
import type {
  CoderAnswer,
  CoderAnswers,
  CoderFailureCode,
} from "@assistant/shared/gatewayUi";
import { isRecord, parseJson } from "./accounts.ts";

/** A closed page adapter over projected, owner-bound edge operations. */
export interface GatewayWebCoder {
  call(
    userId: string,
    input: Record<string, unknown> & { op: keyof CoderAnswers },
    signal: AbortSignal,
  ): Promise<CoderAnswer>;
}

export type CoderPageReply =
  CoderAnswer | { ok: false; code: "coder_name_mismatch"; effects: "none" };

export const CODER_PATH = "/api/coder";
export const CODER_CONNECTION_PATH = "/api/integrations/coder";

export function isCoderPath(path: string, base: string): boolean {
  return path === base || path.startsWith(`${base}/`);
}

// A proposal can include 64 changes with two 4 KiB values each, JSON-escaped,
// plus labels and version metadata. Use the larger bound only on form routes.
export function coderBodyLimit(path: string): number {
  return path === `${CODER_PATH}/prepare` ||
    path === `${CODER_PATH}/apply` ||
    /^\/api\/coder\/(workspaces\/[^/]+\/config|versions\/[^/]+\/form)$/.test(
      path,
    )
    ? 2 * 1024 * 1024
    : 1024;
}

const STATUS: Record<CoderFailureCode, number> = {
  invalid_params: 400,
  coder_not_configured: 404,
  coder_not_connected: 409,
  coder_reconnect: 409,
  vault_locked: 503,
  vault_unavailable: 503,
  integration_rejected: 422,
  coder_forbidden: 403,
  coder_gone: 404,
  coder_conflict: 409,
  coder_refused: 422,
  coder_unavailable: 503,
  coder_unexpected: 502,
  coder_not_owner: 404,
  coder_busy: 409,
  coder_changed: 409,
  coder_name_taken: 409,
  coder_not_stopped: 409,
  coder_start_needs_stop: 409,
  coder_start_would_update: 409,
  coder_not_running: 409,
  coder_extend_limit: 422,
  coder_not_configurable: 409,
  coder_not_stoppable: 409,
  coder_not_deletable: 409,
  coder_stop_first: 409,
  coder_requires_active: 409,
  coder_no_change: 422,
  coder_previous_invalid: 422,
  coder_form_error: 422,
  coder_immutable: 422,
  coder_monotonic: 422,
  coder_unsupported_parameter: 422,
};

function route(
  method: string,
  path: string,
): { op: keyof CoderAnswers; ids?: Record<string, string> } | undefined {
  if (method === "GET") {
    if (path === `${CODER_PATH}/workspaces`) return { op: "list" };
    if (path === `${CODER_PATH}/templates`) return { op: "templates" };
    const workspaceId = /^\/api\/coder\/workspaces\/([^/]+)$/.exec(path)?.[1];
    if (workspaceId) return { op: "get", ids: { workspaceId } };
    const templateId = /^\/api\/coder\/templates\/([^/]+)\/versions$/.exec(
      path,
    )?.[1];
    if (templateId) return { op: "versions", ids: { templateId } };
    const versionId = /^\/api\/coder\/versions\/([^/]+)\/presets$/.exec(
      path,
    )?.[1];
    if (versionId) return { op: "presets", ids: { versionId } };
  }
  if (method === "POST") {
    if (path === `${CODER_PATH}/prepare`) return { op: "prepare" };
    if (path === `${CODER_PATH}/apply`) return { op: "apply" };
    const [, workspaceId, op] =
      /^\/api\/coder\/workspaces\/([^/]+)\/(config|start|extend)$/.exec(path) ??
      [];
    if (workspaceId && (op === "config" || op === "start" || op === "extend"))
      return { op, ids: { workspaceId } };
    const versionId = /^\/api\/coder\/versions\/([^/]+)\/form$/.exec(path)?.[1];
    if (versionId) return { op: "form", ids: { versionId } };
  }
  return undefined;
}

export async function coderWorkspaceReply(
  port: GatewayWebCoder,
  userId: string,
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  body: Buffer,
): Promise<{ status: number; body: CoderPageReply } | undefined> {
  const matched = route(req.method ?? "GET", path);
  if (!matched) return undefined;
  const { op, ids = {} } = matched;
  const writes = op === "apply" || op === "start" || op === "extend";
  const invalid = {
    status: 400,
    body: {
      ok: false,
      code: "invalid_params",
      ...(writes ? { effects: "none" as const } : {}),
    },
  } as const;
  const payload =
    req.method === "GET" || body.length === 0 ? {} : parseJson(body);
  if (
    !isRecord(payload) ||
    Object.hasOwn(payload, "op") ||
    Object.keys(ids).some((key) => Object.hasOwn(payload, key))
  )
    return invalid;

  const { expectedName, ...input } = payload;
  if (
    op === "apply" &&
    isRecord(input.proposal) &&
    input.proposal.operation === "delete"
  ) {
    if (
      typeof expectedName !== "string" ||
      expectedName !== input.proposal.workspaceName
    )
      return {
        status: 409,
        body: { ok: false, code: "coder_name_mismatch", effects: "none" },
      };
  } else if (Object.hasOwn(payload, "expectedName")) return invalid;

  // A read fence may take 15 s and a subsequent write 30 s. Closing the
  // response aborts the caller's wait and the edge's request, never retries it.
  const caller = new AbortController();
  const closed = () => caller.abort();
  res.once("close", closed);
  const idle = req.socket.timeout;
  req.socket.setTimeout(50_000);
  try {
    if (res.destroyed) closed();
    const answer = await port.call(
      userId,
      { ...input, ...ids, op },
      caller.signal,
    );
    return { status: answer.ok ? 200 : STATUS[answer.code], body: answer };
  } catch {
    return {
      status: 503,
      body: {
        ok: false,
        code: "coder_unavailable",
        ...(writes ? { effects: "possible" } : {}),
      },
    };
  } finally {
    res.off("close", closed);
    req.socket.setTimeout(idle ?? 0);
  }
}
