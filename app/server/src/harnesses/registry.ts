/**
 * The one place that knows which engine holds a session: it routes our session
 * id to the pi or Claude SDK store, lists what both hold resident, and wires
 * both stores to the hub's behaviour (`docs/agent-harnesses.md`). App code asks
 * here instead of dispatching on a harness id itself.
 */
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { rm } from "node:fs/promises";
import {
  isHarness,
  savedHarnessDriveRefusal,
  type AgentType,
  type Harness,
  type SavedHarness,
} from "@assistant/shared";
import { assertSessionDrive, sessionDriveRefusal } from "./sessionDrive.ts";
import { claudeSdkStore } from "../claudeSdk/claudeSdkStore.ts";
import { sessionStore } from "../db/sessionStore.ts";
import { activeEngine } from "./activeEngine.ts";
import {
  engineSwitchRefusal,
  isSwitchingEngines,
} from "./engineSwitchFence.ts";
import {
  SessionHeldElsewhereError,
  type HarnessHost,
  type LiveSession,
} from "../harness.ts";
import { PiSessionDeletedError, piStore } from "../piSdk/piStore.ts";
import {
  canonicalPiSessionPath,
  CLAUDE_SDK_STORE_DIR,
} from "../sessionStorage.ts";
import { sessionRefFile } from "./storage.ts";
import { piSessionFile } from "../piSessionFile.ts";
import { withCheckedCheckout } from "../worktrees/sessionCwd.ts";
import { CWD } from "../config.ts";
import { readClaudeSdkRecordCwd } from "../claudeSdk/claudeSdkRecords.ts";
import { removeClaudeSessionFromAllProfiles } from "../claudeSdk/profileSessionStore.ts";
import { readSessionHeaderCwd } from "../piSdk/sessionOpen.ts";
import { piInterruptedTurn } from "../piSdk/interruptedTurn.ts";
import { claudeInterruptedTurn } from "../claudeSdk/interruptedTurn.ts";
import type { InterruptedTurnEvidence } from "../interruptedTurnEvidence.ts";

/** A stored session as a lifecycle change names it. */
interface SessionRef {
  id: string;
  agentType: AgentType;
  /**
   * pi's transcript, which its rename and removal go through. Only pi reads
   * it: a Claude ref carries its id here, never a path to remove.
   */
  file?: string | undefined;
}

/** One engine's sessions, as the registry routes to them. */
interface HarnessSessions {
  /** Every session the engine holds resident. */
  list(): LiveSession[];
  /** The resident session with our id, from memory only. */
  get(id: string): LiveSession | undefined;
  /** The same, its idle clock restarted for a caller about to drive it. */
  getForDrive(id: string): LiveSession | undefined;
  /**
   * Whether the engine can reopen the session from disk without a metadata row.
   * Asked only after residency and the row, so it may also answer for those.
   */
  storedWithoutRow(id: string): boolean;
  /**
   * Whether anything the engine could still reopen holds the id on disk,
   * reopenable by id or not (a legacy pi transcript a continuation reopens by
   * file): what decides that the id is the engine's.
   */
  holdsOnDisk(id: string): boolean;
  /**
   * Make the engine ask `check` before it registers an id, after its open's
   * last await, and refuse with the error it answers.
   */
  setRegistrationCheck(
    check: (id: string, forSwitch: boolean) => Error | undefined,
  ): void;
  /** Open the session from disk as the persona its row names. */
  open(id: string, agentType: AgentType): Promise<LiveSession | undefined>;
  /** Stored execution directory, without acquiring an engine. */
  cwd(id: string): string | undefined;
  /** Persist a new title, which also marks auto-naming done. */
  rename(ref: SessionRef, title: string): Promise<void>;
  /** The persona a session found on disk without a row is opened as. */
  rowlessAgentType: AgentType;
  /**
   * Why a session the engine has on disk cannot be opened, for a caller that
   * has to tell the reader; undefined when it can be, or when there is none.
   */
  unopenable(id: string): string | undefined;
  /**
   * Dispose the session and delete what the engine stored for it: awaited for
   * pi's transcript; Claude removes its native transcript in the background.
   */
  remove(ref: SessionRef): Promise<void>;
  /**
   * What the engine's own history holds of a turn that started at `since` and
   * that the server died inside; undefined when it cannot tell.
   */
  interruptedTurn(
    id: string,
    since: number,
  ): InterruptedTurnEvidence | undefined;
}

