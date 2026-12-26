import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  watch,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, expect, test, vi } from "vitest";
import {
  pipedSpawnBrokerReady,
  spawnBrokerPidForTests,
} from "../spawnBroker.ts";
import { deferred } from "../test/deferred.ts";
import {
  ensureInProcessWorker,
  inProcessWorkerEnginesForTests,
  inProcessWorkerQuiescentForTests,
} from "../workers/inProcessWorker.ts";
import { CAPTURE_BYTES } from "./accountHost.ts";
import { createAntigravityAccounts } from "./accounts.ts";
import { createBrokerAntigravityHost } from "./brokerHost.ts";
import type { openInProcessAntigravity } from "./inProcess.ts";
import { antigravityCommand } from "./profile.ts";
import { QUOTA_CAPTURE_BYTES } from "./quota.ts";
import { workerFixture } from "./workerFixture.ts";

const SELECT = { model: "exact-model", effort: "exact-effort" };
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  const errors = [];
  for (const cleanup of cleanups.splice(0).reverse()) {
    try {
      await cleanup();
    } catch (error) {
      errors.push(error);
    }
  }
  vi.unstubAllEnvs();
  if (errors.length)
    throw new AggregateError(
      errors,
      "Synthetic broker fixture cleanup failed.",
    );
});

type TraceRow = {
  argv?: string[];
  cwd?: string;
  env?: string[];
  parent?: number;
  pid?: number;
  method?: string;
  params?: Record<string, unknown>;
};

function groupPresent(pid: number) {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw e;
  }
}

