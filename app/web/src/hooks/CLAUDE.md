# Web hooks

- `useAssistant` owns global state; only local preferences and caches may live
  elsewhere. Use `mutationLifecycle` for migrated mutations, not replica reads.
- Derive run state from runtime snapshots/events, never list rows. The
  transcript is a gapless live-tail suffix. Prepend only joining
  `loadTimelineRange` replies; seed stats with `turnStatsSeed`. Cap optional
  cache waits at 300 ms. Reattach on corrupt splices. A session id match alone
  cannot settle a new view request.
- Domain lists arrive by SUBSCRIPTION, never `ready`: `App.tsx` topic derivation
  covers every surface reading `sessions`, `tasks`, `projects` or `worktrees`.
  Answers override cached lists. Replica-held sessions are LIVE rows only.
- Bound durable-body reuse separately from reducer-held hydration. Eviction or
  skipped reuse must not dehydrate the view or determine read success.
- Task lists are summaries. Markdown uses bounded per-id
  `LoadState<TaskItem | null>` in `state.taskDetails`. Only ready bodies may
  save; distinguish loading, failure, `ready(null)` not-found, and empty.
- Worktree comments and approval/peer-prompt cards are per-object broadcasts.
  Rebuild by id, never append or mutate the durable timeline.
- Shell-cache hydration (`normalizeCachedSessions`) resets live-derived fields
  (`sessionListItemAtRest`) and drops the `personal-assistant` singleton; only a
  row saved at rest keeps its revision. An optimistic `settleSession` keeps
  `updatedAt` and sends its row's OBSERVED attention revision (0 when absent).
- Pending routes wait for the addressed snapshot even offline. Absence from the
  cached list never justifies reverting to the old chat.
- Transcript display changes call `useTranscriptScroll`'s `holdViewChange` in
  the flipping EVENT, then `commitViewChange` in the commit with the new flags,
  which starts the deadline. Never capture in render or time from the click:
  React may abandon or defer that render. Both halves preserve reading position.
