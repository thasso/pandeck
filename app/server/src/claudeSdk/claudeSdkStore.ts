/**
 * Persistence + registry for in-process Claude-SDK sessions.
 *
 * Claude-SDK sessions own the conversation and persist their record under
 * `DATA_DIR/claude-sdk/` — small metadata plus an append-only timeline log, in
 * the format `claudeSdkRecords.ts` owns — which is rehydrated on acquire. A
 * persist writes only the entries the log does not hold yet. Deleted ids are
 * tombstoned so a late event can't resurrect a removed session.
 */
import { getSettings } from "../settings.ts";
import { permanentAssistantProfileInstructions } from "../permanentAssistantProfile.ts";
import { randomUUID } from "node:crypto";
import {
  type AgentType,
  DEFAULT_SESSION_SCOPE,
  type SessionForkOrigin,
  type SessionMode,
  type SessionScope,
} from "@assistant/shared";
import { CWD } from "../config.ts";
import { CLAUDE_SDK_STORE_DIR } from "../sessionStorage.ts";
import { ClaudeSdkSession } from "./ClaudeSdkSession.ts";
import { buildRealClaudeSdkSeam, type ClaudeSdkSeam } from "./sdkSeam.ts";
import { sessionRuntime } from "../session/runtimeInstance.ts";
import {
  sessionStore,
  type ScheduledSessionClaim,
  type SessionUsageTotals,
} from "../db/sessionStore.ts";
import type { UsageCounters } from "../db/sessionEngineBinding.ts";
import { sourceRequiresEnterprise } from "../sessionEnterprise.ts";
import {
  type CheckedCheckout,
  CheckoutEdgeChangedError,
  withCheckedCheckout,
  worktreeCwdForSession,
} from "../worktrees/sessionCwd.ts";
import {
  claudeForkSourceStore,
  claudeProfileSessionStore,
  removeClaudeSessionFromAllProfiles,
} from "./profileSessionStore.ts";
import { SessionSettlingError, type HarnessHost } from "../harness.ts";
import { wakeSessionDelivery } from "../deliveryWake.ts";
import { hasToolGroupSession } from "../mcp/toolGroups/registry.ts";
import {
  credentialProfileById,
  legacyDefaultProfileId,
} from "../credentialProfiles.ts";
import { sessionSkills } from "../sessionSkills.ts";
import { freezeSessionAgent, sessionAgent } from "../agents/sessionAgent.ts";
import {
  claudeSdkEntryFigures,
  claudeSdkRecordPresent,
  ClaudeSdkRecordReadError,
  readClaudeSdkRecord,
  readClaudeSdkRecordMeta,
  removeClaudeSdkRecord,
  writeClaudeSdkRecord,
  ClaudeSdkRecordWriteError,
  type ClaudeSdkEntryFigures,
  type ClaudeSdkLogCursor,
  type ClaudeSdkRecordMeta,
} from "./claudeSdkRecords.ts";

const STORE_DIR = CLAUDE_SDK_STORE_DIR;

/** What a caller acquiring a Claude session may ask for; a record beats it. */
interface ClaudeAcquireOptions {
  createdAt?: number;
  modelId?: string;
  thinkingLevel?: string;
  mode?: string;
  agentType?: AgentType;
  cwd?: string;
  additionalSystemPrompt?: string;
  credentialProfileId?: string;
  requiresEnterprise?: boolean;
  /**
   * Whose session this is, declared by the CREATING caller: it is persisted
   * before the session enters the live map, because the session list treats
   * a live session with no row as the user's.
   */
  scope?: SessionScope;
  /**
   * A scheduled creation's claim (`sessionStore.claimScope`): admitted, then
   * its complete row and link committed, before the session is registered.
   */
  scheduled?: ScheduledSessionClaim;
  /** Creation only: the title of a session with neither binding nor record. */
  title?: string;
}

/**
 * The engine binding a harness switch opens a session on
 * (`docs/session-runtime-switching.md`). Every field is the SESSION's or the
 * binding's own, so nothing an earlier Claude binding left in the record
 * decides it.
 */
export interface ClaudeSwitchBinding {
  /** The binding the switch's commit starts, which the session writes as. */
  bindingSeq: number;
  model: string;
  thinkingLevel: string;
  credentialProfileId: string;
  /** The native session a return resumes; undefined starts a fresh one. */
  providerSessionId: string | undefined;
  agentType: AgentType;
  mode: SessionMode;
  title: string;
  createdAt: number;
  /** Where a fresh session runs when the session has no worktree edge. */
  cwd?: string;
}

/**
 * What the session's active binding says Claude runs it on, when that binding
 * is Claude's: on reopen it beats the record, which may still hold an earlier
 * Claude binding's values. `switched` is a binding a harness switch started,
 * whose native session is the binding's own (none until its first query);
 * a first binding keeps the record's native id, learned before the row's.
 */
