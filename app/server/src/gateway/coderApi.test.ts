import assert from "node:assert/strict";
import { afterAll, afterEach, beforeAll, test } from "vitest";
import {
  CODER_CANARY,
  CODER_ORIGIN,
  CODER_OTHER,
  CODER_OWNER,
  CODER_TOKEN,
  coderReply,
  startCoderFake,
} from "../test/coderFake.ts";
import { deferred } from "../test/fakeLoginHoldLink.ts";
import { createCoderApi } from "./coderApi.ts";
import { encodeCoderTokenRecord } from "./coderToken.ts";
import type { IntegrationRecord } from "./vaultPort.ts";

const uuid = (last: number) =>
  `d73eac01-1438-430a-a3ad-${String(last).padStart(12, "0")}`;
const WORKSPACE = uuid(1);
const BUILD = uuid(2);
const TEMPLATE = uuid(3);
const VERSION = uuid(4);
const PRESET = uuid(5);
const TIME = "2026-03-01T04:05:06.123456Z";
const EVAL = `/api/v2/templateversions/${VERSION}/dynamic-parameters/evaluate`;
const PRESETS = `/api/v2/templateversions/${VERSION}/presets`;
let fake: Awaited<ReturnType<typeof startCoderFake>>;
const visible: unknown[] = [];
beforeAll(async () => {
  fake = await startCoderFake();
});
afterEach(() => {
  fake.reset();
  const text = JSON.stringify(visible.splice(0));
  assert.ok(!text.includes(CODER_TOKEN), "token in an API response or log");
  assert.ok(
    !text.includes(CODER_CANARY),
    "upstream secret or error in an API response or log",
  );
});
afterAll(() => fake.close());

const stored = (
  deploymentUrl = CODER_ORIGIN,
  coderUserId = CODER_OWNER,
): IntegrationRecord => ({
  ok: true,
  credential: encodeCoderTokenRecord({
    deploymentUrl,
    coderUserId,
    username: "fixture-owner",
    token: CODER_TOKEN,
    addedAt: 12345,
  }),
});
function fixture(opts: { enabled?: boolean; stored?: IntegrationRecord } = {}) {
  const reads: string[] = [];
  const api = createCoderApi({
    deploymentUrl: opts.enabled === false ? undefined : CODER_ORIGIN,
    endpoint: fake.endpoint,
    vault: {
      integrationGet: async (id, name) => {
        reads.push(`${id} ${name}`);
        return (
          opts.stored ??
          (id === "person-two" ? stored(CODER_ORIGIN, CODER_OTHER) : stored())
        );
      },
    },
    users: {
      coderStatus: async (id) => {
        assert.equal(id, "person");
        return { configured: true, username: "fixture-owner" };
      },
    },
    log(line) {
      visible.push(line);
    },
  });
  return {
    reads,
    async call(input: unknown, userId = "person", signal?: AbortSignal) {
      const answer = await api.call(userId, input, signal);
      visible.push(answer);
      return answer;
    },
  };
}

function workspace(
  id = WORKSPACE,
  owner = CODER_OWNER,
  template = TEMPLATE,
  templateName = "pandeck",
) {
  return {
    id,
    owner_id: owner,
    owner_name: CODER_CANARY,
    name: "workspace-name",
    template_id: template,
    template_name: templateName,
    template_display_name: "Template name",
    outdated: false,
    dormant_at: null,
    automatic_updates: "never",
    template_require_active_version: false,
    latest_build: {
      id: BUILD,
      workspace_id: id,
      workspace_owner_id: owner,
      build_number: 7,
      status: "running",
      transition: "start",
      template_version_id: VERSION,
      template_version_name: "v1",
      created_at: TIME,
      deadline: TIME,
      max_deadline: null,
      job: { error: CODER_CANARY },
      resources: [
        {
          metadata: [{ value: CODER_CANARY }],
          agents: [
            {
              scripts: [{ script: CODER_CANARY }],
              environment_variables: { TOKEN: CODER_CANARY },
              apps: [CODER_CANARY],
            },
          ],
        },
      ],
    },
  };
}

