/**
 * The pure reads the Watch surfaces share (`docs/watches.md`, Web): control
 * keys, the Current/Ended filter with attention first, the header chip's set
 * and the edit form's settings and update (the form's model is
 * `watchEdit.test.ts`).
 *   cd app/web && pnpm exec vitest run src/lib/watches.test.ts
 */
import { describe, expect, it } from "vitest";
import { githubReviewRequestMatchRef } from "@assistant/shared/watches";
import type {
  ApprovalCard,
  JiraIssueMutationItemDisplay,
} from "@assistant/shared";
import type { WatchSummary } from "@assistant/shared/watches";
import {
  activeWatchesForSession,
  githubCiLocator,
  githubCiOutcomeLabel,
  githubCiWatchFields,
  githubIssueCommentMatchRefs,
  githubIssueCommentWatchFields,
  GITHUB_ISSUE_COMMENT_RULES,
  githubIssueEventLabel,
  GITHUB_ISSUE_EVENT_HELP,
  GITHUB_ISSUE_EVENT_LABEL,
  GITHUB_ISSUE_RULES,
  githubIssueLocator,
  githubIssueMatchRef,
  githubIssueWatchFields,
  githubCommentAuthorsLabel,
  GITHUB_COMMENT_AUTHORS_HELP,
  GITHUB_COMMENT_AUTHORS_LABEL,
  GITHUB_PULL_REQUEST_COMMENT_RULES,
  githubPullRequestCommentLocator,
  githubPullRequestCommentMatchRefs,
  githubPullRequestCommentWatchFields,
  GITHUB_REVIEW_EVENT_LABEL,
  GITHUB_REVIEW_RULES,
  GITHUB_THREAD_REPLY_RULES,
  GITHUB_THREAD_RESOLUTION_RULES,
  GITHUB_WATCH_EVENT_LABEL,
  githubReviewEventLabel,
  githubReviewVerdictLabel,
  githubReviewWatchFields,
  githubThreadReplyMatchRefs,
  githubThreadReplyWatchFields,
  githubThreadResolutionMatchRef,
  githubThreadResolutionWatchFields,
  githubWatchFields,
  localDateTimeValue,
  slackWatchFields,
  visibleWatches,
  watchAuthorFields,
  watchControlKey,
  watchEditOf,
  watchNeedsAttention,
  watchReplySeed,
  watchSettings,
  watchSourceLabel,
  GITHUB_REVIEW_REQUEST_RECIPIENT_HELP,
  GITHUB_REVIEW_REQUEST_RECIPIENT_LABEL,
  GITHUB_REVIEW_REQUEST_RULES,
  githubReviewRequestWatchFields,
  GITHUB_ACTIONS_RUN_CONCLUSION_LABEL,
  GITHUB_ACTIONS_RUN_RULES,
  githubActionsRunConclusionLabel,
  githubActionsRunWatchFields,
  GITHUB_ACTIONS_WORKFLOW_EVENT_HELP,
  GITHUB_ACTIONS_WORKFLOW_RULES,
  githubActionsWorkflowEventLabel,
  githubActionsWorkflowWatchFields,
  GMAIL_THREAD_RULES,
  gmailThreadWatchFields,
} from "./watches.ts";

function summary(
  partial: Partial<WatchSummary> & { id: string },
): WatchSummary {
  return {
    sessionId: "s1",
    name: `Watch ${partial.id}`,
    source: {
      kind: "jiraComment",
      site: "fake.atlassian.net",
      issueKey: "TEST-1",
      issueId: "1",
    },
    frequency: "once",
    state: "active",
    ...partial,
  };
}

describe("Watch control keys", () => {
  it("keeps creation per session, edits apart from pause and remove", () => {
    expect(
      watchControlKey({
        kind: "create",
        sessionId: "s1",
        name: "n",
        issueKey: "TEST-1",
        frequency: "once",
        prompt: "p",
      }),
    ).toBe("create:s1");
    expect(
      watchControlKey({ kind: "update", id: "w1", version: 0, edit: {} }),
    ).toBe("edit:w1");
    expect(watchControlKey({ kind: "setPaused", id: "w1", paused: true })).toBe(
      "w1",
    );
    expect(watchControlKey({ kind: "delete", id: "w1" })).toBe("w1");
  });
});

describe("the Watches page rows", () => {
  it("splits Current from Ended and lists attention first, then by name", () => {
    const watches = [
      summary({ id: "b", name: "Bravo" }),
      summary({ id: "a", name: "Alpha", state: "paused" }),
      summary({ id: "c", name: "Charlie", checkError: "Jira is off." }),
      summary({ id: "d", name: "Delta", state: "completed" }),
      summary({ id: "e", name: "Echo", state: "expired", checkError: "x" }),
    ];
    expect(visibleWatches(watches, "current").map((w) => w.id)).toEqual([
      "c",
      "a",
      "b",
    ]);
    expect(visibleWatches(watches, "ended").map((w) => w.id)).toEqual([
      "d",
      "e",
    ]);
  });

  it("flags a failing check or stuck delivery, never an ended Watch", () => {
    expect(watchNeedsAttention(summary({ id: "a" }))).toBe(false);
    expect(
      watchNeedsAttention(
        summary({ id: "a", delivery: { state: "failed", atMs: 1 } }),
      ),
    ).toBe(true);
    expect(
      watchNeedsAttention(
        summary({ id: "a", delivery: { state: "pending", atMs: 1 } }),
      ),
    ).toBe(false);
    expect(
      watchNeedsAttention(
        summary({
          id: "a",
          delivery: { state: "pending", atMs: 1, detail: "Session busy." },
        }),
      ),
    ).toBe(true);
    expect(
      watchNeedsAttention(
        summary({ id: "a", state: "completed", checkError: "x" }),
      ),
    ).toBe(false);
  });

  it("gives the header chip only the session's active Watches", () => {
    const watches = [
      summary({ id: "a" }),
      summary({ id: "b", state: "paused" }),
      summary({ id: "c", sessionId: "s2" }),
    ];
    expect(activeWatchesForSession(watches, "s1").map((w) => w.id)).toEqual([
      "a",
    ]);
  });
});

describe("the edit form", () => {
  const detail = {
    id: "w1",
    version: 3,
    name: "QA",
    frequency: "once" as const,
    source: {
      kind: "jiraComment" as const,
      site: "fake.atlassian.net",
      issueKey: "TEST-1",
      issueId: "1",
      start: { kind: "now" as const },
    },
    prompt: "Assess it.",
    history: [],
  };

  it("asks for exactly the fields a patch holds", () => {
    expect(
      watchEditOf({
        name: "QA reply",
        prompt: "Summarize it.",
        frequency: "continuous",
      }),
    ).toEqual({
      name: "QA reply",
      prompt: "Summarize it.",
      frequency: "continuous",
    });
  });

  it("reads the expiry from the detail and clears one with null", () => {
    const at = new Date(2027, 0, 2, 3, 4).getTime();
    expect(watchSettings(detail).expiry).toBe("");
    expect(watchEditOf({ expiry: localDateTimeValue(at) })).toEqual({
      expiresAtMs: at,
    });
    expect(watchSettings({ ...detail, expiresAtMs: at }).expiry).toBe(
      "2027-01-02T03:04",
    );
    expect(watchEditOf({ expiry: "" })).toEqual({ expiresAtMs: null });
  });
});

/** `base` with `patch` applied; an `undefined` in it removes that field. */
type Patch<T> = { [K in keyof T]?: T[K] | undefined };
function patched<T extends object>(base: T, patch: Patch<T>): T {
  const out = { ...base } as Record<string, unknown>;
  for (const [key, value] of Object.entries(patch))
    if (value === undefined) delete out[key];
    else out[key] = value;
  return out as T;
}