function boundClaudeFields(id: string):
  | {
      model: string | undefined;
      thinkingLevel: string | undefined;
      providerSessionId: string | undefined;
      switched: boolean;
    }
  | undefined {
  const active = sessionStore.activeBinding(id);
  if (active?.harness !== "claude-sdk") return undefined;
  return {
    model: active.model,
    thinkingLevel: active.thinkingLevel,
    providerSessionId: active.nativeSessionId,
    switched: active.seq > 1,
  };
}

/**
 * The record's running native usage total as session usage totals; undefined
 * when the record reports none. Turn counts are the record's own entries'.
 */
function nativeUsageTotals(
  record: ClaudeSdkRecordMeta,
  figures: ClaudeSdkEntryFigures,
): SessionUsageTotals | undefined {
  const usage = record.usage;
  if (!usage) return undefined;
  return {
    inputTokens: usage.input,
    outputTokens: usage.output,
    cacheReadTokens: usage.cacheRead,
    cacheWriteTokens: usage.cacheWrite,
    reasoningTokens: 0,
    totalTokens:
      usage.input + usage.output + usage.cacheRead + usage.cacheWrite,
    costMicros: Math.round(usage.cost * 1_000_000),
    currency: "USD",
    // Runs that actually reported usage — what the accumulated totals cover.
    usageTurns: figures.usageTurns,
    assistantTurns: figures.assistantTurns,
    ...(usage.contextTokens !== undefined
      ? { contextTokens: usage.contextTokens }
      : {}),
    ...(usage.contextWindow !== undefined
      ? { contextWindow: usage.contextWindow }
      : {}),
    usageSource: "provider_reported",
    updatedAt: record.updatedAt,
  };
}

class ClaudeSdkSessionStore {
  private sessions = new Map<string, ClaudeSdkSession>();
  private deleted = new Set<string>();
  /**
   * Why an id may not register here now (`harnessRegistry`): another engine
   * holds it, a switch is moving it, it is deleted. `forSwitch` is the
   * switch's own open, which the fence admits.
   */
  private registrationRefusal: (
    id: string,
    forSwitch: boolean,
  ) => Error | undefined = () => undefined;
  /**
   * Sessions a switch could not release only because work of their own was
   * still finishing (the naming agent); delivery is woken once they settle.
   */
  private wakeWhenSettled = new Set<string>();
  /**
   * The engine binding each instance runs (`seq`), named on its row writes:
   * one for a binding that is not the active one is foreign
   * (`docs/session-runtime-switching.md` "Engine bindings").
   */
  private readonly bindingSeqs = new WeakMap<ClaudeSdkSession, number>();
  /** Where each live session's next persist continues its timeline log. */
  private logs = new Map<string, ClaudeSdkLogCursor>();
  /** Lazily-built real seam, shared by every live session. */
  private seamPromise: Promise<ClaudeSdkSeam> | undefined;
  private onChange: (sessionId: string) => void = () => {};
  private buildSessionState: HarnessHost["buildSessionState"] | undefined;

  setOnChange(cb: (sessionId: string) => void): void {
    this.onChange = cb;
  }

  /** How to tell an id another engine holds resident (`harnessRegistry`). */
  setRegistrationCheck(
    check: (id: string, forSwitch: boolean) => Error | undefined,
  ): void {
    this.registrationRefusal = check;
  }

  setStateBuilder(cb: HarnessHost["buildSessionState"]): void {
    this.buildSessionState = cb;
    for (const session of this.sessions.values())
      session.buildSessionState = cb;
  }

  private requireStateBuilder(): HarnessHost["buildSessionState"] {
    if (!this.buildSessionState)
      throw new Error(
        "ClaudeSdkSessionStore host is not wired; call setStateBuilder() before acquiring a session.",
      );
    return this.buildSessionState;
  }

  /** Inject a fake seam (tests only); defaults to the real installed SDK. */
  setSeam(factory: () => Promise<ClaudeSdkSeam>): void {
    this.seamPromise = factory();
  }

  private seam(): Promise<ClaudeSdkSeam> {
    if (!this.seamPromise) this.seamPromise = buildRealClaudeSdkSeam();
    return this.seamPromise;
  }

  get(id: string): ClaudeSdkSession | undefined {
    return this.sessions.get(id);
  }

  /**
   * The live session for a caller about to DRIVE it, with its idle clock
   * restarted so it is not released between this answer and the prompt. `get`
   * is for readers, and restarts nothing: a broadcast is not activity.
   */
  getForDrive(id: string): ClaudeSdkSession | undefined {
    const session = this.sessions.get(id);
    session?.armIdleIfUnviewed();
    return session;
  }

  /**
   * True when an id is a live or persisted Claude-SDK session. It reads
   * nothing and never throws: a record that is present but unreadable counts,
   * so routing sends the id here and ACQUIRING it fails with the read error
   * ({@link unreadableRecord}) — never starting a fresh session over it, and
   * never breaking a caller that only asked where the id belongs.
   */
  exists(id: string): boolean {
    if (this.sessions.has(id)) return true;
    if (this.deleted.has(id)) return false;
    return claudeSdkRecordPresent(STORE_DIR, id);
  }

