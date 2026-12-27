// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ServerMessage } from "@assistant/shared";
import type { WatchSummary } from "@assistant/shared/watches";
import { useAssistant, type UIState } from "../hooks/useAssistant.ts";
import { FakeSocket } from "../test/fakeSocket.ts";
import { failed, loading, ready } from "../lib/loadState.ts";
import { DialogProvider } from "./common/dialogs.tsx";
import { SessionWatchesSection } from "./SessionWatchesSection.tsx";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let host: HTMLDivElement;
let nextRequest = 0;
const changeWatch = vi.fn(() => `request-${++nextRequest}`);
const claimWatchControls = vi.fn();
const onRetry = vi.fn();
const onOpen = vi.fn();
const watch: WatchSummary = {
  id: "watch-1",
  sessionId: "session-1",
  name: "QA response",
  source: {
    kind: "jiraComment",
    site: "fake.atlassian.net",
    issueId: "42",
    issueKey: "TEST-42",
  },
  state: "active",
  frequency: "once",
  lastCheckedAtMs: 42,
  lastMatch: {
    id: "event",
    count: 1,
    matchedAtMs: 42,
    comments: [
      {
        kind: "jiraComment",
        site: "fake.atlassian.net",
        issueKey: "TEST-42",
        issueId: "42",
        commentId: "12",
        createdAtMs: 30,
      },
    ],
  },
  delivery: {
    state: "pending",
    atMs: 42,
    detail: "Waiting for the target session to become available.",
  },
};
const elsewhere: WatchSummary = {
  ...watch,
  id: "watch-2",
  sessionId: "session-2",
  name: "Other session's Watch",
};

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.clearAllMocks();
  nextRequest = 0;
  window.sessionStorage.clear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

