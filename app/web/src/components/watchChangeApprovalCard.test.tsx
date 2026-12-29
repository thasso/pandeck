// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type {
  ApprovalCard as Approval,
  WatchChangeApprovalBody,
} from "@assistant/shared";
import { formatWatchTime } from "../lib/watches.ts";
import { ApprovalCard } from "./ApprovalCard.tsx";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
const expiresAtMs = Date.parse("2027-03-07T12:00:00Z");
const settings: WatchChangeApprovalBody["settings"] = {
  name: "QA replies",
  state: "active",
  pendingMatch: true,
  expiresAtMs,
  frequency: "continuous",
  prompt: "Assess [this reply](https://example.invalid/).",
  source: {
    kind: "jiraComment",
    site: "watch-test.atlassian.net",
    issueKey: "TEST-42",
    issueId: "42",
    authorAccountId: "qa-account",
    start: { kind: "afterComment", commentId: "101" },
  },
};
const body: WatchChangeApprovalBody = {
  kind: "watchChange",
  operation: "update",
  grantEligible: true,
  target: { sessionId: "session-1", title: "Test discussion", archived: false },
  watchId: "watch-1",
  settings,
  before: { ...settings, frequency: "once", prompt: "Original prompt" },
};
let root: Root;
let host: HTMLDivElement;
const onResolve = vi.fn();
function render(
  over: Partial<WatchChangeApprovalBody> = {},
  card: Partial<Approval> = {},
) {
  const approval: Approval = {
    id: "approval-1",
    renderKind: "approval",
    kind: "watchChange",
    sessionId: "session-1",
    createdAt: 0,
    title: "Edit a Watch",
    status: "pending",
    body: { ...body, ...over },
    ...card,
  };
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() =>
    root.render(<ApprovalCard approval={approval} onResolve={onResolve} />),
  );
}

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  onResolve.mockReset();
});

function button(label: string) {
  return [...host.querySelectorAll("button")].find(
    (item) => item.textContent?.trim() === label,
  );
}

it("shows the reviewed target, source, filter, start, run, expiry and literal prompts", () => {
  render();
  for (const shown of [
    "watch-1",
    "Test discussion",
    "session-1",
    "watch-test.atlassian.net / TEST-42",
    "qa-account",
    "After comment 101",
    "On the first match",
    "On new matches",
    formatWatchTime(expiresAtMs),
    "Original prompt",
    settings.prompt,
  ])
    expect(host.textContent).toContain(shown);
  expect(host.querySelector('a[href="https://example.invalid/"]')).toBeNull();
  expect(host.querySelector("textarea")).toBeNull();
  act(() => button("Approve for session")!.click());
  expect(onResolve).toHaveBeenCalledWith(
    "approval-1",
    "approved",
    undefined,
    true,
    false,
  );
});

it("explains removed work and does not offer a standing grant for a different target", () => {
  render(
    {
      operation: "delete",
      grantEligible: false,
      target: {
        sessionId: "other-session",
        title: "Other discussion",
        archived: true,
      },
    },
    { title: "Remove a Watch" },
  );
  expect(host.textContent).toContain("Other discussion (archived)");
  expect(host.textContent).toContain("drops its history and any pending match");
  expect(host.textContent).toContain(
    "does not stop a turn already added to chat",
  );
  expect(button("Approve for session")).toBeUndefined();
  act(() => button("Approve")!.click());
  expect(onResolve).toHaveBeenCalledWith(
    "approval-1",
    "approved",
    undefined,
    false,
    false,
  );
});

it("shows the resume catch-up and applied Watch ID", () => {
  render(
    { operation: "resume", before: { ...settings, state: "paused" } },
    {
      status: "executed",
      title: "Resume a Watch",
      resultSummary: "Resumed QA replies (watch-1).",
    },
  );
  expect(host.textContent).toContain(
    "including comments posted during the pause",
  );
  expect(host.textContent).toContain("Resumed QA replies (watch-1).");
  expect(button("Approve")).toBeUndefined();
});

