import { describe, expect, it } from "vitest";
import type { QueuedPeerPrompt, SessionListItem } from "@assistant/shared";
import {
  backgroundTasksPath,
  canonicalizeEmptySessionToCreate,
  viewedSessionIdentity,
  initiativePath,
  INITIATIVES_PATH,
  fileViewerPath,
  isSectionIndexRoute,
  knowledgePath,
  parseRoute,
  PERMANENT_ASSISTANT_PATH,
  projectPath,
  pullRequestPath,
  routeInspectsSession,
  SCHEDULES_PATH,
  schedulePath,
  sessionArtifactPath,
  settingsPath,
  stagedSendCreatedSession,
  taskPath,
  WATCHES_PATH,
  watchPath,
  worktreeCleanupPath,
  worktreePath,
} from "./useSessionRouting.ts";
import {
  canonicalSidebarSection,
  sectionIndexPath,
  type SidebarSection,
} from "./useSidebarSection.ts";
import { sessionPath } from "../lib/sessionRoutes.ts";

describe("parseRoute", () => {
  it("parses the canonical session routes", () => {
    expect(parseRoute(PERMANENT_ASSISTANT_PATH)).toEqual({
      name: "permanentAssistant",
    });
    expect(parseRoute("/sessions")).toEqual({ name: "sessions" });
    expect(parseRoute("/sessions/create")).toEqual({ name: "new" });
    expect(parseRoute("/sessions/abc-123")).toEqual({
      name: "session",
      id: "abc-123",
    });
  });

  it("opens cleanup by checkout ID in Pull Requests, not as the section index or as a PR", () => {
    const id = "w%t-1";
    const route = parseRoute(worktreeCleanupPath(id));
    expect(route).toEqual({ name: "pullRequests", cleanupId: id });
    expect(canonicalSidebarSection(route)).toEqual("pull-requests");
    expect(sectionIndexPath(canonicalSidebarSection(route))).toBe(
      pullRequestPath(),
    );
    expect(isSectionIndexRoute(route)).toBe(false);
    expect(routeInspectsSession(route)).toBe(false);
    expect(parseRoute("/pull-requests/cleanup/%E0%A4%A")).toEqual({
      name: "pullRequests",
    });
  });

  it("parses task routes", () => {
    expect(parseRoute("/tasks")).toEqual({ name: "tasks" });
    expect(parseRoute("/tasks/task_1")).toEqual({
      name: "tasks",
      id: "task_1",
    });
  });

  it("parses project routes", () => {
    expect(parseRoute("/projects")).toEqual({ name: "projects" });
    expect(parseRoute("/projects/proj_1")).toEqual({
      name: "projects",
      id: "proj_1",
    });
  });

  it("parses Schedule routes: a section index page and one detail shape", () => {
    expect(parseRoute(SCHEDULES_PATH)).toEqual({ name: "schedules" });
    expect(parseRoute(schedulePath("sch_1"))).toEqual({
      name: "schedules",
      id: "sch_1",
    });
    expect(isSectionIndexRoute({ name: "schedules" })).toBe(true);
    expect(isSectionIndexRoute({ name: "schedules", id: "sch_1" })).toBe(false);
    expect(canonicalSidebarSection({ name: "schedules", id: "sch_1" })).toBe(
      "schedules",
    );
  });

  it("parses the Watches index, direct links and well-formed unknown IDs", () => {
    const id = "d956536a-a26a-4a1b-8677-ba6806c92b04";
    expect(parseRoute(WATCHES_PATH)).toEqual({ name: "watches" });
    expect(parseRoute(`${WATCHES_PATH}/`)).toEqual({ name: "watches" });
    expect(parseRoute(watchPath(id))).toEqual({ name: "watches", id });
    expect(parseRoute("/watches/unknown%20watch")).toEqual({
      name: "watches",
      id: "unknown watch",
    });
  });

  it.each(["/watches/%", "/watches/%E2%82"])(
    "opens the Watches index instead of looking up a malformed ID at %s",
    (path) => {
      const { pathname } = new URL(path, "https://example.invalid");
      expect(parseRoute(pathname)).toEqual({ name: "watches" });
    },
  );

  it("parses Initiative routes without changing their Projects sidebar section", () => {
    expect(parseRoute(INITIATIVES_PATH)).toEqual({ name: "initiatives" });
    expect(parseRoute("/initiatives/")).toEqual({ name: "initiatives" });
    expect(parseRoute(initiativePath("12"))).toEqual({
      name: "initiatives",
      id: "12",
    });
    // The selected member rides the fragment, not the route.
    expect(parseRoute(`${initiativePath("12")}#task-817`)).toEqual({
      name: "initiatives",
      id: "12",
    });
    expect(canonicalSidebarSection({ name: "initiatives", id: "12" })).toBe(
      "projects",
    );
    // The index is a real page in the main pane, not a browser screen.
    expect(isSectionIndexRoute({ name: "initiatives" })).toBe(false);
    expect(isSectionIndexRoute({ name: "initiatives", id: "12" })).toBe(false);
  });

  it("rejects removed calendar routes", () => {
    for (const path of [
      "/calendar",
      "/calendar/week/2026-07-05",
      "/calendar/2026-07-05",
    ]) {
      expect(parseRoute(path)).toEqual({ name: "new" });
    }
  });

  it("parses knowledge routes as the knowledge checkout", () => {
    expect(parseRoute("/knowledge")).toEqual({ name: "knowledge" });
    expect(parseRoute("/knowledge/files?path=notes%2Fa%20b.md#L3")).toEqual({
      name: "knowledge",
      view: "files",
      path: "notes/a b.md",
      anchor: { start: 3 },
    });
    expect(parseRoute("/knowledge/changes?path=a.md&from=abc&to=def")).toEqual({
      name: "knowledge",
      view: "changes",
      path: "a.md",
      from: "abc",
      to: "def",
    });
    // The page builds its links with `worktreePath`; for the KB they stay here.
    expect(worktreePath("knowledge", "files", { path: "a.md" })).toBe(
      "/knowledge/files?path=a.md",
    );
    // Entry-id routes are gone: an entry is its file now.
    expect(parseRoute("/knowledge/kb-1")).not.toMatchObject({
      name: "knowledge",
    });
  });

  it("parses settings routes and rejects unknown sections", () => {
    // Bare /settings is the section INDEX route, not a shorthand for the first
    // section: on small screens it is the Settings browser screen.
    expect(parseRoute("/settings")).toEqual({ name: "settings" });
    expect(parseRoute("/settings/models")).toEqual({
      name: "settings",
      section: "models",
    });
    expect(parseRoute("/settings/openai")).toEqual({
      name: "settings",
      section: "openai",
    });
    expect(parseRoute("/settings/notifications")).toEqual({
      name: "settings",
      section: "notifications",
    });
    expect(parseRoute("/settings/nonsense")).toEqual({ name: "new" });
  });

  it("ignores unrelated query and hash values", () => {
    expect(parseRoute("/tasks/task_1?x=1#y")).toEqual({
      name: "tasks",
      id: "task_1",
    });
  });

  it("keeps document line anchors and session-artifact identity", () => {
    expect(parseRoute("/files/tmp/example/a.md#L42-L57")).toEqual({
      name: "files",
      path: "/tmp/example/a.md",
      anchor: { start: 42, end: 57 },
    });
    expect(parseRoute("/artifacts/s%201/out/log.txt#L8")).toEqual({
      name: "artifacts",
      sessionId: "s 1",
      path: "out/log.txt",
      anchor: { start: 8 },
    });
  });

  it("keeps worktree file view distinct from explicit diff view", () => {
    expect(parseRoute("/worktrees/w1/files?path=src%2Fa.ts#L4")).toMatchObject({
      name: "worktrees",
      id: "w1",
      view: "files",
      path: "src/a.ts",
      anchor: { start: 4 },
    });
    expect(
      parseRoute("/worktrees/w1/changes?path=src%2Fa.ts&view=diff"),
    ).toMatchObject({ view: "changes", path: "src/a.ts" });
    expect(parseRoute("/worktrees/w1?path=src%2Fa.ts")).toMatchObject({
      view: "files",
      path: "src/a.ts",
    });
  });

  it("decodes encoded object ids", () => {
    expect(parseRoute("/tasks/task%201")).toEqual({
      name: "tasks",
      id: "task 1",
    });
  });

  it("falls back to the new-chat landing for unknown paths", () => {
    expect(parseRoute("/")).toEqual({ name: "new" });
    expect(parseRoute("/todos/task_1")).toEqual({ name: "new" });
    expect(parseRoute("/c/abc")).toEqual({ name: "new" });
  });
});

