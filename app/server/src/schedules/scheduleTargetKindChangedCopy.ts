/**
 * USER-APPROVED COPY (Task 1501): the refusal when a Schedule's target kind
 * changed under an edit that was made for the other kind. A leaf so the
 * `scheduleChange` executor can share the user command's exact text without
 * importing it (the user command already imports the executor).
 */
export const SCHEDULE_TARGET_KIND_CHANGED =
  "This Schedule's target changed while you were editing it. Nothing was saved — reload it and try again.";
