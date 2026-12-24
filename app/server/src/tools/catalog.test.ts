import assert from "node:assert/strict";
import { afterEach, describe, test } from "vitest";
import type { AgentType } from "@assistant/shared";
import type { AgentTool, ToolCallContext } from "../mcp/tool.ts";
import {
  agentToolsFor,
  assistantIntegrationTools,
  eagerToolNamesFor,
  integrationGatedActiveToolNames,
  modeGatedActiveToolNames,
  toolGroupsFor,
} from "./catalog.ts";
import { updateConfluenceSettings } from "../confluenceSettings.ts";
import { GITHUB_DOWNLOAD_DESCRIPTION } from "../githubDownload.ts";
import { updateGithubSettings } from "../githubSettings.ts";
import { GMAIL_ARCHIVE_DESCRIPTION } from "../gmailArchive.ts";
import { GATEWAY_DRIVE_DOWNLOAD_DESCRIPTION } from "../googleDriveDownload.ts";
import { updateGoogleSettings } from "../googleSettings.ts";
import { updateJiraSettings } from "../jiraSettings.ts";
import { updateSlackSettings } from "../slackSettings.ts";
import {
  acceptRemoteTools,
  applyListing,
  installRemoteToolPort,
  markDisconnected,
} from "../remoteTools.ts";

const PERSONAS: AgentType[] = [
  "assistant",
  "personal-assistant",
  "workshop",
  "developer",
];

/**
 * What the eager tool block COSTS: name + description + JSON schema, in
 * characters. Characters, not an estimated token count, for the reason
 * `promptInventory.ts` records — there is no offline tokenizer, so chars/4 was
 * a second guess layered on the number we actually control.
 */
function eagerBlockChars(tools: AgentTool[]): number {
  return tools.reduce(
    (n, tool) =>
      n +
      JSON.stringify({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      }).length,
    0,
  );
}

