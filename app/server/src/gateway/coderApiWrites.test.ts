import assert from "node:assert/strict";
import { afterAll, afterEach, beforeAll, beforeEach, test, vi } from "vitest";
import {
  CODER_CANARY,
  CODER_ORIGIN,
  CODER_OTHER,
  CODER_OWNER,
  CODER_TOKEN,
  coderReply,
  startCoderFake,
} from "../test/coderFake.ts";
import {
  ACTIVE,
  BUILD,
  BUILDS,
  CREATE,
  CREATED,
  EXTEND,
  NEW_BUILD,
  PATH,
  PRESET,
  PREVIOUS,
  SOURCE,
  TEMPLATE,
  WS,
  ZERO,
  created,
  diagnostic,
  evaluatePath,
  form,
  nested,
  parameter,
  queued,
  serveCoderWrites,
  topError,
  uuid,
  workspace,
} from "../test/coderWriteFixture.ts";
import { deferred } from "../test/fakeLoginHoldLink.ts";
import { createCoderApi } from "./coderApi.ts";
import type { CoderProposal } from "./coderProposal.ts";
import { encodeCoderTokenRecord } from "./coderToken.ts";

function writeFixture(fake: Awaited<ReturnType<typeof startCoderFake>>) {
  const state = serveCoderWrites(fake);
  const visible: unknown[] = [];
  const vaultReads: string[] = [];
  const api = createCoderApi({
    deploymentUrl: CODER_ORIGIN,
    endpoint: fake.endpoint,
    vault: {
      integrationGet: async (id, name) => {
        vaultReads.push(`${id} ${name}`);
        return {
          ok: true,
          credential: encodeCoderTokenRecord({
            deploymentUrl: CODER_ORIGIN,
            coderUserId: CODER_OWNER,
            username: "fixture-owner",
            token: CODER_TOKEN,
            addedAt: 12345,
          }),
        };
      },
    },
    users: {
      coderStatus: async () => ({
        configured: true,
        username: "fixture-owner",
      }),
    },
    log(line) {
      visible.push(line);
    },
  });
  const result = {
    state,
    visible,
    vaultReads,
    writes: () =>
      fake.seen.filter(
        (req) =>
          req.method !== "GET" &&
          !req.path.endsWith("/dynamic-parameters/evaluate"),
      ),
    async call(input: unknown, signal?: AbortSignal) {
      const answer = await api.call("person", input, signal);
      visible.push(answer);
      return answer;
    },
    async prepare(input: Record<string, unknown>) {
      const answer = await result.call({ op: "prepare", ...input });
      assert.ok(answer.ok && answer.op === "prepare", JSON.stringify(answer));
      return answer.proposal;
    },
  };
  return result;
}

let fake: Awaited<ReturnType<typeof startCoderFake>>;
let fixture: ReturnType<typeof writeFixture>;
beforeAll(async () => {
  fake = await startCoderFake();
});
beforeEach(() => {
  fixture = writeFixture(fake);
});
afterEach(() => {
  const text = JSON.stringify(fixture.visible);
  assert.ok(!text.includes(CODER_TOKEN), "credential in answer/log");
  assert.ok(
    !text.includes(CODER_CANARY),
    "upstream secret or error in answer/log",
  );
  fake.reset();
});
afterAll(() => fake.close());

const configure = (changes: Record<string, string> = { disk: "120" }) => ({
  operation: "configure",
  workspaceId: WS,
  changes,
});
const create = {
  operation: "create",
  name: "new-box",
  versionId: ACTIVE,
  choices: { disk: "120" },
};
const stop = { operation: "stop", workspaceId: WS };
const remove = { operation: "delete", workspaceId: WS };
const start = { op: "start", workspaceId: WS };
const extend = { op: "extend", workspaceId: WS, hours: 2 };
const apply = (proposal: unknown) => fixture.call({ op: "apply", proposal });
const no = (code: string) => ({ ok: false, code, effects: "none" });
const possible = (code: string) => ({ ok: false, code, effects: "possible" });
function bodies() {
  return fixture.writes().map(({ path, method, body }) => ({
    path,
    method,
    body: JSON.parse(body) as unknown,
  }));
}
function oneBuild(body: object) {
  assert.deepEqual(bodies(), [{ path: BUILDS, method: "POST", body }]);
}

for (const status of [404, 410]) {
  test(`${status} for an immutable target means gone, even if a replacement has the same name`, async () => {
    const proposal = await fixture.prepare(remove);
    fixture.state.row = workspace(uuid(150));
    fixture.state.workspaceStatus = status;
    assert.deepEqual(await fixture.call({ op: "get", workspaceId: WS }), {
      ok: false,
      code: "coder_gone",
    });
    assert.deepEqual(await fixture.call({ op: "config", workspaceId: WS }), {
      ok: false,
      code: "coder_gone",
    });
    assert.deepEqual(
      await fixture.call({ op: "prepare", ...remove }),
      no("coder_gone"),
    );
    assert.deepEqual(await apply(proposal), no("coder_gone"));
    assert.deepEqual(
      fake.seen.map((req) => req.path),
      Array(5).fill(PATH),
    );
    assert.deepEqual(bodies(), []);
  });
}

test("owner, exact ID, and nested build ownership fence all paths before parameter reads or writes", async () => {
  const proposal = await fixture.prepare(remove);
  for (const [row, code] of [
    [workspace(WS, CODER_OTHER), "coder_not_owner"],
    [workspace(uuid(151)), "coder_unexpected"],
    [
      {
        ...workspace(),
        latest_build: { ...workspace().latest_build, workspace_id: uuid(152) },
      },
      "coder_unexpected",
    ],
    [
      {
        ...workspace(),
        latest_build: {
          ...workspace().latest_build,
          workspace_owner_id: CODER_OTHER,
        },
      },
      "coder_unexpected",
    ],
  ] as const) {
    fixture.state.row = row;
    assert.deepEqual(await fixture.call({ op: "config", workspaceId: WS }), {
      ok: false,
      code,
    });
    assert.deepEqual(
      await fixture.call({ op: "prepare", ...configure() }),
      no(code),
    );
    assert.deepEqual(await fixture.call(start), no(code));
    assert.deepEqual(await fixture.call(extend), no(code));
    assert.deepEqual(await apply(proposal), no(code));
  }
  assert.ok(fake.seen.every(({ path }) => path === PATH));
  assert.deepEqual(bodies(), []);
});

