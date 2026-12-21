import { createHash } from "node:crypto";
import {
  KNOWLEDGE_WORKTREE_ID,
  type WorktreeCleanupReport,
} from "@assistant/shared";
import { assertWorktreeNotBeingRemoved } from "../db/worktreeAdmission.ts";
import { sourceRequiresEnterprise } from "../sessionEnterprise.ts";
import { getWorktree, type WorktreeRow } from "../db/worktreeStore.ts";
import { hostingProviderForRepo } from "../gitHosting.ts";
import { CleanupReadScope } from "./cleanupReadScope.ts";
import {
  cleanupReportGit,
  REPORT_GIT_ENV,
  type ReportCheckout,
} from "./cleanupReportGit.ts";
import {
  cleanupReportRelations,
  inspectCleanupPullRequests,
} from "./cleanupReportRelations.ts";
import { checkoutSideOf } from "./knowledgeCheckout.ts";
import { inspectCleanupContent } from "./worktreeIgnoredFiles.ts";
import { isMainWorktreeId } from "./worktreeResolve.ts";

const MAX_REPORTS = 2;
let activeReports = 0;

export class CleanupReportBusyError extends Error {}

const sameRow = (a: WorktreeRow, b: WorktreeRow) =>
  a.path === b.path &&
  a.branch === b.branch &&
  a.projectId === b.projectId &&
  a.mainRepoRoot === b.mainRepoRoot &&
  a.baseBranch === b.baseBranch &&
  a.createdAt === b.createdAt;

type Inspected = Extract<WorktreeCleanupReport, { status: "inspected" }>;
type AssessmentCapture = (
  report: Inspected,
  requiresEnterprise: boolean,
  verify: (signal: AbortSignal) => Promise<boolean>,
) => string | undefined;

function relationWitness(inputs: ReturnType<typeof cleanupReportRelations>) {
  const { inventoryObservedAt: _observedAt, ...details } = inputs.details;
  return createHash("sha256")
    .update(
      JSON.stringify([
        details,
        inputs.sourceSessionIds,
        inputs.sourcesIncomplete,
        inputs.count,
        inputs.partial,
        inputs.candidates.map(({ result }) =>
          result.source === "inventory"
            ? { ...result, observedAt: undefined }
            : result,
        ),
      ]),
    )
    .digest("hex");
}

function assessmentRequiresEnterprise(
  inputs: ReturnType<typeof cleanupReportRelations>,
) {
  return sourceRequiresEnterprise(
    inputs.sourceSessionIds,
    inputs.sourcesIncomplete,
  );
}

/** Confirm local facts only. Advertisements and PR detail remain timed observations. */
function evidenceVerifier(
  row: WorktreeRow,
  before: ReportCheckout,
  content: Inspected["content"],
  baseTip: string | undefined,
  witness: string,
  requiresEnterprise: boolean,
) {
  return async (signal: AbortSignal) => {
    const scope = new CleanupReadScope();
    const git = cleanupReportGit(row, scope);
    const cap = AbortSignal.any([signal, AbortSignal.timeout(3000)]);
    function stillActive() {
      assertWorktreeNotBeingRemoved(row.id);
      const current = getWorktree(row.id);
      return current?.status === "active" && sameRow(row, current)
        ? current
        : undefined;
    }
    function relationsMatch(current: WorktreeRow) {
      const inputs = cleanupReportRelations(current);
      return (
        relationWitness(inputs) === witness &&
        assessmentRequiresEnterprise(inputs) === requiresEnterprise
      );
    }
    try {
      const current = stillActive();
      if (!current || !relationsMatch(current)) return false;
      const [currentContent, base] = await Promise.all([
        content
          ? inspectCleanupContent(
              checkoutSideOf(row),
              row.path,
              cap,
              REPORT_GIT_ENV,
              scope,
            )
          : undefined,
        baseTip && before.branchTip
          ? git.baseRef(before.branchTip, cap)
          : undefined,
      ]);
      if (
        base?.tip !== baseTip ||
        JSON.stringify(currentContent) !== JSON.stringify(content)
      )
        return false;
      const checkout = await git.checkout(cap);
      const last = stillActive();
      return (
        !!last &&
        !cap.aborted &&
        !scope.incomplete &&
        JSON.stringify(checkout) === JSON.stringify(before) &&
        relationsMatch(last)
      );
    } catch {
      return false;
    }
  };
}

