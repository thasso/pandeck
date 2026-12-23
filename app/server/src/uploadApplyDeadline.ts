/**
 * The upload apply deadline (Task-1441 P8a, v08 N1, v09 P3): a write's base
 * deadline plus 1 s per started MiB of the items' bytes, at most 145 s (v02
 * AC9). The edge's host bounds a client-mode upload apply with it
 * (`gatewayTools/host.ts`), and the local Drive upload bounds its own apply
 * with it (Task-1713 F-M1-2), so the two cannot drift. Pandeck's link keeps
 * its own copy (`gatewayClientLink.ts`), pinned by a shared table test.
 *
 * Imports nothing, so the edge's tools may load it (`workerBoundary.test.ts`).
 */

const MIB = 1024 * 1024;

/** A write's base deadline, the edge's `WRITE_DEADLINE_MS`. */
export const UPLOAD_WRITE_BASE_MS = 45_000;

/** The upload apply's deadline ceiling (v02 AC9). */
export const UPLOAD_APPLY_MAX_MS = 145_000;

/** The deadline of an apply that writes `work` bytes; see the module comment. */
export function uploadApplyDeadlineMs(
  work: number,
  baseMs = UPLOAD_WRITE_BASE_MS,
): number {
  return Math.min(UPLOAD_APPLY_MAX_MS, baseMs + 1_000 * Math.ceil(work / MIB));
}