test("closed op schemas reject alternate writes and untrusted authority before vault or HTTP", async () => {
  for (const input of [
    { op: "request", path: BUILDS, body: { transition: "delete" } },
    { op: "buildParameters", id: BUILD },
    { op: "config", workspaceId: WS, owner_id: CODER_OTHER },
    { op: "config", workspaceId: WS, changes: [["disk", "50"]] },
    { op: "config", workspaceId: WS, changes: { disk: 50 } },
    { op: "config", workspaceId: WS, changes: { disk: "x".repeat(4097) } },
    { ...start, workspaceId: "../other" },
    { ...start, userId: "intruder" },
    { ...start, transition: "delete" },
    { ...start, versionId: ACTIVE },
    { ...start, changes: { disk: "50" } },
    { ...extend, deadline: "2099-01-01" },
    ...[-1, 0, 25, 1.5, "2"].map((hours) => ({ ...extend, hours })),
    { op: "prepare", ...create, name: "../new-box" },
    { op: "prepare", ...configure(), presetId: PRESET },
    { op: "prepare", ...remove, orphan: true },
    { op: "prepare", operation: "delete", workspaceId: [WS] },
    { op: "apply", proposal: { ...remove }, expectedName: "old-box" },
  ]) {
    const answer = await fixture.call(input);
    assert.ok(
      !answer.ok && answer.code === "invalid_params",
      JSON.stringify(answer),
    );
  }
  assert.deepEqual(fixture.vaultReads, []);
  assert.deepEqual(fake.seen, []);
});

test("start queues exactly the existing version; it refuses running, dormant, failed-start and forced-update states", async () => {
  assert.deepEqual(await fixture.call(start), no("coder_not_stopped"));
  const { row } = fixture.state;
  row.latest_build.status = "failed";
  assert.deepEqual(await fixture.call(start), no("coder_start_needs_stop"));
  row.latest_build.status = "stopped";
  row.latest_build.transition = "stop";
  row.dormant_at = "2026-03-01T04:05:06Z";
  assert.deepEqual(await fixture.call(start), no("coder_not_stopped"));
  row.dormant_at = null;
  row.outdated = true;
  row.automatic_updates = "always";
  assert.deepEqual(await fixture.call(start), no("coder_start_would_update"));
  row.automatic_updates = "never";
  row.template_require_active_version = true;
  assert.deepEqual(await fixture.call(start), no("coder_start_would_update"));
  assert.deepEqual(bodies(), []);
  row.template_require_active_version = false;
  assert.deepEqual(await fixture.call(start), {
    ok: true,
    op: "start",
    outcome: "queued",
    workspaceId: WS,
    workspaceName: "old-box",
    build: { id: NEW_BUILD, number: 8, status: "pending", transition: "start" },
  });
  oneBuild({ transition: "start", template_version_id: SOURCE });
});

test("extend uses the later of deadline and now, excludes unset or over-cap deadlines, and sends only the deadline", async () => {
  const { row } = fixture.state;
  row.latest_build.status = "stopped";
  assert.deepEqual(await fixture.call(extend), no("coder_not_running"));
  row.latest_build.status = "running";
  row.latest_build.deadline = ZERO;
  assert.deepEqual(await fixture.call(extend), no("coder_extend_limit"));
  row.latest_build.deadline = "2099-01-01T01:00:00.123456Z";
  row.latest_build.max_deadline = "2099-01-01T03:00:00.122999Z";
  assert.deepEqual(await fixture.call(extend), no("coder_extend_limit"));
  assert.deepEqual(bodies(), []);
  row.latest_build.max_deadline = "2099-01-01T03:00:00.123Z";
  assert.deepEqual(await fixture.call(extend), {
    ok: true,
    op: "extend",
    outcome: "extended",
    workspaceId: WS,
    workspaceName: "old-box",
    deadline: "2099-01-01T03:00:00.123Z",
  });
  assert.deepEqual(bodies(), [
    {
      path: EXTEND,
      method: "PUT",
      body: { deadline: "2099-01-01T03:00:00.123Z" },
    },
  ]);
  fake.seen.length = 0;
  row.latest_build.deadline = "2000-01-01T00:00:00Z";
  row.latest_build.max_deadline = ZERO;
  const begin = Date.now();
  const answer = await fixture.call(extend);
  assert.ok(answer.ok && answer.op === "extend");
  assert.ok(Date.parse(answer.deadline) >= begin + 7_200_000);
  assert.ok(Date.parse(answer.deadline) <= Date.now() + 7_200_000);
  assert.deepEqual(bodies(), [
    { path: EXTEND, method: "PUT", body: { deadline: answer.deadline } },
  ]);
});

for (const operation of [stop, remove]) {
  test(`${operation.operation} stays read-only until exact apply; identity, rename, rebuilt ID and status drift refuse`, async () => {
    const proposal = await fixture.prepare(operation);
    assert.equal(proposal.impact, operation.operation);
    assert.deepEqual(bodies(), []);
    const { row } = fixture.state;
    const requests = fake.seen.length;
    for (const change of [
      { deploymentUrl: "https://different.example.test" },
      { coderUserId: CODER_OTHER },
    ]) {
      assert.deepEqual(
        await apply({ ...proposal, ...change }),
        no("coder_reconnect"),
      );
    }
    assert.equal(fake.seen.length, requests);
    row.name = "renamed-box";
    assert.deepEqual(await apply(proposal), no("coder_changed"));
    row.name = "old-box";
    row.latest_build.id = uuid(50);
    assert.deepEqual(await apply(proposal), no("coder_changed"));
    row.latest_build.id = BUILD;
    row.latest_build.status = "stopped";
    assert.deepEqual(await apply(proposal), no("coder_changed"));
    assert.deepEqual(bodies(), []);
    row.latest_build.status = "running";
    assert.deepEqual(await apply(proposal), {
      ok: true,
      op: "apply",
      operation: operation.operation,
      impact: operation.operation,
      outcome: "queued",
      workspaceId: WS,
      workspaceName: "old-box",
      build: {
        id: NEW_BUILD,
        number: 8,
        status: "pending",
        transition: operation.operation,
      },
    });
    oneBuild({ transition: operation.operation });
  });
}

