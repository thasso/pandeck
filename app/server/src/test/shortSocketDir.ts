import { mkdtempSync } from "node:fs";

/** A fresh 0700 directory whose socket paths are independent of TMPDIR depth.
 * The caller owns cleanup, after closing any listeners.
 */
export function makeShortSocketDir(): string {
  return mkdtempSync("/tmp/pandeck-socket-");
}
