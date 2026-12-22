import { expect, test, vi } from "vitest";
import { deferred } from "../test/deferred.ts";
import { createAntigravityAccounts } from "./accounts.ts";

type Owner = ReturnType<typeof createAntigravityAccounts>;
type Slot = Parameters<Owner["adopt"]>[1];
type Command = Parameters<Slot["exec"]>[0];
type Receipt = Awaited<ReturnType<Slot["exec"]>>;
const sentinel = "do-not-return-private-fixture-text";
const email = `${sentinel}@example.test`;
const other = "another@example.test";
const absent = "Error: not signed in; run 'agy login' to sign in\n";
const availability = "Antigravity login status is unavailable.";
const aborted = "Antigravity account operation was aborted.";
const busy = "Antigravity account is busy.";
const retired = "Antigravity account view is retired.";
const cleanup = "Antigravity slot cleanup was not confirmed.";
const loginFailed = "Antigravity private login failed.";
const logoutUnconfirmed = "Antigravity logout was not confirmed.";

function receipt(exitCode: number | null, stdout = "", stderr = ""): Receipt {
  return { exitCode, stdout: Buffer.from(stdout), stderr: Buffer.from(stderr) };
}

const positive = (subject = email) =>
  receipt(0, `Signed in as ${subject} (Google OAuth).\n`);
const negative = receipt(1, "", absent);

function fixture(isolationId: string, initial: Receipt = positive()) {
  // Every slot has identical paths inside its own namespace.
  const state = { status: initial };
  const slot = {
    isolationId,
    home: `/home/${sentinel}`,
    cli: "/bin/pilot",
    workspace: "/work/fixture",
    exec: vi.fn<Slot["exec"]>(async ({ args }) => {
      switch (args.join(" ")) {
        case "login --status":
          return state.status;
        case "usage --json":
          return receipt(
            0,
            JSON.stringify({
              status: "SUCCESS",
              command: { name: "usage", data: { groups: [] } },
            }),
          );
        case "logout":
          state.status = negative;
          return receipt(0);
        default:
          throw new Error(sentinel);
      }
    }),
    launch: vi.fn<Slot["launch"]>(() => {
      throw new Error(sentinel);
    }),
    privateLogin: vi.fn<Slot["privateLogin"]>(async () => {
      state.status = positive();
      return 0;
    }),
    confirmQuiet: vi.fn<Slot["confirmQuiet"]>(async () => true),
  } satisfies Slot;
  return { slot, state };
}

async function fixedError(promise: Promise<unknown>, message: string) {
  const error: unknown = await promise.catch((err: unknown) => err);
  expect(error).toBeInstanceOf(Error);
  expect(error).toMatchObject({ message });
  expect(error).not.toHaveProperty("cause");
  expect(String(error)).not.toContain(sentinel);
  expect(JSON.stringify(error)).not.toContain(sentinel);
}

function commandTrace(slot: ReturnType<typeof fixture>["slot"]) {
  return slot.exec.mock.calls.map(([spec]) => spec.args);
}

const openOptions = { model: "model", effort: "low" };

test("captures slot authority once, reserves both IDs before host calls, and admits other slots independently", async () => {
  const owner = createAntigravityAccounts();
  const a = fixture("slot-a");
  const b = fixture("slot-b", positive(other));
  const status = deferred<Receipt>();
  const original = { ...a.slot };
  const reentered = deferred<void>();
  a.slot.exec.mockImplementationOnce(async () => {
    await fixedError(owner.adopt("a", b.slot), busy);
    await fixedError(
      owner.adopt("alias", a.slot),
      "Antigravity slot was already used.",
    );
    reentered.resolve();
    return status.promise;
  });
  const pending = owner.adopt("a", a.slot);
  await reentered.promise;
  Object.assign(a.slot, {
    ...b.slot,
    cli: "/different",
    workspace: "/foreign",
  });
  const viewB = await owner.adopt("b", b.slot);
  status.resolve(positive());
  const viewA = await pending;
  expect(Object.isFrozen(viewA)).toBe(true);
  expect(Object.keys(viewA).sort()).toEqual([
    "disconnect",
    "logout",
    "open",
    "profileKey",
    "readQuota",
    "status",
  ]);
  expect(viewA.profileKey).not.toBe(viewB.profileKey);
  await expect(viewA.status()).resolves.toBe("connected");
  expect(commandTrace(original)).toEqual([
    ["login", "--status"],
    ["login", "--status"],
  ]);
  expect(commandTrace(b.slot)).toEqual([["login", "--status"]]);
  expect(original.confirmQuiet).toHaveBeenCalledTimes(2);
  const [spec] = original.exec.mock.calls[1]!;
  expect(spec).toMatchObject({
    file: original.cli,
    cwd: original.home,
    env: { HOME: original.home },
    maxOutputBytes: 32 * 1024,
    timeoutMs: 20_000,
  });
  expect(
    Object.isFrozen(spec) &&
      Object.isFrozen(spec.env) &&
      Object.isFrozen(spec.args),
  ).toBe(true);
  await fixedError(
    owner.adopt("a", a.slot),
    "Antigravity account is already connected.",
  );
});

