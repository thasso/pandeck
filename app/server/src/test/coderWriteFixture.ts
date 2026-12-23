import assert from "node:assert/strict";
import {
  CODER_CANARY,
  CODER_OWNER,
  CODER_TOKEN,
  coderReply,
  type startCoderFake,
} from "./coderFake.ts";

export const uuid = (last: number) =>
  `d73eac01-1438-430a-a3ad-${String(last).padStart(12, "0")}`;
export const WS = uuid(1);
export const BUILD = uuid(2);
export const TEMPLATE = uuid(3);
export const SOURCE = uuid(4);
export const ACTIVE = uuid(5);
export const PRESET = uuid(6);
export const CREATED = uuid(7);
export const NEW_BUILD = uuid(8);
export const PATH = `/api/v2/workspaces/${WS}`;
export const BUILDS = `${PATH}/builds`;
export const CREATE = "/api/v2/users/me/workspaces";
export const EXTEND = `${PATH}/extend`;
const NAME_LOOKUP = `/api/v2/users/${CODER_OWNER}/workspace/new-box?include_deleted=false`;
export const PREVIOUS = `/api/v2/workspacebuilds/${BUILD}/parameters`;
const VERSIONS = `/api/v2/templates/${TEMPLATE}/versions`;
const TEMPLATE_PATH = `/api/v2/templates/${TEMPLATE}`;
const PRESETS = `/api/v2/templateversions/${ACTIVE}/presets`;
const VERSION_PATH = `/api/v2/templateversions/${ACTIVE}`;
export const evaluatePath = (id: string) =>
  `/api/v2/templateversions/${id}/dynamic-parameters/evaluate`;
const TIME = "2026-03-01T04:05:06.123456Z";
export const ZERO = "0001-01-01T00:00:00Z";
export const nested = (value: string, valid = true) => ({ value, valid });
export const diagnostic = {
  severity: "error",
  summary: CODER_CANARY,
  detail: CODER_CANARY,
  extra: { code: "fixture.error" },
};
export function parameter(
  name: string,
  value: string,
  fields: Record<string, unknown> = {},
) {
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
    value: nested(value),
    default_value: nested("default"),
    options: null,
    validations: null,
    diagnostics: null,
    icon: CODER_CANARY,
    ...fields,
  };
}
type Render = {
  id: number;
  diagnostics: (typeof diagnostic)[] | null;
  parameters: unknown[];
};
export function form(...parameters: unknown[]): Render {
  return { id: 0, diagnostics: null, parameters };
}
export function topError(): Render {
  return { id: 0, diagnostics: [diagnostic], parameters: [] };
}
export function workspace(id = WS, ownerId = CODER_OWNER) {
  return {
    id,
    owner_id: ownerId,
    owner_name: CODER_CANARY,
    name: "old-box",
    template_id: TEMPLATE,
    template_name: "template",
    template_display_name: "Fixture Template",
    outdated: false,
    dormant_at: null as string | null,
    automatic_updates: "never",
    template_require_active_version: false,
    latest_build: {
      id: BUILD,
      workspace_id: id,
      workspace_owner_id: ownerId,
      build_number: 7,
      status: "running",
      transition: "start",
      template_version_id: SOURCE,
      template_version_name: "source",
      created_at: TIME,
      deadline: "2099-01-01T01:00:00.123456Z",
      max_deadline: ZERO,
      resources: [
        {
          agents: [
            {
              scripts: [CODER_CANARY],
              environment_variables: { TOKEN: CODER_CANARY },
            },
          ],
          metadata: [CODER_CANARY],
        },
      ],
      job: { error: CODER_CANARY },
    },
  };
}
export function queued(
  transition: string,
  workspaceId = WS,
  ownerId = CODER_OWNER,
) {
  return {
    ...workspace(workspaceId, ownerId).latest_build,
    id: NEW_BUILD,
    build_number: 8,
    status: "pending",
    transition,
  };
}
export function created() {
  return {
    ...workspace(CREATED),
    name: "new-box",
    latest_build: queued("start", CREATED),
  };
}