describe("watchReplySeed: Watch for replies only on a confirmed comment post", () => {
  const posted: JiraIssueMutationItemDisplay = {
    clientId: "c1",
    issueKey: "PA-7",
    operation: "comment",
    commentBody: "Done.",
    fieldChanges: [],
    resultCommentId: "10042",
  };
  const card = (
    patch: Patch<ApprovalCard> = {},
    jiraHost: string | null = "acme.atlassian.net",
    items: JiraIssueMutationItemDisplay[] = [posted],
  ): ApprovalCard =>
    patched<ApprovalCard>(
      {
        renderKind: "approval",
        id: "appr_1",
        sessionId: "s1",
        kind: "jiraIssue",
        title: "Comment",
        createdAt: 0,
        status: "executed",
        decision: "approved",
        body: {
          kind: "jiraIssue",
          ...(jiraHost === null ? {} : { jiraHost }),
          items,
        },
      },
      patch,
    );

  it("names the card's session, site, issue and comment", () => {
    expect(watchReplySeed(card(), 0)).toEqual({
      sessionId: "s1",
      approvalId: "appr_1",
      itemIndex: 0,
      site: "acme.atlassian.net",
      issueKey: "PA-7",
      commentId: "10042",
    });
    // A partly failed card still offers its confirmed comment.
    expect(watchReplySeed(card({ status: "failed" }), 0)).toBeDefined();
    // Legacy persisted card labels are not part of the locator.
    expect(
      watchReplySeed(card({}, undefined, [{ ...posted, clientId: "" }]), 0),
    ).toBeDefined();
    expect(watchReplySeed(card(), 1)).toBeUndefined();
  });

  it.each<[string, ApprovalCard]>([
    ["a pending card", card({ status: "pending", decision: undefined })],
    ["a rejected card", card({ status: "rejected", decision: "rejected" })],
    ["a card without a site", card({}, null)],
    ["a card on a plain-HTTP site", card({}, "http://acme.atlassian.net")],
    [
      "a failed comment",
      card({}, undefined, [{ ...posted, error: "Refused" }]),
    ],
    [
      "a comment without Jira's ID",
      card({}, undefined, [patched(posted, { resultCommentId: undefined })]),
    ],
    [
      "a malformed ID",
      card({}, undefined, [{ ...posted, resultCommentId: "10042x" }]),
    ],
    ["an edit", card({}, undefined, [{ ...posted, operation: "edit" }])],
  ])("offers nothing for %s", (_name, data) => {
    expect(watchReplySeed(data, 0)).toBeUndefined();
  });
});

describe("watchAuthorFields: only a chosen person or a typed ID narrows the Watch", () => {
  it("matches anyone only when nothing was typed", () => {
    expect(watchAuthorFields({ kind: "any", query: "  " })).toEqual({});
    expect(watchAuthorFields({ kind: "any", query: "Ada" })).toEqual({
      error: expect.stringMatching(/Choose a person from the results/),
    });
  });

  it("keeps a chosen person's exact account ID and the site it was found on", () => {
    const person = {
      kind: "person" as const,
      accountId: "qa-1",
      displayName: "QA",
      site: "acme.atlassian.net",
    };
    expect(watchAuthorFields(person)).toEqual({
      authorAccountId: "qa-1",
      site: "acme.atlassian.net",
    });
    expect(watchAuthorFields(person, "acme.atlassian.net")).toEqual({
      authorAccountId: "qa-1",
      site: "acme.atlassian.net",
    });
    expect(watchAuthorFields(person, "other.atlassian.net")).toEqual({
      error: expect.stringMatching(/found on acme.atlassian.net/),
    });
  });

  it("sends a typed account ID trimmed, and none when blank", () => {
    expect(watchAuthorFields({ kind: "id", accountId: " qa-2 " })).toEqual({
      authorAccountId: "qa-2",
    });
    expect(watchAuthorFields({ kind: "id", accountId: "" })).toEqual({});
  });
});

describe("slackWatchFields", () => {
  const draft = {
    channelId: " D0123ABCD ",
    threadTs: "0.000000",
    actorUserId: " ",
    start: "now" as const,
  };

  it("keeps exact IDs and timestamps as typed, trimmed, with an empty filter meaning anyone", () => {
    expect(slackWatchFields(draft)).toEqual({
      source: "slackThreadReply",
      channelId: "D0123ABCD",
      threadTs: "0.000000",
      start: "now",
    });
    expect(
      slackWatchFields({
        ...draft,
        threadTs: "1717426730.000100",
        actorUserId: "W0123",
        start: "afterRoot",
      }),
    ).toMatchObject({
      threadTs: "1717426730.000100",
      actorUserId: "W0123",
      start: "afterRoot",
    });
  });

  it("refuses links, names, lower case and rounded or unpadded timestamps", () => {
    for (const [patch, field] of [
      [{ channelId: "#general" }, "channel"],
      [{ channelId: "c0123abcd" }, "channel"],
      [{ channelId: "https://x.slack.com/archives/C0123ABCD" }, "channel"],
      [{ threadTs: "1717426730.0001" }, "thread"],
      [{ threadTs: "1717426730" }, "thread"],
      [{ threadTs: "01717426730.000100" }, "thread"],
      [{ actorUserId: "@alice" }, "actor"],
      [{ actorUserId: "B0123ABCD" }, "actor"],
    ] as const)
      expect(slackWatchFields({ ...draft, ...patch })).toMatchObject({ field });
  });
});

describe("githubWatchFields", () => {
  const draft = {
    repo: " acme/web.site ",
    number: " 42 ",
    event: "closed" as const,
    start: "now" as const,
  };

  it("sends exactly owner/repo and a number, trimmed, with the chosen event and start", () => {
    expect(githubWatchFields(draft)).toEqual({
      source: "githubPullRequestState",
      repo: "acme/web.site",
      number: 42,
      event: "closed",
      start: "now",
    });
    expect(
      githubWatchFields({ ...draft, event: "merged", start: "includeCurrent" }),
    ).toMatchObject({ event: "merged", start: "includeCurrent" });
  });

  it("refuses links, paths, bad numbers and a reopen that includes the current state", () => {
    for (const [patch, field] of [
      [{ repo: "https://github.com/acme/web" }, "repo"],
      [{ repo: "acme/web/pull/42" }, "repo"],
      [{ repo: "acme" }, "repo"],
      [{ repo: "acme/.." }, "repo"],
      [{ repo: "-acme/web" }, "repo"],
      [{ number: "#42" }, "number"],
      [{ number: "0" }, "number"],
      [{ number: "042" }, "number"],
      [{ number: "4.2" }, "number"],
      [{ number: "" }, "number"],
      [{ event: "reopened", start: "includeCurrent" }, "start"],
    ] as const)
      expect(githubWatchFields({ ...draft, ...patch })).toMatchObject({
        field,
      });
    expect(
      githubWatchFields({ ...draft, event: "reopened", start: "now" }),
    ).toMatchObject({ event: "reopened", start: "now" });
  });

  it("sends a head change or conflict only from now, with a readable label", () => {
    for (const event of ["headChanged", "conflict"] as const) {
      expect(githubWatchFields({ ...draft, event })).toMatchObject({
        source: "githubPullRequestState",
        event,
        start: "now",
      });
      expect(
        githubWatchFields({ ...draft, event, start: "includeCurrent" }),
      ).toEqual({
        field: "start",
        error:
          "A head change or conflict only counts once a later check sees it.",
      });
    }
    expect(GITHUB_WATCH_EVENT_LABEL.headChanged).toBe("Head commit changed");
    expect(GITHUB_WATCH_EVENT_LABEL.conflict).toBe("Merge conflict");
  });

  it("names a pull request as owner/repo#number", () => {
    expect(
      watchSourceLabel({
        kind: "githubPullRequestState",
        repo: "acme/web",
        number: 7,
      }),
    ).toBe("acme/web#7");
  });
});