test("rejects malformed, relative, aliased or overlapping slot authority without issuing commands", async () => {
  const owner = createAntigravityAccounts();
  const { slot } = fixture("only-slot");
  for (const fields of [
    { isolationId: "   " },
    { isolationId: "x".repeat(1025) },
    { isolationId: "slot\0id" },
    { cli: "relative" },
    { cli: slot.home + "/child" },
    { cli: slot.workspace + "/child" },
    { home: slot.home + "/../home" },
    { home: slot.home + "/" },
    { workspace: slot.workspace + "\0" },
    { workspace: slot.home },
    { workspace: slot.home + "/child" },
    { home: slot.workspace + "/child" },
    { launch: null },
    { exec: null },
    { privateLogin: null },
    { confirmQuiet: null },
  ]) {
    await fixedError(
      owner.adopt("a", { ...slot, ...fields } as Slot),
      "Invalid Antigravity account slot.",
    );
  }
  await fixedError(owner.login("\0", slot), "Invalid Antigravity account ID.");
  expect(slot.exec).not.toHaveBeenCalled();
  expect(slot.privateLogin).not.toHaveBeenCalled();
  await owner.adopt("a", slot);
});

test.each([
  ["offline exit 1", receipt(1, "", sentinel)],
  ["exit 1 alone", receipt(1)],
  ["absence on stdout", receipt(1, absent)],
  ["absence at exit 0", receipt(0, "", absent)],
  ["mixed absence channels", receipt(1, sentinel, absent)],
  ["presence on stderr", receipt(0, "", positive().stdout.toString())],
  ["mixed presence channels", { ...positive(), stderr: Buffer.from(sentinel) }],
  ["extra lines", receipt(0, positive().stdout.toString() + "\n")],
  ["incomplete line", receipt(0, positive().stdout.toString().trimEnd())],
  ["unknown method", receipt(0, `Signed in as ${email} (Other).\n`)],
  ["BOM", receipt(0, "\ufeff" + positive().stdout.toString())],
  ["non-ASCII email", positive("é@example.test")],
  ["invalid domain", positive("local@-bad.example.test")],
  ["control in email", positive("local\x01@example.test")],
  ["invalid UTF-8", { ...positive(), stdout: Buffer.from([0xff]) }],
  ["stdout overflow", { ...positive(), stdout: Buffer.alloc(32769) }],
  ["stderr overflow", { ...positive(), stderr: Buffer.alloc(32769) }],
  ["signal exit", { ...positive(), exitCode: null }],
])("does not infer presence or absence from %s", async (_name, status) => {
  const owner = createAntigravityAccounts();
  const { slot } = fixture("slot", status);
  await fixedError(owner.login("a", slot), availability);
  await fixedError(
    owner.adopt("b", slot),
    "Antigravity slot was already used.",
  );
  expect(slot.privateLogin).not.toHaveBeenCalled();
  expect(slot.confirmQuiet).toHaveBeenCalledTimes(1);
  expect(commandTrace(slot)).toEqual([["login", "--status"]]);
});