it("shows a Slack create's exact thread, user filter, start and backfill consequence, and never an account", () => {
  const slack: WatchChangeApprovalBody["settings"] = {
    ...settings,
    pendingMatch: false,
    source: {
      kind: "slackThreadReply",
      channelId: "C0123ABCD",
      threadTs: "1717426730.000100",
      actorUserId: "U0222",
      start: { kind: "afterRoot" },
    },
  };
  const { before: _before, watchId: _id, ...rest } = body;
  render(
    { ...rest, operation: "create", settings: slack },
    { title: "Create a Watch" },
  );
  const text = host.textContent ?? "";
  expect(text).toContain("Slack thread");
  expect(text).toContain("C0123ABCD / 1717426730.000100");
  expect(text).toContain("Slack user filter");
  expect(text).toContain("U0222");
  expect(text).toContain("After the thread root, including existing replies");
  expect(text).toContain("first check can prompt the session right away");
  expect(text).not.toContain("Jira");
  const link = host.querySelector<HTMLAnchorElement>(
    'a[href^="https://app.slack.com/"]',
  );
  expect(link?.href).toBe(
    "https://app.slack.com/archives/C0123ABCD/p1717426730000100",
  );

  act(() => root.unmount());
  host.remove();
  const { actorUserId: _actor, ...anyone } = slack.source as Extract<
    typeof slack.source,
    { kind: "slackThreadReply" }
  >;
  render({
    ...rest,
    operation: "create",
    settings: { ...slack, source: { ...anyone, start: { kind: "now" } } },
  });
  expect(host.textContent).toContain("Any other Slack user");
  expect(host.textContent).toContain("From approval");
  expect(host.textContent).not.toContain("right away");
});

it("shows a GitHub create's pull request, event, start and polling limits, and never an account", () => {
  const github: WatchChangeApprovalBody["settings"] = {
    ...settings,
    pendingMatch: false,
    source: {
      kind: "githubPullRequestState",
      repo: "acme/web",
      number: 7,
      event: "merged",
      start: { kind: "includeCurrent" },
    },
  };
  const { before: _before, watchId: _id, ...rest } = body;
  render(
    { ...rest, operation: "create", settings: github },
    { title: "Create a Watch" },
  );
  const text = host.textContent ?? "";
  expect(text).toContain("Pull request");
  expect(text).toContain("acme/web#7");
  expect(text).toContain("Event");
  expect(text).toContain("Merged");
  expect(text).toContain("Including the state when approved");
  expect(text).toContain("approving prompts the session right away");
  expect(text).toContain("about every five minutes");
  expect(text).toContain("A merge ends the Watch.");
  expect(text).not.toContain("Jira");
  expect(text).not.toContain("account");
  expect(
    host.querySelector<HTMLAnchorElement>('a[href^="https://github.com/"]')
      ?.href,
  ).toBe("https://github.com/acme/web/pull/7");

  act(() => root.unmount());
  host.remove();
  render({
    ...rest,
    operation: "resume",
    watchId: "watch-1",
    settings: {
      ...github,
      state: "paused",
      source: {
        ...github.source,
        event: "reopened",
        start: { kind: "now" },
      } as typeof github.source,
    },
  });
  expect(host.textContent).toContain("Reopened");
  expect(host.textContent).toContain("From the original creation");
  expect(host.textContent).toContain(
    "compares the pull request with the state the Watch last saw",
  );
  expect(host.textContent).not.toContain("right away");
});

it("shows a review create's pull request, event, approval-time baseline and rules, and never an account", () => {
  const review: WatchChangeApprovalBody["settings"] = {
    ...settings,
    pendingMatch: false,
    source: {
      kind: "githubPullRequestReview",
      repo: "acme/web",
      number: 7,
      event: "approved",
      start: { kind: "now" },
    },
  };
  const { before: _before, watchId: _id, ...rest } = body;
  render(
    { ...rest, operation: "create", settings: review },
    { title: "Create a Watch" },
  );
  const text = host.textContent ?? "";
  expect(text).toContain("Pull request");
  expect(text).toContain("acme/web#7");
  expect(text).toContain("Approval received");
  expect(text).toContain("Reviews first seen after approval");
  expect(text).toContain("Approving reads the pull request's reviews");
  expect(text).toContain("must be open");
  expect(text).toContain("other accounts");
  expect(text).toContain("inline-only");
  expect(text).toContain("one final check");
  expect(text).toContain("grants no authority to merge");
  expect(text).not.toContain("right away");
  expect(text).not.toContain("account ID");
  expect(
    host.querySelector<HTMLAnchorElement>('a[href^="https://github.com/"]')
      ?.href,
  ).toBe("https://github.com/acme/web/pull/7");

  act(() => root.unmount());
  host.remove();
  render({
    ...rest,
    operation: "resume",
    watchId: "watch-1",
    settings: { ...review, state: "paused" },
  });
  expect(host.textContent).toContain("From the original creation");
  expect(host.textContent).toContain(
    "compares the next check with the reviews the Watch has already seen",
  );
  expect(host.textContent).not.toContain("Approving reads");
});

