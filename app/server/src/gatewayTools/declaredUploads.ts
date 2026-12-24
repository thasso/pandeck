/**
 * Declared upload sources: the metadata an upload item names, resolved before
 * any credential read. Client mode declares them through `tools.prepare`
 * (Task-1441 P8a). `/mcp` claims them from `gateway_upload_begin`'s upload
 * (Task-1470 D8): `transferSources` turns each `sourceUploadRef` into the same
 * declared source, keyed by the ref, with begin's vetted `fileName` as the
 * destination, so the shared prepare and apply run unchanged.
 */
import {
  ToolError,
  type ClaimedTransfer,
  type ObjectSchema,
  type UploadRefItem,
} from "./descriptor.ts";
import { canonicalFileName } from "./mcpTransfers.ts";
import {
  UPLOAD_MAX_BYTES,
  UPLOAD_SOURCE_MISSING,
  type UploadEntry,
} from "./uploads.ts";

interface SourceRequest {
  sourceAttachmentId?: string;
  sourcePath?: string;
}

/** Resolve metadata only. The edge never opens a path from a request. */
export function declaredSource(
  uploads: ReadonlyMap<string, UploadEntry>,
  request: SourceRequest,
): UploadEntry | undefined {
  if (
    request.sourcePath !== undefined ||
    request.sourceAttachmentId === undefined
  )
    return undefined;
  return uploads.get(request.sourceAttachmentId);
}

/**
 * Check the entire declaration before the credential is read: every item
 * the write's own predicate counts as an upload names a declared source, and
 * every declared source is named.
 */
export function checkDeclaredSources(
  items:
    readonly (SourceRequest & { operation?: string | undefined })[] | undefined,
  uploads: ReadonlyMap<string, UploadEntry>,
  uploadItem: (item: unknown) => boolean,
): void {
  const named = new Set<string>();
  let work = 0;
  for (const item of items ?? []) {
    if (!uploadItem(item)) continue;
    const entry = declaredSource(uploads, item);
    if (!entry) throw new ToolError(UPLOAD_SOURCE_MISSING);
    named.add(entry.stagedAttachmentId);
    // Repeated uses of the same source each count toward the work budget.
    work += entry.size;
  }
  if (named.size !== uploads.size || work > UPLOAD_MAX_BYTES)
    throw new ToolError(UPLOAD_SOURCE_MISSING);
}

/** A closed item's properties, as an upload tool's items schema holds them. */
type ItemProperties = Extract<
  ObjectSchema["properties"][string],
  { type: "array"; items: { type: "object" } }
>["items"]["properties"];

const UPLOAD_ITEM_FIELDS = ["sourceUploadRef", "size", "sha256"] as const;

/**
 * An upload tool's `/mcp` item properties (D7, U2, U6): the client form
 * without `sourceAttachmentId` and `sourcePath`, plus `sourceUploadRef`,
 * `size` and `sha256`, and `fileName` described as begin's destination.
 */
export function mcpUploadItemProperties(
  properties: ItemProperties,
  operation: string,
  fileNameNote = "",
): ItemProperties {
  const { sourceAttachmentId: _id, sourcePath: _path, ...kept } = properties;
  return {
    ...kept,
    fileName: {
      type: "string",
      maxLength: 255,
      description: `${operation} on /mcp: required, the file name exactly as declared to gateway_upload_begin; it is the attachment's name. To rename, declare the new name at begin.${fileNameNote}`,
    },
    sourceUploadRef: {
      type: "string",
      maxLength: 64,
      description: `${operation}: a sourceUploadRef from gateway_upload_begin. Name every ref of that begin exactly once in this call, after each of its upload commands finished.`,
    },
    size: {
      type: "integer",
      minimum: 1,
      maximum: UPLOAD_MAX_BYTES,
      description: `${operation}: the file's byte count, as declared to gateway_upload_begin.`,
    },
    sha256: {
      type: "string",
      pattern: "^[0-9a-f]{64}$",
      description: `${operation}: the file's lowercase hex SHA-256, as declared to gateway_upload_begin.`,
    },
  };
}

/**
 * `uploadRefs.classify` for a tool whose upload operation is `operation`
 * (D7): that operation needs all four fields with a canonical `fileName`;
 * any other item carrying an upload field is invalid; the rest is `none`.
 */
export function classifyUploadItem(
  item: unknown,
  operation: string,
): UploadRefItem {
  if (typeof item !== "object" || item === null) return { kind: "none" };
  const fields = item as Record<string, unknown>;
  if (fields.operation !== operation)
    return UPLOAD_ITEM_FIELDS.some((key) => fields[key] !== undefined)
      ? { kind: "invalid" }
      : { kind: "none" };
  const { sourceUploadRef, fileName, size, sha256 } = fields;
  return typeof sourceUploadRef === "string" &&
    canonicalFileName(fileName) &&
    typeof size === "number" &&
    typeof sha256 === "string"
    ? { kind: "ref", ref: sourceUploadRef, fileName, size, sha256 }
    : { kind: "invalid" };
}

/**
 * The items and declared sources of an `/mcp` call (D8). Each `operation`
 * item names its claimed ref as `sourceAttachmentId` with begin's
 * `fileName`; its other upload fields were checked by the claim. An upload
 * item without the claim, or naming a ref the claim lacks, answers
 * `unavailable` (defense in depth: the host claims before `execute`).
 */
export function transferSources<
  Item extends { operation?: string | undefined },
>(
  items: readonly Item[] | undefined,
  transfer: ClaimedTransfer | undefined,
  operation: string,
  unavailable: string,
): { items: Item[] | undefined; uploads?: Map<string, UploadEntry> } {
  if (!items) return { items };
  const uploads = new Map<string, UploadEntry>();
  const converted = items.map((item): Item => {
    if (item.operation !== operation) return item;
    const { sourceUploadRef, ...rest } = item as Item & {
      sourceUploadRef?: unknown;
      size?: unknown;
      sha256?: unknown;
    };
    const entry =
      typeof sourceUploadRef === "string"
        ? transfer?.entries.get(sourceUploadRef)
        : undefined;
    if (!transfer || !entry || typeof sourceUploadRef !== "string")
      throw new ToolError(unavailable);
    uploads.set(sourceUploadRef, {
      stagedAttachmentId: sourceUploadRef,
      name: entry.fileName,
      mimeType: entry.mimeType ?? "",
      size: entry.size,
      sha256: entry.sha256,
      source: entry.fileName,
    });
    const { size: _size, sha256: _sha256, ...plain } = rest;
    return {
      ...(plain as unknown as Item),
      fileName: entry.fileName,
      sourceAttachmentId: sourceUploadRef,
    };
  });
  if (uploads.size === 0) return { items: converted };
  checkDeclaredSources(
    converted,
    uploads,
    (item) => (item as Item).operation === operation,
  );
  return { items: converted, uploads };
}
