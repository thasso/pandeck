// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { SessionListItem } from "@assistant/shared";
import { ActiveSessionCard } from "./ActiveSessionCard.tsx";
import {
  classifySessionStatus,
  tierForStatus,
  type SessionCardRelations,
  type SessionInboxCard,
} from "../lib/sessionInbox.ts";

const NOW = 1_800_000_000_000;

function card(
  partial: Partial<SessionListItem> & { id: string },
): SessionInboxCard {
  const session = {
    harness: "pi",
    agentType: "assistant",
    title: partial.id,
    createdAt: NOW - 3_600_000,
    updatedAt: NOW - 60_000,
    messageCount: 2,
    ...partial,
  } as SessionListItem;
  const status = classifySessionStatus(session);
  return { session, status, tier: tierForStatus(status) };
}

function markup(
  partial: Partial<SessionListItem> & { id: string },
  density: "tight" | "comfortable" = "tight",
  extraRelations: SessionCardRelations = {},
): string {
  return renderToStaticMarkup(
    <ActiveSessionCard
      card={card(partial)}
      now={NOW}
      active={false}
      relations={{
        projectId: "pa",
        projectKey: "PA",
        worktreeBranch: "feature/x",
        taskId: "338",
        taskTitle: "Scrolling",
        ...extraRelations,
      }}
      worktreeDirty={false}
      density={density}
      onOpen={() => {}}
      onSettle={() => {}}
      onDismissFailure={() => {}}
      onRename={() => {}}
      onArchive={() => {}}
      onDelete={() => {}}
      onOpenProject={() => {}}
      onOpenTask={() => {}}
      onOpenWorktree={() => {}}
    />,
  );
}

/**
 * An idle card is the one that gets rendered ~30 times in a scrolling sidebar,
 * so what it does NOT emit is the point (Task-338). These are assertions about
 * the markup rather than about compositing: the 3D properties and the second
 * face arrive with the turn.
 */
describe("ActiveSessionCard at rest", () => {
  it("carries no 3D rendering context until the card is turned", () => {
    const idle = markup({ id: "a" });
    expect(idle).not.toContain("perspective:900px");
    expect(idle).not.toContain("transform-style:preserve-3d");
    expect(idle).not.toContain("backface-visibility:hidden");
  });

  it("offers only Settle without an actions face or overflow", () => {
    const idle = markup({ id: "a" });
    expect(idle).not.toContain("Actions for");
    expect(idle).not.toContain("Close session actions");
    expect(idle).not.toContain("Session actions");
    expect(idle).not.toContain("aria-haspopup");
    const host = document.createElement("div");
    host.innerHTML = idle;
    const actions = host.querySelector('[aria-label="Item actions"]');
    expect(actions?.querySelectorAll("button")).toHaveLength(1);
    expect(actions?.querySelector("button")?.getAttribute("aria-label")).toBe(
      "Settle — move out of the working set",
    );
  });

  it("stays at the resting element count, without the face's share", () => {
    // Measured: 47 elements at rest, 82 with the face mounted — the five action
    // tiles and the close gutter are 35 of them, 43% of the card's DOM, on
    // every idle row in the sidebar. A guard rail, not a benchmark: the ceiling
    // is well under the with-face count, so it fails if the face comes back to
    // rest and tolerates ordinary edits to the front.
    const elements = (html: string) => (html.match(/<[a-z]/g) ?? []).length;
    expect(elements(markup({ id: "a" }))).toBeLessThan(60);
  });
});

