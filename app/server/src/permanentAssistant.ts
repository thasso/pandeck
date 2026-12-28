import {
  savedHarnessDriveRefusal,
  unavailableHarnessReason,
  type DisplayMessage,
} from "@assistant/shared";
import {
  permanentAssistantStore,
  type PermanentAssistantQueueItem,
} from "./db/permanentAssistantStore.ts";
import { errorText } from "./errors.ts";
import {
  AutomaticTurnsHeldError,
  automaticTurnsHeld,
  captureHumanResume,
  spendHumanResume,
  type HumanResumeToken,
} from "./automaticTurnHold.ts";
import { activeEngine } from "./harnesses/activeEngine.ts";
import { sessionViewRefusal } from "./harnesses/availability.ts";
import { createSession } from "./harnesses/create.ts";
import {
  assertSessionDrive,
  sessionDriveRefusal,
} from "./harnesses/sessionDrive.ts";
import { harnessRegistry } from "./harnesses/registry.ts";
import type { HarnessDriver } from "./harness.ts";
import { hub } from "./hub.ts";
import { prepareAssistantRuntime } from "./harnesses/runtimeSession.ts";
import { sessionStore } from "./db/sessionStore.ts";
import {
  promptRuntimeSession,
  type RuntimePromptDriver,
} from "./session/runtimePrompt.ts";
import type { PromptDeliveryReceipt } from "./session/runtime/promptDelivery.ts";
import { getSettings } from "./settings.ts";
import { resolveAssistantWorkingDirectory } from "./permanentAssistantDirectory.ts";
import { permanentAssistantProfileInstructions } from "./permanentAssistantProfile.ts";
import { memoryScheduler } from "./memory/memoryScheduler.ts";
import { resetMemorySessionContext } from "./memory/memoryRuntime.ts";
import { accountForSlot } from "./settingsModelSlots.ts";
import { onboardingState } from "./onboarding.ts";
import {
  acknowledgeSlackAssistantTurn,
  permanentAssistantReadBoundary,
} from "./permanentAssistantUnread.ts";

export interface PermanentAssistantDelivery {
  item: PermanentAssistantQueueItem;
  state: "queued" | "working" | "completed" | "failed";
  response?: string;
  error?: string;
  /** Acknowledge only after the Slack response actually reached Slack. */
  acknowledgeSlackDelivery?: () => void | Promise<void>;
}

type DeliveryListener = (
  delivery: PermanentAssistantDelivery,
) => void | Promise<void>;
const listeners = new Set<DeliveryListener>();
let draining = false;
let stopping = false;
// HTTP delivery and intake stay concurrent. Only read acknowledgements wait
// for earlier deliveries, so out-of-order Slack responses keep older guards.
let lastDelivery: { sessionId: string; done: Promise<void> } | undefined;

export function permanentAssistantIsBusy(): boolean {
  return draining;
}

export function subscribePermanentAssistant(
  listener: DeliveryListener,
): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function isPermanentAssistantSession(sessionId: string): boolean {
  return permanentAssistantStore.sessionId() === sessionId;
}

export function hasPermanentAssistantMessage(dedupeKey: string): boolean {
  return permanentAssistantStore.find(dedupeKey) !== undefined;
}

function boundDriveRefusal(): string | undefined {
  const id = permanentAssistantStore.sessionId();
  return id === undefined ? undefined : sessionDriveRefusal(id);
}

