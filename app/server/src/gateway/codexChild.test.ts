import assert from "node:assert/strict";
import { execFileSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, test, vi } from "vitest";
import { codexChildPort, type CodexChildCommand } from "./codexChild.ts";

let observeSpawn: ((child: ChildProcess) => void) | undefined;
vi.mock("node:child_process", async (load) => {
  const actual = await load<typeof import("node:child_process")>();
  // Observe the named import used by the port on Node and Bun. Keep all
  // arguments, options and streams intact and return the actual handle.
  return {
    ...actual,
    spawn: new Proxy(actual.spawn, {
      apply(spawn, receiver, args) {
        const child = Reflect.apply(spawn, receiver, args) as ChildProcess;
        observeSpawn?.(child);
        return child;
      },
    }),
  };
});

let dir: string;
const SENTINEL = "PA_CODEX_CHILD_SENTINEL";

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "cc-"));
  process.env[SENTINEL] = "must-not-reach-the-child";
});
afterAll(() => {
  delete process.env[SENTINEL];
  rmSync(dir, { recursive: true, force: true });
});

/** A child script: `body` runs once the request line is read as `request`. */
function child(name: string, body: string): { file: string; args: string[] } {
  const path = join(dir, `${name}.mjs`);
  writeFileSync(
    path,
    `let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  input += chunk;
  if (!input.includes("\\n")) return;
  const request = JSON.parse(input.split("\\n")[0]);
  ${body}
});
`,
  );
  return { file: process.execPath, args: [path] };
}

