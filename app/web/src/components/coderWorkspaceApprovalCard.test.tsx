import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import type {
  ApprovalCard as ApprovalCardData,
  CoderWorkspaceApprovalBody,
} from "@assistant/shared";
import { ApprovalCard } from "./ApprovalCard.tsx";

const common = {
  kind: "coderWorkspace",
  v: 1,
  deploymentUrl: "https://coder.example.test",
  coderUsername: "fixture-owner",
  coderUserId: "owner-uuid",
} as const;
const target = {
  workspaceId: "workspace-uuid",
  workspaceName: "my-box",
  latestBuildId: "build-uuid",
};
const masked = {
  name: "secret",
  displayName: "Hidden field",
  masked: true,
  value: "SECRET-CANARY",
} as const;
const undisplayed = {
  name: "motd",
  displayName: "Message of the day",
  masked: false,
  value: null,
} as const;
const create = {
  ...common,
  operation: "create",
  impact: "create_start",
  name: "new-box",
  templateId: "template-uuid",
  templateName: "Team devbox",
  versionId: "selected-uuid",
  versionName: "develop",
  presetId: "preset-uuid",
  presetName: "Larger disk",
  choices: [
    { name: "path", value: " <filename>  " },
    { name: "empty", value: "" },
  ],
  effective: [
    {
      name: "disk",
      displayName: "Disk size",
      masked: false,
      value: "128",
      source: "preset",
    },
    { ...masked, source: "default" },
    { ...undisplayed, source: "default" },
  ],
} satisfies CoderWorkspaceApprovalBody;
const configure = {
  ...common,
  ...target,
  operation: "configure",
  impact: "restart_active",
  status: "running",
  templateId: "template-uuid",
  fromVersion: { id: "earlier-uuid", name: "previous" },
  toVersion: { id: "selected-uuid", name: "develop" },
  activeVersionId: "selected-uuid",
  changes: [
    { name: "disk", displayName: "Disk size", from: "64", to: "128" },
    { name: "new", displayName: "New value", from: null, to: "enabled" },
  ],
  added: [masked, undisplayed],
  removed: [{ name: "retired", displayName: "Old value" }],
} satisfies CoderWorkspaceApprovalBody;
const stop = {
  ...common,
  ...target,
  operation: "stop",
  impact: "stop",
  status: "running",
} satisfies CoderWorkspaceApprovalBody;
const remove = {
  ...common,
  ...target,
  operation: "delete",
  impact: "delete",
  status: "stopped",
  templateName: "Team devbox",
} satisfies CoderWorkspaceApprovalBody;

function render(
  body: CoderWorkspaceApprovalBody,
  status: ApprovalCardData["status"] = "pending",
) {
  const approval: ApprovalCardData = {
    renderKind: "approval",
    id: "appr_coder",
    sessionId: "fixture-session",
    kind: body.kind,
    status,
    title: `Coder: ${body.operation}`,
    createdAt: 1,
    body,
    ...(status === "executed"
      ? { resultSummary: "Stop of my-box queued (build #8)." }
      : {}),
  };
  return renderToStaticMarkup(
    <ApprovalCard approval={approval} onResolve={() => {}} />,
  );
}

test.each([create, configure, stop, remove])(
  "$operation has only the ordinary decision controls and identifies the deployment and account",
  (body) => {
    const html = render(body);
    expect(html).toContain(">Approve<");
    expect(html).toContain(">Reject<");
    expect(html).not.toContain("Approve for session");
    expect(html).not.toContain("<input");
    expect(html).not.toContain("<textarea");
    expect(html).not.toContain("<select");
    expect(html).not.toContain("SECRET-CANARY");
    expect(html).toContain(common.deploymentUrl);
    expect(html).toContain(`${common.coderUsername} (${common.coderUserId})`);
  },
);

test("create distinguishes explicit, empty, hidden and undisplayed effective values", () => {
  const html = render(create);
  for (const text of [
    "new-box",
    "Team devbox (template-uuid)",
    "develop (selected-uuid)",
    "Larger disk (preset-uuid)",
    "Choice: path",
    "&quot; &lt;filename&gt;  &quot;",
    "Choice: empty",
    "&quot;&quot;",
    "Disk size (disk, preset)",
    "&quot;128&quot;",
    "Hidden field (secret, default)",
    ">Hidden<",
    "Message of the day (motd, default)",
    ">No value shown<",
  ])
    expect(html).toContain(text);
  expect(html).toContain("queues its first start");
});

test("running configure warns about lost work and unpinned start; stopped configure names the selected version", () => {
  const running = render(configure);
  for (const text of [
    "ends running work",
    "active version at that time",
    "not pinned",
    "may stay stopped",
    "my-box (workspace-uuid)",
    "build-uuid",
    "template-uuid",
    "previous (earlier-uuid)",
    "develop (selected-uuid)",
    "&quot;64&quot; → &quot;128&quot;",
    "No previous value → &quot;enabled&quot;",
    "Added: Hidden field",
    ">Hidden<",
    "Added: Message of the day (motd)",
    ">No value shown<",
    "Removed: Old value",
  ])
    expect(running).toContain(text);
  const stopped = render({
    ...configure,
    status: "stopped",
    impact: "start_version",
    activeVersionId: "other-active-uuid",
  });
  expect(stopped).toContain(
    "Starts the stopped workspace at the selected version",
  );
  expect(stopped).toContain("Selected version");
  expect(stopped).toContain("other-active-uuid");
  expect(stopped).not.toContain("not pinned");
});

test("delete warns before the exact target details; a submitted stop is queued, not complete", () => {
  const html = render(remove);
  const warning =
    "Deleting destroys this workspace and its disk. Files on it cannot be recovered.";
  expect(html).toContain(warning);
  expect(html.indexOf(warning)).toBeLessThan(html.indexOf("Coder deployment"));
  for (const text of [
    "my-box (workspace-uuid)",
    "build-uuid",
    "stopped",
    "Team devbox",
  ])
    expect(html).toContain(text);
  expect(render(stop)).toContain("The disk is kept.");
  const submitted = render(stop, "executed");
  expect(submitted).toContain("Queued in Coder");
  expect(submitted).toContain("Stop of my-box queued (build #8).");
  expect(submitted).not.toContain(">Approve<");
});