describe("routeInspectsSession", () => {
  it("inspects the session only where the main pane shows one", () => {
    for (const path of [
      sessionPath("s1"),
      PERMANENT_ASSISTANT_PATH,
      "/sessions",
      "/sessions/create",
    ])
      expect(routeInspectsSession(parseRoute(path)), path).toBe(true);
  });

  it("never inspects the last session beside a page of its own", () => {
    for (const path of [
      SCHEDULES_PATH,
      schedulePath("sch_1"),
      "/tasks",
      "/projects",
      INITIATIVES_PATH,
      "/pull-requests",
      knowledgePath(),
      settingsPath("agents"),
      backgroundTasksPath(),
    ])
      expect(routeInspectsSession(parseRoute(path)), path).toBe(false);
  });
});

describe("stagedSendCreatedSession", () => {
  const knownAtArm = new Set(["existing-1", "existing-2", "viewed"]);

  it("adopts only a session unknown at send time (the one the send created)", () => {
    expect(stagedSendCreatedSession("fresh-id", true, knownAtArm)).toBe(
      "fresh-id",
    );
  });

  it("never adopts an already-existing session, however currentId drifted to it", () => {
    // Regression: a late loadSession snapshot, a background session's frames
    // settling, or a server-driven view switch re-establishes an EXISTING
    // session mid-staging; the old baseline-id comparison adopted it at send
    // time and the router then steered the server off the freshly created one.
    expect(stagedSendCreatedSession("existing-1", true, knownAtArm)).toBeNull();
    expect(stagedSendCreatedSession("viewed", true, knownAtArm)).toBeNull();
  });

  it("waits for an established, non-empty view", () => {
    expect(stagedSendCreatedSession(undefined, true, knownAtArm)).toBeNull();
    expect(stagedSendCreatedSession("fresh-id", false, knownAtArm)).toBeNull();
    expect(stagedSendCreatedSession("fresh-id", true, null)).toBeNull();
  });
});

