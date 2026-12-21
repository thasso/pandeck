<!-- instruction-budget: bytes=4096 reason="Twelve binding rules" task=1448 date=2026-11-30 -->

# Gateway

ADR-0005; `docs/workers.md`: "Credentials", "Client mode".

- `gateway/` imports only `node:`, itself and closed import-free
  `GATEWAY_ALLOWED`; only importers `workerBoundary.test` lists import it.
- Only control/client connections grant leases, except edge machine leases to
  the pool's pick of the client user's registry accounts. Bind provider and
  registry login's token file, never the request.
- `stateDir` only via `privateJsonFile.ts`; only hashed lease secrets/enrollment
  codes, paths, request-log seen set, edge-owned compat endpoints, edge and
  vault-link TLS keys, non-secret user settings profiles and Schedule wake
  records (IDs, instants). Tokens and compat keys stay in vault/memory. Leases
  reach only their profile pair; client leases their client.
- Only renewal writes token files, in the profile's writer lane: Claude's under
  CLI locks, CAS, same-dir rename, no new dir; Codex's only via the pi port's
  lock-fenced atomic store. Exception: a login's ingest (`vaultLogins.ts`)
  renames a checked credential in, in that lane; its driver writes only its
  fresh dir. Only `vaultIntegrations.ts` writes integrations, serial per record,
  sealed at once. Stop drains the running writer, refuses the rest. Caller abort
  ends the wait, never a rotating grant.
- No tool code/packages or gateway-built tool errors. `EdgeTools` takes typed
  credential outcomes. Model `/mcp` and `/github-git/` need mTLS, no `Origin`,
  the MCP token or ticket (hashed). They, `tools.*` and `*.api` read the
  registry user's credential per call. Enrollment collect never writes a token.
  Bound and type vault calls. Installation tokens read one proven repo only.
  GitHub writes: user's App token or R0-proven `github-pat` (git: C′-uncovered
  or PAT-only edge). Parse git framing, never packs.
- Outside the page only `approveAutomatically` decides enrollment: registry
  lock, once per Google token for Coder's client admitted by the allow rule,
  before `notAfter` fixed at token info. Keep hash 61 min. Find/create user as
  at sign-in; bind no claim; use token once in memory.
- With recipients, disk credentials stay sealed; plaintext only in tmpfs
  `accounts/`, populated by unlock. Writers seal in-lane; sweep skips missing
  plaintext. Sweep login temp dirs at startup only. Only
  `{codex,login,piv}Child.ts` spawn; PIN only terminal → control socket → helper
  stdin.
- Login holds end only on owning boot release, observed owner and registered
  writer exits (`processState`; uncertain is alive), or operator force release;
  never on elapsed time, disconnect, restart or sync.
- Logs/refusals omit credentials, PINs, lease tokens, secrets, query values,
  bodies; profile names from registry only. Refusals omit request/upstream text.
  Revoked handshake refusals need mTLS and exact registry match.
- `pipe` both ways, never unchecked `on("data")`: paused peers backpressure
  upstream. Collectors scrub echoes (`credentialEcho.ts`):
  `github.api`/`forgejo.api`, allowlist, pinned host first, no redirect, ≤1 MiB
  request JSON, ≤16 MiB body (Forgejo: base64, contents 40, bytes 25, serialized
  56 MiB pre-enqueue; GitHub: shared mutations, `updateRefs` deletes only);
  `jira.api`/`keyed.api`/`tempo.api`, allowlist, bounded JSON (Tempo: one
  attempt, statuses answered); keyed `/compat` non-2xx ≤64 KiB/10 s (status
  kept, notice no refusal), page `/models` ≤4 MiB/15 s total (no redirects or
  echoes), else destroy, never drain; client close cancels. `coder.api`: closed
  allowlist, pinned origin, no redirects, owner check, at most one write. Fixed
  deadlines/cancel; hold slots through flush/discard; end paused peers at drain
  bound. Local failures: fixed codes, no GitHub/Forgejo status.
- `GATEWAY_REFUSAL_MARKER` marks only provider-shaped local refusals (provider,
  push routes): needs-login, never a dead login (`loginEnded`).
- Change `verifiedEngines.json` only with green engine contract test and
  operator live smoke.
