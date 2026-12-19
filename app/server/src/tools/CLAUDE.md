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
- A tool's rules live in its `description` and `parameters` prose — the only
  surfaces BOTH harnesses render, eager or deferred. There is no prompt-extras
  channel: never add one, and never restate a rule another prompt layer, the
  schema, or the tool's own result/error text already carries.
- Read/search defaults are compact and bounded. Verbose metadata, bodies,
  expansions and rich render payloads are opt-in and conservatively bounded.
- A new tool is registered in a `catalog.ts` group with a deliberate loading
  tier (new integration families default to deferred) AND an explicit
  `sideEffects` classification in the catalog; Plan exposes `none` plus the
  deliberate `task_manage` exception for durable Task organization and read-only
  `session_spawn` profile and agent-definition inspection; `spawn`/`propose`
  still refuse persisted Plan mode. One needing an external subprocess belongs
  in `mcp/toolGroups/`.
- Gateway tools use only `remoteTools.ts`: mapped reads and `WRITE_TOOLS` writes
  behind the local card kind. Calls recheck connection, gate and listing.
