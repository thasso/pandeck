/**
 * HTTP surface for worktrees, dispatched from `index.ts` under
 * `/api/worktrees/:id/<verb>`. Heavy read payloads (file contents, diffs,
 * trees, logs) go over HTTP GET like the workspace surfaces; light
 * state and broadcasts stay on the WebSocket. User-initiated commit,
 * auto-commit, clean, push, synchronization, create-PR and merge-PR writes are
 * HTTP POSTs (the caller needs the direct result). Auth/CORS are applied
 * centrally in `index.ts` before this handler runs.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { KNOWLEDGE_WORKTREE_ID } from "@assistant/shared";
import type {
  WorktreeAutoCommitRequest,
  WorktreeCleanupPreflightRequest,
  WorktreeCleanupPreflightResponse,
  WorktreeCleanupResponse,
  WorktreeChangeStatus,
  WorktreeCommitRequest,
  WorktreeCreatePrRequest,
  WorktreeDiffScope,
  WorktreeHostingListResponse,
  WorktreeMergePrRequest,
  WorktreePushRequest,
  WorktreeRetireRequest,
} from "@assistant/shared";
import { errorText } from "../errors.ts";
import { readJsonBody as readBoundedJson } from "../httpJson.ts";
import { deadlineSignal, raceAbort } from "../httpRetry.ts";
import type { WorktreeRow } from "../db/worktreeStore.ts";
import { listWorktreeRows } from "./worktrees.ts";
import {
  preflightWorktreeCleanup,
  worktreeCleanupQueue,
} from "./worktreeCleanup.ts";
import {
  CleanupReportBusyError,
  inspectWorktreeCleanup,
} from "./worktreeCleanupReport.ts";
import {
  CleanupAssessmentError,
  assessCleanup,
  beginCleanupAssessmentEvidence,
  parseCleanupAssessmentRequest,
} from "./worktreeCleanupAssessment.ts";
import { resolveReadableWorktreeRow } from "./knowledgeCheckout.ts";
import { resolveWorktreeRow } from "./worktreeResolve.ts";
import { computeWorktreeStatus } from "./worktreeStatus.ts";
import {
  getWorktreeChanges,
  getWorktreeFileContent,
  getWorktreeFileDiff,
  getWorktreeFileRaw,
  getWorktreeFileLog,
  getWorktreeLog,
  getWorktreeTree,
  isSafeRef,
} from "./worktreeDiff.ts";
import type { SubmoduleFileHints } from "./worktreeSubmodules.ts";
import { cleanWorktree, commitWorktree } from "./worktreeWrite.ts";
import { autoCommitWorktree, pushWorktree } from "./worktreeWorkflowWrite.ts";
import {
  createWorktreePullRequest,
  worktreeHostingStatus,
  worktreeHostingStatuses,
} from "./worktreeHosting.ts";
import { syncWorktree } from "./worktreeSync.ts";
import { mergeWorktreePullRequest } from "../pullRequestMerge.ts";
import { retireWorktree } from "../worktreeRemoval.ts";

type Headers = Record<string, string>;

const POST_VERBS = new Set([
  "commit",
  "auto-commit",
  "cleanup-assessment",
  "clean",
  "push",
  "pull-rebase",
  "rebase-main",
  "fast-forward-main",
  "create-pr",
  "merge-pr",
  "retire",
]);
/**
 * What the Knowledge Base checkout answers: reading its files and committing
 * its uncommitted edits. Delivery and history rewriting never apply to it.
 * Only these verbs resolve the KB row.
 */
export const KNOWLEDGE_VERBS: ReadonlySet<string> = new Set([
  "status",
  "changes",
  "file-diff",
  "file",
  "file-raw",
  "log",
  "file-log",
  "tree",
  "commit",
]);
const MAX_BODY_BYTES = 256 * 1024;

function readJsonBody<T>(req: IncomingMessage): Promise<T> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("Invalid request body: too large."));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve((text ? JSON.parse(text) : {}) as T);
      } catch {
        reject(new Error("Invalid request body."));
      }
    });
    req.on("error", reject);
  });
}

