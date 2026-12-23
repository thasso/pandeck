/**
 * The edge's Google Drive upload (Task-1713): `google_drive_upload` run as
 * the calling user with the vault's Google access view. A client connection
 * runs it in two phases (`tools.prepare`, then `tools.apply` after the user
 * approved Pandeck's local `googleDriveUpload` card), the approved bytes
 * arriving through `uploads.open/put` before the apply. `/mcp` refuses every
 * call until its file transfer exists (Task-1470), and its switch is off by
 * default.
 *
 * Prepare, in order: the host's schema check → the arguments
 * (`checkDriveUploadParams`) → the declared source, all before the
 * credential: a `sourcePath` or an undeclared attachment is refused, and the
 * call declares exactly the one source it names, at most 100 MiB → the view
 * → its subject as the proposal's `site` (the client's apply bound,
 * `GOOGLE_SUBJECT_RE`) → the exact `auth/drive` scope (the area gate counts
 * `drive.readonly` as Drive) → the shared plan under the edge's read policy
 * (`planDriveUpload`: the folder, My Drive's root or the target, and the
 * import table when converting) → the closed check → the answer, never
 * carrying the token. Prepare sends no write.
 *
 * Apply, in order: the view → `site` is still its subject → the scope → the
 * closed item check → the attached upload → the shared apply
 * (`applyDriveUpload`): recheck, the sealed bytes, then the fence, one
 * synchronous step with no await before the initiation `fetch`: a caller's
 * cancel answers `STOPPED`, the deadline an abort, past
 * `deadlineAt - STOP_CUTOFF_MS` `STOP_TEXT`, all with nothing sent. The
 * ledger marks the item `possible` only right before the `PUT`; from there
 * every failure says the file may already be in Drive.
 *
 * A caller sees only fixed texts: each refusal code's `edgeText`, the read
 * core's fixed texts, never Google's body, status line, a header, a file or
 * folder name, the token or the upload's session URI.
 */
import { GOOGLE_SUBJECT_RE } from "../gmailArchive.ts";
import {
  DRIVE_UPLOAD_EDGE_TEXT,
  GOOGLE_DRIVE_SCOPE,
  GOOGLE_DRIVE_UPLOAD_TOOL,
  checkDriveUploadItems,
  checkDriveUploadParams,
  googleDriveUploadParamsSchema,
  isDriveUploadItem,
  type DriveUploadItem,
  type DriveUploadRecord,
  type DriveUploadRequest,
} from "../googleDriveUpload.ts";
import {
  DriveUploadRefusal,
  applyDriveUpload,
  driveDestinationOf,
  planDriveUpload,
} from "../googleDriveWrite.ts";
import {
  GoogleAnswerError,
  GoogleHttpError,
  GoogleReadRefusal,
  GoogleTooLargeError,
} from "../googleApi.ts";
import { PROPOSAL_MAX_BYTES, jsonBytes } from "../mutationCheckRules.ts";
import { checkDeclaredSources, declaredSource } from "./declaredUploads.ts";
import {
  ToolError,
  abortError,
  type GoogleToolDescriptor,
  type PrepareContext,
} from "./descriptor.ts";
import type { GoogleAccessView } from "./google.ts";
import { edgeGoogleContext, googleFailureText } from "./googleRead.ts";
import {
  ITEMS_INVALID,
  PROPOSAL_INVALID,
  PROPOSAL_TOO_LARGE,
  PROPOSAL_WITHHELD,
  RESULT_WITHHELD,
  STOPPED,
  type ApplyAnswer,
  type PreparedProposal,
} from "./twoPhase.ts";
import {
  UPLOAD_MISMATCH,
  UPLOAD_SOURCE_MISSING,
  UploadMismatchError,
  type UploadEntry,
} from "./uploads.ts";
import { carriesSecret } from "./upstreamText.ts";
import { STOP_CUTOFF_MS, STOP_TEXT, WRITE_DEADLINE_MS } from "./writeCall.ts";

const SUBJECT_UNBOUND =
  "The gateway's Google account id cannot be bound to a proposal; nothing was written.";
const SCOPE_TEXT =
  "Google did not grant Google Drive upload permission; connect Google again on the gateway's page and allow full Drive access.";
const ACCOUNT_CHANGED =
  "The gateway's Google account changed since this proposal was prepared; nothing was written. Ask for a new proposal.";
/** Any other failure before the upload's `PUT` left. */
const NO_ANSWER = "Google Drive did not answer; nothing was written.";
/** `/mcp` has no way to receive the file yet (Task-1470). */
const MCP_UNAVAILABLE =
  "Uploading to Google Drive isn't available on this connection; nothing was written.";

/** `/mcp`'s description; a client's agent sees the local tool's. */
const DESCRIPTION =
  "Uploads one file to Google Drive: a new file, optionally converted into a Google Doc, Sheet or Slides file, or a new version of an existing stored file. Not available on this connection yet: it refuses every call with nothing written. Upload to Drive from a Pandeck session connected to this gateway instead, where the user approves each upload.";

const grantsUpload = (view: GoogleAccessView): boolean =>
  view.scope.split(/\s+/).includes(GOOGLE_DRIVE_SCOPE);

/** The call's one upload, or the leaf's own input text; before the view. */
function requestOf(params: Record<string, unknown>): DriveUploadRequest {
  try {
    return checkDriveUploadParams(params);
  } catch (err) {
    // The leaf's texts are fixed and name only its own keys.
    throw new ToolError(
      err instanceof Error ? err.message : PROPOSAL_INVALID,
      "invalid_params",
    );
  }
}