it("shows a discussion create's requested original comment, approval-time baseline and rules, and never an account", () => {
  const thread: WatchChangeApprovalBody["settings"] = {
    ...settings,
    pendingMatch: false,
    source: {
      kind: "githubReviewThreadReply",
      repo: "acme/web",
      number: 7,
      rootCommentId: 51,
      start: { kind: "now" },
    },
  };
  const { before: _before, watchId: _id, ...rest } = body;
  render(
    { ...rest, operation: "create", settings: thread },
    { title: "Create a Watch" },
  );
  const text = host.textContent ?? "";
  expect(text).toContain("Original comment (requested)");
  expect(text).toContain("acme/web#7, comment 51");
  expect(text).toContain("Direct replies by other accounts");
  expect(text).toContain("Replies first seen after approval");
  expect(text).toContain("Approving reads the pull request's inline comments");
  expect(text).toContain("open pull request");
  expect(text).toContain("other accounts");
  expect(text).toContain("one final check");
  expect(text).toContain("grants no authority to reply");
  expect(text).not.toContain("right away");
  expect(text).not.toContain("account ID");
  expect(
    host.querySelector<HTMLAnchorElement>('a[href^="https://github.com/"]')
      ?.href,
  ).toBe("https://github.com/acme/web/pull/7#discussion_r51");

  act(() => root.unmount());
  host.remove();
  render({
    ...rest,
    operation: "resume",
    watchId: "watch-1",
    settings: { ...thread, state: "paused" },
  });
  expect(host.textContent).toContain("Original comment");
  expect(host.textContent).not.toContain("(requested)");
  expect(host.textContent).toContain("From the original creation");
  expect(host.textContent).toContain(
    "compares the next check with the replies the Watch has already seen",
  );
  expect(host.textContent).not.toContain("Approving reads");
});

it("shows a discussion resolution create's requested original comment, approval-time baseline and rules, and never an account or thread", () => {
  const resolution: WatchChangeApprovalBody["settings"] = {
    ...settings,
    pendingMatch: false,
    source: {
      kind: "githubReviewThreadResolved",
      repo: "acme/web",
      number: 7,
      rootCommentId: 51,
      start: { kind: "now" },
    },
  };
  const { before: _before, watchId: _id, ...rest } = body;
  render(
    { ...rest, operation: "create", settings: resolution },
    { title: "Create a Watch" },
  );
  const text = host.textContent ?? "";
  expect(text).toContain("Original comment (requested)");
  expect(text).toContain("acme/web#7, comment 51");
  expect(text).toContain("Resolved, by anyone");
  expect(text).toContain("Resolutions first seen after approval");
  expect(text).toContain(
    "Approving reads the pull request's review discussions",
  );
  expect(text).toContain("already resolved");
  expect(text).toContain("can be missed");
  expect(text).toContain("one final check");
  expect(text).toContain("grants no authority to reply, resolve, reopen");
  expect(text).not.toContain("right away");
  expect(text).not.toContain("PRRT_");
  expect(
    host.querySelector<HTMLAnchorElement>('a[href^="https://github.com/"]')
      ?.href,
  ).toBe("https://github.com/acme/web/pull/7#discussion_r51");

  act(() => root.unmount());
  host.remove();
  render({
    ...rest,
    operation: "resume",
    watchId: "watch-1",
    settings: { ...resolution, state: "paused" },
  });
  expect(host.textContent).not.toContain("(requested)");
  expect(host.textContent).toContain("From the original creation");
  expect(host.textContent).toContain(
    "compares the next check with the resolution state the Watch last saw",
  );
  expect(host.textContent).not.toContain("Approving reads");
});