export async function handleWorktreeApi(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  corsJsonHeaders: (req: IncomingMessage) => Headers,
): Promise<void> {
  const headers = corsJsonHeaders(req);
  const respond = (status: number, payload: unknown) => {
    res.writeHead(status, headers);
    res.end(JSON.stringify(payload));
  };

  // Collection-level read: hosting for EVERY active worktree in one request,
  // for the Worktrees inbox. It carries no id, so it is dispatched before the
  // `/:id/<verb>` pattern below (which would otherwise never match it anyway).
  if (url.pathname === "/api/worktrees/hosting") {
    if (req.method !== "GET") {
      respond(405, { error: "Method not allowed" });
      return;
    }
    try {
      const statuses = await worktreeHostingStatuses(await listWorktreeRows());
      respond(200, {
        statuses,
        fetchedAt: Date.now(),
      } satisfies WorktreeHostingListResponse);
    } catch (err) {
      respond(500, { error: errorText(err) });
    }
    return;
  }

  // The cleanup queue (`worktreeCleanup.ts`): collection-level, so dispatched
  // before the `/:id/<verb>` pattern below, which would read "cleanup" as an id.
  if (
    url.pathname === "/api/worktrees/cleanup" ||
    url.pathname === "/api/worktrees/cleanup/preflight"
  ) {
    await handleCleanup(req, url.pathname, respond);
    return;
  }

  // The id may be a spawned worktree uuid or a synthetic `main:<projectId>`
  // (percent-encoded by the client); decode then resolve through the seam.
  const match = url.pathname.match(
    /^\/api\/worktrees\/([^/]{1,128})\/([a-z-]+)$/,
  );
  if (!match) {
    respond(404, { error: "Not found" });
    return;
  }
  const [, encodedId, verb] = match;

  const expectedMethod = POST_VERBS.has(verb!) ? "POST" : "GET";
  if (req.method !== expectedMethod) {
    respond(405, { error: "Method not allowed" });
    return;
  }

  let worktreeId: string;
  try {
    worktreeId = decodeURIComponent(encodedId!); // malformed %-encoding → 400, not a crash
  } catch {
    respond(400, { error: "Invalid worktree id" });
    return;
  }

  if (verb === "cleanup-report" || verb === "cleanup-assessment") {
    // Registry-only evidence. Never resolve a checkout from caller-supplied
    // paths or refs; neither the report nor an assessment can authorize removal.
    headers["Cache-Control"] = "no-store";
    if (!isWorktreeId(worktreeId)) {
      respond(400, { error: "Invalid worktree id" });
      return;
    }
    const closed = new AbortController();
    const onClose = () => closed.abort();
    res.once?.("close", onClose);
    try {
      if (verb === "cleanup-assessment") {
        const bodyDeadline = deadlineSignal(5_000, closed.signal);
        let request;
        try {
          if (
            url.search ||
            !/^application\/json(?:\s*;|$)/i.test(
              req.headers["content-type"] ?? "",
            )
          )
            throw new Error("Expected a JSON body without query parameters");
          request = parseCleanupAssessmentRequest(
            await raceAbort(readBoundedJson(req, 4096), bodyDeadline),
          );
        } catch {
          if (!closed.signal.aborted && !res.destroyed)
            respond(400, {
              error:
                "Send only a report evidence id and a question of 1 to 800 characters.",
            });
          return;
        }
        const answer = await assessCleanup(
          worktreeId,
          request,
          deadlineSignal(38_000, closed.signal),
        );
        if (!closed.signal.aborted) respond(200, answer);
        return;
      }
      const capture = beginCleanupAssessmentEvidence(worktreeId);
      const report = await inspectWorktreeCleanup(
        worktreeId,
        closed.signal,
        undefined,
        capture,
      );
      if (!closed.signal.aborted) respond(200, report);
    } catch (error) {
      if (closed.signal.aborted) return;
      if (error instanceof CleanupAssessmentError)
        respond(error.status, { error: error.message });
      else if (verb === "cleanup-assessment")
        respond(500, {
          error:
            "Could not assess this checkout. The report is still available.",
        });
      else if (error instanceof CleanupReportBusyError)
        respond(429, {
          error: "Other cleanup reports are checking. Try again shortly.",
        });
      else respond(500, { error: "Could not inspect this worktree." });
    } finally {
      res.off?.("close", onClose);
    }
    return;
  }

  if (worktreeId === KNOWLEDGE_WORKTREE_ID && !KNOWLEDGE_VERBS.has(verb!)) {
    respond(404, { error: "Not available for the Knowledge Base." });
    return;
  }

  try {
    // Every other verb resolves through the seam that never yields the KB row.
    const row = KNOWLEDGE_VERBS.has(verb!)
      ? await resolveReadableWorktreeRow(worktreeId)
      : await resolveWorktreeRow(worktreeId);
    if (!row) {
      respond(404, { error: "Unknown worktree" });
      return;
    }
    if (verb === "commit") {
      const body = await readJsonBody<WorktreeCommitRequest>(req);
      respond(
        200,
        await commitWorktree(row, {
          message: typeof body.message === "string" ? body.message : "",
          ...(Array.isArray(body.paths) ? { paths: body.paths } : {}),
        }),
      );
      return;
    }
    if (verb === "auto-commit") {
      const body = await readJsonBody<WorktreeAutoCommitRequest>(req);
      respond(
        200,
        await autoCommitWorktree(row, { force: body.force === true }),
      );
      return;
    }
    if (verb === "clean") {
      await readJsonBody<Record<string, never>>(req);
      respond(200, await cleanWorktree(row));
      return;
    }
    if (verb === "push") {
      const body = await readJsonBody<WorktreePushRequest>(req);
      respond(200, await pushWorktree(row, { force: body.force === true }));
      return;
    }
    if (
      verb === "pull-rebase" ||
      verb === "rebase-main" ||
      verb === "fast-forward-main"
    ) {
      await readJsonBody<Record<string, never>>(req);
      respond(200, await syncWorktree(row, verb));
      return;
    }
    if (verb === "create-pr") {
      const body = await readJsonBody<WorktreeCreatePrRequest>(req);
      respond(
        200,
        await createWorktreePullRequest(row, {
          title: typeof body.title === "string" ? body.title : "",
          ...(typeof body.body === "string" ? { body: body.body } : {}),
        }),
      );
      return;
    }
    if (verb === "retire") {
      const body = await readJsonBody<WorktreeRetireRequest>(req);
      if (
        (body.deleteBranch !== undefined &&
          typeof body.deleteBranch !== "boolean") ||
        (body.force !== undefined && typeof body.force !== "boolean")
      ) {
        respond(400, {
          error: "Invalid retire options: expected boolean values.",
        });
        return;
      }
      respond(
        200,
        await retireWorktree(row.id, {
          deleteBranch: body.deleteBranch !== false,
          force: body.force === true,
        }),
      );
      return;
    }
    if (verb === "merge-pr") {
      const body = await readJsonBody<WorktreeMergePrRequest>(req);
      // The method is never defaulted: merging with a strategy the user did not
      // choose is not a detail the server gets to decide.
      if (
        body.method !== "squash" &&
        body.method !== "merge" &&
        body.method !== "rebase"
      ) {
        respond(400, {
          error: "Invalid merge method: choose squash, merge or rebase.",
        });
        return;
      }
      respond(
        200,
        await mergeWorktreePullRequest(row, {
          method: body.method,
          ...(body.deleteBranch === false ? { deleteBranch: false } : {}),
        }),
      );
      return;
    }
    // `file-raw` streams bytes with its own content type (images, HTML
    // previews, downloads); everything else responds as JSON.
    if (verb === "file-raw") {
      const raw = await getWorktreeFileRaw(
        row,
        url.searchParams.get("path") ?? "",
        url.searchParams.get("ref")?.trim() || undefined,
      );
      res.writeHead(200, {
        "content-type": raw.contentType,
        "content-length": String(raw.content.byteLength),
        "cache-control": "no-store",
        "access-control-allow-origin":
          headers["access-control-allow-origin"] ?? "",
      });
      res.end(raw.content);
      return;
    }
    const payload = await dispatch(row, verb!, url.searchParams);
    if (payload === undefined) {
      respond(404, { error: "Not found" });
      return;
    }
    respond(200, payload);
  } catch (err) {
    const message = errorText(err);
    respond(
      /not found/i.test(message)
        ? 404
        : /conflict|could not fast-forward/i.test(message)
          ? 409
          : /invalid|not changed|too large|too long|too many|cannot be empty|not configured|hosting provider|has no branch|has no configured upstream|uncommitted changes|main checkout|cannot be removed|worktree is on|detached head/i.test(
                message,
              )
            ? 400
            : // Scoped to `merge-pr`: "already merged" is a state conflict for
              // THAT verb only, and the shared catch would otherwise re-code an
              // unrelated verb's message that happens to say the same words.
              verb === "merge-pr" &&
                /no pull request found|already merged|already closed/i.test(
                  message,
                )
              ? 409
              : 500,
      { error: message },
    );
  }
}

