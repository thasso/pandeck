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
  vault put/clear/connect/refresh (`vaultIntegrations.ts`), serialized per
  record, sealed at once; a stop finishes the running one, refuses the rest.
- No tool code or package here: only injected `EdgeTools` with typed credential
  outcomes; no gateway-built tool errors. `/mcp` and `/github-git/` need the
  client certificate, no `Origin`, and the MCP token or ticket (hashed); they,
  `tools.*`, `github.api`, `jira.api` read the registry user's credential per call. An
  enrollment collect never writes a token. Vault integration calls: bounded,
  typed. GitHub installation tokens only read one proven repo; GitHub writes use
  the user's own App token or R0-proven `github-pat` (git: C′-uncovered only);
  git framing is parsed, packs never inspected.
- Outside the page, only `approveAutomatically` decides an enrollment request,
  after a devbox proof: a Google token for Coder's client the allow rule admits,
  still before the `notAfter` fixed at token info under the registry lock, once
  per token (hash kept 61 min). It finds or creates the user like sign-in, binds
  no claim, uses the token once in memory.
- With recipients, vault credentials on disk stay sealed (`sealedStore.ts`);
  plaintext only in its tmpfs `accounts/`, written by unlock. Each writer seals
  in its lane; the sweep never overwrites a record whose plaintext is missing.
  Only `codexChild.ts`, `loginChild.ts`, `pivChild.ts` spawn; PIN only terminal
  → control socket → helper stdin.
- Login holds end only on owning boot release, observed owner and registered
  writer exits (`processState`; uncertain is alive), or operator force release;
  never on elapsed time, disconnect, restart or sync.
- Logs/refusals hold no credential, PIN, lease token, secret, query value or
  body; refusals hold no request or upstream string; profile names only from the
  registry.
- `pipe` both ways, never unchecked `on("data")`: paused peers backpressure
  upstream. Only these collect: `github.api`/`forgejo.api`, allowlist only,
  pinned host first, no redirect, ≤1 MiB request JSON, ≤16 MiB answer (Forgejo:
  base64; contents 40, bytes 25, serialized 56 MiB pre-enqueue; GitHub: shared
  mutations, `updateRefs` deletes only); host `jira.api`, allowlist, bounded
  JSON/answer; keyed `/compat` non-2xx, ≤64 KiB in 10 s or destroyed, never
  drained, client close cancels, status kept, notice no refusal. All: fixed
  deadline, cancel; slots held until flush/discard; end paused peers at drain
  bound. Local failures: fixed `*_API_FAILURES` codes, no upstream text/body;
  GitHub/Forgejo: no upstream status.
- `GATEWAY_REFUSAL_MARKER` marks only provider-shaped local refusals (provider,
  push routes): needs-login, never a dead login (`loginEnded`).
- `verifiedEngines.json` changes only with its engine's contract test green and
  the operator's live smoke.
