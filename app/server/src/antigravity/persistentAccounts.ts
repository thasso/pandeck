import { randomUUID } from "node:crypto";
import { automaticTurnsHeld } from "../automaticTurnHold.ts";
import { sessionStore } from "../db/sessionStore.ts";
import type { WorkerConnection } from "../workerProtocol/connection.ts";
import type { HostedEngineFactory } from "../workerProtocol/engineMethods.ts";
import {
  ensureInProcessWorker,
  registerInProcessEngineFactory,
} from "../workers/inProcessWorker.ts";
import { checkAbort } from "./accountHost.ts";
import { openAccountRegistry } from "./accountRegistry.ts";
import { createAntigravityAccounts } from "./accounts.ts";
import { createBrokerAntigravityHost } from "./brokerHost.ts";
import { createAntigravityHostedFactory } from "./hostedEngine.ts";
import { copyPreference } from "./preference.ts";
import { opaqueId } from "./protocol.ts";
import { openAntigravityAdapter } from "./remoteAdapter.ts";
import {
  antigravitySlotId,
  bindAntigravitySlotPaths,
  canonicalAntigravityPaths,
} from "./slotPaths.ts";
import {
  ANTIGRAVITY,
  decodeOpenSpec,
  shape,
  type OpenSpec,
  type ResumeHandle,
} from "./workerContract.ts";

type Paths = Readonly<{ cli: string; profileRoot: string }>;
type Registry = ReturnType<typeof openAccountRegistry>;
type Association = ReturnType<Registry["associations"]>[number];
type NativeView = Awaited<
  ReturnType<ReturnType<typeof createAntigravityAccounts>["adopt"]>
>;
type WorkerView = Pick<NativeView, "profileKey" | "open">;
type WorkerOptions = Pick<OpenSpec, "model" | "effort" | "resume">;
type SavedBinding = NonNullable<
  ReturnType<typeof sessionStore.readAntigravityBinding>
>;
type Target = Readonly<{ accountId: string; slotId: string }>;
type Selection = Target & Readonly<{ model: string; effort: string }>;

type PilotAttempt = {
  signal: AbortSignal | undefined;
  check: () => void;
  accepted: (nativeId: string) => void;
};

const invalidOpen = "Invalid Antigravity engine open.";
const issuedResumes = new WeakSet<ResumeHandle>();
const loans = new Map<
  string,
  {
    connection: WorkerConnection;
    selection: OpenSpec;
    factory: HostedEngineFactory;
    admit?: () => void;
  }
>();

// Register once without an account or connection. The Worker can spend only a
// connection-bound, single-use loan. Persisted authority stays in this module.
registerInProcessEngineFactory(ANTIGRAVITY, async (input, host) => {
  const envelope = shape(input, ["openId", "selection"]);
  const openId = envelope?.openId;
  if (host.gateway !== undefined || typeof openId !== "string")
    throw new Error(invalidOpen);
  const loan = loans.get(openId);
  const selection = decodeOpenSpec(envelope?.selection);
  if (
    !loan ||
    loan.connection.isEnded ||
    !selection ||
    selection.profileKey !== loan.selection.profileKey ||
    selection.model !== loan.selection.model ||
    selection.effort !== loan.selection.effort ||
    selection.resume?.sessionId !== loan.selection.resume?.sessionId
  )
    throw new Error(invalidOpen);
  loans.delete(openId);
  loan.admit?.();
  return loan.factory(selection, host);
});

/** Internal generation-local opens still require an exact issued handle. */
export async function openInProcessAntigravity(
  view: WorkerView,
  options: WorkerOptions,
) {
  const fields = shape(options, ["model", "effort"], ["resume"]);
  if (!fields) throw new Error(invalidOpen);
  const hasResume = Object.hasOwn(fields, "resume");
  // Inherited authority is neither an own handle nor a request to start new.
  if (!hasResume && "resume" in fields) throw new Error(invalidOpen);
  const resume = hasResume ? fields.resume : undefined;
  const selection = decodeOpenSpec({
    profileKey: view.profileKey,
    model: fields.model,
    effort: fields.effort,
    ...(hasResume ? { resume } : {}),
  });
  if (!selection || (hasResume && !issuedResumes.has(resume as ResumeHandle)))
    throw new Error(invalidOpen);
  return (await dispatch(view, selection)).opened;
}

