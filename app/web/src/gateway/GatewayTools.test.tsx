// @vitest-environment jsdom
/**
 * The gateway page's tool switches (Task-1551 V7) over mocked props: one row
 * per tool grouped by integration, a cell per channel saying default or set,
 * Reset only on a set cell, "not available" where a channel cannot run the
 * tool, the boundary text, one change at a time, fixed refusal texts, and no
 * section where the gateway offers no switches.
 */
import { act } from "react";
import { expect, test, vi } from "vitest";
import type {
  GatewayUiToolRow,
  GatewayUiTools,
  GatewayUiToolSet,
} from "@assistant/shared/gatewayUi";
import { ready } from "../lib/loadState.ts";
import { mount } from "../test/mount.tsx";
import { GatewayApiError } from "./gatewayApi.ts";
import { GatewayTools, TOOLS_BOUNDARY_TEXT } from "./GatewayTools.tsx";

// Task-1630: the eight pull-request writes joined the three on /mcp.
const GITHUB_MCP_WRITES = [
  "github_assign_pull_request",
  "github_close_pull_request",
  "github_comment_pull_request",
  "github_create_pull_request",
  "github_delete_branch",
  "github_edit_pull_request",
  "github_mutate_issue",
  "github_ready_pull_request",
  "github_rerun_actions_run",
  "github_resolve_review_thread",
  "github_review_pull_request",
];
const ROWS: GatewayUiToolRow[] = [
  {
    name: "jira_mutate_issue",
    effect: "write",
    pandeck: {
      available: true,
      enabled: false,
      source: "set",
      defaultEnabled: true,
    },
    mcp: {
      available: true,
      enabled: true,
      source: "default",
      defaultEnabled: true,
    },
  },
  ...GITHUB_MCP_WRITES.map((name): GatewayUiToolRow => ({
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
  })),
  {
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
  },
  {
    name: "slack_file_read",
    effect: "read",
    pandeck: {
      available: true,
      enabled: true,
      source: "default",
      defaultEnabled: true,
    },
    mcp: { available: false },
  },
];

function render(
  tools: GatewayUiTools | null = { tools: ROWS },
  set: (request: GatewayUiToolSet) => Promise<unknown> = () =>
    Promise.resolve(),
) {
  const spy = vi.fn(set);
  mount(<GatewayTools tools={ready(tools)} set={spy} />);
  return spy;
}

const byLabel = (label: string) =>
  document.querySelector<HTMLElement>(`[aria-label="${label}"]`);

const switchOf = (label: string) => {
  const node = byLabel(label);
  expect(node, label).not.toBeNull();
  expect(node!.getAttribute("role"), label).toBe("switch");
  return node!;
};

const checked = (label: string) =>
  switchOf(label).getAttribute("aria-checked") === "true";

const rowOf = (name: string) =>
  [...document.querySelectorAll<HTMLElement>('[role="listitem"]')].find((row) =>
    row.textContent?.startsWith(name),
  )!;

test("rows group by integration; each cell is a switch with default or set, or not available; the boundary text shows", () => {
  render();
  const section = document.querySelector('section[aria-label="Tools"]')!;
  expect(section.textContent).toContain(TOOLS_BOUNDARY_TEXT);
  expect(TOOLS_BOUNDARY_TEXT).toContain("not a security boundary");
  expect(
    [...document.querySelectorAll('[role="list"]')].map((list) =>
      list.getAttribute("aria-label"),
    ),
  ).toEqual(["github", "jira", "slack"]);
  expect(
    [...document.querySelectorAll('[role="listitem"]')].map(
      (row) => row.querySelector("span")?.textContent,
    ),
  ).toEqual([
    ...GITHUB_MCP_WRITES,
    "jira_get_issue",
    "jira_mutate_issue",
    "slack_file_read",
  ]);

  expect(checked("jira_mutate_issue for Pandeck")).toBe(false);
  expect(checked("jira_mutate_issue for /mcp")).toBe(true);
  for (const name of GITHUB_MCP_WRITES) {
    expect(checked(`${name} for Pandeck`)).toBe(true);
    expect(checked(`${name} for /mcp`)).toBe(false);
    expect(rowOf(name).textContent).toContain("default");
  }
  // A channel that cannot run the tool has no switch.
  const unavailable = byLabel("slack_file_read for /mcp")!;
  expect(unavailable.getAttribute("role")).toBeNull();
  expect(unavailable.textContent).toBe("not available");

  const mutate = rowOf("jira_mutate_issue");
  expect(mutate.textContent).toContain("write");
  expect(mutate.textContent).toContain("set");
  expect(mutate.textContent).toContain("default");
  expect(
    byLabel("Reset jira_mutate_issue for Pandeck to the default"),
  ).not.toBe(null);
  expect(byLabel("Reset jira_mutate_issue for /mcp to the default")).toBe(null);
  const read = rowOf("jira_get_issue");
  expect(read.textContent).not.toContain("write");
  expect(read.querySelectorAll('[role="switch"]').length).toBe(2);
  expect(read.textContent).not.toContain("Reset");
});

test("a switch sends the new value; Reset sends null; one change at a time", async () => {
  let finish!: () => void;
  const set = render(
    undefined,
    () => new Promise<void>((resolve) => (finish = resolve)),
  );
  await act(async () => switchOf("jira_get_issue for /mcp").click());
  expect(set).toHaveBeenCalledWith({
    name: "jira_get_issue",
    channel: "mcp",
    enabled: false,
  });
  // While it runs, every control is disabled and another click sends nothing.
  expect(
    switchOf("jira_get_issue for Pandeck").hasAttribute("data-disabled"),
  ).toBe(true);
  await act(async () => switchOf("jira_get_issue for Pandeck").click());
  await act(async () =>
    byLabel("Reset jira_mutate_issue for Pandeck to the default")!.click(),
  );
  expect(set).toHaveBeenCalledTimes(1);
  await act(async () => finish());

  await act(async () =>
    byLabel("Reset jira_mutate_issue for Pandeck to the default")!.click(),
  );
  expect(set).toHaveBeenLastCalledWith({
    name: "jira_mutate_issue",
    channel: "pandeck",
    enabled: null,
  });
  await act(async () => finish());
  expect(set).toHaveBeenCalledTimes(2);
});

test("each refusal shows its fixed text, never the error's", async () => {
  for (const [error, text] of [
    [
      new GatewayApiError(404, "unknown_tool"),
      "The gateway no longer has this tool. Reload the page.",
    ],
    [
      new GatewayApiError(409, "unavailable_channel"),
      "This tool cannot run on that channel any more. Reload the page.",
    ],
    [
      new GatewayApiError(503, "unavailable"),
      "The gateway could not save the change. Try again.",
    ],
    [
      new GatewayApiError(401, "signed_out"),
      "Your session ended. Reload the page and sign in again.",
    ],
    [new Error("MARKER-internal"), "The change could not be saved. Try again."],
  ] as const) {
    document.body.replaceChildren();
    render(undefined, () => Promise.reject(error));
    await act(async () => switchOf("jira_get_issue for Pandeck").click());
    const section = document.querySelector('section[aria-label="Tools"]')!;
    expect(section.textContent).toContain(text);
    expect(section.textContent).not.toContain("MARKER");
    // The section is usable again after a refusal.
    expect(
      switchOf("jira_get_issue for Pandeck").hasAttribute("data-disabled"),
    ).toBe(false);
  }
});

test("no section where the gateway offers no switches", () => {
  render(null);
  expect(document.querySelector('section[aria-label="Tools"]')).toBeNull();
});
