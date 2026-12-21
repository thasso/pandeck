// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, test } from "vitest";
import type {
  ApprovalCard as ApprovalCardData,
  JiraIssueApprovalBody,
} from "@assistant/shared";
import { formatFileSize } from "../lib/servedFiles.ts";
import { ApprovalCard } from "./ApprovalCard.tsx";

/**
 * A Jira create is approved on what the card shows, so the card has to show
 * the ticket the way Jira will: rendered Markdown, every field the agent set,
 * and a way to read ALL of it — the clipped preview must never be the only
 * place the description exists.
 */

const description = [
  "## Goal",
  "",
  "Ship the **preview** dialog.",
  "",
  "- [ ] render markdown",
  "- [ ] open the full ticket",
  "",
  ...Array.from({ length: 40 }, (_, i) => `Paragraph ${i + 1} of the spec.`),
].join("\n");

const body: JiraIssueApprovalBody = {
  kind: "jiraIssue",
  jiraHost: "acme.atlassian.net",
  items: [
    {
      clientId: "new-task",
      issueKey: "",
      operation: "create",
      createProjectKey: "PA",
      createIssueType: "Task",
      createSummary: "Preview Jira tickets before creating them",
      createDescription: description,
      createParentIssue: "PA-100",
      fieldChanges: [
        { fieldId: "labels", label: "Labels", to: "set ui, jira" },
        { fieldId: "priority", label: "Priority", to: "High" },
      ],
      linkChanges: [
        {
          op: "add",
          type: "Blocks",
          direction: "outward",
          relationship: "blocks",
          targetIssueKey: "PA-99",
        },
      ],
    },
  ],
};

const card = (patch: Partial<ApprovalCardData> = {}): ApprovalCardData => ({
  renderKind: "approval",
  id: "appr_jira",
  sessionId: "assistant-session",
  kind: "jiraIssue",
  status: "pending",
  title: "Create Jira issue",
  createdAt: Date.now(),
  body,
  ...patch,
});

test("renders the create as a ticket: rendered Markdown, fields, links", () => {
  const html = renderToStaticMarkup(<ApprovalCard approval={card()} />);
  expect(html).toContain("Preview Jira tickets before creating them");
  expect(html).toContain("<strong>preview</strong>");
  expect(html).toContain("<h2");
  expect(html).not.toContain("## Goal");
  expect(html).toContain("PA-100");
  expect(html).toContain("Labels");
  expect(html).toContain("set ui, jira");
  expect(html).toContain("Priority");
  expect(html).toContain("High");
  expect(html).toContain("blocks");
  expect(html).toContain("PA-99");
  expect(html).toContain("Read full ticket");
});

const upload = {
  clientId: "upload-1",
  issueKey: "OPS-7",
  operation: "uploadAttachment",
  issueUrl: "https://acme.atlassian.net/browse/OPS-7",
  fieldChanges: [],
} as const;

test("shows the file and source on the Jira approval without rendering its digest", () => {
  const sha256 = "0123456789abcdef".repeat(4);
  const html = renderToStaticMarkup(
    <ApprovalCard
      approval={card({
        title: "Jira change",
        body: {
          kind: "jiraIssue",
          items: [
            {
              ...upload,
              fieldChanges: [],
              attachment: {
                fileName: "report.bin",
                mediaType: "application/octet-stream",
                size: 3072,
                source: "/tmp/x/report.bin",
                stagedAttachmentId: "staged-fixture",
                sha256,
                resultId: "10077",
              },
              resultIssueUrl: upload.issueUrl,
            },
          ],
        },
        status: "executed",
      })}
    />,
  );
  expect(html).toContain("Attach to");
  expect(html).toContain(`href="${upload.issueUrl}"`);
  expect(html).toContain(">OPS-7</a>");
  expect(html).toContain(">report.bin</span>");
  expect(html).toContain(`${formatFileSize(3072)} · application/octet-stream`);
  expect(html).toContain("from /tmp/x/report.bin");
  expect(html).toContain("attached</a>");
  expect(html).not.toContain(sha256);
  expect(html).not.toContain("sha256");
});

