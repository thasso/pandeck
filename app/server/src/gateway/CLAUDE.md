<!-- instruction-budget: bytes=4096 reason="Sixteen binding rules" task=1448 date=2026-11-30 -->

# Credential gateway

Contract: `docs/workers.md` "Credentials", ADR-0005.

- `gateway/` imports only `node:`, itself and the closed import-free
  `GATEWAY_ALLOWED`; only importers `workerBoundary.test.ts` lists import it.
- Only a control or client connection grants a lease, or the edge a machine
  lease to its pool's pick of the client user's registry accounts; a grant binds
  provider and a login's token file from the registry, never the request.
- `stateDir` gets only, via `privateJsonFile.ts`: hashes (lease secrets,
  enrollment codes), paths, the request log's seen set, edge-owned compatible
  endpoints, TLS keys (edge, vault link); no token, lease token or compatible
  key (vault or memory only). A lease reaches only its profile's pair, a client
  lease only its client.
- Only renewal writes token files, in the profile's writer lane: Claude's under
  the CLI's locks, compare-and-swap, same-directory rename, no new directory;
  Codex's only via the injected pi port's lock-fenced atomic store. Exception: a
  login's ingest (`vaultLogins.ts`) renames a checked credential in, in that
  lane; its driver writes only its fresh directory. Integration records: only
  the vault's put, clear, connect, refresh (`vaultIntegrations.ts`), one at a
  time per record, sealed at once; a stop finishes the running one, refuses the
  rest.
- No tool code or package here: only injected `EdgeTools` with typed credential
  outcomes; no gateway-built tool errors. `/mcp` and `/github-git/` need the
  client certificate, no `Origin`, and the MCP token or ticket (hashed); they,
  `tools.*` and `github.api` read the registry user's credential per call. An
  enrollment collect never writes a token. Vault integration calls are bounded
  and typed. GitHub installation tokens only read one proven repo; every GitHub
  write uses the user's own App token or R0-proven `github-pat` (git:
  C′-uncovered only); git framing is parsed, packs never inspected.
- Outside the page, only `approveAutomatically` decides an enrollment request,
  after a devbox proof: a Google token for Coder's client the allow rule admits,
  still before the `notAfter` fixed at token info under the registry lock, once
  per token (hash kept 61 min). It finds or creates the user like sign-in, binds
  no claim, uses the token once in memory.
- With recipients, a vault keeps credentials on disk only sealed
  (`sealedStore.ts`), plaintext only in its tmpfs `accounts/`, written by
  unlock. Each writer seals in its lane; the sweep never overwrites a record
  whose plaintext is missing. Only `codexChild.ts`, `loginChild.ts`,
  `pivChild.ts` spawn; the PIN goes only terminal → control socket → helper
  stdin.
- A login hold ends only on its owning boot's release, the observed exit of its
  owner and registered writer (`processState`; uncertain is alive), or operator
  force release; never on elapsed time, disconnect, restart or sync.
- No log line or refusal holds a credential, PIN, lease token, secret, query
  value or body, nor a refusal any request or upstream string; a profile name
  comes only from the registry.
- Streaming forwarders `pipe` both ways, never unchecked `on("data")`: a paused
  client holds the upstream back. Only `github.api`/`forgejo.api` and keyed
  `/compat` non-2xx collect: `github.api` allowlist only (shared mutations,
  `updateRefs` deletes only), pinned host first, no redirect, ≤1 MiB request
  JSON, ≤16 MiB answer; `forgejo.api` base64, contents 40, bytes 25, serialized
  56 MiB pre-enqueue; `/compat` ≤64 KiB in 10 s or destroyed, never drained,
  client close cancels, status kept, notice no refusal; fixed deadline, cancel;
  an answer holds its slot until flushed/discarded; a paused peer ends at the
  drain bound. Local failures: fixed `*_API_FAILURES` codes, no upstream status
  or body.
- `GATEWAY_REFUSAL_MARKER` marks only provider-shaped local refusals (provider,
  push routes): needs-login, never a dead login (`loginEnded`).
- `verifiedEngines.json` changes only with its engine's contract test green and
  the operator's live smoke.