const sessions: Record<Harness, HarnessSessions> = {
  pi: {
    list: () => piStore.list(),
    get: (id) => piStore.getLiveById(id),
    getForDrive: (id) => piStore.getForDrive(id),
    // Recovery for pi transcripts that predate a valid metadata row.
    storedWithoutRow: (id) => existsSync(canonicalPiSessionPath(id)),
    holdsOnDisk: (id) => piStore.hasTranscript(id),
    setRegistrationCheck: (check) => piStore.setRegistrationCheck(check),
    // The pi session reopens from its canonical native path, derived from the
    // id, which also guards the open. A reopen the delete beat to registration
    // is a session that no longer exists, not a failure.
    open: (id, agentType) =>
      piStore.acquireByRecordId(id, agentType).catch((err: unknown) => {
        if (err instanceof PiSessionDeletedError) return undefined;
        throw err;
      }),
    cwd: (id) => readSessionHeaderCwd(piSessionFile(id)) ?? CWD,
    // Transcripts that predate a valid row are developer coding sessions.
    rowlessAgentType: "developer",
    unopenable: () => undefined,
    rename: ({ id, agentType, file }, title) =>
      piStore.renameSession(agentType, file ?? "", id, title),
    remove: async ({ id, file }) => {
      piStore.evict(id);
      if (file) await rm(file, { force: true }).catch(() => {});
    },
    interruptedTurn: (id, since) => piInterruptedTurn(id, since),
  },
  "claude-sdk": {
    list: () => claudeSdkStore.list(),
    get: (id) => claudeSdkStore.get(id),
    getForDrive: (id) => claudeSdkStore.getForDrive(id),
    storedWithoutRow: (id) => claudeSdkStore.exists(id),
    holdsOnDisk: (id) => claudeSdkStore.exists(id),
    setRegistrationCheck: (check) => claudeSdkStore.setRegistrationCheck(check),
    // Rehydrated on the account its record names, else the protected default
    // where the install has one, in the cwd of its own worktree check,
    // acquired in the continuation that compared it.
    open: async (id) =>
      withCheckedCheckout(id, undefined, (checkout) => {
        assertSessionDrive(id);
        return claudeSdkStore.acquire(id, {}, checkout);
      }),
    cwd: (id) => {
      const stat = statSync(join(CLAUDE_SDK_STORE_DIR, `${id}.json`), {
        throwIfNoEntry: false,
      });
      // A large legacy record includes its provider timeline. Unknown is safer
      // than parsing that on a view path or giving a PA natives in an old cwd.
      if (!stat || stat.size > 64 * 1024) return undefined;
      return readClaudeSdkRecordCwd(CLAUDE_SDK_STORE_DIR, id) ?? CWD;
    },
    // Records that predate the id registry or lost their metadata.
    rowlessAgentType: "workshop",
    unopenable: (id) =>
      claudeSdkStore.exists(id)
        ? (claudeSdkStore.unreadableRecord(id) ??
          "it has no session metadata to show it from.")
        : undefined,
    // Persisted with the session's record, which is opened for it; a session
    // without one is not renamed into existence.
    rename: async ({ id }, title) => {
      if (!claudeSdkStore.exists(id)) throw new Error("session not found.");
      const session =
        claudeSdkStore.get(id) ??
        (await withCheckedCheckout(id, undefined, (checkout) => {
          assertSessionDrive(id);
          return claudeSdkStore.acquire(id, {}, checkout);
        }));
      assertSessionDrive(id);
      session.setTitle(title);
    },
    // Tombstones the id and deletes its record and native transcript.
    remove: async ({ id }) => claudeSdkStore.remove(id),
    // The row holds the live binding; failover moves the history with it.
    interruptedTurn: (id, since) =>
      claudeInterruptedTurn(
        id,
        since,
        sessionStore.get(id)?.credentialProfileId,
      ),
  },
};

/**
 * Every engine, pi first as the session list and every fan-out have always
 * run; derived from the entries, so a new engine cannot be skipped.
 */
const HARNESS_ORDER = Object.keys(sessions) as Harness[];