describe("tool catalog", () => {
  test("every catalog tool has an explicit side-effect classification", () => {
    for (const persona of [
      ...PERSONAS,
      "workflow-coordinator",
    ] as AgentType[]) {
      for (const tool of agentToolsFor(persona))
        assert.ok(
          ["none", "local", "external"].includes(tool.sideEffects ?? ""),
          `${persona}: ${tool.name} needs a sideEffects decision`,
        );
    }
    const workshop = new Map(
      agentToolsFor("workshop").map((tool) => [tool.name, tool.sideEffects]),
    );
    assert.equal(workshop.get("task_read"), "none");
    assert.equal(workshop.get("task_manage"), "local");
    assert.equal(workshop.get("jira_mutate_issue"), "external");
    assert.equal(workshop.get("browser_click"), "external");
  });

  test("Build exposure is unchanged while Plan permits its deliberate exceptions", () => {
    for (const persona of [
      ...PERSONAS,
      "workflow-coordinator",
    ] as AgentType[]) {
      const tools = agentToolsFor(persona);
      const all = new Set(tools.map((tool) => tool.name));
      assert.equal(
        modeGatedActiveToolNames("build", tools, all),
        all,
        `${persona}: Build is an identity projection`,
      );
      const plan = modeGatedActiveToolNames("plan", tools, all);
      for (const tool of tools)
        assert.equal(
          plan.has(tool.name),
          tool.sideEffects === "none" ||
            tool.name === "task_manage" ||
            tool.name === "session_spawn" ||
            tool.name === "background_tasks",
          `${persona}: Plan classification for ${tool.name}`,
        );
    }
  });

  test("every persona tool belongs to exactly one group", () => {
    for (const persona of PERSONAS) {
      const seen = new Map<string, string>();
      for (const group of toolGroupsFor(persona)) {
        for (const tool of group.tools) {
          const existing = seen.get(tool.name);
          assert.ok(
            !existing,
            `${persona}: tool ${tool.name} is in both ${existing} and ${group.id}`,
          );
          seen.set(tool.name, group.id);
        }
      }
    }
  });

  test("group ids are unique and metadata is well-formed", () => {
    for (const persona of PERSONAS) {
      const ids = new Set<string>();
      for (const group of toolGroupsFor(persona)) {
        assert.ok(
          /^[a-z0-9-]+$/.test(group.id),
          `${persona}: bad group id ${group.id}`,
        );
        assert.ok(
          !ids.has(group.id),
          `${persona}: duplicate group id ${group.id}`,
        );
        ids.add(group.id);
        assert.ok(group.label.trim().length > 0, `${group.id} needs a label`);
        assert.ok(
          group.description.trim().length > 0,
          `${group.id} needs a description`,
        );
        assert.ok(
          group.tools.length > 0,
          `${persona}: group ${group.id} has no tools`,
        );
        if (group.gate)
          assert.equal(
            group.family,
            "integration",
            `${group.id}: gated groups are integration-family`,
          );
      }
    }
  });

  test("managed worktree lifecycle and delivery are deferred shared tools for coding personas", () => {
    for (const persona of ["workshop", "developer"] as const) {
      const lifecycle = toolGroupsFor(persona).find(
        ({ id }) => id === "worktrees",
      );
      assert.ok(lifecycle, `${persona} is missing the worktrees group`);
      assert.equal(lifecycle.loading, "deferred");
      assert.equal(lifecycle.family, "shared");
      assert.equal(lifecycle.gate, undefined);
      assert.deepEqual(
        lifecycle.tools.map((tool) => tool.name),
        [
          "worktree_create",
          "worktree_status",
          "worktree_set_base",
          "worktree_remove",
        ],
      );

      const delivery = toolGroupsFor(persona).find(
        ({ id }) => id === "managed-delivery",
      );
      assert.ok(delivery, `${persona} is missing managed delivery`);
      assert.equal(delivery.loading, "deferred");
      assert.equal(delivery.family, "shared");
      assert.deepEqual(
        delivery.tools.map((tool) => [tool.name, tool.sideEffects]),
        [
          ["worktree_commit", "local"],
          ["worktree_push", "external"],
          ["worktree_create_pull_request", "external"],
          ["worktree_update_pull_request_body", "external"],
          ["worktree_ready_pull_request", "external"],
          ["worktree_retarget_pull_request", "external"],
          ["worktree_finish_pull_request", "external"],
        ],
      );
      const tags = toolGroupsFor(persona).find(({ id }) => id === "git-tags");
      assert.ok(tags);
      assert.equal(tags.loading, "deferred");
      assert.deepEqual(
        tags.tools.map((tool) => [tool.name, tool.sideEffects]),
        [["git_publish_tag", "external"]],
      );
    }
  });

  test("PA only gets deferred worktree creation and status, not coding groups", () => {
    const groups = toolGroupsFor("personal-assistant");
    const start = groups.find((group) => group.id === "worktree-start")!;
    assert.equal(start.loading, "deferred");
    assert.deepEqual(
      start.tools.map((tool) => tool.name),
      ["worktree_create", "worktree_status"],
    );
    assert.deepEqual(
      agentToolsFor("personal-assistant")
        .filter(
          (tool) =>
            tool.name.startsWith("worktree_") ||
            tool.name.startsWith("review_"),
        )
        .map((tool) => tool.name),
      ["worktree_create", "worktree_status"],
    );
    assert.equal(
      groups.some((group) =>
        [
          "managed-delivery",
          "worktree-review",
          "worktree-review-authoring",
        ].includes(group.id),
      ),
      false,
    );
    assert.equal(
      agentToolsFor("assistant").some((tool) =>
        tool.name.startsWith("worktree_"),
      ),
      false,
    );
  });

  test("eager sets match the decided small core", () => {
    const assistantEager = eagerToolNamesFor("assistant");
    for (const expected of [
      "current_time",
      "ask_questions",
      "memory_search",
      "memory_manage",
      "task_read",
      "list_attachments",
      "read_attachment",
    ]) {
      assert.ok(
        assistantEager.has(expected),
        `assistant eager set is missing ${expected}`,
      );
    }
    // Integration families must stay deferred.
    for (const deferred of [
      "jira_get_issue",
      "google_calendar_list_events",
      "slack_search",
      "github_get_issue",
      "tempo_list_worklogs",
      "web_search",
      "kb_write",
      "session_control",
      "session_send_prompt",
      "convert_pdf",
      // Task-286: the KB read tools are discovered, not eager. The eager KB
      // prompt pointer is what keeps the Knowledge Base reachable.
      "kb_search",
      "kb_read",
    ]) {
      assert.ok(
        !assistantEager.has(deferred),
        `${deferred} must be deferred for the assistant persona`,
      );
    }
    // Memory stays eager on purpose (Task-286): the `<memory>` snapshot is
    // already in the prompt, so acting on it must not need a discovery hop.
    for (const persona of PERSONAS) {
      const eager = eagerToolNamesFor(persona);
      for (const name of ["memory_search", "memory_manage"])
        assert.ok(eager.has(name), `${persona} eager set is missing ${name}`);
    }
    const workshopEager = eagerToolNamesFor("workshop");
    // `ls` is eager on purpose (Task-319): deferred, a listing tool costs a
    // discovery round trip and loses to the shell `ls` it replaces.
    for (const expected of ["review_comments_list", "ls"]) {
      assert.ok(
        workshopEager.has(expected),
        `workshop eager set is missing ${expected}`,
      );
    }
    assert.ok(
      !workshopEager.has("browser_navigate"),
      "browser tool group tools stay deferred",
    );
  });

  /**
   * A RATCHET at what the Task-285 trim actually achieved, not a headroom
   * allowance: the old 9,500/8,000-token guard (~38k/32k chars) could not fail.
   * Growing any eager tool now fails here and has to be argued.
   *
   * Task-285's acceptance number was amended from 9,000 to 10,900 developer
   * chars, because 9,000 was set against a baseline measured BEFORE Tasks
   * 282/284/298 moved persona-prompt rules into the tool descriptions: ~5,600
   * of these characters are JSON Schema structure and ~2,000 are those moved-in
   * descriptions, so the difference was only reachable by re-tiering (which
   * would reverse Task-286) or by cutting capability, not by wording.
   *
   * The committed per-layer budget file and its CI check are Task-288's — this
   * stays a plain in-code ceiling, deliberately not promoted into one.
   *
   * The coding ceilings carry one argued raise: Task-319's eager `ls` (561
   * chars). It is not new capability priced into the eager block — on pi it
   * replaces the `ls` BUILTIN whose definition cost 399 chars in the harness
   * block (`piPromptMeasure.ts`), and deferring it would cost a discovery round
   * trip per listing, which is what the tool exists to avoid.
   *
   * Measured after that change, so the next reader can tell slack from tool:
   * assistant/personal-assistant 10,160, workshop 12,288, developer 11,759.
   * Each ceiling sits a few dozen chars above its measurement on purpose.
   *
   * The second argued raise was `task_manage.githubIssues` (58 chars). It is
   * now `task_manage.ticket`, which also replaced `jiraIssueKeys`: one Jira or
   * GitHub ticket per Task. Linking it is a Task field an agent sets in the
   * same write as the rest, so it cannot live in a deferred tool. Measured after it: assistant/personal-
   * assistant 10,227, workshop 12,355, developer 11,826.
   */
  const EAGER_BLOCK_CHAR_CEILING: Record<AgentType, number> = {
    assistant: 10_260,
    "personal-assistant": 10_260,
    workshop: 12_390,
    developer: 11_860,
    "workflow-coordinator": 2_000,
  };

  test("the eager tool block stays within its character ceiling", () => {
    for (const persona of PERSONAS) {
      const eagerNames = eagerToolNamesFor(persona);
      const eagerTools = agentToolsFor(persona).filter((tool) =>
        eagerNames.has(tool.name),
      );
      const chars = eagerBlockChars(eagerTools);
      const ceiling = EAGER_BLOCK_CHAR_CEILING[persona];
      assert.ok(
        chars <= ceiling,
        `${persona}: eager tool block ${chars} chars exceeds ${ceiling} — trim a description or defer a group, do not raise this`,
      );
    }
  });

  test("browser tool groups are ordinary catalog groups (no separate approval flow)", () => {
    const groups = toolGroupsFor("workshop");
    const browser = groups.find((group) => group.id === "browser");
    assert.ok(browser, "browser pack is a catalog group");
    assert.equal(browser!.loading, "deferred");
    assert.equal(browser!.gate, undefined, "browser is always usable, no gate");
    const rawMcp = groups.find((group) => group.id === "browser-raw-mcp");
    assert.ok(rawMcp, "raw-mcp pack is a catalog group");
    assert.equal(
      rawMcp!.gate,
      "browserRawMcp",
      "raw-mcp is gated exactly like any other integration",
    );
    const postReload = groups.find((group) => group.id === "post-reload");
    assert.ok(
      postReload && postReload.loading === "eager",
      "workshop_defer_after_reload stays eager",
    );
    for (const group of toolGroupsFor("assistant")) {
      assert.notEqual(
        group.id,
        "browser",
        "assistant persona has no browser tool groups",
      );
      assert.notEqual(
        group.id,
        "browser-raw-mcp",
        "assistant persona has no browser tool groups",
      );
    }
  });

  test("container image pulls are a deferred, GitHub-gated coding-only group", () => {
    for (const persona of ["workshop", "developer"] as AgentType[]) {
      const group = toolGroupsFor(persona).find(
        (candidate) => candidate.id === "container-images",
      );
      assert.ok(group, `${persona} should expose the container-images group`);
      assert.equal(group!.loading, "deferred");
      // Credentials come from the GitHub integration, so the group shares that gate.
      assert.equal(group!.gate, "github");
      assert.deepEqual(
        group!.tools.map((tool) => tool.name),
        ["container_image_pull"],
      );
    }
    for (const persona of ["assistant", "personal-assistant"] as AgentType[]) {
      const names = new Set(agentToolsFor(persona).map((tool) => tool.name));
      assert.ok(
        !names.has("container_image_pull"),
        `${persona} must not expose container_image_pull`,
      );
    }
  });

  test("workflow tools are scoped and deliberately tiered by persona", () => {
    for (const persona of ["workshop", "developer"] as AgentType[]) {
      const group = toolGroupsFor(persona).find(
        (candidate) => candidate.id === "workflow",
      );
      assert.ok(group, `${persona} should expose the workflow group`);
      assert.equal(group!.loading, "deferred");
      assert.equal(group!.family, "shared");
      assert.equal(group!.gate, undefined);
      assert.deepEqual(
        group!.tools.map((tool) => tool.name),
        ["session_submit_result"],
      );
    }
    const coordinator = toolGroupsFor("workflow-coordinator").find(
      (candidate) => candidate.id === "workflow",
    );
    assert.ok(coordinator);
    assert.equal(coordinator!.loading, "eager");
    assert.deepEqual(
      coordinator!.tools.map((tool) => tool.name),
      ["workflow_status", "session_submit_result"],
    );
    const coordinatorActions = toolGroupsFor("workflow-coordinator").find(
      (candidate) => candidate.id === "workflow-actions",
    );
    assert.equal(coordinatorActions?.loading, "deferred");
    assert.deepEqual(
      coordinatorActions?.tools.map((tool) => tool.name),
      ["workflow_gate_action"],
    );
    const coordinatorTasks = toolGroupsFor("workflow-coordinator").find(
      (candidate) => candidate.id === "workflow-follow-up-tasks",
    );
    assert.equal(coordinatorTasks?.loading, "deferred");
    assert.deepEqual(
      coordinatorTasks?.tools.map((tool) => tool.name),
      ["task_manage"],
    );
    for (const persona of [
      "assistant",
      "personal-assistant",
      "workshop",
      "developer",
    ] as AgentType[]) {
      const names = new Set(agentToolsFor(persona).map((tool) => tool.name));
      assert.ok(
        !names.has("workflow_status"),
        `${persona} must not expose coordinator run status`,
      );
      assert.ok(
        !names.has("workflow_gate_action"),
        `${persona} must not expose coordinator gate actions`,
      );
      if (persona === "assistant" || persona === "personal-assistant")
        assert.ok(
          !names.has("session_submit_result"),
          `${persona} must not expose workflow result submission`,
        );
    }
  });

  test("first-class kb_* tools are exposed", () => {
    const names = assistantIntegrationTools().map((tool) => tool.name);
    for (const tool of [
      "kb_search",
      "kb_read",
      "kb_list",
      "kb_write",
      "kb_edit",
      "kb_move",
      "kb_history",
      "kb_show",
    ]) {
      assert.ok(
        names.includes(tool),
        `expected ${tool} in the assistant tool list`,
      );
    }
  });

  test("skill authoring is one deferred group for the four agreed personas", () => {
    const expected = [
      "skill_list",
      "skill_get",
      "skill_read_file",
      "skill_create",
      "skill_edit",
      "skill_manage_files",
      "skill_rename",
      "skill_delete",
      "skill_history",
      "skill_diff",
    ];
    for (const persona of PERSONAS) {
      const group = toolGroupsFor(persona).find(({ id }) => id === "skills");
      assert.ok(group, `${persona} should expose the skills group`);
      assert.equal(group.loading, "deferred");
      assert.equal(group.family, "shared");
      assert.equal(group.gate, undefined);
      assert.deepEqual(
        group.tools.map((tool) => tool.name),
        expected,
      );
      // Plan mode keeps the reads and drops every committing mutation.
      const tools = agentToolsFor(persona);
      const plan = modeGatedActiveToolNames(
        "plan",
        tools,
        new Set(tools.map((tool) => tool.name)),
      );
      for (const name of [
        "skill_list",
        "skill_get",
        "skill_read_file",
        "skill_history",
        "skill_diff",
      ])
        assert.ok(plan.has(name), `${persona}: Plan should keep ${name}`);
      for (const name of [
        "skill_create",
        "skill_edit",
        "skill_manage_files",
        "skill_rename",
        "skill_delete",
      ])
        assert.ok(!plan.has(name), `${persona}: Plan must drop ${name}`);
    }
    const coordinator = new Set(
      agentToolsFor("workflow-coordinator").map((tool) => tool.name),
    );
    for (const name of expected)
      assert.ok(
        !coordinator.has(name),
        `workflow-coordinator must not expose ${name}`,
      );
  });

  test("up-front grant requests are one deferred local tool for every persona", () => {
    for (const persona of PERSONAS) {
      const groups = toolGroupsFor(persona).filter(({ tools }) =>
        tools.some((tool) => tool.name === "approval_grants_request"),
      );
      assert.deepEqual(
        groups.map(({ id, loading, family }) => ({ id, loading, family })),
        [{ id: "approval-grants", loading: "deferred", family: "shared" }],
      );
      assert.equal(groups[0]!.tools[0]!.sideEffects, "local");
    }
  });

  test("self-lowering the compaction window is one deferred local tool in session controls for every persona", () => {
    for (const persona of PERSONAS) {
      const groups = toolGroupsFor(persona).filter(({ tools }) =>
        tools.some((tool) => tool.name === "session_compaction_window"),
      );
      assert.deepEqual(
        groups.map(({ id, loading, family }) => ({ id, loading, family })),
        [{ id: "session-controls", loading: "deferred", family: "shared" }],
      );
      const tool = groups[0]!.tools.find(
        ({ name }) => name === "session_compaction_window",
      );
      assert.equal(tool?.sideEffects, "local");
    }
  });

  test("settings tools are a deferred group for the Personal Assistant only", () => {
    const group = toolGroupsFor("personal-assistant").find(
      ({ id }) => id === "settings",
    );
    assert.ok(group, "personal-assistant exposes the settings group");
    assert.equal(group.loading, "deferred");
    assert.equal(group.gate, undefined);
    assert.deepEqual(
      group.tools.map((tool) => tool.name),
      [
        "settings_read",
        "settings_update",
        "settings_request_input",
        "accounts_read",
        "models_read",
        "accounts_update",
        "accounts_sign_in",
        "git_setup_read",
        "github_pat_setup_link",
        "integration_setup_read",
      ],
    );
    for (const persona of [
      "assistant",
      "workshop",
      "developer",
      "workflow-coordinator",
    ] as const)
      assert.ok(
        !agentToolsFor(persona).some(
          (tool) =>
            tool.name.startsWith("settings_") ||
            tool.name === "git_setup_read" ||
            tool.name === "github_pat_setup_link" ||
            tool.name === "integration_setup_read",
        ),
        `${persona} must not expose settings tools`,
      );
    // Plan mode keeps the read and drops the write.
    const tools = agentToolsFor("personal-assistant");
    const plan = modeGatedActiveToolNames(
      "plan",
      tools,
      new Set(tools.map((tool) => tool.name)),
    );
    assert.ok(plan.has("settings_read"));
    assert.ok(!plan.has("settings_update"));
    assert.ok(!plan.has("settings_request_input"));
    assert.ok(plan.has("accounts_read"));
    assert.ok(!plan.has("accounts_update"));
    assert.ok(!plan.has("accounts_sign_in"));
  });

  test("developer excludes the app-dev-box-only workshop tools", () => {
    const developer = new Set(
      agentToolsFor("developer").map((tool) => tool.name),
    );
    const workshop = new Set(
      agentToolsFor("workshop").map((tool) => tool.name),
    );
    for (const excluded of [
      "workshop_defer_after_reload",
      "workshop_draft_handoff",
    ]) {
      assert.ok(workshop.has(excluded), `workshop should expose ${excluded}`);
      assert.ok(
        !developer.has(excluded),
        `developer must not expose ${excluded}`,
      );
    }
  });

  test("assistant personas share the assistant toolset; coding personas extend it", () => {
    const assistant = agentToolsFor("assistant")
      .map((tool) => tool.name)
      .sort();
    const permanent = agentToolsFor("personal-assistant")
      .map((tool) => tool.name)
      .sort();
    // The Personal Assistant also gets settings, guided-setup, coding-start and
    // Initiative tools.
    assert.deepEqual(
      permanent,
      [
        ...assistant,
        "settings_read",
        "settings_update",
        "settings_request_input",
        "accounts_read",
        "models_read",
        "accounts_update",
        "accounts_sign_in",
        "git_setup_read",
        "github_pat_setup_link",
        "integration_setup_read",
        "onboarding_finish",
        "worktree_create",
        "worktree_status",
        "initiative_read",
        "initiative_manage",
      ].sort(),
    );
    const workshop = new Set(
      agentToolsFor("workshop").map((tool) => tool.name),
    );
    // Workshop is not a Watch or Schedule operator.
    const notWorkshop = new Set([
      "schedule_read",
      "schedule_manage",
      "watch_read",
      "watch_manage",
    ]);
    for (const name of assistant)
      assert.equal(
        workshop.has(name),
        !notWorkshop.has(name),
        `workshop ${notWorkshop.has(name) ? "must not expose" : "is missing"} assistant tool ${name}`,
      );
  });

  test("Watches are deferred, shared and limited to the Schedule personas", () => {
    const names = ["watch_read", "watch_manage"];
    for (const persona of PERSONAS) {
      const groups = toolGroupsFor(persona).filter(({ tools }) =>
        tools.some((tool) => names.includes(tool.name)),
      );
      if (
        persona !== "assistant" &&
        persona !== "developer" &&
        persona !== "personal-assistant"
      ) {
        assert.deepEqual(groups, [], persona);
        continue;
      }
      assert.equal(groups.length, 1, persona);
      const group = groups[0]!;
      assert.equal(group.id, "watches");
      assert.equal(group.loading, "deferred");
      assert.equal(group.family, "shared");
      assert.equal(group.gate, undefined);
      assert.deepEqual(
        group.tools.map(({ name, sideEffects }) => [name, sideEffects]),
        [
          ["watch_read", "none"],
          ["watch_manage", "local"],
        ],
      );
      const tools = agentToolsFor(persona);
      const plan = modeGatedActiveToolNames(
        "plan",
        tools,
        new Set(tools.map((tool) => tool.name)),
      );
      assert.ok(plan.has("watch_read"));
      assert.ok(!plan.has("watch_manage"));
      for (const name of names)
        assert.ok(!eagerToolNamesFor(persona).has(name));
    }
  });

  test("Schedules are one deferred group for the developer, assistant and personal-assistant personas", () => {
    const expected = ["schedule_read", "schedule_manage"];
    for (const persona of [
      "developer",
      "assistant",
      "personal-assistant",
    ] as const) {
      const groups = toolGroupsFor(persona).filter(({ tools }) =>
        tools.some((tool) => expected.includes(tool.name)),
      );
      assert.deepEqual(
        groups.map(({ id, loading, family, gate, eagerWhen }) => ({
          id,
          loading,
          family,
          gate,
          eagerWhen,
        })),
        [
          {
            id: "schedules",
            loading: "deferred",
            family: "shared",
            gate: undefined,
            eagerWhen: undefined,
          },
        ],
        persona,
      );
      assert.deepEqual(
        groups[0]!.tools.map(({ name, sideEffects }) => [name, sideEffects]),
        [
          ["schedule_read", "none"],
          ["schedule_manage", "local"],
        ],
      );
      for (const name of expected)
        assert.ok(!eagerToolNamesFor(persona).has(name), `${name} is deferred`);
      // Plan mode keeps the read and drops the write.
      const tools = agentToolsFor(persona);
      const plan = modeGatedActiveToolNames(
        "plan",
        tools,
        new Set(tools.map((tool) => tool.name)),
      );
      assert.ok(plan.has("schedule_read"), `${persona}: Plan keeps the read`);
      assert.ok(!plan.has("schedule_manage"), `${persona}: Plan drops manage`);
    }
    for (const persona of ["workshop", "workflow-coordinator"] as const) {
      const names = new Set(agentToolsFor(persona).map((tool) => tool.name));
      for (const name of expected)
        assert.ok(!names.has(name), `${persona} must not expose ${name}`);
    }
  });
});

