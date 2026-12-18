// @vitest-environment jsdom
/**
 * Watch for replies (`docs/watches.md`): the button a confirmed Jira comment
 * post offers, the author picker's search, and the create form it opens,
 * through the server's acknowledgement. Every value is fake.
 *   cd app/web && pnpm exec vitest run src/components/watches/watchReplies.test.tsx
 */
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ApprovalCard as ApprovalCardData,
  JiraIssueMutationItemDisplay,
} from "@assistant/shared";
import type { JiraUserSearchResponse } from "@assistant/shared/watches";
import type { UIState } from "../../hooks/useAssistant.ts";
import { failed, loading, ready } from "../../lib/loadState.ts";
import type {
  WatchAuthorChoice,
  WatchReplySeed,
  WatchRepliesOffer,
} from "../../lib/watches.ts";
import { ApprovalCard } from "../ApprovalCard.tsx";
import { DialogProvider } from "../common/dialogs.tsx";
import { JiraAuthorPicker } from "./JiraAuthorPicker.tsx";
import { WatchReplyDialog } from "./WatchCreateDialog.tsx";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const SITE = "acme.atlassian.net";
let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function buttons(name: string) {
  return Array.from(document.querySelectorAll("button")).filter(
    (item) =>
      item.getAttribute("aria-label") === name ||
      item.textContent?.trim() === name,
  );
}
function button(name: string) {
  const [found] = buttons(name);
  if (!found) throw new Error(`Missing button: ${name}`);
  return found;
}