describe("githubReviewWatchFields", () => {
  const draft = {
    repo: " acme/web.site ",
    number: " 42 ",
    event: "changesRequested" as const,
  };

  it("sends exactly owner/repo, a number and the event, always starting now", () => {
    expect(githubReviewWatchFields(draft)).toEqual({
      source: "githubPullRequestReview",
      repo: "acme/web.site",
      number: 42,
      event: "changesRequested",
      start: "now",
    });
  });

  it("refuses links, paths and bad numbers", () => {
    for (const [patch, field] of [
      [{ repo: "https://github.com/acme/web" }, "repo"],
      [{ repo: "acme/web/pull/42" }, "repo"],
      [{ number: "#42" }, "number"],
      [{ number: "042" }, "number"],
      [{ number: "" }, "number"],
    ] as const)
      expect(githubReviewWatchFields({ ...draft, ...patch })).toMatchObject({
        field,
      });
  });

  it("labels the events, the observed verdicts and the source, and refuses unknown values", () => {
    expect(GITHUB_REVIEW_EVENT_LABEL).toEqual({
      submitted: "Review submitted",
      approved: "Approval received",
      changesRequested: "Changes requested",
    });
    expect(githubReviewEventLabel("approved")).toBe("Approval received");
    expect(githubReviewEventLabel("toString")).toBeUndefined();
    expect(
      ["approved", "changesRequested", "commented", "dismissed", 1].map(
        githubReviewVerdictLabel,
      ),
    ).toEqual([
      "Approved",
      "Changes requested",
      "Reviewed",
      undefined,
      undefined,
    ]);
    expect(
      watchSourceLabel({
        kind: "githubPullRequestReview",
        repo: "acme/web",
        number: 7,
      }),
    ).toBe("Reviews acme/web#7");
    for (const rule of ["other accounts", "inline-only", "final check"])
      expect(GITHUB_REVIEW_RULES).toContain(rule);
  });
});

describe("githubThreadReplyWatchFields", () => {
  it("sends exactly the parsed repository, number and original comment, always starting now", () => {
    expect(
      githubThreadReplyWatchFields({
        link: " https://github.com/acme/web.site/pull/42#discussion_r3520011234 ",
      }),
    ).toEqual({
      source: "githubReviewThreadReply",
      repo: "acme/web.site",
      number: 42,
      rootCommentId: 3_520_011_234,
      start: "now",
    });
  });

  it("refuses anything but the canonical link, on the link field", () => {
    for (const link of [
      "",
      "acme/web#42",
      "51",
      "https://github.com/acme/web/pull/42",
      "https://github.com/acme/web/pull/42#issuecomment-51",
      "https://github.com/acme/web/pull/42/files#discussion_r51",
      "https://github.com/acme/web/pull/042#discussion_r51",
      "https://github.com/acme/web/pull/1000000000000#discussion_r51",
      "http://github.com/acme/web/pull/42#discussion_r51",
    ])
      expect([link, githubThreadReplyWatchFields({ link })]).toEqual([
        link,
        { field: "link", error: expect.stringContaining("original comment") },
      ]);
  });

  it("labels the source with its pull request and original comment, and states the rules", () => {
    expect(
      watchSourceLabel({
        kind: "githubReviewThreadReply",
        repo: "acme/web",
        number: 7,
        rootCommentId: 51,
      }),
    ).toBe("Discussion acme/web#7, comment 51");
    // A damaged saved locator arrives as empty scalars and names nothing.
    for (const damaged of [
      { repo: "", number: 0, rootCommentId: 0 },
      { repo: "acme/web", number: 7, rootCommentId: 0 },
      { repo: "", number: 7, rootCommentId: 51 },
    ])
      expect(
        watchSourceLabel({ kind: "githubReviewThreadReply", ...damaged }),
      ).toBe("Discussion with an unreadable saved locator");
    for (const rule of [
      "direct replies",
      "other accounts",
      "your own",
      "final check",
    ])
      expect(GITHUB_THREAD_REPLY_RULES).toContain(rule);
  });
});

describe("githubThreadResolutionWatchFields", () => {
  it("sends exactly the parsed repository, number and original comment, always starting now", () => {
    expect(
      githubThreadResolutionWatchFields({
        link: " https://github.com/acme/web.site/pull/2147483647#discussion_r3520011234 ",
      }),
    ).toEqual({
      source: "githubReviewThreadResolved",
      repo: "acme/web.site",
      number: 2_147_483_647,
      rootCommentId: 3_520_011_234,
      start: "now",
    });
  });

  it("refuses anything but the canonical link, and a number GraphQL can't read, on the link field", () => {
    for (const link of [
      "",
      "acme/web#42",
      "https://github.com/acme/web/pull/42",
      "https://github.com/acme/web/pull/42#issuecomment-51",
      "https://github.com/acme/web/pull/42/files#discussion_r51",
      "https://github.com/acme/web/pull/2147483648#discussion_r51",
      "http://github.com/acme/web/pull/42#discussion_r51",
    ])
      expect([link, githubThreadResolutionWatchFields({ link })]).toEqual([
        link,
        { field: "link", error: expect.stringContaining("original comment") },
      ]);
  });

  it("labels the source and states the rules", () => {
    expect(
      watchSourceLabel({
        kind: "githubReviewThreadResolved",
        repo: "acme/web",
        number: 7,
        rootCommentId: 51,
      }),
    ).toBe("Resolution of acme/web#7, comment 51");
    for (const damaged of [
      { repo: "", number: 0, rootCommentId: 0 },
      { repo: "acme/web", number: 2_147_483_648, rootCommentId: 51 },
      { repo: "acme/web", number: 7, rootCommentId: 0 },
    ])
      expect(
        watchSourceLabel({ kind: "githubReviewThreadResolved", ...damaged }),
      ).toBe("Discussion resolution with an unreadable saved locator");
    for (const rule of [
      "whoever resolved it",
      "already resolved",
      "can be missed",
      "reopened",
      "final check",
    ])
      expect(GITHUB_THREAD_RESOLUTION_RULES).toContain(rule);
  });

  it("links only an exact resolution ref with a count of one, never a mixed or reply match", () => {
    const ref = {
      kind: "githubReviewThreadResolved",
      repo: "acme/web",
      number: 7,
      rootCommentId: 51,
    } as const;
    expect(
      githubThreadResolutionMatchRef({ count: 1, threadResolution: ref }),
    ).toEqual(ref);
    for (const match of [
      undefined,
      null,
      "x",
      { count: 2, threadResolution: ref },
      { threadResolution: ref },
      { count: 1, threadResolution: [ref] },
      { count: 1, threadResolution: { ...ref, threadId: "PRRT_x" } },
      {
        count: 1,
        threadResolution: { ...ref, kind: "githubReviewThreadReply" },
      },
      { count: 1, threadResolution: { ...ref, rootCommentId: 0 } },
      { count: 1, threadResolution: ref, threadReplies: [] },
      { count: 1, threadResolution: ref, pullRequest: {} },
    ])
      expect([match, githubThreadResolutionMatchRef(match)]).toEqual([
        match,
        undefined,
      ]);
    expect(
      githubThreadReplyMatchRefs({
        count: 1,
        threadReplies: [],
        threadResolution: ref,
      }),
    ).toBeUndefined();
  });
});

