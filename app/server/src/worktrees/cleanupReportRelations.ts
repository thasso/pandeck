import type {
  CleanupEvidenceSample,
  CleanupReportDetails,
  CleanupReportPullRequest,
  CleanupReportSession,
} from "@assistant/shared";
import { pullRequestCardStore } from "../db/pullRequestCardStore.ts";
import { sessionStore } from "../db/sessionStore.ts";
import { cleanupWorkflows } from "../db/workflowStore.ts";
import {
  assertWorktreeNotBeingRemoved,
  WorktreeBeingRemovedError,
} from "../db/worktreeAdmission.ts";
import {
  cleanupReceiptOwners,
  cleanupReviewNotes,
  type WorktreeRow,
} from "../db/worktreeStore.ts";
import { hostingProviderForRepo } from "../gitHosting.ts";
import { readPullRequestInventorySnapshot } from "../pullRequestInventorySnapshot.ts";
import {
  pullRequestIdentityThrough,
  repositoryKeyFromUrl,
} from "../pullRequestIdentity.ts";
import type { CleanupReadScope } from "./cleanupReadScope.ts";
import { isCommitId, type cleanupReportGit } from "./cleanupReportGit.ts";
import { checkoutSideOf } from "./knowledgeCheckout.ts";
import { mergeActive, purposeFact } from "./worktreeCleanup.ts";
import { mainWorktreeId } from "./worktreeResolve.ts";
import { worktreeRecordOf } from "./worktrees.ts";

const sampleOf = <T>(
  items: readonly T[],
  max = 10,
): CleanupEvidenceSample<T> => ({
  count: items.length,
  sample: items.slice(0, max),
});

/** Link to the PR, never its raw remote address, credentials or query. */
function webLink(
  value: string | null | undefined,
  number: number | null | undefined,
): string | undefined {
  if (!value || !number || value.length > 2048) return undefined;
  try {
    const url = new URL(value);
    if (
      !/^https?:$/.test(url.protocol) ||
      url.username ||
      url.password ||
      !new RegExp(`/pulls?/${number}/?$`).test(url.pathname)
    )
      return undefined;
    return `${url.origin}${url.pathname}`;
  } catch {
    return undefined;
  }
}

interface PRSource {
  result: CleanupReportPullRequest;
  remote?: string;
  receipt: boolean;
}
type CardRow = ReturnType<
  typeof pullRequestCardStore.forCleanupReport
>["rows"][number];

function fromCard(
  card: CardRow,
  expectedBranch: string,
  viaBaseCheckout: boolean,
): PRSource {
  const url = webLink(card.url, card.number);
  const repositoryKey = url ? repositoryKeyFromUrl(url) : undefined;
  return {
    result: {
      source: "card",
      state: card.status,
      observedAt: card.updatedAt,
      ...(card.provider ? { provider: card.provider } : {}),
      ...(card.number ? { number: card.number } : {}),
      ...(repositoryKey ? { repositoryKey } : {}),
      ...(url ? { url } : {}),
      ...(isCommitId(card.observedHead ?? undefined)
        ? { observedHead: card.observedHead! }
        : {}),
      ...(card.baseBranch ? { baseBranch: card.baseBranch } : {}),
      ...(viaBaseCheckout ? { viaBaseCheckout } : {}),
    },
    ...(card.remote ? { remote: card.remote } : {}),
    receipt:
      card.status === "merged" &&
      card.headBranch === expectedBranch &&
      Boolean(card.baseBranch),
  };
}

function prKey(
  pr: Pick<CleanupReportPullRequest, "provider" | "repositoryKey" | "number">,
) {
  return pr.provider && pr.repositoryKey && pr.number
    ? `${pr.provider}#${pr.repositoryKey}#${pr.number}`
    : undefined;
}