const template = {
  id: TEMPLATE,
  name: "template-name",
  display_name: "Template",
  description: "x".repeat(510),
  active_version_id: VERSION,
  require_active_version: true,
  deprecated: false,
  deprecation_message: CODER_CANARY,
};
const version = {
  id: VERSION,
  template_id: TEMPLATE,
  name: "v1",
  created_at: TIME,
  archived: false,
  readme: CODER_CANARY,
  job: { error: CODER_CANARY },
};
const nested = (value: string, valid = true) => ({ value, valid });
function parameter(name: string, patch: Record<string, unknown> = {}) {
  return {
    name,
    display_name: name,
    description: "Parameter",
    form_type: "input",
    type: "string",
    styling: {},
    required: false,
    mutable: true,
    ephemeral: false,
    order: 0,
    value: nested("visible-current"),
    default_value: nested("visible-default"),
    options: null,
    validations: null,
    diagnostics: null,
    icon: CODER_CANARY,
    ...patch,
  };
}
function form(...parameters: unknown[]) {
  return { id: 0, diagnostics: null, parameters };
}
const option = (name: string, value: string) => ({
  name,
  description: "Option",
  value: nested(value),
  icon: CODER_CANARY,
});
const diagnostic = {
  severity: "error",
  summary: CODER_CANARY,
  detail: CODER_CANARY,
  extra: { code: "fixture.error" },
};

test("owner-fenced list includes other templates; inspect returns only the named owned workspace and projected build", async () => {
  const { call, reads } = fixture();
  const second = workspace(uuid(10), CODER_OWNER, uuid(11), "other-template");
  const foreign = workspace(uuid(12), CODER_OTHER);
  fake.respond((req, res) => {
    if (req.path === "/api/v2/workspaces?q=owner%3Ame&limit=100") {
      coderReply(200, {
        count: 101,
        workspaces: [workspace(), second, foreign],
      })(req, res);
    } else
      coderReply(200, req.path.endsWith(foreign.id) ? foreign : workspace())(
        req,
        res,
      );
  });
  const list = await call({ op: "list" });
  assert.ok(list.ok && list.op === "list");
  assert.deepEqual(
    list.workspaces.map((row) => row.templateName),
    ["pandeck", "other-template"],
  );
  assert.equal(list.truncated, true);
  assert.deepEqual(await call({ op: "get", workspaceId: WORKSPACE }), {
    ok: true,
    op: "get",
    workspace: {
      id: WORKSPACE,
      name: "workspace-name",
      templateId: TEMPLATE,
      templateName: "pandeck",
      templateDisplayName: "Template name",
      outdated: false,
      dormant: false,
      automaticUpdates: "never",
      requireActiveVersion: false,
      latestBuild: {
        id: BUILD,
        number: 7,
        status: "running",
        transition: "start",
        versionId: VERSION,
        versionName: "v1",
        deadline: TIME,
        createdAt: TIME,
      },
    },
  });
  assert.deepEqual(await call({ op: "get", workspaceId: foreign.id }), {
    ok: false,
    code: "coder_not_owner",
  });
  assert.deepEqual(
    await call({ op: "get", workspaceId: foreign.id }, "person-two"),
    {
      ok: true,
      op: "get",
      workspace: { ...list.workspaces[0], id: foreign.id },
    },
  );
  assert.deepEqual(reads, [
    "person coder",
    "person coder",
    "person coder",
    "person-two coder",
  ]);
  for (const req of fake.seen) {
    assert.equal(req.method, "GET");
    assert.equal(req.token, CODER_TOKEN);
    assert.equal(req.host, "coder.example.test:8443");
    assert.equal(req.servername, "coder.example.test");
    assert.equal(req.authorization, undefined);
    assert.equal(req.body, "");
  }
  fake.respond(coderReply(200, workspace(uuid(90))));
  assert.deepEqual(await call({ op: "get", workspaceId: WORKSPACE }), {
    ok: false,
    code: "coder_unexpected",
  });
});

