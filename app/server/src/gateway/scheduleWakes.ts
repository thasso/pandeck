import { join } from "node:path";
import { coderOrigin, isCoderId } from "../coderWire.ts";
import { createPrivateJsonFile } from "../privateJsonFile.ts";
import {
  isLastScheduleWake,
  isWakeBootId,
  isWakeInstant,
  type LastScheduleWake,
  type ScheduleWakeReason,
  type ScheduleWakeRelease,
  type ScheduleWakeReleaseAnswer,
  type ScheduleWakeSet,
  type ScheduleWakeSetAnswer,
} from "./clientMethods.ts";
import type { GatewayClient } from "./clientRegistry.ts";
import type { createCoderApi, ScheduleWakePins } from "./coderApi.ts";
import { isOwnerId, StateWriteError } from "./state.ts";

type WakeClient = Pick<GatewayClient, "id" | "userId" | "label">;
type VoidReason = "workspace_gone" | "binding_changed";
type ReleaseRefusal = Extract<
  ScheduleWakeReleaseAnswer,
  { refused: string }
>["refused"];
type Flight = { dueAtMs: number; attended: boolean };
type Start = Flight & {
  buildId: string;
  queuedAt: number;
  bootId?: string;
  release: "unused" | "claimed";
  outcome?: "released" | ReleaseRefusal;
};
type Binding = ScheduleWakePins & {
  userId: string;
  state: "bound" | "void";
  voidReason?: VoidReason;
  dueAtMs: number | null;
  revision: number;
  lastWake?: LastScheduleWake;
  inFlight?: Flight;
  scheduledStart?: Start;
};

const DAY_MS = 24 * 60 * 60_000;
const LEAD_MS = 5 * 60_000;

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    invalidState();
  return value as Record<string, unknown>;
}

function invalidState(): never {
  throw new Error("Invalid Schedule wake state");
}

function only(row: Record<string, unknown>, ...keys: string[]): void {
  if (Object.keys(row).some((key) => !keys.includes(key))) invalidState();
}

function readFlight(value: unknown): Flight {
  const row = object(value);
  only(row, "dueAtMs", "attended");
  if (!isWakeInstant(row.dueAtMs) || typeof row.attended !== "boolean")
    invalidState();
  return { dueAtMs: row.dueAtMs, attended: row.attended };
}

function readStart(value: unknown): Start {
  const { buildId, queuedAt, bootId, release, outcome, ...flight } =
    object(value);
  if (
    !isCoderId(buildId) ||
    !isWakeInstant(queuedAt) ||
    (bootId !== undefined && !isWakeBootId(bootId)) ||
    (release !== "unused" && release !== "claimed")
  )
    invalidState();
  return {
    ...readFlight(flight),
    buildId,
    queuedAt,
    release,
    ...(bootId === undefined ? {} : { bootId }),
    // Outcome is diagnostic only; the claim, not this field, spends the release.
    ...(release === "claimed" && isReleaseOutcome(outcome) ? { outcome } : {}),
  };
}

function isReleaseOutcome(
  value: unknown,
): value is NonNullable<Start["outcome"]> {
  return (
    value === "released" ||
    value === "replaced" ||
    value === "attended" ||
    value === "not_running" ||
    value === "failed" ||
    value === "uncertain"
  );
}

function readBinding(value: unknown): Binding {
  const {
    userId,
    workspaceId,
    deploymentOrigin,
    coderUserId,
    state,
    voidReason,
    dueAtMs,
    revision,
    inFlight,
    scheduledStart,
    lastWake,
    ...rest
  } = object(value);
  only(rest);
  if (
    !isOwnerId(userId) ||
    !isCoderId(workspaceId) ||
    !isCoderId(coderUserId) ||
    typeof deploymentOrigin !== "string" ||
    coderOrigin(deploymentOrigin)?.origin !== deploymentOrigin ||
    (state !== "bound" && state !== "void") ||
    (state === "void" &&
      (dueAtMs !== null ||
        inFlight !== undefined ||
        scheduledStart !== undefined ||
        (voidReason !== "workspace_gone" &&
          voidReason !== "binding_changed"))) ||
    (state === "bound" && voidReason !== undefined) ||
    (dueAtMs !== null && !isWakeInstant(dueAtMs)) ||
    !isWakeInstant(revision) ||
    revision < 0 ||
    (lastWake !== undefined && !isLastScheduleWake(lastWake))
  )
    invalidState();
  return {
    userId,
    workspaceId,
    deploymentOrigin,
    coderUserId,
    state,
    dueAtMs,
    revision,
    ...(voidReason === "workspace_gone" || voidReason === "binding_changed"
      ? { voidReason }
      : {}),
    ...(lastWake === undefined ? {} : { lastWake }),
    ...(inFlight === undefined ? {} : { inFlight: readFlight(inFlight) }),
    ...(scheduledStart === undefined
      ? {}
      : { scheduledStart: readStart(scheduledStart) }),
  };
}

