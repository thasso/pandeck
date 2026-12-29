# Packaging & Deployment

How the app is packaged with Nix and how it runs as a NixOS service: the
service, its environment, the host dependencies it leans on, dictation, and the
PR preview instances. How CI builds and checks it, and how a release is cut, is
in `docs/ci-cd.md`.

## Host and data

Target: a user-space systemd service on a NixOS host (running as the user for
real filesystem/home access), fronted by a reverse proxy such as Caddy and
reachable only on a private network (a VPN such as Tailscale, or a LAN). The
browser token gates `/api/*`, but the app is not designed to face the public
internet: an agent session can read whatever the service user can. Deploy a
RELEASE TAG, not a branch head: pin the host configuration's flake input to the
tag, so the host's `flake.nix` + `flake.lock` are the record of what production
runs and `git log` there is the deploy history.

`DATA_DIR` (module option `dataDir`, default
`/home/<user>/.local/share/personal-assistant`; this documentation writes
`/home/alice/assistant-data` in examples) holds all runtime state. Back it up
while the server runs: take the SQLite database (`app.sqlite3`) with SQLite's
online backup (`sqlite3 app.sqlite3 ".backup …"`) and copy the rest at file
level. `claude-session-records.md#backups` covers what a live file-level copy of
the record logs restores.

The backup contains application state and may contain credential material.
Restrict its staging directory and repository data to root (mode 0700, config
0600). If the backup tool does not encrypt, filesystem access control is the
only at-rest protection. Runtime copies and backups made before credential
isolation may need operator review and credential rotation
(`docs/credential-distribution.md`).

