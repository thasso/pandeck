import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  isSubscriptionAccountKind,
  type AccountHealth,
  type AccountLoginAlert,
  type CredentialProfileSummary,
  type ServerMessage,
} from "@assistant/shared";
import {
  accountLoginAlerts,
  accountSettingsPath,
  isSubscriptionAccountModel,
} from "@assistant/shared/accountHealth";
import type {
  ClaudeUsageSnapshot,
  OpenAiUsageSnapshot,
} from "@assistant/shared/usage";
import type { AgentStopReason } from "@assistant/shared/session";
import { DATA_DIR } from "./config.ts";
import { AccountBenchStore } from "./accountBench.ts";
import {
  clearAccount as clearModelUnavailabilityOf,
  clearModelUnavailable,
  markModelUnavailable,
} from "./harnesses/modelUnavailability.ts";
import { createPrivateJsonFile } from "./privateJsonFile.ts";
import { analyzeProviderError, runFailureFacts } from "./providerErrors.ts";
import type { RunFailureFacts } from "./session/adapters/contract.ts";
import type { RunFailureReport } from "./session/runtime/liveSession.ts";

const UNKNOWN: AccountHealth = { state: "unknown", since: null };
const DISCONNECTED: AccountHealth = {
  state: "needs-login",
  since: null,
  reason: "Not connected.",
};
const REJECTED = "Login is no longer valid. Reconnect this account.";

/** Operation-start ticket. Failure reports refresh its order, never its generation. */
export interface AccountObservation {
  order: number;
  generation: number;
}
interface EvidenceClock extends AccountObservation {
  counter: number;
}
interface HealthDeps {
  /** The registry calls summaries() after building rows with pure health lookups. */
  profiles: () => CredentialProfileSummary[];
  hasCredential: (id: string) => boolean;
  now: () => number;
  persistPath: string;
  push: (notification: {
    title: string;
    body: string;
    navigatePath: string;
  }) => Promise<void>;
}
type UsageEvidence =
  | OpenAiUsageSnapshot
  | (Pick<ClaudeUsageSnapshot, "fetchedAt" | "rateLimitsAvailable"> &
      Partial<ClaudeUsageSnapshot>);

/**
 * Durable login evidence; ordering tickets are process-local.
 *
 * For an account the credential gateway serves (`setGatewayServed`), only the
 * gateway's renewal says it needs a login (`gatewayCredential`): a 401, a
 * rejected usage read or a failed usage request leaves it unchanged, since
 * the gateway renews the login and reports a renewal it could not make. Each
 * link connection then sets a baseline (`gatewayBaseline`): a saved
 * needs-login the gateway no longer reports becomes unknown, and its next
 * needs-login is not announced again. Every other account keeps the error
 * classifier (`docs/account-routing.md`).
 */
export class AccountHealthStore {
  private readonly health = new Map<string, AccountHealth>();
  private readonly clocks = new Map<string, EvidenceClock>();
  private readonly wasConnected = new Set<string>();
  private profiles = new Map<string, CredentialProfileSummary>();
  private readonly listeners = new Set<
    (accounts: AccountLoginAlert[]) => void
  >();
  private lastProjection = "[]";
  private lastAlerts: AccountLoginAlert[] = [];
  private dirty = false;
  private readonly benches: AccountBenchStore;
  private lastHealthProjection = "";
  private readonly healthListeners = new Set<() => void>();
  private expiryTimer: ReturnType<typeof setTimeout> | undefined;
  private expiryAt: number | undefined;
  private gatewayServed: (id: string) => boolean = () => false;
  /**
   * Accounts a baseline demoted, whose next needs-login is a replay: it is set
   * without a push. Consumed by that needs-login, an accepted ok (a login
   * included) or the account's removal.
   */
  private readonly replayed = new Set<string>();

