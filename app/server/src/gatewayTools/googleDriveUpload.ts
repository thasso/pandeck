/**
 * The edge's Google Drive upload (Task-1713): `google_drive_upload` run as
 * the calling user with the vault's Google access view. A client connection
 * runs it in two phases (`tools.prepare`, then `tools.apply` after the user
 * approved Pandeck's local `googleDriveUpload` card), the approved bytes
 * arriving through `uploads.open/put` before the apply. On `/mcp` (off by
 * default, `google:write`) it runs in one call on the upload the host
 * claimed from `gateway_upload_begin` (Task-1470 D7/D8, below).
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
 * `/mcp`, after the host's schema check (`mcpDriveUploadParamsSchema`),
 * {@link classifyDriveUploadItem} (every item uploads, never `none`) and its
 * claim of the ref with `fileName`, `size` and `sha256` equal to begin's:
 * the claimed entry as the source, its type inferred from `fileName` with
 * begin's unverified hint only when the name says nothing → the view, its
 * subject and scope → the same plan and apply as above, on the call's signal
 * and deadline. create names the file `fileName` (minus its extension when
 * converting); replace never renames, `fileName` naming the source only. The
 * claim used the upload up, so every refusal before the `PUT` says to begin
 * and `PUT` again.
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
  type DriveConvertTo,
  isDriveUploadItem,
  isMimeType,
  type DriveUploadItem,
  type DriveUploadRecord,
  type DriveUploadRequest,
} from "../googleDriveUpload.ts";
import {
  DriveUploadRefusal,
  applyDriveUpload,
  driveDestinationOf,
  planDriveUpload,
  type DriveUploadDestination,
} from "../googleDriveWrite.ts";
import {
  GoogleAnswerError,
  GoogleHttpError,
  GoogleReadRefusal,
  GoogleTooLargeError,
} from "../googleApi.ts";
import { inferMimeFromName } from "../mimeByName.ts";
import { PROPOSAL_MAX_BYTES, jsonBytes } from "../mutationCheckRules.ts";
import {
  checkDeclaredSources,
  declaredSource,
  mcpUploadItemProperties,
} from "./declaredUploads.ts";
import {
  ToolError,
  abortError,
  type GoogleToolDescriptor,
  type ObjectSchema,
  type PrepareContext,
  type ToolContext,
  type UploadRefItem,
} from "./descriptor.ts";
import type { GoogleAccessView } from "./google.ts";
import { edgeGoogleContext, googleFailureText } from "./googleRead.ts";
import { GATEWAY_UPLOAD_BEGIN } from "./gatewayUploadBegin.ts";
import { canonicalFileName } from "./mcpTransfers.ts";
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
  UPLOAD_MAX_BYTES,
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
/** `/mcp` without the upload the host claimed (defence in depth). */
const MCP_UNAVAILABLE =
  "Uploading to Google Drive isn't available on this connection; nothing was written.";
/** Appended to every `/mcp` refusal after the claim and before the `PUT`. */
export const DRIVE_UPLOAD_USED_UP = `The uploaded file was used up; call ${GATEWAY_UPLOAD_BEGIN} and PUT the file again before retrying.`;
/** The answer's note per operation: what `fileName` meant. */
export const DRIVE_UPLOAD_NOTE = {
  create: "fileName became the new file's name.",
  converted:
    "fileName became the new file's name. Its extension was dropped for the converted Google file.",
  replace:
    "fileName names the uploaded source only; the Drive file kept its name.",
} as const;