test("an upload row without attachment metadata still shows its target and outcome", () => {
  const html = renderToStaticMarkup(
    <ApprovalCard
      approval={card({
        title: "Jira change",
        body: {
          kind: "jiraIssue",
          items: [
            {
              ...upload,
              fieldChanges: [],
              error: "The staged file is missing.",
            },
          ],
        },
        status: "failed",
      })}
    />,
  );
  expect(html).toContain("Attach to");
  expect(html).toContain(">OPS-7</a>");
  expect(html).toContain("The staged file is missing.");
  expect(html).not.toContain("report.bin");
});

test("renders a comment body as Markdown too", () => {
  const html = renderToStaticMarkup(
    <ApprovalCard
      approval={card({
        body: {
          kind: "jiraIssue",
          items: [
            {
              clientId: "c1",
              issueKey: "PA-7",
              operation: "comment",
              issueUrl: "https://acme.atlassian.net/browse/PA-7",
              commentBody: "Fixed in `main`, see *notes*.",
              fieldChanges: [],
            },
          ],
        },
      })}
    />,
  );
  expect(html).toContain("<code>main</code>");
  expect(html).toContain("<em>notes</em>");
  expect(html).toContain("Read full comment");
});

let host: HTMLDivElement;
let root: Root;
const resolved: string[] = [];

function render(data: ApprovalCardData) {
  act(() => {
    root.render(
      <ApprovalCard
        approval={data}
        onResolve={(_id, decision) => resolved.push(decision)}
      />,
    );
  });
}

const button = (label: string) =>
  [...document.body.querySelectorAll("button")].find(
    (element) => element.textContent?.trim() === label,
  );
const dialog = () => document.body.querySelector('[role="dialog"]');

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  resolved.length = 0;
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

test("Read full ticket opens the whole proposal and approves from there", () => {
  render(card());
  expect(dialog()).toBeNull();

  act(() => button("Read full ticket")!.click());
  const open = dialog();
  expect(open).not.toBeNull();
  expect(open!.getAttribute("aria-label")).toBe("New Task in PA");
  // The full description, not the clipped preview: the last paragraph is there.
  expect(open!.textContent).toContain("Paragraph 40 of the spec.");
  expect(open!.querySelector(".prose h2")?.textContent).toBe("Goal");
  expect(open!.textContent).toContain("Labels");
  expect(open!.textContent).toContain("PA-99");

  const approve = [...open!.querySelectorAll("button")].find(
    (element) => element.textContent?.trim() === "Approve",
  );
  act(() => approve!.click());
  expect(resolved).toEqual(["approved"]);
  expect(dialog()).toBeNull();
});

test("Escape closes the dialog without deciding; a settled card only offers Close", () => {
  render(card());
  act(() => button("Read full ticket")!.click());
  act(() => {
    dialog()!.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
  });
  expect(dialog()).toBeNull();
  expect(resolved).toEqual([]);

  render(
    card({
      status: "executed",
      body: {
        ...body,
        items: [
          {
            ...body.items[0]!,
            resultIssueKey: "PA-123",
            resultIssueUrl: "https://acme.atlassian.net/browse/PA-123",
          },
        ],
      },
    }),
  );
  expect(host.textContent).toContain("created PA-123");
  act(() => button("Read full ticket")!.click());
  const settled = dialog()!;
  const labels = [...settled.querySelectorAll("button")].map((element) =>
    element.textContent?.trim(),
  );
  expect(labels).not.toContain("Approve");
  expect(labels).toContain("Close");
});

test("an executed comment or edit says what it did, not 'created'", () => {
  const html = renderToStaticMarkup(
    <ApprovalCard
      approval={card({
        status: "executed",
        body: {
          kind: "jiraIssue",
          items: [
            {
              clientId: "c1",
              issueKey: "PA-7",
              operation: "comment",
              commentBody: "Done.",
              resultIssueUrl: "https://acme.atlassian.net/browse/PA-7",
              fieldChanges: [],
            },
            {
              clientId: "e1",
              issueKey: "PA-8",
              operation: "edit",
              resultIssueUrl: "https://acme.atlassian.net/browse/PA-8",
              // A field that was unset: both sides still render.
              fieldChanges: [
                {
                  fieldId: "priority",
                  label: "Priority",
                  from: null,
                  to: "High",
                },
              ],
            },
          ],
        },
      })}
    />,
  );
  expect(html).toContain("commented");
  expect(html).toContain("updated");
  expect(html).not.toContain("created");
  expect(html).toContain("—");
  expect(html).toContain("→");
  expect(html).toContain("High");
});

