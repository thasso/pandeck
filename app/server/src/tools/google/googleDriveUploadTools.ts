import { randomBytes } from "node:crypto";
import type { ApprovalCard } from "@assistant/shared";
import {
  GOOGLE_DRIVE_SCOPE,
  GOOGLE_DRIVE_UPLOAD_DESCRIPTION,
  GOOGLE_DRIVE_UPLOAD_LABEL,
  GOOGLE_DRIVE_UPLOAD_TOOL,
  checkDriveUploadItems,
  checkDriveUploadParams,
  driveUploadProposalText,
  driveUploadResultOf,
  driveUploadSummary,
  driveUploadTitle,
  googleDriveUploadParamsSchema,
  summarizeDriveUpload,
  type DriveUploadItem,
  type DriveUploadRecord,
} from "../../googleDriveUpload.ts";
import {
  applyDriveUpload,
  driveDeadlineRefusal,
  driveDestinationOf,
  planDriveUpload,
} from "../../googleDriveWrite.ts";
import {
  ensureGoogleAccessToken,
  getGoogleToolConfig,
} from "../../googleSettings.ts";
import { raceAbort } from "../../httpRetry.ts";
import { defineAgentTool } from "../../mcp/tool.ts";
import {
  approvalCardReference,
  approvalsForSession,
  createApproval,
  registerApprovalExecutor,
} from "../../pendingApprovals.ts";
import {
  discardStagedAttachment,
  resolveSessionAttachment,
} from "../../sessionAttachments.ts";
import {
  UPLOAD_WRITE_BASE_MS,
  uploadApplyDeadlineMs,
} from "../../uploadApplyDeadline.ts";
import { userTimeZone } from "../../userProfile.ts";
import {
  freezeUploadSource,
  readStagedBytes,
  statUploadSource,
} from "../confluence/confluenceAttachments.ts";
import { applyOnGateway } from "../gateway/remoteApply.ts";
import { GATEWAY_ROUTE } from "../gateway/remoteWriteRules.ts";
import { localGoogleContext } from "./googleLocalContext.ts";

const NOT_GRANTED =
  "Google Drive upload permission is not granted. Reauthorize Google Workspace in Settings before preparing an upload approval.";
const NO_LONGER_GRANTED =
  "Google Drive upload permission is no longer granted. Reauthorize Google Workspace in Settings, then prepare a new upload approval.";

const PREPARE_TIMED_OUT =
  "Google Drive did not answer in time; nothing was prepared. Ask for the upload again.";

/**
 * A deadline that `caller` (a stop) also ends; `expired` tells the two apart.
 * A timer, not `AbortSignal.timeout`, so `clear` drops it once settled.
 */
function localDeadline(ms: number, caller?: AbortSignal) {
  const timer = new AbortController();
  const handle = setTimeout(() => timer.abort(), ms);
  return {
    signal: caller ? AbortSignal.any([caller, timer.signal]) : timer.signal,
    expired: () => timer.signal.aborted,
    clear: () => clearTimeout(handle),
  };
}

const grantsDrive = (): boolean =>
  getGoogleToolConfig().grantedScopes.includes(GOOGLE_DRIVE_SCOPE);

/** A fresh id, absent from the session before the copy is written. */
function driveStagingId(sessionId: string): string {
  for (;;) {
    const id = `gup-${randomBytes(8).toString("hex")}`;
    if (!resolveSessionAttachment(sessionId, id)) return id;
  }
}

/**
 * @payload GoogleDriveUploadApprovalBody
 * @purpose Approval proposal for one Google Drive upload: a new file (optionally converted) or a new version of a stored file.
 * @renderWhen The tool always returns an approval card; agents use it only after the user explicitly asks to upload to Drive.
 * @bounds One file of at most 100 MiB, frozen and hashed before the card; Drive is written only after approval.
 * @client Render as an approval card with the source, destination, conversion and, once executed, the Drive link.
 */
