# Agent tools

- Use only typed `ToolCallContext` for harness specifics. Its `session` is
  always populated; never duck-type or default it.
- Helpers use `runOneShot` (`harnesses/oneShot.ts`), with no tools by default
  and only an explicit bounded allowlist, never a persona's whole toolset.
- Cards read `cardPayload` if present, else parse tool TEXT as JSON. Keep card
  bytes unless the renderer changes. Gateway Google render may normalize
  presentation metadata, not card data. Keep `cardPayload` out of model context.
- Failure THROWS — never encode an error in the result content. Exception: a
  tool of independent rows reports each row's failure in its result, throwing
  only for bad top-level input or when every row failed; its row schema is
  typeless (types in prose, checked in `execute`), so no harness refuses the
  call over one row. Long-running tools honour `ctx.signal` and stream partials
  via `ctx.progress?.(…)`.
- Tool rules live in `description` and `parameters` prose, rendered by both
  harnesses, eager or deferred. No prompt-extras channel. Never repeat rules
  from other prompt layers, the schema, or the tool's result/error text.
- Read/search defaults are compact and bounded. Verbose metadata, bodies,
  expansions and rich render payloads are opt-in and conservatively bounded.
- Register tools in `catalog.ts` groups with an explicit loading tier (new
  integrations default deferred) and `sideEffects`. Plan exposes `none`,
  `task_manage` for durable Task organization, and read-only `session_spawn`
  profile/agent-definition inspection. `spawn`/`propose` refuse persisted Plan
  mode. Tools needing an external subprocess go in `mcp/toolGroups/`.
- Edge-hosted tools use only `remoteTools.ts`: mapped reads and `WRITE_TOOLS`
  writes behind the local card kind. Recheck connection, gate and listing.
  Pandeck-hosted Coder tools use only the typed requests port; reserve apply for
  the approval executor.