test("create pins the listed version and sends only choices plus the preset ID; reply keeps queued workspace identity", async () => {
  fixture.state.presets = [
    {
      ID: PRESET,
      Name: "fixture-preset",
      Description: "",
      Default: false,
      Parameters: [{ Name: "sensitive", Value: CODER_CANARY }],
      DesiredPrebuildInstances: 2,
    },
  ];
  fixture.state.evaluate = (_version, inputs) =>
    form(
      parameter("safe-default", "default", { order: 4 }),
      parameter("sensitive", inputs.sensitive ?? CODER_CANARY, {
        styling: { mask_input: true },
        required: true,
        order: 2,
        default_value: nested(CODER_CANARY),
      }),
      parameter("disk", inputs.disk ?? "80", { order: 1 }),
      parameter("once", "default-once", { ephemeral: true, order: 3 }),
    );
  const proposal = await fixture.prepare({ ...create, presetId: PRESET });
  assert.deepEqual(proposal, {
    v: 1,
    deploymentUrl: "https://coder.example.test:8443",
    coderUserId: fixture.state.identity.id,
    coderUsername: "fixture-owner",
    operation: "create",
    impact: "create_start",
    name: "new-box",
    templateId: TEMPLATE,
    templateName: "template",
    versionId: ACTIVE,
    versionName: "active",
    presetId: PRESET,
    presetName: "fixture-preset",
    choices: [{ name: "disk", value: "120" }],
    effective: [
      {
        name: "disk",
        displayName: "disk",
        value: "120",
        masked: false,
        source: "choice",
      },
      {
        name: "sensitive",
        displayName: "sensitive",
        value: null,
        masked: true,
        source: "preset",
      },
      {
        name: "once",
        displayName: "once",
        value: null,
        masked: true,
        source: "default",
      },
      {
        name: "safe-default",
        displayName: "safe-default",
        value: "default",
        masked: false,
        source: "default",
      },
    ],
  });
  assert.ok(
    fake.seen.some(
      ({ path, body }) =>
        path === evaluatePath(ACTIVE) && body.includes(CODER_CANARY),
    ),
  );
  assert.deepEqual(bodies(), []);
  assert.deepEqual(await apply(proposal), {
    ok: true,
    op: "apply",
    operation: "create",
    impact: "create_start",
    outcome: "queued",
    workspaceId: CREATED,
    workspaceName: "new-box",
    build: { id: NEW_BUILD, number: 8, status: "pending", transition: "start" },
  });
  assert.deepEqual(bodies(), [
    {
      method: "POST",
      path: CREATE,
      body: {
        name: "new-box",
        template_version_id: ACTIVE,
        template_version_preset_id: PRESET,
        rich_parameter_values: [{ name: "disk", value: "120" }],
      },
    },
  ]);
});

test("create refuses name reuse, identity, deprecation, archive, policy and effective-value drift", async () => {
  const proposal = await fixture.prepare(create);
  fixture.state.taken = true;
  assert.deepEqual(await apply(proposal), no("coder_name_taken"));
  fixture.state.taken = false;
  fixture.state.identity.id = CODER_OTHER;
  assert.deepEqual(await apply(proposal), no("coder_reconnect"));
  fixture.state.identity.id = proposal.coderUserId;
  fixture.state.template.deprecated = true;
  assert.deepEqual(await apply(proposal), no("coder_refused"));
  fixture.state.template.deprecated = false;
  const version = fixture.state.versions[0];
  assert.ok(version);
  version.archived = true;
  assert.deepEqual(await apply(proposal), no("coder_gone"));
  version.archived = false;
  fixture.state.template.require_active_version = true;
  fixture.state.template.active_version_id = SOURCE;
  assert.deepEqual(await apply(proposal), no("coder_requires_active"));
  fixture.state.template.require_active_version = false;
  const original = fixture.state.evaluate;
  fixture.state.evaluate = (version, inputs) => {
    const rendered = original(version, inputs);
    return {
      ...rendered,
      parameters: [...rendered.parameters, parameter("drift", "new")],
    };
  };
  assert.deepEqual(await apply(proposal), no("coder_changed"));
  assert.deepEqual(bodies(), []);
  fixture.state.evaluate = original;
  assert.ok((await apply(proposal)).ok);
  assert.deepEqual(bodies(), [
    {
      method: "POST",
      path: CREATE,
      body: {
        name: "new-box",
        template_version_id: ACTIVE,
        rich_parameter_values: [{ name: "disk", value: "120" }],
      },
    },
  ]);
});

test("create never authorizes unknown, hidden, ephemeral, preset-owned or invalid values", async () => {
  fixture.state.presets = [
    {
      ID: PRESET,
      Name: "fixture",
      Description: "",
      Default: false,
      Parameters: [{ Name: "disk", Value: "100" }],
    },
  ];
  const prepare = (choices: Record<string, string>, presetId?: string) =>
    fixture.call({ op: "prepare", ...create, choices, presetId });
  assert.deepEqual(
    await prepare({ disk: "120" }, PRESET),
    no("coder_unsupported_parameter"),
  );
  assert.deepEqual(
    await prepare({ missing: CODER_CANARY }),
    no("coder_unsupported_parameter"),
  );
  assert.deepEqual(
    await prepare({ "one-off": CODER_CANARY }),
    no("coder_unsupported_parameter"),
  );
  fixture.state.evaluate = () =>
    form(parameter("hidden", CODER_CANARY, { styling: null }));
  assert.deepEqual(
    await prepare({ hidden: CODER_CANARY }),
    no("coder_unsupported_parameter"),
  );
  fixture.state.evaluate = () =>
    form(
      parameter("hidden", "", {
        value: nested("", false),
        styling: { mask_input: true },
        required: true,
        diagnostics: [diagnostic],
      }),
    );
  assert.deepEqual(await prepare({}), no("coder_unsupported_parameter"));
  fixture.state.evaluate = () =>
    form(parameter("disk", CODER_CANARY, { diagnostics: [diagnostic] }));
  assert.deepEqual(await prepare({ disk: "120" }), no("coder_form_error"));
  assert.deepEqual(bodies(), []);
});