/** `/mcp`'s description; a client's agent sees the local tool's. */
const DESCRIPTION = `Uploads one file to Google Drive, only when the user explicitly asks: a new file (create, optionally into parentId's folder and converted with convertTo into a Google Doc, Sheet or Slides file) or a new version of a stored file (replace, fileId). First call ${GATEWAY_UPLOAD_BEGIN} with fileName, size and sha256 and PUT the bytes to its address; then call this tool with that sourceUploadRef and the same fileName, size and sha256. create: fileName becomes the new file's name, without its extension when converting. replace: fileName only names the source; the fileId file keeps its name, folder and id. This tool writes in one call: the client asks the user to approve it, and Drive changes as soon as it runs. It never deletes, moves or shares anything. If a call is refused after its upload was claimed, the answer says the upload was used up: begin and PUT again before retrying. After a timeout or interrupt, wait 150 s before reading Drive or retrying: an early read without the file does not prove it will not appear.`;

const SHA256_HEX = /^[0-9a-f]{64}$/;

const clientItems = googleDriveUploadParamsSchema.properties.items;
const { name: _name, ...clientItemProperties } = clientItems.items.properties;

/**
 * `/mcp`'s form (Task-1470 D7): the client item without `sourceAttachmentId`,
 * `sourcePath` and `name`, naming a `gateway_upload_begin` ref with its
 * `fileName`, `size` and `sha256`, all four required.
 */
export const mcpDriveUploadParamsSchema = {
  type: "object",
  additionalProperties: false,
  required: ["items"],
  properties: {
    items: {
      ...clientItems,
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "operation",
          "sourceUploadRef",
          "fileName",
          "size",
          "sha256",
        ],
        description:
          "One upload. create: a new file named fileName (without its extension when convertTo converts it), in parentId's folder (default: My Drive's root); takes no fileId. replace: a new version of the stored file fileId; it keeps the file's id, name and folder, fileName only names the source, and it takes no parentId or convertTo. Google Docs, Sheets and Slides files, folders and shortcuts cannot be replaced.",
        properties: {
          ...mcpUploadItemProperties(clientItemProperties, "create or replace"),
          fileName: {
            type: "string",
            maxLength: 255,
            description:
              "The file name exactly as declared to gateway_upload_begin. create: the new file's name in Drive, without its extension when converting; to choose another name, declare it at begin. replace: the uploaded source's name only; the Drive file keeps its own name.",
          },
        },
      },
    },
  },
} as const satisfies ObjectSchema;

/** One `/mcp` item as the schema admits it. */
interface McpDriveUploadItem {
  operation: "create" | "replace";
  sourceUploadRef: string;
  fileName: string;
  size: number;
  sha256: string;
  parentId?: string;
  convertTo?: DriveConvertTo;
  fileId?: string;
}

/**
 * `uploadRefs.classify` (D7): every Drive item uploads, so an item is a
 * `ref` or `invalid`, never `none`. A `ref` has `operation` create or
 * replace, the four upload fields well formed (a canonical `fileName`, a
 * `size` in 1..100 MiB, a lowercase hex `sha256`) and its operation's own
 * fields: create no `fileId`; replace a `fileId`, no `parentId` or
 * `convertTo`.
 */
export function classifyDriveUploadItem(item: unknown): UploadRefItem {
  if (typeof item !== "object" || item === null) return { kind: "invalid" };
  const fields = item as Record<string, unknown>;
  const { operation, sourceUploadRef, fileName, size, sha256 } = fields;
  const fits =
    operation === "create"
      ? fields.fileId === undefined
      : operation === "replace" &&
        typeof fields.fileId === "string" &&
        fields.parentId === undefined &&
        fields.convertTo === undefined;
  return fits &&
    typeof sourceUploadRef === "string" &&
    canonicalFileName(fileName) &&
    Number.isInteger(size) &&
    (size as number) >= 1 &&
    (size as number) <= UPLOAD_MAX_BYTES &&
    typeof sha256 === "string" &&
    SHA256_HEX.test(sha256)
    ? {
        kind: "ref",
        ref: sourceUploadRef,
        fileName,
        size: size as number,
        sha256,
      }
    : { kind: "invalid" };
}

/**
 * The claimed source's type (D8): the name's, begin's unverified hint only
 * when the name says nothing and the hint is a valid MIME type.
 */