function scopeFromParams(params: URLSearchParams): WorktreeDiffScope {
  const from = params.get("from")?.trim();
  const to = params.get("to")?.trim();
  if (!from) return { kind: "workingTree" };
  if (!isSafeRef(from) || (to && !isSafeRef(to)))
    throw new Error("Invalid revision range.");
  return { kind: "range", from, ...(to ? { to } : {}) };
}

const CHANGE_STATUSES = new Set<WorktreeChangeStatus>([
  "added",
  "modified",
  "deleted",
  "renamed",
  "copied",
  "untracked",
  "changed",
]);

/**
 * The change list row's own `oldPath`/`status`, sent back with a file-diff
 * request: hints only, which the server uses where git confirms them.
 */
function fileDiffHints(params: URLSearchParams): SubmoduleFileHints {
  const oldPath = params.get("oldPath") ?? undefined;
  const status = params.get("status") as WorktreeChangeStatus | null;
  return {
    ...(oldPath ? { oldPath } : {}),
    ...(status && CHANGE_STATUSES.has(status) ? { status } : {}),
  };
}

async function dispatch(
  row: WorktreeRow,
  verb: string,
  params: URLSearchParams,
): Promise<unknown> {
  switch (verb) {
    case "status":
      return computeWorktreeStatus(row);
    case "hosting":
      return worktreeHostingStatus(row);
    case "changes":
      return getWorktreeChanges(row, scopeFromParams(params), {
        expandSubmodules: true,
      });
    case "file-diff":
      return getWorktreeFileDiff(
        row,
        params.get("path") ?? "",
        scopeFromParams(params),
        fileDiffHints(params),
      );
    case "file":
      return getWorktreeFileContent(
        row,
        params.get("path") ?? "",
        params.get("ref")?.trim() || undefined,
      );
    case "log":
      return getWorktreeLog(row, Number(params.get("limit")) || 50);
    case "file-log":
      return getWorktreeFileLog(
        row,
        params.get("path") ?? "",
        Number(params.get("limit")) || 50,
      );
    case "tree":
      return getWorktreeTree(
        row,
        params.get("path")?.trim() ?? "",
        params.get("includeIgnored") === "true",
      );
    default:
      return undefined;
  }
}

