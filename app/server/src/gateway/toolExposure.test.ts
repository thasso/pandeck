/**
 * Each user's tool exposure policy (Task-1551 V1): the default rule over the
 * edge's real catalog, set and reset, persistence across a reload, per-user
 * isolation, unreadable and other-version files, a failed write, inert
 * entries and the file's mode. And the Pandeck-hosted names pinned to
 * Pandeck's own catalog. Every state directory is under the test's temp
 * `DATA_DIR`.
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "vitest";
import { DATA_DIR } from "../config.ts";
import { createEdgeTools } from "../gatewayTools/index.ts";
import { githubIssueWriteTools } from "../tools/github/githubIssueWriteTools.ts";
import { githubPrWriteTools } from "../tools/github/githubPrWriteTools.ts";
import { githubRepoWriteTools } from "../tools/github/githubRepoWriteTools.ts";
import { githubGetRefChecksTool } from "../tools/github/githubTools.ts";
import { StateWriteError } from "./state.ts";
import {
  PANDECK_HOSTED_TOOLS,
  exposureCatalog,
  isPandeckHostedTool,
  openToolExposure,
} from "./toolExposure.ts";

const EDGE_HOST = createEdgeTools({ log: () => {} }).host;
const CATALOG = exposureCatalog(EDGE_HOST);
const GRANDFATHERED = [
  "confluence_mutate_page",
  "google_gmail_archive",
  "jira_mutate_issue",
];

async function stateDir(): Promise<string> {
  await mkdir(DATA_DIR, { recursive: true });
  return mkdtemp(join(DATA_DIR, "tool-exposure-"));
}

function open(dir: string, lines: string[] = []) {
  return openToolExposure(dir, CATALOG, (line) => lines.push(line));
}

test("the Pandeck-hosted tools are exactly Pandeck's 11 GitHub writes and github_get_ref_checks", () => {
  const pandeck = [
    ...githubPrWriteTools,
    ...githubIssueWriteTools,
    ...githubRepoWriteTools,
  ].map((tool) => ({ name: tool.name, effect: "write" }));
  pandeck.push({ name: githubGetRefChecksTool.name, effect: "read" });
  assert.equal(pandeck.length, 12);
  const byName = (a: { name: string }, b: { name: string }) =>
    a.name.localeCompare(b.name);
  assert.deepEqual(
    [...PANDECK_HOSTED_TOOLS].sort(byName),
    pandeck.sort(byName),
  );
  assert.equal(isPandeckHostedTool("github_mutate_issue"), true);
  assert.equal(isPandeckHostedTool("github_list_notifications"), false);
  assert.equal(isPandeckHostedTool("jira_get_issue"), false);
});

test("with nothing stored the defaults keep today's behavior on both channels", async () => {
  const lines: string[] = [];
  const store = open(await stateDir(), lines);
  assert.deepEqual(lines, []);
  // The client-only previews are outside the policy (their own test below).
  const clientOnly = new Set(EDGE_HOST.clientOnlyNames());
  const edge = EDGE_HOST.list(() => true).filter(
    (tool) => !clientOnly.has(tool.name),
  );
  assert.ok(edge.length > 0);
  // Task-1614 (D1): the Slack file read is the one client tool /mcp lacks.
  const onMcp = new Set(EDGE_HOST.mcpList(() => true).map((tool) => tool.name));
  assert.deepEqual(
    edge.filter((tool) => !onMcp.has(tool.name)).map((tool) => tool.name),
    ["slack_file_read"],
  );
  for (const tool of edge) {
    // Every edge tool on for Pandeck; on /mcp every read it lists and the
    // three grandfathered writes.
    assert.equal(store.allows("u1", "pandeck", tool.name), true, tool.name);
    assert.equal(
      store.allows("u1", "mcp", tool.name),
      onMcp.has(tool.name) &&
        (tool.effect === "read" || GRANDFATHERED.includes(tool.name)),
      tool.name,
    );
  }
  // The edge's writes are the grandfathered ones plus the Drive upload, which
  // is new and so defaults off on /mcp, on for Pandeck (Task-1713).
  assert.deepEqual(
    edge
      .filter((tool) => tool.effect === "write")
      .map((tool) => tool.name)
      .sort(),
    [...GRANDFATHERED, "google_drive_upload"].sort(),
  );
  assert.equal(store.allows("u1", "pandeck", "google_drive_upload"), true);
  assert.equal(store.allows("u1", "mcp", "google_drive_upload"), false);
  // All GitHub writes default off on /mcp, including the eleven available writes.
  for (const tool of PANDECK_HOSTED_TOOLS) {
    assert.equal(store.allows("u1", "pandeck", tool.name), true);
    assert.equal(
      store.allows("u1", "mcp", tool.name),
      tool.name === "github_get_ref_checks",
      tool.name,
    );
  }
  assert.equal(
    store.allows("u1", "pandeck", "github_list_notifications"),
    true,
  );
  assert.equal(store.allows("u1", "mcp", "github_list_notifications"), true);
  assert.equal(store.allows("u1", "pandeck", "no_such_tool"), false);
  assert.deepEqual(store.localToolsOff("u1"), []);

  const rows = new Map(store.rows("u1").map((row) => [row.name, row]));
  assert.deepEqual(rows.get("jira_get_issue"), {
    name: "jira_get_issue",
    effect: "read",
    pandeck: {
      available: true,
      enabled: true,
      source: "default",
      defaultEnabled: true,
    },
    mcp: {
      available: true,
      enabled: true,
      source: "default",
      defaultEnabled: true,
    },
  });
  const readOn = {
    available: true,
    enabled: true,
    source: "default",
    defaultEnabled: true,
  };
  assert.deepEqual(rows.get("github_list_notifications"), {
    name: "github_list_notifications",
    effect: "read",
    pandeck: readOn,
    mcp: readOn,
  });
  assert.deepEqual(rows.get("github_get_ref_checks"), {
    name: "github_get_ref_checks",
    effect: "read",
    pandeck: readOn,
    mcp: readOn,
  });
  // Task-1614: a Pandeck row, on by default, and /mcp unavailable.
  assert.deepEqual(
    CATALOG.find((entry) => entry.name === "slack_file_read"),
    { name: "slack_file_read", effect: "read", pandeck: true, mcp: false },
  );
  assert.deepEqual(rows.get("slack_file_read"), {
    name: "slack_file_read",
    effect: "read",
    pandeck: readOn,
    mcp: { available: false },
  });
  assert.deepEqual(store.set("u1", "slack_file_read", "mcp", true), {
    ok: false,
    code: "unavailable_channel",
  });
});

test("the eleven GitHub writes are available on both channels and default off on /mcp; set and reset work", async () => {
  const store = open(await stateDir());
  // Task-1630: the eight pull-request writes joined B2's three.
  const names = [
    "github_mutate_issue",
    "github_rerun_actions_run",
    "github_delete_branch",
    ...githubPrWriteTools.map((tool) => tool.name),
  ];
  assert.equal(names.length, 11);
  for (const name of names) {
    const row = () =>
      store.rows("u1").find((candidate) => candidate.name === name)!;
    assert.deepEqual(row(), {
      name,
      effect: "write",
      pandeck: {
        available: true,
        enabled: true,
        source: "default",
        defaultEnabled: true,
      },
      mcp: {
        available: true,
        enabled: false,
        source: "default",
        defaultEnabled: false,
      },
    });
    assert.deepEqual(store.set("u1", name, "mcp", true), { ok: true });
    assert.deepEqual(row().mcp, {
      available: true,
      enabled: true,
      source: "set",
      defaultEnabled: false,
    });
    assert.deepEqual(store.set("u1", name, "mcp", null), { ok: true });
    assert.equal(store.allows("u1", "mcp", name), false);
  }
  // No GitHub write is left without an /mcp switch.
  for (const tool of PANDECK_HOSTED_TOOLS)
    assert.equal(
      store.rows("u1").find(({ name }) => name === tool.name)?.mcp.available,
      true,
      tool.name,
    );
});

test("a synthetic new write defaults off on /mcp and on for Pandeck; a new read is on for both", async () => {
  const listing = [
    { name: "new_write", effect: "write" as const },
    { name: "new_read", effect: "read" as const },
  ];
  const host = {
    list: () => listing,
    mcpList: () => listing,
    clientOnlyNames: () => [],
  };
  const store = openToolExposure(
    await stateDir(),
    exposureCatalog(host),
    () => {},
  );
  assert.equal(store.allows("u1", "pandeck", "new_write"), true);
  assert.equal(store.allows("u1", "mcp", "new_write"), false);
  assert.equal(store.allows("u1", "pandeck", "new_read"), true);
  assert.equal(store.allows("u1", "mcp", "new_read"), true);
});

test("a Pandeck-hosted name the edge also hosts keeps the edge's /mcp availability", () => {
  const catalog = exposureCatalog({
    list: () => [{ name: "github_mutate_issue", effect: "write" as const }],
    mcpList: () => [{ name: "github_mutate_issue", effect: "write" as const }],
    clientOnlyNames: () => [],
  });
  const entry = catalog.find((tool) => tool.name === "github_mutate_issue");
  assert.deepEqual(entry, {
    name: "github_mutate_issue",
    effect: "write",
    pandeck: true,
    mcp: true,
  });
});

test("set and reset round trip, persisted across a reload, per user; the file is private", async () => {
  const dir = await stateDir();
  const store = open(dir);
  assert.deepEqual(store.set("u1", "slack_search", "pandeck", false), {
    ok: true,
  });
  assert.deepEqual(store.set("u1", "jira_mutate_issue", "mcp", false), {
    ok: true,
  });
  assert.deepEqual(store.set("u1", "github_mutate_issue", "pandeck", false), {
    ok: true,
  });
  // A stored value equal to the default is still the user's own.
  assert.deepEqual(store.set("u1", "jira_get_issue", "mcp", true), {
    ok: true,
  });
  assert.equal(store.allows("u1", "pandeck", "slack_search"), false);
  assert.equal(store.allows("u1", "mcp", "slack_search"), true);
  assert.equal(store.allows("u1", "mcp", "jira_mutate_issue"), false);
  assert.equal(store.allows("u1", "pandeck", "jira_mutate_issue"), true);
  assert.deepEqual(store.localToolsOff("u1"), ["github_mutate_issue"]);
  // Another user is untouched.
  assert.equal(store.allows("u2", "pandeck", "slack_search"), true);
  assert.equal(store.allows("u2", "mcp", "jira_mutate_issue"), true);
  assert.deepEqual(store.localToolsOff("u2"), []);
  const row = store.rows("u1").find((r) => r.name === "jira_get_issue")!;
  assert.deepEqual(row.mcp, {
    available: true,
    enabled: true,
    source: "set",
    defaultEnabled: true,
  });

  const file = join(dir, "toolExposure.json");
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal((await stat(dir)).mode & 0o777, 0o700);

  const reloaded = open(dir);
  assert.equal(reloaded.allows("u1", "pandeck", "slack_search"), false);
  assert.equal(reloaded.allows("u1", "mcp", "jira_mutate_issue"), false);
  assert.deepEqual(reloaded.localToolsOff("u1"), ["github_mutate_issue"]);

  // A reset removes the entry: it never stores the default.
  reloaded.set("u1", "slack_search", "pandeck", null);
  reloaded.set("u1", "jira_mutate_issue", "mcp", null);
  reloaded.set("u1", "github_mutate_issue", "pandeck", null);
  reloaded.set("u1", "jira_get_issue", "mcp", null);
  assert.equal(reloaded.allows("u1", "pandeck", "slack_search"), true);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), {
    v: 1,
    users: [],
  });
});

test("set refuses an unknown tool and an unavailable channel, writing nothing", async () => {
  const dir = await stateDir();
  const store = open(dir);
  assert.deepEqual(store.set("u1", "no_such_tool", "pandeck", false), {
    ok: false,
    code: "unknown_tool",
  });
  assert.deepEqual(store.set("u1", "slack_file_read", "mcp", true), {
    ok: false,
    code: "unavailable_channel",
  });
  await assert.rejects(readFile(join(dir, "toolExposure.json")), {
    code: "ENOENT",
  });
});

test("an unreadable or other-version file: one log line, the defaults, the file untouched until the next set", async () => {
  for (const text of ["{not json", JSON.stringify({ v: 2, users: [] })]) {
    const dir = await stateDir();
    const file = join(dir, "toolExposure.json");
    await writeFile(file, text);
    const lines: string[] = [];
    const store = open(dir, lines);
    assert.deepEqual(lines, [
      "toolExposure.json unreadable; using the defaults",
    ]);
    assert.equal(store.allows("u1", "mcp", "jira_mutate_issue"), true);
    assert.equal(await readFile(file, "utf8"), text);
    store.set("u1", "slack_search", "mcp", false);
    assert.deepEqual(JSON.parse(await readFile(file, "utf8")), {
      v: 1,
      users: [
        {
          userId: "u1",
          set: [{ name: "slack_search", channel: "mcp", enabled: false }],
        },
      ],
    });
  }
});

test("invalid records are skipped and counted; vanished names are kept and inert", async () => {
  const dir = await stateDir();
  const file = join(dir, "toolExposure.json");
  await writeFile(
    file,
    JSON.stringify({
      v: 1,
      users: [
        {
          userId: "u1",
          set: [
            { name: "slack_search", channel: "pandeck", enabled: false },
            { name: "gone_tool", channel: "mcp", enabled: true },
            { name: "Bad Name", channel: "mcp", enabled: true },
            { name: "slack_unread", channel: "elsewhere", enabled: true },
            { name: "slack_unread", channel: "mcp", enabled: "no" },
          ],
        },
        { userId: "", set: [] },
        { userId: "u2" },
      ],
    }),
  );
  const lines: string[] = [];
  const store = open(dir, lines);
  assert.deepEqual(lines, [
    "toolExposure.json: skipped 5 unreadable record(s); loading the rest",
  ]);
  assert.equal(store.allows("u1", "pandeck", "slack_search"), false);
  assert.equal(store.allows("u1", "mcp", "gone_tool"), false);
  assert.equal(
    store.rows("u1").some((row) => row.name === "gone_tool"),
    false,
  );
  // The next write keeps the inert entry.
  store.set("u1", "slack_unread", "mcp", false);
  const saved = JSON.parse(await readFile(file, "utf8")) as {
    users: { set: { name: string }[] }[];
  };
  assert.deepEqual(
    saved.users[0]!.set.map((entry) => entry.name),
    ["slack_search", "gone_tool", "slack_unread"],
  );
});

test("a failed write throws StateWriteError and keeps the old policy", async () => {
  const dir = await stateDir();
  const store = open(dir);
  store.set("u1", "slack_search", "pandeck", false);
  // The writer's temp file cannot be opened: a directory is in its place.
  await mkdir(join(dir, "toolExposure.json.tmp"));
  assert.throws(
    () => store.set("u1", "slack_search", "pandeck", null),
    (err: unknown) =>
      err instanceof StateWriteError &&
      err.message === "The gateway could not write toolExposure.json.",
  );
  assert.throws(
    () => store.set("u1", "jira_get_issue", "mcp", false),
    StateWriteError,
  );
  assert.equal(store.allows("u1", "pandeck", "slack_search"), false);
  assert.equal(store.allows("u1", "mcp", "jira_get_issue"), true);
});

test("Task-1551 D2: client-only previews have no row, cannot be set, and stay listed with every Pandeck row off", async () => {
  const previews = ["google_drive_preview", "google_gmail_thread_preview"];
  assert.deepEqual([...EDGE_HOST.clientOnlyNames()].sort(), previews);
  for (const name of previews)
    assert.equal(
      CATALOG.some((tool) => tool.name === name),
      false,
    );
  const store = openToolExposure(await stateDir(), CATALOG, () => {});
  assert.equal(
    store.rows("u1").some((row) => previews.includes(row.name)),
    false,
  );
  for (const name of previews)
    for (const channel of ["pandeck", "mcp"] as const)
      assert.deepEqual(store.set("u1", name, channel, false), {
        ok: false,
        code: "unknown_tool",
      });
  for (const row of store.rows("u1"))
    if (row.pandeck.available)
      assert.deepEqual(store.set("u1", row.name, "pandeck", false), {
        ok: true,
      });
  const listed = EDGE_HOST.list((name) =>
    store.allows("u1", "pandeck", name),
  ).map((tool) => tool.name);
  assert.deepEqual(listed.sort(), previews);
});

test("Task-1551 D2: jira.api, Pandeck's non-agent Jira reads, has no row, cannot be set, and the real host runs it with no policy predicate", async () => {
  assert.equal(
    CATALOG.some((tool) => /^jira[._]api$/.test(tool.name)),
    false,
  );
  const store = openToolExposure(await stateDir(), CATALOG, () => {});
  for (const channel of ["pandeck", "mcp"] as const)
    assert.deepEqual(store.set("u1", "jira.api", channel, false), {
      ok: false,
      code: "unknown_tool",
    });
  // Every Jira agent tool off on both channels changes nothing for it: the
  // host's answer is the credential's, never a policy refusal.
  for (const row of store.rows("u1"))
    if (row.name.startsWith("jira_"))
      for (const channel of ["pandeck", "mcp"] as const)
        if (row[channel].available)
          assert.deepEqual(store.set("u1", row.name, channel, false), {
            ok: true,
          });
  assert.deepEqual(
    await EDGE_HOST.jiraApi(
      { site: "a.atlassian.net", method: "GET", path: "/rest/api/3/myself" },
      {
        clientId: "c1",
        credential: () => Promise.resolve({ ok: false, absent: true }),
      },
    ),
    { ok: false, code: "jira_not_connected" },
  );
});

test("Task-1551 D2: keyed.api and tempo.api (Context7, Brave Search, Tempo) have no row, cannot be set, and the real host runs them with no policy predicate", async () => {
  assert.equal(
    CATALOG.some((tool) => /^(keyed|tempo)[._]api$/.test(tool.name)),
    false,
  );
  const store = openToolExposure(await stateDir(), CATALOG, () => {});
  for (const name of ["keyed.api", "tempo.api"])
    for (const channel of ["pandeck", "mcp"] as const)
      assert.deepEqual(store.set("u1", name, channel, false), {
        ok: false,
        code: "unknown_tool",
      });
  // Every agent tool off on both channels changes nothing for them: the
  // host's answer is the key's, never a policy refusal.
  for (const row of store.rows("u1"))
    for (const channel of ["pandeck", "mcp"] as const)
      if (row[channel].available)
        assert.deepEqual(store.set("u1", row.name, channel, false), {
          ok: true,
        });
  const caller = {
    clientId: "c1",
    key: () => Promise.resolve({ ok: false, absent: true } as const),
  };
  assert.deepEqual(
    await EDGE_HOST.keyedApi(
      {
        service: "context7",
        route: "libs.search",
        query: { libraryName: "react" },
      },
      caller,
    ),
    { ok: false, code: "key_not_connected" },
  );
  assert.deepEqual(
    await EDGE_HOST.tempoApi(
      {
        route: "worklogs.list",
        query: { from: "2026-11-01", to: "2026-11-30" },
      },
      caller,
    ),
    { ok: false, code: "key_not_connected" },
  );
});

// --- Task-1551 B1 V4: the policy cells of the two new GitHub reads ---------

/** A caller on the real edge host whose policy is `store`'s for `channel`. */
function policyCaller(
  store: ReturnType<typeof open>,
  channel: "pandeck" | "mcp",
) {
  const caller = {
    clientId: "client-v4",
    reads: 0,
    exposed: (name: string) => store.allows("u1", channel, name),
    credential: () => {
      caller.reads += 1;
      return Promise.resolve({ ok: false as const, absent: true as const });
    },
    githubPat: () => {
      caller.reads += 1;
      return Promise.resolve({ ok: false as const, absent: true as const });
    },
  };
  return caller;
}