describe("client mode: the gateway's Jira tools (Task-1398)", () => {
  const listed = (name: string) => ({
    name,
    description: `${name} on the gateway.`,
    inputSchema: { type: "object", properties: {} },
    effect: "read",
    actionKey: "jira:read",
  });
  let uninstall: () => void = () => {};
  afterEach(() => uninstall());

  const clientMode = (names: string[]) => {
    uninstall = installRemoteToolPort({
      callFile: () => Promise.reject(new Error("unused")),
      uploads: {
        open: () => Promise.reject(new Error("unused")),
        put: () => Promise.reject(new Error("unused")),
        release: () => {},
      },
      call: () => Promise.reject(new Error("unused")),
      prepare: () => Promise.reject(new Error("unused")),
      apply: () => Promise.reject(new Error("unused")),
    });
    applyListing(acceptRemoteTools(names.map(listed)));
  };
  const active = (agentType: AgentType) => {
    const tools = agentToolsFor(agentType);
    return integrationGatedActiveToolNames(
      agentType,
      tools,
      new Set(tools.map((tool) => tool.name)),
    );
  };

  test("the gateway group replaces the local Jira group; a name another tool has stays out", () => {
    const local = new Map(
      PERSONAS.map((p) => [p, agentToolsFor(p).map((t) => t.name)]),
    );
    clientMode(["jira_get_issue", "kb_read"]);
    for (const persona of PERSONAS) {
      const groups = toolGroupsFor(persona);
      assert.equal(
        groups.find((g) => g.id === "jira"),
        undefined,
        persona,
      );
      const group = groups.find((g) => g.id === "gateway-jira");
      assert.ok(group, persona);
      assert.equal(group.loading, "deferred");
      assert.equal(group.family, "integration");
      assert.equal(group.gate, "gatewayJira");
      assert.deepEqual(
        group.tools.map((t) => [t.name, t.sideEffects]),
        [["jira_get_issue", "none"]],
      );
      const names = agentToolsFor(persona).map((t) => t.name);
      assert.equal(names.filter((n) => n === "jira_get_issue").length, 1);
      assert.equal(names.filter((n) => n === "kb_read").length, 1);
      assert.ok(!names.includes("jira_search_issues"), persona);
      // Plan keeps the read tool.
      assert.ok(
        modeGatedActiveToolNames(
          "plan",
          agentToolsFor(persona),
          new Set(names),
        ).has("jira_get_issue"),
      );
    }
    uninstall();
    // Outside client mode the catalog is as before.
    for (const persona of PERSONAS)
      assert.deepEqual(
        agentToolsFor(persona).map((t) => t.name),
        local.get(persona),
      );
  });

  test("connection and the Jira toggle gate the group; a vanished name stays in it", async () => {
    clientMode(["jira_get_issue"]);
    await updateJiraSettings({ enabled: false });
    assert.ok(!active("assistant").has("jira_get_issue"));
    await updateJiraSettings({ enabled: true });
    assert.ok(active("assistant").has("jira_get_issue"));
    await updateJiraSettings({ enabled: false });
    assert.ok(!active("assistant").has("jira_get_issue"));

    await updateJiraSettings({ enabled: true });
    applyListing(acceptRemoteTools([listed("jira_other")]));
    const group = toolGroupsFor("assistant").find(
      (g) => g.id === "gateway-jira",
    )!;
    assert.deepEqual(
      group.tools.map((t) => t.name),
      ["jira_get_issue", "jira_other"],
    );
    markDisconnected();
    assert.ok(!active("assistant").has("jira_get_issue"));
    assert.ok(!active("assistant").has("jira_other"));
  });

  // A14 (Task-1704 PR-A): the download, deferred after jira_lookup, local.
  test("locally the download sits in the deferred Jira group right after jira_lookup, local and out of Plan", () => {
    for (const persona of PERSONAS) {
      const group = toolGroupsFor(persona).find((g) => g.id === "jira");
      if (!group) continue;
      assert.equal(group.loading, "deferred");
      const names = group.tools.map((t) => t.name);
      assert.equal(
        names.indexOf("jira_download_attachment"),
        names.indexOf("jira_lookup") + 1,
        persona,
      );
      const download = group.tools.find(
        (t) => t.name === "jira_download_attachment",
      )!;
      assert.equal(download.sideEffects, "local");
      assert.equal(download.label, "Jira: Download Attachment");
      const all = agentToolsFor(persona).map((t) => t.name);
      assert.ok(
        !modeGatedActiveToolNames(
          "plan",
          agentToolsFor(persona),
          new Set(all),
        ).has("jira_download_attachment"),
        persona,
      );
    }
    assert.ok(
      toolGroupsFor("assistant").some((g) => g.id === "jira"),
      "the assistant has the Jira group",
    );
  });

  test("a download listed with its file limits joins the gateway group as the local tool, local and out of Plan; without them it is refused", () => {
    const file = {
      limitParam: "maxBytes",
      defaultBytes: 52_428_800,
      maxBytes: 104_857_600,
    };
    uninstall = installRemoteToolPort({
      callFile: () => Promise.reject(new Error("unused")),
      uploads: {
        open: () => Promise.reject(new Error("unused")),
        put: () => Promise.reject(new Error("unused")),
        release: () => {},
      },
      call: () => Promise.reject(new Error("unused")),
      prepare: () => Promise.reject(new Error("unused")),
      apply: () => Promise.reject(new Error("unused")),
    });
    applyListing(
      acceptRemoteTools([
        listed("jira_lookup"),
        { ...listed("jira_download_attachment"), file },
      ]),
    );
    for (const persona of PERSONAS) {
      const group = toolGroupsFor(persona).find((g) => g.id === "gateway-jira");
      assert.ok(group, persona);
      assert.deepEqual(
        group.tools.map((t) => [t.name, t.sideEffects]),
        [
          ["jira_lookup", "none"],
          ["jira_download_attachment", "local"],
        ],
        persona,
      );
      const download = group.tools.find(
        (t) => t.name === "jira_download_attachment",
      )!;
      assert.equal(download.label, "Jira: Download Attachment");
      assert.notEqual(
        download.description,
        "jira_download_attachment on the gateway.",
      );
      const names = agentToolsFor(persona).map((t) => t.name);
      assert.ok(
        !modeGatedActiveToolNames(
          "plan",
          agentToolsFor(persona),
          new Set(names),
        ).has("jira_download_attachment"),
        persona,
      );
    }
    // Without its file limits the name is never read as a read tool.
    assert.deepEqual(
      acceptRemoteTools([listed("jira_download_attachment")]),
      [],
    );
  });
});

