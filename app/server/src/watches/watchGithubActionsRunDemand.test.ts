/**
 * An Actions run group's automatic reads and writes need each Watch to be
 * still exactly the one its check began with (`docs/watches.md`): the
 * account proof, the run read and every failure, hold or commit are refused
 * for a Watch whose stored source, pin, account or expiry was replaced while
 * its revision stayed the same. A healthy peer still commits from the same
 * read, and a throttle GitHub really answered still holds a compatible
 * successor. Temporary SQLite, the production poller and a stubbed GitHub
 * REST API on the local PAT route, counted at `fetch`. No live GitHub,
 * credentials or model calls.
 *   cd app/server && CI=1 pnpm exec vitest run src/watches/watchGithubActionsRunDemand.test.ts
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "../db/index.ts";
import { sessionStore } from "../db/sessionStore.ts";
import {
  watchStore,
  type GithubActionsRunWatchDefinition,
  type WatchRecord,
} from "../db/watchStore.ts";
import { updateGithubSettings } from "../githubSettings.ts";
import { resetGithubWatchCooldown } from "./watchGithubPolling.ts";
import { makeWatchPoller } from "./watchPolling.ts";

const TOKEN = "fake-github-actions-run-demand-0001";
const RUN = 51288089270;
const USER = "/user";
const RUN_PATH = `/repos/acme/web/actions/runs/${RUN}`;
const RUN_NODE = "WFR_kwLOActionsRunDemand";
const REPO_NODE = "R_kgDOActionsRunDemand";
const AUTHORITY = { route: "local-pat", accountId: 42, login: "octo" } as const;

let now: number;
let calls: string[];
/** Runs before GitHub answers each request; may replace the answer. */
let onPath: ((path: string) => Response | undefined) | undefined;

beforeEach(() => {
  getDb().exec(
    "DELETE FROM session_watch_history; DELETE FROM session_watches;",
  );
  resetGithubWatchCooldown();
  now = Date.now();
  calls = [];
  onPath = undefined;
  updateGithubSettings({ enabled: true, token: TOKEN });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      calls.push(path);
      init?.signal?.throwIfAborted();
      const custom = onPath?.(path);
      if (custom) return custom;
      if (path === USER) return Response.json({ id: 42, login: "Octo" });
      if (path === RUN_PATH)
        return Response.json({
          id: RUN,
          node_id: RUN_NODE,
          status: "completed",
          conclusion: "failure",
          run_attempt: 1,
          html_url: `https://github.com/acme/web/actions/runs/${RUN}`,
          repository: { id: 41, node_id: REPO_NODE, full_name: "acme/web" },
        });
      throw new Error(`Unexpected GitHub request: ${path}`);
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  resetGithubWatchCooldown();
});

function plainSession(): string {
  const id = `s-${Math.random().toString(36).slice(2)}`;
  sessionStore.upsert({
    id,
    harness: "pi",
    agentType: "developer",
    title: "GitHub Actions run session",
    messageCount: 1,
  });
  return id;
}

function runWatch(sessionId: string, name = "Run"): string {
  const definition: GithubActionsRunWatchDefinition = {
    name,
    source: { kind: "githubActionsRun", repo: "acme/web", runId: RUN },
    reaction: { kind: "promptSession", prompt: "Check it." },
    frequency: "once",
    authority: AUTHORITY,
    actionsRunPin: {
      nodeId: RUN_NODE,
      repositoryId: 41,
      repositoryNodeId: REPO_NODE,
    },
  };
  return watchStore.createGithub(
    sessionId,
    definition,
    { actionsRun: { attempt: 1 } },
    now,
    now,
  );
}

const row = (id: string): WatchRecord => watchStore.get(id)!;
const rawOf = (id: string) =>
  getDb()
    .prepare(
      "SELECT revision, next_check_at_ms, definition_json, progress_json FROM session_watches WHERE id = ?",
    )
    .get(id);

/**
 * Replace a Watch's stored definition as another writer or a restore could,
 * with a structurally valid value and the revision left as it was.
 */
function replace(
  id: string,
  edit: (definition: Record<string, unknown>) => void,
): void {
  const definition = JSON.parse(
    (
      getDb()
        .prepare("SELECT definition_json FROM session_watches WHERE id = ?")
        .get(id) as { definition_json: string }
    ).definition_json,
  ) as Record<string, unknown>;
  edit(definition);
  getDb()
    .prepare("UPDATE session_watches SET definition_json = ? WHERE id = ?")
    .run(JSON.stringify(definition), id);
}