describe("ActiveSessionCard for a child waiting for a slot", () => {
  const label = (position: number) =>
    `aria-label="Waiting for a slot (position ${position})"`;

  it("marks the title in any status, and states it on the second line only when quiet", () => {
    const quiet = markup({
      id: "a",
      queuedWork: true,
      waitingForSlot: { position: 2 },
    });
    expect(quiet).toContain(label(2));
    expect(quiet).toContain(">Waiting for a slot (position 2)<");
    expect(quiet).not.toContain("Queued work is waiting to run");
    for (const status of [{ isStreaming: true }, { unread: true }]) {
      const html = markup({
        id: "a",
        queuedWork: true,
        waitingForSlot: { position: 1 },
        ...status,
      });
      expect(html).toContain(label(1));
      expect(html).not.toContain(">Waiting for a slot (position 1)<");
    }
    expect(markup({ id: "a", queuedWork: true })).not.toContain(
      "Waiting for a slot",
    );
  });

  it("repaints a mounted running card whose position alone moved", () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const noop = () => {};
    const relations: SessionCardRelations = {};
    const render = (position: number) =>
      act(() =>
        root.render(
          <ActiveSessionCard
            card={card({
              id: "a",
              isStreaming: true,
              queuedWork: true,
              waitingForSlot: { position },
            })}
            now={NOW}
            active={false}
            relations={relations}
            worktreeDirty={false}
            density="tight"
            onOpen={noop}
            onSettle={noop}
            onDismissFailure={noop}
            onRename={noop}
            onArchive={noop}
            onDelete={noop}
            onOpenProject={noop}
            onOpenTask={noop}
            onOpenWorktree={noop}
          />,
        ),
      );
    try {
      render(2);
      expect(host.innerHTML).toContain(label(2));
      render(1);
      expect(host.innerHTML).toContain(label(1));
      expect(host.innerHTML).not.toContain(label(2));
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});

describe("ActiveSessionCard lines", () => {
  it("keeps a quiet session's permanent status line and states its age", () => {
    const quiet = markup({ id: "a" });
    expect(quiet).not.toContain("Waiting for your next prompt");
    expect(quiet).not.toContain("rounded-full");
    expect(quiet).toContain("min-h-5");
    expect(quiet).toContain(">1m</span>");
    // The spoken label still states a status.
    expect(quiet).toContain("— Idle");
  });

  it("keeps every live signal on the permanent middle line", () => {
    expect(markup({ id: "a", queuedWork: true })).toContain(
      "Queued work is waiting to run",
    );
    expect(markup({ id: "a", unread: true })).toContain("Unread response");
    const working = markup({ id: "a", isStreaming: true });
    expect(working).toContain("Working");
    expect(working).not.toMatch(/Working \d/);
    expect(
      markup({ id: "a", lastError: { at: NOW - 1_000, message: "boom" } }),
    ).toContain("boom");
  });

  it("keeps worktree and Task actions off the front face", () => {
    const html = markup({ id: "a", worktreeId: "wt" });
    expect(html).not.toContain('aria-label="Open worktree"');
    expect(html).not.toContain('aria-label="Open Scrolling"');
    expect(html).not.toContain('title="Open feature/x"');
    // The branch is the one context item that shortens instead of dropping.
    expect(html).toContain(
      '<span class="flex min-w-0 items-center gap-1 max-w-max flex-1 basis-0" title="feature/x"',
    );
    expect(html).toContain(
      '<span class="flex min-w-0 items-center gap-1 shrink-0" title="Scrolling"',
    );
    // The Project has no back-face action, so its item stays the front target.
    expect(html).toContain('title="Open PA"');
  });
});

describe("ActiveSessionCard density", () => {
  it("keeps icon-only actions full-height with accessible touch targets", () => {
    const tight = markup({ id: "a", worktreeId: "wt" });
    const comfortable = markup({ id: "a", worktreeId: "wt" }, "comfortable");
    for (const html of [tight, comfortable]) {
      const host = document.createElement("div");
      host.innerHTML = html;
      const action = host.querySelector('[aria-label="Item actions"] button');
      expect(action?.className).toContain("h-auto min-h-6 w-6");
      expect(action?.className).toContain("touch-ui:min-h-11 touch-ui:w-11");
      expect(action?.getAttribute("aria-label")).toBe(
        "Settle — move out of the working set",
      );
      expect(action?.textContent).toBe("");
    }
  });
});

describe("ActiveSessionCard delivery", () => {
  it("says nothing about a pull request for a session with no card", () => {
    expect(markup({ id: "a" })).not.toContain("pull request");
  });

  it("states the card's state and names it in the card's own label", () => {
    const html = markup({
      id: "a",
      pullRequest: {
        status: "open",
        number: 12,
        ci: { state: "failure", total: 3 },
      },
    });
    expect(html).toContain(">PR #12<");
    expect(html).toContain(
      'aria-label="Pull request: Checks failed · 3 checks · PR #12"',
    );
    expect(html).toContain("pull request: Checks failed · 3 checks · PR #12");
  });
});

describe("ActiveSessionCard clusters", () => {
  const child = (
    partial: Partial<SessionListItem> & { id: string },
  ): SessionInboxCard => card(partial);

  type Cluster = NonNullable<SessionInboxCard["cluster"]>;
  /** A cluster as the tests state it: no settled history, no live counts. */
  type ClusterInput = Omit<
    Cluster,
    "childrenWithSettled" | "settledCount" | "counts"
  > & {
    counts: Omit<
      Cluster["counts"],
      "running" | "jobs" | "services" | "queued"
    > &
      Partial<
        Pick<Cluster["counts"], "running" | "jobs" | "services" | "queued">
      >;
  };

  function clusterMarkup(
    input: ClusterInput | undefined,
    expanded = false,
  ): string {
    const base = card({ id: "root", title: "Coordinator" });
    const cluster: Cluster | undefined = input && {
      childrenWithSettled: input.children,
      settledCount: 0,
      ...input,
      counts: {
        running: 0,
        jobs: 0,
        services: 0,
        queued: 0,
        ...input.counts,
      },
    };
    return renderToStaticMarkup(
      <ActiveSessionCard
        card={{ ...base, ...(cluster ? { cluster } : {}) }}
        now={NOW}
        active={false}
        relations={{}}
        clusterExpanded={expanded}
        onOpen={() => {}}
        onSettle={() => {}}
        onDismissFailure={() => {}}
        onRename={() => {}}
        onArchive={() => {}}
        onDelete={() => {}}
        onToggleCluster={() => {}}
      />,
    );
  }

  it("states the aggregate instead of the peers themselves", () => {
    const html = clusterMarkup({
      children: [child({ id: "a" }), child({ id: "b", isStreaming: true })],
      counts: { total: 2, working: 1, running: 1, waiting: 0, failed: 0 },
    });
    expect(html).toContain("2 sessions · 1 running");
    // The card, not the line, is what says whose peers these are.
    expect(html).not.toContain(">Coordinating");
    // The peers are the browser's rows to lay out; the card names none of them.
    expect(html).not.toContain(">a<");
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain("Show the 2 coordinated sessions");
  });

  it("names the peer that needs the user and makes it its own target", () => {
    const asks = child({ id: "kid", title: "Reviewer", attention: "question" });
    const html = clusterMarkup({
      children: [asks],
      counts: { total: 1, working: 0, waiting: 1, failed: 0 },
      bubbled: asks,
    });
    expect(html).toContain("Answer in “Reviewer”");
    expect(html).toContain("Open “Reviewer”");
    // Announced too: the card's own label replaces everything inside it, and
    // the spoken form keeps the verb the line drops — there is no card to read
    // it from.
    expect(html).toContain("— coordinating 1 session · 1 waiting");
    // Answering is the only way through a question, so nothing offers to
    // dismiss it.
    expect(html).not.toContain("Dismiss");
  });

  it("never lets the peer that needs the user wrap off the status line", () => {
    const asks = child({ id: "kid", title: "Reviewer", attention: "question" });
    const host = document.createElement("div");
    host.innerHTML = clusterMarkup({
      children: [asks],
      counts: { total: 1, working: 0, waiting: 1, failed: 0 },
      bubbled: asks,
    });
    const bubble = host.querySelector('[aria-label="Answer in “Reviewer”"]');
    const toggle = host.querySelector('[aria-label^="Show the 1"]');
    // Both on the one status line, but only the toggle is inside the area
    // whose overflow wraps onto a hidden second line.
    expect(bubble?.closest(".session-card-status-line")).not.toBeNull();
    expect(
      toggle?.closest(".session-card-status-line .flex-wrap"),
    ).not.toBeNull();
    expect(bubble?.closest(".session-card-status-line .flex-wrap")).toBeNull();
  });

  it("shows peers at work as motion on a plain fact, not as a count alone", () => {
    const working = clusterMarkup({
      children: [child({ id: "a", isStreaming: true })],
      counts: { total: 1, working: 1, waiting: 0, failed: 0 },
    });
    // The coordinator itself is quiet — it carries no badge of its own — so the
    // fold is where the run has to be visible: a spinner in place of the
    // peers icon.
    expect(working).not.toContain("Working ");
    expect(working).toContain("animate-spin");
    expect(working).not.toContain("lucide-users");
    const idle = clusterMarkup({
      children: [child({ id: "a" })],
      counts: { total: 1, working: 0, waiting: 0, failed: 0 },
    });
    expect(idle).not.toContain("animate-spin");
    expect(idle).toContain("lucide-users");
    // A neutral fact either way: only what needs the user keeps a pill.
    for (const html of [working, idle])
      expect(html).not.toContain('data-variant="secondary"');
  });

  it("states running turns and background jobs on the line, not only in the tooltip", () => {
    const html = clusterMarkup({
      children: [child({ id: "a", isStreaming: true }), child({ id: "b" })],
      counts: {
        total: 2,
        working: 2,
        running: 1,
        jobs: 3,
        waiting: 0,
        failed: 0,
      },
    });
    // A visible fact, so a quiet coordinator says whether its tree is moving:
    // icon and number inside the disclosure, the words in its label.
    expect(html).toContain(
      'aria-label="Show the 2 coordinated sessions — 1 running · 3 jobs"',
    );
    expect(html).toMatch(/<\/svg>1<\/span>/);
    expect(html).toMatch(/<\/svg>3<\/span>/);
    const quiet = clusterMarkup({
      children: [child({ id: "a" })],
      counts: { total: 1, working: 0, waiting: 0, failed: 0 },
    });
    expect(quiet).not.toContain("running");
    expect(quiet).not.toContain(" job");
  });

  it("offers to dismiss a peer failure the user has moved on from", () => {
    const broken = child({
      id: "kid",
      title: "Implementer",
      lastError: { at: NOW - 1_000, message: "boom" },
    });
    const html = clusterMarkup({
      children: [broken],
      counts: { total: 1, working: 0, waiting: 0, failed: 1 },
      bubbled: broken,
    });
    expect(html).toContain("Failed in “Implementer”");
    expect(html).toContain("Dismiss the failure in “Implementer”");
    // Dismissing is not a Settle, and the control never says it is.
    expect(html).not.toContain("settle “Implementer”");
  });

  it("offers the dismissal while the failed peer's Settle is blocked", () => {
    // Queued work keeps the peer from being put down; it does not keep the
    // user from saying they have seen its failure.
    const queued = {
      ...child({
        id: "kid",
        title: "Implementer",
        queuedWork: true,
        lastError: { at: NOW - 1_000, message: "boom" },
      }),
      settleBlocked: "it has queued work.",
    };
    const html = clusterMarkup({
      children: [queued],
      counts: { total: 1, working: 0, waiting: 0, failed: 1 },
      bubbled: queued,
    });
    expect(html).toContain("Dismiss the failure in “Implementer”");
  });

  it("says nothing about a cluster on a session that spawned nothing", () => {
    const html = clusterMarkup(undefined);
    expect(html).not.toContain("coordinating");
    expect(html).not.toContain("coordinated session");
  });
});

describe("ActiveSessionCard worktree changes", () => {
  it("states the diff on the row and in the card's label without a pull request", () => {
    const html = markup({ id: "a" }, "tight", {
      worktreeAdditions: 12,
      worktreeDeletions: 3,
      worktreeAhead: 2,
    });
    expect(html).toContain(">+12<");
    expect(html).toMatch(
      /aria-label="Open [^"]*12 lines added, 3 removed, uncommitted · 2 commits ahead of base/,
    );
  });

  it("lets the pull request speak instead of the diff", () => {
    const html = markup(
      {
        id: "a",
        pullRequest: {
          status: "open",
          number: 12,
          ci: { state: "failure", total: 2 },
        },
      },
      "tight",
      { worktreeAdditions: 12 },
    );
    expect(html).not.toContain("lines added");
    expect(html).toContain(">PR #12<");
  });
});

describe("ActiveSessionCard stall", () => {
  it("names the peer that owes a reply when the tree has stopped", () => {
    const reviewer = card({ id: "rev", title: "Reviewer" }).session;
    const base = card({ id: "root", title: "Coordinator" });
    const html = renderToStaticMarkup(
      <ActiveSessionCard
        card={{ ...base, stall: { peers: [reviewer], askers: [] } }}
        now={NOW}
        active={false}
        relations={{}}
        onOpen={() => {}}
        onSettle={() => {}}
        onDismissFailure={() => {}}
        onRename={() => {}}
        onArchive={() => {}}
        onDelete={() => {}}
      />,
    );
    expect(html).toContain('aria-label="Stalled: No reply from “Reviewer”"');
    expect(html).toContain('title="Open “Reviewer”"');
    // The card's own spoken label says it too: its chip may be icon-only.
    expect(html).toContain("— stalled: No reply from “Reviewer”");
  });
});

describe("ActiveSessionCard stall close (Task-1427)", () => {
  it("closes every request the chip names, and is offered only with a key", () => {
    const reviewer = card({ id: "rev", title: "Reviewer" }).session;
    const base = card({ id: "root", title: "Coordinator" });
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const closed: Array<[string, string]> = [];
    const render = (closes?: { requesterId: string; key: string }[]) =>
      act(() =>
        root.render(
          <ActiveSessionCard
            card={{
              ...base,
              stall: {
                peers: [reviewer],
                askers: [],
                ...(closes ? { closes } : {}),
              },
            }}
            now={NOW}
            active={false}
            relations={{}}
            onOpen={() => {}}
            onSettle={() => {}}
            onDismissFailure={() => {}}
            onWithdrawPeerRequest={(requester, key) =>
              closed.push([requester, key])
            }
            onRename={() => {}}
            onArchive={() => {}}
            onDelete={() => {}}
          />,
        ),
      );
    const closeButton = () =>
      host.querySelector<HTMLButtonElement>(
        'button[aria-label^="Close the stalled request"]',
      );
    render();
    expect(closeButton()).toBeNull();
    render([
      { requesterId: "root", key: "k2" },
      { requesterId: "root", key: "k1" },
    ]);
    act(() => closeButton()!.click());
    expect(closed).toEqual([
      ["root", "k2"],
      ["root", "k1"],
    ]);
    act(() => root.unmount());
    host.remove();
  });
});

describe("ActiveSessionCard owed-reply close", () => {
  it("puts a bubble's close beside that bubble, never beside a stall chip naming another peer", () => {
    // A owes the tree after every reminder (the bubble); B, more recently
    // active, owes it too (the stall chip). Each ✕ must follow its own chip.
    const owing = card({
      id: "a",
      title: "Peer A",
      spawnedBySessionId: "root",
      unansweredRequestsFrom: ["root"],
      unansweredRequestKeys: { root: ["ka"] },
    });
    const stalled = card({ id: "b", title: "Peer B" }).session;
    const base = card({ id: "root", title: "Coordinator" });
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const closed: Array<[string, string]> = [];
    act(() =>
      root.render(
        <ActiveSessionCard
          card={{
            ...base,
            cluster: {
              children: [owing],
              childrenWithSettled: [owing],
              settledCount: 0,
              counts: {
                total: 1,
                working: 0,
                waiting: 0,
                failed: 0,
                running: 0,
                jobs: 0,
                services: 0,
                queued: 0,
              },
              bubbled: owing,
            },
            stall: {
              peers: [stalled],
              askers: [],
              closes: [{ requesterId: "root", key: "kb" }],
            },
          }}
          now={NOW}
          active={false}
          relations={{}}
          onOpen={() => {}}
          onSettle={() => {}}
          onDismissFailure={() => {}}
          onWithdrawPeerRequest={(requesterId, key) =>
            closed.push([requesterId, key])
          }
          onRename={() => {}}
          onArchive={() => {}}
          onDelete={() => {}}
        />,
      ),
    );
    const labels = [...host.querySelectorAll("button")].map(
      (button) => button.getAttribute("aria-label") ?? "",
    );
    const at = (prefix: string) =>
      labels.findIndex((label) => label.startsWith(prefix));
    const bubble = at("Reply owed in “Peer A”");
    const bubbleClose = at("Close the requests “Peer A” owes");
    const stall = at("Stalled:");
    const stallClose = at("Close the stalled request");
    expect(bubble).toBeGreaterThanOrEqual(0);
    expect(bubbleClose).toBe(bubble + 1);
    expect(stall).toBe(bubbleClose + 1);
    expect(stallClose).toBe(stall + 1);
    act(() =>
      host
        .querySelector<HTMLButtonElement>(
          'button[aria-label^="Close the requests “Peer A” owes"]',
        )!
        .click(),
    );
    expect(closed).toEqual([["root", "ka"]]);
    act(() => root.unmount());
    host.remove();
  });

  it("closes every request the session owes, as each requester, and only with keys", () => {
    const requester = card({ id: "asker", title: "Asker" }).session;
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const closed: Array<[string, string]> = [];
    const render = (keys?: Record<string, string[]>) => {
      const base = card({
        id: "owing",
        title: "Planner",
        unansweredRequestsFrom: ["asker"],
        ...(keys ? { unansweredRequestKeys: keys } : {}),
      });
      return act(() =>
        root.render(
          <ActiveSessionCard
            card={{ ...base, owedReplies: [requester] }}
            now={NOW}
            active={false}
            relations={{}}
            onOpen={() => {}}
            onSettle={() => {}}
            onDismissFailure={() => {}}
            onWithdrawPeerRequest={(requesterId, key) =>
              closed.push([requesterId, key])
            }
            onRename={() => {}}
            onArchive={() => {}}
            onDelete={() => {}}
          />,
        ),
      );
    };
    const closeButton = () =>
      host.querySelector<HTMLButtonElement>(
        'button[aria-label^="Close without a reply"]',
      );
    render();
    expect(closeButton()).toBeNull();
    render({ asker: ["k2", "k1"] });
    act(() => closeButton()!.click());
    expect(closed).toEqual([
      ["asker", "k2"],
      ["asker", "k1"],
    ]);
    act(() => root.unmount());
    host.remove();
  });
});

describe("ActiveSessionCard stall chip fit", () => {
  it("truncates only the title, never the prefix or the count", () => {
    const long = (id: string) =>
      card({ id, title: "A very long reviewer title that cannot fit" }).session;
    const base = card({ id: "root", title: "Coordinator" });
    const html = renderToStaticMarkup(
      <ActiveSessionCard
        card={{
          ...base,
          stall: { peers: [long("a"), long("b"), long("c")], askers: [] },
        }}
        now={NOW}
        active={false}
        relations={{}}
        onOpen={() => {}}
        onSettle={() => {}}
        onDismissFailure={() => {}}
        onRename={() => {}}
        onArchive={() => {}}
        onDelete={() => {}}
      />,
    );
    expect(html).toMatch(/shrink-0">No reply from<\/span>/);
    expect(html).toMatch(/min-w-0 truncate">“A very long reviewer title/);
    expect(html).toMatch(/shrink-0">\+2<\/span>/);
  });
});

describe("ActiveSessionCard's Initiative marker", () => {
  const initiative = {
    id: "4",
    title: "Hosted Labs",
    done: 3,
    total: 8,
    others: [],
  };

  it("draws a coordinator's progress and says it in the label", () => {
    const html = markup({ id: "c" }, "tight", {
      initiative: { ...initiative, coordinator: true },
    });
    expect(html).toContain(
      'aria-label="Coordinating Initiative-4 Hosted Labs: 3 of 8 Tasks done"',
    );
    expect(html).toContain('data-slot="progress-track"');
  });

  it("marks a member with the glyph alone", () => {
    const html = markup({ id: "m" }, "tight", {
      initiative: { ...initiative, coordinator: false },
    });
    expect(html).toContain("Part of Initiative-4 Hosted Labs");
    expect(html).not.toContain('data-slot="progress-track"');
  });
});