export function enqueuePermanentAssistant(
  input: {
    dedupeKey: string;
    source: "web" | "slack";
    sourceMetadata?: Record<string, unknown>;
    text: string;
  },
  options: {
    /**
     * The user's authority to resume a stopped Assistant, captured as they
     * sent this (`automaticTurnHold.ts`). Spent once the row is stored new; a
     * resend of a row already stored resumes nothing.
     */
    resumeHold?: HumanResumeToken;
  } = {},
): PermanentAssistantQueueItem {
  const stored = permanentAssistantStore.find(input.dedupeKey) !== undefined;
  const item = permanentAssistantStore.enqueue(input);
  // Slack stores intake after posting its placeholder. The binding may have
  // changed while that awaited, so check it before spending resume authority.
  const { resumeHold } = options;
  if (
    !stored &&
    resumeHold &&
    !boundDriveRefusal() &&
    !sessionDriveRefusal(resumeHold.sessionId)
  )
    spendHumanResume(resumeHold);
  void emit({
    item,
    state:
      item.status === "working"
        ? "working"
        : item.status === "completed"
          ? "completed"
          : item.status === "failed"
            ? "failed"
            : "queued",
  });
  void drainPermanentAssistantQueue();
  return item;
}

export function startPermanentAssistant(): void {
  stopping = false;
  permanentAssistantStore.recover();
  void drainPermanentAssistantQueue();
}

/**
 * The user's authority to resume the Assistant, captured as a new message of
 * theirs arrives — before anything is awaited — and spent by
 * {@link enqueuePermanentAssistant} once that message is stored new.
 */
export function capturePermanentAssistantResume():
  HumanResumeToken | undefined {
  const sessionId = permanentAssistantStore.sessionId();
  return sessionId ? captureHumanResume(sessionId) : undefined;
}

/**
 * The user resumed this session: if it is the Assistant, its intake goes on
 * from where the Stop held it.
 */
export function resumePermanentAssistantIntake(sessionId: string): void {
  if (sessionId === permanentAssistantStore.sessionId())
    void drainPermanentAssistantQueue();
}

export function stopPermanentAssistant(): void {
  stopping = true;
}

/**
 * Bind the next open/message to a FRESH session. The predecessor is abandoned,
 * never deleted: its conversation stays on disk and in the metadata store, and
 * it is still reachable BY ID — a `/sessions/<id>` deep link loads it, and the
 * session tools still read and search it.
 *
 * It is NOT listed as an ordinary session, though. It remains a
 * `personal-assistant` session, and that persona is hidden from every list
 * (`sessionListHiddenProbe`), while `/assistant` always resolves the currently
 * BOUND singleton. Since the caller is a Personal Assistant profile edit
 * (a settings save, `settingsService.ts`'s `saveSettingsLocally`, rotates on any name/provider/model/
 * thinking/instructions/working-directory change), each edit leaves the previous
 * conversation intact but with no UI path back to it.
 */
export async function rotatePermanentAssistantSession(): Promise<void> {
  // Synchronously, before anything yields: an acquisition already under way
  // belongs to the old profile and may no longer bind, and one asked for from
  // here on waits for the old singleton to be abandoned first.
  generation += 1;
  // Chained: a rotation still flushing the old singleton finishes first, so
  // its flush precedes every reset, and the last rotation to settle is the
  // one acquisitions waited for.
  const prior = rotation;
  const run = (async () => {
    await prior?.catch(() => {});
    await abandonPermanentAssistant();
  })();
  rotation = run;
  try {
    await run;
  } finally {
    if (rotation === run) rotation = undefined;
  }
}

async function abandonPermanentAssistant(
  checkRepair?: () => void,
): Promise<void> {
  const previous = permanentAssistantStore.sessionId();
  if (previous) {
    // AWAIT the pending-observation flush and reset the memory snapshot for the
    // old session BEFORE abandoning it, so nothing is lost and the fresh session
    // re-injects a clean snapshot on its first turn. (Observations are durable +
    // keyed by session id, so a budget-deferred flush still resumes later.)
    await memoryScheduler.flushBeforeReset(previous);
    checkRepair?.();
    resetMemorySessionContext(previous);
  }
  // Only the singleton this rotation set out to abandon.
  if (permanentAssistantStore.sessionId() === previous) {
    permanentAssistantStore.clearSessionId();
  }
}

export async function permanentAssistantSessionId(): Promise<string> {
  return (await acquirePermanentAssistant()).id;
}