/**
 * Who opens a session without a metadata row: a Claude record first, as it
 * always has been, then the rest; when both have the id on disk, Claude's
 * record wins.
 */
const ROWLESS_ORDER: readonly Harness[] = [
  "claude-sdk",
  ...HARNESS_ORDER.filter((harness) => harness !== "claude-sdk"),
];

/** The engine other than `harness` that holds `id` resident, if any. */
function residentElsewhere(id: string, harness: Harness): Harness | undefined {
  return HARNESS_ORDER.find(
    (other) => other !== harness && sessions[other].get(id) !== undefined,
  );
}

/**
 * Why `harness` may not register `id` now; undefined when it may. An id
 * belongs to one engine, so a store never registers one the other holds
 * resident, nor a deleted one. Outside a switch's own open it also never
 * registers one a switch is moving (busy: the caller retries once the fence
 * lifts) or one whose active binding names the other engine: an acquisition
 * that chose its engine before a switch must not reopen the engine the
 * session left. Stores ask after their open's last await.
 */
function registrationRefusal(
  id: string,
  harness: Harness,
  forSwitch: boolean,
): Error | undefined {
  const row = sessionStore.getIncludingDeleted(id);
  if (row?.deletedAt !== undefined)
    return new Error(`Session ${id} was deleted; it cannot be opened.`);
  const bound = row && activeEngine(row).harness;
  const refusal = bound && savedHarnessDriveRefusal(bound);
  if (refusal) return new Error(refusal);
  if (residentElsewhere(id, harness)) return new SessionHeldElsewhereError(id);
  if (forSwitch) return undefined;
  if (isSwitchingEngines(id)) return engineSwitchRefusal(id);
  return bound !== undefined && bound !== harness
    ? new SessionHeldElsewhereError(id)
    : undefined;
}

/**
 * The harness of a stored session's active engine binding, from its metadata
 * row (whose binding columns are that binding's projection); undefined without
 * a row.
 */
function boundEngine(id: string): SavedHarness | undefined {
  const row = sessionStore.get(id);
  return row ? activeEngine(row).harness : undefined;
}

function engineOf(id: string): SavedHarness | undefined {
  return (
    boundEngine(id) ??
    ROWLESS_ORDER.find((harness) => sessions[harness].storedWithoutRow(id))
  );
}

function residentInMemory(id: string): LiveSession | undefined {
  // Mid-switch neither engine holds it for anyone else (`engineSwitchFence.ts`).
  if (isSwitchingEngines(id)) return undefined;
  for (const harness of HARNESS_ORDER) {
    const session = sessions[harness].get(id);
    if (session) return session;
  }
  return undefined;
}

/** What a browser runtime's listing says about the session that owns it. */
interface BrowserRuntimeOwner {
  agentKind: LiveSession["agentType"];
  agentStatus: "running" | "idle";
  sessionFile?: string;
  sessionTitle?: string;
}