function mcpMediaType(fileName: string, hint: string | undefined): string {
  const inferred = inferMimeFromName(fileName);
  return inferred === "application/octet-stream" && isMimeType(hint)
    ? hint
    : inferred;
}

/** `/mcp`'s destination: create never takes a `name`, replace never renames. */
function mcpDestinationOf(item: McpDriveUploadItem): DriveUploadDestination {
  if (item.operation === "replace")
    return { operation: "replace", fileId: item.fileId ?? "" };
  return {
    operation: "create",
    ...(item.parentId !== undefined ? { parentId: item.parentId } : {}),
    ...(item.convertTo !== undefined ? { convertTo: item.convertTo } : {}),
  };
}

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

/**
 * A `/mcp` failure: {@link driveFailure}'s text, with
 * {@link DRIVE_UPLOAD_USED_UP} while nothing may have been written.
 */
function mcpFailure(
  err: unknown,
  signal: AbortSignal,
  written: boolean,
): never {
  try {
    driveFailure(err, signal, written);
  } catch (mapped) {
    if (written || signal.aborted || !(mapped instanceof ToolError))
      throw mapped;
    throw new ToolError(`${mapped.message} ${DRIVE_UPLOAD_USED_UP}`);
  }
}

/** `/mcp`'s one-call upload of the claimed file (D8). */
async function executeOnMcp(
  params: { items: McpDriveUploadItem[] },
  ctx: ToolContext<GoogleAccessView>,
): Promise<unknown> {
  const [item] = params.items;
  const { transfer } = ctx;
  const entry =
    item && transfer ? transfer.entries.get(item.sourceUploadRef) : undefined;
  if (!item || !transfer || !entry)
    throw new ToolError(
      transfer ? `${MCP_UNAVAILABLE} ${DRIVE_UPLOAD_USED_UP}` : MCP_UNAVAILABLE,
    );
  const { fileName, size, sha256 } = entry;
  const source = {
    name: fileName,
    mimeType: mcpMediaType(fileName, entry.mimeType),
    size,
    sha256,
    source: fileName,
    stagedAttachmentId: item.sourceUploadRef,
  };
  let written = false;
  let view: GoogleAccessView;
  let planned: DriveUploadItem;
  let record: DriveUploadRecord;
  try {
    view = checkedView(await ctx.credential());
    const google = edgeGoogleContext(view, ctx.signal);
    planned = await planDriveUpload(google, mcpDestinationOf(item), source);
    if (!checkDriveUploadItems([planned]))
      throw new ToolError(PROPOSAL_INVALID);
    const { attachment } = planned;
    record = await applyDriveUpload(google, planned, {
      stagedBytes: () => transfer.stagedBytes(attachment),
      // From the fence to the initiation `fetch` nothing is awaited.
      fence: () => fence(ctx.signal, ctx.signal, ctx.deadlineAt),
      beforeWrite: () => {
        written = true;
      },
    });
  } catch (err) {
    mcpFailure(err, ctx.signal, written);
  }
  const answer = {
    status: "uploaded",
    operation: planned.operation,
    file: {
      id: record.fileId,
      name: record.name,
      mimeType: record.mimeType,
      ...(record.webViewLink !== undefined
        ? { webViewLink: record.webViewLink }
        : {}),
    },
    source: { fileName, size, sha256 },
    note:
      planned.operation === "replace"
        ? DRIVE_UPLOAD_NOTE.replace
        : planned.name === planned.attachment.fileName
          ? DRIVE_UPLOAD_NOTE.create
          : DRIVE_UPLOAD_NOTE.converted,
  };
  if (carriesSecret(answer, view)) throw new ToolError(RESULT_WITHHELD);
  return answer;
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
  uploadRefs: {
    items: (params) => (params as { items?: unknown[] }).items ?? [],
    classify: classifyDriveUploadItem,
    mcpInputSchema: mcpDriveUploadParamsSchema,
  },
  execute: (params, ctx) =>
    executeOnMcp(params as { items: McpDriveUploadItem[] }, ctx),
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