test("strict decoding and deployment fences precede network and, where possible, the vault", async () => {
  const { call, reads } = fixture({ enabled: false });
  for (const input of [
    null,
    [],
    { op: "list", userId: "person-two" },
    { op: "get", workspaceId: "../workspaces" },
    { op: "form", versionId: VERSION, owner_id: CODER_OTHER },
    {
      op: "form",
      versionId: VERSION,
      choices: { x: "x".repeat(4 * 1024 + 1) },
    },
    {
      op: "form",
      versionId: VERSION,
      choices: Object.fromEntries(
        Array.from({ length: 65 }, (_, i) => [`p${i}`, "x"]),
      ),
    },
    { op: "form", versionId: VERSION, choices: { x: ["wrong wire type"] } },
  ])
    assert.deepEqual(await call(input), { ok: false, code: "invalid_params" });
  assert.deepEqual(await call({ op: "apply" }), {
    ok: false,
    code: "invalid_params",
    effects: "none",
  });
  assert.deepEqual(await call({ op: "status" }), {
    ok: false,
    code: "coder_not_configured",
  });
  assert.deepEqual(reads, []);
  for (const [record, code] of [
    [stored("https://other.example.test"), "coder_reconnect"],
    [{ ok: false, absent: true }, "coder_not_connected"],
    [{ ok: false, locked: true }, "vault_locked"],
    [{ ok: false, unavailable: true }, "vault_unavailable"],
  ] as const)
    assert.deepEqual(await fixture({ stored: record }).call({ op: "list" }), {
      ok: false,
      code,
    });
  assert.deepEqual(await fixture().call({ op: "status" }), {
    ok: true,
    op: "status",
    status: { configured: true, username: "fixture-owner" },
  });
  assert.deepEqual(fake.seen, []);
});

test("never follows redirects; maps statuses without reading their bodies; caps streamed replies", async () => {
  const { call } = fixture();
  for (const [status, code] of [
    [401, "integration_rejected"],
    [403, "coder_forbidden"],
    [404, "coder_gone"],
    [410, "coder_gone"],
    [409, "coder_conflict"],
    [422, "coder_refused"],
    [503, "coder_unavailable"],
  ] as const) {
    fake.respond(coderReply(status, { message: CODER_CANARY }));
    assert.deepEqual(await call({ op: "get", workspaceId: WORKSPACE }), {
      ok: false,
      code,
    });
  }
  fake.respond((_req, res) => {
    res.writeHead(307, { Location: "/api/v2/users/me" });
    res.end(CODER_CANARY);
  });
  assert.deepEqual(await call({ op: "get", workspaceId: WORKSPACE }), {
    ok: false,
    code: "coder_unexpected",
  });
  assert.equal(fake.seen.length, 8);
  fake.respond((_req, res) => {
    res.writeHead(200);
    res.write("x".repeat(4 * 1024 * 1024));
    res.end("x");
  });
  assert.deepEqual(await call({ op: "get", workspaceId: WORKSPACE }), {
    ok: false,
    code: "coder_unexpected",
  });
  fake.respond(coderReply(200, { ...workspace(), template_name: CODER_TOKEN }));
  assert.deepEqual(await call({ op: "get", workspaceId: WORKSPACE }), {
    ok: false,
    code: "coder_unexpected",
  });
});

test("cancellation destroys an in-flight response", async () => {
  const { call } = fixture();
  const abort = new AbortController();
  const { promise: closed, resolve } = deferred<void>();
  fake.respond((_req, res) => {
    res.once("close", () => resolve());
    res.write("{");
    abort.abort();
  });
  assert.deepEqual(await call({ op: "list" }, "person", abort.signal), {
    ok: false,
    code: "coder_unavailable",
  });
  await closed;
});

test("templates and non-archived versions use the requested immutable ID and show the actual active version", async () => {
  const { call } = fixture();
  fake.respond((req, res) => {
    if (req.path === "/api/v2/templates") coderReply(200, [template])(req, res);
    else if (req.path === `/api/v2/templates/${TEMPLATE}`)
      coderReply(200, template)(req, res);
    else if (req.path === `/api/v2/templates/${TEMPLATE}/versions`)
      coderReply(200, [
        version,
        { ...version, id: uuid(20), archived: true },
        { ...version, id: uuid(21), name: "v2" },
      ])(req, res);
    else assert.fail("unexpected route");
  });
  assert.deepEqual(await call({ op: "templates" }), {
    ok: true,
    op: "templates",
    templates: [
      {
        id: TEMPLATE,
        name: "template-name",
        displayName: "Template",
        description: "x".repeat(500),
        activeVersionId: VERSION,
        requireActiveVersion: true,
        deprecated: false,
      },
    ],
  });
  assert.deepEqual(await call({ op: "versions", templateId: TEMPLATE }), {
    ok: true,
    op: "versions",
    versions: [
      { id: VERSION, name: "v1", createdAt: TIME, active: true },
      { id: uuid(21), name: "v2", createdAt: TIME, active: false },
    ],
  });
});