describe("githubPullRequestCommentWatchFields", () => {
  const draft = {
    repo: " acme/web ",
    number: " 2147483647 ",
    authors: "user" as const,
    authorLogin: "  @Ada-Lovelace ",
  };

  it("sends the trimmed repository and number, the explicit filter and, for one user, the bare username with its case, always starting now", () => {
    expect(githubPullRequestCommentWatchFields(draft)).toEqual({
      source: "githubPullRequestComment",
      repo: "acme/web",
      number: 2_147_483_647,
      authors: "user",
      authorLogin: "Ada-Lovelace",
      start: "now",
    });
    for (const authors of ["all", "bots"] as const)
      expect(
        githubPullRequestCommentWatchFields({ ...draft, authors }),
      ).toEqual({
        source: "githubPullRequestComment",
        repo: "acme/web",
        number: 2_147_483_647,
        authors,
        start: "now",
      });
  });

  it("assumes no filter, strips only one @, and refuses each bad field in place", () => {
    expect(
      githubPullRequestCommentWatchFields({ ...draft, authors: "" }),
    ).toEqual({ field: "authors", error: expect.any(String) });
    for (const authorLogin of [
      "",
      "  ",
      "@@ada",
      "@",
      "ada lovelace",
      "https://github.com/ada",
      "a".repeat(40),
      "-ada",
    ])
      expect([
        authorLogin,
        githubPullRequestCommentWatchFields({ ...draft, authorLogin }),
      ]).toEqual([
        authorLogin,
        { field: "authorLogin", error: expect.any(String) },
      ]);
    for (const repo of [
      "",
      "acme",
      "https://github.com/acme/web",
      "acme/web/pull/7",
    ])
      expect(
        githubPullRequestCommentWatchFields({ ...draft, repo }),
      ).toMatchObject({ field: "repo" });
    for (const number of ["", "0", "07", "2147483648", "1.5", "-7", "#7"])
      expect([
        number,
        githubPullRequestCommentWatchFields({ ...draft, number }),
      ]).toEqual([number, { field: "number", error: expect.any(String) }]);
  });

  it("labels the source and the filter, and explains every filter and the rules", () => {
    const source = {
      kind: "githubPullRequestComment",
      repo: "acme/web",
      number: 7,
    } as const;
    expect(watchSourceLabel(source)).toBe("Comments on acme/web#7");
    expect(githubPullRequestCommentLocator(source)).toBe("acme/web#7");
    for (const damaged of [
      { repo: "", number: 7 },
      { repo: "acme/web", number: 2_147_483_648 },
      { repo: "acme/web", number: 0 },
    ]) {
      expect(watchSourceLabel({ ...source, ...damaged })).toBe(
        "Pull request comments with an unreadable saved locator",
      );
      expect(
        githubPullRequestCommentLocator({ ...source, ...damaged }),
      ).toBeUndefined();
    }
    expect(GITHUB_COMMENT_AUTHORS_LABEL).toEqual({
      all: "Everyone",
      bots: "Bots",
      user: "One user",
    });
    expect(githubCommentAuthorsLabel({ authors: "all" })).toBe("Everyone");
    expect(githubCommentAuthorsLabel({ authors: "bots" })).toBe("Bots");
    expect(
      githubCommentAuthorsLabel({ authors: "user", authorLogin: "Ada" }),
    ).toBe("@Ada");
    expect(
      githubCommentAuthorsLabel({ authors: "user", authorLogin: "" }),
    ).toBe("A user whose saved username is unreadable");
    expect(GITHUB_COMMENT_AUTHORS_HELP.all).toContain("your own included");
    expect(GITHUB_COMMENT_AUTHORS_HELP.all).toContain("Continuous");
    expect(GITHUB_COMMENT_AUTHORS_HELP.bots).toContain("GitHub itself");
    expect(GITHUB_COMMENT_AUTHORS_HELP.user).toContain("rename");
    for (const rule of [
      "general comments",
      "never inline review comments",
      "already there",
      "edits",
      "final check",
    ])
      expect(GITHUB_PULL_REQUEST_COMMENT_RULES).toContain(rule);
  });

  it("links only exact comment refs a check writes, never a mixed, foreign or miscounted match", () => {
    const ref = (commentId: number, createdAtMs = 1_000) =>
      ({
        kind: "githubPullRequestComment",
        repo: "acme/web",
        number: 7,
        commentId,
        createdAtMs,
      }) as const;
    const three = [ref(3, 1_000), ref(1, 2_000), ref(2, 2_000)];
    expect(
      githubPullRequestCommentMatchRefs({ count: 5, prComments: three }),
    ).toEqual(three);
    expect(
      githubPullRequestCommentMatchRefs({ count: 1, prComments: [ref(9)] }),
    ).toEqual([ref(9)]);
    for (const match of [
      undefined,
      null,
      "x",
      { count: 2, prComments: [ref(9)] },
      { count: 0, prComments: [] },
      { count: 1001, prComments: three },
      { count: 1, prComments: ref(9) },
      { prComments: [ref(9)] },
      { count: 2, prComments: [ref(2, 2_000), ref(1, 1_000)] },
      { count: 2, prComments: [ref(1), ref(1)] },
      { count: 1, prComments: [{ ...ref(9), body: "x" }] },
      { count: 1, prComments: [{ ...ref(9), repo: "acme/../web" }] },
      { count: 1, prComments: [{ ...ref(9), commentId: 0 }] },
      { count: 1, prComments: [{ ...ref(9), createdAtMs: 1.5 }] },
      { count: 2, prComments: [ref(1), { ...ref(2), number: 8 }] },
      {
        count: 1,
        prComments: [{ ...ref(9), kind: "githubReviewThreadReply" }],
      },
      { count: 1, prComments: [ref(9)], threadReplies: [] },
      { count: 1, prComments: [ref(9)], comments: [] },
    ])
      expect([match, githubPullRequestCommentMatchRefs(match)]).toEqual([
        match,
        undefined,
      ]);
    const thread = {
      kind: "githubReviewThreadResolved",
      repo: "acme/web",
      number: 7,
      rootCommentId: 51,
    } as const;
    expect(
      githubThreadResolutionMatchRef({
        count: 1,
        threadResolution: thread,
        prComments: [ref(9)],
      }),
    ).toBeUndefined();
    expect(
      githubThreadReplyMatchRefs({
        count: 1,
        threadReplies: [],
        prComments: [ref(9)],
      }),
    ).toBeUndefined();
  });
});