it.each([
  ["all", "Everyone", "your own included"],
  ["bots", "Bots", "GitHub itself classifies as bots"],
] as const)(
  "shows a pull request comment create for %s with its filter, baseline and rules, and never an account or node ID",
  (authors, label, help) => {
    const { before: _before, watchId: _id, ...rest } = body;
    render(
      {
        ...rest,
        operation: "create",
        settings: {
          ...settings,
          pendingMatch: false,
          source: {
            kind: "githubPullRequestComment",
            repo: "acme/web",
            number: 7,
            authors,
            start: { kind: "now" },
          },
        },
      },
      { title: "Create a Watch" },
    );
    const text = host.textContent ?? "";
    // The pull request is pinned at proposal, so it isn't only requested.
    expect(text).toContain("Pull requestacme/web#7");
    expect(text).not.toContain("(requested)");
    expect(text).toContain("Comment authors");
    expect(text).toContain(label);
    expect(text).toContain(help);
    expect(text).toContain("Comments first seen after approval");
    expect(text).toContain("Approving reads the pull request's comments");
    expect(text).toContain("never inline review comments");
    expect(text).toContain("one final check");
    expect(text).toContain("grants no authority to reply, review or merge");
    expect(text).not.toContain("looks up the username");
    expect(text).not.toContain("PR_kwDO");
    expect(
      host.querySelector<HTMLAnchorElement>('a[href^="https://github.com/"]')
        ?.href,
    ).toBe("https://github.com/acme/web/pull/7");
  },
);

it("shows a one-user comment create's username as entered and the lookup it repeats, and its resume never looks it up", () => {
  const comments: WatchChangeApprovalBody["settings"] = {
    ...settings,
    pendingMatch: false,
    source: {
      kind: "githubPullRequestComment",
      repo: "acme/web",
      number: 7,
      authors: "user",
      authorLogin: "Ada-Lovelace",
      start: { kind: "now" },
    },
  };
  const { before: _before, watchId: _id, ...rest } = body;
  render(
    { ...rest, operation: "create", settings: comments },
    { title: "Create a Watch" },
  );
  const text = host.textContent ?? "";
  expect(text).toContain("@Ada-Lovelace");
  expect(text).toContain(
    "Approving looks up the username, which must name the same account",
  );
  expect(text).toContain("a later rename still matches that account");

  act(() => root.unmount());
  host.remove();
  render({
    ...rest,
    operation: "resume",
    watchId: "watch-1",
    settings: { ...comments, state: "paused" },
  });
  expect(host.textContent).not.toContain("(requested)");
  expect(host.textContent).toContain("@Ada-Lovelace");
  expect(host.textContent).toContain("The username isn't looked up again.");
  expect(host.textContent).not.toContain("Approving reads");

  act(() => root.unmount());
  host.remove();
  render({
    ...rest,
    operation: "resume",
    watchId: "watch-1",
    settings: {
      ...comments,
      state: "paused",
      source: { ...comments.source, authorLogin: "" } as typeof comments.source,
    },
  });
  expect(host.textContent).toContain(
    "A user whose saved username is unreadable",
  );
});

it("shows a review request create with its repository, recipient, immediate wake and team guidance, linking nothing, and a resume that keeps the set", () => {
  const requests: WatchChangeApprovalBody["settings"] = {
    ...settings,
    pendingMatch: false,
    source: {
      kind: "githubReviewRequest",
      repo: "acme/web",
      recipient: "teams",
      start: { kind: "includeCurrent" },
    },
  };
  const { before: _before, watchId: _id, ...rest } = body;
  render(
    { ...rest, operation: "create", settings: requests },
    { title: "Create a Watch" },
  );
  const text = host.textContent ?? "";
  expect(text).toContain("Repositoryacme/web");
  expect(text).toContain("Requested fromMy teams");
  expect(text).toContain("Including requests already pending when approved");
  expect(text).toContain("visibly belong");
  expect(text).toContain("at most 99");
  expect(text).toContain("teams the connected account visibly belongs to");
  expect(text).toContain("wake the session right away");
  expect(text).toContain("drafts included");
  expect(text).toContain("grants no authority to review, comment or merge");
  expect(text).not.toContain("R_kgDO");
  expect(host.querySelector('a[href^="https://github.com/"]')).toBeNull();

  act(() => root.unmount());
  host.remove();
  render({
    ...rest,
    operation: "resume",
    watchId: "watch-1",
    settings: { ...requests, state: "paused" },
  });
  expect(host.textContent).toContain("one already counted doesn't count again");
  expect(host.textContent).not.toContain("Approving reads");
});