test("config returns the carried current values and safe version diff; running configure replays A, source, B and queues an unpinned restart", async () => {
  const answer = await fixture.call({ op: "config", workspaceId: WS });
  assert.ok(answer.ok && answer.op === "config");
  const disk = answer.parameters.find((p) => p.name === "disk");
  assert.equal(disk?.value, "100");
  assert.equal(disk.default, "80");
  assert.deepEqual(answer.added, [
    { name: "added", displayName: "added", value: "new", masked: false },
  ]);
  assert.deepEqual(answer.removed, [
    { name: "obsolete", displayName: "obsolete" },
  ]);
  assert.deepEqual(answer.problems, []);
  const proposal = await fixture.prepare(configure());
  assert.ok(proposal.operation === "configure");
  assert.equal(proposal.impact, "restart_active");
  assert.deepEqual(proposal.changes, [
    { name: "disk", displayName: "disk", from: "100", to: "120" },
  ]);
  assert.deepEqual(proposal.fromVersion, { id: SOURCE, name: "source" });
  assert.deepEqual(proposal.toVersion, { id: ACTIVE, name: "active" });
  assert.deepEqual(bodies(), []);
  const reads = fake.seen.length;
  const result = await apply(proposal);
  assert.ok(result.ok && result.op === "apply");
  assert.equal(result.outcome, "queued");
  assert.equal(result.impact, "restart_active");
  assert.equal(result.build.transition, "stop");
  const last = fake.seen.slice(reads);
  assert.ok(last.some(({ path }) => path === PREVIOUS));
  assert.deepEqual(
    last
      .filter(({ path }) => path.endsWith("/evaluate"))
      .map(({ path, body }) => [
        path,
        (JSON.parse(body) as { inputs: unknown }).inputs,
      ]),
    [
      [
        evaluatePath(ACTIVE),
        { disk: "100", immutable: "keep", "one-off": "past", obsolete: "old" },
      ],
      [
        evaluatePath(SOURCE),
        { disk: "100", immutable: "keep", "one-off": "past", obsolete: "old" },
      ],
      [
        evaluatePath(ACTIVE),
        { disk: "120", immutable: "keep", obsolete: "old" },
      ],
    ],
  );
  oneBuild({
    transition: "stop",
    on_success: {
      transition: "start",
      rich_parameter_values: [{ name: "disk", value: "120" }],
    },
  });
});

test("stopped configure pins the target; active drift, invalid workspace state, no-op and policy refuse before write", async () => {
  const { row, template } = fixture.state;
  assert.deepEqual(
    await fixture.call({ op: "prepare", ...configure(), versionId: SOURCE }),
    no("coder_stop_first"),
  );
  row.latest_build.status = "starting";
  assert.deepEqual(
    await fixture.call({ op: "prepare", ...configure() }),
    no("coder_not_configurable"),
  );
  row.latest_build.status = "stopped";
  row.latest_build.transition = "stop";
  assert.deepEqual(
    await fixture.call({ op: "prepare", ...configure({ disk: "100" }) }),
    no("coder_no_change"),
  );
  assert.deepEqual(
    await fixture.call({ op: "prepare", ...configure({}) }),
    no("coder_no_change"),
  );
  template.require_active_version = true;
  assert.deepEqual(
    await fixture.call({ op: "prepare", ...configure() }),
    no("coder_requires_active"),
  );
  template.require_active_version = false;
  row.automatic_updates = "always";
  assert.deepEqual(
    await fixture.call({ op: "prepare", ...configure() }),
    no("coder_requires_active"),
  );
  row.automatic_updates = "never";
  const proposal = await fixture.prepare(configure());
  template.active_version_id = SOURCE;
  assert.deepEqual(await apply(proposal), no("coder_changed"));
  assert.deepEqual(bodies(), []);
  template.active_version_id = ACTIVE;
  const result = await apply(proposal);
  assert.ok(
    result.ok && result.op === "apply" && result.impact === "start_version",
  );
  oneBuild({
    transition: "start",
    template_version_id: SOURCE,
    rich_parameter_values: [{ name: "disk", value: "120" }],
  });
});

test("dry-run reports resolver problems and prepare/apply refuse before a stop", async () => {
  const proposal = await fixture.prepare(configure());
  const prepare = (changes: Record<string, string>) =>
    fixture.call({ op: "prepare", ...configure(changes) });
  assert.deepEqual(await prepare({ disk: "50" }), no("coder_monotonic"));
  assert.deepEqual(
    await prepare({ disk: " " }),
    no("coder_unsupported_parameter"),
  );
  assert.deepEqual(
    await prepare({ immutable: "changed" }),
    no("coder_immutable"),
  );
  assert.deepEqual(
    await prepare({ "one-off": CODER_CANARY }),
    no("coder_unsupported_parameter"),
  );
  const diagnosticRead = await fixture.call({
    op: "config",
    workspaceId: WS,
    changes: { disk: "50", immutable: "changed" },
  });
  assert.ok(diagnosticRead.ok && diagnosticRead.op === "config");
  assert.deepEqual(diagnosticRead.problems, [
    { parameter: "disk", code: "coder_monotonic" },
    { parameter: "immutable", code: "coder_immutable" },
  ]);
  const old = fixture.state.evaluate;
  fixture.state.evaluate = (version, inputs) =>
    version === ACTIVE && inputs["one-off"] === "past"
      ? topError()
      : old(version, inputs);
  assert.deepEqual(
    await prepare({ disk: "120" }),
    no("coder_previous_invalid"),
  );
  assert.deepEqual(await apply(proposal), no("coder_previous_invalid"));
  fixture.state.evaluate = (version, inputs) => {
    if (version === ACTIVE && inputs.disk === "120")
      return form(
        parameter("disk", CODER_CANARY, { diagnostics: [diagnostic] }),
      );
    return old(version, inputs);
  };
  assert.deepEqual(await apply(proposal), no("coder_form_error"));
  assert.deepEqual(bodies(), []);
});