describe("githubIssueCommentWatchFields", () => {
  const draft = {
    repo: " acme/web ",
    number: " 2147483647 ",
    authors: "user" as const,
    authorLogin: "  @Ada-Lovelace ",
  };

  it("sends the trimmed repository and issue number, the explicit filter and, for one user, the bare username with its case, always starting now", () => {
    expect(githubIssueCommentWatchFields(draft)).toEqual({
      source: "githubIssueComment",
      repo: "acme/web",
      number: 2_147_483_647,
      authors: "user",
      authorLogin: "Ada-Lovelace",
      start: "now",
    });
    for (const authors of ["all", "bots"] as const)
      expect(githubIssueCommentWatchFields({ ...draft, authors })).toEqual({
        source: "githubIssueComment",
        repo: "acme/web",
        number: 2_147_483_647,
        authors,
        start: "now",
      });
  });

  it("assumes no filter and refuses each bad field in place", () => {
    expect(githubIssueCommentWatchFields({ ...draft, authors: "" })).toEqual({
      field: "authors",
      error: expect.any(String),
    });
    for (const authorLogin of ["", "@@ada", "ada lovelace", "-ada"])
      expect(
        githubIssueCommentWatchFields({ ...draft, authorLogin }),
      ).toMatchObject({ field: "authorLogin" });
    for (const repo of ["", "acme", "https://github.com/acme/web"])
      expect(githubIssueCommentWatchFields({ ...draft, repo })).toMatchObject({
        field: "repo",
      });
    for (const number of ["", "0", "07", "2147483648", "#7"])
      expect([
        number,
        githubIssueCommentWatchFields({ ...draft, number }),
      ]).toEqual([
        number,
        { field: "number", error: "Enter the issue number." },
      ]);
  });

  it("labels the source and states the rules: closed issues stay watched, close and reopen never count", () => {
    const source = {
      kind: "githubIssueComment",
      repo: "acme/web",
      number: 7,
    } as const;
    expect(watchSourceLabel(source)).toBe("Comments on issue acme/web#7");
    expect(watchSourceLabel({ ...source, repo: "", number: 0 })).toBe(
      "Issue comments with an unreadable saved locator",
    );
    // Only the filter's comments match, while both limits count every
    // comment, whoever wrote it.
    expect(GITHUB_ISSUE_COMMENT_RULES).not.toContain("Every comment");
    for (const rule of [
      "Only new comments by the chosen authors count",
      "shows more than 1,000 comments",
      "at most 1,000 comments over its life",
      "deleted ones included",
      "create a new Watch",
      "already there",
      "edits",
      "closed issue stays watched",
      "closing or reopening it never matches",
      "five minutes",
    ])
      expect(GITHUB_ISSUE_COMMENT_RULES).toContain(rule);
  });

  it("links only exact issue comment refs a check writes, never a mixed, pull request or miscounted match", () => {
    const ref = (commentId: number, createdAtMs = 1_000) =>
      ({
        kind: "githubIssueComment",
        repo: "acme/web",
        number: 7,
        commentId,
        createdAtMs,
      }) as const;
    const three = [ref(3, 1_000), ref(1, 2_000), ref(2, 2_000)];
    expect(
      githubIssueCommentMatchRefs({ count: 5, issueComments: three }),
    ).toEqual(three);
    for (const match of [
      undefined,
      { count: 2, issueComments: [ref(9)] },
      { count: 1001, issueComments: three },
      { count: 2, issueComments: [ref(2, 2_000), ref(1, 1_000)] },
      { count: 1, issueComments: [{ ...ref(9), body: "x" }] },
      { count: 1, issueComments: [{ ...ref(9), number: 2_147_483_648 }] },
      {
        count: 1,
        issueComments: [{ ...ref(9), kind: "githubPullRequestComment" }],
      },
      { count: 1, issueComments: [ref(9)], prComments: [] },
      { count: 1, issueComments: [ref(9)], issue: {} },
    ])
      expect([match, githubIssueCommentMatchRefs(match)]).toEqual([
        match,
        undefined,
      ]);
    // Each sibling refuses a match that also carries issue comment refs.
    const prRef = { ...ref(9), kind: "githubPullRequestComment" };
    expect(
      githubPullRequestCommentMatchRefs({
        count: 1,
        prComments: [prRef],
        issueComments: [ref(9)],
      }),
    ).toBeUndefined();
    expect(
      githubIssueMatchRef({
        count: 1,
        issue: {
          kind: "githubIssueState",
          repo: "acme/web",
          number: 7,
          event: "closed",
          current: false,
        },
        issueComments: [ref(9)],
      }),
    ).toBeUndefined();
    expect(
      githubThreadReplyMatchRefs({
        count: 1,
        threadReplies: [],
        issueComments: [ref(9)],
      }),
    ).toBeUndefined();
  });
});

describe("githubReviewRequestWatchFields", () => {
  it("sends the trimmed repository and recipient, always counting pending requests", () => {
    for (const recipient of ["me", "teams", "both"] as const)
      expect(
        githubReviewRequestWatchFields({ repo: " acme/web ", recipient }),
      ).toEqual({
        source: "githubReviewRequest",
        repo: "acme/web",
        recipient,
        start: "includeCurrent",
      });
  });

  it("refuses each bad field in place", () => {
    for (const repo of ["", "acme", "https://github.com/acme/web"])
      expect(
        githubReviewRequestWatchFields({ repo, recipient: "me" }),
      ).toMatchObject({ field: "repo" });
    expect(
      githubReviewRequestWatchFields({
        repo: "acme/web",
        recipient: "everyone" as "me",
      }),
    ).toEqual({ field: "recipient", error: expect.any(String) });
  });

  it("labels the source and states the immediate wake, scope, team visibility and limits", () => {
    const source = { kind: "githubReviewRequest", repo: "acme/web" } as const;
    expect(watchSourceLabel(source)).toBe("Review requests in acme/web");
    expect(watchSourceLabel({ ...source, repo: "" })).toBe(
      "Review requests with an unreadable saved repository",
    );
    expect(GITHUB_REVIEW_REQUEST_RECIPIENT_LABEL).toEqual({
      me: "Me",
      teams: "My teams",
      both: "Me and my teams",
    });
    for (const rule of [
      "already pending count as soon as the Watch is created",
      "wake the session right away",
      "drafts included",
      "five minutes",
      "more than 1,000 open pull requests",
      "more than 100 pending requests",
      "at most 1,000 requests",
    ])
      expect(GITHUB_REVIEW_REQUEST_RULES).toContain(rule);
    for (const rule of ["visibly belong", "at most 99", "Me works instead"])
      expect(GITHUB_REVIEW_REQUEST_RECIPIENT_HELP.teams).toContain(rule);
    expect(GITHUB_REVIEW_REQUEST_RECIPIENT_HELP.me).not.toContain("team");
  });

  it("both explains the same team ceiling, failure without narrowing and Me alternative as My teams", () => {
    for (const recipient of ["teams", "both"] as const)
      for (const rule of [
        "visibly belong",
        "at most 99",
        "fail instead of counting fewer requests",
        "choosing Me works instead",
      ])
        expect(GITHUB_REVIEW_REQUEST_RECIPIENT_HELP[recipient]).toContain(rule);
    expect(GITHUB_REVIEW_REQUEST_RECIPIENT_HELP.both).toContain("name you");
  });

  it("U8: each recipient states what GitHub must show for it; Me needs no extra access and the team choices offer Me when team detail is hidden", () => {
    expect(GITHUB_REVIEW_REQUEST_RECIPIENT_HELP.me).toContain(
      "Requests that name you.",
    );
    expect(GITHUB_REVIEW_REQUEST_RECIPIENT_HELP.me).toContain(
      "no extra GitHub access",
    );
    expect(GITHUB_REVIEW_REQUEST_RECIPIENT_HELP.me).not.toContain("team");
    for (const recipient of ["teams", "both"] as const)
      for (const rule of [
        "GitHub must show which team each request is for",
        "If GitHub hides that",
        "choosing Me works instead",
      ])
        expect(GITHUB_REVIEW_REQUEST_RECIPIENT_HELP[recipient]).toContain(rule);
  });

  it("only an exact review request match links, and every sibling refuses a match carrying one", () => {
    const reviewRequests = {
      kind: "githubReviewRequest",
      repo: "acme/web",
      recipient: "both",
      numbers: [2, 5, 6],
      current: false,
    } as const;
    expect(githubReviewRequestMatchRef({ count: 3, reviewRequests })).toEqual(
      reviewRequests,
    );
    for (const match of [
      { count: 2, reviewRequests },
      { count: 3, reviewRequests: { ...reviewRequests, numbers: [5, 2, 6] } },
      { count: 3, reviewRequests, issue: {} },
      { count: 3, reviewRequests: { ...reviewRequests, url: "x" } },
    ])
      expect([match, githubReviewRequestMatchRef(match)]).toEqual([
        match,
        undefined,
      ]);
    const commentRef = {
      kind: "githubIssueComment",
      repo: "acme/web",
      number: 7,
      commentId: 9,
      createdAtMs: 1_000,
    } as const;
    expect(
      githubIssueCommentMatchRefs({
        count: 1,
        issueComments: [commentRef],
        reviewRequests,
      }),
    ).toBeUndefined();
    expect(
      githubPullRequestCommentMatchRefs({
        count: 1,
        prComments: [{ ...commentRef, kind: "githubPullRequestComment" }],
        reviewRequests,
      }),
    ).toBeUndefined();
    expect(
      githubIssueMatchRef({
        count: 1,
        issue: {
          kind: "githubIssueState",
          repo: "acme/web",
          number: 7,
          event: "closed",
          current: false,
        },
        reviewRequests,
      }),
    ).toBeUndefined();
    expect(
      githubThreadReplyMatchRefs({
        count: 1,
        threadReplies: [],
        reviewRequests,
      }),
    ).toBeUndefined();
    expect(
      githubThreadResolutionMatchRef({
        count: 1,
        threadResolution: {},
        reviewRequests,
      }),
    ).toBeUndefined();
  });
});