describe("client mode: the gateway's Slack tools (Task-1455)", () => {
  const SLACK_READS = [
    "slack_search",
    "slack_conversation_read",
    "slack_thread_read",
    "slack_unread",
  ];
  const listed = (name: string) => ({
    name,
    description: `${name} on the gateway.`,
    inputSchema: { type: "object", properties: {} },
    effect: "read",
    actionKey: name.startsWith("slack_") ? "slack:read" : "jira:read",
  });
  // Task-1614: the edge lists the file read file-shaped, as its host does.
  const SLACK_FILE_LISTED = {
    ...listed("slack_file_read"),
    file: {
      limitParam: "maxDownloadBytes",
      defaultBytes: 10_485_760,
      maxBytes: 20_971_520,
    },
  };
  let uninstall: () => void = () => {};
  afterEach(() => {
    uninstall();
    updateSlackSettings({ enabled: false });
  });

  const clientMode = (names: string[], extra: object[] = []) => {
    uninstall = installRemoteToolPort({
      callFile: () => Promise.reject(new Error("unused")),
      uploads: {
        open: () => Promise.reject(new Error("unused")),
        put: () => Promise.reject(new Error("unused")),
        release: () => {},
      },
      call: () => Promise.reject(new Error("unused")),
      prepare: () => Promise.reject(new Error("unused")),
      apply: () => Promise.reject(new Error("unused")),
    });
    applyListing(acceptRemoteTools([...names.map(listed), ...extra]));
  };
  const active = (agentType: AgentType) => {
    const tools = agentToolsFor(agentType);
    return integrationGatedActiveToolNames(
      agentType,
      tools,
      new Set(tools.map((tool) => tool.name)),
    );
  };

  test("the gateway group replaces the local Slack group, with slack_file_read as its file tool", () => {
    const local = new Map(
      PERSONAS.map((p) => [p, agentToolsFor(p).map((t) => t.name)]),
    );
    const SLACK_TOOLS = [...SLACK_READS, "slack_file_read"];
    clientMode(SLACK_READS, [SLACK_FILE_LISTED]);
    for (const persona of PERSONAS) {
      const groups = toolGroupsFor(persona);
      assert.equal(
        groups.find((g) => g.id === "slack"),
        undefined,
        persona,
      );
      const group = groups.find((g) => g.id === "gateway-slack");
      assert.ok(group, persona);
      assert.equal(group.loading, "deferred");
      assert.equal(group.family, "integration");
      assert.equal(group.gate, "gatewaySlack");
      assert.equal(
        group.description,
        "Slack messages and files read through the user's credential gateway with the user's own Slack account.",
      );
      assert.equal(
        group.searchHint,
        "slack message channel conversation thread unread dm file gateway",
      );
      assert.deepEqual(
        group.tools.map((t) => [t.name, t.sideEffects]),
        SLACK_TOOLS.map((name) => [name, "none"]),
      );
      const fileTool = group.tools.find((t) => t.name === "slack_file_read");
      assert.equal(fileTool?.label, "Slack: Read file");
      const names = agentToolsFor(persona).map((t) => t.name);
      for (const name of SLACK_TOOLS)
        assert.equal(names.filter((n) => n === name).length, 1, name);
      // Plan keeps the read tools, the file read included.
      const plan = modeGatedActiveToolNames(
        "plan",
        agentToolsFor(persona),
        new Set(names),
      );
      assert.ok(plan.has("slack_search"));
      assert.ok(plan.has("slack_file_read"));
    }
    // Listed as an ordinary read, without `file`, it is dropped.
    uninstall();
    clientMode([...SLACK_READS, "slack_file_read"]);
    assert.deepEqual(
      toolGroupsFor("assistant")
        .find((g) => g.id === "gateway-slack")!
        .tools.map((t) => t.name),
      SLACK_READS,
    );
    uninstall();
    // Outside client mode the catalog is as before.
    for (const persona of PERSONAS)
      assert.deepEqual(
        agentToolsFor(persona).map((t) => t.name),
        local.get(persona),
      );
  });

  test("connection and the Slack toggle gate the group; the Jira toggle does not", async () => {
    clientMode([...SLACK_READS, "jira_get_issue"]);
    await updateJiraSettings({ enabled: true });
    updateSlackSettings({ enabled: false });
    assert.ok(!active("assistant").has("slack_search"));
    assert.ok(active("assistant").has("jira_get_issue"));

    updateSlackSettings({ enabled: true });
    await updateJiraSettings({ enabled: false });
    for (const name of SLACK_READS) assert.ok(active("assistant").has(name));
    assert.ok(!active("assistant").has("jira_get_issue"));

    updateSlackSettings({ enabled: false });
    assert.ok(!active("assistant").has("slack_search"));

    updateSlackSettings({ enabled: true });
    assert.ok(active("assistant").has("slack_search"));
    markDisconnected();
    assert.ok(!active("assistant").has("slack_search"));
  });
});