/**
 * The bound singleton's id when it can simply be OPENED — a stored
 * `personal-assistant` session that needs no creation and no legacy-binding
 * repair. Opening it is then a read (`hub.viewById`), which is what keeps the
 * Assistant appearing at once instead of after its transcript is parsed.
 *
 * Null means a saved-only owner exists but cannot be shown here. It must not
 * fall through to acquisition. Undefined means the slow path is required for
 * creation, legacy-binding or cwd repair, or a rotation still in progress.
 */
export function permanentAssistantViewableId(): string | null | undefined {
  if (rotation) return undefined;
  const id = permanentAssistantStore.sessionId();
  if (!id) return undefined;
  const row = sessionStore.getIncludingDeleted(id);
  if (!row) return undefined;
  const { harness } = activeEngine(row);
  if (savedHarnessDriveRefusal(harness)) {
    return row.agentType === "personal-assistant" &&
      !sessionViewRefusal(harness, row.agentType, row.scope, row.deletedAt)
      ? id
      : null;
  }
  if (row.deletedAt !== undefined || row.agentType !== "personal-assistant")
    return undefined;
  const { cwd } = resolveAssistantWorkingDirectory(
    getSettings().permanentAssistant.workingDirectory,
  );
  return harnessRegistry.cwdForSession(id) === cwd ? id : undefined;
}

type PermanentAssistantDriver = HarnessDriver & RuntimePromptDriver;

/** Bumped by every rotation: an acquisition from an older one never binds. */
let generation = 0;
/** The rotation abandoning the old singleton, while it runs. */
let rotation: Promise<void> | undefined;
/** The acquisition under way, which every concurrent caller shares. */
let acquiring:
  | { generation: number; promise: Promise<PermanentAssistantDriver> }
  | undefined;

/**
 * The singleton's driver, acquired once however many callers ask at the same
 * time: creation yields before the new session is bound, so two acquisitions
 * that overlapped would each create one, and the later binding would hide the
 * earlier conversation. A rotation meanwhile retires the shared acquisition:
 * what it was creating belongs to the old profile.
 */
function acquirePermanentAssistant(): Promise<PermanentAssistantDriver> {
  if (acquiring?.generation === generation) return acquiring.promise;
  const mine = generation;
  const promise = (async () => {
    // A failed rotation is reported where it was asked for; it does not fail
    // the acquisitions that waited for it.
    await rotation?.catch(() => {});
    // Another rotation began meanwhile: this generation is already retired,
    // so join the current one rather than create a session nothing binds.
    if (mine !== generation) return acquirePermanentAssistant();
    return acquireOrCreatePermanentAssistant(mine);
  })().finally(() => {
    if (acquiring?.promise === promise) acquiring = undefined;
  });
  acquiring = { generation: mine, promise };
  return promise;
}

function assertAssistantModelAvailable(provider: string): void {
  const unavailable = unavailableHarnessReason(undefined, provider);
  if (unavailable) throw new Error(unavailable);
}