  /**
   * Why a present, non-live record cannot be read, for a caller that has to
   * tell the reader; undefined when it can be (or there is none). Reads the
   * WHOLE record, timeline included — metadata can be sound while its log is
   * not — so it belongs on an exceptional path only, never a view or list.
   */
  unreadableRecord(id: string): string | undefined {
    if (this.sessions.has(id) || this.deleted.has(id)) return undefined;
    try {
      readClaudeSdkRecord(STORE_DIR, id);
      return undefined;
    } catch (err) {
      if (err instanceof ClaudeSdkRecordReadError) return err.message;
      throw err;
    }
  }

  list(): ClaudeSdkSession[] {
    return [...this.sessions.values()];
  }

  /**
   * Get or create a live session for `id`, rehydrating a persisted record if one
   * exists on disk. The hub calls this when a connection loads/creates a session.
   */
  acquire(
    id: string,
    opts: ClaudeAcquireOptions = {},
    /**
     * The construction's own check of the session's worktree, taken right
     * before this call in the caller's continuation; the cwd comes from it.
     * Without one the cache answers, and an unverified checkout throws.
     */
    checkout?: CheckedCheckout,
  ): ClaudeSdkSession {
    const existing = this.getForDrive(id);
    if (existing) return existing;
    return this.open(id, opts, checkout, undefined);
  }

  /**
   * Open `id` on the binding a harness switch chose, after the engine it
   * leaves has released it. A return finds the record an earlier Claude
   * binding left; its timeline stays, but the binding's model, effort,
   * account and native session and the session's own mode, title and
   * creation time win over what that record says. Never reuses a resident
   * session: a switch to Claude starts from a session Claude does not hold.
   */
  openForBinding(
    id: string,
    binding: ClaudeSwitchBinding,
    checkout?: CheckedCheckout,
  ): ClaudeSdkSession {
    if (this.sessions.has(id))
      throw new Error(`Session ${id} is already open on Claude.`);
    // The session's stored scope, so the claim confirms it rather than
    // contradicting an agent- or workflow-scoped session.
    const scope = sessionStore.get(id)?.scope;
    // The permanent assistant's profile suffix comes from settings at every
    // open, as pi reads it, so both engines render the same one.
    const additionalSystemPrompt =
      binding.agentType === "personal-assistant"
        ? permanentAssistantProfileInstructions(
            getSettings().permanentAssistant,
          )
        : undefined;
    return this.open(
      id,
      {
        agentType: binding.agentType,
        ...(additionalSystemPrompt !== undefined
          ? { additionalSystemPrompt }
          : {}),
        ...(scope ? { scope } : {}),
        ...(binding.cwd !== undefined ? { cwd: binding.cwd } : {}),
      },
      checkout,
      binding,
    );
  }