function render(
  watches: WatchSummary[] | undefined,
  mutations: UIState["watchMutations"] = {},
) {
  act(() =>
    root.render(
      <DialogProvider>
        <SessionWatchesSection
          sessionId="session-1"
          connected
          watches={watches ?? []}
          answered={watches !== undefined}
          listError={null}
          onRetry={onRetry}
          mutations={mutations}
          actions={{ changeWatch, claimWatchControls }}
          onOpen={onOpen}
        />
      </DialogProvider>,
    ),
  );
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

/**
 * Pastes plain ASCII over an input the way a browser does: a rendered
 * maxlength cuts the text before React hears it, which `typeInto` alone never
 * enforces.
 */
function pasteInto(input: HTMLInputElement, value: string) {
  const limit = input.getAttribute("maxlength");
  typeInto(input, limit === null ? value : value.slice(0, Number(limit)));
}

function button(name: string) {
  const found = Array.from(document.querySelectorAll("button")).find(
    (item) =>
      item.getAttribute("aria-label") === name ||
      item.textContent?.trim() === name,
  );
  if (!found) throw new Error(`Missing button: ${name}`);
  return found;
}

it("waits for the topic, shows only this session's Watches and links each to its detail", () => {
  render(undefined);
  expect(host.textContent).toContain("Loading Watches");
  expect(host.textContent).not.toContain(
    "when a Jira comment, Slack reply, GitHub pull request change or CI outcome arrives",
  );
  render([elsewhere]);
  expect(host.textContent).toContain(
    "when a Jira comment, Slack reply, GitHub pull request change or CI outcome arrives",
  );
  expect(host.textContent).not.toContain(elsewhere.name);
  render([watch, elsewhere]);
  expect(host.textContent).toContain("Waiting to prompt the session");
  expect(host.textContent).not.toContain(elsewhere.name);
  const links = Array.from(host.querySelectorAll("a"));
  expect(links.map((link) => link.getAttribute("href"))).toEqual([
    "/watches/watch-1",
    "https://fake.atlassian.net/browse/TEST-42?focusedCommentId=12",
  ]);
  act(() => links[0]!.click());
  expect(onOpen).toHaveBeenCalledWith("/watches/watch-1");
  act(() => button("Pause QA response").click());
  expect(changeWatch).toHaveBeenLastCalledWith({
    kind: "setPaused",
    id: "watch-1",
    paused: true,
  });
  render([{ ...watch, state: "paused" }]);
  act(() => button("Resume QA response").click());
  expect(changeWatch).toHaveBeenLastCalledWith({
    kind: "setPaused",
    id: "watch-1",
    paused: false,
  });
});

it("identifies a stored Slack Watch without changing the Jira form", () => {
  const { lastMatch: _jiraMatch, ...base } = watch;
  render([
    {
      ...base,
      source: {
        kind: "slackThreadReply",
        channelId: "C123",
        threadTs: "1717426730.000001",
      },
    },
  ]);
  expect(host.textContent).toContain("Slack thread");
  expect(host.textContent).not.toContain("TEST-42");
  act(() => button("Add Watch").click());
  expect(document.querySelector('input[name="issue"]')).not.toBeNull();
});

it("sends the form's exact anchor, keeps it open on refusal, and closes on acknowledged success", () => {
  render([]);
  act(() => button("Add Watch").click());
  const form = document.querySelector("form")!;
  expect(form).not.toBeNull();
  // Where search isn't allowed, the exact account ID is still an option.
  act(() => button("Enter an account ID instead").click());
  const author = () =>
    document.querySelector<HTMLInputElement>('input[id$="-author"]')!;
  typeInto(author(), "person-1");
  for (const [name, value] of Object.entries({
    name: "QA response",
    issue: "TEST-42",
    anchor: "11",
    prompt: "Assess the reply.",
  })) {
    const field = form.elements.namedItem(name) as HTMLInputElement;
    field.value = value;
  }
  act(() => {
    form.dispatchEvent(
      new Event("submit", { bubbles: true, cancelable: true }),
    );
  });
  expect(changeWatch).toHaveBeenLastCalledWith({
    kind: "create",
    sessionId: "session-1",
    name: "QA response",
    issueKey: "TEST-42",
    authorAccountId: "person-1",
    afterCommentId: "11",
    frequency: "once",
    prompt: "Assess the reply.",
  });
  render([], {
    "create:session-1": { requestId: "request-1", load: loading() },
  });
  expect(claimWatchControls).toHaveBeenLastCalledWith("inspector:session-1", [
    "create:session-1",
  ]);
  // What was sent is what the dialog shows until the server answers.
  for (const name of ["name", "issue", "anchor", "prompt"])
    expect(
      (form.elements.namedItem(name) as HTMLInputElement).matches(":disabled"),
    ).toBe(true);
  expect(author().matches(":disabled")).toBe(true);
  render([], {
    "create:session-1": {
      requestId: "request-1",
      load: failed("Jira couldn't see the anchor."),
    },
  });
  expect(document.querySelector("[role=dialog]")?.textContent).toContain(
    "Jira couldn't see the anchor.",
  );
  expect((form.elements.namedItem("anchor") as HTMLInputElement).value).toBe(
    "11",
  );
  expect(
    (form.elements.namedItem("anchor") as HTMLInputElement).matches(
      ":disabled",
    ),
  ).toBe(false);
  render([watch], {
    "create:session-1": { requestId: "request-1", load: ready(true) },
  });
  expect(document.querySelector("[role=dialog]")).toBeNull();
  expect(host.textContent).toContain("QA response");

  // Another surface's refusal of the same key is not shown here.
  render([watch], {
    "create:session-1": { requestId: "request-1", load: ready(true) },
    "watch-1": { requestId: "page-7", load: failed("Not ours.") },
  });
  expect(host.textContent).not.toContain("Not ours.");
});

it("reads the shared topic and shows a refused write in place without touching chat state", async () => {
  FakeSocket.instances = [];
  vi.stubGlobal("WebSocket", FakeSocket);
  let assistant!: ReturnType<typeof useAssistant>;
  function Harness() {
    assistant = useAssistant();
    const { state, actions } = assistant;
    return state.session ? (
      <DialogProvider>
        <SessionWatchesSection
          sessionId={state.session.sessionId}
          connected={state.connected}
          watches={state.watches}
          answered={state.stateEventRevisions.watches !== undefined}
          listError={state.watchListError}
          onRetry={actions.retryWatches}
          mutations={state.watchMutations}
          actions={actions}
          onOpen={onOpen}
        />
      </DialogProvider>
    ) : null;
  }
  await act(async () => root.render(<Harness />));
  const socket = FakeSocket.instances.at(-1)!;
  await act(async () => {
    socket.open();
    socket.receive({
      type: "ready",
      serverBuild: { version: "0.0.0-test" },
      state: { sessionId: "session-1", agentType: "assistant", harness: "pi" },
      models: [],
      agents: [],
      settings: {},
      slashCommands: [],
      contextInfo: null,
      speechToText: {
        configured: false,
        availableModelIds: [],
        maxUtteranceSeconds: 120,
      },
    } as unknown as ServerMessage);
    socket.receive({
      type: "watchList",
      items: [watch, elsewhere],
      seq: 1,
      revisions: [
        { id: watch.id, revision: 3 },
        { id: elsewhere.id, revision: 4 },
      ],
    });
  });
  expect(host.textContent).toContain(watch.name);
  expect(host.textContent).not.toContain(elsewhere.name);
  act(() => button("Pause QA response").click());
  const command = socket.sent.find((msg) => msg.type === "changeWatch")!;
  expect(command.command).toEqual({
    kind: "setPaused",
    id: watch.id,
    paused: true,
  });
  expect(button("Pause QA response").disabled).toBe(true);
  await act(async () =>
    socket.receive({
      type: "error",
      requestId: command.requestId,
      watchChange: true,
      message: "This Watch no longer exists.",
    }),
  );
  expect(host.textContent).toContain("This Watch no longer exists.");
  expect(assistant.state.error).toBeNull();
  expect(assistant.state.sessionFailures).toEqual({});
});

it("withdraws its row claims while the section is folded, and keeps the create dialog's", () => {
  render([watch]);
  act(() => button("Pause QA response").click());
  const pending = { requestId: "request-1", load: loading<true>() };
  render([watch], { "watch-1": pending });
  expect(claimWatchControls).toHaveBeenLastCalledWith("inspector:session-1", [
    "watch-1",
  ]);
  act(() => button("Watches").click());
  expect(button("Watches").getAttribute("aria-expanded")).toBe("false");
  // Folded, the row's note can't show a refusal, so the shell announces it.
  expect(claimWatchControls).toHaveBeenLastCalledWith(
    "inspector:session-1",
    [],
  );
  const refusal = {
    "watch-1": { requestId: "request-1", load: failed<true>("It ended.") },
  };
  render([watch], refusal);
  expect(claimWatchControls).toHaveBeenLastCalledWith(
    "inspector:session-1",
    [],
  );
  // The create dialog is portaled above the folded section and claims its own.
  act(() => button("Add Watch").click());
  const form = document.querySelector("form")!;
  for (const [name, value] of Object.entries({
    name: "Release",
    issue: "TEST-7",
    prompt: "Check it.",
  }))
    (form.elements.namedItem(name) as HTMLInputElement).value = value;
  act(() => {
    form.dispatchEvent(
      new Event("submit", { bubbles: true, cancelable: true }),
    );
  });
  expect(changeWatch).toHaveBeenLastCalledWith(
    expect.objectContaining({ kind: "create", name: "Release" }),
  );
  render([watch], {
    ...refusal,
    "create:session-1": { requestId: "request-2", load: loading<true>() },
  });
  expect(claimWatchControls).toHaveBeenLastCalledWith("inspector:session-1", [
    "create:session-1",
  ]);
  render([watch], {
    ...refusal,
    "create:session-1": { requestId: "request-2", load: ready<true>(true) },
  });
  expect(document.querySelector("[role=dialog]")).toBeNull();
  expect(claimWatchControls).toHaveBeenLastCalledWith(
    "inspector:session-1",
    [],
  );
  // Reopened, the row shows the refusal again and claims it.
  act(() => button("Watches").click());
  expect(host.textContent).toContain("It ended.");
  expect(claimWatchControls).toHaveBeenLastCalledWith("inspector:session-1", [
    "watch-1",
  ]);
});

it("sends only a Slack thread's exact fields, refuses inexact IDs in place, and keeps each source's refusal to itself", () => {
  render([]);
  act(() => button("Add Watch").click());
  const form = document.querySelector("form")!;
  const select = (id: string, value: string) => {
    const element = document.querySelector<HTMLSelectElement>(
      `select[id$="-${id}"]`,
    )!;
    act(() => {
      element.value = value;
      element.dispatchEvent(new Event("change", { bubbles: true }));
    });
    return element;
  };
  const named = (name: string) =>
    form.elements.namedItem(name) as HTMLInputElement | null;
  const submit = () =>
    act(() => {
      form.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true }),
      );
    });
  // An unchosen people search on the Jira side must not block or join Slack.
  typeInto(
    document.querySelector<HTMLInputElement>('input[id$="-author"]')!,
    "alice",
  );
  named("issue")!.value = "TEST-42";
  named("anchor")!.value = "4321";
  select("source", "slack");
  expect(named("channel")!.value).toBe("");
  expect(named("thread")!.value).toBe("");
  expect(named("actor")!.value).toBe("");
  expect(named("issue")).toBeNull();
  expect(document.querySelector('input[id$="-author"]')).toBeNull();
  expect(form.textContent).toContain("Copy link");
  expect(form.textContent).toContain("Only replies posted after you start");
  named("name")!.value = "Thread reply";
  named("prompt")!.value = "Assess the reply.";
  named("channel")!.value = " C0123ABCD ";
  named("thread")!.value = "p1717426730000100";
  named("actor")!.value = "U0222";
  submit();
  expect(changeWatch).not.toHaveBeenCalled();
  expect(named("thread")!.getAttribute("aria-invalid")).toBe("true");
  expect(form.textContent).toContain("six digits after it");
  named("thread")!.value = "1717426730.000100";
  select("start", "afterRoot");
  expect(form.textContent).toContain("Replies already in the thread count");
  submit();
  expect(changeWatch).toHaveBeenLastCalledWith({
    kind: "create",
    sessionId: "session-1",
    source: "slackThreadReply",
    name: "Thread reply",
    channelId: "C0123ABCD",
    threadTs: "1717426730.000100",
    actorUserId: "U0222",
    start: "afterRoot",
    frequency: "once",
    prompt: "Assess the reply.",
  });
  render([], {
    "create:session-1": { requestId: "request-1", load: loading() },
  });
  const source = document.querySelector<HTMLSelectElement>(
    'select[id$="-source"]',
  )!;
  for (const field of [source, named("channel")!, named("thread")!])
    expect(field.matches(":disabled")).toBe(true);
  render([], {
    "create:session-1": {
      requestId: "request-1",
      load: failed("Slack could not find this thread."),
    },
  });
  const dialog = () => document.querySelector("[role=dialog]")?.textContent;
  expect(dialog()).toContain("Slack could not find this thread.");
  expect(named("channel")!.value).toBe(" C0123ABCD ");
  // The Slack refusal isn't the Jira form's, nor shown again on return.
  select("source", "jira");
  expect(dialog()).not.toContain("Slack could not find");
  expect(named("issue")!.value).toBe("TEST-42");
  expect(named("anchor")!.value).toBe("4321");
  typeInto(
    document.querySelector<HTMLInputElement>('input[id$="-author"]')!,
    "",
  );
  submit();
  expect(changeWatch).toHaveBeenLastCalledWith({
    kind: "create",
    sessionId: "session-1",
    name: "Thread reply",
    issueKey: "TEST-42",
    afterCommentId: "4321",
    frequency: "once",
    prompt: "Assess the reply.",
  });
  select("source", "slack");
  expect(dialog()).not.toContain("Slack could not find");
  expect(named("channel")!.value).toBe(" C0123ABCD ");
  expect(named("thread")!.value).toBe("1717426730.000100");
  expect(named("actor")!.value).toBe("U0222");
  expect(
    document.querySelector<HTMLSelectElement>('select[id$="-start"]')!.value,
  ).toBe("afterRoot");
  submit();
  expect(changeWatch).toHaveBeenCalledTimes(3);
  expect(changeWatch.mock.calls[2]).toEqual(changeWatch.mock.calls[0]);
});
it("sends a GitHub pull request's exact fields, refuses a link in place, and never includes the current state for a reopen", () => {
  render([]);
  act(() => button("Add Watch").click());
  const form = document.querySelector("form")!;
  const select = (id: string, value: string) => {
    const element = document.querySelector<HTMLSelectElement>(
      `select[id$="-${id}"]`,
    )!;
    act(() => {
      element.value = value;
      element.dispatchEvent(new Event("change", { bubbles: true }));
    });
    return element;
  };
  const named = (name: string) =>
    form.elements.namedItem(name) as HTMLInputElement | null;
  const submit = () =>
    act(() => {
      form.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true }),
      );
    });
  named("issue")!.value = "TEST-42";
  select("source", "github");
  expect(named("issue")).toBeNull();
  expect(named("repo")!.value).toBe("");
  expect(named("number")!.value).toBe("");
  expect(form.textContent).toContain("about every five minutes");
  named("name")!.value = "Release merged";
  named("prompt")!.value = "Start the release notes.";
  named("repo")!.value = "https://github.com/acme/web";
  named("number")!.value = "7";
  submit();
  expect(changeWatch).not.toHaveBeenCalled();
  expect(named("repo")!.getAttribute("aria-invalid")).toBe("true");
  expect(form.textContent).toContain("owner/repo");
  named("repo")!.value = " acme/web ";
  select("gh-start", "includeCurrent");
  expect(form.textContent).toContain("prompts the session right away");
  submit();
  expect(changeWatch).toHaveBeenLastCalledWith({
    kind: "create",
    sessionId: "session-1",
    source: "githubPullRequestState",
    name: "Release merged",
    repo: "acme/web",
    number: 7,
    event: "merged",
    start: "includeCurrent",
    frequency: "once",
    prompt: "Start the release notes.",
  });
  // A reopen can't include the current state: the option goes and the start
  // falls back to changes from now.
  const start = select("event", "reopened");
  expect(start.value).toBe("reopened");
  const ghStart = document.querySelector<HTMLSelectElement>(
    'select[id$="-gh-start"]',
  )!;
  expect(ghStart.value).toBe("now");
  expect(Array.from(ghStart.options).map((option) => option.value)).toEqual([
    "now",
  ]);
  submit();
  expect(changeWatch).toHaveBeenLastCalledWith(
    expect.objectContaining({ event: "reopened", start: "now" }),
  );
  // The other sources keep their own drafts.
  select("source", "jira");
  expect(named("issue")!.value).toBe("TEST-42");
  select("source", "github");
  expect(named("repo")!.value).toBe(" acme/web ");
  expect(named("number")!.value).toBe("7");
});