test("E1-shaped dynamic form uses a bound owner and keeps nested current, default, options and validation", async () => {
  const { call } = fixture();
  const choices = { shared_data: '["dataset-a"]' };
  const selected = parameter("shared_data", {
    type: "list(string)",
    form_type: "multi-select",
    value: nested(choices.shared_data),
    default_value: nested("[]"),
    options: [option("dataset A", "dataset-a")],
  });
  const radio = (name: string) =>
    parameter(name, {
      type: "number",
      form_type: "radio",
      value: nested("4"),
      default_value: nested("2"),
      options: [option("Four", "4"), option("Two", "2")],
    });
  fake.respond(
    coderReply(
      200,
      form(
        radio("cpu_cores"),
        radio("memory_gb"),
        parameter("disk_gb", {
          type: "number",
          validations: [
            {
              validation_min: 50,
              validation_max: 600,
              validation_monotonic: "increasing",
              validation_regex: null,
              validation_error: CODER_CANARY,
            },
          ],
        }),
        parameter("ai_tools", {
          type: "list(string)",
          form_type: "multi-select",
        }),
        selected,
        parameter("jetbrains_ides", {
          type: "list(string)",
          form_type: "multi-select",
          value: nested(CODER_CANARY, false),
        }),
      ),
    ),
  );
  const result = await call({ op: "form", versionId: VERSION, choices });
  assert.deepEqual(
    fake.seen.map(({ method, path, body }) => [method, path, JSON.parse(body)]),
    [["POST", EVAL, { id: 0, inputs: choices, owner_id: CODER_OWNER }]],
  );
  assert.ok(result.ok && result.op === "form");
  assert.equal(result.parameters.length, 6);
  assert.deepEqual(result.parameters[0], {
    name: "cpu_cores",
    displayName: "cpu_cores",
    description: "Parameter",
    type: "number",
    formType: "radio",
    mutable: true,
    required: false,
    ephemeral: false,
    masked: false,
    order: 0,
    validation: {},
    options: [
      { name: "Four", description: "Option", value: "4" },
      { name: "Two", description: "Option", value: "2" },
    ],
    value: "4",
    default: "2",
  });
  assert.deepEqual(result.parameters[2]?.validation, {
    min: 50,
    max: 600,
    monotonic: "increasing",
  });
  assert.equal(result.parameters[4]?.value, choices.shared_data);
  assert.equal(result.parameters[4]?.default, "[]");
  assert.equal(result.parameters[5]?.value, undefined);
});

test("HTTP 200 diagnostic errors and error form types never qualify unusable values", async () => {
  const { call } = fixture();
  const secret = {
    value: nested(CODER_CANARY),
    default_value: nested(CODER_CANARY),
    options: [option("secret", CODER_CANARY)],
  };
  for (const [body, diagnostics] of [
    [
      {
        id: 0,
        diagnostics: [diagnostic],
        parameters: [parameter("hidden", secret)],
      },
      [{ severity: "error", code: "fixture.error" }],
    ],
    [
      form(parameter("hidden", { ...secret, form_type: "error", type: "" })),
      [{ severity: "error", parameter: "hidden" }],
    ],
  ] as const) {
    fake.respond(coderReply(200, body));
    assert.deepEqual(await call({ op: "form", versionId: VERSION }), {
      ok: false,
      code: "coder_form_error",
      parameters: [],
      diagnostics,
    });
    assert.deepEqual(
      await call({
        op: "form",
        versionId: VERSION,
        choices: { hidden: CODER_CANARY },
      }),
      {
        ok: false,
        code: "coder_unsupported_parameter",
      },
    );
  }
});

const requiredDiagnostic = { ...diagnostic, extra: { code: "required" } };
const validationDiagnostic = { ...diagnostic, extra: { code: "validation" } };

