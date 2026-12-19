<!-- instruction-budget: bytes=4096 reason="Twelve binding rules" task=1448 date=2026-11-30 -->

# Credential gateway

Contract: ADR-0005; `docs/workers.md` "Credentials", "Client mode" (registry).

- `gateway/` imports only `node:`, itself and closed import-free
  `GATEWAY_ALLOWED`; only importers `workerBoundary.test` lists import it.
- Only control/client connections grant leases, or the edge a machine lease to
  its pool's pick of the client user's registry accounts; a grant binds provider
  and the registry login's token file, never the request.
- `stateDir` gets only, via `privateJsonFile.ts`: hashes (lease secrets,
  enrollment codes), paths, request-log seen set, edge-owned compatible
  endpoints, TLS keys (edge, vault link), each user's non-secret settings
  profiles; no tokens or compatible key (vault/memory only). Leases reach only
  their profile pair; client leases their client.
- Only renewal writes token files, in the profile's writer lane: Claude's under
  the CLI's locks, CAS, same-dir rename, no new dir; Codex's only via the pi
  port's lock-fenced atomic store. Exception: a login's ingest
  (`vaultLogins.ts`) renames a checked credential in, in that lane; its driver
  writes only its fresh dir. Integration writes run only in
  `vaultIntegrations.ts`, serial per record, sealed at once. Stop drains the
  running writer, refuses the rest. Caller aborts end the wait, never a rotating
  grant.
- No tool code/packages: injected `EdgeTools` takes typed credential outcomes;
  no gateway-built tool errors. Model-port `/mcp` and `/github-git/` need the
  client certificate, no `Origin`, and the MCP token or ticket (hashed); they,
  `tools.*` and `*.api` read the registry user's credential per call. Enrollment
  collect never writes a token. Vault integration calls: bounded, typed.
  Installation tokens only read one proven repo. GitHub writes use the user's
  App token or R0-proven `github-pat` (git: C′-uncovered or PAT-only edge).
  Parse git framing, never packs.
- Outside the page, only `approveAutomatically` decides enrollment, after a
  devbox proof: a Google token for Coder's client the allow rule admits, still
  before the `notAfter` fixed at token info under the registry lock, once per
  token (hash kept 61 min). It finds or creates the user like sign-in, binds no
  claim, uses the token once in memory.
- With recipients, disk credentials stay sealed; plaintext lives only in tmpfs
  `accounts/`, populated by unlock. Writers seal in-lane; sweep skips missing
  plaintext. Sweep login temp dirs at startup only. Only `codexChild.ts`,
  `loginChild.ts`, `pivChild.ts` spawn; PIN only terminal → control socket →
  helper stdin.
- Login holds end only on owning boot release, observed owner and registered
  writer exits (`processState`; uncertain is alive), or operator force release;
  never on elapsed time, disconnect, restart or sync.
- Logs/refusals hold no credential, PIN, lease token, secret, query value or
  body; refusals hold no request or upstream string; profile names only from the
  registry.
- `pipe` both ways, never unchecked `on("data")`: paused peers backpressure
  upstream. Collectors scrub credential forms (`credentialEcho.ts`):
  `github.api`/`forgejo.api`, allowlist, pinned host first, no redirect, ≤1 MiB
  request JSON, ≤16 MiB body (Forgejo: base64, contents 40, bytes 25, serialized
  56 MiB pre-enqueue; GitHub: shared mutations, `updateRefs` deletes only);
  `jira.api`/`keyed.api`/`tempo.api`, allowlist, bounded JSON (Tempo: one
  attempt, statuses answered); keyed `/compat` non-2xx, ≤64 KiB in 10 s or
  destroyed, never drained, client close cancels, status kept, notice no
  refusal. Fixed deadlines and cancel; slots held through flush/discard; end
  paused peers at drain bound. Local failures: fixed codes, no upstream text,
  body or (GitHub/Forgejo) status.
- `GATEWAY_REFUSAL_MARKER` marks only provider-shaped local refusals (provider,
  push routes): needs-login, never a dead login (`loginEnded`).
- `verifiedEngines.json` changes only with engine contract test green and
  operator live smoke.