it("offers head change and conflict Watches from now only, resetting a stale include-current start and keeping the draft on refusal", () => {
  render([]);
  act(() => button("Add Watch").click());
  const form = document.querySelector("form")!;
  const ghStart = () =>
    document.querySelector<HTMLSelectElement>('select[id$="-gh-start"]')!;
  const select = (id: string, value: string) => {
    const element = document.querySelector<HTMLSelectElement>(
      `select[id$="-${id}"]`,
    )!;
    act(() => {
      element.value = value;
      element.dispatchEvent(new Event("change", { bubbles: true }));
    });
    return element;
  };
  const named = (name: string) =>
    form.elements.namedItem(name) as HTMLInputElement | null;
  const submit = () =>
    act(() => {
      form.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true }),
      );
    });
  select("source", "github");
  const event = document.querySelector<HTMLSelectElement>(
    'select[id$="-event"]',
  )!;
  expect(Array.from(event.options).map((option) => option.text)).toEqual([
    "Merged",
    "Closed without merging",
    "Reopened",
    "Head commit changed",
    "Merge conflict",
  ]);
  named("name")!.value = "Review pushes";
  named("prompt")!.value = "Review the new commits.";
  named("repo")!.value = "acme/web";
  named("number")!.value = "7";
  select("gh-start", "includeCurrent");
  expect(ghStart().value).toBe("includeCurrent");
  select("event", "headChanged");
  expect(ghStart().value).toBe("now");
  expect(Array.from(ghStart().options).map((option) => option.value)).toEqual([
    "now",
  ]);
  expect(form.textContent).toContain("who pushed isn't known");
  submit();
  expect(changeWatch).toHaveBeenLastCalledWith(
    expect.objectContaining({
      source: "githubPullRequestState",
      event: "headChanged",
      start: "now",
    }),
  );
  select("event", "conflict");
  expect(form.textContent).toContain("two checks in a row");
  expect(form.textContent).toContain("must clear first");
  submit();
  expect(changeWatch).toHaveBeenLastCalledWith(
    expect.objectContaining({ event: "conflict", start: "now" }),
  );
  // A refused save (the second send) keeps every field as typed.
  render([], {
    "create:session-1": {
      requestId: "request-2",
      load: failed("GitHub is still checking this pull request for conflicts."),
    },
  });
  expect(document.querySelector("[role=dialog]")?.textContent).toContain(
    "still checking",
  );
  expect(named("repo")!.value).toBe("acme/web");
  expect(named("number")!.value).toBe("7");
  expect(event.value).toBe("conflict");
  expect(ghStart().value).toBe("now");
});

it("sends a CI Watch's chosen target only, lowercased, and refuses a short SHA in place", () => {
  render([]);
  act(() => button("Add Watch").click());
  const form = document.querySelector("form")!;
  const bySuffix = <T extends Element>(suffix: string) =>
    document.querySelector<T>(`[id$="-${suffix}"]`);
  const select = (suffix: string, value: string) => {
    const element = bySuffix<HTMLSelectElement>(suffix)!;
    act(() => {
      element.value = value;
      element.dispatchEvent(new Event("change", { bubbles: true }));
    });
  };
  const named = (name: string) =>
    form.elements.namedItem(name) as HTMLInputElement | null;
  const submit = () =>
    act(() => {
      form.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true }),
      );
    });
  const sha = "0123456789ABCDEF0123456789abcdef01234567";
  select("source", "ci");
  expect(named("repo")).toBeNull();
  expect(form.textContent).toContain("Follow a pull request");
  named("name")!.value = "CI failed";
  named("prompt")!.value = "Look at the failing job.";
  typeInto(bySuffix<HTMLInputElement>("ci-repo")!, " acme/web ");
  typeInto(bySuffix<HTMLInputElement>("ci-number")!, "7");
  expect(bySuffix("ci-sha")).toBeNull();
  // Switch to a commit: the number stays in the draft but never travels.
  select("ci-target", "commit");
  expect(bySuffix("ci-number")).toBeNull();
  typeInto(bySuffix<HTMLInputElement>("ci-sha")!, sha.slice(0, 12));
  submit();
  expect(changeWatch).not.toHaveBeenCalled();
  const shaInput = bySuffix<HTMLInputElement>("ci-sha")!;
  expect(shaInput.getAttribute("aria-invalid")).toBe("true");
  expect(form.textContent).toContain("full 40-character commit SHA");
  typeInto(shaInput, sha);
  expect(shaInput.getAttribute("aria-invalid")).toBeNull();
  select("ci-event", "completed");
  select("ci-start", "includeCurrent");
  expect(form.textContent).toContain("All checks finished");
  submit();
  expect(changeWatch).toHaveBeenLastCalledWith({
    kind: "create",
    sessionId: "session-1",
    source: "githubCi",
    name: "CI failed",
    repo: "acme/web",
    sha: sha.toLowerCase(),
    event: "completed",
    start: "includeCurrent",
    frequency: "once",
    prompt: "Look at the failing job.",
  });
  // Back to the pull request: only the number goes.
  select("ci-target", "pullRequest");
  expect(bySuffix<HTMLInputElement>("ci-number")!.value).toBe("7");
  submit();
  expect(changeWatch).toHaveBeenCalledTimes(2);
  expect(changeWatch).toHaveBeenLastCalledWith({
    kind: "create",
    sessionId: "session-1",
    source: "githubCi",
    name: "CI failed",
    repo: "acme/web",
    number: 7,
    event: "completed",
    start: "includeCurrent",
    frequency: "once",
    prompt: "Look at the failing job.",
  });
  const [sent] = changeWatch.mock.lastCall as unknown as [object];
  expect(Object.keys(sent)).not.toContain("sha");
});

it("sends a review Watch's exact fields from now only, refuses a link in place, and states the review rules", () => {
  render([]);
  act(() => button("Add Watch").click());
  const form = document.querySelector("form")!;
  const bySuffix = <T extends Element>(suffix: string) =>
    document.querySelector<T>(`[id$="-${suffix}"]`);
  const select = (suffix: string, value: string) => {
    const element = bySuffix<HTMLSelectElement>(suffix)!;
    act(() => {
      element.value = value;
      element.dispatchEvent(new Event("change", { bubbles: true }));
    });
  };
  const named = (name: string) =>
    form.elements.namedItem(name) as HTMLInputElement | null;
  const submit = () =>
    act(() => {
      form.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true }),
      );
    });
  select("source", "review");
  expect(named("repo")).toBeNull();
  expect(bySuffix("rv-start")).toBeNull();
  expect(form.textContent).toContain("The pull request must be open.");
  expect(form.textContent).toContain("other accounts");
  expect(form.textContent).toContain("inline-only");
  expect(form.textContent).toContain("for the earliest new review");
  named("name")!.value = "Approved";
  named("prompt")!.value = "Merge once approved.";
  typeInto(
    bySuffix<HTMLInputElement>("rv-repo")!,
    "https://github.com/acme/web",
  );
  typeInto(bySuffix<HTMLInputElement>("rv-number")!, "7");
  submit();
  expect(changeWatch).not.toHaveBeenCalled();
  const repo = bySuffix<HTMLInputElement>("rv-repo")!;
  expect(repo.getAttribute("aria-invalid")).toBe("true");
  typeInto(repo, " acme/web ");
  select("rv-event", "approved");
  expect(form.textContent).toContain("Prepare the next step once approved.");
  submit();
  expect(changeWatch).toHaveBeenCalledTimes(1);
  expect(changeWatch).toHaveBeenLastCalledWith({
    kind: "create",
    sessionId: "session-1",
    source: "githubPullRequestReview",
    name: "Approved",
    repo: "acme/web",
    number: 7,
    event: "approved",
    start: "now",
    frequency: "once",
    prompt: "Merge once approved.",
  });
});