describe("client mode: the gateway's Confluence reads (Task-1439)", () => {
  const CONFLUENCE_READS = [
    "confluence_search",
    "confluence_get_page",
    "confluence_lookup",
  ];
  const listed = (name: string, overrides: Record<string, unknown> = {}) => ({
    name,
    description: `${name} on the gateway.`,
    inputSchema: { type: "object", properties: {} },
    effect: "read",
    actionKey: name.startsWith("confluence_") ? "confluence:read" : "jira:read",
    ...overrides,
  });
  /** The reads plus what Confluence never admits, each validly declared. */
  const LISTING = [
    ...CONFLUENCE_READS.map((name) => listed(name)),
    listed("confluence_download_attachment"),
    listed("confluence_mutate_page", {
      effect: "write",
      actionKey: "confluence:write",
    }),
    listed("confluence_other"),
  ];
  const calls: string[] = [];
  let uninstall: () => void = () => {};
  afterEach(() => {
    uninstall();
    calls.length = 0;
    updateConfluenceSettings({ enabled: false });
  });

  const clientMode = (listing: unknown[]) => {
    uninstall = installRemoteToolPort({
      callFile: () => Promise.reject(new Error("unused")),
      uploads: {
        open: () => Promise.reject(new Error("unused")),
        put: () => Promise.reject(new Error("unused")),
        release: () => {},
      },
      call: (name) => {
        calls.push(name);
        return Promise.resolve({ ok: true, text: "from the gateway" });
      },
      prepare: (name) => {
        calls.push(`prepare ${name}`);
        return Promise.reject(new Error("unused"));
      },
      apply: (name) => {
        calls.push(`apply ${name}`);
        return Promise.reject(new Error("unused"));
      },
    });
    applyListing(acceptRemoteTools(listing));
  };
  const active = (agentType: AgentType) => {
    const tools = agentToolsFor(agentType);
    return integrationGatedActiveToolNames(
      agentType,
      tools,
      new Set(tools.map((tool) => tool.name)),
    );
  };

  test("the gateway group replaces the local Confluence group and holds exactly the three reads", async () => {
    const local = new Map(
      PERSONAS.map((p) => [p, agentToolsFor(p).map((t) => t.name)]),
    );
    clientMode(LISTING);
    for (const persona of PERSONAS) {
      const groups = toolGroupsFor(persona);
      assert.equal(
        groups.find((g) => g.id === "confluence"),
        undefined,
        persona,
      );
      const group = groups.find((g) => g.id === "gateway-confluence");
      assert.ok(group, persona);
      assert.equal(group.loading, "deferred");
      assert.equal(group.family, "integration");
      assert.equal(group.gate, "gatewayConfluence");
      assert.deepEqual(
        group.tools.map((t) => [t.name, t.sideEffects, t.description]),
        CONFLUENCE_READS.map((name) => [
          name,
          "none",
          `${name} on the gateway.`,
        ]),
      );
      const names = agentToolsFor(persona).map((t) => t.name);
      for (const name of CONFLUENCE_READS)
        assert.equal(names.filter((n) => n === name).length, 1, name);
      for (const name of [
        "confluence_download_attachment",
        "confluence_mutate_page",
        "confluence_other",
      ])
        assert.ok(!names.includes(name), `${persona} ${name}`);
      // Plan keeps the reads.
      const plan = modeGatedActiveToolNames(
        "plan",
        agentToolsFor(persona),
        new Set(names),
      );
      for (const name of CONFLUENCE_READS) assert.ok(plan.has(name), name);
    }
    // The group's tools are the gateway's: a call goes to the port.
    updateConfluenceSettings({ enabled: true });
    const search = toolGroupsFor("assistant")
      .find((g) => g.id === "gateway-confluence")!
      .tools.find((t) => t.name === "confluence_search")!;
    assert.deepEqual(
      await search.execute({ query: "x" }, {} as ToolCallContext),
      { content: [{ type: "text", text: "from the gateway" }] },
    );
    assert.deepEqual(calls, ["confluence_search"]);

    uninstall();
    // Outside client mode the catalog is as before.
    for (const persona of PERSONAS)
      assert.deepEqual(
        agentToolsFor(persona).map((t) => t.name),
        local.get(persona),
      );
  });

  test("a download listed with its file limits joins the group as the local tool, classified by the catalog and kept out of Plan (Task-1441 P7a, AC8)", () => {
    clientMode([
      ...LISTING.filter(
        (entry) => entry.name !== "confluence_download_attachment",
      ),
      listed("confluence_download_attachment", {
        file: {
          limitParam: "maxBytes",
          defaultBytes: 50 * 1024 * 1024,
          maxBytes: 100 * 1024 * 1024,
        },
      }),
    ]);
    for (const persona of PERSONAS) {
      const group = toolGroupsFor(persona).find(
        (g) => g.id === "gateway-confluence",
      );
      assert.ok(group, persona);
      assert.deepEqual(
        group.tools.map((t) => [t.name, t.sideEffects]),
        [
          ...CONFLUENCE_READS.map((name) => [name, "none"]),
          ["confluence_download_attachment", "local"],
        ],
        persona,
      );
      const download = group.tools.find(
        (t) => t.name === "confluence_download_attachment",
      )!;
      assert.equal(download.label, "Confluence: Download Attachment");
      assert.notEqual(
        download.description,
        "confluence_download_attachment on the gateway.",
      );
      const names = agentToolsFor(persona).map((t) => t.name);
      const plan = modeGatedActiveToolNames(
        "plan",
        agentToolsFor(persona),
        new Set(names),
      );
      assert.ok(!plan.has("confluence_download_attachment"), persona);
    }
  });

  test("connection and the Confluence toggle gate the group; the Jira toggle does not", async () => {
    clientMode([...LISTING, listed("jira_get_issue")]);
    await updateJiraSettings({ enabled: true });
    updateConfluenceSettings({ enabled: false });
    assert.ok(!active("assistant").has("confluence_search"));
    assert.ok(active("assistant").has("jira_get_issue"));

    updateConfluenceSettings({ enabled: true });
    await updateJiraSettings({ enabled: false });
    for (const name of CONFLUENCE_READS)
      assert.ok(active("assistant").has(name), name);
    assert.ok(!active("assistant").has("jira_get_issue"));

    markDisconnected();
    assert.ok(!active("assistant").has("confluence_search"));
  });
});