it("a both review request create states the same team ceiling, failure and Me alternative", () => {
  const { before: _before, watchId: _id, ...rest } = body;
  render(
    {
      ...rest,
      operation: "create",
      settings: {
        ...settings,
        pendingMatch: false,
        source: {
          kind: "githubReviewRequest",
          repo: "acme/web",
          recipient: "both",
          start: { kind: "includeCurrent" },
        },
      },
    },
    { title: "Create a Watch" },
  );
  const text = host.textContent ?? "";
  expect(text).toContain("Requested fromMe and my teams");
  for (const rule of [
    "visibly belong",
    "at most 99",
    "fail instead of counting fewer requests",
    "choosing Me works instead",
  ])
    expect(text).toContain(rule);
});

it("a Me review request create reads no team", () => {
  const { before: _before, watchId: _id, ...rest } = body;
  render({
    ...rest,
    operation: "create",
    settings: {
      ...settings,
      pendingMatch: false,
      source: {
        kind: "githubReviewRequest",
        repo: "acme/web",
        recipient: "me",
        start: { kind: "includeCurrent" },
      },
    },
  });
  const text = host.textContent ?? "";
  expect(text).toContain("Requested fromMe");
  expect(text).toContain("Requests that name you.");
  expect(text).not.toContain("visibly belongs to");
});

it("shows an issue comment create with its issue link, filter, baseline and rules, and a resume that never looks the username up", () => {
  const comments: WatchChangeApprovalBody["settings"] = {
    ...settings,
    pendingMatch: false,
    source: {
      kind: "githubIssueComment",
      repo: "acme/web",
      number: 26_242,
      authors: "all",
      start: { kind: "now" },
    },
  };
  const { before: _before, watchId: _id, ...rest } = body;
  render(
    { ...rest, operation: "create", settings: comments },
    { title: "Create a Watch" },
  );
  const text = host.textContent ?? "";
  expect(text).toContain("Issueacme/web#26242");
  expect(text).toContain("Comment authors");
  expect(text).toContain("Everyone");
  expect(text).toContain("your own included");
  expect(text).toContain("Comments first seen after approval");
  expect(text).toContain("whether it is open or closed");
  expect(text).toContain("A closed issue stays watched");
  for (const rule of [
    "Only new comments by the chosen authors count",
    "shows more than 1,000 comments",
    "at most 1,000 comments over its life",
    "deleted ones included",
  ])
    expect(text).toContain(rule);
  expect(text).not.toContain("Every comment on the issue");
  expect(text).toContain("grants no authority to comment, close or reopen");
  expect(text).not.toContain("final check");
  expect(text).not.toContain("I_kwDO");
  expect(
    host.querySelector<HTMLAnchorElement>('a[href^="https://github.com/"]')
      ?.href,
  ).toBe("https://github.com/acme/web/issues/26242");

  act(() => root.unmount());
  host.remove();
  const named = {
    ...comments,
    state: "paused",
    source: {
      kind: "githubIssueComment",
      repo: "acme/web",
      number: 26_242,
      authors: "user",
      authorLogin: "Ada-Lovelace",
      start: { kind: "now" },
    },
  } as WatchChangeApprovalBody["settings"];
  render({ ...rest, operation: "resume", watchId: "watch-1", settings: named });
  expect(host.textContent).toContain("@Ada-Lovelace");
  expect(host.textContent).toContain("The username isn't looked up again.");
  expect(host.textContent).not.toContain("Approving reads");
});

