// @vitest-environment jsdom
import type {
  CoderFailureCode,
  CoderParameter,
  CoderProposal,
  CoderWorkspace,
  GatewayUiCoderConnection,
} from "@assistant/shared/gatewayUi";
import { act } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { ready } from "../lib/loadState.ts";
import { mount } from "../test/mount.tsx";
import { GatewayCoder } from "./GatewayCoder.tsx";

const WS = "a0000000-0000-4000-8000-000000000001";
const TEMPLATE = "a0000000-0000-4000-8000-000000000002";
const CURRENT = "a0000000-0000-4000-8000-000000000003";
const ACTIVE = "a0000000-0000-4000-8000-000000000004";
const PRESET = "a0000000-0000-4000-8000-000000000005";
const BUILD = "a0000000-0000-4000-8000-000000000006";
const NAME = "fixture-box";
const ORIGIN = "https://coder.example.test";
const TOKEN = "fixture-credential-DO-NOT-RENDER";
const RAW = "fixture-raw-diagnostic-DO-NOT-RENDER";
const DATE = "2099-01-01T04:05:06Z";
const connection: GatewayUiCoderConnection = {
  configured: true,
  username: "fixture-owner",
};
const PROJECT = {
  id: TEMPLATE,
  name: "lab",
  displayName: "Lab template",
  description: "Synthetic template",
  activeVersionId: ACTIVE,
  requireActiveVersion: false,
  deprecated: false,
};
const VERSIONS = [
  { id: CURRENT, name: "old", active: false, createdAt: DATE },
  { id: ACTIVE, name: "new", active: true, createdAt: DATE },
] as const;
const BINDING = {
  v: 1 as const,
  deploymentUrl: ORIGIN,
  coderUserId: "a0000000-0000-4000-8000-000000000008",
  coderUsername: "fixture-owner",
};
const TARGET = {
  workspaceId: WS,
  workspaceName: NAME,
  latestBuildId: BUILD,
  status: "running" as const,
};
const DELETE = {
  ...BINDING,
  ...TARGET,
  operation: "delete",
  impact: "delete",
  templateName: "lab",
} satisfies CoderProposal;
const STOP = {
  ...BINDING,
  ...TARGET,
  operation: "stop",
  impact: "stop",
} satisfies CoderProposal;
const undisplayed = {
  name: "motd",
  displayName: "Message of the day",
  masked: false,
  value: null,
};
const empty = {
  name: "empty",
  displayName: "Empty default",
  masked: false,
  value: "",
};
const hidden = {
  name: "secret",
  displayName: "Access value",
  masked: true,
  value: null,
};
const CREATED = {
  ...BINDING,
  operation: "create",
  impact: "create_start",
  name: "fresh-box",
  templateId: TEMPLATE,
  templateName: "lab",
  versionId: ACTIVE,
  versionName: "new",
  presetId: PRESET,
  presetName: "Core tools",
  choices: [
    { name: "tools", value: '["git","shell"]' },
    { name: "region", value: "test" },
  ],
  effective: [
    {
      name: "tools",
      displayName: "Tools",
      source: "choice",
      masked: false,
      value: '["git","shell"]',
    },
    {
      name: "region",
      displayName: "Region",
      source: "choice",
      masked: false,
      value: "test",
    },
    { ...hidden, source: "preset" },
    { ...undisplayed, source: "default" },
    { ...empty, source: "default" },
  ],
} satisfies CoderProposal;

function renderWorkspace(
  workspace: Partial<CoderWorkspace> = {},
): CoderWorkspace {
  return {
    id: WS,
    name: NAME,
    templateId: TEMPLATE,
    templateName: "lab",
    templateDisplayName: "Lab template",
    outdated: false,
    dormant: false,
    automaticUpdates: "never",
    requireActiveVersion: false,
    latestBuild: {
      id: BUILD,
      number: 7,
      transition: "start",
      status: "running",
      versionId: CURRENT,
      versionName: "old",
      createdAt: DATE,
      deadline: DATE,
    },
    ...workspace,
  };
}
function field(
  name: string,
  value?: string,
  props: Partial<CoderParameter> = {},
): CoderParameter {
  return {
    name: name.toLowerCase(),
    displayName: name,
    description: "",
    type: "string",
    formType: "input",
    mutable: true,
    required: false,
    ephemeral: false,
    masked: false,
    order: 0,
    options: [],
    validation: {},
    ...(value === undefined ? {} : { value }),
    ...props,
  };
}
const json = (body: object, status = 200) => Response.json(body, { status });
const ok = (op: string, rest: object = {}) => json({ ok: true, op, ...rest });
const queued = (proposal: CoderProposal) =>
  ok("apply", {
    operation: proposal.operation,
    impact: proposal.impact,
    workspaceId: WS,
    workspaceName:
      proposal.operation === "create" ? proposal.name : proposal.workspaceName,
    outcome: "queued",
    build: {
      id: BUILD,
      number: 8,
      status: "pending",
      transition:
        proposal.impact === "delete"
          ? "delete"
          : proposal.impact === "restart_active" || proposal.impact === "stop"
            ? "stop"
            : "start",
    },
  });
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