describe("client mode: the gateway's GitHub reads (Task-1449)", () => {
  const GITHUB_READS = [
    "github_list_repositories",
    "github_search_repositories",
    "github_search_code",
    "github_get_content",
    "github_search_issues",
    "github_get_issue",
    "github_get_pull_request",
    "github_org_activity",
    "github_list_actions_runs",
    "github_get_actions_run",
    "github_get_actions_job_log",
    // On the gateway's personal access token (Task-1551 B1, Task-1615).
    "github_list_notifications",
  ];
  const LOCAL_READ_GROUPS = [
    "github-repositories",
    "github-code",
    "github-collaboration",
    "github-activity",
  ];
  const listed = (name: string) => ({
    name,
    description: `${name} on the gateway.`,
    inputSchema: { type: "object", properties: {} },
    effect: "read",
    actionKey: name.startsWith("github_") ? "github:read" : "jira:read",
  });
  /** The 12 plus what stays off the gateway, each validly declared. */
  const LISTING = [
    ...GITHUB_READS,
    "github_get_ref_checks",
    "github_watch_pull_request_checks",
  ].map(listed);
  let uninstall: () => void = () => {};
  afterEach(() => {
    uninstall();
    updateGithubSettings({ enabled: false });
  });

  const clientMode = (listing: unknown[]) => {
    uninstall = installRemoteToolPort({
      callFile: () => Promise.reject(new Error("unused")),
      uploads: {
        open: () => Promise.reject(new Error("unused")),
        put: () => Promise.reject(new Error("unused")),
        release: () => {},
      },
      call: () => Promise.resolve({ ok: true, text: "from the gateway" }),
      prepare: () => Promise.reject(new Error("unused")),
      apply: () => Promise.reject(new Error("unused")),
    });
    applyListing(acceptRemoteTools(listing));
  };
  const active = (agentType: AgentType) => {
    const tools = agentToolsFor(agentType);
    return integrationGatedActiveToolNames(
      agentType,
      tools,
      new Set(tools.map((tool) => tool.name)),
    );
  };

  test("gateway-github replaces the four local read groups; github-ci keeps the watch and ref checks", () => {
    const local = new Map(
      PERSONAS.map((p) => [
        p,
        toolGroupsFor(p).map((g) => [g.id, g.tools.map((t) => t.name)]),
      ]),
    );
    clientMode(LISTING);
    for (const persona of PERSONAS) {
      const groups = toolGroupsFor(persona);
      for (const id of LOCAL_READ_GROUPS)
        assert.equal(
          groups.find((g) => g.id === id),
          undefined,
          `${persona} ${id}`,
        );
      const group = groups.find((g) => g.id === "gateway-github");
      assert.ok(group, persona);
      assert.equal(group.loading, "deferred");
      assert.equal(group.family, "integration");
      assert.equal(group.gate, "gatewayGithub");
      assert.deepEqual(
        group.tools.map((t) => [t.name, t.sideEffects, t.description]),
        GITHUB_READS.map((name) => [name, "none", `${name} on the gateway.`]),
      );
      const ci = groups.find((g) => g.id === "github-ci");
      assert.ok(ci, persona);
      assert.equal(ci.gate, "github");
      assert.deepEqual(
        ci.tools.map((t) => t.name),
        ["github_watch_pull_request_checks", "github_get_ref_checks"],
      );
      // The watch and ref checks are the local tools, not the listed twins.
      assert.ok(!ci.tools[1]!.description.includes("on the gateway"));
      const names = agentToolsFor(persona).map((t) => t.name);
      for (const name of [
        ...GITHUB_READS,
        "github_get_ref_checks",
        "github_watch_pull_request_checks",
      ])
        assert.equal(names.filter((n) => n === name).length, 1, name);
      // Plan keeps the reads.
      const plan = modeGatedActiveToolNames(
        "plan",
        agentToolsFor(persona),
        new Set(names),
      );
      for (const name of GITHUB_READS) assert.ok(plan.has(name), name);
    }
    uninstall();
    // Outside client mode the groups and their tools are as before.
    for (const persona of PERSONAS)
      assert.deepEqual(
        toolGroupsFor(persona).map((g) => [g.id, g.tools.map((t) => t.name)]),
        local.get(persona),
      );
  });

  test("github_download_file: the gateway's in gateway-github in client mode, the local twin in github-code only in server mode (Task-1566 V6b)", () => {
    // Server mode: the local twin in github-code, a local side effect.
    for (const persona of PERSONAS) {
      const code = toolGroupsFor(persona).find((g) => g.id === "github-code");
      assert.ok(code, persona);
      const twin = code.tools.find((t) => t.name === "github_download_file");
      assert.ok(twin, persona);
      assert.equal(twin.sideEffects, "local");
      assert.equal(twin.description, GITHUB_DOWNLOAD_DESCRIPTION);
    }
    clientMode([
      ...LISTING,
      {
        name: "github_download_file",
        description: "ignored",
        inputSchema: { type: "object" },
        effect: "read",
        actionKey: "github:read",
        file: {
          limitParam: "maxBytes",
          defaultBytes: 25 * 1024 * 1024,
          maxBytes: 100 * 1024 * 1024,
        },
      },
    ]);
    for (const persona of PERSONAS) {
      const groups = toolGroupsFor(persona);
      assert.equal(
        groups.find((g) => g.id === "github-code"),
        undefined,
        persona,
      );
      const group = groups.find((g) => g.id === "gateway-github")!;
      const remote = group.tools.find((t) => t.name === "github_download_file");
      assert.ok(remote, persona);
      assert.equal(remote.sideEffects, "local");
      // The local definition, not the listing's text.
      assert.equal(remote.description, GITHUB_DOWNLOAD_DESCRIPTION);
      const names = agentToolsFor(persona).map((t) => t.name);
      assert.equal(
        names.filter((n) => n === "github_download_file").length,
        1,
        persona,
      );
    }
  });

  test("connection and the GitHub toggle gate the group; a vanished name stays in it", () => {
    clientMode([...LISTING, listed("jira_get_issue")]);
    updateGithubSettings({ enabled: false });
    for (const name of [...GITHUB_READS, "github_get_ref_checks"])
      assert.ok(!active("assistant").has(name), name);

    updateGithubSettings({ enabled: true });
    for (const name of [
      ...GITHUB_READS,
      "github_get_ref_checks",
      "github_watch_pull_request_checks",
    ])
      assert.ok(active("assistant").has(name), name);
    // The Jira toggle is not GitHub's.
    assert.ok(!active("assistant").has("jira_get_issue"));

    // A listing without a name keeps it in the group: names stay known.
    applyListing(acceptRemoteTools(LISTING.slice(1)));
    const group = toolGroupsFor("assistant").find(
      (g) => g.id === "gateway-github",
    )!;
    assert.ok(group.tools.some((t) => t.name === GITHUB_READS[0]));

    markDisconnected();
    for (const name of GITHUB_READS)
      assert.ok(!active("assistant").has(name), name);
    // The watch and ref checks are local: GitHub's own gate keeps them.
    assert.ok(active("assistant").has("github_get_ref_checks"));
    assert.ok(active("assistant").has("github_watch_pull_request_checks"));
  });
});