it.each([
  ["closed", "includeCurrent", "Closed", "after a check saw it open"],
  ["reopened", "now", "Reopened", "after a check saw it closed"],
] as const)(
  "shows an issue create for %s from %s with its event, baseline and rules, and never a node ID",
  (event, start, label, help) => {
    const { before: _before, watchId: _id, ...rest } = body;
    render(
      {
        ...rest,
        operation: "create",
        settings: {
          ...settings,
          pendingMatch: false,
          source: {
            kind: "githubIssueState",
            repo: "acme/web",
            number: 26_242,
            event,
            start: { kind: start },
          },
        },
      },
      { title: "Create a Watch" },
    );
    const text = host.textContent ?? "";
    expect(text).toContain("Issueacme/web#26242");
    expect(text).not.toContain("(requested)");
    expect(text).toContain(label);
    expect(text).toContain(help);
    expect(text).toContain(
      start === "includeCurrent"
        ? "Including an issue already closed when approved"
        : "Changes first seen after approval",
    );
    expect(text).toContain("Approving reads the issue");
    expect(text).toContain("not a pull request");
    expect(text.includes("approving prompts the session right away")).toBe(
      start === "includeCurrent",
    );
    expect(text).toContain("about every five minutes");
    expect(text).toContain("grants no authority to comment, close or reopen");
    expect(text).not.toContain("I_kwDO");
    expect(
      host.querySelector<HTMLAnchorElement>('a[href^="https://github.com/"]')
        ?.href,
    ).toBe("https://github.com/acme/web/issues/26242");
  },
);

it("shows an issue resume against the state last seen, without a new read, and an unreadable locator without a link", () => {
  const issue: WatchChangeApprovalBody["settings"] = {
    ...settings,
    state: "paused",
    pendingMatch: false,
    source: {
      kind: "githubIssueState",
      repo: "acme/web",
      number: 26_242,
      event: "closed",
      start: { kind: "now" },
    },
  };
  const { before: _before, watchId: _id, ...rest } = body;
  render({ ...rest, operation: "resume", watchId: "watch-1", settings: issue });
  expect(host.textContent).toContain(
    "Resuming compares the next check with the issue state the Watch last saw",
  );
  expect(host.textContent).toContain("From the original creation");
  expect(host.textContent).not.toContain("Approving reads");

  act(() => root.unmount());
  host.remove();
  render({
    ...rest,
    operation: "resume",
    watchId: "watch-1",
    settings: {
      ...issue,
      source: { ...issue.source, number: 0 } as typeof issue.source,
    },
  });
  expect(host.textContent).toContain("Unreadable saved locator");
  expect(host.querySelector('a[href^="https://github.com/"]')).toBeNull();
});

it("explains a head change or conflict create's approval-time baseline, confirmation delay and ending", () => {
  const { before: _before, watchId: _id, ...rest } = body;
  const create = (event: "headChanged" | "conflict") =>
    render(
      {
        ...rest,
        operation: "create",
        settings: {
          ...settings,
          pendingMatch: false,
          source: {
            kind: "githubPullRequestState",
            repo: "acme/web",
            number: 7,
            event,
            start: { kind: "now" },
          },
        },
      },
      { title: "Create a Watch" },
    );

  create("headChanged");
  let text = host.textContent ?? "";
  expect(text).toContain("Head commit changed");
  expect(text).toContain("head commit as the starting point");
  expect(text).toContain("It can't tell who pushed.");
  expect(text).toContain("a merge or close ends the Watch");
  expect(text).not.toContain("right away");
  expect(text).not.toContain("account");

  act(() => root.unmount());
  host.remove();
  create("conflict");
  text = host.textContent ?? "";
  expect(text).toContain("Merge conflict");
  expect(text).toContain("one already showing must clear first");
  expect(text).toContain("two checks in a row");
  expect(text).toContain("a merge or close ends the Watch");
  expect(text).not.toContain("right away");
});