test("new configuration inputs have no prior value and replay without mutating defaults", async () => {
  const proposal = await fixture.prepare(configure({ added: "chosen" }));
  assert.ok(proposal.operation === "configure");
  assert.deepEqual(proposal.changes, [
    { name: "added", displayName: "added", from: null, to: "chosen" },
  ]);
  assert.deepEqual(proposal.added, [
    { name: "added", displayName: "added", masked: false, value: "new" },
  ]);
  assert.ok((await apply(proposal)).ok);
  oneBuild({
    transition: "stop",
    on_success: {
      transition: "start",
      rich_parameter_values: [{ name: "added", value: "chosen" }],
    },
  });
});

function conditionalConfig(priorControl: "absent" | "diagnosed" = "absent") {
  const { state } = fixture;
  const base = state.evaluate;
  state.previous.push({ name: "toggle", value: "no" });
  state.evaluate = (version, inputs) => {
    const result = base(version, inputs);
    result.parameters.push(
      parameter("toggle", inputs.toggle ?? "no", { order: 5 }),
    );
    if (version === ACTIVE && inputs.toggle === "yes") {
      result.parameters.push(
        parameter("extra", inputs.extra ?? "", {
          order: 6,
          required: true,
          value: nested(inputs.extra ?? "", inputs.extra !== undefined),
          default_value: nested("", false),
          options: [
            { name: "Option", description: "", value: nested("chosen") },
          ],
          diagnostics: inputs.extra === undefined ? [diagnostic] : null,
        }),
      );
    } else if (priorControl === "diagnosed") {
      result.parameters.push(
        parameter("extra", "", {
          required: true,
          value: nested("", false),
          default_value: nested("", false),
          diagnostics: [diagnostic],
        }),
      );
    }
    return result;
  };
}

const reveal = { toggle: "yes" };
const complete = { ...reveal, extra: "chosen" };

test.each(["absent", "diagnosed"] as const)(
  "F005 a required conditional field stays editable and submits both choices exactly once when %s in prior renders",
  async (priorControl) => {
    conditionalConfig(priorControl);
    const preview = await fixture.call({
      op: "config",
      workspaceId: WS,
      changes: reveal,
    });
    assert.ok(preview.ok && preview.op === "config");
    assert.ok(!("seenNames" in preview));
    const extra = preview.parameters.find((p) => p.name === "extra");
    assert.ok(extra?.required);
    assert.equal(extra.masked, false);
    assert.equal(extra.value, undefined);
    assert.equal(extra.default, undefined);
    assert.deepEqual(
      extra.options.map((o) => o.value),
      ["chosen"],
    );
    assert.deepEqual(preview.diagnostics, [
      { severity: "error", code: "fixture.error", parameter: "extra" },
    ]);
    assert.deepEqual(preview.problems, [{ code: "coder_form_error" }]);
    assert.deepEqual(
      await fixture.call({ op: "prepare", ...configure(reveal) }),
      no("coder_form_error"),
    );

    const filled = await fixture.call({
      op: "config",
      workspaceId: WS,
      changes: complete,
    });
    assert.ok(filled.ok && filled.op === "config", JSON.stringify(filled));
    assert.equal(
      filled.parameters.find((p) => p.name === "extra")?.value,
      "chosen",
    );
    assert.deepEqual(filled.diagnostics, []);
    assert.deepEqual(filled.problems, []);
    const proposal = await fixture.prepare(configure(complete));
    assert.ok(proposal.operation === "configure");
    assert.deepEqual(proposal.changes, [
      { name: "toggle", displayName: "toggle", from: "no", to: "yes" },
      { name: "extra", displayName: "extra", from: null, to: "chosen" },
    ]);
    assert.deepEqual(bodies(), []);
    const answer = await apply(proposal);
    assert.ok(
      answer.ok && answer.op === "apply" && answer.outcome === "queued",
    );
    oneBuild({
      transition: "stop",
      on_success: {
        transition: "start",
        rich_parameter_values: [
          { name: "toggle", value: "yes" },
          { name: "extra", value: "chosen" },
        ],
      },
    });
  },
);

const unusableExtra = [
  ["masked", { styling: { mask_input: true } }],
  ["ephemeral", { ephemeral: true }],
  ["missing styling", { styling: undefined }],
  ["malformed styling", { styling: { mask_input: "false" } }],
  ["error control", { form_type: "error" }],
] as const;

function sensitiveExtra(name: string, patch: Record<string, unknown> = {}) {
  return parameter(name, CODER_CANARY, {
    default_value: nested(CODER_CANARY),
    options: [{ name: "Option", description: "", value: nested(CODER_CANARY) }],
    ...patch,
  });
}

for (const render of ["A", "source", "B"] as const) {
  test.each(unusableExtra)(
    `F005 a %s new definition in ${render} stays withheld and invalidates apply`,
    async (label, patch) => {
      conditionalConfig();
      const proposal = await fixture.prepare(configure(complete));
      const original = fixture.state.evaluate;
      fixture.state.evaluate = (version, inputs) => {
        const answer = original(version, inputs);
        const stage =
          version === SOURCE ? "source" : inputs.toggle === "yes" ? "B" : "A";
        if (stage === "B") {
          answer.parameters.pop(); // Replace B's conditional extra control.
          answer.parameters.push(
            sensitiveExtra("extra", render === stage ? patch : {}),
          );
        } else if (render === stage) {
          answer.parameters.push(sensitiveExtra("extra", patch));
        }
        return answer;
      };
      const preview = await fixture.call({
        op: "config",
        workspaceId: WS,
        changes: reveal,
      });
      assert.ok(preview.ok && preview.op === "config");
      const extra = preview.parameters.find((p) => p.name === "extra");
      const added = preview.added.find((p) => p.name === "extra");
      if (render === "B" && label === "error control") {
        assert.equal(extra, undefined);
        assert.equal(added, undefined);
        assert.ok(
          preview.diagnostics.some(
            (d) => d.parameter === "extra" && d.severity === "error",
          ),
        );
      } else {
        assert.equal(extra?.masked, true);
        assert.equal(extra.value, undefined);
        assert.equal(extra.default, undefined);
        assert.deepEqual(extra.options, []);
        assert.deepEqual(added, {
          name: "extra",
          displayName: "extra",
          masked: true,
          value: null,
        });
      }
      assert.deepEqual(
        await fixture.call({
          op: "config",
          workspaceId: WS,
          changes: complete,
        }),
        { ok: false, code: "coder_unsupported_parameter" },
      );
      assert.deepEqual(
        await fixture.call({ op: "prepare", ...configure(complete) }),
        no("coder_unsupported_parameter"),
      );
      assert.deepEqual(
        await apply(proposal),
        no("coder_unsupported_parameter"),
      );
      assert.deepEqual(bodies(), []);
    },
  );
}