export const googleDriveUploadTool = defineAgentTool<{ items?: unknown[] }>({
  name: GOOGLE_DRIVE_UPLOAD_TOOL,
  label: GOOGLE_DRIVE_UPLOAD_LABEL,
  description: GOOGLE_DRIVE_UPLOAD_DESCRIPTION,
  parameters: googleDriveUploadParamsSchema,
  async execute(params, ctx) {
    const request = checkDriveUploadParams(params);
    if (!grantsDrive()) throw new Error(NOT_GRANTED);
    const { sessionId } = ctx.session;
    const source = {
      ...(request.sourceAttachmentId !== undefined
        ? { sourceAttachmentId: request.sourceAttachmentId }
        : {}),
      ...(request.sourcePath !== undefined
        ? { sourcePath: request.sourcePath }
        : {}),
    };
    // The shared checks and texts of Jira and Confluence uploads: one
    // present file, 1 byte to 100 MiB, before anything is copied.
    statUploadSource(sessionId, source);

    const owned: string[] = [];
    const discardOwned = () => {
      for (const id of owned) {
        try {
          discardStagedAttachment(sessionId, id);
        } catch {
          // Try every copy and preserve the original error.
        }
      }
    };
    let item: DriveUploadItem;
    try {
      const stageId = source.sourcePath ? driveStagingId(sessionId) : undefined;
      if (stageId) owned.push(stageId);
      const frozen = await freezeUploadSource(
        sessionId,
        source,
        stageId !== undefined ? { stageId } : {},
      );
      // The token and Drive's reads get a write's base deadline (45 s); the
      // edge's own prepare bound is 30 s.
      const deadline = localDeadline(UPLOAD_WRITE_BASE_MS, ctx.signal);
      try {
        const { signal } = deadline;
        const accessToken = await raceAbort(
          ensureGoogleAccessToken(getGoogleToolConfig(), signal),
          signal,
        );
        item = await planDriveUpload(
          localGoogleContext(accessToken, userTimeZone(), signal),
          driveDestinationOf(request),
          frozen,
        );
      } catch (err) {
        ctx.signal?.throwIfAborted();
        if (deadline.expired()) throw new Error(PREPARE_TIMED_OUT);
        throw err;
      } finally {
        deadline.clear();
      }
      const items = [item];
      if (!checkDriveUploadItems(items))
        throw new Error(
          "This upload cannot be shown on an approval card; nothing was prepared.",
        );
      ctx.signal?.throwIfAborted();
    } catch (err) {
      discardOwned();
      throw err;
    }

    let card: ApprovalCard;
    try {
      card = createApproval({
        sessionId,
        kind: "googleDriveUpload",
        title: driveUploadTitle(item),
        summary: driveUploadSummary(item),
        sourceToolCallId: ctx.toolCallId,
        body: { kind: "googleDriveUpload", items: [item] },
      });
    } catch (err) {
      // A subscriber can throw after insertion. Only discard if no durable
      // card references this proposal's copy.
      if (owned.length > 0) {
        let committed: boolean | undefined;
        try {
          committed = approvalsForSession(sessionId).some(
            ({ body }) =>
              body.kind === "googleDriveUpload" &&
              body.items.some(({ attachment }) =>
                owned.includes(attachment.stagedAttachmentId),
              ),
          );
        } catch {
          // If the store cannot confirm absence, keep the copy.
        }
        if (committed === false) discardOwned();
      }
      throw err;
    }
    return {
      content: [
        {
          type: "text",
          text: driveUploadProposalText(item, approvalCardReference(card)),
        },
      ],
      terminate: true,
    };
  },
});

// A gateway-prepared card (`context.via`) applies only through the gateway
// (Task-1713 M2), never with the local Google credential.
registerApprovalExecutor("googleDriveUpload", {
  routes: [GATEWAY_ROUTE],
  async execute(card: ApprovalCard, context, assertAuthorized) {
    if (context.via === GATEWAY_ROUTE)
      return applyOnGateway(card, "googleDriveUpload", context);
    if (card.body.kind !== "googleDriveUpload")
      throw new Error("Mismatched approval body for googleDriveUpload.");
    const items = card.body.items;
    if (!checkDriveUploadItems(items))
      throw new Error(
        "This Google Drive upload approval is malformed; nothing was written. Ask for the upload again.",
      );
    const [item] = items;
    if (!grantsDrive()) throw new Error(NO_LONGER_GRANTED);
    // The edge's bound for these bytes (F-M1-2), over the token, the
    // re-reads, the initiation and the PUT alike.
    const deadline = localDeadline(uploadApplyDeadlineMs(item.attachment.size));
    let written = false;
    let record: DriveUploadRecord;
    try {
      const { signal } = deadline;
      const accessToken = await raceAbort(
        ensureGoogleAccessToken(getGoogleToolConfig(), signal),
        signal,
      );
      record = await applyDriveUpload(
        localGoogleContext(accessToken, userTimeZone(), signal),
        item,
        {
          stagedBytes: () => readStagedBytes(card.sessionId, item.attachment),
          // A standing grant revoked while the reads ran stops it unsent.
          fence: () => assertAuthorized?.(),
          beforeWrite: () => {
            written = true;
          },
        },
      );
    } catch (err) {
      if (deadline.expired()) throw driveDeadlineRefusal(written);
      throw err;
    } finally {
      deadline.clear();
    }
    const result = driveUploadResultOf(record);
    card.body.items[0]!.result = result;
    return {
      resultSummary: summarizeDriveUpload(item, result),
      ...(result.webViewLink ? { resultUrl: result.webViewLink } : {}),
    };
  },
});

export const assistantGoogleDriveUploadTools = [googleDriveUploadTool];