async function acquireOrCreatePermanentAssistant(
  mine: number,
): Promise<PermanentAssistantDriver> {
  // Whatever this finds or creates after a rotation is the old profile's: the
  // current generation's acquisition answers instead, and an unbound session
  // created here stays behind as empty history.
  const rotated = () => mine !== generation;
  const existingId = permanentAssistantStore.sessionId();
  const assertRepairAllowed = () => {
    if (existingId) assertSessionDrive(existingId);
    const boundId = permanentAssistantStore.sessionId();
    if (boundId && boundId !== existingId) assertSessionDrive(boundId);
  };
  // An unavailable owner is present even when it cannot supply a native cwd.
  assertRepairAllowed();
  const profile = getSettings().permanentAssistant;
  // The saved profile can outlive an interrupted rotation. An existing
  // binding is not permission to run on a different profile.
  assertAssistantModelAvailable(profile.provider);
  const { cwd, notice } = resolveAssistantWorkingDirectory(
    profile.workingDirectory,
  );
  // Probe before acquiring: reopening a dead cwd can itself fail, and an old
  // pre-native PA must never gain file/shell access in the app checkout.
  if (existingId && harnessRegistry.cwdForSession(existingId) !== cwd) {
    await abandonPermanentAssistant(assertRepairAllowed);
    if (rotated()) return acquirePermanentAssistant();
    assertRepairAllowed();
  } else if (existingId) {
    const existing = await hub.acquireById(existingId);
    if (rotated()) return acquirePermanentAssistant();
    assertRepairAllowed();
    // Reuse the bound singleton only when it is a real `personal-assistant`
    // session. A legacy binding to an ordinary `assistant` session (created
    // before this persona existed) is abandoned WITHOUT deleting it: the old
    // conversation stays intact and recoverable as ordinary session history,
    // and a fresh Personal Assistant singleton is acquired below.
    if (existing && "createRuntimeAdapter" in existing) {
      if (existing.agentType === "personal-assistant")
        return existing as unknown as PermanentAssistantDriver;
      permanentAssistantStore.clearSessionId();
    }
  }

  const profileInstructions = permanentAssistantProfileInstructions(profile);
  const credentialProfileId = await accountForSlot(profile);
  if (rotated()) return acquirePermanentAssistant();
  assertRepairAllowed();
  // Frozen with the session: only a singleton created during first-run guided
  // setup carries the setup section and finish tool (`docs/onboarding.md`).
  const promptEvidence = { guidedSetup: onboardingState() === "setup" };
  const preparation = prepareAssistantRuntime(
    {
      agentType: "personal-assistant",
      cwd,
      thinkingLevel: profile.thinkingLevel,
      credentialProfileId,
      promptEvidence,
    },
    profile,
    profileInstructions,
  );
  const prepared =
    preparation instanceof Promise ? await preparation : preparation;
  if (rotated()) return acquirePermanentAssistant();
  assertRepairAllowed();
  if (!prepared)
    throw new Error(
      "No model is available for the permanent Personal Assistant",
    );
  const driver = await createSession(prepared.spec);
  if (rotated()) return acquirePermanentAssistant();
  assertRepairAllowed();
  if (notice) {
    try {
      const { toolId } = driver.beginSyntheticTool("working_directory", {});
      driver.finishSyntheticTool(
        toolId,
        JSON.stringify({
          renderKind: "workingDirectoryNotice",
          message: notice,
        }),
      );
    } catch (error) {
      // A busy/reloading harness may refuse a synthetic turn. Opening still wins.
      console.warn(
        "[permanent-assistant] working-directory notice failed:",
        errorText(error),
      );
    }
  }
  permanentAssistantStore.setSessionId(driver.id);
  return driver;
}

