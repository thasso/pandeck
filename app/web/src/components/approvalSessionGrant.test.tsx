// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";
import type { ApprovalCard as ApprovalCardData } from "@assistant/shared";
import { ApprovalCard } from "./ApprovalCard.tsx";

/**
 * "Approve for session": the card offers it beside Approve, granting this
 * session only unless the user picks "the sessions it starts" too from its
 * menu; a card the session's grants cover waits without buttons, and the card
 * that created a grant is where it can be revoked again.
 */

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function render(node: ReactNode): HTMLDivElement {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  act(() => root!.render(node));
  return container;
}

/** The card's own buttons; the body's "Read full …" opens a reading view. */
function buttonLabels(): string[] {
  return [...container!.querySelectorAll("button")]
    .map((element) => (element.textContent ?? "").trim())
    .filter((label) => !label.startsWith("Read full"));
}

function click(label: string): void {
  const match = [...container!.querySelectorAll("button")].find(
    (element) => (element.textContent ?? "").trim() === label,
  );
  expect(match, `no button labelled ${label}`).toBeDefined();
  act(() => {
    match!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container?.remove();
  container = null;
});

const pending: ApprovalCardData = {
  renderKind: "approval",
  id: "ap_1",
  sessionId: "session-1",
  kind: "githubPullRequest",
  status: "pending",
  title: "Comment on pull request",
  createdAt: 0,
  body: {
    kind: "githubPullRequest",
    operation: "comment",
    repo: "org/repo",
    pullNumber: 7,
    commentBody: "Looks good",
  },
};

test("Approve for session approves and asks for the session grant", () => {
  const onResolve = vi.fn();
  render(<ApprovalCard approval={pending} onResolve={onResolve} />);

  // The unlabelled one is the scope menu beside "Approve for session".
  expect(buttonLabels()).toEqual([
    "Reject",
    "Approve for session",
    "",
    "Approve",
  ]);
  click("Approve for session");

  expect(onResolve).toHaveBeenCalledWith(
    "ap_1",
    "approved",
    undefined,
    true,
    false,
  );
});

/** Pick one scope from the menu beside "Approve for session". */
function pickScope(label: string): void {
  act(() =>
    container!
      .querySelector<HTMLButtonElement>(
        'button[aria-label="Approve for session: choose who it covers"]',
      )!
      .click(),
  );
  const item = [
    ...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ].find((element) => element.textContent?.startsWith(label));
  expect(item, `no menu item ${label}`).toBeDefined();
  act(() => item!.click());
}

test.each([
  ["This session only", false],
  ["This session and the sessions it starts", true],
] as const)(
  "the scope menu's %s approves for the session with that scope",
  (label, inheritable) => {
    const onResolve = vi.fn();
    render(<ApprovalCard approval={pending} onResolve={onResolve} />);

    pickScope(label);

    expect(onResolve).toHaveBeenCalledWith(
      "ap_1",
      "approved",
      undefined,
      true,
      inheritable,
    );
  },
);

test("the card that passed its grants down says so", () => {
  render(
    <ApprovalCard
      approval={{
        ...pending,
        status: "executed",
        decision: "approved",
        grantedForSession: true,
      }}
      grants={[
        {
          key: "github:comment",
          grantedAt: 0,
          sourceApprovalId: "ap_1",
          inheritable: true,
        },
      ]}
    />,
  );

  expect(container!.textContent).toContain(
    "Approved for this session and the sessions it starts: GitHub: comment on pull requests",
  );
});

test("plain Approve does not ask for a grant", () => {
  const onResolve = vi.fn();
  render(<ApprovalCard approval={pending} onResolve={onResolve} />);

  click("Approve");

  expect(onResolve).toHaveBeenCalledWith(
    "ap_1",
    "approved",
    undefined,
    false,
    false,
  );
});

test("an auto-approved card waits without decision buttons", () => {
  render(
    <ApprovalCard
      approval={{ ...pending, autoApproved: true }}
      onResolve={() => {}}
    />,
  );

  expect(container!.textContent).toContain("Queued");
  expect(buttonLabels()).toEqual([]);
});

test("the card that granted an operation can revoke it", () => {
  const onRevokeGrant = vi.fn();
  render(
    <ApprovalCard
      approval={{
        ...pending,
        status: "executed",
        decision: "approved",
        grantedForSession: true,
      }}
      grants={[
        {
          key: "github:comment",
          grantedAt: 0,
          sourceApprovalId: "ap_1",
          inheritable: false,
        },
        {
          key: "jira:edit",
          grantedAt: 0,
          sourceApprovalId: "ap_other",
          inheritable: false,
        },
      ]}
      onRevokeGrant={onRevokeGrant}
    />,
  );

  expect(container!.textContent).toContain(
    "Approved for this session: GitHub: comment on pull requests",
  );
  // The other grant is another card's to show and revoke.
  expect(container!.textContent).not.toContain("Jira");
  click("Revoke");

  expect(onRevokeGrant).toHaveBeenCalledTimes(1);
  expect(onRevokeGrant).toHaveBeenCalledWith("session-1", "github:comment");
});

test("a card an ancestor's grant covered names the session that holds it", () => {
  render(
    <ApprovalCard
      approval={{
        ...pending,
        status: "executed",
        decision: "approved",
        autoApproved: true,
        inheritedGrants: [{ key: "github:comment", fromSessionId: "parent-1" }],
      }}
    />,
  );

  expect(container!.textContent).toContain("Covered by");
  expect(container!.textContent).toContain("’s grant: GitHub");
  const holder = container!.querySelector('a[href="/sessions/parent-1"]');
  expect(holder, "the holder links to its session").not.toBeNull();
  // Nothing to revoke here: the grant belongs to the holder.
  expect(buttonLabels()).not.toContain("Revoke");
});

test("a card covered by its own session's grant names no other session", () => {
  render(
    <ApprovalCard
      approval={{
        ...pending,
        status: "executed",
        decision: "approved",
        autoApproved: true,
      }}
    />,
  );

  expect(container!.textContent).not.toContain("Covered by");
});

/** A Schedule change card whose rows carry the authority the server sealed. */
function scheduleChange(
  ...authorities: Array<"card" | "grant">
): ApprovalCardData {
  return {
    renderKind: "approval",
    id: "ap_schedule",
    sessionId: "session-1",
    kind: "scheduleChange",
    status: "pending",
    title: "Change a Schedule",
    createdAt: 0,
    body: {
      kind: "scheduleChange",
      items: authorities.map((authority, index) => ({
        rowId: `row_${index}`,
        operation: "disable",
        scheduleId: `sched-${index}`,
        authority,
        after: {
          name: "Roadmap update",
          prompt: "Update the roadmap.",
          timing: {
            kind: "weekly",
            days: ["mon"],
            time: "11:00",
            timeZone: "Europe/Berlin",
          },
          target: { kind: "session", sessionId: "other-session" },
          enabled: false,
        },
        nextOccurrences: [],
      })),
    },
  };
}

test("a Schedule change card offers the session grant only when every row may take it", () => {
  render(<ApprovalCard approval={scheduleChange("grant", "grant")} />);
  expect(buttonLabels()).toEqual([
    "Reject",
    "Approve for session",
    "",
    "Approve",
  ]);
  act(() => root?.unmount());
  root = null;
  container?.remove();

  for (const authorities of [["card"], ["grant", "card"]] as const) {
    render(<ApprovalCard approval={scheduleChange(...authorities)} />);
    expect(buttonLabels()).toEqual(["Reject", "Approve"]);
    act(() => root?.unmount());
    root = null;
    container?.remove();
  }
});