  private open(
    id: string,
    opts: ClaudeAcquireOptions,
    checkout: CheckedCheckout | undefined,
    binding: ClaudeSwitchBinding | undefined,
  ): ClaudeSdkSession {
    // An id belongs to one engine: one pi holds resident, one a switch is
    // moving, one whose binding names pi, or one whose row is tombstoned is
    // never taken here, whichever caller asks.
    const refused = this.registrationRefusal(id, binding !== undefined);
    if (refused) throw refused;
    const loaded = readClaudeSdkRecord(STORE_DIR, id);
    const record = loaded?.record;
    // The current row binding beats record metadata: a record an earlier
    // Claude binding, or a crash right after a switch committed, left behind
    // must not bring back that binding's model, effort or native session.
    const bound = binding ? undefined : boundClaudeFields(id);
    const modelIdValue =
      binding?.model ?? bound?.model ?? record?.modelId ?? opts.modelId;
    const thinkingLevelValue =
      binding?.thinkingLevel ??
      bound?.thinkingLevel ??
      record?.thinkingLevel ??
      opts.thinkingLevel;
    const modeValue = binding?.mode ?? record?.mode ?? opts.mode;
    const agentTypeValue =
      binding?.agentType ?? record?.agentType ?? opts.agentType;
    const additionalSystemPromptValue = binding
      ? opts.additionalSystemPrompt
      : (record?.additionalSystemPrompt ?? opts.additionalSystemPrompt);
    const cwdValue =
      worktreeCwdForSession(id, checkout) ?? record?.cwd ?? opts.cwd;
    // An unbound session runs as the protected default where the install has
    // one; without it the session has no account and its turns refuse. A
    // switch names its account: the row still projects the engine it leaves.
    const credentialProfileId =
      binding?.credentialProfileId ??
      sessionStore.get(id)?.credentialProfileId ??
      record?.credentialProfileId ??
      opts.credentialProfileId ??
      legacyDefaultProfileId("claude");
    const providerSessionId = binding
      ? binding.providerSessionId
      : bound?.switched
        ? bound.providerSessionId
        : record?.providerSessionId;
    const title = binding ? binding.title : record ? record.title : opts.title;
    const session = new ClaudeSdkSession(id, {
      buildSessionState: this.requireStateBuilder(),
      seam: () => this.seam(),
      createdAt:
        binding?.createdAt ?? record?.createdAt ?? opts.createdAt ?? Date.now(),
      // Restore last activity too: without it every restart back-dates the
      // session to its creation time until the next mutation.
      ...(record?.updatedAt !== undefined
        ? { updatedAt: record?.updatedAt }
        : {}),
      ...(title !== undefined ? { title } : {}),
      ...(providerSessionId !== undefined ? { providerSessionId } : {}),
      ...(record?.entries !== undefined ? { entries: record?.entries } : {}),
      ...(record?.forkOrigin !== undefined
        ? { forkOrigin: record?.forkOrigin }
        : {}),
      ...(record?.forkAutoRenamePending !== undefined
        ? { forkAutoRenamePending: record?.forkAutoRenamePending }
        : {}),
      ...(modelIdValue !== undefined ? { modelId: modelIdValue } : {}),
      ...(thinkingLevelValue !== undefined
        ? { thinkingLevel: thinkingLevelValue }
        : {}),
      // The persisted mode WINS over whatever the client asked to start in: a
      // reopened session resumes the mode it was left in, and a stale client
      // cannot silently re-enable file writes on a session put into Plan.
      ...(modeValue !== undefined ? { mode: modeValue } : {}),
      ...(agentTypeValue !== undefined ? { agentType: agentTypeValue } : {}),
      ...(additionalSystemPromptValue !== undefined
        ? { additionalSystemPrompt: additionalSystemPromptValue }
        : {}),
      // The in_worktree edge is the durable cwd source of truth; the persisted
      // record cwd and the caller's cwd are fallbacks (e.g. pre-link creation).
      ...(cwdValue !== undefined ? { cwd: cwdValue } : {}),
      ...(record?.cwd === CWD ? { persistCwd: true } : {}),
      ...(credentialProfileId !== undefined ? { credentialProfileId } : {}),
      ...(record?.usage !== undefined ? { usage: record?.usage } : {}),
    });
    session.onChange = () => {
      this.onChange(id);
      this.wakeIfSettled(session);
    };
    session.onPersist = () => this.persist(session);
    session.holdBy(() => this.evictIdle(session));
    if (loaded) this.logs.set(id, loaded.cursor);
    else this.logs.delete(id);
    // Scope BEFORE the live map: an id the session list can already see must
    // already be classified, and a claim contradicting the stored scope throws
    // instead of registering the session.
    sessionStore.claimScope({
      id,
      harness: "claude-sdk",
      agentType: record?.agentType ?? opts.agentType ?? "workshop",
      ...(opts.scope ? { scope: opts.scope } : {}),
      ...(opts.requiresEnterprise ? { requiresEnterprise: true } : {}),
      ...(opts.scheduled ? { scheduled: opts.scheduled } : {}),
    });
    // The active binding, a session's first, or the one a switch's commit
    // starts.
    this.bindingSeqs.set(
      session,
      binding?.bindingSeq ?? sessionStore.activeBinding(id)?.seq ?? 1,
    );
    // Registry sync: record the session's metadata on create (providerSessionId
    // is not known until the first turn ends; persist() fills it in then).
    this.syncRegistry(session);
    this.sessions.set(id, session);
    // Ownership from the first moment: an acquisition nobody views and nothing
    // drives (a rename, a superseded load) idles out like any other.
    session.armIdleIfUnviewed();
    this.onChange(id);
    return session;
  }