  constructor(private readonly deps: HealthDeps) {
    this.benches = new AccountBenchStore(
      `${deps.persistPath.replace(/\.json$/, "")}-benches.json`,
      deps.now,
    );
    try {
      const raw: unknown = JSON.parse(readFileSync(deps.persistPath, "utf8"));
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
      for (const [id, value] of Object.entries(raw)) {
        if (!/^[A-Za-z0-9_-]+$/.test(id) || !value || typeof value !== "object")
          continue;
        const h = value as AccountHealth & { wasConnected?: boolean };
        const observed =
          (h.state === "ok" || h.state === "needs-login") &&
          Number.isFinite(h.since);
        if (
          !observed &&
          !(
            h.state === "unknown" &&
            h.wasConnected === true &&
            h.since === null
          )
        )
          continue;
        if (h.reason !== undefined && h.reason !== REJECTED) continue;
        if (h.wasConnected === true) this.wasConnected.add(id);
        if (observed)
          this.health.set(id, {
            state: h.state,
            since: h.since,
            ...(h.reason ? { reason: h.reason } : {}),
          });
      }
    } catch {
      /* Missing or corrupt persistence is not a startup failure. */
    }
  }

  read(id: string, configured: boolean): AccountHealth {
    const health = configured ? (this.health.get(id) ?? UNKNOWN) : DISCONNECTED;
    const bench = this.benches.read(id);
    const result =
      health.state !== "needs-login" && bench
        ? {
            state: "limited" as const,
            since: bench.since,
            until: bench.until,
            ...(bench.model ? { model: bench.model } : {}),
          }
        : health;
    return this.benches.revision
      ? { ...result, benchRevision: this.benches.revision }
      : result;
  }

  bench(id: string, model: string) {
    return this.benches.read(id, model);
  }

  subscribeHealth(listener: () => void): () => void {
    this.healthListeners.add(listener);
    return () => this.healthListeners.delete(listener);
  }

  /** The single publication point, after the registry has read each credential once. */
  summaries(
    read: () => CredentialProfileSummary[],
  ): CredentialProfileSummary[] {
    this.benches.expire();
    const profiles = read();
    // Only subscription logins have health, benches and login alerts: an
    // account of any other kind is unknown here, so no evidence reaches it.
    const tracked = profiles.filter((profile) =>
      isSubscriptionAccountKind(profile.provider),
    );
    this.profiles = new Map(tracked.map((profile) => [profile.id, profile]));
    for (const profile of tracked)
      if (profile.health.reason !== DISCONNECTED.reason)
        this.rememberConnection(profile.id);
    for (const id of new Set([
      ...this.health.keys(),
      ...this.clocks.keys(),
      ...this.wasConnected,
      ...this.benches.ids(),
    ]))
      if (!this.profiles.has(id)) this.remove(id);
    this.persist();
    this.armExpiry();
    const healthProjection = JSON.stringify(
      profiles.map(({ id, health }) => [id, health]),
    );
    if (healthProjection !== this.lastHealthProjection) {
      this.lastHealthProjection = healthProjection;
      for (const listener of this.healthListeners) {
        try {
          listener();
        } catch {
          /* Independent invalidation listeners. */
        }
      }
    }
    const accounts = accountLoginAlerts(
      tracked.filter(
        (profile) =>
          this.wasConnected.has(profile.id) ||
          this.health.get(profile.id)?.state === "needs-login",
      ),
    );
    const projection = JSON.stringify(accounts);
    this.lastAlerts = accounts;
    if (projection !== this.lastProjection) {
      this.lastProjection = projection;
      for (const listener of this.listeners) {
        try {
          listener(accounts);
        } catch {
          /* Listeners are independent. */
        }
      }
    }
    return profiles;
  }

  dispose(): void {
    clearTimeout(this.expiryTimer);
    this.expiryTimer = undefined;
    this.expiryAt = undefined;
  }

