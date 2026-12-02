import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";

/**
 * Whether pi's manual compaction got past its own preconditions.
 *
 * pi refuses `/compact` with plain `Error`s (no model, "Already compacted",
 * "Nothing to compact"), so the error alone cannot say whether the session's
 * provider was ever involved. pi emits `session_before_compact` only after
 * those checks and before it resolves request auth, routes the model or asks
 * for a summary (`compactionPreconditions.test.ts` pins this against the
 * installed package). A failure before that emission therefore made no
 * provider call and is the session's own refusal; one after it may be the
 * provider's, and keeps its classification.
 *
 * `passed` is not provider exposure: auth and routing still run after it.
 */
export interface PiCompactionPreconditions {
  passed: boolean;
}

/**
 * The hidden extension that observes {@link PiCompactionPreconditions}. It
 * returns nothing, so it never cancels or replaces a compaction, and pi
 * swallows a handler's throw. Automatic compaction emits the same event; the
 * engine resets the flag before each manual compaction, and a stale `true`
 * only keeps today's classification.
 */
export function createPiCompactionPreconditionsExtension(
  preconditions: PiCompactionPreconditions,
): ExtensionFactory {
  return (pi) => {
    pi.on("session_before_compact", () => {
      preconditions.passed = true;
    });
  };
}