test("an edit states a date-range field the way a person would", () => {
  const range = (start: string, end: string) => JSON.stringify({ start, end });
  const html = renderToStaticMarkup(
    <ApprovalCard
      approval={card({
        body: {
          kind: "jiraIssue",
          items: [
            {
              clientId: "e1",
              issueKey: "PROD-270",
              operation: "edit",
              fieldChanges: [
                {
                  fieldId: "customfield_12938",
                  label: "Target end",
                  from: range("2026-10-01", "2026-10-31"),
                  to: range("2027-01-01", "2027-03-31"),
                },
                {
                  fieldId: "customfield_12939",
                  label: "Window",
                  from: null,
                  to: range("2027-04-03", "2027-04-09"),
                },
              ],
            },
          ],
        },
      })}
    />,
  );
  expect(html).toContain("Target end");
  expect(html).toContain("Q1 2027");
  expect(html).toContain("2026");
  expect(html).not.toContain("&quot;start&quot;");
  expect(html).not.toContain("{");
});

test("only a custom field's exact start/end JSON reads as a date range", () => {
  const withGoal = (goal: string) =>
    JSON.stringify({ start: "2027-01-01", end: "2027-03-31", goal });
  const range = JSON.stringify({ start: "2027-01-01", end: "2027-03-31" });
  const html = renderToStaticMarkup(
    <ApprovalCard
      approval={card({
        body: {
          kind: "jiraIssue",
          items: [
            {
              clientId: "e1",
              issueKey: "PROD-1",
              operation: "edit",
              fieldChanges: [
                // A system field keeps its text even when it parses as a range.
                {
                  fieldId: "description",
                  label: "Description",
                  from: null,
                  to: range,
                },
                // Extra keys are content: the change must stay visible.
                {
                  fieldId: "customfield_1",
                  label: "Plan",
                  from: withGoal("prototype"),
                  to: withGoal("launch"),
                },
                // Same range, respaced: shown raw rather than as a no-op.
                {
                  fieldId: "customfield_2",
                  label: "Window",
                  from: range,
                  to: range.replace(",", ", "),
                },
              ],
            },
          ],
        },
      })}
    />,
  );
  expect(html).not.toContain("Q1 2027");
  expect(html).toContain("prototype");
  expect(html).toContain("launch");
});

const rankItem: JiraIssueApprovalBody["items"][number] = {
  clientId: "r1",
  issueKey: "PA-12",
  operation: "rank",
  fieldChanges: [],
  rankIssueKeys: ["PA-12", "PA-10"],
  rankPosition: "top",
  rankTargetIssueKey: "PA-9",
  rankScope: { kind: "board", boardId: 42, epics: true },
  rankSteps: [
    { issueKey: "PA-12", placement: "before", relativeToIssueKey: "PA-9" },
    { issueKey: "PA-10", placement: "after", relativeToIssueKey: "PA-12" },
  ],
};

test("a pending rank shows the move and its steps, with no outcome yet", () => {
  const html = renderToStaticMarkup(
    <ApprovalCard
      approval={card({ body: { kind: "jiraIssue", items: [rankItem] } })}
    />,
  );
  expect(html).toContain("PA-12, PA-10");
  expect(html).toContain("top");
  expect(html).toContain("board 42 epic list");
  expect(html).toContain("before");
  expect(html).toContain("after");
  expect(html).not.toContain("not attempted");
  expect(html).not.toContain("applied");
});