/** Storage-only, independent of the queue lifecycle and of provider success. */
export function cleanupReportRelations(row: WorktreeRow) {
  const record = worktreeRecordOf(row);
  const holderIds = new Set([record.createdBySessionId, ...record.sessionIds]);
  const sessionIds = record.treeSessionIds ?? [];
  let lastActivityAt = row.updatedAt;
  let liveHolders = 0;
  let liveCoordinators = 0;
  const sessions: CleanupReportSession[] = sessionIds.map((id) => {
    const meta = sessionStore.get(id);
    const state = !meta
      ? "unknown"
      : meta.archivedAt
        ? "archived"
        : sessionStore.isSettled(id)
          ? "settled"
          : "live";
    const role = holderIds.has(id) ? "holder" : "coordinator";
    if (meta) lastActivityAt = Math.max(lastActivityAt, meta.updatedAt);
    if (state === "live") {
      if (role === "holder") liveHolders += 1;
      else liveCoordinators += 1;
    }
    return {
      id,
      creator: record.createdBySessionId === id,
      role,
      state,
      ...(meta
        ? { title: meta.title.slice(0, 160), updatedAt: meta.updatedAt }
        : {}),
    };
  });
  sessions.sort(
    (a, b) =>
      Number(b.creator) - Number(a.creator) ||
      Number(b.state === "live") - Number(a.state === "live"),
  );

  const cards = pullRequestCardStore.forCleanupReport(row.id, 12, false);
  const owners = cleanupReceiptOwners(row);
  const sourceSessionIds = new Set([...sessionIds, ...cards.sourceSessionIds]);
  let sourcesIncomplete = cards.sourcesIncomplete || owners.length > 6;
  let cardCount = cards.count;
  const candidates = cards.rows.map((card) =>
    fromCard(card, row.branch, false),
  );
  for (const owner of owners.slice(0, 6)) {
    const cards = pullRequestCardStore.forCleanupReport(owner, 2, true);
    cardCount += cards.count;
    for (const id of cards.sourceSessionIds) sourceSessionIds.add(id);
    sourcesIncomplete ||= cards.sourcesIncomplete;
    candidates.push(
      ...cards.rows.map((card) => fromCard(card, row.baseBranch, true)),
    );
  }
  const known = new Set(
    candidates.map(({ result }) => prKey(result)).filter(Boolean),
  );
  const purposePr = record.purpose?.pullRequest;
  const purposeKey = purposePr && prKey(purposePr);
  if (purposeKey) known.add(purposeKey);
  const snapshot = readPullRequestInventorySnapshot()?.projects[row.projectId];
  const cached =
    snapshot?.items.filter(
      (item) => item.worktreeId === row.id || known.has(prKey(item)),
    ) ?? [];
  // Inventory joins a PR to all origin cards, including cards on other
  // worktrees. Related rows can affect counts/open-state even outside the sample.
  for (const item of cached) {
    // The disk cache validates the outer snapshot, not each item's provenance.
    const sources: unknown = item.sessionIds;
    if (!Array.isArray(sources)) {
      sourcesIncomplete = true;
      continue;
    }
    for (const id of sources) {
      if (typeof id === "string" && id.trim()) sourceSessionIds.add(id);
      else sourcesIncomplete = true;
    }
  }
  for (const item of cached.slice(0, 10)) {
    const url = webLink(item.url, item.number);
    candidates.push({
      receipt: false,
      result: {
        source: "inventory",
        state: item.state,
        provider: item.provider,
        number: item.number,
        repositoryKey: item.repositoryKey,
        ...(url ? { url } : {}),
        ...(snapshot ? { observedAt: snapshot.fetchedAt } : {}),
        ...(isCommitId(item.headSha) ? { observedHead: item.headSha } : {}),
        baseBranch: item.baseBranch,
      },
    });
  }
  const purposeOnly =
    purposePr && !candidates.some(({ result }) => prKey(result) === purposeKey);
  if (purposeOnly) {
    candidates.push({
      receipt: false,
      result: {
        source: "purpose",
        state: "unknown",
        provider: purposePr.provider,
        number: purposePr.number,
        repositoryKey: purposePr.repositoryKey,
      },
    });
  }
  const blockers: string[] = [];
  if (liveHolders)
    blockers.push(
      `${liveHolders} live ${liveHolders === 1 ? "session holds" : "sessions hold"} this checkout.`,
    );
  if (liveCoordinators)
    blockers.push(
      `${liveCoordinators} live ${liveCoordinators === 1 ? "coordinator may" : "coordinators may"} still act on it.`,
    );
  const { open, ...workflows } = cleanupWorkflows(row.id);
  if (open)
    blockers.push(
      `${open} active or paused workflow ${open === 1 ? "run uses" : "runs use"} this worktree.`,
    );
  if (row.mergeStateJson !== null && mergeActive(row))
    blockers.push(
      `The local merge has not finished${record.mergePhase ? ` (${record.mergePhase})` : ""}.`,
    );
  if (
    cards.rows.some(
      ({ status }) => status === "creating" || status === "choosing-task",
    )
  )
    blockers.push("A pull request card is still being prepared.");
  try {
    assertWorktreeNotBeingRemoved(row.id);
  } catch (error) {
    if (!(error instanceof WorktreeBeingRemovedError)) throw error;
    blockers.push("Removal is already in progress.");
  }
  let notes: CleanupReportDetails["notes"];
  try {
    notes = cleanupReviewNotes(row.id, mainWorktreeId(row.projectId));
  } catch {
    // Notes are independent of Git and sessions. A failed read is not zero.
  }
  const tasks = new Set([
    ...record.taskIds,
    ...cards.rows.flatMap(({ taskId }) => (taskId ? [String(taskId)] : [])),
    ...workflows.sample.map(({ taskId }) => String(taskId)),
  ]);
  const details: Omit<CleanupReportDetails, "pullRequests"> = {
    projectId: row.projectId,
    path: row.path,
    branch: row.branch,
    baseBranch: row.baseBranch,
    ...purposeFact(record, sessionIds.length > 0),
    ...(record.purpose ? { purposeSource: record.purpose.source } : {}),
    ...(record.createdBySessionId
      ? { creatorId: record.createdBySessionId }
      : {}),
    createdAt: row.createdAt,
    lastActivityAt,
    ...(record.mergePhase ? { mergePhase: record.mergePhase } : {}),
    blockers,
    sessions: sampleOf(sessions),
    workflows,
    tasks: {
      ...sampleOf([...tasks]),
      ...(cards.count > cards.rows.length ||
      workflows.count > workflows.sample.length
        ? { partial: true }
        : {}),
    },
    ...(notes ? { notes } : {}),
    ...(snapshot ? { inventoryObservedAt: snapshot.fetchedAt } : {}),
  };
  return {
    details,
    sourceSessionIds: [...sourceSessionIds].sort(),
    sourcesIncomplete,
    candidates,
    count: cardCount + cached.length + Number(Boolean(purposeOnly)),
    partial: owners.length > 6,
    cachedOpen: cached.some(({ state }) => state === "open"),
  };
}

