import { checkAbort } from "./accountHost.ts";
import { openAccountRegistry } from "./accountRegistry.ts";
import { createAntigravityAccounts } from "./accounts.ts";
import { createBrokerAntigravityHost } from "./brokerHost.ts";
import { openInProcessAntigravity } from "./inProcess.ts";
import { opaqueId } from "./protocol.ts";
import { antigravitySlotId, canonicalAntigravityPaths } from "./slotPaths.ts";

type Paths = Readonly<{ cli: string; profileRoot: string }>;
type Registry = ReturnType<typeof openAccountRegistry>;
type Association = ReturnType<Registry["associations"]>[number];
type NativeView = Awaited<
  ReturnType<ReturnType<typeof createAntigravityAccounts>["adopt"]>
>;
type WorkerOptions = Parameters<typeof openInProcessAntigravity>[1];

const unavailable = "Antigravity account association is unavailable.";
const busyMessage = "Antigravity account owner is busy.";
const failedOwner =
  "Antigravity account owner requires offline reconciliation.";
const closed = "Antigravity account owner is closing or closed.";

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

  function disable(row: Association) {
    live.delete(row.accountId);
    registry.replace({ ...row, enabled: false }, true);
  }

  async function adoptSlot(
    accountId: string,
    slotId: string,
    observe: (email: string | null) => void,
    signal?: AbortSignal,
  ) {
    const host = await createBrokerAntigravityHost(paths);
    guard();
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
    return {
      slotId,
      logout: native.logout,
      view: Object.freeze({
        profileKey: native.profileKey,
        status: native.status,
        readQuota: native.readQuota,
        async open(options: WorkerOptions) {
          guard();
          requireAssociation(accountId, slotId);
          if (checking || busy.has(accountId)) throw new Error(busyMessage);
          // Hold admission until the loan settles, even if it is never spent.
          // Once spent, the native open independently holds it through cleanup.
          workerOpens++;
          try {
            return await openInProcessAntigravity(native, options);
          } finally {
            workerOpens--;
          }
        },
      }),
    };
  }

  async function resolveLive(
    accountId: string,
    expectedSlot: string,
    signal?: AbortSignal,
  ) {
    guard();
    checkAbort(signal);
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
      );
      guard();
      const binding = connected(row, native);
      live.set(accountId, binding);
      return binding;
    } finally {
      leave();
    }
  }

  return Object.freeze({
    configured() {
      return Object.freeze(
        registry
          .associations()
          .map(({ accountId, slotId, enabled }) =>
            Object.freeze({ accountId, slotId, enabled }),
          ),
      );
    },
    async enroll(accountId: string, slotId: string, signal?: AbortSignal) {
      guard();
      checkAbort(signal);
      if (!opaqueId(accountId) || !antigravitySlotId(slotId))
        throw new Error("Invalid Antigravity account or slot ID.");
      const leave = enter(accountId, true);
      try {
        const previous = current(accountId);
        if (
          registry
            .associations()
            .some(
              (row) =>
                row.slotId === slotId || row.retiredSlots.includes(slotId),
            )
        )
          throw new Error("Antigravity slot was already committed.");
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
    },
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
