import { ToolError } from "./descriptor.ts";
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

/** Check the entire declaration before the credential is read. */
export function checkDeclaredSources(
  items: readonly (SourceRequest & { operation?: string })[] | undefined,
  uploads: ReadonlyMap<string, UploadEntry>,
): void {
  const named = new Set<string>();
  let work = 0;
  for (const item of items ?? []) {
    if (item.operation !== "uploadAttachment") continue;
    const entry = declaredSource(uploads, item);
    if (!entry) throw new ToolError(UPLOAD_SOURCE_MISSING);
    named.add(entry.stagedAttachmentId);
    // Repeated uses of the same source each count toward the work budget.
    work += entry.size;
  }
  if (named.size !== uploads.size || work > UPLOAD_MAX_BYTES)
    throw new ToolError(UPLOAD_SOURCE_MISSING);
}