test("Task-1551 B1: ref checks off for /mcp leave /mcp's listing, answer the /mcp off text at 0 reads, and leave Pandeck's local tool on", async () => {
  const store = open(await stateDir());
  assert.deepEqual(store.set("u1", "github_get_ref_checks", "mcp", false), {
    ok: true,
  });
  const caller = policyCaller(store, "mcp");
  assert.equal(
    EDGE_HOST.mcpList(caller.exposed).some(
      (tool) => tool.name === "github_get_ref_checks",
    ),
    false,
  );
  assert.deepEqual(
    await EDGE_HOST.mcpCall(
      "github_get_ref_checks",
      { repo: "acme/app", ref: "main" },
      caller,
    ),
    {
      ok: false,
      code: "tool_error",
      message: "This tool is turned off for /mcp on the gateway page.",
    },
  );
  assert.equal(caller.reads, 0);
  assert.deepEqual(store.localToolsOff("u1"), []);
  assert.equal(store.allows("u1", "pandeck", "github_get_ref_checks"), true);
});

test("Task-1551 B1: ref checks off for Pandeck are in localToolsOff and stay on /mcp", async () => {
  const store = open(await stateDir());
  assert.deepEqual(store.set("u1", "github_get_ref_checks", "pandeck", false), {
    ok: true,
  });
  assert.deepEqual(store.localToolsOff("u1"), ["github_get_ref_checks"]);
  assert.equal(store.allows("u1", "mcp", "github_get_ref_checks"), true);
  assert.ok(
    EDGE_HOST.mcpList((name) => store.allows("u1", "mcp", name)).some(
      (tool) => tool.name === "github_get_ref_checks",
    ),
  );
  // The client link never lists it, whatever the policy says.
  assert.equal(
    EDGE_HOST.list(() => true).some(
      (tool) => tool.name === "github_get_ref_checks",
    ),
    false,
  );
});

