---
status: accepted
---

# The credential gateway is its own service, split into an edge and a vault

ADR-0004 placed the credential gateway under the server's account, on the
server's host. It must outlive the server and serve clients on other machines,
so it becomes a deployable service of its own, not bound to the server's host or
account. A self-hosted install runs it on one machine; a multi-user install can
separate its parts. The same code serves both.

The gateway has two tiers that meet at one port (`VaultPort`,
`app/server/src/gateway/vaultPort.ts`). They share one process by default, and
can run as separate processes on separate machines: the edge then reaches the
vault over `gateway-vault/1.0`, on mutual TLS with each side's certificate
pinned, and holds no refresh token (Task-1394, `docs/workers.md` "Remote
vault"). Gateway control 1.4's login holds stay with an in-process vault.

The pin is the link's only trust check (Task-1387): each end requests the
other's certificate, and once the handshake has proved the peer's key, and
before any frame, it accepts only the exact pinned certificate (its SHA-256
fingerprint) inside its validity dates (`isPinnedPeer`,
`gateway/vaultMethods.ts`). No certificate or any other one, the same subject
included, is dropped without a reply. There is no chain check
(`rejectUnauthorized: false`) because Bun's TLS takes no self-signed leaf as its
own trust anchor, so the packaged vault would refuse every edge. This holds for
the link only; every other TLS listener keeps its chain check.

- The **vault** holds the credentials, is their only refresher, and runs the
  writer lane and the login holds. It imports only `node:` modules. What else it
  needs runs in child processes: Codex renewal runs pinned pi, one credential
  per renewal; each login runs its provider's login, pinned pi or the official
  Claude CLI; and a sealing vault's unlock runs the YubiKey helper (all below).
- The **edge** holds everything exposed: listeners, client authentication,
  leases, forwarding, the control and client protocols, the integration tools
  (below), and later config. It gets access tokens from the vault, never refresh
  tokens.
- The vault's API carries a per-credential `locked` state from the start, so
  credentials their user must unlock can follow.

`workerBoundary.test.ts` classifies every gateway module as edge, vault, shared
or composition, and fails when one tier's code value-imports the other's.

## The Codex renewal child

Codex renewal stays pi's own code, isolated in a child process:

- One child per renewal, behind the existing `CodexRenewPort`
  (`(authFile, minValidityMs, signal) => Promise<CodexRenewResult>`), so renewal
  itself does not change.
- In: one JSON object on stdin, `{ authFile, minValidityMs }`, naming exactly
  one credential. No credential appears in argv or the environment, and the
  environment is minimal.
- Out: exactly one JSON line on stdout, the result (`{ ok: true }` or
  `{ ok: false, kind, code }`), never a token or message, then exit 0.
- A spawn error, a non-zero exit, a missing or malformed line, or the deadline
  answers `{ ok: false, kind: "failed", code: "child" }`. An abort sends
  SIGTERM, then SIGKILL after a grace period, and answers `code: "aborted"`.
- The body is today's pi refresh unchanged: pi's lock, the entry's
  compare-and-swap and the atomic rename.
- Its entry and the Codex login child's are the only gateway-shipped modules
  that may import pi, and a boundary test pins both.
- The sealed store (Task-1395) keeps this child as it is: it renews the
  plaintext file in the vault's RAM filesystem, and renewal seals the result in
  the lane right after it.

## The login children

The vault process runs each login in a child of its own (Task-1387, M11), behind
the existing `LoginDriver` (`gateway/loginChild.ts`), so the edge's login API
and anything that renders it stay as they are:

- One child per login: `claudeLoginMain.ts` runs the official CLI's subscription
  login with `CLAUDE_CONFIG_DIR` in the login's directory; `codexLoginMain.ts`
  runs pi's device-code login with its `auth.json` there. The Claude child loads
  no pi.
- In: JSON lines on stdin, first `{ configDir }`, then one `{ input }` per line
  the user typed. Nothing goes in argv, and the environment is minimal (plus
  `ASSISTANT_RUNTIME_DIR` and `ASSISTANT_CLAUDE_CLI_BIN`, which the bundled
  child needs to find the CLI).
- Out: JSON lines on stdout, `output`, `url` and `code` events, then exactly one
  `{ type: "done", ok }`, then exit 0. The credential never crosses the pipe:
  the child leaves it in the login's directory, from which the vault ingests it
  in the writer lane, as for any driver. Its stderr is dropped.
- The child leads its own process group. Once the leader exits, on every path,
  the vault kills the group and settles only when no live member remains, so
  nothing writes into the directory after it is read or removed. A cancel sends
  SIGTERM, then kills the group after a grace period.
- A line or output over its bound, malformed JSON, an unknown event, or a `url`
  that is not `https:` cancels the login; every rejection is a fixed text, never
  the child's.
- A vault stop withdraws every login, so none commits, and exits only after each
  child group has ended.

## The YubiKey helper

A vault with recipients keeps credentials on disk only as records sealed to a
P-256 key on a YubiKey (PIV slot 9d), and starts locked (Task-1395,
`docs/workers.md` "Sealed store"). Node has no PC/SC, so the private-key
operations run in a small Python helper on the installed `yubikit`
(`gateway/pivHelper.py`, behind `gateway/pivChild.ts`):

- Spawned only to read the public key (`vault-recipient add --from-piv`) and
  during an unlock; no argv secrets and a minimal environment.
- JSON lines on stdin and stdout: `public`, `verify` (the PIN, once) and `ecdh`
  requests; answers carry a public key, a shared secret or a fixed error code
  (`wrong_pin` with the tries left, `blocked`, `no_device`, `no_key`, `failed`).
  It never echoes the PIN or an exception's text; its stderr is dropped.
- The vault closes it as soon as every record is open. Sealing needs only the
  public key, so renewals and logins run unattended.
- Only `pivChild.ts`, `codexChild.ts` and `loginChild.ts` may spawn in
  `gateway/`; a boundary test pins all three.

## Tools on the edge

Integration tools run in the edge process (Task-1397, `docs/workers.md` "Tools
on the edge"):

- Tool code lives in `gatewayTools/`, loaded only by the edge's entry. The vault
  process never loads it, and `gateway/` holds no tool code or package: it
  reaches the tools only through the injected `EdgeTools`
  (`gateway/edgeTools.ts`, types only). A boundary test pins both directions.
- A user's integration credential is a vault record, sealed like a token file:
  the pilot's Atlassian API token, or an OAuth record the vault wrote itself,
  Atlassian's (Task-1411), Slack's (Task-1452), GitHub's (Task-1444) or Google's
  (Task-1573). For an OAuth record the vault holds the confidential client,
  exchanges the code, does every refresh as the record's only writer and seals
  each rotated refresh token before answering. A caller timeout, cancel or link
  loss ends the wait, not the vault's grant or seal. The refresh token and the
  client secret never leave the vault. The edge gets only a short-lived access
  token and the record's ids: Atlassian's cloud id and site, Slack's team, user
  and workspace host, GitHub's login, or Google's subject, email and granted
  scope. It reads that view from the vault for one tool call, or one set or
  status check, and never caches, logs or writes it. Every vault integration
  call is bounded, and a late answer is dropped. A Google connect names the
  registry user's Google subject, never one from the request, so a grant for
  another Google account is refused.
- An Atlassian OAuth access token goes only to
  `https://api.atlassian.com/ex/<product>/ <cloudId>` with a site-relative path,
  checked before the request; the site makes only browse URLs.
- A Slack user access token goes only to `https://slack.com/api/<method>` for
  the edge's read methods (Task-1454), as `Authorization: Bearer`, redirects
  refused.
- A GitHub user access token (the GitHub record's, the user's own) serves the
  edge's eleven GitHub read tools (Task-1449) and its `/mcp` ref-check snapshot
  (Task-1551 B1), read from the vault per call. It goes as
  `Authorization: Bearer` only to `https://api.github.com`, for GETs and the two
  read GraphQL documents; a redirect is followed only within that origin. A
  file's `download_url` and a job log's storage redirect are reached only
  without any credential (as is any later hop, even one back on the API), and
  nothing is cached for the token (no ETag, rate entry or login).
  `github_search_issues` refuses a query that names no type (`is:issue` or
  `is:pr`, D7) before the vault is read. GitHub itself limits the token to what
  both the user and the App can see.
- A Google access token serves the edge's five Google read tools (Task-1574),
  read from the vault per call. It goes as `Authorization: Bearer` only to the
  Calendar, Drive, Gmail and Meet API bases, with core-built relative paths;
  redirects are never followed. A call reads only areas the view's granted scope
  covers, checked before any request.
- The vault also holds a GitHub App (Task-1444): the user OAuth client of the
  GitHub record and the App's private key, which could mint a token with any
  permission the App has, writes included. So the vault mints only READ
  installation tokens: `github.token` (`gateway-vault/1.3`) answers one for a
  single repository, after the user's own token proves on that call that they
  can pull it, asking for exactly that repository id and
  `{contents: read, metadata: read}`, and hands it out only when GitHub's answer
  proves both. A token that fails the proof is revoked; a call whose record
  changed meanwhile drops its token. R-ME: every GitHub write uses the user's
  own credential on the gateway (their connection's token, or their personal
  access token where the identity rule below allows it), never an installation
  token. GitHub does not enforce this; the vault's lack of any write path and
  its proof of every token do. The gateway page connects GitHub through the
  vault's connect (Task-1445), and its "Check repository access" is the edge's
  first `github.token` caller: the edge drops the token at once and answers only
  its expiry. Through `git.credential` (Task-1446), the read installation token
  for one repository is the first gateway-held credential a client receives, for
  git on that machine; the user's token stays in the gateway. Pushes go through
  the edge's git route with the user's token, which the edge reads per request
  and never hands out; a client receives only a ticket (Task-1447). Fetches
  through the same route use a read installation token for the one repository:
  per request the edge asks the vault for it, and the vault answers only after
  the user's token proves that call's repository, from its cache or by a fresh
  mint. The edge holds that token for the request and never hands it out, and
  never mints one (Task-1567). Pandeck's own GitHub API calls in client mode,
  writes included, go through the edge's `github.api` forwarder with the user's
  token, again read per request and never handed out, only for a closed
  allowlist and never with an installation token (Task-1448).
- The user's GitHub personal access token (Task-1566) is a second sealed vault
  record, `github-pat` (`gateway-vault/1.4`), stored from the gateway page after
  GitHub's `/user` names the account, which must match the user's connection if
  one exists. The edge reads it per call, like the connection's view, and never
  caches, logs, returns or hands it out (U3). It serves the edge's GitHub tools
  where the user's connection cannot see a repository (a repository it sees
  stays the connection's, U4) or where no connection exists, and Pandeck's
  `github.api` calls (`credential: "pat"`, `gateway-client/1.7`) for a
  repository the GitHub App does not cover. The edge's `/mcp` writes use the
  coverage rule, not read visibility: with both records usable, they check App
  coverage and use the PAT only on proven noncoverage and matching GitHub user
  ids. Covered or unknown uses the App user token. The PAT alone serves the
  edge's notifications (Task-1551 B1, Task-1615), which no App token can read.
  It also authenticates fetch and push through the edge's git route. With an
  App, the edge uses the PAT only for a repository it has proven uncovered
  (Task-1567): a 404 for the repository to the user's App token, or a public
  repository missing from complete listings of the user's App installations.
  Without a `github` page preset and with `githubPersonalTokens` on, the edge
  uses the PAT for either git service without an App coverage check (Task-1612).
  The switch is read at edge start. Git on the client never sees the token.
  Identity fails closed: the token is used only when no connection exists (not
  sufficient on the App git route, which needs the connection for coverage) or
  the connection's `githubUserId` equals the record's. A connection that cannot
  be read whole or names another account refuses the call with fixed text
  instead of falling back. The token reaches `https://api.github.com` and, for
  the git route, `https://github.com` only; a file's `download_url`
  (`github_download_file`) and every later hop are fetched without it.
- The gateway hands tools typed credential outcomes and never builds a tool
  error; only fixed, edge-owned tool texts reach a caller. Exceptions are
  sanitized and capped and reach only that user's caller:
  - Task-1439 D4 (amended 2026-11-19): Jira's own `errorMessages` and `errors`
    reasons for a `jira_search_issues` HTTP 400. A whole credential form or an
    authorization marker drops all reasons for the fixed text; a fragment alone
    may still show. Forms (Task-1644) include the raw, percent-encoded,
    JSON-escaped and base64 variants of the token, plus base64 variants of the
    Basic pair. Reasons may quote the user's JQL, field names or a URL Jira
    chose to mention.
  - Task-1463 D-W2 (2026-11-21): for `jira_mutate_issue`, the mutation core's
    own texts and Jira's reasons for a rejected write (a 4xx other than 401 and
    403), plus the issue keys and browse links Jira answered. No string of its
    answer carries credential material: an authorization marker, any form of the
    call's token (the same forms as D4: raw, percent-encoded and JSON-escaped
    token forms, base64 variants, and base64 variants of the Basic pair), or any
    16-character piece of one, checked on each raw value and every
    percent-decoding of a link. In a text each such span reads `[redacted]`,
    which a cut never splits; a key or link holding one is dropped. Each string
    is checked again as it leaves, after its cut, raw and in both JSON escapings
    a success answer travels in (the result, then the `/mcp` body or
    `tools.call` frame). Accepted limit (Task-1463 fix-3): a credential whose
    secret form equals, or is contained in, that answer's fixed scaffold (the
    placeholder, the JSON keys and structure, the fixed fallback texts) cannot
    be withheld from it. Provider-shaped credentials cannot take that shape and
    are unaffected. The exception also covers `confluence_mutate_page` and both
    tools' gateway client 1.1 `tools.prepare` and `tools.apply` answers
    (Task-1463 P6a): the result records' texts, identifiers and links pass the
    same vetting, and proposal and result data holding a whole form or piece are
    withheld. A prepare answer holding any whole secret form is refused. Gmail
    archive applies that data check to forms and pieces of the Google access
    token.
  - Task-1629 and Task-1630 W-FAIL: the eleven GitHub writes on `/mcp` can
    surface the mutation core's own refusal or partial-apply text and a typed
    write rejection's reasons (HTTP 4xx other than 401, 403 and 429, or GraphQL
    write errors). This includes composed close, assignment and edit failures.
    Nothing surfaces the raw HTTP diagnostic. The same credential vetting as
    D-W2 applies to the texts, identifiers, GitHub links and result JSON.
    Prepare failures say no write was sent; an unclassified apply failure leaves
    the effect uncertain. No write retries.