describe("client mode: the gateway's Google reads (Task-1575)", () => {
  const GOOGLE_READS = [
    "google_calendar_list_events",
    "google_drive_search_files",
    "google_drive_get_file",
    "google_gmail_read",
    "google_meet_list_records",
  ];
  const LOCAL_GROUPS = [
    "google-calendar",
    "google-drive",
    "google-gmail",
    "google-meet",
  ];
  const listed = (name: string) => ({
    name,
    description: `${name} on the gateway.`,
    inputSchema: { type: "object", properties: {} },
    effect: "read",
    actionKey: name.startsWith("google_")
      ? `google:${name.slice("google_".length)}`
      : "jira:read",
  });
  /** The five, the download and the archive (Task-1576), in the edge's order. */
  const LISTING = [
    ...GOOGLE_READS.map(listed),
    {
      ...listed("google_drive_download"),
      file: {
        limitParam: "maxDownloadBytes",
        defaultBytes: 50 * 1024 * 1024,
        maxBytes: 100 * 1024 * 1024,
      },
    },
    {
      ...listed("google_gmail_archive"),
      effect: "write",
      actionKey: "google:write",
      twoPhase: true,
    },
  ];
  let uninstall: () => void = () => {};
  afterEach(() => {
    uninstall();
    updateGoogleSettings({ enabled: false });
  });

  const clientMode = (listing: unknown[]) => {
    uninstall = installRemoteToolPort({
      callFile: () => Promise.reject(new Error("unused")),
      uploads: {
        open: () => Promise.reject(new Error("unused")),
        put: () => Promise.reject(new Error("unused")),
        release: () => {},
      },
      call: () => Promise.reject(new Error("unused")),
      prepare: () => Promise.reject(new Error("unused")),
      apply: () => Promise.reject(new Error("unused")),
    });
    applyListing(acceptRemoteTools(listing));
  };
  const active = (agentType: AgentType) => {
    const tools = agentToolsFor(agentType);
    return integrationGatedActiveToolNames(
      agentType,
      tools,
      new Set(tools.map((tool) => tool.name)),
    );
  };

  test("gateway-google replaces the four local groups and holds exactly the five reads, the download and the archive (Task-1576 AC14)", () => {
    const local = new Map(
      PERSONAS.map((p) => [
        p,
        toolGroupsFor(p).map((g) => [
          g.id,
          g.loading,
          g.gate,
          g.tools.map((t) => t.name),
        ]),
      ]),
    );
    // Server mode: the four local groups, no gateway group.
    for (const persona of PERSONAS) {
      const groups = toolGroupsFor(persona);
      assert.deepEqual(
        groups
          .filter((g) => g.id.startsWith("google-"))
          .map((g) => [g.id, g.loading, g.gate]),
        LOCAL_GROUPS.map((id) => [id, "deferred", "google"]),
        persona,
      );
      assert.equal(
        groups.find((g) => g.id === "gateway-google"),
        undefined,
        persona,
      );
    }
    clientMode(LISTING);
    for (const persona of PERSONAS) {
      const groups = toolGroupsFor(persona);
      for (const id of LOCAL_GROUPS)
        assert.equal(
          groups.find((g) => g.id === id),
          undefined,
          `${persona} ${id}`,
        );
      const group = groups.find((g) => g.id === "gateway-google");
      assert.ok(group, persona);
      assert.equal(group.label, "Google Workspace (gateway)");
      assert.equal(group.loading, "deferred");
      assert.equal(group.family, "integration");
      assert.equal(group.gate, "gatewayGoogle");
      for (const word of ["Calendar", "Drive", "Gmail", "Meet", "gateway"])
        assert.ok(group.description.includes(word), word);
      for (const word of [
        "calendar",
        "drive",
        "gmail",
        "meet",
        "download",
        "gateway",
      ])
        assert.ok(group.searchHint?.includes(word), word);
      assert.ok(group.description.includes("file downloads"));
      // The download is the gateway definition, staging a local artifact;
      // the archive the local definition, external (Task-1576 AC14).
      assert.deepEqual(
        group.tools.map((t) => [t.name, t.sideEffects, t.description]),
        [
          ...GOOGLE_READS.map((name) => [
            name,
            "none",
            `${name} on the gateway.`,
          ]),
          [
            "google_drive_download",
            "local",
            GATEWAY_DRIVE_DOWNLOAD_DESCRIPTION,
          ],
          ["google_gmail_archive", "external", GMAIL_ARCHIVE_DESCRIPTION],
        ],
      );
      const names = agentToolsFor(persona).map((t) => t.name);
      for (const name of [
        ...GOOGLE_READS,
        "google_drive_download",
        "google_gmail_archive",
      ])
        assert.equal(names.filter((n) => n === name).length, 1, name);
      // Plan keeps the reads and leaves the download and the archive out.
      const plan = modeGatedActiveToolNames(
        "plan",
        agentToolsFor(persona),
        new Set(names),
      );
      for (const name of GOOGLE_READS) assert.ok(plan.has(name), name);
      assert.ok(!plan.has("google_drive_download"), persona);
      assert.ok(!plan.has("google_gmail_archive"), persona);
    }
    uninstall();
    // Outside client mode the groups and their tools are as before.
    for (const persona of PERSONAS)
      assert.deepEqual(
        toolGroupsFor(persona).map((g) => [
          g.id,
          g.loading,
          g.gate,
          g.tools.map((t) => t.name),
        ]),
        local.get(persona),
      );
  });

  test("connection and the Google toggle gate the group; the Jira toggle does not", async () => {
    clientMode([...LISTING, listed("jira_get_issue")]);
    await updateJiraSettings({ enabled: true });
    updateGoogleSettings({ enabled: false });
    for (const name of GOOGLE_READS)
      assert.ok(!active("assistant").has(name), name);
    assert.ok(active("assistant").has("jira_get_issue"));

    updateGoogleSettings({ enabled: true });
    await updateJiraSettings({ enabled: false });
    for (const name of GOOGLE_READS)
      assert.ok(active("assistant").has(name), name);
    assert.ok(!active("assistant").has("jira_get_issue"));

    markDisconnected();
    for (const name of GOOGLE_READS)
      assert.ok(!active("assistant").has(name), name);
  });

  test("server mode: the local groups keep Google's own gate", () => {
    updateGoogleSettings({ enabled: false });
    assert.ok(!active("assistant").has("google_gmail_archive"));
    updateGoogleSettings({ enabled: true });
    for (const name of [
      ...GOOGLE_READS,
      "google_gmail_archive",
      "google_drive_download",
      "google_drive_upload",
    ])
      assert.ok(active("assistant").has(name), name);
    // The Drive upload is local, external, and never in Plan (Task-1713).
    const tools = agentToolsFor("assistant");
    assert.equal(
      tools.find((tool) => tool.name === "google_drive_upload")?.sideEffects,
      "external",
    );
    assert.ok(
      !modeGatedActiveToolNames(
        "plan",
        tools,
        new Set(tools.map((tool) => tool.name)),
      ).has("google_drive_upload"),
    );
  });
});