function editableForm(inputs: Record<string, string>) {
  const badDisk = inputs.disk === CODER_CANARY;
  const secret = {
    value: nested(CODER_CANARY),
    default_value: nested(CODER_CANARY),
    options: [option("secret", CODER_CANARY)],
  };
  return form(
    parameter("region", {
      form_type: "dropdown",
      required: true,
      options: [option("North", "north"), option("South", "south")],
      value: nested(inputs.region ?? "", inputs.region !== undefined),
      default_value: nested("", false),
      diagnostics: inputs.region === undefined ? [requiredDiagnostic] : null,
    }),
    parameter("disk", {
      type: "number",
      value: nested(inputs.disk ?? "50"),
      default_value: nested(badDisk ? CODER_CANARY : "50"),
      validations: [{ validation_min: 50 }],
      diagnostics: badDisk ? [validationDiagnostic] : null,
    }),
    parameter("masked", {
      ...secret,
      styling: { mask_input: true },
      diagnostics: inputs.region === undefined ? [validationDiagnostic] : null,
    }),
    parameter("ephemeral", { ...secret, ephemeral: true }),
    parameter("unknown", { ...secret, styling: null }),
  );
}

test("F001 required dropdown stays discoverable with its safe options and siblings", async () => {
  const { call } = fixture();
  fake.respond(coderReply(200, editableForm({})));
  const answer = await call({ op: "form", versionId: VERSION });
  assert.ok(
    !answer.ok && answer.code === "coder_form_error" && "diagnostics" in answer,
  );
  assert.deepEqual(answer.diagnostics, [
    { severity: "error", code: "required", parameter: "region" },
    { severity: "error", code: "validation", parameter: "masked" },
  ]);
  assert.deepEqual(
    answer.parameters.map(({ name, masked, value, default: def, options }) => [
      name,
      masked,
      value,
      def,
      options.map((o) => o.value),
    ]),
    [
      ["region", false, undefined, undefined, ["north", "south"]],
      ["disk", false, "50", "50", []],
      ["masked", true, undefined, undefined, []],
      ["ephemeral", true, undefined, undefined, []],
      ["unknown", true, undefined, undefined, []],
    ],
  );
  assert.equal(answer.parameters[0]?.required, true);
  assert.equal(answer.parameters[0]?.formType, "dropdown");
});

test("F002 supported choices keep diagnostics during editing and recover after correction", async () => {
  const { call } = fixture();
  fake.respond((req, res) => {
    const inputs = (JSON.parse(req.body) as { inputs: Record<string, string> })
      .inputs;
    coderReply(200, editableForm(inputs))(req, res);
  });
  const partial = await call({
    op: "form",
    versionId: VERSION,
    choices: { disk: "75" },
  });
  assert.ok(
    !partial.ok &&
      partial.code === "coder_form_error" &&
      "diagnostics" in partial,
  );
  assert.deepEqual(partial.diagnostics[0], {
    severity: "error",
    code: "required",
    parameter: "region",
  });
  assert.equal(partial.parameters[1]?.value, "75");

  const invalid = await call({
    op: "form",
    versionId: VERSION,
    choices: { region: "north", disk: CODER_CANARY },
  });
  assert.ok(
    !invalid.ok &&
      invalid.code === "coder_form_error" &&
      "diagnostics" in invalid,
  );
  assert.deepEqual(invalid.diagnostics, [
    { severity: "error", code: "validation", parameter: "disk" },
  ]);
  assert.equal(invalid.parameters[1]?.value, undefined);
  assert.equal(invalid.parameters[1]?.default, undefined);
  assert.deepEqual(invalid.parameters[1]?.validation, { min: 50 });

  for (const unsupported of ["masked", "ephemeral", "unknown", "absent"])
    assert.deepEqual(
      await call({
        op: "form",
        versionId: VERSION,
        choices: { [unsupported]: CODER_CANARY },
      }),
      {
        ok: false,
        code: "coder_unsupported_parameter",
      },
    );

  const corrected = await call({
    op: "form",
    versionId: VERSION,
    choices: { region: "north", disk: "75" },
  });
  assert.ok(corrected.ok && corrected.op === "form");
  assert.deepEqual(
    corrected.parameters.slice(0, 2).map((p) => p.value),
    ["north", "75"],
  );
  assert.deepEqual(corrected.diagnostics, []);
});