export function serveCoderWrites(
  fake: Awaited<ReturnType<typeof startCoderFake>>,
) {
  const row = workspace();
  const template = {
    id: TEMPLATE,
    name: "template",
    display_name: "Fixture template",
    description: "",
    active_version_id: ACTIVE,
    require_active_version: false,
    deprecated: false,
  };
  const versions = [
    {
      id: ACTIVE,
      name: "active",
      template_id: TEMPLATE,
      archived: false,
      created_at: TIME,
      readme: CODER_CANARY,
    },
    {
      id: SOURCE,
      name: "source",
      template_id: TEMPLATE,
      archived: false,
      created_at: TIME,
      readme: CODER_CANARY,
    },
  ];
  const previous = [
    { name: "disk", value: "100" },
    { name: "immutable", value: "keep" },
    { name: "one-off", value: "past" },
    { name: "obsolete", value: "old" },
  ];
  const identity = {
    id: CODER_OWNER,
    username: "fixture-owner",
    email: CODER_CANARY,
  };
  const choice = (
    values: Record<string, string>,
    name: string,
    fallback: string,
  ) => values[name] ?? fallback;
  const evaluate = (version: string, values: Record<string, string>) =>
    form(
      parameter("immutable", choice(values, "immutable", "keep"), {
        mutable: false,
        order: 3,
      }),
      parameter("disk", choice(values, "disk", "80"), {
        type: "number",
        order: 1,
        default_value: nested("80"),
        validations: [
          {
            validation_monotonic: "increasing",
            validation_error: CODER_CANARY,
          },
        ],
      }),
      parameter("one-off", choice(values, "one-off", "reset"), {
        ephemeral: true,
        order: 2,
      }),
      version === SOURCE
        ? parameter("obsolete", choice(values, "obsolete", "retired"))
        : parameter("added", choice(values, "added", "new"), {
            default_value: nested("new"),
            order: 4,
          }),
    );
  const state = {
    row,
    workspaceStatus: 200,
    template,
    versions,
    previous,
    identity,
    taken: false,
    evaluate,
    presets: [] as unknown[],
    onWrite: ((req, res) => {
      if (req.path === CREATE) return coderReply(201, created())(req, res);
      if (req.path === EXTEND)
        return coderReply(200, { message: CODER_CANARY })(req, res);
      const body = JSON.parse(req.body) as { transition: string };
      coderReply(201, queued(body.transition))(req, res);
    }) as Parameters<typeof fake.respond>[0],
  };
  fake.respond((req, res) => {
    assert.equal(req.host, "coder.example.test:8443");
    assert.equal(req.servername, "coder.example.test");
    assert.equal(req.token, CODER_TOKEN);
    assert.equal(req.authorization, undefined);
    switch (`${req.method} ${req.path}`) {
      case `POST ${BUILDS}`:
      case `POST ${CREATE}`:
      case `PUT ${EXTEND}`:
        return state.onWrite(req, res);
      case `GET ${PATH}`:
        return coderReply(state.workspaceStatus, state.row)(req, res);
      case `GET ${TEMPLATE_PATH}`:
        return coderReply(200, state.template)(req, res);
      case `GET ${VERSIONS}`:
        return coderReply(200, state.versions)(req, res);
      case `GET ${VERSION_PATH}`:
        return coderReply(200, state.versions[0])(req, res);
      case `GET ${PREVIOUS}`:
        return coderReply(200, state.previous)(req, res);
      case `GET ${PRESETS}`:
        return coderReply(200, state.presets)(req, res);
      case `GET ${NAME_LOOKUP}`:
        return state.taken
          ? coderReply(200, { ...state.row, id: CREATED, name: "New-Box" })(
              req,
              res,
            )
          : coderReply(404, { message: CODER_CANARY })(req, res);
      case "GET /api/v2/users/me":
        return coderReply(200, state.identity)(req, res);
      case `POST ${evaluatePath(ACTIVE)}`:
      case `POST ${evaluatePath(SOURCE)}`: {
        const body = JSON.parse(req.body) as {
          id: number;
          owner_id: string;
          inputs: Record<string, string>;
        };
        assert.equal(body.id, 0);
        assert.equal(body.owner_id, CODER_OWNER);
        const version = req.path === evaluatePath(ACTIVE) ? ACTIVE : SOURCE;
        return coderReply(200, state.evaluate(version, body.inputs))(req, res);
      }
      default:
        assert.fail(`Unallowlisted request: ${req.method} ${req.path}`);
    }
  });
  return state;
}