describe("githubActionsRunWatchFields", () => {
  const draft = {
    mode: "url" as const,
    url: "",
    repo: "",
    runId: "",
  };

  it("sends the trimmed link in link mode, or the trimmed repository and numeric run ID, always Once", () => {
    expect(
      githubActionsRunWatchFields({
        ...draft,
        url: " https://github.com/acme/web/actions/runs/51288089270 ",
        repo: "ignored/repo",
        runId: "1",
      }),
    ).toEqual({
      source: "githubActionsRun",
      frequency: "once",
      url: "https://github.com/acme/web/actions/runs/51288089270",
    });
    expect(
      githubActionsRunWatchFields({
        ...draft,
        mode: "id",
        url: "https://github.com/ignored/repo/actions/runs/1",
        repo: " acme/web ",
        runId: " 51288089270 ",
      }),
    ).toEqual({
      source: "githubActionsRun",
      frequency: "once",
      repo: "acme/web",
      runId: 51288089270,
    });
  });

  it("refuses each bad field in place", () => {
    for (const url of [
      "",
      "https://github.com/acme/web/actions/runs/1/attempts/2",
      "https://github.com/acme/web/actions/runs/1/job/2",
      "https://github.com/acme/web/actions/runs/01",
      "https://github.com/acme/web/actions/runs/1?x=1",
      "http://github.com/acme/web/actions/runs/1",
      "https://github.com/acme/web/pull/1",
    ])
      expect([url, githubActionsRunWatchFields({ ...draft, url })]).toEqual([
        url,
        { field: "url", error: expect.stringContaining("run link") },
      ]);
    for (const repo of ["", "acme", "https://github.com/acme/web"])
      expect(
        githubActionsRunWatchFields({ ...draft, mode: "id", repo, runId: "1" }),
      ).toEqual({
        field: "repo",
        error: expect.stringContaining("owner/repo"),
      });
    for (const runId of ["", "0", "01", "1.5", "-1", "1000000000000", "abc"])
      expect(
        githubActionsRunWatchFields({
          ...draft,
          mode: "id",
          repo: "acme/web",
          runId,
        }),
      ).toEqual({ field: "runId", error: expect.stringContaining("digits") });
  });

  it("labels the source, every conclusion and the once-only rules with the immediate wake", () => {
    const source = {
      kind: "githubActionsRun",
      repo: "acme/web",
      runId: 51288089270,
    } as const;
    expect(watchSourceLabel(source)).toBe(
      "Actions run 51288089270 in acme/web",
    );
    expect(watchSourceLabel({ ...source, repo: "", runId: 0 })).toBe(
      "Actions run with an unreadable saved locator",
    );
    expect(GITHUB_ACTIONS_RUN_CONCLUSION_LABEL).toEqual({
      success: "Succeeded",
      failure: "Failed",
      cancelled: "Cancelled",
      timed_out: "Timed out",
      action_required: "Action required",
      neutral: "Neutral",
      skipped: "Skipped",
      stale: "Stale",
      startup_failure: "Startup failure",
      other: "Finished with another conclusion",
      unavailable: "Finished with no conclusion",
    });
    expect(githubActionsRunConclusionLabel("failure")).toBe("Failed");
    for (const value of ["SUCCESS", "in_progress", null, 1, "toString"])
      expect(githubActionsRunConclusionLabel(value)).toBeUndefined();
    for (const rule of [
      "Prompts once",
      "whatever its conclusion",
      "already finished when the Watch is created wakes the session right away",
      "five minutes",
      "latest attempt counts",
    ])
      expect(GITHUB_ACTIONS_RUN_RULES).toContain(rule);
  });

  it("every sibling refuses a match carrying a run ref", () => {
    const actionsRun = {
      kind: "githubActionsRun",
      repo: "acme/web",
      runId: 51288089270,
      attempt: 1,
      conclusion: "failure",
      current: false,
    } as const;
    const commentRef = {
      kind: "githubIssueComment",
      repo: "acme/web",
      number: 7,
      commentId: 9,
      createdAtMs: 1_000,
    } as const;
    expect(
      githubIssueCommentMatchRefs({
        count: 1,
        issueComments: [commentRef],
        actionsRun,
      }),
    ).toBeUndefined();
    expect(
      githubPullRequestCommentMatchRefs({
        count: 1,
        prComments: [{ ...commentRef, kind: "githubPullRequestComment" }],
        actionsRun,
      }),
    ).toBeUndefined();
    expect(
      githubIssueMatchRef({
        count: 1,
        issue: {
          kind: "githubIssueState",
          repo: "acme/web",
          number: 7,
          event: "closed",
          current: false,
        },
        actionsRun,
      }),
    ).toBeUndefined();
    expect(
      githubThreadReplyMatchRefs({ count: 1, threadReplies: [], actionsRun }),
    ).toBeUndefined();
    expect(
      githubThreadResolutionMatchRef({
        count: 1,
        threadResolution: {},
        actionsRun,
      }),
    ).toBeUndefined();
    expect(
      githubReviewRequestMatchRef({
        count: 1,
        reviewRequests: {
          kind: "githubReviewRequest",
          repo: "acme/web",
          recipient: "me",
          numbers: [2],
          current: false,
        },
        actionsRun,
      }),
    ).toBeUndefined();
  });
});