test("F002 the credential echo guard also checks controls on invalid forms", async () => {
  const { call } = fixture();
  fake.respond(
    coderReply(
      200,
      form(
        parameter("region", {
          required: true,
          form_type: "dropdown",
          value: nested("", false),
          options: [option("North", CODER_TOKEN)],
          diagnostics: [requiredDiagnostic],
        }),
      ),
    ),
  );
  assert.deepEqual(await call({ op: "form", versionId: VERSION }), {
    ok: false,
    code: "coder_unexpected",
  });
});

test("masked, unclassifiable and ephemeral definitions never expose current, default or option values", async () => {
  const { call } = fixture();
  const raw = {
    value: nested(CODER_CANARY),
    default_value: nested(CODER_CANARY),
    options: [option("secret", CODER_CANARY)],
  };
  fake.respond(
    coderReply(
      200,
      form(
        parameter("masked", { ...raw, styling: { mask_input: true } }),
        parameter("unknown", { ...raw, styling: undefined }),
        parameter("invalid-mask", { ...raw, styling: { mask_input: "false" } }),
        parameter("ephemeral", { ...raw, ephemeral: true }),
        parameter("public"),
      ),
    ),
  );
  const result = await call({ op: "form", versionId: VERSION });
  assert.ok(result.ok && result.op === "form");
  assert.deepEqual(
    result.parameters.map(({ masked, value, default: def, options }) => [
      masked,
      value,
      def,
      options,
    ]),
    [
      [true, undefined, undefined, []],
      [true, undefined, undefined, []],
      [true, undefined, undefined, []],
      [true, undefined, undefined, []],
      [false, "visible-current", "visible-default", []],
    ],
  );
  for (const name of [
    "masked",
    "unknown",
    "invalid-mask",
    "ephemeral",
    "absent",
  ])
    assert.deepEqual(
      await call({
        op: "form",
        versionId: VERSION,
        choices: { [name]: CODER_CANARY },
      }),
      { ok: false, code: "coder_unsupported_parameter" },
    );
});

test("capitalized preset payloads stay inside Coder evaluation; only classifiable public values get out", async () => {
  const { call } = fixture();
  const preset = {
    ID: PRESET,
    Name: "Small",
    Default: true,
    Description: "Preset",
    DesiredPrebuildInstances: 1,
    Icon: CODER_CANARY,
    Parameters: [
      { Name: "public", Value: "public-preset" },
      { Name: "masked", Value: CODER_CANARY },
      { Name: "missing", Value: CODER_CANARY },
      { Name: "conditionally-masked", Value: CODER_CANARY },
    ],
  };
  fake.respond((req, res) => {
    if (req.path === PRESETS) return coderReply(200, [preset])(req, res);
    assert.equal(req.path, EVAL);
    const request = JSON.parse(req.body);
    assert.equal(request.owner_id, CODER_OWNER);
    const selected = Object.hasOwn(request.inputs, "public");
    if (selected) assert.equal(request.inputs.masked, CODER_CANARY);
    coderReply(
      200,
      form(
        parameter("public", {
          value: nested(selected ? "public-preset" : "none"),
        }),
        parameter("masked", {
          styling: { mask_input: true },
          value: nested(CODER_CANARY),
        }),
        parameter("conditionally-masked", {
          styling: { mask_input: selected },
          value: nested(selected ? CODER_CANARY : "none"),
        }),
        parameter("size", { value: nested(request.inputs.size ?? "small") }),
      ),
    )(req, res);
  });
  assert.deepEqual(await call({ op: "presets", versionId: VERSION }), {
    ok: true,
    op: "presets",
    presets: [
      {
        id: PRESET,
        name: "Small",
        description: "Preset",
        default: true,
        values: [
          { name: "public", value: "public-preset" },
          { name: "masked", masked: true },
          { name: "missing", masked: true },
          { name: "conditionally-masked", masked: true },
        ],
      },
    ],
  });
  const result = await call({
    op: "form",
    versionId: VERSION,
    presetId: PRESET,
    choices: { size: "large" },
  });
  assert.ok(result.ok && result.op === "form");
  assert.deepEqual(
    result.parameters.map(({ name, value }) => [name, value]),
    [
      ["public", "public-preset"],
      ["masked", undefined],
      ["conditionally-masked", undefined],
      ["size", "large"],
    ],
  );
  assert.deepEqual(
    await call({
      op: "form",
      versionId: VERSION,
      presetId: PRESET,
      choices: { public: "override" },
    }),
    { ok: false, code: "coder_unsupported_parameter" },
  );
  assert.deepEqual(
    await call({ op: "form", versionId: VERSION, presetId: uuid(100) }),
    { ok: false, code: "coder_gone" },
  );
  fake.respond(coderReply(200, []));
  assert.deepEqual(await call({ op: "presets", versionId: VERSION }), {
    ok: true,
    op: "presets",
    presets: [],
  });
});