it("sends a discussion resolution Watch's parsed link fields from now only, with its own draft, refusing a GraphQL-unsafe number in place", () => {
  render([]);
  act(() => button("Add Watch").click());
  const form = document.querySelector("form")!;
  const bySuffix = <T extends Element>(suffix: string) =>
    document.querySelector<T>(`[id$="-${suffix}"]`);
  const select = (suffix: string, value: string) => {
    const element = bySuffix<HTMLSelectElement>(suffix)!;
    act(() => {
      element.value = value;
      element.dispatchEvent(new Event("change", { bubbles: true }));
    });
  };
  const named = (name: string) =>
    form.elements.namedItem(name) as HTMLInputElement | null;
  const submit = () =>
    act(() => {
      form.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true }),
      );
    });
  // The reply form's draft stays its own.
  select("source", "thread");
  typeInto(
    bySuffix<HTMLInputElement>("th-link")!,
    "https://github.com/acme/web/pull/7#discussion_r90",
  );
  select("source", "resolution");
  expect(named("repo")).toBeNull();
  expect(bySuffix("th-link")).toBeNull();
  const link = bySuffix<HTMLInputElement>("rs-link")!;
  expect(link.value).toBe("");
  expect(form.textContent).toContain("Original comment link");
  expect(form.textContent).toContain("whoever resolved it");
  expect(form.textContent).toContain("already resolved");
  expect(form.textContent).toContain("seeing it reopened");
  named("name")!.value = "Parser resolved";
  named("prompt")!.value = "Continue.";
  typeInto(link, "https://github.com/acme/web/pull/2147483648#discussion_r51");
  submit();
  expect(changeWatch).not.toHaveBeenCalled();
  expect(link.getAttribute("aria-invalid")).toBe("true");
  expect(link.getAttribute("aria-describedby")).toMatch(
    /rs-link-help .*rs-link-error$/,
  );
  typeInto(link, " https://github.com/acme/web/pull/7#discussion_r51 ");
  submit();
  expect(changeWatch).toHaveBeenCalledTimes(1);
  expect(changeWatch).toHaveBeenLastCalledWith({
    kind: "create",
    sessionId: "session-1",
    source: "githubReviewThreadResolved",
    name: "Parser resolved",
    repo: "acme/web",
    number: 7,
    rootCommentId: 51,
    start: "now",
    frequency: "once",
    prompt: "Continue.",
  });
  select("source", "thread");
  expect(bySuffix<HTMLInputElement>("th-link")!.value).toBe(
    "https://github.com/acme/web/pull/7#discussion_r90",
  );
});

it("sends a pull request comment Watch only with an explicit filter, asks for a username only for one user and never sends a hidden one", () => {
  render([]);
  act(() => button("Add Watch").click());
  const form = document.querySelector("form")!;
  const bySuffix = <T extends Element>(suffix: string) =>
    document.querySelector<T>(`[id$="-${suffix}"]`);
  const select = (suffix: string, value: string) => {
    const element = bySuffix<HTMLSelectElement>(suffix)!;
    act(() => {
      element.value = value;
      element.dispatchEvent(new Event("change", { bubbles: true }));
    });
  };
  const named = (name: string) =>
    form.elements.namedItem(name) as HTMLInputElement | null;
  const submit = () =>
    act(() => {
      form.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true }),
      );
    });
  select("source", "comments");
  const authors = bySuffix<HTMLSelectElement>("pc-authors")!;
  expect(authors.value).toBe("");
  expect(
    [...authors.options].map((option) => [option.textContent, option.disabled]),
  ).toEqual([
    ["Choose…", true],
    ["Everyone", false],
    ["Bots", false],
    ["One user", false],
  ]);
  expect(bySuffix("pc-login")).toBeNull();
  expect(form.textContent).toContain("Whose comments count");
  expect(form.textContent).toContain("never inline review comments");
  expect(form.textContent).toContain("final check");
  named("name")!.value = "Comments";
  named("prompt")!.value = "Answer.";
  typeInto(bySuffix<HTMLInputElement>("pc-repo")!, " acme/web ");
  typeInto(bySuffix<HTMLInputElement>("pc-number")!, "7");
  // No filter is assumed.
  submit();
  expect(changeWatch).not.toHaveBeenCalled();
  expect(authors.getAttribute("aria-invalid")).toBe("true");

  select("pc-authors", "user");
  expect(form.textContent).toContain("a later rename still matches");
  const login = bySuffix<HTMLInputElement>("pc-login")!;
  typeInto(login, "@ada lovelace");
  submit();
  expect(changeWatch).not.toHaveBeenCalled();
  expect(login.getAttribute("aria-invalid")).toBe("true");
  typeInto(login, "  @Ada-Lovelace ");
  submit();
  expect(changeWatch).toHaveBeenLastCalledWith({
    kind: "create",
    sessionId: "session-1",
    source: "githubPullRequestComment",
    name: "Comments",
    repo: "acme/web",
    number: 7,
    authors: "user",
    authorLogin: "Ada-Lovelace",
    start: "now",
    frequency: "once",
    prompt: "Answer.",
  });

  // A username typed before switching to bots never travels hidden.
  select("pc-authors", "bots");
  expect(bySuffix("pc-login")).toBeNull();
  expect(form.textContent).toContain("GitHub itself classifies as bots");
  submit();
  expect(changeWatch).toHaveBeenLastCalledWith(
    expect.not.objectContaining({ authorLogin: expect.anything() }),
  );
  expect(changeWatch).toHaveBeenLastCalledWith(
    expect.objectContaining({
      source: "githubPullRequestComment",
      authors: "bots",
    }),
  );
  select("pc-authors", "all");
  expect(form.textContent).toContain("your own included");
});