  /**
   * Branch a session at `anchor` (a native transcript uuid) into a new one.
   *
   * Three things are cut to the SAME point, in this order: the native
   * transcript (by the SDK, which copies it under fresh uuids and leaves the
   * source untouched), the app-owned runtime log, and the session record. The
   * runtime log is authoritative — it is what the transport renders and what
   * later fork anchors are read from — so the record's entries are DERIVED from
   * the forked log rather than sliced separately, which is also why
   * `keepThroughEntryId` is a runtime log entry id (the only id a client holds).
   *
   * For an edit-and-retry fork the caller passes the entry BEFORE the edited
   * prompt, so that prompt is dropped from every copy and can be re-sent.
   *
   * The child inherits the parent's execution context: effective cwd, model,
   * thinking level, mode, persona, credential profile and system-prompt suffix.
   */
  async forkSession(
    sourceId: string,
    opts: {
      anchor: string;
      keepThroughEntryId: string;
      forkOrigin: SessionForkOrigin;
      /** The owner's captured edge. Present `undefined` expects no edge. */
      expectedWorktreeId?: string | undefined;
      /** The parent checkout was removed, so the child starts in the app CWD. */
      unlinked?: boolean;
      /**
       * The Claude engine binding to cut, for a session that switched
       * engines: its native session, account, model and effort, in place of
       * the record's and the row's, which describe the latest Claude binding
       * and the active one.
       */
      binding?: {
        nativeSessionId?: string;
        credentialProfileId?: string;
        modelId?: string;
        thinkingLevel?: string;
      };
    },
  ): Promise<ClaudeSdkSession> {
    this.requireStateBuilder();
    const source = this.sessions.get(sourceId);
    if (source?.isRunning)
      throw new Error("Cannot fork a session while it is streaming.");
    const stored = this.deleted.has(sourceId)
      ? undefined
      : (source?.toRecordMeta() ??
        readClaudeSdkRecordMeta(STORE_DIR, sourceId)?.meta);
    const cut = opts.binding;
    const record = stored && {
      ...stored,
      ...(cut?.nativeSessionId
        ? { providerSessionId: cut.nativeSessionId }
        : {}),
      ...(cut?.modelId ? { modelId: cut.modelId } : {}),
      ...(cut?.thinkingLevel ? { thinkingLevel: cut.thinkingLevel } : {}),
    };
    if (!record) throw new Error("Cannot fork: session is not available.");
    if (!record.providerSessionId)
      throw new Error("Cannot fork: this session has never run.");

    const agentType = record.agentType ?? "workshop";
    const sourceMeta = sessionStore.getIncludingDeleted(sourceId);
    const requiresEnterprise = sourceRequiresEnterprise([sourceId]);
    const credentialProfileId = cut
      ? (cut.credentialProfileId ?? record.credentialProfileId)
      : (sourceMeta?.credentialProfileId ?? record.credentialProfileId);
    const ensureEnterpriseAccount = () => {
      if (
        requiresEnterprise &&
        (!credentialProfileId ||
          !credentialProfileById(credentialProfileId)?.enterprise)
      ) {
        throw new Error(
          "This session requires an enterprise account. Select an account marked as enterprise.",
        );
      }
    };
    ensureEnterpriseAccount();
    // A legacy parent freezes at this first post-upgrade runtime start. The
    // child receives that exact list even if settings move while it is created.
    const inheritedSkills = await sessionSkills(sourceId, agentType);
    // A fork continues the parent as the same agent; read now, so an
    // unreadable parent row refuses the fork before anything is cut.
    const inheritedAgent = sessionAgent(sourceId);
    ensureEnterpriseAccount();

    // The child's cwd also sets its native destination project key. The
    // parent's transcript can live under a different key in this profile.
    const cwd = await withCheckedCheckout(sourceId, undefined, (checked) => {
      if (
        "expectedWorktreeId" in opts &&
        checked.worktreeId !== opts.expectedWorktreeId
      )
        throw new CheckoutEdgeChangedError();
      return (
        worktreeCwdForSession(sourceId, checked) ??
        (opts.unlinked ? CWD : (source?.cwd ?? record.cwd ?? CWD))
      );
    });
    const seam = await this.seam();
    if (!seam.forkSession)
      throw new Error(
        "Cannot fork: the Claude SDK build cannot branch sessions.",
      );
    const store = claudeForkSourceStore(
      credentialProfileId,
      record.providerSessionId,
    );
    // Validate OUR side of the cut before the provider's, because the provider's
    // is not undoable: a native fork that no session ends up referencing is an
    // orphan transcript, and PA pinned retention to a decade, so nothing would
    // ever sweep it.
    if (!sessionRuntime.canForkLogAt(sourceId, opts.keepThroughEntryId))
      throw new Error("Cannot fork: selected message is no longer available.");
    // Then cut the native transcript FIRST of the two creations: if the provider
    // cannot cut it (an expired or deleted `.jsonl`), no session exists yet and
    // the error reaches the user instead of leaving a child bound to nothing.
    ensureEnterpriseAccount();
    const forked = await seam.forkSession(record.providerSessionId, {
      upToMessageId: opts.anchor,
      dir: cwd,
      // Resolve the source only within the cut's bound credential profile.
      // The SDK's destination key still controls append and compensation.
      sessionStore: store,
    });

    const id = randomUUID();
    try {
      ensureEnterpriseAccount();
      // Freeze the inherited skill names before the child can run. This is an
      // async seam even with a preset, so recheck the bound account after it.
      await sessionSkills(id, agentType, inheritedSkills);
      ensureEnterpriseAccount();
      // Seed the child's durable log from the parent's, or it would open on an
      // empty transcript while its provider session holds the whole history. The
      // inherited prefix arrives UNANCHORED: the cut above remapped every uuid,
      // so the parent's bindings name nothing in the child's transcript. The
      // child re-anchors through its own turns, and offers no fork point in the
      // inherited part until then.
      const entries = sessionRuntime.forkLog(
        sourceId,
        id,
        opts.keepThroughEntryId,
      );
      if (!entries)
        throw new Error(
          "Cannot fork: selected message is no longer available.",
        );
      if (inheritedAgent) freezeSessionAgent(id, inheritedAgent);

      const session = new ClaudeSdkSession(id, {
        buildSessionState: this.requireStateBuilder(),
        seam: () => this.seam(),
        // Keep the parent's title so the fork is recognizable in the list, but
        // leave auto-naming ARMED: a title alone would mark the child as already
        // named, leaving two identically-titled rows forever — and a parent still
        // on the default title would strand the child there.
        title: record.title,
        forkAutoRenamePending: true,
        providerSessionId: forked.sessionId,
        entries,
        forkOrigin: opts.forkOrigin,
        ...(record.modelId !== undefined ? { modelId: record.modelId } : {}),
        ...(record.thinkingLevel !== undefined
          ? { thinkingLevel: record.thinkingLevel }
          : {}),
        ...(record.mode !== undefined ? { mode: record.mode } : {}),
        ...(record.agentType !== undefined
          ? { agentType: record.agentType }
          : {}),
        ...(record.additionalSystemPrompt !== undefined
          ? { additionalSystemPrompt: record.additionalSystemPrompt }
          : {}),
        cwd,
        // Unlike a default cwd, this is the native destination of the cut.
        ...(opts.unlinked ? { persistCwd: true } : {}),
        ...(credentialProfileId !== undefined ? { credentialProfileId } : {}),
      });
      session.onChange = () => {
        this.onChange(id);
        this.wakeIfSettled(session);
      };
      session.onPersist = () => this.persist(session);
      session.holdBy(() => this.evictIdle(session));
      // A fork INHERITS its parent's scope, and claims it before the live map
      // can hand the child to the session list: forking is not a way for a
      // session outside the user's scope to produce one inside it.
      sessionStore.claimScope({
        id,
        harness: "claude-sdk",
        agentType: record.agentType ?? "workshop",
        scope: sourceMeta?.scope ?? DEFAULT_SESSION_SCOPE,
        ...(requiresEnterprise ? { requiresEnterprise: true } : {}),
      });
      // A fork is a new session: it runs its first binding.
      this.bindingSeqs.set(session, 1);
      this.sessions.set(id, session);
      this.persist(session);
      session.armIdleIfUnviewed();
      this.onChange(id);
      return session;
    } catch (err) {
      // Nothing references the child now, so unwind BOTH sides of the failed
      // creation: drop the half-registered session before reclaiming its native
      // transcript, or the store would keep serving a session whose transcript
      // is gone. The original failure is what the user should see.
      this.sessions.delete(id);
      this.logs.delete(id);
      this.onChange(id);
      await sessionRuntime.disposeSession(id);
      sessionStore.deleteSkills(id);
      try {
        await seam.deleteSession?.(forked.sessionId, {
          dir: cwd,
          sessionStore: store,
        });
      } catch {
        // Best-effort compensation.
      }
      throw err;
    }
  }

