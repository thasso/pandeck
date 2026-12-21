import type {
  CleanupEvidenceSample,
  CleanupReportSession,
  SessionOutcomeKind,
  WorktreeCleanupReport,
} from "@assistant/shared";
import { redactCredentials } from "../credentialRedaction.ts";
import { sessionStore } from "../db/sessionStore.ts";
import { taskStore } from "../db/taskStore.ts";
import { redactSecretsWith } from "../secretRedaction.ts";

export type InspectedReport = Extract<
  WorktreeCleanupReport,
  { status: "inspected" }
>;

const SAMPLE_LIMIT = 6;

/** No remote addresses, even if pasted into an otherwise useful title. */
export function assessmentText(text: string, forms: readonly string[]): string {
  return redactSecretsWith(redactCredentials(text), forms).replace(
    /\b[a-z][a-z0-9+.-]*:\/\/[^\s<>"']+|\b(?:[^\s@<>]+@[\w.-]+|(?:[\w-]+\.)+[\w-]+):[^\s<>]+/gi,
    "[address omitted]",
  );
}

function summary<T>(entry: CleanupEvidenceSample<T>) {
  return {
    count: entry.count,
    partial: !!entry.partial,
    omitted: entry.count > Math.min(SAMPLE_LIMIT, entry.sample.length),
  };
}

type SessionActivity = Pick<
  CleanupReportSession,
  "role" | "state" | "creator" | "updatedAt"
> & {
  ref: string;
  title?: string;
  titleLimited?: true;
  lastOutcome?: SessionOutcomeKind | "not-recorded";
  interrupted?: boolean;
};

/** Labels only. Scrub the entire stored value before applying the prompt cap. */
function titleFact(
  title: string | undefined,
  forms: readonly string[],
): { title?: string; titleLimited?: true } {
  if (!title) return { titleLimited: true };
  const clean = assessmentText(title, forms).trim();
  if (
    !clean ||
    /[<>`\n\r]|\][([]|\*\*|__|\p{C}|^\s*(?:[#>*]|[-+] )/u.test(clean)
  )
    return { titleLimited: true };
  return {
    title: clean.slice(0, 180),
    ...(clean !== title || clean.length > 180 ? { titleLimited: true } : {}),
  };
}

/** No transcripts, run errors, descriptions, or status cards with unknown origins. */
export function assessmentActivity(
  report: InspectedReport,
  forms: readonly string[],
) {
  const { sessions, tasks } = report.details;
  const taskSourceIds = new Set<string>();
  let taskSourcesIncomplete = false;
  const activity = {
    sessions: {
      ...summary(sessions),
      sample: sessions.sample
        .slice(0, SAMPLE_LIMIT)
        .map<SessionActivity>(({ id, title, role, state, creator }, index) => {
          const ref = `session-${index + 1}`;
          const meta = sessionStore.get(id);
          if (!meta || meta.scope !== "user")
            return { ref, role, creator, state: "unknown", titleLimited: true };
          return {
            ref,
            ...titleFact(
              meta.title.slice(0, 160) === title ? meta.title : undefined,
              forms,
            ),
            role,
            state,
            creator,
            updatedAt: meta.updatedAt,
            lastOutcome: meta.outcomeAttention?.kind ?? "not-recorded",
            interrupted: meta.interruptedRunAt !== undefined,
          };
        }),
    },
    tasks: {
      ...summary(tasks),
      sample: tasks.sample.slice(0, SAMPLE_LIMIT).map((id, index) => {
        const task = /^\d{1,15}$/.test(id)
          ? taskStore.get(Number(id))
          : undefined;
        for (const source of task ? taskStore.sessionsFor(task.id) : [])
          taskSourceIds.add(source);
        if (task?.sourceSessionId) taskSourceIds.add(task.sourceSessionId);
        const knownOrigin =
          task?.createdBy === "user" || !!task?.sourceSessionId;
        if (task && !knownOrigin) taskSourcesIncomplete = true;
        return {
          ref: `task-${index + 1}`,
          // The Task API can already have cut a credential at its storage cap.
          ...titleFact(
            knownOrigin && task?.title.length !== 200 ? task?.title : undefined,
            forms,
          ),
          status: task?.status ?? ("unknown" as const),
          updatedAt: task?.updatedAt,
          ...(task?.archivedAt ? { archived: true } : {}),
        };
      }),
    },
  };
  return {
    activity,
    taskSourceIds: [...taskSourceIds].sort(),
    taskSourcesIncomplete,
  };
}

export const ASSESSMENT_NEXT_STEP = {
  "protect-files":
    "Save checkout-only files and notes before removing the folder. Keep the local branch if you need its branch notes or unverified history.",
  "check-upstream":
    "Recheck which independent ref, if any, contains this exact branch tip. Keep the local branch if its history is not verified elsewhere.",
  "check-activity":
    "Check the live sessions, workflows and open pull requests before changing the checkout.",
  "review-tasks":
    "Open the linked Tasks and confirm what is still owed. A completed session turn does not prove a Task is done.",
  "review-sessions":
    "Check the related sessions for unfinished work or a decision the user still needs to make.",
  "check-evidence":
    "Recheck the missing or partial evidence before relying on this report.",
  "confirm-goal":
    "Compare the recorded delivery with what you meant to finish. A Git copy does not establish that the work is finished.",
  "check-removal":
    "If the work is finished, use the normal confirmation to check removal again. Delete the branch only if you intend to give up that local ref.",
} as const;

type Focus = keyof typeof ASSESSMENT_NEXT_STEP;

export function assessmentContext(
  report: InspectedReport,
  activity: ReturnType<typeof assessmentActivity>["activity"],
  secretForms: readonly string[],
) {
  const { details, checkout, preservation, content, localBase, remotes } =
    report;
  const clean = (text: string | undefined) =>
    text === undefined
      ? undefined
      : assessmentText(text, secretForms).slice(0, 180);
  const counts = <T>(entry: CleanupEvidenceSample<T>) => ({
    count: entry.count,
    partial: !!entry.partial,
  });
  const flags: Focus[] = [];
  const reasons: string[] = [];
  const missingEvidence: string[] = [];
  function gap(text: string) {
    missingEvidence.push(text);
  }
  const files = content && Object.values(content);
  const notes = details.notes && Object.values(details.notes);
  const folderLoss =
    files?.some(({ count }) => count > 0) ||
    (details.notes !== undefined &&
      (details.notes.threads.count > 0 || details.notes.reviewSets.count > 0));
  const branchNotesLoss = (details.notes?.mainThreads.count ?? 0) > 0;
  if (folderLoss || branchNotesLoss) flags.push("protect-files");
  if (folderLoss)
    reasons.push(
      "Removing the folder risks checkout-only files or notes. Keeping the branch does not save them.",
    );
  if (branchNotesLoss)
    reasons.push(
      "Deleting the branch also risks notes attached to it in the main checkout.",
    );
  if (
    details.blockers.length > 0 ||
    details.pullRequests.sample.some(
      (pr) => (pr.current?.state ?? pr.state) === "open",
    )
  ) {
    flags.push("check-activity");
    reasons.push(
      "The report lists ongoing use or a blocker. Keep the checkout while that is unresolved.",
    );
  }
  const taskOpen = activity.tasks.sample.some(
    ({ status }) => status !== "unknown" && status !== "done",
  );
  if (taskOpen) {
    flags.push("review-tasks");
    reasons.push("At least one linked Task is not marked done.");
  }
  if (
    activity.sessions.sample.some(
      (session) => session.interrupted || session.lastOutcome === "failed",
    )
  ) {
    flags.push("review-sessions");
    reasons.push(
      "A related session last recorded a failure or interruption. Check whether it was resolved elsewhere.",
    );
  }
  const mustKeep =
    flags.includes("protect-files") || flags.includes("check-activity");
  const independentHistory =
    preservation === "remote-history" &&
    remotes?.sample.some(
      (remote) =>
        remote.state === "checked" &&
        !remote.local &&
        remote.refs.some(({ relation }) => relation === "contains"),
    );
  if (!independentHistory) {
    flags.push("check-upstream");
    gap(
      "The exact branch history was not verified on a network remote. Delivery into a base or a local copy is different.",
    );
  }
  if (
    checkout !== "on-branch" ||
    !files ||
    files.some(({ partial }) => partial) ||
    !notes ||
    notes.some(({ partial }) => partial)
  ) {
    gap("The checkout, file or review-note read was incomplete.");
  }
  if (
    !localBase ||
    localBase.relation === "unreadable" ||
    !report.commits ||
    !remotes ||
    remotes.partial ||
    remotes.count > remotes.sample.length ||
    remotes.sample.some(
      ({ state, unreadableHeads, otherHeads }) =>
        state !== "checked" || unreadableHeads || otherHeads,
    )
  ) {
    gap("Some Git refs or remote evidence could not be compared.");
  }
  if (
    !details.inventoryObservedAt ||
    details.pullRequests.partial ||
    summary(details.pullRequests).omitted ||
    details.pullRequests.sample.some(
      (pr) =>
        !pr.current &&
        !details.pullRequests.sample.some(
          (other) =>
            other.current &&
            other.number === pr.number &&
            other.provider === pr.provider &&
            other.repositoryKey === pr.repositoryKey,
        ),
    )
  ) {
    gap(
      "Pull request records are incomplete or not all current at the provider.",
    );
  }
  if (
    activity.tasks.partial ||
    activity.tasks.omitted ||
    activity.tasks.sample.some(({ status }) => status === "unknown")
  ) {
    gap("Some linked Task statuses were missing or not included.");
  }
  if (
    activity.sessions.partial ||
    activity.sessions.omitted ||
    activity.sessions.sample.some(({ state }) => state === "unknown") ||
    details.workflows.partial ||
    summary(details.workflows).omitted
  ) {
    gap("Some session or workflow records were missing or not included.");
  }
  if (activity.tasks.sample.some(({ titleLimited }) => titleLimited)) {
    gap("Some linked Task titles were unavailable, shortened or redacted.");
  }
  if (
    activity.sessions.sample.some(
      ({ lastOutcome }) => lastOutcome === "not-recorded",
    )
  ) {
    gap("Some related sessions have no recorded outcome.");
  }
  if (missingEvidence.length) flags.push("check-evidence");
  if (activity.sessions.count > 0 && !flags.includes("review-sessions"))
    flags.push("review-sessions");
  if (activity.tasks.count > 0 && !flags.includes("review-tasks"))
    flags.push("review-tasks");
  flags.push("confirm-goal");
  const mayRemove = reasons.length === 0 && missingEvidence.length === 0;
  if (mayRemove) flags.push("check-removal");
  return {
    reasons,
    missingEvidence,
    mustKeep,
    mayRemove,
    flags,
    // Select fields one by one. Do not JSON.stringify a report, Task or session row.
    data: {
      checkedAt: report.checkedAt,
      purpose: details.purpose,
      purposeRecorded: details.purposeRecorded,
      checkout,
      preservation,
      independentHistory: !!independentHistory,
      localBaseRelation: localBase?.relation ?? "unknown",
      commitsOutsideLocalBase: report.commits?.count ?? "unknown",
      files: content
        ? Object.fromEntries(
            Object.entries(content).map(([key, value]) => [key, counts(value)]),
          )
        : "unknown",
      reviewNotes: details.notes
        ? Object.fromEntries(
            Object.entries(details.notes).map(([key, value]) => [
              key,
              counts(value),
            ]),
          )
        : "unknown",
      blockers: details.blockers.slice(0, SAMPLE_LIMIT).map(clean),
      sessions: activity.sessions,
      tasks: activity.tasks,
      workflows: {
        ...summary(details.workflows),
        states: details.workflows.sample
          .slice(0, SAMPLE_LIMIT)
          .map(({ state }) => state),
      },
      pullRequests: {
        ...summary(details.pullRequests),
        savedInventoryObservedAt: details.inventoryObservedAt ?? "unknown",
        sample: details.pullRequests.sample
          .slice(0, SAMPLE_LIMIT)
          .map((pr) => ({
            provider: pr.provider,
            number: pr.number,
            lastObserved: pr.state,
            observedAt: pr.observedAt,
            current: pr.current?.state ?? "unknown",
            currentCheckedAt: pr.current?.at,
            delivered: pr.delivered ?? "not-proven",
          })),
      },
      missingEvidence,
    },
  };
}