it("sends an issue Watch closed from now by default, offers an already closed issue only for Closed and keeps its own draft", () => {
  render([]);
  act(() => button("Add Watch").click());
  const form = document.querySelector("form")!;
  const bySuffix = <T extends Element>(suffix: string) =>
    document.querySelector<T>(`[id$="-${suffix}"]`);
  const select = (suffix: string, value: string) => {
    const element = bySuffix<HTMLSelectElement>(suffix)!;
    act(() => {
      element.value = value;
      element.dispatchEvent(new Event("change", { bubbles: true }));
    });
    return element;
  };
  const named = (name: string) =>
    form.elements.namedItem(name) as HTMLInputElement | null;
  const submit = () =>
    act(() => {
      form.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true }),
      );
    });
  const source = bySuffix<HTMLSelectElement>("source")!;
  expect(
    [...source.options].find((option) => option.value === "issue")?.textContent,
  ).toBe("GitHub issue closed or reopened");
  select("source", "github");
  named("repo")!.value = "acme/pr";
  select("source", "issue");
  const event = bySuffix<HTMLSelectElement>("is-event")!;
  const start = () => bySuffix<HTMLSelectElement>("is-start")!;
  expect(event.value).toBe("closed");
  expect(
    [...event.options].map((option) => [option.value, option.textContent]),
  ).toEqual([
    ["closed", "Closed"],
    ["reopened", "Reopened"],
  ]);
  expect(start().value).toBe("now");
  expect(
    [...start().options].map((option) => [option.value, option.textContent]),
  ).toEqual([
    ["now", "Changes from now"],
    ["includeCurrent", "Include an issue already closed"],
  ]);
  expect(form.textContent).toContain("about every five minutes");
  expect(form.textContent).toContain("Comments on the issue never count");
  expect(form.textContent).toContain("An issue, not a pull request");
  named("name")!.value = "Issue closed";
  named("prompt")!.value = "Ship the fix notes.";
  const repo = bySuffix<HTMLInputElement>("is-repo")!;
  const number = bySuffix<HTMLInputElement>("is-number")!;
  // The pull request draft never leaks into the issue's.
  expect(repo.value).toBe("");
  typeInto(repo, "https://github.com/acme/web/issues/7");
  typeInto(number, "26242");
  submit();
  expect(changeWatch).not.toHaveBeenCalled();
  expect(repo.getAttribute("aria-invalid")).toBe("true");
  typeInto(repo, " acme/web ");
  typeInto(number, "#26242");
  submit();
  expect(changeWatch).not.toHaveBeenCalled();
  expect(number.getAttribute("aria-invalid")).toBe("true");
  expect(repo.getAttribute("aria-invalid")).not.toBe("true");
  typeInto(number, " 26242 ");
  submit();
  expect(changeWatch).toHaveBeenLastCalledWith({
    kind: "create",
    sessionId: "session-1",
    source: "githubIssueState",
    name: "Issue closed",
    repo: "acme/web",
    number: 26_242,
    event: "closed",
    start: "now",
    frequency: "once",
    prompt: "Ship the fix notes.",
  });

  select("is-start", "includeCurrent");
  expect(form.textContent).toContain("If the issue is already closed");
  submit();
  expect(changeWatch).toHaveBeenLastCalledWith(
    expect.objectContaining({ event: "closed", start: "includeCurrent" }),
  );
  // A reopen can't include the current state: the option goes and the start
  // falls back to changes from now.
  select("is-event", "reopened");
  expect(start().value).toBe("now");
  expect([...start().options].map((option) => option.value)).toEqual(["now"]);
  expect(form.textContent).toContain("after a check saw it closed");
  submit();
  expect(changeWatch).toHaveBeenLastCalledWith(
    expect.objectContaining({
      source: "githubIssueState",
      event: "reopened",
      start: "now",
    }),
  );
  // Each source keeps its own draft.
  select("source", "github");
  expect(named("repo")!.value).toBe("acme/pr");
  select("source", "issue");
  expect(bySuffix<HTMLInputElement>("is-repo")!.value).toBe(" acme/web ");
  expect(bySuffix<HTMLSelectElement>("is-event")!.value).toBe("reopened");
});

it("sends an issue comment Watch with an explicit filter from now only, explains closed issues and self-replies, and keeps its own draft apart from pull request comments", () => {
  render([]);
  act(() => button("Add Watch").click());
  const form = document.querySelector("form")!;
  const bySuffix = <T extends Element>(suffix: string) =>
    document.querySelector<T>(`[id$="-${suffix}"]`);
  const select = (suffix: string, value: string) => {
    const element = bySuffix<HTMLSelectElement>(suffix)!;
    act(() => {
      element.value = value;
      element.dispatchEvent(new Event("change", { bubbles: true }));
    });
  };
  const named = (name: string) =>
    form.elements.namedItem(name) as HTMLInputElement | null;
  const submit = () =>
    act(() => {
      form.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true }),
      );
    });
  const source = bySuffix<HTMLSelectElement>("source")!;
  expect(
    [...source.options].find((option) => option.value === "issueComments")
      ?.textContent,
  ).toBe("GitHub issue comments");
  select("source", "comments");
  typeInto(bySuffix<HTMLInputElement>("pc-repo")!, "acme/pr");
  select("source", "issueComments");
  expect(bySuffix("pc-repo")).toBeNull();
  const repo = bySuffix<HTMLInputElement>("ic-repo")!;
  const number = bySuffix<HTMLInputElement>("ic-number")!;
  // The pull request comment draft never leaks into the issue's.
  expect(repo.value).toBe("");
  const authors = bySuffix<HTMLSelectElement>("ic-authors")!;
  expect(authors.value).toBe("");
  expect(
    [...authors.options].map((option) => [option.textContent, option.disabled]),
  ).toEqual([
    ["Choose…", true],
    ["Everyone", false],
    ["Bots", false],
    ["One user", false],
  ]);
  expect(form.textContent).toContain("open or closed, not a pull request");
  expect(form.textContent).toContain("A closed issue stays watched");
  for (const rule of [
    "Only new comments by the chosen authors count",
    "shows more than 1,000 comments",
    "at most 1,000 comments over its life",
    "deleted ones included",
  ])
    expect(form.textContent).toContain(rule);
  expect(form.textContent).not.toContain("Every comment on the issue");
  expect(form.textContent).toContain("closing or reopening it never matches");
  expect(form.textContent).toContain("closed issue or not");
  expect(form.textContent).not.toContain("final check");
  named("name")!.value = "Maintainer reply";
  named("prompt")!.value = "Answer.";
  typeInto(repo, " acme/web ");
  typeInto(number, "#26242");
  select("ic-authors", "all");
  expect(form.textContent).toContain("your own included");
  expect(form.textContent).toContain("Continuous Watch match again");
  submit();
  expect(changeWatch).not.toHaveBeenCalled();
  expect(number.getAttribute("aria-invalid")).toBe("true");
  typeInto(number, " 26242 ");
  select("ic-authors", "user");
  const login = bySuffix<HTMLInputElement>("ic-login")!;
  typeInto(login, "  @Ada-Lovelace ");
  submit();
  expect(changeWatch).toHaveBeenLastCalledWith({
    kind: "create",
    sessionId: "session-1",
    source: "githubIssueComment",
    name: "Maintainer reply",
    repo: "acme/web",
    number: 26_242,
    authors: "user",
    authorLogin: "Ada-Lovelace",
    start: "now",
    frequency: "once",
    prompt: "Answer.",
  });
  // A username typed before switching to bots never travels hidden.
  select("ic-authors", "bots");
  expect(bySuffix("ic-login")).toBeNull();
  submit();
  expect(changeWatch).toHaveBeenLastCalledWith(
    expect.not.objectContaining({ authorLogin: expect.anything() }),
  );
  expect(changeWatch).toHaveBeenLastCalledWith(
    expect.objectContaining({ source: "githubIssueComment", authors: "bots" }),
  );
  // Each source keeps its own draft.
  select("source", "comments");
  expect(bySuffix<HTMLInputElement>("pc-repo")!.value).toBe("acme/pr");
  select("source", "issueComments");
  expect(bySuffix<HTMLInputElement>("ic-repo")!.value).toBe(" acme/web ");
});

it("sends a discussion Watch's parsed link fields from now only, refuses another link in place, and states the reply rules", () => {
  render([]);
  act(() => button("Add Watch").click());
  const form = document.querySelector("form")!;
  const bySuffix = <T extends Element>(suffix: string) =>
    document.querySelector<T>(`[id$="-${suffix}"]`);
  const select = (suffix: string, value: string) => {
    const element = bySuffix<HTMLSelectElement>(suffix)!;
    act(() => {
      element.value = value;
      element.dispatchEvent(new Event("change", { bubbles: true }));
    });
  };
  const named = (name: string) =>
    form.elements.namedItem(name) as HTMLInputElement | null;
  const submit = () =>
    act(() => {
      form.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true }),
      );
    });
  select("source", "thread");
  expect(named("repo")).toBeNull();
  expect(bySuffix("rv-event")).toBeNull();
  expect(form.textContent).toContain("Original comment link");
  expect(form.textContent).toContain("not a reply");
  expect(form.textContent).toContain("other accounts");
  expect(form.textContent).toContain("for the earliest new reply");
  named("name")!.value = "Parser replies";
  named("prompt")!.value = "Answer the reviewer.";
  const link = bySuffix<HTMLInputElement>("th-link")!;
  typeInto(link, "https://github.com/acme/web/pull/7");
  submit();
  expect(changeWatch).not.toHaveBeenCalled();
  expect(link.getAttribute("aria-invalid")).toBe("true");
  expect(link.getAttribute("aria-describedby")).toMatch(
    /th-link-help .*th-link-error$/,
  );
  typeInto(link, " https://github.com/acme/web/pull/7#discussion_r51 ");
  submit();
  expect(changeWatch).toHaveBeenCalledTimes(1);
  expect(changeWatch).toHaveBeenLastCalledWith({
    kind: "create",
    sessionId: "session-1",
    source: "githubReviewThreadReply",
    name: "Parser replies",
    repo: "acme/web",
    number: 7,
    rootCommentId: 51,
    start: "now",
    frequency: "once",
    prompt: "Answer the reviewer.",
  });
});