/**
 * A fresh report for one spawned checkout. It never uses the queue's git
 * facts, holds no removal lease, and does not populate status/fetch caches.
 */
export async function inspectWorktreeCleanup(
  worktreeId: string,
  clientSignal?: AbortSignal,
  providerFor = hostingProviderForRepo,
  capture?: AssessmentCapture,
): Promise<WorktreeCleanupReport> {
  clientSignal?.throwIfAborted();
  const checkedAt = Date.now();
  const envelope = { worktreeId, checkedAt };
  const row =
    isMainWorktreeId(worktreeId) || worktreeId === KNOWLEDGE_WORKTREE_ID
      ? undefined
      : getWorktree(worktreeId);
  if (!row || row.status !== "active")
    return { ...envelope, status: "unavailable" };
  if (activeReports >= MAX_REPORTS) throw new CleanupReportBusyError();
  activeReports += 1;
  const cap = (ms: number) =>
    clientSignal
      ? AbortSignal.any([clientSignal, AbortSignal.timeout(ms)])
      : AbortSignal.timeout(ms);
  try {
    const inputs = cleanupReportRelations(row);
    const witness = capture ? relationWitness(inputs) : undefined;
    let requiresEnterprise: boolean | undefined;
    if (capture) {
      try {
        requiresEnterprise = assessmentRequiresEnterprise(inputs);
      } catch {
        // Factual inspection does not depend on helper routing.
      }
    }
    const scope = new CleanupReadScope();
    const git = cleanupReportGit(row, scope);
    const before = await git.checkout(cap(3000)).catch(() => undefined);
    clientSignal?.throwIfAborted();
    // When the folder is missing, inspect the surviving managed branch from
    // its common repository. Off-branch HEAD is displayed but not certified.
    const tip =
      before?.state === "on-branch" || before?.state === "missing"
        ? before.branchTip
        : undefined;
    const reads = cap(6500);
    const [pullRequests, localBase, remotes, content, fullHistory] =
      await Promise.all([
        inspectCleanupPullRequests(
          row,
          inputs,
          git,
          tip,
          reads,
          scope,
          providerFor,
        ),
        tip ? git.baseRef(tip, reads).catch(() => undefined) : undefined,
        tip && before
          ? git.remotes(tip, before.common, reads).catch(() => undefined)
          : undefined,
        before?.checkoutIdentity
          ? inspectCleanupContent(
              checkoutSideOf(row),
              row.path,
              reads,
              REPORT_GIT_ENV,
              scope,
            ).catch(() => undefined)
          : undefined,
        tip ? git.isFullHistory(reads).catch(() => false) : false,
      ]);
    clientSignal?.throwIfAborted();
    const candidates = remotes?.sample.flatMap((remote) => remote.refs) ?? [];
    const comparedHeads = [
      ...new Set(
        candidates.flatMap(({ tip, relation }) =>
          tip && relation !== "unreadable" ? [tip] : [],
        ),
      ),
    ];
    const baseTip = localBase?.tip;
    let commits: Inspected["commits"];
    let outsideCheckedRefs: number | undefined;
    if (tip && baseTip && fullHistory && localBase.relation !== "unreadable") {
      [commits, outsideCheckedRefs] = await Promise.all([
        git.commits(tip, baseTip, reads).catch(() => undefined),
        comparedHeads.length > 0
          ? git.count(tip, [baseTip, ...comparedHeads], reads)
          : undefined,
      ]);
    }

    clientSignal?.throwIfAborted();
    const verify = cap(3000);
    const [after, recheckedBase] = await Promise.all([
      before && before.state !== "unknown"
        ? git.checkout(verify).catch(() => undefined)
        : undefined,
      tip && baseTip
        ? git.baseRef(tip, verify).catch(() => undefined)
        : undefined,
    ]);
    clientSignal?.throwIfAborted();
    const current = getWorktree(worktreeId);
    if (!current || current.status !== "active")
      return { ...envelope, status: "unavailable" };
    if (!sameRow(row, current)) return { ...envelope, status: "changed" };
    if (before && before.state !== "unknown") {
      if (!after || after.state === "unknown") {
        // If the identity recheck failed, do not pass off earlier filesystem
        // evidence as this checkout's. Storage and provider observations are
        // still usable, but not any delivery inference made from the old tip.
        for (const pr of pullRequests.sample) delete pr.delivered;
        return {
          ...envelope,
          status: "inspected",
          details: { ...inputs.details, pullRequests },
          checkout: "unknown",
          preservation: "unknown",
        };
      }
      if (JSON.stringify(before) !== JSON.stringify(after))
        return { ...envelope, status: "changed" };
    }
    const baseStable = baseTip === undefined || recheckedBase?.tip === baseTip;
    const sampledBase = baseStable
      ? localBase
      : localBase && { ref: localBase.ref, relation: "unreadable" as const };
    if (!baseStable) commits = outsideCheckedRefs = undefined;

    const remoteIncomplete =
      !remotes ||
      remotes.sample.length < remotes.count ||
      remotes.sample.some(
        ({ state, unreadableHeads }) =>
          state === "unreachable" ||
          state === "limited" ||
          state === "shared-objects" ||
          !!unreadableHeads,
      );
    const preservation: Inspected["preservation"] = !tip
      ? "unknown"
      : candidates.some(({ relation }) => relation === "contains")
        ? "remote-history"
        : pullRequests.sample.some(({ delivered }) => delivered === "exact")
          ? "delivered"
          : sampledBase?.relation === "contains"
            ? "local-base"
            : pullRequests.sample.some(
                  ({ delivered }) => delivered === "earlier",
                ) ||
                (commits !== undefined &&
                  outsideCheckedRefs !== undefined &&
                  outsideCheckedRefs < commits.count)
              ? "partial"
              : remoteIncomplete || !commits
                ? "unknown"
                : "unverified-copy";

    const report: Inspected = {
      ...envelope,
      status: "inspected",
      details: { ...inputs.details, pullRequests },
      checkout: before?.state ?? "unknown",
      preservation,
      ...(before?.head ? { head: before.head } : {}),
      ...(before?.headRef ? { headRef: before.headRef } : {}),
      ...(before?.branchTip ? { branchTip: before.branchTip } : {}),
      ...(content ? { content } : {}),
      ...(sampledBase ? { localBase: sampledBase } : {}),
      ...(remotes ? { remotes } : {}),
      ...(commits ? { commits } : {}),
      ...(outsideCheckedRefs !== undefined ? { outsideCheckedRefs } : {}),
    };
    if (
      capture &&
      witness &&
      requiresEnterprise !== undefined &&
      before &&
      before.state !== "unknown" &&
      !scope.incomplete &&
      !clientSignal?.aborted
    ) {
      // All originators count, even if a session fell outside the report sample.
      // A failure in the optional helper must not fail the factual report.
      try {
        const latest = cleanupReportRelations(current);
        if (
          relationWitness(latest) !== witness ||
          assessmentRequiresEnterprise(latest) !== requiresEnterprise
        )
          return report;
        const evidenceId = capture(
          report,
          requiresEnterprise,
          evidenceVerifier(
            row,
            before,
            content,
            sampledBase?.tip,
            witness,
            requiresEnterprise,
          ),
        );
        if (evidenceId) return { ...report, evidenceId };
      } catch {
        // No routable evidence for this assessment. The report still stands.
      }
    }
    return report;
  } finally {
    activeReports -= 1;
  }
}