const REPLACEMENTS = [
  [
    "its run pin replaced",
    (d: Record<string, unknown>) =>
      void ((d.actionsRunPin as Record<string, unknown>).nodeId =
        "WFR_kwLOAnotherRun"),
  ],
  [
    "its expiry moved into the past",
    (d: Record<string, unknown>) => void (d.expiresAtMs = now - 1),
  ],
] as const;

const FENCED = [
  ...REPLACEMENTS,
  [
    "its account replaced",
    (d: Record<string, unknown>) =>
      void (d.authority = { ...AUTHORITY, accountId: 43, login: "other" }),
  ],
  [
    "its run replaced",
    (d: Record<string, unknown>) =>
      void ((d.source as Record<string, unknown>).runId = RUN + 1),
  ],
] as const;

/** The first send of `path` runs `effect`, then GitHub answers `result`. */
function onFirst(path: string, effect: () => void, result?: Response): void {
  let seen = false;
  onPath = (sent) => {
    if (sent === path && !seen) {
      seen = true;
      effect();
      return result;
    }
    return undefined;
  };
}

async function tick(): Promise<void> {
  await makeWatchPoller({ now: () => now }).tick(new AbortController().signal);
}

const STAGES = [
  ["account proof", USER, [USER]],
  ["run read", RUN_PATH, [USER, RUN_PATH]],
] as const;

describe.each(REPLACEMENTS)(
  "a lone Watch with %s at the same revision",
  (_name, edit) => {
    it.each(STAGES)(
      "while its %s is answered sends nothing more for it and writes nothing to it",
      async (_point, path, expected) => {
        const id = runWatch(plainSession());
        let stored: unknown;
        onFirst(path, () => {
          replace(id, edit);
          stored = rawOf(id);
        });
        await tick();
        expect(calls).toEqual(expected);
        expect(rawOf(id)).toEqual(stored);
        expect(watchStore.detail(id)!.history).toEqual([]);
      },
    );
  },
);

describe("two Watches sharing the run read", () => {
  it.each(FENCED)(
    "one with %s at the run answer commits nothing, while its healthy peer commits",
    async (_name, edit) => {
      const healthy = runWatch(plainSession(), "Healthy");
      const stale = runWatch(plainSession(), "Stale");
      let stored: unknown;
      onFirst(RUN_PATH, () => {
        replace(stale, edit);
        stored = rawOf(stale);
      });
      await tick();
      expect(calls).toEqual([USER, RUN_PATH]);
      expect(row(healthy).progress.lastMatch).toMatchObject({
        count: 1,
        actionsRun: { runId: RUN, attempt: 1, conclusion: "failure" },
      });
      expect(rawOf(stale)).toEqual(stored);
      expect(watchStore.detail(stale)!.history).toEqual([]);
    },
  );

  it("control: a real throttle on the run read holds a compatible successor's next check, deadline only", async () => {
    const healthy = runWatch(plainSession(), "Healthy");
    const renamed = runWatch(plainSession(), "Renamed");
    onFirst(
      RUN_PATH,
      () => replace(renamed, (d) => void (d.name = "Renamed elsewhere")),
      new Response("{}", { status: 429, headers: { "retry-after": "600" } }),
    );
    await tick();
    expect(calls).toEqual([USER, RUN_PATH]);
    const held = row(renamed);
    expect(held.definition.name).toBe("Renamed elsewhere");
    expect(held.nextCheckAtMs).toBeGreaterThan(now);
    expect(held.progress).toEqual({
      cursor: { actionsRun: { attempt: 1 } },
      actionsRunSessionId: held.sessionId,
      lastCheckedAtMs: now,
    });
    expect(row(healthy).progress.checkError).toBeDefined();
    expect(row(healthy).progress.lastMatch).toBeUndefined();
  });

  it("control: a saved expiry the clock passes during the run read stops the commit", async () => {
    const id = runWatch(plainSession());
    replace(id, (d) => void (d.expiresAtMs = now + 1_000));
    onFirst(RUN_PATH, () => void (now += 2_000));
    await tick();
    expect(calls).toEqual([USER, RUN_PATH]);
    expect(row(id).progress.lastMatch).toBeUndefined();
  });
});