test("a partially applied rank names the step that failed and the ones left alone", () => {
  const steps = rankItem.rankSteps!;
  const html = renderToStaticMarkup(
    <ApprovalCard
      approval={card({
        status: "failed",
        body: {
          kind: "jiraIssue",
          items: [
            {
              ...rankItem,
              rankSteps: [
                { ...steps[0]!, resultOk: true },
                {
                  ...steps[1]!,
                  resultOk: false,
                  error: "SCHEDULE_ISSUES denied",
                },
              ],
              rankResultOrder: ["PA-12", "PA-9", "PA-10"],
              error: "Applied: PA-12. Not attempted: none.",
            },
          ],
        },
      })}
    />,
  );
  expect(html).toContain("applied");
  expect(html).toContain("SCHEDULE_ISSUES denied");
  expect(html).toContain("Order now");
  expect(html).toContain("PA-12 → PA-9 → PA-10");
});

const sprintItem: JiraIssueApprovalBody["items"][number] = {
  clientId: "s1",
  issueKey: "",
  operation: "sprint",
  fieldChanges: [],
  sprint: {
    sprintId: 5149,
    name: "STAR Sprint 25",
    state: "future",
    boardId: 42,
    changes: [
      {
        field: "startDate",
        from: "2026-09-15T07:00:00.000Z",
        to: "2026-10-13T07:00:00.000Z",
      },
      { field: "goal", from: null, to: "Ship SRS" },
    ],
  },
};

test("a pending sprint edit shows each changed property from → to", () => {
  const html = renderToStaticMarkup(
    <ApprovalCard
      approval={card({ body: { kind: "jiraIssue", items: [sprintItem] } })}
    />,
  );
  expect(html).toContain("STAR Sprint 25");
  expect(html).toContain("future");
  expect(html).toContain("Start");
  expect(html).toContain("Goal");
  expect(html).toContain("Ship SRS");
  // Dates render as local labels, never the raw ISO instant.
  expect(html).not.toContain("2026-10-13T07:00:00.000Z");
  expect(html).not.toContain("sprint updated");
});

test("an executed sprint edit states the dates Jira now holds", () => {
  const html = renderToStaticMarkup(
    <ApprovalCard
      approval={card({
        status: "executed",
        body: {
          kind: "jiraIssue",
          items: [
            {
              ...sprintItem,
              sprint: {
                ...sprintItem.sprint!,
                result: {
                  name: "STAR Sprint 25",
                  startDate: "2026-10-13T07:00:00.000Z",
                  endDate: "2026-10-20T07:00:00.000Z",
                },
              },
              resultIssueUrl:
                "https://example.atlassian.net/issues/?jql=sprint%20%3D%205149",
            },
          ],
        },
      })}
    />,
  );
  expect(html).toContain("Now:");
  expect(html).toContain("sprint updated");
  expect(html).toContain("jql=sprint%20%3D%205149");
});

function withoutParent(item: JiraIssueApprovalBody["items"][number]) {
  const { createParentIssue: _parent, ...rest } = item;
  return rest;
}

test("a create field written as null still shows on the card", () => {
  const html = renderToStaticMarkup(
    <ApprovalCard
      approval={card({
        body: {
          ...body,
          items: [
            {
              ...withoutParent(body.items[0]!),
              fieldChanges: [
                { fieldId: "Epic Link", label: "Epic", to: null },
                { fieldId: "customfield_1", label: "Team", to: "" },
              ],
            },
          ],
        },
      })}
    />,
  );
  expect(html).toContain("Epic");
  expect(html).toContain("Team");
  expect((html.match(/—/g) ?? []).length).toBeGreaterThanOrEqual(2);
});

test("the dialog takes focus and returns it to the opener on close", async () => {
  render(card());
  const opener = button("Read full ticket")!;
  opener.focus();
  act(() => opener.click());
  // Base UI moves focus after the popup mounts.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  const open = dialog() as HTMLElement;
  // Base UI's dialog owns the focus trap; what this card owns is that focus
  // moves into the proposal and comes back to the button that opened it.
  expect(open.contains(document.activeElement)).toBe(true);

  act(() => {
    open.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  expect(dialog()).toBeNull();
  expect(document.activeElement).toBe(opener);
});