it("shows a CI create's full commit or followed pull request, outcome and limits, and never an account", () => {
  const sha = "0123456789abcdef0123456789abcdef01234567";
  const pinned: WatchChangeApprovalBody["settings"] = {
    ...settings,
    pendingMatch: false,
    source: {
      kind: "githubCi",
      repo: "acme/web",
      sha,
      event: "failed",
      start: { kind: "includeCurrent" },
    },
  };
  const { before: _before, watchId: _id, ...rest } = body;
  render(
    { ...rest, operation: "create", settings: pinned },
    { title: "Create a Watch" },
  );
  let text = host.textContent ?? "";
  expect(text).toContain("Commit");
  expect(text).toContain(`acme/web@${sha}`);
  expect(text).toContain("Outcome");
  expect(text).toContain("First failure");
  expect(text).toContain("Including the outcome when approved");
  expect(text).toContain("approving prompts the session right away");
  expect(text).toContain("stays on this commit");
  expect(text).toContain("It grants no authority to merge.");
  expect(text).not.toContain("account");
  expect(
    host.querySelector<HTMLAnchorElement>('a[href^="https://github.com/"]')
      ?.href,
  ).toBe(`https://github.com/acme/web/commit/${sha}`);

  act(() => root.unmount());
  host.remove();
  render({
    ...rest,
    operation: "resume",
    watchId: "watch-1",
    settings: {
      ...pinned,
      state: "paused",
      source: {
        kind: "githubCi",
        repo: "acme/web",
        number: 7,
        event: "succeeded",
        start: { kind: "now" },
      },
    },
  });
  text = host.textContent ?? "";
  expect(text).toContain("acme/web#7, its head at each check");
  expect(text).toContain("All checks passed");
  expect(text).toContain("From the original creation");
  expect(text).toContain(
    "compares the next check with the CI outcome the Watch last saw",
  );
  expect(text).not.toContain("right away");
  expect(text).not.toContain(sha);
  expect(
    host.querySelector<HTMLAnchorElement>('a[href^="https://github.com/"]')
      ?.href,
  ).toBe("https://github.com/acme/web/pull/7");
});

it("shows a workflow create with its workflow link, filter, start, rules and the re-read on approval, and a resume that states what a pause can miss", () => {
  const workflow: WatchChangeApprovalBody["settings"] = {
    ...settings,
    frequency: "continuous",
    pendingMatch: false,
    source: {
      kind: "githubActionsWorkflow",
      repo: "acme/web",
      workflowFile: "deploy.yml",
      event: "failures",
    },
  };
  const { before: _before, watchId: _id, ...rest } = body;
  render(
    { ...rest, operation: "create", settings: workflow },
    { title: "Create a Watch" },
  );
  const text = host.textContent ?? "";
  expect(text).toContain("Workflowdeploy.yml in acme/web");
  expect(text).toContain("Prompt onFailures");
  expect(text).toContain("Runs finished after approval");
  for (const rule of [
    "the repository and workflow must be the ones proposed, or nothing is created",
    // Only attempts already finished are suppressed (O1).
    "Attempts among them that already finished never prompt; unfinished runs are followed.",
    "couldn’t start",
    "newest 100 runs",
    "back to where the last check stopped",
    "even if a newer attempt replaced the one it saw",
    "grants no authority to rerun, cancel or approve a run",
  ])
    expect(text).toContain(rule);
  expect(text).not.toContain(
    "Those runs become the starting point and never prompt",
  );
  expect(
    [...host.querySelectorAll('a[href^="https://github.com/"]')].map((link) =>
      link.getAttribute("href"),
    ),
  ).toEqual(["https://github.com/acme/web/actions/workflows/deploy.yml"]);

  act(() => root.unmount());
  host.remove();
  render({
    ...rest,
    operation: "resume",
    watchId: "watch-1",
    settings: { ...workflow, state: "paused" },
  });
  expect(host.textContent).toContain("From the original creation");
  expect(host.textContent).toContain(
    "Resuming continues from where the Watch stopped.",
  );
  // A followed run counts deeper; only picking up a retry needs the window.
  expect(host.textContent).toContain(
    "the latest attempt of runs it was following, even beyond the newest 100",
  );
  expect(host.textContent).toContain(
    "A rerun of a run it last saw finished is picked up only while that run is among the newest 100.",
  );
  expect(host.textContent).not.toContain(
    "counts only if it is still among the newest 100",
  );
  expect(host.textContent).not.toContain("others can be missed");
  expect(host.textContent).not.toContain("Approving reads");

  act(() => root.unmount());
  host.remove();
  render({
    ...rest,
    operation: "create",
    settings: {
      ...workflow,
      source: { ...workflow.source, workflowFile: "../x.yml" },
    } as typeof workflow,
  });
  expect(host.textContent).toContain("Unreadable saved locator");
  expect(host.querySelector('a[href^="https://github.com/"]')).toBeNull();
});

