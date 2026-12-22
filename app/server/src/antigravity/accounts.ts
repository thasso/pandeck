import { randomUUID } from "node:crypto";
import {
  type AccountSlot,
  boundedCommand,
  CAPTURE_BYTES,
  captureSlot,
  checkAbort,
  CHECK_MS,
  confirmedQuiet,
  LOGIN_MS,
  observedEmail,
  withinOutputLimit,
} from "./accountHost.ts";
import { antigravityCommand, bindAntigravityProfile } from "./profile.ts";
import { opaqueId } from "./protocol.ts";
import { acpDeadlines } from "./session.ts";

type Profile = ReturnType<typeof bindAntigravityProfile>;
type OpenOptions = Omit<Parameters<Profile["open"]>[0], "cwd">;
type QuotaOptions = Parameters<Profile["readQuota"]>[1];

const statusUnavailable = "Antigravity login status is unavailable.";
const signedOut = "Antigravity account is signed out.";
const changedIdentity = "Antigravity login identity changed.";
const busyMessage = "Antigravity account is busy.";

function slotCommands(slot: AccountSlot, fence: () => void) {
  const { cli, home, exec, privateLogin } = slot;
  async function confirmQuiet() {
    if (await confirmedQuiet(slot)) return;
    fence();
    throw new Error("Antigravity slot cleanup was not confirmed.");
  }

  async function run<T>(
    timeoutMs: number,
    signal: AbortSignal | undefined,
    invoke: Parameters<typeof boundedCommand<T>>[2],
    failure: string,
  ): Promise<T> {
    let attempted = false;
    let result: T;
    try {
      result = await boundedCommand(
        timeoutMs,
        signal,
        (limits) => {
          attempted = true;
          return invoke(limits);
        },
        failure,
      );
    } finally {
      if (attempted) await confirmQuiet();
    }
    checkAbort(signal);
    return result;
  }

  function captured(
    args: string[],
    signal: AbortSignal | undefined,
    failure: string,
  ) {
    const spec = antigravityCommand(cli, home, home, ...args);
    return run(
      CHECK_MS,
      signal,
      async (limits) => {
        const result = await exec(
          Object.freeze({ ...spec, ...limits, maxOutputBytes: CAPTURE_BYTES }),
        );
        if (!withinOutputLimit(result, CAPTURE_BYTES)) throw new Error(failure);
        return result;
      },
      failure,
    );
  }

  async function probe(signal?: AbortSignal): Promise<string | null> {
    const email = observedEmail(
      await captured(["login", "--status"], signal, statusUnavailable),
    );
    checkAbort(signal);
    if (email === undefined) throw new Error(statusUnavailable);
    return email;
  }

  return {
    confirmQuiet,
    probe,
    async privateSignIn(signal?: AbortSignal) {
      const command = antigravityCommand(
        cli,
        home,
        home,
        "login",
        "--no-browser",
      );
      const failure = "Antigravity private login failed.";
      if (
        (await run(
          LOGIN_MS,
          signal,
          (limits) => privateLogin(Object.freeze({ ...command, ...limits })),
          failure,
        )) !== 0
      )
        throw new Error(failure);
    },
    async logout(signal?: AbortSignal) {
      const failure = "Antigravity logout was not confirmed.";
      try {
        if (
          (await captured(["logout"], signal, failure)).exitCode === 0 &&
          (await probe(signal)) === null
        ) {
          checkAbort(signal);
          return;
        }
      } catch {
        // After dispatch, neither exit failure nor cancellation proves no effect.
      }
      throw new Error(failure);
    },
  };
}

