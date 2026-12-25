/**
 * AC18 A: a new-session occurrence killed at each point of its start never
 * sends its opening twice, never re-runs initialization, never reopens or
 * re-creates its session, and settles as `docs/schedules.md` "New sessions"
 * says. Each phase is a separate process
 * (`test/scheduledSessionRestartChild.ts`) on one disposable data directory
 * per scenario, so only SQLite and the files under `DATA_DIR` carry facts
 * from one phase to the next. Every scenario ends with a `verify` process
 * that runs boot recovery again and must change nothing.
 *
 * Provider doors: pi talks only to a loopback fake OpenAI-compatible
 * endpoint (`posts` are its POSTs); Claude runs on a canned seam whose every
 * query is logged under `DATA_DIR` (`queries`). No credentials, no real
 * `HOME`, no outbound call.
 *   pnpm --filter @assistant/server exec vitest run src/schedules/scheduledSessionRestart.test.ts
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, describe, test } from "vitest";
import {
  startFakeCompatEndpoint,
  type FakeCompatEndpoint,
} from "../test/gatewayFixtures.ts";
import type { RestartPhaseResult } from "../test/scheduledSessionRestartChild.ts";
import {
  serverSourceArgs,
  serverSourceEnv,
} from "../test/serverSourceChild.ts";

const root = mkdtempSync(join(tmpdir(), "scheduled-session-restart-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const CHILD = fileURLToPath(
  new URL("../test/scheduledSessionRestartChild.ts", import.meta.url),
);
const SERVER_DIR = fileURLToPath(new URL("../..", import.meta.url));
const PHASE_TIMEOUT_MS = 60_000;
const TEST_TIMEOUT_MS = 180_000;
/** D10, as `scheduledPrompts.ts` records it. */
const D10 =
  "delivery uncertain: the target session's transcript could not be read";
/** `W` and `W2` per harness, as the child seeds and edits them. */
const WINDOWS = {
  pi: { W: 60_000, W2: 70_000 },
  claude: { W: 120_000, W2: 150_000 },
} as const;

type Harness = "pi" | "claude";

/**
 * What one initialization writes, counted in the seed that runs it: the
 * Project, both Task context edges, the Task's `todo -> doing` with its status
 * event, and the definition's compaction window. The Task store's link and
 * bare status writers stay unused.
 */
const SEED_INITS: Partial<RestartPhaseResult["inits"]> = {
  project: 1,
  inProjectEdge: 1,
  taskSessionEdge: 1,
  sessionTaskEdge: 1,
  taskUpdate: 1,
  taskStatusEvent: 1,
  compactionWindow: 1,
};

interface World {
  dir: string;
  endpoint: FakeCompatEndpoint;
  harness: Harness;
}

const live = new Set<ChildProcess>();
const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  // Every child ends, killed if it must; every endpoint closes.
  for (const child of live) child.kill("SIGKILL");
  await Promise.all(
    [...live].map(
      (child) =>
        new Promise<void>((resolve) => {
          if (child.exitCode !== null || child.signalCode !== null)
            return resolve();
          child.once("exit", () => resolve());
        }),
    ),
  );
  live.clear();
  for (const close of closers.splice(0)) await close();
});

let worlds = 0;
async function world(
  harness: Harness,
  { holdChat = false }: { holdChat?: boolean } = {},
): Promise<World> {
  worlds += 1;
  const dir = join(root, `world-${worlds}`);
  for (const sub of ["data/settings", "cwd"])
    mkdirSync(join(dir, sub), { recursive: true });
  for (const sub of ["home", "tmp"])
    mkdirSync(join(root, sub), { recursive: true });
  const endpoint = await startFakeCompatEndpoint(["chosen"], "CANNED_OK", {
    holdChat,
  });
  closers.push(() => endpoint.close());
  // The former single endpoint; boot migrates it to the account
  // `openai-compatible` (`credentialProfiles.ts`), as piEngineHost.test does.
  writeFileSync(
    join(dir, "data", "settings", "openai-compatible.json"),
    JSON.stringify({
      enabled: true,
      name: "Fixture",
      baseUrl: endpoint.baseUrl,
      apiKey: "fixture",
      models: [
        {
          id: "chosen",
          name: "chosen",
          input: ["text"],
          contextWindow: 100_000,
          maxTokens: 4_000,
          reasoning: false,
        },
      ],
    }),
  );
  return { dir, endpoint, harness };
}