- The edge's one write tool, `jira_mutate_issue` (Task-1463), writes in the call
  itself: the client asks the user to approve the call, and the edge applies the
  changes at once. It runs on its own 45 s deadline, inside the client's
  measured 60 s tool limit. An interrupt on the client does not reach a running
  call, so it may still write; see `docs/workers.md` "Tools on the edge".
- Edge write tools execute in the `/mcp` call itself, without a gateway approval
  card. All eleven GitHub writes (the issue mutation, rerun and branch-delete
  tools, plus the eight pull-request writes) default off per user and are not
  exposed as client-link tools. All eleven run on the same shared write runner
  and its 45 s prepare/apply fence. A request already sent may still apply on
  interruption; see `docs/workers.md` "Tools on the edge". Pandeck's PR writes
  keep their approval-card path.
- The MCP endpoint needs the client's certificate and that client's MCP token,
  kept only as a hash; it never forwards and spends no lease.
- Gateway client 1.0's `tools.list` and `tools.call` (Task-1398) are the second
  adapter over the same host: Pandeck's server lists the tools and calls them
  for its agents, so approvals can later wrap write tools there (G5). Gateway
  client 1.1 (Task-1463 P6a) refuses a client-link write tool in `tools.call`
  and runs it as `tools.prepare`, then `tools.apply` after the user's approval.

The API token reaches the edge in plaintext per call. That is accepted for the
pilot (M22). OAuth (G12) replaces it where an Atlassian OAuth client is
configured: then only a short-lived access token reaches the edge. Existing
API-token records keep working until they are replaced or cleared.

## Still in force from ADR-0004

One refresher per credential profile. Engines hold no refresh token, and agents
read no model credential. Lease tokens are checked locally, now by the edge. The
number of Workers never changes the refresh story. Exclusive leases, push
refresh and a gateway on every Worker host stay rejected.

Superseded: "under the server's account, on the server's host".

## Considered options

- **Keep the gateway on the server's host**: rejected, because it must outlive
  the server and serve clients elsewhere.
- **One tier**: rejected, because its dependencies and its exposed surface would
  sit beside the refresh tokens.
- **An off-the-shelf model proxy holding the secrets**: rejected for the same
  reason.