test("F001 preset disclosure uses unmasked baseline definitions and independently valid selected values", async () => {
  const { call } = fixture();
  const preset = {
    ID: PRESET,
    Name: "Preset",
    Default: false,
    Description: "",
    Parameters: [
      { Name: "region", Value: "north" },
      { Name: "disk", Value: CODER_CANARY },
    ],
  };
  fake.respond((req, res) => {
    if (req.path === PRESETS) return coderReply(200, [preset])(req, res);
    assert.equal(req.path, EVAL);
    const inputs = (JSON.parse(req.body) as { inputs: Record<string, string> })
      .inputs;
    coderReply(200, editableForm(inputs))(req, res);
  });
  assert.deepEqual(await call({ op: "presets", versionId: VERSION }), {
    ok: true,
    op: "presets",
    presets: [
      {
        id: PRESET,
        name: "Preset",
        description: "",
        default: false,
        values: [
          { name: "region", value: "north" },
          { name: "disk", masked: true },
        ],
      },
    ],
  });
  const selected = await call({
    op: "form",
    versionId: VERSION,
    presetId: PRESET,
  });
  assert.ok(
    !selected.ok &&
      selected.code === "coder_form_error" &&
      "parameters" in selected,
  );
  assert.equal(selected.parameters[0]?.value, "north");
  assert.equal(selected.parameters[1]?.value, undefined);
  assert.equal(selected.parameters[1]?.default, undefined);
});

test("an incomplete baseline or a failed render never qualifies a preset value", async () => {
  const { call } = fixture();
  const preset = {
    ID: PRESET,
    Name: "preset",
    Default: false,
    Description: "",
    Parameters: [{ Name: "hidden", Value: CODER_CANARY }],
  };
  const incomplete = form();
  const failed = { id: 0, parameters: [], diagnostics: [diagnostic] };
  const populated = form(
    parameter("hidden", {
      value: nested(CODER_CANARY),
      default_value: nested(CODER_CANARY),
      options: [option("hidden", CODER_CANARY)],
    }),
  );
  for (const [baseline, selected] of [
    [incomplete, populated],
    [failed, populated],
    [form(parameter("hidden")), failed],
  ] as const) {
    fake.respond((req, res) => {
      if (req.path === PRESETS) return coderReply(200, [preset])(req, res);
      const applied = Object.hasOwn(JSON.parse(req.body).inputs, "hidden");
      coderReply(200, applied ? selected : baseline)(req, res);
    });
    assert.deepEqual(await call({ op: "presets", versionId: VERSION }), {
      ok: true,
      op: "presets",
      presets: [
        {
          id: PRESET,
          name: "preset",
          description: "",
          default: false,
          values: [{ name: "hidden", masked: true }],
        },
      ],
    });
    const answer = await call({
      op: "form",
      versionId: VERSION,
      presetId: PRESET,
    });
    if (selected === failed) {
      assert.deepEqual(answer, {
        ok: false,
        code: "coder_form_error",
        parameters: [],
        diagnostics: [{ severity: "error", code: "fixture.error" }],
      });
    } else {
      assert.ok(answer.ok && answer.op === "form");
      assert.equal(answer.parameters[0]?.masked, true);
      assert.deepEqual(answer.parameters[0]?.options, []);
    }
  }
});