describe("githubIssueWatchFields", () => {
  const draft = {
    repo: " acme/web ",
    number: " 26242 ",
    event: "closed",
    start: "now",
  } as const;

  it("sends the trimmed repository and number with the chosen event, starting now by default", () => {
    expect(githubIssueWatchFields(draft)).toEqual({
      source: "githubIssueState",
      repo: "acme/web",
      number: 26_242,
      event: "closed",
      start: "now",
    });
    expect(
      githubIssueWatchFields({ ...draft, start: "includeCurrent" }),
    ).toMatchObject({ event: "closed", start: "includeCurrent" });
    expect(githubIssueWatchFields({ ...draft, event: "reopened" })).toEqual({
      source: "githubIssueState",
      repo: "acme/web",
      number: 26_242,
      event: "reopened",
      start: "now",
    });
    expect(
      githubIssueWatchFields({ ...draft, number: "2147483647" }),
    ).toMatchObject({ number: 2_147_483_647 });
  });

  it("refuses links, paths, numbers GraphQL can't read and a reopen that includes the current state, each on its own field", () => {
    for (const repo of [
      "acme",
      "https://github.com/acme/web",
      "acme/web/issues/7",
    ])
      expect(githubIssueWatchFields({ ...draft, repo })).toMatchObject({
        field: "repo",
      });
    for (const number of ["0", "-1", "1.5", "2147483648", "#7", "7a", ""])
      expect(githubIssueWatchFields({ ...draft, number })).toMatchObject({
        field: "number",
        error: "Enter the issue number.",
      });
    expect(
      githubIssueWatchFields({
        ...draft,
        event: "reopened",
        start: "includeCurrent",
      }),
    ).toMatchObject({ field: "start" });
  });

  it("labels the events and the source, explains the rules and refuses unknown values", () => {
    const source = {
      kind: "githubIssueState",
      repo: "acme/web",
      number: 26_242,
    } as const;
    expect(watchSourceLabel(source)).toBe("Issue acme/web#26242");
    expect(githubIssueLocator(source)).toBe("acme/web#26242");
    for (const damaged of [
      { repo: "", number: 7 },
      { repo: "acme/web", number: 0 },
      { repo: "acme/web", number: 2_147_483_648 },
    ]) {
      expect(watchSourceLabel({ ...source, ...damaged })).toBe(
        "Issue with an unreadable saved locator",
      );
      expect(githubIssueLocator({ ...source, ...damaged })).toBeUndefined();
    }
    expect(GITHUB_ISSUE_EVENT_LABEL).toEqual({
      closed: "Closed",
      reopened: "Reopened",
    });
    expect(githubIssueEventLabel("closed")).toBe("Closed");
    expect(githubIssueEventLabel("merged")).toBeUndefined();
    expect(GITHUB_ISSUE_EVENT_HELP.closed).toContain(
      "after a check saw it open",
    );
    expect(GITHUB_ISSUE_EVENT_HELP.reopened).toContain(
      "after a check saw it closed",
    );
    for (const rule of [
      "five minutes",
      "can be missed",
      "Comments",
      "pull request",
    ])
      expect(GITHUB_ISSUE_RULES).toContain(rule);
  });

  it("links only an exact issue ref with a count of one, current only for closed, never a mixed or foreign match", () => {
    const ref = {
      kind: "githubIssueState",
      repo: "acme/web",
      number: 26_242,
      event: "closed",
      current: false,
    } as const;
    expect(githubIssueMatchRef({ count: 1, issue: ref })).toEqual(ref);
    expect(
      githubIssueMatchRef({ count: 1, issue: { ...ref, current: true } }),
    ).toEqual({ ...ref, current: true });
    expect(
      githubIssueMatchRef({ count: 1, issue: { ...ref, event: "reopened" } }),
    ).toEqual({ ...ref, event: "reopened" });
    for (const match of [
      undefined,
      null,
      "x",
      { issue: ref },
      { count: 2, issue: ref },
      { count: 1, issue: [ref] },
      { count: 1, issue: { ...ref, current: "true" } },
      { count: 1, issue: { ...ref, event: "reopened", current: true } },
      { count: 1, issue: { ...ref, event: "merged" } },
      { count: 1, issue: { ...ref, kind: "githubPullRequestState" } },
      { count: 1, issue: { ...ref, repo: "acme/../web" } },
      { count: 1, issue: { ...ref, number: 0 } },
      { count: 1, issue: { ...ref, number: 2_147_483_648 } },
      { count: 1, issue: { ...ref, title: "x" } },
      { count: 1, issue: { ...ref, url: "https://evil.example/" } },
      (({ current: _c, ...rest }) => ({ count: 1, issue: rest }))(ref),
      { count: 1, issue: ref, pullRequest: {} },
      { count: 1, issue: ref, prComments: [] },
      { count: 1, issue: ref, comments: [] },
      { count: 1, issue: ref, threadResolution: {} },
    ])
      expect([match, githubIssueMatchRef(match)]).toEqual([match, undefined]);
    // An issue ref mixed into another kind's match links nothing there either.
    expect(
      githubThreadResolutionMatchRef({
        count: 1,
        threadResolution: {
          kind: "githubReviewThreadResolved",
          repo: "acme/web",
          number: 7,
          rootCommentId: 51,
        },
        issue: ref,
      }),
    ).toBeUndefined();
    expect(
      githubPullRequestCommentMatchRefs({
        count: 1,
        prComments: [
          {
            kind: "githubPullRequestComment",
            repo: "acme/web",
            number: 7,
            commentId: 9,
            createdAtMs: 1_000,
          },
        ],
        issue: ref,
      }),
    ).toBeUndefined();
    expect(
      githubThreadReplyMatchRefs({ count: 1, threadReplies: [], issue: ref }),
    ).toBeUndefined();
  });
});

describe("githubCiWatchFields", () => {
  const sha = "0123456789ABCDEF0123456789abcdef01234567";
  const draft = {
    repo: " acme/web ",
    target: "pullRequest" as const,
    number: " 42 ",
    sha: "",
    event: "failed" as const,
    start: "now" as const,
  };

  it("sends only the chosen target: a number to follow, or the full SHA lowercased", () => {
    expect(githubCiWatchFields({ ...draft, sha })).toEqual({
      source: "githubCi",
      repo: "acme/web",
      number: 42,
      event: "failed",
      start: "now",
    });
    expect(
      githubCiWatchFields({
        ...draft,
        target: "commit",
        sha: ` ${sha} `,
        event: "succeeded",
        start: "includeCurrent",
      }),
    ).toEqual({
      source: "githubCi",
      repo: "acme/web",
      sha: sha.toLowerCase(),
      event: "succeeded",
      start: "includeCurrent",
    });
  });

  it("refuses links, short SHAs, branch names and bad numbers on their own field", () => {
    for (const [patch, field] of [
      [{ repo: "https://github.com/acme/web" }, "repo"],
      [{ repo: "acme" }, "repo"],
      [{ number: "#42" }, "number"],
      [{ number: "0" }, "number"],
      [{ number: "" }, "number"],
      [{ target: "commit", sha: sha.slice(0, 12) }, "sha"],
      [{ target: "commit", sha: "main" }, "sha"],
      [{ target: "commit", sha: `${sha}0` }, "sha"],
      [{ target: "commit", sha: "" }, "sha"],
    ] as const)
      expect(githubCiWatchFields({ ...draft, ...patch })).toMatchObject({
        field,
      });
  });

  it("names a followed pull request and a pinned commit, and labels only known outcomes", () => {
    expect(githubCiLocator({ repo: "acme/web", number: 7 })).toBe("acme/web#7");
    expect(githubCiLocator({ repo: "acme/web", sha: sha.toLowerCase() })).toBe(
      "acme/web@0123456789ab",
    );
    expect(
      watchSourceLabel({ kind: "githubCi", repo: "acme/web", number: 7 }),
    ).toBe("CI acme/web#7");
    expect(githubCiOutcomeLabel("failing")).toBe(
      "Failed while other checks still ran",
    );
    expect(githubCiOutcomeLabel("success")).toBe("All checks passed");
    for (const outcome of ["pending", "none", "toString", 1, null])
      expect(githubCiOutcomeLabel(outcome)).toBeUndefined();
  });
});

