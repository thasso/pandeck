import type {
  CoderActivityStatus,
  CoderReportFailure,
} from "@assistant/shared";

const FAILURE: Record<CoderReportFailure, string> = {
  unavailable: "The Coder agent could not be reached.",
  timeout: "The Coder agent did not respond in time.",
  rejected: "Coder rejected the report.",
  "invalid response": "The Coder agent returned an invalid response.",
};

const date = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});

export function coderActivityCopy({
  busy,
  stale,
  reasons,
  report,
}: CoderActivityStatus) {
  const counts = [
    [reasons.turns, "turn", "turns"],
    [reasons.backgroundJobs, "background job", "background jobs"],
    [reasons.monitors, "monitor", "monitors"],
    [reasons.watches, "Watch", "Watches"],
  ] as const;
  const activity = stale
    ? "Current Pandeck activity is unavailable."
    : busy
      ? counts
          .filter(([count]) => count > 0)
          .map(
            ([count, singular, plural]) =>
              `${count} ${count === 1 ? singular : plural}`,
          )
          .join(", ")
      : "No active Pandeck work. Coder's usual workspace policy applies.";
  const badge = stale ? "Unknown" : busy ? "Busy" : "Idle";
  if (report.state === "failed") {
    return {
      badge,
      activity,
      outcome:
        report.lastReportedAt === undefined
          ? "No successful report yet."
          : `Last successful report: ${date.format(report.lastReportedAt)}.`,
      failure: `Report failed at ${date.format(report.at)}. ${FAILURE[report.error]}`,
    };
  }
  return {
    badge,
    activity,
    outcome:
      report.state === "reported"
        ? `Reported ${report.as} to Coder at ${date.format(report.at)}.`
        : "Not reported to Coder yet.",
    failure: null,
  };
}