  /**
   * Persist a session's current record: its metadata whole, and only the
   * timeline entries its log does not hold yet. A session the store no longer
   * holds (removed, or replaced by a later acquire) writes nothing, or a late
   * persist would put a deleted record back on disk. Answers whether the
   * record on disk now holds the whole session.
   */
  persist(session: ClaudeSdkSession): boolean {
    if (this.sessions.get(session.id) !== session) return false;
    const cursor = this.logs.get(session.id);
    let written = false;
    try {
      this.logs.set(
        session.id,
        writeClaudeSdkRecord(
          STORE_DIR,
          session.toRecordMeta(),
          session.committedTimeline(),
          cursor,
        ),
      );
      written = true;
    } catch (err) {
      // Best-effort; losing the record only drops history across a restart.
      // The error says where the next write must start: re-checking the tail
      // after a failed append, rewriting after a failed rewrite, and unchanged
      // after a refusal to overwrite a log someone else wrote, which is loud.
      if (err instanceof ClaudeSdkRecordWriteError) {
        if (err.next) this.logs.set(session.id, err.next);
        else this.logs.delete(session.id);
        console.error(`[claude-sdk] ${err.message}`);
      } else this.logs.set(session.id, { kind: "rewrite" });
    }
    // Registry sync: keep the metadata row in step with each persisted record
    // (turn end / title change), so native.id (providerSessionId), model, and
    // title are captured once known.
    this.syncRegistry(session);
    return written;
  }