/** One owner per trusted coordinator. No persistence or ambient host access. */
export function createAntigravityAccounts() {
  const usedSlots = new Set<string>();
  const busy = new Set<string>();
  const current = new Map<string, { email: string }>();
  // Retirement drops authority, not the identity pinned to the logical account.
  const identities = new Map<string, string>();

  function acquire(accountId: string): () => void {
    if (busy.has(accountId)) throw new Error(busyMessage);
    busy.add(accountId);
    return () => {
      busy.delete(accountId);
    };
  }

  function connect(
    accountId: string,
    generation: { email: string },
    slot: AccountSlot,
    commands: ReturnType<typeof slotCommands>,
  ) {
    const profileKey = randomUUID();
    const profile = bindAntigravityProfile({
      profileKey,
      home: slot.home,
      cli: slot.cli,
    });
    const { launch, exec, workspace } = slot;

    function requireCurrent() {
      if (current.get(accountId) !== generation)
        throw new Error("Antigravity account view is retired.");
    }

    function enter() {
      requireCurrent();
      return acquire(accountId);
    }

    async function verify(signal?: AbortSignal) {
      const email = await commands.probe(signal);
      checkAbort(signal);
      if (email !== generation.email) {
        current.delete(accountId);
        throw new Error(email === null ? signedOut : changedIdentity);
      }
    }

    return Object.freeze({
      profileKey,
      async status(signal?: AbortSignal) {
        const release = enter();
        try {
          await verify(signal);
          checkAbort(signal);
          return "connected" as const;
        } finally {
          release();
        }
      },
      async open(options: OpenOptions) {
        const release = enter();
        let attempted = false;
        let handedOff = false;
        try {
          // Pick only known fields, including nested values, before the probe.
          const { model, effort, resume, signal, deadlines } = options;
          const handle = resume && {
            profileKey: resume.profileKey,
            sessionId: resume.sessionId,
          };
          if (
            resume !== undefined &&
            (!handle ||
              handle.profileKey !== profileKey ||
              !opaqueId(handle.sessionId))
          )
            throw new Error("Invalid Antigravity resume binding.");
          const limits = acpDeadlines(deadlines);
          await verify(signal);
          checkAbort(signal);
          const session = await profile.open(
            {
              cwd: workspace,
              model,
              effort,
              deadlines: limits,
              ...(handle !== undefined ? { resume: handle } : {}),
              ...(signal !== undefined ? { signal } : {}),
            },
            (command) => {
              attempted = true;
              return launch(command);
            },
          );
          async function disposeAndConfirm() {
            try {
              await session.dispose();
            } finally {
              try {
                await commands.confirmQuiet();
              } finally {
                release();
              }
            }
          }
          let disposing: Promise<void> | undefined;
          function dispose() {
            return (disposing ??= disposeAndConfirm());
          }
          if (signal?.aborted) {
            await session.dispose();
            checkAbort(signal);
          }
          handedOff = true;
          return Object.freeze({
            handle: session.handle,
            prompt: session.prompt,
            dispose,
          });
        } finally {
          if (!handedOff) {
            try {
              if (attempted) await commands.confirmQuiet();
            } finally {
              release();
            }
          }
        }
      },
      async readQuota(options?: QuotaOptions) {
        const release = enter();
        let attempted = false;
        try {
          const { signal, timeoutMs } = options ?? {};
          await verify(signal);
          let result: Awaited<ReturnType<Profile["readQuota"]>>;
          try {
            result = await profile.readQuota(
              async (command) => {
                attempted = true;
                const receipt = await exec(command);
                if (!withinOutputLimit(receipt, command.maxOutputBytes))
                  throw new Error("Antigravity quota command failed.");
                return { stdout: receipt.stdout, exitCode: receipt.exitCode };
              },
              {
                ...(signal !== undefined ? { signal } : {}),
                ...(timeoutMs !== undefined ? { timeoutMs } : {}),
              },
            );
          } finally {
            if (attempted) await commands.confirmQuiet();
          }
          checkAbort(signal);
          return result;
        } finally {
          release();
        }
      },
      disconnect() {
        requireCurrent();
        if (busy.has(accountId)) throw new Error(busyMessage);
        current.delete(accountId);
      },
      async logout(signal?: AbortSignal) {
        const release = enter();
        try {
          await verify(signal);
          checkAbort(signal);
          current.delete(accountId);
          await commands.logout(signal);
          if (signal?.aborted)
            throw new Error("Antigravity logout was not confirmed.");
        } finally {
          release();
        }
      },
    });
  }

  async function bind(
    accountId: string,
    input: AccountSlot,
    interactive: boolean,
    signal?: AbortSignal,
  ) {
    if (!opaqueId(accountId))
      throw new Error("Invalid Antigravity account ID.");
    checkAbort(signal);
    const release = acquire(accountId);
    try {
      const previous = current.get(accountId);
      if (!interactive && previous)
        throw new Error("Antigravity account is already connected.");
      const slot = captureSlot(input);
      checkAbort(signal);
      if (usedSlots.has(slot.isolationId))
        throw new Error("Antigravity slot was already used.");
      usedSlots.add(slot.isolationId);

      let generation: { email: string } | undefined;
      const commands = slotCommands(slot, () => {
        if (generation && current.get(accountId) === generation)
          current.delete(accountId);
      });
      let email = await commands.probe(signal);
      if (interactive) {
        if (email !== null)
          throw new Error("Antigravity login requires a signed-out slot.");
        await commands.privateSignIn(signal);
        email = await commands.probe(signal);
      }
      checkAbort(signal);
      if (email === null) throw new Error(signedOut);
      const expected = identities.get(accountId);
      if (expected !== undefined && email !== expected)
        throw new Error(changedIdentity);
      generation = { email };
      const view = connect(accountId, generation, slot, commands);
      identities.set(accountId, email);
      current.set(accountId, generation);
      return view;
    } finally {
      release();
    }
  }

  return Object.freeze({
    adopt: (accountId: string, slot: AccountSlot, signal?: AbortSignal) =>
      bind(accountId, slot, false, signal),
    login: (accountId: string, freshSlot: AccountSlot, signal?: AbortSignal) =>
      bind(accountId, freshSlot, true, signal),
  });
}