async function drainPermanentAssistantQueue(): Promise<void> {
  if (draining || stopping) return;
  draining = true;
  try {
    while (!stopping) {
      const item = permanentAssistantStore.next();
      if (!item) break;
      // A Stop holds the Assistant: what it had not reached waits, in order,
      // for Resume or a new message (`automaticTurnHold.ts`).
      const boundId = permanentAssistantStore.sessionId();
      if (
        boundId &&
        (sessionDriveRefusal(boundId) || automaticTurnsHeld(boundId))
      )
        break;
      let working = false;
      let driver: PermanentAssistantDriver | undefined;
      let receipt: PromptDeliveryReceipt | undefined;
      const driveRefusal = () =>
        boundDriveRefusal() ?? (driver && sessionDriveRefusal(driver.id));
      const markWorking = () => {
        permanentAssistantStore.mark(item.id, "working");
        working = true;
        void emit({
          item: { ...item, status: "working", attempts: item.attempts + 1 },
          state: "working",
        });
      };
      try {
        // These awaits can reveal an unavailable owner. Do not claim or charge
        // the queued item until the binding and acquired driver both allow it.
        driver = await acquirePermanentAssistant();
        if (driveRefusal()) break;
        const baseline =
          item.source === "slack"
            ? await permanentAssistantReadBoundary()
            : { updatedAt: 0, unread: false };
        if (driveRefusal()) break;
        // Acquisition and the Slack read boundary may yield to a settings save.
        assertAssistantModelAvailable(
          getSettings().permanentAssistant.provider,
        );
        markWorking();
        const beforeIds = new Set(
          driver.snapshot().map((message) => message.id),
        );
        receipt = promptRuntimeSession(driver, item.text, {
          admit: () => {
            const refusal = boundDriveRefusal();
            if (refusal) throw new Error(refusal);
          },
          clientRequestId:
            item.source === "web" &&
            typeof item.sourceMetadata.clientRequestId === "string"
              ? item.sourceMetadata.clientRequestId
              : `permanent-assistant:${item.id}`,
          origin: { kind: "human" },
        });
        await receipt;
        const { id: deliveredId } = driver;
        const messages = driver.snapshot();
        const response = latestAssistantText(messages, beforeIds);
        const completedAt = sessionStore.get(deliveredId)?.updatedAt;
        // Another prompt delivered during the turn owns unread content too.
        const onlySlackPrompt =
          messages.filter(
            (message) => message.role === "user" && !beforeIds.has(message.id),
          ).length === 1;
        permanentAssistantStore.mark(item.id, "completed");
        const previousDelivery =
          lastDelivery?.sessionId === deliveredId
            ? lastDelivery.done
            : undefined;
        const done = emit({
          item: { ...item, status: "completed" },
          state: "completed",
          response,
          ...(item.source === "slack" &&
          onlySlackPrompt &&
          completedAt !== undefined
            ? {
                acknowledgeSlackDelivery: async () => {
                  await previousDelivery;
                  if (
                    acknowledgeSlackAssistantTurn(
                      deliveredId,
                      baseline,
                      completedAt,
                    )
                  )
                    hub.republishSessionRow(deliveredId);
                },
              }
            : {}),
        });
        lastDelivery = { sessionId: deliveredId, done };
      } catch (error) {
        // An unavailable binding or a Stop can land during admission. Never
        // retry an unavailable turn that already appended its message.
        if (
          error instanceof AutomaticTurnsHeldError ||
          ((!receipt || receipt.refusedBeforeAppend) && driveRefusal())
        ) {
          if (working) {
            permanentAssistantStore.returnToQueue(item.id);
            void emit({ item: { ...item, status: "queued" }, state: "queued" });
          }
          break;
        }
        // Other acquisition failures still consume an attempt as before.
        if (!working) markWorking();
        const message = errorText(error);
        permanentAssistantStore.mark(item.id, "failed", message);
        void emit({
          item: { ...item, status: "failed", error: message },
          state: "failed",
          error: message,
        });
      }
    }
  } finally {
    draining = false;
  }
}

function latestAssistantText(
  messages: DisplayMessage[],
  beforeIds: Set<string>,
): string {
  const message = [...messages]
    .reverse()
    .find((entry) => entry.role === "assistant" && !beforeIds.has(entry.id));
  if (!message)
    return "The Assistant completed the request without a text response.";
  return (
    message.blocks
      .filter(
        (
          block,
        ): block is Extract<
          (typeof message.blocks)[number],
          { kind: "text" }
        > => block.kind === "text",
      )
      .map((block) => block.text)
      .join("\n")
      .trim() || "The Assistant completed the request without a text response."
  );
}

async function emit(delivery: PermanentAssistantDelivery): Promise<void> {
  await Promise.all(
    [...listeners].map(async (listener) => {
      try {
        await listener(delivery);
      } catch (error) {
        console.warn(
          "[permanent-assistant] delivery listener failed:",
          errorText(error),
        );
      }
    }),
  );
}
