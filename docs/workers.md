# Workers

Agent sessions run in Workers: separately deployed processes, on the far side of
an isolation boundary from the server, that host the engines and native tools
and reach the server only through the worker protocol. This document is the
agreed design. Phase 1 is under way: "Phases" gives the order it ships in and
"Phase 1 status" what has landed. The terms (Worker, worker protocol, credential
lease, credential gateway, placement, Worker id, isolation boundary, secret
store) are defined in [glossary.md](glossary.md), and the decisions that are
hard to reverse are recorded in [ADR-0001](adr/0001-worker-hosts-the-engine.md),
[ADR-0002](adr/0002-server-runs-under-its-own-account.md),
[ADR-0003](adr/0003-worker-owns-checkout-operations.md),
[ADR-0004](adr/0004-credential-gateway.md) and
[ADR-0005](adr/0005-gateway-edge-and-vault.md).

## Goals

In priority order:

1. **Pandeck's secrets are out of an agent's reach.** Today the engines run
   inside the server process, under the server's account, so an agent can read
   the database, every credential profile, the integration tokens and the auth
   token. A scrubbed environment does not stop a process under the same account
   (`credential-distribution.md`).
2. **The server can be updated while agents keep running.** Today a deploy
   drains running turns for up to an hour and then ends them.
3. **Several Workers, possibly on other machines.** This shapes the protocol
   from the start but ships last.

Stronger isolation of one session from another (bubblewrap, containers,
microVMs) is a later property of how a Worker starts sessions, not part of this
design.

## What runs where

Three services, each with its own lifetime:

- **Worker**, on the Worker's side of the isolation boundary: every session's
  engine (pi's loop, the Claude CLI and its hooks); native tools (shell, files,
  search, Monitor); every checkout operation (git, status, diff, the watcher,
  served files, worktree creation and removal, commit, push); the agent
  processes it starts (background work, stopping them before a removal, the OOM
  score sweep, container residue cleanup); and the full output of native tools.
- **Server**, on the server's side of the boundary: `DATA_DIR` and every store
  in it, app tools (`pa`), approvals, Tasks, the Knowledge Base, one-shot runs,
  credential profile metadata, account routing and login flows, external MCP
  servers, container image pulls, browser tools, desktop port forwarding, and
  the web client and API.
- **Credential gateway**, also on the server's side, on the server's host: the
  live model credentials and their only refresher, every model request any
  engine makes, and the package proxy.

Every session runs on a Worker, including Assistant sessions without native
tools and the Personal Assistant, so every session survives a server restart.
One-shot runs stay on the server. They have no native tools, at most a bounded
allowlist of app tools (task intake's research tools, for example), finish in
seconds, and reach the model through the gateway like everything else.

Helpers that hold Pandeck secrets stay on the server's side: container image
pulls (the registry credential) and external MCP servers (integration
credentials through `trustedEnv`) on the server, the package proxy (real
registry credentials behind placeholder tokens) in the gateway. Agents see the
MCP servers only as tools. A Worker-side MCP server, for one that must read the
Worker's files, is an explicit exception and not the default. A pulled image
reaches a Worker as image bytes the server streams into that Worker's own
container daemon, so private images work with a rootless daemon and the registry
credential never reaches a Worker.

The Knowledge Base, the skills and agent libraries, and the app's own tree are
server repositories by kind: Pandeck data, not checkouts. They stay outside
checkout placement, reachable only through their tools and, for the Knowledge
Base row, the worktree file surfaces. Checkout placement is typed and has no
path rule.

Registering the Knowledge Base folder, or anything inside `DATA_DIR`, as a
project makes it a checkout with checkout rights. Its git and reads run on the
Worker like any project's; nothing refuses or warns.

## Isolation boundary and secrets

The isolation boundary is what keeps Worker processes, and so agents, out of
Pandeck's secrets. It has two implementations: separate OS accounts on a server
host, described here, and separately signed processes with the platform key
store on a single-user desktop ("Bundled desktop mode" below). Nothing outside
these implementations assumes either one. The phase-1 ports are
`workers/isolationBoundary.ts` and `secretStore.ts`, each with a same-account
server-host implementation.

Every app-managed credential and key lives behind one **secret store** port:
model tokens (read only by the credential gateway), integration OAuth results,
API keys and personal access tokens (GitHub, Atlassian, Brave, Context7 and the
like), device and Worker credentials' server-side halves, the APNs key, the Web
Push VAPID private key and subscription secrets, the package proxy's CA private
key, and the secrets the server's environment file supplies today. `DATA_DIR`
then holds no app-managed secrets, so a copy of it carries none; what users and
agents write into transcripts and attachments is theirs and may contain
anything. On a server host the store is files only the server's account can
read; on a desktop it is the platform key store.

**A secret is stored with the destination it may be sent to**, such as an
integration's origin, and the server never sends a secret to a destination read
from anywhere else. Settings files can then name an origin for display, but
cannot redirect a token.

Two kinds of credential live on the Worker's side on purpose, as named
exceptions. A Worker's own enrollment credential is a Pandeck capability: the
server enforces its scope and revoking it ends it. Under the exclusive-lease
fallback, the Worker also holds a profile's live provider token, and that is
different: the provider knows nothing of placements, so an agent that copies the
token holds the profile's full provider authority outside Pandeck, and ending
the lease does not revoke the copy. Only rotating or revoking the token at the
provider does.

### On a server host

The server and the gateway run under a dedicated account. `DATA_DIR` belongs to
it, mode 0700, and the server refuses to boot when the Worker account can read
`DATA_DIR` or the server's environment file. Moving an existing `DATA_DIR` to
the new account is a runbook step the operator performs once, never an automatic
migration.

The Worker runs under an account the operator chooses. For a personal deployment
the intended default is the human user's own account: agents then use the user's
home, tools and credentials such as SSH keys, and the boundary protects
Pandeck's secrets, not the user's home. A dedicated agent account works too, at
the cost of granting it every repository and push credential explicitly.

**The boundary holds only if the Worker's account has no root-equivalent access
to the server's host.** Membership in a group that reaches a rootful Docker
daemon, or passwordless `sudo`, lets an agent mount `DATA_DIR` and read it as
root. The Worker reports its account's groups and whether it can reach a rootful
daemon or `sudo` without a password, and Settings warns when it can. The
recommended container setup for a Worker account is rootless Docker or Podman;
container residue cleanup then reclaims files through that daemon's user
namespace instead of a rootful `chown`.

### File paths in app tools

App tools run as the server, so an app tool must never open a path an agent
supplies. Every agent-supplied filesystem source resolves on the session's own
Worker, through the checkout port or the Worker's file access, or through a
scoped server-owned door such as attachments or the Knowledge Base. An absolute
path on the server's host is refused. Today several tools read such paths
directly as the server: Confluence attachment upload stages any absolute path as
a session attachment before approval, and `show_files`, the converters and
uploads take host paths too. Phase 3 does not ship until every such tool is
inventoried and moved.

## Checkouts and placement

Every checkout, meaning a Project's base clone and each managed worktree, is
placed on exactly one Worker, and only that Worker runs git or reads files in
it. A worktree is made only from a base clone on the same Worker. A Project may
have base clones on several Workers, each placed separately; until phase 4, each
Project has one.

A session whose working directory is a placed checkout runs on that checkout's
Worker. That covers worktree sessions and sessions working in a base clone, such
as the merge and squash conflict agents, which have no worktree link. Only a
session without a checkout has its own placement, by default the configured
default Worker; there is no load balancing until there is more than one Worker
to balance. Moving a checkout to another Worker is an explicit act, never
automatic.

A Project's local path is per Worker: the registry records one for each Worker
that holds a clone, and the Personal Assistant's working directory is a path on
its default Worker.

## Durable state

The server stays the system of record for everything durable about a session:
the app log, the engine's own record and resume handle, the Claude CLI's native
transcript, pi's session file, and the full output of native tools that the
transcript refers to. The Worker keeps a working copy, streams changes to the
server and rehydrates from the server when it takes a session. Native tool
output is written on the Worker first and uploaded through the same spool; until
the upload is acknowledged, the agent reads it on the Worker, and a reference
never points into `DATA_DIR` from the Worker's side.

What a Worker's disk holds falls in three classes:

- **Replicas and caches**: acknowledged working copies of session state and
  materialized skill bundles. All of it can be rebuilt from the server, which is
  what lets a Worker restart anywhere and later run as an ephemeral container or
  microVM.
- **The spool**: events, record changes and native output the server has not
  acknowledged yet. A planned restart or replacement drains it first. A Worker
  lost while the server is down loses what its spool held; that is the one crash
  loss this design accepts.
- **Checkouts**: persistent storage. Unpushed commits, uncommitted changes and
  ignored local files exist only there, so a checkout's disk needs the care a
  developer's working copy does, and moving a checkout carries them along.

Skills, agent definitions and prompt assets stay server-owned. A session's
frozen skill layout reaches its Worker as a content-addressed bundle, which the
Worker caches by hash and fetches only when missing.

## Worker protocol

A Worker dials the server; the server never dials a Worker and keeps no list of
Worker addresses. The first transport is local, a Unix socket on a server host
whose permissions the host implementation sets, and TCP with TLS comes with
remote Workers.

The protocol is versioned `major.minor`, separately from the app release. Minor
versions add without breaking either side. On a major mismatch the Worker
finishes the sessions it runs on the version it already speaks, takes no new
ones and is replaced.

**The server trusts no Worker request beyond its placements.** An agent runs on
the Worker's side of the boundary, so it can read the Worker's credential,
connect to the socket itself or read the Worker's memory: whatever the Worker
may do, an agent may do. A Worker may act only for sessions and checkouts placed
on it, hold credential leases only for those sessions, and call app tools only
with the authority each session has today. A compromised agent then gains
nothing beyond what its own Worker already runs.

### Protocol in phase 1

What runs today is protocol `1.10` (`1.0` plus the file methods, `1.2`'s path
methods for checkout reads, `1.3`'s `files.readlink` and inspect `mode` for the
workflows' reads, `1.4`'s watch methods for the worktree watcher, `1.5`'s
lifecycle methods for creating, removing and provisioning checkouts, `1.6`'s
app-tool methods for interactive sessions' app tools, `1.7`'s session-hook
methods for their permission and hook decisions and output artifacts, and
`1.8`'s engine methods for interactive pi and Claude sessions' engines, and
`1.9`'s background-work and skill methods for pi engines' background work and
frozen skills, and `1.10`'s gateway access on `engine.open`), between the server
and the in-process Worker. The code lives in `app/server/src/workerProtocol/`
(the protocol), `worker/` (the Worker's side, which imports no server state) and
`workers/` (the server's side and placement); `workerBoundary.test.ts` keeps
that split. The protocol stays out of `app/shared/`: the web client never speaks
it.

- **Framing.** A connection is a byte stream of frames: two big-endian `u32`s
  (header length, payload length), a UTF-8 JSON header, then the payload. A
  frame's header is capped at 64 KiB and its payload at 1 MiB, checked on the
  length prefix before anything is buffered. A message is not capped: its
  streams travel as numbered `data` frames before the `request` or `response`
  frame that completes it, so only an executor's own parameters (`maxBuffer`,
  `maxChars`, the caller's input) bound what one moves. Anything malformed, out
  of sequence or over a cap is a protocol error that ends the connection, and so
  is a header this side would encode over the cap. Nothing thrown while handling
  a peer's bytes escapes the connection: it ends that connection only, and an
  error other than a protocol error, which is this side's own defect, is logged
  as well.
- **Lossless payloads.** Byte streams (raw stdout, stdin) travel as bytes. Every
  string an executor produced (stdout, stderr, a truncated patch, an error
  message) travels as UTF-16LE, so it arrives code unit for code unit, lone
  surrogates included; UTF-8 is never used for them.
- **Handshake.** The Worker sends `hello` with its Worker id and version. The
  server answers `welcome` on the same major (a higher minor included) or
  `refused`, and closes. A second connection under a connected Worker id is
  refused. A refusal reason quotes the peer's version or Worker id as JSON, cut
  to its first 128 UTF-16 code units with `…` after the closing quote, so a
  refusal stays small however long the `hello`. Requests made before the
  handshake wait for it. Either side may send requests; an unknown method gets a
  typed `unknown_method` error and the connection stays open.
- **Transport.** Phase 1 uses an in-process pair of byte endpoints:
  asynchronous, never re-entrant, holding no handle, so an idle pair never keeps
  a process alive. Tests and dev keep it after phase 2. The server dials the
  in-process Worker at boot and again on the first request after a connection
  ended, on a new connection epoch.
- **Placement.** Every checkout method names a
  `CheckoutLocation { workerId, path }`, and a Worker refuses a location naming
  another Worker id. The Worker id is derived until phase 4 (D2): every checkout
  is placed on the default Worker, `local`. A checkout's side is typed
  (`CheckoutSide`, `workers/placement.ts`), and `checkoutGitOn(side)` and
  `checkoutFilesOn(side)` run on it. They are the only way in: every caller
  names the side of what it holds — its row's or its project's main checkout's
  (`checkoutSideOf`), its session's for a path the session supplied
  (`sessionCheckoutSide`), or its pull-request card's
  (`pullRequestCardCheckout`). No path chooses a side.
- **What stays on the server.** The Knowledge Base, the skills and agent
  libraries, and the app's own tree run git through the server-local executor
  family, `serverRepoGit.ts`. The Knowledge Base _row_, browsed or committed as
  a checkout through the worktree file surfaces, runs its checkout git and reads
  on the server by kind: `checkoutSideOf(row)` answers the server for the row's
  id and the default Worker for every other row, never from a path or a setting.
  The modules that can hold that row take their side from it and are pinned
  symbol by symbol in `workerBoundary.test.ts`, so no KB-row request causes or
  joins Worker work. That includes the watcher: the KB row's tree and git-dir
  watches are native subscriptions on the server (`checkoutWatchOn("server")`),
  which a Worker connection end never touches. The KB's document grant is
  server-side by kind, beside session artifacts, and every served call there
  names its side by type. W3c replaced checkout placement's path rule with this
  typed choice, so checkout git and reads read no setting.
- **Served files keep their path rule.** If KB settings cannot be read,
  served-file placement keeps lexical and observed realpath matches for the last
  successfully resolved root from any KB/settings reader and the default KB root
  local. The owning settings module keeps this history; placement has no
  separate cache. One warning logs per failure episode; a successful settings
  read resets it. Readable settings are authoritative again, even if the
  configured root changed. Settings and KB readers still report their original
  errors. On a cold start, an unknown custom root cannot be recognized for a
  served file while settings are unreadable. This residual concerns served files
  only and is accepted only in phase 1, where the Worker shares the server
  process and account. It MUST be closed before the Worker leaves that process.
- **Known limits of the typed side.**
  - A project registered at the KB root is two rows for one repository: the KB
    row on the server and the project on the Worker. Fetch, watch and upstream
    reads run once per side, while both sides share the repository's one
    `withRepoLock` key, so a KB commit and a project commit serialize.
  - The served-file settings warning names served files: "Knowledge Base
    settings unavailable; keeping known/default KB paths local for served
    files."
  - Residuals the ratchet leaves to review: a pinned symbol that starts deriving
    a KB path from its non-path arguments (R1); a side-bound module passing a
    literal server side for a non-KB checkout, which is more local than RD-W3-1
    allows but cannot reach a Worker (R2); path data carried out through
    externally registered callbacks or broadcast payloads (R3); and a future
    KB-kind served source that sets no side and relies on the served path rule
    (R4). W6 removed the string executors, which closed R1's string-API reach;
    the rest of R1 stays with review.
  - Registry `localPaths` warnings still read the server's `node:fs`
    (Task-1153).
  - The `ls` app tool lists through its session's Worker but expands `~` with
    the server's home (`userHomeDir()`); the in-process Worker shares that
    account, so phase 3 must expand it on the Worker. In a session whose cwd is
    the Knowledge Base, `ls` lists through the default Worker too, as `/commit`
    does.
  - A session whose cwd is the Knowledge Base runs `/commit`, `/push` and `/pr`
    git on the default Worker, as before W6.
  - `sessionCheckoutSide` ignores its session until phase 4.
  - A card's presence read runs on its recorded side; a Worker failure there
    rejects the provider resolution, mutation key or card match that needed it,
    rather than choosing a root (RD-W3-2).
- **Served files.** `/api/files`, document grants and `show_files` read through
  `servedFileAccess.ts`, which calls the file methods `files.stat`,
  `files.realpath`, `files.open`, `files.read` and `files.close`
  (`workerProtocol/fileMethods.ts`). Each names a Worker id, which a Worker
  refuses when it is not its own, before touching the filesystem or its handle
  table. `files.open` says whether to stat the opened descriptor (grants do,
  `/api/files` does not) and answers either a handle or a failure tagged with
  the phase that failed, `open` or `stat`; a filesystem failure is an answer
  carrying its `code` and message, not a protocol error. Handles are bound to
  the connection that opened them: their reads and closes never reach another
  connection, ids are never reused, an open finishing after its connection ended
  is closed at once, and the Worker closes every handle it still holds before
  its quiescence resolves. On connection end, a native open still awaiting a
  descriptor is orphaned and no longer holds file-handler settlement or the
  sweep. The native call is not cancelled: if it later returns a descriptor,
  that descriptor is closed immediately without a stat or registration on either
  the old or replacement connection. Descriptors already returned, including
  their pending stats and reads, still settle and close before quiescence. A
  caller that gives up during an open on a live connection closes the handle
  when it arrives. An open answer that names a valid handle but is otherwise
  malformed (a bad `stat`, or no `stat` when one was asked for) is closed once
  by the client, which then rejects with the malformed answer; an answer naming
  no valid handle rejects the same way, and a handle the Worker did open then
  stays in its table until the connection ends (a known limit). Reads are
  positional and bounded: an answer with more bytes than asked for is a
  malformed answer, fewer is a short read. A stream pulls one chunk of at most 1
  MiB, one `data` frame, only when its consumer has room. Placement keeps a path
  named inside `DATA_DIR` or the Knowledge Base (as named or as its observed
  real path, with the served-file settings fallback above) on the server, which
  reads it with the same `fileReads.ts`; session artifacts are server data by
  kind, whatever their path. Every other path goes to the default Worker as
  named: the server never resolves a requested path to choose its side, since
  following an agent's symlink there would let the server read for the agent
  what the Worker may not. When the Worker fails, the read fails; there is no
  local fallback.
- **Checkout files.** Checkout surfaces read checkout files only through
  `checkoutFileAccess.ts`. Protocol `1.2` adds three path methods beside W2's:
  `files.exists` answers as `existsSync` does and never a failure;
  `files.inspect` answers an entry's kind with `dev`, `ino`, `size` and
  `mtimeNs` as decimal strings from a `bigint` `stat` or `lstat`, signed as Node
  holds them (only `size` is never negative); and `files.readdir` answers names
  in `readdir` order, each with its own directory type, never followed. Each
  names a Worker id, refused before any filesystem call. The side is the
  checkout's typed side, the same as its git's (the server for the Knowledge
  Base row, else the default Worker), never from the path being read. Errors are
  categorized where their origin is known: a **Worker failure** (no answer: the
  connection ended or was refused, a request refused with any code, an unknown
  Worker id, a malformed answer), which the client brands and is never a
  filesystem answer; a **filesystem failure**, marked only for a failure the
  Worker answered (coded or not), an open's failure outcome, or a local
  primitive's rejection carrying a native string `code` and numeric `errno`; and
  the server's own **verdict**, `Invalid file path.`. Anything else propagates.
  A whole-file read follows production's `readFile` on the pinned Bun: it opens
  without a descriptor stat, applies no size limit, and reads 8 MiB requests
  until one comes back short; a capped read is one request for cap + 1 bytes.
  The file is always closed, and when the read and the close both fail, a Worker
  failure wins, then an unclassified error, then the read's filesystem failure,
  then the close's. The path methods hold no handle and take no cancellation: on
  connection end the caller is rejected once the handler settles, as for
  `files.stat`. Whole-file reads use `files.open` with `stat: false` and keep
  the handle rules above. On the dev and test runtime (Node), this means the
  reader does not stop at a file's opening size and reads files over 2 GiB,
  which Node's own `readFile` refuses. Protocol `1.3` adds `files.readlink`, a
  path method answering a symlink's target text as `readlink` decodes it, with
  the same Worker-id refusal; and an optional `mode` on `files.inspect`'s
  answer, from the same `bigint` stat as a decimal string. An answer without
  `mode` still decodes; only a caller asking for it (the commit fingerprint)
  treats its absence as a malformed answer.

  The worktree surfaces read through it: text, raw and tree reads with their
  containment (`worktreeDiff.ts`), comment working sources
  (`worktreeComments.ts`), status's existence check (`worktreeStatus.ts`) and
  worktree document grants. `repoLockKey`'s identity stat and common-dir
  canonicalization take injected reads (`gitFamily.ts`): `gitExec.ts` passes the
  placed ones, `serverRepoGit.ts` local reads marked by the same rule. Each
  surface maps only a filesystem failure or the verdict, exactly where base
  mapped its errors to a value. A public path that aggregates reads (the comment
  re-anchor pass) carries every other checkout-read error to its result: a
  listing rejects, retention counts the checkout failed and deletes nothing, and
  the pass forgets the HEAD it recorded, so the next listing runs it again.
  Roots written before the failing one stay written and are broadcast. Failures
  of the pass that are not checkout reads (git, the database) keep their old
  handling. Recorded exceptions to "no behavior change", with their limits:
  - **E1, FIFOs in a checkout.** With no writer, the open waits on the Worker,
    not the server thread, and a connection end abandons it; the orphaned open
    holds one threadpool slot until a writer appears (as Task-1181). With a
    writer, the positional read answers `ESPIPE` where base read the piped
    bytes; the surfaces map it as any read failure (empty text,
    `File not found.`, no comment source).
  - **E2, runtimes.** The reader follows the pinned Bun's `readFile`, so on Node
    it no longer stats the descriptor, stops at the opening size or refuses
    files over 2 GiB. Bun's own single internal `fstat` after its first 256 KiB
    is not made, so only a failure of that call could differ. `repoLockKey`'s
    identity stat reads only `ENOENT` as absence, as Bun's
    `statSync(…, {throwIfNoEntry: false})` does, and rejects `ENOTDIR` (a
    checkout path at or below a regular file). Node's base answered that path
    with the path itself, so on Node such a `repoLockKey` now rejects. The
    commit workflow's untracked summaries follow the same reader: on Node, a
    file over 2 GiB, which base refused (`could not read: File size …`), is now
    read whole and summarized as `large file (N bytes)`, as Bun's base does.
  - **E3, a ref anchor's post-insert remap.** A Worker failure there stays best
    effort: the comment is returned with its seeded position, no verdict is
    written for that root, and the cleared HEAD guard makes the next listing
    fail closed while the Worker is down.
  - **RD-W3-7.** Any other error in that remap, which only a programming error
    produces, reports the stored comment and then rejects the add; the row is
    kept, so a retry can create a duplicate comment.

  The checkout workflows read through it too, each placed by the checkout root
  its git runs in: the commit workflow's untracked fingerprint (`inspect` with
  `mode`, then `readlink` for a link) and untracked summaries (`inspect`, then
  `readlink` or a whole-file read), read one path at a time in base's order, and
  its operation-in-progress markers (`commitWorkflow.ts`); the merge, sync and
  rebase-repair sequencer probes (`worktreeMerge.ts`, `worktreeSync.ts`,
  `workflow/rebaseRepair.ts`); triage's operation markers
  (`workflow/operationTriage.ts`); and a by-path remote's existence check
  (`worktreeFetch.ts`). Read order, short circuits and git calls are base's; the
  synchronous findings take the awaited marker answer. The fingerprint maps only
  a filesystem failure (to `unreadable`), the summaries likewise (to
  `could not read: …`); every other site maps nothing, as `existsSync` threw
  nothing. `MERGE_HEAD` is probed as before: a linked worktree's `.git` gitfile
  still reads as no merge (Task-1185). The commit message file stays
  server-written (`commitMessageFile.ts`, which `workerBoundary.test.ts` keeps
  free of checkout imports) and is read by the Worker's git through
  `git commit -F`; phase 3 must settle that (Task-1154). Known limits of this
  move:
  - A Worker failure or an unclassified error at a former `existsSync` site
    rejects the operation instead of answering. In a restore
    (`restoreAfterRebaseFailure`, rebase repair's failed or blocked recovery,
    triage's abort and restore) it skips the rest of the restore and leaves the
    sequencer state to the existing recovery paths, as a Worker failure of the
    restore's own git already does.
  - Outer workflow failure handling (cancellation, boot recovery, a prompt
    failure in `workflow/engine.ts` and `workflow/agentExecutor.ts`) is
    unchanged; nothing promises a successful restoration after any error.
  - `reconcileWorktreeMergesOnBoot` stops at the first row whose probe rejects
    and logs it; later rows keep their phase until the next boot.
  - A rejection of the merge's conflict probe or the rebase's in-progress probe
    ends the merge `failed` with that message; whatever git left in the main
    checkout stays, as after a non-conflict merge failure.
  - The summaries read each untracked file whole into memory, including files
    over 256,000 bytes, to report the exact length, as base did.
  - W2's limit for a stuck path call applies to `files.readlink`.

- **Watches.** The worktree watcher subscribes only through
  `checkoutWatchAccess.ts`: `checkoutWatchOn(side)` makes the native
  subscription on the row's side, so every checkout but the KB row is watched by
  the Worker that runs its git. Its reads (`.gitignore` walks, the git dir's
  `HEAD` files, a checkout's presence) go through `checkoutFilesOn(side)`.
  Protocol `1.4` (`workerProtocol/watchMethods.ts`) adds three methods and
  changes no earlier method's meaning, payload or failure shape:
  - `watch.subscribe` and `watch.unsubscribe` go from the server to the Worker
    and name a Worker id, refused when it is not the Worker's own. The server
    allocates the subscription id, a positive integer never reused on its
    connection, and registers it as pending before sending, so `watch.events`
    that precede the answer reach the callback as a live subscription's do. A
    native failure is an answer carrying only its message (parcel's rejections
    carry no `code`), which the watcher classifies as a filesystem failure. The
    Worker, like the server side for the KB row, subscribes natively to the
    root's real path and spells every event under it back under the root as
    asked: macOS FSEvents reports real paths whatever was subscribed (`/var` is
    `/private/var`), and through an alias also spurious directory events. A root
    it cannot resolve is subscribed as asked, so parcel answers its own failure.
  - The outcome of `{}`, an answered failure or `unknown_method` is definite.
    Any other Worker failure on a connection still open leaves it uncertain: the
    server keeps the slot and id and sends `watch.unsubscribe` until absence is
    proven (`{}`), and if that fails too it ends the connection and waits for
    the release. An unsubscribe joins a subscribe still in progress.
  - `watch.events` goes from the Worker to the server and is acknowledged. The
    Worker keeps one FIFO of batches per subscription, with parcel's batch
    boundaries, and has at most one delivery in flight per subscription; on
    acknowledgement the next carries the whole queue, so there is no timer.
    Above 20,000 queued paths the queue collapses into one overflow marker,
    which the watcher handles as a bulk batch for a tree and a full rescan for a
    git dir.
  - The Worker's release owner (`worker/watch.ts`) alone holds native
    subscribes, unsubscribes and live subscriptions; handlers settle on abort.
    On a connection end it stops deliveries, unsubscribes everything it holds,
    orphans subscribes in progress (unsubscribing them once they resolve) and
    retries failed unsubscribes at 5 s doubling to 60 s. Its `watchesReleased`
    resolves once it holds nothing. Only then does the server report each live
    subscription lost (`onLost`) and reject pending ones, so the watcher's cap
    of eight tree subscriptions never counts a slot free while a native
    subscription of it may live. The watcher resubscribes on the new connection
    and rescans in full (see `docs/child-processes.md`, "Watching checkouts").
  - Known limits. While the Worker is down no events arrive, and status and
    changes stay at their last broadcast; scans fail and log, and a Worker
    failure is never read as a missing checkout or an empty ignore walk. This
    outage visibility is accepted for phase 1 only; phase 2 revisits it
    (Task-1153). A native unsubscribe that never settles holds its tree's settle
    chain, as before. An orphaned native subscribe or unsubscribe that never
    settles holds its connection's `watchesReleased`, and so delays loss,
    pending rejections and recovery for every watch on that connection (in phase
    1, every checkout watch) until restart; a cleanup unsubscribe joining such a
    subscribe holds that tree's slot. Git and file requests stay independent of
    all of these.

- **Checkout lifecycle (W5).** Creating, removing and provisioning a checkout,
  and the idle view's existence check, run their filesystem and process work on
  the checkout's Worker through `checkoutLifecycleOn(side)` and
  `checkoutFilesOn(side)` (`checkoutLifecycle.ts`, `workers/lifecycleClient.ts`;
  the Worker's side is `worker/lifecycle.ts`). Protocol `1.5`
  (`workerProtocol/lifecycleMethods.ts`) adds seven server-to-Worker methods and
  changes no earlier method's meaning, payload or failure shape:
  - The methods run base code with its production defaults, and no option
    crosses the wire: `lifecycle.mkdir` is a recursive `mkdirSync`;
    `lifecycle.createDir` is the exclusive create below; `lifecycle.scanResidue`
    is `scanTreeResidue` with the default budget and the Worker's own uid;
    `lifecycle.removeTree` runs `removeManagedTree` without options at stage
    `initial` and `removeAfterReclaim` at `afterReclaim`;
    `lifecycle.discardTree` starts with one plain `rmSync` for a failed create.
    On a permission or not-empty failure (macOS Node can report a read-only
    subdirectory as `ENOTEMPTY`), it restores owner access before retrying with
    `maxRetries: 10, retryDelay: 200` (Node's linear backoff), then repairs
    again on final failure. That failure is an answer (`{failed}`), not a failed
    request. `lifecycle.removeAll` is a forced recursive `rm`;
    `lifecycle.stopProcesses` is below. A filesystem failure is answered with
    its code and message, as `files.*` answers one.
  - Owner-access repair (`restoreOwnerAccess`, shared with managed removal and
    agent temp-tree cleanup) changes directory modes only through no-follow
    descriptors: Linux `O_PATH`, read handles elsewhere. Unprivileged macOS
    cannot automatically reclaim trees containing directories without owner read
    permission (not just mode `000`); it fails closed and reports them left
    intact. Temp-tree cleanup warns and returns false; managed removal answers
    not-removed without claiming unseen residue. The owner must restore read
    permission explicitly and retry. No path-based or unpinned-inode chmod,
    native helper, or dependency is used. Linux and root reclamation are
    unchanged.
  - Path domain. A location names a Worker id, refused (`wrong_worker`) before
    any effect, and a non-empty path used as given: a relative path resolves
    against the Worker process's cwd, as `files.*` and base `node:fs` did. The
    four destructive methods also refuse a path that resolves to `/`
    (`invalid_params`), which no production caller can send. Nothing is
    normalized lexically.
  - Quiescence. The handlers hold nothing across requests and ignore
    cancellation: on a connection end each runs to its last deletion or signal
    and settles before the Worker is quiescent, so the caller's rejection, and
    the release of its repo lock, come after it. A stop's SIGKILL is sent, not
    awaited. The client never retries. Every method but `createDir` is
    idempotent on its target, and recovery is the callers' existing row and git
    state.
  - Exclusive create. A creation's checkout folder is made by
    `lifecycle.createDir` on the checkout's Worker: the leading directories as a
    recursive `mkdirSync`, never the attempt's, then `mkdirSync(path)` alone. It
    answers `{dir: "created"}` when that call made the folder, or
    `{dir: "exists"}` when it failed with `EEXIST`, whatever kind of entry is
    there (a directory, empty or not, a file, a dangling link). Any other
    failure, including an `EEXIST` from a leading directory that is a file, is a
    filesystem failure answered with its code and message. Only `created` makes
    the folder the attempt's (`docs/pull-requests.md`): `exists` refuses the
    create with `'<path>' already exists` before any branch is made, and a
    Worker failure rejects with nothing claimed. No naming probe proves a folder
    free; the create's answer does. The repo lock, the claim and git stay on the
    server, and git calls stay git.
  - Placement. A lifecycle side is a spawned row's `checkoutSideOf(row)` or the
    project's main side, `checkoutSideOf({id: mainWorktreeId(projectId)})`, for
    creation and provisioning. `checkoutLifecycleOn("server")` throws, so the
    Knowledge Base row never reaches a lifecycle method. The repo lock stays on
    the server, and so does the reclaim of foreign-owned residue
    (`containerResidue.ts`), which runs between the two removal stages
    (`removeManagedTreeOn`).
  - Stop authority. Only `removeWorktree` stops processes, naming an active
    spawned row's path under the repo lock, after every refusal of the app's
    own. The Worker chooses the processes, relative to its own pid: descendants
    at least two levels down whose cwd, sampled when the scan finds them, is at
    or below the location's realpath, never an ancestor. Before each signal it
    re-checks only pid and start time. From phase 3 the server runs under its
    own account and could not signal agent processes, while the Worker runs as
    the agent account and parents the engines, and the kernel keeps it from
    signalling the server's. In phase 1 the Worker pid is the server's, so the
    candidates are base's (`docs/child-processes.md`, "Stopping what runs in a
    checkout before removal").
  - Failures. A Worker failure in a moved operation rejects: it is never
    residue, a missing folder, `false`, `unavailable`, a free name or "no
    processes", and removal never finalizes a record or forgets presence on one.
    `project_create` keeps a failure's classification through its step texts
    (`carryCheckoutFailure`); one after the remote repository and the project
    exist fails like a clone failure, and `project_registry` `cloneRepo` with
    `confirm` recovers it. An idle row whose existence check fails is `unknown`
    with the existing warning. Two operations continue past one instead:
    - Naming. In both naming searches a candidate whose folder probe fails is
      not free. When no candidate is free and a probe failed, the search
      rethrows that failure before any claim, add or unchecked random-name
      fallback. Naming probes are raw reads and never write presence.
    - A failed create's discard deletes only the folder and branch the attempt
      created, as Task-1228 made it (`docs/pull-requests.md`). It logs each
      step's failure with path and branch (`existence check`, `worktree remove`,
      `directory removal`, `settle check`, `branch delete`, `branch config`) and
      goes on, and prunes only on a proven absence. The owned branch is
      compare-and-deleted without dereferencing, by `update-ref --no-deref -d`
      at its start commit and then its `branch.<name>` config, unless a worktree
      has it checked out. A branch it keeps (not provably created, checked out,
      or moved) is logged with `kept branch <name>:` and the reason.
  - Known limits. During a Worker failure every moved operation fails closed,
    except naming and the discard steps above (E-W5-1). A create that fails
    after the add, whose discard cannot remove the checkout either, leaves an
    orphan logged as `directory remained after bounded cleanup` with path and
    branch; there is no sweep (E-W5-2). A Worker failure after `createDir` made
    the folder leaves it empty and unclaimed, never discarded; naming then
    counts it as taken. Under Node, removal's `<gitdir>/modules` probe rejects a
    non-`ENOENT` failure, as packaged Bun's base did (E-W5-3). Git calls and
    their failure mappings are unchanged, so a Worker failure of git keeps W2's
    mapping: the naming branch probe reads it as a free branch, and submodule
    init, the discard's git steps, the `project_create` HEAD probe,
    `refreshRemovalBase` and the PR view checkout's reads absorb it as before
    (E-W5-4, Task-1227).
  - Base behavior kept, not fixed. In broker mode, a lock-free git read running
    in the checkout is stopped with it (BB-W5-1). A process whose cwd was
    deleted is never a candidate (BB-W5-2). A managed-clone delete neither stops
    processes nor takes the repo lock (BB-W5-3). The discard's retries never
    retry `EACCES` (BB-W5-4). Two that W5 found are fixed by Task-1228 instead.
    A failed add's discard no longer deletes a pre-existing branch or folder
    (BB-W5-5); two residuals stay: the checked-out guard is not atomic with an
    outsider's checkout, and a symref placed at the owned name is removed by
    name only, its target untouched. Creation refuses a relative
    `worktrees.root` before making any folder, so the Worker's cwd and the main
    checkout can no longer name two different folders (BB-W5-6).
  - Phase 2 (Task-1153) fences these handlers like the others and keeps the
    two-level rule relative to the Worker's pid. A relative projects root
    resolves against the Worker's cwd, so a separate Worker must start in the
    server's cwd, or that root must become absolute. Phase 3 (Task-1154) settles
    the reclaim's container run and its uid, and a `projectsRoot` given with
    `~`, which the server expands against its own home.

- **App tools (W7).** An interactive pi or Claude session's app tools (the
  catalog's `pa` tools) run on the server through the session's Worker. Protocol
  `1.6` (`workerProtocol/appToolMethods.ts`) adds two methods and changes no
  earlier method's meaning, payload or failure shape:
  - `appTools.call` goes from the Worker to the server and names the session,
    the tool, the engine's tool-call id and the arguments, with a call id the
    Worker mints. The server (`workers/appToolHost.ts`) takes the Worker id from
    the connection's admission, never the payload, and refuses a session not
    placed on that Worker (`not_placed`) before any lookup. It then resolves the
    binding the session's harness registered while its engine is live
    (`no_tool_session` without one), which applies that harness's own gate with
    its own text: Claude's unknown and inactive checks, pi's Plan denial (pi
    checks no active set at call time). The answer is the tool's result as JSON;
    a tool's failure is the call's failure, its message as text. Claude calls
    also carry a nonempty `queryEpoch`, captured by the calling engine. Its live
    session requires that epoch and refuses stale, closing, pending-Stop or
    quarantined epochs synchronously before tool execution. pi omits the field.
    This execution-time check also fences MCP calls that passed a native hook
    before Stop but reached the server afterward.
  - The host strips `ToolResult.cardPayload` before encoding an answer or
    progress partial. Only a final payload goes to the session binding, keyed by
    the engine's tool-call id. Over 256 KiB (UTF-8), the host drops it and logs
    only the tool name and size. The payload is for rendering only and never
    crosses into model content or metadata. See
    [tool card bodies](session-loading.md#tool-card-bodies) for viewer delivery.
  - `appTools.progress` goes from the server to the Worker with one partial,
    sent only when the engine asked for progress (pi's `onUpdate`, a Claude
    `progressToken`). The Worker hands it to the waiting call synchronously, so
    every partial reaches the engine, in order, before the call's answer.
  - Aborting the engine's signal (pi's, or an MCP `notifications/cancelled`) is
    the protocol's `cancel`, which aborts the tool's `ctx.signal`; the tool's
    own outcome still settles the call.
  - Only catalog app tools cross. pi's `find_tools`, which changes the engine's
    active set inside its execute window, and pi's background `bash` and
    `monitor`, which are native tools, execute in the engine with the gate
    applied there. One-shot runs and task intake execute their tools directly on
    the server.
  - Known limits: a result's `details` reach the engine in their JSON form,
    which is what the transcript already stores; a call whose signal is aborted
    before it is sent is withdrawn without running the tool; a binding closes
    over the live session's objects, which phase 2 replaces when engines leave
    the server process.

- **Session hooks (W8).** An interactive session's permission and hook callbacks
  run with its engine; where one reads the session's live state, writes the
  server's stores or settles the server's bookkeeping, it asks the server
  through the session's Worker. Protocol `1.7`
  (`workerProtocol/sessionHookMethods.ts`) adds five Worker → server methods and
  changes no earlier method's meaning, payload or failure shape:
  - `sessionHooks.canUseTool` answers Claude's permission verdict from the
    session's tool allowlist and live mode, with today's texts (Plan's app-tool
    and native refusals, "Tool X is not enabled for this session."). The engine
    keeps its own input on an allow.
  - `sessionHooks.preToolUse` answers Claude's `PreToolUse` decision: Plan's
    refusal of a mutating native against the live mode first, then the calling
    query epoch's admission fence for every tool, then background admission of
    `Bash` with `run_in_background` and of `Monitor`, with the job's context on
    an admitted launch. Stale, closing, pending-Stop and quarantined epochs
    cannot start tools. Background admission rechecks after its asynchronous
    reservation and releases a refused, unexecuted launch. Stop/task lifecycle
    reconciliation remains available so existing work can finish. Read hooks
    recheck admission after their asynchronous file metadata preparation too.
  - `sessionHooks.stop` and `sessionHooks.postCompact` carry Claude's `Stop`
    tasks and compact summary; each answers `{}` only once the server has run
    the session's reconciliation or recorded the summary, and the hook waits for
    that answer.
  - `sessionHooks.persistOutput` serves both harnesses (Claude's `PostToolUse`,
    pi's `tool_result`): when output is elided, the server writes the full
    output as a session artifact and answers its path and URL. A vendor
    full-output file, named explicitly or in the output text, is streamed from
    the session's Worker (`files.open`), one read piece in memory at a time,
    never read on the server; any failure writes the output text instead.
  - The decoder refuses a session id that is not one artifact-safe path segment
    (empty, `/`, `\`, `.` or `..`) as `invalid_params` before any lookup or
    effect. The server (`workers/sessionHookHost.ts`) then takes the Worker id
    from the connection's admission and refuses a session not placed on that
    Worker (`not_placed`). The four Claude methods apply the binding the session
    registered while live (`no_session_hooks` without one; the newest
    registration serves, and a disposer removes only its own); a binding's error
    reaches the hook with its message. Requests carry the query's epoch key, so
    a late hook from an ended query is attributed to its own epoch.
  - The engine's own policy stays with it and moved with it in W9/W10: the
    `Read` window (a `stat` relative to the engine's cwd), output bounding and
    the artifact notice, and the Bash failure guidance. One-shot runs, the
    standalone `/compact` query (no tools, its own summary capture) and pi's
    background `bash`/`monitor` shadows, whose admission runs inside their own
    `execute`, send no session-hook request.
  - Known limits: a hook whose connection ends mid-request rejects, as a
    throwing hook does today; a binding closes over the live session's objects,
    which phase 2 replaces.

- **pi engine construction (W9b-1).** The Worker's pi engine factory calls the
  opener (W9b-2, below). `openPiEngine(spec, ctx)` (`piSdk/piEngineHost.ts`) is
  the only production code that creates or opens an interactive pi session;
  one-shot runs keep their own (`oneShot.ts`).
  - The `PiEngineOpenSpec` is JSON: the transcript (`new` with its cwd, `open`
    with its file, expected id and checked cwd, `fork` with the parent's file
    and id, pi's entry, the position and the app log's origin entry), the
    account, the model as `{ provider, id }` (resolved in that account's own
    registry), thinking level, the start records, persona options, integration
    gates and compaction window the server resolved (W9c-1, below), the
    Build/Plan mode, and the `staged` and `canonicalize` flags. The answer is a
    `PiEngineHandle` and a JSON `PiEngineOpenInfo` (id, file, cwd, notices).
    `piStore` holds only these; the server keeps its own state (modes, app-tool
    bindings, scope claims, enterprise and ownership checks) and drives the
    engine's tools by command: `setToolMode`, `setIntegrationGates`,
    `commitStaged({ mode, integrationGates })` once an account swap commits,
    `discard` for a refused open, and `submit`'s `userTurnIdleMs`, on which the
    engine prunes cold tool loads before calling pi.
  - The `PiEngineHostContext` is host wiring and never crosses: `childEnv()` is
    the base environment of pi's shell children (foreground `bash` and
    background launches; pi's bin dir is added on top), `appToolExecutor` routes
    the session's app tools, `models` is the model port and `persistOutput`
    stores an elided native result's full output (W9c-1). The Worker's pi
    factory passes its own child env (the isolation boundary's) and its
    `appTools.call`, which waits for the engine's items first (W9b-2).
  - App tools see the transcript only through the handle's
    `toolSessionManager()`. The server's binding keeps the routed call's order,
    gate → `onExecute` → execute: its `onExecute` notes the use on the engine
    (`markToolUsed`), so a Plan denial never counts as a use and a failed run
    still does.
  - The opener reads no server state. Since W9c-2 (below) skills and background
    work reach the server only through the engine's Worker, and its imports are
    pure or the engine's own: `../config.ts`, `../mcp/tool.ts`,
    `../tools/toolPolicy.ts`, `../agents/agentDefinitionPolicy.ts`,
    `../sessionStorage.ts`, `./options.ts`, `./backgroundWorkExecutor.ts`,
    `./sessionOpen.ts`, `./forkOrigin.ts`, `./agentToolAdapter.ts`,
    `./compactionWindow.ts`, `./toolActivation.ts`, `./toolPayloadProbe.ts` and
    `./piEngine.ts`. `harnessBoundary.test.ts` ("the pi engine opener reaches
    only the pinned server modules") pins the list, and its companion pins that
    `./options.ts` and `./backgroundWorkExecutor.ts` import neither the
    supervisor, the background-work store, output capture nor the skill library
    and materializer; a new reach is a plan change.

- **pi engine start resolution (W9c-1).** Everything the server owns that the
  engine reads at open is resolved before the open, into the spec, by
  `resolvePiEngineStart` (`piSdk/piEngineStart.ts`); the engine reads no
  settings, session record or frozen row.
  - Spec fields: `start` (prompt conditions, skill names and agent definition: a
    reopen's stored records, a new session's or fork's computed ones), `persona`
    (the persona's prompt and tool policy), `compactionWindow` (a reopen's
    stored window), `compactionSummaryTokenCap` (the Models setting,
    `docs/compaction-window.md` "Summary budget") and `integrationGates` (the
    gates at resolution, read last).
  - Freeze after open. A new session or fork freezes exactly its spec's `start`
    under the id the open minted, after a successful open and before `track`. A
    refused open or a failed freeze is undone (`discardRefused`): the id's tool
    groups, the engine and the transcript it created (a fork keeps its parent's
    file) and the skills row.
  - The model port. The opener and a hosted `setModel` resolve models and
    runtimes only through the host context's `PiModelPort` (`runtime`,
    `findForProfile`, `find`), which the composition root wires to `models.ts`.
    It is the seam the credential gateway (phase 2) replaces; no secret crosses
    the wire.
  - Integration gates are a command. The engine's tool activation applies the
    gates it was handed and subscribes to nothing; `piStore` subscribes once and
    sends `setIntegrationGates(current)` to every live engine, each failure
    caught on its own. Open-to-live catch-up: `acquireNew`, the shared open of
    `acquireExisting` (every owner of a deduplicated open waits) and
    `forkSession` compare the spec's gates with the current ones in the
    synchronous span `track` returns in, and await the command when they differ,
    so a flip lands either before the comparison or with the session already
    live. A failed catch-up evicts the session and rethrows. A staged
    replacement is sent nothing; its `commitStaged` carries the gates and mode
    read in the commit's own span.
  - The compaction summary cap travels the same way: `piStore` sends
    `setCompactionSummaryTokenCap(current)` on every Models settings write, the
    same catch-up compares the spec's cap, and `commitStaged` carries it.
  - Mirrored tools. pi's `state` item carries the activation's tool state as
    JSON (native-loaded, used, usable and active names, load events, whether
    `find_tools` is present); the definition sizes cross once, in the open's
    snapshot. The handle's `toolLoading()` and `toolExposure()` build from that
    mirror exactly as the engine does, so loaded (native) and active stay apart.
    `piStore` registers the Tools inspector against the handle in `track` and in
    the staged commit, and drops it with the session's app tools; the activation
    registers nothing.
  - No protocol change: the gates command is an `engine.command`, and the tool
    state rides the existing `state` item and snapshot.
  - Known limits: the engine still holds the catalog's tool objects for their
    static fields (JSON tool descriptors are phase-2 packaging); the model port
    is in-process wiring until the credential gateway's pi route (phase 2); the
    tool state is rebuilt for every `state` item.

- **pi engine host (W9b-2).** An interactive pi engine runs on the session's
  Worker, and the server drives it through protocol `1.8`
  (`workerProtocol/engineMethods.ts`), which adds four methods keyed by harness
  and changes no earlier method's meaning, payload or failure shape:
  - `engine.open { engineId, harness, spec }` opens an engine through the
    factory the composition root injected for that harness
    (`startWorker({ engines })`; `worker/` imports no engine folder). It answers
    the engine's JSON info, a snapshot and the `seq` of the last item before the
    answer. The server assigns every engine id, unique in its process, and
    registers it before the request goes out, so items that precede the answer
    are held and applied after the snapshot. A harness without a factory answers
    `unknown_harness`; an id the Worker holds, or is still opening, answers
    `engine_id_taken`. Since `1.10` a leased open also carries
    `gateway { baseUrl, leaseToken }` (see "Credentials"), and an unleased one
    has no `gateway` key. The Worker refuses as `INVALID_PARAMS` a base URL
    other than `http://127.0.0.1:<port>`, a lease token that is not three
    base64url segments or is longer than 1024 characters, and any other key. It
    hands the field to the factory as `host.gateway`. The field belongs to no
    harness; the Claude and pi factories each route their engine through it (see
    "Credentials").
  - `engine.command { engineId, commandId, command, args }` runs one
    harness-defined command. It answers `{ seq, result }`, or, when the engine's
    command failed, `{ seq, failed, code? }` with the message as text; only a
    request the Worker cannot serve (an engine it does not hold: `engine_gone`;
    malformed parameters) fails as a protocol error, without a `seq`. The server
    settles a result or a failure only once it applied every item up to that
    `seq`, so a read after awaiting a command sees its effect. The Worker hands
    each command to its engine in the span that received it, so an engine's
    commands start in arrival order and a long turn holds back none of them.
  - `engine.events { engineId, items }` (Worker → server) carries an engine's
    items, each with a positive, increasing `seq` and a harness-defined `kind`.
    One delivery per engine is in flight; the next follows the server's `{}`,
    sent once the items are applied. A delivery for an engine the connection did
    not open answers `engine_gone`. An engine's app-tool call, and each of
    Claude's four session-hook calls the engine host offers
    (`sessionHooks.canUseTool`, `preToolUse`, `stop`, `postCompact`), waits
    until every item the engine emitted before the call is acknowledged, so the
    server's mirror holds what the engine wrote before the tool or hook runs.
  - `engine.dispose { engineId, discard? }` removes the engine, deleting its
    file with `discard`; an engine still opening is disposed when its factory
    returns.
  - The internal
    [Antigravity ACP pilot](agent-harnesses.md#antigravity-acp-pilot-client)
    uses these same methods on the shared in-process Worker without a lease. Its
    internal composition registers a dispatcher with no default account. Each
    open lends a bound account factory once, on a live connection. Only
    synthetic tests use this composition; server boot does not load it. The
    adoption-only broker host runs the native pipes through the existing spawn
    broker, not a second Worker or a server fork. Its private close command
    waits for native cleanup. The caller still removes the channel if quiet is
    unconfirmed, and the owner retires the view. Connection loss alone is not a
    quiet receipt. The persistent pilot owner checks the saved first binding and
    local profile on the server side. Binding provenance, cancellation and
    admission checks do not travel in the Worker payload.
  - pi's items (`piSdk/piEngineHosted.ts`): `event`, each engine event after the
    engine's own policy; `disposition`, what the engine did with a `submit` or
    `continueFailedTurn`, before pi's first event of it; and `state`, after
    every command, success or failure, before its answer. `event` and `state`
    carry the handle's state when it changed and the transcript entries appended
    since the last item (all of them, `reset`, after the file was replaced). The
    engine reconciles a submit on its own streaming state: it steers exactly
    when it streams, so a steer that found it idle runs as a prompt and reports
    `"started"`, and an idle engine refuses a `steerOnly` steer
    (`steer_not_taken`) without calling pi. A continuation reports `"started"`
    only once its transcript write succeeded.
  - The production `PiEngineHandle` is the server's remote handle
    (`piSdk/remotePiEngine.ts`): every synchronous read answers from the mirror
    the items keep, each item applied before listeners see it, and every command
    is an `engine.command`. `markToolUsed` is sent without waiting, ahead of any
    later command. The model crosses as `{ provider, id }`.
  - Connection end. The Worker disposes every engine it holds, including one
    whose factory returns after the end, which is never registered. The server
    rejects the engines' pending and later commands with `engine_gone` and ends
    their live sessions as an eviction does (`piStore.onEngineLost`): a running
    turn is closed through `closeForTeardown`, the session is not deleted, and
    the next acquisition opens it again on a new connection epoch.
  - Test seams: `nativePiSessionForTests` and `piToolActivationForTests` resolve
    a remote handle to the local handle the in-process Worker hosts for it;
    `syncPiEngineMirrorForTests` brings its mirror up to date after a suite
    wrote to pi natively, through that in-process link only: no engine command
    or protocol method reaches it.
  - Known limits: events cross as JSON, so a tool result's non-JSON `details`
    arrive in JSON form, as for app tools (W7); the transcript is held twice, in
    the engine and in the server's mirror; a `message_update` carries pi's whole
    partial message.

- **pi background work and skills (W9c-2).** A pi engine's background `bash` and
  `monitor` work executes on the engine's Worker, and its frozen skills are
  materialized by the server, both through protocol `1.9`
  (`workerProtocol/backgroundWorkMethods.ts`, `skillMethods.ts`), which adds
  nine methods and changes no earlier method's meaning, payload or failure
  shape. The server keeps admission, the row, Stop and output evidence; the
  Worker's table (`worker/backgroundWork.ts`) knows no harness and runs what an
  engine hands it (`piSdk/backgroundWorkExecutor.ts`).
  - `backgroundWork.admit` (Worker → server) carries the tool's admission and a
    launch key the Worker minted, its runner reserved under that key until the
    answer settles. The server admits through the supervisor (so
    `admitBackgroundWork` stays the only creation path) and, for a new item,
    launches it in the same span: the `host-process` port, registered at the
    first admission, sends `backgroundWork.launch { launchKey, request }` on the
    asking connection. The answer is today's admission outcome (denied with its
    message, or the row's id, state, reuse, intent and launch summary), from
    which the tool builds today's texts.
  - `backgroundWork.stop` and `backgroundWork.stopAll` (server → Worker) go to
    the owner's Worker by placement. They act only on items the table holds for
    the named owner (Stop-all only on the ids it reserved) and answer once each
    item's work is done and its reports have settled, so an item's output
    evidence always precedes its Stop answer. Today's texts answer a launch
    without its reservation and a Stop of an item not held for that owner.
  - Four item reports (Worker → server): `activity`, `rateExceeded`, `output`
    (`{ file }` or `{ writeFailed }`, with the head cap's `originalBytes` and
    `truncated`) and `completed`. One item's reports go out in order, each after
    the previous answer, the first only once its admission was answered, so the
    row is running before any report lands; a failed report is logged and
    dropped. The server copies an output file from the Worker through
    `files.open` (`workers/copyFromWorker.ts`) and captures it there, where the
    artifact store lives; an unreadable file is `output-path-unavailable`.
  - `skills.materialize { names }` (Worker → server) materializes a frozen skill
    set into its content-addressed runtime before every loader reload; the spec
    carries that runtime's `skillsDir`, which the server resolves. A set it
    cannot materialize fails `skills_unavailable` with the materializer's
    message, which option construction surfaces as before.
  - Refusals, before any effect: an admission for a session, or a report for an
    item, not placed on the asking Worker (or not a `host-process` row) fails
    `not_placed`; a malformed request fails `invalid_params`.
  - Connection end. The table stops every held item and drops every reservation;
    their reports are lost with the connection, and the supervisor's deadline
    and Stop paths settle the rows as they do for any unanswered backend.
  - Test seams: `inProcessBackgroundWorkForTests` admits through the current
    in-process Worker; `backgroundWorkCallsServedForTests` and
    `skillMaterializationsServedForTests` count what the server served.
  - Known limits: an in-process transport fault mid-request is not modelled
    beyond the connection's end; a report lost with the connection leaves the
    row to its deadline; output crosses twice (written on the Worker, copied to
    the server).

- **Claude engine host (W10).** A live Claude session's queries run on its
  Worker as `claude-sdk` engines over the same `1.8` methods, with no new method
  or payload shape. One engine is one query epoch: an interactive turn's query
  or a standalone `/compact`. The session stays the server-side driver of its
  turns, records and native transcript (D1); one-shot runs and the usage probe
  keep their server-side queries.
  - `openHostedClaudeQuery` (`claudeSdk/remoteClaudeQuery.ts`) is the only
    opener of a live query. Its spec is `claudeQueryOpenSpec`'s JSON: the
    options, the tool policy, and the child environment as a profile's
    non-secret config directory and the variables the server sets, never a
    credential. The factory (`claudeSdk/claudeEngineHosted.ts`) binds what is
    not JSON: the abort controller, the environment over the Worker's
    `childEnv()`, the permission and hook callbacks over `sessionHooks.*`, and
    the session's `pa` tool server.
  - In phase 1 the factory resolves the session's SDK seam and tool server from
    an in-process binding the session registers by id; an open for a session
    with none fails, and never reaches the real SDK. The tool server stays
    server-built and query-local; each engine binds it to its own
    `appTools.call` with the captured query epoch when it starts, and the ending
    engine releases it. A successor query gets a fresh MCP endpoint, never the
    old CLI's connection.
  - The server awaits the open before it writes any epoch state; a Stop or a
    racing turn that lands meanwhile discards the engine and its temp tree.
  - Commands: `start`, `input` and `inputEnd` (the prompt), `close`, `abort`,
    and each optional query control the open's info names (`interrupt`,
    `setModel`, `getContextUsage`, …); the handle has exactly those controls.
    Items: `message` per SDK message, then `end` or `failed`, and
    `compactSummary` for `/compact`'s captured summary.
  - The engine pulls nothing before `start`, which the handle sends when the
    session first iterates it, so no item precedes the open's answer. Applying
    an item queues it for the session's iterator and never waits for the
    consumer, so the hook and tool ordering above holds from the first item.
  - `close` closes the SDK query at most once and keeps the stream: the session
    sees the query end on its own terminal item, and the engine is disposed once
    every command sent before has its answer. A dispose before the terminal item
    is forced: the prompt ends, then the query closes and aborts.
  - Known limits: the controls are fixed at open; JSON drops `undefined`
    arguments and keys; a command after the engine ended rejects with the
    engine-gone text; a connection end fails the stream with "The Worker
    connection ended."; the seam and the tool server cross in-process, by
    session id, until phase 2 packages them.

- **Checkout presence (W3d).** Whether a session's checkout exists is a Worker
  answer (`files.exists`), held in `worktrees/checkoutPresence.ts`. Protocol and
  wire shapes are unchanged.
  - Key universe. One entry per `checkoutSideKey(side)` and path: active spawned
    rows and the main checkout's candidate paths and resolved root, each on its
    registry side. The Knowledge Base row never resolves to a checkout here, so
    it never reaches a Worker; a checkout inside `DATA_DIR` is an ordinary
    checkout and is probed on its Worker.
  - Views read the cache synchronously (`presenceNow`): the session list's
    `worktreeMissing`, session state, the interactive prompt pre-check
    (`guardMissingWorktree`) and the watcher's viewer gate. A read answers the
    last verified answer at once and queues one background probe, at most eight
    running, coalescing onto a queued or running one. Never-verified is
    `unverified`, which is not missing.
  - Notification. A changed answer notifies its key; the hub rebroadcasts the
    list and resends state to resident engines and detached viewers that read
    it, with no further read. A resolved main root answered absent is dropped
    and notifies `main:<projectId>`, so its readers rebuild, which starts the
    candidate rescan; the rescan notifies again when its answer changes.
    Worktree watch events (W4) never answer presence.
  - Acting paths decide from their OWN answer: a Worker check requested after
    the caller started. Two kinds:
    - Run decisions: the run door, provider turns, the recovery continuation and
      host commands (`/commit`, `/push`, `/pr`, `/compact`, queued). They start
      no engine and read no cwd, so they compare no edge; the run lease taken
      before the check keeps the worktree's removal out. The door refuses a DB
      verdict synchronously before its lease and decides presence after lease
      and admission.
    - Constructions: every engine open, rename, fork and creation with an edge.
      Each compares the checked edge in the continuation the check resumed in
      and consumes it with no yield (`withCheckedCheckout`); three consecutive
      changed edges refuse with "the session's worktree changed while opening;
      try again". An explicit creation target is checked once and not compared.
    - Acknowledge records only the edge it checked. The shared resolver
      (`resolveUsableWorktree`, used by creation context, spawn and handoff)
      checks the id it was given.
  - Exemptions, with no Worker call: a session with no edge; a DB verdict
    (removed or inactive row, unknown project); the main checkout's cached "no
    repository" within its 60 s TTL. Run decisions also exempt non-coding
    personas, decided before any contact. A construction with an edge checks
    whatever the persona.
  - Store errors. The run decisions' store reads stay synchronous, apart from
    the awaited Worker check, and keep base's handling: the door, provider
    turns, recovery and the connection's host commands fail open on a store
    error and log it; a queued command's store error throws out of the drain. A
    Worker failure is never a store error.
  - Main candidate. A cold main scans `localPaths` on the Worker in base's
    candidate order (existence, then realpath), then makes one final
    `files.exists` call on the chosen path. False there is `none`
    (`missing-absent`), a Worker failure propagates, and the call adds no
    presence key. A realpath filesystem error on a present folder keeps the
    chosen path. A resolved root is re-checked by presence and dropped when
    absent, after which readers see `unverified` until the rescan answers. "No
    repository" stays cached for 60 s with no Worker request, then rescans;
    project edits and `invalidateMainRepo` forget every key the project read.
  - Stable root (D15). Once a resolve is cached, the synchronous main path is
    its git root, for a nested `localPath` too. A commit moving the stamp and
    TTL expiry leave it unchanged; only a drop or a newer async resolve replaces
    it.
  - Lifecycle. Creating a worktree seeds it present; removal forgets it, and a
    probe answering later writes nothing.
  - Outage. A Worker failure (a coded refusal, a malformed answer, the
    connection ending) is never an answer: views keep the last answer and log
    once, and an acting path rejects with the branded failure. There is no
    filesystem, lexical or app-CWD fallback, and no retry of a main generation.
  - Latency ("own" is one Worker round trip, +RTT, requested by the caller):

    | Caller                                            | Base                                      | After W3d                                                                                       |
    | ------------------------------------------------- | ----------------------------------------- | ----------------------------------------------------------------------------------------------- |
    | Session list `worktreeMissing`, session banner    | Stat at each build                        | The first build after a change shows the old answer and probes; the fix follows +RTT +25–250 ms |
    | Cold start, after a project edit                  | Correct in the first payload              | No missing flag until the first probes answer                                                   |
    | Interactive prompt pre-check, watcher viewer gate | Exact                                     | Cache; the door still decides from its own check                                                |
    | Run door, provider turn, recovery, host commands  | Exact                                     | Own, +RTT per coding run start or command                                                       |
    | Engine construction with an edge                  | Exact                                     | Own, +RTT per non-resident open, rename, fork or creation; a cold main adds the final call      |
    | Creation context, spawn, handoff, acknowledge     | Exact                                     | Own, +RTT                                                                                       |
    | Newly created spawned worktree                    | Present at once                           | Present at once (seeded)                                                                        |
    | Main path after a commit or TTL expiry, nested    | Subdirectory until the next async resolve | Root (D15)                                                                                      |
    | Main candidate change                             | Next synchronous call                     | First read shows the old state; corrected after +RTT and the debounce                           |
    | Main "no repository" verdict                      | Cached 60 s                               | Cached 60 s                                                                                     |

  - Known limits. E-W3d-1: the cached rows above are not exact. E-W3d-2: a
    nested `localPath` gets the git root once resolved. E-W3d-3: during a Worker
    outage, coding runs, provider turns and host commands with an edge,
    constructions with an edge, spawns, handoffs and acknowledgements with a
    target, and main-row resolution refuse with the Worker error where base
    failed open or stat locally; flags freeze at the last verified answer
    (Task-1153). E-W3d-4: the +RTT above. E-W3d-5: a construction relinked
    during three consecutive checks refuses with the retryable error above.

- **Executors.** Both families share one implementation (`gitFamily.ts`) over a
  runner that only starts the process: one read fan-out bound of six, one repo
  lock map, one execution counter and one error class. The fan-out bound and the
  counting stay on the server in phase 1.
- **No rejection before quiescence.** The Worker runs git through the spawn
  broker with an exit receipt: the broker answers only once it has seen the
  child's actual exit, and a child still running 2 s after SIGTERM gets SIGKILL.
  When a connection ends, a request the Worker received is rejected only after
  the Worker reports that everything it started has settled, so a caller never
  releases its repo lock beside a running git child. For file methods this means
  handler settlement plus the completed handle sweep, excluding native opens
  orphaned before returning a descriptor as described above. Those uncancellable
  opens retain only their pending native operation and late-close owner, not
  other handles or unrelated requests. A FIFO substituted between stat and open
  can still block that native operation until a writer arrives, as before. Git's
  exit-receipt requirement is unchanged. Processes git itself starts (hooks,
  ssh) are not covered, as they are not when a caller cancels. Watch handlers
  settle on abort, so quiescence never waits for a native watch operation; the
  watch release is separate (`watchesReleased`) and holds no git or file
  request. In-process, the server observes the Worker's quiescence and watch
  release directly; phase 2's plan must replace both with fencing for a Worker
  in another process.
- **Failure and restart: broker death.** A dead broker cannot report its child's
  exit. A request with the exit receipt then answers only once the broker's
  whole process group has exited: signal 0 to the group finds no member (ESRCH),
  or a complete `/proc` scan proves every member has exited. A zombie leader
  alone is not proof: the scan reads its `/proc/<pid>/task` entries and then
  requires a still-dead leader with `num_threads=1`. This final count prevents a
  task born during enumeration from being missed. Unreadable, missing or
  malformed task data fails closed until a later scan or probe. Any other
  uncertain answer, an unreadable `/proc` included, counts as members remaining.
  Where there is no `/proc` (macOS) only the signal-0 probe decides: a zombie
  member keeps the group until it is reaped, which `launchd` does at once for
  the dead broker's orphans, and macOS has no Linux-style zombie leader with
  live threads. The guarantee stays the immediate git child's exit; waiting for
  the group is only how a dead broker's child is observed. A group member in
  uninterruptible sleep, including a sibling request's child or a git hook, may
  therefore hold that call, its repo lock and the Worker's quiescence
  indefinitely. This fails closed, like a child in uninterruptible sleep on any
  cancel, and logs one warning at 10 s naming the group and its survivors'
  process or thread states. Synchronous scans start after a 20 ms grace and run
  at most once per second; the warning uses the latest scan under that same
  limit. There is no release deadline. Requests without the receipt fail at
  once, as before.
- **Decisions kept for phase 1.** Engine transcripts and records keep their
  current write path; streaming them over the protocol comes in phase 2 (D1).
  The Worker id is derived, with no worktree-row column (D2).
  `/api/workers/<id>/files` arrives in phase 4 (D3).

### Enrollment and identity

The operator adds a Worker in Settings, choosing its Worker id, and gets a
one-time, short-lived code. Run as the Worker, the Worker's enroll command
exchanges the code for the Worker's credential, stored in the Worker's config
directory with mode 0600. Revoking a Worker in Settings ends its credential and
every lease it holds. Revocation and server-side scoping are the defense, not
the secrecy of that file.

A Worker id is short and readable, unique, and never changes or gets reused. It
is not the machine's hostname: moving a Worker to new hardware re-enrolls the
same Worker under the same id with a fresh credential. The display name is
separate and free to change.

### Device pairing

Browsers and apps pair the way Workers enroll. A new device gets a one-time
code, shown on a device that is already paired or printed by a server command,
and exchanges it for its own credential: an HttpOnly cookie in a browser, the
Keychain in the macOS app. Each device can be revoked in Settings. There is no
shared auth token, and the served web shell carries none: anything that can
reach the server's port, a Worker on the same host included, gets nothing from
fetching a page.

A cookie is ambient: the browser attaches it to requests that other pages start,
and cookies are not scoped by port. So a cookie-authenticated request, the
WebSocket upgrade included, is accepted only from the exact origins the operator
configured, never from any loopback origin or any port of the server's hostname
as today's origin check allows, and a mutation also carries a CSRF token tied to
the device's session. A malicious page served by an agent's dev server on the
same host, on another port, gets nothing.

## Credentials

Each credential profile has exactly one refresher at a time. An OAuth refresh
usually rotates the refresh token, so a second holder refreshing on its own
would invalidate the first. Today that holds only because every holder shares
one directory on one disk: the Claude CLI refreshes `.credentials.json` under
its `CLAUDE_CONFIG_DIR`, pi refreshes the profile's `auth.json`.

The target is the **credential gateway**. Engines send their model requests to
it with a lease token instead of a credential; the gateway checks the lease and
forwards the request with the real one. It owns the live tokens and is their
only refresher. The server keeps profile metadata, account routing and the login
flows, and hands freshly obtained tokens to the gateway; its own one-shot runs
and usage queries go through the gateway too. Engines hold no refresh token, so
the number of Workers and machines never changes the refresh story, and an agent
can read no model credential at all.

The server pushes leases and revocations to the gateway, which keeps them and
checks lease tokens locally. Model requests therefore keep working while the
server restarts, and a revocation takes effect as soon as the push arrives. A
live account switch ends one lease and grants another inside the gateway.

The gateway runs centrally, on the server's host, as its own long-lived service
on the server's side of the boundary; remote Workers reach it over TLS. A
gateway on every Worker host would put model credentials on each of those
machines. The package proxy lives in the same service, so builds keep working
through server deploys and remote Workers reach registries the same way. Its
public trust material lives outside `DATA_DIR`, where Workers can read it.
[ADR-0005](adr/0005-gateway-edge-and-vault.md) makes the gateway a service of
its own, not bound to the server's host, split into an edge and a vault that
meet at one port (`gateway/vaultPort.ts`).

The Task-1321 spike showed both engines running on subscription credentials
through a custom endpoint with a placeholder bearer (ADR-0004), so the gateway
ships in phase 2, on the server's host. Its same-host form:

- Engines reach it over loopback HTTP. One listener serves every upstream,
  selected by path prefix: `/anthropic` for Claude Messages and token counts,
  `/chatgpt` for Codex responses, `/compat` for each OpenAI-compatible account's
  chat completions. A prefix allows only the exact method and path its engine
  sends, with no path normalisation; `/compat` allows only
  `POST <base path>/chat/completions`, under the base path of the lease's
  account, and for a server lease also `GET <base path>/models` (model
  discovery, Task-1610). A server lease also reaches `/anthropic`'s
  `GET /api/oauth/usage` and `GET /v1/models` (its query forwarded unchanged)
  and `/chatgpt`'s usage routes, which no engine lease does:
  `GET /backend-api/wham/usage`,
  `GET /backend-api/wham/rate-limit-reset-credits` and the irreversible
  `POST /backend-api/wham/rate-limit-reset-credits/consume`.
- A lease token is JWT-shaped,
  `base64url(header).base64url(payload).base64url(secret)`, because pi's
  `openai-codex` provider accepts only a JWT that carries a ChatGPT account id.
  The payload names the lease and a placeholder account, `pandeck-gateway`. The
  32-byte secret is the capability. The gateway keeps only its SHA-256 and
  answers with the lease's own profile binding, so a request never names its
  profile.
- Bytes pass through unchanged. The gateway never decodes a compressed body,
  streams SSE as it arrives and lets a client that stops reading hold the
  upstream back. The one exception is a `/compat` error answer (below). It
  replaces only the credential headers, Claude's `Authorization`, Codex's
  `Authorization` and `ChatGPT-Account-Id`, and a compatible account's
  `Authorization` (`Bearer` and its key) and `Accept-Encoding` (always
  `identity`), and strips `Set-Cookie` on the way back. pi talks SSE; the
  gateway refuses WebSocket upgrades.
- `/compat` serves only a live engine or server lease on an OpenAI-compatible
  profile, with that profile's own pushed pair; it refuses a Claude or Codex
  lease, and `/anthropic` and `/chatgpt` refuse a compatible one. It forwards
  over http or https as the pushed base URL says, with the pushed key and never
  a token file. Nothing renews a compatible profile: an upstream 401 on
  `/compat` keeps its status.
- **Edge-owned compatible accounts** (Task-1610, `gateway/compatAccounts.ts`)
  belong to a client user, created and edited over client 1.9's `compat.save`
  ("Client mode"). The key is only in the user's one `openai-compatible` vault
  record,
  `{kind: "openai-compatible-keys", v: 1, keys: {[accountId]: {origin, apiKey}}}`;
  the endpoint metadata (base URL, `apiKeyConfigured`, thinking format, models,
  revision) is on the account's profile in `profiles.json`, so listing never
  waits on the vault. Server-pushed accounts keep no endpoint fields there. The
  Endpoint normalization removes the whole trailing whitespace/slash run in one
  step, so saved metadata is a fixed point across wire and restart parsing. The
  pair `/compat` forwards with is refreshed for each new request from the
  profile and the vault, even when cached: the key only if its recorded origin
  is still the base URL's, a keyless account with `none` and no vault read. A
  locked vault answers the marked 503 `vault-locked`, an unreachable one
  `vault-unavailable`, a missing key `compat-unset`; a failed refresh never
  falls back to a cached key. Requests already holding an immutable target may
  finish. Server-pushed pairs do not use this vault refresh. A fill captures the
  pair's generation and the profile's revision before its vault read and
  publishes only if neither moved, so a fill that raced an edit or a removal
  never publishes the old key or origin. Every write of a user's record runs in
  that user's serial lane (at most 4 waiting, then `integration_busy`). A save
  rechecks synchronously after its vault write that the account is still the
  user's, at the revision it read, and within the limit. Removal dominates: it
  drops the profile, leases and pair at once, outside the lane, so a save
  already writing cannot bring the account back; the key's cleanup queues behind
  it, and any later write prunes keys of accounts the user no longer owns.
- **`/compat` error answers** (Task-1610). For keyed accounts, a non-2xx
  `/compat` answer's body is collected, at most 64 KiB (`COMPAT_ERROR_BODY_MAX`)
  and within 10 s of its headers (`COMPAT_ERROR_BODY_DEADLINE_MS`). Credential
  forms and their 16-byte pieces are scrubbed from the body and cause matching
  headers to be dropped. A compressed body, a declared or actual body over the
  cap, a missed deadline or an upstream that dies mid-body ends the upstream
  (destroyed, never drained) and answers a notice instead. A scrub that cannot
  clear the body within the same cap also answers the notice and records
  `credential_echo` in the request log. The notice keeps the upstream's status:
  `{"error":{"message":"The OpenAI-compatible endpoint answered <status>; its body was withheld …","type":"upstream_error","code":null}}`.
  Neither answer is a gateway refusal (no "Pandeck gateway:"), so a 401 or 429
  classifies exactly as the upstream's own (`providerErrors.ts`). A client that
  closes cancels the collect. Keyless accounts have no key to echo: their error
  answers stay streamed, without this collector or deadline. Credential presence
  is explicit: a configured key whose literal value is `none` is scrubbed like
  every other key; only the keyless placeholder is exempt. A keyed 2xx body
  still streams unchanged and keeps only the existing literal key check on
  header values.
- **Page model discovery** (Task-1617 PR2, `gateway/compatDiscovery.ts`). The
  page's Discover models is the edge's only own call to a compatible endpoint.
  It reads the key first (`compatAccounts.discoveryTarget`): ownership and base
  URL, then the vault record outside the lane, then a fence (account still the
  user's, else `unknown_account`; revision unchanged, else `compat_stale`), and
  only then the record's meaning (locked `vault_locked`, unavailable
  `vault_unavailable`; absent, malformed, no entry or another origin
  `compat_key_missing`). It never touches the forwarding target. Then one
  `GET <baseUrl>/models`: its own socket (`agent: false`),
  `accept-encoding: identity`, `Bearer <key>` only for a keyed account, no
  redirect followed, and one 15 s deadline that starts before the DNS lookup. A
  2xx body is collected up to 4 MiB, any other up to 64 KiB (response bytes, not
  a memory bound); a declared or actual overrun or a compressed body destroys
  the request, never draining it. The collector records why it destroyed the
  request, so its own destroy never reads as a network fault. Precedence, first
  match wins: cancelled; any credential form of a keyed account's key in the raw
  bytes, `compat_credential_echo`; a transfer fault (encoding or cap
  `compat_failed`; the deadline `compat_timeout` once connected, else
  `compat_unreachable`; an error after the response `compat_failed`; before it a
  TLS code `compat_tls`, else `compat_unreachable`); the status (401/403
  `compat_rejected`, 404/405 `compat_not_found`, other non-2xx `compat_failed`);
  non-JSON or JSON without a `data` array `compat_failed`; the shared mapper
  (`openAiCompatibleModels.ts`, the same as a client's Test) and
  `parseCompatModels`, else `compat_invalid_models`; a second credential check
  over each mapped id, name, owner and status and the whole list,
  `compat_credential_echo`; then the models. A match refuses the whole answer
  and saves nothing; discovery never scrubs. Outcomes are fixed codes: no
  upstream status, text or body reaches an answer, a log or a push.
- A refusal the gateway answers itself (an unknown or revoked lease, a route the
  lease does not cover, a profile that needs a new login, an unreadable
  credential, an unreachable upstream, a `/compat` request while its account has
  no pushed pair, which gets a 503) has the provider's error shape, and its
  message starts with "Pandeck gateway:". The server's error classifier never
  counts a marked message as a dead login (`providerErrors.ts`). An upstream 401
  passes through unchanged and still counts as today until G5c reads the
  gateway's login state ("Renewal" below). An unknown path prefix gets a local
  400 `invalid_request_error`, not a 404: the Claude CLI bundled with SDK
  0.3.329 (CLI 2.1.329) drops a 404's body and reports `model_not_found`, while
  403 becomes `authentication_failed`. The 400 preserves the marker and stays an
  unknown failure, never a stored model refusal. Its bounded fast local retries
  are accepted: the engine contract allows one to six attempts within ten
  seconds, with no upstream request, renewal, credential use or server lease.
  Each attempt writes an ordinary unknown-prefix refusal log entry, without an
  account binding. `x-should-retry: false` does not stop these attempts, so the
  gateway does not add it. Upstream 404s still pass through and can identify a
  model the account cannot use.
- Remote Workers reach it over TLS from phase 4. The unknown-prefix status fix
  needs an updated gateway binary in remote and client mode too, but no worker,
  gateway-control or gateway-client protocol bump: it changes only the HTTP
  refusal status/type, not any method, field, framing or lease semantics.

The server drives the gateway over its control channel, **gateway control 1.5**:
the worker protocol's codec and connection framing under a version of its own,
`gateway-control/1.5`, so a Worker and a control peer refuse each other; 1.0 to
1.4 dialers are still admitted, as is any 1.x. Only a control connection grants
a lease, and the gateway binds each lease to a profile from its own registry,
never from the request. Every method is answered once its effect is applied and
saved, and each connection starts with
`control.hello {serverBootId, pid, startTime}`; anything before it is refused.
The server then syncs every profile (`profiles.sync`, later `profiles.upsert`
and `profiles.remove`). A newer connection's hello ends the older one.

- `compat.set {profileId, baseUrl, apiKey}` and `compat.clear {profileId}` (1.4;
  1.2 carried one unnamed pair) carry each OpenAI-compatible account's endpoint
  and key. `compat.set` names a registered compatible profile: an unknown one is
  `unknown_profile`, a login profile `invalid_params`; `compat.clear` of an
  unknown one answers. At boot the server pushes one per compatible account
  after its reconcile and before the link is ready; after each account change it
  sends `profiles.upsert` and then that account's push, on the same request
  queue, so a key rotation, URL edit, rename or disable is followed by its pair.
  A ready account (a base URL and models) gets `compat.set`. In 1.5 a keyless
  account omits `apiKey`; the gateway sends pi's placeholder `none` upstream but
  keeps absence distinct from a configured literal `none`. One not ready, such
  as after a URL edit cleared its models, or whose settings cannot be read gets
  `compat.clear`. Disabling keeps the pair: `enabled` is metadata. Deleting the
  account sends only `profiles.remove`, which drops its pair, as a sync that
  omits it does, even when saving fails.
- The gateway holds each pair in memory only, one immutable pair per push, so a
  request keeps the pair it took. Every hello clears them all; a malformed
  `compat.set` (`invalid_params`) clears that account's pair alone, and its
  `/compat` answers 503 until the next push. A failed push is logged by method,
  profile id and error code only, is not retried until the account changes or
  the server restarts, and leaves the link ready.
- A lease has a kind and an owner. An engine lease belongs to
  `{workerId, sessionId}`. It is granted before the engine opens; an open that
  mints its session id (a new or forked pi session) completes the owner with
  `leases.bindSession` once the open answers, and a different id later is a
  conflict. A server lease, for the server's own requests, belongs to one
  `serverBootId`. A machine lease (Task-1424) belongs to one enrolled client:
  the edge grants it itself for that machine's standalone harnesses, discards
  its token and addresses it by id ("Standalone harnesses" under "Client mode").
  Hellos and reconciles leave it alone; it counts as live for renewal.
- The boot rule: a hello revokes every server lease of another boot and leaves
  engine leases alone. A previous boot's engine lease keeps forwarding until
  `leases.reconcileWorker {workerId, live}` revokes that Worker's engine leases
  not in `live`; it never touches another Worker's or a server lease.
- The registry records each profile's provider, name, `enabled` flag and, for a
  Claude or Codex login, its token file path; an OpenAI-compatible profile names
  none. `enabled` revokes nothing: disabling an account takes effect at the
  server's next turn, so the gateway never ends a running turn for it. A machine
  pool skips a disabled account at its next selection. Deleting a profile, by
  `profiles.remove` or a sync that omits it, is the only registry change that
  revokes, and its leases' requests are refused with "the account was removed".
  The other reasons are "the session moved to another account" and "the session
  ended".
- The state lives in the gateway's state directory (0700), in `leases.json`
  (lease id, secret hash, kind, owner, profile, provider, a login's token file
  path, grant and revocation times), `profiles.json` and `machinePins.json`
  (hashes, account ids, tried sets and times), each written whole to a 0600 temp
  file and renamed. None holds a token, a lease token or its secret, and no file
  holds the pushed compatible key or endpoint. A grant or session bind is saved
  before it is answered and undone when saving fails; a revocation takes effect
  at once and stays in force even then. After a failed save, repeating a
  revocation or profile removal saves again even though it changes nothing, so
  it fails again or succeeds with the earlier change saved; a repeated
  revocation keeps its first reason and time. Both files load at start, so a
  gateway restarted with the server down still forwards. An unreadable
  `leases.json` starts empty, refusing every old token; an unreadable
  `profiles.json` starts an empty registry, so grants wait for a sync while
  restored leases keep forwarding on their own binding. A revoked lease is
  forgotten 24 hours after its revocation.

Each profile has one **writer lane**: one writer of its token file at a time. An
item in the lane (a renewal, or a usage child from a later slice) or a login's
hold, in arrival order, each waiting until the one before it has settled,
whether it succeeded or failed. No item runs while the profile is held. Only a
Claude or Codex login profile has a lane: `profiles.loginHold` on a registered
OpenAI-compatible profile answers `unknown_profile` before any lane.

- `profiles.loginHold {profileId, holdId}` waits for the lane, saves the hold
  and only then answers `{held: true}`. A profile that is held already answers
  at once `{held: false, refusal, holdId}`, naming the hold that stands:
  `hold_exists` for the asking boot's own hold, `login_stuck` for a stuck hold,
  a fence hold or another boot's. The same `holdId` again from its boot answers
  `held` (a retry). An acquire whose connection ends or that is cancelled while
  it waits leaves no hold. It is the only method answered after other methods
  that arrived later; every other method still applies in arrival order.
- A hold records its owner (the hello's boot id, pid and start time), a
  30-minute check deadline and, for a Claude login, its writer, the
  `claude auth login` child, named by
  `profiles.loginWriter {holdId, pid, startTime}` from the owning boot only
  (`writer_conflict` for a different one). A pi login writes from its owner
  process.
- A hold ends only on evidence: `profiles.loginRelease {holdId}` from its owning
  boot (`not_hold_owner` from another), or the observed exit of its owner and,
  for a Claude hold, its registered writer. An exit is observed when signal 0
  fails with `ESRCH` or the process's `/proc` start time differs from the
  recorded one; anything uncertain counts as alive. A Claude hold without a
  writer has no exit evidence. Elapsed time, a lost connection, a gateway
  restart, a new boot's sync and a profile's removal are never evidence.
- The gateway rechecks the exits of every hold whose owner is not the current
  connection's boot on each hello, before answering it, and once a minute. So a
  server that restarts during a login, whose new boot says hello with a new boot
  id, releases a pi hold once the old server process is gone and a Claude hold
  once its login child is gone too.
- At the deadline without evidence a hold becomes **login stuck**: it stays
  held, so nothing renews the profile, and evidence still ends it later.
  `profiles.loginForceRelease {holdId}`, from any boot after its hello, is the
  operator's assertion that no login runs and clears any hold.
- The gateway reports each hold that becomes stuck, and each stuck hold that
  ends, to the connection current at the change as
  `profiles.status {profileId, loginStuck, holdId}`, a gateway → server request
  answered `{}`, once the answer that caused it has gone out; a new hello hears
  every stuck hold again. A lost status is only logged.
- Every end of a hold (a release, a force release, or exit evidence at a hello
  or the minute check) re-reads the profile's token file at once, even when
  saving the end fails: a file the login rewrote ends a sticky needs-login, and
  a profile with a live lease whose token is due renews once. A fence ends no
  hold.
- Holds are kept in `holds.json` beside the other files, with the same writer
  rules: an acquire or a writer registration is saved before its answer and
  undone when saving fails; a release, a stuck hold or a fence takes effect at
  once and stays in force even then. A restarted gateway keeps every hold under
  the same rules. An unreadable `holds.json` fences every login profile: until
  the registry is known every acquire answers `login_stuck` and every lane item
  is refused; then each registered login profile gets a stuck **fence hold**,
  owned by no boot and cleared only by force release. A registry of compatible
  profiles alone leaves the fence pending.

The server's link to the gateway (`gatewayLink.ts`) is off in code by default;
the NixOS module turns it on, in socket mode against its own gateway unit
([deployment.md](deployment.md) "Credential gateway unit"). With
`ASSISTANT_GATEWAY=1` and no socket configured it starts the gateway inside the
server process, its model listener on `127.0.0.1:${ASSISTANT_GATEWAY_PORT}`
(8788), its state in `DATA_DIR/gateway/` and control over an in-process pair.
This boot remains one-shot.

With `ASSISTANT_GATEWAY_SOCKET` also set, the server dials that Unix control
socket instead. It never starts or stops the standalone gateway. After a lost
connection it reconnects with backoff from 500 ms to 10 s, using the same server
boot identity. Each attempt syncs a fresh profile snapshot, reconciles `local`
with this boot's live engine lease ids, retries settled login releases and
re-pushes compatible endpoints. Profile changes during an attempt cause another
full sync and push pass, without a pass cap. Ready follows only a pass with an
unchanged generation. Changes while ready keep the ordered delta queue. A bind
lost during disconnection is not replayed; external Workers are not reconciled
here. Each connection starts its credential statuses afresh: the gateway's hello
resends every needs-login, and once the connection is ready account health
re-takes its baseline (`docs/account-routing.md` "Gateway-served accounts").

The standalone entry (`gateway/main.ts`, packaged as `pandeck-gateway`) keeps
the edge and vault in one process. It takes its control socket before opening
state, refuses an answered socket, removes a stale one and sets mode 0600. On
Linux it holds an abstract Unix-socket ownership claim through shutdown,
serializing overlapping starts before probing or removing a stale path. The
claim derives from the canonical socket path, so previews and production do not
collide and symlink path aliases contend. A crash releases the claim in the
kernel; a failed start releases it after closing its control listener. macOS
uses socket-specific atomic generation files in a per-socket claim directory,
never the server's DATA_DIR lock. The directory must be real, owned by the
current effective user, and not writable by others. Its canonical ancestry must
be owned by root or that user and must not be shared-writable unless sticky, so
another user cannot rename a checked directory. This conservatively refuses
root-owned group-writable non-sticky install paths such as `/Applications`; keep
state under a private user directory instead. Each complete generation names an
ephemeral TCP port already reserved before publication. Both owner and probe
bind the identical literal `127.0.0.1`, never localhost or a wildcard, and never
enable `reusePort`. The recorded port must be an integer in 1024–65535.
Exclusive bind, never a connect or PID probe, tests the reservation: a paused
owner or a full accept queue cannot make its port look free. All errors except
`EADDRINUSE` mean unknown and fail closed. These loopback listeners carry no
credentials or protocol and immediately drop connections. Their close-on-exec
handles are never sent to children through stdio or IPC. No filesystem indicator
sockets or shared indicator root are used. Port reuse by an unrelated listener
can cause a conservative refusal; the error names both port and claim to
inspect. A future sandboxed shell would need the network-server entitlement; the
current unsandboxed shell does not.

The canonical socket identity scopes the claim, so aliases contend and different
sockets stay independent. A dead owner's generation is superseded exclusively.
Release closes only the kernel reservation and retains its generation as a stale
tombstone; only a successor removes older generations. Every candidate re-lists
AFTER its exclusive publication and refuses any higher generation before pruning
metadata or touching the control path. This rejects delayed readers publishing a
recycled lower name. Numbering never resets through an empty directory while old
readers remain in flight. Claim directories and their latest tombstone persist
between runs.

On both platforms stale cleanup requires an actual socket and a missing or
refused probe; a foreign unclaimed listener is re-probed after refused connects
across a one-second window. Timeouts and other probe errors fail closed. Regular
files, directories and final-component symlinks at the control path are refused
unchanged, even if the OS reports `ECONNREFUSED` or `ENOTSOCK`. SIGTERM or
SIGINT closes control and stops accepting model requests, lets active streams
finish for up to two minutes, then destroys remaining sockets. The NixOS module
runs it as `personal-assistant-gateway` and each preview's as
`pa-pr-gateway@<n>`; only the operator restarts them, never a deploy or the
server. Switch-off rollback (`gateway.enable = false`, which sets
`ASSISTANT_GATEWAY=0` and removes the gateway units) and the CLI-compatible
credential locks stay until slice 5's encrypted store migration. Turning only
the server's switch off is no rollback: the still-installed gateway renews the
tokens its persisted server leases cover on its own
([deployment.md](deployment.md) "Credential gateway unit").

- Before it is ready the link says hello as this server boot (16 random bytes,
  the pid and the process start time), syncs every credential profile with its
  token file path (`.credentials.json` in the profile's Claude config directory
  under `DATA_DIR/credential-profiles/`, the default's included; `auth.json` in
  its pi agent directory), and reconciles the in-process Worker with no live
  lease on a new boot: its engines died with the previous process. A reconnect
  retains this boot's live ids. Every profile change is then sent as an upsert
  or a removal, and every request takes one queue, in order.
- **Grant before open.** An engine open on a credential profile (a pi engine, a
  Claude turn or standalone `/compact` of a session with a profile) is granted
  an engine lease before `engine.open` goes out. A grant waits at most 10
  seconds for the link; when the gateway failed to start, its control connection
  ended or it refused, the open fails with "Pandeck's credential gateway isn't
  reachable, so this session can't start a model request. It restarts
  automatically; try again shortly." and no engine starts. That text never
  counts as a dead login.
- The engine's first end revokes its lease once, with "the session ended": its
  disposal, its connection's end, or a failure before the open returns. An
  account switch ends the old engine's lease with the old engine and grants the
  replacement its own; a refused replacement's disposal revokes that one.
- Binding a session and revoking are best-effort and only logged. A revocation
  the gateway applied but could not save holds in its memory until a later save
  or the next boot's reconcile.
- **Login holds.** With the switch on, both login flows hold their profile
  through `loginHolds.ts`. Only an account whose kind holds a login
  (`ACCOUNT_KINDS[kind].credential` is `login`) takes a hold or shows the
  login-stuck state; an OpenAI-compatible account never does. The link mints a
  hold id and `acquireLoginHold` waits for ready (10 seconds) and for the lane;
  a hold waiting for the lane is ordered after the queue but holds up no grant,
  profile change or other request. `registerLoginWriter` sends the writer's pid
  and start time, `releaseLoginHold` is best-effort and replayed before ready
  after a socket reconnect unless the hold is already absent, and the link
  records each profile's latest `profiles.status` for the login-stuck state. An
  acquisition whose answer fails also releases its minted id through that replay
  path: the caller never received the hold, so no login writer started. This
  does not release any successfully returned hold on disconnection.
  - **Order.** The Claude login (`claudeLoginTerminal.ts`) takes the hold before
    it spawns `claude auth login`, and names the child as the hold's writer
    right after the spawn. It forwards no input until the gateway acknowledged
    the writer: earlier input is held in order, up to 64,000 characters (more is
    dropped), and a stop discards it, so a late acknowledgement sends nothing. A
    second viewer attaches to the running login. Pasted callback URLs are
    converted locally to the CLI's `code#state` input without logging or echoing
    either form; the gateway's shared Claude driver applies the same conversion.
    A zero exit succeeds only with a saved subscription login: file presence, or
    in direct local macOS mode the official CLI's non-secret profile-scoped
    Keychain status (`docs/account-routing.md`, "Health and login evidence").
    This does not export Keychain tokens or change gateway readiness. The pi
    login takes the hold before it creates its runtime and starts the
    device-code login.
  - **Release** comes only once the writer ended: the Claude child's `close`, or
    pi's provider login settling, never on pi's UI timeout or a cancel.
  - **Stopping a pi login** (`piSdk/models.ts`). Before its commit, Cancel, the
    10-minute UI timeout and the profile's deletion each record a stop reason,
    the first one winning, and abort pi's device-code login through its
    `AbortSignal`; only deletion invalidates the operation. The commit wins:
    once the login attested its own credential, or pi's login resolved, a later
    cancel or timeout records nothing and aborts nothing, and the outcome is
    ready even if pi rejects afterwards. A login that commits right after an
    abort is ready too. At settle, uncommitted: a cancel clears the login state,
    a timeout sets its text as the account's error, a deletion ends cancelled,
    and anything else sets pi's error. The login dialog hears the outcome only
    after the release, the file cleanup and the operation leaving its map, so a
    new login can start then. An abort before the commit leaves the account's
    credential as it was; a committed login is never rolled back.
  - **Stopping a Claude login.** A timeout, cancel, server stop, failed writer
    registration or input error sends SIGTERM, then SIGKILL after 5 seconds;
    deleting the profile or Clear sends SIGKILL at once. The run ends, and
    releases, on the child's `close`; a spawn without a pid releases at once. A
    stop after the `close`, while the Keychain check still runs, ends the run at
    once with its own outcome; the check's evidence still reaches the account.
    When the server process exits, every unclosed child gets SIGKILL. The same
    stop path runs with the switch off, without a hold: the texts are unchanged,
    but a stopped login reports its end only on `close`.
  - **Cancel is run-scoped.** The login dialog's socket
    (`accountLoginSocket.ts`) gives every login run an opaque `runId` on its
    snapshot and statuses, and each dialog's `start` sends an opaque
    `startToken` (at most 64 characters) that the run it creates keeps and
    echoes in its snapshots. A Cancel is sent only for a run that dialog started
    or joined: the run it saw, or, if pressed before any snapshot, the start
    socket's own run, or after a reconnect the run carrying its `startToken`. It
    is repeated after a reconnect only while that same run is still connecting,
    and dropped unsent for any other or finished run; the server ignores a
    cancel naming another run. So a Cancel never ends a login of the same
    account that the dialog neither started nor joined. An early Cancel that
    cannot be proven to be for the shown run is never sent: if that run is still
    running (a start that joined another's login and lost its first snapshot),
    the dialog shows "Cancel not confirmed. Press Cancel again to stop this
    login." and keeps Cancel enabled; pressing it cancels the shown run. A
    finished run needs nothing, and the notice clears when the run ends or the
    dialog closes.
  - **Refusals** map to existing texts only. A `login_stuck` refusal naming its
    hold marks the account login-stuck, and the login starts nothing.
    `hold_exists`, a `login_stuck` refusal without a hold, and a link that is
    not ready, has ended or gets any other failure answer "Pandeck can't start
    this login while the credential gateway is unreachable; try again shortly."
  - **Login stuck.** An account is login-stuck while the gateway's latest
    `profiles.status` says so, or after a `login_stuck` refusal until a status
    ends that hold, a Clear, a held acquire or the profile's deletion. Its
    summary carries `loginStuck: true`, each change broadcasts
    `accountHealthChanged` once, and Settings → Accounts shows U7's text ("The
    last login for `<name>` didn't finish, so Pandeck has paused renewing this
    account's token. If no login is still running, choose Clear the unfinished
    login.") with "Clear the unfinished login" in place of Connect. A login
    started on it leaves no login state on the account, so the account's text
    ends with the flag; the login dialog shows the text too.
  - **Clear** (`POST /api/credential-profiles/<id>/login/clear`, answering
    `{ok: true}` or a 400 `{error}`) is the operator's assertion that no login
    runs. With no stuck hold, or with the switch off, it does nothing. A hold
    whose login this server runs is never force-released: a Claude login is
    stopped with SIGKILL and releases on `close`, and a pi login refuses with
    its own "OpenAI device-code login timed out. The active login will finish
    before another can start." Any other hold is force-released (`unknown_hold`
    counts as done). A failure answers the unreachable text above. In client
    mode the same action stops the gateway's current login instead. Gateway
    logins do not take a hold; see "Client mode" below.
  - **Known limits.**
    - A pi login whose provider never settles keeps its hold: Clear refuses it
      while this server runs it, and a restart ends it. Its abort on Cancel or
      the timeout normally ends it.
    - A `claude` wrapper named by `ASSISTANT_CLAUDE_CLI_BIN` that does not
      `exec` registers the wrapper's pid.
    - A `login_stuck` refusal for another boot's hold that later ends by
      evidence leaves the account login-stuck until Clear or another login.
    - Deletion's SIGKILL precedes the removal of the profile's files without
      waiting for `close`.
    - With a failed in-process link, every login refuses with the unreachable
      text until the server restarts.
    - A login that ends a sticky needs-login is renewed once at once, though its
      token is fresh.
    - A failed Clear reuses the unreachable text.
    - Input past the 64,000 characters held before the acknowledgement is
      dropped.
    - Whether the CLI's own login save takes the refresh lock is not
      established; the save is atomic and 0600 without the compare-and-swap. The
      hold keeps the gateway from racing it; a terminal CLI on the same
      directory is outside Pandeck (One refresher).
    - A `browser` setting in the CLI's own config, or another callback path,
      could let a login complete without the pasted code: the flow pins
      `BROWSER=false`, but what the CLI's opener reads first is not determined.
      Renewal stays fenced by the hold; an owner that dies before naming its
      writer leaves the hold stuck until Clear. The Claude engine contract runs
      the real login offline with no input: only `BROWSER`'s value gets the
      login URL, no localhost callback is printed, a `browser` key in
      `settings.json` or `.claude.json` changes neither, and SIGTERM ends it.
- **Claude engines use the lease.** The grant answers the lease token, and the
  open sends it with the gateway's URL as `engine.open`'s `gateway`. A link with
  no running gateway refuses the open before any grant. The Claude factory
  builds the CLI's environment from the profile's scrub, then the session's
  variables and the output budget, then, last, `ANTHROPIC_BASE_URL` (the
  gateway's `/anthropic` prefix), `CLAUDE_CODE_OAUTH_TOKEN` (the lease token)
  and `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`, so nothing before them
  overrides them. A gateway engine without a profile's scrub is refused.
- **Profile-less sessions run as `claude-default`** (U12). A Claude session
  without a profile, for a turn or a standalone `/compact`, gets the default
  profile's runtime, gateway on or off: its scrub and its `CLAUDE_CONFIG_DIR`
  under `DATA_DIR/credential-profiles/claude-default/claude`, where the store
  reads its transcripts. With the switch on it also leases `claude-default`. Its
  `credentialProfileId`, records, auth mode and account routing are unchanged.
  An install without `claude-default` (every fresh one) refuses such a session
  before any child starts (`docs/account-routing.md`, "No account"). The scrub
  drops every `ANTHROPIC_*`, `CLAUDE_*` (including a service-level
  `CLAUDE_CONFIG_DIR`, `CLAUDE_CODE_USE_BEDROCK`/`_VERTEX` and tunings such as
  `CLAUDE_CODE_AUTO_COMPACT_WINDOW`), `AWS_*` and `VERTEXAI_*` variable and
  `GOOGLE_APPLICATION_CREDENTIALS` (`claudeChildEnvironment.ts`).
- **pi engines use the lease.** With `host.gateway`, the pi factory
  (`createPiHostedEngineFactory({ models, compat })`) gives the engine its own
  model port (`gatewayPiModelPort.ts`) instead of the server's: one in-memory pi
  runtime per open for the open's account alone, whose only key is the lease,
  with no `auth.json`, `models.json` or `models-store.json` and no catalog
  fetch. An OpenAI account's port registers only `openai-codex`; an
  OpenAI-compatible account's registers only that account's provider. Neither
  finds or offers a model of another account or kind. It is released when the
  engine is disposed or its open fails. Without `host.gateway`, the server's
  port runs the engine as before.
  - Every Codex model the port answers is rebased onto the gateway's
    `/chatgpt/backend-api`: the profile's server-catalog model when it has the
    id, else pi's built-in. The gateway adds the profile's token and account id
    from its `auth.json`.
  - A reopened or forked transcript restores its model through the port, passed
    to pi explicitly, which adds no entry. When the port has no such model, pi's
    own restore and fallback run, and an agent still refuses the fallback.
  - Turns use SSE (`agent.transport = "sse"`): the gateway refuses WebSocket
    upgrades. Summaries keep pi's default and fall back to SSE on that refusal.
  - The runtime's `getAuth` is guarded per request (`credentialPairing.ts`): a
    credential goes only with a model at the exact `baseUrl` it was registered
    for, and a resolution during which the registration changed gets none. Any
    other object, such as a Codex model still at `chatgpt.com`, or an
    OpenAI-compatible model from an endpoint its account has since replaced,
    gets no auth, and pi refuses it ("Provider is not configured") before it
    connects.
  - **Compatible accounts under the switch.** OpenAI-compatible endpoints are
    accounts of their own (`docs/account-routing.md` "Account kinds"). The link
    syncs each as a profile with no token file and pushes its pair ("gateway
    control" above). Its port follows the account's key-less configuration from
    `compatProviderFeed.ts` and registers its provider, under the account's id,
    at the gateway's `/compat<base path>` with the lease as its key; the gateway
    adds the account's own key. A change of origin under the same base path
    keeps the registration; another base path re-registers. A base URL the
    gateway refuses structurally (userinfo, query, fragment or a scheme other
    than http or https) registers nothing, so the open fails with "offers no
    models. Run Test on its card in Settings, or start a new session." With the
    switch off they run on the account's own runtime below, and Settings' Test
    always reaches the endpoint's `/models` directly.
- **One-shots and Codex usage use a server lease** (G4a). The link grants one
  server lease per profile per boot on first use (`serverAccess`), shared with
  compatible Settings discovery through the same single-flight cache, held in
  memory and shared by every caller; a failed grant is forgotten and a removed
  profile's entry is dropped, so the next call grants anew. A grant waits at
  most 10 seconds for the link and fails with the engine open's text above.
  - A Claude one-shot sets the engines' three variables over the profile's
    scrub, with the server lease as `CLAUDE_CODE_OAUTH_TOKEN`.
  - A pi one-shot runs on its own gateway port, as an engine does, over SSE,
    disposed when it ends. A model the port does not serve for the profile fails
    with the helper's no-model text before any session.
  - Codex usage, reset credits and consume send the lease to `/chatgpt`'s usage
    routes. The server reads only whether `auth.json` holds a Codex login and
    when it expires; the token and account id are added by the gateway alone. A
    marked refusal is thrown as its text, never mapped to a rejected or
    forbidden login.
  - Claude usage sends the lease to `/anthropic`'s usage route; the server reads
    only `subscriptionType`, and only the gateway renews ("Renewal"). Claude's
    model listing sends it to `GET /anthropic/v1/models?limit=1000`
    (`claudeSdk/modelsViaGateway.ts`); the server reads only the listed ids.
    With the gateway off nothing is read. Compatible model discovery stays
    direct (G5).
- **The server's runtimes pair the compatible key with its origin.** Every pi
  runtime `models.ts` creates for sessions is guarded per request whatever the
  switch (`serverCredentialPairing.ts`, over the same `credentialPairing.ts`
  guard). Switch-off engines and one-shots run on them. Only a compatible
  account's runtime registers a compatible provider, its own. Every account
  change re-registers it on the runtime already created, the one running
  sessions and one-shots hold, before the change's caller returns
  (`docs/agent-harnesses.md` "Account model gate"). Its model gets the key only
  while the registered endpoint is on the model's own origin, so a model held
  across a change to another origin is refused with pi's
  `Provider is not configured` before it connects: the new key never reaches the
  old endpoint, nor the old key the new one. A key-less endpoint is the
  established exception: with no key to pair, nothing is refused, and a held
  model keeps sending to the origin it was opened on, without a key.
  - A held model's next request sends a rotated key, and the `none` placeholder
    once the key is cleared. A new base URL drops the discovered models, so a
    held model is refused until Test rediscovers; after that, one on the same
    origin runs again with the key. Deleting the account unregisters its
    provider, so a one-shot still holding it is refused. A disable changes no
    runtime. A key-less endpoint (the `none` placeholder) pairs no credential
    and is never refused.
  - A request already resolving its key keeps the registration it started on. pi
    takes the provider and its key in the same step that the guard reads the
    pairing, so a change landing meanwhile neither refuses it nor pairs the new
    key with the old origin.
  - The guard compares origins, where the leased port compares exact bases;
    Codex and other providers resolve as before.

### Renewal

With the switch on, the gateway keeps every leased profile's upstream token
valid by itself (`gateway/renewal.ts`, U8). Engines never refresh: the Claude
CLI's environment token is never refreshed, and pi uses the lease as a key.

- **Eligibility.** A Claude or Codex login profile is renewed while it is
  registered and holds a live lease, whatever its `enabled` flag, so a disabled
  account's running and background work keeps working. An idle profile renews at
  its first request. An OpenAI-compatible profile has no token file and is never
  read or renewed: the tick, a request, a 401, `renew` (answered `skipped`) and
  a hold's recheck all pass it by, so it never reports a login state.
- **Cadence.** A 60 s tick renews a token inside its margin: 10 minutes for
  Claude, 30 for Codex. A request whose token has at most 60 s left waits for
  the renewal, at most 30 s, then goes on with whatever the file holds; one
  inside the margin starts a renewal and goes on. Renewals are single-flight per
  profile and run in its writer lane, so a login hold fences them.
- **Claude** mirrors CLI 2.1.329: the same JSON refresh to
  `platform.claude.com/v1/oauth/token`, no redirects, 30 s. It takes the CLI's
  own locks (`<config dir>/.oauth_refresh.lock`, then `<config dir>.lock`; stale
  after 60 s, kept alive every 5 s, 5 retries 1–2 s apart, then `lock_busy`) and
  re-reads under them: a file another writer renewed is `fresh`, with no
  request. The save is a compare-and-swap: it writes only while the file still
  holds the refresh token it sent (or an empty one), else adopts the file as it
  is (`adopted`). It writes a 0600 temp file beside the target, fsyncs it and
  renames it over it, keeping every other key, and never creates a file or
  directory, so a deleted profile stays deleted.
- **Codex** goes through pi 1.6.0's own refresh (`getAuth` with
  `minOAuthValidityMs`), injected into the gateway as a port
  (`piSdk/codexRenewal.ts`). Its store takes pi's own `proper-lockfile` lock
  with pi's options, on the resolved file as pi does since 1.6.0, so pi's
  engines, a login and the gateway serialise and re-check under one lock, a
  symlinked `auth.json` included. It commits only while the lock was not
  reported lost and the `openai-codex` entry is still the one the refresh
  started from, keeps every other provider's entry, and replaces the file by an
  atomic rename. In the standalone gateway the port spawns one Codex renewal
  child per credential through `gateway/codexChild.ts`; pi loads only in that
  child (`codexRenewMain.ts`). The child reads `{authFile, minValidityMs}` on
  stdin, writes one result line without credentials and exits 0. The parent
  accepts only fixed result codes, preserving the refresher's `400` and `401`
  rejections as needs-login, never copying arbitrary upstream strings. Every
  outcome waits for its exit. Abort or deadline sends SIGTERM then SIGKILL after
  a five-second grace, so no child writer outlives its lane item. In-process
  mode still injects the direct refresher.
- **Outcomes.** A failure (timeout, network, a 5xx, a malformed answer, a busy
  or lost lock, a conflict) writes nothing, never marks the login dead and backs
  off from 30 s, doubling to 10 minutes; success or a changed file ends the
  backoff. A conflict whose re-read shows a new token counts as renewed.
- **An upstream 401** passes through byte for byte. When the file still holds
  the token it was sent with, it forces one renewal per profile at most every 5
  minutes; it never marks a login dead.
- **Needs login.** A rejected refresh (Claude's `invalid_grant`, Codex's 400
  or 401) is retried once when the file changed meanwhile, else the profile
  needs a login until its file changes: the token file is never touched,
  requests get a 401 with "Pandeck gateway: the account <name> needs a new login
  (Settings → Accounts)." in the provider's shape, and the gateway sends
  `profiles.credential {profileId, needsLogin}` (1.3), a gateway → server
  request answered `{}`, resent on every hello. A missing or malformed file
  (including the CLI's blanked tokens) is read twice more, 50 ms apart, then
  gets the same refusal and status until the first good read; an unreadable one
  gets the credential refusal. The link records the latest status
  (`credentialStatus`), and account health takes it as the only needs-login
  evidence for a Claude or Codex account (`gatewayHealth.ts`,
  `docs/account-routing.md` "Gateway-served accounts").
- **One refresher.** With the switch on the gateway is the only Pandeck writer
  of a token file, `claude-default`'s included. The server's pi runtimes read
  credentials through `PresenceCredentialStore`, which answers presence and type
  with placeholders that never expire, so pi never refreshes or writes through
  them; they keep their model catalog. Their `getAuth` answers no auth for a
  Codex model, while an OpenAI-compatible model keeps its own pairing
  (`serverCredentialPairing.ts`). The login runtime is the server's only writer,
  fenced by its hold (Login holds). A terminal CLI the user points at an
  account's directory with the setup fallback's `CLAUDE_CONFIG_DIR` stays
  outside Pandeck, under the same locks and compare-and-swap.
- **Tests never reach a token host.** The Claude endpoint override is a test
  seam that only tests and the Bun probe set (`architecture.test.ts` pins every
  production mention); `startGatewayLinkForTests` points it at a closed loopback
  port. The test setup refuses `platform.claude.com` and `auth.openai.com` at
  the name lookup and in `fetch`, and fails the test that asked
  (`test/tokenHostGuard.ts`).
- **Known limits.**
  - A rotation race outside the lock protocol, such as a copy of an account's
    login used from another directory (a terminal CLI's own `~/.claude`), can
    still end in needs-login.
  - pi's own in-place `auth.json` write remains for logins (under their hold)
    and switch-off engines; a crash during one can truncate the file, as today.
  - A renewal whose request succeeded but whose commit is refused (a lost lock,
    a changed entry, a deleted profile) loses that rotation; a provider that
    invalidates the old refresh token may then need a login.
  - pi's Codex token request follows redirects, as pi does today.
  - pi requires a refreshed Codex token to outlive an explicit minimum, so a
    forced renewal whose new token lives no longer than the old one's remainder
    reports a failure; the gateway's re-read still counts it as renewed.
  - The Claude refresh is an undocumented contract: C17 and the operator's smoke
    guard it, and a CLI or pi pin bump re-measures it.

### Client mode

A Pandeck on another machine (the IDB pilot) can run its models through a remote
gateway that owns the accounts (Task-1384, gateway-service M13-M15). It is off
unless `ASSISTANT_GATEWAY_RELAY=<socket path>,<loopback port>` is set, which
takes precedence over `ASSISTANT_GATEWAY`; self-hosted keeps the server-master
path above.

- **Edge ports** (`gateway/clientListener.ts`, started by `startGateway`'s
  `clients` option): an HTTPS enrollment port without a client certificate, and
  two mutual-TLS ports with the gateway's own CA as the only trust root: the
  model port (the loopback listener's routes) and the client-protocol port. The
  client is its certificate's common name, matched by fingerprint, and is
  checked on every connection, request, method and push. Revocation closes all
  that client's connections, cancels its running logins and revokes its leases.
  A 250 ms check notices admin-CLI revocations even for a silent or disconnected
  client; a finishing login rechecks before ingesting its credential. A failed
  registry read defers the timer's cleanup, preserves connections, logins and
  leases, and logs once per failure episode. Once an edge process has read or
  written a valid `clients.json`, a missing file is also unknown, not an empty
  registry. The registry refuses writes and logs the expected path once per
  missing-file episode. Before the process has seen the file, first-use flows
  such as OIDC sign-in and approval enrollment can still create it. The edge
  cannot distinguish first use from file loss across a restart. A valid empty
  client list is authoritative. Only a successful read may trigger revocation
  cleanup. Registry failures in requests answer 503 or close the affected
  connection, never exit the process. Each port allows 64 connections and a 10 s
  TLS handshake; enrollment also has 5 s header and 10 s request timeouts, and
  allows 30 attempts per source address per minute. The model port is a TLS
  server that hands each admitted socket to an HTTP parser (Bun's `https.Server`
  names no client certificate: `docs/deployment.md` "Bun runtime differences"),
  and its deadlines are the listener's own, separate budgets per phase: while a
  connection awaits a request (after the handshake, and whenever no request is
  open) the next request's headers must be complete within 60 s and the socket
  may stay silent 5 s; each request's body must be complete within 300 s of its
  headers, by its own timer. A request is open from its headers until its
  response ends, so pipelined requests keep the connection out of awaiting.
  Nothing bounds a response, a long, quiet model stream is never cut, except a
  `/compat` error answer's bounded collect ("Credentials"). Every expiry closes
  the connection. The source table holds at most 4,096 addresses and refuses new
  sources until entries expire if full. A lease names its client and is spent
  only on that client's connection; the loopback listener refuses client leases.
  - **Revoked certificates.** On a new connection, mutual TLS must first prove
    possession of a valid certificate under the gateway's CA. If its exact
    registry entry is revoked, the model port sends HTTP 403 with
    `{"error":"client_revoked"}`. The client port answers the protocol `hello`
    with `refused` and reason `client_revoked`. Both close without admitting the
    connection to any route or method. The answer reveals only that the
    credential the peer already holds has been revoked. A missing, invalid,
    unrecognized or not-yet-enrolled credential gets no application reply. A
    client ID alone cannot be used to look up revocation.
- **Enrollment.** `gateway/adminMain.ts` adds users, prints a one-time code (15
  minutes, kept hashed) and lists, revokes clients and prints the CA. The client
  sends the code and its EC P-256 public key to `POST /enroll` and gets a
  certificate (`gateway/x509.ts`, issued with `node:crypto`) and the ports.
  Unknown, used or expired codes write nothing. The CLI and edge serialize
  read-modify-write with `clients.json.lock`, wait at most one second for a
  writer, and use unique owner-only temp files for atomic replacement. A crashed
  writer leaves a lock containing its PID. Mutating admin commands exit non-zero
  without reporting success; their error names the lock and asks the operator to
  verify that its writer is no longer running before removing it. The gateway
  logs that same error once per blocked-lock episode, not on every request.
  Reads and unknown-code refusals still work. To bootstrap from the CLI, run
  `user add <id>` first, then `enroll-code --user <id> --label <text>`. Issuing
  a code requires an existing user and cannot create the registry. Except for
  `user add`, admin commands that mutate the client registry require
  `<state-dir>/clients.json`. If it is missing, they exit non-zero, name the
  expected path, and write nothing. If an established registry is missing,
  restore it rather than running `user add`. `clients revoke <id>` writes only
  when it revokes an active client. For an unknown or already revoked client in
  a valid registry, it prints `no change` and leaves the file untouched.
  `user list` prints each user's id, label, email and whether it has a sign-in
  identity; `user claim <id> --email <addr>` binds that user to the next
  admitted sign-in to the gateway's page (below). A signed-in user also creates
  codes, lists and revokes their own clients on the gateway's page, over the
  same registry (Task-1405, below); the page's codes are bounded, the CLI's are
  not.
  `gateway:relay enroll --state-dir <dir> --gateway <host:port> --ca <pem file>`
  reads its code from stdin, or from `--code-file <0600 file>`. Never put the
  code in argv or a shell command. For example, redirect a protected code file
  into stdin rather than using `echo <code>`.
- **Approval enrollment** (Task-1410, `gateway/enrollmentApproval.ts`). With the
  gateway's page configured, `gatewayEdge.ts` passes its `publicOrigin` to the
  listener (`approvalOrigin`) and machines can enroll by an approval on the page
  instead of a code.
  `POST /enroll/start {publicKeyPem, mcpTokenHash, name, kind?, devbox?}` (an EC
  P-256 key; the SHA-256 of the machine's MCP token as 64 lowercase hex; a name
  of 1-64 shown characters, no control or format characters; `kind` `devbox`,
  `laptop` or `other`, the default; `devbox` under "Zero-click enrollment")
  answers
  `{requestId, userCode, verificationUri, expiresInSeconds: 600, intervalSeconds: 5, approval}`,
  with `verificationUri` `<publicOrigin>/#enroll=<userCode>`: the code only in
  the fragment, the request id nowhere in it. `approval` is `"browser"`, or
  `"automatic"` when a devbox's proof approved the request at once. A malformed
  body is 400; without the page, `/enroll/start` is 404 like an unknown path.
  `requestId` (32 random bytes) is the machine's secret for collecting;
  `userCode` (8 letters of `BCDFGHJKLMNPQRSTVWXZ`, shown `XXXX-XXXX`) is what a
  person compares. `clients.json` keeps only their SHA-256 hashes, in an
  optional `requests` list that older builds keep and ignore.
  - Admission: a start costs a per-source attempt (above). A source address has
    at most 4 open requests (429) and the edge 64 (503); open means undecided or
    approved and not collected, and unexpired. Denied, collected and expired
    requests free their slot, but at most 256 records are retained in all (503
    at the cap, nothing written). A request expires 600 s after its start,
    decided or not; its record is swept 600 s after that.
  - Decision: the page's (below), or a devbox's proof ("Zero-click enrollment").
    The first decision wins; an approval binds the session's user, or the proven
    owner, and counts as one of the page's pending codes (bounds below), both
    ways, under the registry's lock.
  - `POST /enroll/poll {requestId}` works with or without the page, so an
    approved request is still collected after a restart that dropped it. It
    answers 202 `{status: "pending"}`, 200
    `{clientId, certificatePem, caPem, modelPort, clientPort}`, 403 `denied`,
    410 `expired` (not collected in time), 410 `revoked` or 404 (unknown or
    swept). A known request polled faster than every 4 s answers 429 `slow_down`
    with `retry-after: 5`. A malformed or unknown id costs a per-source attempt
    and allocates nothing per request. The per-request limiter holds at most 256
    entries; after many collected requests are swept at once, a stale entry can
    cause one extra `slow_down` for at most its remaining 4 s.
  - Collect: the first one issues the certificate for the request's key and, in
    one locked change, adds the client with the request's MCP token hash and
    keeps the certificate (public) on the request; a failed issue or write
    leaves no client. Every later poll until the sweep answers the same client
    id and a byte-identical certificate, also after a restart, and writes
    nothing. A collect never sets, restores or replaces a token, so a revoke or
    replacement from the page or admin CLI stays in force; once the client is
    revoked, a repeated collect answers 410 `revoked`, checked under the lock.
  - A lost answer is recovered by polling again until the record is swept, up to
    1,200 s after the start. After that, or when the machine lost its key or
    token, the orphan client shows in the user's list: revoke it there and
    enroll again.
  - Logs: `enrollment request started` and `enrolled client <id> by approval`,
    never a request id, user code, token hash or key.
- **Zero-click enrollment** (Task-1410 PR2, `gateway/devboxProof.ts`,
  `ClientRegistry.approveAutomatically`). With the page's `coder` section and
  `automaticApproval: true` ("The gateway's sign-in and UI"), a devbox may send
  its owner's Google access token, the one Coder holds for the workspace owner,
  as `devbox: {googleAccessToken}` (1-2048 printable ASCII characters, no
  spaces; anything else is a 400) with its start. The request opens first, under
  the admission above, so a proof costs what any start costs; then:
  - Proof: token info (`POST https://oauth2.googleapis.com/tokeninfo`, the token
    in a form body, never a URL) must name Coder's client
    (`coder.googleClientId`) as `aud` and, when present, `azp`; give an
    `expires_in` of 1-3600 s, a `scope` with `email` and a `sub`. Its `email`,
    `email_verified` and `hd` are never read. The proof stops counting at
    `notAfter`, the clock read just before sending plus `expires_in`, fixed
    once. Userinfo (`GET https://openidconnect.googleapis.com/v1/userinfo`, the
    token as a Bearer) must name the same `sub`, and the page's allow rule
    judges its claims, `hd` among them when configured. The proof must still be
    before `notAfter` after userinfo, and again under the registry's lock.
  - Approval: one locked change finds the user by Google's issuer and `sub` or
    creates one exactly as a first page sign-in does; never binds by email: an
    operator's unexpired claim on that email answers `claim_pending`, and the
    page's sign-in binds it. It applies the page's bounds (4 pending, 16
    clients), stores the decision as `{userId, at, automatic: true}`, which the
    page never shows, and records the token's SHA-256 in `automaticApprovals`.
    The first poll collects. A refusal writes nothing.
  - Replay fence: one approval per token. A hash is kept 61 minutes; Google's
    `expires_in` is at most 3600 s from its answer, and an approval follows that
    answer, so every later proof of an approved token meets `already_used` or
    `expired`, across restarts and processes. **This guarantee assumes the
    edge's wall clock does not jump forward by more than 59 seconds** (the
    margin between 3601 s and 61 minutes) between an approval and a later proof
    of the same token; a backward jump only delays expiry. The edge runs NTP. At
    most 256 hashes are live; past that, `unavailable`.
  - Answer: after a proof answered `"browser"`, `automaticRefused` is one of
    `not_configured` (no `coder`, or `automaticApproval: false`; nothing is
    called), `token_rejected` (Google refused it, another client, a longer life,
    no email scope, another subject at userinfo, or past `notAfter`),
    `not_admitted` (the allow rule), `claim_pending`, `already_used`, `limit`,
    or `unavailable` (4 proofs already running, Google unreachable, 5xx,
    redirecting, oversized or too slow, 256 live hashes, or its connection
    gone). Nothing else about the proof is answered. The request stays open for
    the page.
  - Window: a request the page decides, or that expires, between the start and
    the locked approval answers `"browser"` with `unavailable`; the poll then
    collects the page's decision or answers `expired`.
  - Deadlines: each Google call 3 s, the whole proof 6 s; at most 4 proofs in
    flight per edge, a fifth `unavailable` without a call; redirects are not
    followed, answers over 64 KiB refused, and every outstanding call is
    destroyed at the deadline. While a proof runs its socket idles up to 15 s,
    back to 10 s before the answer: the route takes at most about 8 s, inside
    the relay's 15 s request deadline, so a slow Google answers `"browser"`. A
    connection that ends aborts the proof and approves nothing.
  - The token is held in memory for one verification and goes only to those two
    hosts; state keeps only its SHA-256. Logs:
    `enrollment request approved automatically for user <userId>` (with
    `, new user` when one was created) and
    `automatic enrollment declined: <reason>[ (<HTTP status or errno code>)]`;
    never an email, request id, user code, token, hash or Google's text.
  - Trust model: anyone holding a fresh owner Google access token issued to
    Coder's client can enroll one machine as that owner within the token's hour,
    once per token. Holders: Coder (it stores each owner's Google access and
    refresh tokens: its operators and anyone with its database); Google; every
    workspace of that owner whose template reads the owner's OIDC access token
    (any process in it, and the build's Terraform state); Template Admins and
    Coder owners, who can read Terraform state and, when a template puts the
    token in env, a script, an app command, metadata or a log, the workspace
    API; and Template Admins, who can make a template read it on the owner's
    next build. Nothing ties the request to a workspace or a starting build.
    When the real devbox comes second with the same token it gets
    `already_used`, falls back to the browser and the edge logs it. Any admitted
    Google account with such a token gets a gateway user without visiting the
    page, admitted by the page's own rule. `automaticRefused` tells a token
    holder which check failed. This residual risk is accepted for now
    (Task-1422). Follow-ups: Task-1422 (approve automatically only from the
    address ranges devboxes reach the edge from) and Task-1423 (bring back a
    check with Coder's API, through a service user's read-only token, once
    credentials visible through the workspace API are revoked or expired).
- **MCP token at enrollment** (Task-1410), on both paths: the relay makes its
  token (`pgmcp_` and 32 random bytes from `randomBytes`, the format the page
  mints), sends only its SHA-256 as `mcpTokenHash` with `/enroll/start` or
  `/enroll`, and writes it to `mcp-token` (0600) beside its key, certificate, CA
  and `edge.json`, all only after a 200. The token's plaintext never crosses the
  network during enrollment and no enrollment answer holds one; `/mcp` still
  receives it as the bearer token, and the page's Replace still answers a new
  one. The gateway cannot check the machine's randomness from a hash, as it
  cannot check its private key's. `/enroll` without `mcpTokenHash` enrolls a
  tokenless client as before; such callers are not migrated.
- **Relay approval mode.**
  `gateway:relay enroll --approve --name <text> [--kind devbox|laptop|other] [--owner-token-file <0600 file | ->] --state-dir <dir> --gateway <host:port> --ca <pem file>`
  prints the link and the code, nothing secret, and waits. With
  `--owner-token-file` (`-` reads stdin; otherwise a regular 0600 file opened
  without following a symlink) a devbox sends its owner's Google token as proof:
  at most 2048 bytes after trimming, empty meaning none. It is never written,
  logged or put in argv or a child's environment. On `approval: "automatic"` the
  relay prints "Approved automatically." and polls at once; otherwise it prints
  the reason, then the link and the code. A gateway without `approval` (before
  Task-1410 PR2) means the browser. A start with the proof that times out, fails
  on the network or answers 5xx is sent once more at once without it, with the
  same key and token hash, and the reason shown is `unavailable`; an abort is
  never retried and writes nothing. The first request, if the edge opened it,
  expires unused. It polls every `intervalSeconds`, 5 s longer after each 429;
  after a 5xx or a network error it waits 5 s, doubling to 60 s, until a poll is
  answered again. Every enrollment request (both paths) has a 15 s deadline. It
  gives up 630 s after the start (`expiresInSeconds` + 30 s, its own deadline,
  shorter than the record's 1,200 s retention), on `denied`, `expired`,
  `revoked` or an unknown request (exit 1), or on Ctrl-C (exit 130), writing
  nothing in each case.
- **Client ids.** A client's id, its certificate's CN, is `c_` and 16 random
  base64url characters, so it never starts with `-`. Ids enrolled before the
  prefix keep their shape; one that starts with `-` goes after `--` on the admin
  command line (`clients revoke -- <id>`), where any option comes before `--`.
- **`gateway-client/1.23`** (`gateway/clientMethods.ts`; 1.1 adds the two-phase
  tool methods below, Task-1463, 1.2 a file tool's file answer, Task-1441 P7a,
  1.3 the client-mode upload methods, Task-1441 P8a, 1.4 `git.credential`,
  Task-1446, 1.5 `git.pushTicket`, Task-1447, 1.6 `github.api`, Task-1448, 1.7
  its `credential: "pat"`, Task-1566, 1.8 `forgejo.api`, Task-1607, 1.9
  `compat.save` and compatible accounts, Task-1610, 1.10 read-only `jira.api`,
  Task-1399, 1.11 `keyed.api`, Task-1609, 1.12 `tempo.api`, Task-1608, 1.13 the
  gateway's `tools.changed`, `tools.list`'s `localToolsOff` and `github.api`'s
  `tool`, Task-1551, 1.14 `integrations.status` for GitHub's personal access
  token, Slack and Google, Task-1631 and Task-1464, 1.15 status for Forgejo,
  Context7 and Brave plus the Forgejo instance in hello, Task-1632, 1.16
  `accounts.update` and 1.17 `logins.clear` and `loginRunning`, Task-1616, 1.18
  the accounts' `enterprise` and `priority`, Task-1645, 1.19 the settings
  profile methods and `settings.events`, Task-1652, 1.20 `slack.watch`, the
  internal Slack Watch thread read, 1.21 opt-in tool card payloads, Task-1687,
  1.22 the typed `coder.api`, Task-1695, and 1.23 the
  [Schedule wake protocol](#schedule-wake-protocol), Task-1696. A peer of any
  1.x connects). The edge and Pandeck's link speak 1.23. The relay's git
  credential helper (`relay/gitCredential.ts`) deliberately announces 1.12: it
  makes one `github.credential` request and answers no gateway request, so
  announcing 1.13 would invite `tools.changed` pushes it never serves. 1.12 has
  the PAT minor it needs. On the worker protocol's framing, `client.hello {}`
  answers `{clientId, userId, forgejoInstance}`. The 1.15 field names the edge's
  pinned Forgejo instance as a canonical HTTPS base URL (no userinfo, query,
  fragment, trailing slash or API suffix), or `null` when the edge has no
  instance. Older edges omit it. The other methods include `accounts.list` and
  the gateway's `accounts.changed`, `leases.grant`, `leases.client` (the
  server's own requests, one lease per account and client),
  `leases.bindSession`, `leases.revoke` and `leases.reconcileWorker`, all on the
  calling client's leases and its user's accounts only; `accounts.remove`; and
  the login API below. From 1.16, `accounts.update {accountId, name?, enabled?}`
  answers `{}` and edits a login or compatible account owned by the
  certificate's user. It requires a name or an enabled state and rejects extra
  keys, including `userId`. The edge trims the name, collapses whitespace and
  keeps at most 80 characters, refusing an empty name. Omitted metadata and the
  endpoint revision are unchanged. From 1.18 the update also takes `enterprise?`
  (a boolean) and `priority?` (a safe integer), and it requires at least one of
  the four fields. `accounts.list` and `accounts.changed` give a 1.18 peer every
  login and compatible account's `enterprise` and `priority`; an older peer's
  list carries neither. Pandeck rejects a list whose values have the wrong type
  and keeps its previous mirror.
- **OpenAI-compatible accounts** (1.9, Task-1610). `accounts.list` and
  `accounts.changed` carry the user's compatible accounts, with
  `needsLogin: false` and
  `endpoint: {baseUrl, apiKeyConfigured, thinkingFormat, models, revision}` and
  never a key, but only to a peer whose handshake named 1.9 or later.
  `compat.save {accountId?, name?, baseUrl?, apiKey?, clearApiKey?, thinkingFormat?, models?: {forRevision, list}}`
  answers `{accountId}`: without `accountId` it creates an account (it needs
  `name`; at most 16 per user), with one it edits the user's own account. Each
  save bumps the revision; a changed base URL clears the models, a changed
  origin drops the key. `models` is taken only for the current revision and an
  unchanged URL, else `compat_stale`, so a discovery that crossed an edit never
  overwrites it. Refusals are fixed texts (`COMPAT_FAILURES`: `unknown_account`,
  `compat_invalid_url`, `compat_invalid_key`, `compat_invalid_models`,
  `compat_stale`, `limit_reached`, `integration_busy`, `vault_locked`,
  `vault_unavailable`). `leases.grant` and `leases.client` bind the user's own
  compatible account, with no token file; `accounts.remove` removes it and its
  key. Rename and the gateway-owned enable toggle are supported for compatible
  accounts and logins through `accounts.update` from gateway-client 1.16. The
  gateway page (Task-1617, "The gateway's sign-in and UI") runs the same save
  and removal operations for its signed-in user, so its changes reach clients as
  the same `accounts.changed` pushes and a client cannot tell where a change was
  made. The page's Discover models is an edge call too; its list is stored
  through the same save and reaches clients as the same push. Only the edge
  calls a compatible endpoint, for model requests, a client's Test and the
  page's discovery (a save calls none). It reaches what its host reaches, and
  Pandeck adds no address restriction.
- **Settings profile** (1.19, Task-1652; `gateway/settingsProfiles.ts`). The
  edge keeps one non-secret settings profile (`"default"`) per gateway user in
  `<stateDir>/settingsProfiles.json` (0600,
  `{v: 1, storeId, users: [{userId, profile, revision, entries: [{id, revision, value}]}]}`)
  and serves it as state-change events (`docs/state-sync.md`). Ids are setting
  paths (`^[a-zA-Z][a-zA-Z0-9]*(\.[a-zA-Z][a-zA-Z0-9]*){0,4}$`) plus the
  metadata id `@profile` (`{initialized: true}`), present once the profile is
  initialized. An event is `{kind: "upsert", id, revision, value}` or
  `{kind: "delete", id, revision}`; values are opaque JSON the edge only bounds
  and compares. Read answers and pushes carry `namespace`, the store's random
  persisted `storeId`; revisions compare only within one namespace and user, so
  a deleted store (new id) or a restored one (lower revisions) is detectable.
  `settings.subscribe {}` answers `{namespace, seq, events}` (an upsert per live
  id), `{digest: true}` `{namespace, seq, entries: [{id, revision}]}`;
  `settings.items {ids}` (1-512 distinct ids) answers `{namespace, events}` for
  the ids that exist, with no `seq`; `settings.write {events, mode?}` answers
  `{revisions: [{id, revision}]}` for the touched ids only. Write events carry
  `kind`, `id` and an upsert's `value`, never a revision or `@profile`. A plain
  write needs an initialized profile (`not_initialized`); `mode: "initialize"`
  is a compare-and-set on an uninitialized one (`already_initialized`) that
  upserts `@profile` and the entries in one revision, even with no entries;
  `mode: "replace"` takes upserts only, upserts `@profile` and deletes every
  path it does not name. An upsert whose canonical JSON equals the stored value
  touches nothing, and a batch touching nothing bumps and pushes nothing. The
  one write seam bumps the user's persisted counter once per touching batch,
  stamps the touched ids, writes the file before memory and returns exactly the
  touched events, which the edge pushes as
  `settings.events {namespace, seq, events}` to every 1.19 connection of that
  user, the writer's included; `seq` is per user, in edge memory, one more per
  frame, and a failed send is logged, never retried. Bounds: a value's canonical
  JSON at most 64 KiB and 32 levels deep, at most 512 setting paths (excluding
  the single `@profile` metadata id) and 1 MiB of serialized entries per profile
  after a write, at most 512 events per write. Snapshot/digest decoders derive
  their 513-entry cap as paths + metadata; the push cap is `2 * 512 + 1` for 512
  upserts, 512 deletes and the metadata event in a replace. Refusals are fixed
  texts (`SETTINGS_FAILURES`: `settings_unavailable`, `already_initialized`,
  `not_initialized`, `settings_too_large`), `invalid_params` or
  `state_write_failed`, never a path or value. A missing file is an empty store
  whose `storeId` is persisted at open. Parsing is strict, unlike
  `toolExposure.json`: a read failure, invalid JSON, another version or any
  malformed or duplicate record makes the whole store unavailable until the edge
  restarts, every method refused `settings_unavailable` and the file untouched,
  so an unreadable profile never looks uninitialized. A profile stays when its
  user is removed, inert. Boxes resolve their shared settings from an
  initialized profile (`settings.md` "Gateway client mode: shared settings").
  The first box to reach an uninitialized profile initializes it from its own
  saved settings, and About's Replace replaces it (`settings.md`
  "Initialization" and "Replace"). The box decodes a write answer of up to
  `2 * 512 + 1` revisions (`SETTINGS_FRAME_MAX`), the most a mode write can
  touch, and accepts `@profile` among its ids.
- **Box settings mirror** (1.19, Task-1652; `gatewaySettingsMirror.ts`, driven
  by `gatewayClientLink.ts`, client mode only). Shared settings resolve from it
  while the profile is initialized, and a shared save is one plain
  `settings.write` (`settings.md` "Gateway client mode: shared settings"). A
  write goes out only while the copy is `current` against a supported edge, and
  its echo counts only in the namespace, user and generation it was sent in
  (`writeFence`, `awaitRevisions`). Its edge capability is `unknown` from boot
  until the first published connection, then `supported` or `unsupported` from
  each published handshake (1.19 or later), in memory only; a disconnect keeps
  it. An `unsupported` edge gets no settings call, no timer and no cache write.
  Against a supported edge the catch-up starts after the connection is published
  and `ready` resolved, never awaited: a digest when the cache is this user's,
  otherwise a snapshot. Each `settings.subscribe` and `settings.items` is a
  logical read bounded at 15 s; a timeout sends a cancel and a late answer is
  never decoded. The raw request behind it stays unretired until the edge
  answers or the connection ends, and at most one is unretired per connection
  (`SETTINGS_RAW_MAX`): a due retry, a gap catch-up or a coalesced follow-up
  waits for its retirement and then starts at once if due, never ending the link
  or touching model, lease, tool or control work. One catch-up runs at a time
  per connection, with one coalesced follow-up, snapshot over digest. Only a
  committed subscribe answer (snapshot or digest) sets the namespace and `seq`
  baseline; pushes and `settings.items` never switch the namespace or lower the
  baseline. Within one namespace the baseline never moves backwards (AC15 is
  scoped to a namespace, as the requester ruled on 2026-12-15). A snapshot of
  another namespace starts that namespace's own baseline, even a lower one, and
  replaces the copy, its tombstones and the cache whole with one change. A
  digest with a lower revision than the cache's, more than 512 changed ids, an
  items answer missing a requested id, a refused, undecodable or timed-out read,
  a namespace change or an overflow (256 held frames, 1024 tombstones) falls
  back to a snapshot; a failed snapshot retries after 5 s, 30 s, 2 min, then
  every 5 min. Pushes are held before their connection's first answer and while
  a read is in flight, deletes among them kept as tombstones of their namespace
  so no answer of that namespace resurrects them; while `stale` with no read
  they are dropped for the next catch-up. A push of another namespace takes a
  snapshot whatever its `seq`. An answer becomes `current`, announced and cached
  only once every held frame applied in order on top of it; a held frame of
  another namespace, a gap among them (a digest when the cache is this user's in
  that namespace, else a snapshot) or an undecodable frame meanwhile keeps the
  last copy and takes that follow-up instead. Each published connection is a
  generation: its end drops held frames, tombstones, the timer and the guard,
  and no answer of an ended one applies. The last complete copy is
  `DATA_DIR/settings/gateway-settings.json`
  (`{v: 1, namespace, userId, receivedAt, entries: [{id, revision, value}]}`,
  0600, atomic), written only while `current` and `supported`; a missing,
  unreadable or malformed cache (checked with the snapshot decoder's bounds) is
  no cache and the box starts cold. A cache of another user or namespace is
  replaced by a snapshot. Logs carry counts and codes, never a value. A write
  sent with a fence (Task-1652 PR3) goes out only while the fence's generation,
  namespace and user are the live ones, and resolves `{applied}`: whether its
  echo was confirmed. The copy tracks `appliedRevision`, the highest revision it
  is known to include. Every applied frame, deletes included, raises it. A
  committed snapshot resets it to that snapshot's own entries and applied held
  frames; only a committed digest of the same namespace and user keeps a higher
  earlier value. Held frames count once their catch-up commits, and frames a
  catch-up discarded never count. An id absent from the copy counts as echoed
  once `appliedRevision` reaches its revision, so a delete confirms too. A
  snapshot that lost a delete's revision can still wait to the 5 s bound.
- **Logins** (Task-1385, M11; the edge's `gateway/logins.ts`, the vault's
  `gateway/vaultLogins.ts` behind `VaultPort.login`):
  `logins.start {kind, accountId?, name?}` answers `{loginId, accountId}`; the
  gateway sends `logins.event` (output, URL, code, state) to the starting
  client, which may send `logins.input` and `logins.cancel`. From 1.17,
  `logins.clear {accountId}` answers `{}` and stops the current login for an
  account owned by the certificate's user, whoever started it. Extra keys,
  including `userId`, are refused. Clear does nothing when there is no current
  login or it is committing. It does not release a driver, an uncertain slot, or
  the registration directly. `accounts.list` and `accounts.changed` carry
  `loginRunning` on login accounts only to 1.17 or newer peers. It describes the
  current login, not a cancelled or uncertain driver still settling. Without
  `accountId` on `logins.start` the account is registered at once, needing a
  login, and removed if its first login does not succeed, once that login's
  driver settled. These methods and `accounts.list`/`accounts.remove` run
  through the edge's one user-scoped seam, `gateway/userOperations.ts`, which
  the gateway's page uses too (below): a login's actor is a client or a page
  session. One login per account: the same actor's second start answers its
  running login; another actor of the same user takes it over. The old login
  ends for its actor at once, `cancelled` with "This login was started again
  elsewhere.", and can no longer commit; the new one is answered at once but
  starts its driver only after the account's earlier driver settled, so the
  vault never runs two for one account. If that takes over 30 s, the new login
  ends `error` ("The earlier login did not stop in time. Try again.") and never
  starts later. An account holds a slot while it has a login that is not
  terminal or a driver that has not settled (a cancel or a deadline only asks a
  driver to stop): at most 2 per user and 4 on the edge (`MAX_VAULT_LOGINS`),
  refused `login_unavailable` beyond them; the vault's own admission (4 in all,
  one per account) still answers last. The edge's login manager asks a started
  driver to stop once. A synchronous throw lets a later stop retry. The edge
  does not repeat a remote ask that fails asynchronously; credential commit
  still fails closed, and the vault's own deadline and link-end withdrawal still
  apply. A new account whose owning login ended other than ready is removed
  exactly once, when no driver of it is left, unless a newer login took it over.
  Once the edge granted a login's commit (the vault is moving the credential
  in), nothing takes it over or stops it: a start from elsewhere waits for its
  driver and then runs as a re-login, and the old dialog shows the real outcome.
  A login whose credential was saved never has its account removed, even if
  recording the account then fails (it ends `error`, reason `unavailable`). If
  the vault link breaks under a running login, the vault may still run its
  driver: the login ends for its actor (`unavailable`), but its account's slot
  and any cleanup stay held for the vault's settle bound plus a minute
  (`UNCERTAIN_HOLD_MS`, 11 min 35 s, derived from `VAULT_LOGIN_SETTLE_BOUND_MS`;
  see Remote vault, "Login bound"), since the vault's hello names no running
  logins; only the vault's own refusal of a start counts as "never ran".
  Removing an account while its granted commit is installing is safe: the
  vault's discard runs in the account's writer lane, after that ingest, so
  neither the token file nor its sealed record comes back. Each login runs an
  injected driver (`startGateway`'s `loginDrivers`: the official CLI's
  `claude auth login` as a child with `CLAUDE_CONFIG_DIR` set,
  `claudeLoginDriver.ts`; pi's device-code login, `piSdk/codexLogin.ts`) in a
  fresh directory under the state directory. On success one writer-lane item
  checks the credential and renames it into the account's token file, which
  replaces the whole file; the directory is always deleted. The credential never
  leaves the gateway, and no login hold is taken.
- **The relay** (`relay/`, its own entry and process under Pandeck's server
  account, `node:` only) is the only holder of the client key. It pipes its
  loopback port to the model port (git push requests through the push tunnel
  below) and each connection on its 0600 Unix socket to the client-protocol
  port. Model requests and answers keep their header fields as received, in
  order and with every repeat, without hop-by-hop fields; a request with no
  `Host` gets the edge's address, as Node would set it. Its TLS checks the
  edge's certificate for the enrolled address, never a forwarded `Host`: a DNS
  name is the SNI, and an IP sends none and is matched as an IP (Task-1424
  transport amendment).
  - **Revocation.** At startup the relay checks the client port first. A valid
    welcome needs no model probe. If the client port cannot decide admission,
    the relay tries the model port. An edge 403 on a model, push or reporting
    stream, or the loss of an authenticated client-protocol connection, prompts
    a fresh check of both ports. Only one check runs at a time. The model probe
    sends no HTTP bytes, so an upstream provider cannot match the refusal even
    if its own body says `client_revoked`. The client probe sends only the
    protocol `hello`. The same `refused` frame is also definitive when it is the
    gateway's first frame on an authenticated client bridge. An explicit
    admission refusal on either port logs
    `this client was revoked on the gateway; re-enroll`, publishes a fixed
    owner-only status at `<client socket>.revoked`, and stops `run` with status
    3 after its bounded drain. A reset, timeout, 502, or gateway restart is not
    revocation. The relay does not remove its credentials or re-enroll. Its
    systemd unit uses `RestartPreventExitStatus=3`.
  - **Pandeck client status.** The server reads the last relay run's marker even
    if the relay has already exited. It shows "Revoked on gateway. Re-enroll."
    and checks only that local file every two seconds, without dialing. A
    successful relay start retires the old marker after both listeners bind.
    Pandeck can then connect even if it started before the relay. A failed relay
    start leaves the marker in place. The server also recognizes the
    gateway-client handshake refusal on the trusted local Unix socket. If it
    receives that refusal without a valid local marker, it stops reconnecting
    until Pandeck's server is restarted. Other connection failures still retry.
  - **`git-credential`** (Task-1446, `relay/gitCredential.ts`):
    `relay.js git-credential --socket <relay socket> <operation>` is git's
    credential helper for `https://github.com`, through the relay's own socket.
    On `get` it reads git's attributes (64 KiB at most), opens a client
    connection (up to 4 in all: one plus at most three `git_busy` retries, each
    on a new connection), sends `git.credential` with `host: "github.com"`,
    git's `path` and `access: "read"`, and prints either
    `username=x-access-token`, `password=<token>` and
    `password_expiry_utc=<seconds>` in one write, or `quit=1` with one line of
    its own on stderr, so git asks no later helper and no prompt. It reads a
    failure's message stream but never prints it: every stderr line comes from
    the helper's own table, one per code, plus a generic line for a socket or
    protocol error and hints for a missing `path` (`useHttpPath`) or a request
    that is neither `github.com` over https nor the git route below. Every other
    operation (`store`, `erase`) reads its input and prints nothing, without
    opening the socket. It retries only `git_busy`, at most three times with
    jittered 250, 500 and 1,000 ms waits, all inside a 45 s deadline. It always
    exits 0, needs no state directory, and writes no file and no log; the token
    reaches git only on stdout, never in argv, the environment, stderr or a
    file. Requests the edge sends on that connection (an `accounts.changed`
    racing in) are skipped unanswered, within the frame caps and 4 MiB in all;
    when the helper closes, the edge logs
    `client <id> accounts.changed: failed`, which is harmless. Whoever can open
    the 0600 socket (Pandeck's account and the agents that share it, M17) can
    ask for read git tokens; that is the intended capability. The gitconfig
    block, run as the relay socket's account:

    ```ini
    [credential "https://github.com"]
        helper =
        helper = "!<command that runs relay.js> git-credential --socket <relay socket>"
        useHttpPath = true
    ```

    The empty `helper =` removes only helpers from files git read before this
    one, so the block goes in that account's `~/.gitconfig`, and no source git
    reads after it may define any `credential.helper`, generic or URL-scoped:
    not a repository's `.git/config` or `config.worktree`, an `include` after
    the block, `-c` or `GIT_CONFIG_COUNT`. A later store or cache helper would
    write the token to disk. Check it inside any repository the account uses:
    `git config --show-origin --get-regexp '^credential\..*helper$'` lists the
    block's two lines last. Never set `GIT_TRACE_REDACT=0`. A renamed repository
    is refused under its old name (GitHub's redirect is `git_denied`). On Coder
    devboxes from the Pandeck template the command is
    `/run/current-system/sw/bin/pandeck-relay` and the socket
    `/run/pandeck-relay/client.sock`, a path that survives `pandeck-update`;
    configuring it is Task-1451. On plain NixOS hosts, `gatewayClient.git`
    renders the read block, owner-scoped push rewrites and, with
    `fetchThroughRoute`, a global HTTPS fetch rewrite. Its gitconfig is
    unapplied until `git.enable`, and never reaches PR previews. See
    `docs/deployment.md` "Gateway client units".

    **Route branch** (Task-1447, `gateway-client/1.5`; fetches Task-1567). For
    the relay's git route, which serves fetch, clone and push (one ticket serves
    both), `protocol=http`, `host=127.0.0.1:<port>` (no other host; a port of
    one to five digits, no leading zero) and
    `path=github-git/<owner>/<repo>[.git]` (exactly two segments after the
    prefix), `get` sends
    `git.pushTicket {host: "github.com", path: "<owner>/<repo>[.git]"}` on one
    connection, with no retry, and accepts only exactly `{ticket, expiresAt}`
    with a ticket shaped as the edge mints it (`pdpt_` and 43 base64url
    characters) and a future expiry. It prints `username=pandeck-push`,
    `password=<ticket>` and `password_expiry_utc=<seconds>` in one write, or
    `quit=1` with its own line: "the gateway is too old for git push" for
    `unknown_method`, "the gateway refused this push ticket request" for
    `invalid_params`, else the read branch's lines. Any other `http` host or
    path is refused without opening the socket. A ticket, like the token,
    reaches git only on stdout; `store` and `erase` of one print nothing.

    The Coder push config adds two blocks after the read block, in the same file
    and under the same placement rule. This example does not include the NixOS
    `fetchThroughRoute` option:

    ```ini
    [credential "http://127.0.0.1:<relay port>"]
        helper =
        helper = "!<command that runs relay.js> git-credential --socket <relay socket>"
        useHttpPath = true
    [url "http://127.0.0.1:<relay port>/github-git/castlabs/"]
        pushInsteadOf = https://github.com/castlabs/
        pushInsteadOf = git@github.com:castlabs/
        pushInsteadOf = ssh://git@github.com/castlabs/
    ```

    `<relay port>` is `relay run --port`. git applies `pushInsteadOf` to a
    remote's URL and to a URL on the command line, for pushes only, so fetches
    keep `https://github.com/…` and the read helper. Only those three castlabs
    forms take the route, the owner where the gateway's GitHub App is installed
    today. git matches the prefixes byte for byte, so a remote spelled with any
    other casing (`github.com/Castlabs/…`) is not rewritten: spell the owner
    `castlabs` in remote URLs. A remote with an explicit `pushurl` is not
    rewritten either. A push that is not rewritten (another owner, another
    casing, a `pushurl`) never takes the route: no ticket is minted and no user
    token is used. Fetches of SSH-form remotes need
    `url."https://github.com/".insteadOf = git@github.com:` for the read helper
    (Task-1451). Where `pushInsteadOf` matches it wins for the push; where it
    does not, git applies that general `insteadOf` to pushes too, so an scp-form
    remote of another owner or casing (`git@github.com:other/r.git`,
    `git@github.com:Castlabs/r.git`) pushes to `https://github.com/…`, not over
    the account's SSH key. An `https://github.com/` push, rewritten that way or
    spelled so, gets the read block's helper, whose empty `helper =` drops the
    account's own: it answers a read installation token or refuses, so such a
    push fails at GitHub. Check both blocks with
    `git config --show-origin --get-regexp '^(credential|url)\.'`: each
    credential block's two helper lines come last, from the account's
    `~/.gitconfig`. The empty `helper =` for the loopback URL means a `store` of
    a ticket reaches only this helper, which ignores it.

    On plain NixOS, `git.fetchThroughRoute` adds
    `insteadOf = https://github.com/` under the relay's `/github-git/` URL, plus
    an identity `pushInsteadOf` under `https://github.com/`. The identity rule
    keeps ordinary HTTPS pushes direct unless a longer `pushInsteadOf` for
    `git.pushOwners` matches. An explicit HTTPS `pushurl` bypasses
    `pushInsteadOf` but still matches `insteadOf`, so it takes the route
    regardless of owner. This option leaves SSH fetches unchanged. The loopback
    credential block is present if either fetch routing or an owner-scoped push
    rewrite is enabled, after the read block and under the same helper placement
    rule. The route serves only smart Git fetch and push requests; it does not
    serve Git LFS endpoints.

    **Namespace block and route URLs** (Task-1567, Coder). Fetch, clone and push
    of the user's own repositories, and of repositories the gateway's GitHub App
    does not cover, also take the route; the edge picks the credential per
    request (Git route below). The namespace block goes after the push blocks,
    in the same file and under the same placement rule:

    ```ini
    [url "http://127.0.0.1:<relay port>/github-git/<login>/"]
        insteadOf = https://github.com/<login>/
        insteadOf = git@github.com:<login>/
        insteadOf = ssh://git@github.com/<login>/
    ```

    `<login>` is the user's GitHub login in lower case, matched byte for byte as
    `castlabs` is, so a remote spelled with other casing stays direct. The
    trailing `/` keeps `<login>-other/…` off the route. `insteadOf` rewrites
    fetches and pushes, so every repository under `<login>` takes the route,
    covered ones included: those fetch with a read installation token and push
    with the user token, never the personal access token. The prefix is longer
    than Task-1451's `git@github.com:` read rewrite, so it wins for the scp
    form. An explicit `pushurl` under `https://github.com/<login>/` is rewritten
    too (unlike `pushInsteadOf`, `insteadOf` applies to it); one outside the
    namespace stays as written. `castlabs` keeps its split: direct fetch with
    the read helper, push through `pushInsteadOf`.

    An uncovered repository under any other owner (an App owner such as
    `castlabs` included) is selected per repository by its explicit route URL,
    `http://127.0.0.1:<relay port>/github-git/<owner>/<repo>.git`, as the clone
    URL or set with `git remote set-url origin <route URL>`. There is no
    per-repository `insteadOf` line, because `insteadOf` matches a prefix: a
    line for `castlabs/foo` would also rewrite `castlabs/foo-bar`.
    `gitHosting.ts` reads the route URL as its github.com repository. Without
    the block or a route URL, a direct fetch of such a repository ends in the
    read helper's `git_denied`, since a credential helper cannot redirect a URL.
    `git ls-remote --get-url <url>` shows where a URL goes;
    `relay/gitPushConfig.test.ts` runs all the blocks together with real git.

  - **Push tunnel** (Task-1447 M3, `relay/pushTunnel.ts`). The loopback port is
    one `net` listener (startup error, address, close and the drain are its). It
    reads each connection's first bytes, at most 17: a first request line
    starting `GET /github-git/` or `POST /github-git/` goes to the tunnel; any
    other is put back (`unshift`), handed to the model server and resumed. The
    model server never listens, so its connection lifecycle depends on the
    runtime. Node tracks handed-on sockets once the server saw `listening`,
    which the relay emits at startup: `headersTimeout`, `requestTimeout`,
    `keepAliveTimeout` and the `closeIdleConnections()` of the relay's close
    apply as on a listening server, and `close()` stops the tracking. Bun 1.4.2
    applies `headersTimeout`, `requestTimeout` and `keepAliveTimeout` only to
    sockets its own listener accepted; of the lifecycle it keeps only
    `closeIdleConnections()` for a handed-on socket, so a stalled head or body
    and an idle kept-alive connection would stay open until the relay's close.
    Under Bun the relay therefore runs that lifecycle itself
    (`relay/modelLifecycle.ts`), from the model server's own values and with no
    new ones: the head and the request measured from the accept for a
    connection's first message and from its first byte for a kept-alive
    connection's next one, checked every `connectionsCheckingInterval`, idle
    keep-alive closed `keepAliveTimeout` plus `keepAliveTimeoutBuffer` after the
    response, each by destroying the socket as the server's `clientError` does.
    A partial next head does not stop the keep-alive deadline; only a parsed
    request does, as on both runtimes' listening servers. A CONNECT leaves that
    lifecycle, as on a listening server. Where the clocks start: the configured
    protections run from the accept, so a silent or slow connection holds
    nothing past them (D35). That is the relay's own contract, not a copy of
    either runtime: a natively listening Node starts a late first message's
    clocks at its first byte, and a natively listening Bun 1.4.2 matches neither
    exactly. After a hand-on both runtimes would start the first message's
    clocks at the hand-on, after the sniff read up to 17 bytes, so the sniff
    records the accept time and the relay measures the first message from it on
    both runtimes (on Node only until that request is whole; Node's own tracking
    does the rest). A connection that has not been routed yet is closed by the
    sniff at the model server's `headersTimeout` or the sniff's own 60 s,
    whichever comes first, both from the accept. With `headersTimeout` at 60 s
    both are 60 s. A natively listening Bun 1.4.2 closes a connection that sends
    nothing after about 12 s, whatever `headersTimeout` says (about 3 s with a 2
    s one); the relay does not copy that and keeps the configured 60 s.
    Pipelining: Bun's parser for handed-on sockets binds each request's response
    to the socket at once and loses a request whose head completes while the
    previous response still runs ("Socket already assigned"). Under Bun the
    relay therefore hands that parser one message at a time
    (`relay/modelPipeline.ts`): it finds each request's end from the raw bytes
    with the push tunnel's head parser and body trackers, only observing, and
    holds what follows, with the socket paused, until that response finished. A
    body is framed by HTTP/1.1's rules for every method, a GET's included (the
    tunnel's refusal of a GET body is its own). Every pipelined request is
    answered, in order, as by a listening server. The throw happens outside any
    handler and ends the whole relay process (F050), so bytes past a message the
    gate cannot follow never reach that parser blind. A held message's clocks
    run from its arrival, not its release (D38): the gate frames every byte once
    more as it arrives, and the lifecycle measures the first message not yet
    whole from that arrival, while the previous response still runs, so a
    stalled pipelined head or body closes the connection at its configured
    deadline even mid-answer, as a listening server does. Bytes that arrive
    while the socket is paused are timed when read. A `CONNECT` turns the gate
    off for that connection: Bun's parser leaves the socket to the CONNECT
    handler, and every byte passes as before. Any other message it cannot frame
    (not HTTP/1.1 origin-form, which includes HTTP/1.0; more than one
    `Content-Length` or `Transfer-Encoding`, both, a coding other than `chunked`
    or a bad length; `Upgrade`, which the model server never takes; an `Expect`
    other than `100-continue`; a head past 16 KiB or 100 lines) never reaches
    the parser whole: at that message's boundary, when every earlier response
    has finished, the gate answers a bodiless `400` (`431` for the head bounds,
    `417` for the `Expect`) with `Connection: close`, ends the connection and
    drops what the client still sends. A chunked body the tracker refuses
    midway, whose response may already be running, closes the connection without
    an answer. Only that connection ends; before F050's correction, HTTP/1.0,
    the `Expect` and an over-long head with a request behind them each ended the
    process too. The packaged-Bun rows for these (F044 pipelining, F041 delayed
    first byte, no bytes and prefix hold, G2, D38, and F050's on the shipping
    `relay.js run` in a child of its own) are
    `scripts/fixtures/bun-relay-model.ts`, run by `bun-git-push-check.mjs` in
    its `gate`, `quick` and `model` modes (`docs/deployment.md`). A
    `/github-git/` request on a model connection after its first gets the 421
    below; everything after it on that connection is drain, so a pipelined
    request or CONNECT is never acted on. One request per push connection: git's
    head, bounded at 16 KiB and 100 lines within 60 s of the connection (sniff
    included; past it the connection closes unanswered), is parsed by the
    relay's copy of the edge's framing rules (`relay/pushFraming.ts`, pinned to
    `gateway/gitPushFraming.ts` by `pushFraming.test.ts`). Admission is the
    model path's: one fresh `<boot>:<n>` rid and one slot. Each push opens a
    fresh mutual-TLS connection to the model port offering only ALPN
    `pandeck-push/1`, never the pooled agent; every push socket is half-open
    capable. The head goes on rebuilt (hop-by-hop fields but `Transfer-Encoding`
    dropped, every `x-pandeck-*` dropped, exactly one `x-pandeck-relay-id`
    added); bytes after it pass unchanged both ways, and only the edge's final
    status line is read. The edge's FIN ends git's side once its bytes are
    written; git's FIN ends the edge's; an edge lost after its answer started
    cuts git's socket. Relay-local answers are one `text/plain` write with
    `content-length`, `connection: close` and `Pandeck gateway: <text>`: 502
    "the gateway could not be reached." (no edge connection or no byte from it),
    502 "the gateway is too old for git push." (another or no ALPN, as from an
    edge without the route, so a rolled-back edge never sees a push), 400 "This
    route serves git push to github.com only." (a head over its bounds,
    malformed or without valid framing), 421 "push requests need their own
    connection; try again.", and the model path's marked 503s for a full queue
    or a closing relay. Each is whole on the wire before the drain: git's bytes
    are read and discarded until its request message ends (the relay's tracker
    copy, only here), git ends its side, or 2 s pass; then FIN, and destroy 500
    ms later. Once body bytes went to the edge only git's FIN or the 2 s end it.
    The tunnel does not look at the service, so it carries fetches (upload-pack)
    exactly as pushes; its local texts still say "push" for both. Each admitted
    request (a full queue is only counted) is one record under a fixed path
    (`/github-git/info-refs`, `/receive-pack`, `/upload-pack` or `/other`; a
    relay before Task-1567 shows an upload-pack POST as `/other`): `observed`
    with the edge's status; `refused` for the 400 and 421; `failed` with the
    connect error code or `edge-unreachable` (also for a too-old edge),
    `client-closed` when git went before the answer was whole, or
    `relay-closing`. The edge ignores relay records whose rid it saw. Nothing
    logs a request string, header value or body byte.
- **The server** (`gatewayClientLink.ts`) speaks the client protocol through the
  relay's socket, mirrors the gateway's accounts into the profile registry and
  gives engines the relay's loopback URL. Settings' existing UI drives the
  gateway (`remoteLogins.ts`): adding an account starts its first login, the
  login dialog receives both providers' login events (Claude's output, read only
  for its authorization URL, Codex's URL and code as one `device` message, never
  on the account), Cancel sends `logins.cancel`, also while the gateway's start
  has not answered yet (it is latched and forwarded once the login id is known),
  and delete calls `accounts.remove`. Rename and the enable switch use
  `accounts.update` on gateway client 1.16 or later; against an older gateway
  they answer "Update the credential gateway to rename or disable accounts."
  From 1.18 (Task-1645) the Enterprise switch and Priority use it too, and
  Automatic routing reads them from the mirror as in local mode. Against an
  older gateway a change that includes either answers "Update the credential
  gateway to change Enterprise or Priority." and the server sends no part of it.
  These settings are shared across the user's clients. The edge keeps Enterprise
  and Priority beside the account's owner in `clients.json`, not in the vault's
  profiles. They stay through a rename, a toggle, a compatible save, a
  successful login of the account and an edge restart, and go when the account
  is removed (by a client, the gateway page, or a first login that ends other
  than ready). An account published again under the same id starts at Enterprise
  off and Priority 0. The edge's machine pool ranks its candidates by Priority
  and treats Enterprise accounts as ordinary candidates (Task-1647). Rolling the
  edge back below 1.18 loses them per account: the older build keeps the stored
  values through unrelated registry writes, but its next owner write for an
  account (an update, a compatible save or a successful login) drops that
  account's values. Disabling an account takes it out of the gateway's machine
  pool without revoking granted leases. From 1.17, when a gateway login runs and
  this server is not driving it, the account card offers Clear in place of
  Connect. Clear targets whichever login is current when it reaches the gateway,
  including one started on the gateway page or by another client of the same
  user. A committing login finishes. A cancelled first login removes the account
  once its driver settles. This is separate from `loginStuck`, which describes a
  pause in local token renewal. The server sends neither an update nor a Clear
  to an edge that lacks that method. After an attempted mutation it re-lists
  once and never repeats the write. A failed list leaves the mirror to the next
  push or reconnect and does not turn a confirmed mutation into an error. If the
  edge cannot save the registry, the change remains in its memory and that write
  sends no push. The next successful registry write saves it; a restart before
  then reloads the old value. An OpenAI-compatible account
  (`remoteCompatAccounts.ts`, gateway client 1.9) is created and edited with
  `compat.save`; its Test lists models through the relay's
  `/compat<base path>/models` with a server lease, so the key never reaches the
  server, and saves them for the revision it read. The mirror holds its endpoint
  without a key; a revision change counts as an account change, so runtimes
  register it again. Against an older gateway nothing is sent and the save
  answers "the gateway does not support OpenAI-compatible accounts yet; update
  it". The gateway sends a login's events only over current connections, so a
  lost connection marks the server's running logins interrupted; after the next
  connect each is cancelled on the gateway. An `unknown_login` answer, to that
  cancel or to the user's, means the gateway no longer runs it: the dialog ends
  with "The gateway connection was interrupted. Start the login again." and the
  account shows the mirror's state. Otherwise the gateway's own terminal event
  ends it. Known limit: a start whose answer is lost with the connection can
  leave the gateway's login running until its 10-minute timeout; a retry from
  the same client rejoins it (without the device code or output it already
  sent), a start from elsewhere takes it over, and Cancel ends it. This
  credential ownership does not move Claude's local runtime/transcript
  directories: Pandeck's one-time Default transcript import and startup gate
  still apply before the client link starts (`docs/credential-distribution.md`).
- **Gateway tools** (Task-1398, Slack Task-1455, Confluence Task-1439, GitHub
  Task-1449, Google Task-1575, `remoteTools.ts`,
  `tools/gateway/remoteToolGroup.ts`). On every connect the link calls
  `tools.list` after `accounts.list` and the first reconcile, and publishes the
  connection and resolves `ready` only after it applied that listing, never for
  a closing link or a dial that ended meanwhile. An edge without tools
  (`tools_unavailable` or an unknown method) counts as an empty listing. Pandeck
  accepts at most 64 entries, each a read tool (`effect: "read"`) whose
  `actionKey` prefix names a mapped product, within the bounds the edge's
  `gatewayTools/tools.test.ts` checks (name, 1,024-character description,
  4,096-character object schema), a write named in `WRITE_TOOLS` or a file tool
  named in `FILE_TOOLS` (both below); a name listed twice is dropped, and so is
  any other entry that carries a `file` key. One table in `remoteTools.ts` maps
  the products, `jira`, `slack`, `confluence`, `github` and `google`, each to
  its Settings toggle (`jira.enabled`, `slack.enabled`, `confluence.enabled`,
  `github.enabled`, `google.enabled`); any other prefix is dropped. A product
  with a read-name list (`PRODUCT_READS`) accepts only those names: Confluence
  accepts `confluence_search`, `confluence_get_page` and `confluence_lookup` as
  reads, and GitHub the edge's eleven one-shot reads
  (`github_list_repositories`, `github_search_repositories`,
  `github_search_code`, `github_get_content`, `github_search_issues`,
  `github_get_issue`, `github_get_pull_request`, `github_org_activity`,
  `github_list_actions_runs`, `github_get_actions_run`,
  `github_get_actions_job_log`), and Google the edge's five reads
  (`google_calendar_list_events`, `google_drive_search_files`,
  `google_drive_get_file`, `google_gmail_read`, `google_meet_list_records`), so
  any later tool of theirs, notifications included, stays out until a change
  admits it. `google_gmail_archive` and `google_drive_upload` (Task-1713) are
  admitted only as two-phase writes ("Gateway writes"), and
  `google_drive_download` only as a file tool ("Gateway file tools"). The two
  reserved server-only reads, `google_drive_preview` and
  `google_gmail_thread_preview` (`SERVER_READS`), require their exact
  `google:drive_preview` / `google:gmail_thread_preview` action key, read
  effect, no `file` key and bounded description/object schema. They can be
  dispatched privately but never enter any agent catalog. Jira and Slack have no
  list. Every agent-visible name accepted in a boot stays in the catalog for
  that boot. Each product has a deferred catalog group that replaces its local
  group: `gateway-jira` replaces `jira` and is gated by `gatewayJira` (connected
  and Settings → Jira enabled); `gateway-slack` replaces `slack` and is gated by
  `gatewaySlack` (connected and Settings → Slack enabled); `gateway-confluence`
  replaces `confluence` and is gated by `gatewayConfluence` (connected and
  Settings → Confluence enabled, independent of Jira's toggle); `gateway-github`
  replaces the four local read groups `github-repositories`, `github-code`,
  `github-collaboration` and `github-activity` and is gated by `gatewayGithub`
  (connected and Settings → GitHub enabled; no PAT needed); `gateway-google`
  replaces the four local groups `google-calendar`, `google-drive`,
  `google-gmail` and `google-meet` and is gated by `gatewayGoogle` (connected
  and Settings → Google Workspace enabled; no local Google token needed or
  read). The four local card reads, `google_calendar_list_events`,
  `google_meet_list_records`, `google_drive_get_file` and `google_gmail_read`,
  accept optional `render` in Pandeck and show the local Google cards. Pandeck
  strips `render` before the gateway call. With `render: true`, Calendar enables
  descriptions, Meet records and artifacts; Meet enables space details,
  participants, participant sessions, Calendar matches and artifacts. Both
  default to full detail while preserving an explicit `detailLevel`. Drive get
  and Gmail only strip the flag. If the edge schema itself declares `render`,
  Pandeck leaves schema and args unchanged. For successful rendered reads with a
  JSON object and boolean `renderRequested`, Pandeck sets
  `renderRequested: true` and replaces `presentationGuidance` with local card
  guidance telling the agent not to repeat the full result in text. All other
  payload fields are preserved. This also applies when the edge declares
  `render`. Errors, non-JSON answers, unmarked payloads and non-rendered calls
  stay unchanged. Gmail search is an accepted client-mode exception: its compact
  rows retain label icons but omit per-message summaries from the payload. Gmail
  row expansion and Drive card links load their previews through the gateway's
  server-only reads, without a local Google token (`googlePreviewHttp.ts`,
  `docs/settings.md`). In client mode `github-ci` keeps only
  `github_watch_pull_request_checks` and `github_get_ref_checks`, which run
  here, on `github.api` for a covered repository ("GitHub API forwarding"), with
  their wait and background modes. `github_list_notifications` is a gateway read
  in `gateway-github`, run on the edge with the user's personal access token
  there (Task-1551 B1, Task-1615; "Tools on the edge"); Pandeck's local Settings
  token plays no part in client mode. `gateway-github` also holds the file tool
  `github_download_file` (below); in server mode its local twin sits in
  `github-code`. A private repository outside the GitHub App's selection is
  reached by these tools only through the user's personal access token on the
  gateway ("Tools on the edge", Task-1566); git for it goes through the edge's
  git route with that token (Task-1567, "Git route: credential"). A connect, a
  lost connection and a product's toggle reach live sessions as
  `tools/list_changed` and pi's gate command. The read tools are
  `sideEffects: "none"`, so Plan keeps them, and a remote name equal to another
  tool of the persona is left out. Before every call the tool checks the
  connection, its product's toggle and that the latest listing still offers it,
  with no gateway call otherwise; then `tools.call` goes out on the link's
  connection, bounded at 40 s by a cancel (the request stays until the edge
  answers or the connection ends; that late answer is dropped), except
  `google_calendar_list_events`, `google_meet_list_records` and the server-only
  `google_gmail_thread_preview`, bounded at 130 s to outlast their 120 s edge
  deadlines. Drive preview keeps 30 s on the edge / 40 s on the link. Both
  bounds preserve caller cancellation and drop late answers. Only the edge's
  `tool_error` and `invalid_params` texts reach the agent; every other failure
  is Pandeck's fixed text. A pi open (new, existing, fork or staged replacement)
  waits up to 10 s for the boot's first listing and is otherwise refused with
  the gateway-unavailable text, so its up-front tool registration holds the
  gateway's tools.
- **Hidden gateway tools** (Task-1551, `remoteTools.ts`, `gatewayClientLink.ts`;
  the user's switches are "Tool exposure policy" under "Tools on the edge"). On
  the gateway's `tools.changed` (1.13) the link calls `tools.list` again: one
  run at a time and at most one more after it, however many pushes arrive
  meanwhile. A push that arrives while the link is still connecting relists once
  the connection is published. A listing for a connection that is no longer
  current is dropped, and a failed relist keeps the current tools. A 1.13 answer
  also carries `localToolsOff`, the Pandeck-hosted tools (the eleven GitHub
  writes and `github_get_ref_checks`, which Pandeck runs itself on `github.api`)
  the user turned off for Pandeck. Pandeck keeps only those names and fails a
  listing whose field is not an array. An edge before 1.13 sends neither, so
  nothing is turned off there. The hidden names are every gateway name accepted
  this boot that the latest listing does not offer, plus `localToolsOff`,
  sorted. They travel as the integration gates' `gatewayToolsHidden`
  (`tools/toolPolicy.ts`), compared by value. Claude's per-call active set and
  pi's snapshot leave them out, `find_tools` loads none of them, and a change
  reaches live sessions once, as `tools/list_changed` and pi's gate command. A
  stale Claude call is refused by `resolveSessionTool`. A stale pi call is
  refused by the server binding (`piAppToolUnavailableReason` in
  `piSdk/piStore.ts`) before its execute, its config and any transport, with
  "The gateway no longer offers <name>.". Plan mode's refusal comes first.
  Accepted limit: a pi session registers its tool universe at open, so a gateway
  tool first listed after that is available only to a session opened later. A
  known tool that was hidden at open comes back when the gateway offers it
  again. Each GitHub write and `github_get_ref_checks` builds its config with
  its own name (`githubWriteConfigFor(owner, repo, tool)`, `githubToolConfig` in
  `remoteGithub.ts`). The link adds `tool` to that `github.api` request only
  when the current connection's handshake named 1.13 or later, deciding for each
  send, so a retry after a reconnect to an older edge sends none. The edge's
  `github_tool_off` shows "This tool is turned off for Pandeck on the gateway
  page.", is not retried and keeps the coverage. Log lines:
  `the gateway speaks <version>` on each connect,
  `tools listed again: <n> tool(s), <m> turned off` and
  `tools.list: <code>; keeping the current tools`.
- **Gateway writes** (Task-1463 P6b, `WRITE_TOOLS` in `remoteTools.ts`,
  `tools/gateway/remoteWrites.ts`, `tools/gateway/remoteApply.ts`).
  `jira_mutate_issue`, `confluence_mutate_page`, `google_gmail_archive`
  (Task-1576) and `google_drive_upload` (Task-1713), listed by the edge as
  two-phase writes, join their product's gateway group under the local tool's
  name, description, schema and `sideEffects` class, so Plan leaves them out. A
  call rechecks the connection, the toggle and the listing, then runs
  `tools.prepare`, which writes nothing; it checks the proposal and raises the
  local `jiraIssue`, `confluencePage`, `gmailArchive` or `googleDriveUpload`
  card with context `{via: "gateway"}`. The Gmail and Drive cards also carry the
  gateway's Google account id as `googleSubject` (server-only context, printable
  ASCII up to 253 characters, never in the body), its apply's `site`; the card's
  title, summary, items and the tool's text are the local tool's
  (`gmailArchive.ts`, `googleDriveUpload.ts`, shared by both modes). A Drive
  proposal must carry no warnings and exactly one item, closed-checked by the
  leaf; its result link must be a Drive or Docs link (`isDriveResultLink`),
  never the `https://<site>/` rule. Only that kind's executor applies it,
  through `tools.apply` bounded at 55 s (an upload's at `uploadApplyCallMs(W)`,
  below), never with local credentials and never locally as a fallback. The
  shallow prepare, apply and failure-`itemEffects` decoders accept up to 200
  records; each product keeps its own closed check: Atlassian proposals allow
  10, Gmail archive allows 200 and Drive upload 1. Its guards, outcome table,
  texts and rollback are in `docs/approvals.md` "Gateway-prepared cards".
- **Gateway uploads** (Task-1441 P8a, Task-1704 PR-C,
  `tools/gateway/remoteUploads.ts`, the edge's side under "Client-mode
  uploads"). In `confluence_mutate_page` and `jira_mutate_issue`,
  `uploadAttachment` items, and in `google_drive_upload` (Task-1713) its one
  `create` or `replace` item, keep the local schema, `sourceAttachmentId` or
  `sourcePath`, and Pandeck resolves the source as the local tool does. Which
  items upload is each write's own predicate (`UploadRule.uploadItem` on its
  `WRITES` row: `isJiraUploadItem`, `isConfluenceUploadItem`,
  `isDriveUploadItem`), used for the freeze, the binding and the apply's
  streams; no rule is shared across products.
  - **Freeze.** Before `tools.prepare`, a stat pre-check of every upload item
    reads and copies nothing: the local tool's texts for a missing, empty or
    oversized source, then "These uploads total more than 100 MiB, which is the
    limit through the gateway; nothing was written. Split them into smaller
    changes." when the items total more than 100 MiB (W, every upload item
    counted). The items then freeze in order under one 100 MiB work budget
    (`statUploadSource` and `freezeUploadSource` in `confluenceAttachments.ts`):
    a repeated session attachment reuses its freeze, any other source must still
    fit on a fresh stat and is read at most one chunk past what is left, so a
    source that grows meanwhile is refused the same way. A host path is copied
    under a staging id the call chose (`p8a-` and 16 hex digits). On a freeze
    failure discard only this call's copies. Once prepare starts, discard only
    if the approval store confirms no card references them. A failed
    notification can follow a committed card; it does not make the copies
    disposable. Existing session attachments stay.
  - **Prepare and binding.** The wire items name each frozen copy by
    `sourceAttachmentId`, and `tools.prepare` carries
    `uploads: [{stagedAttachmentId, name, mimeType, size, sha256, source}]`.
    Before any card is persisted, each prepared upload row must carry its frozen
    source exactly (staged id, digest, size, source, media type) and a target
    name by the local rule. Jira takes the trimmed `fileName` or the source
    name, maps empty MIME to `null`, and cannot replace by attachment id.
    Confluence keeps MIME as declared and the site's title for replacement.
    Drive keeps the requested `operation`, and the attachment's `fileName` and
    `mediaType` must be the core's for that source (`driveAttachmentOf`: the
    shown source name and its media type); the Drive name is the row's own. A
    row naming a source this call did not freeze, or any other mismatch, is "The
    gateway answered something this server can't show as a proposal; nothing was
    prepared." So an answer cannot select another local file.
  - **Apply.** Approved, the executor reads one stream per staged id from the
    card (items sharing one must agree, W at most 100 MiB), then sends
    `uploads.open` with the streams and W (30 s), then each staged copy in 1 MiB
    chunks, one `uploads.put` outstanding at a time (30 s each), checking each
    copy still has its approved size and digest. Then the P6-O4 fence runs with
    nothing awaited before `tools.apply {…, uploadId}`, on the port that sent
    the bytes, bounded at `uploadApplyCallMs(W)` (`gatewayClientLink.ts`): the
    edge's `uploadApplyDeadlineMs(W)` plus 10 s, at most 155 s. An open or put
    refusal shows the edge's fixed text with "Nothing was written." (P8A-V10-O1;
    an expired upload is not a changed file); a changed copy, or a put answer
    whose `received`, `streamComplete` or `sealed` is not what that put should
    give, reads "The approved file is no longer the same on this server; nothing
    was written. Ask for the upload again."; an open or put the link can't ask
    or that is not answered is unreachable. A failure before `tools.apply` is
    sent releases only an upload this attempt opened and claims nothing was
    written. Busy open owns nothing to release. After the send, the outcome
    table applies with the product's upload text (`docs/approvals.md`). Pandeck
    releases nothing: the edge releases an upload an apply took itself. None of
    these outcomes discards the card's staged copies. Whether a copy is
    committed is read from cards of the call's own kind (`jiraIssue`,
    `confluencePage` or `googleDriveUpload`) that name it.
  - **Deploy Jira uploads edge first.** A PR-B Pandeck still refuses uploads
    locally against the new edge. A new Pandeck against a PR-B edge gets the
    missing-context refusal below; a pre-PR-B edge refuses the operation at
    argument checking. In both cases Pandeck raises no card and discards its new
    copies. If the edge rolls back to PR-B after preparing a card, its apply
    refuses before credentials, retires the consumed upload and leaves the card
    failed with nothing written.
- **Gateway file tools** (Task-1441 P7a, `FILE_TOOLS` in `remoteTools.ts`,
  `tools/gateway/remoteFiles.ts`). `confluence_download_attachment`, listed with
  `effect: "read"`, `actionKey: "confluence:read"` and
  `file: {limitParam: "maxBytes", defaultBytes, maxBytes}`, joins
  `gateway-confluence` under the local tool's name, label, description, schema,
  search hint and `sideEffects` class (`local`), so Plan leaves it out. The
  entry is accepted only when `limitParam` is the tool's own, `maxBytes` a safe
  integer from 1 to the local cap (100 MiB) and `defaultBytes` from 1 to
  `maxBytes`; otherwise it is dropped, never read as a read tool. A call checks
  the connection, the toggle and the listing, then sets E, the most bytes it
  takes: the listing's `maxBytes`, or the call's `maxBytes` (non-numbers mean
  `defaultBytes`; truncated and clamped to 1..100 MiB) if smaller. It sends
  `tools.call` as a file call, bounded at 215 s (`FILE_CALL_MS` in
  `gatewayClientLink.ts`: the edge's 150 s deadline, 60 s for up to 102 MiB to
  arrive, 5 s slack). The link reads the answer only with `decodeFileAnswer`
  against E: a file over E, a digest that does not match or any other shape is
  refused before anything is kept. On the answer the tool checks the caller's
  abort, then the connection, toggle and listing again with the same limits;
  then the adapter checks the edge's text exactly (status, `pageId` and the six
  attachment fields with their bounds; `fileSize` and `version` safe integers;
  `downloadUrl` an `https://` URL of at most 16,384 characters,
  `CONFLUENCE_DOWNLOAD_URL_MAX_CHARS` in `confluenceDownload.ts`, room for a
  long non-Latin name percent-encoded; the edge does not bound it, so a longer
  one arrives with its file and is refused), stages the bytes once into the
  session's attachments under the edge's name and MIME type, and answers the
  local tool's result byte for byte (`test/confluenceDownloadOracle.ts`).
  `github_download_file` (Task-1566), listed with `actionKey: "github:read"` and
  the same `file` shape, joins `gateway-github` the same way under the
  definition its server-mode twin shares (`githubDownload.ts`, class `local`).
  Its adapter checks the edge's text exactly: `status: "saved_file"`,
  `repository` of 1 to 201 characters, `path` of 1 to 4,096, `ref` null or 1 to
  255, `sha` 40 lowercase hex characters, `size` a safe integer and `lfsPointer`
  a boolean, and nothing else; it stages the bytes under source `github` and
  answers `githubDownloadResult`, the twin's result. `jira_download_attachment`
  (Task-1704), listed with `actionKey: "jira:read"` and the same `file` shape
  (50 MiB default, cap 100 MiB, `JIRA_FILE_MAX_BYTES`), joins `gateway-jira`
  under the local tool's definition (`jiraAttachments.ts`, class `local`). Its
  adapter checks the edge's text exactly: `status: "saved_attachment"` and an
  `attachment` of exactly `id` (a numeric Jira id), `filename` (at most 512
  characters), `mimeType` and `author` (null or at most 255), `size` (null or a
  safe integer) and `created` (null or at most 64), and nothing else; it stages
  the bytes under source `jira` and answers the local tool's result, so local
  and client mode agree field for field and byte for byte
  (`tools/jira/jiraDownloadOracle.test.ts`). `google_drive_download`
  (Task-1576), listed with `actionKey: "google:drive_download"` and
  `file: {limitParam: "maxDownloadBytes", defaultBytes, maxBytes}` (50 MiB
  default, cap 100 MiB, `GOOGLE_DRIVE_FILE_MAX_BYTES`), joins `gateway-google`
  under the gateway definition in `googleDriveDownload.ts` (label "Google Drive:
  Download", class `local`): one file, with no folder, ZIP or `maxFiles`; the
  server-mode tool keeps its own definition. Its adapter checks the edge's text
  exactly: `status: "downloaded_file"`; `driveFile`, the closed projection
  (`checkDriveFileProjection`: only the local metadata fields, `id` required,
  each value within its bound, links `https://` of at most 2,048 characters,
  `size` a decimal string, people only `displayName` and `emailAddress`);
  `exportMimeType` null or a MIME type of at most 255 characters; `sourceBytes`
  a safe integer; and nothing else. Before staging, `sourceBytes` must equal the
  file's length, an export's type the file's MIME type, and the edge's name
  exactly the one the shared plan derives from `driveFile`'s name (else id) and
  `exportMimeType` (`driveDownloadName`: cleaned, then the export's extension);
  it is compared, never cleaned again, since a truncation may end on a space.
  The bytes are staged as the local tool stages them: a session artifact (kind
  `download`, directory `google-drive`), not a session attachment. The answer is
  the local single-file result in its key order, with `file` normalized in the
  user's time zone (`FileAdapter.stage`). A plain success is refused: no local
  tool has one. `slack_file_read` (Task-1614), listed with
  `actionKey: "slack:read"` and
  `file: {limitParam: "maxDownloadBytes", defaultBytes, maxBytes}` (10 MiB
  default, cap 20 MiB, `SLACK_FILE_MAX_BYTES`), joins `gateway-slack` under the
  local tool's label, description and schema (`slackFileRead.ts`, class `none`,
  so Plan keeps it). Both its answers are checked exactly against the local
  shapes: `capability: "file_read"`; `identity` exactly the local five keys;
  `origin` only `conversation`, `messageTs` and `threadTs` strings; `file` only
  the local projection's keys, `id` an `F` id, `size` a safe non-negative
  integer, `isExternal` a boolean and `permalink` one `isSafePublicLink`
  accepts. A plain answer takes a local status with exactly that status's keys
  (`file` exactly `{id}` on `inaccessible_or_deleted`,
  `files_read_scope_missing` and `permission_restricted`) and is answered as
  sent. A file answer takes `status: "downloaded_file"` with `detectedMimeType`
  and nothing else; it is staged as a session attachment under source `slack`
  and answered as the local `saved_attachment` result. Every refusal stages
  nothing. The edge's `tool_error` texts (not found, too large, busy and the
  rest) reach the agent; Pandeck's own texts are "The gateway sent a file this
  server can't accept; nothing was saved." for a file it can't take, including a
  stream on any other call's answer, "The file arrived damaged; nothing was
  saved. Try again." for a digest mismatch, and "A gateway download is already
  running; try again when it finishes." One file call runs per Pandeck process.
  Its slot is held until the request retires: the answer arrived and was staged
  or refused, or the connection ended. A local timeout or cancel answers the
  agent at once but keeps the slot, and a late answer is dropped unread. If a
  request has not retired 300 s after it was sent, the link logs
  `tools.call: a file answer did not retire` and ends its connection; the redial
  starts a new one. The link's connection takes a message of at most 102 MiB,
  106 MiB buffered across partial messages; a bigger answer ends it.
- **Operator actions for file calls.** No action releases bytes still owned or
  calls for repeated retries.
  - The edge logs `file call not settled after abort: <tool> client <id>`: its
    executor has not stopped 30 s after a timeout or cancel, and the edge's one
    file permit stays held, so every download answers the busy text. Restart the
    edge.
  - Pandeck answers "A gateway download is already running" with no download in
    progress: a request has not retired. The link ends its connection by itself
    at 300 s (`tools.call: a file answer did not retire`); if the busy text
    persists after that, restart Pandeck.
  - Both restarts, and the link's own end at 300 s, keep the write precautions:
    freeing a file permit says nothing about a gateway write that was in flight.
    A write whose apply is cut off this way reads as lost, and its card fails as
    may have written (`docs/approvals.md` "Gateway-prepared cards"); check the
    site before asking again.
- **Answers wait behind a file (accepted limitation,
  [Task-1515](pa://task/1515)).** Pandeck has one gateway connection, and the
  edge writes a file answer to it whole. While that file is in flight, every
  other answer on that connection, for any session, waits behind it, for roughly
  the file size divided by the link rate.
  - Writes: an apply answer has 55 s (`APPLY_CALL_MS` in
    `gatewayClientLink.ts`). At 1.7 MB/s it is late behind a download above
    about 89 MiB, and behind a 100 MiB download on any link below about 1.9
    MB/s. A write that succeeded then fails its card as may have written
    (`docs/approvals.md` "Gateway-prepared cards"). Nothing is lost or written
    twice. Check the site before asking again.
  - Ordinary reads and prepares have 40 s (`TOOL_CALL_MS`); Google Calendar,
    Meet and Gmail thread preview reads have 130 s (`GOOGLE_READ_CALL_MS`) to
    exceed the edge's 120 s deadline. At 1.7 MB/s ordinary reads and prepares
    are late behind a download above about 65 MiB, and behind a 100 MiB download
    on any link below about 2.6 MB/s. Retry a read that timed out.
  - Each figure holds for a call sent as the file starts out. A call that had
    already run t seconds is late once the file takes longer than its limit
    minus t. The edge lets a read run up to 30 s and an apply up to 45 s. A file
    at the 50 MiB default (`CONFLUENCE_DOWNLOAD_DEFAULT_BYTES`) takes about 31 s
    at 1.7 MB/s, so only a read or prepare that had already run about 9 s, or an
    apply that had run about 24 s, when the download started out can be late.
    Mostly it takes a raised `maxBytes`.
  - Below about 1.6 MB/s, a 100 MiB answer outlasts the edge's 65 s output bound
    (`FILE_OUTPUT_MS` in `gateway/clientListener.ts`). The edge then ends the
    client connection, and every call in flight on it fails. That rate is
    outside the plan's link assumption and is a replan trigger.
  - The follow-up is [Task-1515](pa://task/1515): interleave a file answer's
    frames with other answers.
- **Known limitations of gateway tools.** A tool newly deployed on the gateway
  reaches a live pi session only at its next open, because pi registers its tool
  universe at open; Claude sessions get it once the next connection's listing is
  applied, without reopening (D8). This includes tools added after an empty
  first listing. The follow-up, named and not built: "pi late registration or
  reopen on listing change". A changed schema of a known name reaches pi at its
  next open too; the edge checks arguments either way. Only Jira, Slack,
  Confluence, GitHub and Google are mapped: a gateway tool of another product
  needs a Pandeck change (table row, disabled text, gate and catalog group)
  before it appears. Confluence offers its three reads,
  `confluence_download_attachment` and `confluence_mutate_page`, which the edge
  lists ("Tools on the edge"). Settings → Confluence answers
  `credentialStore: "gateway"` and `credentialsAvailable` from the gateway's
  last Atlassian status (stored, not verified); its connection test makes no
  call and points to Settings → Jira, which tests the shared Atlassian
  connection. `slack_file_read` runs on the gateway as a gateway file tool
  ("Gateway file tools"), on the client link only, one file at a time, and its
  inline content is cut to the 60,000-character answer budget (D2, "Slack file
  read" under "Tools on the edge"). Settings → Slack shows no gateway Slack
  connection status (Task-1464); a Slack tool called without a Slack connection
  on the gateway answers the edge's fixed text, which says to connect it on the
  gateway's page. Settings → Google Workspace shows no gateway Google connection
  status either, and a Google read without a Google connection on the gateway
  answers the edge's fixed text. The Gmail archive and the Drive upload run on
  the gateway behind the local card ("Gateway writes", "Gateway uploads"), and
  the Drive download as a gateway file tool ("Gateway file tools"), one file at
  a time. Drive and Gmail previews run through server-only gateway reads. The
  client-mode attachment/extraction exception is detailed under "Google reads":
  preserve bounded opening text with truncation, or a skip note when no usable
  bounded extraction is possible; declared over-bound attachments are skipped
  before fetching. Pandeck's local Jira, Confluence and Google tools are not
  offered in client mode; their gateway groups replace them. The edge lists its
  file tools, and sends file answers, to every `gateway-client/1.x` peer
  whatever version it announced: a peer before 1.2 sees
  `confluence_download_attachment`, `github_download_file`,
  `jira_download_attachment` and `google_drive_download` but cannot take their
  answers. A Pandeck from before P7a drops the entry at admission (it is not a
  mapped read), so only other pre-1.2 clients see a tool they cannot use.
- **Local live test.**
  `pnpm --filter @assistant/server gateway:dev --state-dir <dir>`
  (`gatewayDevMain.ts`) runs the edge's composition (`gatewayEdge.ts`) with the
  client listener and both live login drivers on 127.0.0.1, or on `--bind-host`
  with each `--host` in the edge's certificate. The packaged edge,
  `gateway-edge.js` (`gatewayEdgeMain.ts`), runs the same composition and flags
  but requires `--vault-host`: its logins run on the vault (`vault.js`, "Remote
  vault"). It and `relay.js run` first re-execute themselves in place, same PID,
  with mimalloc's `MIMALLOC_PURGE_DELAY=0`, so freed memory returns to the
  system at once (D28; guard, marker, signals and exits in
  `docs/deployment.md#bun-package`); `gatewayDevMain.ts` under Node does not.
  The packaged `gateway/main.ts` entry can run a configured client listener but
  supplies no login drivers and no tools. The commands `gateway:admin` and
  `gateway:relay` run the admin CLI and the relay. A second dev instance with
  its own `DATA_DIR`, `ASSISTANT_PORT`, `VITE_SERVER_ORIGIN` and
  `ASSISTANT_GATEWAY_RELAY` is the client.
- **Known gaps.** No automatic recovery of a crashed registry writer's lock. No
  lease TTL (leases live until revoked, machine leases included). In client
  mode, Clear of an unfinished login is still unsupported, and `gateway:dev`'s
  own vault runs both drivers in its process; a vault process runs them as
  children ("Remote vault").

#### Schedule wake protocol

The 1.23 link uses these internal methods over the authenticated client
connection. None accepts a workspace name or ID from the caller. See
[Schedule wake](schedules.md#schedule-wake) for local delivery and
[Coder binding and stop safeguards](coder-workspaces.md#schedule-wake-and-automatic-stop)
for operator recovery and the identity limit.

- Client → edge: `scheduleWake.set {dueAtMs, bootId}` publishes one instant or
  `null` to clear. A bound client's value is saved before checking the vault and
  Coder. `stored` confirms this particular value independently of support or any
  last-wake result. The first eligible post-start connection pins a boot and can
  receive `scheduledStart`; subsequent connections with the same boot can still
  receive it. A different boot cannot.
- Client → edge: `scheduleWake.attended {bootId}` marks any current scheduled or
  in-flight start for that client. `{applied: true}` confirms the durable veto;
  `{applied: false}` confirms there was no such start to mark. The protective
  notification does not require the pinned boot.
- Client → edge: `scheduleWake.release {buildId, bootId}` either reports
  `{released: true}` for a queued stop or a fixed refusal. The edge claims the
  single attempt durably before checking the exact latest running build and
  rechecking the veto and binding at dispatch.
- Edge → client: `scheduleWake.probe {}` checks apparently live connections
  before starting. Probes run concurrently under a shared 10 s bound inside the
  per-user writer lock and the 25 s pre-write deadline. Any answer counts as
  online. After closing silent connections the edge checks the live map again,
  including new admissions. A dispatched write has its own 30 s bound.

Only scheduled starts and releases wait behind other scheduled writes of the
same gateway user. They recheck eligibility after admission and start their
Coder read and probe deadlines only then. Their durable attempt or claim still
precedes admission and is never replayed. A release's existing 50 s link limit
includes the wait. Caller cancellation or edge shutdown prevents dispatch from a
waiting request. `set`, `attended` and confirmations do not wait for the writer.

`stateDir/schedule-wakes.json` is private, versioned JSON. It stores one pinned
binding per client, the current due, the last result and in-flight or scheduled
build state. It contains IDs, deployment origins, instants, numeric revisions,
flags and fixed statuses/codes, not credentials or Schedule content. A
per-workspace high-water mark prevents replay of attempted instants, even after
revocation and reenrollment. A write can prune unbound marks more than seven
days behind both the edge clock and every bound due. Revocation removes the
binding and due. The existing revocation sweep also removes them after a
successful registry read; registry read failure is not revocation.

The edge re-arms from durable state at startup. An unfinished start is uncertain
and a claimed release stays spent. An unreadable or corrupt file blocks wake and
release. A write failure fences all wake-store mutations and start/stop dispatch
for the life of that edge process. A failure reported to a client does not prove
that the old due was cleared. Repair storage and restart the edge; it uses the
last durable state and the same attempt rules. Reconnect the client and check
the new publication. Do not clear the state file as a retry mechanism.

#### Standalone harnesses

Claude Code, Codex, pi and OpenCode on an enrolled machine (a devbox or laptop)
use the gateway's accounts through the local relay (Task-1424 PR 1). The harness
points its base URL at the relay's loopback port and sends a fixed, public
placeholder as its key. Any process on the machine can do this; Thasso accepted
that. The relay's client certificate is the capability, and revoking the machine
ends access at once. The relay forwards request and response header fields with
repeats and verifies the edge by its enrolled address whatever the `Host`
(above). It drops hop-by-hop fields but never a request's framing: the body goes
up delimited where the relay's own parser delimited it, chunked again whatever
its method when the client sent `Transfer-Encoding` (the client's own fields go
up with it), otherwise with the client's `Content-Length`. A `Connection` field
cannot nominate `Host`, `Content-Length` or `Transfer-Encoding` away. The next
hop therefore ends each request where the relay did and never reads a body the
relay forwarded as a further request. Request fields starting with `x-pandeck-`
are reserved: every caller value is removed, regardless of case or repeats, and
one `x-pandeck-relay-id` is added, plus, on a request for exactly `/mcp` only,
one `x-pandeck-relay-port` with the relay's loopback port, from which the edge
builds a `/mcp` upload address (Task-1470, "`/mcp` transfers"). The relay's own
observations record a `/mcp-transfer/<id>` path as `/mcp-transfer`. Bodies still
stream unchanged; no credential is added or removed. For the two Claude token
hosts it intercepts, ADR-0006 changes the target and `Host`; every other named
host it decrypts goes directly to that host ("Interception" below).

- **Placeholder.** One literal, JWT-shaped because pi and Codex accept only
  that, pinned in `gatewayMachinePool.test.ts`:

  ```text
  eyJhbGciOiJub25lIiwidHlwIjoiSldUIn0.eyJodHRwczovL2FwaS5vcGVuYWkuY29tL2F1dGgiOnsiY2hhdGdwdF9hY2NvdW50X2lkIjoicGFuZGVjay1nYXRld2F5In0sInBhbmRlY2siOnsidiI6MSwibWFjaGluZSI6dHJ1ZX19.pandeck
  ```

  Header `{"alg":"none","typ":"JWT"}`, payload
  `{"https://api.openai.com/auth":{"chatgpt_account_id":"pandeck-gateway"},"pandeck":{"v":1,"machine":true}}`.
  It names no lease, so it is not lease-shaped, and it grants nothing on its
  own. It may sit in the environment.

- **Relay reporting** (Task-1430 PR2a). Each boot generates a random 32-hex id;
  each admitted model request gets `<boot>:<n>`, starting at 1. This request id
  does not order delivery. The relay reports local refusals and gateway-bound
  requests ending without edge response headers. Once edge headers arrive, the
  edge owns the record, including subsequent errors or caller cancellation.
  Fallbacks contain the enrolled edge host, method, query-free printable path
  capped at 200 characters, status or null, outcome, fixed reason or Node error
  code, credential class, cookie presence, byte lengths and duration. Durations
  are nonnegative integer milliseconds from a monotonic clock; admission `at`
  remains wall-clock time. No header value, query, body or raw session key
  enters a report or text line.
  - Admission reserves one of 19,999 ordinary slots before forwarding or a
    recorded local refusal. It releases that slot on edge headers, or converts
    it into the fallback until acknowledged. A full queue answers a marked 503
    without contacting the edge. Those refusals are counted, not individually
    recorded: one overflow note uses the final reserved slot, with count and
    earliest/latest observed wall-clock times. These bounds stay ordered even if
    the clock steps backward. Further refusals aggregate while that note is in
    flight.
  - The queue assigns `d` at enqueue, independently of request ids. One batch at
    a time goes over the same mTLS link to `POST /relay/observations`, at most
    100 records and 64 KiB. Only a valid 200 acknowledgement removes its prefix.
    Network errors, a 15 s response deadline and unsuccessful replies retry from
    1 s, doubling to 30 s. A 400 drops that batch with a fixed diagnostic and a
    count in the summary. A caller cannot forge batches through the loopback
    model listener: every `/relay/` target gets a local marked 403, subject to
    the same admission reservation.
  - On the client model port, the edge reads exactly one relay-id field matching
    `^[0-9a-f]{32}:[1-9][0-9]{0,14}$`. Invalid or repeated fields are ignored,
    the request is served without a rid, and its text line says `rid=invalid`.
    Valid ids enter client-scoped, boot-scoped dedup before `/mcp`, forwarding
    or a CONNECT refusal, including cached-client admission refusals. The
    observation-ingest endpoint keeps its separate active-client admission and
    does not reserve an id from batch transport metadata. A repeated id gets
    marked 409 `duplicate-rid`, one text line and no second record. A live id
    below the compacted floor is served and recorded with `rid=below-floor`,
    never refused merely because compaction lost precision. All upstream
    requests drop every `x-pandeck-*` field, on every listener.
  - The ingest endpoint accepts only POST, at most 100 entries and 64 KiB. The
    whole batch must validate before any record, rid or acknowledgement is
    changed: lowercase boot, increasing safe-integer `d`, matching rid boot,
    bounded integers, fixed enums/reasons, method matching `^[A-Z][A-Z-]{0,15}$`
    and query-free, printable ASCII pathname capped at 200 characters. The
    actual method is retained, including `M-SEARCH`. Edge-host ownership must
    match both the configured hosts and the actual edge certificate. DNS
    matching ignores case and one trailing dot; IPs compare in canonical form. A
    configured full-label wildcard matches exactly one DNS label, only if the
    certificate's SAN also permits it. The check uses no DNS or network lookup,
    no common-name fallback and no partial/multi-label wildcard matching.
    Separately, reports may name a lower-case DNS name equal to or under the
    relay's named domains (`anthropic.com`, `claude.ai`, `claude.com`;
    ADR-0006). Those P7 identities, including both token hosts, need not match
    the edge certificate. No other suffix or routing/policy change is allowed.
    The reported host spelling is retained apart from lower-casing. The
    authenticated registry supplies user/client identity; no body field can
    choose either. Invalid batches get fixed marked 400, oversized ones 413,
    other methods 405, never an echo. Records with `d` already acknowledged are
    ignored, then known-rid fallbacks are ignored independently of the display
    ring. A missing old fallback below the floor is discarded with a per-batch
    and running dropped count in the text log. Relay notes and fallbacks use the
    same request-log writer as the edge, labelled `via=relay`. Each note kind
    has a fixed first-seen identity.
  - Every boot's first queued record is `relay-restarted`, including the first
    ever boot. Its missing count means the prior loss is unknown. No observation
    queue, spill, marker or replay file is written. Crash loss is accepted.
  - Graceful close is new behavior. It stops accepting, answers requests still
    arriving on active keep-alive connections with marked 503 `relay-closing`,
    drains active model work for up to 5 s, then cuts remaining streams and the
    client-protocol sockets. Pre-header work becomes one fallback; post-header
    work remains the edge's record. It then flushes for up to 5 s. A timeout
    writes exactly one `observations: <n> not delivered at close` line, adding
    `overflow <m>` when appropriate. Repeated close calls share one promise.
    Allow more than 10 s for a service-manager stop. SIGTERM followed by SIGINT
    shares the same stop; repeating a signal whose one-shot handler has gone is
    an ordinary crash.
  - Every 10 minutes and at close, `relay summary:` counts since boot by host,
    relay-view outcome and credential class, plus rejected observation count.
    With interception it also counts `tls-failed` by named host and `malformed`
    CONNECT targets under the host `-`; neither is recorded. `forwarded` means
    edge headers arrived, not necessarily upstream success. This is
    observability, not lossless or exactly-once accounting. Edge dedup can lose
    state on restart, after 6 h of boot inactivity, or beyond 64 boots per
    client. Two UI rows with the same request id can then occur. Interval
    compaction beyond 4,096 gaps can discard a genuinely missing old fallback,
    with a counted edge diagnostic. Each note kind uses a seen-set identity.

  | Relay-local answer               | Status | Marker             | Reporting                                                 |
  | -------------------------------- | ------ | ------------------ | --------------------------------------------------------- |
  | Existing edge-unreachable answer | 502    | None, unchanged    | Fallback if no edge headers                               |
  | `overflow`                       | 503    | `Pandeck gateway:` | Aggregated overflow note                                  |
  | `relay-closing`                  | 503    | `Pandeck gateway:` | Refused record if a slot is available, otherwise overflow |
  | `reserved-path`                  | 403    | `Pandeck gateway:` | Refused record if a slot is available, otherwise overflow |
  | `transfer-coding`                | 502    | `Pandeck gateway:` | The observed request's `failed` record                    |
  | `connect-port`, `connect-target` | 403    | `Pandeck gateway:` | Refused record if a slot is available, otherwise overflow |
  | `origin-form`                    | 400    | `Pandeck gateway:` | Refused record if a slot is available, otherwise overflow |
  | `upgrade`                        | 501    | `Pandeck gateway:` | Refused record if a slot is available, otherwise overflow |
  | Malformed CONNECT target         | 400    | `Pandeck gateway:` | None; summary count only                                  |

  Marked answers use a fixed JSON error containing both provider shapes:
  `type: error`, and `error.type`, `error.code`, `error.message`. They never
  echo the target or any other caller text.

- **Setup.** `<port>` is the relay's loopback port. `127.0.0.1` and `localhost`
  both work (the `Host` check below); another name for the same address does
  not.
  - **Claude Code:** `ANTHROPIC_BASE_URL=http://127.0.0.1:<port>/anthropic` and
    `CLAUDE_CODE_OAUTH_TOKEN=<placeholder>`. Under a managed `forceLoginOrgUUID`
    (IDB), plain `claude` refuses before any model call, because its org check
    goes to the fixed host `api.anthropic.com`. There it runs through a wrapper
    with its own settings over the managed file, as the devbox's `claude-pool`
    does; the IDB template owns that wrapper. No gateway route answers the org
    check.
  - **Codex:** a custom provider with
    `base_url = "http://127.0.0.1:<port>/chatgpt/backend-api/codex"`,
    `wire_api = "responses"` and `env_key` naming a variable that holds the
    placeholder. This form starts under IDB's managed
    `forced_login_method = "chatgpt"`, which refuses the `auth.json` API-key
    form. Without that lock, `auth.json`
    `{"auth_mode":"apikey","OPENAI_API_KEY":"<placeholder>"}` with
    `requires_openai_auth = true` works too.
  - **pi:** in `models.json`, provider `openai-codex` with `baseUrl`
    `http://127.0.0.1:<port>/chatgpt/backend-api`, `api`
    `openai-codex-responses` and `apiKey` the placeholder. pi first tries a
    WebSocket `GET`, which the gateway refuses, then uses SSE.
  - **OpenCode:** a custom provider with `npm: "@ai-sdk/openai"`,
    `options.baseURL = "http://127.0.0.1:<port>/chatgpt/backend-api/codex"` and
    `options.apiKey` the placeholder. The built-in `openai` provider with the
    same `baseURL` also works but tries a refused WebSocket `GET` first.
    OpenCode itself refuses the built-in `openai-codex` name.
  - **Not yet proven live:** OpenCode answering through the gateway and ChatGPT
    accepting each harness's API-key-mode body are operator checks on a devbox
    after merge. A body a provider rejects is fixed in that harness's documented
    config; a gateway change returns to planning.
- **Interception (Claude Code, Task-1430, ADR-0006).** Without the custom base
  URL, Claude Code reaches its account calls and model calls through the relay
  as a proxy.
  - **Flag and files.** `relay run … --intercept-ca-cert <path>` loads or makes
    the interception CA: `intercept-ca-key.pem` and `intercept-ca-cert.pem`,
    both 0600, in the relay's state directory; the key is reused across
    restarts. It writes the certificate alone to `<path>` (0644, atomically) and
    adds a CONNECT handler to the model listener. An unusable key stops the
    relay with a message naming the file; delete `intercept-ca-*` and restart.
    Without the flag nothing changes: CONNECT is closed as before.
  - **Which CONNECT.** The target must be a valid authority (IPv6 in brackets,
    IPv4, or DNS labels, then a port). Every DNS name equal to or under
    `anthropic.com`, `claude.ai` or `claude.com` on 443 is decrypted (Task-1430
    PR4). `api.anthropic.com` and `mcp-proxy.anthropic.com` are the token hosts,
    sent to `/anthropic…` and `/anthropic-mcp…` on the edge; every other named
    host is an observed host. IP literals and every other host are blind
    tunnels, not logged by host. A named host on another port is refused 403
    `connect-port`, spelled with a trailing dot 403 `connect-target`. A target
    that is not a valid authority, or an IP or other host with a port outside
    1-65535, gets 400 and a log line without the target.
  - **Decrypted requests.** Origin-form only (an absolute-form target gets 400
    `origin-form`). An inner CONNECT never opens another tunnel or reaches the
    edge: it gets 400 `origin-form`, except `/relay/…` gets the existing 403
    `reserved-path`. Its record uses the outer named host and fixed path `/`,
    never the inner authority. Closing and overflow use the shared 503 refusal.
    Every refusal is marked and has Anthropic's error shape.
  - **Token hosts.** A WebSocket upgrade gets 501 `upgrade` without reaching the
    edge; `/relay/…`, an upgrade's included, gets 403 `reserved-path`. Each
    request keeps its header fields as received except hop-by-hop fields, caller
    `x-pandeck-*` fields and `Host`, which becomes one `127.0.0.1:<relay port>`;
    `Origin` still reaches the edge, which refuses it. Bodies pass unread.
  - **Observed hosts** (PR4, `observedTraffic.ts`). Each request goes directly
    to the CONNECT host on 443: SNI is that host and the certificate is checked
    against the default CA store. The inner `Host` and SNI never choose the
    destination. Nothing of the edge link is used: no client certificate, key,
    edge CA, agent or gateway credential; the observed hosts have their own
    keep-alive pool, to which a connection whose answer finished before its
    upload never returns. Header fields pass as received, repeats and order
    kept, without the fixed hop-by-hop fields, every field a `Connection` field
    names other than `Host`, `Content-Length` and `Transfer-Encoding`, and
    caller `x-pandeck-*` fields; `Host` is kept. No credential or cookie is
    added or removed, the target keeps its query, and a response `set-cookie`
    reaches the client. Bodies are piped both ways and never read. An upgrade
    keeps its `Upgrade` fields and one `Connection: Upgrade`. After the
    upstream's `101`, the relay writes the `101`, then each side's buffered
    bytes to the other, then pipes both ways; any other answer is an ordinary
    response followed by a close. A request body goes up framed as the relay
    parsed it: chunked again whatever the method, or with its `Content-Length`.
    An upgrade request goes up as its head alone, with neither `Content-Length`
    nor `Transfer-Encoding`, so nothing the client sends after it reaches the
    upstream before the `101`. `/relay/…`, an upgrade's included, gets 403
    `reserved-path` before any upstream contact, as on every ingress; closing
    and a full queue answer their 503 first. An upstream that cannot be reached
    or fails verification gets the marked 502
    `the relay cannot reach this host.` A response, an upgrade's non-`101`
    answer included, is re-framed only when its transfer coding is `chunked`
    alone or absent. The relay drops the client's `TE`, so a compliant upstream
    sends no other coding; one that does (`gzip, chunked`, say) gets the marked
    502 `transfer-coding` instead of its coded body reaching the client with
    nothing naming the coding (F006, RFC 9112 section 6).
  - **Reporting.** A token-host request takes the plain listener's path through
    the relay (admission, one rid, reserved fields dropped, a fallback record
    when no edge headers arrive), its record naming the token host and the
    original pathname without query. An observed-host request reserves its slot
    at admission and keeps it, and stays in the relay's drain, for its whole
    lifetime, an upgraded stream's included. When that lifetime ends (complete,
    early answer, client or upstream abort, failure or the close's cut) exactly
    one record is written with the final byte counts: `observed` with the
    upstream status (`101` for an upgrade) once upstream headers were passed on,
    plus `client-closed`, `relay-closing` or a Node error code if it ended
    early; otherwise `failed` with the local 502 or null and that reason
    (`UNKNOWN` for an error without a code; `transfer-coding` for headers the
    relay refused to pass on). An answer that finishes before the upload ends
    the lifetime right there, on Node and Bun alike, whatever the client does
    next: a backed-up upload is paused and may never show its end or its
    client's close. The record is `observed` with the upstream status, and
    `requestBytes` counts the body bytes read by then: those through the relay's
    counter plus those the inner request still buffers, never a chunk the
    counter holds (F007), so it may fall short of, but never exceeds, what was
    read. The upload stops; the inner server discards the rest of that body by
    its own framing, so the client's next request on that connection is read as
    a request. Only a connection's first request line can take the raw push
    tunnel (Push tunnel above), so a push never reaches this path; a later
    `/github-git/` request is no exception: the inner server has no push
    handling and reads it as any other, and on a plain model connection the
    relay answers it with the 421. The upstream connection is destroyed, never
    pooled: Bun's server ends such a request at its answer and calls it complete
    with its body short, so a whole upload cannot be told from a cut one.
    `connect-port`, `connect-target`, `origin-form`, `reserved-path` and
    `upgrade` reserve a slot and are recorded (a refused CONNECT as method
    `CONNECT`, path `/`, its credential class read from the CONNECT's own
    fields, `Proxy-Authorization` included). Every class answers the 503
    `overflow` without upstream or edge contact when the queue is full. A
    malformed target and a failed TLS handshake are only counted in the relay
    summary; blind tunnels are neither recorded nor counted. Decrypted
    connections join the relay's close: they drain with the plain listener's
    work and are then cut.
  - **Setup.** `HTTPS_PROXY=http://127.0.0.1:<port>` (never `HTTP_PROXY`),
    `NODE_EXTRA_CA_CERTS=<path>`, `ANTHROPIC_BASE_URL` unset, and none of the
    three domains in `NO_PROXY`; the IDB `claude-gateway` wrapper owns this.
    Only that process trusts the CA.
  - Interception is never enabled in a release without the relay's reporting
    (ADR-0006). Turning the flag off (or reverting) is the recovery; no state
    needs a migration or a wipe.
- **Machine path.** On a client's model port, a request whose bearer is not
  lease-shaped (three base64url segments whose payload names a lease), or that
  has none, is a machine request. A lease-shaped bearer takes the lease path
  unchanged: an unknown or revoked one gets 401 and never falls back to the
  pool. The loopback listener has no machine path. A machine request:
  1. is refused 403 `machine-origin` if it carries any `Origin`, or lacks
     exactly one `Host` whose name is `127.0.0.1`, `localhost` or `[::1]` (any
     case, optional port), so a web page cannot spend it, DNS rebinding
     included. Through the relay these reach the edge as sent: a foreign `Host`,
     or a second one, gets this marked 403 for an IP- or DNS-enrolled relay
     alike;
  2. on `/chatgpt` reaches only `POST /chatgpt/backend-api/codex/responses`.
     Never `/compat`, and WebSocket stays refused. The token routes
     (`/anthropic` and `/anthropic-mcp`, below) take the token-route rules
     instead;
  3. is served on the account its pool picks for the route's provider (Claude
     for `/anthropic` and `/anthropic-mcp`, OpenAI for `/chatgpt`) from the
     client's user's registry accounts, with that account's credential and, on
     `/chatgpt`, its `ChatGPT-Account-Id`. Nothing in the request names the
     account or the host: the route fixes the host;
  4. after the credential read, is checked again: the client still active, its
     machine lease live, its pin still on that account, the account still
     usable, and no needs-login answer. A change re-selects once; a second
     change gives 503 `machine-retry` with no third credential read. No request
     reaches the upstream with a credential that is no longer its selection's.
     This holds when the second read just found the last usable-looking account
     needs a login: that request gets the 503, and the next one, whose selection
     sees the empty pool, gets 403 `machine-pool-empty`. No extra final check
     runs (AC7b over AC8 for the first request, requester's ruling).
- **Token routes** (Task-1430 PR3, `gateway/machinePaths.ts`). `/anthropic`
  forwards to `api.anthropic.com` and `/anthropic-mcp` to
  `mcp-proxy.anthropic.com`, the host Claude Code's claude.ai connectors call. A
  machine request on either is checked in this order, on the full pathname
  (never the record's cut one) and before any credential read:
  1. `machine-origin` (above);
  2. the method floor: `TRACE`, `TRACK` and `CONNECT` get 403 `denied` (reason
     `denied:method`). The forwarder refuses `TRACE`. The model listener answers
     a `CONNECT` itself (any target form) with the same marked 403, records it
     and closes the connection; no tunnel opens. Node's parser rejects `TRACK`
     before any handler with its own 400 (owner-approved exception D-PR3-7):
     nothing is recorded, no line is written, no credential is read and no
     upstream is contacted. No `clientError` hook parses it;
  3. the canonical-path rule: the pathname starts with `/`, has no empty, `.` or
     `..` segment and no raw `\`, `#` or `;`, and every `%` begins two hex
     digits that do not decode to a letter, digit, `-`, `.`, `_`, `~`, `/`, `\`
     or `%`. Anything else gets 403 `non-canonical-path`. Raw fragment and
     semicolon suffixes cannot disguise a floor endpoint; enforcement always
     reads the full raw pathname;
  4. the deny floor: 403 `denied` (reason `denied:<id>`) for each entry below,
     case-folded, the entry itself and every path under it. A sibling such as
     `/api/oauth/usage` only shares a prefix and is not covered. `<uuid>` is any
     one segment. These mint, exchange or revoke credentials, or manage an
     organisation's keys and members, which no harness on a machine needs:

     | Id                   | Path                                   |
     | -------------------- | -------------------------------------- |
     | `v1-oauth`           | `/v1/oauth`                            |
     | `oauth-token`        | `/api/oauth/token`                     |
     | `oauth-authorize`    | `/api/oauth/authorize`                 |
     | `oauth-revoke`       | `/api/oauth/revoke`                    |
     | `cli-create-api-key` | `/api/oauth/claude_cli/create_api_key` |
     | `v1-org-api-keys`    | `/v1/organizations/api_keys`           |
     | `v1-org-x-api-keys`  | `/v1/organizations/<uuid>/api_keys`    |
     | `org-x-api-keys`     | `/api/organizations/<uuid>/api_keys`   |
     | `v1-org-invites`     | `/v1/organizations/invites`            |
     | `v1-org-users`       | `/v1/organizations/users`              |
     | `v1-org-x-invites`   | `/v1/organizations/<uuid>/invites`     |
     | `v1-org-x-users`     | `/v1/organizations/<uuid>/users`       |
     | `org-x-invites`      | `/api/organizations/<uuid>/invites`    |
     | `org-x-members`      | `/api/organizations/<uuid>/members`    |
     | `api-auth`           | `/api/auth`                            |

  5. the mode, set by the edge's `--machine-paths permissive|strict` (permissive
     when absent; another value is a usage error). Permissive forwards every
     other method and path. Strict forwards only the listed templates and
     refuses the rest 403 `forbidden`.

  The listed templates are the calls Claude Code was seen to make (`:uuid` a
  lower-case 8-4-4-4-12 UUID, `:slug` 1 to 128 of `A-Za-z0-9._-`, never `.` or
  `..`). On `/anthropic`: `POST /v1/messages` and `/v1/messages/count_tokens`;
  `POST /api/oauth/validate`; `GET /api/oauth/usage`; `GET`
  `/api/claude_cli/bootstrap`, `/api/claude_code_penguin_mode`,
  `/api/claude_code/policy_limits` and `/api/claude_code/settings`;
  `GET /api/organizations/:uuid/model_selector/cc`; `GET` under
  `/api/oauth/organizations/:uuid/`: `marketplaces`, `plugins/list-plugins`,
  `plugins/:slug/download`, `skills/list-skills` and `skills/:slug/download`;
  `GET /v1/mcp_servers`; `POST /api/artifacts/mcp`;
  `POST /api/event_logging/v2/batch` and `/api/claude_code/metrics`; `GET`
  `/api/directory/server-urls` and `/api/web/domain_info`; `GET`
  `/api/oauth/account/settings`, `/api/claude_code_grove`,
  `/api/oauth/organizations/:uuid/sync/github/auth` (a GitHub connection status,
  `is_authenticated` and `auth_source`; the GitHub token itself goes up by
  `POST /v1/code/github/import-token`, which is not listed) and
  `/v1/ultrareview/quota` (Claude Code 2.1.328, Task-1437); and the literal
  `POST /api/eval/sdk-zAZezfDKGoZuXXKe`, a feature-flag key compiled into the
  observed Claude Code build, which a new build may change (strict mode then
  refuses it until the list follows). On `/anthropic-mcp`: `POST /v1/mcp/:slug`.
  Bodies, queries and headers stay opaque in both modes: the rules read only the
  method and pathname.

  A lease-shaped bearer on a token route is the lease path, unchanged: engine
  and server leases reach only their exact lists (`/anthropic-mcp` has none),
  and their records are not marked.

- **Machine lease.** At most one live per (client, account), granted when a pin
  or a fresh selection (below) first lands there and saved in `leases.json`. It
  has no TTL. It ends when the machine is revoked, the account is removed, or no
  pin of that client uses the account any more and no fresh request holds it
  (the sweep). A grant that cannot be saved refuses that request (500) and the
  gateway keeps serving.
- **Pools and pins** (`gateway/machinePool.ts`). Usable: a login account of the
  client's user, of the route's provider, enabled and not needing a login.
  Eligible: usable and not benched. Ranking is Pandeck's
  (`docs/account-routing.md` "Gateway machine pools") with usage unknown and
  each account's Priority; a Priority change moves no pin.
  - A pin is keyed by (client, provider, SHA-256 of the session key). The key is
    the first of these headers present: `x-claude-code-session-id` on
    `/anthropic`; `session-id`, then `x-opencode-session-id` on `/chatgpt`. A
    repeated, empty or over-256-character value counts as no key, and the
    request uses the client's per-provider pin; a later header is not tried.
    Repeats are read from the raw fields, which the relay keeps. The body is
    never read.
  - `machinePins.json` holds key hashes, account ids, tried sets and last use,
    never a key. It is saved on every pin change, and at most every 10 minutes
    for use alone; a failed save is logged and memory stays in force. An
    unreadable file starts empty, and sessions re-pin.
  - A pin idle 7 days is dropped, and a client keeps at most 1,024 (least
    recently used first). Revoking the machine drops its pins.
- **Fresh selection.** A token-route request that is not a model run
  (`POST /anthropic/v1/messages`) and carries no session key (account, usage,
  `count_tokens`, MCP and other calls) picks an account as a new pin would, but
  writes no pin, saves nothing and runs no sweep. It holds its account's machine
  lease from the pick until its record is written, an upload still pending
  included, so a sweep in between keeps the lease. A re-select (step 4 above)
  takes the new hold before it drops the old one. With a session key, such a
  request uses that session's pin as before.
- **Stickiness.** A pin moves only when its account cannot serve: it is unusable
  (removed, disabled, needs a login, no longer the user's) or has a long limit.
  It never moves for ranking, or because an account it left recovered: the
  provider's prompt cache stays on one account.
- **Limits.** Each model-run answer (`POST /anthropic/v1/messages`,
  `POST /chatgpt/backend-api/codex/responses`) from any lease kind is evidence;
  the route decides, so the same path on `/anthropic-mcp` is not. Usage, credit,
  consume, `count_tokens`, account and MCP answers are not: they never bench,
  clear a bench or move a pin. A 2xx clears the account's bench. A 429 passes
  through unchanged, every header field and repeat included (gateway and relay
  drop only hop-by-hop, `proxy-*` and `set-cookie` fields). The decision reads
  only the upstream's raw headers, never a body.
  - On `/anthropic` a 429 is a limit only when Anthropic states one:
    `anthropic-ratelimit-unified-status: rejected` or a valid `retry-after`,
    each sent exactly once. Any other 429 is no evidence: no bench, no tried
    mark, no pin move, and an existing bench stays as it was. Anthropic answers
    a subscription request that lacks Claude Code's system prompt (Claude Code's
    startup `quota_check` probe) with such a bare 429 (Task-1428). Every
    `/chatgpt` 429 is evidence.
  - A limit is classified by its stated reset: `retry-after` sent exactly once
    (whole seconds or an RFC 9110 HTTP-date), else the route's own reset: on
    `/chatgpt` the latest valid `x-codex-{primary,secondary}-reset-at` or
    `-reset-after-seconds`, on `/anthropic` `anthropic-ratelimit-unified-reset`
    (epoch seconds, sent exactly once), so a weekly limit benches until its real
    reset.
  - Now or past: short, with no bench.
  - Up to 60 s away (`MACHINE_SHORT_LIMIT_MS`, inclusive): short. The account is
    benched until then and new sessions avoid it; the session keeps its pin and
    tried set, so the harness's retry lands on the same account.
  - Further, or no valid reset (benched 5 minutes): long. The account joins the
    session's tried set and the pin moves at once, saved, to the best eligible
    account outside that set. With none, the pin stays and later 429s pass
    through.
  - A later 429 never shortens a bench; a long one makes a short one long. A
    pinned account with a long bench from another session or the lease path
    moves the pin before the request. Benches live in memory, so a restart costs
    at most one extra 429 per account; pins and tried sets persist.
  - A sustained run of short 429s keeps a session on its account until the
    harness gives up; that is the price of cache stickiness.
- **Recovery from an unusable account,** in order: the best eligible untried
  account; else the best eligible tried one (a return, allowed only because its
  bench has ended); else the best usable untried one, benched, whose answer
  passes through. Else, if usable accounts remain (all tried and benched), 429
  `machine-session-limited` with `retry-after` the whole seconds until the first
  of their benches ends; the session returns there once it does. With no usable
  account, 403 `machine-pool-empty`. A returned-to account stays tried, so a 429
  there never sends the session back again. After a restart the benches are
  gone, so a return can come one bench early.
- **Refusals.** Marked and provider-shaped, the provider named from the route:

  | Case                      | Status | Text after "Pandeck gateway:"                                                                                |
  | ------------------------- | ------ | ------------------------------------------------------------------------------------------------------------ |
  | `machine-pool-empty`      | 403    | no <Claude\|OpenAI> account is available to this machine's user. Add or log in to one on the gateway's page. |
  | `machine-session-limited` | 429    | every <Claude\|OpenAI> account this session can use is rate-limited; retry later.                            |
  | `machine-origin`          | 403    | model access from this machine is for local tools only.                                                      |
  | `machine-retry`           | 503    | this machine's account changed while the request waited; retry.                                              |
  | `duplicate-rid`           | 409    | this relay request was already recorded.                                                                     |

  | `denied` | 403 | model access from this machine never covers this request. |
  | `non-canonical-path` | 403 | model access from this machine needs a
  canonical path (no empty, dot or encoded-unreserved segments). |

  The vault's needs-login 401 never reaches a machine request: a dead login is a
  changed selection. A 401 from `mcp-proxy.anthropic.com` passes through and
  never forces a token renewal; one from `api.anthropic.com` does, as before.

- **Logs.** Every forward line on a client's port names
  `kind=<engine|server|machine>` and `client=<id>`, and every forward line
  includes `outcome=<outcome> via=gateway` ("Request log"), followed by its
  relay id or fixed id diagnostic when supplied. No line holds the placeholder,
  a session key or its hash, a token, a query or a body; only a request record
  holds the session tag, and no line holds a client's own header text (the
  first-client `user-agent` line is the loopback listener's only). A failure
  while recording an answer (a registry read, a pin save) is logged with a fixed
  line and never changes the answer.
- **Encrypted reasoning.** After a move between accounts, a Codex, pi or
  OpenCode conversation that carries encrypted reasoning may be refused by the
  new account. Pandeck rewrites history on the driver side for its own sessions
  (`sessionAccountSwitch.ts`); the gateway never edits a body, so the user
  starts a new session.

#### Request log

Every model request on a client's port gets one structured record and one log
line (Task-1430 PR1, `gateway/requestLog.ts`), whatever its ending: forwarded,
refused locally, unreachable, cut off after the headers, or closed by the
client. The forwarder's once-guard (`Trace.end`) writes both, so a request that
ends twice records once. That includes `/mcp` and the client listener's own
refusals: what the listener answers itself it hands to the forwarder's
`observeLocal`, which records once when the answer closes; everything else goes
to `handleRequest`, never both. From admission the request's own `close`
listener owns its end: a client that closes during the credential wait is
recorded `failed` at once, and a credential, refusal or error that settles later
writes no answer, no second record and contacts no upstream.

- **Record** (`GatewayUiRequest` in `shared/gatewayUi.ts`): `seq` and `epoch`;
  `at`; the client's `{id, label}`; `listed` (PR3, token-route machine requests
  only, set at admission so an early refusal carries it too: whether the method
  and path match a listed template); `via` (`gateway`; the relay, PR2, adds
  `relay` with its `rid`; on the model port PR2a adds the validated `rid` to the
  `AdmittedClient` that `clientListener.ts` `serveModel` builds, and
  `forward.ts` `startTrace` copies it into the entry; PR1 sets none); `host`
  (the route's upstream, `""` when none matched), `method`, `path` (pathname
  only, cut to 200 characters) and `pathKey` (on a token-route machine request
  the matched listed template, else the pathname), both without query or
  fragment text, and a `/mcp-transfer/<id>` path always `/mcp-transfer`;
  `status` (what the client was answered, `null` if none); `outcome` and
  `reason`; `account` (the registry name, set only once the lease is the
  client's own or the pool picked it); `session` (the first 12 hex of the
  session key's SHA-256, provider routes only); `clientCredential` (`none`,
  `placeholder`, `lease`, `mcp-token` or `other`, from `authorization`,
  `x-api-key` and `proxy-authorization`, every repeat, the most sensitive
  winning in that order; by shape only: `mcp-token` is `pgmcp_` and 43 base64url
  characters, the form of a client's MCP token, so a devbox's `/mcp` calls are
  not `other`, which stays for unexpected credentials; `requestCredential.ts`,
  and the relay's copy) and `clientCookie`; `requestBytes` (body bytes read from
  the client, 0 for a refusal), `responseBytes` (body bytes sent to the client,
  a refusal's body included, but 0 when HTTP suppresses the body for HEAD, 1xx,
  204 or 304), `durationMs` (nonnegative integer elapsed time from a monotonic
  clock, while `at` remains wall-clock time); `firstSeen`. A forwarded body
  passes one counting Transform each way, lengths only. On a gateway forward, an
  early upstream reply is delivered immediately, but its record waits for upload
  finish too; a later upload abort/error is failed, and a peer that stops
  reading before upload finish settles that failed lifetime rather than leaving
  a pending record. A relay-observed row is recorded at the answer instead
  ("Reporting" under the relay's observed hosts): its `requestBytes` is the body
  bytes read before the answer, which depends on the runtime's buffering under
  backpressure, and never exceeds what was read. No record holds a header value,
  credential, lease token, query, body or raw session key: the log copies only
  these fields. For every producer, gateway and relay alike, paths in records,
  text lines and persisted first-seen identities omit everything from the first
  `?` or `#`: the relay cuts its reported path there before escaping and capping
  it (Task-1435), on every ingress and refusal, observed hosts and upgrades
  included. Only the forwarded target keeps them.
- **Outcomes.** `forwarded` with the upstream's status; `refused` with the
  refusal case as `reason` (a WebSocket upgrade's is `upgrade`); `failed` with a
  Node error code, `unreachable`, `upstream-truncated` (after the headers,
  status kept) or `internal-error`. A client that closes before its answer ended
  is `failed` with `reason=client-closed`, its status kept once headers were
  sent (`null` before), never a success. Forwarder-owned refusals also wait for
  response `finish`; a pipelined reply queued without a socket has sent no
  status. Completed marked refusals keep their reason even at 503; status-only
  5xx mapping applies to adapter answers, not marked gateway refusals.
  `observed` and `overflow` are the relay's: `observed` is an observed-host
  request (Task-1430 PR4) with the upstream's status, any status, plus a reason
  only when its lifetime was cut ("Interception" above).
- **Answered by the edge.** `/mcp` and the listener's refusals have `host` `""`
  and no account or session. A `CONNECT` is recorded `refused` with
  `denied:method` (403), `forbidden` for an inactive client, or
  `registry-unavailable` (503). A repeated relay id instead gets a marked 409
  `duplicate-rid` and only the duplicate diagnostic line, without a new record.
  An origin-form target on a token route keeps its route's host, path and
  marking. Display paths omit query and fragment text; authority-form targets
  cut both before stripping userinfo, so an `@` in either suffix is never
  mistaken for userinfo. Origin-form path `@` stays. A request the HTTP parser
  rejects (such as `TRACK`) reaches no handler and is not recorded.
  `requestBytes` counts the body's `data` chunks whoever reads them (`req.emit`
  is wrapped, so the handler's reads are unchanged), `responseBytes` what the
  handler wrote; lengths only. A completed gate refusal is `refused` with
  `mcp-origin` (403) or `mcp-token` (401) and counts no body. Completion is the
  response's `finish`, not an `end()` call with output still queued. A completed
  answer is classed by status: below 400 `forwarded`; 4xx `refused`
  (`bad-request` 400, `method-not-allowed` 405, `too-large` 413, else
  `client-error`); 5xx `failed` (`internal-error` 500, `timeout` 504, else
  `server-error`). A close before completion is `failed` even for 4xx, status
  `null` before headers: `aborted` when the handler destroyed it, else
  `client-closed`. No tool name, JSON-RPC method or other content is recorded.
- **Line.** Today's forward line plus `outcome=` and `via=gateway`; no session
  tag. A request without a resolved client gets the line only, including the
  loopback listener. On an already-authenticated model socket, a fresh registry
  read failure (`refused registry-unavailable 503`) or inactive client
  (`refused forbidden 403`) retains the cached identity for attribution only.
  That cache never authorizes forwarding; current registry admission still
  decides whether the request may proceed.
- **Retention.** A ring of the last 5,000 records of all users, in memory, and a
  random `epoch` per start: a restart empties it and old cursors mean nothing.
  `firstSeen` marks the first record for a host, method and `pathKey`; those
  identities (and nothing else) persist in `stateDir/seenRequests.json`, capped
  at 4,096. Past the cap a new identity is flagged but not stored, with one log
  line. Memory stays bounded: the unstored identities remembered in memory are
  capped at 4,096 too, so past that a repeat may be flagged again. An unreadable
  file starts empty.
- **Reads.** `RequestLog.since(userId, epoch, afterSeq, limit)` answers the
  user's records after `afterSeq` in `epoch`, oldest first, at most min(limit,
  500), from the oldest kept when the epoch is absent or another. The page reads
  it through `GET /api/requests` ("The gateway's sign-in and UI"), the user only
  from the session.

#### Tools on the edge

The edge runs integration tools for its clients' users (Task-1397, M22): a tool
host and a standalone MCP endpoint, three Jira read tools: `jira_get_issue`,
plus `jira_search_issues` and `jira_lookup` (Task-1439), three Confluence read
tools: `confluence_search`, `confluence_get_page` and `confluence_lookup`
(Task-1439), five file tools, `jira_download_attachment` (Task-1704, below),
`confluence_download_attachment` (Task-1441), `github_download_file`
(Task-1566), `google_drive_download` (Task-1576, below) and `slack_file_read`
(Task-1614, below), four Slack read tools: `slack_search`,
`slack_conversation_read`, `slack_thread_read` and `slack_unread` (Task-1454),
eleven GitHub read tools (Task-1449, below), `github_list_notifications` on the
user's personal access token and the `/mcp`-only `github_get_ref_checks`
snapshot (Task-1551 B1, below), five Google read tools (Task-1574, below), and
fifteen write tools: `jira_mutate_issue` (Task-1463), `confluence_mutate_page`,
`google_gmail_archive` (Task-1576), `google_drive_upload` (Task-1713, below),
plus eleven `/mcp`-only GitHub writes. These are `github_mutate_issue`,
`github_rerun_actions_run`, `github_delete_branch` (Task-1629 B2) and the eight
pull-request writes (Task-1630, below). Coder has no edge-hosted tools: neither
`tools.*` nor either gateway `/mcp` path exposes Coder. The Pandeck-hosted tools
use the typed `coder.api` client method below.

- **Host** (`gatewayTools/`, loaded only by the edge's composition
  `gatewayEdge.ts`, which both edge entries run): one module per tool
  (`descriptor.ts`: name, schema, `effect` read or write, action key,
  integration), registered by one line in `tools.ts`. `host.call` checks
  arguments against a closed schema, settles by its deadline (30 s, unless the
  tool sets its own `deadlineMs`) or the caller's abort whatever an await inside
  ignores, and answers the tool's JSON or a fixed failure (`unknown_tool`,
  `invalid_params`, `tool_error`, `result_too_large`, `timeout`, `cancelled`,
  `failed`). A tool gets the deadline's epoch ms as `ctx.deadlineAt`. For a
  write tool the `timeout`, `cancelled`, `failed` and `result_too_large` texts
  say some changes may have been applied, so check before retrying. Only
  edge-owned `ToolError` text reaches a caller; any other error's message is
  dropped unlogged. Exceptions are Jira's reasons for a rejected
  `jira_search_issues` (D4) and vetted write texts for Jira and Confluence
  (D-W2) and GitHub (W-FAIL), below and in ADR-0005. The vetting checks for an
  authorization marker or any whole form of the call's secret. The write tools
  also treat any 16-character piece of a secret form, anywhere inside a string,
  as secret: in a text each marker, form or piece reads `[redacted]` so the
  agent sees that something was removed, and a key or link holding one is
  dropped. A cut never splits a placeholder: a text cut through one, or past
  one, ends `[redacted]…`. The string as it leaves, cut and with its ellipsis,
  is checked again, raw and in both JSON escapings it travels in (the result,
  then the `/mcp` body or `tools.call` frame); one that still carries material
  becomes a fixed text, and a serialized answer that does keeps only each row's
  operation and outcome. No string of its answer carries one
  (`upstreamText.ts`). Accepted limit: a credential whose secret form equals, or
  is contained in, the answer's fixed scaffold (the `[redacted]` placeholder,
  the JSON keys and structure, and the fixed fallback texts) cannot be withheld
  from the answer. Provider-shaped credentials (Atlassian API tokens, OAuth
  access tokens) cannot take that shape and are unaffected. `gateway/` holds no
  tool code or package: it takes the tools as `EdgeTools`
  (`gateway/edgeTools.ts`, types only) through `startGateway`'s `tools`, and the
  vault process never loads them. Without them `/mcp` is an unknown path and the
  integration methods answer `tools_unavailable`; the packaged entry wires none
  yet (D1). The closed schema covers strings (`maxLength`, `pattern`, `enum`),
  booleans, integers with a range, finite numbers, arrays of strings (with an
  item `enum`), closed nested objects (`additionalProperties: false`) and arrays
  of them, `minItems` and `maxItems` on arrays, a string or `null` (exactly
  `anyOf: [{type: "string"}, {type: "null"}]`), and an opaque `{type: "object"}`
  passed to the tool as given and never descended into (Task-1463). `default`
  applies only at the root. Its types (`descriptor.ts`) keep these branches
  mutually exclusive; an unknown keyword is refused only in a literal checked
  with `satisfies ObjectSchema`. A refusal names the property by its schema path
  (`items[0].labels`), never a value or a key the caller sent. Two descriptor
  markers pick a channel: `clientOnly` (the card previews below) runs only on
  the client link; `mcpOnly` (the GitHub ref-check snapshot and three writes)
  only on `/mcp`, for the `/mcp` form of a tool Pandeck hosts itself. The client
  link neither lists an `mcpOnly` tool nor knows its name, whatever the user's
  policy says: `tools.call`, `tools.callForClient`, `tools.prepare` and
  `tools.apply` answer `unknown_tool` "No such tool." before any credential
  read, logged as `tool (unknown)`. The host refuses at construction an
  `mcpOnly` tool that is also `clientOnly`, has a `file` or has phases.
- **Jira search and lookup** (Task-1439). `jira_search_issues` and `jira_lookup`
  run the same read path as the local tools (`jiraSearch.ts`, `jiraLookup.ts`,
  `jiraSprintLookup.ts`, `jiraFields.ts`, `jiraRead.ts` beside `tools/jira/`,
  which wraps them) with the same schema and description objects, so the payload
  text is the same for the same Jira answers. The edge keeps no disk cache: each
  call reads the field list or the issue link types it needs. Every request
  carries the call's signal and a paging loop stops once it aborts. Known
  difference from local (D5): a result over the host's 60,000 characters answers
  `result_too_large`, where the local tool answers it whole. Input refusals are
  fixed texts that hold no input value (for example "No Jira board shows that
  project."). Jira's answers map by status: 401 or 403 is the credential remedy
  for the credential's kind, any other status "Jira answered HTTP `<status>`."
  The one exception (D4, ADR-0005) is a 400 to the search request itself
  (`POST /rest/api/3/search/jql`; not the field list, not `jira_lookup`): it
  answers "Jira refused the search (HTTP 400): " and Jira's own reasons, the
  string items of `errorMessages` then the string values of `errors`, joined by
  "; ". Those reasons may quote the user's JQL, field names or a URL Jira chose
  to mention. Before anything else, the whole raw reasons are checked: if any
  holds the call's API token, its Basic value (padded or not), the OAuth access
  token, or `authorization`, `bearer ` or `basic ` in any case, all are dropped.
  Without reasons the answer is "Jira refused the search (HTTP 400); check the
  JQL, and resolve project, user and field names with jira_lookup." Control
  characters become spaces and the text is capped at 500 characters. No other
  part of Jira's body reaches the caller. Over OAuth, `jira_lookup kind=sprints`
  needs the Jira Software scopes in the default list (Task-1439 P1), so it works
  for a grant made after the user signs in with Atlassian again; a grant from
  before that keeps being refused. `jira_lookup kind=attachments` (Task-1704)
  reads at most 4 MiB of the issue's JSON; a longer list answers the fixed "The
  attachment list is larger than the 4 MiB read limit; nothing was listed."
  (`docs/jira-tempo.md` "Attachments").
- **Jira attachment download** (Task-1704, `gatewayTools/jiraDownload.ts`).
  `jira_download_attachment` runs the local tool's core (`jiraAttachments.ts`)
  with its schema and description: action key `jira:read`, integration
  `atlassian`, the file deadline of 150 s, and
  `file: {limitParam: "maxBytes", defaultBytes: 50 MiB, maxBytes: 100 MiB}`. The
  id must be digits before the credential is read; the metadata read is bounded
  at 256 KiB, a declared size over E is refused before the content request, and
  both paths come from the id alone. It answers
  `{status: "saved_attachment", attachment}` with the file beside it. Failures
  are fixed texts in `JIRA_DOWNLOAD_TEXT`: invalid id, not found or not visible
  (404), the credential remedy (401/403), over the limit naming `maxBytes` and
  `ctx.maxFileCap`, metadata over its read, or failed; none quotes Jira's body,
  a file name or a URL. Registered right after `jira_lookup`.
- **Jira mutation core** (Task-1463). The prepare (`jiraMutate.ts`) and apply
  (`jiraMutateApply.ts`) halves of `jira_mutate_issue`, with `jiraRank.ts`,
  `jiraSprint.ts`, `jiraPermissions.ts` and the typed errors in
  `jiraMutationErrors.ts`, sit beside `tools/jira/`, which wraps them with its
  settings, caches and approval card. The edge's `jira_mutate_issue` uses them
  too (below). Server state arrives as injected deps: the field list, link
  types, user names, `describeError`, `matchesHttpStatus` and apply's
  `stopBefore`. The display types are the import-free
  `@assistant/shared/jiraMutation` leaf, and the ADF converter brings the three
  Markdown packages. A caller decides by type and status alone:
  `JiraMutationError` is the core's own text, `JiraWriteHttpError` (an
  `AtlassianHttpError`) a rejected write, and a failed read stays
  `AtlassianHttpError`. A rank 207 takes the worst failed entry's status (5xx,
  then 401, then 403, then the highest 4xx) and carries Jira's reasons only when
  every failed entry is a 4xx other than 401/403. Every request carries the
  caller's signal when there is one. Cancellation is classified by signal state;
  when aborted, the caught error is rethrown unchanged, never becomes a row or
  step error, and no request follows it. Without a signal every call keeps the
  exact arguments the local tool always sent; locally only user naming carries
  the tool call's signal, as before.
- **Jira write** (Task-1463). `jira_mutate_issue` (effect `write`, action key
  `jira:write`, `readOnlyHint: false` on `/mcp`) runs the same core as the local
  tool with the local schema's exact structure. Three schema descriptions and
  the tool description differ: no approval card follows, since the client's own
  approval of the call is the user's consent, and Jira changes as soon as the
  call runs. One call prepares and applies with the calling user's credential,
  uncached, and every request carries the call's signal. Its deadlines come from
  the client's measured limit: Claude Code ends an HTTP MCP tool call at 60 s
  (2026-11-21). The tool's own deadline is 45 s, and `/mcp` ends the exchange by
  50 s. Prepare must finish 22 s before the deadline, so it has about 23 s; past
  that, or settling at that instant, the call answers "Preparing the changes
  took too long; nothing was written to Jira. Send fewer items or fewer issues
  per item." and writes nothing. Its timer is cleared when prepare ends, and a
  fence before apply checks the clock again. Apply runs on the call's signal
  alone. It starts no further item once less than 7 s remain, and those items
  answer "Not applied: the call ran out of time before this change; nothing was
  sent for it." Failures follow D-W2: the core's own text (1,000 characters),
  the credential remedy for 401 or 403, Jira's reasons for a rejected write's
  other 4xx (500 characters) or "Jira refused the change (HTTP n).", "Jira
  answered HTTP n." for a read or a 5xx, the read refusals' fixed texts, and
  otherwise "The request to Jira failed; the change may or may not have been
  applied." A refusal in prepare adds " Nothing was written to Jira."; when
  every item fails, the answer is the core's summary of them (2,000 characters).
  The result is `{summary, url?, warnings?, items}`, each item
  `{operation, issueKey, ok, url?, createdKey?, commentId?, warning?, error?}`;
  `commentId` is a successful comment's numeric Jira ID, vetted like a key, and
  is never dropped by shrinking. Texts are vetted, with any secret piece shown
  as `[redacted]`, capped (summary 4,000, 20 warnings of 300, item error 800,
  warning 500) and kept well-formed. A key must match
  `^[A-Z][A-Z0-9_]*-[1-9][0-9]*$` (64 characters) or is `null`. A link must be
  backed by a valid key, lie under `https://<site>/`, be at most 300 printable
  ASCII characters without `"` or `\`, and neither it nor any of up to three
  successive percent-decodings may hold the secret; otherwise it is omitted, so
  a sprint item, which has no key, shows no link. The serialized result stays
  under 55,000 characters, shrinking warnings, then item texts, then the
  summary, then links, never a row's outcome. An interrupt does not stop the
  call: Claude Code's Esc sends `notifications/cancelled` on a separate POST,
  which the stateless endpoint answers 202 without reaching the call, and keeps
  the call's own request open until its 60 s limit. An interrupted write
  therefore keeps running until it completes or reaches its 45 s deadline: Esc
  never reaches the call's `ctx.signal`, because the stateless handler cannot
  connect that separate `notifications/cancelled` POST to the call. So after a
  timeout or interrupt, reconcile only after that window: wait 60 s before
  reading the issues or retrying, 150 s if the call uploaded files (its deadline
  grows with the bytes, "`/mcp` transfers" below). `confluence_mutate_page`
  shares this limitation (below). Pandeck in client mode calls both in two
  phases instead, behind its own approval card ("Gateway writes" under Client
  mode).
- **Confluence reads** (Task-1439). `confluence_search`, `confluence_get_page`
  and `confluence_lookup` run the same read path as the local tools
  (`confluenceRead.ts` with `atlassian/confluenceClient.ts` beside
  `tools/confluence/`, which wraps them) with the same schema and description
  objects, action key `confluence:read`, and the user's Atlassian credential: an
  API token with Basic to the site, or the OAuth view with Bearer to
  `https://api.atlassian.com/ex/confluence/<cloudId>`. The payload is the local
  tool's; the edge prints it compact where the local tool pretty-prints it, and
  display links (`url`, `downloadUrl`, `confluenceHost`) name the site either
  way. A legacy page's storage body goes through Turndown on the edge too, so
  `gateway-edge.js` carries it. Every request and retry carries the call's
  signal. Input refusals are fixed texts that hold no input value (for example
  "Could not read a page id; pass the numeric page id or a Confluence page
  URL."). Confluence's answers map by status, never its body: 401 or 403 is the
  credential remedy for the credential's kind; 404 "Confluence has no such page,
  space or comment, or the user can't see it."; 400 "Confluence refused the
  request (HTTP 400); check the CQL or filters, and resolve space keys with
  confluence_lookup kind=spaces."; any other "Confluence answered HTTP
  `<status>`." There is no Confluence exception to fixed texts. As for Jira
  (D5), a result over 60,000 characters answers `result_too_large`, though local
  `maxChars` goes to 100,000: ask again with a smaller `maxChars`, fewer
  `include*` sections, a lower `maxComments`, or `confluence_lookup` with a
  lower `maxResults`. `includeComments` costs one request per comment within the
  host's 30 s, so a slow site with many comments can time out; the same lower
  limits are the remedy.
- **Confluence mutation core** (Task-1463 P5a). The edge's
  `confluence_mutate_page` uses these modules (below). They are the prepare
  (`confluenceMutate.ts`) and apply (`confluenceMutateApply.ts`) halves of
  `confluence_mutate_page`, with `confluenceAttachmentChange.ts` for the
  attachment operations and the typed errors and signal helpers in
  `confluenceMutationErrors.ts`. They sit beside `tools/confluence/`, which
  wraps them with its settings, session attachment store and approval card.
  Server state arrives as injected deps: `freezeUpload` at prepare;
  `stagedBytes`, `describeError` and `stopBefore` at apply. Without
  `freezeUpload` or `stagedBytes`, an upload is refused before any request for
  it. The display types are the import-free
  `@assistant/shared/confluenceMutation` leaf. The core takes
  `ConfluenceConfig`, so an API token with Basic or the OAuth view with Bearer
  works alike. A caller decides by type and status alone:
  `ConfluenceMutationError` is the core's own text, `ConfluenceWriteHttpError`
  (an `AtlassianHttpError`) a rejected write, and a failed read stays
  `AtlassianHttpError` or `ConfluenceReadRefusal`. Signals and cancellation
  follow the Jira core: every request carries the caller's signal when there is
  one, and an abort is rethrown unchanged. Without a signal, every call keeps
  the exact arguments the local tool always sent. Deletes are trash only: the
  only content DELETEs are `DELETE /wiki/api/v2/pages/{id}` and
  `DELETE /wiki/api/v2/attachments/{id}`, with no query string, and the only
  other DELETE is the v1 label removal. A `delete` or `deleteAttachment` goes
  ahead only when the read that verifies it, at prepare and again at apply,
  reports `status` exactly `current` (`requireCurrentForDelete`), so replaying
  an approved delete sends no second DELETE. That check is proof from the read,
  not a conditional DELETE. A change made elsewhere between the read and the
  DELETE is still not caught: `docs/confluence.md` "Deletes go to the trash,
  once".
- **Confluence write** (Task-1463 P5b). `confluence_mutate_page` (effect
  `write`, action key `confluence:write`, `readOnlyHint: false` on `/mcp`) runs
  the same core as the local tool with the local schema's exact structure,
  closed at the root and per item. Two schema descriptions and the tool
  description differ: no approval card follows, Confluence changes as soon as
  the call runs, and `placement` says that `replace` destroys the page's macros,
  layouts and images. It shares the Jira write's runner
  (`gatewayTools/writeCall.ts`): the 45 s deadline, prepare done 22 s before it
  or "Preparing the changes took too long; nothing was written to Confluence.
  Send fewer items.", the fence before apply, and no further item once less than
  7 s remain. Before the credential is read or anything is sent, a gate refuses
  the whole call at the first item, in input order, that this edge does not
  offer: an upload outside a client-mode upload ("Uploading attachments is not
  available through this gateway yet; nothing was written to Confluence.";
  "Client-mode uploads" below), a `delete` when page deletes are off ("Deleting
  pages is not enabled on this gateway; nothing was written to Confluence.") or
  a `deleteAttachment` when attachment deletes are off ("Deleting attachments is
  not enabled on this gateway; nothing was written to Confluence."). Deletes
  follow the scope list the gateway asks Atlassian for (`atlassian.scopes`, or
  the default list, which holds both): page deletes are on only when it holds
  `delete:page:confluence`, attachment deletes only when it holds
  `delete:attachment:confluence`, matched exactly. An edge built without a scope
  list offers neither. To turn deletes on or off, change `atlassian.scopes` and
  restart the gateway; turning them on also needs each user to sign in with
  Atlassian again, since a grant made without the scope is refused. A delete
  still needs P5a's positive status, at prepare and again at apply, which is no
  guard against a change made elsewhere between that read and the DELETE.
  Failures follow D-W2 as for Jira, with "Confluence" in each text; a refusal in
  prepare adds " Nothing was written to Confluence.". The result is
  `{summary, url?, warnings?, items}`, each item
  `{operation, pageId, ok, title?, url?, version?, attachment?, warning?, error?}`
  with `attachment` `{fileName, id?, version?}`. Texts are vetted and capped
  (summary 2,000, 10 warnings of 300 and then a count, item error 600, warning
  400, title and file name 200). A page id must match `^[0-9]{1,20}$` or is
  `null`, an attachment id `^att[0-9]{1,20}$` or is omitted, and a version is an
  integer up to 999,999,999; each is checked for the secret before its pattern.
  A link follows the Jira write's rules: an item's link is backed by its page id
  and the call's link by the item it names, and a link off the site is omitted.
  The serialized result stays under 55,000 characters, shrinking warnings to one
  count, then item texts to 200, then titles and file names to 50, then each row
  to `{operation, pageId, ok, error?}`; no step drops a row's outcome. As the
  answer is sent it is checked once more: if it holds the secret, only the rows'
  outcomes remain, and failing that the answer is "The changes ran, but their
  result cannot be shown without revealing the credential; check the pages
  before retrying." After a timeout or interrupt, wait 60 s before reading the
  pages or retrying.
- **Internal Slack Watch reads** (`slack.watch`, 1.20). The client link sends
  one of identity, exact root, bounded reply page or exact reply excerpt. It
  never sends a Slack method, URL, token or registry user. The edge applies the
  registry user's Pandeck `slack_thread_read` exposure before touching the
  vault, checks it again at dispatch and result acceptance, and reads only that
  user's active Slack view. The edge uses the view's workspace, user and
  credential source to check each resource read and drops results if the
  credential changed while reading. It holds at most four requests per client
  through answer settlement. No `/mcp` method, tool listing or model port offers
  this route, and older peers never receive it. See
  [Slack Watch reads](slack.md#internal-slack-watch-reads).
- **Tool card payloads** (`tools.call`, 1.21). The client link sends
  `cardPayload: true` beside `name` and `args` only when the caller asks and the
  edge handshake is at least 1.21. The listener honors it only from a client at
  least 1.21. The answer's optional string `cardPayload` is separate from
  `text`; the host bounds it at 262,144 UTF-8 bytes, and the link drops it if it
  did not send the opt-in. The model and `/mcp` never receive the card payload.
  [Calendar card mode](google-read-tools.md#calendar-card-mode) is the first
  producer.
- **Slack reads** (Task-1454). The four tools run the same read path as the
  local ones (`slackRead.ts` with `slackMetadataCache.ts` beside `tools/slack/`,
  which wraps them) with the same schema and description objects, action key
  `slack:read`, and the Slack access view the vault answers for the calling user
  (Task-1452); with the page config's `slack.userTokens` (Task-1620) the edge
  reads the user's `slack-token` record instead, never the `slack` one, and
  decodes it to the same view without an expiry (`gatewayTools/slack.ts`). The
  token goes only to `https://slack.com/api/<method>` as
  `Authorization: Bearer`, redirects refused. Dates and times use the user's
  Slack profile zone (`users.info`), UTC when the profile has none; listings
  default to 20 results. Metadata (users, conversations, user groups) is cached
  in process memory per `teamId:userId` from the vault's view, never from input:
  an entry answers for 5 minutes, and a bundle is dropped on the first cache
  access after it expires or when a 33rd Slack user evicts the least recently
  used one (at most 10,000 users each). Never on disk, never logged.
  `slack_unread` reuses the caller's conversation list for 60 s (local: never),
  so an unread call within a minute of a list fetch may show read markers that
  have since moved. Slack counts rate limits per app, method and workspace, so
  every gateway user shares the gateway app's budget (`conversations.list` is
  Tier 2); a second user's `slack_unread` within a minute can be refused.
  Failures are fixed texts holding no input, Slack code or body: input refusals
  use the local wording without the value, ambiguity names no candidate, a
  rejected token (`invalid_auth`, `token_revoked`, …) is the reconnect text,
  `missing_scope`, a missing conversation or thread each have their own text, a
  rate limit names the method and, from a valid `retry-after`, the seconds
  ("Slack is rate-limiting conversations.list; retry after 30 seconds."),
  otherwise "Slack refused `<method>`.", "Slack answered HTTP `<status>`." or
  "Slack's answer could not be read." As for Jira (D5), a result over 60,000
  characters answers `result_too_large`.
- **Slack file read** (Task-1614, `gatewayTools/slackFileRead.ts`).
  `slack_file_read` runs the local tool's core (`slackFileRead.ts`, which
  `tools/slack/slackTools.ts` wraps) with the same schema and description,
  action key `slack:read`, the Slack access view as for the reads, and source
  `gateway-user-oauth`. It is a file tool on the client link only: no
  `file.mcp`, so `/mcp` neither lists nor runs it and its exposure row has no
  `/mcp` switch. The credential is read before any Slack request; the token goes
  to `files.info` and, as `Authorization: Bearer`, to Slack's file hosts only,
  across at most three redirects on those hosts, with a 15 s download timeout.
  Text-like files and metadata answer the local plain results; a binary answers
  a file (`status: "downloaded_file"`). An inline answer whose compact JSON is
  over 60,000 characters keeps the longest prefix of `content` that fits, cut on
  a code point and ended with "…", with `contentTruncated: true` (D2, a
  client-mode exception to the local result); with no `content`, or when even an
  empty one does not fit, the host answers `result_too_large`. Just before
  answering, the edge refuses with "The gateway withheld this Slack file: its
  content contains the gateway's own Slack credential." when the view's token T
  or its JSON-escaped form appears in any key or string of the answer, its
  serialized output, the file's name or MIME type, or the assembled file bytes
  (D3): nothing is answered or staged and nothing is redacted. Limit: this finds
  only complete T or E(T); partial, transformed or derived encodings (base64,
  percent-encoding, doubly escaped forms in bytes, a prefix cut at the
  truncation boundary) are not detected (Task-1644). Failures are the local
  texts or fixed texts built from an error class and integer fields, never a
  Slack code, body, header, URL or input.
- **GitHub reads** (Task-1449). `github_list_repositories`,
  `github_search_repositories`, `github_search_code`, `github_get_content`,
  `github_search_issues`, `github_get_issue`, `github_get_pull_request`,
  `github_org_activity`, `github_list_actions_runs`, `github_get_actions_run`
  and `github_get_actions_job_log` (`gatewayTools/githubReads.ts`, action key
  `github:read`) run the local tools' read core (`githubRead*.ts`) with their
  schema and description objects (`githubReadSchemas.ts`), as the calling user
  with the vault's GitHub access view
  `{kind: "github-oauth", login, accessToken}` (Task-1448), decoded as the push
  route does. Each call uses a stateless client config: no ETag, rate entry or
  login is kept for the token, it goes as `Authorization: Bearer` only to
  `https://api.github.com`, a redirect is followed only within that origin, and
  a job log's or a file's storage redirect, and every hop after it, is fetched
  without it. Where the edge differs: `github_search_issues` refuses a query
  that names no type (`is:issue` or `is:pr`, D7) before the vault is read; a
  bare repository name is refused (no default owner); `github_org_activity`
  needs `org`, reads the day in `timeZone` (UTC unless given) and uses the
  view's login; a binary file answers status `binary` with its metadata, never
  its bytes. Failures are fixed texts, answered `tool_error`, by class and HTTP
  status only (401 is the reconnect text; 403 and 429, 404 and 410, other 4xx,
  and the rest each have one), never GitHub's status line, body or URL. Result
  limits: 450,000 characters for `github_get_content` and
  `github_get_pull_request`, 250,000 for `github_get_issue` and the job log,
  150,000 for the lists, org activity and a run, 60,000 for the searches. The
  checks watch is not on the edge; notifications and a ref-check snapshot are
  (below).

  **Which credential** (Task-1566, `gatewayTools/github.ts` `githubRoute`). A
  GitHub tool gets `ctx.github`, never `ctx.credential`: reads of the user's
  connection (U, the view above, with `githubUserId` since vault 1.4) and, with
  the edge's `githubPersonalTokens` switch, of their personal access token
  record (P, `github-pat`), each at most once per call. Each call sends every
  request, GraphQL included, with one credential. The token is used only when
  identity is proven: U absent, or U's `githubUserId` equal to the record's. A
  view without the id never proves it.

  | U \ P                 | off or absent        | ok, same id                    | ok, other id                                | locked or unavailable                        |
  | --------------------- | -------------------- | ------------------------------ | ------------------------------------------- | -------------------------------------------- |
  | ok                    | user, no preflight   | scoped: preflight; unscoped: P | scoped: preflight, 404/401 T2; unscoped: T2 | scoped: user, a 404 answers T5; unscoped: T4 |
  | absent                | "not connected" text | P, no preflight                | P, no preflight                             | T4                                           |
  | rejected              | reconnect text       | T3                             | T3                                          | T4                                           |
  | locked or unavailable | U's own text         | U's own text                   | U's own text                                | U's own text                                 |

  A repository-scoped read (`github_get_issue`, `github_get_pull_request`,
  `github_get_content` and the three Actions reads) first sends a preflight
  `GET /repos/{owner}/{repo}` with the user token, never the token: 2xx reads
  with the user token (U4: a repository the connection sees stays the user's);
  404 or 401 reads with the token (or answers T2 when it is another account's);
  any other status answers its usual text and sends no token request. The five
  unscoped reads (the three searches, `github_list_repositories`,
  `github_org_activity`, the last as the routed credential's login) have no
  preflight; `github_search_issues` refuses a typeless query before any
  credential read. An unusable token never falls back to the user token for an
  unscoped read. With the switch on, a view that does not decode (kind, login
  and token shape, as `github.api` and the git route take it) counts as
  unavailable and answers its text whatever P is; with the switch off it keeps
  PR6's "stored credential is invalid" text. A U ok view without `githubUserId`
  beside a usable token answers T4's unavailable text. Texts:

  | Text | When                                  | Says                                                                                                                                                                |
  | ---- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | T1   | 401 under the token                   | "GitHub rejected the personal access token; replace it on the gateway's page."                                                                                      |
  | T2   | the token is another account's        | "The personal access token on the gateway belongs to another GitHub account than your GitHub connection; replace or remove it on the gateway's page."               |
  | T3   | U rejected, a token stored            | "Your GitHub connection on the gateway needs to be connected again before its personal access token can be used; reconnect or remove GitHub on the gateway's page." |
  | T4   | the token's record locked/unavailable | the vault's own "The vault is locked." / "The vault did not answer; try again."                                                                                     |
  | T5   | 404 with the token unavailable        | "GitHub found nothing there, or your GitHub connection cannot see it, and the personal access token on the gateway is unavailable right now."                       |
  | T6   | any other 404 or 410                  | "GitHub found nothing there, or your GitHub credentials on the gateway cannot see it."                                                                              |

  Each routed call logs
  `github route <tool> client <id> user|pat|none|other_user|unproven|pat_unavailable`
  (`none` also when the preflight itself fails). The switch reaches `tools.*`
  and `/mcp` as the caller's optional `githubPat` read: without it (the switch
  off) no `github-pat` record is read and the reads run exactly as above.

  **`github_list_notifications`** (Task-1551 B1, Task-1615,
  `gatewayTools/githubNotifications.ts`). On both channels, with the local
  tool's schema, mapping and payload (`githubListNotifications` in
  `githubRead.ts`); its description adds that it uses the personal access token
  on the gateway page. GitHub lets no GitHub App token read notifications, so
  the call goes by the token only (`githubPatRoute`), never by the user token
  and never with a preflight. In order: U locked, unavailable or undecodable
  answers its own text; the switch off answers T-N1 "Notifications need a
  personal access token on the gateway, and this gateway does not accept
  personal access tokens."; no token stored answers T-N2 "Notifications need a
  classic personal access token with the notifications scope; add one on the
  gateway's page (GitHub does not let the GitHub App read notifications)."; the
  token's record locked or unavailable answers T4; U rejected answers T3; U ok
  without `githubUserId` answers the vault's unavailable text, U ok with another
  id T2; otherwise (U ok with the same id, or U absent) the read goes by the
  token, logged `pat`. Every refusal sends no GitHub request. A 401 answers T1,
  a 403 T-N3 "GitHub refused to list notifications with the gateway's personal
  access token: it needs a classic token with the notifications scope
  (fine-grained tokens cannot read notifications), or the rate limit is spent.";
  other statuses as above. Result limit 250,000 characters (100 long,
  escape-heavy rows measure under 200,000).

  **`github_get_ref_checks` on `/mcp`** (Task-1551 B1,
  `gatewayTools/githubRefChecks.ts`). Pandeck hosts the tool of this name
  itself, with wait and background modes, on `github.api`; the edge's form is
  `mcpOnly` (see "Host" above), so `/mcp` lists and runs it and the client link
  never does. Schema `{repo, ref}` only: one current snapshot, never a wait.
  Repository-scoped (preflight as above); an empty or blank `ref` is refused
  before any credential read. The payload is Pandeck's (`githubRefChecksPayload`
  in `githubRead.ts`, the same text for answers under the cap) except that each
  check run's `output` excerpt is cut at 1,000 characters, never inside a
  surrogate pair, and that run gains `outputTruncated: true`; the full text
  stays on GitHub (`url`) and in Pandeck's tool. Result limit 1,000,000
  characters: 100 runs at the cap and 100 statuses, escape-heavy with long names
  and URLs, measure 907,383. A run set whose other strings alone exceed it
  answers the host's too-large text.

  **GitHub writes on `/mcp`** (Tasks-1629 B2 and 1630). Eleven tools are
  `mcpOnly` and default off per user: `github_mutate_issue`,
  `github_rerun_actions_run`, `github_delete_branch`,
  `github_create_pull_request`, `github_edit_pull_request`,
  `github_ready_pull_request`, `github_review_pull_request`,
  `github_comment_pull_request`, `github_resolve_review_thread`,
  `github_assign_pull_request` and `github_close_pull_request`. Each has its own
  `/mcp` switch. Enabling one does not change its Pandeck switch. The edge
  prepares and applies the write in the same call, immediately and without a
  gateway approval card. Pandeck's own PR tools keep their existing approval
  cards. Inputs use an explicit `owner/repo`. The edge skips the issue's
  card-only snapshot read and the PR edit's replaced-description snapshot; a
  rerun starts no wait.

  Every PR-write answer has `repo` and `summary`; it includes `number` when
  available and `url` only when a vetted GitHub URL is available. Create also
  returns `draft`; resolve returns `resolved`. Close returns `closed` and
  `commentPosted`, plus `branchDeleted` only when deletion was requested. These
  close facts come from the structured close outcome, not from parsing
  `summary`. When deletion was requested, a confirmed close with a kept or
  failed deletion returns `closed: true, branchDeleted: false` and a warning in
  the summary. A returned result with `closed: false` means the close was not
  confirmed; if deletion was requested, `branchDeleted` is also false.

  The edge vets a posted closing comment's URL before composing the close note
  or summary. If it drops the URL, the comment remains reported as posted and
  the pull-request URL is used as the result URL. This edge-only projection does
  not change Pandeck's comment or card behavior.

  **Close safety.** `github_close_pull_request` never merges. `deleteBranch`
  defaults to false and is the explicit request to delete the head after a
  confirmed close. The edge binds the close to the open pull request's head SHA
  and checks that it is still open at that head before closing. It keeps a fork
  or unreported head, a moved tip, a branch used as the head of another open
  pull request, or a branch targeted as the base of another open pull request.
  Failed dependency reads also keep the branch. GitHub's head/base checks are
  snapshots: another pull request can appear between the checks and deletion,
  and deleting the branch can close it. The delete uses `beforeOid` to refuse a
  moved branch tip, but that does not close the check-to-delete race. If the
  confirmed close succeeds but deletion fails, the tool succeeds with
  `closed: true`, `branchDeleted: false` and a warning. There is no separate
  `closePullRequests` opt-in for this operation. Resolving a thread uses the
  GraphQL thread id from `github_get_pull_request` with
  `includeReviewThreads: true`, not a comment id.

  **Write route (C′).** With a usable App connection and a usable PAT, the edge
  checks App installation coverage, not whether the repository is visible to the
  App token. A repository 404 proves uncovered; so does a public repository
  missing from a complete enumeration of the user's App installations and their
  repositories. Covered or unknown (including an incomplete probe) uses the App
  user token. Only uncovered can use the PAT, and only if both records name the
  same GitHub user id (R0). A mismatch or missing id refuses that route. With
  the PAT switch off, or no usable PAT, an otherwise usable App connection is
  used without the probe. With no connection, a usable PAT works without the
  probe; a rejected or unreadable connection cannot authorize a PAT. The chosen
  token serves all prepare and apply requests; no installation token or retry on
  another route. The route log is `github route <tool> client <id> <route>`: no
  repository, request or credential.

  **Write fence and failures (W-FAIL).** Each 45 s call reads and checks first,
  reserving 22 s for apply. A prepare that settles at or after the budget cannot
  start apply, even if a read ignored cancellation. Apply starts no new write
  with less than 7 s left, including after an awaited apply read. Multi-step
  writes stop at that cutoff and name steps already applied. For PR edits, a
  successful retarget can remain applied when the body update is skipped or
  fails. Assignment applies reviewer, team and assignee lists in order. Close
  posts its optional comment, closes, confirms the close, then may delete the
  head; a cutoff or failure stops later steps without undoing earlier ones. The
  edge never retries a write. Cancelling or losing the answer does not prove
  that a sent write failed; check GitHub before trying again. A prepare refusal
  says nothing was written. On apply, an unclassified failure says the change
  may or may not have been applied. The failure mapper uses the chosen
  credential's remedy for 401, a fixed permission/SSO/rate-limit text for 403
  and 429, the not-found text for a read 404 (with a PAT-unavailable hint when
  applicable), and the status alone for other HTTP failures. Only the core's own
  refusal/partial text and a write's typed rejection reasons (other 4xx
  `message` and `errors[].message`, or GraphQL write errors) can add detail. In
  the answer, the mapper caps the own-text excerpt at 1,000 characters and the
  rejection excerpt at 500. The raw HTTP diagnostic (including its request path
  and response body) and the token never reach the answer or logs. Redirects are
  refused. Result strings and the final JSON pass credential vetting; URLs must
  be under `https://github.com/`. Each result is limited to 55,000 characters.

  **Results.** Issue mutations return
  `{repo, operation, number?, summary, url?, newLabels?}` and a partial edit
  failure names steps already applied. A rerun returns
  `{repo, runId, rerun, jobId?, previousConclusion, newAttempt, headBranch, url}`.
  Branch delete returns `{repo, deleted, failed, closedPullRequests?, url?}`;
  failed rows are `{branch, error}`, and all failed is a tool error. Default and
  protected branches are refused, and deletion checks the prepared tip
  atomically. If prepare finds an open PR using any target branch as head or
  base, the whole call is refused unless `closePullRequests: true`. The refusal
  lists up to five PRs per branch and role (adding "and possibly more" at five).
  With that flag, `closedPullRequests` lists the sampled
  `{branch, number, role}` entries for deleted branches, not confirmed closures.
  The PR listing is a snapshot: a PR opened afterwards can still be closed by
  deletion. The atomic tip check does not lock the PR list.

  **`github_download_file`** (Task-1566, `gatewayTools/githubDownload.ts`, core
  `githubDownload.ts`, shared with the server-mode twin) is the GitHub file
  tool: `repo` (`owner/repo`), `path`, optional `ref`, and `maxBytes` (25 MiB
  default, 100 MiB cap; 150 s deadline). It routes as a repository-scoped read
  (the preflight above, R1) and checks its input before any credential read. It
  reads the Contents API's metadata and accepts only `type: "file"` without
  `submodule_git_url`; a directory, symlink or submodule is refused. Contents
  follows a symlink to its target and may show a submodule as a file, so the Git
  trees then prove a regular file: from the ref's root tree (the default branch,
  read from `GET /repos/{owner}/{repo}`, without a ref), one non-recursive tree
  per directory, the path's entry must be a blob of mode 100644 or 100755 (any
  other mode, a missing entry, or a truncated tree without it is "not a file"; a
  malformed tree answer is the download-failed text), and its sha must equal the
  Contents `sha` (else the integrity text: the branch moved between the reads).
  Requests: Contents, the repository without a ref, one tree per path segment,
  all with the call's one credential, then the raw download (up to four hops,
  none). A declared `size` over the limit is refused before any byte is fetched.
  The bytes are the inline base64 when it decodes to exactly `size`, else the
  file's `download_url`, fetched by `fetchRedirectedWithoutCredential` (no
  credential, `https:` only, at most three hops) and read to at most the limit.
  Their count must equal `size` and their git blob SHA-1 the metadata's `sha`;
  any other answer is refused, never truncated. A file of at most 1,024 bytes
  that starts with Git LFS's pointer line is saved as it is, with
  `lfsPointer: true`. The file's MIME type comes from its name's extension
  (`mimeByName.ts`), else `text/plain` for UTF-8 bytes without a NUL, checked by
  a streaming decoder in 64 KiB chunks so no whole-file string is made (the
  "File answers" budget holds). The text is
  `{status: "saved_file", repository, path, ref, sha, size, lfsPointer}`. The
  `download_url`, its host and its query (a private repository's carries a
  short-lived token) appear in no result, text, URI or log line. Failures are
  fixed texts: not a file, too large (naming the limit and the cap of the spec
  in effect), the bytes not matching size and sha, the raw download failing, and
  the read tools' texts above.

- **Google reads** (Task-1574, Task-1458 plan v03 PR2).
  `google_calendar_list_events`, `google_drive_search_files`,
  `google_drive_get_file`, `google_gmail_read` and `google_meet_list_records`
  (`gatewayTools/googleReads.ts`, action key `google:<name without google_>`,
  read-only) run the local tools' state-free read core (`googleApi.ts`,
  `googleAnswerShapes.ts`, `googleReadTime.ts`, `googleReadSchemas.ts`,
  `googleCalendarRead.ts`, `googleDriveRead.ts`, `googleGmailRead.ts`,
  `googleMeetRead.ts`, `googleMeetArtifacts.ts`, `googleWorkspaceLinking.ts`) as
  the calling user with the vault's Google access view (`gatewayTools/google.ts`
  decodes it with the vault's bounds). Where the edge differs from the local
  tools: no `render` (the edge has no cards); every schema gains an optional
  IANA `timeZone`, and the answer's top-level `timeZone` names the zone used;
  `google_drive_get_file`'s description does not name `google_drive_download`; a
  folder or a non-text file answers the edge's own text. Otherwise an answer is
  the local tool's payload with only `timeZone` added. Both modes read Drive
  text only to `maxChars + 1` characters, so a stream error after that prefix
  still answers the truncated text (Task-1650).

  Card previews use two additional client-only reads in
  `gatewayTools/googlePreviews.ts`: `google_drive_preview` needs Drive and
  `google_gmail_thread_preview` needs Gmail. Both reuse the preview cores; Gmail
  includes readable attachments. Descriptor `clientOnly` excludes them from
  `/mcp` listing, deadline aggregation and execution, with execution refused
  before argument validation or vault access. Pandeck accepts them only as
  server-only reads, never agent tools. Their edge deadlines are 30 s and 120 s
  respectively. The HTTP routes send the user's local time zone, enforce
  connection/toggle/current-listing guards, and strip top-level `timeZone` from
  a successful JSON-object answer. Older edges answer the routes' 409 "This
  credential gateway does not offer Google previews." rather than using a local
  token.

  **Order.** Input checks (`timeZone`, then the core's own refusals) run before
  the vault read; then the area gate; then the zone; then the read. The gate
  needs every area the call reads in `gatewayUiGoogleAreas(view.scope)`
  (`@assistant/shared/gatewayUi`, exact scope membership; Drive is `drive` or
  `drive.readonly`, Task-1713): Calendar (plus Meet with `includeMeetRecords` or
  `includeMeetArtifacts`), Drive, Gmail, Meet (plus Calendar with
  `includeCalendarMatches`). The first missing area, in Gmail, Drive, Calendar,
  Meet order, answers "Google did not grant `<Area>`; connect Google again on
  the gateway's page and allow it." with no Google request. The zone is the
  input, else the user's Calendar setting (`users/me/settings/timezone`, only
  with Calendar granted, cached per the view's `subject` for 10 minutes, at most
  256 users), else UTC. `timeZone` is captured at call start; a settings change
  during an in-flight call takes effect on the next call. Gmail's label cache is
  also keyed by `subject` (local: one key, as before).

  **Edge policy** (`edgeReadPolicy`, fresh per call; the local tools keep
  `LOCAL_POLICY`, today's behavior). Requests go only to
  `https://www.googleapis.com/calendar/v3/`,
  `https://www.googleapis.com/drive/v3/`,
  `https://gmail.googleapis.com/gmail/v1/users/me/` and
  `https://meet.googleapis.com/v2/`, joined with a relative path the core builds
  (caller ids encoded; no scheme, leading slash, backslash, `.` or `..`
  segment), the token only as `Authorization: Bearer`, redirects never followed
  (`redirect: "manual"`, a 3xx answers its status). A Meet resource name from an
  answer must match
  `^(conferenceRecords|spaces)/[A-Za-z0-9._~-]+(/(participants|participantSessions|transcripts|recordings|entries)/[A-Za-z0-9._~-]+)*$`
  without a `.` or `..` segment before any request uses it. Every 2xx JSON
  answer must have its endpoint's minimum shape (`googleAnswerShapes.ts`; an
  empty body fails); Gmail previews also read the shape-checked attachment
  endpoint. Limits: 16 MiB per JSON answer, 200 requests and 48 MiB per call, 50
  pages per listing, and a repeated page token is unreadable. Drive text is read
  only up to `maxChars + 1` decoded UTF-16 units, then the body is cancelled, so
  an error after that prefix is never seen. An abort, a 401, missing scope and a
  too-large answer end the call: no later request starts, also from the nested
  catches (transcripts, recordings, transcript entries), which record any other
  failure as their fixed prefix plus the text below. An error answer keeps its
  status when its body cannot be read: the body counts as empty, so a 401 still
  ends the call and a 403 is never taken for missing scope without a readable
  reason. Only an abort, or a too-large body on a status other than 401, takes
  precedence over the status. A Drive export tries the next format only after
  HTTP 400. Result limits: 150,000 characters for `google_drive_search_files`,
  250,000 for the others.

  **Attachment and extraction bounds** (client-mode exception, Task-1577).
  Before fetching a readable attachment, `attachmentFits` estimates its base64
  JSON answer as `ceil(declaredBytes / 3) * 4 + 4096`. If that exceeds 16 MiB,
  the remaining 48 MiB call budget, or the 200-request allowance is exhausted,
  it is not fetched. Unknown declared sizes remain eligible, with the hard
  network bounds still authoritative. The preview appends
  `Attachment: <name> (not read through the gateway: too large)`, counted
  against the shared text budget including separators, and marks message and
  payload truncated. Actual answers that violate hard network bounds still fail
  the call.

  Local and edge Gmail reads share `googleAttachmentRead.ts` for DOCX and HTML
  extraction, with the same limits (Task-1621). DOCX filters required
  document/header/footer XML before asynchronous inflation, processes document
  first, and inspects at most 256 central-directory entries, including
  irrelevant members. It consumes at most 256 KiB expanded bytes per XML entry
  and 2 MiB cumulatively per attachment, in 16 KiB inflation chunks. HTML bodies
  and attachments use the same 256 KiB per-part / 2 MiB cumulative budgets;
  multipart HTML body normalization debits its cumulative budget across parts.
  Linear markup scanning retains bounded tag/entity state, suppresses
  script/style raw text until its matching closing marker, and yields/checks
  cancellation every 16,384 input code units. Streams are destroyed on early
  completion or abort. Scanning/inflation stops at resource or preview text
  limits, retaining usable opening text and marking truncation. Large ordinary
  documents are not skipped merely because their XML exceeds 256 KiB. Markup
  overhead can mean fewer text characters than requested. Only if no usable
  bounded extraction is possible does an attachment get the same skip note;
  examples include no usable prefix before a cap, a central-entry count breach
  or missing/unreadable document entry. Malformed markup is bounded best effort,
  not a full document validator. Local reads use the same extractor, caps and
  markup semantics; only their skip note differs,
  `Attachment: <name> (not read: too large)`, budgeted the same way.
  `attachmentFits` stays edge-only: locally every declared size is fetched.
  Calendar and Meet calendar-match descriptions use the same markup scanner
  through a synchronous entry (`htmlToText`), with no input cap and no
  checkpoints; on the edge their size is bounded by the 16 MiB JSON answer cap.

  **Texts**, answered `tool_error`, never Google's status line, body, reason, a
  header or an input value: input refusals use the local wording without the
  value; 401 is "Google rejected the credential; connect Google again on the
  gateway's page."; a 403 with `insufficientPermissions` or
  `ACCESS_TOKEN_SCOPE_INSUFFICIENT` is that API's area text; a 429, or a 403 for
  `rateLimitExceeded` or `userRateLimitExceeded`, is "Google is rate-limiting
  the `<API>` API; try again in a minute."; 404 is "Google found no such item,
  or this user cannot read it."; another 4xx is "Google refused the `<API>`
  read."; 3xx and 5xx are "Google answered HTTP `<status>`."; a misshapen answer
  is "Google's answer could not be read."; a limit is "Google's answer was too
  large to read."; a network or body-stream failure is "Google did not answer;
  try again." Credential outcomes: "Google is not connected for this user;
  connect it on the gateway's page.", the rejected text above, "The stored
  Google credential is invalid; connect Google again on the gateway's page." and
  the vault's own locked and unavailable texts.

  **Log.** Once the view decodes, before any Google request, the host logs
  `google view <tool> client <clientId> expires <YYYY-MM-DDTHH:MM:SSZ>` (the
  view's `expiresAt`, UTC, to the second), then the call's usual
  `tool <name> client <clientId> ok|<code> <ms>ms` line. Neither holds the
  token, email, scope, zone or input. Pandeck in client mode offers the five as
  the `google` product's `gateway-google` group ("Gateway tools", Task-1575).

- **Gmail archive** (Task-1576, `gatewayTools/gmailArchive.ts`, effect `write`,
  action key `google:write`, deadline 45 s). `google_gmail_archive` takes the
  local schema (`threadIds`, 1 to 100) and removes only the `INBOX` label from
  the inbox messages of those threads, in one `batchModify`. A client runs it in
  two phases (`twoPhase: true`); `/mcp` runs it in one call with no approval
  step, and its description says so and asks the model to call it only on the
  user's explicit request. Pure rules shared with the local tool live in the
  dependency-free leaf `gmailArchive.ts` (schema, texts, inbox collection, the
  closed item and result checks).

  **Prepare**, writing nothing: the ids trimmed, deduplicated and of Gmail's
  form (`[A-Za-z0-9_-]{1,128}`, else "threadIds must hold Gmail thread ids from
  google_gmail_read."), before the vault read; then the view; its `subject` must
  be printable ASCII of at most 253 characters (the client's `site` bound), else
  a fixed refusal; then the exact `https://www.googleapis.com/auth/gmail.modify`
  scope (the read gate's `gmail.readonly` is not enough), else "Google did not
  grant Gmail archive permission; connect Google again on the gateway's page and
  allow it."; then one `threads/<id>?format=metadata` read per thread under the
  edge read policy and texts above. Each inbox message becomes the local card
  item; the shown sender and subject have lone surrogates replaced by U+FFFD and
  control characters by spaces, are trimmed and are cut to 320 and 500 UTF-16
  units with "…", never inside a surrogate pair. No inbox message, or more than
  200, is the local refusal. The answer's `site` is the subject; a proposal that
  would carry the token is withheld.

  **Apply**: the view; `site` still its subject, else "The gateway's Google
  account changed since this proposal was prepared; nothing was written. Ask for
  a new proposal."; the scope again; the closed item check (`invalid_params`).
  Then one synchronous fence with nothing awaited before `fetch`: the caller's
  cancel answers the stopped text, the deadline an abort, past 38 s the
  stop-cutoff text, all with nothing sent; then every item is marked `possible`
  and the one POST leaves (Gmail's base only, `redirect: "manual"`, the token
  only as `Authorization: Bearer`). A cancel after that does not stop it; only
  the deadline aborts it. Gmail must answer 2xx with an empty or `{}` body (read
  up to 4 KiB). Every other outcome after the send is "Gmail did not confirm the
  archive; some of these emails may already be archived. Check the inbox before
  asking again." with every item `possible`; the deadline is the host's write
  timeout, also `possible`. Success answers each id with `effects: "possible"`
  (the root too): the edge never certifies an archive it cannot read back.
  `/mcp` answers `{status: "archived", messages, threads}`. The log is the
  `google view` line, then
  `tool google_gmail_archive prepare|apply client <id> …`.

- **Drive download** (Task-1576, `gatewayTools/googleDriveDownload.ts`, core
  `googleDriveDownload.ts`, shared with the local tool; effect `read`, action
  key `google:drive_download`, deadline 150 s). `google_drive_download` takes
  `fileId` (an id or a Drive URL, at most 2,048 characters), an optional
  `exportMimeType` (a MIME type of at most 255 characters) and
  `maxDownloadBytes` (50 MiB default, 100 MiB cap). The schema refuses a
  malformed value before the vault read (`invalid_params`). Order: the id; the
  view; the Drive area gate (the reads' text); the metadata; a shortcut resolved
  once and named as the shortcut (a shortcut to a shortcut is not followed); a
  folder refused ("That id is a Drive folder; the gateway downloads single files
  only. List its files with google_drive_search_files and folderId, then
  download each one."); the closed projection of the metadata (`driveFile`, out
  of bounds is "Google's answer could not be read.", never clipped); the local
  plan (a Workspace file's default export and requested type, the local names
  with their extensions); a declared size over the limit refused unread; then
  one byte request. That request counts against the call's 200-request budget,
  goes to the Drive base only with `redirect: "manual"` (a 3xx answers its
  status), and its bytes count against the limit, not the 48 MiB JSON budget: a
  `content-length` over the limit is refused unread, and a body crossing it is
  cancelled at that chunk (`googleGetDriveBytes` in `googleApi.ts`). The text is
  `{status: "downloaded_file", driveFile, exportMimeType, sourceBytes}`, and the
  file the local name and MIME type. Over the limit answers "The file is larger
  than the `<limit>`-byte limit; nothing was saved. Raise maxDownloadBytes (at
  most `<cap>`) to fetch it.", or at the cap "The file is larger than `<cap>`
  bytes, the most the gateway downloads; nothing was saved. Open its webViewLink
  to get it from Drive." An export Drive does not offer, no export at all and a
  shortcut without a target have their own fixed texts; every other failure is
  the reads' text. The log is the `google view` line, then the call's line.

- **Drive upload** (Task-1713, `gatewayTools/googleDriveUpload.ts`, core
  `googleDriveWrite.ts` and leaf `googleDriveUpload.ts`, shared with the local
  tool; effect `write`, action key `google:write`, deadline 45 s, an upload's
  grown by W). A client's `google_drive_upload` takes the local schema (exactly
  one `create` or `replace` item) and runs in two phases (`twoPhase: true`), the
  approved bytes arriving through `uploads.open/put` before the apply
  ("Client-mode uploads" below). On `/mcp` (Task-1713 M3; switch off by default)
  it runs in one call on an upload from `gateway_upload_begin` (Task-1470),
  described under "/mcp" below.

  **Prepare**, writing nothing: the arguments (`checkDriveUploadParams`,
  `invalid_params` with the leaf's text); the declared source, before the vault
  read: a `sourcePath`, an undeclared or unnamed source, or more than 100 MiB is
  "The gateway did not receive the file for this upload; nothing was written.";
  then the view; its `subject` printable ASCII of at most 253 characters (the
  client's `site` bound), else a fixed refusal; then the exact
  `https://www.googleapis.com/auth/drive` scope (the area gate's
  `drive.readonly` is not enough), else "Google did not grant Google Drive
  upload permission; connect Google again on the gateway's page and allow full
  Drive access."; then the shared plan under the edge read policy (the folder,
  My Drive's root or the target, and the import table when converting); then the
  closed item check. The answer's `site` is the subject and `warnings` is empty;
  a proposal that would carry the token is withheld.

  **Apply**: the view; `site` still its subject, else the account-changed text;
  the scope again (with " Nothing was written."); the closed item check and the
  attached upload (`invalid_params`). Then the shared apply: the folder or file
  rechecked (a replace refuses a moved head revision), the staged bytes proven,
  then one synchronous fence with nothing awaited before the initiation `fetch`:
  the caller's cancel answers the stopped text, the deadline an abort, past
  `deadlineAt` less 7 s the stop-cutoff text, all with nothing sent. The item is
  marked `possible` only right before the `PUT`, which carries no token and goes
  to the session URI the initiation answered; that URI is never logged, answered
  or put in a text. A refused initiation is "Google Drive did not start the
  upload; nothing was written."; every failure after the `PUT` left is "Google
  Drive did not confirm the upload; the file may already be there. Check Drive
  before asking again." Each refusal code answers its fixed edge text
  (`DRIVE_UPLOAD_EDGE_TEXT`), never the local one, which may name the file.
  Success answers the one record
  `{effects: "possible", fileId, name, mimeType, webViewLink?}`. The log is the
  `google view` line, then
  `tool google_drive_upload prepare|apply client <id> …`.

  **`/mcp`** (Task-1713 M3): the descriptor's `uploadRefs` declares the form
  `mcpDriveUploadParamsSchema`, which lists and runs it there: one closed item,
  `operation` `create` or `replace` with the required `sourceUploadRef`,
  `fileName`, `size` and `sha256` from begin, plus `parentId` and `convertTo`
  (create) or `fileId` (replace); never `sourceAttachmentId`, `sourcePath` or
  `name`. `classifyDriveUploadItem` answers `ref` or `invalid`, never `none`: a
  canonical `fileName` (`canonicalFileName`), `size` an integer of 1 byte to 100
  MiB, `sha256` 64 lowercase hex, and the operation's own fields (create no
  `fileId`; replace a `fileId` and no `parentId` or `convertTo`). The host
  claims the ref before the vault read (PR1's texts: a mismatched `fileName`,
  `size` or `sha256` discards the upload; unknown, foreign, receiving or
  attached refs are refused untouched) and sizes the deadline as for any claimed
  upload (`max(45 s, uploadApplyDeadlineMs(work))`). `execute` builds the source
  from the claimed entry: its type is inferred from `fileName`, begin's
  unverified `mimeType` hint used only when the name gives
  `application/octet-stream` and the hint is a valid MIME type. A `create` names
  the file `fileName`, less its last extension when converting; a `replace`
  sends empty initiation metadata, so the `fileId` file keeps its name and
  `fileName` names only the source. Then the view, subject and scope, the shared
  plan and apply as above on the call's signal and deadline, with the fence
  `(signal, signal, deadlineAt)`. The claim used the upload, so every refusal
  before the `PUT` appends "The uploaded file was used up; call
  gateway_upload_begin and PUT the file again before retrying."; after the
  `PUT`, the unconfirmed text alone. The answer is
  `{status: "uploaded", operation, file: {id, name, mimeType, webViewLink?}, source: {fileName, size, sha256}, note}`,
  `file.name` Drive's own and `note` fixed per operation (create: "fileName
  became the new file's name.", with " Its extension was dropped for the
  converted Google file." when the name lost one; replace: "fileName names the
  uploaded source only; the Drive file kept its name."). An answer that would
  carry the token is withheld.

- **`/mcp`** on the model port, reached by a harness through the box's relay at
  `http://127.0.0.1:<relay port>/mcp` (per-harness setup:
  [gateway-mcp.md](gateway-mcp.md)): stateless Streamable HTTP with JSON
  responses, one fresh SDK server and transport per POST. The gate needs the
  client's certificate (as every model-port request), no `Origin` header (403),
  and `Authorization: Bearer <MCP token>` of that same client (401 otherwise).
  It never forwards, so a lease token opens no tool and an MCP token spends no
  lease. The adapter (`gatewayTools/mcp.ts`) owns the HTTP exchange: GET and
  DELETE answer 405; a JSON-RPC batch or an unsupported `mcp-protocol-version`
  400; a body over 1 MiB 413 as soon as it crosses the cap. Every JSON-RPC error
  the SDK answers is rewritten to a fixed text for its code, without `data`. The
  exchange is bounded at the longest deadline of the tools `/mcp` lists plus 5 s
  (155 s with `confluence_download_attachment`'s 150 s): then the call is
  aborted, the response ends 504 with fixed text and the SDK instances close. A
  tool failure is an `isError` result with the fixed text; a client that goes
  away aborts its call. `tools/list` names every edge tool `/mcp` admits (not
  `clientOnly`, a file tool only with its `/mcp` form; the `mcpOnly` tools
  included) that the token's user exposes on `/mcp`, and a `tools/call` of
  another answers the `isError` text "This tool is turned off for /mcp on the
  gateway page." before its arguments and any credential read (Task-1551, "Tool
  exposure policy" below).
- **`/mcp` transfers** (Task-1470 PR1; `gatewayTools/gatewayUploadBegin.ts`,
  `mcpTransfers.ts`, `declaredUploads.ts`, the store in `uploads.ts`). A harness
  attaches files from its own machine to `jira_mutate_issue` and
  `confluence_mutate_page`, and uploads one to Drive with `google_drive_upload`
  (Task-1713 M3, under "Drive upload" above; user guide:
  [gateway-mcp.md](gateway-mcp.md) "Upload files from your machine").
  - **Begin.** `gateway_upload_begin` is `mcpOnly`, read-hinted (staging bytes
    on the gateway writes no product; consent rests on the write's prompt) and
    reads no credential. It sits outside the exposure policy: the host lists and
    admits it only while a tool with `uploadRefs` passes the caller's policy
    and, direct, its grant's scopes. `files` holds 1 to 10 entries of
    `{fileName, size, sha256, mimeType?}`: a canonical name (1-255 characters,
    its own trim, no control character, `/` or `\`), sizes totalling at most
    104,857,600 bytes, lowercase hex SHA-256, an unverified MIME hint. A failure
    is a `tool_error` naming the file and rule; nothing is reserved. Success
    opens one upload in an unconnected store scope keyed by the user and the
    binding (the relay's client, or the direct grant), takes the process's one
    file permit (else the busy text) and answers per file
    `{sourceUploadRef, put: {method: "PUT", url, command}}` with
    `expiresInSeconds: 120`. The URL is `<origin>/mcp-transfer/<id>` with a
    random non-secret id; the origin is the relay's `http://127.0.0.1:<port>`
    (the relay's `x-pandeck-relay-port` on an exact `/mcp` request, validated as
    1-65535) or the page's `publicOrigin`. Without the header a relay begin
    answers "Uploading through this relay needs a newer relay; nothing was
    uploaded." The secret (`pgt_` and 43 base64url characters) appears once,
    only inside `command`:
    `printf 'Authorization: Bearer %s\n' '<secret>' | curl -q -fsS --max-redirs 0 -H @- -T <local file> '<url>'`.
    The edge keeps its hash. An answer the edge never flushed discards the
    upload. The secret may sit in the agent's transcript and its own shell's
    argv on its machine (at most 120 s, one use), never in `curl`'s argv, the
    URL or a gateway log; a direct address is bearer-only.
  - **PUT.** The model port (relay path) and the page (direct path) route
    `/mcp-transfer/` before `/mcp` and before any `Expect: 100-continue` answer,
    through `EdgeTools.handleTransfer`. In order: no query (400), PUT only
    (405), no `Origin` (403), exactly one `Authorization: Bearer` (401), a known
    address within 120 s of its begin, then the same path (a relay address only
    from the same client and user, a direct one only on the page) and the secret
    compared in constant time (404 each, the same text), the upload still
    admitted by the owner's current exposure (403), and framing: no
    `Transfer-Encoding` and `Content-Length` exactly the declared size (400: "…
    The address still works: fix the file path and run the same command again,
    on its own, within 120 seconds of gateway_upload_begin."). Up to here
    nothing is taken, so a framing refusal can be retried within the window.
    Then the atomic take (one winner; a loser 404), `100 Continue` when asked,
    and the body is piped into the stream; at the body's end the stream
    completes only with exactly `size` bytes and the declared digest. The answer
    is `200` "Received. …"; every answer carries `connection: close` and a fixed
    text, reads no refused body and destroys the socket 1 s after a refusal that
    did not finish. A request arriving later on that socket, CONNECT on the
    model port included, is not dispatched; closed with the transfer: no
    handler, forwarder or `100 Continue`, and on a socket whose transfer already
    answered it is destroyed at once. A transfer the model port refuses before
    this route (a replayed relay id, the registry unreadable, no admitted
    client) keeps its fixed refusal and record but ends the same way:
    `connection: close`, body unread, socket marked and closed 1 s after the
    reply (`EdgeTools.closeRefusedTransfer`).
  - **Lifetimes.** Each stream must be taken within 120 s of the begin, hard and
    per stream; a miss discards the whole upload. An upload idle 120 s (sliding
    from the begin, each chunk and each finish) or unattached 600 s is
    discarded, freeing the permit. A dropped connection or a body cut short
    discards it at once, on both runtimes, and its refs then answer
    `TRANSFER_UNKNOWN`. A body that ends after its connection is gone is not
    sealed: Bun 1.4.2 can end a pipelined body that way, and gives a handed
    socket's death mid-body only as the response's `close`, which the route also
    watches.
  - **Write.** On `/mcp` an `uploadAttachment` item (and every Drive upload
    item, whose `fileName` meanings are under "Drive upload") takes
    `sourceUploadRef`, `fileName` (the begin's name; a rename is declared at
    begin), `size` and `sha256` instead of `sourcePath` or `sourceAttachmentId`;
    Pandeck's schema is unchanged. Before `execute` the host claims the refs in
    the caller's own scope: all of one begin, each exactly once, with its begin
    metadata. Unknown or foreign refs answer `TRANSFER_UNKNOWN` touching
    nothing; any other mismatch answers `invalid_params` `TRANSFER_MISMATCH` and
    discards the upload. The write then runs the shared apply over the claimed
    bytes, its deadline `uploadApplyDeadlineMs(W)` ("Client-mode uploads"
    below), so wait 150 s after a timeout or interrupt. Confluence with
    `attachmentId` needs `fileName` equal to that attachment's title. The result
    projects each item's `fileName`, `size` and `sha256`; action keys
    (`jira:write`, `confluence:write`) and hints are unchanged.
  - **Downloads** (Task-1714; `mcpTransfers.ts` `offerDownload`, the host's
    `downloads`, `fileBodyWriter.ts`). A `/mcp` file answer above 11,534,336
    bytes ("`/mcp` file results" below) gets a download address in the same
    registry: the same id, secret, hash, binding and 120 s window, plus the
    origin tool's name. It is issued only when the caller reports delivery, has
    a transfer identity with its origin, and the host has the registry;
    otherwise the call answers `tool_error` "Downloading a file over 11534336
    bytes through this relay needs a newer relay; nothing was downloaded." (a
    relay binding without its port) or "Files over 11534336 bytes cannot be
    downloaded on this connection; nothing was downloaded.", issuing nothing.
    The address alone holds the bytes and the end of the file permit's third
    hold. It is born `pending` and becomes `ready` only when its answer's flush
    is confirmed; an unflushed answer, or a final text over the tool's
    `maxResultChars`, burns it. The window runs from issue: a `pending` or
    `ready` address expires at 120 s. `GET /mcp-transfer/<id>` goes through the
    same route and order as a PUT. Before the lookup a GET gets the download
    texts ("This download address …; nothing was sent."), every other method
    PR1's upload texts. Then, by kind: a download must be `ready` (else 404, a
    `pending` one unchanged); a method that does not match the address's kind is
    405 with that kind's text and `allow`, the address unchanged; after the
    binding and secret, the owner's current exposure must still offer the origin
    tool (403), and the GET must carry no body (`Transfer-Encoding`, or
    `Content-Length` other than absent or `0`: 400, still redeemable). The take
    makes it `taken` (a later GET: 404, changing nothing). The response is 200
    `application/octet-stream` with `content-length`,
    `content-disposition: attachment`, `x-content-type-options: nosniff`,
    `cache-control: no-store`, `connection: close` and `x-accel-buffering: no`;
    the raw bytes go in views of at most 3 MiB under the shared writer's 120 s
    upper bound (`MCP_FILE_OUTPUT_MS`). This is not a success guarantee: the
    direct page connection's 10 s socket-inactivity timer can stop a very slow
    reader earlier, and native progress semantics are not verified. Direct
    `/mcp` remains disabled in production pending Task-1719. Relay connections
    use the model port and do not have the page's idle timer. The writer owns
    the request's socket exclusively: after each piece it waits for any owed
    `drain`, then for the socket's queue to be empty, and it succeeds only at
    the response's `finish` with that queue seen empty while the socket is live,
    so a response that finishes early (Bun's handed TLS sockets) does not end
    the GET. It stops at the bound, a response or socket `error`, the socket's
    or an unfinished response's `close`, or the response's own `timeout` (the
    page's idle bound, "Streaming" below, `interrupted`); then it destroys the
    response and the socket and waits for the socket's actual `close`. A GET
    never extends the request's body timer. The download command's separate 120
    s start window runs from address issue; it is not the writer's 120 s limit.
    Once the writer has exited and the response has emitted `finish` or `close`,
    in either order, the socket becomes done, then the address is deleted, its
    bytes dropped and the permit hold ended, exactly once; until then a later
    request on the socket is held, not dispatched. On Bun 1.4.2 a request
    pipelined after a GET on the model port truncates the GET's body ("Bun
    runtime differences" in `docs/deployment.md`); pipelining clients are not in
    the delivery path. Addresses live in memory: a restart drops them, and a
    later GET gets 404. Log words add `pending`, `served`, `interrupted`,
    `timeout`, `expired` and `unflushed`.
  - **Logs.** The request log records every transfer request under path
    `/mcp-transfer` (`maskTransferPath` in `gateway/forward.ts`; the relay's
    observations mask the same way), never the id; nothing logs the secret.
- **Tool exposure policy** (Task-1551, `gateway/toolExposure.ts`). Each user
  chooses per tool and channel, Pandeck (the client link's `tools.*` and
  `github.api`'s `tool`) and `/mcp`, whether a gateway tool is exposed, on the
  gateway page ("Tools" under "The gateway's sign-in and UI"). Only explicit
  switches are stored, in `toolExposure.json` under the edge's state directory
  (`{v: 1, users: [{userId, set: [{name, channel, enabled}]}]}`), written whole
  by the private atomic writer before memory changes. A failed write changes
  nothing. Every other cell follows the default rule: on for Pandeck; on `/mcp`
  for every read, and for a write only when `/mcp` ran it before the policy
  (`jira_mutate_issue`, `confluence_mutate_page`, `google_gmail_archive`), so
  with nothing stored every channel behaves as before; `google_drive_upload`
  (Task-1713) is off on `/mcp` by default. The catalog is the edge's client-link
  tools at start (Pandeck for each, `/mcp` where `/mcp` admits it), the edge's
  `/mcp`-only tools (`/mcp` only, `mcpOnly` below), and the Pandeck-hosted tools
  (Pandeck). A Pandeck-hosted name the edge also offers on `/mcp` is one row
  with both channels: `github_get_ref_checks` is Pandeck's tool for Pandeck and
  the edge's snapshot for `/mcp`, each switched on its own. The same applies to
  all eleven GitHub writes, each with a separate `/mcp` cell off by default. A
  channel that cannot run a tool is not available and cannot be set. A
  client-only edge tool (`clientOnly`: Pandeck's Drive and Gmail card previews)
  is card plumbing, not an agent tool, so it is outside the policy: it has no
  row, cannot be set, and the host always lists and runs it on the client link,
  even with every row off. `jira.api` (Task-1399), Pandeck's non-agent Jira
  reads (Settings, ticket search, Tempo enrichment), is no tool either: it has
  no row, its caller carries no `exposed` predicate, and the edge always admits
  it, whatever the Jira tools' switches say. `keyed.api` (Task-1609, Context7
  and Brave Search) and `tempo.api` (Task-1608) are host paths too, not tools:
  Pandeck's `context7_*`, `web_search` and Tempo tools that use them are hosted
  by Pandeck and have no rows, their callers carry only the service's key, never
  `exposed`, and only the edge's service switches decide whether they run.
  Pandeck's Forgejo tools (`forgejo.api`, Task-1607) are not yet covered: they
  have no rows and their requests name no tool (follow-up Task-1624). The host
  (`gatewayTools/host.ts`) takes the policy only as each caller's `exposed`
  predicate for its channel. Its listings drop what the user turned off. `call`,
  `callForClient`, `prepare`, `apply` and `mcpCall` refuse such a tool right
  after the name lookup, before arguments, file permits, uploads and any
  credential read. The refusal is `tool_error` with "This tool is turned off for
  Pandeck on the gateway page." or the `/mcp` text above, logged with the
  outcome `off`; a refused apply says `effects: "none"`. Missing file: empty. An
  unreadable file, or one of another version, logs
  `toolExposure.json unreadable; using the defaults` once and applies the
  defaults, which can turn a switched-off tool back on. The file stays as it is
  until the next successful set replaces it. Unreadable records are skipped with
  one line, and names the catalog no longer has are kept and inert. This is
  configuration, not a security boundary: every process on an enrolled machine
  runs as the user and can reach both the client link and `/mcp`. A Pandeck
  before 1.13 sends no `tool` on `github.api`, so its Pandeck-hosted calls are
  not refused there, and it ignores `localToolsOff`. A pi session's tool
  universe is fixed at open ("Hidden gateway tools" under Client mode).
- **MCP tokens.** `gateway:admin clients mcp-token <clientId>` mints one
  (`pgmcp_…`), prints it once and keeps only its SHA-256 on the client record,
  replacing an earlier one; `clients mcp-token-revoke <clientId>` removes it;
  `clients list` shows `mcp=yes|no`. Revoking the token or the client takes
  effect on the next request. The token identifies the client and so its user.
  The gateway's page mints, replaces and revokes a user's own clients' tokens
  over the same registry (Task-1405, below). A relay enrolled by either path
  brings its own token from enrollment (Client mode, MCP token at enrollment).
- **Integration credentials.** The user's Atlassian site, email and API token
  are entered in Pandeck's Settings → Jira or on the gateway's page (Task-1405,
  below; any `<name>.atlassian.net`), both through the edge's user-scoped seam
  (`gateway/userOperations.ts`), pass the edge once and are kept by the vault
  (`VaultPort.integrationPut/Get/Clear`, `gateway/vaultIntegrations.ts`), sealed
  when it has recipients. The site is Pandeck's deployment-configured
  `JIRA_HOST`, checked on the edge as a bare `<name>.atlassian.net` host at set
  and again at every decode. For each tool call the edge reads the calling
  client's user's credential from the vault and keeps nothing: no cache, no
  disk. The gateway hands tools typed outcomes (`ok`, `absent`, `rejected`,
  `locked`, `unavailable`), and `gatewayTools/toolCredential.ts` turns them into
  fixed tool errors (`rejected`: "Atlassian rejected the refresh; use Sign in
  with Atlassian on the gateway's page."). If the tool stops waiting, it drops a
  late access token without calling the Jira or Confluence API.
- **Atlassian OAuth records** (Task-1411, ADR-0005). The vault can also hold a
  user's Atlassian OAuth 2.0 (3LO) credential. It holds the confidential client
  (below), exchanges an authorization code itself (`integrations.connect`),
  picks the site from `accessible-resources` (the deployment's site, else the
  only one; entries are grouped by site host, and a site naming two ids is
  refused as ambiguous), and writes the record
  `{kind: "atlassian-oauth", v: 1, site, cloudId, refreshToken, scope}`, sealed
  like any record (`gateway/vaultIntegrations.ts`, `gateway/vaultAtlassian.ts`).
  A get answers the access view `{kind, site, cloudId, accessToken, expiresAt}`,
  refreshing first when no access token is cached or it expires within 5
  minutes. The refresh token and the client secret never leave the vault; access
  tokens live only in the vault's memory, so the first get after a restart and
  unlock refreshes. Atlassian rotates the refresh token on every use, so a
  refresh is single-flight per record, re-reads the record in its lane, and
  writes and seals the rotated record before it caches or answers anything;
  neither a refresh nor a connect follows a caller's signal. Later gets join the
  running refresh even if its first caller is gone.

  A token grant gets 30 s from connect to last byte, enough for the observed
  15–25 s answers (Task-1476). The site list keeps the default 8 s. Only a
  refresh whose vault HTTPS timer expires retries immediately once with the same
  token, inside the single flight.
  [Atlassian's 3LO refresh docs](https://developer.atlassian.com/cloud/jira/platform/oauth-2-3lo-apps/#faq1)
  describe a 10-minute default reuse interval;
  [Atlassian's retry guidance](https://community.developer.atlassian.com/t/the-old-access-token-will-be-revoked-during-the-refresh-token-exchange/83103)
  says this is for a client that missed the new pair. Both attempts fit the
  interval (up to 60 s combined), but reuse is not a guarantee of success. The
  retry must return a replacement refresh token. Caller timeout or abort does
  not trigger a retry, and neither does a rejected grant. Code exchange is not
  retried. A 400, 401 or 403 from the refresh endpoint, including
  `invalid_grant`, answers `rejected` and asks the user to sign in again. A
  timeout without recovery stays transient (`unavailable`), not `rejected`. On
  failure the stored record stays unchanged; a later get may try it again.

  Vault requests go to fixed `auth.atlassian.com` or `api.atlassian.com` (TLS
  name and `Host` fixed), follow no redirect, and read at most 64 KiB. No log or
  refusal holds provider text, a token, a code or the secret. API-token records
  stay opaque and are answered verbatim; only connect creates an OAuth record,
  so an edge cannot plant a refresh token through a put (a put claiming either
  provider's record kind is refused). "Sign in with Atlassian" on the gateway's
  page starts every connect (Task-1411, "The gateway's sign-in and UI"); the
  edge hands the callback's code and redirect URI to the vault, which exchanges,
  picks the site and stores the record.

- **Slack OAuth records** (Task-1452, Task-1420 PR1). The vault holds a user's
  Slack user token with token rotation the same way, beside an Atlassian record
  of the same user (records are per user and integration). "Sign in with Slack"
  on the gateway's page starts every connect (Task-1453, "The gateway's sign-in
  and UI"). Connect (`gateway/vaultSlack.ts`):
  `POST https://slack.com/api/oauth.v2.access` with the client, code and
  redirect URI as form fields; only the answer's `authed_user` counts
  (`token_type: "user"`, header-safe access and refresh tokens of at most 8 192
  characters, `expires_in` a positive integer of at most a year, a `U…`/`W…`
  user id) with the top-level `team` id (`T…`); a top-level (bot) token is never
  read. No refresh token means rotation is off on the app: `rejected`, with the
  fixed log line "Slack granted no refresh token". With the deployment's `team`
  preset another workspace answers `team: "mismatch"`. Then
  `POST https://slack.com/api/auth.test` with the new token as Bearer must name
  the same team and user and an `https://<workspace>.slack.com/` (or
  `.enterprise.slack.com`) URL, whose host is kept. The record is
  `{kind: "slack-oauth", v: 1, teamId, teamName?, workspaceHost, userId, refreshToken, scope}`;
  a get answers the access view
  `{kind, teamId, teamName?, workspaceHost, userId, scope, accessToken, expiresAt}`
  and refreshes by the Atlassian rule (5-minute margin, single-flight, written
  and sealed before cached or answered). A refresh succeeds only with a
  top-level `token_type: "user"` answer carrying a new refresh token unlike the
  stored one: Slack has already consumed the stored token, so an `ok: true`
  answer without a usable replacement (missing, empty or unchanged refresh
  token, another `token_type`, tokens nested under `authed_user`) writes and
  caches nothing, answers `unavailable` and logs "Slack refresh answer
  unusable". Slack's protocol is documented but not yet observed against the app
  (owner decision, 2026-11-19), so every shape outside it fails closed; the
  first live sign-in is its first observation. Both calls classify alike: HTTP
  200 `{ok: false}` with `ratelimited`, `internal_error`, `fatal_error`,
  `service_unavailable` or `request_timeout`, HTTP 3xx, 429, 5xx, a network
  error, the deadline or an unreadable body are `unreachable` at connect and
  `unavailable` at refresh (the record kept, the next get retrying the same
  token); any other `ok: false` or 4xx is `rejected`. Only connect writes a
  Slack record: a put for Slack is refused, and a Slack record of another kind
  is malformed (`unavailable`).
- **Pasted Slack user tokens** (Task-1620). With `slack.userTokens` a user
  pastes their own non-rotating Slack user token (`xoxp-`) on the page instead
  of signing in. The edge (`gateway/slackToken.ts`) checks the shape (`xoxp-`
  and 10-250 of `[0-9A-Za-z-]`; a rotating `xoxe.`, bot, client or cookie token
  is refused before any request), then sends one
  `POST https://slack.com/api/auth.test` with the token as Bearer (TLS name and
  `Host` `slack.com`, no redirect, 10 s, 64 KiB), classified as the OAuth
  connect is: transient `ok: false`, 3xx, 429, 5xx, the network, the deadline or
  no Slack answer are `unreachable`; any other `ok: false` or 4xx is `rejected`;
  an `ok: true` without a valid team id, user id and `https:` workspace URL is
  `invalid`. With `slack.teamId` a token of another workspace is refused
  (`integration_team_mismatch`). Only then does the edge put the `slack-token`
  record
  `{kind: "slack-user-token", v: 1, teamId, teamName?, workspaceHost, userId, scope, accessToken, addedAt}`
  (`scope` from Slack's `x-oauth-scopes` header, empty without one). The vault
  keeps it opaque and token-only, as `github-pat` and `forgejo`: put only by the
  edge, sealed (a vault that does not seal answers `vault_unsealed`), answered
  verbatim, never refreshed or rotated, and a text claiming an OAuth kind is
  refused at put and malformed at get. A connect for `slack-token` is refused.
  The pasted token stays valid at Slack until the user revokes it there; Remove
  deletes only the gateway's copy.
- **GitHub OAuth records and read tokens** (Task-1444, Task-1440 PR1). The vault
  holds a GitHub App (`gateway/vaultGithub.ts`): its user OAuth client and its
  private key. Connect posts the code to
  `https://github.com/login/oauth/access_token` (form body,
  `Accept: application/json`). The status is classified first (Task-1446 P-9):
  400, 401 and 403 are `rejected`; any other non-2xx, 429 and 5xx included, is
  `unavailable` whatever its body holds. An `error` member counts only on a 2xx,
  where it is `rejected`: that is how GitHub refuses a code or refresh token
  (HTTP 200 `{error: "bad_refresh_token"}`). The same rule classifies connect's
  exchange and every refresh. A 2xx answer needs both tokens and both lifetimes
  (S1a: 8 hours and 181 days). Then `GET https://api.github.com/user` with the
  new token names the user. The record is
  `{kind: "github-oauth", v: 1, login, githubUserId, refreshToken, refreshExpiresAt}`;
  a get answers `{kind, login, githubUserId, accessToken, expiresAt}` by the
  Atlassian rule (`githubUserId` from 1.4, Task-1566: the identity evidence for
  a personal access token; a 1.3 vault's view lacks it). A refresh must hand
  back a new refresh token, as for Slack; GitHub refuses a spent one at once.
  Only connect writes a GitHub record; a put is refused.
  `github.token {userId, owner, repo}` (`gateway/vaultGithubTokens.ts`) answers
  a READ installation token for one repository, and nothing else may be asked
  (an `access` or any other member is `invalid` before any call). Every call
  first checks with the user's own token that `GET /repos/{owner}/{repo}` names
  exactly that repository with `pull` (a redirect, 403 or 404 is `denied`); a
  cached token for that installation and repository id with over 10 minutes left
  may then be answered. A 401 on that check (Task-1508 O1) means GitHub refused
  the user's token, a revoked grant say: the vault refreshes the access view
  once, keyed to the refused token (callers that saw the same token refused
  share one refresh; a view someone already refreshed is taken without one),
  drops the cached view first, and repeats the check once with the new token.
  GitHub refusing that refresh (400, 401, 403, or a 2xx with an `error` member)
  answers `rejected` at once, not `unavailable` until the access token's 8 hours
  run out; a 5xx or any other status, a transport failure or a timeout answers
  `unavailable`, as does a second 401 after a good refresh (no second refresh).
  The refresh runs in the record's lane like any other and caches its result
  even when the call's budget ran out. The page's repository check shares this
  path, so a revoked grant shows `integration_rejected` there too. The
  installation-token cache (O4) is memory only and keyed by installation and
  repository id, not by record: it outlives a clear and a reconnect, and a
  cached token is answered only after that call's own user check passes.
  Otherwise the App's JWT (RS256, `iss` the client id, 9 minutes, reused until a
  minute before expiry) finds the installation (cached an hour per repository)
  and mints with exactly
  `{repository_ids: [id], permissions: {contents: "read", metadata: "read"}}`.
  The answer must prove itself: a token the vault may hand on, `permissions`
  exactly those two reads, `expires_at` a future UTC time, and exactly that
  repository id, from `repositories` or else the token's own
  `GET /installation/repositories`. Anything else revokes the token
  (`DELETE /installation/token`, only for a token that passed the first check)
  and answers `unavailable`. A connect, clear or refused refresh bumps the
  record's in-memory generation; a call whose generation moved, whose 25 s
  budget ran out, whose vault is closing or whose proven token expired meanwhile
  drops the token uncached and unrevoked and answers `unavailable`. GitHub
  writes never use an installation token (R-ME, ADR-0005).
- **GitHub personal access token** (`github-pat`, 1.4, Task-1566). The edge puts
  `{kind: "github-pat", v: 1, login, githubUserId, tokenKind, token, addedAt}`
  (`gateway/githubPat.ts`); the vault keeps it opaque like an Atlassian API
  token: answered verbatim, never refreshed or connected (a connect is
  `invalid`), a text claiming an OAuth kind refused on put and malformed on get.
  Only a sealing vault takes one (PD10): a put on a vault without recipients, or
  on the in-process vault (no `written` hook), answers `unsealed` (wire code
  `vault_unsealed`) and writes nothing, so the token is never on disk unsealed.
  Its directory is its own `integrationDirId(user, "github-pat")`: clearing the
  GitHub connection leaves it, and the reverse. The edge never sends a
  `github-pat` request to a vault older than 1.4 (it reads the peer's version
  from the link's handshake): a get answers `absent`, a put or clear
  `unavailable`.
- **Google OAuth records** (Task-1573, Task-1458 plan v02 PR1). The vault holds
  a user's offline Google grant (`gateway/vaultGoogle.ts`), started only by
  "Connect Google" on the gateway's page ("Google connection" under "The
  gateway's sign-in and UI"). Connect posts the code, the redirect URI and the
  client (in the form body) to `https://oauth2.googleapis.com/token`, then calls
  `GET https://openidconnect.googleapis.com/v1/userinfo` with the new access
  token as Bearer; both through `vaultHttps.ts` (fixed host, no redirect
  followed, 8 s each). The token endpoint classifies: a 2xx JSON object is ok;
  HTTP 400 with `error: "invalid_grant"` is `rejected` (the code or refresh
  token is dead); any other 4xx is the OAuth client refused (`rejected` at
  connect, `unavailable` at refresh, logged "Google refused the OAuth client":
  the operator's problem); 3xx, 429, 5xx, a network error, the deadline or an
  unreadable body are `unreachable` at connect and `unavailable` at refresh.
  Userinfo: a 2xx JSON object is ok, any 4xx `rejected`, the rest `unreachable`.
  An ok exchange needs header-safe access and refresh tokens, `expires_in` a
  positive integer of at most a day, `token_type` Bearer (any case) and a
  bounded `scope`; no refresh token is `rejected` ("Google granted no refresh
  token"). Userinfo must answer a `sub`, an `email` and `email_verified: true`.
  When the connect names a `subject` (the edge's registry user's Google `sub`,
  only for a user signed in with `https://accounts.google.com`), another `sub`
  is `account: "mismatch"` ("Google granted another account") and nothing is
  written. The record is
  `{kind: "google-oauth", v: 1, subject, email, refreshToken, scope}`, `scope`
  the space-separated scopes Google GRANTED (the consent screen lets a user
  leave some out); a get answers the access view
  `{kind, subject, email, scope, accessToken, expiresAt}` and refreshes by the
  Atlassian rule (5-minute margin, single-flight, written and sealed before
  cached or answered). Google does not rotate refresh tokens: a refresh answer
  without one keeps the stored token, one with a new one stores it, and a
  `scope` it names replaces the stored one. `invalid_grant` on refresh answers
  `rejected` and keeps the record ("Google rejected the refresh"); an answer
  outside the documented shape writes and caches nothing, answers `unavailable`
  ("Google refresh answer unusable"). The protocol is documented but first
  observed by the live smoke, so every shape outside it fails closed. Only
  connect writes a Google record; a put is refused. Nothing revokes the grant at
  Google: a clear deletes the record only. The edge's Google reads ("Google
  reads" under "Tools on the edge") read this view per call; a Google 401 there
  answers the reconnect text but does not invalidate the vault's cached view,
  which the vault refreshes by its own rule.
- **Rotation recovery.** Sealing is best-effort, as for every vault writer: the
  rename can succeed while the seal fails (logged, the sweep retries), or the
  vault can die between the two. The rotated record then exists only in the
  tmpfs `accounts/` and is gone at restart; the sealed record holds the previous
  refresh token. It may still work within Atlassian's documented reuse interval
  (above) or Slack's "short grace period" (length undocumented). If the provider
  refuses it, the user connects again. A Slack refresh whose answer is unusable
  has the same outcome: within the grace period the next get's refresh may still
  succeed with the stored token, after it Slack refuses it and the user
  reconnects; it never counts as a success. GitHub refuses a spent refresh token
  at once (S1a), so a lost GitHub seal means a reconnect. Google does not
  rotate: a lost seal loses only a fresher access token.
- **OAuth client config.** A remote vault reads its OAuth clients from
  `--integrations-config <file>` (`gateway/integrationClients.ts`), a regular
  0600 JSON file keyed by provider, `atlassian`, `slack` and `google`, each
  `{"clientId": "…", "clientSecret": "…"}`: both printable non-empty strings,
  other provider keys ignored, refusals fixed (naming the provider) and holding
  no value from the file. `github` is the GitHub App:
  `{"appId": <positive integer>, "clientId", "clientSecret", "privateKeyFile"}`,
  the key file (relative to the config file's directory) a regular 0600 file of
  at most 16 KiB holding an RSA private key. Without a provider's client its
  connect answers `notConfigured`. The edge's UI config may carry
  `atlassian.clientId` and `atlassian.clientSecret`, `slack.clientId` and
  `slack.clientSecret`, and `google.clientId` and `google.clientSecret`, each
  checked alone; what they do depends on where the vault runs, per provider
  (`gatewayEdge.ts` `integrationClientFor`): with the vault in the edge's
  process both or neither (half a client refuses the start with a fixed text
  before anything listens) and the pair goes to that vault; with a remote vault
  the edge keeps only the id, for the page's sign-in link, never passes or uses
  a secret, and logs one fixed line per provider at start while the file still
  holds one. For GitHub the edge's UI config carries only `github.clientId` (any
  other key refuses it), for the page's connect link; the App's secret and key
  live only in the vault's `--integrations-config`, so an in-process dev vault
  has no GitHub App and its connect is `not_configured`.
- **Bearer destinations.** On an OAuth view the tools call Jira with
  `Authorization: Bearer` at `https://api.atlassian.com/ex/jira/<cloudId>`
  (`atlassian/atlassianFetch.ts`), and Confluence at
  `https://api.atlassian.com/ex/confluence/<cloudId>`; the site makes only the
  browse URLs. The path must be site-relative (`/…`, not `//…`, no scheme, no
  backslash), the cloud id a lowercase UUID, and the final URL's origin and
  product and cloud-id prefix are checked after normalization, before any
  request; the site never chooses the destination. `atlassianDownload` follows
  the same rule and relies on fetch dropping `Authorization` on the cross-origin
  redirect to Atlassian's media host. An API token keeps its Basic calls to the
  site, absolute URLs included. The access token is decoded per call (site,
  cloud id, at most 8 KiB of printable token; any other `kind` is invalid) and
  never cached or written on the edge.
- **Client methods** (`gateway-client/1.0`, additive), always for the client's
  registry user: `integrations.set {integration, site, email, token}` checks the
  credential with Atlassian (`/rest/api/3/myself`, 15 s from the check's start)
  and stores it; `integrations.clear {integration}`;
  `integrations.status {integration, check?}` answers
  `{connected, kind?, connectWith, site?, email?, displayName?, accountId?, problem?}`,
  never a token: `kind` (`token` or `oauth`) whenever a record is stored, and
  `connectWith` how the gateway makes a new connection (`oauth` where the edge's
  UI config names `atlassian.clientId`, else `token`). An OAuth record has a
  site and no email, and a refused refresh is
  `{connected: false, kind: "oauth", problem: "rejected"}`; with `check` an
  OAuth record is checked with Bearer at `/rest/api/3/myself` on the fixed Jira
  base. Where `connectWith` is `oauth`, `integrations.set` is refused
  `integration_sign_in_required` ("This gateway connects Jira only with Sign in
  with Atlassian on its page.") before anything else, and an existing API-token
  record keeps working until it is replaced or cleared. Failures carry fixed
  codes and texts: `integration_invalid`, `integration_rejected`,
  `integration_unreachable`, `vault_locked`, `vault_unavailable`,
  `tools_unavailable`, `integration_busy`, `integration_sign_in_required`. One
  set, clear or connect runs per user and integration at a time, from any client
  or the gateway page (`userOperations.ts`); another of that integration
  meanwhile is refused `integration_busy` ("Another change to this credential is
  still running. Try again.") at once and changes nothing, so an earlier set can
  never land after a later clear. A status is never refused. Pandeck's Settings
  shows its own text for each code (`remoteIntegrations.ts`), `integration_busy`
  included.
- **Gateway status for Settings** (`gateway-client/1.14`, Task-1631 and
  Task-1464): `integrations.status` also takes `github`, `slack` and `google`;
  `integrations.set` and `integrations.clear` stay Atlassian-only (any other
  integration is `invalid_params`). `github` answers the user's personal access
  token as `{pat: {configured: true, login, problem?}}` (`problem` one of
  `rejected`, `other_user`, `identity_unproven`), `{pat: {configured: false}}`,
  or `{pat: null}` where the gateway takes no personal access tokens; with
  `check` the token is checked with GitHub. `slack` answers
  `{connected: true, teamName?}` or `{connected: false, problem?}`, `google`
  `{connected: true, email}` or `{connected: false, problem?}`. No answer
  carries a token, its kind, when it was added or a scope. Pandeck's link asks
  only a peer of 1.14 or later, decodes each answer strictly (a GitHub login, a
  workspace name of at most 200 characters, an email of at most 254) and maps
  any failure to a closed reason (`remoteIntegrations.ts` `gatewayCheckReason`),
  never the gateway's text; an older edge answers Settings `outdated` without a
  request.
- **Forgejo, Context7 and Brave status** (`gateway-client/1.15`, Task-1632):
  `integrations.status {integration, check?}` for `forgejo` answers
  `{token: {configured: true, login?, problem?}}`,
  `{token: {configured: false}}` or `{token: null}` when the edge has no
  instance. For `context7` and `brave` it answers
  `{key: {configured: true, problem?}}`, `{key: {configured: false}}` or
  `{key: null}` when that service's switch is off. Both problem sets are
  `rejected` and `reconnect`. `check: true` probes the caller's stored
  credential once when usable. The status contains no credential, `addedAt` or
  instance URL. The client asks only a peer of 1.15 or later and maps refusals
  and malformed answers to closed reasons. An older edge answers `outdated`
  locally without a status request. The 1.14 gate on GitHub, Slack and Google
  stays the same.
- **Tool calls** (`gateway-client/1.0`, additive, Task-1398), the client's
  second adapter over the same host: `tools.list {}` answers `{tools}`, each
  `{name, description, inputSchema, effect, actionKey}`;
  `tools.call {name, args}` runs the host with the client's registry user's
  credential, read from the vault per call as `/mcp` does (a payload's `userId`
  is ignored), and answers `{ok: true, text}` or `{ok: false, code, message}` as
  a successful reply. A malformed name or non-object `args` fail the call with
  `invalid_params`; without tools both methods fail with `tools_unavailable`.
  The client's `cancel` frame and the connection's end abort the call. No
  argument or result is logged. A write tool is refused here for every client,
  1.0 included, with `invalid_params` and "This tool runs in two phases on a
  client connection: tools.prepare, then tools.apply after approval.", before
  any vault read or request; a hand-built 1.0 client that called
  `jira_mutate_issue` or `confluence_mutate_page` through `tools.call` must move
  to the two phases. `/mcp` keeps its one-call writes. `tools.list` lists only
  the tools the client's user exposes for Pandeck, and every `tools.*` call of
  another is refused as in "Tool exposure policy". For a 1.13 client the answer
  adds `localToolsOff`, the Pandeck-hosted tools that user turned off for
  Pandeck, sorted (Task-1551). After the user changes a switch on the page, the
  edge sends `tools.changed {}` to that user's 1.13 connections only, answered
  `{}`; a failed push logs `client <id> tools.changed: failed`.
- **Two-phase writes** (`gateway-client/1.1`, Task-1463 P6a). `tools.list` marks
  `jira_mutate_issue`, `confluence_mutate_page`, `google_gmail_archive` and
  `google_drive_upload` (their own order under "Gmail archive" and "Drive
  upload" above) `twoPhase: true`. `tools.prepare {name, args}` checks `args`
  against the tool's schema, runs the Confluence gates, reads the credential and
  runs the shared prepare under 30 s, writing nothing. It answers
  `{ok: true, site, items, warnings}`: `site` the credential's, `items` exactly
  what the shared prepare built (the card data, at most 1,048,576 bytes of JSON,
  passing the closed proposal check in `jiraMutationCheck.ts` /
  `confluenceMutationCheck.ts`), and up to 10 vetted warnings of 300 characters,
  the tenth counting the rest. A refusal is the one-call prepare's D-W2 text,
  ending "Nothing was written to Jira." (or Confluence); an answer any string or
  key of which, or whose JSON, would carry any secret form or 16-character piece
  of one is refused whole. The answer stays within 1,081,344 bytes.
  `tools.apply {name, site, items}` takes the items the user approved and,
  before any request, refuses with `effects: "none"`: a Confluence gate, a
  `site` other than the credential's ("The gateway's Atlassian site changed
  since this proposal was prepared; nothing was written. Ask for a new
  proposal.") and items failing the closed check or its size (`invalid_params`,
  "The approved items are not a valid proposal for this tool; nothing was
  written."). It then runs the shared apply on a copy under the 45 s deadline.
  The client's `cancel` aborts no running request; no further item starts, each
  answering "Not applied: the request ended before this change started." Items
  past the 7 s stop answer the one-call runner's out-of-time text. The answer is
  `{ok: true, results, effects, trimmed?}`, one result record per item (the
  result contract in `jiraMutationResult.ts` / `confluenceMutationResult.ts`:
  vetted identifiers, links and texts, no input field), or
  `{ok: false, code, message, effects, itemEffects?, results?, trimmed?}`. A
  failure after the apply started (the deadline, an unexpected exception)
  carries the records its working copy shows: items before the running one as
  they ended, the running one "The request ended while this change was running;
  check the site before asking again." unless it has its own error, the rest
  "Not applied: the request ended before this change started." `effects` is
  `possible` once any write request was handed to `fetch`, whatever Atlassian
  answered, and `none` otherwise; each record, and `itemEffects` once the items
  passed their check, give it per item. Neither is ever `none` after a write
  left, and the root is `possible` whenever a record or item is. While the
  answer is over 524,288 bytes the result contract's shrink stages run
  (`trimmed: true`). As sent it is checked for the secret as D-W2 does, each
  string and key also on its own: failing that, records keep only their
  outcomes, and failing again the answer is "The changes ran, but their result
  cannot be shown without revealing the credential; check the site before asking
  again." (a failure keeps its own text and drops its records). Each form keeps
  every effects entry. An answer still over the cap is never sent: the edge
  answers "The gateway's result was too large to return; check the site before
  asking again." with its effects. The client's decoders (`decodePrepareAnswer`,
  `decodeApplyAnswer`) refuse an answer over either cap, and an apply answer
  whose root says `none` beside a `possible` record or item; they read a
  failure's effects as `possible` unless it says `none`.
- **File answers** (`gateway-client/1.2`, Task-1441 P7a). A file tool's
  descriptor declares `file: {limitParam, defaultBytes, maxBytes}`, which
  `tools.list` carries: `jira_download_attachment` (`maxBytes`, 50 MiB default,
  100 MiB cap, a 150 s deadline), `confluence_download_attachment` (`maxBytes`,
  50 MiB default, 100 MiB cap, a 150 s deadline), `github_download_file`
  (`maxBytes`, 25 MiB default, 100 MiB cap, a 150 s deadline),
  `google_drive_download` (`maxDownloadBytes`, 50 MiB default, 100 MiB cap, a
  150 s deadline) and `slack_file_read` (`maxDownloadBytes`, 10 MiB default, 20
  MiB cap, a 150 s deadline, client link only). Its `tools.call` answers one of
  three shapes: a file, `{ok: true, text, file: {name, mimeType, size, sha256}}`
  with exactly one byte stream `file` (`size` its length, `sha256` its lowercase
  hex digest); a plain success, `{ok: true, text}` with no stream; or a failure.
  A client reads a file only with `decodeFileAnswer`, chosen by the tool it
  called and never by the reply, and refuses any stream on another call's
  answer. A file tool runs on `/mcp` only with `file.mcp` ("`/mcp` file results"
  below), under its `/mcp` limits; one without it is left out of the `/mcp`
  listing and a call answers "No such tool." before any vault read. The host's
  file path, in order:
  - a caller that cannot report when its answer has left (no `onSettled`) is
    answered `failed` before anything else;
  - the call's E comes from the spec in effect, `file` in client mode and
    `file.mcp` on `/mcp`: the limit argument, truncated and clamped to the
    spec's `maxBytes`, or its `defaultBytes` without one. The tool sees E as
    `ctx.maxFileBytes` and the spec's `maxBytes` as `ctx.maxFileCap`, which its
    over-limit text names;
  - one permit of `2E + 2 MiB` within a 210 MiB budget, one file transfer at a
    time per edge process. The one budget has three holders: client downloads,
    `/mcp` downloads and client uploads (below). A download while it is held
    answers `tool_error` "The gateway is already transferring a file; try again
    when it finishes. Nothing was downloaded." before any vault read or request;
  - then the credential read and the tool.

  The permit is released exactly once, after both holds have settled: the
  execution hold (the tool's own promise, not the raced answer) and the output
  hold (`onSettled`). A timeout or cancel answers at once and keeps the permit
  until the tool really stops; 30 s later the edge logs
  `file call not settled after abort: <tool> client <id>` (see "Operator actions
  for file calls"). `onSettled` is the connection's `MethodContext.onSettled`:
  it runs once every frame of the response has flushed, or the connection has
  ended. It rests on each byte endpoint's `write(bytes, onFlushed)`, whose
  `onFlushed` is called exactly once after delivery or on loss; a connection
  keeps a request in `serving` past its handler only when the handler registered
  `onSettled`, and every registration carries its drain bound. The listener
  gives every response to a file call 65 s to drain, whatever it says (a file, a
  failure, a cancel or timeout reply, plain text), and otherwise ends that
  client's connection, so a client that stops reading cannot hold the permit. A
  client connection takes messages of at most 2 MiB (4 MiB buffered, 8 partial,
  256 served). Download failures are fixed texts chosen by error type, HTTP
  status or reason, never by a message (`gatewayTools/confluenceDownload.ts`,
  `gatewayTools/jiraDownload.ts`).

- **`/mcp` file results** (Task-1441 P7b; `gatewayTools/mcpFileResult.ts`,
  `gatewayTools/mcp.ts`). On `/mcp`, `jira_download_attachment`,
  `confluence_download_attachment`, `github_download_file` and
  `google_drive_download` are listed with their own description and limit text
  (`file.mcp`) and answer the file inside the `tools/call` result: no
  `gateway-client` wire changes, and the client listing never carries
  `file.mcp`.
  - **Limits.** Each tool's `/mcp` default and cap equal its client ones (Jira,
    Confluence and Drive 50 MiB and 100 MiB, GitHub 25 MiB and 100 MiB;
    Task-1714); P7a's metadata precheck and streamed check enforce them before
    any classification, and an over-limit call answers P7a's text with those
    numbers and sends no file byte. A file of at most 11,534,336 bytes
    (`MCP_FILE_MAX_BYTES`, the inline threshold) is answered in the result as
    below. A larger one gets a download address instead ("`/mcp` transfers",
    "Downloads"): one JSON text part, the projection plus
    `transport: {name, mimeType, size, sha256, deliveredAs: "address"}`,
    `download: {method: "GET", url, command, expiresInSeconds: 120}` and `next`,
    with no file part. The command is the upload's with `-o <output file>`; the
    descriptions and `next` ask the agent to run it on its own within 120 s,
    then check the SHA-256 against `transport.sha256`. Drive's projected `file`
    stays beside `transport`. A UTF-8 text file up to 32,768 bytes
    (`MCP_TEXT_INLINE_MAX`) and a PNG, JPEG, GIF or WebP image up to 8,389,778
    bytes (`MCP_IMAGE_INLINE_MAX`) and 7,900 pixels a side (`MCP_IMAGE_MAX_DIM`)
    go inline; every other file, larger images included, goes as a saved file.
  - **Result.** `content` is a JSON text part, the tool's closed projection
    (`status: "downloaded_attachment"`, `pageId` and the attachment's `id`,
    `title`, `mediaType`, `fileSize`, `version`; never a URL, path or session
    field) plus `file: {name, mimeType, size, sha256, deliveredAs}`, then one
    file part: a text resource, image content, or a resource whose `blob` is
    typed `application/octet-stream`. Its `uri` is
    `pandeck-gateway://confluence/attachment/<attachment id>`. The media type is
    the attachment's own (`mediaType`, else the download's `Content-Type`),
    never guessed from its name. `github_download_file`'s projection is
    `{status: "downloaded_file", repository, path, ref, sha, size, lfsPointer}`,
    its `uri` `pandeck-gateway://github/blob/<blob sha>`, and its media type the
    tool's own (by name, else `text/plain` for UTF-8 without a NUL).
    `google_drive_download`'s projection is
    `{status: "downloaded_file", file: {id, name, mimeType, size, modifiedTime}, exportMimeType, sourceBytes}`
    (never a link, owner or parent), its `uri`
    `pandeck-gateway://google/drive/<file id>`, and its media type the file's or
    the export's. `jira_download_attachment`'s projection is
    `{status: "downloaded_attachment", attachment: {id, filename, mimeType, size, created}}`
    (never the author, a URL, path or session field), its `uri`
    `pandeck-gateway://jira/attachment/<attachment id>`, and its media type the
    attachment's own, else the download's `Content-Type`.
  - **Streaming.** An image or blob part leaves the SDK holding a per-call
    64-character placeholder. The serialized body must hold it exactly once, or
    the answer is a fixed 500 "Internal error." with no file byte. Nothing, head
    included, is written until the response is attached to the request's socket
    (`res.socket === req.socket`); a pipelined response waits there, under the
    output bound, behind the one before it. It is woken by the response's
    `socket` event, which is in the runtimes' source, not their documented API:
    on Node 24.22.3 and Bun 1.4.2 `assignSocket` makes the response the socket's
    owner and sets `res.socket`, then emits `socket`, then flushes. A runtime
    upgrade revalidates this order (the event pins in `fileBodyWriter.test.ts`).
    The body is then written as its prefix, the file's base64 in pieces of at
    most 3 MiB of input, and its suffix, with an exact `content-length`. After
    each write the writer waits for `drain` if `write()` returned false, then
    for the request's socket to have an empty queue, so at most one piece is
    queued. The suffix is its own write: its callback, any owed `drain` and
    freshly empty response and socket queues must all be seen before the empty
    `end()`. The response's `finish` then hands the keep-alive connection on at
    once: nothing of this writer touches it again, whatever a later response
    queues. The exchange's bound ends when the SDK answers; writing the body has
    its own 120 s writer bound (`MCP_FILE_OUTPUT_MS`), which is an upper bound;
    when it expires, or when the reader goes away, the unfinished response is
    destroyed. Whether the socket is the writer's is decided at that stop: once
    attached, the socket is destroyed too and the writer waits for its `close`,
    the output bound still armed. Stopped before attachment, the writer has
    written nothing and owns no socket: it destroys only its response, never the
    preceding owner's socket, and exits at once; a module-level `once("socket")`
    hook that holds nothing of the file destroys the connection if that response
    is ever assigned. Every wait reads state without acting on it and is
    published before the writer's end is checked, so a stop never leaves it
    unwoken.
  - **Client inactivity** (Task-1714 F005). While the writer runs, the response
    it writes, attached to the live captured socket, may emit `timeout` on a
    listener with an idle bound (the page's, 10 s; `/mcp` there 170 s). The
    writer then stops at once, in that listener, and its usual teardown destroys
    the response, then the socket; the word is `interrupted`, not `timeout`. It
    relies on the runtimes' order, in their source, not their documented API: on
    Node 24.22.3 and Bun 1.4.2 the socket's `timeout` emits the current
    response's `timeout` before the server's, whose callback (the page's)
    destroys the socket after the writer has. On Bun 1.4.2 a page GET whose
    socket the page destroyed first emitted neither close, and its permit was
    still held 135 s later. The writer sets and resets no timer, does not react
    to another response's timeout or once it has finished, and changes neither
    completion rule: the exit still waits for the socket's real `close`, and the
    hold for the response's `finish` or `close`. A close lost or delayed by any
    other means still holds the permit. The model port turns idle off while a
    request is open, so only the output bound applies there. A runtime upgrade
    revalidates this order (the F005 pins in `fileBodyWriter.test.ts`,
    `transferTiming.test.ts` and `mcpTransferRoute.test.ts`).
  - **Permit.** The download's permit is released once its holds have settled:
    the execution, the response's `finish` or `close` with the writer stopped
    (so not before its last bytes have left the socket's queue, or a discarded
    socket it owned has closed; a response stopped before attachment holds no
    byte and releases at its own `close`), and, for an address answer, the
    address's end (expiry, burn, or its GET's writer exit together with that
    response's `finish` or `close`). A plain or failure answer, the exchange's
    504 and an early close settle the output hold the same way. A `/mcp`
    download shares the one budget, so it answers the busy text above while a
    client download or upload holds it, and holds it against them. An address
    answer keeps the permit (2E + 2 MiB, 102 MiB at the default E) and the
    file's bytes after the fetch for up to 120 s of start window plus the GET's
    120 s writer bound; meanwhile every other file call and upload is busy.
    Task-1705 lifts the single permit.

- **Client-mode uploads** (`gateway-client/1.3`, Task-1441 P8a;
  `gatewayTools/uploads.ts`, decoded in `gateway/clientMethods.ts`). Pandeck
  sends the approved bytes of upload items before the apply that writes them, on
  the same connection (Pandeck's side: "Gateway uploads" under Client mode).
  Which items upload is the tool's own predicate, its descriptor's `uploadItem`
  (Jira's and Confluence's `uploadAttachment`, every Drive upload item,
  Task-1713); the declared-source check and the store's `consume` use it, and a
  tool without one uploads nothing, so an upload named to it is refused.
  - **Methods.** `tools.prepare` may carry
    `uploads: [{stagedAttachmentId, name, mimeType, size, sha256, source}]` (at
    most ten, ids unique), the sources its upload items name by
    `sourceAttachmentId`.
    `uploads.open {streams: [{stagedAttachmentId, size, sha256}], work}` answers
    `{ok: true, uploadId}` (`upl-` and 32 hex digits): one to ten streams,
    `work` (W) the items' total bytes, at least the streams' and at most 100
    MiB. `uploads.put {uploadId, stagedAttachmentId, offset}` with exactly one
    bytes stream `chunk` (1 B to 1 MiB) at exactly the bytes received so far
    answers `{ok: true, received, streamComplete, sealed}`: `streamComplete` on
    the put that completes its stream with the declared digest, `sealed` once
    every stream is. `uploads.release {uploadId}` answers `{ok: true}`, discards
    an upload no apply took and is idempotent. `tools.apply` may carry
    `uploadId`. Each `uploads.*` request has exactly its JSON keys and no other
    stream; a failure answers `{ok: false, code: "tool_error", message}` with a
    fixed text (busy, invalid, expired, in use), and a bad put or request
    discards the upload. An id another connection opened reads as unknown and
    discards nothing.
  - **Gates.** `confluence_mutate_page`, `jira_mutate_issue` and
    `google_drive_upload` admit upload items only in a prepare that declared
    `uploads` or an apply that names `uploadId` (Drive's under "Drive upload"
    above). Prepare rejects undeclared or unused sources, upload items with
    `sourcePath`, and calls over 100 MiB of upload work before reading
    credentials. On `/mcp` upload items name `sourceUploadRef` ("`/mcp`
    transfers" below); a one-phase call that reaches either tool without the
    claimed transfer is refused "Uploading attachments isn't available on this
    connection; nothing was written to Jira." (or "… to Confluence.",
    `MCP_UPLOAD_UNAVAILABLE`). A two-phase Jira call lacking its upload context
    reads "Uploading attachments to Jira is not available through this gateway
    yet; nothing was written to Jira.", and Confluence through `tools.call`
    "Uploading attachments is not available through this gateway yet; nothing
    was written to Confluence." Every gate precedes credentials. The apply
    consumes the sealed upload synchronously, before its deadline starts: every
    upload item must name a sealed stream with its exact size and digest, the
    items' total must be the open's W, and every stream must be used; otherwise
    the upload is discarded and the apply refused (`invalid_params`) with
    nothing written. The shared apply reads its bytes from the upload
    (`stagedBytes`), and an item whose bytes are missing or differ fails "The
    gateway did not receive the file for this upload; nothing was written." or
    "The file received for this item does not match the approved one; nothing
    was written for it."
  - **Reservation and lifetime.** `uploads.open` reserves `2U + 2 MiB` (U the
    streams' bytes, so at most 202 MiB) from the process's one 210 MiB
    `FileBudget`, the one file downloads take, before any byte arrives; a held
    budget answers "The gateway is already transferring a file; try again when
    it finishes. Nothing was uploaded." and stores nothing. Each connection has
    its own scope, never named on the wire. A stream's buffer is allocated once,
    at its first put, and every chunk is copied into it synchronously and hashed
    (a `/mcp` transfer's scope is unconnected instead, "`/mcp` transfers"
    below). That is the put's only copy: the listener hands `uploads.put` its
    chunk as the received frame slices (`bytePartsMethods`,
    `Payload.byteParts`), never joined, and the store keeps no slice; every
    other message's streams are joined once into buffers of their own. An upload
    no apply took is discarded, and its reservation released, on `release`, on
    its connection's end, after 60 s without an open or put (`UPLOAD_IDLE_MS`),
    or 600 s after its open (`UPLOAD_MAX_UNATTACHED_MS`). An upload an apply
    took is immune to puts, releases, timers and the connection's end, and is
    released exactly once, when the apply's execution and its answer's output
    have both settled (the file permit's two holds). An apply without the
    `onSettled` seam is refused before consumption; its answer gets the file
    answers' 65 s to drain (`FILE_OUTPUT_MS`), or the edge ends that client's
    connection.
  - **Deadlines.** The upload apply's deadline is `uploadApplyDeadlineMs(W)`
    (the import-free leaf `uploadApplyDeadline.ts`, which the local Drive
    upload's apply also uses): the tool's 45 s write deadline plus 1 s per
    started MiB of W, at most 145 s. It starts when the edge admits
    `tools.apply`, with the bytes already here, so no transfer time falls inside
    it; uploads never queue. Pandeck bounds the call at that plus 10 s, at most
    155 s (`uploadApplyCallMs`), from a pinned copy of the formula checked by a
    shared table (1 B and 1 MiB: 46/56 s; 1 MiB + 1 B: 47/57 s; 100 MiB: 145/155
    s). `uploads.open` and each put are bounded at 30 s in Pandeck
    (`OPEN_CALL_MS`, `PUT_CALL_MS`). The 7 s stop and every other write rule are
    unchanged.
  - **Codec name rule.** A request or response frame that declares a text or
    bytes stream name twice is a protocol error, and a message's text and bytes
    records have no prototype, so a stream named `__proto__` is an own entry
    (`workerProtocol/codec.ts`).
  - **Why `2U + 2 MiB`.** One upload's live bytes are the store (U), about 1 MiB
    of put transients and at most about 8 MiB for the streamed POST
    (`docs/confluence.md` "Attachments"). The rest is room for garbage the
    runtime has not collected yet, the put payloads and socket reads that die
    after their copy. The budget is exclusive, so the reservation is an
    admission bound and a counter, never a memory claim.
  - **Measured (V3, 2026-11-25).** The edge and the Pandeck link in their own
    child processes over the real relay and client listener, a local fake
    Atlassian over HTTP that parses the body, and 100 MiB through
    `uploads.open`, 100 pipelined puts and `tools.apply`. Node 24, with a GC
    before every 10 ms sample: peak arrayBuffers + heapUsed 122.5-123.7 MB
    (trigger 132,120,576 B). Packaged Bun 1.4.2 (`bundle()` with the server's
    define and plugins), unforced: peak rss 239-262 MB (trigger 300 MiB). After
    release and two forced GCs the store's buffer was collected and arrayBuffers
    was within 54 KB of the baseline on both runtimes, also when the fake closed
    mid-body or answered before reading it; a retained 1-byte view kept the 100
    MiB visible to both oracles. Bun sent the stream with `Content-Length` and
    no chunked framing. Node's unforced peaks (up to 192 MB of arrayBuffers) are
    garbage a GC reclaims and are no trigger.
  - **Transfers and other calls.** An upload and a download never overlap on one
    edge: whichever starts second gets the busy answer. The budget is
    process-wide, so one client's upload (up to `UPLOAD_MAX_UNATTACHED_MS` per
    open) makes other users' downloads and uploads answer busy. Upload bytes
    travel in 1 MiB requests, so other calls on the same Pandeck wait behind at
    most one chunk. The download direction, where a file answer travels whole,
    is [Task-1515](pa://task/1515) ("Answers wait behind a file").

- **Git credentials** (`gateway-client/1.4`, Task-1446;
  `gateway/gitCredential.ts`, decoded in `gateway/clientMethods.ts`).
  `git.credential {host, path, access}` answers `{token, expiresAt}`: a read
  installation token for one GitHub repository, for git on the enrolled machine
  (the relay's `git-credential` helper above). The request has exactly those
  three string members and no stream. `host` is `github.com` (ASCII
  case-insensitive); `path` is `owner/repo` or `owner/repo.git` under the
  vault's name rules, with one trailing `.git` stripped only where something
  remains, so a repository named `.git` is refused; `access` is exactly `read`.
  Anything else, an extra member such as a `userId` included, answers
  `invalid_params` before any vault call (R-ME: no write ever reaches the
  vault). The edge calls `github.token` for the client's registry user, taken
  from its certificate and never from the request, and answers a freshly built
  `{token, expiresAt}` or one fixed failure:

  | Vault answer                               | Code                | Text                                                                                    |
  | ------------------------------------------ | ------------------- | --------------------------------------------------------------------------------------- |
  | `absent`                                   | `git_not_connected` | GitHub is not connected at the gateway; connect it on the gateway page.                 |
  | `rejected`                                 | `git_reconnect`     | The gateway's GitHub sign-in no longer works; connect GitHub again on the gateway page. |
  | `denied`                                   | `git_denied`        | No read access to this repository, or the gateway's GitHub App is not installed on it.  |
  | `invalid`                                  | `invalid_params`    | Invalid git credential request.                                                         |
  | `locked`                                   | `vault_locked`      | The vault is locked.                                                                    |
  | `unavailable`, an old vault, anything else | `vault_unavailable` | The gateway could not get a git credential; try again.                                  |

  At most 8 calls per client are in flight, counted together with the git
  route's credential work (Git route below); one more answers `git_busy` ("Too
  many git credential requests from this machine at once; try again.") before
  the vault is asked, and the helper retries it. A slot is held until the vault
  answers or the edge's vault timeout (30 s, `remoteVault.ts`) fires, also when
  the client's connection ended first: the edge passes the vault call no abort,
  since nothing would cancel it at the vault and an early release would let a
  client that keeps reconnecting run more than 8 vault calls at once. So the cap
  bounds each client's vault work; an ended connection's answer is dropped,
  logged like any other. Passing a cancel through to the vault is
  [Task-1528](pa://task/1528). Each call logs `client <id> git.credential: ok`
  or `: <code>`, never the host, path or token. The token is the only
  gateway-held credential a client receives; the user's token and personal
  access token never leave the gateway: the vault and, for the git route, the
  edge (Git route below). The route's credential work runs in this same gate.

- **Git push tickets** (`gateway-client/1.5`, Task-1447; `gateway/gitPush.ts`,
  decoded in `gateway/clientMethods.ts`). `git.pushTicket {host, path}` answers
  `{ticket, expiresAt}`: a ticket for the calling client and one repository, for
  the edge's git route, which adds the GitHub credential on the edge (R-ME). A
  ticket is bound to no operation: it serves fetches and pushes. The request has
  exactly those two string members and no stream, under `git.credential`'s
  `host` and `path` rules; anything else, an `access` or `userId` member
  included, answers `invalid_params`. There is no vault call, no gate and no
  GitHub credential in the answer. A ticket is `pdpt_` and 32 random bytes in
  base64url, valid for 10 minutes (`expiresAt` in epoch milliseconds) and
  reusable until then; owner and repository compare lower-cased. The edge keeps
  only its sha256, in memory, at most 32 per client (the oldest dropped first),
  so a restart forgets every ticket. Each call logs
  `client <id> git.pushTicket: ok` or `: <code>`, never the host, path or
  ticket.

- **Git route** (Task-1447 M2 for push, Task-1567 for fetch;
  `gateway/gitPushRoute.ts`, framing in the import-free
  `gateway/gitPushFraming.ts`, targets in `gateway/gitPush.ts`). It serves
  exactly four targets, `<o>/<r>` being a repository under `git.credential`'s
  name rules with an optional `.git`:
  `GET /github-git/<o>/<r>/info/refs?service=git-receive-pack` and
  `POST /github-git/<o>/<r>/git-receive-pack` (push), and
  `GET /github-git/<o>/<r>/info/refs?service=git-upload-pack` and
  `POST /github-git/<o>/<r>/git-upload-pack` (fetch and clone). The query is
  exactly that one parameter, and a POST's `Content-Type` exactly git's request
  type for its service. The model port alone offers ALPN `pandeck-push/1` next
  to `http/1.1`; a connection that negotiates it goes to the raw handler, every
  other one (no ALPN, `http/1.1`, or none agreed) to the model parser as before,
  where a `/github-git/` target answers the marked 403 `not-push`. One request
  per connection, every answer with `connection: close`; bytes after the message
  end are drained, never sent. The head needs exactly one well-formed relay id
  not seen before and above the dedup floor (D14; else the marked 400, logged
  with the existing `rid=` diagnostic), its admission is rechecked (a client
  revoked since the handshake gets the forbidden refusal), then shape, `Expect`
  (only `100-continue`, which the edge answers once GitHub is connected; else
  417), origin, target, content type, ticket, slots (4 per client, 16 per edge),
  declared length and credential (Git route: credential below). A missing or
  wrong ticket answers 401 with
  `www-authenticate: Basic realm="Pandeck gateway push"` and a marked text/plain
  body (D10), so git asks its credential helper again. GitHub gets a fresh TLS
  connection to `github.com` with the validated path, an allowlist of fields,
  the framing field as received and the one credential chosen for this request;
  its answer comes back byte for byte with an allowlisted head, except a 401,
  3xx other than 304, info/refs refusal or another mapped status (the refusal
  table below), which become marked local refusals (a 304 is forwarded bodiless,
  D13). An info/refs 200 must carry its service's advertisement type
  (`application/x-git-receive-pack-advertisement` or
  `application/x-git-upload-pack-advertisement`), else `upstream`. The request
  allowlist carries `git-protocol` (protocol v2), `content-encoding` and
  `accept-encoding`. Raw sockets pipe through bounded Transforms that only track
  framing, never read pack content; a request's chunk-size or trailer line goes
  on only once its unit is valid, the last-chunk only with the empty line that
  ends the message (at most two 4 KiB lines and an LF held, `MAX_PENDING`), so
  bad framing never reaches GitHub. It answers the marked 400 before any answer;
  after GitHub's answer started it is only discarded (GitHub's answer wins),
  after a local one git's socket is cut (D12). An answer is whole when its last
  byte's write completes (a close-delimited one at GitHub's EOF, by the edge's
  FIN); then git's upload drains until its message end, its FIN or 2 s, and the
  edge ends. At the 512 MiB cap nothing more goes to GitHub, client bytes
  already queued in the edge included, so GitHub holds a byte-exact prefix of
  git's request (Task-1563); GitHub's answer wins over the cap for 250 ms plus
  one I/O turn, else 413. Timers: head 60 s, body 300 s, no progress (a read, a
  completed write or a drain on either socket) 120 s, total 15 min; 504 before
  an answer, else both sockets go. A framed answer cut short destroys git's
  socket; once an answer's last bytes are written (a bodiless one at its head),
  GitHub's reset no longer cuts it, however late the write completes. The slot
  frees once both sockets closed. Each request is one request record under a
  fixed path (`/github-git/info-refs`, `/receive-pack`, `/upload-pack` or
  `/other`); its log line adds `upstreamConnectMs=<ms|-1> credential=<word>`,
  the word being `user`, `pat`, `installation` or `none` (no credential was
  chosen: a refusal before or during the credential step). The word is on the
  line only, never in the record, and names the kind, never a value. A refusal
  logs `refused git-push-<code> <status>` for every code below, fetches
  included; no line names the repository, owner, query or credential.

- **Git route: credential** (Tasks 1567 and 1612;
  `gateway/gitRouteCredential.ts`, rule C′ in `gateway/githubCoverage.ts`). The
  edge chooses one credential per request and decides again on every request,
  with no cache: info/refs and each POST are separate connections, so a change
  in between (a coverage change, a stored or removed token) can make one request
  differ, git fails and a retry works.

  _Without a GitHub App._ If the page config has `githubPersonalTokens: true`
  and no `github` preset, the edge selects the PAT-only rule at startup. For
  both services it reads P (`github-pat`) first: absent → `pat-missing`, locked
  → `vault-locked`, unavailable or undecodable → `vault-unavailable`. If P
  decodes, the edge reads U (the GitHub connection) and applies R0. Absent U or
  the same GitHub user id proves the PAT, another id gives `pat-other-user`,
  rejected or malformed U gives `identity-unproven`, and locked or unavailable U
  gives the corresponding vault refusal. It never uses an App token or runs C′.
  The absence of the preset controls this rule even if the vault has App
  credentials. The edge still checks any stale U under R0. Restart the edge
  after changing the page config.

  Otherwise the edge uses rule G, including on App edges.

  _When the personal access token is a candidate under rule G._ Only when all
  three hold: the edge's `githubPersonalTokens` switch is on, the user's
  `github-pat` record (P) decodes `ok`, and the user's GitHub connection (U)
  reads `ok`. Otherwise the edge makes no coverage read and takes the "no
  candidate" rows below. With the switch off it reads no `github-pat` record and
  makes no coverage read; a vault before 1.4 answers P absent.

  _U first, for both services under rule G._ U absent → `not-connected` (with a
  token stored too: absent U never falls to the token), rejected → `reconnect`,
  locked → `vault-locked`, unavailable or undecodable → `vault-unavailable`. U's
  token is decoded as before Task-1567, so a valid view from before vault 1.4,
  which carries no `githubUserId`, still pushes with the user token; its
  identity is decoded only when the identity rule must run.

  _Rule C′: is the repository covered?_ Only for a candidate token. The edge
  asks `api.github.com` itself with U's App user token, which sees a private
  repository only through an installation of the App and a public one
  regardless. Fixed host and TLS name, no redirect followed, 8 s per request, 20
  s and 40 requests per check; cancelled when git's connection closes.

  | Step                                                                                                 | Answer                                                                                                                                                                                                             | Coverage    |
  | ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------- |
  | 1. `GET /repos/{owner}/{repo}`                                                                       | 404                                                                                                                                                                                                                | `uncovered` |
  |                                                                                                      | 200 naming the same repository (any case), `private: true`, `permissions.pull: true`                                                                                                                               | `covered`   |
  |                                                                                                      | 200 naming the same repository, `private: false`                                                                                                                                                                   | step 2      |
  |                                                                                                      | anything else: 401, 403 (rate limit, SSO, policy), any 3xx (renamed or moved), 5xx, another status, timeout, connection error, a body over 1 MiB, unparsable or other-shaped, another name, private without `pull` | `unknown`   |
  | 2. `GET /user/installations` (≤ 5 pages), then each one's `/repositories` (≤ 30 pages), 100 per page | the repository's id listed                                                                                                                                                                                         | `covered`   |
  |                                                                                                      | every listing complete without it                                                                                                                                                                                  | `uncovered` |
  |                                                                                                      | a non-200 or malformed page, a missing, invalid or repeated id, a moving `total_count`, a bound reached (pages, 40 requests, 20 s, 2 MiB per page)                                                                 | `unknown`   |

  Exactly two answers mean `uncovered`: step 1's 404, and step 2's complete
  listing without the repository. A listing is complete only when its distinct
  ids reach `total_count` and no page names a `rel="next"`; a short page never
  overrides either. A 404 to the user token means the App is not installed on
  the repository or the user has no access (or it does not exist; the token then
  gets GitHub's own 404, `not-found`). Vault `github.token`'s `denied` is not
  used for this: it also answers a 403 repository check, a redirect and a name
  or id mismatch. Only `uncovered` may admit the token; `unknown` never does.

  _Rule G: one credential per request._ R0 is the identity rule of "Tools on the
  edge": the token only for the account U names (`githubUserId` equal to the
  record's); a U view without `githubUserId` is unproven. For a push
  (receive-pack):

  | Case                                                       | Credential                                                 |
  | ---------------------------------------------------------- | ---------------------------------------------------------- |
  | no candidate (switch off; P absent, locked or unavailable) | user token, no coverage read                               |
  | candidate, C′ `covered` or `unknown`                       | user token                                                 |
  | candidate, C′ `uncovered`, R0 proven                       | the personal access token                                  |
  | candidate, C′ `uncovered`, R0 another account / unproven   | `pat-other-user` / `identity-unproven` (no GitHub request) |

  For a fetch or clone (upload-pack), T is the vault's `github.token` for the
  one repository, a read installation token:

  | Case                      | Credential                                                                                                                                                     |
  | ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | no candidate              | T `ok` → installation token; `denied` → `uncovered`; `absent` → `not-connected`; `rejected` → `reconnect`; `locked` → `vault-locked`; else `vault-unavailable` |
  | candidate, C′ `covered`   | T as above, except `denied` → `no-read`                                                                                                                        |
  | candidate, C′ `unknown`   | `coverage-unknown` (no T, no token)                                                                                                                            |
  | candidate, C′ `uncovered` | as for a push: the token under R0, else its refusal                                                                                                            |

  So a covered repository's fetch uses a read installation token also with the
  switch off, a push never uses an installation token, and the token is sent
  only in a row that names it. The authorization is rebuilt per request and
  never logged: user `Basic base64(<login>:<token>)`, token
  `Basic base64(<record login>:<token>)`, installation
  `Basic base64(x-access-token:<token>)`.

  GitHub's answers per credential: under the token, 401 → `pat-rejected`, 403 →
  `no-push` (push) or `no-read` (fetch) and 404 → `not-found`, on any request, a
  POST included; under an installation token, 401 or 403 → `upstream` (a retry
  makes a fresh decision); under the user token, as before Task-1567: 401 →
  `github-refused`, and on info/refs 403 → `no-push`, 404 → `not-found`, while a
  POST's other statuses pass through.

  _Shared gate._ The whole credential step runs inside the client's
  `git.credential` gate (Git credentials above; 8 per client, counted with
  `git.credential` calls). Its vault calls carry no abort, so a slot is held
  until the vault answers or its 30 s timeout fires, also after git's connection
  closed (the edge then drops the result); only C′'s own sockets close with the
  connection. A request over the gate's limit gets `busy` 503 before any vault
  call. The gate also bounds the push path as before Task-1567, which adds no
  other change to it.

- **Git route: hops, refusals, limits and risks** (Task-1447, fetches and the
  personal access token Task-1567). Each hop has one owner: the relay's helper
  asks for tickets and its tunnel moves bytes; the edge checks tickets, chooses
  and adds the credential and talks to GitHub; the vault keeps the GitHub
  records and mints read installation tokens; GitHub decides what the credential
  may fetch or push.

  | Hop                                      | Carries                                                                                                                                                                                                                                                                                                                               | Never carries                                                                 |
  | ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
  | git → helper (stdin)                     | `protocol=http`, `host=127.0.0.1:<port>`, `path=github-git/<owner>/<repo>.git`                                                                                                                                                                                                                                                        | —                                                                             |
  | helper ↔ relay socket ↔ edge client port | `git.pushTicket {host, path}` → `{ticket, expiresAt}`                                                                                                                                                                                                                                                                                 | a user id, any GitHub token                                                   |
  | helper → git (stdout)                    | `username=pandeck-push`, `password=<ticket>`, `password_expiry_utc`                                                                                                                                                                                                                                                                   | a GitHub token                                                                |
  | git → relay loopback (plain HTTP)        | one request per connection: the `/github-git/…` target, `Basic` with the ticket after the 401, git's fields, the pack body                                                                                                                                                                                                            | a GitHub token                                                                |
  | relay → edge model port                  | a fresh mutual-TLS connection, ALPN `pandeck-push/1`, one request: git's head rebuilt with one `x-pandeck-relay-id`, body bytes unchanged                                                                                                                                                                                             | a GitHub token                                                                |
  | edge ↔ vault (unchanged protocol)        | PAT-only: `integration.get {userId, "github-pat"}` (1.4), then `integration.get {userId, "github"}` if the PAT decodes. Rule G: the `github` access view, `github-pat` with the switch on, and `github.token {userId, owner, repo}` (1.3) for a fetch that needs a read installation token. Each held in edge memory for one request. | the refresh token, the ticket, the body                                       |
  | edge → api.github.com                    | only for a candidate token under rule G: rule C′'s reads (`GET /repos/{owner}/{repo}`, for a public repository the installation listings) with `Authorization: Bearer <user token>`                                                                                                                                                   | the personal access token, the ticket, the body                               |
  | edge → github.com                        | a fresh TLS connection (ALPN `http/1.1`), one request: info/refs or the POST of the request's service, one `Basic` credential (user token, personal access token or read installation token), allowlisted fields, the framing field as received, `connection: close`, body bytes unchanged                                            | the ticket, `x-pandeck-*`, cookies, `Origin`, `Expect`, git's `Authorization` |
  | github.com → edge → relay → git          | status, allowlisted fields and body bytes unchanged, or a fixed refusal                                                                                                                                                                                                                                                               | GitHub's `www-authenticate`, `location`, `set-cookie`                         |

  Only tickets reach the enrolled machine, each worthless outside its edge,
  client and repository and for at most 10 minutes. The routed personal access
  token and the routed installation token exist only in edge memory for one
  request and in the upstream `authorization` to `github.com`; neither reaches a
  line, record, refusal, ticket, relay hop or file on the machine
  (`git.credential` still hands read installation tokens to the machine's direct
  reads). Authorization runs in this order: the client certificate (model-port
  admission, rechecked per request); a ticket for this client and repository;
  the credential rule for the registry user (see Git route: credential); then
  GitHub itself. The user token acts with the App's and the user's rights
  together, so only on repositories where the App is installed. The installation
  token only reads its one repository. The PAT acts with the account's own
  rights on a repository C′ found uncovered or for any repository on a PAT-only
  edge. GitHub decides repository permissions. The upstream path is built only
  from the validated owner and repository.

  Fixed refusals, each `text/plain` with `Pandeck gateway: <text>` (only the
  ticket 401 also carries a challenge):

  | Code                | Status    | When                                                                                                                                                                                          | Text                                                                                                                                                            |
  | ------------------- | --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | `bad-request`       | 400 / 417 | a head refusal (relay id, framing fields, obs-fold, a GET with a body), bad framing found before any answer; 417 for another `Expect`                                                         | This route serves git fetch and push for github.com only.                                                                                                       |
  | `origin`            | 403       | the request has an `Origin` field                                                                                                                                                             | Requests from a browser are refused.                                                                                                                            |
  | `not-push`          | 403 / 404 | none of the four targets: another method or query, an escaped, extra or invalid segment; 404 when no git operation is named                                                                   | This route serves git fetch and push for github.com only.                                                                                                       |
  | `content-type`      | 415       | a POST whose `Content-Type` is not exactly git's request type for its service                                                                                                                 | This route serves git fetch and push for github.com only.                                                                                                       |
  | `ticket`            | 401       | no ticket, or one not for this client and repository, or expired                                                                                                                              | This push needs a ticket from the relay's git credential helper.                                                                                                |
  | `busy`              | 503       | 4 route requests of this client or 16 of the edge already in flight, or the client's `git.credential` gate full                                                                               | Too many pushes from this machine at once; try again.                                                                                                           |
  | `too-large`         | 413       | a declared length over 512 MiB, or counted payload past it with no GitHub answer within the grace                                                                                             | The push is larger than the gateway's 512 MiB limit.                                                                                                            |
  | `not-connected`     | 403       | under rule G, the vault holds no GitHub record for the user even if a PAT is stored, or T answers `absent`                                                                                    | GitHub is not connected at the gateway; connect it on the gateway page.                                                                                         |
  | `pat-missing`       | 403       | the PAT-only edge finds no `github-pat` record                                                                                                                                                | No GitHub personal access token is stored on the gateway; add one on the gateway page.                                                                          |
  | `reconnect`         | 403       | the record's sign-in was refused                                                                                                                                                              | The gateway's GitHub sign-in no longer works; connect GitHub again on the gateway page.                                                                         |
  | `vault-locked`      | 503       | the vault is locked                                                                                                                                                                           | The vault is locked.                                                                                                                                            |
  | `vault-unavailable` | 503       | any other vault answer                                                                                                                                                                        | The gateway could not use your GitHub sign-in; try again.                                                                                                       |
  | `uncovered`         | 404       | a fetch with no candidate token whose T answers `denied`                                                                                                                                      | Repository not found through the gateway: the gateway's GitHub App does not cover it (or you have no access), and no personal access token is in use.           |
  | `coverage-unknown`  | 503       | a fetch with a candidate token whose C′ answer is `unknown`                                                                                                                                   | The gateway could not check whether its GitHub App covers this repository; try again.                                                                           |
  | `pat-other-user`    | 403       | the PAT-only rule or C′ `uncovered` selects the PAT, and the token belongs to another account than the connection                                                                             | The personal access token on the gateway belongs to another GitHub account than your GitHub connection; replace or remove it on the gateway page.               |
  | `identity-unproven` | 403       | the PAT-only rule or C′ `uncovered` selects the PAT, and an existing connection cannot prove its identity                                                                                     | Your GitHub connection on the gateway needs to be connected again before its personal access token can be used; reconnect or remove GitHub on the gateway page. |
  | `pat-rejected`      | 403       | GitHub answers 401 to the personal access token                                                                                                                                               | GitHub rejected the personal access token; replace it on the gateway page.                                                                                      |
  | `github-refused`    | 403       | GitHub answers 401 to the user token                                                                                                                                                          | GitHub did not accept this push with your gateway sign-in; if you have push access, connect GitHub again on the gateway page.                                   |
  | `no-push`           | 403       | a push: GitHub answers info/refs under the user token with 403, or any request under the personal access token with 403                                                                       | No push access to this repository with your GitHub account through the gateway, or the gateway's GitHub App is not installed on it.                             |
  | `no-read`           | 403       | a fetch: GitHub answers any request under the personal access token with 403, or C′ `covered` and T `denied`                                                                                  | No read access to this repository through the gateway.                                                                                                          |
  | `not-found`         | 404       | GitHub answers info/refs with 404 (user token or installation token), or any request under the personal access token with 404                                                                 | Repository not found through the gateway: no access, or the gateway's GitHub App is not installed on it.                                                        |
  | `moved`             | 403       | GitHub answers 3xx other than 304: the repository was renamed or moved                                                                                                                        | GitHub redirected this repository; update the remote URL to its new name.                                                                                       |
  | `upstream`          | 502       | no connection to GitHub, another info/refs status or content type, a 401 or 403 to an installation token, a response head over 64 KiB, a `101` or a fifth `1xx`, no head after a failed write | GitHub did not answer the push; try again.                                                                                                                      |
  | `timeout`           | 504       | the body (300 s), no-progress (120 s) or total (15 min) timer fires before any answer                                                                                                         | GitHub did not answer the push in time.                                                                                                                         |

  The `busy`, `too-large`, `ticket`, `github-refused`, `upstream` and `timeout`
  texts, and the relay's own texts (Push tunnel above), say "push" but answer
  fetches too; the codes are the same for both services.

  An unavailable client registry and a client revoked since its handshake get
  the model port's own answers. Every other GitHub status passes through
  unchanged, GitHub's own early receive-pack answers included.

  Limits, shared by fetches and pushes: 512 MiB of counted payload per request,
  which bounds what git sends, never GitHub's answer; 4 route requests in flight
  per client and 16 per edge, fetches and pushes together, a slot per
  connection, freed once both sockets closed; the client's `git.credential` gate
  of 8 (Git route: credential); route sockets count toward the model port's 64
  connections, so at most 16 of them; request head 16 KiB and 100 lines within
  60 s; response head 64 KiB and at most 4 interim answers; body 300 s; no
  progress on either socket 120 s; 15 minutes in all per request (each POST is
  its own connection, so the 15 minutes bound one request, and one very large
  pack answer can hit them); a drain of at most 2 s after the answer, then FIN
  and destroy 500 ms later; GitHub's answer wins over the cap if it arrives
  within 250 ms and one more I/O turn; tickets last 10 minutes, at most 32 per
  client. A client that stops sending mid-upload is answered 504 after 120 s
  without progress, which bounds a silent client; an upload that GitHub stops
  reading is idle by the same rule. With no answer, both end in the 504 at 120
  s, and GitHub, which saw a truncated pack, updates no ref. That is intended. A
  longer upload or a larger push fails with its fixed status; raising either
  bound is a later decision. After the body, the 120 s bound relies on GitHub
  sending progress while it processes a large pack: `receive-pack` sends
  side-band keepalive packets every `receive.keepAlive` seconds (git's default 5
  s) when the client asked for side-band-64k, as git does. A GitHub that stopped
  sending them would turn a long server-side pack check into the 504.

  Answers: every answer is whole on the wire before the drain, and only the
  connection's end waits for the drain. A local answer is one write; a
  pass-through answer is GitHub's bytes as they arrive, framing included, and
  the relay forwards it the same way, so git's answer is whole when the edge's
  is. Edge case: GitHub normally frames its answers chunked or with
  Content-Length. If an early answer is close-delimited, the edge ends git's
  side when GitHub's side ends (that ending is the answer's framing), then keeps
  reading git's upload for at most 2 s, and destroys the connection 500 ms after
  that. Through the relay that edge bound is only a backstop: the relay passes
  the edge's FIN on to git and destroys git's side, and with it the edge's, 500
  ms after it, so git's upload is read for about 0.5 s after the FIN
  (`gatewayEdgeGithubPush.test.ts` P14). A peer of the edge that never ends or
  closes its side, as a relay that failed to, is destroyed by the edge itself 2
  s plus 500 ms after the answer was whole. P14-edge and `gitPushRoute.test.ts`
  E-close check these scheduled deadlines exactly on an injected timer clock;
  they do not assert real elapsed destruction latency. Pack content is never
  inspected, buffered beyond the pipes' 64 KiB or logged; only framing is
  parsed, to count payload and find each message's end.

  After the body: a client that goes away once its whole body is sent leaves
  GitHub's answer to drain on the edge, and a GitHub that goes silent after the
  body ends in the 504. In both cases GitHub may already have applied the push
  while git, or `worktree_push`, reports a failure; `git ls-remote` shows what
  landed. A client that half-closes at once after its complete request, without
  waiting for the answer, has sent a complete request, however far behind the
  edge's tracker is when the FIN arrives: the edge decides "mid-body" only after
  every byte that came before the FIN, for chunked and `Content-Length` bodies
  alike, so GitHub gets the whole request and its answer is read.

  Cost of one request per connection: a push makes four requests (info/refs
  answered by the edge's 401, then info/refs, the probe POST and the main POST),
  so it opens 4 relay→edge and 3 edge→GitHub connections. Connect and handshake
  time summed per push was measured on loopback only: median 30 ms, p95 57 ms
  over both hops at host load 24 or more in the plan's spike, and median 6.1 ms,
  p95 8.1 ms unloaded under packaged Bun. The real edge→github.com handshake has
  not been measured; the completion line's `upstreamConnectMs` records it per
  request.

  Accepted risk (the user's decision D-4): any process that can open the relay's
  0600 socket (Pandeck's account and its agents, M17) can mint push tickets and,
  with them, push as the user to any repository where the App is installed and
  the user has write: force pushes, branch and tag deletions, default-branch
  updates and workflow changes included. The gateway cannot limit refs, since
  the ref commands are inside the pack it never reads; GitHub rulesets and
  branch protection are the only ref guard. With the switch on and a token
  stored, the same processes can also fetch and push with the user's personal
  access token on any repository rule C′ finds uncovered and the token can
  reach; a classic token's `workflow` scope lets such a push change workflows, a
  power the App's own Workflows permission already gives on covered
  repositories. The gitconfig rewrites only choose what git sends to the route;
  they are no guard, since such a process can name any route URL. An edge-side
  repository allowlist would be a path-only follow-up, since the route parses
  `owner/repo` before any vault call.

  Rollout and status: deploy the edge first. An edge before `gateway-client/1.5`
  answers the ticket request `unknown_method` (the helper's "too old" line), and
  an edge without the route negotiates no push ALPN (the relay's 502 "too old").
  An edge from before Task-1567 refuses every fetch target as `not-push` 403
  with its old text "This route serves git push to github.com only.", so the
  edge deploys before any namespace block or route URL; rolling the edge back
  gives those fetches the same 403. A relay from before Task-1567 still tunnels
  fetches and only shows the upload-pack POST as `/github-git/other`. The vault
  is unchanged; one before 1.4 answers P absent, so no token is used. A restart
  of the edge or relay drops its tickets or in-flight requests; nothing is
  persisted. Neither the packaged-Bun gate series
  (`scripts/bun-git-push-check.mjs`, `docs/deployment.md`) nor live acceptance
  against GitHub has passed yet; until they do, the behavior above is the
  contract, not a verified result on the packaged runtime.

#### Credential echo

Task-1644 checks the credential actually sent on each protected call. Forms are
the raw UTF-8 bytes, percent-encoded and JSON-escaped values, padded and
unpadded base64, and unpadded base64url. Basic auth also contributes the three
base64 variants of the user and token pair. Touching or overlapping matches
become one `[redacted]`. The check covers every whole form and its 16-byte
pieces; it rechecks the finished bytes. If the check or its growth bound fails,
the client gets the existing code or notice below. The operator log records
`credential_echo`, never upstream detail.

| Collector                  | Protected status and fields                                                                               | Unsafe / growth failure                                               |
| -------------------------- | --------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| `forgejo.api`              | Every status and mode; body, raw `X-Total-Count`, 3xx `Location`                                          | `forgejo_unreachable` / `forgejo_too_large` (byte bodies cut instead) |
| `github.api`               | Every status; body, `etag`, `link`, `x-ratelimit-*`; user's connection (including App user tokens) or PAT | `github_unreachable` / `github_too_large`                             |
| `tempo.api`                | Every status; body and `Retry-After`                                                                      | `failed` / `result_too_large`                                         |
| `jira.api` and `keyed.api` | 2xx body; no upstream header projected and no error body returned                                         | `failed` / `result_too_large`                                         |
| Keyed `/compat` errors     | Non-2xx body and upstream headers                                                                         | Existing withheld-body notice, same HTTP status                       |

Accepted residuals:

- The model provider relay streams responses from pinned first-party TLS hosts.
  It does not inspect the stream for echoes.
- `/compat` 2xx bodies stream because the endpoint and key belong to the user.
  Keyless `/compat` sends no key to echo.
- `/github-git/` is pinned to GitHub; rewriting pack bytes would break the git
  protocol.
- `tools.call` and `/mcp` success data and downloads are not generally scrubbed.
  Their errors use fixed or vetted text. This includes GitHub notifications and
  ref checks (PR #453), whose edge read errors use fixed texts. Refusal of a
  Slack file containing its own access credential comes with Task-1614.
- `jira_search_issues` checks whole forms and auth markers in Jira's reasons but
  allows fragments (D4). The write texts and two-phase answer checks are
  stricter, as described in ADR-0005.

- **Jira API forwarding** (`gateway-client/1.10`, Task-1399). Pandeck's
  non-agent Jira reads use `jira.api {site, method, path, query?, body?}`
  through the injected tool host. No stream, extra keys or write method is
  accepted. Request JSON is at most 64 KiB; the JSON answer is at most 4 MiB.
  The host reads the registry user's Atlassian credential per call and checks
  its site against normalized `JIRA_HOST` before any upstream call. Basic and
  OAuth use the existing Atlassian transport. There is no local fallback.

  The closed allowlist is `issue.get`, `issue.editmeta`, `issue.bulkfetch`,
  `search.jql`, `project.get`, `myself`, `field.list`, `user.bulk`. Only
  bulkfetch and search use POST, both read-only. Query keys are `fields` for
  issue.get and `accountId`, `startAt`, `maxResults` for user.bulk, with
  repeated account ids preserved. Other routes take no query. This grants no
  authority beyond the user's existing Jira tools. [Session Watches](watches.md)
  also admit `comment.page` and `comment.get` on numeric issue IDs. Both are
  GET-only and require a `watchAccountId` binding (checked using `myself` and
  the same credential, not forwarded as an upstream query). The page route
  allows a bounded numeric offset, `maxResults=50` and `orderBy=-created`; the
  exact-comment route takes a numeric comment ID and no other query keys. These
  calls reject redirects and cap the response before JSON parsing. The page
  answer carries pagination and comment IDs, creation times and author account
  IDs only; the exact read also carries the body for transient context. The
  Watch author picker's `user.search` is GET `/rest/api/3/user/search` with
  exactly `query` (1 to 100 characters, not blank) and `maxResults=10`, under
  the same strict read options. Its answer is at most ten people, each only
  `{accountId, displayName, active}`. An older edge refuses these routes without
  a local fallback.

  Eight slots per client are held through answer settlement, including a failed
  answer. A paused peer is disconnected at the answer drain bound. A ninth call
  gets `jira_busy` before any vault read. Upstream calls have a 30 s deadline.
  Pandeck queues eight in flight and 256 waiting, bounds each started call at 40
  s excluding queue wait, and retries busy after 250/500/1000 ms only. For Watch
  reads, the client checks that Jira is still enabled and the connection still
  matches before dispatch, including after a queue or retry wait. Answers are
  `{ok:true, body}` or `{ok:false, code, status?}`. Fixed codes are
  `jira_not_allowed`, `jira_busy`, `jira_other_site`, `jira_not_connected`,
  `jira_rejected`, `jira_vault_unavailable`, `jira_http`, `result_too_large`,
  `timeout`, `cancelled`, `failed`. Only `jira_http` carries an upstream status;
  upstream error text never reaches an answer or log. The 4 MiB body cap applies
  to both the upstream JSON result and the scrubbed body. The check uses the
  credential sent, including the Basic pair when used. An unsafe result fails as
  `failed`; overflow is `result_too_large`.

  Readiness requires Jira enabled, a capable connected edge, and its stored
  credential naming `JIRA_HOST`. Not-ready readers await a single-flight
  `integrations.status {check:false}` refresh, bounded at 5 s and throttled to
  once per 60 s. Late answers still update the cache. Not-connected and
  other-site refusals invalidate readiness and force a refresh. Older edges have
  no Jira read config and receive no `jira.api` call.

- **Context7 and Brave Search forwarding** (`gateway-client/1.11`, Task-1609;
  `gatewayTools/keyedApi.ts`, decoded in `gateway/clientMethods.ts`). Pandeck's
  Context7 tools, `web_search` and their Settings Tests use
  `keyed.api {service, route, query}` through the injected tool host, with the
  user's sealed `context7` or `brave` key from the vault. Each service is behind
  its own edge switch (the UI config's `context7` and `braveSearch`, default
  off, read once at edge start). With a switch off the listener answers
  `keyed_not_offered` before the vault, the host or the network, even when a key
  is stored.

  The request carries exactly those members: `service` is `context7` or `brave`,
  `route` a string, `query` an object of string values. The host admits only
  `context7/libs.search` (`libraryName`, optional `query`), `context7/context`
  (`libraryId`, `query`, optional `type` fixed to `json`) and `brave/web.search`
  (`q`, optional `count` 1-10), else `keyed_not_allowed` before the vault is
  asked. Free-text values (`query`, `q`, `libraryName`, `libraryId`) are
  forwarded unchanged, newline and tab included; their only bound is the 1 MiB
  serialized request, past which the decode refuses with `invalid_params` naming
  1 MiB. That bound is an accepted exception (Task-1609 D3), not a proven match
  for the upstream services' own limits.

  The host sends a `GET` to the fixed origin (`https://context7.com/api/v2/…`
  with `Authorization: Bearer`, `https://api.search.brave.com/res/v1/web/search`
  with `X-Subscription-Token`), follows no redirect, and reads and scrubs a 2xx
  body under a 4 MiB bound. An unsafe scrub fails as `failed`; overflow is
  `result_too_large`. Eight slots per client are held until the answer settles;
  the ninth call gets `keyed_busy` before any vault read. Calls have a 30 s
  deadline. Answers are `{ok:true, body}` or `{ok:false, code, status?}`. Fixed
  codes are `keyed_not_allowed`, `keyed_not_offered`, `key_not_connected`,
  `key_rejected` (401 or 403), `upstream_http` (only it carries the status),
  `keyed_busy`, `timeout`, `cancelled`, `result_too_large`, `vault_locked`,
  `vault_unavailable`, `failed` (a redirect too). Log lines hold service, route,
  code, status and time only, never a key or a query value.

  Pandeck in client mode (`remoteKeyedApi.ts`, installed by
  `gatewayClientLink.ts` whatever the edge's version) sends these calls through
  the port and never uses or falls back to a local Context7 or Brave key. The
  link sends `keyed.api` only to an edge whose handshake names 1.11
  (`KEYED_API_MINOR`); with an older edge or no connection every call fails with
  a fixed text and nothing is sent. The link measures the serialized request the
  way the edge does and refuses one past 1 MiB itself, with a fixed text naming
  1 MiB. At most 8 calls are in flight and 256 wait in order; a call is bounded
  at 40 s, its queue wait excluded, and a call the edge found `keyed_busy` is
  asked again after 250, 500 and 1000 ms. Every code has a fixed text naming the
  service; `upstream_http` adds only the status, never the upstream body that
  the local path quotes. A success answer's body is parsed exactly as the local
  `fetch` body, after scrubbing. `docs/settings.md`, "Context7 and Web Search in
  client mode", has the Settings side.

- **Tempo API forwarding** (`gateway-client/1.12`, Task-1608;
  `gatewayTools/tempoApi.ts`, decoded in `gateway/clientMethods.ts`). Pandeck's
  own Tempo calls (its Tempo tools, the approved worklog card, exports and the
  Settings Test) use `tempo.api {route, id?, query, body?}` through the injected
  tool host, with the user's sealed `tempo` record (a Tempo API token pasted on
  the page) from the vault. Tempo's edge switch is the UI config's `tempo`
  (default off, read once at edge start); off, the listener answers
  `tempo_not_offered` before the vault, the host or the network, even when a
  token is stored. `keyed.api` stays closed to Tempo: its decoder admits only
  `context7` and `brave`.

  The request carries exactly those members: `route` a string, `id` a string,
  `query` an object of string values, `body` any JSON; at most 1 MiB serialized.
  Anything else (a `method` or `path` member, a non-string id or query value) is
  `invalid_params`, past 1 MiB naming the bound. The host's closed allowlist, on
  the fixed origin `https://api.tempo.io/4` only:

  | Route             | Method and path         | Query keys                               |
  | ----------------- | ----------------------- | ---------------------------------------- |
  | `worklogs.list`   | `GET /worklogs`         | `from`, `to`, optional `offset`, `limit` |
  | `worklogs.search` | `POST /worklogs/search` | optional `offset`, `limit`               |
  | `worklogs.create` | `POST /worklogs`        | none                                     |
  | `worklogs.update` | `PUT /worklogs/{id}`    | none                                     |
  | `accounts.list`   | `GET /accounts`         | optional `offset`, `limit`               |

  Dates are `YYYY-MM-DD`, `offset` and `limit` 1-7 digits, `id` 1-12 digits and
  only on `worklogs.update`, and the POST and PUT routes need a JSON object
  body, which no other route takes. Anything else answers `tempo_not_allowed`
  before the vault is asked. The URL is built on the host from the route, so no
  caller path reaches it; worklog delete is not on the list.

  The host makes exactly one upstream attempt per call and never repeats it,
  whatever happens (a 429 or 5xx, a reset, a lost answer): retrying is Pandeck's
  decision, and a repeated write could book a worklog twice. It sends
  `Authorization: Bearer`, `Accept: application/json`,
  `User-Agent: pandeck-gateway` and `Content-Type` only with a body, follows no
  redirect, and runs a 30 s deadline to the last byte, combined with the
  client's cancel. Every Tempo status, a 3xx included, is an answer
  `{ok:true, status, body, retryAfter}`: `body` is Tempo's text scrubbed within
  16 MiB (also the upstream read cap). `retryAfter` is the `Retry-After` value
  when it is 1-32 characters of `[0-9A-Za-z ,:]` and holds no credential
  material, else null. An unsafe scrub fails as `failed`; overflow is
  `result_too_large`. The exact serialized answer is measured before it is
  enqueued and refused past 56 MiB (`TEMPO_API_ANSWER_MAX`, Forgejo's ceiling),
  because JSON escaping can make a body six times longer. Eight slots per client
  are held until the answer settles (flushed or discarded); a paused peer is
  ended at the drain bound. Local failures are fixed codes with no upstream
  text: `tempo_not_allowed`, `tempo_not_offered`, `tempo_busy`,
  `key_not_connected` (no record, or one that does not decode), `vault_locked`,
  `vault_unavailable`, `result_too_large`, `timeout`, `cancelled`, `failed` (a
  reset or no answer). Log lines `tempo.api: <route|none> <status|code> <ms>ms`
  hold no token, id, query value or body.

  Rollout: deploy the edge and vault first. Pandeck sends `tempo.api` only to an
  edge whose handshake names 1.12 (`TEMPO_API_MINOR`, compared numerically).

  Pandeck's side (`remoteTempo.ts`, installed by `gatewayClientLink.ts` for the
  link's life) holds at most 8 calls in flight and 256 waiting in order, refuses
  one past the queue, bounds a call at 40 s, passes the caller's cancel on, and
  refuses a request whose serialized form passes 1 MiB before sending it. It
  sends exactly one `tempo.api` per call and never repeats one: reads are
  retried by their caller under `httpRetry.ts`, writes never
  (`docs/jira-tempo.md` "Client mode: Tempo through the gateway"). To an edge
  before 1.12, or with the link down, nothing is sent and the call fails with a
  fixed text ("update the gateway"); there is no local fallback.

- **GitHub API forwarding** (`gateway-client/1.6`, Task-1448;
  `gateway/githubApi.ts`, decoded in `gateway/clientMethods.ts`, Pandeck's side
  in `remoteGithub.ts`).
  `github.api {method, path, query?, body?, ifNoneMatch?, credential?, tool?}`
  carries one of Pandeck's own GitHub REST or GraphQL calls; the edge adds the
  client user's own GitHub token (R-ME), sends it to `api.github.com` and
  answers `{status, headers, body, login}` whatever GitHub's status (2xx, 304,
  3xx, 4xx, 5xx; no redirect is followed). `headers` holds only `etag`, `link`
  and the three `x-ratelimit-*` fields, `body` GitHub's text, `login` the user's
  GitHub login, never the token. The request has exactly those keys and no
  stream: `method` GET, POST, PATCH, PUT or DELETE; `path` relative to the API
  root (no scheme, host, query or fragment, at most 2,048 characters); `query` a
  flat object of at most 16 strings of at most 2,048 characters, every key kept
  as sent (a `__proto__` key reaches the allowlist, which refuses it); `body` a
  JSON value of at most 1 MiB encoded; `ifNoneMatch` one quoted ETag of at most
  256 characters, GET only. Anything else is `invalid_params`. A `cancel` aborts
  the request to GitHub. The user comes from the client's registry entry, never
  the payload (a payload `userId` is refused, not ignored), and each call reads
  the vault's cached view of the user's GitHub record (`integrations.get`), as
  `git.credential` does.

  `credential` (1.7, Task-1566) is exactly `"pat"`, any other value
  `invalid_params`. With the edge's `githubPersonalTokens` switch, the call
  reads the user's `github-pat` record first, then the connection, and sends
  with the token only under the identity rule of "Which credential" above; a
  refusal sends nothing and never falls back to the user's token. Without the
  switch, or without the key, the call is exactly the user's path.

  `tool` (1.13, Task-1551) names the Pandeck-hosted tool the request is for, one
  of the eleven GitHub writes or `github_get_ref_checks`; any other value is
  `invalid_params`. When the user turned that tool off for Pandeck, the edge
  refuses `github_tool_off` ("This tool is turned off for Pandeck on the gateway
  page.") after the allowlist and before its slot, any vault read and GitHub.
  The tag never changes routing or credential. A request without it is served as
  before; Pandeck before 1.13 never sends it, so its calls are not refused
  ("Tool exposure policy").

  | Token record                   | Connection                              | Answer                             |
  | ------------------------------ | --------------------------------------- | ---------------------------------- |
  | absent (or a vault before 1.4) | any                                     | the connection, as without the key |
  | locked                         | not read                                | `vault_locked`                     |
  | unavailable or malformed       | not read                                | `vault_unavailable`                |
  | ok                             | ok, same `githubUserId`                 | the token; `login` is the token's  |
  | ok                             | absent                                  | the token                          |
  | ok                             | ok, other id                            | `github_pat_other_user`            |
  | ok                             | rejected                                | `github_identity_unproven`         |
  | ok                             | locked                                  | `vault_locked`                     |
  | ok                             | unavailable, malformed or without an id | `vault_unavailable`                |

  A connection is ok only when its view decodes whole, as the user's own path
  takes it (kind, login, token shape) and names an id; every other view is
  malformed, whatever id it names.

  The allowlist is closed and matched on the decoded path, segment by segment,
  then on the exact query keys and body rules of each entry; the path is
  re-encoded from its segments. An encoded `/` is refused in every segment but
  one: the label name of `issues.labelRemove`, the last of exactly seven, where
  it is data. Its 43 ids, 22 for the pull-request flows (Task-1448): `repo.get`,
  `pulls.list`, `pulls.create`, `pulls.get`, `pulls.update` (exactly one of
  `base`, `body` or `state: "closed"`), `pulls.merge` (`merge-async` with
  exactly `merge_method`, a lowercase 40-hex `sha` and
  `merge_action: "direct_merge"`), `pulls.mergeStatus`, `pulls.reviewers`,
  `pulls.reviews`, `stacks.get`, `checks.runs`, `checks.status` (a lowercase
  40-hex commit id; Pandeck lowercases it), `refs.delete` (DELETE of
  `git/refs/heads/{branch…}`), `issues.get`, `issues.comment`, `user.teams`,
  `user.installations`, `user.installationRepos`, `search.issues` (a query of at
  most 1,024 characters naming a standalone `is:issue`, `is:pr`,
  `is:pull-request`, `type:issue` or `type:pr` outside every quoted phrase; an
  unmatched `"` or a `\"` is refused, and ticket search refuses the same text
  before asking; the rule is the import-free `githubSearchType.ts`, shared by
  both sides), `graphql.query`, `graphql.markReady` and `graphql.deleteRef`; and
  17 for Pandeck's GitHub write tools (Task-1450): `user.get` (`GET /user`, for
  `@me`), `pulls.reviewCreate` (a submitted review: `event` one of `COMMENT`,
  `APPROVE` or `REQUEST_CHANGES`, an optional `body`, at most 100 inline
  `comments` of `path`, a positive integer `line`, an optional `side` and
  `body`), `pulls.commentReply` (exactly `{body}`), `pulls.reviewersSet` (POST
  or DELETE of `requested_reviewers`: `reviewers`, `team_reviewers` or both,
  each 1-100 names), `issues.assignees` (POST or DELETE: exactly 1-10
  `assignees`), `issues.create` (a `title`, optional `body`, at most 100
  `labels` and 10 `assignees`), `issues.update` (a non-empty subset of `title`,
  `body`, `state` `open` or `closed`, and `state_reason` `completed`,
  `not_planned` or `reopened`), `issues.labelsAdd` (exactly 1-100 `labels`),
  `issues.labelRemove` (the label 1-256 characters, no control character, never
  `.` or `..`), `repo.labels` (at most 5 pages of 100), `branches.get`,
  `actions.run`, `actions.job`, `actions.rerun` (a run's `rerun` or
  `rerun-failed-jobs`, or a job's `rerun`, the body exactly `{}`),
  `graphql.reviewThread`, `graphql.resolveThread` and `graphql.unresolveThread`;
  and one for reply Watches: `pulls.reviewComments` (GET of
  `pulls/{number}/comments` with exactly `per_page` 1-100 and `page` 1-10, no
  body; `docs/pull-requests.md`, "Review comment evidence reads"). An edge
  without that entry refuses the request as `github_not_allowed`; Pandeck then
  fails the read as unsupported, never as an empty list or through another
  route. One more is for comment Watches naming a user: `graphql.watchUser`, the
  exact `WATCH_USER` document
  `query($login:String!){user(login:$login){login databaseId}}` with exactly
  `{login}`, a bare string of 1-39 ASCII letters, digits, `-` or `_` that starts
  and ends with a letter or digit (`WATCH_USER_LOGIN`, shared by both sides). A
  changed byte, an alias, a named operation, another field or variable, or any
  other login is refused before GitHub; no other `user` root passes. An edge
  without it refuses the read as `github_not_allowed`, and only creating a Watch
  that names a user fails as unsupported. Two more, read-only, are for the
  workflow Watch (`docs/github.md`, the workflow read): `actions.workflow` (GET
  of `actions/workflows/{file}` with no query, the file one segment of ASCII
  letters, digits, `_`, `-` and `.` ending `.yml` or `.yaml`, no leading dot, at
  most 91 characters before the extension, the server's own grammar) and
  `actions.workflowRuns` (GET of `actions/workflows/{workflow_id}/runs` with a
  canonical ID of 1 to 12 digits and exactly `per_page=100` and `page` 1-10, no
  other filter). No catalog, run list of the repository, timing, enable or
  dispatch route passes. An edge without them refuses the read as
  `github_not_allowed`; Pandeck fails it as unsupported, never through another
  route. These entries are available to every enrolled client under the existing
  credential rules, on the App user route or as a requested PAT, with no
  approval of their own. No entry writes contents or workflows. Page and
  `per_page` values are bounded per entry. The GraphQL rules: a mutation passes
  only as the exact document Pandeck sends, shared through the import-free
  `githubGraphqlDocuments.ts` (`MARK_READY` with exactly `{id}`; `DELETE_REF`
  with one ref update whose `afterOid` is 40 zeros, so `updateRefs` only
  deletes; `RESOLVE_REVIEW_THREAD` and `UNRESOLVE_REVIEW_THREAD` with exactly
  `{threadId}`). One `node` read passes the same way, before the lexer:
  `REVIEW_THREAD_OF` with exactly `{id}`, one review thread's ownership fields,
  so no general `node` root reads any object by its global id; `WATCH_USER` is
  matched the same way, so no general `user` root reads a profile. Any other
  document goes through a lexer that skips strings, block strings and comments
  and requires one `query` (or anonymous) operation, no `mutation`,
  `subscription` or `fragment` definition, top-level fields (aliases included)
  only `repository` and `viewer`, at most 64 KiB and at most 64 variables.

  Pandeck's GitHub write tools (Task-1450, `docs/github.md`, "Write tools in
  client mode") send their proposal reads and approved writes through this
  method on the repository's route; `user.get` is their `@me`, sent on every
  proposal and accepted only when GitHub's login equals the answer's `login`.
  The approval card lives in Pandeck: the edge forwards an allowlisted request
  from an enrolled client without knowing whether a card approved it, as it does
  for the pull-request flows and `tools.apply`. `github.api` is a client-link
  method, not a tool. The eleven GitHub writes the edge runs on `/mcp` ("GitHub
  writes on `/mcp`" above) do not use this method. They are never listed by
  `tools.list`; the client tool entry points answer "No such tool." before a
  vault read or upstream request. Pandeck's own same-name tools still use
  `github.api` as before.

  Bounds: 8 calls per client and 32 per edge hold a slot (else `github_busy`),
  each from its start until its answer has drained to the client or was
  discarded, so a client that stops reading holds at most 8 answers (32 × 16 MiB
  on the edge) and is ended 65 s after an answer was written undrained; the
  vault read 10 s; 15 s from the vault's answer to GitHub's last byte (else
  `github_unreachable`); GitHub's body at most 16 MiB, collected rather than
  piped (else `github_too_large`); each passed header at most 2 KiB. The body on
  every status is scrubbed within the cap and matching allowlisted headers are
  dropped. An unsafe scrub fails as `github_unreachable`; overflow is
  `github_too_large`. Each call logs
  `github.api: <id|none> <status|code> <ms>ms via user|pat|none` (`none` when no
  credential was chosen), never an owner, repository, number, branch, query
  value, body, header value or token, and writes nothing. Pandeck queues its
  calls FIFO, 8 in flight and 256 waiting (else `queue_full`), bounds each at 20
  s (`timeout`), and retries `github_busy` after 250, 500 and 1,000 ms.

  | Code                       | When                                                        |
  | -------------------------- | ----------------------------------------------------------- |
  | `invalid_params`           | the request's shape, before anything else                   |
  | `github_not_allowed`       | no allowlist entry matches, before any vault or GitHub call |
  | `github_tool_off`          | `tool` names a tool the user turned off for Pandeck (1.13)  |
  | `github_busy`              | 8 calls of this client or 32 of the edge in flight          |
  | `github_not_connected`     | the vault holds no GitHub record for the user               |
  | `github_reconnect`         | the record's sign-in was refused                            |
  | `github_pat_other_user`    | `credential: "pat"`: the token is another GitHub account's  |
  | `github_identity_unproven` | `credential: "pat"`: the connection needs reconnecting      |
  | `vault_locked`             | the vault is locked                                         |
  | `vault_unavailable`        | any other vault answer, or the vault read's 10 s            |
  | `github_unreachable`       | no connection to GitHub, or the 15 s bound                  |
  | `github_too_large`         | GitHub's body over 16 MiB                                   |

  These are typed method failures (`GITHUB_API_FAILURES`, each with its fixed
  text), not `GATEWAY_REFUSAL_MARKER` refusals: the edge never makes up a
  GitHub-shaped status or body, so nothing reads one as a dead login. Pandeck
  shows each code's fixed text; an edge before 1.6 answers `unknown_method`
  ("update the gateway").

  | Hop                                           | Carries                                                                                      |
  | --------------------------------------------- | -------------------------------------------------------------------------------------------- |
  | Pandeck → edge client port                    | `github.api` on the client's mutual-TLS link, one request per call                           |
  | edge ↔ vault (`gateway-vault/1.3`, unchanged) | `integrations.get {userId, "github"}` → the access view, held in edge memory for one request |
  | edge → api.github.com                         | one HTTPS request, head rebuilt from scratch, `Authorization: Bearer <user token>`           |
  | api.github.com → edge → Pandeck               | status, the five passed headers, body text and the login, or a typed failure                 |

  Coverage: in client mode Pandeck routes a repository through `github.api` when
  the gateway's GitHub App installation, as the user's token sees it, covers it:
  an `all` installation covers every repository of its owner, a `selected` one
  its listed repositories (`GET /user/installations`, then each selected
  installation's repositories, at most 5 and 30 pages). Any other repository,
  and a search scoped to no repository, goes through `github.api` with
  `credential: "pat"` when the link's handshake named 1.7 or later (Task-1566;
  `githubGatewayPatConfig()`, its own login and the principal
  `gateway-pat:<login>`); before 1.7 it uses the local PAT, or nothing. The link
  never sends `credential` to an edge whose handshake named less than 1.7: such
  a request fails locally as `pat_unsupported` ("update the gateway") and drops
  the PAT config until the next connect (`docs/pull-requests.md`). Coverage is
  held in memory, empty at start, and Settings → GitHub names it. A complete
  read replaces it. The credential-clear codes `github_not_connected` and
  `github_reconnect` (from any call), a 401 on the read and `unknown_method`
  clear it, and a clear voids the read then in flight, so its late answer
  neither restores the coverage nor resets the cadence. A reconnect of the link
  keeps it, and every other failure keeps it too, so a running flow does not
  switch principal. A 404 on a selected installation's repositories keeps it and
  re-reads once at once. The read runs on every connect, then every 10 minutes,
  every 60 s while cleared, and after `unknown_method` only on the next connect;
  a page cap reached logs one fixed line and keeps the coverage. Each read is
  answered 304 when the page fits the ETag cache (bodies up to 256 K characters;
  a larger page costs a full request), so most reads spend no rate limit; the
  cache is keyed by the answer's login, and so are the viewer's teams (an answer
  under another login is not kept). Timers are unref'd and stop, with any
  running read aborted, when the link closes.

  Ref checks (Task-1449, PD2): `github_get_ref_checks` joins the watch on a
  covered repository, with no new allowlist entry. The checks paths take only a
  40-hex commit id, so on every read (each poll of a wait or background run) a
  ref is resolved first: a commit id is lowercased and used as is; anything else
  goes as one `graphql.query`,
  `repository(owner, name) { object(expression: ref) }` with inline fragments
  for `Commit { oid }` and `Tag { target { … on Commit { oid } } }`. A commit
  gives its oid, an annotated tag pointing at a commit gives the target's; a
  missing object, a tag of a tag, a tree or a blob is refused with "That ref
  does not name a commit in this repository." Then `checks.runs` and
  `checks.status` run on that oid. Resolving per read lets a branch wait follow
  new pushes; the payload keeps the caller's ref. A ref with no checks answers
  `neutral` with total 0, as on the PAT. The route is chosen once per call; an
  uncovered repository takes the PAT config with a 1.7 or newer edge (the same
  resolution and allowlist, `credential: "pat"`), and otherwise keeps the local
  PAT, read per poll, or the Settings hint.

  Accepted exposure (P5-D4, as D-4): any process that can open the relay's
  socket, that is Pandeck's account and its agents (M17), can call `github.api`.
  On a box with a local PAT this narrows what they can do today (read the PAT
  file and do anything it permits): no token on the box, a closed allowlist,
  `updateRefs` only deleting, and `direct_merge` only, never a rules bypass. On
  a box without a PAT it adds a capability on covered repositories: as the user
  and without Pandeck's card, such a process can merge (into the default branch
  too), close, create, edit a body or base, mark ready and delete branches; the
  push route already lets the same processes push. GitHub rulesets and branch
  protection remain the authority.

  Rollout: deploy the edge first. Pandeck against an edge before 1.6 gets
  `unknown_method`, covers nothing and behaves as before.

- **Forgejo API forwarding** (`gateway-client/1.8`, Task-1607;
  `gateway/forgejoApi.ts`, decoded in `gateway/clientMethods.ts`, the record and
  token check in `gateway/forgejoToken.ts`, the instance rule in
  `app/shared/forgejoInstance.ts`). The edge's page config may pin one instance,
  `forgejo: {baseUrl}`: `https:` only, no user, query or fragment, lowercase
  host, default port, trailing `/` and one `/api/v1` dropped, a subpath kept.
  `forgejo.api {instance, method, path, query?, body?, mode?, maxBytes?}`
  carries one of Pandeck's Forgejo calls. In order, the edge decodes it
  (`invalid_params`), matches the closed allowlist (`forgejo_not_allowed`;
  `FORGEJO_API_IDS`, API paths relative to `/api/v1`, plus `raw.download` on
  `/{owner}/{repo}/raw/{path…}`; `sudo`, `token` and `access_token` query keys
  are refused), compares `instance` with the pinned one
  (`forgejo_not_configured`, `forgejo_other_instance`), takes a slot (8 per
  client, 32 per edge; contents and raw downloads also one of 2 per client, 4
  per edge; else `forgejo_busy`), all before any vault or network I/O. It then
  reads the vault's `forgejo` record (sealed, token-only;
  `forgejo_not_connected`, `forgejo_reconnect` for a record that does not decode
  or names another instance, `vault_locked`, `vault_unavailable`), sends one
  HTTPS request to the pinned host with a head rebuilt from scratch and
  `Authorization: token <token>`, and follows no redirect. Answers:
  `{status, totalCount, location, body, truncated, login}` whatever Forgejo's
  status, with `location` only on a 3xx. The body is scrubbed before base64
  encoding in every mode, and either header-derived field is null if its raw
  value holds credential material. Bounds: 16 MiB and 15 s; contents 40 MiB and
  60 s. `mode: "bytes"` takes `maxBytes` (at most 25 MiB) and sets `truncated`
  when either the incoming or scrubbed body is cut. It never cuts through an
  inserted placeholder. The serialized answer is at most 56 MiB, checked exactly
  before it is queued. Overflow is `forgejo_too_large` except for the byte-body
  cut. Unsafe scrubs, timeouts and network errors are `forgejo_unreachable`. A
  slot is held until the answer is flushed or discarded, at most the 65 s drain
  bound; a cancel aborts the upstream. One log line per call:
  `forgejo.api: <id|none> <status|code> <ms>ms`.

  Accepted exposure (D-C, alongside P5-D4 above): any process that can reach the
  client link, including Pandeck's account and its agents, can invoke
  `forgejo.api` as the user without Pandeck's approval cards. The allowlist
  restricts methods and paths, with no additional query or body policy beyond
  the refused credential query keys and README-only contents writes described
  above. Unlike `github.api`, there is no merge-style restriction. On any
  repository the token reaches, an allowed call can merge into the default
  branch, close, edit or retarget PRs, delete branches, comment and review,
  create tags and releases, or create repositories. Forgejo branch protection
  remains the authority. Before local credentials are removed in SC7, these
  processes can already read the local token and do anything it permits;
  afterward, the token stays off the client and the allowlist bounds this
  capability.

  Pandeck in client mode (`remoteForgejo.ts`, installed by
  `gatewayClientLink.ts`) sends every Forgejo call through `forgejo.api`;
  `docs/pull-requests.md`, "Forgejo through the gateway (client mode)", has the
  routing. The link sends `forgejo.api` only to an edge whose handshake names
  1.8 (`FORGEJO_API_MINOR`); with an older edge every call fails with "update
  the gateway" and nothing is sent. At most 8 calls are in flight, 2 of them
  large (`contents.get` and byte downloads), and 256 wait in order. An ordinary
  call is bounded at 20 s and a large one at 90 s. Only a `GET` the edge found
  busy is asked again, up to 3 times. The link decodes each answer for that
  call's body bound: 16 MiB, 40 MiB for `contents.get`, `maxBytes` for a
  download. Every edge code has a fixed text naming the gateway page; the edge's
  own text never shows.

- **Coder workspace management** (`gateway-client/1.22`, Task-1695). `coder.api`
  accepts a closed JSON request keyed by `op`: `status`, `list`, `get`,
  `config`, `templates`, `versions`, `presets`, `form`, `start`, `extend`,
  `prepare`, or `apply`. The edge takes the registry user from the admitted
  client connection, not the payload. The same edge port serves the signed-in
  gateway page. It reads the user's sealed Coder record for the configured
  origin and checks ownership and immutable workspace/build identifiers. The
  token goes only in `Coder-Session-Token` to that HTTPS origin, with normal TLS
  verification and no redirects. Callers supply no URLs, upstream paths,
  credentials or owner IDs. Answers are field-by-field projections or fixed
  failures. `prepare` reads and `apply` re-derives and compares before at most
  one write. Pandeck exposes ordinary requests to the tools, reserving `apply`
  for the approval executor. The gateway does not verify the agent approval
  click; see [the trust limit](coder-workspaces.md#trust-failures-and-recovery).

  The edge's upstream allowlist is closed. Identifiers are checked before path
  construction. Evaluate is read-only despite using POST, and always names the
  bound owner.

  | Method | Coder path                                                                       | Purpose                                            |
  | ------ | -------------------------------------------------------------------------------- | -------------------------------------------------- |
  | GET    | `/api/v2/users/me`                                                               | Token identity, including before create            |
  | GET    | `/api/v2/workspaces?q=owner%3Ame&limit=100`                                      | Owned workspace list, checked again by owner ID    |
  | GET    | `/api/v2/workspaces/{id}`                                                        | Workspace and latest build                         |
  | GET    | `/api/v2/users/{owner}/workspace/{name}?include_deleted=false`                   | Check create name availability for the bound owner |
  | GET    | `/api/v2/templates`, `/api/v2/templates/{id}`, `/api/v2/templates/{id}/versions` | Template discovery and active version              |
  | GET    | `/api/v2/templateversions/{id}`, `/api/v2/templateversions/{id}/presets`         | Version's template and presets                     |
  | GET    | `/api/v2/workspacebuilds/{id}/parameters`                                        | Previous inputs for the verified latest build      |
  | POST   | `/api/v2/templateversions/{id}/dynamic-parameters/evaluate`                      | Owner-specific parameter form and revalidation     |
  | POST   | `/api/v2/users/me/workspaces`                                                    | Approved create                                    |
  | POST   | `/api/v2/workspaces/{id}/builds`                                                 | Direct start, approved stop, configure or delete   |
  | PUT    | `/api/v2/workspaces/{id}/extend`                                                 | Direct deadline extension                          |

  Pandeck sends nothing to a peer below minor 22. Its request JSON cap is
  2,096,128 bytes, leaving 1 KiB for framing in the edge's 2 MiB message limit.
  Answer JSON is capped at 4 MiB. The link allows eight outstanding Coder
  requests per peer, without queuing. Each call uses the connection it captured.
  On cancellation or the 60 s deadline it sends cancel and ignores the late
  result; if the request has not retired in 5 s it ends that captured
  connection, including other work on it, not any replacement. Neither side
  retries or replays a write. Edge workspace calls allow up to 15 s for reads or
  revalidation and another 30 s for the single write. A timeout is not proof
  that a write did not happen. The edge admits one Coder mutation at a time per
  user. Its Coder request log records only the operation, fixed result and
  duration.

- **Pandeck in client mode** (`remoteIntegrations.ts`, installed by
  `gatewayClientLink.ts`): Settings → Jira sends a newly entered token with the
  email and `JIRA_HOST` through `integrations.set`, a clear through
  `integrations.clear`, and the connection test through
  `integrations.status {check: true}`; it writes only `enabled` to `jira.json`
  and leaves any old local email or token there untouched. Changing the email
  needs the token again; a clear wins over an email or token in the same patch.
  After every connect the link reads the status and announces the Jira section,
  so a restarted Pandeck shows connected. Settings reports
  `credentialStore: "gateway"`. Agents read and change Jira through the
  gateway's tools ("Gateway tools" and "Gateway writes" under Client mode).
  Pandeck's linked-ticket reads, ticket search and Tempo's Jira reads use
  site-pinned `jira.api` as described above. Against a gateway that answers
  `connectWith: "oauth"`, Settings reports `gatewaySignIn: true` and
  `gatewayKind`, shows no email or token field, and keeps enable with "Save and
  test" (only `enabled` is sent, then the connection test, which also runs when
  the card opens; no separate Test button) and Clear while a record is stored, a
  refused OAuth record included (a status naming a site or a `kind` counts as
  stored); a clear keeps the gateway's last `connectWith` until a later status
  says otherwise, also when that read fails. Users connect on the gateway's
  page.

#### The gateway's sign-in and UI

People sign in to the gateway itself in a browser, without a Pandeck instance
(Task-1402, M23). `gatewayWeb/` is edge-only: with `--ui-config <file>`, the
edge (`gatewayEdge.ts`: `gateway-edge.js` or `gatewayDevMain.ts`) starts an
HTTPS listener on `--bind-host` beside the client listener; without it nothing
changes. The mutual-TLS ports, the enrollment port and the vault are untouched.
The page is `app/web/gateway.html`, its own React entry, built by
`vite.gateway.config.ts` into `app/web/dist-gateway/` (`pnpm run build` builds
both bundles); under a top bar with the signed-in email and Sign out it shows
the user's Claude and ChatGPT accounts, Jira credential, Slack connection (where
the config offers "Sign in with Slack"), GitHub connection (where it offers
"Connect GitHub"), Google connection (where it offers "Connect Google") and
clients, and reaches only its own origin with its session cookie. The Jira,
Slack, GitHub and Google sections are lazy chunks of their own (Task-1573), so
every chunk stays under the 500 kB budget; they are ordinary `assets/` files the
entry script loads from the same origin, under the page's CSP. If one of them
fails to load, the page shows an error with a Reload action where the sections
would be, and keeps its header, sign-out, accounts, clients and requests.
`pnpm --filter @assistant/web dev:gateway` serves the page on port 5180 over a
dev-only fake `/api` and `/auth` (`app/web/gatewayDevApi.ts`, in-memory sample
data, never in a build; the default shows a deployment that signs in with
Atlassian: the plugin also serves its own `src/gateway/navigate.ts`, so "Sign in
with Atlassian" goes to the dev `/auth/atlassian/callback` instead of Atlassian
and finishes a fake sign-in without leaving localhost, "Sign in with Slack"
likewise goes to the dev `/auth/slack/callback`, "Connect Google" to the dev
`/auth/google/callback` (a fake grant of Drive and Calendar only) and "Connect
GitHub" to the dev `/auth/github/callback`, whose fake check answers
`integration_denied` for `castlabs/pandeck-gateway-s1-noapp` and read access for
any other repository, `GATEWAY_DEV_GENERIC=1` shows the generic gateway with the
token form and no preset, `GATEWAY_DEV_NO_SLACK=1` a gateway that does not offer
Slack, `GATEWAY_DEV_NO_GITHUB=1` one that does not offer GitHub,
`GATEWAY_DEV_NO_GOOGLE=1` one that does not offer Google and
`GATEWAY_DEV_SLACK_PASTE=1` one that takes a pasted Slack user token instead of
"Sign in with Slack").

- **Config.** One JSON file, refused unless mode 0600 (no group or other bits),
  so the client secret stays out of argv. Every refusal is a fixed message
  naming the field, never the file's content.

  ```json
  {
    "port": 443,
    "publicOrigin": "https://gateway.example.org",
    "certFile": "/etc/pandeck-gateway/ui/fullchain.pem",
    "keyFile": "/etc/pandeck-gateway/ui/key.pem",
    "oidc": {
      "issuer": "https://issuer.example",
      "clientId": "<client id>",
      "clientSecret": "<client secret>"
    },
    "allow": {
      "emailDomains": ["example.org"],
      "emails": [],
      "claims": { "hd": "example.org" }
    }
  }
  ```

  `port` defaults to 443 (a unit then needs only
  `AmbientCapabilities=CAP_NET_BIND_SERVICE`); `distDir` defaults to the
  checkout's `app/web/dist-gateway` under the source entries and to
  `gateway-web/` beside `gateway-edge.js` in the Bun package. `publicOrigin`
  must be `https://host[:port]` with no path, the issuer `https://` and exactly
  the provider's issuer string; the cert and key are the deployment's
  browser-trusted pair. The provider's client needs the redirect URI
  `<publicOrigin>/auth/callback`. A Google Workspace deployment, for example,
  uses `https://accounts.google.com` as the issuer, its domain in `emailDomains`
  and the `hd` claim. An optional
  `"atlassian": {"site": "team.atlassian.net", "emailFromSignIn": true}` fixes
  every user's Atlassian site and, with `emailFromSignIn`, binds the credential
  to the email the user signed in with; either may be given alone. With
  `atlassian.clientId` (the Atlassian OAuth 2.0 (3LO) app's id; Task-1411) the
  page connects Jira only with "Sign in with Atlassian" ("Atlassian sign-in"
  below); the client secret stays with the vault ("OAuth client config" under
  Credentials). `atlassian.scopes` overrides the scopes asked for: a list of at
  most 64, each 1-128 printable characters without spaces, duplicates dropped,
  refused with a fixed text naming only the field. Without it the gateway asks
  for the Atlassian track's full list (Task-1439 P1), by group: classic
  `read:jira-work`, `write:jira-work`, `read:jira-user`,
  `read:confluence-content.all`, `write:confluence-content`,
  `search:confluence`, `read:confluence-space.summary`,
  `read:confluence-content.summary`, `readonly:content.attachment:confluence`
  and `write:confluence-file`; granular Jira Software
  `read:board-scope:jira-software`, `read:project:jira`,
  `read:sprint:jira-software`, `read:epic:jira-software`,
  `read:issue-details:jira`, `read:board-scope.admin:jira-software`,
  `write:issue:jira-software` and `write:sprint:jira-software`; granular
  Confluence `read:page:confluence`, `read:space:confluence`,
  `read:comment:confluence`, `read:attachment:confluence`,
  `write:page:confluence`, `write:comment:confluence`, `read:label:confluence`,
  `read:hierarchical-content:confluence` and the two deletes,
  `delete:page:confluence` and `delete:attachment:confluence`. Either way it
  adds `offline_access`, so the vault gets a refresh token. The Atlassian app
  needs the callback `<publicOrigin>/auth/atlassian/callback` and every scope
  asked for. Changing the default makes each user sign in with Atlassian again
  once: until then a user keeps the grant made earlier, and a tool that needs a
  newer scope answers "Atlassian rejected the credential; sign in with Atlassian
  again on the gateway's page." The granted list must fit the vault's
  2,048-character bound (`MAX_SCOPE_CHARS`), or the connect fails. An optional
  `"slack": {"clientId": "<Slack app's client id>", "teamId": "T…", "userScopes": […]}`
  (Task-1453) turns on "Sign in with Slack" with `clientId` ("Slack sign-in"
  below); without it nothing Slack shows, whatever else the section holds. The
  client secret stays with the vault ("OAuth client config" under Credentials).
  `teamId`, optional, is the deployment's workspace (`T` and 2-30 uppercase
  letters or digits, as `auth.test` names it): it goes to Slack as the authorize
  URL's `team` hint and to the vault's connect as `team`, where a grant for
  another workspace is refused. `userScopes` overrides the user scopes asked
  for: 1-64 names, each lowercase `[a-z][a-z0-9_.:-]` of at most 128 characters
  (so the comma join is unambiguous), duplicates dropped, refused with a fixed
  text naming only the field. Without it the gateway asks for `search:read`,
  `channels:history`, `groups:history`, `im:history`, `mpim:history`,
  `channels:read`, `groups:read`, `im:read`, `mpim:read`, `files:read`,
  `users:read`, `users:read.email` and `usergroups:read`, in that order, as user
  scopes only (never a bot `scope`). The Slack app needs token rotation on, the
  redirect URL `<publicOrigin>/auth/slack/callback` and every user scope asked
  for. `"slack": {"userTokens": true, "teamId"?: "T…"}` (Task-1620; a boolean,
  absent is `false`, any other value refuses the file with the fixed
  "slack.userTokens must be true or false") offers the "Slack user token" form
  instead ("Slack user token" below): no Slack OAuth client, and the pasted
  token is never rotated. It excludes `clientId`: both refuse the file with
  "slack.userTokens and slack.clientId exclude each other: one Slack mode per
  deployment", and neither mode falls back to the other. `teamId` then refuses a
  token of another workspace; `userScopes` is unused. Read once at edge start;
  it switches the edge Slack tools to the `slack-token` record and needs a
  sealing vault of `gateway-vault/1.10` or later. An optional
  `"github": {"clientId": "<GitHub App's client id>"}` (Task-1445) turns on
  "Connect GitHub" ("GitHub sign-in" below). It takes exactly `clientId`: a
  `clientSecret`, `appId`, `privateKeyFile` or any other key refuses the section
  with the fixed "github takes only clientId", since the App's secret and key
  stay with the vault ("OAuth client config" under Credentials). The App needs
  the callback URL `<publicOrigin>/auth/github/callback`. An optional top-level
  `"githubPersonalTokens": true` (Task-1566, default `false`; any value but a
  boolean refuses the file with the fixed "githubPersonalTokens must be true or
  false") lets users store a GitHub personal access token ("GitHub personal
  access token" below); it is read once at edge start and needs a sealing vault.
  With the switch on and no `github` preset, the git route uses the PAT-only
  credential rule. Restart the edge after changing either setting. Optional
  top-level `"context7": true` and `"braveSearch": true` (Task-1609, default
  `false`, the same boolean rule and fixed refusal text with their own name)
  offer Context7 and Brave Search through the gateway ("Context7 and Brave
  Search API keys" below, `keyed.api` above); each is read once at edge start
  and needs a sealing vault. An optional top-level `"tempo": true` (Task-1608,
  likewise) offers Tempo by API token ("Tempo API token" below, `tempo.api`
  above) and needs a sealing vault of `gateway-vault/1.11` or later. Optional
  top-level `"coderWorkspaces": {"url": "https://coder.example.org"}` enables
  the Coder workspace page and `coder.api` at edge startup. The object takes
  only `url`, an HTTPS origin with public TLS trust, no credentials, path, query
  or fragment. This is independent of the enrollment `coder` section. Upgrade
  the edge and sealing vault together (`gateway-vault/1.12` or later); see
  [Coder setup](coder-workspaces.md#set-up-the-connection). An optional
  `"google": {"clientId": "<Google OAuth client id>", "clientSecret"?: "…", "scopes"?: […]}`
  (Task-1573) turns on "Connect Google" with `clientId` ("Google connection"
  below); without `clientId` nothing Google shows. It is a second, separate
  grant: the page's own sign-in keeps `oidc.*` and `scope=openid email`.
  `clientSecret` follows the vault's topology as Atlassian's and Slack's do
  ("OAuth client config" under Credentials). `scopes` overrides the scopes asked
  for: at most 64 entries, each 1-128 printable characters without spaces,
  duplicates dropped, `openid` and `email` always added when missing (so `[]`
  asks for those two only), refused with a fixed text naming only the field.
  Without it the gateway asks for `openid`, `email`, `profile`,
  `https://www.googleapis.com/auth/calendar.readonly`,
  `https://www.googleapis.com/auth/drive` (full Drive, for the Drive upload,
  Task-1713; it covers the Drive reads),
  `https://www.googleapis.com/auth/gmail.modify` and
  `https://www.googleapis.com/auth/meetings.space.readonly`, in that order. The
  Google client needs the redirect URI `<publicOrigin>/auth/google/callback` and
  every scope asked for on its consent screen. An optional
  `"coder": {"googleClientId": "<Coder's Google client id>", "automaticApproval": true}`
  (Task-1410 PR2) turns on zero-click enrollment ("Zero-click enrollment" under
  Client mode): `googleClientId` is the OAuth client Coder signs its users in
  with, not the page's; `automaticApproval` is a required boolean, `false`
  keeping the id while browser approval stays the only way. No other key is
  taken (a Coder API token, for one, is refused), and the section is refused
  unless `oidc.issuer` is exactly `https://accounts.google.com`, since the users
  a proof finds or creates are Google identities. An optional
  `"pandeck": {"coderUrl": "https://<coder>", "token": "<Coder API token>", "templateId": "<template UUID>", "appSlug": "<coder_app slug>"}`
  (AISYS-18) turns on Open Pandeck ("Open Pandeck" below): all four keys and no
  other, `coderUrl` an `https` origin without a path, `templateId` a UUID and
  `appSlug` a lowercase Coder slug that is not a number (Coder reads `3000` or
  `443s` as a port), each refused with a fixed text naming only the field. The
  template needs a default for every parameter, an app of that slug with
  `subdomain = true` and a health check, and the deployment a wildcard app host.

  Open Pandeck requires Coder 2.37.0 or later for the `email:` user filter.

  **Open Pandeck trust and rollout.** The edge holds a Coder token with write
  access on behalf of admitted users. Anyone who controls the edge can act with
  that token's permissions. Keep it in the protected UI config, separate from
  the `coder` sign-in section. It goes only to `coderUrl`. It grants no model
  access.

  - Before enabling, verify the service role can find users by email, list all
    their workspaces (check a known one), read the app host and create and start
    workspaces for them. Limit its scope to the intended users. Confirm the
    approved template, app health check and model account path. Check that
    workspace owners can start without manually linking an external account.
    Verify that Coder limits access to the personal app to its owner.
  - Add `pandeck` and restart the edge. With an authorized test user, open
    Pandeck, check the owner and template, get a model reply in a new chat
    without Jira or Slack, then check reuse and restart under the same id.
  - Keep `templateId` stable across template version updates. Plan a migration
    before switching ids. An old `pandeck` workspace will no longer match but
    still occupies the name (`pandeck_name_taken`). Preserve the user's data.
  - Track token expiry. To rotate, replace the token in the protected config,
    restart the edge, verify access and revoke the old token. To disable, remove
    `pandeck`, restart and revoke the dedicated token. This leaves existing
    workspaces intact.

- **Allow rule.** Admitted only when `email_verified` is the boolean `true`,
  `email` is a string whose lowercased address is in `emails` or whose domain is
  in `emailDomains`, and every `claims` entry equals that top-level claim
  exactly. A rule without emails and domains refuses to start. The rule runs
  before the registry sees the identity.
- **OIDC.** Authorization code with PKCE S256, `state` and `nonce`,
  `scope=openid email`, the client secret posted when discovery lists
  `client_secret_post` (Google refuses basic auth's form-encoded client id),
  else basic, on `oauth4webapi` 3.8.8 (exact in the catalog, imported only under
  `gatewayWeb/`). Discovery is cached for an hour, every provider call bounded
  at 10 s. The library checks state, `iss`, `aud`, `azp`, `exp` (30 s
  tolerance), the presence and type of `iat` and `sub`, the nonce and that an ID
  token came; the gateway adds the ID token's signature, an `iat` more than 30 s
  ahead and the allow rule above. Discovery must name exactly the configured
  `issuer` (the same string, no added slash), and the authorization, token and
  key-set endpoints it names must be `https`; anything else fails the sign-in as
  `discovery` before any redirect. The signature is checked against the
  discovered `jwks_uri` (`validateApplicationLevelSignature`). The gateway owns
  the key-set cache, and it is the only one (the library's own never answers): a
  set is read within 10 s and 64 KiB and kept only if it is a JSON key set (JSON
  media type, an object, `keys` a list of objects), so a maintenance page
  answering 200 never replaces it. A kept set serves for 5 minutes; a `kid` it
  lacks asks once for a newer one. One fetch is in flight per issuer, shared by
  every waiting callback, and the network is asked at most once a minute,
  whether the last fetch succeeded or failed. A failed or refused fetch keeps
  the last good set, which keeps its age; without one the sign-in fails as
  `keys`. A rotated key is therefore found at most a minute after the last
  fetch, and a `kid` the set lacks costs at most one fetch a minute however many
  callbacks carry it, and then fails as `signature`. `oidcTestOptions` (HTTP
  endpoints, a stub fetch) is reachable only through `startGatewayWeb`, never
  from the file.
- **Users.** Keyed by issuer plus subject; the email (lowercased) and the label
  are attributes. The first admitted sign-in of an identity creates a user with
  an opaque id (`u_` and 16 random characters, label = email); a later one
  updates the email (and a label that was the old email). An operator maps an
  existing user, such as a pilot's, with
  `gateway:admin user claim <id> --email <addr> [--ttl-minutes <n>]`: for a user
  without an identity only, used up by the first admitted sign-in with that
  email within its TTL (60 minutes unless given, at most 1,440), replacing an
  earlier claim on that user or email. All of it is one `clients.json` change
  under its lock; files of older builds load unchanged (`claims` absent is
  empty). Zero-click enrollment finds or creates users the same way, without a
  sign-in, but leaves a claim to the page's sign-in; a user it created is an
  ordinary user, and signing in later reaches it.
- **Sessions.** In memory: an edge restart signs everyone out. The cookie
  `__Host-pgw_session` (32 random bytes, kept as its SHA-256; `HttpOnly`,
  `Secure`, `SameSite=Lax`, `Path=/`) lasts 2 h idle and 12 h in all; the table
  holds 1,024 sessions and 16 per user (the oldest dropped). A sign-in waits at
  most 10 minutes, one of at most 256, under its random `state` and bound to the
  browser by `__Host-pgw_signin`; any callback naming the state uses it up.
  `POST /auth/logout` ends the session on the server. Each session has a random
  actor id (never the cookie or its hash) and is the actor of the logins it
  starts. Every way a session leaves the table (sign-out, idle or absolute
  expiry, the 17th session of a user) cancels its running logins; expired
  sessions are swept on every request and every 60 s, so their logins end within
  a minute without a browser request, and they cannot commit even before that.
- **Routes.** `GET /` (the page) and `GET /assets/<file>` (only files found at
  start; no path from a request reaches the filesystem); `GET /auth/login` and
  `GET /auth/callback`, which answers `303 /` with the session or
  `303 /?signin=denied|expired|failed|busy`; `GET /api/me` answers
  `{userId, email, label}` from the session only, or
  `401 {"error": "signed_out"}`, or `503 {"error": "unavailable"}`. Every
  non-GET/HEAD needs `Origin` equal to `publicOrigin` and `x-gateway-ui: 1`,
  else `403 {"error": "forbidden"}`; bodies above 1 KiB are refused (16 KiB on
  `/api/logins/input`, for Claude's pasted code), the limit chosen from the
  method and path before a byte is read. Every answer carries
  `Content-Security-Policy: default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`,
  `nosniff` and `no-referrer`. The listener allows 64 connections, a 10 s
  handshake, 5 s for headers and 10 s of socket inactivity. Each request's body
  must also end within 5 s of its headers: a timer armed per request (so per
  keep-alive message) destroys the socket, and a body-less request (no
  `Transfer-Encoding`, `Content-Length` absent or exactly `0`) is complete on
  arrival, so a slow answer to a GET is never cut and its connection stays open.
  Every other framing, a chunked GET included, is bodied. The body-less rule
  cannot be `req.complete` alone: Bun leaves it false on an unread body-less
  request until the answer finishes. A client gets about 10 s for headers and
  body together, a client that sends its headers fast 5 s for the body. Only an
  admitted `/mcp-transfer/` PUT lifts that timer, up to the 300 s request bound,
  which no other request reaches. A `/mcp-transfer/` download GET is body-less
  and never lifts it: its response is bounded by the writer's 120 s and the 10 s
  socket inactivity (Task-1714). An answer sent before its request's body ended
  carries `Connection: close`, and the socket is destroyed when the answer
  finishes unless the body has ended; `/mcp` and `/mcp-transfer/` keep their 1 s
  grace, so a 413 stays readable. `/api/integrations/atlassian/set` takes 4 KiB
  (a valid credential exceeds 1 KiB once JSON-escaped). While an
  `/api/integrations/*` route's adapter runs (a set: Atlassian's 15 s check,
  then the vault's 10 s write) its socket idles up to 30 s; the 10 s bound is
  back before the response, so keep-alive handling is as for every route. The
  wire shapes are `app/shared/gatewayUi.ts`.
- **Accounts and logins** (Task-1402 B2). Behind the session (else
  `401 {"error": "signed_out"}`), the user and the actor only from it:
  `GET /api/accounts` → `{accounts: [{id, provider, name, needsLogin}]}`, plus
  the user's compatible accounts (below);
  `POST /api/accounts/remove {accountId}` → 204, which does what
  `accounts.remove` does, for either kind;
  `POST /api/logins/start {kind, accountId?, name?}` → `{loginId, accountId}`;
  `POST /api/logins/input {loginId, text}` and
  `POST /api/logins/cancel {loginId}` → 204;
  `GET /api/logins/read?login=<id>&cursor=<n>` →
  `{state, reason?, output, cursor, device?}`, the output from `cursor` on and a
  ChatGPT login's `device` once both its link and code are known. Refusals:
  `404 unknown_account` (not the user's), `404 unknown_login` (not this
  session's, or finished over 2 minutes ago, or past the 64 kept),
  `503 login_unavailable`, `400 bad_request`, `503 unavailable` (the registry).
  The routes call the same user-scoped seam as `gateway-client/1.0`, through a
  `GatewayWebAccounts` adapter in `gatewayEdge.ts` (`gatewayWeb/accounts.ts`),
  so take-over, slots and cleanup are the client protocol's (Client mode,
  Logins). The browser never gets a driver's or the vault's error text: a
  finished login carries only a reason, `failed`, `timed_out`, `superseded`,
  `unavailable` or `session_ended`, which the page turns into its own text. The
  page polls a login's read about once a second while its dialog is open and the
  login is not finished; it starts a login only on a click (Add or Log in),
  renders it in B1's `AccountLoginDialogView` and asks before Remove. Its Cancel
  shows "Cancelling…", and the dialog closes once that login ended cancelled; a
  login ended elsewhere keeps its notice.
- **OpenAI-compatible accounts** (Task-1617). The Accounts card on every gateway
  page also lists, adds, edits and removes the session user's edge-owned
  compatible accounts (Client mode, "OpenAI-compatible accounts"); per user
  only, no admin view.
  - `GET /api/accounts` lists each as
    `{id, provider: "openai-compatible", name, endpoint: {baseUrl, apiKeyConfigured, thinkingFormat, models: [{id, name, contextWindow}], revision}}`,
    never a key. The answer is rebuilt by the shared decoder: an entry with any
    other member fails the whole list `503 unavailable`.
  - `POST /api/accounts/compat/save {accountId?, name?, baseUrl?, apiKey?, clearApiKey?, thinkingFormat?}`
    → `{accountId}`; the key is never answered. Its body cap is 24 KiB, sized
    for the page's own `JSON.stringify` of the longest fields fully escaped. The
    page decoder checks exact members and types only (text at most 8192
    characters, id at most 128), so a `userId`, `models` or unknown member is
    `400 bad_request` before the edge is asked. The adapter then runs the same
    `decodeCompatSave` as `compat.save` and the same operation: a create needs
    `name` and an edit cannot rename; the URL and key rules, the 16-account
    limit, "a new URL clears the models" and "a new origin drops the key unless
    one is set" are the client protocol's. Refusals: `400` `bad_request`,
    `compat_invalid_url`, `compat_invalid_key`; `404 unknown_account`; `409`
    `compat_stale`, `integration_busy`, `limit_reached`; `503` `vault_locked`,
    `vault_unavailable`, `unavailable`. No rename, enable switch or model list
    here; models come from Discover models below or a client's Settings Test.
  - The save runs under the integration routes' 27 s page wait. A keyed save
    waits for the user's save lane, then the vault's read (up to 20 s) and write
    (up to 10 s), so it can outlive that wait; `503 vault_unavailable` then
    means not confirmed, and the save may still land, once. The page shows the
    fixed "may still complete" text, closes the add form and adds "Reload the
    page before adding it again.", reloads the list once, and never sends the
    save again or reads an unchanged list as a failure.
    - **Discover models** (Task-1617 PR2).
      `POST /api/accounts/compat/test {accountId}` → `{models: n}`, the number
      of models stored. The body cap is the page's 1 KiB default and the decoder
      takes exactly `accountId` (an id of at most 128 characters), else
      `400 bad_request`. The edge reads the account's key, asks the endpoint
      once ("Page model discovery" under "Credentials") and, for a clean, valid
      list, saves it through the same save operation with `models.forRevision`
      set to the revision it read, so every 1.9+ client gets it as the usual
      `accounts.changed` push. One discovery per user at a time; a second
      answers `integration_busy`.

    | Status | Codes                                                                                                |
    | ------ | ---------------------------------------------------------------------------------------------------- |
    | 200    | `{models}`                                                                                           |
    | 400    | `bad_request`, `compat_invalid_url` (no or bad base URL)                                             |
    | 404    | `unknown_account`                                                                                    |
    | 409    | `compat_stale` (edited during discovery), `integration_busy`                                         |
    | 422    | `compat_rejected` (401/403), `compat_invalid_models`, `compat_credential_echo`, `compat_key_missing` |
    | 502    | `compat_unreachable`, `compat_tls`, `compat_not_found` (404/405), `compat_failed`, `compat_timeout`  |
    | 503    | `vault_locked`, `vault_unavailable`, `unavailable`                                                   |

    The endpoint's verdict is never answered as 401 or 403, so the page never
    reads it as its own session ending. The route waits up to 40 s, above the 15
    s endpoint deadline plus the 20 s vault read; past it the answer is
    `503 vault_unavailable` (not confirmed: a save already queued may still
    land, once) and the discovery is aborted. A client that closes the request
    aborts it too. Each request gets exactly one outcome; a later settle adds no
    answer or log line. Abort is checked before the key read, before the
    endpoint call and before the save; a save already queued is not withdrawn.

  - The page's row menu offers Discover models, disabled without a base URL or
    while another discovery on the page runs. While it runs, the row says
    "Discovering models…"; success shows "Discovered N models. This checks the
    model list, not a chat." on the row, and a refusal its fixed text in the
    row's error note (`compat_rejected` uses the keyless wording when the row
    had no key at request time; an unknown code the generic text). The result
    stays until the next action on that row. Every answer reloads the list once,
    except `unknown_account`: the row then stays with its text until the page or
    another action reloads. Nothing retries by itself.
  - One log line per save,
    `ui accounts: compat <create|edit> <ok|refused (<code>)|unanswered|failed>[ account=<id>] user=<id>`,
    the account id only when it has the profile-id shape; never the URL, name,
    key or body. Removal logs nothing, as before. One line per discovery,
    `ui accounts: compat discover <ok|refused (<code>)|unanswered|cancelled|failed>[ account=<id>] user=<id>`,
    with the same account-id rule and never the URL, key, status or body.
  - The page sends the key only in this body. Its password field is emptied when
    the save is pressed, before the answer, and never filled again. It checks a
    URL and a key with `openAiCompatibleValidation.ts` first and shows fixed
    text per refusal, never the gateway's.
  - The gateway calls the endpoint, so it must be reachable from the gateway's
    host; the page says so on every add and edit. The gateway reaches what its
    host reaches and Pandeck adds no address restriction: a loopback URL means
    the edge's own host, LAN or VPN addresses work where that host routes to
    them, and an `http` URL carries the key unencrypted between edge and
    endpoint, as in local mode. Example: a company LLM gateway reachable only
    from the company's devbox network works from an edge on that network. A
    cloud edge outside it needs DNS for the LLM gateway's name or a route to its
    address (for example a VPN such as NetBird) first; that is an operator
    prerequisite outside Pandeck, and until it is met the account is saved but
    its requests fail and its discovery answers `compat_unreachable`.
- **Atlassian credential, clients and MCP tokens** (Task-1405). Behind the
  session, the user only from it (a body `userId` is ignored), over the same
  seam as `gateway-client/1.0`, through the `GatewayWebIntegrations` and
  `GatewayWebClients` adapters in `gatewayEdge.ts`
  (`gatewayWeb/integrations.ts`, `gatewayWeb/clients.ts`). For integration
  routes that wait on the vault, the page caps the whole adapter wait at 27 s
  under the 30 s socket idle bound. OAuth callbacks other than Atlassian get 35
  s under a 40 s socket bound. Atlassian status and callback have their own
  bounds below; the GitHub repository check has the vault's own call budget. A
  page deadline answers `503 {error: "vault_unavailable"}` or the callback's
  existing unavailable redirect. It does not withdraw the operation. A save,
  remove or sign-in that answers unavailable may still complete. Reload the page
  to check the stored result; a reload before the operation settles can still
  show the old record. In process, a timed-out change keeps its mutation slot
  until the operation settles, including its write and seal.
  - `GET /api/integrations/atlassian` →
    `{connected, kind?, connectWith, site?, email?, problem?, preset?}` with
    `kind` (`token` or `oauth`) whenever a record is stored, `connectWith`
    `oauth` where the config names `atlassian.clientId` (else `token`), and
    `problem` one of `vault_locked`, `vault_unavailable`, `invalid`, `rejected`
    (Atlassian refused an OAuth record's refresh; use Sign in with Atlassian
    again); no live check. `UserOperations.atlassianStatus` waits up to 35 s for
    the vault read in either topology, below the 40 s socket idle bound. If that
    wait expires the page answers `problem: "vault_unavailable"`; any refresh in
    progress continues in the vault. `preset` (`{site?, email?}`) is what the
    config's `atlassian` fixes, and in it the signed-in user's email; it is on
    every answer of this route and of a set. A set uses the preset's values
    whatever the request says, and a preset bound to the sign-in for a user with
    no email answers `503 unavailable`. The page shows no field for a preset
    value. `POST /api/integrations/atlassian/set {site, email, token}` checks
    with Atlassian (15 s from the check's start) then stores, as
    `integrations.set` does, →
    `{connected: true, kind: "token", connectWith: "token", site, email, displayName?, preset?}`;
    `POST /api/integrations/atlassian/clear` → 204 on success, or
    `503 vault_unavailable` if the page stops waiting. A clear queued behind a
    grant still runs when the record lane reaches it. While a set, clear or
    sign-in callback's connect of the user's Atlassian credential runs (from
    this page, another tab or a client), another of them is refused
    `409 integration_busy` (a callback: `?atlassian=busy`) and changes nothing;
    the page itself never sends one while its own is pending. Each integration
    has its own slot: a running Slack connect never makes an Atlassian change
    busy, nor the other way round. The token is write-only: no answer carries
    it. Refusals: `400 integration_invalid`, `422 integration_rejected`,
    `502 integration_unreachable`,
    `503 vault_locked|vault_unavailable|tools_unavailable`,
    `409 integration_busy`, and where `connectWith` is `oauth`
    `409 integration_sign_in_required` before anything else: such a page shows
    no token form, and an API-token record stored earlier keeps working,
    labelled "API token", until a sign-in replaces it or a clear removes it.
  - **Atlassian sign-in** (Task-1411), only where the config names
    `atlassian.clientId` (else both routes are `404`):
    `POST /api/integrations/atlassian/connect {}` behind the session and the
    mutation gate → `{authorizeUrl}`, Atlassian's
    `https://auth.atlassian.com/authorize` with `audience=api.atlassian.com`,
    the client id, the scopes,
    `redirect_uri=<publicOrigin>/auth/atlassian/callback`, a fresh `state` (32
    random bytes), `response_type=code` and `prompt=consent` (no PKCE: the vault
    exchanges with its secret). The answer sets `__Host-pgw_atlassian`
    (attributes as the session cookie, 10 minutes); the state waits at most 10
    minutes, one of at most 256 (else `503 unavailable`), bound to that cookie
    and to the session's user. The state is in that `authorizeUrl` and nowhere
    else: no cookie, log line, refusal or redirect carries it.
    `GET /auth/atlassian/callback` takes the state first (one use, whatever
    follows), then needs the session (else `signed_out`), an unexpired entry
    (`expired`), the same cookie and user (`failed`), no `error` parameter
    (`access_denied` is `denied`, any other `failed`, its text never read) and a
    printable `code` of at most 8,192 characters (`failed`; Atlassian's grows
    with the scopes granted, 2,581 for the 29-scope list). Only then does the
    code go, with the same redirect URI and the preset `site` if any, to the
    vault's connect (`UserOperations.connectAtlassian`, one per user at a time
    with set and clear). The edge waits up to 45 s for the vault in either
    topology, below the 50 s socket idle bound. The 10 s idle bound is back
    before the answer. It answers `303 /` on success, else
    `303 /?atlassian=<code>` with `code` one of `rejected`, `unreachable`,
    `site_missing`, `site_ambiguous`, `not_configured`, `vault_locked`,
    `vault_unavailable`, `busy`, `tools_unavailable`, `signed_out`, `expired`,
    `failed`, `denied`; both clear the cookie and say `no-store`. Log lines are
    `ui atlassian connect: started|ok user=<id>`, `refused, busy user=<id>` and
    `failed (<code>|state)[ user=<id>]`. The page reads `?atlassian=` once at
    load and removes it from the address; an unknown value is ignored, never
    shown. Signed in, the Jira section shows the code's fixed text until the
    user acts; signed out, only `signed_out` shows, on the sign-in card. Success
    is silent. Pending sign-ins are in memory, so an edge restart between start
    and callback answers `failed` or `expired`, and the user starts again.
  - **Slack sign-in** (Task-1453), the same flow with its own pending table,
    cookie and codes, so an Atlassian state never completes a Slack callback or
    the other way round. `GET /api/integrations/slack` →
    `{offered, paste?, connected, teamName?, problem?}`: `offered` is whether
    the config names `slack.clientId` or sets `slack.userTokens` (if neither,
    the answer is `{offered: false, connected: false}` without a vault or tools
    call, and every other Slack route is `404`); `paste: true` with
    `slack.userTokens` ("Slack user token" below), where the status reads the
    `slack-token` record and `rejected` is not answered; `problem` one of
    `vault_locked`, `vault_unavailable`, `invalid` (the vault's access view did
    not decode), `rejected` (Slack refused the vault's refresh). `teamName` is
    the workspace's name as the vault holds it, answered only when it passes
    `isGatewayUiDisplayText` (1-256 UTF-16 units, not only whitespace, no
    control, format, surrogate, private-use or unassigned character, no line or
    paragraph separator), which the page's decoder applies again; never a token.
    Reading the status may refresh the token in the vault.
    `POST /api/integrations/slack/clear` → 204 (log line
    `ui integration slack: cleared user=<id>`), refused as the Atlassian clear.
    `POST /api/integrations/slack/connect {}` → `{authorizeUrl}`, Slack's
    `https://slack.com/oauth/v2/authorize` with `client_id`, `user_scope` (the
    scopes comma-joined), `redirect_uri=<publicOrigin>/auth/slack/callback`, a
    fresh `state` and, with `slack.teamId`, `team`; the cookie is
    `__Host-pgw_slack`, the table, bounds and state rule as Atlassian's.
    `GET /auth/slack/callback` checks as Atlassian's does, then hands the code,
    the same redirect URI and the configured `teamId` as `team` to the vault's
    connect (`UserOperations.connectSlack`). It answers `303 /` on success, else
    `303 /?slack=<code>` with `code` one of `rejected`, `unreachable`,
    `team_mismatch` (the grant is for another workspace than `slack.teamId`),
    `not_configured`, `vault_locked`, `vault_unavailable`, `busy`,
    `tools_unavailable`, `signed_out`, `expired`, `failed`, `denied`. Log lines
    are `ui slack connect: started|ok user=<id>`, `refused, busy user=<id>` and
    `failed (<code>|state)[ user=<id>]`; no workspace name, Slack text, code or
    state. The page reads `?slack=` once, independently of `?atlassian=`, and
    shows it in the Slack section (signed out, only `signed_out`, on the sign-in
    card); a connected record reads "Connected to <workspace>" or "Connected to
    your Slack workspace", and Disconnect asks first.
  - **Slack user token** (Task-1620), only with `slack.userTokens: true`. Off,
    `POST /api/integrations/slack/token` answers a signed-in page `404` before
    the body is parsed or the vault is asked; on, the sign-in routes (`connect`,
    `/auth/slack/callback`) are `404` and the status says `paste: true`.
    `POST /api/integrations/slack/token {token}` takes exactly that one member,
    a non-empty string of at most 300 characters
    (`decodeGatewayUiSlackTokenSetRequest`); anything else is `400 bad_request`
    with no call. The route judges no token's shape: it hands the token
    unchanged, with `slack.teamId` as the workspace when set, to
    `UserOperations.setSlackToken`, which checks it ("Pasted Slack user tokens"
    under Credentials) in the user's Slack writer slot and answers
    `{offered: true, paste: true, connected: true, teamName?}`, rebuilt by the
    shared decoder. Refusals: `integration_invalid` 400 (not an `xoxp-` token,
    or Slack named no valid identity), `integration_rejected` 422,
    `integration_team_mismatch` 422, `integration_unreachable` 502,
    `integration_busy` 409, `vault_locked`, `vault_unavailable`,
    `vault_unsealed` and `integration_not_configured` 503, anything else
    `503 unavailable`. Log lines are
    `ui integration slack: token set ok|refused (<code>)|failed user=<id>`; no
    token, workspace or Slack text. `POST /api/integrations/slack/clear` deletes
    the `slack-token` record as above. The page shows a password field (never
    filled back, emptied as it is sent), "Connected to <workspace>" with Replace
    token and Remove (asking first), and a fixed text per refusal.
  - **GitHub sign-in** (Task-1445), the same flow with its own pending table,
    cookie and codes, so no other provider's state completes a GitHub callback
    or the other way round. `GET /api/integrations/github` →
    `{offered, connected, login?, problem?}`: `offered` is whether the config
    names `github.clientId` (if not, the answer is
    `{offered: false, connected: false}` without a vault call, and every other
    GitHub route is `404`); `problem` one of `vault_locked`,
    `vault_unavailable`, `invalid` (the vault's view did not decode), `rejected`
    (GitHub refused the vault's refresh). `login` is the GitHub login as the
    vault holds it, answered only when it passes `isGatewayUiGithubLogin` (1-39
    of `A-Za-z0-9-`); never a token. Reading the status may refresh the token in
    the vault. `POST /api/integrations/github/clear` → 204 (log line
    `ui integration github: cleared user=<id>`), refused as the Atlassian clear.
    It deletes only the vault's record: the App stays authorized under GitHub
    Settings → Applications → Authorized GitHub Apps until the user revokes it
    there, which the page's Disconnect dialog says.
    `POST /api/integrations/github/connect {}` → `{authorizeUrl}`, GitHub's
    `https://github.com/login/oauth/authorize` with exactly `client_id`,
    `redirect_uri=<publicOrigin>/auth/github/callback` and a fresh `state` (no
    scope and no PKCE: the App's permissions decide, and the vault exchanges the
    code with the App's secret); the cookie is `__Host-pgw_github`, the table,
    bounds and state rule as Atlassian's. `GET /auth/github/callback` checks as
    Atlassian's does, then hands the code and the same redirect URI to the
    vault's connect (`UserOperations.connectGithub`). It answers `303 /` on
    success, else `303 /?github=<code>` with `code` one of `rejected`,
    `unreachable`, `not_configured` (the vault has no GitHub App),
    `vault_locked`, `vault_unavailable`, `busy`, `signed_out`, `expired`,
    `failed`, `denied`. Log lines are `ui github connect: started|ok user=<id>`,
    `refused, busy user=<id>` and `failed (<code>|state)[ user=<id>]`.
    `POST /api/integrations/github/check {owner, repo}` asks the vault's
    `github.token` for the session user and that repository (`createGithubCheck`
    in `gateway/userOperations.ts`, outside the per-user writer slot so a
    Disconnect during a check reaches the vault's fence, one check per user at a
    time). The body is exactly those two strings, `owner` a GitHub login and
    `repo` 1-100 of `A-Za-z0-9._-` other than `.` and `..`
    (`isGatewayUiGithubRepoName`); anything else, an `access`, `token` or
    `userId` member included, is `400 bad_request` without a vault call, and a
    body over the listener's `MAX_BODY_BYTES` is `413` before routing. The
    socket waits up to the connect bound (40 s), since the remote `github.token`
    bound is 30 s. The edge drops the token at once and answers
    `200 {repository: "<owner>/<repo>", expiresAt}` (epoch ms); the token never
    reaches an answer, log line, record or state file. Refusals:

    | Vault answer             | HTTP | Body `error`                   |
    | ------------------------ | ---- | ------------------------------ |
    | `absent`                 | 409  | `integration_sign_in_required` |
    | `denied`                 | 403  | `integration_denied`           |
    | `rejected`               | 422  | `integration_rejected`         |
    | `invalid`                | 400  | `integration_invalid`          |
    | `locked`                 | 503  | `vault_locked`                 |
    | `unavailable`            | 503  | `vault_unavailable`            |
    | a second check in flight | 409  | `integration_busy`             |
    | anything else thrown     | 503  | `unavailable`                  |

    `denied` is GitHub not granting this user, or the App, that repository (the
    user cannot pull it, or the App is not installed on it). Log lines are
    `ui integration github: check ok user=<id>`,
    `ui integration github: check refused (<code>) user=<id>` and
    `ui integration github: check failed user=<id>`; no owner, repository,
    expiry or GitHub text. The page reads `?github=` once, independently of the
    other codes, and shows it in the GitHub section (signed out, only
    `signed_out`, on the sign-in card); a connected record reads "Connected as
    <login>" or "Connected as your GitHub account", Disconnect asks first, and
    "Check repository access" shows "Read access to <owner>/<repo> works; token
    valid until HH:MM" (local time) or a fixed text per refusal. With the
    personal-token switch on, the status also carries `patProblem: "other_user"`
    when a stored personal access token belongs to another GitHub id than the
    connection's; the connected row says so.

  - **GitHub personal access token** (Task-1566), only with the UI config's
    top-level `githubPersonalTokens: true` (a boolean; absent is `false`; read
    once at edge start, so a change needs an edge restart). Off, every route
    under `/api/integrations/github-pat` answers a signed-in page `404` before
    the body is parsed or the vault is asked (signed out it is `401`, as every
    integration route); on, the routes work with or without `github.clientId`.
    `GET /api/integrations/github-pat` →
    `{configured, login?, tokenKind?, addedAt?, problem?}`, never the token;
    `POST /api/integrations/github-pat/set {token}` (exactly that member, a
    string of 1-300 characters, else `400 bad_request` with no call) → the same
    shape; `POST /api/integrations/github-pat/check` → the same shape after the
    identity rule and then, only with the identity proven, one `GET /user` with
    the token (another id, a connection needing reconnecting or a vault refusal
    answers with no request); `POST /api/integrations/github-pat/clear` → 204. A
    set checks the token's shape first (`ghp_` + 36-251 alphanumerics or
    `github_pat_` + 22-240 of `A-Za-z0-9_`; anything else is
    `integration_invalid` with no network call), then
    `GET https://api.github.com/user` (8 s, 64 KiB, no redirect; 401 is
    `integration_rejected`, anything else not a login and positive id
    `integration_unreachable`), then applies the identity proof rule (PD7) to
    the user's GitHub connection: stored only when the connection is `absent` or
    its view names the same `githubUserId`. Another id is
    `409 github_pat_other_user`; a connection that exists but cannot name its id
    (`rejected`, or a view without `githubUserId`) is
    `409 github_identity_unproven`; `locked` and `unavailable` are
    `vault_locked` and `vault_unavailable`. A write the vault cannot seal is
    `503 vault_unsealed`. The status applies the same rule to the stored record
    (`problem` `other_user` or `identity_unproven`); a check adds `rejected`
    (GitHub answered 401) or `other_user` (the token's owner changed), and a
    check GitHub cannot answer is `502 integration_unreachable`. A set, check or
    clear shares the user's GitHub writer slot with the connection's connect and
    clear (`integration_busy`); the plain status never waits. Log lines are
    `ui integration github-pat: set|check|clear ok|refused (<code>)|failed user=<id>`.
    The page's GitHub section shows a "Personal access token" part whenever the
    status route answers, also without "Connect GitHub": a password field
    emptied as soon as the token is sent, then the owner's login, kind and date
    with Check, Replace and Remove (asking first), and a fixed text per problem
    and refusal.

  - **Google connection** (Task-1573), the same flow with its own pending table,
    cookie and codes, so no other provider's state completes a Google callback
    or the other way round. `GET /api/integrations/google` →
    `{offered, connected, email?, granted?, problem?}`: `offered` is whether the
    config names `google.clientId` (if not, the answer is
    `{offered: false, connected: false}` without a vault call, and every other
    Google route is `404`); `problem` one of `vault_locked`,
    `vault_unavailable`, `invalid` (the vault's view did not decode), `rejected`
    (Google refused the vault's refresh). `email` is the connected account's
    address as the vault holds it, answered only when it passes
    `isGatewayUiDisplayText`. `granted` lists the areas the record's GRANTED
    scope covers (`gatewayUiGoogleAreas`, never the requested list), in the
    order `gmail` (`gmail.modify` or `gmail.readonly`), `drive` (`drive` or
    `drive.readonly`), `calendar` (`calendar.readonly`) and `meet`
    (`meetings.space.readonly`), each the full
    `https://www.googleapis.com/auth/…` name; any other scope counts for none.
    The scope string itself and every token stay on the edge. Reading the status
    may refresh the token in the vault. `POST /api/integrations/google/clear` →
    204 (log line `ui integration google: cleared user=<id>`), refused as the
    Atlassian clear. It deletes only the vault's record and revokes nothing: the
    grant stays under the user's Google account until they remove it there,
    which the page's Disconnect dialog says.
    `POST /api/integrations/google/connect {}` → `{authorizeUrl}`, Google's
    `https://accounts.google.com/o/oauth2/v2/auth` with `client_id`,
    `redirect_uri=<publicOrigin>/auth/google/callback`, `response_type=code`,
    `scope` (the scopes space-joined), `access_type=offline`, `prompt=consent`
    (so Google hands the vault a refresh token on every connect),
    `include_granted_scopes=true`, a fresh `state` and, only for a user signed
    in to the page with issuer `https://accounts.google.com`, `login_hint` set
    to their Google `sub` (never an email); the cookie is `__Host-pgw_google`,
    the table, bounds and state rule as Atlassian's. `GET /auth/google/callback`
    checks as Atlassian's does, then hands the code and the same redirect URI to
    the vault's connect (`UserOperations.connectGoogle`), which adds the
    registry user's Google `sub` as `subject` only when that user signed in with
    Google's issuer; nothing in the request can name a subject. It answers
    `303 /` on success, else `303 /?google=<code>` with `code` one of
    `account_mismatch` (the grant is for another Google account than the page's
    sign-in), `not_configured` (the vault has no Google client), `unavailable`
    (Google unreachable, the vault locked or unavailable; the result is unknown,
    since a connect the edge stopped waiting for may still finish in the vault
    and store its record, so the page asks the user to reload and check the
    status), `signed_out`, `expired`, `failed` (Google or the vault refused it,
    a busy record, anything else) or `denied`. Log lines are
    `ui google connect: started|ok user=<id>`, `refused, busy user=<id>` and
    `failed (<code>|state)[ user=<id>]`; no email, scope, Google text, code or
    state. The page reads `?google=` once, independently of the other codes, and
    shows it in the Google section (signed out, only `signed_out`, on the
    sign-in card); a connected record reads "Connected as <email>" or "Connected
    as your Google account" with "Granted: …" and, for a partial grant, "Not
    granted: …. Connect again to grant them.", and Disconnect asks first.

  - **Forgejo token** (Task-1607), only with the UI config's `forgejo.baseUrl`
    (read once at edge start). Without it every route under
    `/api/integrations/forgejo` answers a signed-in page `404` before the body
    is parsed or the vault is asked. `GET /api/integrations/forgejo` →
    `{baseUrl, configured, login?, addedAt?, problem?}`, never the token;
    `POST /api/integrations/forgejo/set {token}` (exactly that member, 1-300
    characters, else `400 bad_request` with no call) → the same shape;
    `POST /api/integrations/forgejo/check` → the same shape after one
    `GET /api/v1/user` with the stored token on the configured instance;
    `POST /api/integrations/forgejo/clear` → 204. A set checks the token's shape
    first (`integration_invalid`, no network call), then asks `/user` on the
    configured instance (`forgejoTokenUser`: 8 s, 64 KiB, no redirect; 401 is
    `422 integration_rejected`, anything else that is not a login and positive
    id `502 integration_unreachable`) and stores the sealed `forgejo` record
    `{baseUrl, login, forgejoUserId, token, addedAt}`. The status reads the
    record without sending it: a record that does not decode, or names another
    instance than the configured one, has `problem: "reconnect"` and is never
    sent anywhere; a check adds `rejected` (Forgejo answered 401). `locked` and
    `unavailable` are `vault_locked` and `vault_unavailable`. A set, check or
    clear runs one at a time per user (`integration_busy`), and a set the vault
    cannot seal is `503 vault_unsealed`; the plain status never waits. Log lines
    are
    `ui integration forgejo: set|check|clear ok|refused (<code>)|failed user=<id>`.
    The page's Forgejo section (`GatewayForgejo.tsx`) names the instance, then
    either an add form (a password field emptied as soon as the token is sent)
    or the owner's login and date with Check, Replace and Remove (asking first),
    and a fixed text per problem and refusal. A Check's `rejected` stays on the
    row until the token changes.

  - **Coder** (Task-1695). Without `coderWorkspaces.url`, the signed-in routes
    under `/api/integrations/coder` and `/api/coder` return 404 before body
    parsing or vault access. Both use the session user, and every POST needs the
    page's `Origin` and `x-gateway-ui: 1`.

    `GET /api/integrations/coder` projects the connection status without the
    token. `POST /api/integrations/coder/set {token}` checks `/users/me` and
    seals the `coder` record
    `{kind: "coder-token", v: 1, deploymentUrl, coderUserId, username, token, addedAt}`.
    `POST /api/integrations/coder/check` probes the stored token and compares
    the user ID without rebinding. `POST /api/integrations/coder/clear` removes
    the record and answers 204. Set, check and clear serialize per user. No
    token is echoed or logged.

    The workspace routes under `/api/coder` are:

    | Method | Suffix                                                                                             | Body when used                  |
    | ------ | -------------------------------------------------------------------------------------------------- | ------------------------------- |
    | GET    | `/workspaces`, `/workspaces/:id`, `/templates`, `/templates/:id/versions`, `/versions/:id/presets` | None                            |
    | POST   | `/workspaces/:id/config`                                                                           | `{versionId?, changes?}` (read) |
    | POST   | `/versions/:id/form`                                                                               | `{presetId?, choices?}` (read)  |
    | POST   | `/workspaces/:id/start`                                                                            | None                            |
    | POST   | `/workspaces/:id/extend`                                                                           | `{hours}`                       |
    | POST   | `/prepare`                                                                                         | `{operation, ...inputs}` (read) |
    | POST   | `/apply`                                                                                           | `{proposal, expectedName?}`     |

    The page applies the displayed proposal unchanged. Delete also requires
    `expectedName` to match the proposal's name exactly before any upstream
    call. The edge then checks the proposal against live state. `config`,
    `form`, `prepare` and `apply` allow up to 2 MiB of request body; the other
    workspace routes use 1 KiB. Closing the response cancels the caller's wait
    and the edge request, never retries it.

  - **Context7 and Brave Search API keys** (Task-1609), each only with its UI
    config switch, top-level `context7: true` or `braveSearch: true` (booleans;
    absent is `false`; read once at edge start). Off, every route under
    `/api/integrations/context7` or `/api/integrations/brave` answers a
    signed-in page `404` before the body is parsed or the vault is asked.
    `GET /api/integrations/<service>` → `{configured, addedAt?, problem?}`,
    never the key; `POST …/set {key}` (exactly that member, 1-600 characters,
    else `400 bad_request` with no call) → the same shape; `POST …/check` → the
    same shape after one probe with the stored key; `POST …/clear` → 204. A set
    checks the key's shape first (printable ASCII, 1-512 characters, else
    `integration_invalid` with no network call), then probes the fixed origin
    the way Pandeck's local Test does (Context7 `libs/search?libraryName=react`,
    Brave `web/search?q=test&count=1`; 15 s, no redirect, body never read; 401
    or 403 is `422 integration_rejected`, anything else that is not 2xx
    `502 integration_unreachable`) and stores the sealed record
    `{token, addedAt}`. A record that does not decode has
    `problem: "reconnect"`; a check adds `rejected`. A set, check or clear runs
    one at a time per user and service (`integration_busy`), and a set the vault
    cannot seal is `503 vault_unsealed`. Log lines are
    `ui integration context7|brave: set|check|clear ok|refused (<code>)|failed user=<id>`.
    The page shows one card per offered service, as Forgejo's: an add form (a
    password field emptied as soon as the key is sent, never filled again) or
    the stored key's date with Check, Replace and Remove (asking first), and a
    fixed text per problem and refusal naming the service. A Check's `rejected`
    stays on the row until the key changes. A `404` status hides the card.

  - **Tempo API token** (Task-1608), only with the UI config's top-level
    `tempo: true`: the same routes, operations, bounds and card as the keyed
    services above, under `/api/integrations/tempo`, stored as the sealed
    `tempo` record `{token, addedAt}`. A set or check probes
    `GET https://api.tempo.io/4/worklogs?from=2000-01-01&to=2000-01-01&limit=1`
    with `Authorization: Bearer` (a fixed past day, so the path never changes).
    The card names api.tempo.io as the token's only destination and asks for the
    scopes to view and manage worklogs and to view accounts. Log lines are
    `ui integration tempo: set|check|clear ok|refused (<code>)|failed user=<id>`.

  - **Open Pandeck** (AISYS-18), only with the UI config's `pandeck` section:
    `/api/me` then carries `pandeck: true` and the page shows its Pandeck card
    first; without it `POST /api/pandeck/open` answers a signed-in page `404`
    and Coder is never called. Open Pandeck and Try again send
    `{userId, poll: false}`. Each later poll sends
    `{userId, poll: true, workspaceId}` with the ID from that click's first
    response. The gateway compares `userId` from the displayed `/api/me` result
    to the session user. A malformed body returns `400 bad_request`. If another
    tab signed in as a different user, the gateway returns `409 session_changed`
    before calling Coder. The card stops polling and asks the user to reload and
    check the account.

    Only the session selects the user. The gateway finds that user in Coder by
    the registry's email (from the validated sign-in) with
    `GET /api/v2/users?q=email:<email>`, exactly one user with that email and
    `active` or `dormant` (else `409 pandeck_no_account`; so is a Coder user
    named `me`, since Coder reads `owner:me` as the token's own user and their
    workspaces cannot be listed, and one whose username is 32 hex characters
    other than their id, which Coder's app links read as a user id). A gateway
    user without an email, or whose email another gateway user also holds (the
    registry keys users by OIDC subject), is refused the same way before Coder
    is asked; only this route reads that (`GatewayWebUsers.uniqueEmail`), and a
    users port without it never opens Pandeck. The token must read every user's
    workspaces, not only create and start them: Coder drops unreadable rows from
    a list without an error, so a token that cannot read would miss an existing
    workspace and create a second. One call is one step over Coder with the
    config's token, every Coder call of the step under one 20 s deadline, and
    answers `{state: "preparing"|"ready", workspaceId, workspaceName, url?}`:
    the user's workspaces (`owner_id` the user's and `template_id` the
    configured one, loaded lowercase, not deleting or deleted) decide it. If the
    polled ID is absent from these matches, the wait ends with
    `409 pandeck_stopped` even if one or more replacements exist. Otherwise
    multiple matches give `409 pandeck_ambiguous`. A user or workspace list
    without its array or `count`, with fewer entries than its `count` or with an
    entry that does not decode (an empty `owner_id` or `template_id`, or a user
    of that email without its `id` or `username`, included) is
    `503 pandeck_unreachable`, so nothing is created past a workspace Coder did
    not show. Only a click (`poll: false`) starts or creates; a poll only reads,
    so a workspace stopped, canceled, deleting or deleted while the page waits
    is `409 pandeck_stopped`, never started or created again. None: one is
    created as `pandeck` from the template (`preparing`); Coder's `409` for that
    name re-reads the list and reuses ours, or is `409 pandeck_name_taken` (ours
    still deleting, or a workspace of another template); a 5xx or no answer (two
    creates that both passed Coder's name check, the loser's insert failing)
    re-reads it once too and reuses ours, else stays `503 pandeck_unreachable`.
    `stopped`: a start build for the same workspace at its latest build's
    `template_version_id` (`preparing`), under the gateway's own Coder start
    rules: a dormant workspace, or an outdated one whose template forces the
    active version or that updates automatically, is `409 pandeck_not_startable`
    before any write. `canceled`: `409 pandeck_needs_stop`, also before any
    write. A click during `stopping`, `canceling` or a queued stop (`pending`
    with `latest_build.transition` set to `stop`) returns `409 pandeck_stopping`
    without a write. A queued deletion (`pending` with `latest_build.transition`
    set to `delete`) returns `409 pandeck_deleting` on a click, also without a
    write. Polls still answer `preparing` in these states. Other `pending`
    builds and `starting` answer `preparing` on both clicks and polls.
    `running`: `ready` only when the configured app is `healthy` on a connected
    agent, with `url` the deployment's app host
    (`GET /api/v2/applications/host`) whose `*` is the app's own
    `subdomain_name`, its port kept (a host name over 253 characters or a label
    over 63, which never resolves, is `409 pandeck_app_missing`); `initializing`
    or `unhealthy` during startup and a disconnected agent each give
    `preparing`. No such app, a path-based one, one without a health check
    (`disabled`), or a workspace named 32 hex characters other than its id
    (Coder's app link reads it as an id) is `409 pandeck_app_missing`. A
    `failed` build gives `409 pandeck_build_failed` and needs operator
    attention. A refused create or start (for example a missing parameter) gives
    `409 pandeck_failed`. Coder's 401/403 `403 pandeck_denied`; no answer in
    time, a 5xx or an answer that does not decode `503 pandeck_unreachable`.
    Concurrent clicks for one user share their answer. Polls share an answer
    only for the same user and workspace ID. The fixed name keeps a second
    gateway process, or a retry after a lost answer, from creating a second
    workspace. Log lines are
    `ui pandeck: preparing|ready|refused (<code>) user=<id>`; no email, token or
    link. The page loads the card only when offered. Open Pandeck stays busy
    during startup. After `preparing`, the card names the workspace and polls
    every 5 s. Polling continues through `pandeck_unreachable` until the first
    such error or `preparing` answer after 15 minutes. A late `ready` still
    shows "Open your Pandeck" in a new tab. Refusals show fixed text with Try
    again except when signed out, the account changed or the workspace build
    failed.

  - `GET /api/clients` → `{clients: [{id, label, createdAt, mcpToken}]}`, the
    user's clients that are not revoked, `mcpToken` a boolean.
    `POST /api/clients/code {label}` → `{code, validForSeconds: 900}`;
    `POST /api/clients/revoke {clientId}` → 204;
    `POST /api/clients/mcp-token {clientId}` → `{token}`, replacing an earlier
    one; `POST /api/clients/mcp-token/revoke {clientId}` → 204. Another user's
    client, a missing or a revoked one is `404 unknown_client`, alike.
  - `GET /api/requests[?epoch=<32 hex>&after=<seq>]` →
    `{epoch, requests: [GatewayUiRequest]}`, the session user's clients' records
    only ("Request log"); any other parameter, a `userId` included, is ignored,
    and a malformed cursor is `400 bad_request`. The page's Requests section
    reads it every 5 s while the page is visible, starts over when the epoch
    changes, keeps the newest 2,000 records and renders at most 200 rows. It
    marks `firstSeen` (New) and `listed === false` (Unlisted), and filters by
    either and by outcome.
  - Tools (Task-1551, the `gatewayWeb/tools.ts` port, adapted by
    `gatewayEdge.ts` over the edge's "Tool exposure policy"): `GET /api/tools` →
    `{tools: [{name, effect, pandeck, mcp}]}`, each cell `{available: false}` or
    `{available: true, enabled, source: "default"|"set", defaultEnabled}`, for
    the session user only. `POST /api/tools/set {name, channel, enabled}` takes
    exactly those keys (`channel` `pandeck` or `mcp`, `enabled` a boolean, or
    `null` to go back to the default; any other key, a `userId` included, is
    `400 bad_request`) and answers the new list. An unknown tool is
    `404 unknown_tool`, a channel that cannot run it `409 unavailable_channel`,
    and a failed write `503 unavailable` with nothing changed. Only a stored
    change sends that user's 1.13 connections `tools.changed`. Without the port
    both routes are 404 and the page shows no section. The page's Tools section,
    after Clients, groups the rows by integration (the name's prefix), marks
    writes, shows each cell as a switch saying "default" or "set", with Reset
    for a set one, or "not available", runs one change at a time and shows a
    fixed text per refusal. Above the table it says the switches are
    configuration, not a security boundary.
  - Page bounds: a code is refused (`409 limit_reached`, nothing written) when
    the user has 4 unexpired codes, or when active clients plus unexpired codes
    reach 16, counted inside the registry's write lock. A pending code thus
    reserves a client's place: redeeming every code keeps the user within 16.
    Codes from the admin CLI count as pending, but the CLI's own issuance and
    redemption stay unbounded. One MCP token per client.
  - A revoke on the page takes effect at once, as the listener's own revocation:
    the client's protocol connections end, its mutual-TLS sockets (relay,
    `/mcp`) close, its running logins are cancelled and its leases revoked; its
    accounts stay with the user. The machine enrolls again with a new code or
    approval. The 250 ms poll still applies CLI revocations.
  - A code or MCP token exists outside its hash only in the answer that creates
    it (`no-store`): the page shows it once in a dialog with a Copy button and
    drops it on Done. Every secret travels in a POST body or its answer, never a
    URL. The page asks before every client revoke, every token revoke and a
    token replacement, and before clearing the credential; its token field is a
    password field, emptied once saved.
- **Enrollment requests** (Task-1410). A machine's link
  `<publicOrigin>/#enroll=<code>` carries the user code only in the fragment,
  which no browser sends. Before its first request the page moves the code to
  `sessionStorage` and clears the fragment with `history.replaceState`, so the
  code survives the sign-in round trip in that tab and is in no request line,
  redirect or log. Behind the session, the user only from it:
  `POST /api/enrollments/lookup {userCode}` →
  `{name, kind, from, createdAt, expiresAt}` of an undecided, unexpired request;
  `POST /api/enrollments/decide {userCode, approve}` → 204, approving for the
  session's user or denying. Refusals: `404 unknown_request` (unknown, decided
  or expired), `409 limit_reached` (an approval past the page bounds),
  `400 bad_request`, `429 rate_limited` with `retry-after`.
  - Budget (`gatewayWeb/enrollmentBudget.ts`, in memory, reset by a restart):
    lookup and decide share one per user, whichever session sends them, 10
    well-formed calls a minute and 60 an hour. Unknown codes across all users
    are capped at 120 an hour; past that every lookup and decide is refused for
    everyone until the oldest miss is an hour old. That bounds guessing the 20^8
    codes, at a cost: two signed-in users spending their misses block approvals
    for an hour. It does not protect against malicious signed-in users. Storage
    holds only users who called in the last hour.
  - The dialog shows the code to compare with the machine's, the name and kind
    labelled as the machine's own report, the source address, the request's age
    and expiry, and what approving gives: a client in the user's name with their
    accounts, Jira credential and the machine's MCP token. It decides only on a
    click of Approve or Deny; closing it decides nothing. Every outcome drops
    the stored code.
  - Phishing remains possible: anyone who reaches the enrollment port can start
    a request with any name and send its link. The code comparison, the labelled
    claims, the address, the age, the consequence text and the 10 minute expiry
    mitigate it.
- **Direct `/mcp` connections** (OAuth sign-in; user guide
  [gateway-mcp.md](gateway-mcp.md)). Only with the page config's
  `mcpOAuth: true`; otherwise every route below answers 404. A harness on any
  computer is given `<publicOrigin>/mcp` and signs in with the MCP authorization
  flow; the page's listener is both the resource server and the authorization
  server (`gatewayWeb/mcpOAuth.ts`), and the edge keeps the grants
  (`gateway/mcpGrants.ts`). No relay and no client certificate are involved, so
  a token is not bound to a machine: it works wherever it is copied until it
  expires or is revoked.
  - **Discovery.** `GET /.well-known/oauth-protected-resource[/mcp]` (RFC 9728:
    `resource` `<publicOrigin>/mcp`, the origin as authorization server, the
    scopes) and `GET /.well-known/oauth-authorization-server` (RFC 8414: S256
    only, `none` client authentication, authorization code and refresh token
    grants, `iss` in the authorization response).
  - **Registration** (`POST /oauth/register`, RFC 7591) stores nothing: the
    client id is `pgmc_` and the base64url of the harness's cleaned name (at
    most 100 characters, `MCP client` if none) and its callback URLs (1-5, each
    at most 200 characters). Every callback must be `http` on `127.0.0.1`,
    `localhost` or `[::1]` with no credentials or fragment, else 400
    `invalid_redirect_uri`; so a code only ever reaches the computer the browser
    runs on. Any `Origin` is refused 403; bodies above 8 KiB 413.
  - **Authorization** (`GET /oauth/authorize`). An unknown client id, a missing
    `redirect_uri` or a callback the client did not register (the port may
    differ, RFC 8252 7.3) answers a fixed 400 page and never redirects.
    Otherwise a wrong `response_type`, a missing or non-S256 PKCE challenge, a
    `state` over 1024 characters or a `resource` other than the endpoint
    redirect to the callback with the OAuth error, `state` and `iss`. A good
    request answers `303 /#mcp-authorize=<request>`: the checked request,
    base64url, only in the fragment. The page moves it to `sessionStorage` (so
    it survives sign-in) and clears the address, as for enrollment links.
  - **Consent** (behind the session and the mutation gate, 16 KiB bodies).
    `POST /api/mcp/authorize/describe {request}` checks the request again and
    answers the harness's name, the callback's `host:port`, every scope and the
    read scopes as defaults.
    `POST /api/mcp/authorize/decide {request, userId, approve, scopes}` answers
    `{redirect}`. `userId` is the user the dialog showed, compared and never
    used: under a session of another user (a sign-in in another tab) it answers
    409 `session_changed`. Otherwise, with `approve: false` the callback with
    `error=access_denied`; otherwise a non-empty subset of the scopes `/mcp` has
    (else 400) mints a code (32 random bytes, kept hashed in memory, five
    minutes, at most 16 per user and 256 in all, else 503) bound to the user,
    client id, callback, PKCE challenge and scopes, and answers the callback
    with `code`, `state` and `iss`. The page then navigates there.
  - **Scopes** are `<integration>:<effect>`: a tool's name up to its first `_`
    and its read or write effect, over the tools `/mcp` admits (the exposure
    catalog's `/mcp` cells). A scope covers tools of that kind the edge gains
    later.
  - **Tokens** (`POST /oauth/token`, form-encoded, 8 KiB, any `Origin` refused,
    `client_id` in the body or as an HTTP Basic user name, `no-store`). An
    `authorization_code` grant takes the code once, whatever the outcome, and
    needs the same client id and callback and a verifier whose S256 is the
    challenge, else `invalid_grant`; it creates the grant (at most 20 live per
    user and 500 in all, else `access_denied`). A `refresh_token` grant needs a
    live refresh token issued to the same client id, else `invalid_grant`; a
    spent refresh token that has not reached its own expiry revokes the grant
    (`mcp grant <id>: refresh token reused; grant revoked`), whoever holds its
    live one. A grant keeps every such spent hash until that expiry; one that
    would need more than 1024 is revoked instead
    (`mcp grant <id>: too many refreshes; grant revoked`), so no evidence is
    dropped. A `resource` other than the endpoint answers `invalid_target`.
    Either answers a `pgmat_` access token (one hour, memory only, at most two
    live per grant, so an edge restart makes harnesses refresh) and a new
    `pgmrt_` refresh token, which replaces the old one: a refresh token works
    once, for 30 days from its issue (harnesses refresh hourly while in use),
    and never past the grant's 90th day. A store failure answers 503
    `temporarily_unavailable` and changes nothing.
  - **Grants** live in `mcpGrants.json` under the edge's state directory, mode
    0600 through the private atomic writer: id, user, the client id's SHA-256,
    name, scopes, times, the refresh token's SHA-256 and the spent ones' with
    their expiry; never a token or client id. Every writer, the edge and the
    admin CLI, holds `mcpGrants.json.lock` across reading the current file,
    changing it and renaming a uniquely named temp file in, so no writer's older
    snapshot undoes another's change; the edge never waits for the lock (a held
    one answers 503 `temporarily_unavailable` on the token endpoint), the admin
    CLI up to 1 s, and a lock left by a crashed writer fails every change closed
    until an operator removes it. Only a refresh token that can change
    something, a live current one from its own client or a spent one before its
    own expiry, takes the lock; any other is refused from an in-memory hash
    index, without the lock or a file read. A change also fails closed on a
    malformed version 2 document or grant, keeping its bytes. Readers reload the
    file when another writer replaced it (by inode and mtime), so
    `gateway-admin --state-dir <edge state> mcp-grants list` and
    `mcp-grants revoke --user <id>` (offboarding: the allow rule alone does not
    end grants) reach a running edge at its next use of the file. A grant past
    its refresh window or 90 days is dropped on the next write. A file of
    another version is logged
    (`mcpGrants.json: another version; starting without MCP grants`) and read as
    empty, so its connections sign in again. One that cannot be read or parsed
    is logged (`mcpGrants.json unreadable; serving no MCP grants`), serves no
    grants, and every change fails closed rather than write over it, until the
    operator fixes or removes it.
  - **`/mcp`** (any method). Any `Origin` 403; no or an unknown, expired or
    revoked `Authorization: Bearer` access token 401 with
    `WWW-Authenticate: Bearer resource_metadata="<publicOrigin>/.well-known/oauth-protected-resource/mcp"`.
    A live one runs the edge's `/mcp` handler (`handleGrantMcp`) as the grant's
    user with that user's credentials, the caller named `grant <id>` in tool log
    lines. A tool is listed and runs only if its scope is in the grant and the
    user's `/mcp` switch is on, both read per call. The socket may idle 170 s,
    past the exchange's own bound, and is back to 10 s when the response closes.
  - **Connected apps** (`GET /api/mcp/connections`: the endpoint, the scopes,
    the user's live grants without tokens;
    `POST /api/mcp/connections/set {grantId, scopes}` replaces a grant's scopes
    with any subset, from the next call;
    `POST /api/mcp/connections/revoke {grantId}` ends it and its tokens at
    once). Each answers the connections after the change, which the card shows.
    Another user's or an ended grant answers 404 `unknown_grant`. Every answer
    of these routes and of `/oauth/*` carries `Cache-Control: no-store`; the
    discovery documents `no-cache`.
- **Logs.** Only `ui sign-in: ok user=<id> (existing|created|bound)`,
  `ui sign-in: denied`,
  `ui sign-in: failed (discovery|exchange|keys|signature|claims|state|registry)`
  `ui sign-out: user=<id>`, `ui session end: login cancel failed`,
  `ui clients: code created user=<id>`,
  `ui clients: client <id> revoked user=<id>`,
  `ui clients: client <id> mcp token minted|revoked user=<id>` and
  `ui integration atlassian: set|cleared user=<id>`,
  `ui integration slack|github|google: cleared user=<id>`,
  `ui enrollments: request approved|denied user=<id>`,
  `ui enrollments: refused, budget spent|miss cap reached user=<id>` and
  `ui enrollments: miss cap reached`,
  `ui tools: set ok user=<id> tool=<name> channel=<channel> on|off|default`,
  `ui tools: set refused (unknown_tool|unavailable_channel) user=<id>` and
  `ui tools: set failed user=<id>`, `ui mcp: approved user=<id> scopes=<n>`,
  `ui mcp: denied|revoked user=<id>`, `ui mcp: scopes set user=<id> scopes=<n>`,
  `ui mcp: connected user=<id>`,
  `ui mcp: code refused|refresh refused|refresh failed`,
  `ui mcp: grant failed|grant refused (limit) user=<id>`,
  `ui mcp: store unavailable user=<id>`,
  `ui mcp: decision refused (session changed) user=<id>`, and the sign-ins'
  `ui atlassian|slack|github|google connect: …` lines above, beside the login
  manager's own `login <id> (account <id>): <state>`; never an email, code,
  state, nonce, verifier, token, cookie, secret, query, pasted code, login URL,
  workspace name, Google scope or output. Provider error text is never echoed. A
  reverse proxy in front of the page should not log query strings under
  `/auth/`: the callbacks carry one-use authorization codes and states there.
- **Packaged entry (Task-1401).** Both edge entries start the UI through
  `gatewayEdge.ts`, with a `GatewayWebUsers` adapter over the running gateway's
  own `ClientRegistry` and `GatewayWebAccounts`, `GatewayWebIntegrations` and
  `GatewayWebClients` adapters over its `userOperations`; the Bun package ships
  `dist-gateway` as `gateway-web/`.

### Remote vault

The vault can run as its own process on another machine (Task-1394, M20), so the
edge holds no refresh token. Renewal, the token files, the writer lane and the
login runs then execute in the vault process (`gateway/vaultServer.ts`); the
edge reaches it through `gateway/remoteVault.ts`, a `VaultPort` over
**`gateway-vault/1.12`** (`gateway/vaultMethods.ts`; any `1.x` peer links, and
an edge whose vault lacks `integrations.connect` (1.1), Slack (1.2), GitHub
(1.3) or Google (1.5) gets `unavailable` for it, so upgrade the vault first; for
a vault without `github-pat` (1.4), `forgejo` (1.6), `slack-token` (1.10) or
`tempo` (1.11) or `coder` (1.12), compared numerically, the edge sends nothing:
a get answers `absent`, a put or clear `unavailable`; a vault without
`openai-compatible` (1.7) is sent no compatible request: a put or clear answers
`unavailable`, and before the handshake a compatible get answers `unavailable`,
never `absent`, so a save cannot replace the user's other keys; a vault before
1.9 (1.8 was reserved for Task-1620 and is unused) is sent no `context7` or
`brave` record, and a get answers `absent`. `startGateway`'s `vault` option
selects it; without it the vault runs in the edge's process, as the server's
local gateway does.

- **Link.** Worker-protocol framing over mutual TLS. Each side has its own key
  and self-signed certificate and trusts exactly the other's, inside its dates,
  checked by its SHA-256 fingerprint once the handshake has proved the key and
  before any frame, not by a chain: Bun's TLS takes no self-signed leaf as its
  own anchor (ADR-0005). The edge dials, redials with backoff (0.5 s to 10 s),
  and on every connect reads the vault's needs-login set and sends both inputs.
  Dial, TLS handshake and `vault.hello` each have a 10 s deadline, and closing
  the edge stops a dial in flight. The vault serves one edge connection; a newer
  one replaces the older.
- **Bounds.** Both ends hold the other to `VAULT_LIMITS`: 1 MiB per message, 2
  MiB and 8 unfinished messages buffered, 256 requests served at once (more
  answer `busy`). A peer over them loses its connection, and only that one. The
  generic worker protocol keeps its own limits.
- **Methods.** Edge to vault: `vault.hello` (needs-login set, the vault's
  accounts directory, the login kinds it runs), `inputs.profiles` and
  `inputs.liveLeases` (the whole registry and live-lease set, on connect and on
  every change), `credential.for`, `credential.upstream401`, `accounts.discard`,
  `logins.start`, `logins.input`, `logins.cancel`, and `integrations.put`,
  `integrations.get` and `integrations.clear` (a user's integration credential
  under `integration` `atlassian` or, 1.2, `slack` or, 1.3, `github` or, 1.4,
  `github-pat` or, 1.5, `google` or, 1.6, `forgejo`, at most 16 KiB, or, 1.7,
  `openai-compatible`, at most 192 KiB (`MAX_COMPAT_CREDENTIAL`), or, 1.9,
  `context7` or `brave`, or, 1.10, `slack-token`, or, 1.11, `tempo`, or, 1.12,
  `coder`, at most 16 KiB for those records, put, get and clear only (1.8 was
  reserved and is unused); an API token, personal access token, pasted Slack
  token or compatible-keys record stays opaque, an OAuth record answers its
  access view or `rejected`; a put for `slack`, `github` or `google` is refused,
  since only a connect writes those records, and a `github-pat`, `forgejo`,
  `context7`, `brave`, `slack-token`, `tempo` or `coder` put on a vault that
  does not seal is `vault_unsealed`. `coder` is an opaque token record bound to
  one deployment origin and Coder user ID; the vault neither connects nor
  refreshes it), `github.token` (1.3, `{userId, owner, repo}` and nothing else,
  answering a read installation token, `denied`, `absent`, `rejected`, `locked`
  or `unavailable`), and `integrations.connect` (1.1, `slack` 1.2, `github` 1.3,
  `google` 1.5:
  `{userId, integration, code, redirectUri, site?, team?, subject?}`, the code
  at most 8,192 characters, the redirect at most 2,048 and an `https:` URL,
  `site` only with `atlassian`, `team` (a Slack team id) only with `slack` and
  `subject` (a Google `sub`) only with `google`, anything else refused before
  any effect; Atlassian answers `{ok, site, cloudId}` or
  `site: missing|ambiguous`, Slack `{ok, teamId, teamName?}` or
  `team: mismatch`, GitHub `{ok, login}`, Google `{ok, email, scope}` or
  `account: mismatch`, all also `rejected`, `unreachable`, `notConfigured`,
  `locked`, `unavailable`; the edge decodes each integration's answer on its
  own, and any other shape is `unavailable`). Vault to edge:
  `credential.report`, `logins.event`, `logins.done` (a failure code, never
  driver text) and `logins.commit`.
- **Rules.** The vault answers an access token and headers only, never a refresh
  token or a token file's content. It keeps only login profiles whose token file
  is under `<stateDir>/accounts/` and is a login credential file (never an
  integration record), and refuses any other binding, which the edge answers as
  the forbidden refusal. It saves the mirrored inputs in `vault-inputs.json`, so
  it renews across its own restart and while the edge is away. In the writer
  lane, right before moving a login's credential in, the vault asks the edge
  `logins.commit`, which answers the edge's own check; only an explicit `true`
  within 10 s moves it. A cancel, the vault's 10-minute deadline or a lost edge
  connection withdraws a login. The vault admits one login per account and four
  in all, whatever the edge allows.
- **No peer text.** Either end logs only a connection's end cause (`local`,
  `peer-closed`, `protocol`, `handshake-timeout`, `refused`), answers an unknown
  method with fixed text, and turns the other's answers into its own values: the
  edge rebuilds a vault refusal from its registry and known cases.
- **Link down.** A credential read answers the marked "vault unavailable"
  refusal (503) at once, or after 30 s without an answer, never needs-login, so
  no account shows as logged out; `needsLogin()` answers the last set the vault
  told. A login needs the link. No access token is cached on the edge: one round
  trip per forwarded request. The edge waits up to 10 s for a put or clear, 20 s
  for a get, and 30 s for a connect or `github.token` (25 s in the vault).
  Atlassian instead gets 35 s for a get (past one 30 s refresh attempt) and 45 s
  for a connect (30 s grant plus 8 s site list, with time for the lane and
  link). A get or `github.token` also stops waiting on caller abort. An edge
  wait that ends before a vault answer is `unavailable`. The caller's signal is
  not passed to `WorkerConnection.request` in `integrationCall`, and a vault
  integration handler does not give the link's signal to the record's writer
  lane. The page also caps its whole adapter wait, which can include several
  link calls (see "The gateway's sign-in and UI"). Neither deadline withdraws
  work sent to the vault. A put, clear or connect that answers unavailable may
  still take effect; status shows the result once the operation settles. A
  refresh the edge stopped waiting for still runs to its own bound and stores
  its record on success.

  Ordinary tools and two-phase prepares have a 30 s edge budget (40 s on the
  Pandeck client link); `jira.api` also has 30 s at the edge and 40 s on the
  client. Those budgets include the credential read and the actual tool or API
  work. An Atlassian grant that takes 25 s can leave only about 5 s for that
  work, and a 60 s refresh with retry can outlast all of those waits. The next
  call can join the refresh still in flight or use its result. The Atlassian
  Settings status client has a 10 s link-readiness wait, then awaits the status
  answer. User operations cap the vault read at 35 s in either topology. A
  checked status has its own 15 s live check once the vault returns a usable
  credential, for up to 50 s at the edge; the gateway page does not run that
  check.

- **No control.** An edge with a remote vault serves no gateway control 1.4 (its
  holds are the in-process vault's); it is a client-mode edge.
- **Pairing.**
  `gateway:admin --state-dir <vault dir> vault-init --host <name> ...` makes the
  vault's key and certificate (`vault-tls.json`) and prints the certificate.
  `gateway:admin --state-dir <edge dir> vault-pair --vault-cert <file>` makes
  the edge's (`vault-link.json`), pins the vault's and prints its own;
  `vault-init --edge-cert <file>` pins it on the vault. Certificates are public;
  keys never leave their machine.
- **Running.**
  `gateway:vault --state-dir <dir> [--bind-host <address>] [--port <n>] [--control-socket <path>] [--integrations-config <file>]`
  (`gateway/vaultMain.ts`, port 8794; `vault.js` in the Bun package) runs the
  vault; `gateway:dev ... --vault-host <address> [--vault-port <n>]`, or
  `gateway-edge.js` with the same flags in the Bun package, runs the edge
  against it. pi and the Claude CLI never load in the vault process: each Codex
  renewal and each login runs in its own child beside the entry, `codex-renew`,
  `claude-login` or `codex-login` (`gateway/childEntries.ts`; ADR-0005 "The
  login children"). A login child leads its own process group and writes only
  into the login's directory; the vault ends the whole group before it reads the
  credential or removes the directory. The group is empty when signal 0 to it
  fails with `ESRCH`; on Linux a `/proc` scan also accepts a group of only
  zombies. Elsewhere (macOS) a zombie member counts as alive, failing closed.
  Before admitting logins, the standalone vault removes leftover `login-tmp/`
  and, when sealed, `accounts/.login-tmp/`. If removal fails, it refuses to
  start. Periodic sweeps leave login directories alone.
- **Login bound.** Every vault login run reports done within
  `VAULT_LOGIN_SETTLE_BOUND_MS` (10 min 35 s) of its start
  (`gateway/vaultMethods.ts`). The bound covers when a run reports done and the
  killing of its child's process group; it does not physically contain
  processes. At its 10-minute deadline the vault withdraws a run that was not
  granted its commit: an ingest still waiting for its writer lane turn is
  abandoned, and the child gets SIGTERM, its group SIGKILL after 10 s; `done`
  then waits at most 5 s for the pipes after the leader exited and 5 s for the
  group to empty, and settles even if they never close (`loginChild.ts`, which
  then logs `login child settled with processes still running`). A run granted
  its commit is bounded by the 10 s commit exchange and a synchronous install
  and seal. Whatever the driver does, the vault itself reports the run done
  (`abandoned`) 35 s past the deadline, waiting only for a commit already in
  flight. The edge's hold after a lost link is this bound plus a minute.
- **Not contained: detached descendants.** A descendant that leaves the child's
  process group (its own session or group) survives a per-login Cancel and the
  group kill while the vault keeps running, and may write into the login's
  directory after `done`. Only the vault unit's stop or restart ends it:
  `KillMode=control-group` (or `mixed`) kills every process left in the unit's
  cgroup; `KillMode=process` or `none` would not. The deployed vault and the
  NixOS module's `pandeck-vault` unit (`docs/deployment.md` "Own gateway units")
  use `KillMode=control-group`. This is accepted because the drivers are the
  official Claude CLI and pi's device-code login, which the vault trusts with
  the credential by design. Full per-login containment (its own cgroup) is
  Task-1407.

#### Sealed store

With recipients in `<stateDir>/vault-recipients.json` the vault process keeps
credentials on disk only as ciphertext (Task-1395, `gateway/sealedStore.ts`),
the `openai-compatible` keys record included. A vault without recipients, and
every in-process vault, behaves as above: that record, like every integration
record there, is a 0600 `accounts/int-<hash>/integration.json`, as unsealed as a
token file (Task-1610). A recipients file that is present but invalid
(unreadable, another version, empty, any bad entry or key id), or `sealed/`
without one, stops the vault at start: it never falls back to plaintext on disk.

- **Records.** `pandeck-sealed/1` (`gateway/sealedRecord.ts`), one per token
  file at `<stateDir>/sealed/<accountId>/<file>.sealed`, 0600, and one per
  user's integration credential at `sealed/int-<hash>/integration.json.sealed`
  (the hash of user id and integration, so no user id is on the disk), covered
  by the sweep, unlock, reseal and discard like a token file: a random data key
  encrypts the file with AES-256-GCM, bound to the account id and file name; for
  each recipient an ephemeral P-256 ECDH and HKDF-SHA256 give the key that wraps
  the data key. A recipient's key id is the SHA-256 of its SPKI. Kinds: `piv` (a
  YubiKey slot) and `software` (a private key file, for tests and self-hosted
  installs).
- **Plaintext in RAM.** Token files keep their paths under `accounts/`, which is
  a private tmpfs of the vault's unit (`TemporaryFileSystem=`); the vault
  refuses to start otherwise. Logins' temporary directories move into it too.
- **Linux only.** The check is `statfs` reporting a tmpfs (`0x01021994`). macOS
  has no tmpfs, and a RAM disk is host setup that `statfs` cannot tell from a
  disk, so a sealing vault refuses to start there and says it needs Linux;
  nothing is ever written in plaintext to APFS, and there is no override. On
  macOS the supported roles are the desktop/direct gateway, the edge, and an
  unsealed vault (no recipients), whose default control socket is
  `<state-dir>/control.sock` (unused unless sealed). The stop path's
  `vaultMain.ts` test runs on a real tmpfs (`/dev/shm`) on Linux only; a variant
  on every platform has a test-only preload report its plain `accounts/` as a
  tmpfs. That covers the stop and seal logic, not sealing without a tmpfs.
- **Locked.** Every start is locked: a credential read answers `locked`, which
  the edge refuses with the marked "vault locked" text (503), never needs-login.
  Renewal and the sweep skip, `credential.upstream401` is dropped, logins are
  refused, `integrations.put` and `integrations.clear` fail `vault_locked`,
  `integrations.get` answers locked, and `vault.hello` says `locked`.
- **Unlock.** `gateway:admin unlock` reads the PIN from the terminal with echo
  off and sends it over the vault's control socket
  (`/run/pandeck-vault/control.sock` on Linux and `<state-dir>/control.sock`
  elsewhere unless `--control-socket`, 0600, `gateway/vaultControl.ts`; the
  vault and `gateway:admin` share that default). The vault verifies it once
  through the YubiKey helper (ADR-0005), opens every record and writes the
  plaintext under `accounts/`. A wrong PIN answers the tries left and stays
  locked. A missing `sealed/` means there are no records. Other listing errors
  stop the unlock before it installs any plaintext. A record that does not open
  is logged by account id and that account needs a login; the rest unlock. With
  only `software` recipients no PIN is checked. The NixOS module's own-gateway
  vault unlocks itself after each start then, and only then: its helper sends a
  fixed line when every listed recipient is a well-formed `software` row, and
  otherwise leaves the vault locked (`docs/deployment.md` "Own gateway units").
- **Seal after write.** Renewal (Claude's and Codex's) seals in the writer lane
  after each attempt, a login's ingest after moving the credential in, and
  `integrations.put`, a connect and an OAuth refresh right after their rename;
  `accounts.discard` and `integrations.clear` delete the records. A user's
  integration record has one writer at a time: put, clear, connect and refresh
  run in order in its own lane (`vaultIntegrations.ts`). Every 60 s a sweep
  seals any token file whose content changed since it was last sealed or opened.
  A record whose plaintext is missing is never touched. A crash between a write
  and its seal can leave the previous token sealed (accepted, M21).
- **Stop.** From the moment SIGTERM or SIGINT arrives the vault admits no login,
  renewal, edge link or request: it withdraws every login, so none commits,
  cancels the logins and aborts the renewals in flight, drops every accepted
  connection (one still in its TLS handshake included) and the control socket's,
  and waits until each login's child group has ended and its directory is gone
  and each renewal attempt has left its lane. Integration operations stop being
  admitted at once (a later put, clear, connect or get that needs a refresh
  answers `unavailable`), queued ones are refused unrun, and the vault waits for
  each record's running one, which is never aborted, to finish its write and
  seal (a connect at most twice 8 s, a refresh 8 s). Then it seals every file
  that still differs from its record, trying three times; a file, its account
  directory or `accounts/` that is there but cannot be read counts as unsealed,
  a file that is not there is left alone. It exits 0 only when every record
  matches its file. Otherwise it exits 1 with
  `stop failed, not sealed at stop: <names>`, the record directories' names (an
  account id, or `int-<hash>` for a user's integration credential, both checked
  against the id pattern; never a value). This is a limitation, not a guarantee:
  a disk fault that lasts loses that write, because the plaintext lives only in
  the tmpfs. Those records still hold the previous credential, which the next
  start opens, so the account may need a new login. A second signal changes
  nothing.
- **Admin.** `vault-recipient add --from-piv <slot>` (no PIN),
  `--pem <file> --slot <slot>` or `--pem <file> --private-key <file>`;
  `vault-recipient list`; `vault-recipient remove <kid>` (never the last).
  `vault-reseal` re-encrypts every token file to the current recipients through
  the control socket, and fails, naming the accounts in the log, when a token
  file cannot be read. Replacing a key: add the new one, reseal, remove the old
  one, reseal. `vault-seal-existing`, once and with the vault stopped, seals
  today's plaintext files, then overwrites and removes each only after its
  record reads back. A token file that is there but cannot be read fails the
  run, exit 1, naming its account directory: its plaintext and the login
  leftovers stay, the readable ones are sealed, and a rerun after the fix
  completes it.

### Engine-version guard

The engines' CLIs are pinned, and a pin moves only with evidence that the new
CLI still talks only to the gateway.

- **The Claude contract (C17.1).** `claudeSdk/engineContract.test.ts` drives the
  installed SDK and its bundled CLI through the hosted engine and an in-process
  gateway against a fake upstream. Its four cases are: a turn on a named
  profile; a profile-less turn as `claude-default`; an upstream 401; and a lease
  revoked before the prompt. They assert:
  - only `POST /v1/messages` reaches the upstream, with the profile's credential
    and never the lease;
  - the egress recorder (the proxy every case sets) sees nothing;
  - the credential file keeps its hash, size, mtime and inode;
  - no log line holds a token;
  - the CLI's version equals the lock's;
  - a 401 is a dead login as today;
  - a refusal carries the marker and is not a dead login.
- **The pi contract (C17.1).** `piSdk/engineContract.test.ts` drives the
  installed pi SDK through the hosted engine, opened as `piStore` opens it, and
  an in-process gateway, against a fake Codex upstream. Its cases are: a turn on
  a named profile and on the default one; a Codex one-shot on the server lease;
  an upstream 401; a revoked lease; a server-catalog Codex id opened, reopened
  and forked; and, for each of two OpenAI-compatible accounts on fake endpoints,
  a turn, a one-shot on its server lease and a reopen, also once its model is
  gone. They assert:
  - one `POST /backend-api/codex/responses` per turn reaches the upstream, with
    the profile's token and account id and never the lease, and no upgrade;
  - each compatible turn and one-shot sends one
    `POST <base path>/chat/completions` to its own account's endpoint, with that
    account's key and never the lease, and nothing to the other's; a reopen
    restores its model through the port, or falls back to one its account
    offers;
  - a 401 and a refusal are not dead logins, and a refusal carries the marker;
  - an egress observer on undici's and `node:http`'s diagnostics channels sees
    no attempt beyond the gateway, the fakes and loopback, and a canary fetch to
    pi.dev shows it is not blind;
  - no engine writes `auth.json`, `models.json` or `models-store.json`, changes
    a fixture's login or catalog file, or stores a lease or a compatible key
    outside the account's `endpoint.json`, and no log line holds a token or key.
- **Isolation.** Only `pnpm run test:engine-contract`
  (`scripts/run-engine-contract.mjs`) runs both files. That command starts them
  in a user, network and PID namespace with loopback alone, and with a temp
  HOME, DATA_DIR and fake credentials. The outer namespace maps root to bring
  loopback up. Vitest and the CLI then run in a nested user namespace as the
  invoking uid, because the CLI refuses the sessions' `bypassPermissions` as
  root. The production options are unchanged. Anywhere else the file is skipped,
  and none of its setup runs. Where no namespace can be made, the command prints
  `engine-contract: SKIP: no network namespace: …` and exits 0 locally. Under
  `CI=true` it fails. Once a run starts, a failure, an unrun test or zero tests
  fail it. CI's `engine-contract` job is the evidence where a contributor's
  machine skips.
- **The pin lock (C17.2).** `gateway/verifiedEngines.json` names the verified
  versions, and `verifiedEngines.test.ts` fails when the `pnpm-workspace.yaml`
  catalog differs. It pins the Claude SDK with its bundled CLI, and
  `@earendil-works/pi-ai` and `@earendil-works/pi-coding-agent`.
- **The bump rule.** A bump updates `verifiedEngines.json` only with the
  contract test green and one operator live smoke per engine, of the live-smoke
  script's shape. Agents never run the smoke.
- **Known limits.**
  - C13: the CLI reads the profile's `.credentials.json` (and an agent's Bash
    can too), as before.
  - With the switch on, engines no longer refresh their tokens; the gateway
    renews them ("Renewal"), each only while it holds a live lease.
  - A missing or malformed credential (for example `claude-default` never logged
    in) gets a marked 401 with the needs-login text; the CLI fails at once.
  - Agent Bash children inherit the lease and the base URL.
  - A native tool that calls another Anthropic endpoint is refused with the
    marker until a later slice allows it with contract evidence.
  - C2: a pi open, like a Claude one, awaits the link's readiness without a
    bound (G5, G7a).
  - After an OpenAI-compatible endpoint change to another origin, an open
    switch-off pi session on the old model (on an endpoint with a key) fails
    with pi's `Provider is not configured` until the user reselects the model or
    reopens the session (RD-1357-1). A switch-off one-shot running across such a
    change fails the same way.
  - A stored compatible credential in a pi `auth.json` would take precedence
    over the account's key. The server never writes one.
  - pi retries a gateway 503 or 502 on `/compat` 3 times, about 14 seconds,
    before the turn fails.
  - A request racing a push goes to the previous endpoint with its own key, or
    gets the marked 403. A failed push leaves that account's `/compat` at 503
    until its next settings change or a restart; the link does not retry (G5).
  - `compat.set` holds a key of at most 8192 visible-ASCII characters (0x21 to
    0x7e) and a base URL of at most 2048 bytes, its bounds since 1.2. Settings
    now refuses changed values outside these rules, using the shared endpoint
    validator, but keeps unchanged legacy values saved before Task-1379. For
    those legacy values, the outcome still depends on what refuses them. A key,
    or an otherwise valid URL over 2048 bytes, is refused by control alone: the
    push answers `invalid_params`, the account's earlier pair is cleared, its
    models are still offered, and its turns get the marked 503 with the
    `compat-unset` text. A URL with userinfo, a query, a fragment or a scheme
    other than http or https is refused by the engine's port as well: the
    account offers no model, and an open fails with "offers no models. Run Test
    on its card in Settings, or start a new session." Neither message names the
    cause. Renaming or editing another field of such a legacy account does not
    repair or remove its URL or key.
  - In-process, the hosted engine shares the server's process: the key-less feed
    bounds the engine's dependencies, not its memory. The server's own runtimes
    keep each compatible account's key for its discovery and switch-off runs,
    which stay direct and carry the origin guard above. An endpoint reachable
    only through a proxy in the server's environment is not measured.
  - A pi summary request may try one refused upgrade before SSE.
  - pi providers other than Codex and OpenAI-compatible, through an ambient
    environment key, behave as today. Model listing, catalog refresh and model
    discovery stay in the server.

## When the server is down

A running turn keeps going. Native tools never need the server, and model
requests go through the gateway, so most of a coding turn proceeds untouched.
The Worker spools the session's events, record changes and native output durably
until the server acknowledges them. App tool calls and approval hooks (the
session-hook methods: Claude's permission and `PreToolUse` decisions, `Stop`,
`PostCompact` and output artifacts) wait for the server for a bound of about ten
minutes and then fail as an ordinary tool error the agent sees. No engine waits
on a user's approval: an approval card is created by an app tool, which returns
at once, and the user's answer reaches the server on their own connection.

When the spool reaches its size cap, the Worker holds the turn before its next
model request until the server is back, rather than drop events.

When the server starts, it does not assume that nothing is running. Today's boot
recovery marks every open run interrupted, reconciles background work as lost
and admits new work at once. With Workers, recovery waits until each Worker that
was connected reports what it runs, or until a reconnect deadline passes. Runs
and Worker connections carry epochs, so the server fences a stale Worker's late
reports, deduplicates replayed spool entries, and marks a run interrupted only
when its Worker has said it is gone or never came back.

## When a Worker stops

A Worker restart drains the way the server does today: no new turns, running
turns finish within a bound, then the process exits. Idle sessions do not hold
it up; they reattach to the restarted Worker or to another one, since the server
holds their state.

When a Worker dies or vanishes, its running turns end as interrupted turns
([interrupted-turns.md](interrupted-turns.md)). Sessions without a checkout can
resume on any Worker. Sessions in a checkout wait for their Worker, or for an
explicit move of the checkout.

## Served files

A Worker's files have their own route,
`/api/workers/<worker id>/files/<absolute path>`, and the server streams the
bytes from that Worker. Typed file targets carry the Worker id. The unqualified
`/api/files/<absolute path>`, the form in existing transcripts and documents,
means the default Worker. A separate route needs no reserved names: a Worker id
can never be mistaken for the first segment of a path. Session artifacts and
attachments stay server-side, as [served-files.md](served-files.md) describes.

## Deployment

The Worker and the gateway ship in the same release artifact as the server, each
with its own entry point and its own service unit, and the server never starts
or stops either. A Worker started by the server would share its cgroup and stop
with every deploy. A deploy does not restart Workers or the gateway implicitly:
the operator restarts one on purpose, or when the server reports a major
protocol mismatch. The server no longer needs to drain turns before a restart.
The drain and out-of-memory rules in [deployment.md](deployment.md) move to the
Worker's unit, since that is where the agent processes run.

The development server and the test suite run an in-process Worker over the real
protocol, so there is one code path and no mock transport. Each PR preview runs
its own Worker beside its server and never shares production's.

The credential gateway already has this shape: its own unit,
`personal-assistant-gateway`, which a deploy never restarts, and a
`pa-pr-gateway@<n>` beside each preview, restarted by the preview's deploy
([deployment.md](deployment.md) "Credential gateway unit").

### Zero-click enrollment checklist

Turning on `coder` in production (Task-1410 PR2) is the operator's step after
these checks, not part of a release:

1. Feasibility M1-M3 was measured on 2026-11-17. Record M1b (whether a build
   started after the first token expired gets a fresh one) and M5 (the edge host
   reaches `oauth2.googleapis.com` and `openidconnect.googleapis.com` over
   HTTPS) where deployment evidence is kept, without tokens; then stop and
   delete the probe workspaces and retire the probe template.
2. Add to the edge's UI config (mode 0600)
   `"coder": {"googleClientId": "<Coder's Google client id>", "automaticApproval": true}`;
   its `oidc.issuer` must be `https://accounts.google.com`.
3. Restart the edge and start a Pandeck devbox: its startup log shows "Approved
   automatically.", the edge's
   `enrollment request approved automatically for user …`.
4. Check the fallback: a devbox started with an empty token prints the link and
   the code.
5. To turn zero-click off, set `automaticApproval` to `false` and restart the
   edge; browser approval keeps working.

## What the user sees

Each session shows its Worker. Settings has a Workers page: health, version,
protocol version, sessions, placed checkouts, root-equivalent access warnings,
and revoking enrollment. An offline Worker or a protocol mismatch is a condition
in the app status slot ([messaging.md](messaging.md)).

## Bundled desktop mode

A future mode of the macOS app runs the whole application on the user's machine
instead of connecting to a remote server. iOS stays a thin client, and the
desktop app can still connect to a remote server as it does today. Bundled mode
is a deployment of this design, not a fork: the same three services, the same
protocol, one machine and one user.

With one user there is no second account, so the isolation boundary is built
from what macOS enforces between processes of the same user:

- **Secrets in the Keychain.** The secret store is the Keychain, in an access
  group only the server's and the gateway's signed binaries are entitled to. The
  Worker's binary carries no such entitlement, and neither does anything an
  agent runs.
- **Hardened runtime.** The server and the gateway run with the hardened runtime
  and without debugging entitlements, so another process of the same user cannot
  read their memory.
- **Separate launchd jobs.** The Worker and the gateway are separately signed
  launchd agents the app registers, so they keep running when the app quits or
  updates. The server lives with the app. Stopping the agents entirely is an
  explicit menu action. A Worker's processes must not be attributed to the app
  or inherit any of its permissions; registration alone does not guarantee that,
  so the desktop spike has to show a topology that does.
- **Launch constraints.** The entitled server and gateway binaries may be
  started only by the app and launchd, never by an agent with hostile arguments,
  environment or configuration.
- **The app is the only paired device.** Its credential stays in the Keychain,
  and the webview's session stays in memory, never in WebKit's on-disk storage,
  which agents of the same user can read.

ADR-0003 is what makes this feasible: the server never touches checkouts, so it
needs only its own data, the network and the key store.

**Desktop mode protects secrets, not data.** `DATA_DIR` stays readable and
writable by agents: keeping it out of their reach would rely on App Sandbox
container protection, which is a prompt the user can dismiss and depends on
process attribution and the macOS version. Since `DATA_DIR` holds no app-managed
secrets, what an agent can read there is the user's own sessions and Tasks,
which agents reach through tools anyway.

Because agents can write it, `DATA_DIR` is untrusted input on desktop.
Everything that decides what the trusted side executes or where a secret goes,
such as external MCP launch configurations, helper paths and integration
origins, lives in the secret store or is sealed with a key held there. The rule
that a secret travels only to its stored destination covers the rest.

The gateway spike succeeded (ADR-0004), so desktop mode, too, keeps model tokens
in the gateway, and exclusive leases are not used.

## Phases

1. **Seams in-process.** A checkout port in front of every module that runs git
   or reads checkouts, and an engine-host interface, served by an in-process
   Worker over the real protocol codec. No behavior change. The isolation
   boundary and the secret store are ports from the start, so nothing in phases
   1–3 assumes "a different account" outside the server-host implementation.
2. **The Worker as its own process and unit, same account.** Turns survive a
   server restart (goal 2). Done when the server's boot recovery waits for
   Worker inventories and fences stale reports, rather than marking live Worker
   runs interrupted. The credential gateway ships here too, with the package
   proxy in the same service; each PR preview gets its own.
3. **The server under its own account** (goal 1). Moves every app-managed secret
   behind the secret store with its destination binding in an audited migration
   that removes the old plaintext copies, replaces the shared auth token with
   device pairing (gated on a hostile same-host, different-port page test),
   moves `DATA_DIR`, adds the boot check and the root-equivalent access warning,
   and moves every app tool that opens agent-supplied paths. It comes after
   phase 2 because before it, the server would have nothing to hand checkout
   work to.
4. **Several Workers, then remote Workers** over TCP with TLS, with tunnels for
   the server's loopback features.
5. **Isolation levels** inside a Worker: bubblewrap, containers, microVMs.
6. **Bundled desktop mode**, not scheduled. Starts with the desktop spike under
   "Open questions".

### Phase 1 status

Phase 1 ships as slices; each keeps behavior unchanged.

| Slice | Change                                                                                                                       | State  |
| ----- | ---------------------------------------------------------------------------------------------------------------------------- | ------ |
| W1    | Protocol 1.0, in-process transport and Worker; every checkout git process crosses it                                         | landed |
| W2    | Served files (`/api/files`, `show_files`) read through the Worker                                                            | landed |
| W3a   | Protocol 1.2; worktree surfaces' checkout reads through the Worker (Task-1170)                                               | landed |
| W3b   | Workflow checkout reads through the same access, protocol 1.3 (Task-1182)                                                    | landed |
| W3c   | The KB row's typed server-local side for its git and checkout reads (Task-1183)                                              | landed |
| W3d   | Synchronous checkout probes: session cwd and main-repo resolution (Task-1184)                                                | landed |
| W4    | Protocol 1.4; the worktree watcher's watches and reads on the Worker (Task-1171)                                             | landed |
| W5    | Protocol 1.5; checkout create, removal and provisioning on the Worker (Task-1172)                                            | landed |
| W6    | Callers pass their own side; the string-cwd executors and both pin lists are gone                                            | landed |
| W7    | Protocol 1.6; interactive sessions' app tools and `ls` via the Worker (Task-1174)                                            | landed |
| W8    | Protocol 1.7; Claude permission and hook decisions and output artifacts via the Worker (Task-1175)                           | landed |
| W9a   | The pi engine handle: every live consumer reaches pi through `PiEngineHandle`, with its loop policy behind it (Task-1176)    | landed |
| W9b-1 | pi engine construction behind one opener over a JSON open spec, its child env injected (Task-1304)                           | landed |
| W9b-2 | The engine host protocol: the Worker's engine table, the handle's mirror, the opener behind the Worker (Task-1308)           | landed |
| W9c-1 | pi engine start resolved on the server: spec records, model port, integration gates as a command, mirrored tools (Task-1305) | landed |
| W9c-2 | Protocol 1.9; the pi engine's remaining server reach: skill materialization and the background-work bridge (Task-1313)       | landed |
| W10   | The engine host for Claude sessions (Task-1177)                                                                              | landed |
| W11   | Isolation boundary and secret store ports: Worker endpoint and child env; the Context7 key's reads (Task-1178)               | landed |

A failed-turn continuation reports asynchronously, across the protocol: a
transcript write that fails in the engine's `appendContextEdit` rejects the
run's disposition, pi is never called, and no `disposition` item is sent, so the
command's failure is what reaches the server. `PiLiveSession`'s
`continueFailedTurn` marks the run only once the disposition resolves, so on the
route from account recovery the failure reaches `PiAdapter.prompt` as its
rejection, with no banner, no failed run and no synthetic turn.

`workerBoundary.test.ts` asserts that no module of the checkout family imports
`node:fs`, that `gitExec.ts` and `checkoutFileAccess.ts` export no read or
executor without a side, and that only the side derivations and the Worker's own
clients name the default Worker. It also closes the value imports of the modules
that can hold the Knowledge Base row, each external symbol pinned to its
declaration. The in-process Worker gets its endpoint and its children's
environment only from `workers/isolationBoundary.ts`, and `worker/` never reads
the server's child-env overlay.

### Phase 2 status

The credential gateway (`app/server/src/gateway/`) has landed with its
forwarding core, its control channel and persisted leases, and the server's link
to it behind `ASSISTANT_GATEWAY=1`, off in code and on in the NixOS module. With
the switch on, every Claude engine sends its model requests through the gateway
with its lease, a profile-less session as `claude-default`, and every pi engine
sends its Codex requests through it with its lease, both under the
engine-version guard. Each OpenAI-compatible account's pi engines and one-shots
send theirs to `/compat` with their lease, and the gateway adds that account's
pushed key. Claude and pi one-shots, Claude usage, and Codex usage, reset
credits and consume go through it on a server lease per profile. It renews
tokens in each profile's writer lane (Renewal), and both login flows hold their
profile while their writer may write its token file (Login holds); a stuck hold
shows in Settings → Accounts with Clear. The gateway runs as its own process and
unit, on by default in the NixOS module, and the server dials it over a Unix
control socket. Engine routing comes in later slices.

## Open questions

- **The desktop spike.** Before phase 6: whether a Developer ID build can use a
  Keychain access group without a provisioning profile; whether the hardened
  runtime keeps same-user processes out of the server's and the gateway's
  memory; which launchd registration topology keeps a Worker's processes from
  being attributed to the app; whether launch constraints keep agents from
  starting the entitled binaries; whether the webview session can stay out of
  on-disk storage; and hostile tests that rewrite `DATA_DIR` and launch the
  entitled binaries with hostile arguments and environment.
- **Remote reach for loopback features.** Desktop port forwarding and browser
  tools reach Worker processes over loopback until phase 4 adds tunnels.