test("F005 a missing B definition and a carried empty value absent from A or source never authorize changes", async () => {
  conditionalConfig();
  const { state } = fixture;
  const proposal = await fixture.prepare(configure(complete));
  const original = state.evaluate;
  state.evaluate = (version, inputs) => {
    const result = original(version, inputs);
    if (version === ACTIVE && inputs.toggle === "yes") result.parameters.pop();
    return result;
  };
  assert.deepEqual(await apply(proposal), no("coder_unsupported_parameter"));

  state.previous.push({ name: "extra", value: "" });
  state.evaluate = (version, inputs) => {
    const result = original(version, inputs);
    if (version === ACTIVE && inputs.toggle === "yes") {
      result.parameters.pop();
      result.parameters.push(sensitiveExtra("extra"));
    }
    return result;
  };
  const preview = await fixture.call({
    op: "config",
    workspaceId: WS,
    changes: reveal,
  });
  assert.ok(preview.ok && preview.op === "config");
  const extra = preview.parameters.find((p) => p.name === "extra");
  assert.equal(extra?.masked, true);
  assert.equal(extra.value, undefined);
  assert.equal(extra.default, undefined);
  assert.deepEqual(extra.options, []);
  assert.ok(!preview.added.some((p) => p.name === "extra"));
  assert.deepEqual(
    await fixture.call({ op: "prepare", ...configure(complete) }),
    no("coder_unsupported_parameter"),
  );
  assert.deepEqual(await apply(proposal), no("coder_unsupported_parameter"));
  assert.deepEqual(bodies(), []);
});

for (const render of ["A", "source"] as const) {
  test(`F005 a failed ${render} is not evidence that a B name is genuinely absent`, async () => {
    const { state } = fixture;
    const proposal = await fixture.prepare(configure({ added: "chosen" }));
    const original = state.evaluate;
    let targetRenders = 0;
    state.evaluate = (version, inputs) => {
      if (render === "A" && version === ACTIVE && targetRenders++ === 0)
        return topError();
      if (render === "source" && version === SOURCE) return topError();
      const result = original(version, inputs);
      if (version === ACTIVE) {
        result.parameters.pop(); // Replace the target's new control.
        result.parameters.push(sensitiveExtra("added"));
      }
      return result;
    };
    const preview = await fixture.call({ op: "config", workspaceId: WS });
    assert.ok(preview.ok && preview.op === "config");
    const added = preview.parameters.find((p) => p.name === "added");
    assert.equal(added?.masked, true);
    assert.equal(added.value, undefined);
    assert.equal(added.default, undefined);
    assert.deepEqual(added.options, []);
    assert.deepEqual(preview.added, [
      { name: "added", displayName: "added", masked: true, value: null },
    ]);
    const code =
      render === "A" ? "coder_previous_invalid" : "coder_unsupported_parameter";
    targetRenders = 0;
    assert.deepEqual(
      await fixture.call({ op: "prepare", ...configure({ added: "chosen" }) }),
      no(code),
    );
    targetRenders = 0;
    assert.deepEqual(await apply(proposal), no(code));
    assert.deepEqual(bodies(), []);
  });
}

test("active version drift refuses a running restart before sending its stop", async () => {
  const proposal = await fixture.prepare(configure());
  fixture.state.template.active_version_id = SOURCE;
  assert.deepEqual(await apply(proposal), no("coder_changed"));
  assert.deepEqual(bodies(), []);
});

const f6Cases = [
  "source-mask",
  "source-failure",
  "source-missing",
  "source-no-styling",
  "source-invalid-mask",
  "source-error-control",
  "a-failure",
  "a-missing",
  "a-mask",
  "b-failure",
  "b-missing",
  "b-mask",
] as const;
for (const scenario of f6Cases) {
  test(`F6 ${scenario}: carried values with incomplete evidence are never disclosed and cannot be changed`, async () => {
    const { state } = fixture;
    const base = state.evaluate;
    state.previous.push({ name: "secret", value: "previously-visible" });
    let degraded = false;
    state.evaluate = (version, inputs) => {
      const a = version === ACTIVE && inputs["one-off"] === "past";
      const b = version === ACTIVE && !a;
      const source = version === SOURCE;
      if (
        degraded &&
        ((source && scenario === "source-failure") ||
          (a && scenario === "a-failure") ||
          (b && scenario === "b-failure"))
      )
        return topError();
      const result = base(version, inputs);
      if (
        degraded &&
        ((source && scenario === "source-missing") ||
          (a && scenario === "a-missing") ||
          (b && scenario === "b-missing"))
      )
        return result;
      const sensitive = degraded ? CODER_CANARY : "previously-visible";
      return {
        ...result,
        parameters: [
          ...result.parameters,
          parameter(
            "secret",
            degraded ? sensitive : (inputs.secret ?? sensitive),
            {
              order: 12,
              default_value: nested(sensitive),
              options: [
                { name: "Option", description: "", value: nested(sensitive) },
              ],
              ...(degraded &&
              ((source && scenario === "source-mask") ||
                (a && scenario === "a-mask") ||
                (b && scenario === "b-mask"))
                ? { styling: { mask_input: true } }
                : {}),
              ...(degraded && source && scenario === "source-no-styling"
                ? { styling: undefined }
                : {}),
              ...(degraded && source && scenario === "source-invalid-mask"
                ? { styling: { mask_input: "false" } }
                : {}),
              ...(degraded && source && scenario === "source-error-control"
                ? { form_type: "error" }
                : {}),
            },
          ),
        ],
      };
    };
    const ordinary = await fixture.call({ op: "config", workspaceId: WS });
    assert.ok(ordinary.ok && ordinary.op === "config");
    assert.equal(
      ordinary.parameters.find((p) => p.name === "secret")?.value,
      "previously-visible",
    );
    const proposal = await fixture.prepare(
      configure({ secret: "replacement" }),
    );
    assert.ok(
      proposal.operation === "configure" &&
        proposal.changes[0]?.from === "previously-visible",
    );
    degraded = true;
    const old = state.previous.find((p) => p.name === "secret");
    assert.ok(old);
    old.value = CODER_CANARY;
    const read = await fixture.call({ op: "config", workspaceId: WS });
    assert.ok(read.ok && read.op === "config");
    const field = read.parameters.find((p) => p.name === "secret");
    if (field) {
      assert.equal(field.masked, true);
      assert.equal(field.value, undefined);
      assert.equal(field.default, undefined);
      assert.deepEqual(field.options, []);
    } else
      assert.deepEqual(
        read.removed.find((p) => p.name === "secret"),
        scenario === "a-failure" || scenario === "b-failure"
          ? undefined
          : { name: "secret", displayName: "secret" },
      );
    if (
      scenario.startsWith("source") ||
      scenario === "a-missing" ||
      scenario === "a-mask" ||
      scenario === "b-mask" ||
      scenario === "b-missing"
    ) {
      const other = await fixture.prepare(
        scenario === "source-failure" ? configure({}) : configure(),
      );
      assert.ok(other.operation === "configure");
      assert.deepEqual(
        other.changes.map((p) => p.name),
        scenario === "source-failure" ? [] : ["disk"],
      );
    }
    const expected =
      scenario === "a-failure"
        ? "coder_previous_invalid"
        : "coder_unsupported_parameter";
    assert.deepEqual(
      await fixture.call({
        op: "prepare",
        ...configure({ secret: "replacement" }),
      }),
      no(expected),
    );
    assert.deepEqual(await apply(proposal), no(expected));
    assert.ok(
      fake.seen.some(
        ({ path, body }) =>
          path.endsWith("/evaluate") && body.includes(CODER_CANARY),
      ),
    );
    assert.deepEqual(bodies(), []);
  });
}