describe("canonicalizeEmptySessionToCreate", () => {
  const listed = (
    id: string,
    messageCount: number,
    spawnedBySessionId?: string,
  ) =>
    ({
      id,
      messageCount,
      ...(spawnedBySessionId ? { spawnedBySessionId } : {}),
    }) as SessionListItem;
  const decide = (
    sessions: SessionListItem[],
    evidence: { viewedIdentity?: boolean; sessionListFresh?: boolean } = {},
    hydrated = true,
  ) =>
    canonicalizeEmptySessionToCreate(hydrated, sessions, "s1", {
      viewedIdentity: evidence.viewedIdentity ?? false,
      sessionListFresh: evidence.sessionListFresh ?? true,
    });

  it("keeps the id URL for a session the list says has messages", () => {
    // Task 449 defence in depth: a zero-message PROJECTION of a session the
    // list knows is non-empty is an unrenderable snapshot, not a bootstrap —
    // sending it to /sessions/create makes a real conversation unreachable.
    expect(decide([listed("s1", 2)])).toBe(false);
  });

  it("withholds judgement until the session list has arrived", () => {
    // A cold deep link: the snapshot lands BEFORE `ready`'s list, so `sessions`
    // is still empty. An unknown id is "not yet known", never "empty" — the
    // guard must wait for hydration instead of rehoming on absent evidence.
    expect(decide([], {}, false)).toBe(false);
    // Hydrated from a cache or an earlier connection, but no list answered on
    // this one yet: the same.
    expect(decide([], { sessionListFresh: false })).toBe(false);
  });

  it("keeps a session the snapshot says the server created", () => {
    // A directly spawned child, waiting for a slot or refused before its first
    // prompt, may have no row in a list fresh for this connection yet.
    expect(decide([], { viewedIdentity: true })).toBe(false);
    expect(decide([listed("s1", 0)], { viewedIdentity: true })).toBe(false);
  });

  it("keeps a listed spawned child without messages", () => {
    expect(decide([listed("s1", 0, "coordinator")])).toBe(false);
  });

  it("still rehomes a genuinely empty bootstrap session", () => {
    expect(decide([listed("s1", 0)])).toBe(true);
    expect(decide([])).toBe(true);
  });
});

