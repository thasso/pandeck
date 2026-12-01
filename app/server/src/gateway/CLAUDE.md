<!-- instruction-budget: bytes=4096 reason="Sixteen binding rules" task=1448 date=2026-11-30 -->

# Credential gateway

Contract: `docs/workers.md` "Credentials", ADR-0005.

- `gateway/` imports only `node:`, itself and the closed import-free
  `GATEWAY_ALLOWED`; only `gatewayLink.ts`, `gatewayClientLink.ts`,
  `gatewayEdge.ts` and `providerErrors.ts` import it (pinned:
  `workerBoundary.test.ts`).
- Only a control or client connection grants a lease, or the edge a machine
  lease to its pool's pick of the client user's registry accounts; a grant binds
  provider and a login's token file from the registry, never the request.
- State goes only to `stateDir` via `privateJsonFile.ts`: hashes (lease secrets,
  enrollment codes), paths and the request log's seen set, never a token, lease
  token or pushed key; only TLS keys (edge, vault link). Each compatible
  profile's pushed endpoint and key are memory-only; a lease reaches only its
  profile's pair, a client lease only its client.
- Only renewal writes token files, in the profile's writer lane: Claude's under
  the CLI's locks with compare-and-swap and a same-directory rename that never
  creates a directory, Codex's only through the injected pi port's lock-fenced
  atomic store. Exception: a login's ingest (`vaultLogins.ts`) renames a checked
  credential in, in that lane; its driver writes only its fresh directory.
  Integration records: only the vault's put, clear, connect and refresh
  (`vaultIntegrations.ts`), one at a time per record, sealed at once; a stop
  finishes the running one and refuses the rest.
- No tool code or package here: only the injected `EdgeTools`, given typed
  credential outcomes, no gateway-built tool errors. `/mcp` and `/github-git/`
  need the client's certificate, no `Origin`, and the MCP token or push ticket
  (hashed; tickets memory only); they, `tools.*` and `github.api` read the
  registry user's credential per call. An enrollment collect never sets,
  restores or replaces a token. Vault integration calls are bounded and typed.
  GitHub installation tokens only read one proven repository; every GitHub write
  uses the user's token; a push's framing is parsed, its pack never inspected.
- Outside the page, only `approveAutomatically` decides an enrollment request,
  after a devbox proof: a Google token for Coder's client that the allow rule
  admits, still before the `notAfter` fixed at token info when the registry lock
  is held, and once per token (hash kept 61 min). It finds or creates the user
  like sign-in, binds no claim, uses the token once, in memory.
- A vault with recipients keeps credentials on disk only sealed
  (`sealedStore.ts`), plaintext only under its tmpfs `accounts/`, written by
  unlock. Each writer seals in its lane; the sweep never overwrites a record
  whose plaintext is missing. Only `codexChild.ts`, `loginChild.ts` and
  `pivChild.ts` spawn; the PIN goes only terminal → control socket → helper's
  stdin.
- A login hold ends only on its owning boot's release, the observed exit of its
  owner and registered writer (`processState`; uncertain is alive), or an
  operator force release; never on elapsed time, disconnect, restart or sync.
- No log line or refusal holds a credential, PIN, lease token, secret, query
  value or body, nor a refusal any request or upstream string; a profile name
  comes only from the registry.
- Streaming forwarders `pipe` both ways, never unchecked `on("data")`: a paused
  client holds the upstream back. Only `github.api` collects: its allowlist only
  (shared mutations; `updateRefs` deletes only): ≤1 MiB request JSON, ≤16 MiB
  answer, fixed deadline, cancel; an answer keeps its slot until flushed or
  discarded; a paused peer ends at the drain bound. Local failures: fixed
  `GITHUB_API_FAILURES` codes, no GitHub status or body.
- `GATEWAY_REFUSAL_MARKER` marks only provider-shaped local refusals (provider,
  push routes): needs-login, never a dead login (`loginEnded`).
- `verifiedEngines.json` changes only with that engine's contract test green and
  the operator's live smoke.