it("sends a review request Watch for Me by default, explains the immediate wake, team visibility and limits before creating, and keeps its own draft", () => {
  render([]);
  act(() => button("Add Watch").click());
  const form = document.querySelector("form")!;
  const bySuffix = <T extends Element>(suffix: string) =>
    document.querySelector<T>(`[id$="-${suffix}"]`);
  const select = (suffix: string, value: string) => {
    const element = bySuffix<HTMLSelectElement>(suffix)!;
    act(() => {
      element.value = value;
      element.dispatchEvent(new Event("change", { bubbles: true }));
    });
  };
  const named = (name: string) =>
    form.elements.namedItem(name) as HTMLInputElement | null;
  const submit = () =>
    act(() => {
      form.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true }),
      );
    });
  const source = bySuffix<HTMLSelectElement>("source")!;
  expect(
    [...source.options].find((option) => option.value === "requests")
      ?.textContent,
  ).toBe("GitHub review requests");
  select("source", "issueComments");
  typeInto(bySuffix<HTMLInputElement>("ic-repo")!, "acme/issues");
  select("source", "requests");
  const repo = bySuffix<HTMLInputElement>("rr-repo")!;
  expect(repo.value).toBe("");
  const recipient = bySuffix<HTMLSelectElement>("rr-recipient")!;
  expect(recipient.value).toBe("me");
  expect([...recipient.options].map((option) => option.textContent)).toEqual([
    "Me",
    "My teams",
    "Me and my teams",
  ]);
  for (const rule of [
    "drafts included",
    "already pending count as soon as the Watch is created",
    "wake the session right away",
    "more than 1,000 open pull requests",
    "at most 1,000 requests",
  ])
    expect(form.textContent).toContain(rule);
  expect(form.textContent).toContain("lowest-numbered pull request");
  named("name")!.value = "Review queue";
  named("prompt")!.value = "Review.";
  typeInto(repo, "https://github.com/acme/web");
  submit();
  expect(changeWatch).not.toHaveBeenCalled();
  expect(repo.getAttribute("aria-invalid")).toBe("true");
  typeInto(repo, " acme/web ");
  submit();
  expect(changeWatch).toHaveBeenLastCalledWith({
    kind: "create",
    sessionId: "session-1",
    source: "githubReviewRequest",
    name: "Review queue",
    repo: "acme/web",
    recipient: "me",
    start: "includeCurrent",
    frequency: "once",
    prompt: "Review.",
  });
  select("rr-recipient", "both");
  for (const rule of [
    "visibly belong",
    "at most 99",
    "fail instead of counting fewer requests",
    "choosing Me works instead",
  ])
    expect(form.textContent).toContain(rule);
  select("rr-recipient", "teams");
  expect(form.textContent).toContain("visibly belong");
  expect(form.textContent).toContain("at most 99");
  expect(form.textContent).toContain("choosing Me works instead");
  submit();
  expect(changeWatch).toHaveBeenLastCalledWith(
    expect.objectContaining({
      source: "githubReviewRequest",
      recipient: "teams",
    }),
  );
  // Each source keeps its own draft.
  select("source", "issueComments");
  expect(bySuffix<HTMLInputElement>("ic-repo")!.value).toBe("acme/issues");
  select("source", "requests");
  expect(bySuffix<HTMLInputElement>("rr-repo")!.value).toBe(" acme/web ");
  expect(bySuffix<HTMLSelectElement>("rr-recipient")!.value).toBe("teams");
});

it("sends an Actions run Watch by link or by repository and run ID, always Once even after Continuous elsewhere, refuses bad fields in place and states the immediate wake", () => {
  render([]);
  act(() => button("Add Watch").click());
  const form = document.querySelector("form")!;
  const bySuffix = <T extends Element>(suffix: string) =>
    document.querySelector<T>(`[id$="-${suffix}"]`);
  const select = (suffix: string, value: string) => {
    const element = bySuffix<HTMLSelectElement>(suffix)!;
    act(() => {
      element.value = value;
      element.dispatchEvent(new Event("change", { bubbles: true }));
    });
  };
  const named = (name: string) =>
    form.elements.namedItem(name) as HTMLInputElement | null;
  const submit = () =>
    act(() => {
      form.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true }),
      );
    });
  const source = bySuffix<HTMLSelectElement>("source")!;
  expect(
    [...source.options].find((option) => option.value === "run")?.textContent,
  ).toBe("GitHub Actions run finished");
  select("source", "requests");
  select("frequency", "continuous");
  expect(bySuffix<HTMLSelectElement>("frequency")!.value).toBe("continuous");
  select("source", "run");
  const frequency = bySuffix<HTMLSelectElement>("frequency")!;
  expect(frequency.value).toBe("once");
  expect([...frequency.options].map((option) => option.value)).toEqual([
    "once",
  ]);
  expect(form.textContent).toContain(
    "Prompts once, when a check sees the run finished, then ends.",
  );
  const mode = bySuffix<HTMLSelectElement>("run-mode")!;
  expect(mode.value).toBe("url");
  expect([...mode.options].map((option) => option.textContent)).toEqual([
    "By its link",
    "By repository and run ID",
  ]);
  for (const rule of [
    "One workflow run on GitHub.com.",
    "whatever its conclusion",
    "wakes the session right away",
    "latest attempt counts",
  ])
    expect(form.textContent).toContain(rule);
  named("name")!.value = "Release build";
  named("prompt")!.value = "Report the outcome.";
  const url = bySuffix<HTMLInputElement>("run-url")!;
  typeInto(
    url,
    "https://github.com/acme/web/actions/runs/51288089270/attempts/2",
  );
  submit();
  expect(changeWatch).not.toHaveBeenCalled();
  expect(url.getAttribute("aria-invalid")).toBe("true");
  expect(url.getAttribute("aria-describedby")).toMatch(
    /run-url-error .*run-help$/,
  );
  expect(form.textContent).toContain("without an attempt or job");
  typeInto(url, " https://github.com/acme/web/actions/runs/51288089270 ");
  expect(url.getAttribute("aria-invalid")).toBeNull();
  submit();
  expect(changeWatch).toHaveBeenLastCalledWith({
    kind: "create",
    sessionId: "session-1",
    source: "githubActionsRun",
    name: "Release build",
    url: "https://github.com/acme/web/actions/runs/51288089270",
    frequency: "once",
    prompt: "Report the outcome.",
  });
  select("run-mode", "id");
  expect(bySuffix("run-url")).toBeNull();
  const repo = bySuffix<HTMLInputElement>("run-repo")!;
  const runId = bySuffix<HTMLInputElement>("run-id")!;
  typeInto(repo, "acme/web");
  typeInto(runId, "051288089270");
  submit();
  expect(changeWatch).toHaveBeenCalledTimes(1);
  expect(runId.getAttribute("aria-invalid")).toBe("true");
  expect(form.textContent).toContain("without leading zeros");
  typeInto(runId, " 51288089270 ");
  submit();
  expect(changeWatch).toHaveBeenCalledTimes(2);
  expect(changeWatch).toHaveBeenLastCalledWith({
    kind: "create",
    sessionId: "session-1",
    source: "githubActionsRun",
    name: "Release build",
    repo: "acme/web",
    runId: 51288089270,
    frequency: "once",
    prompt: "Report the outcome.",
  });
  // Each source keeps its own draft.
  select("source", "requests");
  select("source", "run");
  expect(bySuffix<HTMLSelectElement>("run-mode")!.value).toBe("id");
  expect(bySuffix<HTMLInputElement>("run-id")!.value).toBe(" 51288089270 ");
});