interface PhaseRun {
  result: RestartPhaseResult | undefined;
  marks: string[];
  signal: NodeJS.Signals | null;
  code: number | null;
  stderr: string;
}

/**
 * Run one phase as its own process. `killWhen` is checked as output and
 * provider requests arrive; once it holds, the parent SIGKILLs the child.
 */
function runPhase(
  w: World,
  phase: string,
  crashAt = "",
  killWhen?: (marks: string[]) => boolean,
): Promise<PhaseRun> {
  const child = spawn(process.execPath, serverSourceArgs("tsx", CHILD), {
    cwd: SERVER_DIR,
    env: serverSourceEnv({
      PATH: process.env.PATH ?? "",
      HOME: join(root, "home"),
      TMPDIR: join(root, "tmp"),
      DATA_DIR: join(w.dir, "data"),
      ASSISTANT_CWD: join(w.dir, "cwd"),
      PHASE: phase,
      HARNESS: w.harness,
      CRASH_AT: crashAt,
      ENDPOINT: w.endpoint.baseUrl,
    }),
    stdio: ["ignore", "pipe", "pipe"],
  });
  live.add(child);
  let stdout = "";
  let stderr = "";
  const marks: string[] = [];
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => (stderr += chunk));
  let watcher: NodeJS.Timeout | undefined;
  const check = () => {
    if (killWhen && child.exitCode === null && killWhen(marks))
      child.kill("SIGKILL");
  };
  child.stdout.on("data", (chunk: string) => {
    stdout += chunk;
    for (const line of chunk.split("\n"))
      if (line.startsWith("MARK ")) marks.push(line.slice(5));
    check();
  });
  if (killWhen) watcher = setInterval(check, 10);
  const timer = setTimeout(() => child.kill("SIGKILL"), PHASE_TIMEOUT_MS);
  return new Promise((resolve) => {
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      if (watcher) clearInterval(watcher);
      live.delete(child);
      const line = stdout
        .split("\n")
        .reverse()
        .find((l) => l.startsWith("RESULT "));
      resolve({
        result: line
          ? (JSON.parse(line.slice(7)) as RestartPhaseResult)
          : undefined,
        marks,
        signal,
        code,
        stderr,
      });
    });
  });
}

/** A phase that must finish on its own with a RESULT. */
async function phaseOk(w: World, phase: string): Promise<RestartPhaseResult> {
  const run = await runPhase(w, phase);
  assert.equal(
    run.code,
    0,
    `${phase} exited ${run.code}/${run.signal}:\n${run.stderr}`,
  );
  assert.ok(run.result, `${phase} reported nothing:\n${run.stderr}`);
  return run.result;
}

/** A seed the child ends itself at `crashAt`, reporting first. */
async function seedCrash(
  w: World,
  crashAt: string,
  phase = "seed",
): Promise<RestartPhaseResult> {
  const run = await runPhase(w, phase, crashAt);
  assert.equal(run.signal, "SIGKILL", `seed ended ${run.code}:\n${run.stderr}`);
  assert.ok(run.result, `seed reported nothing:\n${run.stderr}`);
  assert.equal(run.result.crashed, crashAt, "killed where it was asked to");
  return run.result;
}

const posts = (w: World) =>
  w.endpoint.seen.filter((s) => s.method === "POST").length;

function only(result: RestartPhaseResult) {
  assert.equal(result.occurrences.length, 1, "one occurrence");
  return result.occurrences[0]!;
}

/** Every harness open of `sessionId` this phase attempted, any door. */
function opensOf(result: RestartPhaseResult, sessionId: string): number {
  const { registry, pi, claude } = result.opens;
  return [...registry, ...pi, ...claude].filter((id) => id === sessionId)
    .length;
}

/** An occurrence's durable facts: residency is per process. */
function stored(o: ReturnType<typeof only>) {
  const { piLive: _pi, claudeLive: _claude, ...rest } = o;
  return rest;
}

/** What boot and verify must agree on: verify changes nothing. */
function durable(result: RestartPhaseResult) {
  return {
    schedule: result.schedule,
    task: result.task,
    occurrences: result.occurrences.map(stored),
    queries: result.queries,
    sessionIds: result.sessionIds,
  };
}

/**
 * The initialization writes a phase made beyond `allowed`: the child counts
 * every call of initialization's owning writes in its own process
 * (`RestartPhaseResult.inits`), so a repeated write is caught even when it
 * writes the same value again.
 */