/**
 * The one declared source the call names (`jiraMutateIssue.ts`'s order):
 * never a path, exactly the declaration, before the credential.
 */
function sourceOf(
  request: DriveUploadRequest,
  uploads: ReadonlyMap<string, UploadEntry> | undefined,
): UploadEntry {
  if (!uploads) throw new ToolError(UPLOAD_SOURCE_MISSING);
  checkDeclaredSources([request], uploads, isDriveUploadItem);
  const entry = declaredSource(uploads, request);
  if (!entry) throw new ToolError(UPLOAD_SOURCE_MISSING);
  return entry;
}

/**
 * Rethrows a core failure for the host: an abort or a `ToolError` as it is,
 * a Drive refusal as its code's fixed text, a read failure as the read
 * core's, a staged copy that does not match as the store's; anything else as
 * {@link NO_ANSWER} before the `PUT`, the unconfirmed text after it.
 */
function driveFailure(
  err: unknown,
  signal: AbortSignal,
  written: boolean,
): never {
  if (signal.aborted) throw err;
  if (err instanceof ToolError) throw err;
  if (err instanceof DriveUploadRefusal) throw new ToolError(err.edgeText);
  if (written) throw new ToolError(DRIVE_UPLOAD_EDGE_TEXT.unconfirmed);
  if (err instanceof UploadMismatchError) throw new ToolError(UPLOAD_MISMATCH);
  if (
    err instanceof GoogleReadRefusal ||
    err instanceof GoogleHttpError ||
    err instanceof GoogleAnswerError ||
    err instanceof GoogleTooLargeError
  )
    throw new ToolError(googleFailureText(err));
  throw new ToolError(NO_ANSWER);
}

/** The view, bound and granted; prepare's and apply's shared gate. */
function checkedView(view: GoogleAccessView, suffix = ""): GoogleAccessView {
  if (!GOOGLE_SUBJECT_RE.test(view.subject))
    throw new ToolError(SUBJECT_UNBOUND);
  if (!grantsUpload(view)) throw new ToolError(`${SCOPE_TEXT}${suffix}`);
  return view;
}

/**
 * The pre-send fence, synchronous: the caller's cancel, then the deadline,
 * then the stop cutoff. Nothing is sent when it throws.
 */
function fence(
  cancel: AbortSignal,
  signal: AbortSignal,
  deadlineAt: number,
): void {
  if (cancel.aborted) throw new ToolError(STOPPED);
  if (signal.aborted) throw abortError();
  if (Date.now() > deadlineAt - STOP_CUTOFF_MS) throw new ToolError(STOP_TEXT);
}

async function prepare(
  params: Record<string, unknown>,
  ctx: PrepareContext<GoogleAccessView>,
): Promise<PreparedProposal> {
  const request = requestOf(params);
  const source = sourceOf(request, ctx.uploads);
  const view = checkedView(await ctx.credential());
  let item: DriveUploadItem;
  try {
    item = await planDriveUpload(
      edgeGoogleContext(view, ctx.signal),
      driveDestinationOf(request),
      source,
    );
  } catch (err) {
    driveFailure(err, ctx.signal, false);
  }
  const items = [item];
  if (!checkDriveUploadItems(items)) throw new ToolError(PROPOSAL_INVALID);
  const bytes = jsonBytes(items);
  if (bytes === undefined || bytes > PROPOSAL_MAX_BYTES)
    throw new ToolError(PROPOSAL_TOO_LARGE);
  const proposal: PreparedProposal = {
    site: view.subject,
    items,
    warnings: [],
  };
  if (carriesSecret(proposal, view)) throw new ToolError(PROPOSAL_WITHHELD);
  return proposal;
}

export const googleDriveUpload: GoogleToolDescriptor = {
  name: GOOGLE_DRIVE_UPLOAD_TOOL,
  description: DESCRIPTION,
  inputSchema: googleDriveUploadParamsSchema,
  effect: "write",
  actionKey: "google:write",
  integration: "google",
  deadlineMs: WRITE_DEADLINE_MS,
  uploadItem: isDriveUploadItem,
  /** `/mcp`: refused before the credential until Task-1470's transfer. */
  execute() {
    return Promise.reject(new ToolError(MCP_UNAVAILABLE));
  },
  phases: {
    prepare,
    async apply(request, ctx): Promise<ApplyAnswer> {
      const view = await ctx.credential();
      if (request.site !== view.subject) throw new ToolError(ACCOUNT_CHANGED);
      checkedView(view, " Nothing was written.");
      const { items } = request;
      if (!checkDriveUploadItems(items))
        throw new ToolError(ITEMS_INVALID, "invalid_params");
      const { upload, ledger } = ctx;
      if (!upload) throw new ToolError(ITEMS_INVALID, "invalid_params");
      const [item] = items;
      ledger.begin(1);
      ledger.hooks.startItem(0);
      let written = false;
      let record: DriveUploadRecord;
      try {
        record = await applyDriveUpload(
          edgeGoogleContext(view, ctx.signal),
          item,
          {
            stagedBytes: () => upload.stagedBytes(item.attachment),
            // From the fence to the initiation `fetch` nothing is awaited.
            fence: () => fence(ctx.cancel, ctx.signal, ctx.deadlineAt),
            beforeWrite: () => {
              written = true;
              ledger.hooks.beforeWrite();
            },
          },
        );
      } catch (err) {
        driveFailure(err, ctx.signal, written);
      }
      const answer: ApplyAnswer = {
        ok: true,
        effects: "possible",
        results: [record],
      };
      if (carriesSecret(answer, view)) throw new ToolError(RESULT_WITHHELD);
      return answer;
    },
  },
};