describe("viewedSessionIdentity", () => {
  it("is the registry's spawner or incoming peer work, nothing else", () => {
    expect(viewedSessionIdentity(null)).toBe(false);
    expect(viewedSessionIdentity({})).toBe(false);
    expect(viewedSessionIdentity({ queuedPeerPrompts: [] })).toBe(false);
    expect(viewedSessionIdentity({ directSpawnedBy: "coordinator" })).toBe(
      true,
    );
    expect(
      viewedSessionIdentity({
        queuedPeerPrompts: [{ id: "k" } as QueuedPeerPrompt],
      }),
    ).toBe(true);
  });
});

describe("path helpers round-trip through parseRoute", () => {
  it("builds paths parseRoute maps back to the same object", () => {
    expect(parseRoute(sessionPath("s 1"))).toEqual({
      name: "session",
      id: "s 1",
    });
    expect(parseRoute(taskPath("t/1"))).toEqual({ name: "tasks", id: "t/1" });
    expect(parseRoute(projectPath("p1"))).toEqual({
      name: "projects",
      id: "p1",
    });
    expect(parseRoute(settingsPath("jira"))).toEqual({
      name: "settings",
      section: "jira",
    });
    expect(parseRoute(knowledgePath())).toEqual({ name: "knowledge" });
    expect(
      parseRoute(fileViewerPath("/tmp/example/a b.md", { start: 3 })),
    ).toEqual({
      name: "files",
      path: "/tmp/example/a b.md",
      anchor: { start: 3 },
    });
    expect(
      parseRoute(sessionArtifactPath("s 1", "out/report.txt", { start: 9 })),
    ).toEqual({
      name: "artifacts",
      sessionId: "s 1",
      path: "out/report.txt",
      anchor: { start: 9 },
    });
  });

  it("addresses the background registry, with and without an anchor", () => {
    expect(parseRoute(backgroundTasksPath())).toEqual({
      name: "backgroundTasks",
    });
    expect(parseRoute("/background-tasks/")).toEqual({
      name: "backgroundTasks",
    });
    // The exact shape the agent-facing tool hands a model as `humanLink`.
    expect(parseRoute(backgroundTasksPath("bw_1 2"))).toEqual({
      name: "backgroundTasks",
      taskId: "bw_1 2",
    });
    expect(parseRoute("/background-tasks?task=bw_9#frag")).toEqual({
      name: "backgroundTasks",
      taskId: "bw_9",
    });
  });
});