type Call = {
  path: string;
  body: Record<string, unknown> | undefined;
  options: RequestInit;
};
function route(
  workspace: CoderWorkspace,
  handler: (call: Call) => Response | Promise<Response> | undefined = () =>
    undefined,
) {
  const calls: Call[] = [];
  const server = vi.fn(async (path: string, options: RequestInit = {}) => {
    const body =
      typeof options.body === "string"
        ? (JSON.parse(options.body) as Record<string, unknown>)
        : undefined;
    const call = { path, options, body };
    calls.push(call);
    const response = handler(call);
    if (response) return response;
    if (path === "/api/coder/workspaces")
      return ok("list", {
        workspaces: [
          workspace,
          {
            ...workspace,
            id: TEMPLATE,
            name: "other-box",
            templateDisplayName: "Other template",
          },
        ],
        truncated: false,
      });
    if (path === `/api/coder/workspaces/${WS}`) return ok("get", { workspace });
    if (path === "/api/coder/templates")
      return ok("templates", { templates: [PROJECT] });
    if (path === `/api/coder/templates/${TEMPLATE}/versions`)
      return ok("versions", { versions: VERSIONS });
    if (path === `/api/coder/versions/${ACTIVE}/presets`)
      return ok("presets", {
        presets: [
          {
            id: PRESET,
            name: "Core tools",
            description: "",
            default: false,
            values: [{ name: "secret", masked: true }],
          },
        ],
      });
    throw new Error(`Unexpected test request: ${path}`);
  });
  vi.stubGlobal("fetch", server);
  return {
    calls,
    matching: (suffix: string) =>
      calls.filter(({ path }) => path.endsWith(suffix)),
  };
}

const text = () => document.body.textContent ?? "";
function button(label: string, within = document.body) {
  const found = [...within.querySelectorAll("button")].find(
    (item) =>
      item.textContent?.trim() === label ||
      item.getAttribute("aria-label") === label,
  );
  expect(found, label).toBeDefined();
  return found!;
}
function input(label: string) {
  const found = [...document.querySelectorAll("label")].find(
    (labelNode) => labelNode.textContent?.trim() === label,
  )?.control;
  expect(found, label).not.toBeNull();
  expect(found, label).toBeDefined();
  return found as HTMLInputElement;
}
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!;
function proposalFact(label: string) {
  return [...dialog().querySelectorAll("dt")].find(
    (term) => term.textContent === label,
  )?.nextElementSibling?.textContent;
}
const click = (label: string, within = document.body) =>
  act(async () => button(label, within).click());