The disabled Antigravity pilot's
[source-checkout setup command](agent-harnesses.md#set-up-an-antigravity-account-on-the-devbox)
keeps its registry, ownership marker and CLI homes at `DATA_DIR/antigravity`,
separate from ordinary credential profiles. Setup is never part of server
startup or the packaged service. Do not seed previews or installations with that
tree, sync it between hosts or use a restored or cloned copy for automatic
adoption. A database backup alone grants no Antigravity account authority. A
file-level backup of that tree may contain CLI credentials and private identity
tags; restrict access to it as you would the original profiles.

## Bun package

`packages.<system>.personal-assistant` is the production package: a Linux Bun
executable bundle. `packages.default` and the NixOS module's `package` default
are the same derivation, and `pa-pr` builds this attribute for previews.
Production has run it since 0.49.0, and the Node/tsx package it replaced is
gone.

Development and the test suites run on Node and tsx (`pnpm run dev`, vitest),
while production runs this bundle under Bun. Two things guard that gap: the
package's install check, which boots the bundled server under the packaged Bun,
and the runtime probe it runs, which reaches code a booted server runs only on
demand. Both are described below. A difference found only under Bun is fixed in
the bundle or the server and covered by one of them. The whole server suite can
also be run under Bun by hand (Running the server suite under Bun, below).

The packaged runtime probe includes a synthetic piped child on the existing
spawn broker. It checks ordered binary exchanges, including 4 MiB plus a
newline, separate stderr and group cleanup of a SIGTERM-ignoring sibling. With
the broker disabled, piped launch must refuse while an ordinary command still
runs locally. This check imports no Antigravity code.

`scripts/build-bun-server-bundle.mjs` owns the target layout. Nix installs pnpm
dependencies against `pnpm-lock.yaml`, builds the web UI, and invokes that
builder with Bun 1.4.2, exposed as `.#personal-assistant.bun`. The flake
overrides the locked nixpkgs' Bun 1.3.13 for this package alone, because 1.3.13
closes descriptor numbers that something else reused (Bun runtime differences,
below). The override goes once the locked nixpkgs' `bun` is 1.4.2 or later. If
the lockfile changes, `nix build` prints the new fixed-output `pnpmDeps` hash.
That fetch and the offline install take optional platform packages only for
`pnpmPlatformFlags` (Linux x64 and arm64 on glibc), named explicitly rather than
detected from the host, so the hash is the same wherever it is built; a new
target system extends that list and changes the hash. The offline install
hardlinks from the unpacked store. The flake then applies two Nix-specific ELF
fixes and wraps the runtime as `bin/personal-assistant-server` with
`NODE_ENV=production`, the build commit, and a pinned git and OpenSSH PATH
prefix. The first fix gives the `@parcel/watcher` addon an rpath to libstdc++.
The second runs `patchelf --set-interpreter` over the copied Bun-compiled Claude
CLI, which otherwise requests the FHS loader `/lib64/ld-linux-*.so.2`, absent on
NixOS. Both SDK sessions and the browser-streamed official Claude profile-login
terminal resolve this exact binary. Only the interpreter may be rewritten:
`--set-rpath` corrupts Bun's appended payload (segfault), and the binary links
nothing beyond glibc. Equally, it must be exec'd directly and never through a
script that invokes the loader explicitly. That makes `/proc/self/exe` the
loader, so the CLI exports a `CLAUDE_CODE_EXECPATH` pointing at `ld-linux` into
every Bash-tool shell, and its shell snapshot's `grep`/`find`/`rg` shadow
functions, which re-exec that path as a multi-call binary, fail with exit 127.
The server hashes the built `web/dist/index.html` into `ready.webBuildId`; an
already-open production browser remembers that id and reloads when a reconnect
reaches a newly deployed web build, preventing stale JS from continuing against
a changed WebSocket protocol. `index.ts` also swallows EPIPE/ECONNRESET write
faults from dead agent subprocesses so one turn's failure can't take the whole
server down.

The main Vite build writes Brotli (`.br`) and gzip (`.gz`) sidecars for
fingerprinted JavaScript and CSS in `web/assets/`, after writing the final files
with their notice banners. It keeps the originals and omits any sidecar that
would not save bytes. The built-in server selects an available variant at the
original URL using `Accept-Encoding` quality weights and exclusions. Equal
weights prefer Brotli, then gzip, then identity. With no encoding preference,
the server uses the original, also the fallback unless the client disallows
identity. If the file exists but none of its representations are acceptable, the
server responds with 406. These asset responses vary on `Accept-Encoding`; 200
responses keep the original MIME type and immutable cache policy. The sidecars
are not public URLs. This does not compress the HTML shell, service workers,
gateway UI or API responses. The Bun install check compares encoded response
bytes to their packaged sidecars and verifies they decode to the final
notice-bearing JS and a packaged stylesheet.

The Bun package contains the pinned Bun executable, one deterministic bundled
server module, and explicit runtime assets: the built web UI, app configuration
and prompts, the speech model catalogs and Kokoro Python sidecar source, SQLite
migrations and their lock, the root version manifest, the Apache-2.0 `LICENSE`
and `NOTICE`, the native watcher addon, Photon module and WASM, a bundled JSDOM
sync-XHR worker, the bundled Initiative layout worker (elkjs, which `server.js`
does not contain), the Claude CLI, and `browser-mcp/` with the pinned Playwright
MCP CLI and its `playwright-core` package. It does not contain Node, tsx,
workspace sources, or a `node_modules` tree. The wrapper sets
`ASSISTANT_RUNTIME_DIR` to this asset root.

Beside `server.js`, the package carries eight more entries bundled the same way:
`gateway.js`, the standalone credential gateway
(`app/server/src/gateway/main.ts`), started by its own wrapper
`$out/bin/pandeck-gateway`; `gateway-edge.js`, the client-mode edge with its
vault in its own process (`gatewayEdgeMain.ts`, `docs/workers.md` "Client
mode"): the remote vault link, the client listener, the edge's tools and `/mcp`,
and with `--ui-config` the gateway's sign-in and page, whose built files ship as
`gateway-web/` beside it (`app/web/dist-gateway`, the UI's default `distDir`);
`vault.js`, the vault as its own process (`gateway/vaultMain.ts`,
`docs/workers.md` "Remote vault"); `codex-renew.js`, the Codex renewal child
both spawn once per renewal (`codexRenewMain.ts`); `claude-login.js` and
`codex-login.js`, the vault's login children, one per login
(`claudeLoginMain.ts`, `codexLoginMain.ts`; ADR-0005 "The login children"); and
`gateway-admin.js` and `relay.js` for client mode. Only `codex-renew.js` and
`codex-login.js` load pi. `gateway-edge.js`, `vault.js`, `gateway-admin.js` and
`relay.js` have their own wrappers, `$out/bin/pandeck-gateway-edge`,
`pandeck-vault`, `pandeck-gateway-admin` and `pandeck-relay`, with the same
environment as `pandeck-gateway`; the install check runs each without arguments
and expects its entry's usage and exit 2. The YubiKey helper `pivHelper.py` sits
beside `vault.js` and `gateway-admin.js`, which resolve it next to themselves.
The gateway reads only its environment: `DATA_DIR` (state in
`DATA_DIR/gateway/`), `ASSISTANT_GATEWAY_PORT` (8788) and
`ASSISTANT_GATEWAY_SOCKET` (the control socket, `DATA_DIR/gateway/control.sock`
by default). The optional `ASSISTANT_GATEWAY_CLIENTS` holds the client
listener's options as JSON; client mode belongs to the IDB pilot and the
self-hosted default leaves this unset, with no client listener. With
`ASSISTANT_GATEWAY_CLIENTS` set, the packaged entry runs client mode without
logins. It supplies no login drivers, preserving its closed, pi-free import
boundary; packaged logins run on `vault.js`, and a single-process client gateway
with logins remains the development entry `gatewayDevMain.ts`
(`pnpm --filter @assistant/server gateway:dev`). SIGTERM stops it: it closes the
control socket, refuses new model requests and lets open streams finish for up
to two minutes. In development, `pnpm --filter ./app/server gateway` runs the
same entry. The NixOS module runs it as its own unit, on by default ("Credential
gateway unit"). With `ASSISTANT_GATEWAY=1`, setting `ASSISTANT_GATEWAY_SOCKET`
makes the server dial that process and reconnect with backoff; without it the
in-process boot stays one-shot. Outside the module both modes stay off unless
explicitly enabled. After 10 seconds without a ready socket connection the app
shows "Credential gateway not running"; a refused or incompatible control
handshake shows "Credential gateway incompatible". The server logs the existing
explanations:

- "Pandeck's credential gateway isn't reachable, so this session can't start a
  model request. It restarts automatically; try again shortly."
- "Pandeck can't start this login while the credential gateway is unreachable;
  try again shortly."

The two long-running client-mode entries, `gateway-edge.js` and `relay.js run`,
run with mimalloc's `MIMALLOC_PURGE_DELAY=0` (Task-1447 D28). Bun's allocator
otherwise keeps freed pages for its purge delay (100 ms in Bun 1.4.2), so a
burst of push or model traffic left each process's RSS high enough to cross the
packaged gate's 64 MiB window. mimalloc reads the setting only at process start,
so each entry's first act is a guard (`relay/allocatorGuard.ts`, and its
byte-identical copy `gatewayEdgeAllocator.ts` for the edge's closed imports).
Without the setting the guard replaces the process in place with
`process.execve`: the same executable, arguments and environment, plus
`MIMALLOC_PURGE_DELAY=0` and the constant loop marker
`PANDECK_ALLOCATOR_REEXEC=1`. The PID stays the same, so systemd's main PID, the
unit's process identity, and signal delivery and the exit status reach the same
process as before. A signal that arrives during the re-exec, before the entry
has installed its handlers, takes its default action, as one arriving during any
start would. With the setting already present, from the guard or an operator,
nothing is re-executed. The marker without the setting writes
`allocator: MIMALLOC_PURGE_DELAY=0 is missing after the re-exec; not starting.`
and exits 1. A runtime without a working `execve` writes
`allocator: cannot re-execute with MIMALLOC_PURGE_DELAY=0; not starting.` and
exits 1. The guard never spawns a child instead. The guard runs before anything
else in the entry: the edge loads its composition only afterwards, and the relay
evaluates the guard as its first module. A re-executed image keeps every
descriptor not opened close-on-exec, so nothing may be open by then. The
short-lived commands, `relay.js git-credential` and `enroll` included, start as
they are. Systemd units and other bundles are unchanged.
`scripts/bun-git-push-check.mjs` proves the guard on the real bundled entries
(below).

Switch-off rollback and the CLI-compatible credential locks remain until slice
5's encrypted store. elkjs ships under the EPL-2.0 (`NOTICE`), its license text,
copyright notices and source location in `workers/licenses/elkjs/`, which the
install check requires. The web UI's Initiative map bundles @xyflow/react and
the packages under it; the web build writes their license texts, read from the
installed packages, to `licenses/third-party-web.md` in `app/web/dist` (so
`web/` in the package), fails on a package, version or holder it does not
expect, and names the file in the map's chunk. The install check requires that
file to equal what the installed packages render
(`app/web/thirdPartyNotices.ts`). `runtimeAssets.ts` captures it once at module
load and is the single server-side resolver for these files, so the bundled
module never uses its own location to infer installed asset paths. The variable
is then scrubbed before any agent starts: a worktree dev server must not inherit
production assets or identify its checkout as a packaged build. The optional
`ASSISTANT_CLAUDE_CLI_BIN` override is captured and scrubbed for the same
reason. Lazy Photon and JSDOM loaders consume the captured paths rather than
rereading the scrubbed environment. Starting the packaged bundle without
`ASSISTANT_RUNTIME_DIR` fails immediately with a named packaged-server error.

Every Claude child runs one CLI, resolved by `claudeCliPath()` in
`runtimeAssets.ts`: SDK sessions, helper and usage queries, the profile login
and the macOS sign-in check. It is the `ASSISTANT_CLAUDE_CLI_BIN` override if
set, else the packaged runtime's `claude/claude`, else the native binary the
installed Agent SDK ships for this platform (`claude-agent-sdk-<os>-<arch>`, on
Linux the running libc's package first, as the SDK orders them). A checkout uses
that binary too and never a `claude` on `PATH`, so login and sessions never run
different versions. When none is installed the start fails, naming the packages
it looked for. A NixOS host without nix-ld cannot run the SDK's binary and
points `ASSISTANT_CLAUDE_CLI_BIN` at a Claude CLI it can run.

`scripts/bun-bundle.mjs` owns the esbuild call and its plugins, so the install
check bundles its runtime probe exactly as the builder bundles `server.js`.
Every bundle it emits starts with Bun's pragma: `// @bun` for the ES modules
(`server.js`, the sync-XHR worker, the runtime probe) and `// @bun @bun-cjs`
plus the function wrapper Bun expects for the CommonJS watcher wrapper. The
pragma marks a file as already transpiled. Without it, Bun's runtime transpiler
re-parsed the 19 MB `server.js` at load and kept about 1.4 GB alive for the
module's lifetime: on a copy of production data, 1225 MB RSS at ready against
Node's 593 MB, and 295 MB with the pragma. With no transpiler, nothing supplies
an ES module's `require`, `__filename` and `__dirname`, which esbuild's CommonJS
interop still names, so the ES banner's second line defines them from
`import.meta.url` through helpers imported under `__paBun` names. The bundler
refuses an output that declares any of those names itself, in any scope. It
aliases `node:sqlite` to the small `bun:sqlite` adapter in `scripts/bun-shims/`.
The adapter covers only the `DatabaseSync` surface this server uses: the
constructor (`readOnly`, `enableForeignKeyConstraints`), `prepare`, `exec`,
`close` and `isTransaction`, and statements' `get`, `all`, `run` and `iterate`
with positional or `$`/`:`/`@`-prefixed named parameters (the grammar is below).
It keeps Node's semantics where Bun's differ: the foreign-key default, `exec()`
of a script, an absent row as `undefined`, `isTransaction` inside BEGIN and
SAVEPOINT, and `run()`'s `changes` as the statement's own rows. Bun's own `exec`
goes on past a statement that fails at step time unless it is the script's last,
so a migration guard's `RAISE(ABORT)` was lost; it also rejects the empty
statements and comment-only remainders Node skips. The adapter's `exec()`
therefore splits the script where SQLite's `sqlite3_complete` would, triggers'
inner `;` included, and runs one statement at a time: it throws at the first
that fails and runs none after it, leaving the caller's transaction to the
caller. Each statement runs only after SQLite has compiled exactly that text as
one statement, so a split SQLite reads differently throws instead of running.
Two inputs Node may accept are refused before anything runs, each with a named
`TypeError`: a script holding U+000B or U+FEFF anywhere, comments and string
literals included, because SQLite's statement splitter and tokenizer read those
two characters differently; and a statement with parameters, which Node binds as
NULL and no server caller writes. Bun would also count rows that foreign-key
actions and triggers changed, so a one-row delete with cascades reported more
than 1. The adapter reads Node's figures from `changes()` and
`last_insert_rowid()` instead. Named parameters follow Node's rules: a name the
statement does not declare (`$x` for `:x`) throws `Unknown named parameter`,
where Bun would bind NULL, and one left out binds NULL. A bare name (`x`) is
rejected rather than silently misbound, since Node would match it to any prefix
and Bun to none. Only names of the form `[:$@][A-Za-z_][A-Za-z0-9_]*` are
supported. A statement bound with an object whose SQL declares any other name
that SQLite accepts (`$foo::bar`, `$foo(bar)`, `:a$b`, any name holding a
non-ASCII character, combining marks included) throws
`Unsupported named parameter syntax`. The server binds positionally. The adapter
opens Bun with `safeIntegers` and returns integers as numbers, throwing Node's
`RangeError` for one outside ±2^53 that Bun would round. That costs about 30% on
a read of 20,000 five-column rows. A BLOB parameter is bound as a BLOB. Any
other Node member or option throws a named error rather than reading as
`undefined`: a missing `isTransaction` made every nested transaction look like
none. Bun 1.4.2 starts a synchronous spawn (`spawnSync`, `execFileSync`,
`execSync`) that was given no `env` with the current `process.env`, Node's
documented default. Bun 1.3.13 used the environment the process started with,
and a bundled `child_process` shim corrected that until 1.4.2. Otherwise the
host-tool probes and every dependency's synchronous spawn would inherit the
instance token and the integration secrets that boot deletes, so the runtime
probe asserts the live default. `Bun.spawnSync` still starts with the launch
environment, so it must never be used: server code cannot name it (its types are
Node's), and the install check fails on any bundled `Bun.spawnSync`.
`parcelWatcher.ts` loads the copied N-API addon and a bundled copy of its
upstream option-normalizing wrapper by absolute path. Every Claude SDK query
option builder and the login terminal use the packaged CLI path. For browser
work, the builder patches the MCP CLI's two package imports to local relative
paths before copying it. The server launches that CLI with the packaged Bun
executable, so browser sessions do not need Node, `npx`, a runtime npm download,
or a `node_modules` tree. The Photon shim loads its copied module and sibling
WASM from the runtime asset root. The builder also inlines JSDOM's default
stylesheet and points its separately bundled sync-XHR worker at that root. JSDOM
launches that worker with `process.execPath`, which is the packaged Bun runtime
in this package; Pandeck's current JSDOM use does not issue synchronous XHR.

pi-coding-agent reads its name and version from the `package.json` it finds by
walking up from its own file. In the package that walk starts beside `server.js`
and finds Pandeck's, so pi reported Pandeck's version, sent it to pi.dev in its
User-Agent, and pi.dev, which serves model catalogs by client version, answered
404: production offered only pi's built-in models ([Task-1466](pa://task/1466)).
The shared bundle plugins (every entry, so `server.js`, `codex-renew.js` and
`codex-login.js` alike) replace that read in pi's `dist/config.js` with pi's own
`package.json` imported at build time, and fail the build if the loader changes.
pi's install-change detection stays off: no file on disk is pi's `package.json`.

The package's install check boots from an unrelated temporary cwd and data
directory, with a fresh temporary `HOME`, so the server's one-time home
transcript import never reads the real home and its first boot records an empty
`done` (no transcript copied, nothing set aside), which the check asserts. It
applies exactly the migration set named by the packaged lock to a fresh
database, checks health, web and WebSocket service, verifies the native process
executable, restarts against the same database, and asserts the explicit file
set. A wrong-token WebSocket upgrade must be answered with an `HTTP/1.1 401`
status line within 5 s and never open. A granted port-forward session echoes 1
MiB through a local TCP target in frames of at most 64 KiB, and both the
target's end and the client's close end it. The restart is a Claude session's
whole life, driven over the WebSocket with `scripts/fake-claude-cli.mjs`
standing in for the Claude CLI through the existing `ASSISTANT_CLAUDE_CLI_BIN`
override, so no account or network is involved. The fake speaks the SDK's
stream-json protocol and answers each prompt with `Fake reply to: <prompt>`. The
session is created with a turn, opened while resident, released once unviewed,
opened by a reader from storage and released again, resumed for a second turn
with `--resume`, and deleted through the one-transaction delete. Every open must
show the model and thinking level it was created with. That boot runs the same
`server.js` under the packaged Bun with `scripts/bun-check-short-graces.mjs`
preloaded, a check-only file that shortens the two release graces to 200 ms. The
check waits for the server's `[sessions] released <id>: …` lines. Before the
first boot, in both modes, a separate boot preloads
`scripts/bun-check-collected-file-handle.mjs`, which `BUN_OPTIONS` also carries
into the spawn broker. On SIGWINCH each process that loaded it leaks three
FileHandles on a disposable file and forces collection, and it installs no
handler of its own. The server, and in broker mode the broker, must keep running
and log the production warning; without the guard, either one exits. A SIGUSR1
must leave the server running and write a private V8-format heap snapshot, and a
second one right after must write nothing. The check starts every process in its
own process group and ends every group still running before it deletes its
temporary directory, on success or failure.

Before booting, the check asserts the pragma on the first line of `server.js`,
the four other entries, the worker and the watcher wrapper. It then runs a copy
of `server.js` whose first statement after the banner prints the process's peak
RSS and exits. An ES module is parsed and linked whole before its first
statement runs, so that is the cost of parse and link alone, and it must stay
under 300 MB: 130–180 MB with the pragma, about 1.6 GB without. The check then
bundles `scripts/bun-runtime-probe.mjs` with the server's plugins and defines
and runs it with the packaged Bun, which reaches code a booted server runs only
on demand. First, in both modes, a child's managed stdio must never close a
descriptor number something else reused since. Bun 1.3.13 closed a dead child's
stdio numbers late, at GC, whatever had reused them
([Task-1231](pa://task/1231)). For 10 iterations the probe starts a detached
`sh` with managed pipes, destroys them and kills its group as a cancel or abort
does, then opens a FIFO four times into the freed numbers. After a GC, each fd
must still name its FIFO (`dev` and `ino`), and at least one iteration must have
reused a managed number, or the check proved nothing. It runs inline, where the
probe plays the server process, and in broker mode also in a separate
packaged-Bun child launched as the broker is. Bun 1.3.13 fails every shape. The
probe runs git through `gitExec.ts`, the in-process Worker and the spawn broker.
The broker must be the packaged Bun executable and lead its own process group. A
cancelled request must kill its child. A 2 MiB output against a 1 MiB
`maxBuffer`, on stdout or stderr, as text or a Buffer, must fail with
`ERR_CHILD_PROCESS_STDIO_MAXBUFFER` and come back with exactly 1 MiB of that
stream and none of the other. A bounded read cut inside a surrogate pair must
come back with the lone high surrogate, and an aborted checkout git whose
stand-in handles SIGTERM must settle only after the stand-in has written its
`done` marker and exited (the Worker's exit receipt). A binary file outside
`DATA_DIR`, holding every byte value, must come back through the Worker's file
methods with the same SHA-256, whole and in a range across a chunk edge; a file
request naming another Worker must be refused; and a handle whose connection
ended must fail without affecting one opened on the next connection. On both
served-file routes, a native open blocked by a FIFO substituted after lookup
must not hold unrelated request rejection or the connection's descriptor sweep;
a later FIFO writer must leave only the replacement connection's live handle,
which still reads its own bytes. In a temporary checkout, the worktree surfaces'
checkout reads through the Worker must answer as Bun's own `fs` does on the same
paths (existence, bigint identity, Dirent kinds, `repoLockKey`, and whole and
capped reads compared with `readFile` and `readFileSync`), and map a directory,
a FIFO with a writer, a malformed answer, a refusal and an escaping link as
`docs/workers.md` "Checkout files" states. The checkout workflows' reads must
also answer as Bun's own sync `fs`: inspect kinds and modes against `lstatSync`,
link targets (dangling, non-ASCII, invalid UTF-8) against `readlinkSync`,
failure codes and messages against the sync call's throw, and each operation
marker against `existsSync` in a main and a linked checkout. A dry-run commit
workflow over untracked fixtures must give the prompt the summaries a copy of
base's synchronous reader gives. Each checkout lifecycle method must answer as
native `fs` and base code do on a twin fixture (`mkdir` and the exclusive
`createDir` on new, existing and blocked paths; the removal ladder's first stage
and the discard and delete on a tree with 0o500 and 0o000 directories and a link
to an outside directory; the residue scan; a missing tree): the same answer or
failure code and message, the same survivors with their modes and link texts,
and the outside directory untouched. The discard's reference is written from its
contract in `docs/workers.md` ("Checkout lifecycle"): a plain `rmSync`, an owner
repair on a permission or not-empty failure, the retrying `rmSync`, and a final
repair with `{failed}`. A control first shows that the locked tree needs that
first repair: without it an unprivileged discard fails, with it the tree is
removed and the outside directory is unchanged. A stop in a checkout must
SIGTERM exactly the two sleepers the probe's direct child started there and
SIGKILL only the one that ignores SIGTERM, leaving the direct child and a
sleeper outside the checkout running, and every lifecycle request naming another
Worker must be refused with nothing changed. Over a real local socket, both
served-file routes must send the whole file to a client that stays. A client
gone before the handler runs, or while its open is held, must cost at most one
chunk read and close what was opened once. One gone mid-body must end the
handler before the file's end, with its file closed once. Killing the broker
must fail the lost request as an execution failure and kill the grandchild git
started, and the broker must come back for the next call. Signal 0 to an empty
process group must throw `ESRCH` and to a live one must not. A checkout git lost
with its broker, with the Worker connection kept and with it ending, must reject
only once its stand-in child is gone or a zombie. A second run under
`ASSISTANT_SPAWN_BROKER=0` checks the in-process fallback, the exit receipt and
the surrogate included. The probe derives a tree-watch ignore set from a small
repository's `.gitignore`, one ignored directory at the root and one nested. In
both modes it subscribes with that set through the Worker (`checkoutWatchOn`),
which must make exactly one packaged native watch and deliver the watched edits
as `watch.events`, none under the ignored directories. Ending the Worker
connection must report the watch lost only after the Worker released it; a
subscription made at once on the next connection must deliver a later edit, and
unsubscribing must leave no native watch. Before anything else, both modes seed
a database through migration 0096 with a subagent registry row and open it with
`getDb()`: the real runner must have 0097's guard refuse, record nothing and
keep the row, then apply 0097 once the row is gone. In broker mode it also runs
the SQLite paths the shim must carry: `inDbTransaction` nested in a transaction,
the links memo invalidated by another connection's commit
(`PRAGMA data_version`) and never kept from a rolled-back transaction, and the
session delete rolling its tombstone back when the session write fails. A
synchronous spawn must see a variable deleted from `process.env` as gone. The
probe starts the real package proxy, which must leave `process.env` untouched.
The proxy answers plain HTTP with 501 for every host, so the probe's own `fetch`
and `node:http` requests to an `.invalid` host must fail to resolve, while a
packaged-Bun child given `childProcessEnv()` must get the proxy's 501 for the
same URL, and git through the broker must see the bundle's `HTTPS_PROXY`. The
check removes any proxy variables it inherited from the probe's environment. pi
loads each provider's OAuth flow through a variable `import()` of a sibling file
the bundle does not have, so `piSdk/models.ts` registers the statically imported
flows (`@earendil-works/pi-ai/bun-oauth`); the probe derives `openai-codex` auth
from a ChatGPT credential the check seeds in its data directory, which fails the
way production did — every subscription model — if that registration is lost.
The check runs the probe beside a copy of the package's `package.json`, as
`server.js` runs. The probe forces a catalog refresh against a stubbed `fetch`,
and every pi.dev request must carry `pi/<version>` with the version from pi's
own `package.json`; without the bundle patch it carries Pandeck's. The check
itself exercises each adapter behavior above directly. It also compiles and runs
a Photon probe so the WASM path is covered inside a compiled Bun executable. The
probe lays out a small Initiative map through the packaged layout worker, which
covers elkjs under Bun (below). In broker mode it starts the server's credential
gateway link as `ASSISTANT_GATEWAY=1` does: its control endpoint must refuse a
worker-protocol dialer, a granted engine lease must reach a loopback fake
ChatGPT upstream with the seeded credential, `leases.json` must be 0600 in a
0700 directory without the token, and a gateway restarted without control must
still forward that lease and refuse a revoked one. It then runs the one-time
home transcript import (`docs/credential-distribution.md`) on injected scratch
directories, over one unit with an `<id>/` tree, starting from a manifest whose
last record is torn: the run must end `done` with the tail cut, installed files
whose size and sha256 match the manifest, no staging left, and its space
preflight reported as `statfs` or the fallback; a second run must answer
`already-done`, its startup gate must let that boot through, and an unreadable
import state must make the gate refuse with its operator line.
`checkProcessState` then reads its own child's start time under Bun and sees
that child running, then exited once it is killed, which login holds rely on. It
then starts the packaged `pandeck-gateway` on a temporary `DATA_DIR`
(`scripts/bun-gateway-check.mjs`): a control hello must be answered on its
socket, a request without a lease must get the gateway's own 401 refusal, its
`codex-renew.js` child must answer `failed` with exit 0 for a missing file, and
SIGTERM must exit 0 and remove the socket. The same script then pairs a
temporary vault and edge with `gateway-admin.js` and starts `vault.js` with a
fake Claude CLI (`ASSISTANT_CLAUDE_CLI_BIN`) and only `PATH`, `HOME`, `TMPDIR`,
`NODE_ENV` and `ASSISTANT_RUNTIME_DIR` in its environment. Over the link, a
Claude login through `claude-login.js` must install its credential, a cancelled
login whose CLI ignores SIGTERM and forks must leave no live member of its
process group, a Codex login must show `codex-login.js`'s first output, and
SIGTERM during a login must exit 0 only once that login's group is gone. The
vault check needs no provider network and must run without one: the Codex login
reaches for OpenAI as soon as it starts. The Nix sandbox provides that; run by
hand, use a network-less container or namespace. Last, it checks the packaged
edge with the same environment: `gateway-edge.js` must exit 2 without
`--vault-host` and on an unpaired state directory, then, paired with a fresh
`vault.js`, bring its vault link up and print no UI port. A relay enrolled
through the edge's enrollment port must get no accounts, `jira_search_issues` in
`tools.list` and, from `tools.call` and from `/mcp` on the relay's HTTP port,
the tool's "Jira is not connected" answer; a wrong MCP token gets 401. The
relay's user starts with a tool exposure policy file (Task-1551) turning
`jira_get_issue` off for Pandeck and for `/mcp`: it must be missing from
`tools.list` and `/mcp` `tools/list`, and `tools.call` and `/mcp` `tools/call`
must answer "This tool is turned off for Pandeck on the gateway page." and "This
tool is turned off for /mcp on the gateway page.". The check's own client speaks
the source's `gateway-client/1.20` through the relay's socket. The packaged edge
must also log the source relay's `relay-restarted` observation and a model-port
refusal carrying the relay's own rid, proving the reporting path under Bun
without provider traffic. A second relay on the same state with an interception
CA (ADR-0006) must serve a packaged-Bun child whose environment adds only
`HTTPS_PROXY` and `NODE_EXTRA_CA_CERTS`: its `fetch` to
`https://api.anthropic.com/v1/messages` must get the edge's marked refusal, not
the relay's 502, with no name resolved. Under Bun's TLS, a leaf of that CA for
`api.anthropic.com` must verify, one for `example.com` must fail with "permitted
subtree violation", and one for `127.0.0.1` must fail by the CA's excluded
addresses. Bun 1.4.2's BoringSSL evaluates no iPAddress constraint and reports
"unsupported name constraint type" (OpenSSL reports "excluded subtree
violation"); without the exclusion the same leaf verifies, measured 2026-11-18.
A CONNECT to an IP literal must tunnel to the edge itself. With the relay's own
certificate, a `CONNECT` on the model port must get the gateway's marked 403 in
full and a `TRACK` exactly the HTTP parser's 400 (`docs/workers.md` "Token
routes"), each closing the connection. A TLS peer without a client certificate,
or with one the edge's CA did not issue, is closed on the model and the client
port without one byte. Restarted with a `--ui-config` that names no `distDir`,
the edge must serve `gateway-web/` byte for byte with its security headers
(every file under `assets/`, the lazy section chunks included), answer `/api/me`
and `/api/accounts` 401 and `/auth/login` with the failed-sign-in redirect for
an unreachable issuer; SIGTERM must exit 0 and close every port. From an
unrelated cwd and a clean environment, it also runs the packaged browser MCP
CLI's version command and an MCP initialize plus `tools/list`, covering the
patched local imports without a workspace `node_modules`. When Chrome or
Chromium is available, the check also launches it and navigates a page. The Nix
sandbox has neither browser, so that last probe reports an explicit skip there;
the same clean-environment probe with the pinned Bun 1.4.2 passes launch and
navigation on a host with Chrome, run outside the sandbox against the built
package. The server itself keeps its deterministic bundle beside the executable
because Bun's standalone compiler randomizes its embedded module-table
encryption; the package wrapper invokes that module explicitly, while
`/proc/<pid>/exe` remains the packaged Bun executable. Bun's ordinary bundler
also emits scheduler-dependent module order and identifier names, even when
pinned to one CPU and given a lexically recreated source tree. The builder
therefore uses pinned esbuild for the server module and its two bundled helpers;
Bun remains the packaged runtime. The flake closure check rejects Node, tsx,
`node_modules`, and source derivations, then confirms pinned git and OpenSSH
remain present. The install check also scans every runtime file for the Nix
source path and build directory. CI builds the package and its closure check on
every change (`docs/ci-cd.md`), and a deployment of that commit builds the same
derivation.

The relay's observed hosts (`docs/workers.md` "Observed hosts") have a focused
packaged-runtime probe outside the install check, because it needs a local
trusted upstream in place of a real provider host. Run it with the pinned Bun:

```sh
BUN=$(nix build --no-link --print-out-paths .#personal-assistant.bun)/bin/bun
"$BUN" scripts/bun-relay-observed-check.mjs <scratch dir>
```

`scripts/bun-relay-observed-check.mjs` bundles
`scripts/fixtures/bun-relay-observed.ts` with `bundle` and
`serverBundlePlugins()`, the esbuild call that builds `relay.js`, rejects a
bundle that still imports anything but `node:` or `bun:` builtins, and runs it
under the same Bun. The fixture starts the production relay with an interception
CA, a local mTLS edge receiver and a local upstream reached only through the
relay's test seam, which must receive each host's production destination (port
443, SNI equal to the host, default verification). Under Bun's TLS it checks
request and response fidelity including repeated `set-cookie`, a 101 upgrade
with both heads and bytes both ways and no record until it closes, an untrusted
upstream's marked 502 with a failed record, and no observed request at the
edge's model port. A chunked `DELETE` body shaped like a whole `/relay/` request
must then arrive as one chunked request with the same bytes on the plain, token
and observed ingresses, the edge's ingest never reached; an observed `/relay/`
target gets the marked 403 `reserved-path`. A `GET` whose `Connection` field
nominates its `Content-Length`, its body again a whole `/relay/` request, must
then arrive with that length and the same bytes on all three ingresses, with one
record for the observed one. A `POST` answered before its upload finishes must
then be recorded once on the observed host, also when a large upload is backed
up behind the answer and its client stays idle, and the next request on each
ingress must get its own answer, the upstream never parsing the rest of that
body as a request; the backed-up record's `requestBytes` must not exceed what
the client sent. A raw TLS upstream answering in `gzip, chunked`, to a request
and as an upgrade's non-101 answer, must get the marked 502 `transfer-coding`
with none of the coded body and one failed record each. Last, the close must be
bounded. It writes only under the scratch directory and fails unless the fixture
prints its success line within 30 s. It is not part of `nix flake check` and
does not replace the install check.

The raw git push transport (Task-1447, `docs/workers.md`) has a second probe of
the same shape, run inside the loopback-only namespace:

```sh
pnpm test:loopback "$BUN" scripts/bun-git-push-check.mjs <scratch dir> [mode]
```

`scripts/bun-git-push-check.mjs` bundles `scripts/fixtures/bun-git-push.ts` the
same way and runs one bundle as five Bun processes: a raw TLS stand-in for
github.com's receive-pack, the edge (`startGateway` with an in-process vault and
OAuth stand-in), the enrolled production relay, git's credential helper and the
orchestrator, which samples their RSS from `/proc` and mints push tickets only
in memory. Mode `gate` (the default, one run of the release gate) first runs the
writer self-test (50 × 32 MiB into a sink that pauses per quantum and answers
only after its last pause, each ≤ 5 s with raw sha256 parity and at its pacing
floor; a failure is a harness defect) and the stall classifier's own positive
and negative cases, then: 3 × 512 MiB chunked with raw and de-chunked parity;
100 warm 32 MiB pushes each ≤ 5 s with a stall discriminator (10 s with neither
the client nor the fake moving; each socket's counts against its own `ss` rows)
and the model path's keep-alive pair, raw 421 and a CONNECT through the relay's
interception CA that the edge must log; a client abort; GitHub's early answers
and the cap control under a flood; the local ticket 401, counted 413, busy 503
and relay-overflow 503; CONNECT closed on a relay without interception; real git
against 413, 401, a chunked and a close-delimited 403 and two truncated answers,
each within 15 s without reset text, with the status git reported and which hop
produced it (the edge, the relay or GitHub's stand-in, from the edge's own
answer stamps), the 413 the edge's; the handed-on model sockets'
`headersTimeout`, `requestTimeout` after an early answer, `keepAliveTimeout` and
`close()`, each within its window and 150 ms of a natively listening Bun server
with the same settings, every close timed from the probe socket's own events
(the write, or for the idle `keepAliveTimeout` row the arrival of the answer's
last byte; never a polling wait); connection cost; and log and file hygiene:
tickets, and inside the edge the user token, its `Basic` forms, the refresh
token and the OAuth client values (counts only; the vault's integration record
may hold the refresh token). RSS is bounded over each process's own idle
baseline, taken per stack before its first traffic and kept through that stack's
last phase, real git included. Each 512 MiB stream's window is bounded at 64
MiB. Every other window is bounded at 64 MiB, or at 80 MiB in a loaded run, one
whose lowest 1-minute load over the warm series is 8 or more. Each window's
bound, load class, peak and final residual are recorded. Every run, loaded or
not, also reads each process's residual ten seconds after stack a's warm series,
with no traffic: at most 64 MiB over that process's startup idle baseline. Each
push's minimum RSS is recorded, not compared. Growth is judged once per head by
`soak` instead: one long-lived stack, configured as stack a and started through
the same guarded roles, runs 500 consecutive warm 32 MiB pushes; per process the
harness takes each push's minimum RSS, fits a least-squares line over pushes 101
to 500 and reports its slope, standard error and sample count. The slope may be
at most 0.02 MiB per push, the series' peak stays within the bound above for the
soak's own load class, and the residual ten seconds after it is at most 64 MiB.
A failed soak is not retried. Before the fixture, every mode bundles `relay.js`
and `gateway-edge.js` as the package does, records their sha256 and runs them
with `MIMALLOC_VERBOSE=1`. `gateway-edge.js` and `relay.js run` must re-execute
once, with nothing but mimalloc's lines before it, and show `purge_delay` 0;
`relay.js git-credential` must not re-execute. Only those facts are kept. The
fixture's edge and relay roles call the same production guard first and report
only whether the setting is in effect. The harness never sets an allocator
variable or the marker for a role and refuses to start one that has either. A
run in which any measured role reports the setting missing is invalid, neither
pass nor fail. It exits 3 with `INVALID` and ends a series. `selftest` runs the
self-test only, `regression` runs the old racy writer against the same sink in
up to three timing variants and records whether any stalls (a miss leaves the
proof to the deterministic unit test in
`app/server/src/test/gitPushRaw.test.ts`), `quick` is a short shakedown, never a
gate result, and `model` runs only the relay's handed-on model-socket rows
(`scripts/fixtures/bun-relay-model.ts`: F044 pipelining, F041 accept anchoring,
F017-G2, D38 held-message clocks from arrival) against the production
`startRelay` in this bundle, with a stand-in edge, then F050's rows on the
shipping `relay.js` built above, each run as `relay.js run` in a child of its
own with nothing added: a GET with a body and the other inputs the gate cannot
follow, each with a request behind it, must leave that child serving. `gate` and
`quick` run those rows too, last. `soak` runs the self-test and then the soak
above. `stamp` repeats the `keepAliveTimeout` row on the relay and the native
server with the answer noticed on its event and by 20 ms and 200 ms polling; per
side the close times' medians may differ by at most 20 ms. The script refuses to
run under Node; `$BUN` is the packaged Bun above. Each mode has its own deadline
(30 min for `gate` and `regression`, 75 for `soak`, 5 for `model` and `stamp`,
10 for the others). A run passes only with exit 0 and the last line
`bun-git-push-check: <mode> passed in <s> s`. The merge gate is a series of such
`gate` runs, each in a fresh scratch directory, owned by the delivery
coordinator. No qualifying series has run or passed yet, so the gate gives no
result for the packaged runtime. The bundle also runs under Node
(`node <scratch>/bun-git-push.js main <dir> <mode>`) for a runtime comparison.

The package must not use `bun build --compile` or Bun's ordinary bundler. As
observed on Bun 1.3.13, and not re-measured on 1.4.2 since the package uses
neither, the standalone compiler encrypts its embedded module table with a
random nonce, while ordinary bundles vary in module order and short identifier
names. Keeping the pinned Bun runtime and esbuild-produced `server.js` separate
avoids both sources of nondeterminism. CI builds `.#personal-assistant` twice on
separate runners and compares the NAR hashes, so a return to either path cannot
silently regress reproducibility.

### Bun runtime differences

These were found by running the whole server test suite under Bun 1.3.13 with
the adapter aliased in (recipe below). The package now runs Bun 1.4.2, and each
item says whether it was re-checked there: "fixed in 1.4.2" and "unchanged on
1.4.2" were re-measured, "found under 1.3.13" was not. All but the fixed ones
and the open one are covered by production code already or affect only test
clients:

- Fixed in Bun 1.4.2, and the reason the package pins it: after a
  `child_process` subprocess with managed pipes ended, 1.3.13 closed its stdio
  descriptor numbers late, at GC, whatever had reused them since. Every such
  spawn was exposed, in the server and in the broker: brokered children, the
  login terminal, and container, background shell and speech processes. The
  measured trigger is a child whose streams were destroyed and group killed, as
  a cancel or abort does; one that exited on its own did not trigger it. A
  standalone reproduction lost descriptors in 20 of 20 runs on 1.3.13 and in
  none of 20 on 1.4.2. The runtime probe's fd check fails on 1.3.13 (above).
- Fixed in Bun 1.4.2: synchronous spawns without `env`, or with `env: null`,
  used the start-up environment; the package's `child_process` shim for it is
  gone. `Bun.spawnSync` still does (unchanged on 1.4.2), and is kept out of the
  bundle.
- Fixed in Bun 1.4.2: `node:http`'s client was built on fetch, normalized a
  request path and could not send CONNECT. The server side of both, raw request
  paths and the package proxy's CONNECT tunnel, behaved as under Node.
- Fixed in Bun 1.4.2: nothing written to a `node:http` upgrade socket reached
  the client, so an upgrade the server refuses (wrong token, origin,
  port-forward grant) reached it as a bare close, which a proxy such as Caddy
  reported as a 502. The refusal now reaches the client with its 4xx or 503
  status line, as intended; it still never opens. The install check requires
  the 401.
- Fixed in the server: Bun 1.4.2's `execFile` can return more than `maxBuffer`
  on the stream that overflowed, stdout or stderr, text or Buffer, by a
  timing-dependent amount (up to 1,176,000 bytes against 1,048,576). Node and
  1.3.13 keep each stream's `.length` within `maxBuffer`. The spawn broker's
  handler, which serves both modes, cuts an overflowing reply's streams to that
  length (UTF-16 code units for text, bytes for a Buffer). It changes no Node
  outcome, and the runtime probe asserts it.
- Fixed in the server: Bun 1.4.2 does not collect the spawn broker's garbage on
  its own. After 30 hours of production git reads its broker held 11.9 GB
  resident and 3.8 GB swapped. Heap statistics after a forced full collection
  showed a live heap of about 2 MB, and the garbage was mostly the `Uint8Array`s
  that children's output was read into. 40,000 concurrent `git status` requests
  through the packaged broker left 853 MB resident at idle; with collections,
  105 MB. Node collects the same garbage unprompted, and bare `child_process`
  calls under Bun do too. The broker's `-e` script therefore runs `Bun.gc(true)`
  one second after a reply, never more than one pending. The in-process fallback
  does not, because it would collect the whole server heap. Measuring the effect
  takes tens of thousands of requests, too slow for the install check, so the
  runtime probe asserts only that the broker's Bun has `Bun.gc`.
- Guarded in the server and the broker: when the collector reclaims a
  `node:fs/promises` FileHandle nobody closed, Bun 1.4.2 closes its descriptor
  and then raises an uncaught `ERR_INVALID_STATE`, "A FileHandle object was
  closed during garbage collection. …". Node 24 closes it with a DEP0137
  warning, and 1.3.13 said nothing. The server's `uncaughtException` handler
  exited on it, and the broker, which had no handler, died of it. Both now ask
  `collectedFileHandle.ts`, whose one predicate the broker's `-e` script embeds
  as source, and log a warning and keep running for exactly that code and
  message. Every other `ERR_INVALID_STATE` and every other exception still ends
  the process. No production path has been shown to leak a FileHandle: 100 open,
  read and close cycles through `fileReads.ts` under each runtime left none.
  Whether one can is open in [Task-1233](pa://task/1233). The install check
  leaks some in the server and the broker, in both modes (above).
- Fixed in the adapter (found under 1.3.13): `isTransaction` was missing,
  `run().changes` counted cascaded and trigger rows (`deleteCancelledRun` checks
  for exactly 1; unchanged on 1.4.2), an undeclared named parameter bound NULL,
  and an integer past 2^53 was rounded.
- Fixed in the server (found under 1.3.13): pi loads each provider's OAuth flow
  through a variable `import()` of a sibling file, which the bundle does not
  have, so every subscription model failed. `piSdk/models.ts` registers the
  flows statically, and the runtime probe covers it (above).
- Fixed in the server: elkjs's worker script registers itself as a web worker
  wherever `self` exists, and Bun defines `self` (unchanged on 1.4.2), so
  `new ELK()` threw. `initiativeLayoutWorker.ts` removes `self` from its own
  thread's global before it loads elkjs; the server thread keeps it. The runtime
  probe covers it.
- Fixed in the adapter ([Task-1232](pa://task/1232)): Bun's `exec` swallows the
  step error of any non-final statement in a script (a trigger's `RAISE(ABORT)`,
  CHECK, UNIQUE, NOT NULL, a foreign key) and runs the statements after it; Node
  throws. Migration 0097's refusal guard is such a trigger, so under Bun it
  dropped a non-empty subagent registry. Same on 1.3.13 and 1.4.2. The adapter's
  `exec()` now runs one SQLite-confirmed statement at a time (above).
  `checkSqliteShim` and `sqliteExecScripts.test.ts` hold its cases against
  Node's, and the runtime probe runs the 0097 guard in both modes.
- `readdir` returns directory order; Node's is sorted (unchanged on 1.4.2).
  Every production caller whose result order matters sorts it.
- `os.homedir()` is read once at start-up and does not follow a later `HOME`
  change (unchanged on 1.4.2). The server never changes `HOME`, but tests do, so
  server code resolves home only through `userHomeDir()` (`userHome.ts`), which
  reads `HOME` on every call; `architecture.test.ts` rejects any other `homedir`
  use. SDK code the server runs (the Pi agent directory, `~` in native file
  tools) still calls `os.homedir()` itself, so a test changing `HOME` does not
  move it.
- `fetch` and `node:http`'s client honour `HTTP(S)_PROXY`/`NO_PROXY` from
  `process.env`, where Node's `fetch` ignores them (unchanged on 1.4.2). The
  package proxy therefore publishes its bundle to child processes only
  (`docs/package-proxy.md`).
- An `EXPLAIN QUERY PLAN` of a write statement stays active after `all()` and
  blocks the next COMMIT (unchanged on 1.4.2). Only query-plan tests prepare
  EXPLAIN.
- Fixed in the server: the bundle keeps `ws` external, so the server uses Bun's
  built-in `ws`, whose server socket has no `pause()`/`resume()` (unchanged on
  1.4.2). `attachPortForwardSocket` called both, so every port-forward
  connection failed on the 0.49.0 Bun package. `portForwarding.ts` now uses them
  only where they exist. Without them, frames are copied into a queue of 64 KiB
  chunks capped at 4 MiB per connection, so many tiny frames retain no more than
  their bytes, and empty frames are dropped. A client that overruns the cap is
  closed with 1008. `portForwarding.test.ts` runs its socket tests with Node's
  pause hidden, and the install check forwards a real session.
- That server honours none of the `WebSocketServer` options (found under
  1.3.13): `maxPayload` is Bun's 16 MiB, so the forwarding frame limit is
  checked per message, and `perMessageDeflate` is never negotiated. The session
  socket therefore deflates its own large frames (`serverFrames.ts`,
  `COMPRESSED_SERVER_FRAME_MIN_BYTES`), identically under Node and Bun, and no
  socket enables the extension. Protocol pings and pongs work, so
  `socketHeartbeat.ts` closes a session socket that misses one. A send's
  callback fires once uWS takes the frame, not once it is written; only past
  uWS's 16 MiB buffer does it wait for a drain.
- `node:net` delivers reads of up to 512 KiB, where Node's are 64 KiB (unchanged
  on 1.4.2). Forwarding splits them, because the shell refuses messages over 64
  KiB.
- `terminate()` drops frames uWS still buffers, so a target's end closes the
  socket normally (found under 1.3.13).
- uWS does not check that client frames are masked (found under 1.3.13). Other
  protocol violations close the connection, as under Node.
- On 1.3.13 and 1.4.2 alike, an `http.Server` that has served a WebSocket did
  not call back from `close()` while the client stayed open, and did once it
  closed. Shutdown does not wait for that callback; tests must not either.
- Fixed in the server (Task-1401): Bun 1.4.2's `https.Server` verifies client
  certificates, but its sockets have no `getPeerCertificate()`, so the edge's
  model port could not name the client and refused every enrolled one. The model
  port is therefore a `tls.createServer`, whose sockets carry the certificate,
  handing each admitted socket to an `http.Server` that never listens
  (`emit("connection")`). That parser enforces no header, request or keep-alive
  deadline on either runtime (Node starts that machinery only on `listening`),
  so `clientListener.ts` owns them, and `clientListener.test.ts` runs its
  stalled-header, stalled-body, long-stream, idle and close cases on both
  runtimes. Bun ignores `keepAliveTimeout` as a `createServer` option; it is set
  as a property.
- That unlistened parser, under Bun 1.4.2, destroys the connection when a
  request arrives before the previous response finished: HTTP/1.1 pipelining
  ends the connection, and a stream in progress with it. This includes
  `/mcp-transfer` sockets, whose upload is then discarded, never sealed; the
  relay serializes their requests before forwarding, so production transfer PUTs
  do not pipeline. A listening Bun `http.Server`, and Node in both shapes, serve
  pipelined requests in order. The relay sends one request at a time on each
  connection, so production traffic never pipelines; `clientListener.test.ts`
  pins the behaviour (M3b), so a Bun that serves pipelined requests fails it and
  gets the Node assertions. A request pipelined after a `/mcp-transfer` download
  GET on that parser truncates the GET's body (observed natively, Task-1714);
  pipelining clients are not in the delivery path.
- Relied on, from the runtimes' source rather than their documented API, and the
  same on Node 24.22.3 and Bun 1.4.2 (Task-1714): a `ServerResponse` is attached
  to its socket (`res.socket` set) before it emits `socket`, and a socket's
  `timeout` emits the current response's `timeout` before the server's. The
  shared file writer waits on the first and stops on the second
  (`docs/workers.md` "`/mcp` file results"). A Bun or Node upgrade revalidates
  both: the pins in `fileBodyWriter.test.ts`, `mcpTransferRoute.test.ts` and
  `transferTiming.test.ts` must pass on both runtimes.
- The relay's loopback model port is a sniffing `net` listener that hands
  sockets to an unlistened `http.Server` too, and its clients (engines on this
  machine) may pipeline. Under Bun 1.4.2 that parser loses a request whose head
  completes while the previous response runs ("Socket already assigned", thrown
  outside any handler, so the whole relay process exits: F050), so the relay
  hands it one message at a time (`relay/modelPipeline.ts`) and runs the
  deadlines from the accept (`relay/modelLifecycle.ts`; `docs/workers.md`, "Push
  tunnel").
- Bun 1.4.2's TLS client does not accept a self-signed leaf certificate given as
  its own `ca` (`UNABLE_TO_VERIFY_LEAF_SIGNATURE`); Node does. This affects only
  test clients: the packaged edge check trusts a CA-issued UI certificate, and
  the vault link's own pinned TLS passes its tests under Bun.

### Running the server suite under Bun

Run `pnpm run test:server:bun` from the repository root. Development and the
standard Vitest gate use Node 24.22.3; production ships Bun 1.4.2. Use pnpm
11.9.0 and the lockfile's Vitest and `@vitest/runner`, both 4.1.11. The manual
Bun suite checks source compatibility with the production runtime. It does not
replace the bundled install check or on-demand runtime probe above. A Bun CI job
is tracked in [Task-1722](pa://task/1722).

[`scripts/run-bun-server-suite.mjs`](../scripts/run-bun-server-suite.mjs) uses
`app/server/vitest.bun.config.ts`, including its `node:sqlite` shim. The runner
resolves `.#personal-assistant.bun` and the flake's pinned GCC runtime libraries
through Nix by default. `BUN` can name that Bun executable and `GCC_LIB` its GCC
`lib` directory when the outputs are already available. `LD_LIBRARY_PATH` lets
the native watcher find libstdc++ in tests; the package uses an rpath. The
runner creates a disposable temp directory with a nested `HOME` and a throwaway
Git identity. It launches Bun without env files and only passes an allowlist of
environment variables, not credentials, proxies or the user's Git config. Do not
run Vitest under Bun with your real `HOME`. A runtime change to `HOME` is not
sufficient for Bun's `os.homedir()`, and the setup rejects a launch `HOME`
outside its temporary directory.

The default is a full unfiltered run. The runner accepts `--shard=i/n`,
`--maxWorkers=n`, `--manifest path`, `--report-only` and Vitest file filters as
arguments after `pnpm run test:server:bun --`. Shards and filters only validate
the files they dispatch. An expected test missing from a dispatched file is
still an error. A full run also requires every expected file to be dispatched.

[`app/server/bun-expected-failures.json`](../app/server/bun-expected-failures.json)
is the canonical list. Each entry gives the exact server-relative test path,
full Vitest name including its suite prefix if any, and a cause ID. There are no
wildcards or substring matches. Product causes name an approved Task; runtime
entries are limited to the exact diagnostics they name. Do not list unknown
failures.

The checker compares the sequencer's dispatch with the lifecycle report and
requires terminal module and test accounting. It checks the pinned versions,
isolated fork workers, no retries, the recording sequencer and lifecycle runner.
A listed test must reach its body with no earlier errors, fail there, and have
no additional teardown errors. The runner calls the original Vitest callback
unchanged. Because that callback also initializes fixtures, a private, read-only
registry probe checks for registrations across the file. It reads map sizes, not
fixture values, and never replaces fixtures or callbacks. No failure in a
fixture-declaring file is eligible. Unknown registry shape or evidence fails
closed.

An unlisted failure, a listed test that skips, a non-flaky expected failure that
now passes, a stale identity, pending or missing results, init or hook failures,
suite errors and unhandled errors all breach the verdict. Existing unrelated
skips still count as skips. Vitest must exit normally and its status must agree
with the report. A listed failure remains a failed test and can make Vitest
exit 1. The wrapper's normal exit 0 means the suite comparison found no
breaches, not that Vitest reported every test passing. `--report-only` can
return 0 despite comparison breaches; inspect the Vitest exit and breaches, and
never use that mode as an acceptance gate. The runner retains scratch artifacts
when the comparison fails.

Known production limits behind the exact entries:

- [Task-1716](pa://task/1716) covers seven tests. Two early-response upload
  tests under `gateway-early-response-upload-1716` miss the expected usage
  record, on which the fresh machine hold's release depends. Separate controls
  show the Bun gateway can drop the upload tail, record success and reuse a
  desynchronized origin connection. Five local reply tests under
  `forward-finish-before-abort-1716` see `writableFinished` before abort, while
  bytes are still queued. A completion record can claim the full byte count and
  status-derived outcome even if a paused caller closes before receiving the
  full answer. The tests fail before their post-abort assertions. The separate
  relay 413 discard test now checks the incomplete upload on the wire. That
  relay path discards unread bytes and destroys the outbound request without
  reading incoming `req.complete`; the new test does not establish that Bun's
  native flag is fixed.
- [Task-1720](pa://task/1720), `handed-tls-pipelined-get-1720`: on the
  handed-TLS model port, a second pipelined request can cause the **first**
  download body to truncate or arrive empty. The second request correctly stays
  undispatched. Ordinary relay traffic serializes model requests, but direct
  pipelined traffic can reach this path.
- [Task-1721](pa://task/1721), `page-idle-destroy-misses-close-1721` (flaky): on
  Bun, the real page idle destroy can arrive without a close event, so a stalled
  reader's transfer permit and address stay held. In strict runs of the AC8
  idle-cut test, 8 passed and 2 failed; the failing trace showed the socket
  destroyed but never closed, no release and one address still reserved, while a
  passing trace released at about 1.5 s. A destroyed socket or an empty queue is
  not a real close. The user accepted this limitation in Task-1714's second PR;
  Task-1721 owns the fix, which has not landed. A later failure of the same test
  without an event trace is consistent with this mechanism but not individually
  proven. The listing covers only that exact test; it is distinct from
  transferTiming's F005 finding and [Task-1725](pa://task/1725), neither of
  which is listed. As a flaky entry it may pass or fail without a comparison
  breach; a skip, lifecycle, fixture or unknown error, or incomplete accounting
  still blocks.
- [Task-1723](pa://task/1723), `vault-peer-before-hello-1723`: an authorized
  edge key can displace the healthy vault link before hello completes. This is
  an availability loss, not credential disclosure or admission of an unpinned
  stranger.
- [Task-1724](pa://task/1724), `worktree-cleanup-symlink-dotdot-1724`: the user
  explicitly accepted the **critical** data-loss risk until the tracked fix.
  With a dual-path `symlink/..` alias, cleanup can incorrectly report
  preservation and permit removal of the only backup and branch.
- [Task-1726](pa://task/1726), `relay-drain-queued-refusal-1726`: the user
  accepted a second defect until the fix lands. During Bun relay restart or
  shutdown, a same-socket request queued behind an active request can be dropped
  without a marked 503 or refusal record. It is not forwarded upstream. The two
  entries do not establish the separate known risk of truncating an
  already-started response and possibly recording it as complete; that risk has
  no manifest entry of its own.
- [Task-1727](pa://task/1727), `relay-http10-no-host-1727`: the deliberate Bun
  gate refuses the original HTTP/1.0 request without Host with 400 before the
  relay-address fallback. The Task tracks whether to align runtimes or keep the
  refusal.
- [Task-1728](pa://task/1728), `relay-drain-partial-connect-1728`: a partial
  token-host CONNECT can close or reset during active drain without a marked 503
  or refusal record. It is not dispatched. This is separate from the
  queued-request drop in Task-1726.
- [Task-1736](pa://task/1736), `gitpush-whole-pack-race-1736` (flaky): a cut
  push whose whole pack was already forwarded may still update its ref upstream,
  even though the edge answers the cut with a refusal.
  `git receive-pack --stateless-rpc` applies a whole valid pack once it reads
  the pack trailer, without waiting for stdin EOF; a direct Git 2.54.0 run
  exited 0 after 22 ms with stdin still open and applied the ref. The edge
  forwards chunk data with no Git-payload tail hold-back, so the gateway's cut
  races Git's apply. The user explicitly accepted this behavior; there is no
  product hold-back. The mechanism predates this branch and can occur on Node
  and Bun. The accepted behavior is the race itself; what is wrong is the D12
  test's claim that a cut request applies no ref, which Task-1736 corrects. The
  identity failed at one head and passed twice at its parent, whose only change
  had no functional path to it. As a flaky entry it may pass or fail without a
  comparison breach; a skip, lifecycle, fixture or unknown error still blocks.

The named runtime diagnostics cover the unshimmed Git stat probe
(`git-enotdir-node-pin`), the raw Git route's post-destroy end and the marker
ordering (`gitpush-destroy-end-order`, `gitpush-loop-order`), the parser and
native deadline controls with production protections turned off
(`modelpipeline-socket-assigned`, `model-lifecycle-untracked`), and the TLS
verifier's diagnostic for IP name constraints (`tls-name-constraint-error`).
These entries do not cover other tests of the same product paths.

The Codex child deadline test observes the real spawn PID and verifies the same
live OS identity just before SIGTERM. It requires the matching signaled exit and
reap before the fail-closed answer, without waiting for child JS to write a PID.
A startup exit and a no-op TERM followed by the normal SIGKILL grace cannot pass
that check. The historical Bun startup latency remains unexplained and is
tracked in [Task-1729](pa://task/1729), not the manifest.

A historical inventory is not final-head acceptance. Task-1717 delivery requires
the final Node suite, build and gates, real-suite negative and shard controls,
independent paired review of every listed entry, and two consecutive full
unfiltered Bun acceptances on the exact final head with complete terminal
accounting and no unhandled errors.

### Diagnostics under Bun

Bun has no Node inspector, and Bun's default action for SIGUSR1 ends the
process. Under Bun the server instead answers `kill -USR1 <pid>` by writing a
V8-format heap snapshot with `node:v8`'s `writeHeapSnapshot`
(`heapSnapshotSignal.ts`). `index.ts` imports that module right after the boot
lock, so a signal during boot is answered too. The file goes to
`$TMPDIR/personal-assistant-heap-snapshots/heap-<pid>-<ms>.heapsnapshot`, in a
0700 directory with mode 0600, and never to `DATA_DIR`, which is backed up: a
heap holds every token the server has read. The service has no private temp
directory, so the files stay until someone deletes them. Load one in Chrome
DevTools, Memory tab, Load, and delete it when done.

Writing blocks the event loop, 2.6 s for a 24 MB heap in the install check and
proportionally longer on a production-sized heap, and each file is about the
heap's size. So the handler is bounded. It writes one snapshot at a time. A
signal within 60 s of the last snapshot's start is logged as
`[memory] heap snapshot skipped: …` and writes nothing. Before writing, it
deletes all but the newest file in the directory, so at most two are kept. The
log names each new file with `[memory] heap snapshot written to …`, and a
failure with `[memory] heap snapshot failed: …`. A dev server runs on Node,
where SIGUSR1 still opens the inspector on 127.0.0.1:9229.

The `[memory]` line names its runtime: `runtime=bun-1.4.2` in production,
`runtime=node-24.x` on a dev server. `heapUsed` and `heapTotal` are the engine's
own heap, JavaScriptCore's under Bun and V8's under Node, and are not comparable
across the two. Compare `rss`, which is also the figure to watch for growth in
production: the gap between it and the heap is native memory.

## One server per data directory

A `DATA_DIR` belongs to one server process at a time. Several stores keep
process-local state about their files: the Claude record log cursors
(`claude-session-records.md#one-writer`) most of all, where two servers would
silently replace each other's turns. The server enforces it.

- `index.ts` imports `serverBootLock.ts` first, so the lock is taken before any
  module opens the database or writes under `DATA_DIR`.
- The lock is a sequence of generation files, `DATA_DIR/server.lock.<n>`, and
  the highest one is the owner. Each records the owner's pid, its kernel start
  time (`/proc/<pid>/stat` field 22, where `/proc` exists), host name, time and
  the canonical (`realpath`) data directory it is for, and is hard-linked into
  place from a finished draft, which fails if that generation exists, so it is
  never seen half-written (`serverInstanceLock.ts`).
- A live owner makes the second server exit with status 1, naming the owner's
  pid and lock file. An owner is stale when its pid is gone, when its pid now
  belongs to a process with a different start time, when its file names a
  DIFFERENT data directory, or when the file is malformed — which includes a pid
  that is not a positive integer, since `kill(0 | -1, 0)` would signal a whole
  process group and pass for alive forever. The next server logs a stale owner
  and creates the NEXT generation. Two servers racing for one stale lock cannot
  both create the same generation, so exactly one wins and the other judges the
  winner live.
- Nothing ever removes a file another server could still be judging: a
  generation is deleted only by its successor (which judged its owner gone) or
  by its own owner, on exit after closing the database. A SIGKILL or power loss
  leaves a stale generation for the next start to supersede.

What this does not change: systemd stops the old server before starting the new
one, the dev supervisor respawns its child only after the old one exited, and a
worktree dev server runs on its own `DATA_DIR`. Tests use temporary data
directories and never start `index.ts`. CLI tools and `measure:*` scripts that
import stores take no lock. They read, and must not be pointed at a live
server's `DATA_DIR` to write.

A backup of a running server holds its live lock file. Restored into another
directory on the same host while that server still runs, the copy names the
ORIGINAL directory, so the restored server takes it over instead of refusing;
the original directory keeps refusing.

The check is local: two HOSTS sharing one `DATA_DIR` over a network file system
are not detected, and neither is one directory reached through two canonical
paths (a bind mount). Neither is a supported setup.

## Service lifecycle and environment

Service lifecycle and environment (nixos module in `flake.nix`): systemd gives
the server up to `TimeoutStopSec = 1h` to drain active agent turns on
stop/deploy; the server stops accepting new HTTP/WebSocket work, waits for
sessions/workflow hand-offs to settle, then exits through the SQLite close hook.

**Only a deploy restarts it.** The unit's store paths are the app package, its
own drain script (built from this flake's nixpkgs, not the host's), and whatever
`speech.modelDir` points at — nothing derived from the host's `pkgs`, so a host
input update cannot move any of them. `enableDefaultPath = false` drops the
coreutils/findutils/gnugrep/gnused/systemd NixOS appends to every unit, and
`LOCALE_ARCHIVE`/`TZDIR` are overridden with the hash-free forms NixOS uses for
the session environment, because `systemd.globalEnvironment` otherwise injects
the host's glibc-locales (`config/i18n.nix`) and tzdata (`config/locale.nix`)
paths into every unit.

**This depends on one precondition:** a consumer must not set
`inputs.personal-assistant.inputs.nixpkgs.follows`. That reflex — added to
deduplicate closures — collapses `paPkgs` onto the host's `pkgs`, so the drain
script and `cfg.package` rebuild from host nixpkgs and the churn returns with
nothing to notice it by. As a belt, the module leaves one setting to the host: a
host can mark the unit `restartIfChanged = false` and restart it explicitly as
the last step of a deploy, so a restart means "a release shipped". Without that,
a switch that changes the package restarts the service. It is the same shape the
module uses for `pa-pr@` previews, restarted only by `pa-pr deploy`. The unit's
`ExecStop` implements drain-then-sweep: it waits for the main process to exit,
then SIGKILLs anything left in the unit cgroup — stray processes spawned by
agent sessions (e.g. a backgrounded dev server) would otherwise survive SIGTERM
and hold the stop, and any deploy waiting on the restart, for the full timeout.
Manual recovery runbook: README "Operations". A host may wrap it in a
`personal-assistant-force-restart` root oneshot that SIGKILLs the cgroup and
restarts; the module does not define one, but its polkit rule lets
`prDeployments.deployUser` start a unit of that name.

**Out of memory: make the runaway the likely victim (best effort).** Every agent
process runs in the unit's cgroup. On 2026-09-30 a global OOM kill of an agent's
35 GB `pytest` made systemd stop the whole unit under the default
`OOMPolicy=stop`, taking down the server and every session. Production and each
`pa-pr@` preview now set `OOMPolicy=continue`, so a kernel OOM kill of one
process is logged and the unit keeps running. `OOMScoreAdjust` (option
`oomScoreAdjust`, default -900) makes the server the kernel's last choice. The
kernel adds `oom_score_adj` thousandths of the memory it chooses within to each
process's RSS + swap: RAM + swap for a global OOM, `MemoryMax` + `MemorySwapMax`
for a cgroup-local one. Children inherit the value. On a 47 GB host with 52 GB
of swap, an inherited -900 is about -89 GiB, which would shield a runaway and
kill everything outside the unit first. So children are handed back 0
(`app/server/src/childOomScore.ts`):

- the server raises the children it spawns itself right after the spawn;
- the spawn broker raises itself at start, so every git it runs starts at 0;
- a once-a-second sweep of the server's cgroup catches what vendor code starts
  (the Claude CLI and its tools, pi's bash tool).

All of it only raises, so a child that chose a higher score keeps it. -1000 is
refused because an unkillable, leaking server would stall the unit instead of
restarting. The kernel lets these unprivileged processes move between -900 and
1000 but no lower: systemd's privileged write records -900 as the floor.

`memory.{high,max,swapMax}` and `prDeployments.memory.*` (per preview instance)
render `MemoryHigh`/`MemoryMax`/`MemorySwapMax`. They are unset by default
because the values depend on the host.

- **`max`** makes the unit usually hit its own limit first. The resulting
  cgroup-local OOM then normally kills the biggest agent process.
- **`swapMax`** stops a runaway from thrashing tens of gigabytes into swap
  before any kill.
- **`high`** throttles the whole cgroup, server included, and never kills. Leave
  it unset unless that is what you want.

Budget the caps against RAM: production, plus the previews you actually run at
once times their cap, plus the host baseline, plus CI and nix-build headroom.
`pa-pr` has no concurrency limit.

None of this is a guarantee, so do not read it as "the service cannot die":

- Pressure outside the unit (other services, CI containers, nix builds,
  previews) can cause a global OOM before any cap is reached.
- The victim is the highest score, which is usually but not always the runaway.
- A process forked in vendor code keeps -900 until the next sweep, which can run
  late while the host is reclaiming.
- If the server itself is killed, `Restart=on-failure` restarts it and every
  session goes with it.
- `ManagedOOMPreference=avoid` asks systemd-oomd, which kills whole cgroups (the
  entire service), to pick anything else first. It still picks the service when
  nothing else qualifies. NixOS's defaults have oomd manage no slice, so this
  matters only once a host enables `systemd.oomd.enableSystemSlice` or
  `enableRootSlice`.

A possible follow-up, not built: run agent processes in their own delegated
sub-cgroup or scope with its own limit and `memory.oom.group`. That would
contain them far more strongly than scores can.

The server needs no special handling when something is killed:

- A shell or tool whose child is killed reports exit 137 or "killed by a
  signal".
- A killed Claude CLI fails its turn and marks its background work host-lost.
- A killed spawn broker SIGKILLs its process group, fails in-flight requests (an
  exit-receipt request once the group has exited), and restarts on the next
  request.

`unitConfig.StartLimitBurst`/`StartLimitIntervalSec` (5 in 300s) make the unit
give up rather than retry a failure restarting cannot fix — the pre-bind
refusals above. Know what that state costs: systemd then refuses MANUAL starts
too, so `systemctl start` answers "start request repeated too quickly" until
`systemctl reset-failed personal-assistant.service`. A host-provided
force-restart oneshot should run that reset before it starts the unit; a bare
`systemctl restart` from a shell does not. README has the sequence. It runs as
`cfg.user` with `HOME` set, so file-based config (`~/.gitconfig`, `~/.ssh/*`) is
already used; git clone/pull over `ssh://` remotes runs with a non-interactive
`GIT_SSH_COMMAND` (`projectProvision.ts` `PROVISION_ENV`) so a passphrase-less
key in `~/.ssh` is required. The service `path` is the HOST's, and only the
host's: the user's Nix profile dirs (`/etc/profiles/per-user/<user>`,
`/run/current-system/sw`) so spawned agents see roughly the login-shell toolbox.
There is no `extraPackages` option and no pinned base — see "Host tools" below.
A systemd service is not a login shell: shell aliases/functions are never
inherited and rc-exported env vars are absent. Nonsecret agent environment may
go in `extraEnvironment`; those values are rendered into the systemd unit and
Nix store. Secrets belong in the host-managed `tokenFile`, which systemd reads
when it starts production. Despite its historical name, this EnvironmentFile may
carry `ASSISTANT_TOKEN`, `ASSISTANT_SLACK_CLIENT_SECRET`,
`ASSISTANT_SLACK_APP_TOKEN`, `ASSISTANT_GOOGLE_OAUTH_CLIENT_SECRET`, and
`ASSISTANT_TEMPO_OAUTH_CLIENT_SECRET`; `docs/credential-distribution.md` owns
the full contract. Use a string runtime path such as `/run/secrets/...`, not a
Nix path literal or generated attribute values, so Nix stores only the path and
never the secret value. The package's own wrapper carries one variable of its
own, `ASSISTANT_BUILD_COMMIT` (`self.rev`, also set during the build so the web
bundle carries it): the source tree it was built from is gitignore-filtered and
has no `.git`, so this is the only way the running server can name its commit
for Settings → About (`docs/ci-cd.md`). The server captures the instance values
and four integration secrets it needs once, then `instanceEnv.ts` deletes them
from `process.env` before the build-info git lookup and host-tool probes, and
before the socket binds. This includes `DATA_DIR`, `ASSISTANT_TOKEN`, host/port,
origins, build identity, `ASSISTANT_CONFIG`, `APNS_CREDENTIAL_FILE`, and the
four integration secret variables named above. A dev server or external tool
started later must not inherit production's data or credential identity.
Applying schema from a checkout is separately refused by `db/migrationOwner.ts`;
see `docs/migrations.md`. `/run/wrappers` (setuid sudo) is intentionally off
PATH.

**Deployment config is the host's, not the package's.** The packaged
`config/app.json` is neutral (only `dataDir`), so a build carries no
deployment's Atlassian site, Slack workspace, or OAuth client ids. The module's
`settings` option takes that `config/app.json` shape (`jira.host`,
`google.oauthClientId`, `tempo.oauthClientId`,
`slack.{workspaceHost,teamId, clientId}`, …), renders it with `builtins.toFile`
— a path fixed by name and content, so it cannot churn the unit — and hands it
to production AND previews as `ASSISTANT_CONFIG`, the same nonsecret metadata
every build used to carry. Evaluation fails on a secret-shaped field name (the
rule `scripts/check-package-config-secrets.mjs` applies to the packaged file),
and on `dataDir` or `publicBaseUrl`, which have their own options.
`publicBaseUrl` and `apnsCredentialFile` become `ASSISTANT_PUBLIC_BASE_URL` and
`APNS_CREDENTIAL_FILE` on the production unit only. A public `https`
`publicBaseUrl` is also the Web Push contact; any other falls back to the
project's URL, which Apple's push service accepts (`docs/notifications.md`).
`user` and `prDeployments.domain` have no defaults: a host names its own.

The production unit also sets `ASSISTANT_BACKGROUND_FETCH=1` and
`ASSISTANT_BACKGROUND_PR_SYNC=1`. They assign the one production process as the
owner of periodic remote Git and pull-request provider reads. Preview units get
neither flag, so N previews cannot multiply those reads against repositories or
hosting APIs they share with production.

### Coder workspace activity

Enable [Coder activity reporting](coder-activity.md) only on the Pandeck service
that owns the workspace app. Use its actual app slug, for example:

```nix
services.personal-assistant.extraEnvironment.ASSISTANT_CODER_APP_SLUG = "pandeck";
```

`ASSISTANT_CODER_AGENT_SOCKET` can override `/tmp/coder-agent.sock` with an
absolute Unix socket path. The service must run as the agent socket's owner and
see the same socket as the agent. Leave `PrivateTmp` off when using the default
path. No user token or Coder CLI is needed. Leave the slug unset on any other
instance, including previews and checkout servers.

For [Schedule wake](schedules.md#schedule-wake), also run that instance in
[gateway client mode](workers.md#client-mode). Use a client and edge that speak
`gateway-client/1.23` or later, preserve the relay identity across ordinary
stop/start, and enroll as `<coder username>/<workspace name>`. Follow the
[Coder connection setup](coder-workspaces.md#set-up-the-connection) for the
upstream origin and token permissions. The vault must be unlocked when the wake
fires. The token stays in the gateway vault; local activity reporting still uses
the agent socket.

### Default Claude transcript import

Every boot runs the one-time import of Default Claude's transcripts from
`~/.claude/projects` (`docs/credential-distribution.md`) before the gateway, the
listener and any session start. An install without Default Claude (every fresh
one) skips it entirely, writing nothing and never reading home; with it, a first
run with no session to import records `done` without reading home. This gate
also precedes the client-mode relay link and remote login setup; a refusal
prevents either gateway mode from starting. The local transcript import does not
move or create the gateway's accounts or credentials
(`docs/credential-distribution.md`). Until the import has durably recorded phase
`copy` or `done` in `credential-profiles/claude-default/home-import/state.json`,
the service refuses to start, because a session could otherwise write
transcripts that a later attempt would set aside with the old `projects/`. A
state file it cannot read or does not recognize refuses the same way at any
later boot. Each boot renews the saved state's file and directory syncs before
accepting `copy` or `done`. A failed renewal at or below `DATA_DIR` also refuses
startup, even after `done`. Renewal stops at the existing `DATA_DIR` inclusive;
it never opens or syncs directories above it. Those ancestors need normal path
traversal permission, not directory-read permission or directory-fsync support.
The refusal stops every account, not only Default Claude, and the unit exits 1,
so systemd restarts it and each start retries.

The journal names the cause in one line starting
`[home-transcript-import] startup refused:`. It gives the operation that failed
(for example `record the import's copy state`) and the error code (`ENOSPC`,
`EACCES`, `EIO`, …). To recover:

1. Fix what the line names: free space on the data directory's filesystem,
   ownership or permissions of `DATA_DIR`, `credential-profiles/claude-default/`
   and its `home-import/` and `claude/` directories for the service user, a file
   where `~/.claude/projects` should be a directory. An unreadable `state.json`
   is restored from a backup of the data directory, never deleted.
2. Restart the service. The import resumes from its saved phase. It never
   repeats a set-aside and never copies over an installed transcript.
3. If the line says `both the destination and its set-aside exist`, something
   other than the import wrote `claude/projects/` while the old one was set
   aside. Compare the two directories, move whatever belongs to Pandeck into the
   set-aside `projects.before-home-import-<stamp>/` (whose name the state file
   holds), leave `claude/projects/` empty, and restart.

Keep every file under the data directory. Deleting `home-import/`, its state or
manifest, `claude/projects/`, a set-aside, or anything else in `assistant-data`
is never a supported recovery: without the state the import sets the current
`projects/` aside again. Once the boundary is durable, low space or a failed
copy no longer stops the service. The import logs the reason and continues on
the next boot.

## Credential gateway unit

The NixOS module runs the credential gateway in its own unit,
`personal-assistant-gateway`, on by default (option `gateway.enable`). The unit
runs the packaged `pandeck-gateway` as the service user, with the production
base environment and PATH and the same `DATA_DIR` (state in
`DATA_DIR/gateway/`). Its model port is `127.0.0.1:<gateway.port>` (8788). Its
control socket is `/run/personal-assistant-gateway/control.sock`, in a 0700
runtime directory that survives the gateway's restarts. The server unit gets
`ASSISTANT_GATEWAY=1`, the same port and the socket. Set the model port only
with `gateway.port`; the module fixes the socket. The gateway unit reads neither
`tokenFile` nor `extraEnvironment`, so a port, socket or switch set there
reaches only the server and splits it from its gateway. The server wants the
gateway and starts after it, but does not require it or share its lifetime: the
server boots without a gateway and shows its status, and restarting either one
never restarts the other.

**Only the operator restarts it.** The unit has `restartIfChanged = false`, so a
deploy that changes the package leaves the running gateway alone. New gateway
code takes effect at `sudo systemctl restart personal-assistant-gateway`. A
server restart, deploy or stop never reaches it: its processes live in its own
cgroup, outside the server's drain-then-sweep. Restart the gateway after a
release that changes it, or when the app shows "Credential gateway
incompatible". After a crash systemd restarts it after 2 seconds and gives up
after five starts in five minutes; then run
`sudo systemctl reset-failed personal-assistant-gateway` before starting it.

**Stop and drain.** A stop signals only the gateway process (`KillMode=mixed`).
It closes the control socket, refuses new model requests, lets open streams
finish for up to two minutes and waits for a running Codex renewal child.
systemd kills whatever remains at three minutes. A stream still open after the
drain drops, and its engine retries. While the gateway is down, the server
redials with backoff under the same server boot. Engine leases are kept in
`DATA_DIR/gateway/` and work again after the reconnect. After 10 seconds without
a gateway the app shows "Credential gateway not running", and opens and logins
get the explanations under "Bun package". Check the unit with
`systemctl status personal-assistant-gateway` and
`journalctl -u personal-assistant-gateway`. The server logs
`[gateway-link] unavailable: …` and `control connection ended: …` lines while it
cannot reach the gateway.

The unit sets no `PrivatePIDs`, `ProtectProc` or `PrivateTmp`, because login
holds check the server's login processes. Any process running as the service
user can connect to the control socket. That is no wider than its existing
access to the token files.

**Switching on.** Deploy while no agent turn or login is running. The switch
restarts the server with the gateway on and starts the new gateway unit. From
then on the gateway is the only refresher of Claude and Codex logins
(`docs/credential-distribution.md` "Credential gateway service"). Activation
does not touch running previews (`restartIfChanged = false`), so each keeps the
gateway off until you run `sudo pa-pr deploy <n>` for it. A restart is not
enough: only deploy writes the preview gateway's package and socket into the
instance env file and starts `pa-pr-gateway@<n>`. List running previews with
`systemctl list-units 'pa-pr@*'`.

**Rollback.** Set `services.personal-assistant.gateway.enable = false` and
deploy. This is the only supported rollback. It sets `ASSISTANT_GATEWAY=0` on
the server and on previews and removes both gateway units, so the engines
refresh their own tokens again. Setting only the server's switch, in `tokenFile`
or `extraEnvironment`, is not a rollback. The gateway unit would still exist,
wanted by the server and by `multi-user.target`, so the next server restart or
boot starts it again. It keeps the server leases in `DATA_DIR/gateway/` and
renews every due token that a live lease covers, without any new request, so it
would refresh beside the engines.

Activation stops the removed `pa-pr-gateway@<n>` units but not the previews:
each running `pa-pr@<n>` keeps `ASSISTANT_GATEWAY=1` and keeps redialling a
gateway that is gone. Restart each one with
`sudo systemctl restart 'pa-pr@<n>.service'`, or redeploy it with
`sudo pa-pr deploy <n>`. Token files keep their format, so both directions read
them. Switch-off rollback and the CLI-compatible credential locks remain until
slice 5's encrypted store.

## Own gateway units

A plain NixOS host can run its own client-mode gateway: the packaged edge and
vault (`docs/workers.md` "Client mode", "Remote vault") under a dedicated system
user, apart from the service user. It is off by default
(`services.personal-assistant.ownGateway.enable`). Off, the module renders
exactly what it renders without it. On, the production server, the local gateway
unit and the previews are unchanged: pointing a Pandeck at this gateway as a
client is a separate step, described in "Gateway client units" below.

**User and state.** The units run as `ownGateway.user`/`group`
(`pandeck-gateway`) with the fixed `uid` and `gid` you set, which are required.
The vault's `accounts/` tmpfs is owned by those ids. State lives under
`ownGateway.stateDir` (`/var/lib/pandeck-gateway`, root's, 0755): `edge/`,
`vault/` and `seal/` are 0700 and the gateway user's. `ui-tls/` is 0755, so a
reverse proxy can read its certificate. The service user cannot read any of it.

**Units.** Everything binds to 127.0.0.1.

- `pandeck-gateway-setup`, a oneshot that stays active. It makes the software
  seal key `vault.recipientKeyFile` (`seal/recipient-key.pem`, P-256, 0600) if
  it is absent, and never replaces it. It adds the key as the vault's `software`
  recipient. It pairs the vault and the edge (`vault-init`, `vault-pair`,
  `vault-init --edge-cert`). With the page on and no `ui.certFile`, it makes a
  self-signed pair for `localhost`/`127.0.0.1` in `ui-tls/` once. Every step
  reuses what exists, and it prints no key.
- `pandeck-vault`: `pandeck-vault --state-dir <stateDir>/vault` on `vault.port`
  (8794). It has a private tmpfs over `vault/accounts` (`TemporaryFileSystem=`),
  its control socket in `/run/pandeck-vault` (0700) and
  `KillMode=control-group`.
- `pandeck-gateway-edge`: `pandeck-gateway-edge --state-dir <stateDir>/edge`
  with fixed `edge.port` (8789), `edge.modelPort` (8790), `edge.clientPort`
  (8791) and `edge.enrollPort` (8792), because enrollment tells clients those
  ports. It reaches the vault over the pinned link and stops with
  `KillMode=mixed`.

Vault and edge both require setup and start after it, and the edge wants the
vault and starts after it. Both are wanted by `multi-user.target`, so boot and
the activation that enables the option start all three. Both restart on failure
after 2 seconds, give up after five starts in five minutes and are killed 3
minutes after a stop. Both run with `UMask=0077`, `ProtectHome`,
`NoNewPrivileges` and `PrivateTmp`.

**Only the operator restarts them.** All three units have
`restartIfChanged = false`. The whole `Requires=` chain needs it, because NixOS
stops a unit whose required unit it stops. A deploy therefore never stops or
restarts any of them, and model streams and page sessions survive it. Apply a
release or a changed vault or edge definition with
`sudo systemctl restart pandeck-vault` or `pandeck-gateway-edge`. A changed
setup input such as the TLS directory takes
`sudo systemctl restart pandeck-gateway-setup`, which by `Requires=` also
restarts the vault and the edge. A deploy never reruns setup, which is safe
because nothing in it depends on the package version.

`vault.recipientKeyFile` is immutable after first setup. Setup refuses a
conflicting persisted software recipient path or a missing/changed registered
key before adding recipients or making a replacement key. Moving the same key is
not supported by setup, and adding a fresh key does not reseal existing records.
Keep the original key, path and configuration. If setup refuses after a path
change, restore the original configuration and key at its registered path before
restarting. Key relocation or rotation requires a separately reviewed manual
relocation/rotation/reseal procedure; this module provides none. Do not delete
the old key or edit recipient metadata to bypass the refusal. Changing
`stateDir` also changes the default key path; it is not a data migration.

`stateDir` and file paths must be absolute and use only letters, digits, dot,
underscore, slash and hyphen. Whitespace, systemd specifiers and other field
syntax are refused at evaluation.

**Automatic unlock.** A sealed vault starts locked. After each vault start
(`ExecStartPost`) a helper waits up to 30 seconds for the control socket, then
lists the recipients. It unlocks only when the listing succeeds and holds at
least one row, every row a well-formed `software` row. A `piv` (YubiKey)
recipient leaves the vault locked for `gateway-admin unlock` by hand. A missing
socket, a failed or empty listing, or any unexpected row is a failure that does
not unlock, and the unit restarts. The listing and the unlock are separate
reads, so change recipients only while the vault is unlocked, never during a
vault (re)start. The software seal protects against other OS users and against a
copy of the state directory without the key. It does not protect against root.

**Back up the seal key.** Copy `seal/recipient-key.pem` as root after the first
start. Without it every sealed record is lost: accounts need a new login and
integrations a reconnect.

**The page** (`ui.enable`). The edge gets `--ui-config` with a config rendered
from options: `ui.port` (8793), `ui.publicOrigin` (canonical
`https://lowercase-host[:port]`, with no path, query, userinfo or fragment and
no `xn--` labels; omit `:443`, use no leading zeros in ports or IPv4 addresses,
and give a host name no last label that reads as a number, such as `1`, `0x1f`
or `0x`; a canonical dotted-quad IPv4 address is fine), the certificate pair
(`ui.certFile`/`ui.keyFile`, or the generated one), `ui.oidc.{issuer,clientId}`
(Google by default), the allow rule (`ui.allow.{emails,emailDomains,claims}`, at
least one email or domain; the first admitted sign-in creates its user),
`ui.githubPersonalTokens`, `ui.mcpOAuth` (default off: serves the gateway's
tools at `<publicOrigin>/mcp` to harnesses that sign in on the page,
`docs/gateway-mcp.md`), `ui.context7` and `ui.braveSearch` (Task-1609, default
off: the edge offers Context7 or Brave Search keys and `keyed.api` only when
on), `ui.tempo` (Task-1608, default off: the edge offers the Tempo API token
card and `tempo.api` only when on; it needs a vault of `gateway-vault/1.11` or
later), `ui.forgejo.baseUrl` (Task-1627, default null: a canonical HTTPS origin
as for `ui.publicOrigin`, at most 2048 characters; when set, the edge offers the
Forgejo token card and `forgejo.api` for that instance; requires
`gateway-vault/1.6` or later), `ui.slackUserTokens` and an optional
`ui.atlassian.{site,emailFromSignIn}`. `ui.slackUserTokens` (Task-1620, default
`false`) renders `slack = { userTokens = true; }`: each user pastes their own
Slack user token (`xoxp-`) on the page, with no Slack OAuth client and no
rotation; the module renders no `slack.clientId`, so it is the deployment's only
Slack mode. The vault must seal (`vault.recipients`). With `google.clientId` the
page offers "Connect Google", and the vault gets `--integrations-config` with
that client. The client secret stays with the vault. Put the page behind a
reverse proxy on the same host that trusts `ui-tls/cert.pem` with server name
`localhost`. Add `<origin>/auth/callback` and, for Google,
`<origin>/auth/google/callback` to the OAuth client's redirect URIs.

**Secrets.** `ui.oidc.clientSecretFile` and `google.clientSecretFile` are
absolute runtime paths outside the Nix store, such as a root-owned 0600 file
from the host's secret manager. They are strings, never Nix paths, so they are
not copied into the store. Each reaches only its unit, through
`LoadCredential=`. At each start an `ExecStartPre` helper reads the credential
and writes the page config (`/run/pandeck-gateway-edge/ui.json`) or the vault's
`/run/pandeck-vault/integrations.json` as a 0600 file from a secret-free store
base. A missing or empty credential fails the start and leaves no file. No
helper prints a secret.

**Guards.** Evaluation refuses, with messages starting
`services.personal-assistant.ownGateway:`, any of these: a noncanonical
`ui.forgejo.baseUrl`; `uid` or `gid` unset; a port of 0 or a duplicate among the
six; a port equal to `port` or `gateway.port`, or at or above
`prDeployments.portBase` with previews on; a page whose origin is not
`https://host[:port]`, or that lacks the OIDC client id, its secret file or an
allow rule; only one of `ui.certFile` and `ui.keyFile`; a `google.clientId`
without a secret file or the reverse; and any secret file
(`vault.recipientKeyFile`, `ui.keyFile`, both client secrets) that is relative
or under the store.

**Admin.** `pandeck-gateway-admin` is on the system path. Run it as the gateway
user with that state, for example
`sudo -u pandeck-gateway pandeck-gateway-admin --state-dir /var/lib/pandeck-gateway/vault vault-recipient list`.
Check the units with `systemctl status pandeck-vault pandeck-gateway-edge` and
`journalctl -u pandeck-vault -u pandeck-gateway-edge`. A healthy start logs
`unlocked: …` from the vault's unlock and `vault link up` from the edge.

**Rollback.** Set `ownGateway.enable = false` and deploy. That removes the
units, the user and the tmpfiles rules. `/var/lib/pandeck-gateway` stays, seal
key included.

## Gateway client units

`services.personal-assistant.gatewayClient.enable = true` adds the packaged
`pandeck-relay` wrapper and two units. Defaults leave the production server,
local gateway, own gateway and PR previews unchanged. `applyToServer` and
`git.enable` both default to `false`.

The relay runs as the Pandeck service user and its configured group, with state
in `stateDir`, default `/var/lib/pandeck-relay`, mode 0700. Its identity files
are 0600. It listens on loopback `port`, default 8795, and the 0600 socket
`/run/pandeck-relay/client.sock` in a 0700 runtime directory. Anyone running as
that user can use the socket and read the client identity and MCP token. That is
the intended client capability, not access to the gateway user's account and
integration credentials.

`pandeck-relay` starts only when `stateDir/edge.json` exists. With
`enroll.automatic`, defaulting to `ownGateway.enable`, it wants and starts after
`pandeck-relay-enroll`. That root oneshot wants and starts after the own gateway
edge. It waits up to 120 seconds for the edge TLS state and enrollment listener.
It selects exactly one signed-in gateway user by `enroll.email`, defaulting to
the sole `ownGateway.ui.allow.emails` entry. With no match, sign in on the page,
then run `sudo systemctl restart pandeck-relay-enroll` and
`sudo systemctl start pandeck-relay`. Ambiguous matches fail without minting a
code. Automatic enrollment requires both the own gateway and its page.

The helper runs the admin CLI as the gateway user and enrollment as the Pandeck
user via an absolute `setpriv` wrapper with supplementary groups initialized.
The code travels directly from admin stdout through a pipe to relay stdin, never
through argv, a file, a shell variable or the journal. Only the public CA is
written to `/run/pandeck-relay-enroll/ca.pem`. A completed identity skips all
enrollment calls. For a remote gateway, set `enroll.automatic = false` and use
`pandeck-relay enroll --state-dir /var/lib/pandeck-relay --gateway <host:port> --ca <public-ca.pem>`
as the service user, supplying the code on stdin, then start the relay. Do not
put codes in command lines or shell history.

Both units have `restartIfChanged = false`. Deploys do not restart the relay or
rerun enrollment. Apply a relay release with
`sudo systemctl restart pandeck-relay` at a quiet moment, since a restart drops
open model streams. The relay wants enrollment, never requires it. Enrollment
failure skips the relay without disturbing the production server. When the relay
verifies that its credential was revoked, `pandeck-relay run` logs
`this client was revoked on the gateway; re-enroll` and exits 3. The unit sets
`RestartPreventExitStatus=3`; other failures keep the existing restart policy.
It preserves the private runtime directory across stops so the local Pandeck
server can read the relay's fixed status file beside the socket even after exit.
The relay clears that file after both listeners bind and checks the enrolled
identity again. A failed start leaves the previous result in place.

Lost or revoked identity needs operator recovery: stop the relay, revoke the old
client on the gateway if it is still active, remove only its relay identity
files, then restart enrollment and the relay. Pandeck resumes connecting when
its relay clears the old status. If it learned of revocation only through the
handshake and had no status file, restart the Pandeck server as well. Never
remove identity state while it serves the main instance.

`gatewayClient.gitConfigFile` always names a generated file. It includes
`/home/<user>/.config/git/config` then `/home/<user>/.gitconfig` before the
GitHub read block. Each credential block clears earlier helpers and installs
`/run/current-system/sw/bin/pandeck-relay git-credential --socket /run/pandeck-relay/client.sock`.
`git.pushOwners`, default `[ ]`, adds a `pushInsteadOf` rewrite per owner for
HTTPS, scp-style SSH and `ssh://git@github.com/` remotes. Owners must be unique
lowercase GitHub names and match the URL's casing. This is a routing
convenience, not an edge authorization boundary. With `git.fetchThroughRoute`
on, an explicit `remote.<name>.pushurl` starting with `https://github.com/` also
takes the route regardless of owner, because Git applies `insteadOf` to it.

`git.fetchThroughRoute` defaults to `ownGateway.enable`. It adds a global
`insteadOf` rewrite from `https://github.com/` to the relay's `/github-git/` URL
and an identity `pushInsteadOf` for `https://github.com/`. The identity rule
keeps ordinary HTTPS pushes direct unless a longer owner rewrite wins. SSH
fetches keep using SSH. Either a nonempty `git.pushOwners` or
`git.fetchThroughRoute` adds the loopback credential block. The placement rule
in `docs/workers.md` still applies: no later repository, worktree or
command-line credential helper may follow the generated blocks.

The generated file reaches the exported environment as `GIT_CONFIG_GLOBAL` only
with `git.enable`. This overlay is read-only. Normal Git lookups follow its
includes; file-scoped reads must opt in with
`git config --global --includes --get user.name` or `user.email`. Pandeck's
read-only `git_setup_read` does so. Bare `git config --global --get` does not
follow includes, and `git config --global` writes cannot lock the Nix-store
overlay. To change native user settings, the operator runs, outside the injected
environment, for example
`env -u GIT_CONFIG_GLOBAL git config --global user.name "Your Name"` and the
same command for `user.email`. The overlay then reads those updated native
values. Arbitrary tools that insist on writing the injected global file are not
supported; configure them outside that environment, not by making the overlay
writable. Do not move the generated blocks into `GIT_CONFIG_SYSTEM`: system
config precedes user globals, so later native helpers could be reintroduced
after the reset and store gateway credentials. Keeping native includes before
the reset is part of the credential-safety contract.

For GitHub over HTTPS on an own gateway without a GitHub App, enable
`git.enable`, turn on the page's `githubPersonalTokens` switch and store a PAT
on the page. Changing that switch requires an edge restart. The edge reads that
PAT for each routed request and never sends it to the client. A direct HTTPS
request that does not take the route still uses the read helper, not a local
credential. Git LFS endpoints derived from routed remotes are not served.
Nothing writes `/etc/gitconfig`. `gatewayClient.environment` is read-only and
always exports
`ASSISTANT_GATEWAY_RELAY = "/run/pandeck-relay/client.sock,8795"`, using the
configured port. `applyToServer = true` gives that environment to the production
unit before `extraEnvironment` overrides and adds relay wants/after ordering. PR
previews never receive either variable and keep local credentials. Slack page
configuration is not changed here; pasted Slack user tokens are Task-1620.

Evaluation rejects unsafe state paths, colliding ports, ports at or above the
preview range, invalid or duplicate owners, automatic enrollment without the own
gateway page, and an ambiguous default email. Messages start with
`services.personal-assistant.gatewayClient:`.

### Releasing `/mcp` transfers

`/mcp` uploads (`docs/workers.md` "`/mcp` transfers") need the edge and every
relay to be at least the Task-1470 release. Deploy the edge first, then restart
each relay (`sudo systemctl restart pandeck-relay`, at a quiet moment as above);
a deploy does not restart a relay. Until it is restarted, `gateway_upload_begin`
through it answers "Uploading through this relay needs a newer relay; nothing
was uploaded." and reserves nothing; every other tool keeps working. A new relay
against an old edge changes nothing.

`/mcp` downloads above 11,534,336 bytes (Task-1714) are an edge-only release:
relays at the Task-1470 release already forward the GET and name their port, so
no relay is restarted or redeployed. Through an older relay a large download
answers "Downloading a file over 11534336 bytes through this relay needs a newer
relay; nothing was downloaded." and holds nothing; smaller downloads keep
answering inline.

**Reverse proxy.** The relay path does not pass the page's reverse proxy; the
direct path does. nginx's default response buffering would read a 100 MiB
download as fast as the edge sends it and spool what exceeds its memory buffers
to disk, so the user's file lands on the host and the edge's 120 s writer bound
and file permit no longer cover the client's read. The edge sends
`x-accel-buffering: no` on every download as a backstop, but the location itself
must say:

```nginx
location /mcp-transfer/ {
    # proxy_pass and headers as for the page's other locations
    proxy_http_version 1.1;
    proxy_buffering off;
    proxy_request_buffering off;
    client_max_body_size 100m;
    proxy_read_timeout 330s;
    proxy_send_timeout 330s;
    access_log off;
}
```

- `proxy_buffering off` and `proxy_request_buffering off`: stream both ways.
- `client_max_body_size 100m`: the largest upload.
- `proxy_http_version 1.1` to the upstream.
- `proxy_read_timeout` and `proxy_send_timeout` above 300 s (330 s is deployed).
  They bound upload inactivity behind the edge's 300 s request backstop; they
  are not the GET writer's 120 s upper bound, which the edge enforces itself. A
  direct page reader can be cut earlier by the page socket's 10 s inactivity
  timer. Native progress semantics are not verified, so the 120 s bound does not
  guarantee a successful download. The direct path remains disabled in
  production pending Task-1719; relay connections do not use the page idle
  timer.
- No access log for the location (`access_log off`, or a `log_format` without
  `$request` and `$request_uri`): a default line holds the address id. The error
  log must not quote the request line either; the production edge runs
  `error_log … crit`, which never does. Neither log may record `Authorization`.

The production edge already has these settings. Another proxy must stream the
response the same way and follow the same logging rule. Before direct `/mcp` is
turned on in production (Task-1719), confirm on the host that a large direct
download leaves nothing in nginx's temp directory and that neither nginx log
holds an id or `pgt_`; that check is not part of this release.

**Live test.** After a release, run it once through a relay and once over a
direct connection, with the Atlassian connection on and both write tools on for
`/mcp`. In Claude Code, ask the agent to:

1. Attach a small text file and a small binary file (a few KiB of random bytes)
   to a new child page of "Gateway write test" in Confluence. Approve one upload
   command at a time; decline any offer to always allow `printf *`.
2. Read both back with `confluence_download_attachment` and compare each file's
   byte count and SHA-256 with the local file (`wc -c`, `sha256sum`).
3. Attach a file to a new issue under TW-1 in Jira, read it back with
   `jira_download_attachment` and compare the same way.

4. For downloads (after a Task-1714 release, through a relay; directly once
   Task-1719 turns direct `/mcp` on): attach a file of about 20 MiB of random
   bytes to a new child page of "Gateway write test", then read it back with
   `confluence_download_attachment`. The answer is a download command; approve
   it on its own and compare the saved file's byte count and SHA-256 with the
   local file and with `transport.sha256`. A small file still comes back inside
   the result.

Every comparison must match. Then check that the gateway page's request log
shows the transfer requests only as `/mcp-transfer`, and that no `pgt_` secret
or address id appears in the edge or relay journal (or, for a direct download,
nginx's logs).

**Timing on the deployed page.** Run these against the page's own listener (a
reverse proxy that buffers request bodies hides the bounds), with the `mcpOAuth`
switch on:

- A POST that sends its headers at once and then trickles its body is closed
  about 5 s after the headers.
- A POST that trickles both headers and body is closed at most about 10 s after
  its first byte: up to 5 s for the headers, then 5 s for the body.
- A 100 MiB direct upload (begin, then its command with a 100 MiB file)
  succeeds: only an admitted upload extends the body bound, up to 300 s.

```sh
python3 - <page host> <header seconds> <<'PY'
import select, socket, ssl, sys, time
host, header_s = sys.argv[1], float(sys.argv[2])
head = (f"POST /oauth/token HTTP/1.1\r\nHost: {host}\r\n"
        "Content-Type: application/x-www-form-urlencoded\r\n"
        "Content-Length: 400\r\n\r\n").encode()
s = ssl.create_default_context().wrap_socket(
    socket.create_connection((host, 443)), server_hostname=host)
start = time.monotonic()
def closed():
    if not select.select([s], [], [], 0)[0]:
        return False
    try:
        return s.recv(1) == b""
    except OSError:
        return True
try:
    for i, byte in enumerate(head + b"a" * 400):
        if closed():
            break
        s.send(bytes([byte]))
        time.sleep(header_s / len(head) if i < len(head) else 0.1)
except OSError:
    pass
print(f"closed after {time.monotonic() - start:.1f} s")
PY
```

Header seconds `0` is the first case (closed after about 5 s), `4` the second
(about 9 to 10 s). Change 443 if the page listens elsewhere.

### Second instance and host enablement

Host enablement and the live check require the user's go after merge. They were
not performed as part of this module change. Keep main in local mode until
Task-1611, and never read, copy, reset or write `~/pa-data` for this test.

1. With the own gateway deployed, sign in with the allowed account and add the
   Claude or Codex account to test. Pin the merged Pandeck revision in host
   config and set `gatewayClient.enable = true`. Leave `applyToServer` and
   `git.enable` off. Deploy at a quiet moment; changing the package pin still
   restarts the production server as any package update does.
2. As the service user, run `mkdir -m 0700 /home/thasso/pa-data-client`. This
   must refuse an existing directory. Do not reuse old state silently. A copy of
   production state would resume copied schedules, queues and agent work against
   real checkouts. An empty directory has none of that work and the server mints
   its own browser token there.
3. Define a host-only unit, not wanted by boot, along these lines:

   ```nix
   systemd.services.pandeck-client = let
     pa = config.services.personal-assistant;
     prod = config.systemd.services.personal-assistant;
   in {
     description = "Pandeck second instance for gateway client tests";
     after = [ "pandeck-relay.service" ];
     wants = [ "pandeck-relay.service" ];
     inherit (prod) path;
     enableDefaultPath = false;
     environment = (builtins.removeAttrs prod.environment [
       "ASSISTANT_GATEWAY_SOCKET" "ASSISTANT_PUBLIC_BASE_URL" "APNS_CREDENTIAL_FILE"
       "ASSISTANT_STT_MODEL_DIR" "ASSISTANT_STT_STREAMING_MODEL_DIR"
       "ASSISTANT_TTS_PYTHON" "ASSISTANT_TTS_MODEL_DIR"
     ]) // pa.gatewayClient.environment // {
       DATA_DIR = "/home/thasso/pa-data-client";
       ASSISTANT_PORT = "8796";
       ASSISTANT_ALLOWED_ORIGINS = "https://pa-client.example.com";
       ASSISTANT_GATEWAY = "0";
       ASSISTANT_BACKGROUND_FETCH = "0";
       ASSISTANT_BACKGROUND_PR_SYNC = "0";
       ASSISTANT_SLACK_APP_DISABLED = "1";
       ASSISTANT_STT_DISABLED = "1";
     };
     serviceConfig = {
       User = pa.user;
       ExecStart = lib.getExe pa.package;
       WorkingDirectory = pa.workingDir;
       Restart = "on-failure";
       RestartSec = 5;
       TimeoutStopSec = "2min";
     };
   };
   ```

   Do not copy the production `EnvironmentFile` or token. Inspect any host
   `extraEnvironment` overrides before inheriting `prod.environment`; only
   nonsecret settings belong there. The second instance still has the real
   service-user HOME, so a session started there can act on real checkouts. Use
   a new scratch session without a project for the live check.

4. Add DNS and a Caddy vhost for the client origin with the main vhost's access
   restrictions, proxying to `127.0.0.1:8796`. Deploy the host unit and proxy,
   then start `pandeck-client` manually. No new OAuth redirect is needed.
5. Verify enrollment and relay active; the enrollment journal shows only the
   relay's client id, not a code. Verify state directory 0700, identity files
   0600, socket 0600, all owned by the service user; gateway registry files must
   remain the gateway user's. Compare production Environment/Wants/After hashes
   before and after enablement without printing environment secrets. Check the
   second instance has no Slack Socket Mode connection or home transcript
   import, sees the gateway accounts, and answers one scratch Claude turn
   through the gateway. Confirm its own `.assistant-token`, no local
   credential-profile tokens and no `GIT_CONFIG_GLOBAL`. A second package-only
   activation must leave relay MainPID and enrollment activation time unchanged.
   These real privilege-transition and lifecycle checks remain deferred until
   host enablement; the focused Nix checks use stubs, not real systemd services.

**Settings at the Task-1611 switch.** Shared settings live in the gateway
profile once a box initializes it (`settings.md` "Initialization"), and the
first box to connect seeds it. Do these in order:

1. At the Task-1611 switch, **connect the main instance to the gateway first**,
   so its saved settings seed the profile through the automatic initialize.
2. If a second instance on a fresh `DATA_DIR` connected first, for example
   during step 5's live check on this release, it has already seeded
   near-default values. After the main instance's first connection, open
   Settings → About on the main instance and run "Replace gateway settings with
   this box's".
3. The profile holds no secrets. In client mode credentials and the settings
   bound to them are already gateway-held, in its separate credential store.

Stop the second instance when unused and before Task-1611. To roll back, stop
and remove its host unit and set `gatewayClient.enable = false`. That removes
the relay units, wrapper and tmpfiles rule but retains `/var/lib/pandeck-relay`;
revoke its client separately. Disabling restores local production mode if
`applyToServer` had been on. Fresh second-instance data is the operator's to
remove, never production data. There is no data migration.

## Host tools

The agents' toolchain is the HOST's, not vendored. The service PATH is exactly
`/etc/profiles/per-user/<user>` then `/run/current-system/sw` — two hash-free
paths, which is what keeps the unit invariant under host input updates. The
module offers no `extraPackages`: a host `pkgs` derivation on this PATH was the
last remaining way to move the unit on an unrelated update, and adding a tool to
the host's `environment.systemPackages` or the service user's profile reaches
the service through those same two entries without touching the unit at all. The
one exception is the package wrapper, which prefixes its own pinned `git` and
`openssh`. Note the scope: `--prefix PATH` applies to the whole server process
environment, which children inherit, so an agent's shell resolves the vendored
pair too. `git` and `ssh` are therefore the two documented exceptions to "agent
tools are host tools" — guaranteed regardless of the host, and the only case
needing precedence over it.

### External MCP subprocess environment

External MCP processes do not receive a copy of the server's environment. Their
inherited base is an allowlist of host/runtime settings: PATH, HOME, temporary
directories, locale and timezone, proxy and CA configuration, desktop display
variables, and the Playwright browser cache. Integration credentials, model
provider credentials, administrator variables, and unknown names are omitted.
Server-owned call sites may add a `trustedEnv` overlay for a specific MCP
process. That parameter is internal configuration, never a user-supplied map.

This boundary applies to external MCP launches only. Agent sessions and other
arbitrary-code subprocesses still have separate inheritance paths; tightening
those is follow-up work. Do not read the MCP allowlist as universal
child-process isolation.

`config/host-tools.json` is the contract that replaces the vendored closure.
`hostTools.ts` resolves each required binary on PATH, parses its own `--version`
output and compares against a dotted floor (a row's `alternatives` give another
implementation, recognised by its banner, its own floor: uutils coreutils is
numbered 0.x where GNU coreutils is 9.x), and `verifyRequiredHostTools()` runs
once in `index.ts` immediately after `assertPromptAssets()` — before the socket
binds, so a host below the floor fails the boot with every failure named at once
instead of surfacing inside somebody's first agent turn. Checked ONCE by design:
a host update can change a tool under a running agent, which is the accepted
cost of using host tools, and re-checking per invocation would cost more than it
protects.

OPTIONAL capabilities are deliberately NOT in that table. Each is discovered by
the subsystem that needs it and reported as a status carrying a reason the UI
can show — dictation (below) is the reference implementation; `docker` for
container image pulls and `java`/`keytool` for the package proxy's JDK
truststore work the same way. pi's grep/find binaries (`rg`, `fd`) are optional
too: when they are on PATH, boot links them into pi's bin dir so each tool call
skips a forking PATH probe (`docs/child-processes.md`). When they are missing,
pi downloads its own. Adding one to the required tier is a one-line table entry,
so promoting a capability to a hard requirement never means new plumbing.

## Container image pulls

Container image pulls (`container_image_pull`, contract:
`docs/container-images.md`) depend on the HOST docker: the `docker` CLI comes
from the user's Nix profile dirs on the service path (not the hermetic base),
and the service user must be in the `docker` group to reach the socket. The
flake adds nothing for this — a missing runtime is reported as an actionable
error by the tool and in Settings → GitHub's connection test. Pulled images live
in the host-global Docker store shared with previews and the user's own shell;
nothing prunes them automatically.

## Package proxy

The package proxy (contract: `docs/package-proxy.md`) authenticates GitHub
Maven/npm/NuGet package registries for in-build dependency resolution (Gradle,
npm, …) with the GitHub integration token, without the token ever reaching an
agent shell. It needs no flake change — it is plain JavaScript on Node
built-ins, which Bun provides, plus the `node-forge` catalog dependency,
generating its own CA under `DATA_DIR/package-proxy/` (0600 key) and locating a
JDK by looking for `java` on the service PATH — one of the optional host
capabilities the app discovers rather than declares. Every PR preview starts
with an empty DATA_DIR, so its proxy mints a separate CA lazily.

## Speech to text (dictation)

Composer dictation (speech to text) runs FULLY LOCAL on CPU and is an **optional
host capability**: this flake's nixosModule installs neither the recognizer nor
any weights, so it cannot put a ~311 MB binary closure or ~631 MB of weights
into the unit. The operator puts `sherpa-onnx-offline-websocket-server` on the
service PATH and the weights of one catalogued model in a directory; the server
discovers both at startup (`ASSISTANT_STT_SERVER_BIN` else a PATH lookup;
`ASSISTANT_STT_MODELS`, then `ASSISTANT_STT_MODEL_DIR`, then the dev
`DATA_DIR/models/stt/<id>` slot) and reports `configured: false` with a specific
reason when either is absent, which is what disables the mic button. The
module's dictation options are the paths `speech.modelDir` and `speech.logFile`.
Conversation adds the optional host paths described below.

Obtaining the weights is entirely the host's business — this flake neither
fetches nor installs them. The recommended arrangement is a host `fetchzip`
package carrying the URL and hash, with `speech.modelDir` pointing at it: Nix
verifies the download, nothing lands in the backed-up `DATA_DIR`, and because a
**fixed-output** derivation's path is a function of its name and output hash
alone it survives host nixpkgs updates unchanged (verified: two unrelated
nixpkgs revisions evaluate to the identical path). An input-addressed
`mkDerivation` from the host's `pkgs` would NOT — it moves on every host input
update and drags the unit with it.

The catalog's `sha256` is the hash of the TARBALL, so a host `fetchzip` needs
the NAR hash of the unpacked tree instead — a deliberately different value. That
is the one duplication this arrangement accepts: the app keeps URL and hash for
its own `stt-model-<id>` packages (which `pnpm run stt:model` uses in dev), and
the host keeps its own for production. If they drift, the app's filename
validation still governs: a mismatched directory reports "not configured" rather
than misbehaving.

Previews set `ASSISTANT_STT_DISABLED = "1"` explicitly. Withholding the
recognizer path from them is no longer enough, because the binary is found by a
PATH LOOKUP: once the host has it, every preview would otherwise be able to warm
its own ~1.9 GB recognizer. The kill switch is checked before any discovery.

The recognizer is a warm child process the server starts lazily on first
dictation (~2 s model load) and stops after an idle timeout; it decodes at
~0.05x realtime on a desktop-class CPU (no GPU is used). Dictation is not an
agent turn, so graceful shutdown rejects new utterances and releases the child
rather than draining it; `sttEngine.dispose()` runs in the shutdown path so no
stray process is left for `ExecStop`'s cgroup sweep. Model WEIGHTS never live in
`config/` or in `DATA_DIR`: they have no business in the daily `DATA_DIR`
backup, so `speech.modelDir` points outside it. Note what does and does not
matter about that value: the path string lands in the unit's environment either
way, so what counts is only whether it MOVES. A fixed-output derivation does
not; an input-addressed one built from the host's `pkgs` does, and that is the
churn this design removes.

The app still ships the RECIPE even though it deploys nothing: the committed
`config/stt-models.json` catalog names each model's URL, hash and the four files
it must contain, and `packages.<system>.stt-model-<id>` derivations built from
it give the operator a hash-verified copy via `nix build .#stt-model-<id>` (also
what `pnpm run stt:model` uses in dev). Those packages stay OUT of the
`personal-assistant` closure so CI's `nix-build` never pulls ~500 MB of weights.
The server matches a discovered directory against the catalog and treats a
partial one as absent rather than handing it to the recognizer, which would fail
much later with an opaque error. A model bump is therefore a one-file catalog
edit (hash via `nix hash file --sri --type sha256`), and because both the
recognizer and the weights are now host-owned they can be updated without
touching the app — with the accepted risk that they are a compatible PAIR, which
the operator now owns. Browser capture needs a secure context, so dictation
works over the deployment's https URL but not against the plain-http dev server
from another device.

### Streaming conversation recognition

Conversation uses a separate warm `sherpa-onnx-online-websocket-server` child
and the catalog's `nemotron-streaming-en-560ms-int8` model. Offline Parakeet and
its dictation API are unchanged. Both paths respect `ASSISTANT_STT_DISABLED`.
The shared catalog marks models as `offline` or `streaming`; the existing flake
recipe builds either with `nix build .#stt-model-<id>`, without adding weights
to the app closure.

Put the online server on PATH or set `ASSISTANT_STT_STREAMING_SERVER_BIN`. At
startup the app probes `sherpa-onnx-version` beside that server, or
`ASSISTANT_STT_VERSION_BIN` when explicitly set. Conversation requires at least
1.13.5. An older, missing or unverifiable version disables conversation with a
reason while leaving old dictation alone. Restart after replacing the host
runtime, since this probe is cached for the process lifetime.

Supply weights through the existing `ASSISTANT_STT_MODELS` id-to-directory JSON
map, `ASSISTANT_STT_STREAMING_MODEL_DIR`, or the dev fallback
`DATA_DIR/models/stt/<id>`. The offline single-directory override is
deliberately not shared, because these models use the same filenames. In dev,
run `pnpm run stt:model nemotron-streaming-en-560ms-int8`. Production weights
belong outside DATA_DIR. These overrides can be supplied through the module's
`extraEnvironment`; host runtime upgrades remain a separate deployment change.

The streaming model defaults to four inference threads, 1.2 seconds trailing
silence, and unloading after ten idle minutes. Both silence-based endpoint rules
honor the configured pause. A separate 120-second hard cap forces finalization
of unbroken speech without silence; conversation mode auto-sends that forced
segment. Its log defaults to `/tmp/assistant-streaming-stt.log`, overridden by
`ASSISTANT_STT_STREAMING_LOG`. Keep logs outside DATA_DIR. The browser connects
only to the authenticated `/ws/speech/conversation` socket. Live audio is
forwarded in memory without an HTTP retry buffer. The streaming STT status is
nested under `ready.speechToText.conversation` and the `speechToTextStatus`
settings echo. It reports STT capability only, not TTS readiness.

The upstream recognizer binds to `0.0.0.0` and has no bind-address option. Keep
its ports 46000 to 46999 blocked by the host firewall; app connections use
127.0.0.1. Only the authenticated app socket should be reachable remotely.

### Kokoro speech synthesis

Kokoro 82M v1.0 fp32 is a separate optional host capability. The app ships only
its sidecar source and model catalog. TTS adds neither sherpa-onnx nor model
weights to the app closure. Git already brings Python into the app closure
transitively; TTS does not add its own Python runtime. Provide a Python with
`python3Packages.sherpa-onnx`, such as a host-owned
`pkgs.python3.withPackages (p: [ p.sherpa-onnx ])`, and point `speech.ttsPython`
at its interpreter. This sets `ASSISTANT_TTS_PYTHON`; without an override the
server searches PATH for `python3`. Startup probes the import through the
broker, without loading weights, and reports an unavailable reason under
`ready.speechToText.tts`. Runtime changes require a server restart.

`speech.ttsModelDir` sets `ASSISTANT_TTS_MODEL_DIR` to the complete
`kokoro-multi-lang-v1_0` directory. Keep `model.onnx`, `voices.bin`,
`tokens.txt`, the English lexicons, `espeak-ng-data/` and `dict/` together. Use
fp32, not `model.int8.onnx`, which measured slower on the deploy CPU. The
catalog `config/tts-models.json` pins the URL and hash shared by
`nix build .#tts-model-kokoro-v1-fp32` and `pnpm run tts:model`. The latter
creates a dev GC-root symlink at `DATA_DIR/models/tts/kokoro-v1-fp32`;
production weights belong outside the backed-up data directory. Whole-directory
installation preserves phonemizer dictionaries. Host path strings keep ownership
optional; a stable host path or fixed-output derivation avoids host-input
restart churn. `speech.streamingModelDir` similarly exports
`ASSISTANT_STT_STREAMING_MODEL_DIR`. These production-only paths do not enter
preview services.

The sidecar loads one CPU model lazily, initializes its graph, then serves one
sentence at a time over framed stdio. No network listener is opened. Default
eight inference threads measured best in the local trial. After ten idle minutes
it exits; shutdown disposes it immediately. Synthesis, startup and cancellation
all have deadlines, with SIGKILL escalation for a hung native call.
`ASSISTANT_TTS_DISABLED=1` disables synthesis independently;
`ASSISTANT_STT_DISABLED=1` disables all speech, including TTS, so preview guards
also prevent accidental TTS loads. Audio and input text are neither persisted
nor logged. Native stderr is drained and discarded because phonemizers can echo
input text.

The token/origin-protected `POST /api/speech/synthesize` accepts one bounded
sentence and returns mono PCM16 WAV at 24 kHz with `Cache-Control: no-store`.
Aborting the fetch cancels generation. See
[the protocol reference](reference/server-speech.md#kokoro-synthesis) for
limits.

## PR previews

PR previews are opt-in through `services.personal-assistant.prDeployments`. A PR
`<n>` gets a `pa-pr@<n>` instance at `pr-<n>.<domain>` (option
`prDeployments.domain`, e.g. `pr-42.assistant.example.net`), listening on
`portBase + n` behind Caddy, only after someone runs `sudo pa-pr deploy <n>`
(directly or through the `pa-pr-deploy@<n>` oneshot). Opening a PR does not
create one.

The `pa-pr` root script resolves `refs/pull/<n>/head`, builds that revision, and
provisions `stateDir/<n>` on the first deploy. Provisioning is clean: it creates
an empty DATA_DIR and a preview-local HOME/XDG directory tree. It does not clone
the production database, sessions, settings, tokens, credential profiles, web
push state, package-proxy CA, or any other production application data. There is
no safe general allowlist yet. SQLite rows and apparently nonsecret settings can
contain copied messages, tool output, URLs, or credentials, so Phase 0 preserves
none of them. Later deploys retain state created by that preview.

The preview unit inherits the host-tool PATH because previews still need the
host toolchain. It does not inherit production's `tokenFile`,
`extraEnvironment`, HOME, or DATA_DIR. The server mints its own browser token in
the empty preview DATA_DIR, which starts with no accounts. The one-time home
transcript import has nothing to import there and never reads home; HOME is
preview-local anyway, never the service user's `~/.claude`. Slack app mode and
speech recognition remain explicitly disabled as extra guards.

Independent preview credentials require deliberate host configuration. Set
`prDeployments.credentialEnvironmentFile` to a runtime secret path such as
`/run/secrets/personal-assistant-preview-%i`. The option requires `%i`, which
systemd expands to the PR number, so each preview has a separate file. It also
rejects the production `tokenFile` path. The file must belong to a preview
identity and must not contain production's `ASSISTANT_TOKEN` or integration
secrets. The module cannot compare secret contents without exposing them, so the
host secret manager must enforce that last rule. Nix puts only the path in the
unit. The default is null: no external preview credential file, and no optional
file lookup. Such a preview remains credential-empty apart from state it creates
itself.

This is credential-distribution hardening, not a process sandbox. The preview
still runs as the production Unix uid and receives the same host filesystem and
network access. PR code can address files outside HOME directly if that uid can
read them. Treat preview deployment as execution of reviewed code until a later
phase provides OS-level isolation.

State created by the old production-seeding design has no isolation marker. A
state guard runs before every preview process start, including a direct
`systemctl start pa-pr@<n>`, and refuses a missing/obsolete marker or incomplete
HOME/DATA_DIR without changing it. `pa-pr deploy` prints the exact recovery
steps and stops the old preview but leaves the directory untouched. Copy out
anything that must be kept, then run `sudo pa-pr teardown <n>` and
`sudo pa-pr deploy <n>` to delete it by an explicit operator action and
provision a clean instance. Do not add the marker by hand; that would relabel
copied production state as isolated.

With `gateway.enable` on, each preview runs its own credential gateway,
`pa-pr-gateway@<n>`, beside `pa-pr@<n>`. The gateway unit has the same restart,
stop and drain settings as production's ("Credential gateway unit"), the
preview's HOME and the same state guard. `pa-pr deploy` writes its package, its
port and its control socket, `stateDir/<n>/data/gateway/control.sock`, into the
instance env file, which both units read. Deploy restarts the gateway and then
the app, and teardown stops both. The deploy refuses a `stateDir` long enough to
push that socket path past the 107-byte Unix socket limit. A preview's gateway
holds only that preview's accounts. With `gateway.enable` off, previews get
`ASSISTANT_GATEWAY=0` and no gateway unit. A running preview keeps its gateway
mode until `pa-pr` touches it, so changing `gateway.enable` needs one more step
per preview: switching on needs `sudo pa-pr deploy <n>`, and rollback needs
`sudo systemctl restart 'pa-pr@<n>.service'` or a deploy ("Credential gateway
unit").

Ports come from disjoint ranges. Preview `<n>`'s app listens on `portBase + n`
(default 8800), inside `[portBase, gatewayPortBase)`. Its gateway listens on
`gatewayPortBase + n` (default 18800), at most 65535. Production's `port` and
`gateway.port` must lie below `portBase`; the module asserts all of this at
evaluation. `pa-pr` refuses a PR number whose ports fall outside these ranges or
hit a production port. `pa-pr ports <n>` prints both ports, without touching
HOME, git, systemd or Caddy.

NixOS activation never restarts a preview, its gateway or a running
`pa-pr-deploy@`/`pa-pr-teardown@` oneshot. All have `restartIfChanged = false`;
`pa-pr` owns preview lifecycle, so a stale preview cannot block production
deployment. Teardown is path-guarded to `stateDir/<n>`, removes that preview's
data, and does not touch production.

Wildcard DNS must map `*.<domain>` (e.g. `*.assistant.example.net`) to the
host's private-network address. `pa-pr` maintains one wildcard Caddy site and
per-PR routes, so previews share a single certificate from the global DNS-01
issuer. It serializes Caddy mutations and waits for the wildcard certificate on
the first change. Do not restore per-PR site blocks; concurrent certificate
challenges can be canceled by reloads and leave DNS records that suppress
wildcard resolution.

These module changes do not deploy themselves. Before the first release that
removes packaged credential fallbacks, the operator must provision the new
production runtime environment file and update the host module to list it. After
deployment, review historical runtime copies and backups and rotate any
credential that may have been copied previously. No host data, deployment, or
credential was changed as part of this source update.