async function fixture() {
  vi.stubEnv("ASSISTANT_SPAWN_BROKER", "1");
  const root = mkdtempSync(join(realpathSync(tmpdir()), "agy-broker-host-"));
  const pids = new Set<number>();
  const releases: (() => void)[] = [];
  cleanups.push(() => {
    try {
      for (const pid of pids)
        if (groupPresent(pid)) process.kill(-pid, "SIGKILL");
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });
  const profileRoot = join(root, "profiles");
  mkdirSync(profileRoot, { mode: 0o700 });
  const cli = join(root, "synthetic-peer.cjs");
  writeFileSync(cli, `#!${realpathSync(process.execPath)}\n${workerFixture}`, {
    mode: 0o700,
  });
  const host = await createBrokerAntigravityHost({ cli, profileRoot });
  const owner = createAntigravityAccounts();
  const gone = async (pid: number) => {
    const deadline = performance.now() + 1_000;
    while (groupPresent(pid) && performance.now() < deadline) await delay(20);
    expect(groupPresent(pid)).toBe(false);
    pids.delete(pid);
  };
  const provision = (id: string, extra: Record<string, unknown> = {}) => {
    const parent = join(profileRoot, id);
    const home = join(parent, "home");
    const workspace = join(parent, "work");
    for (const dir of [parent, home, workspace])
      mkdirSync(dir, { mode: 0o700 });
    const slot = host.adoptSlot(id);
    const configure = (options = extra) =>
      writeFileSync(
        join(home, "fixture.json"),
        JSON.stringify({
          email: `test-${id}@example.test`,
          group: id,
          workspace,
          ...options,
        }),
      );
    configure();
    const releaseClose = () => writeFileSync(join(home, "release-close"), "");
    const releaseInitialize = () =>
      writeFileSync(join(home, "release-initialize"), "");
    releases.push(releaseClose, releaseInitialize);
    const tracePath = join(home, "trace");
    const trace = (): TraceRow[] => {
      if (!existsSync(tracePath)) return [];
      // appendFileSync writes each short trace row in one call. Ignore a final
      // partial row while observing a live synthetic executable.
      const lines = readFileSync(tracePath, "utf8").split("\n");
      return lines.slice(0, -1).map((row) => JSON.parse(row) as TraceRow);
    };
    const children = () =>
      trace()
        .filter(({ argv }) => argv?.[0] === "acp")
        .map(({ pid }) => pid!);
    const seen = (predicate: (row: TraceRow) => boolean) =>
      new Promise<TraceRow>((resolve, reject) => {
        const inspect = () => {
          const found = trace().find(predicate);
          if (found) {
            watcher.close();
            clearTimeout(timer);
            resolve(found);
          }
        };
        const watcher = watch(home, inspect);
        const timer = setTimeout(() => {
          watcher.close();
          reject(new Error("Synthetic process did not reach its barrier."));
        }, 5_000);
        inspect();
      });
    const track = (pid: number) => {
      if (Number.isSafeInteger(pid) && pid > 1 && groupPresent(pid))
        pids.add(pid);
      return pid;
    };
    return {
      slot,
      home,
      workspace,
      trace,
      configure,
      children,
      seen,
      track,
      releaseClose,
      releaseInitialize,
    };
  };
  return {
    host,
    owner,
    profileRoot,
    cli,
    provision,
    gone,
    releaseBarriers: () => releases.forEach((release) => release()),
  };
}

async function worker(releaseBarriers: () => void) {
  const connection = ensureInProcessWorker();
  const quiet = inProcessWorkerQuiescentForTests();
  const { openInProcessAntigravity: open } = await import("./inProcess.ts");
  const pending = new Set<ReturnType<typeof openInProcessAntigravity>>();
  cleanups.push(async () => {
    releaseBarriers();
    connection.end("synthetic broker fixture complete");
    await quiet;
    await Promise.allSettled(pending);
  });
  return {
    connection,
    quiet,
    open: (...args: Parameters<typeof open>) => {
      const result = open(...args);
      pending.add(result);
      void result.catch(() => undefined);
      return result;
    },
  };
}

test("runs two adopted identities and ordered ACP turns through the shared Worker", async () => {
  const f = await fixture();
  const a = f.provision("one", { holdClose: true });
  const b = f.provision("two");
  const one = await f.owner.adopt("one", a.slot);
  const two = await f.owner.adopt("two", b.slot);
  expect(await one.status()).toBe("connected");
  for (const [view, name] of [
    [one, "one"],
    [two, "two"],
  ] as const) {
    expect(await view.readQuota()).toMatchObject({
      kind: "available",
      profileKey: view.profileKey,
      groups: [{ name, buckets: [{ id: "synthetic", usedPercent: 25 }] }],
    });
  }
  const w = await worker(f.releaseBarriers);
  const x = await w.open(one, SELECT);
  const xPid = a.track(a.children()[0]!);
  const y = await w.open(two, SELECT);
  const yPid = b.track(b.children()[0]!);
  expect(xPid).not.toBe(yPid);
  expect(x.resume.profileKey).not.toBe(y.resume.profileKey);
  expect(ensureInProcessWorker()).toBe(w.connection);
  expect(inProcessWorkerEnginesForTests()).toBe(2);
  await expect(one.readQuota()).rejects.toThrow("account is busy");
  await expect(w.open(one, SELECT)).rejects.toThrow("engine could not open");
  const deltas: string[] = [];
  const unsubscribe = x.adapter.subscribe((event) => {
    if (event.type === "messageDelta") deltas.push(event.delta.text);
  });
  expect(await x.adapter.prompt("one 🧪")).toEqual({ stopReason: "end" });
  expect(deltas).toEqual(["🪶 ", "β!"]);
  unsubscribe();
  const accepted = deferred<void>();
  const unsub = x.adapter.subscribe((event) => {
    if (event.type === "messageDelta" && event.delta.text === "partial")
      accepted.resolve();
  });
  const turn = x.adapter.prompt("hold");
  await accepted.promise;
  await x.adapter.abort();
  expect(await turn).toMatchObject({ stopReason: "aborted" });
  unsub();
  expect(groupPresent(xPid)).toBe(true);
  await expect(one.status()).rejects.toThrow("account is busy");
  const disposing = Promise.resolve(x.adapter.dispose());
  void disposing.catch(() => undefined);
  await a.seen(({ method }) => method === "session/close");
  await expect(one.status()).rejects.toThrow("account is busy");
  expect(await y.adapter.prompt("independent identity")).toEqual({
    stopReason: "end",
  });
  a.releaseClose();
  await disposing;
  await f.gone(xPid);
  expect(await one.status()).toBe("connected");
  const resumed = await w.open(one, { ...SELECT, resume: x.resume });
  const resumedPid = a.track(a.children()[1]!);
  expect(resumedPid).not.toBe(xPid);
  expect(
    a.trace().filter(({ method }) => method === "session/resume"),
  ).toMatchObject([{ params: { sessionId: x.resume.sessionId } }]);
  expect(await resumed.adapter.prompt("cold resume")).toEqual({
    stopReason: "end",
  });
  await resumed.adapter.dispose();
  await y.adapter.dispose();
  await f.gone(resumedPid);
  await f.gone(yPid);
  const broker = await spawnBrokerPidForTests();
  expect(broker).not.toBe(process.pid);
  for (const account of [a, b]) {
    const rows = account.trace().filter(({ argv }) => argv);
    expect(rows.some(({ argv }) => argv?.[0] === "acp")).toBe(true);
    expect(rows.some(({ argv }) => argv?.[0] === "usage")).toBe(true);
    for (const { argv, cwd, env, parent } of rows) {
      expect(parent).toBe(broker);
      expect(env).toEqual(["HOME"]);
      if (argv?.[0] === "acp") {
        expect(argv).toEqual([
          "acp",
          "--disable-telemetry",
          "--process-per-session",
        ]);
        expect(cwd).toBe(account.workspace);
      } else {
        expect(["login --status", "usage --json"]).toContain(argv?.join(" "));
        expect(cwd).toBe(account.home);
      }
    }
  }
  await one.logout();
  expect(a.trace().filter(({ argv }) => argv?.[0] === "logout")).toMatchObject([
    { argv: ["logout"], cwd: a.home, env: ["HOME"] },
  ]);
  await expect(one.status()).rejects.toThrow("retired");
});

test("never provisions or opens an interactive login and refuses caller overrides", async () => {
  const f = await fixture();
  expect(() => f.host.adoptSlot("missing")).toThrow("Could not bind");
  expect(existsSync(join(f.profileRoot, "missing"))).toBe(false);
  expect(() => f.host.adoptSlot("missing")).toThrow("already issued");
  expect(() => f.host.adoptSlot("Uppercase")).toThrow("slot ID");
  mkdirSync(join(f.profileRoot, "aliases"), { mode: 0o700 });
  symlinkSync(f.profileRoot, join(f.profileRoot, "aliases", "home"));
  expect(() => f.host.adoptSlot("aliases")).toThrow("Could not bind");
  const { slot, home, workspace, trace } = f.provision("refused");
  writeFileSync(join(home, "signed-out"), "");
  const command = antigravityCommand(
    f.cli,
    home,
    home,
    "login",
    "--no-browser",
  );
  await expect(
    slot.privateLogin({
      ...command,
      signal: AbortSignal.timeout(1000),
      timeoutMs: 1000,
    }),
  ).rejects.toThrow("do not support private login");
  expect(() =>
    slot.launch(antigravityCommand(f.cli, home, workspace, "other")),
  ).toThrow("Invalid Antigravity broker command");
  expect(() =>
    slot.launch(
      antigravityCommand(
        f.cli,
        home,
        home,
        "acp",
        "--disable-telemetry",
        "--process-per-session",
      ),
    ),
  ).toThrow("Invalid Antigravity broker command");
  expect(trace()).toEqual([]);
  await expect(f.owner.login("refused", slot)).rejects.toThrow(
    "private login failed",
  );
  expect(trace().map(({ argv }) => argv)).toEqual([["login", "--status"]]);
});

test("captures both pipes completely at the status and quota caps and rejects a one-byte overflow", async () => {
  const f = await fixture();
  const a = f.provision("capture");
  for (const [limit, args] of [
    [CAPTURE_BYTES, ["login", "--status"]],
    [QUOTA_CAPTURE_BYTES, ["usage", "--json"]],
  ] as const) {
    const capture = () =>
      a.slot.exec({
        ...antigravityCommand(f.cli, a.home, a.home, ...args),
        signal: AbortSignal.timeout(3_000),
        timeoutMs: 3_000,
        maxOutputBytes: limit,
      });
    a.configure({ capture: { stdout: limit, stderr: limit } });
    expect(await capture()).toEqual({
      exitCode: 0,
      stdout: Buffer.alloc(limit, 113),
      stderr: Buffer.alloc(limit, 113),
    });
    for (const pipe of ["stdout", "stderr"]) {
      a.configure({
        capture: { stdout: limit, stderr: limit, [pipe]: limit + 1 },
      });
      await expect(capture()).rejects.toThrow(
        "Antigravity broker capture did not complete.",
      );
      expect(
        await a.slot.confirmQuiet({
          signal: AbortSignal.timeout(1_000),
          timeoutMs: 1_000,
        }),
      ).toBe(true);
    }
  }
});

test("quota timeout releases only after the actual stalled command is gone", async () => {
  const f = await fixture();
  const a = f.provision("timeout", { stallQuota: true });
  const view = await f.owner.adopt("timeout", a.slot);
  const quota = view.readQuota({ timeoutMs: 900 });
  void quota.catch(() => undefined);
  const { pid } = await a.seen(({ argv }) => argv?.[0] === "usage");
  a.track(pid!);
  await expect(view.status()).rejects.toThrow("account is busy");
  await expect(quota).rejects.toThrow("Antigravity quota read timed out.");
  await f.gone(pid!);
  expect(await view.status()).toBe("connected");
});

test("connection loss during real setup waits for owner cleanup without poisoning the slot", async () => {
  const f = await fixture();
  const a = f.provision("aborted", { holdInitialize: true });
  const view = await f.owner.adopt("aborted", a.slot);
  const w = await worker(f.releaseBarriers);
  const pending = w.open(view, SELECT);
  await a.seen(({ method }) => method === "initialize");
  const pid = a.track(a.children()[0]!);
  expect(groupPresent(pid)).toBe(true);
  w.connection.end("synthetic connection loss");
  await expect(view.status()).rejects.toThrow("account is busy");
  a.releaseInitialize();
  await expect(pending).rejects.toThrow("engine could not open");
  await w.quiet;
  await f.gone(pid);
  expect(await view.status()).toBe("connected");
});

test("retirement after broker loss cannot be undone by restarting it", async () => {
  const f = await fixture();
  const a = f.provision("fenced");
  const view = await f.owner.adopt("fenced", a.slot);
  const w = await worker(f.releaseBarriers);
  const opened = await w.open(view, SELECT);
  const pid = a.track(a.children()[0]!);
  const ppid = a.trace().find(({ pid: id }) => id === pid)?.parent;
  const broker = (await spawnBrokerPidForTests())!;
  expect(ppid).toBe(broker);
  expect(broker).toBeGreaterThan(1);
  expect(broker).not.toBe(process.pid);
  process.kill(broker, "SIGKILL");
  await f.gone(pid);
  await expect(opened.adapter.dispose()).rejects.toThrow(
    "cleanup was not confirmed",
  );
  expect(await pipedSpawnBrokerReady()).toBe(true);
  await expect(view.status()).rejects.toThrow("retired");
  await expect(f.owner.adopt("fenced", a.slot)).rejects.toThrow("already used");
  const b = f.provision("healthy");
  const other = await f.owner.adopt("healthy", b.slot);
  expect(await other.status()).toBe("connected");
  expect(a.children()).toEqual([pid]);
});