  /**
   * Release an idle session from memory: its idle clock ran out with nobody
   * viewing it and nothing in flight. It has to come back exactly as it left,
   * so it goes only once its record on disk holds everything it does — a final
   * persist, and a session whose write failed stays resident rather than lose
   * what only memory has. Its runtime session goes with it; the next acquire
   * rehydrates both from disk. Answers whether it went.
   */
  private evictIdle(session: ClaudeSdkSession): boolean {
    if (this.sessions.get(session.id) !== session) return false;
    if (!session.isQuiescent || sessionRuntime.isBusy(session.id)) return false;
    if (!this.persist(session)) return false;
    this.sessions.delete(session.id);
    this.logs.delete(session.id);
    // A live row overlays the persisted one (`mergedSessionList`).
    this.onChange(session.id);
    session.dispose();
    void sessionRuntime.releaseHarness(session.id);
    return true;
  }

  /**
   * Release a session a harness switch moves to another engine
   * (`docs/session-runtime-switching.md`). Its process ends first; background
   * work on a retained one refuses with `AccountSwitchBlockedError`, which
   * the switching turn turns into a hold. Then, as for an idle release, it
   * goes only once its record holds everything it does, but the runtime
   * session stays for the next engine (`SessionRuntime.detachHarness`).
   * `admit` is the switching turn's admission, whose reservation is the one
   * thing allowed to keep the session busy. Nothing resident: nothing to do.
   */
  async releaseForSwitch(id: string, admit: () => void): Promise<void> {
    const session = this.sessions.get(id);
    if (!session) return;
    await session.closeForEngineSwitch(admit);
    admit();
    if (this.sessions.get(id) !== session)
      throw new Error("The Claude session was released while it switched.");
    // A browser the agent keeps between turns does not end by itself.
    if (hasToolGroupSession(id))
      throw new Error(
        "The Claude session keeps a browser open; it was not switched.",
      );
    if (!session.isQuiescent) {
      // Work of the session's own that ends by itself (the naming agent): the
      // switching turn holds, and its end offers the held work again.
      this.wakeWhenSettled.add(id);
      throw new SessionSettlingError(id);
    }
    if (!this.persist(session))
      throw new Error(
        "The Claude session could not be saved; it was not switched.",
      );
    // The adapter lets go of the session before the session itself goes; a
    // run opened in the meantime refuses here, before anything is dropped.
    const detached = sessionRuntime.detachHarness(id);
    this.sessions.delete(id);
    this.logs.delete(id);
    session.dispose();
    this.onChange(id);
    await detached;
  }

  /**
   * Offer a session's held delivery again once the work that stopped a switch
   * from releasing it has ended (`releaseForSwitch`).
   */
  private wakeIfSettled(session: ClaudeSdkSession): void {
    if (!this.wakeWhenSettled.has(session.id) || !session.isQuiescent) return;
    this.wakeWhenSettled.delete(session.id);
    wakeSessionDelivery(session.id);
  }

  /**
   * Write/refresh the session-metadata row for a Claude-SDK session. Our id is
   * the handle; the provider session id (for SDK resume) is learned on the first
   * turn end. Best-effort — never break persistence on a metadata-store hiccup.
   */
  private syncRegistry(session: ClaudeSdkSession): void {
    // The log's own figures when it holds the whole timeline (after every
    // successful persist); counted afresh only when it does not.
    const cursor = this.logs.get(session.id);
    const committed = session.committedTimeline();
    this.syncRegistryRecord(
      session.toRecordMeta(),
      this.bindingSeqs.get(session),
      cursor?.kind === "append" && cursor.log.count === committed.length
        ? cursor.log
        : claudeSdkEntryFigures(committed),
    );
  }

  private syncRegistryRecord(
    record: ClaudeSdkRecordMeta,
    bindingSeq: number | undefined,
    figures: ClaudeSdkEntryFigures,
  ): void {
    try {
      const harness = "claude-sdk";
      const agentType = record.agentType ?? "workshop";
      const messageCount = figures.messages;
      const existing = sessionStore.get(record.id);
      const metadataUnchanged =
        existing?.harness === harness &&
        existing.agentType === agentType &&
        existing.provider === "claude" &&
        existing.model === record.modelId &&
        existing.thinkingLevel === record.thinkingLevel &&
        existing.title === record.title &&
        existing.createdAt === record.createdAt &&
        existing.updatedAt === record.updatedAt &&
        existing.messageCount === messageCount &&
        existing.providerSessionId === record.providerSessionId &&
        existing.credentialProfileId === record.credentialProfileId;
      // The metadata guard must not gate the usage mirror: usage can move while
      // every compared metadata field stays identical (e.g. a helper-model run
      // that adds no timeline entry), and skipping the write there leaves a
      // stale totals row behind. The upsert below is also what creates the
      // `session_index` row the usage table keys off, so it stays first.
      if (!metadataUnchanged) {
        sessionStore.upsert({
          id: record.id,
          harness,
          agentType,
          title: record.title,
          createdAt: record.createdAt,
          updatedAt: record.updatedAt,
          messageCount,
          provider: "claude",
          // The binding mirrors what the session holds, an absent value
          // included: a cleared native session must not survive in the
          // binding, which a switched binding's reopen reads over the record.
          providerSessionId: record.providerSessionId ?? null,
          model: record.modelId ?? null,
          thinkingLevel: record.thinkingLevel ?? null,
          ...(record.credentialProfileId !== undefined
            ? { credentialProfileId: record.credentialProfileId }
            : {}),
          ...(record.forkOrigin ? { forkOrigin: record.forkOrigin } : {}),
          ...(bindingSeq !== undefined ? { bindingSeq } : {}),
        });
      }
      // The record's running native total, written over the usage the
      // session had before this binding (a switched-to binding's base). Only
      // the active binding's instance writes it: a switch's target before its
      // commit (a return brings back an earlier record) replaces nothing.
      const native = nativeUsageTotals(record, figures);
      if (native)
        sessionStore.replaceEngineUsage(record.id, bindingSeq, native);
    } catch {
      // Best-effort metadata sync.
    }
  }