async function dispatch(
  view: WorkerView,
  selection: OpenSpec,
  attempt?: PilotAttempt,
) {
  const { profileKey, open } = view;
  const openId = randomUUID();
  const connection = ensureInProcessWorker();
  const admit =
    attempt &&
    (() => {
      if (connection.isEnded) throw new Error(invalidOpen);
      attempt.check();
    });
  const factory = createAntigravityHostedFactory({
    profileKey,
    open:
      attempt && admit
        ? (options) =>
            open({
              ...options,
              checkAdmission: admit,
              ...(attempt.signal !== undefined
                ? { signal: attempt.signal }
                : {}),
            })
        : open,
  });
  loans.set(openId, {
    connection,
    selection,
    factory,
    ...(admit ? { admit } : {}),
  });
  try {
    const opened = await openAntigravityAdapter(
      connection,
      selection,
      openId,
      admit,
    );
    if (attempt) {
      try {
        admit?.();
        attempt.accepted(opened.resume.sessionId);
        admit?.();
      } catch (error) {
        await opened.adapter.dispose();
        throw error;
      }
    }
    issuedResumes.add(opened.resume);
    return { opened, connection };
  } finally {
    // Failures before dispatch expire the loan too. It is already unusable
    // on connection loss, even while the sent request awaits quiescence.
    loans.delete(openId);
  }
}

const unavailable = "Antigravity account association is unavailable.";
const busyMessage = "Antigravity account owner is busy.";
const failedOwner =
  "Antigravity account owner requires offline reconciliation.";
const closed = "Antigravity account owner is closing or closed.";
const ineligible = "Antigravity saved binding is unavailable.";
const saveFailed = "Antigravity session could not be saved.";

// SQLite TEXT binding can replace lone UTF-16 surrogates. Keep this check
// local to the pilot: the JSON account registry can represent them exactly.
function sqliteOpaqueId(value: unknown): value is string {
  return opaqueId(value) && value.isWellFormed();
}

function copyTarget(input: Target): Target {
  const fields = shape(input, ["accountId", "slotId"]);
  const prototype: unknown = fields && Object.getPrototypeOf(fields);
  if (!fields || (prototype !== Object.prototype && prototype !== null))
    throw new Error(invalidOpen);
  const { accountId, slotId } = fields;
  if (!sqliteOpaqueId(accountId) || !antigravitySlotId(slotId))
    throw new Error(invalidOpen);
  return { accountId, slotId };
}

function copySelection(input: Selection): Selection {
  const fields = shape(input, ["accountId", "slotId", "model", "effort"]);
  const prototype: unknown = fields && Object.getPrototypeOf(fields);
  if (!fields || (prototype !== Object.prototype && prototype !== null))
    throw new Error(invalidOpen);
  const { accountId, slotId, model, effort } = fields;
  if (
    !sqliteOpaqueId(accountId) ||
    !antigravitySlotId(slotId) ||
    !sqliteOpaqueId(model) ||
    !sqliteOpaqueId(effort)
  )
    throw new Error(invalidOpen);
  return { accountId, slotId, model, effort };
}

function eligibleBinding(id: string): SavedBinding {
  let saved: SavedBinding | undefined;
  try {
    saved = sessionStore.readAntigravityBinding(id);
    if (automaticTurnsHeld(id)) throw new Error(ineligible);
  } catch {
    throw new Error(ineligible);
  }
  if (
    !saved ||
    !sqliteOpaqueId(saved.nativeId) ||
    !sqliteOpaqueId(saved.accountId) ||
    !antigravitySlotId(saved.slotId) ||
    !sqliteOpaqueId(saved.model) ||
    !sqliteOpaqueId(saved.effort) ||
    !sqliteOpaqueId(saved.installation) ||
    !Number.isSafeInteger(saved.createdAt) ||
    saved.createdAt < 0
  )
    throw new Error(ineligible);
  return saved;
}