/**
 * A merged receipt is a delivery claim, not history. Only accept the card's
 * provider-observed head after re-reading the SAME PR on the SAME repository.
 * No trust in a stored 'merged' flag alone or the creation/accepted SHA.
 */
export async function inspectCleanupPullRequests(
  row: WorktreeRow,
  relations: ReturnType<typeof cleanupReportRelations>,
  git: ReturnType<typeof cleanupReportGit>,
  tip: string | undefined,
  signal: AbortSignal,
  scope: CleanupReadScope,
  providerFor = hostingProviderForRepo,
): Promise<CleanupReportDetails["pullRequests"]> {
  const { candidates, count, partial, details, cachedOpen } = relations;
  // Favor receipt candidates before the last-known activity, then at most one
  // network read per identity. Everything else retains its provenance label.
  const priority = ({ result, receipt }: PRSource) =>
    receipt && result.observedHead
      ? result.observedHead === tip
        ? 3
        : 2
      : result.state === "open"
        ? 1
        : 0;
  const sorted = [...candidates].sort((a, b) => priority(b) - priority(a));
  const seen = new Set<string>();
  const targets = sorted
    .filter(({ result }) => {
      const key = prKey(result);
      if (!key || !result.url || seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, 4);
  await Promise.all(
    targets.map(async ({ result, remote, receipt }) => {
      const cap = AbortSignal.any([signal, AbortSignal.timeout(4500)]);
      try {
        const provider = await scope.wait(cap, () =>
          providerFor(checkoutSideOf(row), row.mainRepoRoot, remote, cap),
        );
        if (
          !provider ||
          new URL(provider.repoWebUrl).origin !== new URL(result.url!).origin ||
          !pullRequestIdentityThrough(provider, {
            provider: result.provider!,
            repositoryKey: result.repositoryKey!,
            number: result.number!,
          })
        ) {
          result.currentUnavailable = true;
          return;
        }
        const current = await scope.wait(cap, () =>
          provider.pullRequestDetail(result.number!),
        );
        if (
          !current ||
          current.number !== result.number ||
          !isCommitId(current.headSha)
        ) {
          result.currentUnavailable = true;
          return;
        }
        result.current = {
          state: current.merged
            ? "merged"
            : current.state === "closed"
              ? "closed"
              : "open",
          head: current.headSha,
          at: Date.now(),
          ...(current.baseBranch ? { baseBranch: current.baseBranch } : {}),
        };
        if (
          tip &&
          receipt &&
          current.merged &&
          current.headSha === result.observedHead &&
          current.baseBranch === result.baseBranch
        ) {
          if (tip === current.headSha) result.delivered = "exact";
          else if (await git.ancestor(current.headSha, tip, cap))
            result.delivered = "earlier";
        }
      } catch {
        result.currentUnavailable = true;
      }
    }),
  );
  const currents = new Map(
    targets.map(({ result }) => [prKey(result), result.current]),
  );
  const open = candidates.some(
    ({ result }) =>
      result.source !== "inventory" &&
      !result.viaBaseCheckout &&
      (currents.get(prKey(result))?.state ?? result.state) === "open",
  );
  if (
    open ||
    (cachedOpen &&
      candidates.some(
        ({ result }) =>
          result.source === "inventory" &&
          (currents.get(prKey(result))?.state ?? result.state) === "open",
      ))
  )
    details.blockers.push(
      "A related pull request is open or was last seen open.",
    );
  // Keep the observations distinct, and prioritize rows with direct reads and
  // delivery receipts over duplicates from a cached inventory.
  const rows = candidates
    .map(({ result }) => result)
    .sort(
      (a, b) =>
        Number(!!b.delivered) - Number(!!a.delivered) ||
        Number(!!b.current) - Number(!!a.current),
    );
  return { count, sample: rows.slice(0, 12), ...(partial ? { partial } : {}) };
}