/** Types into a controlled input the way React hears it. */
function typeInto(input: HTMLInputElement, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const authorInput = () =>
  document.querySelector<HTMLInputElement>('input[id$="-author"]')!;

/** `base` with `patch` applied; an `undefined` in it removes that field. */
type Patch<T> = { [K in keyof T]?: T[K] | undefined };
function patched<T extends object>(base: T, patch: Patch<T>): T {
  const out = { ...base } as Record<string, unknown>;
  for (const [key, value] of Object.entries(patch))
    if (value === undefined) delete out[key];
    else out[key] = value;
  return out as T;
}

describe("a Jira card's Watch for replies", () => {
  const comment = (
    patch: Patch<JiraIssueMutationItemDisplay> = {},
  ): JiraIssueMutationItemDisplay =>
    patched<JiraIssueMutationItemDisplay>(
      {
        clientId: "c1",
        issueKey: "PA-7",
        operation: "comment",
        commentBody: "Fixed.",
        fieldChanges: [],
        resultCommentId: "10042",
      },
      patch,
    );
  const card = (
    items: JiraIssueMutationItemDisplay[],
    patch: Patch<ApprovalCardData> = {},
  ): ApprovalCardData =>
    patched<ApprovalCardData>(
      {
        renderKind: "approval",
        id: "appr_1",
        sessionId: "session-1",
        kind: "jiraIssue",
        title: "Jira changes",
        createdAt: 0,
        status: "executed",
        decision: "approved",
        body: { kind: "jiraIssue", jiraHost: SITE, items },
      },
      patch,
    );
  const open = vi.fn<(seed: WatchReplySeed) => void>();
  const offer: WatchRepliesOffer = {
    sessionId: "session-1",
    open,
    openMergedBuild: vi.fn(),
  };
  function show(data: ApprovalCardData, replies?: WatchRepliesOffer) {
    act(() =>
      root.render(
        <ApprovalCard
          approval={data}
          {...(replies ? { watchReplies: replies } : {})}
        />,
      ),
    );
  }

  beforeEach(() => open.mockClear());

  it("opens the form with the confirmed comment's own source", () => {
    show(card([comment()]), offer);
    act(() => button("Watch PA-7 for replies").click());
    expect(open).toHaveBeenCalledWith({
      sessionId: "session-1",
      approvalId: "appr_1",
      itemIndex: 0,
      site: SITE,
      issueKey: "PA-7",
      commentId: "10042",
    });
  });

  it("renders collided labels without duplicate keys and gives each reply action its own row", () => {
    const log = vi.spyOn(console, "error");
    const longLabel = "label".repeat(60);
    try {
      show(
        card(
          [
            comment({ clientId: "item-2" }),
            comment({ clientId: "item-2", resultCommentId: "10043" }),
            comment({ clientId: longLabel, error: "Refused." }),
            comment({ clientId: longLabel, resultCommentId: "10044" }),
          ],
          { status: "failed" },
        ),
        offer,
      );
      const actions = buttons("Watch PA-7 for replies");
      expect(actions).toHaveLength(3);
      for (const action of actions) act(() => action.click());
      expect.soft(log.mock.calls.flat().join("\n")).not.toContain("same key");
      expect(
        open.mock.calls.map(([seed]) => [seed.itemIndex, seed.commentId]),
      ).toEqual([
        [0, "10042"],
        [1, "10043"],
        [3, "10044"],
      ]);
    } finally {
      log.mockRestore();
    }
  });

  it("on a mixed card, offers only the comment that was posted with its ID", () => {
    show(
      card(
        [
          comment(),
          comment({ clientId: "c2", issueKey: "PA-8", error: "Refused." }),
          comment({
            clientId: "c3",
            issueKey: "PA-9",
            resultCommentId: undefined,
          }),
          {
            clientId: "e1",
            issueKey: "PA-10",
            operation: "edit",
            fieldChanges: [],
          },
        ],
        { status: "failed" },
      ),
      offer,
    );
    expect(buttons("Watch for replies")).toHaveLength(1);
    expect(buttons("Watch PA-7 for replies")).toHaveLength(1);
  });

  it.each<[string, ApprovalCardData, WatchRepliesOffer | undefined]>([
    ["where no chat can create Watches", card([comment()]), undefined],
    [
      "on another session's card",
      card([comment()], { sessionId: "session-2" }),
      offer,
    ],
    [
      "on a pending card",
      card([comment({ resultCommentId: undefined })], {
        status: "pending",
        decision: undefined,
      }),
      offer,
    ],
    [
      "without Jira's comment ID",
      card([comment({ resultCommentId: undefined })]),
      offer,
    ],
    [
      "with a malformed comment ID",
      card([comment({ resultCommentId: "10042x" })]),
      offer,
    ],
  ])("offers nothing %s", (_name, data, replies) => {
    show(data, replies);
    expect(buttons("Watch for replies")).toEqual([]);
  });
});

describe("JiraAuthorPicker", () => {
  type Search = (
    query: string,
    signal: AbortSignal,
  ) => Promise<JiraUserSearchResponse>;
  const changes: WatchAuthorChoice[] = [];

  function Picker({
    search,
    originSite,
  }: {
    search: Search;
    originSite?: string;
  }) {
    const [value, setValue] = useState<WatchAuthorChoice>({
      kind: "any",
      query: "",
    });
    return (
      <JiraAuthorPicker
        id="picker"
        value={value}
        onChange={(next) => {
          changes.push(next);
          setValue(next);
        }}
        originSite={originSite}
        search={search}
      />
    );
  }
  function show(search: Search, originSite?: string) {
    act(() =>
      root.render(
        <Picker search={search} {...(originSite ? { originSite } : {})} />,
      ),
    );
  }
  async function settle(ms = 300) {
    await act(async () => {
      vi.advanceTimersByTime(ms);
      await Promise.resolve();
    });
    await act(async () => {
      await Promise.resolve();
    });
  }
  const answer = (
    ...users: JiraUserSearchResponse["users"]
  ): JiraUserSearchResponse => ({ site: SITE, users });

  beforeEach(() => {
    vi.useFakeTimers();
    changes.length = 0;
  });

  it("searches after a pause and keeps the chosen person's exact account ID", async () => {
    const search = vi.fn<Search>(async () =>
      answer(
        { accountId: "qa-1", displayName: "QA Person", active: true },
        { accountId: "qa-2", displayName: "QA Former", active: false },
      ),
    );
    show(search);
    typeInto(authorInput(), "Q");
    typeInto(authorInput(), "QA");
    await settle(299);
    expect(search).not.toHaveBeenCalled();
    await settle(1);
    expect(search).toHaveBeenCalledTimes(1);
    expect(search.mock.calls[0]![0]).toBe("QA");
    expect(host.textContent).toContain("QA Former (inactive)");
    act(() => button("Choose QA Person, account qa-1").click());
    expect(changes.at(-1)).toEqual({
      kind: "person",
      accountId: "qa-1",
      displayName: "QA Person",
      site: SITE,
    });
    expect(host.textContent).toContain("Only this person’s comments");
    act(() => button("Change").click());
    expect(changes.at(-1)).toEqual({ kind: "any", query: "" });
    expect(authorInput().value).toBe("");
  });

  it("drops an older answer that arrives after a newer query's", async () => {
    const pending = new Map<
      string,
      { resolve: (value: JiraUserSearchResponse) => void; signal: AbortSignal }
    >();
    const search: Search = (query, signal) =>
      new Promise((resolve) => pending.set(query, { resolve, signal }));
    show(search);
    typeInto(authorInput(), "Ada");
    await settle();
    typeInto(authorInput(), "Bob");
    await settle();
    expect(pending.get("Ada")!.signal.aborted).toBe(true);
    await act(async () => {
      pending
        .get("Bob")!
        .resolve(
          answer({ accountId: "bob-1", displayName: "Bob", active: true }),
        );
      pending
        .get("Ada")!
        .resolve(
          answer({ accountId: "ada-1", displayName: "Ada", active: true }),
        );
      await Promise.resolve();
    });
    expect(buttons("Choose Bob, account bob-1")).toHaveLength(1);
    expect(buttons("Choose Ada, account ada-1")).toEqual([]);
  });

  it("says when nobody matches, and clearing the search drops the answer", async () => {
    show(async () => answer());
    typeInto(authorInput(), "Nobody");
    await settle();
    expect(host.textContent).toContain("No Jira people match “Nobody”.");
    typeInto(authorInput(), "");
    expect(host.textContent).not.toContain("No Jira people match");
    expect(host.textContent).not.toContain("Searching Jira people");
  });

  it("shows a failed search on the field, retries it, and offers the exact ID", async () => {
    let fail = true;
    const search = vi.fn<Search>(async () => {
      if (fail) throw new Error("Jira didn't allow searching people.");
      return answer({ accountId: "qa-1", displayName: "QA", active: true });
    });
    show(search);
    typeInto(authorInput(), "QA");
    await settle();
    expect(host.textContent).toContain("Jira didn't allow searching people.");
    fail = false;
    act(() => button("Retry").click());
    await settle();
    expect(search).toHaveBeenCalledTimes(2);
    expect(buttons("Choose QA, account qa-1")).toHaveLength(1);
    act(() => button("Enter an account ID instead").click());
    expect(changes.at(-1)).toEqual({ kind: "id", accountId: "" });
    typeInto(authorInput(), "qa-9");
    expect(changes.at(-1)).toEqual({ kind: "id", accountId: "qa-9" });
    act(() => button("Search by name instead").click());
    expect(changes.at(-1)).toEqual({ kind: "any", query: "" });
  });

  it("offers nobody from a site other than the posted comment's", async () => {
    show(
      async () => ({
        site: "other.atlassian.net",
        users: [{ accountId: "qa-1", displayName: "QA", active: true }],
      }),
      SITE,
    );
    typeInto(authorInput(), "QA");
    await settle();
    expect(host.textContent).toContain(
      `Jira is now connected to other.atlassian.net, not ${SITE}`,
    );
    expect(buttons("Choose QA, account qa-1")).toEqual([]);
  });
});

describe("WatchReplyDialog", () => {
  const seed: WatchReplySeed = {
    sessionId: "session-1",
    approvalId: "appr_1",
    itemIndex: 0,
    site: SITE,
    issueKey: "PA-7",
    commentId: "10042",
  };
  let nextRequest = 0;
  const changeWatch = vi.fn(() => `request-${++nextRequest}`);
  const claimWatchControls = vi.fn();
  const onClose = vi.fn();
  const search = vi.fn(async () => ({
    site: SITE,
    users: [{ accountId: "qa-1", displayName: "QA Person", active: true }],
  }));

  function show(mutations: UIState["watchMutations"] = {}, connected = true) {
    act(() =>
      root.render(
        <DialogProvider>
          <WatchReplyDialog
            seed={seed}
            connected={connected}
            mutations={mutations}
            actions={{ changeWatch, claimWatchControls }}
            onClose={onClose}
            searchPeople={search}
          />
        </DialogProvider>,
      ),
    );
  }
  const form = () => document.querySelector("form")!;
  const submit = () =>
    act(() => {
      form().dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true }),
      );
    });
  const field = (name: string) =>
    form().elements.namedItem(name) as HTMLInputElement | null;

  beforeEach(() => {
    vi.clearAllMocks();
    nextRequest = 0;
  });

  it("shows the fixed source and creates nothing until Start Watch", async () => {
    show();
    const dialog = document.querySelector("[role=dialog]")!;
    expect(dialog.textContent).toContain("Watch for replies");
    expect(dialog.textContent).toContain("PA-7");
    expect(dialog.textContent).toContain(SITE);
    expect(dialog.textContent).toContain("10042");
    expect(dialog.textContent).toContain(
      "Replies posted since then count too.",
    );
    // The source is the card's: no issue or anchor to edit.
    expect(field("issue")).toBeNull();
    expect(field("anchor")).toBeNull();
    expect(field("name")!.value).toBe("Replies on PA-7");
    expect(changeWatch).not.toHaveBeenCalled();
  });

  it("refuses search text that wasn't chosen from, rather than matching anyone", () => {
    vi.useFakeTimers();
    show();
    typeInto(authorInput(), "QA Person");
    field("prompt")!.value = "Assess the reply.";
    submit();
    expect(changeWatch).not.toHaveBeenCalled();
    expect(document.querySelector("[role=dialog]")!.textContent).toContain(
      "Choose a person from the results",
    );
  });

  it("sends the card's binding and the chosen person, shows a refusal, and closes once created", async () => {
    vi.useFakeTimers();
    show();
    typeInto(authorInput(), "QA");
    await act(async () => {
      vi.advanceTimersByTime(300);
      await Promise.resolve();
    });
    await act(async () => {
      await Promise.resolve();
    });
    act(() => button("Choose QA Person, account qa-1").click());
    field("prompt")!.value = "Assess the reply.";
    submit();
    expect(changeWatch).toHaveBeenCalledTimes(1);
    expect(changeWatch).toHaveBeenLastCalledWith({
      kind: "create",
      sessionId: "session-1",
      name: "Replies on PA-7",
      issueKey: "PA-7",
      prompt: "Assess the reply.",
      frequency: "once",
      authorAccountId: "qa-1",
      afterCommentId: "10042",
      site: SITE,
      postedComment: { approvalId: "appr_1", itemIndex: 0 },
    });
    show({ "create:session-1": { requestId: "request-1", load: loading() } });
    expect(field("prompt")!.matches(":disabled")).toBe(true);
    expect(claimWatchControls).toHaveBeenLastCalledWith("reply:session-1", [
      "create:session-1",
    ]);
    show({
      "create:session-1": {
        requestId: "request-1",
        load: failed("Jira is now connected to a different site."),
      },
    });
    expect(document.querySelector("[role=dialog]")!.textContent).toContain(
      "Jira is now connected to a different site.",
    );
    expect(onClose).not.toHaveBeenCalled();
    expect(field("prompt")!.value).toBe("Assess the reply.");
    // Another surface's create for the session is not this form's answer.
    show({ "create:session-1": { requestId: "elsewhere", load: ready(true) } });
    expect(onClose).not.toHaveBeenCalled();
    submit();
    show({ "create:session-1": { requestId: "request-2", load: ready(true) } });
    expect(onClose).toHaveBeenCalled();
  });

  it("can't start a Watch while disconnected", () => {
    show({}, false);
    field("prompt")!.value = "Assess the reply.";
    submit();
    expect(changeWatch).not.toHaveBeenCalled();
  });
});