test("a failed A with a usable B returns diagnostics and still masks the carried value", async () => {
  const { state } = fixture;
  const original = state.evaluate;
  state.previous.push({ name: "secret", value: CODER_CANARY });
  let targetRenders = 0;
  state.evaluate = (version, inputs) => {
    if (version === ACTIVE && ++targetRenders === 1) return topError();
    const form = original(version, inputs);
    return {
      ...form,
      parameters: [
        ...form.parameters,
        parameter("secret", CODER_CANARY, {
          default_value: nested(CODER_CANARY),
        }),
      ],
    };
  };
  const answer = await fixture.call({ op: "config", workspaceId: WS });
  assert.ok(answer.ok && answer.op === "config");
  assert.deepEqual(answer.problems, [{ code: "coder_previous_invalid" }]);
  const secret = answer.parameters.find((p) => p.name === "secret");
  assert.equal(secret?.masked, true);
  assert.equal(secret.value, undefined);
  assert.equal(secret.default, undefined);
  assert.deepEqual(bodies(), []);
});

test("masked added default and unclassifiable previous values are withheld from every proposal field", async () => {
  const base = fixture.state.evaluate;
  fixture.state.evaluate = (version, inputs) => {
    const fields = base(version, inputs);
    if (version !== ACTIVE) return fields;
    return {
      ...fields,
      parameters: fields.parameters.map((row) => {
        const p = row as { name: string };
        return p.name === "added"
          ? parameter("added", CODER_CANARY, {
              styling: { mask_input: true },
              default_value: nested(CODER_CANARY),
            })
          : row;
      }),
    };
  };
  const proposal = await fixture.prepare(configure());
  assert.ok(proposal.operation === "configure");
  assert.deepEqual(proposal.added, [
    { name: "added", displayName: "added", masked: true, value: null },
  ]);
  assert.ok((await apply(proposal)).ok);
  oneBuild({
    transition: "stop",
    on_success: {
      transition: "start",
      rich_parameter_values: [{ name: "disk", value: "120" }],
    },
  });
});

test("v04 F4: complete typed proposals compare derived fields while rejecting invalid shapes before vault access", async () => {
  const p = await fixture.prepare(configure());
  assert.ok(p.operation === "configure");
  const changes = p.changes.map((c) => ({ ...c, from: "101" }));
  const c = await fixture.prepare(create);
  assert.ok(c.operation === "create");
  const s = await fixture.prepare(stop);
  const d = await fixture.prepare(remove);
  const variants: [CoderProposal, Record<string, unknown>[]][] = [
    [
      p,
      [
        { workspaceName: "other-box" },
        { templateId: uuid(200) },
        { latestBuildId: uuid(200) },
        { status: "stopped" },
        { fromVersion: { ...p.fromVersion, id: uuid(200) } },
        { fromVersion: { ...p.fromVersion, name: "alias" } },
        { toVersion: { ...p.toVersion, name: "alias" } },
        { activeVersionId: uuid(200) },
        { changes },
        {
          changes: p.changes.map((entry) => ({
            ...entry,
            displayName: "Different label",
          })),
        },
        { added: [] },
        { removed: [] },
        { impact: "start_version" },
        { coderUsername: "other" },
      ],
    ],
    [
      c,
      [
        { templateId: uuid(200) },
        { templateName: "other-template" },
        { versionName: "alias" },
        { presetName: "alias" },
        {
          effective: c.effective.map((entry) => ({
            ...entry,
            value: "different",
          })),
        },
        {
          effective: c.effective.map((entry) => ({
            ...entry,
            displayName: "Different label",
          })),
        },
        {
          effective: c.effective.map((entry) => ({
            ...entry,
            source: "preset",
          })),
        },
        { coderUsername: "other" },
      ],
    ],
    [
      s,
      [
        { workspaceName: "other-box" },
        { latestBuildId: uuid(200) },
        { status: "stopped" },
        { coderUsername: "other" },
      ],
    ],
    [
      d,
      [
        { workspaceName: "other-box" },
        { templateName: "other-template" },
        { latestBuildId: uuid(200) },
        { status: "stopped" },
        { coderUsername: "other" },
      ],
    ],
  ];
  for (const [proposal, edits] of variants) {
    for (const edit of edits)
      assert.deepEqual(
        await apply({ ...proposal, ...edit }),
        no("coder_changed"),
        JSON.stringify(edit),
      );
    const requests = fake.seen.length;
    const vaultReads = fixture.vaultReads.length;
    for (const key of Object.keys(proposal)) {
      const missing: Record<string, unknown> = { ...proposal };
      delete missing[key];
      assert.deepEqual(await apply(missing), no("invalid_params"), key);
      assert.deepEqual(
        await apply({ ...proposal, [key]: true }),
        no("invalid_params"),
        key,
      );
    }
    assert.deepEqual(
      await apply({ ...proposal, state: CODER_CANARY }),
      no("invalid_params"),
    );
    assert.equal(fake.seen.length, requests);
    assert.equal(fixture.vaultReads.length, vaultReads);
  }
  assert.deepEqual(
    await apply({ ...p, changes: [{ ...p.changes[0], orphan: true }] }),
    no("invalid_params"),
  );
  assert.deepEqual(
    await apply({ ...p, toVersion: { ...p.toVersion, extra: true } }),
    no("invalid_params"),
  );
  assert.deepEqual(
    await apply({ ...p, changes: [p.changes[0], p.changes[0]] }),
    no("invalid_params"),
  );
  assert.deepEqual(bodies(), []);
  // Object key order isn't part of the approval, but array order is canonical.
  const reordered = Object.fromEntries(Object.entries(d).reverse());
  assert.ok((await apply(reordered)).ok);
  oneBuild({ transition: "delete" });
});