function sameBinding(a: SavedBinding, b: SavedBinding) {
  return (
    a.createdAt === b.createdAt &&
    a.nativeId === b.nativeId &&
    a.accountId === b.accountId &&
    a.slotId === b.slotId &&
    a.installation === b.installation &&
    a.model === b.model &&
    a.effort === b.effort
  );
}

/** Explicit bootstrap of an existing empty root. Provision slots after this returns. */
export function initializePersistentAntigravityAccounts({
  cli,
  profileRoot,
}: Paths) {
  const paths = canonicalAntigravityPaths(cli, profileRoot);
  openAccountRegistry(paths.profileRoot, true).release();
}

/** Internal pilot only. A successful close must precede reuse of this root. */
export function openPersistentAntigravityAccounts({ cli, profileRoot }: Paths) {
  const paths = canonicalAntigravityPaths(cli, profileRoot);
  const registry = openAccountRegistry(paths.profileRoot, false);
  let phase: "open" | "draining" | "closed" = "open";
  let lostQuiet = false;
  let checking = false;
  let workerOpens = 0;
  const busy = new Set<string>();
  const live = new Map<string, ReturnType<typeof connected>>();

  function guard() {
    if (lostQuiet || registry.failed()) throw new Error(failedOwner);
    if (phase !== "open") throw new Error(closed);
  }

  function enter(accountId: string, exclusive = false) {
    guard();
    if (
      checking ||
      busy.has(accountId) ||
      (exclusive && (busy.size > 0 || workerOpens > 0))
    )
      throw new Error(busyMessage);
    busy.add(accountId);
    if (exclusive) checking = true;
    return () => {
      busy.delete(accountId);
      if (exclusive) checking = false;
    };
  }

  function current(accountId: string) {
    return registry.associations().find((row) => row.accountId === accountId);
  }

  function requireAssociation(accountId: string, expectedSlot: string) {
    const row = current(accountId);
    if (!row?.enabled || row.slotId !== expectedSlot)
      throw new Error(unavailable);
    return row;
  }

  function requireUnusedSlot(slotId: string) {
    if (
      registry
        .associations()
        .some(
          (row) => row.slotId === slotId || row.retiredSlots.includes(slotId),
        )
    )
      throw new Error("Antigravity slot was already committed.");
  }

  function disable(row: Association) {
    live.delete(row.accountId);
    registry.replace({ ...row, enabled: false }, true);
  }

  async function adoptSlot(
    accountId: string,
    slotId: string,
    observe: (email: string | null) => void,
    signal?: AbortSignal,
    checkAdmission?: () => void,
    operatorEnrollment = false,
  ) {
    const host = await createBrokerAntigravityHost({
      ...paths,
      suppressDiagnostics: operatorEnrollment,
    });
    guard();
    checkAdmission?.();
    const accounts = createAntigravityAccounts({
      guard,
      enter: () => {
        guard();
        requireAssociation(accountId, slotId);
        return enter(accountId);
      },
      observe,
      invalidate: () => disable(requireAssociation(accountId, slotId)),
      fence: () => {
        lostQuiet = true;
      },
    });
    return accounts.adopt(accountId, host.adoptSlot(slotId), signal);
  }

  function connected(row: Association, native: NativeView) {
    const { accountId, slotId } = row;
    async function withWorkerOpen<T>(open: () => Promise<T>): Promise<T> {
      guard();
      requireAssociation(accountId, slotId);
      if (checking || busy.has(accountId)) throw new Error(busyMessage);
      // Hold admission until the loan settles, even if it is never spent.
      // Once spent, the native open independently holds it through cleanup.
      workerOpens++;
      try {
        return await open();
      } finally {
        workerOpens--;
      }
    }
    return {
      slotId,
      native,
      withWorkerOpen,
      logout: native.logout,
      view: Object.freeze({
        profileKey: native.profileKey,
        status: native.status,
        readQuota: native.readQuota,
        open: (options: WorkerOptions) =>
          withWorkerOpen(() => openInProcessAntigravity(native, options)),
      }),
    };
  }

  async function resolveLive(
    accountId: string,
    expectedSlot: string,
    signal?: AbortSignal,
    checkAdmission?: () => void,
  ) {
    guard();
    checkAbort(signal);
    checkAdmission?.();
    const row = requireAssociation(accountId, expectedSlot);
    const existing = live.get(accountId);
    if (existing?.slotId === expectedSlot) return existing;
    const leave = enter(accountId, true);
    try {
      const native = await adoptSlot(
        accountId,
        expectedSlot,
        (email) => {
          if (email === null || registry.tag(email) !== row.tag) {
            // Conclusive evidence remains authoritative during a concurrent close.
            disable(row);
            if (email !== null)
              throw new Error("Antigravity login identity changed.");
          }
        },
        signal,
        checkAdmission,
      );
      guard();
      checkAdmission?.();
      const binding = connected(row, native);
      live.set(accountId, binding);
      return binding;
    } finally {
      leave();
    }
  }

  async function openConversation(
    appId: string,
    selection: Selection,
    signal: AbortSignal | undefined,
    saved?: SavedBinding,
  ) {
    const { accountId, slotId, model, effort } = selection;
    const { installation } = registry;
    // Compare before resolveLive can even probe. Same names or email in a
    // different root or a replacement slot grant no continuation authority.
    if (saved && saved.installation !== installation)
      throw new Error(ineligible);
    let bound = saved;
    let generation: Awaited<ReturnType<typeof resolveLive>> | undefined;
    const check = () => {
      guard();
      checkAbort(signal);
      requireAssociation(accountId, slotId);
      if (generation && live.get(accountId) !== generation)
        throw new Error(unavailable);
      if (bound && !sameBinding(bound, eligibleBinding(appId)))
        throw new Error(ineligible);
    };
    check();
    const resolved = await resolveLive(accountId, slotId, signal, check);
    generation = resolved;
    check();
    const { native } = resolved;
    const { profileKey } = native;
    // Private to this exact verified generation. No caller can mint this
    // selection, and the normal resume WeakSet check is unchanged.
    const { opened, connection } = await resolved.withWorkerOpen(() =>
      dispatch(
        native,
        {
          profileKey,
          model,
          effort,
          ...(saved
            ? { resume: { profileKey, sessionId: saved.nativeId } }
            : {}),
        },
        {
          signal,
          check,
          accepted(nativeId) {
            if (saved) return;
            if (!sqliteOpaqueId(nativeId)) throw new Error(saveFailed);
            const binding = {
              accountId,
              slotId,
              installation,
              model,
              effort,
              nativeId,
            };
            try {
              const createdAt = sessionStore.createAntigravitySession(
                appId,
                binding,
              );
              bound = { ...binding, createdAt };
            } catch {
              // Native creation is not reversible here. Close the opened adapter
              // without claiming that the CLI rolled back the new conversation.
              throw new Error(saveFailed);
            }
          },
        },
      ),
    );
    // withWorkerOpen and dispatch each awaited. A last validation closes the
    // small hand-off window between their return and this owner returning.
    try {
      if (connection.isEnded) throw new Error(invalidOpen);
      check();
    } catch (error) {
      await opened.adapter.dispose();
      throw error;
    }
    return { appId, adapter: opened.adapter };
  }

  async function enroll(
    accountId: string,
    slotId: string,
    signal?: AbortSignal,
    freshOnly = false,
  ) {
    guard();
    checkAbort(signal);
    if (!opaqueId(accountId) || !antigravitySlotId(slotId))
      throw new Error("Invalid Antigravity account or slot ID.");
    const leave = enter(accountId, true);
    try {
      const previous = current(accountId);
      if (freshOnly && previous) throw new Error(unavailable);
      requireUnusedSlot(slotId);
      if (freshOnly) {
        // Refuse invalid directories even before requesting broker readiness.
        bindAntigravitySlotPaths(paths.cli, paths.profileRoot)(slotId, false);
      }
      const native = await adoptSlot(
        accountId,
        slotId,
        (email) => {
          guard();
          checkAbort(signal);
          if (email === null) return;
          const tag = registry.tag(email);
          if (previous && previous.tag !== tag)
            throw new Error("Antigravity login identity changed.");
          if (
            registry
              .associations()
              .some((row) => row.accountId !== accountId && row.tag === tag)
          )
            throw new Error("Antigravity login is already enrolled.");
          registry.replace(
            {
              accountId,
              tag,
              slotId,
              enabled: true,
              retiredSlots: previous
                ? [...previous.retiredSlots, previous.slotId]
                : [],
            },
            false,
          );
          live.delete(accountId);
        },
        signal,
        undefined,
        freshOnly,
      );
      // If close started after commit, the new record is durable but this
      // owner has no reason to retain a connected generation for it.
      if (phase === "open")
        live.set(
          accountId,
          connected(requireAssociation(accountId, slotId), native),
        );
    } finally {
      leave();
    }
  }

  return Object.freeze({
    async createConversation(input: Selection, signal?: AbortSignal) {
      return openConversation(randomUUID(), copySelection(input), signal);
    },
    async createConfiguredConversation(input: Target, signal?: AbortSignal) {
      guard();
      checkAbort(signal);
      const { accountId, slotId } = copyTarget(input);
      const { preference } = requireAssociation(accountId, slotId);
      if (!preference) throw new Error("Antigravity preference is unset.");
      // A new conversation takes a snapshot. Resume only uses saved authority.
      return openConversation(
        randomUUID(),
        { accountId, slotId, ...preference },
        signal,
      );
    },
    async resumeConversation(appId: string, signal?: AbortSignal) {
      guard();
      checkAbort(signal);
      if (!sqliteOpaqueId(appId)) throw new Error(ineligible);
      const saved = eligibleBinding(appId);
      return openConversation(appId, saved, signal, saved);
    },
    configured() {
      return Object.freeze(
        registry
          .associations()
          .map(({ accountId, slotId, enabled, preference }) =>
            Object.freeze({
              accountId,
              slotId,
              enabled,
              ...(preference
                ? { preference: Object.freeze({ ...preference }) }
                : {}),
            }),
          ),
      );
    },
    selectPreference(input: Target, choice: unknown) {
      const { accountId, slotId } = copyTarget(input);
      const preference = copyPreference(choice);
      if (!preference) throw new Error("Invalid Antigravity preference.");
      const leave = enter(accountId, true);
      try {
        const row = requireAssociation(accountId, slotId);
        registry.replace({ ...row, preference }, false);
      } finally {
        leave();
      }
    },
    prepareSlot(slotId: string) {
      if (!antigravitySlotId(slotId))
        throw new Error("Invalid Antigravity slot ID.");
      const leave = enter(slotId, true);
      try {
        requireUnusedSlot(slotId);
        bindAntigravitySlotPaths(paths.cli, paths.profileRoot)(slotId, true);
      } finally {
        leave();
      }
    },
    enroll: (accountId: string, slotId: string, signal?: AbortSignal) =>
      enroll(accountId, slotId, signal),
    enrollFresh: (accountId: string, slotId: string, signal?: AbortSignal) =>
      enroll(accountId, slotId, signal, true),
    async resolve(
      accountId: string,
      expectedSlot: string,
      signal?: AbortSignal,
    ) {
      const { view } = await resolveLive(accountId, expectedSlot, signal);
      guard();
      requireAssociation(accountId, expectedSlot);
      return view;
    },
    disconnect(accountId: string, expectedSlot: string) {
      const leave = enter(accountId);
      try {
        disable(requireAssociation(accountId, expectedSlot));
      } finally {
        leave();
      }
    },
    async logout(
      accountId: string,
      expectedSlot: string,
      signal?: AbortSignal,
    ) {
      const { logout } = await resolveLive(accountId, expectedSlot, signal);
      return logout(signal);
    },
    close() {
      if (phase === "closed") return;
      phase = "draining";
      if (lostQuiet || registry.failed()) throw new Error(failedOwner);
      if (busy.size > 0 || workerOpens > 0) throw new Error(busyMessage);
      live.clear();
      registry.release();
      phase = "closed";
    },
  });
}