describe("client mode: reserved gateway writes in the catalog and Plan (Task-1463 P6b v04)", () => {
  const SMALL = {
    description: "A gateway write.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  };
  const RESERVED = [
    { name: "jira_mutate_issue", product: "jira", other: "confluence" },
    { name: "confluence_mutate_page", product: "confluence", other: "jira" },
    // Task-1576 AC14.
    { name: "google_gmail_archive", product: "google", other: "jira" },
  ] as const;
  const entry = (
    name: string,
    product: string,
    overrides: Record<string, unknown> = {},
  ) => ({
    name,
    ...SMALL,
    effect: "write",
    actionKey: `${product}:write`,
    twoPhase: true,
    ...overrides,
  });
  const rejected = (name: string, product: string, other: string) =>
    [
      ["read effect, write key", entry(name, product, { effect: "read" })],
      [
        "read effect, read key",
        entry(name, product, {
          effect: "read",
          actionKey: `${product}:read`,
          twoPhase: undefined,
        }),
      ],
      ["no twoPhase", entry(name, product, { twoPhase: undefined })],
      ["twoPhase false", entry(name, product, { twoPhase: false })],
      [
        "the other product's key",
        entry(name, product, { actionKey: `${other}:write` }),
      ],
    ] as const;

  let uninstall: () => void = () => {};
  afterEach(async () => {
    uninstall();
    await updateJiraSettings({ enabled: false });
    updateConfluenceSettings({ enabled: false });
    updateGoogleSettings({ enabled: false });
  });

  /** Each case gets its own port and listing, connected with every product on. */
  const clientMode = async (listing: unknown[]) => {
    uninstall = installRemoteToolPort({
      callFile: () => Promise.reject(new Error("unused")),
      uploads: {
        open: () => Promise.reject(new Error("unused")),
        put: () => Promise.reject(new Error("unused")),
        release: () => {},
      },
      call: () => Promise.reject(new Error("unused")),
      prepare: () => Promise.reject(new Error("unused")),
      apply: () => Promise.reject(new Error("unused")),
    });
    await updateJiraSettings({ enabled: true });
    updateConfluenceSettings({ enabled: true });
    updateGoogleSettings({ enabled: true });
    applyListing(acceptRemoteTools(listing));
  };
  const planNames = (persona: AgentType) => {
    const tools = agentToolsFor(persona);
    return modeGatedActiveToolNames(
      "plan",
      tools,
      new Set(tools.map((tool) => tool.name)),
    );
  };

  for (const { name, product, other } of RESERVED) {
    for (const [what, listed] of rejected(name, product, other))
      test(`${name} with ${what}: no group holds it and Plan lists none`, async () => {
        await clientMode([listed]);
        for (const persona of PERSONAS) {
          for (const group of toolGroupsFor(persona))
            assert.ok(
              !group.tools.some((tool) => tool.name === name),
              `${persona} ${group.id}`,
            );
          assert.ok(!planNames(persona).has(name), persona);
        }
      });

    test(`${name} with its full write contract: exactly one tool, in the gateway group, external, absent from Plan`, async () => {
      await clientMode([entry(name, product)]);
      for (const persona of PERSONAS) {
        const matches = toolGroupsFor(persona).flatMap((group) =>
          group.tools
            .filter((tool) => tool.name === name)
            .map((tool) => [group.id, tool.sideEffects]),
        );
        assert.deepEqual(
          matches,
          [[`gateway-${product}`, "external"]],
          persona,
        );
        const tools = agentToolsFor(persona);
        assert.equal(tools.filter((tool) => tool.name === name).length, 1);
        assert.ok(
          integrationGatedActiveToolNames(
            persona,
            tools,
            new Set(tools.map((tool) => tool.name)),
          ).has(name),
          persona,
        );
        assert.ok(!planNames(persona).has(name), persona);
      }
    });
  }

  test("beside the writes, the products' reads keep their group, class and Plan presence", async () => {
    await clientMode([
      entry("jira_mutate_issue", "jira"),
      {
        name: "jira_get_issue",
        ...SMALL,
        effect: "read",
        actionKey: "jira:read",
      },
      {
        name: "confluence_search",
        ...SMALL,
        effect: "read",
        actionKey: "confluence:read",
      },
      entry("confluence_mutate_page", "confluence"),
    ]);
    for (const persona of PERSONAS) {
      const groups = toolGroupsFor(persona);
      assert.deepEqual(
        groups
          .find((group) => group.id === "gateway-jira")
          ?.tools.map((tool) => [tool.name, tool.sideEffects]),
        [
          ["jira_mutate_issue", "external"],
          ["jira_get_issue", "none"],
        ],
      );
      assert.deepEqual(
        groups
          .find((group) => group.id === "gateway-confluence")
          ?.tools.map((tool) => [tool.name, tool.sideEffects]),
        [
          ["confluence_search", "none"],
          ["confluence_mutate_page", "external"],
        ],
      );
      const plan = planNames(persona);
      assert.ok(plan.has("jira_get_issue") && plan.has("confluence_search"));
    }
  });
});
