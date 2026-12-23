import { checkoutFilesOn } from "../checkoutFileAccess.ts";
import { raceAbort } from "../httpRetry.ts";
import type { CheckoutSide } from "../workers/placement.ts";

// A report/verification slot limits callers, not the underlying replies. Two
// reports can each fan out to four remotes, four PRs and three local reads;
// two verifiers add up to two concurrent probes each. Leave headroom for late
// replies, but never let repeated timeouts queue unbounded work on a Worker.
const MAX_PENDING_PROBES = 32;
let pendingProbes = 0;

/** Read-only wait policy for cleanup reports and their assessment witnesses. */
export class CleanupReadScope {
  incomplete = false;

  async wait<T>(signal: AbortSignal, read: () => Promise<T>): Promise<T> {
    try {
      signal.throwIfAborted();
      if (pendingProbes >= MAX_PENDING_PROBES) {
        this.incomplete = true;
        throw new Error("Cleanup inspection probes are busy.");
      }
      pendingProbes += 1;
      const probe = async () => {
        try {
          return await read();
        } finally {
          // Some sent requests cannot stop yet. Keep their place until the
          // real reply or failure, even when the report has moved on.
          pendingProbes -= 1;
        }
      };
      const result = await raceAbort(probe(), signal);
      signal.throwIfAborted();
      return result;
    } catch (error) {
      if (signal.aborted) this.incomplete = true;
      throw error;
    }
  }

  files(side: CheckoutSide, signal: AbortSignal) {
    const files = checkoutFilesOn(side);
    type Files = typeof files;
    return {
      pathExists: (...args: Parameters<Files["pathExists"]>) =>
        this.wait(signal, () => files.pathExists(...args)),
      inspect: (...args: Parameters<Files["inspect"]>) =>
        this.wait(signal, () => files.inspect(...args)),
      readDir: (...args: Parameters<Files["readDir"]>) =>
        this.wait(signal, () => files.readDir(...args)),
      realpath: (...args: Parameters<Files["realpath"]>) =>
        this.wait(signal, () => files.realpath(...args)),
      readFile: (root: string, path: string, limit: number) =>
        this.wait(signal, () => files.readFile(root, path, limit, signal)),
    };
  }
}