it("shows a Gmail create with its exact thread, sender, start and rules, no link, and a resume that catches up", () => {
  const gmail: WatchChangeApprovalBody["settings"] = {
    ...settings,
    frequency: "continuous",
    pendingMatch: false,
    source: {
      kind: "gmailThreadReply",
      threadId: "18c2f0a1b2c3d4e5",
      senderEmail: "qa@example.com",
    },
  };
  const { before: _before, watchId: _id, ...rest } = body;
  render(
    { ...rest, operation: "create", settings: gmail },
    { title: "Create a Watch" },
  );
  const text = host.textContent ?? "";
  expect(text).toContain("Gmail thread18c2f0a1b2c3d4e5");
  expect(text).toContain("Sender filterqa@example.com");
  expect(text).toContain("Messages first seen after approval");
  for (const rule of [
    "its existing messages become the starting point",
    "drafts, sent mail, spam and trash never count",
    "doesn’t prove who sent the message",
    "at most 1,000 messages over its life",
    "grants no authority to read, send, label or archive mail",
  ])
    expect(text).toContain(rule);
  // Gmail has no page link the app can build for the account.
  expect(host.querySelector("a[href]")).toBeNull();

  act(() => root.unmount());
  host.remove();
  render({
    ...rest,
    operation: "resume",
    watchId: "watch-1",
    settings: {
      ...gmail,
      source: { kind: "gmailThreadReply", threadId: "18c2f0a1b2c3d4e5" },
      state: "paused",
    },
  });
  expect(host.textContent).toContain("Sender filterAny sender");
  expect(host.textContent).toContain("From the original creation");
  expect(host.textContent).toContain(
    "a message that arrived during the pause still counts",
  );
  expect(host.textContent).not.toContain("Approving reads");

  act(() => root.unmount());
  host.remove();
  render({
    ...rest,
    operation: "create",
    settings: {
      ...gmail,
      source: { kind: "gmailThreadReply", threadId: "bad id" },
    },
  });
  expect(host.textContent).toContain("Unreadable saved thread");
  expect(host.textContent).not.toContain("bad id");
});

it("shows an Actions run create with its run link, any outcome and the immediate wake when already finished, and a resume that checks the run again", () => {
  const run: WatchChangeApprovalBody["settings"] = {
    ...settings,
    frequency: "once",
    pendingMatch: false,
    source: { kind: "githubActionsRun", repo: "acme/web", runId: 51288089270 },
  };
  const { before: _before, watchId: _id, ...rest } = body;
  render(
    { ...rest, operation: "create", settings: run },
    { title: "Create a Watch" },
  );
  const text = host.textContent ?? "";
  expect(text).toContain("Actions runacme/web run 51288089270");
  expect(text).toContain("OutcomeFinished, whatever the conclusion");
  expect(text).toContain("Including a run already finished when approved");
  for (const rule of [
    "it must be the same run that was proposed, or nothing is created",
    "If it has already finished then, approving prompts the session right away, once, whatever the conclusion",
    "the latest attempt counts",
    "grants no authority to rerun, cancel or approve the run",
  ])
    expect(text).toContain(rule);
  expect(
    [...host.querySelectorAll('a[href^="https://github.com/"]')].map((link) =>
      link.getAttribute("href"),
    ),
  ).toEqual(["https://github.com/acme/web/actions/runs/51288089270"]);

  act(() => root.unmount());
  host.remove();
  render({
    ...rest,
    operation: "resume",
    watchId: "watch-1",
    settings: { ...run, state: "paused" },
  });
  expect(host.textContent).toContain("From the original creation");
  expect(host.textContent).toContain(
    "Resuming checks the run again. If it finished during the pause, the next check prompts the session once.",
  );
  expect(host.textContent).not.toContain("Approving reads");
});