function initsBeyond(
  result: RestartPhaseResult,
  allowed: Partial<RestartPhaseResult["inits"]> = {},
): Array<[string, number]> {
  return Object.entries(result.inits).filter(
    ([kind, n]) => n !== (allowed[kind as keyof typeof allowed] ?? 0),
  );
}

/** Boot, then verify; returns both after the shared no-change check. */
async function bootAndVerify(w: World) {
  const boot = await phaseOk(w, "boot");
  assert.deepEqual(initsBeyond(boot), [], "boot initialized nothing");
  const postsAfterBoot = posts(w);
  const verify = await phaseOk(w, "verify");
  assert.deepEqual(initsBeyond(verify), [], "verify initialized nothing");
  assert.deepEqual(durable(verify), durable(boot), "verify changed nothing");
  assert.deepEqual(verify.opens, { registry: [], pi: [], claude: [] });
  assert.equal(posts(w), postsAfterBoot, "verify sent nothing");
  return { boot, verify };
}

/** The interrupted start, as boot must leave it, with `S` kept and linked. */
function assertInterrupted(
  result: RestartPhaseResult,
  S: string,
): ReturnType<typeof only> {
  const o = only(result);
  assert.equal(o.state, "failed");
  assert.equal(o.error, result.interrupted);
  assert.equal(o.sessionId, S);
  assert.deepEqual(o.rows, [S], "exactly the one kept session, linked");
  assert.deepEqual(result.sessionIds, [S], "no other session row at all");
  assert.equal(opensOf(result, S), 0, "never reopened");
  return o;
}