/** The pid a child script wrote to `pidFile`, once it has. */
async function pidOf(pidFile: string): Promise<number> {
  for (let i = 0; i < 200; i += 1) {
    try {
      const pid = Number(readFileSync(pidFile, "utf8"));
      if (pid > 0) return pid;
    } catch {
      // Not written yet.
    }
    await new Promise((done) => setTimeout(done, 10));
  }
  throw new Error("the child never wrote its pid");
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const signal = (): AbortSignal => new AbortController().signal;

test("a child answering one line and exiting 0 gives its result, with one request on stdin and a minimal env", async () => {
  const port = codexChildPort(
    child(
      "ok",
      `// CoreFoundation adds this non-secret metadata even when launched with env -i.
const osMetadata = process.platform === "darwin" ? ["__CF_USER_TEXT_ENCODING"] : [];
const env = Object.keys(process.env).filter((name) => !["PATH", "HOME", "TMPDIR", "NODE_ENV", ...osMetadata].includes(name));
const good = request.authFile === "/x/auth.json" && request.minValidityMs === 42 && env.length === 0 && process.argv.length === 2;
process.stdout.write(JSON.stringify(good ? { ok: true } : { ok: false, kind: "failed", code: "bad_input" }) + "\\n");
process.exit(0);`,
    ),
  );
  assert.deepEqual(await port("/x/auth.json", 42, signal()), { ok: true });
});

test("a refusal line passes through without extra fields", async () => {
  const port = codexChildPort(
    child(
      "rejected",
      `process.stdout.write(JSON.stringify({ ok: false, kind: "rejected", code: "invalid_grant", token: "x" }) + "\\n");
process.exit(0);`,
    ),
  );
  assert.deepEqual(await port("/x", 1, signal()), {
    ok: false,
    kind: "rejected",
    code: "invalid_grant",
  });
});

test("the real refresher's numeric rejections and bounded failure codes survive the child boundary", async () => {
  for (const [kind, codes] of [
    ["rejected", ["400", "401"]],
    [
      "failed",
      [
        "gone",
        "conflict",
        "lock_lost",
        "lock_busy",
        "aborted",
        "oauth",
        "auth",
        "error",
        "no_credential",
        "input",
      ],
    ],
  ] as const) {
    for (const code of codes) {
      const expected = { ok: false, kind, code };
      const port = codexChildPort(
        child(
          `result-${code}`,
          `process.stdout.write(${JSON.stringify(JSON.stringify(expected) + "\n")}); process.exit(0);`,
        ),
      );
      assert.deepEqual(await port("/x", 1, signal()), expected);
    }
  }
});

test("unknown, malformed or credential-bearing codes fail closed", async () => {
  for (const code of [
    "",
    "402",
    "503",
    "400\nsecret",
    "Bearer fake-secret",
    "fake_credential",
    "a".repeat(41),
    400,
    null,
    {},
  ]) {
    const result = { ok: false, kind: "rejected", code };
    assert.deepEqual(
      await codexChildPort(
        child(
          `unsafe-${JSON.stringify(code).length}`,
          `process.stdout.write(${JSON.stringify(JSON.stringify(result) + "\n")}); process.exit(0);`,
        ),
      )("/x", 1, signal()),
      { ok: false, kind: "failed", code: "child" },
    );
  }
});

test("a malformed line, a missing line, a non-zero exit or a spawn error fails closed", async () => {
  const failed = { ok: false, kind: "failed", code: "child" };
  for (const body of [
    `process.stdout.write("not json\\n"); process.exit(0);`,
    `process.stdout.write(JSON.stringify({ ok: "yes" }) + "\\n"); process.exit(0);`,
    `process.stdout.write('{"ok":true}\\n{"ok":true}\\n'); process.exit(0);`,
    `process.stdout.write('{"ok":true}'); process.exit(0);`,
    `process.stdout.write(' '.repeat(5000) + '{"ok":true}\\n'); process.exit(0);`,
    `process.exit(0);`,
    `process.stdout.write(JSON.stringify({ ok: true }) + "\\n"); process.exit(3);`,
  ])
    assert.deepEqual(
      await codexChildPort(child(`bad${body.length}`, body))("/x", 1, signal()),
      failed,
      body,
    );
  assert.deepEqual(
    await codexChildPort({ file: join(dir, "missing-binary"), args: [] })(
      "/x",
      1,
      signal(),
    ),
    failed,
  );
});

function deadlineChild(name: string) {
  const pidFile = join(dir, `${name}.pid`);
  return child(
    name,
    `import("node:fs").then((fs) => fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)));
setInterval(() => {}, 1000);`,
  );
}

type LiveSample = { parent: number; identity: string; state: string };

function liveSample(
  pid: number,
  script: string | undefined,
): LiveSample | undefined {
  try {
    if (process.platform === "linux") {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      const [state, ppid] = fields;
      const identity = fields[19]; // Field 22, kernel start ticks.
      if (
        state &&
        identity &&
        /^\d+$/.test(identity) &&
        !/^[XZx]$/.test(state)
      ) {
        return { parent: Number(ppid), identity, state };
      }
    } else if (script) {
      // macOS: match the exact, one-use absolute script argument and direct
      // parent while the same spawned handle has not emitted exit. ps's
      // second-resolution start time alone cannot distinguish PID reuse.
      const output = execFileSync(
        "/bin/ps",
        ["-ww", "-o", "ppid=,stat=,command=", "-p", String(pid)],
        {
          encoding: "utf8",
          env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
          stdio: ["ignore", "pipe", "ignore"],
        },
      );
      const match = /^\s*(\d+)\s+([A-Z])\S*\s+(.+)$/.exec(output.trimEnd());
      if (
        match?.[2] &&
        !/^[XZ]$/.test(match[2]) &&
        match[3]?.endsWith(` ${script}`)
      ) {
        return { parent: Number(match[1]), identity: script, state: match[2] };
      }
    }
  } catch {
    // No reliable sample. Never treat missing evidence as a match.
  }
  return undefined;
}

function reaped(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    // Unlike a zombie, a PID that has been reaped no longer exists.
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

type Terminal = {
  code: number | null;
  signal: NodeJS.Signals | null;
  at: number;
};
type KillAttempt = {
  signal: NodeJS.Signals | number | undefined;
  sample: LiveSample | undefined;
  same: boolean;
  at: number;
  returned?: boolean;
};
type DeadlineWitness = {
  pid: number;
  parent: number;
  spawnedAt: number;
  initial?: LiveSample;
  kills: KillAttempt[];
  exit?: Terminal & { reaped: boolean };
  close?: Terminal;
};

async function runDeadline(command: CodexChildCommand, suppressTerm = false) {
  const began = performance.now();
  const elapsed = () => performance.now() - began;
  let witness: DeadlineWitness | undefined;
  assert.equal(observeSpawn, undefined);
  observeSpawn = (child) => {
    const pid = child.pid;
    if (!pid) return;
    const observed: DeadlineWitness = {
      pid,
      parent: process.pid,
      spawnedAt: elapsed(),
      kills: [],
    };
    witness = observed;
    const script =
      command.file === process.execPath ? command.args[0] : undefined;
    // The port starts its timer and writes the request synchronously. Do not
    // block spawn on ps/procfs or wait for anything from the child's JS.
    queueMicrotask(() => {
      const initial = liveSample(pid, script);
      if (!observed.exit && initial) observed.initial = initial;
    });
    child.once("exit", (code, signal) => {
      observed.exit = { code, signal, at: elapsed(), reaped: reaped(pid) };
    });
    child.once("close", (code, signal) => {
      observed.close = { code, signal, at: elapsed() };
    });
    const kill = child.kill.bind(child);
    child.kill = (signal) => {
      const sample = liveSample(pid, script);
      const initial = observed.initial;
      const same =
        !observed.exit &&
        !!sample &&
        !!initial &&
        sample.parent === process.pid &&
        sample.parent === initial.parent &&
        sample.identity === initial.identity;
      const attempt: KillAttempt = { signal, sample, same, at: elapsed() };
      observed.kills.push(attempt);
      if (!same) return false;
      if (suppressTerm && signal === "SIGTERM") return true;
      attempt.returned = kill(signal);
      return attempt.returned;
    };
  };
  const port = codexChildPort(command, { deadlineMs: 300 });
  let pending: ReturnType<typeof port>;
  try {
    pending = port("/x", 1, signal());
  } finally {
    observeSpawn = undefined;
  }
  const answer = await pending;
  const answerAt = elapsed();
  assert.ok(witness, "the port did not expose a real spawn PID");
  return { witness, answer, answerAt };
}

type DeadlineRun = Awaited<ReturnType<typeof runDeadline>>;

function assertReapedBeforeAnswer({ witness, answerAt }: DeadlineRun): void {
  const { exit, close } = witness;
  assert.ok(exit?.reaped, "the spawned child was not reaped at exit");
  assert.ok(
    close && exit.at <= close.at && close.at <= answerAt,
    "the port answered before child exit and close",
  );
  assert.equal(close.code, exit.code);
  assert.equal(close.signal, exit.signal);
}

function assertDeadlineTerm(run: DeadlineRun): void {
  const { kills, exit } = run.witness;
  const term = kills[0];
  assert.equal(term?.signal, "SIGTERM", "the deadline never attempted SIGTERM");
  assert.ok(
    term?.same,
    "the spawned process was not the same live child at SIGTERM",
  );
  assertReapedBeforeAnswer(run);
  assert.equal(
    exit?.signal,
    "SIGTERM",
    "the deadline child did not exit from SIGTERM",
  );
  assert.equal(exit?.code, null);
  assert.equal(term.returned, true);
  assert.equal(kills.length, 1);
  assert.ok(exit && term.at <= exit.at);
}

test("a child past the deadline is killed and fails closed", async () => {
  const run = await runDeadline(deadlineChild("deadline"));
  console.info("deadline process witness", JSON.stringify(run));
  assertDeadlineTerm(run);
  const {
    answer,
    witness: { pid },
  } = run;
  assert.deepEqual(answer, { ok: false, kind: "failed", code: "child" });
  assert.equal(alive(pid), false);
});

test("the deadline oracle rejects a real startup exit", async () => {
  // A native command exits without depending on the runtime's JS startup or
  // the request callback. An actual exit, not a missing executable, is needed.
  const run = await runDeadline({ file: "/bin/sh", args: ["-c", "exit 23"] });
  console.info("startup exit process witness", JSON.stringify(run));
  assertReapedBeforeAnswer(run);
  assert.equal(run.witness.exit?.code, 23);
  assert.equal(run.witness.exit?.signal, null);
  assert.deepEqual(run.witness.kills, []);
  assert.deepEqual(run.answer, { ok: false, kind: "failed", code: "child" });
  assert.equal(alive(run.witness.pid), false);
  assert.throws(() => assertDeadlineTerm(run), {
    code: "ERR_ASSERTION",
    message: /^the deadline never attempted SIGTERM(?:\n|$)/,
    actual: undefined,
    expected: "SIGTERM",
  });
});

test("the deadline oracle rejects a no-op SIGTERM even after the real grace kills the child", async () => {
  const run = await runDeadline(deadlineChild("deadline-noop"), true);
  console.info("no-op TERM process witness", JSON.stringify(run));
  assertReapedBeforeAnswer(run);
  assert.deepEqual(
    run.witness.kills.map((kill) => [kill.signal, kill.same, kill.returned]),
    [
      ["SIGTERM", true, undefined],
      ["SIGKILL", true, true],
    ],
  );
  assert.equal(run.witness.exit?.signal, "SIGKILL");
  assert.deepEqual(run.answer, { ok: false, kind: "failed", code: "child" });
  assert.equal(alive(run.witness.pid), false);
  assert.throws(() => assertDeadlineTerm(run), {
    code: "ERR_ASSERTION",
    message: /^the deadline child did not exit from SIGTERM(?:\n|$)/,
    actual: "SIGKILL",
    expected: "SIGTERM",
  });
});

test("an abort sends SIGTERM, then SIGKILL after the grace, and answers aborted once the child is gone", async () => {
  const pidFile = join(dir, "abort.pid");
  const port = codexChildPort(
    child(
      "abort",
      `process.on("SIGTERM", () => {});
import("node:fs").then((fs) => fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)));
setInterval(() => {}, 1000);`,
    ),
    { killGraceMs: 200 },
  );
  const controller = new AbortController();
  const answer = port("/x", 1, controller.signal);
  const pid = await pidOf(pidFile);
  controller.abort();
  assert.deepEqual(await answer, {
    ok: false,
    kind: "failed",
    code: "aborted",
  });
  assert.equal(alive(pid), false);
});

test("the real renewal child answers failed for a missing file, with no network", async () => {
  const port = codexChildPort({
    file: process.execPath,
    args: ["--import", "tsx", resolve("src/codexRenewMain.ts")],
  });
  const answer = await port(join(dir, "absent", "auth.json"), 1, signal());
  assert.equal(answer.ok, false);
  assert.equal(answer.ok === false && answer.kind, "failed");
  assert.notEqual(answer.ok === false && answer.code, "child");
}, 60_000);