describe("section index routes", () => {
  const SECTIONS: SidebarSection[] = [
    "sessions",
    "tasks",
    "projects",
    "pull-requests",
    "knowledge",
    "schedules",
    "settings",
  ];

  it("recognizes every section's index route", () => {
    for (const section of SECTIONS) {
      expect(isSectionIndexRoute(parseRoute(sectionIndexPath(section)))).toBe(
        true,
      );
    }
  });

  it("does not treat object routes as index routes", () => {
    expect(isSectionIndexRoute(parseRoute(taskPath("t1")))).toBe(false);
    expect(isSectionIndexRoute(parseRoute(projectPath("p1")))).toBe(false);
    expect(isSectionIndexRoute(parseRoute("/worktrees/wt1"))).toBe(false);
    expect(
      isSectionIndexRoute(
        parseRoute(
          pullRequestPath({
            projectId: "pa",
            provider: "forgejo",
            repositoryKey: "acme/pa",
            number: 7,
          }),
        ),
      ),
    ).toBe(false);
    expect(
      isSectionIndexRoute(parseRoute("/knowledge/files?path=a%2Fb.json")),
    ).toBe(false);
    expect(isSectionIndexRoute(parseRoute(settingsPath("jira")))).toBe(false);
    expect(isSectionIndexRoute(parseRoute(sessionPath("s1")))).toBe(false);
  });

  it("does not treat sectionless action surfaces as index routes", () => {
    expect(isSectionIndexRoute(parseRoute("/sessions/create"))).toBe(false);
    expect(isSectionIndexRoute(parseRoute(PERMANENT_ASSISTANT_PATH))).toBe(
      false,
    );
    expect(isSectionIndexRoute(parseRoute("/usage"))).toBe(false);
    expect(isSectionIndexRoute(parseRoute("/background-tasks"))).toBe(false);
    expect(isSectionIndexRoute(parseRoute("/"))).toBe(false);
  });

  it("maps each index path back to its own section", () => {
    for (const section of SECTIONS) {
      expect(
        canonicalSidebarSection(parseRoute(sectionIndexPath(section))),
      ).toBe(section);
    }
  });
});

describe("pull request routes", () => {
  const target = {
    projectId: "pa",
    provider: "forgejo" as const,
    repositoryKey: "acme/pa",
    number: 7,
  };

  it("round-trips a pull request through its path", () => {
    expect(parseRoute(pullRequestPath(target))).toEqual({
      name: "pullRequests",
      ...target,
    });
  });

  it("carries the repository as ONE encoded segment", () => {
    // `owner/repo` is a single opaque identifier. Letting its slash through
    // would make the tail of this shape unparseable, and the route would
    // silently fall through to the new-chat landing.
    expect(pullRequestPath(target)).toBe(
      "/pull-requests/pa/forgejo/acme%2Fpa/7",
    );
  });

  it("addresses the same owner/repo under two providers separately", () => {
    // `owner/repo` is only unique WITHIN a provider: a project whose Forgejo
    // and GitHub remotes both expose `acme/repo` has two different #7s, and
    // dropping the provider gives them one URL.
    const github = { ...target, provider: "github" as const };
    expect(pullRequestPath(target)).not.toBe(pullRequestPath(github));
    expect(parseRoute(pullRequestPath(github))).toEqual({
      name: "pullRequests",
      ...github,
    });
  });

  it("rejects a provider this build does not have", () => {
    // Parsing it would mint an id nothing can ever resolve, and the page would
    // sit on "not in your inventory" as if the pull request had been deleted.
    expect(parseRoute("/pull-requests/pa/gitlab/acme%2Fpa/7").name).not.toBe(
      "pullRequests",
    );
  });

  it("addresses two repositories' #7 separately", () => {
    // The collision the server explicitly supports (one project publishing a
    // worktree to a `pushurl` fork). Two rows, two URLs, two routes.
    const fork = { ...target, repositoryKey: "acme/pa-fork" };
    expect(pullRequestPath(target)).not.toBe(pullRequestPath(fork));
    expect(parseRoute(pullRequestPath(fork))).toEqual({
      name: "pullRequests",
      ...fork,
    });
  });

  it("keeps the index a bare path", () => {
    expect(pullRequestPath()).toBe("/pull-requests");
    expect(parseRoute("/pull-requests")).toEqual({ name: "pullRequests" });
    expect(parseRoute("/pull-requests/")).toEqual({ name: "pullRequests" });
  });
});