describe("githubActionsWorkflowWatchFields", () => {
  const draft = {
    repo: " acme/web ",
    workflowFile: " deploy.yml ",
    event: "failures" as const,
  };

  it("sends the trimmed repository, file name and filter, nothing else", () => {
    expect(githubActionsWorkflowWatchFields(draft)).toEqual({
      source: "githubActionsWorkflow",
      repo: "acme/web",
      workflowFile: "deploy.yml",
      event: "failures",
    });
    const long = `${"a".repeat(91)}.yml`;
    expect(
      githubActionsWorkflowWatchFields({
        ...draft,
        workflowFile: long,
        event: "completed",
      }),
    ).toMatchObject({ workflowFile: long, event: "completed" });
  });

  it("refuses each bad field in place, never shortening a long name", () => {
    for (const repo of ["", "acme", "https://github.com/acme/web"])
      expect(githubActionsWorkflowWatchFields({ ...draft, repo })).toEqual({
        field: "repo",
        error: expect.stringContaining("owner/repo"),
      });
    for (const workflowFile of [
      "",
      "deploy",
      ".github/workflows/deploy.yml",
      "https://github.com/acme/web/actions/workflows/deploy.yml",
      "dep loy.yml",
      `${"a".repeat(92)}.yml`,
    ])
      expect([
        workflowFile,
        githubActionsWorkflowWatchFields({ ...draft, workflowFile }),
      ]).toEqual([
        workflowFile,
        {
          field: "workflowFile",
          error: expect.stringContaining(".github/workflows"),
        },
      ]);
    expect(
      githubActionsWorkflowWatchFields({
        ...draft,
        event: "failure" as unknown as "failures",
      }),
    ).toEqual({ field: "event", error: expect.any(String) });
  });

  it("labels the source, both filters and the observation rules", () => {
    const source = {
      kind: "githubActionsWorkflow",
      repo: "acme/web",
      workflowFile: "deploy.yml",
      event: "failures",
    } as const;
    expect(watchSourceLabel(source)).toBe("Workflow deploy.yml in acme/web");
    expect(watchSourceLabel({ ...source, repo: "", workflowFile: "" })).toBe(
      "Workflow with an unreadable saved locator",
    );
    expect(githubActionsWorkflowEventLabel("failures")).toBe("Failures");
    expect(githubActionsWorkflowEventLabel("completed")).toBe(
      "Every completion",
    );
    for (const value of ["failure", null, 1, "toString"])
      expect(githubActionsWorkflowEventLabel(value)).toBeUndefined();
    expect(GITHUB_ACTIONS_WORKFLOW_EVENT_HELP.failures).toContain("timed out");
    expect(GITHUB_ACTIONS_WORKFLOW_EVENT_HELP.completed).toContain(
      "whatever its conclusion",
    );
    for (const rule of [
      // Setup is silent, but only for attempts already finished.
      "Creating the Watch prompts nothing: attempts that already finished never count",
      "runs among the newest 100 that are still unfinished are followed and count when they finish",
      "five minutes",
      // Later checks catch up past the first page to their checkpoint.
      "older pages for new runs back to where the last check stopped and for unfinished runs it follows, at most 1,000 runs deep",
      "fails instead of guessing",
      // A retry of a run last seen finished is picked up only among the
      // newest 100; a followed run's latest attempt counts deeper too.
      "A rerun of a run the Watch last saw finished is picked up only while that run is among the newest 100.",
      "its latest attempt counts when it finishes, even beyond the newest 100 and even if a newer attempt replaced the one it saw",
      "GitHub can replace attempts between checks",
      "A paused Watch isn’t checked",
    ])
      expect(GITHUB_ACTIONS_WORKFLOW_RULES).toContain(rule);
    for (const claim of [
      "never count. After that, each finished attempt counts once",
      "older pages only for runs it is already following",
      "runs that dropped out of the newest 100 while it was paused can be missed",
      "counts only if a check sees it among the newest 100",
      "reruns of runs that left the newest 100 can be missed",
    ])
      expect(GITHUB_ACTIONS_WORKFLOW_RULES).not.toContain(claim);
  });

  it("every sibling refuses a match carrying a workflow ref", () => {
    const actionsWorkflow = {
      kind: "githubActionsWorkflow",
      repo: "acme/web",
      workflowFile: "deploy.yml",
      event: "failures",
      runs: [
        {
          runNumber: 7,
          runId: 9_000_000_007,
          attempt: 1,
          conclusion: "failure",
        },
      ],
    } as const;
    const commentRef = {
      kind: "githubIssueComment",
      repo: "acme/web",
      number: 7,
      commentId: 9,
      createdAtMs: 1_000,
    } as const;
    expect(
      githubIssueCommentMatchRefs({
        count: 1,
        issueComments: [commentRef],
        actionsWorkflow,
      }),
    ).toBeUndefined();
    expect(
      githubIssueMatchRef({
        count: 1,
        issue: {
          kind: "githubIssueState",
          repo: "acme/web",
          number: 7,
          event: "closed",
          current: false,
        },
        actionsWorkflow,
      }),
    ).toBeUndefined();
    expect(
      githubThreadReplyMatchRefs({
        count: 1,
        threadReplies: [],
        actionsWorkflow,
      }),
    ).toBeUndefined();
  });
});

describe("gmailThreadWatchFields", () => {
  it("sends the exact thread ID and canonical sender, omitting a blank sender", () => {
    expect(
      gmailThreadWatchFields({
        threadId: " 18c2f0a1b2c3d4e5 ",
        senderEmail: "  QA+watch@Example.COM ",
      }),
    ).toEqual({
      source: "gmailThreadReply",
      threadId: "18c2f0a1b2c3d4e5",
      senderEmail: "qa+watch@example.com",
    });
    for (const senderEmail of ["", "   "])
      expect(gmailThreadWatchFields({ threadId: "abc", senderEmail })).toEqual({
        source: "gmailThreadReply",
        threadId: "abc",
      });
  });

  it("refuses each bad field in place, never shortening or trimming past outer spaces", () => {
    for (const threadId of [
      "",
      "https://mail.google.com/mail/u/0/#inbox/18c2f0a1b2c3d4e5",
      "in:inbox",
      "18c2 f0a1",
      "18c2f0a1\t",
      " 18c2f0a1",
      "a".repeat(129),
      `${" ".repeat(250)}abc${" ".repeat(10)}`,
    ])
      expect(
        gmailThreadWatchFields({ threadId, senderEmail: "" }),
      ).toMatchObject({ field: "threadId", error: expect.any(String) });
    for (const senderEmail of [
      "QA <qa@example.com>",
      "qa@example.com, b@example.com",
      "qa@localhost",
      "\tqa@example.com",
      "qa@example.com\n",
      "\t",
      `${"a".repeat(65)}@example.com`,
      `qa@example.com${" ".repeat(310)}`,
    ])
      expect(
        gmailThreadWatchFields({ threadId: "abc", senderEmail }),
      ).toMatchObject({ field: "senderEmail", error: expect.any(String) });
  });

  it("labels the source by thread and states the observation rules", () => {
    expect(
      watchSourceLabel({ kind: "gmailThreadReply", threadId: "abc" }),
    ).toBe("Gmail thread abc");
    expect(
      watchSourceLabel({ kind: "gmailThreadReply", threadId: "bad id" }),
    ).not.toContain("bad id");
    for (const rule of [
      "Creating the Watch prompts nothing: messages already in the thread never count",
      "three minutes",
      "including an archived reply",
      "drafts, sent mail, spam and trash never count",
      "a message seen once never counts later, even if its labels change",
      "doesn’t prove who sent the message",
      "at most 1,000 messages over its life",
      "the next check catches up",
      "never includes the subject, text or sender",
    ])
      expect(GMAIL_THREAD_RULES).toContain(rule);
  });

  it("every sibling refuses a match carrying a Gmail ref", () => {
    const gmailThread = {
      kind: "gmailThreadReply",
      threadId: "abc",
    } as const;
    expect(
      githubIssueMatchRef({
        count: 1,
        issue: {
          kind: "githubIssueState",
          repo: "acme/web",
          number: 7,
          event: "closed",
          current: false,
        },
        gmailThread,
      }),
    ).toBeUndefined();
    expect(
      githubThreadReplyMatchRefs({ count: 1, threadReplies: [], gmailThread }),
    ).toBeUndefined();
    expect(
      githubThreadResolutionMatchRef({
        count: 1,
        threadResolution: {
          kind: "githubReviewThreadResolved",
          repo: "acme/web",
          number: 7,
          rootCommentId: 9,
        },
        gmailThread,
      }),
    ).toBeUndefined();
    expect(
      githubPullRequestCommentMatchRefs({
        count: 1,
        prComments: [],
        gmailThread,
      }),
    ).toBeUndefined();
  });
});