  private armExpiry(): void {
    const until = this.benches.nextExpiry();
    if (until === this.expiryAt) return;
    this.dispose();
    if (until === undefined) return;
    this.expiryAt = until;
    this.expiryTimer = setTimeout(
      () => {
        this.expiryTimer = undefined;
        this.expiryAt = undefined;
        this.recordEvidence(() => this.deps.profiles());
      },
      Math.max(1, Math.min(until - this.deps.now(), 2_147_483_647)),
    );
    this.expiryTimer.unref();
  }

  alerts(): AccountLoginAlert[] {
    this.deps.profiles();
    return this.lastAlerts;
  }

  subscribe(listener: (accounts: AccountLoginAlert[]) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  observe(id: string): AccountObservation {
    const clock = this.clock(id);
    return { order: ++clock.counter, generation: clock.generation };
  }

  loginCompleted(id: string): void {
    this.recordEvidence(() => {
      this.replayed.delete(id);
      if (this.profiles.has(id)) this.clock(id).generation++;
      // A new login may run what the old one was refused, whatever this
      // store knows of the account.
      clearModelUnavailabilityOf(id);
      this.update(id, "ok");
    });
  }

  /** Which accounts the gateway serves; none until a link says so. */
  setGatewayServed(served: (id: string) => boolean): void {
    this.gatewayServed = served;
  }

  /** The gateway's renewal found the account needing a login, or no longer. */
  gatewayCredential(id: string, needsLogin: boolean): void {
    this.recordEvidence(() => {
      if (!this.gatewayServed(id)) {
        this.deps.profiles();
        return;
      }
      this.update(id, needsLogin ? "needs-login" : "ok", this.observe(id));
    });
  }

  /**
   * After a link connection is ready: every served account saved as
   * needs-login that the gateway does not report (`reported`) becomes unknown,
   * since nothing else would ever clear it. Its next needs-login is a replay.
   */
  gatewayBaseline(reported: readonly string[]): void {
    this.recordEvidence(() => {
      const still = new Set(reported);
      for (const [id, health] of this.health)
        if (
          health.state === "needs-login" &&
          !still.has(id) &&
          this.gatewayServed(id)
        ) {
          this.health.delete(id);
          this.replayed.add(id);
          this.dirty = true;
        }
      this.deps.profiles();
    });
  }

  runFailure(
    id: string,
    failure: RunFailureFacts | undefined,
    modelProvider: string | undefined,
    observation?: AccountObservation,
  ): void {
    this.recordEvidence(() => {
      const profile = this.profiles.get(id);
      if (
        profile &&
        isSubscriptionAccountModel(profile.provider, modelProvider) &&
        (failure?.kind === "quota" || failure?.kind === "rate_limit")
      ) {
        // Failure reports refresh order, never the start ticket's generation.
        const reported = this.observe(id);
        if (
          (observation?.generation ?? reported.generation) ===
          this.clock(id).generation
        )
          this.benches.failure(id, failure, reported.order);
      }
      if (
        profile &&
        isSubscriptionAccountModel(profile.provider, modelProvider) &&
        modelProvider !== undefined &&
        failure?.kind === "model_unavailable" &&
        failure.unavailableModelId
      ) {
        // Only the model is refused: the login, its limits and its health
        // stay as they are. A refusal seen before a completed login is the
        // old login's and marks nothing.
        if (
          (observation?.generation ?? this.clock(id).generation) ===
          this.clock(id).generation
        )
          markModelUnavailable(id, modelProvider, failure.unavailableModelId);
      }
      if (
        profile &&
        isSubscriptionAccountModel(profile.provider, modelProvider) &&
        failure?.kind === "auth" &&
        failure.loginDeath &&
        !this.gatewayServed(id)
      ) {
        const reported = this.observe(id);
        this.update(id, "needs-login", {
          ...reported,
          generation: observation?.generation ?? reported.generation,
        });
      } else this.deps.profiles();
    });
  }

  runWorking(
    id: string,
    modelProvider: string | undefined,
    observation?: AccountObservation,
    modelId?: string,
  ): void {
    this.recordEvidence(() => {
      const profile = this.profiles.get(id);
      if (
        profile &&
        isSubscriptionAccountModel(profile.provider, modelProvider)
      ) {
        const ticket = observation ?? this.observe(id);
        if (ticket.generation === this.clock(id).generation)
          this.benches.working(id, modelId, ticket.order);
        // The exact (provider, id) ran: a pi model id. Claude reports its
        // alias here, which names no concrete id, so it clears nothing.
        if (modelProvider !== undefined && modelId !== undefined)
          clearModelUnavailable(id, modelProvider, modelId);
        this.update(id, "ok", ticket);
      } else this.deps.profiles();
    });
  }

  usageSnapshot(
    id: string,
    snapshot: UsageEvidence,
    observation?: AccountObservation,
  ): void {
    this.recordEvidence(() => {
      const ticket = observation ?? this.observe(id);
      this.benchUsage(id, snapshot, ticket);
      if (
        "available" in snapshot
          ? snapshot.available
          : snapshot.rateLimitsAvailable === true
      )
        this.update(id, "ok", ticket);
      else if (
        "available" in snapshot &&
        snapshot.unavailableCode === "rejected" &&
        !this.gatewayServed(id)
      )
        this.update(id, "needs-login", ticket);
      else this.deps.profiles();
    });
  }

  private benchUsage(
    id: string,
    snapshot: UsageEvidence,
    ticket: AccountObservation,
  ): void {
    const profile = this.profiles.get(id);
    if (
      profile &&
      (profile.provider === "openai-codex") === "available" in snapshot &&
      ticket.generation === this.clock(id).generation
    )
      this.benches.usage(id, snapshot, ticket.order);
  }

  usageFailure(
    id: string,
    message: string,
    observation?: AccountObservation,
  ): void {
    this.recordEvidence(() => {
      if (
        !this.gatewayServed(id) &&
        runFailureFacts(analyzeProviderError(message)).loginDeath
      )
        this.update(id, "needs-login", observation);
      else this.deps.profiles();
    });
  }

  forget(id: string): void {
    this.recordEvidence(() => {
      clearModelUnavailabilityOf(id);
      this.remove(id);
      this.deps.profiles();
    });
  }

  /** Health must not change the caller's outcome or log provider/credential prose. */
  private recordEvidence(record: () => void): void {
    try {
      record();
    } catch {
      console.warn("[account-health] could not record account evidence");
    }
  }

  private update(
    id: string,
    state: "ok" | "needs-login",
    observation = this.observe(id),
  ): void {
    const profile = this.profiles.get(id);
    let notify = false;
    if (
      profile &&
      (state === "ok" || this.deps.hasCredential(id)) &&
      this.accept(id, observation)
    ) {
      const replay = this.replayed.delete(id);
      if (this.health.get(id)?.state !== state) {
        this.health.set(id, {
          state,
          since: this.deps.now(),
          ...(state === "needs-login" ? { reason: REJECTED } : {}),
        });
        this.dirty = true;
        notify = state === "needs-login" && profile.enabled && !replay;
      }
    }
    this.deps.profiles();
    if (notify && profile)
      void this.deps
        .push({
          title: `${profile.name} needs login`,
          body: REJECTED,
          navigatePath: accountSettingsPath(profile.provider),
        })
        .catch(() => {});
  }

  private rememberConnection(id: string): void {
    if (this.wasConnected.has(id)) return;
    this.wasConnected.add(id);
    this.dirty = true;
  }

  private remove(id: string): void {
    this.replayed.delete(id);
    this.benches.forget(id);
    if (this.health.delete(id)) this.dirty = true;
    if (this.wasConnected.delete(id)) this.dirty = true;
    this.clocks.delete(id);
    this.profiles.delete(id);
  }

  private clock(id: string): EvidenceClock {
    let clock = this.clocks.get(id);
    if (!clock) {
      clock = { order: 0, counter: 0, generation: 0 };
      this.clocks.set(id, clock);
    }
    return clock;
  }

  private accept(id: string, observation: AccountObservation): boolean {
    const clock = this.clock(id);
    if (
      observation.generation !== clock.generation ||
      observation.order < clock.order
    )
      return false;
    clock.order = observation.order;
    return true;
  }

  private persist(): void {
    if (!this.dirty) return;
    try {
      const entries: [string, AccountHealth & { wasConnected: boolean }][] = [
        ...new Set([...this.health.keys(), ...this.wasConnected]),
      ].map((id) => [
        id,
        {
          ...(this.health.get(id) ?? UNKNOWN),
          wasConnected: this.wasConnected.has(id),
        },
      ]);
      createPrivateJsonFile(this.deps.persistPath, "Account health", {
        privateDirectory: "create",
        compact: true,
      }).write(Object.fromEntries(entries));
      this.dirty = false;
    } catch {
      /* Health remains usable when persistence fails. */
    }
  }
}

let store: AccountHealthStore | undefined;
let announceCards: (() => void) | undefined;
let announceHealth: (() => void) | undefined;
let gatewayServed: (id: string) => boolean = () => false;
export function initializeAccountHealth(host: {
  broadcast: (message: ServerMessage) => void;
  push: HealthDeps["push"];
  profiles: HealthDeps["profiles"];
  hasCredential: HealthDeps["hasCredential"];
  subscribeChanges: (listener: (id: string) => void) => () => void;
  subscribeDeleted: (listener: (id: string) => void) => () => void;
}): void {
  if (store) return;
  store = new AccountHealthStore({
    profiles: host.profiles,
    hasCredential: host.hasCredential,
    now: Date.now,
    persistPath: join(DATA_DIR, "cache", "account-health.json"),
    push: host.push,
  });
  store.setGatewayServed(gatewayServed);
  host.profiles();
  announceCards = () => host.broadcast({ type: "accountHealthChanged" });
  announceHealth = () => {
    announceAccountCardsChanged();
    for (const listener of healthChangeListeners) {
      try {
        listener();
      } catch {
        /* Listeners are independent. */
      }
    }
  };
  store.subscribeHealth(announceHealth);
  store.subscribe((accounts) =>
    host.broadcast({ type: "accountLoginAlerts", accounts }),
  );
  host.subscribeChanges(() => host.profiles());
  host.subscribeDeleted((id) => store!.forget(id));
}

const healthChangeListeners = new Set<() => void>();

/**
 * Called whenever an account's health or bench changes (a login restored, a
 * bench expired), for server work that waits on one.
 */
export function subscribeAccountHealthChanges(
  listener: () => void,
): () => void {
  healthChangeListeners.add(listener);
  return () => healthChangeListeners.delete(listener);
}

/** Refresh browser account cards without waking work waiting on health. */
export function announceAccountCardsChanged(): void {
  try {
    announceCards?.();
  } catch {
    // Browser delivery must not interrupt registry reconciliation.
  }
}

/** Tells browsers and runtime listeners that account health changed. */
export function announceAccountHealthChanged(): void {
  announceHealth?.();
}

export function withAccountHealthProfiles(
  read: () => CredentialProfileSummary[],
): CredentialProfileSummary[] {
  return store?.summaries(read) ?? read();
}
export function readAccountHealth(
  id: string,
  configured: boolean,
): AccountHealth {
  return configured ? (store?.read(id, true) ?? UNKNOWN) : DISCONNECTED;
}
export function readAccountBench(id: string, model: string) {
  return store?.bench(id, model);
}
export function sendAccountLoginAlertsTo(connection: {
  send: (message: ServerMessage) => void;
}): void {
  connection.send({
    type: "accountLoginAlerts",
    accounts: store?.alerts() ?? [],
  });
}
export function observeAccountHealth(
  id: string,
): AccountObservation | undefined {
  return store?.observe(id);
}
export function reportAccountLoginCompleted(id: string): void {
  store?.loginCompleted(id);
}
export function reportAccountRunWorking(
  id: string,
  modelProvider: string | undefined,
  observation?: AccountObservation,
  modelId?: string,
): void {
  store?.runWorking(id, modelProvider, observation, modelId);
}
export function reportAccountRunFailure(
  id: string,
  failure: RunFailureFacts | undefined,
  modelProvider: string | undefined,
  observation?: AccountObservation,
): void {
  store?.runFailure(id, failure, modelProvider, observation);
}
export function reportAccountUsageSnapshot(
  id: string,
  snapshot: UsageEvidence,
  observation?: AccountObservation,
): void {
  store?.usageSnapshot(id, snapshot, observation);
}
/**
 * Which accounts the credential gateway serves (`gatewayHealth.ts`); this
 * module cannot import the link (`credentialProfiles.ts` imports it).
 */
export function setAccountHealthGatewayServed(
  served: (id: string) => boolean,
): void {
  gatewayServed = served;
  store?.setGatewayServed(served);
}
export function reportAccountGatewayCredential(
  id: string,
  needsLogin: boolean,
): void {
  store?.gatewayCredential(id, needsLogin);
}
export function reportAccountGatewayBaseline(
  reported: readonly string[],
): void {
  store?.gatewayBaseline(reported);
}
export function reportAccountUsageFailure(
  id: string,
  message: string,
  observation?: AccountObservation,
): void {
  store?.usageFailure(id, message, observation);
}

/** Only an explicit session binding can attribute health, never automatic selection. */
export function trackSessionRunHealth(
  host: {
    session: (
      sessionId: string,
    ) => { credentialProfileId?: string | null } | undefined;
    subscribeStarted: (
      listener: (
        sessionId: string,
        runId: string,
        modelProvider: string | undefined,
        modelId?: string,
      ) => void,
    ) => () => void;
    subscribeFailed: (
      listener: (report: RunFailureReport) => void,
    ) => () => void;
    subscribeClosed: (
      listener: (
        sessionId: string,
        runId: string,
        stopReason: AgentStopReason | undefined,
      ) => void,
    ) => () => void;
  },
  health = {
    observe: observeAccountHealth,
    failed: reportAccountRunFailure,
    working: reportAccountRunWorking,
  },
) {
  const runs = new Map<
    string,
    {
      runId: string;
      profileId: string;
      modelProvider: string | undefined;
      modelId: string | undefined;
      observation: AccountObservation | undefined;
    }
  >();
  const off = [
    host.subscribeStarted((sessionId, runId, modelProvider, modelId) => {
      runs.delete(sessionId);
      const profileId = host.session(sessionId)?.credentialProfileId;
      if (profileId)
        runs.set(sessionId, {
          runId,
          profileId,
          modelProvider,
          modelId,
          observation: health.observe(profileId),
        });
    }),
    host.subscribeFailed(({ sessionId, runId, failure }) => {
      const run = runs.get(sessionId);
      if (run?.runId !== runId) return;
      runs.delete(sessionId);
      // PA refused this run before the provider was asked: no evidence about
      // the account either way.
      if (failure?.localPolicy) return;
      health.failed(run.profileId, failure, run.modelProvider, run.observation);
    }),
    host.subscribeClosed((sessionId, runId, stopReason) => {
      const run = runs.get(sessionId);
      if (run?.runId !== runId) return;
      runs.delete(sessionId);
      if (stopReason === "end")
        health.working(
          run.profileId,
          run.modelProvider,
          run.observation,
          ...(run.modelId ? [run.modelId] : []),
        );
    }),
  ];
  return {
    dispose() {
      for (const unsubscribe of off) unsubscribe();
      runs.clear();
    },
  };
}