  /**
   * What the resident session's native counter holds now: the totals its
   * record reports, a return's earlier Claude usage included. A switch to
   * Claude commits its binding over the session's usage less this. Zero
   * counters when the record has none yet.
   */
  nativeUsage(id: string): UsageCounters {
    const session = this.sessions.get(id);
    const totals = session
      ? nativeUsageTotals(
          session.toRecordMeta(),
          claudeSdkEntryFigures(session.committedTimeline()),
        )
      : undefined;
    return {
      inputTokens: totals?.inputTokens ?? 0,
      outputTokens: totals?.outputTokens ?? 0,
      cacheReadTokens: totals?.cacheReadTokens ?? 0,
      cacheWriteTokens: totals?.cacheWriteTokens ?? 0,
      reasoningTokens: totals?.reasoningTokens ?? 0,
      totalTokens: totals?.totalTokens ?? 0,
      ...(totals?.costMicros !== undefined
        ? { costMicros: totals.costMicros }
        : {}),
      usageTurns: totals?.usageTurns ?? 0,
      assistantTurns: totals?.assistantTurns ?? 0,
    };
  }

  /** Remove a session for good (tombstone + delete its record). */
  remove(id: string): void {
    this.deleted.add(id);
    this.wakeWhenSettled.delete(id);
    sessionStore.remove(id); // tombstone the SDK session's metadata row
    const session = this.sessions.get(id);
    const record = session?.toRecordMeta() ?? this.metaForRemoval(id);
    // A turn still running ends here, as a deliberate end, while the runtime
    // can still tell it: disposing the session stops its completion first.
    sessionRuntime.closeForTeardown(id);
    session?.dispose();
    // Dispose any runtime-backed session bound to it.
    void sessionRuntime.disposeSession(id);
    this.sessions.delete(id);
    this.logs.delete(id);
    this.onChange(id);
    try {
      removeClaudeSdkRecord(STORE_DIR, id);
    } catch {
      // ignore
    }
    void this.removeNativeTranscript(id, record);
    this.onChange(id);
  }

  /**
   * The metadata a removal needs to find the native transcript. A record that
   * cannot be read is still deleted — that is what the user asked for — and
   * only its native transcript stays behind.
   */
  private metaForRemoval(id: string): ClaudeSdkRecordMeta | undefined {
    try {
      return readClaudeSdkRecordMeta(STORE_DIR, id)?.meta;
    } catch (err) {
      console.error(
        `[claude-sdk] removing unreadable record ${id}: ${(err as Error).message}`,
      );
      return undefined;
    }
  }

  /**
   * Delete the session's native transcript alongside our record.
   *
   * PA pins `cleanupPeriodDays` far into the future so a fork always has a
   * transcript to cut from, which means the CLI's own sweep no longer collects
   * anything: without this, deleting a session would leave its transcript on
   * disk for a decade. Retention being PA-owned is exactly what makes PA
   * responsible for the removal.
   *
   * Best-effort and asynchronous, matching the rest of `remove`: losing a native
   * transcript we no longer reference must never fail the user's delete.
   */
  private async removeNativeTranscript(
    id: string,
    record: ClaudeSdkRecordMeta | undefined,
  ): Promise<void> {
    if (!record?.providerSessionId) return;
    try {
      const seam = await this.seam();
      // A Worker failure or a moving edge lands in the sweep below.
      const dir = await withCheckedCheckout(
        id,
        undefined,
        (checked) => worktreeCwdForSession(id, checked) ?? record.cwd ?? CWD,
      );
      await seam.deleteSession?.(record.providerSessionId, {
        dir,
        sessionStore: claudeProfileSessionStore(record.credentialProfileId),
      });
    } catch {
      console.warn(
        "[claude] Native session deletion failed; sweeping profile transcripts directly.",
      );
    } finally {
      await removeClaudeSessionFromAllProfiles(
        record.providerSessionId,
        record.credentialProfileId,
      ).catch(() => {
        console.warn("[claude] Deleted-session profile sweep failed.");
      });
    }
  }
}

export const claudeSdkStore = new ClaudeSdkSessionStore();
