/**
 * The match rule of a GitHub CI Watch (`docs/watches.md`): which proven
 * observation of a commit's CI outcome is the Watch's event, and the compact
 * ref a match keeps. The reads, grouping and commits live in
 * `watchGithubPolling.ts` and `watchCommands.ts`.
 */
import {
  githubCiEventHolds,
  type GithubCiEventRef,
  type GithubCiWatchSource,
} from "@assistant/shared/watches";
import type { GithubCiWatchCursor } from "../db/watchStore.ts";

/**
 * Whether moving from the saved observation to a new one is the Watch's
 * event. Only an outcome the event holds can match, and only on a changed
 * commit or on entering that outcome at the same commit. For `completed`, a
 * change between failure and success at the same commit also matches, even
 * when no check saw the run in between. The same commit and outcome never
 * match, whatever the counts.
 */
export function githubCiMatches(
  from: GithubCiWatchCursor,
  to: GithubCiWatchCursor,
  event: GithubCiWatchSource["event"],
): boolean {
  if (!githubCiEventHolds(event, to.outcome)) return false;
  return (
    from.sha !== to.sha ||
    !githubCiEventHolds(event, from.outcome) ||
    (event === "completed" && from.outcome !== to.outcome)
  );
}

/** The frozen observation a match delivers: the commit and what it showed. */
export function githubCiMatchRef(
  source: GithubCiWatchSource,
  observed: GithubCiWatchCursor,
  current: boolean,
): GithubCiEventRef {
  if (
    observed.outcome !== "failing" &&
    observed.outcome !== "failure" &&
    observed.outcome !== "success"
  )
    throw new Error("A CI match needs an outcome its event holds.");
  return {
    kind: "githubCi",
    repo: source.repo,
    ...(source.number !== undefined ? { number: source.number } : {}),
    sha: observed.sha,
    event: source.event,
    outcome: observed.outcome,
    current,
  };
}