test("requires fresh positive evidence and preserves the current generation on candidate failure", async () => {
  const owner = createAntigravityAccounts();
  const original = fixture("original");
  const current = await owner.adopt("a", original.slot);
  const occupied = fixture("occupied");
  await fixedError(
    owner.login("a", occupied.slot),
    "Antigravity login requires a signed-out slot.",
  );
  expect(occupied.slot.privateLogin).not.toHaveBeenCalled();
  const terminal = fixture("terminal", negative);
  terminal.slot.privateLogin.mockResolvedValueOnce(7);
  await fixedError(owner.login("a", terminal.slot), loginFailed);
  expect(commandTrace(terminal.slot)).toEqual([["login", "--status"]]);
  expect(terminal.slot.confirmQuiet).toHaveBeenCalledTimes(2);

  const exception = fixture("private-exception", negative);
  exception.slot.privateLogin.mockRejectedValueOnce(new Error(sentinel));
  await fixedError(owner.login("a", exception.slot), loginFailed);
  expect(exception.slot.confirmQuiet).toHaveBeenCalledTimes(2);

  for (const [id, status, message] of [
    [
      "drift",
      positive(email.toUpperCase()),
      "Antigravity login identity changed.",
    ],
    ["unavailable", receipt(1, "", sentinel), availability],
    ["absent", negative, "Antigravity account is signed out."],
  ] as const) {
    const candidate = fixture(id, negative);
    candidate.slot.privateLogin.mockImplementationOnce(async () => {
      candidate.state.status = status;
      return 0;
    });
    await fixedError(owner.login("a", candidate.slot), message);
    expect(commandTrace(candidate.slot)).toEqual([
      ["login", "--status"],
      ["login", "--status"],
    ]);
    expect(candidate.slot.confirmQuiet).toHaveBeenCalledTimes(3);
    await expect(current.status()).resolves.toBe("connected");
  }
  const failedCleanup = fixture("uncertain", negative);
  failedCleanup.slot.confirmQuiet
    .mockResolvedValueOnce(true)
    .mockRejectedValueOnce(new Error(sentinel));
  await fixedError(owner.login("a", failedCleanup.slot), cleanup);
  await expect(current.status()).resolves.toBe("connected");

  const good = fixture("good", negative);
  const successor = await owner.login("a", good.slot);
  const [terminalSpec] = good.slot.privateLogin.mock.calls[0]!;
  expect(terminalSpec).toMatchObject({
    args: ["login", "--no-browser"],
    cwd: good.slot.home,
    env: { HOME: good.slot.home },
    timeoutMs: 600_000,
  });
  expect(Object.keys(terminalSpec).sort()).toEqual([
    "args",
    "cwd",
    "env",
    "file",
    "signal",
    "timeoutMs",
  ]);
  expect(successor.profileKey).not.toBe(current.profileKey);
  await fixedError(current.logout(), retired);
  expect(() => current.disconnect()).toThrow(retired);
  expect(commandTrace(original.slot).flat()).not.toContain("logout");
  await expect(successor.status()).resolves.toBe("connected");
});

