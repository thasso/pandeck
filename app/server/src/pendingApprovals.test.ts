/**
 * Decision concurrency for the approval subsystem.
 *
 * `prepare` and `execute` are both async, so the card's `pending` status cannot
 * double as a claim: between reading it and writing `executing` the event loop
 * yields, and the store is a plain file with no compare-and-set. Two browsers
 * on the same card — or one user pressing Reject while an Approve is still
 * resolving models — must not be able to run an action twice, and must never be
 * able to run one the user explicitly refused.
 *
 * The commit kind is borrowed as a stand-in: this file registers the only
 * executor it has, so the tests own the timing completely.
 */
import { afterEach, beforeEach, expect, test } from "vitest";
import type { ApprovalCard, ApprovalBody } from "@assistant/shared";
import {
  approvalForId,
  approvalsForSession,
  createApproval,
  hasPendingApproval,
  reconcileLegacyAgentDefinitionCard,
  registerApprovalExecutor,
  rejectApprovals,
  resolveApproval,
  setApprovalBroadcastForTests,
} from "./pendingApprovals.ts";

const SESSION = "approval-race";

/** Gate an async step open by hand, so a decision can be held mid-flight. */
function gate() {
  let open!: () => void;
  const passed = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, passed };
}

let prepareGate: ReturnType<typeof gate> | null;
let executions: string[];

function pendingCommitCard(): ApprovalCard {
  return createApproval({
    sessionId: SESSION,
    kind: "commit",
    title: "Commit",
    body: { kind: "commit", message: "wip", files: ["a.ts"] },
  });
}

beforeEach(() => {
  setApprovalBroadcastForTests(() => {});
  prepareGate = null;
  executions = [];
  registerApprovalExecutor("commit", {
    async prepare(card: ApprovalCard): Promise<ApprovalBody> {
      if (prepareGate) await prepareGate.passed;
      return card.body;
    },
    async execute(card) {
      executions.push(card.id);
      return { resultSummary: "done" };
    },
  });
});

afterEach(() => setApprovalBroadcastForTests(null));

test("two concurrent approvals execute the action exactly once", async () => {
  const card = pendingCommitCard();
  prepareGate = gate();

  const first = resolveApproval(card.id, "approved");
  const second = resolveApproval(card.id, "approved");
  prepareGate.open();

  const [a, b] = await Promise.allSettled([first, second]);
  expect(executions).toEqual([card.id]);
  expect(a.status).toBe("fulfilled");
  // The loser reads the card the winner left behind and is told so.
  expect(b.status).toBe("rejected");
  expect(String((b as PromiseRejectedResult).reason)).toMatch(
    /already executed/,
  );
  expect(approvalsForSession(SESSION).at(-1)?.status).toBe("executed");
});

test("a reject landing during an approve's prepare is not overridden", async () => {
  const card = pendingCommitCard();
  prepareGate = gate();

  // The approve enters first and parks inside `prepare`; the reject queues
  // behind it rather than racing it.
  const approve = resolveApproval(card.id, "approved");
  const reject = resolveApproval(card.id, "rejected");
  prepareGate.open();
  const [, second] = await Promise.allSettled([approve, reject]);

  // Decisions are FIFO, so the approve finishes and the reject is told the card
  // is settled. The failure this guards is the reverse: the reject completing
  // mid-prepare and the approve then executing what the user had refused.
  expect(approvalsForSession(SESSION).at(-1)?.status).toBe("executed");
  expect(executions).toEqual([card.id]);
  expect(second.status).toBe("rejected");
  expect(String((second as PromiseRejectedResult).reason)).toMatch(
    /already executed/,
  );
});

test("a rejected card can never be executed by a later approval", async () => {
  const card = pendingCommitCard();

  await resolveApproval(card.id, "rejected");
  await expect(resolveApproval(card.id, "approved")).rejects.toThrow(
    /already rejected/,
  );

  expect(executions).toEqual([]);
  expect(approvalsForSession(SESSION).at(-1)?.status).toBe("rejected");
});

test("rejecting several cards answers the listed waiting ones in one prompt", async () => {
  const [one, two, done, unseen] = [
    pendingCommitCard(),
    pendingCommitCard(),
    pendingCommitCard(),
    pendingCommitCard(),
  ];
  const other = createApproval({
    sessionId: `${SESSION}-other`,
    kind: "commit",
    title: "Commit",
    body: { kind: "commit", message: "wip", files: ["a.ts"] },
  });
  await resolveApproval(done.id, "approved");

  const { outcomePrompt, error } = await rejectApprovals(SESSION, [
    one.id,
    two.id,
    done.id,
    other.id,
    "appr_unknown",
  ]);

  expect(error).toBeUndefined();
  expect(outcomePrompt).toMatch(/REJECTED 2 of your proposed actions/);
  const status = (id: string) => approvalForId(id)?.status;
  expect([one.id, two.id].map(status)).toEqual(["rejected", "rejected"]);
  expect([done.id, unseen.id, other.id].map(status)).toEqual([
    "executed",
    "pending",
    "pending",
  ]);
  expect(await rejectApprovals(SESSION, [one.id])).toEqual({});
  // One card reads exactly as its own Reject button would.
  expect((await rejectApprovals(SESSION, [unseen.id])).outcomePrompt).toContain(
    'REJECTED your proposed action: "Commit"',
  );
});