for (const [status, code, effect] of [
  [401, "integration_rejected", "none"],
  [403, "coder_forbidden", "none"],
  [404, "coder_gone", "none"],
  [409, "coder_conflict", "none"],
  [410, "coder_gone", "none"],
  [422, "coder_refused", "none"],
  [500, "coder_unavailable", "possible"],
  [302, "coder_unexpected", "possible"],
] as const) {
  test(`write HTTP ${status}: ${effect} with exactly one request and no upstream error body`, async () => {
    const proposal = await fixture.prepare(remove);
    fixture.state.onWrite = (req, res) => {
      res.setHeader("Location", "https://not-called.example.test/");
      coderReply(status, { message: CODER_CANARY })(req, res);
    };
    assert.deepEqual(await apply(proposal), {
      ok: false,
      code,
      effects: effect,
    });
    oneBuild({ transition: "delete" });
  });
}

test("after TLS, losing the reply may mean the write happened; neither loss nor caller cancel resends it", async () => {
  const proposal = await fixture.prepare(remove);
  const accepted = deferred();
  let acted = 0;
  fixture.state.onWrite = (_req, res) => {
    acted += 1;
    res.destroy();
  };
  assert.deepEqual(await apply(proposal), possible("coder_unavailable"));
  assert.equal(acted, 1);
  oneBuild({ transition: "delete" });
  fake.seen.length = 0;
  const controller = new AbortController();
  fixture.state.onWrite = () => {
    acted += 1;
    accepted.resolve(undefined);
  };
  const pending = fixture.call({ op: "apply", proposal }, controller.signal);
  await accepted.promise;
  assert.deepEqual(await apply(proposal), no("coder_busy"));
  controller.abort();
  assert.deepEqual(await pending, possible("coder_unavailable"));
  assert.equal(acted, 2);
  oneBuild({ transition: "delete" });
  assert.deepEqual(
    await fixture.call({ op: "apply", proposal }, AbortSignal.abort()),
    no("coder_unavailable"),
  );
  oneBuild({ transition: "delete" });
});

test("a refused connection before write TLS is none", async () => {
  const loopback = await startCoderFake();
  const timer = vi.spyOn(AbortSignal, "timeout");
  try {
    const extra = writeFixture(loopback);
    const p = await extra.prepare(remove);
    loopback.respond((req, res) => {
      assert.equal(req.path, PATH);
      // Reject new connections while letting the last fence reply reach the edge.
      loopback.stopAccepting();
      coderReply(200, workspace())(req, res);
    });
    assert.deepEqual(
      await extra.call({ op: "apply", proposal: p }),
      no("coder_unavailable"),
    );
    assert.deepEqual(timer.mock.calls, [[15_000], [15_000], [30_000]]);
    assert.deepEqual(
      loopback.seen.map(({ path }) => path),
      [PATH, PATH],
    );
    fixture.visible.push(...extra.visible);
  } finally {
    timer.mockRestore();
    await loopback.close();
  }
});

test("a malformed, unbound or oversized 201 response means possible effects", async () => {
  const d = await fixture.prepare(remove);
  for (const reply of [
    coderReply(201, { ...queued("delete"), workspace_owner_id: CODER_OTHER }),
    coderReply(201, { ...queued("delete"), workspace_id: uuid(200) }),
    coderReply(201, { ...queued("delete"), transition: "stop" }),
    coderReply(201, null),
    coderReply(201, { value: "x".repeat(4 * 1024 * 1024) }),
    (_req: unknown, res: Parameters<typeof fixture.state.onWrite>[1]) => {
      res.writeHead(201);
      res.end("not JSON");
    },
  ]) {
    fake.seen.length = 0;
    fixture.state.onWrite = reply;
    assert.deepEqual(await apply(d), possible("coder_unexpected"));
    oneBuild({ transition: "delete" });
  }
});

test("the one-shot write timer bounds a server that accepts but never replies", async () => {
  const p = await fixture.prepare(remove);
  const original = AbortSignal.timeout.bind(AbortSignal);
  const timeout = vi
    .spyOn(AbortSignal, "timeout")
    .mockImplementation((ms) => original(ms === 30_000 ? 50 : ms));
  let accepted = 0;
  fixture.state.onWrite = () => {
    accepted += 1;
  };
  try {
    assert.deepEqual(await apply(p), possible("coder_unavailable"));
    assert.deepEqual(timeout.mock.calls, [[15_000], [30_000]]);
    assert.equal(accepted, 1);
    oneBuild({ transition: "delete" });
  } finally {
    timeout.mockRestore();
  }
});

test("credential echo in a write response is withheld and does not claim zero effects", async () => {
  const p = await fixture.prepare(create);
  fixture.state.onWrite = coderReply(201, { ...created(), name: CODER_TOKEN });
  assert.deepEqual(await apply(p), possible("coder_unexpected"));
  assert.equal(fixture.writes().length, 1);
});
