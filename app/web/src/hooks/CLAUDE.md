# Web hooks

- `useAssistant` owns global state; only browser-local preferences and caches
  may live elsewhere. Migrated mutation ids, timers and terminals use
  `mutationLifecycle`; replica reads stay separate.
- Derive viewed run state from runtime snapshots/events, never session-list
  rows. The transcript is a gapless suffix anchored to the live tail. Extend it
  only with a joining `loadTimelineRange` and seed stats with `turnStatsSeed`.
  Cap optional timeline cache waits at 300 ms. Corrupt splices reattach for a
  fresh window. Matching a session id alone cannot settle a new view request.
- Domain lists arrive by SUBSCRIPTION, never `ready`: `App.tsx` topic derivation
  covers every surface reading `sessions`, `tasks`, `projects` or `worktrees`.
  Answers override cached lists. Replica-held sessions are LIVE rows only.
- Task lists are SUMMARIES only. Markdown bodies are bounded per-id
  `LoadState<TaskItem | null>` entries in `state.taskDetails`; only a ready body
  may save, while loading, failure, `ready(null)` not-found, and empty differ.
- Worktree comments and approval/peer-prompt cards are authoritative per-object
  broadcasts, keyed by id and rebuilt in place, never transcript-appended or
  mutated on the durable timeline.
- Shell-cache hydration (`normalizeCachedSessions`) resets live-derived fields
  (`sessionListItemAtRest`) and drops the `personal-assistant` singleton; only a
  row saved at rest keeps its revision. An optimistic `settleSession` keeps
  `updatedAt` and sends its row's OBSERVED attention revision (0 when absent).
- Pending session routes wait for the addressed snapshot, even offline. A
  session absent from the cached list never justifies reverting to the old chat.
- Transcript display changes call `useTranscriptScroll`'s `holdViewChange` in
  the flipping EVENT, then `commitViewChange` in the commit with the new flags,
  which starts the deadline. Never capture in render or time from the click:
  React may abandon or defer that render. Both halves preserve reading position.
