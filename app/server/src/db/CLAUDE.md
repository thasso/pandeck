# Persistence

- Keep SQL in this folder. Consumers call `sessionStore` or a narrower facade.
- Session bodies stay in logs or harness stores. Store session/provider ids, not
  local paths. `projectStore.put` replaces children/edges; pass complete
  records.
- `sessionStore.upsert` preserves omissions. Only binding CASes change the
  active account or engine. Sync the projection and binding together. Only the
  disabled Antigravity pilot inserts its first binding or reads its private
  owner fields; reopen does not write them
  (`docs/session-runtime-switching.md`).
- `session_index.scope` is DEFAULT-CLOSED and INSERT-ONLY: reads without
  explicit `scopes` cover `user` only; live lists use persisted scope
  (`liveDefaultScopeGate`) and exclude unreadable rows; registration claims
  scope FIRST with `claimScope`, which throws on contradiction; later writes
  never reclassify a session.
- Projects keep stable TEXT slug ids referenced by `in_project` edges and
  `knowledge/projects/<id>/`, never integer sequences.
- Every `backgroundWorkStore` mutation uses its transaction-aware touched-id
  seam, and capacity takes its limit from the caller. Background work stores no
  vendor address, pid, command, path, env, credential, or output. Boot may call
  a planned drain stopped only when Stop was not `unconfirmed`; an abandoned
  unconfirmed drain is `lost`. Accepted residual window: force-exit during grace
  or the first Stop attempt still reads as planned `stopped`, since the process
  ended the work and nothing resumes.
- Write edges only through `links.ts`, whose counters invalidate list memos; add
  relations to its fixed vocabulary, not per-call strings.
- Add a forward migration; never edit a shipped one. Update row mapping and
  regenerate and commit `migrations.lock.json` with `migrations:lock`.
- The version identifies an applied migration. On rebase, renumber only your
  never-applied migration. Never hand-edit or drop lock entries. See
  `docs/migrations.md` for repair.