export const harnessRegistry = {
  /** Wire both stores to the hub, and to each other's residency. */
  setHost(host: HarnessHost): void {
    piStore.setHost(host);
    // Registration is the last word on ownership: neither store takes an id
    // the other holds or a switch is moving, whichever path asks.
    for (const harness of HARNESS_ORDER)
      sessions[harness].setRegistrationCheck((id, forSwitch) =>
        registrationRefusal(id, harness, forSwitch),
      );
    // A Claude session created, updated or removed changes the list, and may
    // unblock a queued dev reload (its turn just finished).
    claudeSdkStore.setOnChange((sessionId) => {
      host.sessionRowsChanged([sessionId]);
      host.checkPendingReload();
    });
    claudeSdkStore.setStateBuilder((sessionId, facts) =>
      host.buildSessionState(sessionId, facts),
    );
  },

  /** Every session resident in memory, across both engines. */
  resident(): LiveSession[] {
    return HARNESS_ORDER.flatMap((harness) => sessions[harness].list());
  },

  /**
   * The engine other than `harness` that already holds `id`: resident, on
   * record, or, without a row, on disk as anything an engine could still
   * reopen, by id or by file; undefined when `harness` may bring it live. An
   * id belongs to one engine: a client-supplied id is checked here before
   * anything is created for it, which is what lets {@link residentById} answer
   * from memory alone. `onDisk: false` skips the disk scan for an id the
   * server minted, which no transcript can hold.
   */
  otherHolder(
    id: string,
    harness: Harness,
    { onDisk = true }: { onDisk?: boolean } = {},
  ): SavedHarness | undefined {
    const bound = boundEngine(id);
    if (bound && !isHarness(bound)) return bound;
    const resident = residentElsewhere(id, harness);
    if (resident) return resident;
    if (bound) return bound !== harness ? bound : undefined;
    if (!onDisk) return undefined;
    // Without a row, the disk decides as `acquireById` would: Claude's record
    // first.
    const holder = ROWLESS_ORDER.find((other) =>
      sessions[other].holdsOnDisk(id),
    );
    return holder !== harness ? holder : undefined;
  },

  /**
   * The engine that owns a stored session: its active binding's harness
   * (`docs/session-runtime-switching.md` "Engine bindings"), or for a session
   * without a row the engine that has it on disk. Reads the row and the disk
   * only; opens nothing.
   */
  engineOf,

  /**
   * The resident session for our id, without loading or reopening anything
   * and without reading the metadata row: what a message for its viewers
   * needs. Ids are unique across engines ({@link otherHolder}).
   */
  residentById(id: string): LiveSession | undefined {
    return residentInMemory(id);
  },

  /**
   * What the agent's own history holds of a turn the server died inside: the
   * engine of the session's active binding answers. Undefined when there is no row
   * or the engine cannot tell. Reads files only; opens no harness.
   */
  interruptedTurn(
    id: string,
    since: number,
  ): InterruptedTurnEvidence | undefined {
    const harness = boundEngine(id);
    return harness && isHarness(harness)
      ? sessions[harness].interruptedTurn(id, since)
      : undefined;
  },

  /** Probe cwd before opening, so a singleton can retire an unusable session. */
  cwdForSession(id: string): string | undefined {
    if (sessionDriveRefusal(id)) return undefined;
    const resident = residentInMemory(id);
    if (resident) return resident.commitWorkflowContext().cwd ?? CWD;
    const holder = engineOf(id);
    return holder && isHarness(holder) ? sessions[holder].cwd(id) : undefined;
  },

  /**
   * The session for our id, opening it from disk when it is not resident: the
   * one id-only entry point. A resident session gets a full idle grace first,
   * since the caller is about to drive it. Otherwise the metadata row names the
   * engine that opens it; a session without one is opened by the engine that
   * has it on disk (a pi transcript as a developer session, the persona those
   * predate the row for). Undefined when nothing holds the session or the row
   * is tombstoned, or when a pi session has no transcript to reopen from.
   * Throws `SessionSwitchingEnginesError` (busy) while the session switches
   * engines.
   */
  async acquireById(id: string): Promise<LiveSession | undefined> {
    // Busy, not absent: the caller tries again once the switch lifts its fence.
    if (isSwitchingEngines(id)) throw engineSwitchRefusal(id);
    const record = sessionStore.getIncludingDeleted(id);
    // A deleted session stays deleted; unavailable ownership also precedes residency.
    if (record?.deletedAt !== undefined) return undefined;
    const harness = record && activeEngine(record).harness;
    if (harness && !isHarness(harness))
      throw new Error(savedHarnessDriveRefusal(harness));
    // A fresh pi session may be resident before its first prompt creates a
    // transcript or metadata row, so a singleton or system session can be
    // viewed as soon as it is created.
    for (const harness of HARNESS_ORDER) {
      const resident = sessions[harness].getForDrive(id);
      if (resident) return resident;
    }
    const holder =
      harness ??
      ROWLESS_ORDER.find((engine) => sessions[engine].storedWithoutRow(id));
    if (!holder) return undefined;
    const driver = await sessions[holder].open(
      id,
      record?.agentType ?? "developer",
    );
    assertSessionDrive(id);
    return driver;
  },

  /**
   * Retitle a stored session in whichever engine holds it. The caller
   * broadcasts the list: pi's rename does not.
   */
  async rename(
    ref: SessionRef & { harness: Harness },
    title: string,
  ): Promise<void> {
    const trimmed = title.trim();
    if (!trimmed) throw new Error("Session title cannot be empty.");
    if (trimmed.length > 120)
      throw new Error("Session title must be 120 characters or fewer.");
    assertSessionDrive(ref.id);
    await sessions[ref.harness].rename(ref, trimmed);
  },

  /**
   * Take a deleted session out of whichever engine holds it: dispose it and
   * delete what it stored (Claude's native transcript in the background).
   * Every other engine tombstones it and deletes its data too (an earlier
   * binding's, or a switch's still uncommitted target), and every
   * Claude native session any binding named is swept from every profile
   * (`docs/session-runtime-switching.md`: old native data stays until the
   * session is deleted). Everything harness-neutral about a delete is the
   * caller's.
   */
  async remove(ref: SessionRef & { harness: Harness }): Promise<void> {
    // Read before the engine's removal: a tombstoned row keeps its bindings,
    // but nothing here should depend on that ordering.
    assertSessionDrive(ref.id);
    const bound = sessionStore.bindings(ref.id);
    await sessions[ref.harness].remove(ref);
    // EVERY other engine, not only those a committed binding names: a switch
    // in flight has the session open on an engine no binding names yet, and
    // its abandon must find it tombstoned there, not persist it back.
    const others = HARNESS_ORDER.filter((harness) => harness !== ref.harness);
    await Promise.all(
      others.map((harness) =>
        sessions[harness].remove({
          id: ref.id,
          agentType: ref.agentType,
          file: sessionRefFile({ harness, sessionId: ref.id }),
        }),
      ),
    );
    await Promise.all(
      bound.flatMap((binding) =>
        binding.harness === "claude-sdk" && binding.nativeSessionId
          ? [
              removeClaudeSessionFromAllProfiles(
                binding.nativeSessionId,
                binding.credentialProfileId,
              ).catch(() => {
                console.warn(
                  "[delete] An earlier Claude binding's transcript sweep failed.",
                );
              }),
            ]
          : [],
      ),
    );
  },

  /**
   * A session the engines have on disk without a metadata row, as a lifecycle
   * change names it: the engine that would open it ({@link acquireById}'s
   * order), its persona and its ref `file`. Undefined when none has it.
   */
  rowlessRef(
    id: string,
  ): { harness: Harness; agentType: AgentType; file: string } | undefined {
    const harness = ROWLESS_ORDER.find((engine) =>
      sessions[engine].storedWithoutRow(id),
    );
    return harness
      ? {
          harness,
          agentType: sessions[harness].rowlessAgentType,
          file: sessionRefFile({ harness, sessionId: id }),
        }
      : undefined;
  },

  /**
   * Why a session its engine has on disk cannot be opened, so a reader is told
   * instead of shown nothing. May throw while reading the record.
   */
  unopenableReason(harness: SavedHarness, id: string): string | undefined {
    return isHarness(harness) ? sessions[harness].unopenable(id) : undefined;
  },

  /**
   * Reopen a session from pi's transcript `file`, reusing it when it is already
   * resident: what a post-reload continuation names. Only pi reopens by file.
   */
  reopenTranscript(agentType: AgentType, file: string): Promise<LiveSession> {
    return piStore.acquireExisting(agentType, file);
  },

  /**
   * An image a session's transcript carries, as raw bytes, from its live branch
   * or a cold reopen. Only pi keeps images in its transcript.
   */
  transcriptImage(
    agentType: AgentType,
    sessionId: string,
    entryId: string,
    imageIndex: number,
  ): Promise<{ data: Buffer; mimeType: string } | undefined> {
    return sessionDriveRefusal(sessionId)
      ? Promise.resolve(undefined)
      : piStore.resolvePiImage(agentType, sessionId, entryId, imageIndex);
  },

  /** The resident session that owns a browser runtime, as its listing shows it. */
  browserRuntimeOwner(sessionId: string): BrowserRuntimeOwner | undefined {
    if (sessionDriveRefusal(sessionId)) return undefined;
    const session = residentInMemory(sessionId);
    if (!session) return undefined;
    const { sessionFile, sessionTitle } = session;
    return {
      agentKind: session.agentType,
      agentStatus: session.isRunning ? "running" : "idle",
      ...(sessionFile !== undefined ? { sessionFile } : {}),
      ...(sessionTitle !== undefined ? { sessionTitle } : {}),
    };
  },
};