test("Task-1551 B1: notifications off for Pandeck leave the client link's listing and answer the Pandeck off text at 0 reads; /mcp keeps them", async () => {
  const store = open(await stateDir());
  assert.deepEqual(
    store.set("u1", "github_list_notifications", "pandeck", false),
    { ok: true },
  );
  const caller = policyCaller(store, "pandeck");
  assert.equal(
    EDGE_HOST.list(caller.exposed).some(
      (tool) => tool.name === "github_list_notifications",
    ),
    false,
  );
  const answer = await EDGE_HOST.callForClient(
    "github_list_notifications",
    {},
    caller,
  );
  assert.deepEqual(answer, {
    ok: false,
    code: "tool_error",
    message: "This tool is turned off for Pandeck on the gateway page.",
  });
  assert.equal(caller.reads, 0);
  // An edge read, not Pandeck-hosted: never in localToolsOff.
  assert.deepEqual(store.localToolsOff("u1"), []);
  assert.ok(
    EDGE_HOST.mcpList((name) => store.allows("u1", "mcp", name)).some(
      (tool) => tool.name === "github_list_notifications",
    ),
  );
});

test("Task-1551 B1: the merged ref-checks entry's edge effect is the Pandeck-hosted effect", () => {
  const edge = EDGE_HOST.mcpList(() => true).find(
    (tool) => tool.name === "github_get_ref_checks",
  )!;
  const hosted = PANDECK_HOSTED_TOOLS.find(
    (tool) => tool.name === "github_get_ref_checks",
  )!;
  assert.equal(edge.effect, hosted.effect);
  assert.deepEqual(
    CATALOG.find((tool) => tool.name === "github_get_ref_checks"),
    { name: "github_get_ref_checks", effect: "read", pandeck: true, mcp: true },
  );
});

test("Task-1551 B1: a synthetic /mcp-only tool is an /mcp row only; setting it for Pandeck is unavailable_channel", async () => {
  const catalog = exposureCatalog({
    list: () => [{ name: "both_read", effect: "read" as const }],
    mcpList: () => [
      { name: "both_read", effect: "read" as const },
      { name: "mcp_only_read", effect: "read" as const },
    ],
    clientOnlyNames: () => [],
  });
  assert.deepEqual(
    catalog.find((tool) => tool.name === "mcp_only_read"),
    { name: "mcp_only_read", effect: "read", pandeck: false, mcp: true },
  );
  const dir = await stateDir();
  const store = openToolExposure(dir, catalog, () => {});
  assert.deepEqual(store.set("u1", "mcp_only_read", "pandeck", false), {
    ok: false,
    code: "unavailable_channel",
  });
  assert.equal(store.allows("u1", "mcp", "mcp_only_read"), true);
  assert.deepEqual(
    store.rows("u1").find((row) => row.name === "mcp_only_read")!.pandeck,
    { available: false },
  );
  await assert.rejects(readFile(join(dir, "toolExposure.json")), {
    code: "ENOENT",
  });
});