it("sends a workflow Watch with its repository, file and filter, offering Continuous, refusing bad fields in place and keeping its draft", () => {
  render([]);
  act(() => button("Add Watch").click());
  const form = document.querySelector("form")!;
  const bySuffix = <T extends Element>(suffix: string) =>
    document.querySelector<T>(`[id$="-${suffix}"]`);
  const select = (suffix: string, value: string) => {
    const element = bySuffix<HTMLSelectElement>(suffix)!;
    act(() => {
      element.value = value;
      element.dispatchEvent(new Event("change", { bubbles: true }));
    });
  };
  const named = (name: string) =>
    form.elements.namedItem(name) as HTMLInputElement | null;
  const submit = () =>
    act(() => {
      form.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true }),
      );
    });
  const source = bySuffix<HTMLSelectElement>("source")!;
  expect(
    [...source.options].find((option) => option.value === "workflow")
      ?.textContent,
  ).toBe("GitHub Actions workflow runs finished");
  select("source", "workflow");
  expect(
    [...bySuffix<HTMLSelectElement>("frequency")!.options].map(
      (option) => option.value,
    ),
  ).toEqual(["once", "continuous"]);
  const event = bySuffix<HTMLSelectElement>("wf-event")!;
  expect(event.value).toBe("failures");
  expect([...event.options].map((option) => option.textContent)).toEqual([
    "Failures",
    "Every completion",
  ]);
  expect(form.textContent).toContain("newest 100 runs");
  expect(form.textContent).toContain(
    "runs among the newest 100 that are still unfinished are followed",
  );
  expect(form.textContent).not.toContain("never count. After that");
  named("name")!.value = "Deploys";
  named("prompt")!.value = "Look into the failure.";
  const repo = bySuffix<HTMLInputElement>("wf-repo")!;
  const file = bySuffix<HTMLInputElement>("wf-file")!;
  typeInto(repo, "https://github.com/acme/web");
  typeInto(file, "deploy.yml");
  submit();
  expect(changeWatch).not.toHaveBeenCalled();
  expect(repo.getAttribute("aria-invalid")).toBe("true");
  expect(form.textContent).toContain("as owner/repo");
  typeInto(repo, " acme/web ");
  expect(repo.getAttribute("aria-invalid")).toBeNull();
  typeInto(file, ".github/workflows/deploy.yml");
  submit();
  expect(changeWatch).not.toHaveBeenCalled();
  expect(file.getAttribute("aria-invalid")).toBe("true");
  expect(file.getAttribute("aria-describedby")).toMatch(
    /wf-workflowFile-error .*wf-file-help$/,
  );
  expect(form.textContent).toContain("without a folder or link");
  typeInto(file, " deploy.yml ");
  select("frequency", "continuous");
  submit();
  expect(changeWatch).toHaveBeenLastCalledWith({
    kind: "create",
    sessionId: "session-1",
    source: "githubActionsWorkflow",
    name: "Deploys",
    repo: "acme/web",
    workflowFile: "deploy.yml",
    event: "failures",
    frequency: "continuous",
    prompt: "Look into the failure.",
  });
  select("wf-event", "completed");
  expect(form.textContent).toContain("whatever its conclusion");
  select("frequency", "once");
  submit();
  expect(changeWatch).toHaveBeenCalledTimes(2);
  expect(changeWatch).toHaveBeenLastCalledWith(
    expect.objectContaining({
      source: "githubActionsWorkflow",
      event: "completed",
      frequency: "once",
    }),
  );
  // Each source keeps its own draft.
  select("source", "run");
  expect(bySuffix("wf-repo")).toBeNull();
  select("source", "workflow");
  expect(bySuffix<HTMLInputElement>("wf-repo")!.value).toBe(" acme/web ");
  expect(bySuffix<HTMLInputElement>("wf-file")!.value).toBe(" deploy.yml ");
  expect(bySuffix<HTMLSelectElement>("wf-event")!.value).toBe("completed");
});

it("sends a Gmail Watch with its exact thread and optional sender, refusing bad fields in place, keeping raw pastes unclipped and its draft across sources", () => {
  render([]);
  act(() => button("Add Watch").click());
  const form = document.querySelector("form")!;
  const bySuffix = <T extends Element>(suffix: string) =>
    document.querySelector<T>(`[id$="-${suffix}"]`);
  const select = (suffix: string, value: string) => {
    const element = bySuffix<HTMLSelectElement>(suffix)!;
    act(() => {
      element.value = value;
      element.dispatchEvent(new Event("change", { bubbles: true }));
    });
  };
  const named = (name: string) =>
    form.elements.namedItem(name) as HTMLInputElement | null;
  const submit = () =>
    act(() => {
      form.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true }),
      );
    });
  const source = bySuffix<HTMLSelectElement>("source")!;
  expect(
    [...source.options].find((option) => option.value === "gmail")?.textContent,
  ).toBe("Gmail thread messages");
  select("source", "gmail");
  expect(
    [...bySuffix<HTMLSelectElement>("frequency")!.options].map(
      (option) => option.value,
    ),
  ).toEqual(["once", "continuous"]);
  expect(form.textContent).toContain(
    "messages already in the thread never count",
  );
  expect(form.textContent).toContain("for one new message, then ends");
  const thread = bySuffix<HTMLInputElement>("gm-thread")!;
  const sender = bySuffix<HTMLInputElement>("gm-sender")!;
  // No native clipping: an overlong paste reaches validation whole.
  expect(thread.hasAttribute("maxlength")).toBe(false);
  expect(sender.hasAttribute("maxlength")).toBe(false);
  expect(sender.type).toBe("text");
  named("name")!.value = "QA reply";
  named("prompt")!.value = "Answer QA.";
  const pasted = `${"a".repeat(128)}${"b".repeat(200)}`;
  pasteInto(thread, pasted);
  expect(thread.value).toBe(pasted);
  const longSender = `qa@example.com${" ".repeat(400)}`;
  pasteInto(sender, longSender);
  expect(sender.value).toBe(longSender);
  submit();
  expect(changeWatch).not.toHaveBeenCalled();
  expect(thread.getAttribute("aria-invalid")).toBe("true");
  expect(thread.getAttribute("aria-describedby")).toMatch(
    /gm-threadId-error .*gm-thread-help$/,
  );
  expect(form.textContent).toContain("Not a link or search");
  typeInto(sender, "");
  typeInto(thread, "https://mail.google.com/mail/u/0/#inbox/18c2f0a1");
  submit();
  expect(changeWatch).not.toHaveBeenCalled();
  typeInto(thread, " 18c2f0a1b2c3d4e5 ");
  expect(thread.getAttribute("aria-invalid")).toBeNull();
  typeInto(sender, "QA <qa@example.com>");
  submit();
  expect(changeWatch).not.toHaveBeenCalled();
  expect(sender.getAttribute("aria-invalid")).toBe("true");
  expect(form.textContent).toContain("Enter one email address");
  typeInto(sender, "qa@example.com\t");
  submit();
  expect(changeWatch).not.toHaveBeenCalled();
  typeInto(sender, " QA@Example.com ");
  select("frequency", "continuous");
  submit();
  expect(changeWatch).toHaveBeenLastCalledWith({
    kind: "create",
    sessionId: "session-1",
    source: "gmailThreadReply",
    name: "QA reply",
    threadId: "18c2f0a1b2c3d4e5",
    senderEmail: "qa@example.com",
    frequency: "continuous",
    prompt: "Answer QA.",
  });
  typeInto(sender, "   ");
  select("frequency", "once");
  submit();
  expect(changeWatch).toHaveBeenCalledTimes(2);
  expect(changeWatch).toHaveBeenLastCalledWith({
    kind: "create",
    sessionId: "session-1",
    source: "gmailThreadReply",
    name: "QA reply",
    threadId: "18c2f0a1b2c3d4e5",
    frequency: "once",
    prompt: "Answer QA.",
  });
  // Each source keeps its own draft.
  typeInto(sender, " qa@example.com");
  select("source", "workflow");
  expect(bySuffix("gm-thread")).toBeNull();
  select("source", "gmail");
  expect(bySuffix<HTMLInputElement>("gm-thread")!.value).toBe(
    " 18c2f0a1b2c3d4e5 ",
  );
  expect(bySuffix<HTMLInputElement>("gm-sender")!.value).toBe(
    " qa@example.com",
  );
});