test.each(["abort", "deadline"])(
  "does not publish late terminal success after %s or unlock until cleanup",
  async (reason) => {
    vi.useFakeTimers();
    try {
      const owner = createAntigravityAccounts();
      const original = fixture("original");
      const current = await owner.adopt("a", original.slot);
      const candidate = fixture("candidate", negative);
      const terminal = deferred<number>();
      const started = deferred<AbortSignal>();
      const cleaning = deferred<void>();
      const confirmed = deferred<boolean>();
      const abort = new AbortController();
      candidate.slot.privateLogin.mockImplementationOnce(({ signal }) => {
        started.resolve(signal);
        return terminal.promise;
      });
      candidate.slot.confirmQuiet
        .mockResolvedValueOnce(true)
        .mockImplementationOnce(() => {
          cleaning.resolve();
          return confirmed.promise;
        });
      const pending = owner.login("a", candidate.slot, abort.signal);
      const portSignal = await started.promise;
      if (reason === "abort") abort.abort(new Error(sentinel));
      else await vi.advanceTimersByTimeAsync(600_000);
      expect(portSignal.aborted).toBe(true);
      expect(String(portSignal.reason)).not.toContain(sentinel);
      await fixedError(current.status(), busy);
      await expect(
        owner.adopt("b", fixture("independent").slot),
      ).resolves.toBeDefined();
      terminal.resolve(0);
      await cleaning.promise;
      await fixedError(owner.login("a", fixture("competitor").slot), busy);
      confirmed.resolve(true);
      await fixedError(
        pending,
        reason === "abort"
          ? aborted
          : "Antigravity account operation timed out.",
      );
      expect(commandTrace(candidate.slot)).toEqual([["login", "--status"]]);
      await expect(current.status()).resolves.toBe("connected");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  },
);

test("begins no effects on pre-abort, and ignores a completed probe if cancelled during cleanup", async () => {
  const owner = createAntigravityAccounts();
  const a = fixture("a");
  const already = AbortSignal.abort(new Error(sentinel));
  await fixedError(owner.adopt("a", a.slot, already), aborted);
  await fixedError(owner.login("a", a.slot, already), aborted);
  expect(a.slot.exec).not.toHaveBeenCalled();
  const view = await owner.adopt("a", a.slot);
  await fixedError(view.status(already), aborted);
  await fixedError(view.open({ ...openOptions, signal: already }), aborted);
  await fixedError(view.readQuota({ signal: already }), aborted);
  await fixedError(view.logout(already), aborted);
  expect(commandTrace(a.slot)).toEqual([["login", "--status"]]);
  const stopped = new AbortController();
  const cleaning = deferred<void>();
  const confirmed = deferred<boolean>();
  a.slot.confirmQuiet.mockImplementationOnce(() => {
    cleaning.resolve();
    return confirmed.promise;
  });
  const opening = view.open({ ...openOptions, signal: stopped.signal });
  await cleaning.promise;
  stopped.abort(new Error(sentinel));
  await fixedError(view.readQuota(), busy);
  confirmed.resolve(true);
  await fixedError(opening, aborted);
  expect(a.slot.launch).not.toHaveBeenCalled();
  await expect(view.status()).resolves.toBe("connected");
});

test("holds admission on a launch exception and on a quota abort until confirmed cleanup", async () => {
  const owner = createAntigravityAccounts();
  const a = fixture("a");
  const view = await owner.adopt("a", a.slot);
  const cleaning = deferred<void>();
  const confirmed = deferred<boolean>();
  a.slot.confirmQuiet.mockResolvedValueOnce(true).mockImplementationOnce(() => {
    cleaning.resolve();
    return confirmed.promise;
  });
  const throwing = view.open(openOptions);
  await cleaning.promise;
  expect(() => view.disconnect()).toThrow(busy);
  await fixedError(view.logout(), busy);
  await fixedError(view.open(openOptions), busy);
  confirmed.resolve(true);
  await fixedError(throwing, "Antigravity ACP child could not be launched.");

  const quota = deferred<Receipt>();
  const running = deferred<Command>();
  const settled = deferred<boolean>();
  const settling = deferred<void>();
  a.slot.exec
    .mockResolvedValueOnce(positive())
    .mockImplementationOnce((spec) => {
      running.resolve(spec);
      return quota.promise;
    });
  a.slot.confirmQuiet.mockResolvedValueOnce(true).mockImplementationOnce(() => {
    settling.resolve();
    return settled.promise;
  });
  const abort = new AbortController();
  const options = { signal: abort.signal, timeoutMs: 2_000 };
  const reading = view.readQuota(options);
  options.timeoutMs = 1;
  const { signal, timeoutMs } = await running.promise;
  expect(timeoutMs).toBe(2_000);
  abort.abort(new Error(sentinel));
  expect(signal.aborted).toBe(true);
  await fixedError(view.status(), busy);
  quota.resolve(receipt(0, sentinel));
  await settling.promise;
  await fixedError(view.readQuota(), busy);
  settled.resolve(true);
  await fixedError(reading, "Antigravity quota read was aborted.");
  await expect(view.readQuota()).resolves.toMatchObject({
    kind: "unavailable",
    profileKey: view.profileKey,
  });
  await expect(view.status()).resolves.toBe("connected");
});

test("times out cleanup, retires only that slot, and cannot be revived by a late receipt", async () => {
  vi.useFakeTimers();
  try {
    const owner = createAntigravityAccounts();
    const a = fixture("a");
    const view = await owner.adopt("a", a.slot);
    const pending = deferred<boolean>();
    const started = deferred<AbortSignal>();
    a.slot.confirmQuiet.mockImplementationOnce(({ signal }) => {
      started.resolve(signal);
      return pending.promise;
    });
    const probing = fixedError(view.status(), cleanup);
    const cleanupSignal = await started.promise;
    await fixedError(view.logout(), busy);
    await vi.advanceTimersByTimeAsync(20_000);
    await probing;
    expect(cleanupSignal.aborted).toBe(true);
    pending.resolve(true);
    await fixedError(view.status(), retired);
    await fixedError(
      owner.adopt("a", a.slot),
      "Antigravity slot was already used.",
    );
    const replacement = await owner.adopt("a", fixture("replacement").slot);
    await expect(replacement.status()).resolves.toBe("connected");
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

test("observation failures are recoverable but absence and drift retire the view without destructive commands", async () => {
  const owner = createAntigravityAccounts();
  const a = fixture("a");
  const view = await owner.adopt("a", a.slot);
  a.slot.exec.mockRejectedValueOnce(new Error(sentinel));
  await fixedError(view.readQuota(), availability);
  a.state.status = receipt(1, "", sentinel);
  await fixedError(view.logout(), availability);
  a.state.status = positive();
  await expect(view.status()).resolves.toBe("connected");
  a.state.status = positive(other);
  await fixedError(view.logout(), "Antigravity login identity changed.");
  await fixedError(view.open(openOptions), retired);
  expect(commandTrace(a.slot).flat()).not.toContain("logout");
  expect(a.slot.privateLogin).not.toHaveBeenCalled();
  expect(a.slot.launch).not.toHaveBeenCalled();
  await fixedError(
    owner.adopt("a", fixture("different", positive(other)).slot),
    "Antigravity login identity changed.",
  );
  const b = fixture("b");
  const replacement = await owner.adopt("a", b.slot);
  b.state.status = negative;
  await fixedError(
    replacement.open(openOptions),
    "Antigravity account is signed out.",
  );
  await fixedError(replacement.status(), retired);
  expect(b.slot.launch).not.toHaveBeenCalled();
});

test("distinguishes disconnect from verified logout and refuses a handle from a restarted owner", async () => {
  const owner = createAntigravityAccounts();
  const a = fixture("a");
  const view = await owner.adopt("a", a.slot);
  view.disconnect();
  expect(commandTrace(a.slot)).toEqual([["login", "--status"]]);
  await fixedError(view.status(), retired);
  const resumedOwner = createAntigravityAccounts();
  const freshView = await resumedOwner.adopt("a", a.slot);
  const count = a.slot.exec.mock.calls.length;
  await fixedError(
    freshView.open({
      ...openOptions,
      resume: { profileKey: view.profileKey, sessionId: "old-session" },
    }),
    "Invalid Antigravity resume binding.",
  );
  expect(a.slot.exec).toHaveBeenCalledTimes(count);
  await freshView.logout();
  expect(commandTrace(a.slot).slice(count)).toEqual([
    ["login", "--status"],
    ["logout"],
    ["login", "--status"],
  ]);
  await fixedError(freshView.logout(), retired);
  expect(a.slot.privateLogin).not.toHaveBeenCalled();
});

test("cancelled logout stays retired and busy through the irreversible command's receipt", async () => {
  const owner = createAntigravityAccounts();
  const a = fixture("a");
  const view = await owner.adopt("a", a.slot);
  const abort = new AbortController();
  const pending = deferred<Receipt>();
  const running = deferred<AbortSignal>();
  a.slot.exec
    .mockResolvedValueOnce(positive())
    .mockImplementationOnce(({ signal }) => {
      running.resolve(signal);
      return pending.promise;
    });
  const loggingOut = view.logout(abort.signal);
  const signal = await running.promise;
  abort.abort(new Error(sentinel));
  expect(signal.aborted).toBe(true);
  await fixedError(view.status(), retired);
  await fixedError(owner.adopt("a", fixture("replacement").slot), busy);
  pending.resolve(receipt(0));
  await fixedError(loggingOut, logoutUnconfirmed);
  expect(commandTrace(a.slot)).toEqual([
    ["login", "--status"],
    ["login", "--status"],
    ["logout"],
  ]);
  expect(a.slot.confirmQuiet).toHaveBeenCalledTimes(3);
  await fixedError(view.status(), retired);
});

test.each(["nonzero", "still signed in", "lost cleanup"])(
  "uncertain logout never restores the old view: %s",
  async (reason) => {
    const owner = createAntigravityAccounts();
    const a = fixture("a");
    const view = await owner.adopt("a", a.slot);
    a.slot.exec
      .mockResolvedValueOnce(positive())
      .mockResolvedValueOnce(
        reason === "nonzero" ? receipt(7, "", sentinel) : receipt(0),
      );
    if (reason === "lost cleanup")
      a.slot.confirmQuiet
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(false);
    await fixedError(view.logout(), logoutUnconfirmed);
    await fixedError(view.readQuota(), retired);
    const commands = [["login", "--status"], ["login", "--status"], ["logout"]];
    if (reason === "still signed in") commands.push(["login", "--status"]);
    expect(commandTrace(a.slot)).toEqual(commands);
  },
);