describe("AC18 A: new-session starts across real restarts (separate processes)", () => {
  test(
    "SR1 pi: killed after the claim, before admission, the occurrence fails as interrupted and no session exists",
    async () => {
      const w = await world("pi");
      const seed = await seedCrash(w, "after-claim");
      assert.equal(only(seed).state, "claimed");
      assert.equal(only(seed).attempted, false);
      const { boot } = await bootAndVerify(w);
      const o = only(boot);
      assert.equal(o.state, "failed");
      assert.equal(o.error, boot.interrupted);
      assert.equal(o.sessionId, undefined);
      assert.deepEqual(o.rows, []);
      assert.deepEqual(boot.sessionIds, [], "no session was created");
      assert.equal(o.linked, undefined);
      assert.equal(posts(w), 0);
      assert.deepEqual(boot.opens, { registry: [], pi: [], claude: [] });
      assert.equal(
        boot.schedule?.lastOccurrenceState,
        "failed",
        "needs attention",
      );
      assert.ok(
        boot.schedule?.doneAtMs !== undefined,
        "a once Schedule is done",
      );
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "SR2 pi: killed after creation, the start fails as interrupted; the kept session is linked, never reopened, and no second session starts",
    async () => {
      const w = await world("pi");
      const seed = await seedCrash(w, "after-create");
      const s = only(seed);
      const S = s.linked!;
      assert.ok(S);
      assert.deepEqual(s.rows, [S]);
      assert.equal(s.state, "claimed");
      assert.equal(s.attempted, true);
      assert.equal(s.sessionId, undefined, "session_id is null until attach");
      assert.equal(s.keyed, 0);
      assert.equal(posts(w), 0);
      const { boot } = await bootAndVerify(w);
      const o = assertInterrupted(boot, S);
      assert.equal(o.keyed, 0);
      assert.equal(o.reader, "absent");
      assert.equal(posts(w), 0);
      assert.equal(o.piLive, false);
      assert.equal(o.nativePiTranscript, false);
    },
    TEST_TIMEOUT_MS,
  );

  for (const harness of ["pi", "claude"] as const) {
    const name =
      harness === "pi"
        ? "SR3 pi: killed mid-initialization, nothing is re-run and a later user edit survives"
        : "SR8 claude: killed mid-initialization, nothing is re-run and a later user edit survives";
    test(
      name,
      async () => {
        const w = await world(harness);
        const seed = await seedCrash(w, "mid-init");
        const S = only(seed).linked!;
        assert.ok(S);
        // The oracle sees the real initialization: each write once, in seed.
        assert.deepEqual(
          initsBeyond(seed, SEED_INITS),
          [],
          "seed initialized once",
        );
        const boot = await phaseOk(w, "boot");
        const o = assertInterrupted(boot, S);
        assert.deepEqual(o.taskEdgeOrigins, ["task-start"]);
        assert.equal(o.initialContext, 1);
        assert.equal(boot.task?.status, "doing");
        assert.deepEqual(boot.task?.statusEvents, ["todo->doing"]);
        assert.equal(o.compactionWindow, WINDOWS[harness].W);
        assert.equal(o.keyed, 0);
        assert.equal(posts(w), 0);
        assert.equal(boot.queries, 0);
        // Last, so a repeated write is caught even when boot still settles
        // `failed` and every edge and value above looks unchanged.
        assert.deepEqual(initsBeyond(boot), [], "boot initialized nothing");
        const edit = await phaseOk(w, "user-edit");
        assert.equal(only(edit).compactionWindow, WINDOWS[harness].W2);
        assert.deepEqual(
          initsBeyond(edit, { compactionWindow: 1 }),
          [],
          "the user's edit is the only write",
        );
        const verify = await phaseOk(w, "verify");
        assert.deepEqual(initsBeyond(verify), [], "verify initialized nothing");
        const v = only(verify);
        assert.equal(
          v.compactionWindow,
          WINDOWS[harness].W2,
          "the user's edit survives",
        );
        assert.deepEqual(v.taskEdgeOrigins, ["task-start"]);
        assert.equal(v.initialContext, 1);
        assert.deepEqual(verify.task, boot.task);
        assert.equal(v.state, "failed");
        assert.deepEqual(v.rows, [S]);
        assert.equal(opensOf(verify, S), 0);
        assert.equal(posts(w), 0);
        assert.equal(verify.queries, 0);
      },
      TEST_TIMEOUT_MS,
    );
  }

  for (const harness of ["pi", "claude"] as const) {
    const name =
      harness === "pi"
        ? "SR4 pi: a restart after the opening append settles started with no provider call, no replay and no second session"
        : "SR9 claude: a restart after the opening append settles started with no query, no replay and no second session";
    test(
      name,
      async () => {
        const w = await world(harness);
        const seed = await seedCrash(w, "after-append");
        const s = only(seed);
        const S = s.linked!;
        assert.equal(s.keyed, 1, "the opening is durable");
        assert.equal(s.state, "claimed");
        assert.equal(posts(w), 0, "no provider call before the settle");
        assert.equal(seed.queries, 0);
        const { boot } = await bootAndVerify(w);
        const o = only(boot);
        assert.equal(o.state, "started");
        assert.equal(o.sessionId, S);
        assert.equal(o.keyed, 1);
        assert.equal(o.users.length, 1, "one user entry: the opening");
        assert.deepEqual(o.rows, [S]);
        assert.deepEqual(boot.sessionIds, [S]);
        assert.equal(opensOf(boot, S), 0);
        assert.equal(posts(w), 0);
        assert.equal(boot.queries, 0);
        if (harness === "pi")
          assert.equal(
            o.nativePiTranscript,
            false,
            "admitted, no first reply: the residual",
          );
      },
      TEST_TIMEOUT_MS,
    );
  }

  test(
    "SR5 pi: killed after the provider call, before the first reply, the opening is never re-sent",
    async () => {
      const w = await world("pi", { holdChat: true });
      const run = await runPhase(
        w,
        "seed",
        "before-first-reply",
        () => posts(w) >= 1,
      );
      assert.equal(
        run.signal,
        "SIGKILL",
        `seed ended ${run.code}:\n${run.stderr}`,
      );
      assert.equal(posts(w), 1);
      const { boot } = await bootAndVerify(w);
      const o = only(boot);
      assert.equal(o.state, "started");
      assert.equal(o.keyed, 1);
      assert.equal(posts(w), 1, "only the held request, never re-sent");
      assert.deepEqual(o.rows, [o.sessionId]);
      assert.deepEqual(boot.sessionIds, [o.sessionId]);
      assert.equal(opensOf(boot, o.sessionId!), 0);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "SR6 pi: killed while the user's own turn holds the opening, the start fails as interrupted and the user's prompt is untouched",
    async () => {
      const w = await world("pi", { holdChat: true });
      const run = await runPhase(
        w,
        "seed",
        "during-hold",
        (marks) =>
          posts(w) >= 1 && marks.some((m) => m.startsWith("opening-offered")),
      );
      assert.equal(
        run.signal,
        "SIGKILL",
        `seed ended ${run.code}:\n${run.stderr}`,
      );
      assert.ok(run.marks.includes("user-prompt-admitted"), run.marks.join());
      assert.ok(
        run.marks.includes(
          "opening-offered state=claimed keyed=0 running=true",
        ),
        `the opening met the user's running turn and stayed owed: ${run.marks.join()}`,
      );
      assert.equal(posts(w), 1, "the user's request only");
      const { boot } = await bootAndVerify(w);
      const o = only(boot);
      const S = o.linked!;
      assertInterrupted(boot, S);
      assert.deepEqual(o.users, ["user-1"], "exactly the user's own entry");
      assert.equal(o.keyed, 0);
      assert.equal(posts(w), 1, "no opening sent");
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "SR7 claude: killed after creation, the start fails as interrupted; the row exists and is linked, and no reopen is attempted",
    async () => {
      const w = await world("claude");
      const seed = await seedCrash(w, "after-create");
      const S = only(seed).linked!;
      assert.ok(S);
      const { boot } = await bootAndVerify(w);
      const o = assertInterrupted(boot, S);
      assert.equal(o.linked, S);
      assert.equal(o.claudeLive, false);
      assert.equal(boot.queries, 0);
      assert.equal(o.keyed, 0);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "SR10 a repeating Schedule's next occurrence starts normally after an interrupted one",
    async () => {
      const w = await world("pi");
      const seed = await seedCrash(w, "after-create", "seed-daily");
      const S = only(seed).linked!;
      const boot = await phaseOk(w, "boot");
      assertInterrupted(boot, S);
      const next = await phaseOk(w, "next");
      assert.equal(next.occurrences.length, 2);
      const [first, second] = next.occurrences as [
        ReturnType<typeof only>,
        ReturnType<typeof only>,
      ];
      assert.equal(first.state, "failed");
      assert.equal(first.sessionId, S);
      assert.deepEqual(first.rows, [S], "S is still kept and linked");
      const S2 = second.sessionId!;
      assert.ok(S2 && S2 !== S, "a second, different session");
      assert.equal(second.state, "started");
      assert.equal(second.keyed, 1);
      assert.deepEqual(second.rows, [S2]);
      assert.deepEqual(next.sessionIds, [S, S2].sort());
      assert.equal(
        second.previousSessionId,
        undefined,
        "no earlier start (D7)",
      );
      assert.equal(posts(w), 1);
      const verify = await phaseOk(w, "verify");
      assert.deepEqual(
        verify.occurrences.map(stored),
        next.occurrences.map(stored),
      );
      assert.equal(opensOf(verify, S) + opensOf(verify, S2), 0);
      assert.equal(posts(w), 1);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "beyond the plan: killed after the attempt mark, before the row transaction, the occurrence fails as interrupted and no session exists",
    async () => {
      const w = await world("pi");
      const seed = await seedCrash(w, "after-mark");
      assert.equal(only(seed).attempted, true);
      assert.equal(only(seed).linked, undefined);
      const { boot } = await bootAndVerify(w);
      const o = only(boot);
      assert.equal(o.state, "failed");
      assert.equal(o.error, boot.interrupted);
      assert.equal(o.sessionId, undefined);
      assert.deepEqual(o.rows, []);
      assert.deepEqual(boot.sessionIds, [], "no session was created");
      assert.equal(posts(w), 0);
      assert.deepEqual(boot.opens, { registry: [], pi: [], claude: [] });
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "beyond the plan: an unreadable transcript at boot fails the start as delivery uncertain, with no open, send or second session",
    async () => {
      const w = await world("pi");
      const seed = await seedCrash(w, "after-create");
      const s = only(seed);
      const S = s.linked!;
      // A directory where the canonical log goes: the reader cannot say.
      mkdirSync(s.canonicalLogPath!, { recursive: true });
      const { boot } = await bootAndVerify(w);
      const o = only(boot);
      assert.equal(o.reader, "unknown");
      assert.equal(o.state, "failed");
      assert.equal(o.error, D10);
      assert.equal(o.sessionId, S);
      assert.deepEqual(o.rows, [S]);
      assert.deepEqual(boot.sessionIds, [S]);
      assert.equal(opensOf(boot, S), 0);
      assert.equal(posts(w), 0);
    },
    TEST_TIMEOUT_MS,
  );
});