function readState(value: unknown) {
  const clients = new Map<string, Binding>();
  const attempts = new Map<string, number>();
  if (value !== undefined) {
    const row = object(value);
    only(row, "version", "clients", "attempts");
    if (row.version !== 1) invalidState();
    const bound = new Set<string>();
    for (const [id, input] of Object.entries(object(row.clients))) {
      if (!isOwnerId(id)) invalidState();
      const binding = readBinding(input);
      if (binding.state === "bound") {
        if (bound.has(binding.workspaceId)) invalidState();
        bound.add(binding.workspaceId);
      }
      clients.set(id, binding);
    }
    for (const [id, attempted] of Object.entries(object(row.attempts))) {
      if (!isCoderId(id) || !isWakeInstant(attempted)) invalidState();
      attempts.set(id, attempted);
    }
    for (const binding of clients.values())
      if (
        binding.inFlight &&
        attempts.get(binding.workspaceId) !== binding.inFlight.dueAtMs
      )
        invalidState();
  }
  return { clients, attempts };
}

function unavailable(
  stored: boolean,
  reason: ScheduleWakeReason,
): ScheduleWakeSetAnswer {
  return { stored, support: "unavailable", reason };
}

function unavailableReason(code: string): ScheduleWakeReason {
  switch (code) {
    case "coder_not_configured":
      return "not_configured";
    case "coder_not_connected":
      return "not_connected";
    case "coder_reconnect":
    case "integration_rejected":
      return "reconnect";
    case "vault_locked":
    case "vault_unavailable":
    case "coder_unavailable":
      return "vault_unavailable";
    default:
      return "not_bound";
  }
}

function voidReason(code: string): VoidReason | undefined {
  if (code === "coder_gone" || code === "coder_not_owner")
    return "workspace_gone";
  if (code === "binding_changed") return code;
  return undefined;
}