describe("raw text put into a Gmail Watch's fields", () => {
  const THREAD = "18c2f0a1b2c3d4e5";
  const SENDER = "qa@example.org";
  const field = (name: "thread" | "sender") =>
    document.querySelector<HTMLInputElement>(`[id$="-gm-${name}"]`)!;

  /**
   * Pastes or drops over the whole field as a browser does: the page hears
   * the raw text first, and unless it takes over, the field gets it without
   * its line breaks, which is all `input` ever shows.
   */
  function put(
    how: "paste" | "drop",
    input: HTMLInputElement,
    text: string,
  ): boolean {
    const event = new Event(how, { bubbles: true, cancelable: true });
    Object.defineProperty(
      event,
      how === "paste" ? "clipboardData" : "dataTransfer",
      { value: { getData: () => text, files: [], types: ["text/plain"] } },
    );
    input.select();
    act(() => void input.dispatchEvent(event));
    if (event.defaultPrevented) return false;
    typeInto(input, text.replace(/[\r\n]/g, ""));
    return true;
  }

  function open(): void {
    render([]);
    act(() => button("Add Watch").click());
    chooseSource("gmail");
    const form = document.querySelector("form")!;
    for (const [name, value] of [
      ["name", "QA reply"],
      ["prompt", "Answer QA."],
    ] as const)
      (form.elements.namedItem(name) as HTMLInputElement).value = value;
  }

  function chooseSource(value: string): void {
    const source =
      document.querySelector<HTMLSelectElement>('[id$="-source"]')!;
    act(() => {
      source.value = value;
      source.dispatchEvent(new Event("change", { bubbles: true }));
    });
  }

  const submit = () =>
    act(() => {
      document
        .querySelector("form")!
        .dispatchEvent(
          new Event("submit", { bubbles: true, cancelable: true }),
        );
    });

  /** The text a screen reader gives the field beside its label. */
  const described = (input: HTMLInputElement) =>
    (input.getAttribute("aria-describedby") ?? "")
      .split(" ")
      .map((id) => document.getElementById(id)?.textContent ?? "")
      .join(" ");

  function expectRefused(input: HTMLInputElement): void {
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(described(input)).toContain("line break");
  }

  const sentWith = (fields: Record<string, unknown>) =>
    expect(changeWatch).toHaveBeenLastCalledWith({
      kind: "create",
      sessionId: "session-1",
      source: "gmailThreadReply",
      name: "QA reply",
      frequency: "once",
      prompt: "Answer QA.",
      ...fields,
    });

  describe.each(["paste", "drop"] as const)("by %s", (how) => {
    it.each([
      ["only a line break", "\r\n"],
      ["an address and a line break", "other@example.org\n"],
      ["two lines", "a@example.org\r\nb@example.org"],
      ["another control character", "other@example.org\u0000"],
    ])(
      "%s over a sender never sends a Watch without it, until the sender is put right",
      (_name, text) => {
        open();
        typeInto(field("thread"), THREAD);
        typeInto(field("sender"), SENDER);
        put(how, field("sender"), text);
        submit();
        expect(changeWatch).not.toHaveBeenCalled();
        expect(field("sender").value).toBe(SENDER);
        expectRefused(field("sender"));
        expect(field("thread").getAttribute("aria-invalid")).toBeNull();
        // The same address again is an answer, though the field looks the same.
        expect(put(how, field("sender"), SENDER)).toBe(true);
        expect(field("sender").getAttribute("aria-invalid")).toBeNull();
        submit();
        expect(changeWatch).toHaveBeenCalledTimes(1);
        sentWith({ threadId: THREAD, senderEmail: SENDER });
      },
    );

    it("a line break in a thread ID is never dropped, and typing puts it right", () => {
      open();
      put(how, field("thread"), `${THREAD}\n`);
      submit();
      expect(changeWatch).not.toHaveBeenCalled();
      expectRefused(field("thread"));
      typeInto(field("thread"), THREAD);
      expect(field("thread").getAttribute("aria-invalid")).toBeNull();
      submit();
      sentWith({ threadId: THREAD });
    });

    it("into an empty sender it still blocks, until the sender is deliberately left empty", () => {
      open();
      typeInto(field("thread"), THREAD);
      put(how, field("sender"), `${SENDER}\r\n`);
      submit();
      submit();
      expect(changeWatch).not.toHaveBeenCalled();
      expect(field("sender").value).toBe("");
      expectRefused(field("sender"));
      act(
        () =>
          void field("sender").dispatchEvent(
            new KeyboardEvent("keydown", { key: "Backspace", bubbles: true }),
          ),
      );
      expect(field("sender").getAttribute("aria-invalid")).toBeNull();
      submit();
      expect(changeWatch).toHaveBeenCalledTimes(1);
      sentWith({ threadId: THREAD });
    });

    it("each field keeps its own refusal, through the other's correction and a switch of source", () => {
      open();
      put(how, field("thread"), `${THREAD}\r\n`);
      put(how, field("sender"), `${SENDER}\n`);
      expectRefused(field("thread"));
      expectRefused(field("sender"));
      typeInto(field("thread"), THREAD);
      expect(field("thread").getAttribute("aria-invalid")).toBeNull();
      expectRefused(field("sender"));
      chooseSource("workflow");
      chooseSource("gmail");
      expect(field("thread").value).toBe(THREAD);
      expectRefused(field("sender"));
      submit();
      expect(changeWatch).not.toHaveBeenCalled();
      typeInto(field("sender"), SENDER);
      submit();
      sentWith({ threadId: THREAD, senderEmail: SENDER });
    });

    it("control: one line goes in as it is, padded or too long, and can be edited", () => {
      open();
      expect(put(how, field("thread"), ` ${THREAD} `)).toBe(true);
      expect(put(how, field("sender"), `  ${SENDER} `)).toBe(true);
      expect(field("sender").value).toBe(`  ${SENDER} `);
      submit();
      sentWith({ threadId: THREAD, senderEmail: SENDER });
      const long = "a".repeat(400);
      expect(put(how, field("thread"), long)).toBe(true);
      expect(field("thread").value).toBe(long);
      submit();
      expect(changeWatch).toHaveBeenCalledTimes(1);
      expect(field("thread").getAttribute("aria-invalid")).toBe("true");
      typeInto(field("thread"), THREAD);
      expect(put(how, field("sender"), "   ")).toBe(true);
      submit();
      expect(changeWatch).toHaveBeenCalledTimes(2);
      sentWith({ threadId: THREAD });
    });
  });
});

/** Opens the create form on an Actions run Watch, in the given mode. */
function openRunForm(mode: "url" | "id") {
  render([]);
  act(() => button("Add Watch").click());
  const form = document.querySelector("form")!;
  const field = (suffix: string) =>
    document.querySelector<HTMLInputElement>(`[id$="-${suffix}"]`)!;
  const select = (suffix: string, value: string) => {
    const element = document.querySelector<HTMLSelectElement>(
      `[id$="-${suffix}"]`,
    )!;
    act(() => {
      element.value = value;
      element.dispatchEvent(new Event("change", { bubbles: true }));
    });
  };
  select("source", "run");
  select("run-mode", mode);
  (form.elements.namedItem("name") as HTMLInputElement).value = "Build";
  (form.elements.namedItem("prompt") as HTMLInputElement).value = "Report.";
  const submit = () =>
    act(() => {
      form.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true }),
      );
    });
  return { field, select, submit };
}
const runSent = {
  kind: "create",
  sessionId: "session-1",
  source: "githubActionsRun",
  name: "Build",
  frequency: "once",
};

it("checks a pasted Actions run link in full, never the prefix a length limit would keep", () => {
  const { field, select, submit } = openRunForm("url");
  const link = "https://github.com/acme/web/actions/runs/51288089270";
  // The first 300 characters are exactly a valid link.
  const pad = " ".repeat(300 - link.length);
  pasteInto(field("run-url"), `${pad}${link}/attempts/2`);
  submit();
  expect(changeWatch).not.toHaveBeenCalled();
  expect(field("run-url").getAttribute("aria-invalid")).toBe("true");
  pasteInto(field("run-url"), `${pad}${link} `);
  submit();
  expect(changeWatch).toHaveBeenCalledTimes(1);
  expect(changeWatch).toHaveBeenLastCalledWith(
    expect.objectContaining({ ...runSent, url: link }),
  );
  select("run-mode", "id");
  select("run-mode", "url");
  expect(field("run-url").value).toBe(`${pad}${link} `);
});

it("checks a pasted Actions run repository in full, never the prefix a length limit would keep", () => {
  const { field, submit } = openRunForm("id");
  // The longest valid repository, then one character more.
  const longest = `${"o".repeat(39)}/${"r".repeat(100)}`;
  pasteInto(field("run-repo"), `${longest}x`);
  pasteInto(field("run-id"), "51288089270");
  submit();
  expect(changeWatch).not.toHaveBeenCalled();
  expect(field("run-repo").getAttribute("aria-invalid")).toBe("true");
  pasteInto(field("run-repo"), ` ${longest} `);
  submit();
  expect(changeWatch).toHaveBeenCalledTimes(1);
  expect(changeWatch).toHaveBeenLastCalledWith(
    expect.objectContaining({ ...runSent, repo: longest, runId: 51288089270 }),
  );
});

it("checks a pasted Actions run ID in full, never the prefix a length limit would keep", () => {
  const { field, submit } = openRunForm("id");
  pasteInto(field("run-repo"), "acme/web");
  for (const overlong of ["5128808927012", "1000000000000"]) {
    pasteInto(field("run-id"), overlong);
    submit();
    expect(changeWatch).not.toHaveBeenCalled();
    expect(field("run-id").getAttribute("aria-invalid")).toBe("true");
  }
  for (const [pasted, runId] of [
    ["  51288089270", 51288089270],
    [" 999999999999 ", 999999999999],
  ] as const) {
    pasteInto(field("run-id"), pasted);
    submit();
    expect(changeWatch).toHaveBeenLastCalledWith(
      expect.objectContaining({ ...runSent, repo: "acme/web", runId }),
    );
  }
  expect(changeWatch).toHaveBeenCalledTimes(2);
});