test("rejecting several cards leaves an approval in flight alone", async () => {
  const card = pendingCommitCard();
  prepareGate = gate();
  const approving = resolveApproval(card.id, "approved");
  expect(await rejectApprovals(SESSION, [card.id])).toEqual({});
  prepareGate.open();
  await approving;
  expect(executions).toEqual([card.id]);
});

test("a prepare that throws leaves the card pending for a real second attempt", async () => {
  const card = pendingCommitCard();
  let fail = true;
  registerApprovalExecutor("commit", {
    async prepare(current: ApprovalCard): Promise<ApprovalBody> {
      if (fail) throw new Error("not runnable right now");
      return current.body;
    },
    async execute(current) {
      executions.push(current.id);
      return { resultSummary: "done" };
    },
  });

  await expect(resolveApproval(card.id, "approved")).rejects.toThrow(
    /not runnable/,
  );
  expect(approvalsForSession(SESSION).at(-1)?.status).toBe("pending");
  expect(executions).toEqual([]);

  fail = false;
  await resolveApproval(card.id, "approved");
  expect(executions).toEqual([card.id]);
});

function commitCard(
  sessionId: string,
  message: string,
  supersedes?: (earlier: ApprovalCard) => boolean,
): ApprovalCard {
  return createApproval({
    sessionId,
    kind: "commit",
    title: "Commit",
    body: { kind: "commit", message, files: ["a.ts"] },
    ...(supersedes ? { supersedes } : {}),
  });
}

const sameMessage =
  (message: string) =>
  (earlier: ApprovalCard): boolean =>
    earlier.body.kind === "commit" && earlier.body.message === message;

test("a new card supersedes only the matching pending cards of its own session", async () => {
  const session = "approval-supersede";
  const stale = commitCard(session, "merge #1");
  const unrelated = commitCard(session, "merge #2");
  const settledCard = commitCard(session, "merge #1");
  await resolveApproval(settledCard.id, "rejected");
  const elsewhere = commitCard("approval-supersede-other", "merge #1");

  const fresh = commitCard(session, "merge #1", sameMessage("merge #1"));

  const byId = new Map(
    approvalsForSession(session).map((card) => [card.id, card]),
  );
  expect(byId.get(stale.id)).toMatchObject({
    status: "superseded",
    supersededBy: fresh.id,
  });
  expect(byId.get(unrelated.id)?.status).toBe("pending");
  expect(byId.get(settledCard.id)?.status).toBe("rejected");
  expect(byId.get(fresh.id)?.status).toBe("pending");
  expect(approvalsForSession("approval-supersede-other")).toEqual([
    expect.objectContaining({ id: elsewhere.id, status: "pending" }),
  ]);

  await expect(resolveApproval(stale.id, "approved")).rejects.toThrow(
    /already superseded/,
  );
  expect(executions).toEqual([]);

  await resolveApproval(unrelated.id, "rejected");
  await resolveApproval(fresh.id, "rejected");
  expect(hasPendingApproval(session)).toBe(false);
});

test("a card whose decision is in flight is not superseded", async () => {
  const session = "approval-supersede-inflight";
  const card = commitCard(session, "merge #3");
  prepareGate = gate();
  const approve = resolveApproval(card.id, "approved");

  const fresh = commitCard(session, "merge #3", sameMessage("merge #3"));
  prepareGate.open();
  await approve;

  const byId = new Map(
    approvalsForSession(session).map((current) => [current.id, current]),
  );
  expect(byId.get(card.id)?.status).toBe("executed");
  expect(byId.get(fresh.id)?.status).toBe("pending");
  expect(executions).toEqual([card.id]);
});

test("a legacy single-model agent definition card reads in the list shape", () => {
  const card = reconcileLegacyAgentDefinitionCard({
    renderKind: "approval",
    id: "legacy-agent",
    sessionId: SESSION,
    kind: "agentDefinition",
    status: "executed",
    decision: "approved",
    title: "Create agent reviewer",
    createdAt: 1,
    body: {
      kind: "agentDefinition",
      action: "edit",
      name: "reviewer",
      description: "Reviews diffs",
      persona: "developer",
      model: { before: "sonnet", after: "opus" },
      resolvedModel: "claude-sdk/opus",
      effort: { after: "high", effective: "xhigh" },
      source: "---\nname: reviewer\n---\n",
      reason: "Add reviewer",
    } as never,
  });
  expect(card.body).toEqual({
    kind: "agentDefinition",
    action: "edit",
    name: "reviewer",
    description: "Reviews diffs",
    persona: "developer",
    model: { before: ["sonnet"], after: ["opus"] },
    resolvedModels: [{ model: "claude-sdk/opus", effort: "xhigh" }],
    effort: { after: "high" },
    source: "---\nname: reviewer\n---\n",
    reason: "Add reviewer",
  });
  expect(reconcileLegacyAgentDefinitionCard(card)).toBe(card);
});