export function openScheduleWakes(options: {
  stateDir: string;
  coder: Pick<
    ReturnType<typeof createCoderApi>,
    "resolveWorkspace" | "confirm" | "wakeStart" | "scheduledStop"
  >;
  active: (client: { id: string; userId: string }) => boolean;
  probe: (clientId: string, signal: AbortSignal) => Promise<boolean>;
  connected: (clientId: string) => boolean;
  now: () => number;
  timer?: ((callback: () => void, delay: number) => () => void) | undefined;
  log: (line: string) => void;
}) {
  const { now, log, coder } = options;
  const file = createPrivateJsonFile(
    join(options.stateDir, "schedule-wakes.json"),
    "Schedule wake state",
    { privateDirectory: "create" },
  );
  let disabled: "state_read" | "state_write" | undefined;
  let failedAttempt: { binding: Binding; dueAtMs: number } | undefined;
  let state: ReturnType<typeof readState>;
  try {
    state = file.read(readState);
  } catch {
    log("scheduleWake: state_read");
    // Unknown ownership or attempts are never treated as an empty binding file.
    state = readState(undefined);
    disabled = "state_read";
  }
  const { clients, attempts } = state;
  const lifetime = new AbortController();
  let started = false;
  let cancelTimer: (() => void) | undefined;
  const timer =
    options.timer ??
    ((callback, delay) => {
      const handle = setTimeout(callback, delay);
      handle.unref();
      return () => clearTimeout(handle);
    });
  const enabled = () => disabled === undefined && !lifetime.signal.aborted;
  const current = (id: string, binding: Binding) =>
    enabled() && clients.get(id) === binding && binding.state === "bound";
  const active = (id: string, userId: string) => {
    try {
      return options.active({ id, userId });
    } catch {
      log("scheduleWake: registry_unavailable");
      return false;
    }
  };

  function save(): boolean {
    if (!enabled()) return false;
    // Retain recent marks even after revocation. Never prune an in-flight mark
    // or a mark that still fences a bound workspace.
    let cutoff = now();
    const bound = new Set<string>();
    for (const binding of clients.values()) {
      if (binding.state !== "bound") continue;
      bound.add(binding.workspaceId);
      if (binding.dueAtMs !== null) cutoff = Math.min(cutoff, binding.dueAtMs);
    }
    for (const [id, due] of attempts)
      if (!bound.has(id) && due < cutoff - 7 * DAY_MS) attempts.delete(id);
    try {
      file.write({
        version: 1,
        clients: Object.fromEntries(clients),
        attempts: Object.fromEntries(attempts),
      });
      return true;
    } catch {
      // Do not dispatch using a store whose last mutation wasn't durable.
      log("scheduleWake: state_write");
      disabled = "state_write";
      cancelTimer?.();
      return false;
    }
  }

  function requireSave() {
    if (!save())
      throw new StateWriteError("Schedule wake state could not be saved.");
  }

  function voidBinding(binding: Binding, reason: VoidReason) {
    binding.state = "void";
    binding.voidReason = reason;
    binding.dueAtMs = null;
    delete binding.scheduledStart;
    delete binding.inFlight;
  }

  const waitingForRegistry = new Set<string>();

  function nextWake(id: string, binding: Binding): number {
    const due = binding.dueAtMs;
    return binding.state === "bound" &&
      !waitingForRegistry.has(id) &&
      !binding.inFlight &&
      due !== null &&
      due > (attempts.get(binding.workspaceId) ?? -Infinity)
      ? due - LEAD_MS
      : Infinity;
  }

  function arm(): void {
    cancelTimer?.();
    cancelTimer = undefined;
    if (!enabled() || !started) return;
    let next = Infinity;
    for (const [id, binding] of clients)
      next = Math.min(next, nextWake(id, binding));
    if (next !== Infinity)
      cancelTimer = timer(fire, Math.max(0, Math.min(DAY_MS, next - now())));
  }

  async function attempt(id: string, binding: Binding, dueAtMs: number) {
    const flight = { dueAtMs, attended: false };
    binding.inFlight = flight;
    attempts.set(binding.workspaceId, dueAtMs);
    if (!save()) {
      failedAttempt = { binding, dueAtMs };
      delete binding.inFlight;
      return;
    }
    const canDispatch = () =>
      current(id, binding) &&
      binding.inFlight === flight &&
      !cancelledStarts.has(flight) &&
      binding.dueAtMs === dueAtMs &&
      active(id, binding.userId);
    const result = await coder.wakeStart(
      binding.userId,
      binding,
      lifetime.signal,
      {
        current: canDispatch,
        probe: (signal) =>
          canDispatch() ? options.probe(id, signal) : Promise.resolve(false),
        beforeWrite(probeAnswered) {
          if (!canDispatch()) return "cancelled";
          if (probeAnswered || options.connected(id)) return "client_online";
          return undefined;
        },
      },
    );
    if (
      !current(id, binding) ||
      binding.inFlight !== flight ||
      !active(id, binding.userId)
    ) {
      log("scheduleWake: wake_discarded");
      // Only remove this transient hold if the live record is still ours.
      // Its durable marker still prevents another attempt of this instant.
      if (current(id, binding) && binding.inFlight === flight) {
        delete binding.inFlight;
        binding.lastWake = { dueAtMs, outcome: "uncertain" };
        save();
      }
      arm();
      return;
    }
    delete binding.inFlight;
    switch (result.kind) {
      case "queued":
        binding.scheduledStart = {
          ...flight,
          buildId: result.buildId,
          queuedAt: now(),
          release: "unused",
        };
        binding.lastWake = { dueAtMs, outcome: "started" };
        break;
      case "running":
        binding.lastWake = {
          dueAtMs,
          outcome: "running",
          workspaceStatus: result.workspaceStatus,
        };
        break;
      case "failed": {
        const reason = voidReason(result.code);
        if (reason) voidBinding(binding, reason);
        binding.lastWake = {
          dueAtMs,
          outcome:
            result.effects === "possible"
              ? "uncertain"
              : reason === "workspace_gone"
                ? "missing"
                : "failed",
          ...(result.code === "binding_changed" ? {} : { code: result.code }),
          ...("workspaceStatus" in result
            ? { workspaceStatus: result.workspaceStatus }
            : {}),
        };
        break;
      }
      case "cancelled":
        break;
    }
    log(
      `scheduleWake: wake ${result.kind === "failed" ? result.code : result.kind}`,
    );
    save();
    arm();
  }

  function fire() {
    if (!enabled() || !started) return;
    const at = now();
    for (const [id, binding] of clients) {
      if (!enabled()) break;
      if (nextWake(id, binding) <= at && binding.dueAtMs !== null) {
        // Do not even consult Coder without current registry evidence. Wait
        // for the next successful sweep rather than spinning on an overdue due.
        if (!active(id, binding.userId)) {
          waitingForRegistry.add(id);
          continue;
        }
        void attempt(id, binding, binding.dueAtMs);
      }
    }
    arm();
  }

  const pending = new Map<
    string,
    { dueAtMs: number | null; answer: Promise<ScheduleWakeSetAnswer> }
  >();
  // Changing away from a due spends its in-flight attempt even if a later
  // publisher brings back that same instant before the probe completes.
  const cancelledStarts = new WeakSet<Flight>();

  async function set(
    client: WakeClient,
    input: ScheduleWakeSet,
    openedAt: number,
    signal: AbortSignal,
  ): Promise<ScheduleWakeSetAnswer> {
    const binding = clients.get(client.id);
    if (disabled === "state_write" && !lifetime.signal.aborted) {
      // Report only the failed marker, never the fenced record's ownership or
      // earlier outcome. A revoked binding is removed from clients.
      const answer = unavailable(false, "state_write");
      if (
        failedAttempt &&
        failedAttempt.binding === binding &&
        binding.userId === client.userId
      )
        answer.lastWake = {
          dueAtMs: failedAttempt.dueAtMs,
          outcome: "failed",
          code: "state_write",
        };
      return answer;
    }
    if (!enabled())
      throw new StateWriteError("Schedule wake state is unavailable.");
    if (!binding) {
      const previous = pending.get(client.id);
      if (previous) {
        previous.dueAtMs = input.dueAtMs;
        const answer = await previous.answer;
        return {
          ...answer,
          stored:
            answer.stored && clients.get(client.id)?.dueAtMs === input.dueAtMs,
        };
      }
      // Resolution belongs to the binding, not to the socket that first
      // published. Later calls share the result and replace the pending due.
      const resolution = coder
        .resolveWorkspace(client.userId, client.label, lifetime.signal)
        .then((result) => {
          if (
            pending.get(client.id) !== entry ||
            !enabled() ||
            !active(client.id, client.userId)
          )
            return unavailable(false, "not_bound");
          if (result.kind === "failed")
            return unavailable(false, unavailableReason(result.code));
          if (
            [...clients.values()].some(
              (row) =>
                row.state === "bound" &&
                row.workspaceId === result.pins.workspaceId,
            )
          )
            return unavailable(false, "conflict");
          clients.set(client.id, {
            ...result.pins,
            userId: client.userId,
            state: "bound",
            dueAtMs: entry.dueAtMs,
            revision: 1,
          });
          requireSave();
          arm();
          return { stored: true as const, support: "available" as const };
        })
        .finally(() => {
          if (pending.get(client.id) === entry) pending.delete(client.id);
        });
      const entry = { dueAtMs: input.dueAtMs, answer: resolution };
      pending.set(client.id, entry);
      const answer = await resolution;
      return {
        ...answer,
        stored:
          answer.stored && clients.get(client.id)?.dueAtMs === input.dueAtMs,
      };
    }
    if (binding.userId !== client.userId)
      return unavailable(false, "not_bound");
    if (binding.state === "void")
      return {
        ...unavailable(false, "rebind_needed"),
        ...(binding.lastWake && { lastWake: binding.lastWake }),
      };
    if (binding.dueAtMs !== input.dueAtMs && binding.inFlight)
      cancelledStarts.add(binding.inFlight);
    waitingForRegistry.delete(client.id);
    binding.dueAtMs = input.dueAtMs;
    const revision = ++binding.revision;
    const start = binding.scheduledStart;
    if (start && openedAt > start.queuedAt && start.bootId === undefined)
      start.bootId = input.bootId;
    requireSave();
    arm();
    // A clear takes effect before the vault (or Coder) can fail or even answer.
    const result = await coder.confirm(
      client.userId,
      binding,
      AbortSignal.any([signal, lifetime.signal]),
    );
    if (!enabled())
      throw new StateWriteError("Schedule wake state is unavailable.");
    if (clients.get(client.id) !== binding || !active(client.id, client.userId))
      return unavailable(false, "not_bound");
    if (result.kind === "failed" && revision === binding.revision) {
      const reason = voidReason(result.code);
      if (reason && binding.state === "bound") {
        voidBinding(binding, reason);
        requireSave();
        arm();
      }
    }
    const answer: ScheduleWakeSetAnswer = binding.voidReason
      ? unavailable(false, "rebind_needed")
      : result.kind === "failed"
        ? unavailable(
            binding.dueAtMs === input.dueAtMs,
            unavailableReason(result.code),
          )
        : { stored: binding.dueAtMs === input.dueAtMs, support: "available" };
    if (binding.lastWake) answer.lastWake = binding.lastWake;
    if (
      current(client.id, binding) &&
      start &&
      binding.scheduledStart === start &&
      openedAt > start.queuedAt &&
      start.bootId === input.bootId
    )
      answer.scheduledStart = {
        buildId: start.buildId,
        dueAtMs: start.dueAtMs,
        attended: start.attended,
      };
    return answer;
  }

  function attended(client: WakeClient): { applied: boolean } {
    if (!enabled())
      throw new StateWriteError("Schedule wake state is unavailable.");
    const binding = clients.get(client.id);
    if (binding?.userId !== client.userId) return { applied: false };
    const { scheduledStart, inFlight } = binding;
    if (!scheduledStart && !inFlight) return { applied: false };
    if (scheduledStart) scheduledStart.attended = true;
    if (inFlight) inFlight.attended = true;
    requireSave();
    return { applied: true };
  }

  async function release(
    client: WakeClient,
    input: ScheduleWakeRelease,
    openedAt: number,
    signal: AbortSignal,
  ): Promise<ScheduleWakeReleaseAnswer> {
    if (!enabled()) return { refused: "failed" };
    const binding = clients.get(client.id);
    const start = binding?.scheduledStart;
    if (
      !binding ||
      binding.userId !== client.userId ||
      binding.state !== "bound" ||
      start?.buildId !== input.buildId
    )
      return { refused: "not_owner" };
    if (openedAt <= start.queuedAt || start.bootId !== input.bootId)
      return { refused: "not_releasable" };
    if (start.attended) return { refused: "attended" };
    if (start.release === "claimed") return { refused: "used" };
    start.release = "claimed";
    if (!save()) return { refused: "failed" };
    const matches = () =>
      current(client.id, binding) &&
      binding.scheduledStart === start &&
      active(client.id, client.userId);
    const result = await coder.scheduledStop(
      client.userId,
      binding,
      start.buildId,
      AbortSignal.any([signal, lifetime.signal]),
      () => {
        if (!matches()) return "replaced";
        if (start.attended) return "attended";
        return undefined;
      },
    );
    const outcome =
      result.kind === "released"
        ? "released"
        : result.kind === "refused"
          ? result.refused
          : result.effects === "possible"
            ? "uncertain"
            : "failed";
    log(`scheduleWake: release ${outcome}`);
    if (matches()) {
      if (result.kind === "failed") {
        const reason = voidReason(result.code);
        if (reason) voidBinding(binding, reason);
      }
      start.outcome = outcome;
      save();
      arm();
    }
    return outcome === "released" ? { released: true } : { refused: outcome };
  }

  function prune(activeIds: ReadonlySet<string>) {
    let changed = false;
    for (const id of clients.keys()) {
      if (activeIds.has(id)) continue;
      clients.delete(id);
      changed = true;
    }
    for (const id of pending.keys()) if (!activeIds.has(id)) pending.delete(id);
    if (changed) save();
    // Retry an overdue attempt after a transient registry read failure.
    const waiting = waitingForRegistry.size > 0;
    waitingForRegistry.clear();
    if (changed || waiting) arm();
  }

  return {
    set,
    attended,
    release,
    prune,
    hasBindings: () => clients.size > 0,
    start() {
      started = true;
      let recovered = false;
      for (const binding of clients.values()) {
        if (!binding.inFlight) continue;
        binding.lastWake = {
          dueAtMs: binding.inFlight.dueAtMs,
          outcome: "uncertain",
        };
        delete binding.inFlight;
        recovered = true;
      }
      if (recovered) save();
      arm();
    },
    revoke(id: string) {
      pending.delete(id);
      waitingForRegistry.delete(id);
      if (clients.delete(id)) {
        save();
        arm();
      }
    },
    close() {
      lifetime.abort();
      cancelTimer?.();
    },
  };
}