/** Preflight ids one request may name: the whole queue of a large project. */
const CLEANUP_PREFLIGHT_MAX = 500;

function isWorktreeId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 128;
}

async function handleCleanup(
  req: IncomingMessage,
  pathname: string,
  respond: (status: number, payload: unknown) => void,
): Promise<void> {
  const verb = pathname.slice("/api/worktrees/cleanup".length);
  const method = verb === "" ? "GET" : "POST";
  if (verb !== "" && verb !== "/preflight") {
    respond(404, { error: "Not found" });
    return;
  }
  if (req.method !== method) {
    respond(405, { error: "Method not allowed" });
    return;
  }
  try {
    if (verb === "") {
      respond(200, {
        items: await worktreeCleanupQueue(),
        fetchedAt: Date.now(),
      } satisfies WorktreeCleanupResponse);
      return;
    }
    const body = await readJsonBody<WorktreeCleanupPreflightRequest>(req);
    const ids: unknown = body?.worktreeIds;
    if (
      !Array.isArray(ids) ||
      ids.length > CLEANUP_PREFLIGHT_MAX ||
      !ids.every(isWorktreeId)
    ) {
      respond(400, {
        error: `Invalid preflight: expected worktreeIds, at most ${CLEANUP_PREFLIGHT_MAX}.`,
      });
      return;
    }
    respond(
      200,
      (await preflightWorktreeCleanup(
        ids,
      )) satisfies WorktreeCleanupPreflightResponse,
    );
  } catch (err) {
    respond(errorText(err).startsWith("Invalid request body") ? 400 : 500, {
      error: errorText(err),
    });
  }
}