async function type(
  input: HTMLInputElement | HTMLTextAreaElement,
  value: string,
) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      input instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype,
      "value",
    )!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function select(id: string, value: string) {
  await act(async () => {
    const item = document.getElementById(id) as HTMLSelectElement;
    item.value = value;
    item.dispatchEvent(new Event("change", { bubbles: true }));
  });
}
const tick = () => act(async () => vi.advanceTimersByTimeAsync(250));
const flush = () => act(async () => {});
function page(status: GatewayUiCoderConnection | null = connection) {
  vi.useFakeTimers();
  mount(<GatewayCoder status={ready(status)} reloadStatus={vi.fn()} />);
}
afterEach(() => {
  if (text().includes(TOKEN) || text().includes(RAW))
    throw new Error("Coder page displayed a secret or raw diagnostic");
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

test("deletion shows the exact target and disk warning, requires the case-sensitive name, and never resends an ambiguous apply", async () => {
  const applying = deferred<Response>();
  const preparing = deferred<Response>();
  const requests = route(renderWorkspace(), ({ path }) => {
    if (path.endsWith("/prepare")) return preparing.promise;
    if (path.endsWith("/apply")) return applying.promise;
    return undefined;
  });
  page();
  await flush();
  expect(text()).toContain("other-box");
  await click(`Inspect ${NAME}`);
  await click("Review deletion");
  expect(button("Back to workspaces").disabled).toBe(true);
  expect(button("Review deletion").disabled).toBe(true);
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  await act(async () => preparing.resolve(ok("prepare", { proposal: DELETE })));
  expect(requests.matching("/prepare")[0]?.body).toEqual({
    operation: "delete",
    workspaceId: WS,
  });
  expect(requests.matching("/apply")).toHaveLength(0);
  expect(dialog().textContent).toContain(
    "Deleting destroys this workspace and its disk. Files on it cannot be recovered.",
  );
  expect(dialog().textContent).toContain(
    `fixture-owner (${BINDING.coderUserId})`,
  );
  expect(dialog().textContent).toContain(`${NAME} (${WS})`);
  const confirm = button("Delete workspace", dialog());
  expect(confirm.disabled).toBe(true);
  const typed = input(`Type ${NAME} to confirm`);
  for (const wrong of [NAME.toUpperCase(), `${NAME} `]) {
    await type(typed, wrong);
    expect(confirm.disabled).toBe(true);
  }
  await type(typed, NAME);
  await act(async () => {
    confirm.click();
    confirm.click();
  });
  expect(confirm.disabled).toBe(true);
  expect(requests.matching("/apply")).toHaveLength(1);
  expect(requests.matching("/apply")[0]?.body).toEqual({
    proposal: DELETE,
    expectedName: NAME,
  });
  expect(requests.matching("/apply")[0]?.options).toMatchObject({
    credentials: "same-origin",
    headers: { "x-gateway-ui": "1" },
  });
  await act(async () => {
    applying.resolve(
      json(
        {
          ok: false,
          code: "coder_unavailable",
          effects: "possible",
          diagnostic: RAW,
        },
        503,
      ),
    );
  });
  expect(text()).toContain(
    "Coder may have accepted this. Check the workspace before trying again.",
  );
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(requests.matching("/apply")).toHaveLength(1);
  expect(requests.matching("/workspaces")).toHaveLength(2);
});

test("creation retains correctable structured errors, evaluates presets and dynamic multi-select choices, and confirms the displayed proposal", async () => {
  const requests = route(renderWorkspace(), ({ path, body }) => {
    if (path.endsWith("/form")) {
      const { tools, region } = (body?.choices ?? {}) as Record<string, string>;
      const parameters = [
        field("Tools", tools ?? '["git"]', {
          type: "list(string)",
          formType: "multi-select",
          options: [
            { name: "Git", value: "git", description: "" },
            { name: "Shell", value: "shell", description: "" },
          ],
        }),
        field("Access value", undefined, { name: "secret", masked: true }),
        ...(tools ? [field("Region", region, { required: true })] : []),
      ];
      return region
        ? ok("form", { parameters, diagnostics: [] })
        : json(
            {
              ok: false,
              code: "coder_form_error",
              parameters,
              diagnostics: [
                {
                  severity: "error",
                  parameter: tools ? "region" : "tools",
                  summary: RAW,
                  detail: RAW,
                },
              ],
            },
            422,
          );
    }
    if (path.endsWith("/prepare")) return ok("prepare", { proposal: CREATED });
    if (path.endsWith("/apply")) return queued(CREATED);
    return undefined;
  });
  page();
  await flush();
  await click("New workspace");
  await type(input("Workspace name"), "fresh-box");
  await select("coder-template", TEMPLATE);
  await select("coder-preset", PRESET);
  await tick();
  expect(text()).toContain("Coder could not evaluate Tools.");
  expect(text()).toContain("Hidden value.");
  expect(button("Review creation").disabled).toBe(true);
  const checkbox = [
    ...document.querySelectorAll<HTMLElement>('[role="checkbox"]'),
  ].find(
    (item) =>
      document.getElementById(item.getAttribute("aria-labelledby") ?? "")
        ?.textContent === "Shell",
  );
  expect(checkbox).toBeDefined();
  await act(async () => checkbox!.click());
  await tick();
  expect(text()).toContain("Coder could not evaluate Region.");
  expect(requests.matching("/form").at(-1)?.body).toEqual({
    presetId: PRESET,
    choices: { tools: '["git","shell"]' },
  });
  await type(input("Region"), "test");
  await tick();
  await click("Review creation");
  expect(requests.matching("/prepare").at(-1)?.body).toEqual({
    operation: "create",
    name: "fresh-box",
    versionId: ACTIVE,
    presetId: PRESET,
    choices: { tools: '["git","shell"]', region: "test" },
  });
  expect(dialog().textContent).toContain("Core tools");
  expect(proposalFact("Choice: tools")).toBe('["git","shell"]');
  expect(proposalFact("Access value (secret, preset)")).toBe("Hidden");
  expect(proposalFact("Empty default (empty, default)")).toBe(
    '"" (empty string)',
  );
  expect(proposalFact("Message of the day (motd, default)")).toBe(
    "No value shown",
  );
  expect(requests.matching("/apply")).toHaveLength(0);
  await click("Create workspace", dialog());
  expect(requests.matching("/apply")[0]?.body).toEqual({ proposal: CREATED });
  expect(text()).toContain(
    "Creation of fresh-box queued (build #8). Check that it started.",
  );
});

test("configure opens current build values, locks carried immutable and masked fields, and ignores stale evaluations", async () => {
  const config = {
    status: "running",
    fromVersion: VERSIONS[0],
    toVersion: VERSIONS[1],
    activeVersionId: ACTIVE,
    added: [
      {
        name: "new-frozen",
        displayName: "New immutable",
        value: "initial",
        masked: false,
      },
    ],
    removed: [],
    problems: [],
    diagnostics: [],
  };
  const stale = deferred<Response>();
  const live = deferred<Response>();
  const CONFIG = {
    ...BINDING,
    ...TARGET,
    operation: "configure",
    impact: "restart_active",
    templateId: TEMPLATE,
    fromVersion: { id: CURRENT, name: "old" },
    toVersion: { id: ACTIVE, name: "new" },
    activeVersionId: ACTIVE,
    changes: [
      { name: "disk", displayName: "Disk", from: "100", to: "140" },
      {
        name: "new-frozen",
        displayName: "New immutable",
        from: null,
        to: "first-setting",
      },
    ],
    added: [hidden, undisplayed, empty],
    removed: [],
  } satisfies CoderProposal;
  const parameters = (disk: string, initial = "initial") => [
    field("Disk", disk, {
      type: "number",
      default: "50",
      validation: { min: 50, max: 200, monotonic: "increasing" },
    }),
    field("Pinned", "carried", { mutable: false }),
    field("New immutable", initial, { name: "new-frozen", mutable: false }),
    field("Private", undefined, { masked: true }),
    field("Temporary", undefined, { masked: true, ephemeral: true }),
  ];
  const requests = route(renderWorkspace(), ({ path, body }) => {
    if (path.endsWith("/config")) {
      const { disk, "new-frozen": initial } = (body?.changes ?? {}) as Record<
        string,
        string
      >;
      if (disk === "120") return stale.promise;
      if (disk === "140" && initial === undefined) return live.promise;
      return ok("config", {
        ...config,
        parameters: parameters(disk ?? "100", initial),
      });
    }
    if (path.endsWith("/prepare")) return ok("prepare", { proposal: CONFIG });
    if (path.endsWith("/apply")) return queued(CONFIG);
    return undefined;
  });
  page();
  await flush();
  await click(`Inspect ${NAME}`);
  await click("Configure");
  await tick();
  const disk = input("Disk");
  expect(disk.value).toBe("100");
  expect(input("New immutable").disabled).toBe(false);
  expect(text()).toContain("Fixed for this workspace.");
  expect(text()).toContain("Can only increase from its current value");
  expect(text()).toContain("Hidden value.");
  expect(text()).toContain("Temporary value.");
  await type(disk, "120");
  await tick();
  await type(disk, "140");
  await tick();
  expect(button("Review configuration").disabled).toBe(true);
  await act(async () =>
    live.resolve(ok("config", { ...config, parameters: parameters("140") })),
  );
  await act(async () =>
    stale.resolve(
      ok("config", {
        ...config,
        parameters: parameters("120"),
        problems: [{ code: "coder_monotonic", parameter: "disk" }],
      }),
    ),
  );
  expect(disk.value).toBe("140");
  expect(button("Review configuration").disabled).toBe(false);
  await type(input("New immutable"), "first-setting");
  await tick();
  await click("Review configuration");
  expect(requests.matching("/prepare")[0]?.body).toEqual({
    operation: "configure",
    workspaceId: WS,
    versionId: ACTIVE,
    changes: { disk: "140", "new-frozen": "first-setting" },
  });
  for (const phrase of [
    '"100" → "140"',
    "ends running work",
    "not pinned",
    "may stay stopped",
  ])
    expect(dialog().textContent).toContain(phrase);
  expect(proposalFact("Change: New immutable (new-frozen)")).toBe(
    'No previous value → "first-setting"',
  );
  expect(proposalFact("Added: Access value (secret)")).toBe("Hidden");
  expect(proposalFact("Added: Empty default (empty)")).toBe(
    '"" (empty string)',
  );
  expect(proposalFact("Added: Message of the day (motd)")).toBe(
    "No value shown",
  );
  await click("Apply configuration", dialog());
  expect(requests.matching("/apply")[0]?.body).toEqual({ proposal: CONFIG });
  expect(text()).toContain(
    "only after the stop succeeds; check that it started.",
  );
});

const editorVersion = {
  status: "running",
  fromVersion: VERSIONS[0],
  toVersion: VERSIONS[1],
  activeVersionId: ACTIVE,
  added: [],
  removed: [],
  problems: [],
};

async function openEditor(operation: "create" | "configure") {
  page();
  await flush();
  if (operation === "configure") {
    await click(`Inspect ${NAME}`);
    await click("Configure");
  } else {
    await click("New workspace");
    await type(input("Workspace name"), "fresh-box");
    await select("coder-template", TEMPLATE);
  }
  await tick();
}

test.each<{
  operation: "create" | "configure";
  code: CoderFailureCode | "signed_out";
  effects?: "none" | "possible";
  status: number;
  keepDraft: boolean;
  message: string;
}>([
  {
    operation: "create",
    code: "coder_name_taken",
    effects: "none",
    status: 409,
    keepDraft: true,
    message: "You already have a workspace with that name.",
  },
  {
    operation: "configure",
    code: "coder_busy",
    effects: "none",
    status: 409,
    keepDraft: true,
    message: "Another Coder change is in progress.",
  },
  {
    operation: "configure",
    code: "coder_changed",
    effects: "none",
    status: 409,
    keepDraft: true,
    message: "Coder changed since you reviewed the proposal.",
  },
  {
    operation: "configure",
    code: "coder_form_error",
    effects: "none",
    status: 422,
    keepDraft: true,
    message: "Check the fields below.",
  },
  {
    operation: "create",
    code: "coder_name_taken",
    status: 409,
    keepDraft: false,
    message:
      "Coder may have accepted this. Check the workspace before trying again.",
  },
  {
    operation: "configure",
    code: "coder_unavailable",
    effects: "possible",
    status: 503,
    keepDraft: false,
    message:
      "Coder may have accepted this. Check the workspace before trying again.",
  },
  {
    operation: "create",
    code: "coder_reconnect",
    effects: "none",
    status: 409,
    keepDraft: false,
    message: "Reconnect your Coder account to continue.",
  },
  {
    operation: "configure",
    code: "signed_out",
    status: 401,
    keepDraft: false,
    message: "Your gateway session ended.",
  },
])(
  "$operation apply: $code ($effects) keeps draft: $keepDraft",
  async ({ operation, code, effects, status, keepDraft, message }) => {
    const creating = operation === "create";
    const editorOp = creating ? "form" : "config";
    const review = creating ? "Review creation" : "Review configuration";
    const apply = creating ? "Create workspace" : "Apply configuration";
    const choicesKey = creating ? "choices" : "changes";
    const prepareBody = (region: string, name: string) =>
      creating
        ? {
            operation,
            versionId: ACTIVE,
            name,
            presetId: PRESET,
            choices: { region },
          }
        : {
            operation,
            versionId: ACTIVE,
            workspaceId: WS,
            changes: { region },
          };
    const proposalFor = (region: string, name: string): CoderProposal => {
      const choice = { name: "region", value: region };
      return creating
        ? {
            ...CREATED,
            name,
            choices: [choice],
            effective: [
              {
                ...choice,
                displayName: "Region",
                masked: false,
                source: "choice",
              },
            ],
          }
        : {
            ...BINDING,
            ...TARGET,
            operation,
            templateId: TEMPLATE,
            impact: "restart_active",
            fromVersion: { id: CURRENT, name: "old" },
            toVersion: { id: ACTIVE, name: "new" },
            activeVersionId: ACTIVE,
            changes: [
              {
                name: "region",
                displayName: "Region",
                from: "original",
                to: region,
              },
            ],
            added: [],
            removed: [],
          };
    };
    const first = proposalFor("draft-region", "fresh-box");
    const next = proposalFor("revised-region", "revised-box");
    const requests = route(renderWorkspace(), ({ path, body }) => {
      const choices = body?.[choicesKey] as Record<string, string> | undefined;
      if (path.endsWith(`/${editorOp}`))
        return ok(editorOp, {
          ...(creating ? {} : editorVersion),
          parameters: [field("Region", choices?.region ?? "original")],
          diagnostics: [],
        });
      if (path.endsWith("/prepare"))
        return ok("prepare", {
          proposal: choices?.region === "draft-region" ? first : next,
        });
      if (path.endsWith("/apply")) {
        if (requests.matching("/apply").length > 1) return queued(next);
        return json(
          code === "signed_out"
            ? { error: code }
            : { ok: false, code, effects },
          status,
        );
      }
      return undefined;
    });
    await openEditor(operation);
    if (creating) {
      await select("coder-preset", PRESET);
      await tick();
    }
    await type(input("Region"), "draft-region");
    await tick();
    await click(review);
    expect(requests.matching("/prepare").map(({ body }) => body)).toEqual([
      prepareBody("draft-region", "fresh-box"),
    ]);
    expect(requests.matching("/apply")).toHaveLength(0);
    const staleConfirm = button(apply, dialog());
    await act(async () => staleConfirm.click());
    expect(text()).toContain(message);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await act(async () => staleConfirm.click());
    await tick();
    expect(requests.matching("/apply").map(({ body }) => body)).toEqual([
      { proposal: first },
    ]);
    expect(requests.matching("/prepare")).toHaveLength(1);
    if (!keepDraft) {
      expect(document.querySelector("#coder-version")).toBeNull();
      expect(button("New workspace")).toBeDefined();
      expect(requests.matching("/workspaces")).toHaveLength(2);
      return;
    }

    expect(input("Region").value).toBe("draft-region");
    expect(input("Region").disabled).toBe(false);
    expect(button("Back to workspaces").disabled).toBe(false);
    expect(input("Version").value).toBe(ACTIVE);
    if (creating) {
      expect(input("Workspace name").value).toBe("fresh-box");
      expect(input("Template").value).toBe(TEMPLATE);
      expect(input("Preset").value).toBe(PRESET);
      await type(input("Workspace name"), "revised-box");
    }
    await type(input("Region"), "revised-region");
    await tick();
    await click(review);
    expect(requests.matching("/prepare").map(({ body }) => body)).toEqual([
      prepareBody("draft-region", "fresh-box"),
      prepareBody("revised-region", "revised-box"),
    ]);
    expect(dialog().textContent).toContain("revised-region");
    expect(dialog().textContent).not.toContain("draft-region");
    await act(async () => staleConfirm.click());
    expect(requests.matching("/apply")).toHaveLength(1);
    await click(apply, dialog());
    expect(requests.matching("/apply").map(({ body }) => body)).toEqual([
      { proposal: first },
      { proposal: next },
    ]);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(button("New workspace")).toBeDefined();
  },
);

test.each(["create", "configure"] as const)(
  "%s can remove one obsolete edit without rolling back the parent or unrelated choices",
  async (operation) => {
    const create = operation === "create";
    const op = create ? "form" : "config";
    const review = create ? "Review creation" : "Review configuration";
    const requestBody = (choices: Record<string, string>) =>
      create ? { choices } : { versionId: ACTIVE, changes: choices };
    const late = deferred<Response>();
    const recovered = deferred<Response>();
    const kept = { gpu: "false", region: "keep-region" };
    const proposal: CoderProposal = create
      ? {
          ...CREATED,
          presetId: null,
          presetName: null,
          choices: Object.entries(kept).map(([name, value]) => ({
            name,
            value,
          })),
          effective: [
            {
              name: "gpu",
              displayName: "GPU",
              value: kept.gpu,
              masked: false,
              source: "choice",
            },
            {
              name: "region",
              displayName: "Region",
              value: kept.region,
              masked: false,
              source: "choice",
            },
          ],
        }
      : {
          ...BINDING,
          ...TARGET,
          operation,
          impact: "restart_active",
          templateId: TEMPLATE,
          fromVersion: { id: CURRENT, name: "old" },
          toVersion: { id: ACTIVE, name: "new" },
          activeVersionId: ACTIVE,
          added: [],
          removed: [],
          changes: [
            {
              name: "region",
              displayName: "Region",
              from: "old",
              to: kept.region,
            },
          ],
        };
    const answer = (choices: Record<string, string>) =>
      ok(op, {
        ...(create ? {} : editorVersion),
        parameters: [
          field("GPU", choices.gpu ?? "false", { type: "bool" }),
          ...(choices.gpu === "true"
            ? [
                field("GPU type", choices.gpu_type ?? "small", {
                  name: "gpu_type",
                }),
              ]
            : []),
          field("Region", choices.region ?? "old"),
        ],
        diagnostics: [],
      });
    const requests = route(renderWorkspace(), ({ path, body }) => {
      if (path.endsWith(`/${op}`)) {
        const choices = body?.[create ? "choices" : "changes"] as Record<
          string,
          string
        >;
        if (choices.gpu === "true" && choices.gpu_type === "second-large")
          return late.promise;
        if (choices.gpu === "false" && choices.gpu_type)
          return json({ ok: false, code: "coder_unsupported_parameter" }, 422);
        if (choices.gpu === "false") return recovered.promise;
        return answer(choices);
      }
      if (path.endsWith("/prepare")) return ok("prepare", { proposal });
      if (path.endsWith("/apply")) return queued(proposal);
      return undefined;
    });
    await openEditor(operation);
    await type(input("Region"), "keep-region");
    await select(input("GPU").id, "0");
    await tick();
    await type(input("GPU type"), "first-large");
    await tick();
    expect(button(review).disabled).toBe(false);
    await type(input("GPU type"), "second-large");
    await tick();
    expect(button(review).disabled).toBe(true);
    await select(input("GPU").id, "1");
    await tick();
    expect(requests.matching(`/${op}`).at(-1)?.body).toEqual(
      requestBody({
        gpu: "false",
        gpu_type: "second-large",
        region: "keep-region",
      }),
    );
    expect(text()).toContain("One of these choices is no longer available");
    expect(text()).not.toContain("second-large");
    await act(async () =>
      late.resolve(
        answer({
          gpu: "true",
          gpu_type: "second-large",
          region: "keep-region",
        }),
      ),
    );
    expect(button(review).disabled).toBe(true);
    await click("Remove edit for GPU type");
    await tick();
    expect(requests.matching(`/${op}`).at(-1)?.body).toEqual(requestBody(kept));
    expect(button(review).disabled).toBe(true);
    await click(review);
    expect(requests.matching("/prepare")).toHaveLength(0);
    await act(async () => recovered.resolve(answer(kept)));
    expect(input("Region").value).toBe("keep-region");
    expect(input("GPU").value).toBe("1");
    expect(text()).not.toContain("GPU type");
    await click(review);
    expect(requests.matching("/prepare").map(({ body }) => body)).toEqual([
      create
        ? { operation, name: "fresh-box", versionId: ACTIVE, choices: kept }
        : { operation, workspaceId: WS, versionId: ACTIVE, changes: kept },
    ]);
    expect(dialog().textContent).toContain("keep-region");
    expect(dialog().textContent).not.toContain("second-large");
    expect(requests.matching("/apply")).toHaveLength(0);
    await click(create ? "Create workspace" : "Apply configuration", dialog());
    expect(requests.matching("/apply").map(({ body }) => body)).toEqual([
      { proposal },
    ]);
  },
);

test.each(["create", "configure"] as const)(
  "%s rejects control characters in a plain textarea locally but encodes a list by lines",
  async (operation) => {
    const create = operation === "create";
    const op = create ? "form" : "config";
    const review = create ? "Review creation" : "Review configuration";
    const requests = route(renderWorkspace(), ({ path, body }) => {
      if (!path.endsWith(`/${op}`)) return undefined;
      const { note, packages } = (body?.[create ? "choices" : "changes"] ??
        {}) as Record<string, string>;
      const rejected = note !== undefined && /\p{Cc}/u.test(note);
      if (rejected && !create)
        return json({ ok: false, code: "coder_unsupported_parameter" }, 422);
      return ok(op, {
        ...(create ? {} : editorVersion),
        parameters: [
          field("Note", rejected ? undefined : (note ?? "original"), {
            formType: "textarea",
          }),
          field("Packages", packages ?? "[]", {
            type: "list(string)",
            formType: "textarea",
          }),
        ],
        diagnostics: [],
      });
    });
    await openEditor(operation);
    await type(input("Packages"), "git\n\nshell");
    await tick();
    const priorCalls = requests.matching(`/${op}`).length;
    const note = input("Note");
    for (const invalid of [
      "keep\nseparate",
      "keep\tseparate",
      "keep\u0085separate",
    ]) {
      await type(note, invalid);
      await tick();
      expect(requests.matching(`/${op}`)).toHaveLength(priorCalls);
      expect(note.value).toBe(invalid);
      expect(note.getAttribute("aria-invalid")).toBe("true");
      const describedBy = note
        .getAttribute("aria-describedby")!
        .split(" ")
        .map((id) => document.getElementById(id)?.textContent)
        .join(" ");
      expect(describedBy).toContain(
        "Use a single line without control characters.",
      );
      expect(button(review).disabled).toBe(true);
      await click(review);
      expect(requests.matching("/prepare")).toHaveLength(0);
    }
    await type(note, "one line");
    expect(note.getAttribute("aria-invalid")).not.toBe("true");
    expect(button(review).disabled).toBe(true);
    await tick();
    const kept = { note: "one line", packages: '["git","","shell"]' };
    expect(requests.matching(`/${op}`).at(-1)?.body).toEqual(
      create ? { choices: kept } : { versionId: ACTIVE, changes: kept },
    );
    expect(input("Packages").value).toBe("git\n\nshell");
    expect(button(review).disabled).toBe(false);
  },
);

test("a forced active-version update on a stopped workspace goes through explicit Configure, never direct Start", async () => {
  const workspace = renderWorkspace({
    outdated: true,
    requireActiveVersion: true,
  });
  workspace.latestBuild.status = "stopped";
  const requests = route(workspace, ({ path }) =>
    path.endsWith("/config")
      ? ok("config", {
          status: "stopped",
          fromVersion: VERSIONS[0],
          toVersion: VERSIONS[1],
          activeVersionId: ACTIVE,
          parameters: [],
          added: [],
          removed: [],
          diagnostics: [],
          problems: [],
        })
      : undefined,
  );
  page();
  await flush();
  await click(`Inspect ${NAME}`);
  expect(text()).toContain("Start would update this workspace.");
  await click("Configure");
  await tick();
  expect(
    document.querySelector<HTMLSelectElement>("#coder-version")?.value,
  ).toBe(ACTIVE);
  expect(requests.matching("/config")[0]?.body).toEqual({
    versionId: ACTIVE,
    changes: {},
  });
  expect(requests.matching("/start")).toHaveLength(0);
});

test("stop needs a fresh review after cancel; a definite refusal leaves no reusable confirmation", async () => {
  const requests = route(renderWorkspace(), ({ path }) => {
    if (path.endsWith("/prepare")) return ok("prepare", { proposal: STOP });
    if (path.endsWith("/apply"))
      return json({ ok: false, code: "coder_changed", effects: "none" }, 409);
    return undefined;
  });
  page();
  await flush();
  await click(`Inspect ${NAME}`);
  await click("Review stop");
  expect(dialog().textContent).toContain("The disk is kept.");
  await click("Cancel", dialog());
  expect(requests.matching("/apply")).toHaveLength(0);
  await click("Review stop");
  expect(requests.matching("/prepare")).toHaveLength(2);
  await click("Stop workspace", dialog());
  expect(requests.matching("/apply")[0]?.body).toEqual({ proposal: STOP });
  expect(text()).toContain("Nothing was changed in Coder.");
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});

test("direct start and extend never prepare and announce queued start versus synchronous deadline change", async () => {
  const workspace = renderWorkspace();
  workspace.latestBuild.status = "stopped";
  const requests = route(workspace, ({ path }) => {
    if (path.endsWith("/start")) {
      workspace.latestBuild.status = "running";
      return ok("start", {
        outcome: "queued",
        workspaceId: WS,
        workspaceName: NAME,
        build: { id: BUILD, number: 8, status: "pending", transition: "start" },
      });
    }
    if (path.endsWith("/extend"))
      return ok("extend", {
        outcome: "extended",
        workspaceId: WS,
        workspaceName: NAME,
        deadline: DATE,
      });
    return undefined;
  });
  page();
  await flush();
  await click(`Inspect ${NAME}`);
  await click("Start");
  expect(text()).toContain(
    `Start queued for ${NAME} (build #8). Check that it is running.`,
  );
  await click(`Inspect ${NAME}`);
  await type(input("Extend by hours"), "3");
  await click("Extend deadline");
  expect(text()).toContain(`Deadline for ${NAME} moved to`);
  expect(requests.matching("/extend")[0]?.body).toEqual({ hours: 3 });
  expect(requests.matching("/prepare")).toHaveLength(0);
});

test("a success envelope without a usable write receipt does not imply completion", async () => {
  const workspace = renderWorkspace();
  workspace.latestBuild.status = "stopped";
  const requests = route(workspace, ({ path }) =>
    path.endsWith("/start")
      ? ok("start", {
          outcome: "queued",
          workspaceId: WS,
          workspaceName: NAME,
          build: { number: 8 },
        })
      : undefined,
  );
  page();
  await flush();
  await click(`Inspect ${NAME}`);
  await click("Start");
  expect(text()).toContain(
    "Coder may have accepted this. Check the workspace before trying again.",
  );
  expect(text()).not.toContain("Start queued");
  expect(requests.matching("/start")).toHaveLength(1);
});

test("the credential is write-only and leaves the password field before the set response", async () => {
  const pending = deferred<Response>();
  const requests = route(renderWorkspace(), ({ path }) =>
    path.endsWith("/coder/set") ? pending.promise : undefined,
  );
  page({ configured: false });
  await click("Connect Coder");
  const token = input("Coder access token");
  expect(token.type).toBe("password");
  await type(token, TOKEN);
  await click("Connect", dialog());
  expect(token.value).toBe("");
  expect(token.disabled).toBe(true);
  expect(requests.matching("/coder/set")[0]?.body).toEqual({ token: TOKEN });
  await act(async () => pending.resolve(json(connection)));
  expect(text()).toContain("Connected as fixture-owner");
});
