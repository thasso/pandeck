# Changelog

All notable changes to Pandeck are recorded here. Releases use Semantic
Versioning and tags add a leading `v` to the declared version.

## [0.70.0] - 2026-12-10

### Upgrade notes

- This release adds SQLite migrations `0100` to `0111` (peer prompt withdrawal,
  session runtime and engine bindings, session errors, schedules and
  prompt-queue request ids). An older version does not reverse them. Back up
  `DATA_DIR` before upgrading if you may need to roll back to 0.65.0.
- The NixOS module now runs the credential gateway by default, as its own unit
  `personal-assistant-gateway` (model port `127.0.0.1:8788`), and points the
  server at its control socket. Claude, Codex and OpenAI-compatible model
  traffic, token renewal and usage reads go through it. A deploy never restarts
  that unit: after a release that changes the gateway, run
  `sudo systemctl restart personal-assistant-gateway`. The only supported
  rollback is `services.personal-assistant.gateway.enable = false`, never
  `ASSISTANT_GATEWAY=0` in `tokenFile` or `extraEnvironment`
  (`docs/deployment.md`, "Credential gateway unit"). Outside the NixOS module
  the gateway stays off unless `ASSISTANT_GATEWAY=1` is set.
- Default Claude (`claude-default`) now runs from
  `DATA_DIR/credential-profiles/claude-default/claude/` and no longer inherits
  anything from the service user's `~/.claude`: log in again from Settings →
  Claude SDK. Personal `~/.claude` settings, `CLAUDE.md`, skills, agents,
  plugins and hooks no longer apply to its sessions; copy any you want into that
  directory by hand. On first boot Pandeck copies its own Default Claude
  transcripts from `~/.claude/projects` once and never writes home. Until that
  copy has recorded its state the service refuses to start; the journal line
  `[home-transcript-import] startup refused:` names the cause
  (`docs/deployment.md`, "Default Claude transcript import").
- A fresh install no longer creates "Default Claude" or "Default OpenAI".
  Existing installs keep theirs unchanged.

### Other changes

- Run Gmail archive and Drive downloads through the gateway
  ([PR #429](https://github.com/thasso/pandeck/pull/429))
- Route Google reads through the gateway in client mode
  ([PR #428](https://github.com/thasso/pandeck/pull/428))
- Run five Google read tools on the gateway edge
  ([PR #426](https://github.com/thasso/pandeck/pull/426))
- Route GitHub write tools through the edge behind Pandeck cards
  ([PR #427](https://github.com/thasso/pandeck/pull/427))
- Route Git fetches and gateway PAT credentials through the edge
  ([PR #418](https://github.com/thasso/pandeck/pull/418))
- Name the background job behind a Claude provider turn
  ([PR #425](https://github.com/thasso/pandeck/pull/425))
- Show a Project's place in the hierarchy in its context block
  ([PR #424](https://github.com/thasso/pandeck/pull/424))
- Show subscription usage meters in the desktop header
  ([PR #423](https://github.com/thasso/pandeck/pull/423))
- Suggest KB editors by session id, not title
  ([PR #422](https://github.com/thasso/pandeck/pull/422))
- One session picker for comments, with server-confirmed Send
  ([PR #421](https://github.com/thasso/pandeck/pull/421))
- feat(web): press C to comment on selected text
  ([PR #419](https://github.com/thasso/pandeck/pull/419))
- Hide unconfigured voice controls, add Conversation icon and Voice settings
  page ([PR #420](https://github.com/thasso/pandeck/pull/420))
- fix(server): treat only ENOENT as a missing store file (Task-1511)
  ([PR #412](https://github.com/thasso/pandeck/pull/412))
- Deliver Web Push in Chrome, Edge and Firefox
  ([PR #413](https://github.com/thasso/pandeck/pull/413))
- Correct PR6b client-mode Settings sentence and T3 remedy (Task-1578)
  ([PR #417](https://github.com/thasso/pandeck/pull/417))
- Google via the gateway, PR1: vault Google record and Connect Google on the
  gateway page ([PR #415](https://github.com/thasso/pandeck/pull/415))
- Show files changed inside submodules in worktree change lists
  ([PR #416](https://github.com/thasso/pandeck/pull/416))
- Gateway-held GitHub PAT with identity proof, plus github_download_file
  (Task-1566) ([PR #408](https://github.com/thasso/pandeck/pull/408))
- Keep long titles inside chat cards on phones
  ([PR #414](https://github.com/thasso/pandeck/pull/414))
- Fix stale 404 in gateway tools comment (Task-1579)
  ([PR #411](https://github.com/thasso/pandeck/pull/411))
- Polish Schedules: inspector inset, nav count placement, user-worded timing
  reasons ([PR #410](https://github.com/thasso/pandeck/pull/410))
- fix(web): keep the session Inspector off pages that show no session
  ([PR #409](https://github.com/thasso/pandeck/pull/409))
- Keep unknown-prefix gateway refusals out of model refusal memory
  ([PR #405](https://github.com/thasso/pandeck/pull/405))
- Keep local host-command refusals out of account health
  ([PR #406](https://github.com/thasso/pandeck/pull/406))
- fix(gateway): send GitHub nothing after the push cap (Task-1563)
  ([PR #407](https://github.com/thasso/pandeck/pull/407))
- Alert when a session settles idle, not after every turn
  ([PR #404](https://github.com/thasso/pandeck/pull/404))
- Offer entitled Mythos without the gateway via the CLI's model grants
  ([PR #401](https://github.com/thasso/pandeck/pull/401))
- GitHub read tools on the gateway edge with the user's token (Task-1449)
  ([PR #403](https://github.com/thasso/pandeck/pull/403))
- Pandeck's own GitHub work through the gateway edge with the user's token
  (Task-1448) ([PR #400](https://github.com/thasso/pandeck/pull/400))
- Fix Codex picker catalogs on fresh installs
  ([PR #402](https://github.com/thasso/pandeck/pull/402))
- Schedules P3: add new-session targets and approval editing
  ([PR #399](https://github.com/thasso/pandeck/pull/399))
- Git push through the edge push proxy with the user's own token (Task-1447)
  ([PR #398](https://github.com/thasso/pandeck/pull/398))
- feat(schedules): add schedule management UI
  ([PR #397](https://github.com/thasso/pandeck/pull/397))
- test: drop off-host env in server test setup; add pnpm test:loopback
  ([PR #396](https://github.com/thasso/pandeck/pull/396))
- fix(web): mark the peer that runs a job in the composer's session strip
  ([PR #395](https://github.com/thasso/pandeck/pull/395))
- Add scheduled prompt delivery, recovery and tools
  ([PR #394](https://github.com/thasso/pandeck/pull/394))
- Keep CLAUDE.md harness-neutral: drop the Claude-only subagent rule
  ([PR #393](https://github.com/thasso/pandeck/pull/393))
- feat(gateway): git read credentials through the edge and the relay helper
  (Task-1446) ([PR #392](https://github.com/thasso/pandeck/pull/392))
- feat(gateway): /mcp file results and the /mcp upload refusal (Task-1441 P7b)
  ([PR #390](https://github.com/thasso/pandeck/pull/390))
- fix(web): show a session's account once, in Runtime (Task-1526)
  ([PR #391](https://github.com/thasso/pandeck/pull/391))
- Connect GitHub on the gateway page, with the first edge read mint (Task-1445)
  ([PR #384](https://github.com/thasso/pandeck/pull/384))
- feat(gateway): client-mode Confluence uploads through the edge (Task-1441 P8a)
  ([PR #389](https://github.com/thasso/pandeck/pull/389))
- feat(schedules): add inert schedule engine and settings
  ([PR #386](https://github.com/thasso/pandeck/pull/386))
- Return gateway file results and download Confluence attachments in client mode
  (Task-1441) ([PR #387](https://github.com/thasso/pandeck/pull/387))
- Remember account-specific model refusals across both harnesses
  ([PR #385](https://github.com/thasso/pandeck/pull/385))
- Add the Schedules contract (Task-1498)
  ([PR #383](https://github.com/thasso/pandeck/pull/383))
- Client-mode Jira and Confluence writes behind Pandeck's approval cards
  (Task-1463 P6b) ([PR #382](https://github.com/thasso/pandeck/pull/382))
- In-session model, effort, account and provider switching (Task-1485)
  ([PR #381](https://github.com/thasso/pandeck/pull/381))
- Fix macOS filesystem and runtime compatibility
  ([PR #379](https://github.com/thasso/pandeck/pull/379))
- Resolve Claude aliases per account and add entitled Mythos
  ([PR #374](https://github.com/thasso/pandeck/pull/374))
- Gate Claude model availability by per-account gateway listings
  ([PR #372](https://github.com/thasso/pandeck/pull/372))
- Gateway client 1.1: two-phase tools.prepare and tools.apply for the edge write
  tools (Task-1463 P6a) ([PR #371](https://github.com/thasso/pandeck/pull/371))
- feat(gateway): vault GitHub App core with read-only github.token
  (gateway-vault/1.3) ([PR #370](https://github.com/thasso/pandeck/pull/370))
- Report pi's own version from the Bun bundle and refresh model catalogs in the
  background ([PR #353](https://github.com/thasso/pandeck/pull/353))
- Update pi to 1.6.0 and the Claude agent SDK to 0.3.329
  ([PR #352](https://github.com/thasso/pandeck/pull/352))
- Edge confluence_mutate_page write tool on /mcp (Task-1463 P5b)
  ([PR #369](https://github.com/thasso/pandeck/pull/369))
- Confluence mutate core into shared modules; deletes require status current
  (Task-1463 P5a) ([PR #368](https://github.com/thasso/pandeck/pull/368))
- fix(gateway): accept Atlassian authorization codes up to 8,192 characters
  ([PR #367](https://github.com/thasso/pandeck/pull/367))
- feat(gateway-tools): Confluence read tools on the edge (Task-1439 P2)
  ([PR #359](https://github.com/thasso/pandeck/pull/359))
- feat(gateway): request the Atlassian track's full scope list (Task-1439 P1)
  ([PR #354](https://github.com/thasso/pandeck/pull/354))
- Guided setup: integrations and memory opt-in (onboarding step 3c)
  ([PR #366](https://github.com/thasso/pandeck/pull/366))
- Guided setup: Git check, GitHub token and folders (onboarding step 3b)
  ([PR #365](https://github.com/thasso/pandeck/pull/365))
- Guided first-run setup with Larry (onboarding step 3a)
  ([PR #364](https://github.com/thasso/pandeck/pull/364))
- feat(gateway-tools): jira_mutate_issue on the edge (Task-1463 P4b2)
  ([PR #363](https://github.com/thasso/pandeck/pull/363))
- First-run welcome screen, with first run owned by the server
  ([PR #362](https://github.com/thasso/pandeck/pull/362))
- A fresh install creates no default accounts
  ([PR #361](https://github.com/thasso/pandeck/pull/361))
- feat(client-mode): Confluence reads through the gateway (Task-1439 P3)
  ([PR #360](https://github.com/thasso/pandeck/pull/360))
- refactor(jira): split jira_mutate_issue prepare/apply into boundary-clean
  modules (Task-1463 P4b1)
  ([PR #358](https://github.com/thasso/pandeck/pull/358))
- feat(dev): pnpm dev:sandbox, a first run with none of your data
  ([PR #357](https://github.com/thasso/pandeck/pull/357))
- fix(claude): always run the Claude CLI the Agent SDK ships
  ([PR #356](https://github.com/thasso/pandeck/pull/356))
- feat(gateway-tools): nested write schemas in the edge's closed argument
  checker (Task-1463 P4a)
  ([PR #355](https://github.com/thasso/pandeck/pull/355))
- feat(client-mode): Slack read tools through the gateway (Task-1455)
  ([PR #351](https://github.com/thasso/pandeck/pull/351))
- Run Pandeck locally from the macOS app
  ([PR #349](https://github.com/thasso/pandeck/pull/349))
- feat(gateway-tools): Slack read tools on the edge (Task-1454)
  ([PR #350](https://github.com/thasso/pandeck/pull/350))
- feat(gateway): Sign in with Slack on the gateway page (Task-1453)
  ([PR #348](https://github.com/thasso/pandeck/pull/348))
- feat(gateway-tools): jira_search_issues and jira_lookup on the edge (Task-1439
  PR1) ([PR #347](https://github.com/thasso/pandeck/pull/347))
- feat(gateway): vault-side Slack OAuth record over gateway-vault/1.2
  (Task-1452) ([PR #346](https://github.com/thasso/pandeck/pull/346))
- Peer prompts: batch a sender's backlog, show senders the queue, replace unread
  messages ([PR #345](https://github.com/thasso/pandeck/pull/345))
- fix(relay): refuse unforwardable transfer codings, count early-answer bytes
  once; list 2.1.328 machine paths and an mcp-token class (Task-1436, Task-1437)
  ([PR #344](https://github.com/thasso/pandeck/pull/344))
- feat(relay): observe all named Claude hosts through the relay (Task-1430 PR4)
  ([PR #343](https://github.com/thasso/pandeck/pull/343))
- fix(gateway-ui): let the gateway page scroll
  ([PR #342](https://github.com/thasso/pandeck/pull/342))
- Open machine token routes with deny floors and request marking
  ([PR #339](https://github.com/thasso/pandeck/pull/339))
- feat(relay): intercept token-host TLS with reserved traffic reporting
  ([PR #341](https://github.com/thasso/pandeck/pull/341))
- feat(gateway): add relay reporting and edge ingest deduplication
  ([PR #340](https://github.com/thasso/pandeck/pull/340))
- feat(gateway): add private request log and Requests view
  ([PR #338](https://github.com/thasso/pandeck/pull/338))
- fix(gateway): require stated Anthropic 429 limit evidence
  ([PR #337](https://github.com/thasso/pandeck/pull/337))
- Let requesters and users withdraw open peer reply requests
  ([PR #335](https://github.com/thasso/pandeck/pull/335))
- Preserve loaded deferred tools when reopening pi 1.5 sessions
  ([PR #334](https://github.com/thasso/pandeck/pull/334))
- Gateway: pool and pin accounts for standalone harnesses (Task-1424 PR1)
  ([PR #333](https://github.com/thasso/pandeck/pull/333))
- Gateway: zero-click devbox enrollment with the owner's Google token (Task-1410
  PR2) ([PR #332](https://github.com/thasso/pandeck/pull/332))
- Move an existing session to any eligible account
  ([PR #331](https://github.com/thasso/pandeck/pull/331))
- Gateway: Sign in with Atlassian on the gateway page (Task-1411 PR2)
  ([PR #330](https://github.com/thasso/pandeck/pull/330))
- Move sessions to an enterprise account after a cyber-safety refusal
  ([PR #328](https://github.com/thasso/pandeck/pull/328))
- Accept uutils coreutils in the host-tool check
  ([PR #329](https://github.com/thasso/pandeck/pull/329))
- Add vault-side Atlassian OAuth credentials and Bearer transport
  ([PR #327](https://github.com/thasso/pandeck/pull/327))
- Add browser-approved gateway machine enrollment
  ([PR #326](https://github.com/thasso/pandeck/pull/326))
- Gateway UI: top bar, row actions, Jira in a dialog, deployment Atlassian
  preset ([PR #325](https://github.com/thasso/pandeck/pull/325))
- fix: give gateway client ids a c_ prefix so admin commands never read them as
  options ([PR #324](https://github.com/thasso/pandeck/pull/324))
- Gateway UI: post the OIDC client secret when the provider offers it
  ([PR #323](https://github.com/thasso/pandeck/pull/323))
- Fix Claude Keychain login detection and pasted callback URLs
  ([PR #321](https://github.com/thasso/pandeck/pull/321))
- Route an account with no reported 5h window as having room
  ([PR #322](https://github.com/thasso/pandeck/pull/322))
- Gateway UI: Jira credential, clients and MCP tokens on the gateway's own page
  ([PR #320](https://github.com/thasso/pandeck/pull/320))
- Gateway UI: accounts and logins on the gateway's own web page
  ([PR #319](https://github.com/thasso/pandeck/pull/319))
- Simplify the login dialog: copy link, Cancel only, close on own cancel
  ([PR #318](https://github.com/thasso/pandeck/pull/318))
- One login dialog for Claude and ChatGPT accounts, with a run-scoped Cancel
  ([PR #317](https://github.com/thasso/pandeck/pull/317))
- Package gateway-edge with remote vault, edge tools and optional UI
  ([PR #316](https://github.com/thasso/pandeck/pull/316))
- Add generic OIDC sign-in and a standalone gateway UI
  ([PR #315](https://github.com/thasso/pandeck/pull/315))
- Package the vault with isolated Claude and Codex login children
  ([PR #314](https://github.com/thasso/pandeck/pull/314))
- Expose gateway Jira tools to Pandeck agents in client mode
  ([PR #313](https://github.com/thasso/pandeck/pull/313))
- Add edge tool host and standalone MCP endpoint with jira_get_issue
  ([PR #312](https://github.com/thasso/pandeck/pull/312))
- Seal gateway vault credentials to YubiKey recipients
  ([PR #311](https://github.com/thasso/pandeck/pull/311))
- Run the gateway vault as a separate process over pinned mutual TLS
  ([PR #310](https://github.com/thasso/pandeck/pull/310))
- Run the credential gateway in NixOS and preview units
  ([PR #308](https://github.com/thasso/pandeck/pull/308))
- Make the gateway the only refresher and source of login health
  ([PR #309](https://github.com/thasso/pandeck/pull/309))
- Offer a gateway account's models in client mode
  ([PR #307](https://github.com/thasso/pandeck/pull/307))
- Harden gateway enrollment and client revocation
  ([PR #306](https://github.com/thasso/pandeck/pull/306))
- Run the credential gateway as a standalone process
  ([PR #305](https://github.com/thasso/pandeck/pull/305))
- Move Default Claude into DATA_DIR and import its app transcripts
  ([PR #303](https://github.com/thasso/pandeck/pull/303))
- Let the dev gateway bind beyond loopback for the IDB pilot
  ([PR #304](https://github.com/thasso/pandeck/pull/304))
- Run Claude and Codex logins in the gateway, driven from a client-mode Pandeck
  ([PR #302](https://github.com/thasso/pandeck/pull/302))
- Gateway client mode: mutual-TLS enrollment, the relay and a remote link
  ([PR #300](https://github.com/thasso/pandeck/pull/300))
- Split the gateway into an edge and a vault behind one port
  ([PR #301](https://github.com/thasso/pandeck/pull/301))
- Reject gateway-incompatible endpoint edits at save time
  ([PR #299](https://github.com/thasso/pandeck/pull/299))

## [0.65.0] - 2026-11-06

### Upgrade notes

- This release adds SQLite migration `0099`. The OpenAI-compatible endpoint is
  now an account of its own, and the migration rebinds every session and held
  peer child that runs an `openai-compatible` model to that account
  (`session_index` and `direct_peer_children`). An older version does not
  reverse it. Back up `DATA_DIR` before upgrading if you may need to roll back
  to 0.64.0.
- The credential gateway (`ASSISTANT_GATEWAY=1`) is still opt-in and off by
  default; Claude, Codex and OpenAI-compatible traffic only runs through it when
  you enable it.

### Other changes

- Run each OpenAI-compatible account through the gateway
  ([PR #297](https://github.com/thasso/pandeck/pull/297))
- Hold both login flows and recover unfinished logins
  ([PR #296](https://github.com/thasso/pandeck/pull/296))
- Make OpenAI-compatible endpoints first-class accounts
  ([PR #295](https://github.com/thasso/pandeck/pull/295))
- Renew Claude and Codex logins through the opt-in gateway
  ([PR #293](https://github.com/thasso/pandeck/pull/293))
- Close idle Claude hosts when settings await a restart
  ([PR #294](https://github.com/thasso/pandeck/pull/294))
- Offer only the compatible endpoint when no account is connected
  ([PR #292](https://github.com/thasso/pandeck/pull/292))
- Add a Session panel that reuses the center chat
  ([PR #290](https://github.com/thasso/pandeck/pull/290))
- Keep the sidebar scrollbar solid and above its rows
  ([PR #291](https://github.com/thasso/pandeck/pull/291))
- Unify worktree navigation and polish shared UI controls
  ([PR #289](https://github.com/thasso/pandeck/pull/289))
- Read Claude usage through the credential gateway behind the switch
  ([PR #288](https://github.com/thasso/pandeck/pull/288))
- Route server one-shots and Codex usage through the gateway on server leases
  ([PR #287](https://github.com/thasso/pandeck/pull/287))
- Pair the compatible key with its origin on the server's pi runtimes
  ([PR #286](https://github.com/thasso/pandeck/pull/286))
- Route OpenAI-compatible engine requests through the credential gateway
  ([PR #285](https://github.com/thasso/pandeck/pull/285))
- Route pi Codex engines through the credential gateway behind the switch
  ([PR #284](https://github.com/thasso/pandeck/pull/284))
- Collect the spawn broker's garbage under Bun
  ([PR #283](https://github.com/thasso/pandeck/pull/283))
- Route Claude engines through the credential gateway behind the switch
  ([PR #282](https://github.com/thasso/pandeck/pull/282))
- Add the gateway writer lane and login holds, still unwired
  ([PR #281](https://github.com/thasso/pandeck/pull/281))
- Link the server to the credential gateway behind ASSISTANT_GATEWAY=1
  ([PR #280](https://github.com/thasso/pandeck/pull/280))
- Add gateway control 1.0, profile registry and persisted leases
  ([PR #279](https://github.com/thasso/pandeck/pull/279))
- Stop the transcript wobbling while it settles at the bottom
  ([PR #277](https://github.com/thasso/pandeck/pull/277))
- Add the credential gateway forwarding core, off by default
  ([PR #278](https://github.com/thasso/pandeck/pull/278))
- Harden the Worker connection against hostile peer input
  ([PR #276](https://github.com/thasso/pandeck/pull/276))
- Skip the CLI's transcript scan in the Claude usage fetch
  ([PR #275](https://github.com/thasso/pandeck/pull/275))
- Update pi to 1.5.0 and the Claude agent SDK to 0.3.316
  ([PR #274](https://github.com/thasso/pandeck/pull/274))
- Report peer background work in session lookup and read
  ([PR #273](https://github.com/thasso/pandeck/pull/273))

## [0.64.0] - 2026-11-02

### Upgrade notes

- This release adds SQLite migration `0098`, which creates the
  `session_list_revisions` table for the revisioned session list. It is additive
  and changes no existing row, but an older version does not reverse it. Back up
  `DATA_DIR` before upgrading if you may need to roll back to 0.63.0.

### Other changes

- Host live Claude sessions on the in-process Worker
  ([PR #271](https://github.com/thasso/pandeck/pull/271))
- Let coordinators dismiss owned helpers' unhandled background updates
  ([PR #270](https://github.com/thasso/pandeck/pull/270))
- Bridge pi background work and skills over Worker protocol 1.9
  ([PR #269](https://github.com/thasso/pandeck/pull/269))
- Resync sessions by digest and preserve safe cache revisions
  ([PR #268](https://github.com/thasso/pandeck/pull/268))
- Resolve pi engine starts on the server and mirror live tool policy
  ([PR #267](https://github.com/thasso/pandeck/pull/267))
- Move the session list to revisioned state events
  ([PR #266](https://github.com/thasso/pandeck/pull/266))
- Host pi engines over Worker protocol 1.8
  ([PR #265](https://github.com/thasso/pandeck/pull/265))
- refactor(pi): open live engines through one JSON-spec opener
  ([PR #264](https://github.com/thasso/pandeck/pull/264))
- Report session-list changes at their write sites
  ([PR #263](https://github.com/thasso/pandeck/pull/263))
- refactor(pi): put live engines behind PiEngineHandle
  ([PR #262](https://github.com/thasso/pandeck/pull/262))
- Add isolation boundary and secret store ports
  ([PR #261](https://github.com/thasso/pandeck/pull/261))
- feat(workers): carry session hooks across the worker protocol
  ([PR #260](https://github.com/thasso/pandeck/pull/260))
- Probe the socket when the page comes back and replace a dead one
  ([PR #259](https://github.com/thasso/pandeck/pull/259))
- fix(ws): deflate large server frames in the app and ping session sockets
  ([PR #258](https://github.com/thasso/pandeck/pull/258))
- feat(workers): run interactive sessions' app tools across the worker protocol
  ([PR #257](https://github.com/thasso/pandeck/pull/257))
- feat(workers): pass typed checkout sides and drop the string-cwd executors
  ([PR #256](https://github.com/thasso/pandeck/pull/256))
- Keep sticky group bands opaque and flush to the top
  ([PR #254](https://github.com/thasso/pandeck/pull/254))
- Stop the Bun SQLite adapter's exec at the first failing statement
  ([PR #255](https://github.com/thasso/pandeck/pull/255))
- feat(workers): move checkout lifecycle onto the Worker
  ([PR #253](https://github.com/thasso/pandeck/pull/253))
- Upgrade production Bun to 1.4.2
  ([PR #251](https://github.com/thasso/pandeck/pull/251))
- Keep failed worktree creation cleanup within its owned resources
  ([PR #250](https://github.com/thasso/pandeck/pull/250))
- Resolve the home directory from HOME on every call
  ([PR #249](https://github.com/thasso/pandeck/pull/249))
- Answer checkout presence from Worker-verified state
  ([PR #248](https://github.com/thasso/pandeck/pull/248))
- Run checkout watches on Worker protocol 1.4
  ([PR #247](https://github.com/thasso/pandeck/pull/247))
- Keep Knowledge Base checkout operations server-local by type
  ([PR #246](https://github.com/thasso/pandeck/pull/246))
- Route checkout workflow reads through Worker protocol 1.3
  ([PR #245](https://github.com/thasso/pandeck/pull/245))
- Route checkout surface reads through Worker protocol 1.2
  ([PR #244](https://github.com/thasso/pandeck/pull/244))
- Route served-file reads through Worker protocol 1.1
  ([PR #243](https://github.com/thasso/pandeck/pull/243))
- Route checkout git through the in-process Worker protocol
  ([PR #242](https://github.com/thasso/pandeck/pull/242))
- Surface every spawned session that needs you in the composer strip
  ([PR #241](https://github.com/thasso/pandeck/pull/241))
- Move PR card actions onto the mutation lifecycle
  ([PR #240](https://github.com/thasso/pandeck/pull/240))
- Move workflow and compaction onto the mutation lifecycle
  ([PR #239](https://github.com/thasso/pandeck/pull/239))
- Route remaining pull request writes through the hosting port
  ([PR #238](https://github.com/thasso/pandeck/pull/238))
- Document the Worker design: agent sessions apart from the server
  ([PR #237](https://github.com/thasso/pandeck/pull/237))
- Close pull requests with a comment and optional branch deletion
  ([PR #236](https://github.com/thasso/pandeck/pull/236))

## [0.63.0] - 2026-10-23

### Other changes

- Route PR tool writes through the hosting provider
  ([PR #233](https://github.com/thasso/pandeck/pull/233))
- Centralize Task and Project mutation lifecycles
  ([PR #234](https://github.com/thasso/pandeck/pull/234))
- Add list toolbar actions slot and Pull Requests refresh
  ([PR #232](https://github.com/thasso/pandeck/pull/232))
- Document why peer recovery still needs canonical logs
  ([PR #231](https://github.com/thasso/pandeck/pull/231))
- Centralize peer and background delivery admission
  ([PR #230](https://github.com/thasso/pandeck/pull/230))
- Add hands-free voice conversations with streaming STT and Kokoro TTS
  ([PR #229](https://github.com/thasso/pandeck/pull/229))
- Remove queue and handoff admission locks
  ([PR #228](https://github.com/thasso/pandeck/pull/228))
- Deliver workflow assignments through the session scheduler
  ([PR #227](https://github.com/thasso/pandeck/pull/227))
- Return runtime prompt delivery receipts
  ([PR #226](https://github.com/thasso/pandeck/pull/226))
- Replace driver state with native facts
  ([PR #225](https://github.com/thasso/pandeck/pull/225))
- Add per-session delivery scheduling over existing drains
  ([PR #222](https://github.com/thasso/pandeck/pull/222))
- Fix queued message overflow on mobile
  ([PR #224](https://github.com/thasso/pandeck/pull/224))
- Build Claude session state through the shared owner
  ([PR #223](https://github.com/thasso/pandeck/pull/223))
- Build pi session state through the shared owner
  ([PR #220](https://github.com/thasso/pandeck/pull/220))
- Move Tasks onto the client replica
  ([PR #221](https://github.com/thasso/pandeck/pull/221))
- Reuse private JSON persistence for runtime stores
  ([PR #219](https://github.com/thasso/pandeck/pull/219))
- Add a session state owner for detached views
  ([PR #217](https://github.com/thasso/pandeck/pull/217))
- Require validator specs for every client message field
  ([PR #218](https://github.com/thasso/pandeck/pull/218))
- Centralize private JSON settings persistence
  ([PR #216](https://github.com/thasso/pandeck/pull/216))
- Move Projects and Initiatives onto the client replica
  ([PR #215](https://github.com/thasso/pandeck/pull/215))

## [0.62.0] - 2026-10-22

### Upgrade notes

- This release adds SQLite migrations `0096` and `0097`. Back up `DATA_DIR`
  before upgrading if you may need to roll back to 0.61.0, because an older
  version does not reverse them.
- Migration `0097` drops the retired subagent registry tables. It refuses to run
  and leaves the database unchanged if `subagent_runs` or `subagent_threads`
  still hold rows; export or delete those rows, then restart.

### Other changes

- Close the remaining gaps in the move off a disabled account
  ([PR #213](https://github.com/thasso/pandeck/pull/213))
- Accounts: configurable auto-redeem, manual priority, move sessions off
  disabled accounts ([PR #212](https://github.com/thasso/pandeck/pull/212))
- Extract the Background client replica core
  ([PR #211](https://github.com/thasso/pandeck/pull/211))
- Move Tasks onto the state topic kernel
  ([PR #210](https://github.com/thasso/pandeck/pull/210))
- Move Projects and Initiatives onto the state topic kernel
  ([PR #209](https://github.com/thasso/pandeck/pull/209))
- Retire the subagent session scope value
  ([PR #208](https://github.com/thasso/pandeck/pull/208))
- Remove the dead subagent registry store and drop its tables
  ([PR #206](https://github.com/thasso/pandeck/pull/206))
- Move Background publishing onto a state topic kernel
  ([PR #207](https://github.com/thasso/pandeck/pull/207))
- Let a worktree whose repository is gone be removed
  ([PR #205](https://github.com/thasso/pandeck/pull/205))
- Protect OpenAI-compatible settings before writing secrets
  ([PR #204](https://github.com/thasso/pandeck/pull/204))
- Invalidate PR caches after every Forgejo agent PR write
  ([PR #202](https://github.com/thasso/pandeck/pull/202))
- Remove the dead subagent registry wiring and readers
  ([PR #203](https://github.com/thasso/pandeck/pull/203))
- Guard native GitHub stacked PR merges and track pending merge outcomes
  ([PR #201](https://github.com/thasso/pandeck/pull/201))
- Invoke frozen session skills from the composer
  ([PR #200](https://github.com/thasso/pandeck/pull/200))
- Give a phone's Knowledge Base document one header row
  ([PR #199](https://github.com/thasso/pandeck/pull/199))
- Mark session cards with the Initiative they coordinate or work on
  ([PR #198](https://github.com/thasso/pandeck/pull/198))
- Remove Initiatives from the Attention list
  ([PR #197](https://github.com/thasso/pandeck/pull/197))

## [0.61.0] - 2026-10-20

### Upgrade notes

- This release adds SQLite migrations `0086`–`0095`. Back up `DATA_DIR` before
  upgrading if you may need to roll back to 0.60.0, because an older version
  does not reverse them.

### Other changes

- Fix session, spawn and UI follow-ups (Task-962, part 2)
  ([PR #195](https://github.com/thasso/pandeck/pull/195))
- Deliver peer messages queued during background and notice turns
  ([PR #194](https://github.com/thasso/pandeck/pull/194))
- Fix integration and delivery follow-ups (Task-962, part 1)
  ([PR #193](https://github.com/thasso/pandeck/pull/193))
- Show held direct children waiting for a slot
  ([PR #192](https://github.com/thasso/pandeck/pull/192))
- Apply compaction window defaults during spawn
  ([PR #191](https://github.com/thasso/pandeck/pull/191))
- Add managed merge-when-ready background jobs
  ([PR #190](https://github.com/thasso/pandeck/pull/190))
- Add deferred tool for sessions to lower their own compaction window
  ([PR #189](https://github.com/thasso/pandeck/pull/189))
- Hold over-cap direct spawns for FIFO starts
  ([PR #188](https://github.com/thasso/pandeck/pull/188))
- Add background ref checks and isolated image pulls
  ([PR #187](https://github.com/thasso/pandeck/pull/187))
- Request session grants and higher peer turn caps up front
  ([PR #186](https://github.com/thasso/pandeck/pull/186))
- Add persistent per-session compaction windows and inspector controls
  ([PR #185](https://github.com/thasso/pandeck/pull/185))
- Remind idle sessions of unanswered peer requests
  ([PR #184](https://github.com/thasso/pandeck/pull/184))
- Add managed merge completion and cleanup flags
  ([PR #179](https://github.com/thasso/pandeck/pull/179))
- Fix peer-cap teardown and Markdown import races
  ([PR #183](https://github.com/thasso/pandeck/pull/183))
- Make approval grant inheritance configurable
  ([PR #178](https://github.com/thasso/pandeck/pull/178))
- Run PR check watches as background server tasks
  ([PR #182](https://github.com/thasso/pandeck/pull/182))
- Add configurable per-session peer turn caps
  ([PR #181](https://github.com/thasso/pandeck/pull/181))
- Add opt-in live delivery state to Initiative reads
  ([PR #180](https://github.com/thasso/pandeck/pull/180))
- Add explicit peer reply tracking, settlement, and bulk prompt rows
  ([PR #177](https://github.com/thasso/pandeck/pull/177))
- Exempt low-cost peers from the direct turn cap
  ([PR #176](https://github.com/thasso/pandeck/pull/176))
- Let managed delivery publish caller-written commit messages and PR bodies
  ([PR #173](https://github.com/thasso/pandeck/pull/173))
- Let child reports through the hop limit and surface refused sends
  ([PR #175](https://github.com/thasso/pandeck/pull/175))
- Fall back to healthy listed models for direct named-agent spawns
  ([PR #174](https://github.com/thasso/pandeck/pull/174))
- Support multiple pending question flows with per-flow shortcuts
  ([PR #172](https://github.com/thasso/pandeck/pull/172))
- Recognise delivered branches during worktree removal
  ([PR #171](https://github.com/thasso/pandeck/pull/171))
- Add GitHub review-thread resolve and reopen tools
  ([PR #170](https://github.com/thasso/pandeck/pull/170))
- Unify shared browser rows and Initiative attention
  ([PR #169](https://github.com/thasso/pandeck/pull/169))

## [0.60.0] - 2026-10-19

### Other changes

- Unify browser rows and add Attention filters and Project grouping
  ([PR #167](https://github.com/thasso/pandeck/pull/167))
- Stop extra-credit budgets from benching accounts
  ([PR #166](https://github.com/thasso/pandeck/pull/166))
- Dismiss session failures without settling
  ([PR #165](https://github.com/thasso/pandeck/pull/165))
- Clarify inherited grant reads in approvals docs
  ([PR #164](https://github.com/thasso/pandeck/pull/164))
- Let spawned peers inherit ancestor approval grants
  ([PR #162](https://github.com/thasso/pandeck/pull/162))
- Add per-row enterprise requirements to session spawning
  ([PR #163](https://github.com/thasso/pandeck/pull/163))
- Apply agent Task status directly with opt-in suggestions
  ([PR #161](https://github.com/thasso/pandeck/pull/161))
- Render Initiative descriptions in a shared Markdown band
  ([PR #160](https://github.com/thasso/pandeck/pull/160))
- Add Initiative membership to Task reads, start context, and UI
  ([PR #159](https://github.com/thasso/pandeck/pull/159))
- Render agent-authored workflow and task card text as Markdown
  ([PR #158](https://github.com/thasso/pandeck/pull/158))
- Render task suggestion reasons and knowledge notes as inline Markdown
  ([PR #157](https://github.com/thasso/pandeck/pull/157))
- Render approval and commit-review text as Markdown
  ([PR #156](https://github.com/thasso/pandeck/pull/156))
- Render agent-written card fields as Markdown
  ([PR #155](https://github.com/thasso/pandeck/pull/155))

## [0.59.1] - 2026-10-17

### Other changes

- Restore compositor-friendly spinner rotation
  ([PR #153](https://github.com/thasso/pandeck/pull/153))

## [0.59.0] - 2026-10-16

### Upgrade notes

- This release adds SQLite migration `0085` (Initiatives). Back up `DATA_DIR`
  before upgrading if you may need to roll back to 0.58.1, because an older
  version does not reverse it.

### Other changes

- Add Initiatives with cross-project Task maps
  ([PR #151](https://github.com/thasso/pandeck/pull/151))
- Show live checkout sessions on PR pages
  ([PR #150](https://github.com/thasso/pandeck/pull/150))

## [0.58.1] - 2026-10-15

### Other changes

- Normalize legacy agent approval cards on read
  ([PR #148](https://github.com/thasso/pandeck/pull/148))

## [0.58.0] - 2026-10-15

### Upgrade notes

- This release adds three SQLite migrations (`0082`–`0084`, interrupted-run
  detail and background delivery handling). Back up `DATA_DIR` before upgrading
  if you may need to roll back to 0.57.0, because an older version does not
  reverse them.
- Browser-local state moved from `localStorage` to IndexedDB
  ([PR #140](https://github.com/thasso/pandeck/pull/140)).

### Other changes

- Unify the Agent row and preserve roles across runtime picks
  ([PR #146](https://github.com/thasso/pandeck/pull/146))
- Tasks: show task links and blocked state in the UI
  ([PR #145](https://github.com/thasso/pandeck/pull/145))
- Tasks: blocks / relates links between Tasks (server + agent tools)
  ([PR #144](https://github.com/thasso/pandeck/pull/144))
- Support agent model lists and role-preserving runtime proposals
  ([PR #143](https://github.com/thasso/pandeck/pull/143))
- Move browser-local state off localStorage into an IndexedDB store
  ([PR #140](https://github.com/thasso/pandeck/pull/140))
- Rework the Pull Requests list and detail page
  ([PR #142](https://github.com/thasso/pandeck/pull/142))
- Preserve interrupted background handling for explicit recovery
  ([PR #127](https://github.com/thasso/pandeck/pull/127))
- Include linked Tasks in Claude session state
  ([PR #141](https://github.com/thasso/pandeck/pull/141))
- Prevent duplicate WebSocket errors from crashing the server
  ([PR #139](https://github.com/thasso/pandeck/pull/139))
- Default project-only drafts to main checkout
  ([PR #138](https://github.com/thasso/pandeck/pull/138))
- Move global toasts away from bottom controls
  ([PR #137](https://github.com/thasso/pandeck/pull/137))
- Restore wrapping in Markdown table cells
  ([PR #136](https://github.com/thasso/pandeck/pull/136))
- Anchor chat cards at their tool calls
  ([PR #134](https://github.com/thasso/pandeck/pull/134))

## [0.57.0] - 2026-10-14

### Other changes

- Allow Automatic accounts for peer runtimes
  ([PR #132](https://github.com/thasso/pandeck/pull/132))

## [0.56.0] - 2026-10-14

### Other changes

- Route sessions and background agents across subscription accounts
  ([PR #130](https://github.com/thasso/pandeck/pull/130))
- Persist task suggestion answers across reloads
  ([PR #129](https://github.com/thasso/pandeck/pull/129))
- Add a draggable title strip to narrow macOS layouts
  ([PR #128](https://github.com/thasso/pandeck/pull/128))
- Give Personal Assistant native tools and a configurable working directory
  ([PR #126](https://github.com/thasso/pandeck/pull/126))
- Support user-owned sessions in session_spawn
  ([PR #125](https://github.com/thasso/pandeck/pull/125))
- Add Personal Assistant unread dots and visibility-aware read handling
  ([PR #124](https://github.com/thasso/pandeck/pull/124))
- Record interrupted peer turns without replaying admitted work
  ([PR #120](https://github.com/thasso/pandeck/pull/120))
- Add user-authored agent definitions spawnable by name
  ([PR #123](https://github.com/thasso/pandeck/pull/123))
- Add user approval for blocked commit overrides
  ([PR #122](https://github.com/thasso/pandeck/pull/122))
- Show Jira user display names on mutation approval cards
  ([PR #121](https://github.com/thasso/pandeck/pull/121))
- Fix Claude prompt lifecycle, resumed usage, and Stop-all races
  ([PR #119](https://github.com/thasso/pandeck/pull/119))
- Add approval-gated Jira sprint edits
  ([PR #118](https://github.com/thasso/pandeck/pull/118))
- Render proposed approval text as Markdown
  ([PR #117](https://github.com/thasso/pandeck/pull/117))
- Add managed pull request base retargeting for GitHub and Forgejo
  ([PR #116](https://github.com/thasso/pandeck/pull/116))
- Link push cards to hosted branches and existing pull requests
  ([PR #115](https://github.com/thasso/pandeck/pull/115))
- Track worktrees and pull requests per session spawn tree, with an idle cleanup
  queue ([PR #114](https://github.com/thasso/pandeck/pull/114))
- Add refreshable session status cards with a no-tool agent
  ([PR #113](https://github.com/thasso/pandeck/pull/113))
- Measure inbox card reorders relative to the list
  ([PR #112](https://github.com/thasso/pandeck/pull/112))
- Update Sonnet and Haiku aliases to 5.5
  ([PR #111](https://github.com/thasso/pandeck/pull/111))
- Fix flipped attention card action overflow on phones
  ([PR #110](https://github.com/thasso/pandeck/pull/110))
- Notify coordinators when delegated session work fails
  ([PR #109](https://github.com/thasso/pandeck/pull/109))
- Pin the mobile workflow sheet to the viewport
  ([PR #108](https://github.com/thasso/pandeck/pull/108))
- Prevent WebKit spinner wobble and size busy icons
  ([PR #107](https://github.com/thasso/pandeck/pull/107))
- Move merge options into card footers and standardize overflow menus
  ([PR #105](https://github.com/thasso/pandeck/pull/105))
- Treat GitHub review-bot check failures as review state
  ([PR #106](https://github.com/thasso/pandeck/pull/106))
- Set sidebar surfaces apart from the main pane
  ([PR #104](https://github.com/thasso/pandeck/pull/104))
- Wake parked session owners when background jobs reach deadlines
  ([PR #103](https://github.com/thasso/pandeck/pull/103))
- Redact credentials from commit review context
  ([PR #102](https://github.com/thasso/pandeck/pull/102))
- Show observed live progress for running sessions
  ([PR #101](https://github.com/thasso/pandeck/pull/101))
- Add durable drag-to-reorder for the Sessions inbox working set
  ([PR #100](https://github.com/thasso/pandeck/pull/100))
- Add mid-turn /rename command for session title regeneration
  ([PR #99](https://github.com/thasso/pandeck/pull/99))
- Make Stop hold automatic session turns until explicit resume
  ([PR #98](https://github.com/thasso/pandeck/pull/98))

## [0.55.0] - 2026-10-12

### Other changes

- Measure worktree status against its recorded branch
  ([PR #96](https://github.com/thasso/pandeck/pull/96))
- Restore Claude SDK tool permission callback
  ([PR #95](https://github.com/thasso/pandeck/pull/95))
- Clear persisted drafts when sending prompts
  ([PR #94](https://github.com/thasso/pandeck/pull/94))
- Replace Task issue lists with a single ticket
  ([PR #93](https://github.com/thasso/pandeck/pull/93))

## [0.54.0] - 2026-10-12

### Other changes

- Port the web UI to shadcn components, with Storybook and a unified card system
  ([PR #91](https://github.com/thasso/pandeck/pull/91))
- Remove ineffective Claude session permission callback
  ([PR #90](https://github.com/thasso/pandeck/pull/90))
- Upgrade pi SDK to 1.1.0 and switch proxied MCP clients to pi-mcp
  ([PR #89](https://github.com/thasso/pandeck/pull/89))
- Update Claude Agent SDK to 0.3.296 and Anthropic SDK to 0.133.0
  ([PR #88](https://github.com/thasso/pandeck/pull/88))
- Show queued peer prompts in the composer with steer and remove actions
  ([PR #85](https://github.com/thasso/pandeck/pull/85))
- Remove Task comments across server, tools, protocol, and web
  ([PR #86](https://github.com/thasso/pandeck/pull/86))
- Restore saved chat image previews from session attachments
  ([PR #87](https://github.com/thasso/pandeck/pull/87))
- Allow Claude SDK Plan-to-Build switches during background work
  ([PR #84](https://github.com/thasso/pandeck/pull/84))
- Remove the Calendar UI while retaining agent tools
  ([PR #82](https://github.com/thasso/pandeck/pull/82))
- Remove the Slack Huddles integration
  ([PR #81](https://github.com/thasso/pandeck/pull/81))
- Port the web UI to shadcn/ui
  ([PR #80](https://github.com/thasso/pandeck/pull/80))

## [0.53.0] - 2026-10-07

The Knowledge Base is now a folder of files with path-based links, file history
and document comments. Peer-session trees show running work and stalled replies,
and the Personal Assistant can help configure settings and connect accounts.

### Upgrade notes

- Back up the database and Knowledge Base before upgrading. Migration 0068
  deletes the Day Scan synthesis journal and Tempo proposal state. Day Scan,
  automatic meeting-minutes scanning and their settings are removed; worklogs
  already submitted to Tempo remain there
  ([PR #67](https://github.com/thasso/pandeck/pull/67)). Downgrading requires
  restoring the pre-upgrade database, not just running the older version.
- Knowledge links now name file paths. On first boot with Knowledge Base
  enabled, a one-time migration preserves old ID links for history and rewrites
  editable links in KB files, Task text and active memory cards. It commits KB
  rewrites and skips files with uncommitted edits. Before rewriting database
  text, it creates `DATA_DIR/app.sqlite3.pre-knowledge-path-links.bak`; this is
  not a substitute for a pre-upgrade backup, since schema migrations run first
  ([PR #74](https://github.com/thasso/pandeck/pull/74)).
- The entry-based KB tools and APIs are replaced by file-based tools. Existing
  files and legacy frontmatter remain readable. Settings → Knowledge Base
  controls whether the KB is enabled and where its Git repository lives
  ([PR #73](https://github.com/thasso/pandeck/pull/73),
  [PR #75](https://github.com/thasso/pandeck/pull/75),
  [PR #76](https://github.com/thasso/pandeck/pull/76)).
- The native shell's version is bumped, but release CI does not build macOS or
  iOS apps. Rebuild the shell to pick up native fixes and the new About version.

### Knowledge Base and documents

- Browse the KB with the worktree file browser, including uncommitted changes
  and committing external edits
  ([PR #71](https://github.com/thasso/pandeck/pull/71),
  [PR #72](https://github.com/thasso/pandeck/pull/72)).
- Read and write KB files through path-based tools, with optional frontmatter
  and no required entry schema
  ([PR #73](https://github.com/thasso/pandeck/pull/73)).
- Add browser-local comments to KB files and send them to a session
  ([PR #77](https://github.com/thasso/pandeck/pull/77)).
- Show Markdown frontmatter as a metadata header, start sessions from documents,
  and browse per-file worktree history
  ([PR #68](https://github.com/thasso/pandeck/pull/68),
  [PR #70](https://github.com/thasso/pandeck/pull/70),
  [PR #69](https://github.com/thasso/pandeck/pull/69)).

### Sessions and background work

- Classify content refusals as non-retryable and notify waiting peers when a
  requested reply fails, including the provider's failure reason
  ([PR #78](https://github.com/thasso/pandeck/pull/78)).
- Show nested peer-session trees and stalled-reply warnings in the inbox and
  composer ([PR #40](https://github.com/thasso/pandeck/pull/40),
  [PR #49](https://github.com/thasso/pandeck/pull/49)).
- Make peer-session Take over and Hand back explicit; sending a message leaves
  the coordinator in charge
  ([PR #43](https://github.com/thasso/pandeck/pull/43)).
- Separate long-lived background services from awaited jobs, so services remain
  visible without keeping a session busy
  ([PR #51](https://github.com/thasso/pandeck/pull/51)).
- Collapse chat side activity by default and order new-session worktree choices
  ([PR #30](https://github.com/thasso/pandeck/pull/30),
  [PR #31](https://github.com/thasso/pandeck/pull/31)).
- Fix Personal Assistant rotation and concurrent day-session lookups
  ([PR #53](https://github.com/thasso/pandeck/pull/53)).

### Settings, accounts and fixes

- Let the Personal Assistant read and update settings, request secrets and
  connections through approval cards, and manage Claude and OpenAI accounts.
  Submitted secrets and login codes stay out of agent results
  ([PR #25](https://github.com/thasso/pandeck/pull/25),
  [PR #27](https://github.com/thasso/pandeck/pull/27),
  [PR #37](https://github.com/thasso/pandeck/pull/37)).
- Add Slack OAuth settings and render otherwise-unclaimed settings fields from
  the registry, with registry-derived coverage checks
  ([PR #35](https://github.com/thasso/pandeck/pull/35),
  [PR #38](https://github.com/thasso/pandeck/pull/38),
  [PR #33](https://github.com/thasso/pandeck/pull/33)).
- Clear Forgejo and OpenAI-compatible credentials, or disconnect Tempo, when
  their configured URL changes origin. Discard stale Tempo OAuth callbacks
  ([PR #41](https://github.com/thasso/pandeck/pull/41)).
- Fix Google sign-in in native iOS shells and notification-tap session routing
  ([PR #47](https://github.com/thasso/pandeck/pull/47),
  [PR #34](https://github.com/thasso/pandeck/pull/34)).
- Align the shared Claude model list with the server
  ([PR #32](https://github.com/thasso/pandeck/pull/32)).

### Internals and documentation

- Move pi and Claude SDK access behind the shared harness layer for helper runs,
  models, usage, session creation and lifecycle, viewers, host commands, tool
  exposure, review handoff and measurements
  ([PR #22](https://github.com/thasso/pandeck/pull/22),
  [PR #23](https://github.com/thasso/pandeck/pull/23),
  [PR #24](https://github.com/thasso/pandeck/pull/24),
  [PR #26](https://github.com/thasso/pandeck/pull/26),
  [PR #28](https://github.com/thasso/pandeck/pull/28),
  [PR #29](https://github.com/thasso/pandeck/pull/29),
  [PR #36](https://github.com/thasso/pandeck/pull/36),
  [PR #39](https://github.com/thasso/pandeck/pull/39),
  [PR #42](https://github.com/thasso/pandeck/pull/42),
  [PR #44](https://github.com/thasso/pandeck/pull/44),
  [PR #45](https://github.com/thasso/pandeck/pull/45),
  [PR #46](https://github.com/thasso/pandeck/pull/46),
  [PR #48](https://github.com/thasso/pandeck/pull/48),
  [PR #50](https://github.com/thasso/pandeck/pull/50),
  [PR #52](https://github.com/thasso/pandeck/pull/52),
  [PR #54](https://github.com/thasso/pandeck/pull/54),
  [PR #55](https://github.com/thasso/pandeck/pull/55),
  [PR #56](https://github.com/thasso/pandeck/pull/56),
  [PR #57](https://github.com/thasso/pandeck/pull/57),
  [PR #58](https://github.com/thasso/pandeck/pull/58)).
- Rewrite CI/CD documentation for GitHub and remove private deployment details
  ([PR #21](https://github.com/thasso/pandeck/pull/21)).

## [0.52.0] - 2026-10-02

First release from the Pandeck repository. It continues Personal Assistant
0.51.0; earlier history lives in that project.

### Upgrade notes

- Migration 0064 drops the `legacy_file_imports` and `peer_prompt_migrations`
  bookkeeping tables. Builds before 0.52.0 read them, so a downgrade needs a
  database backup taken before the upgrade.
- Databases whose migration 0005 predates the published version keep starting:
  its earlier checksum is accepted
  ([PR #15](https://github.com/thasso/pandeck/pull/15)).

### Changes

- Rename the project to Pandeck, license it under Apache 2.0, and move it to
  GitHub with GitHub Actions CI
  ([PR #1](https://github.com/thasso/pandeck/pull/1))
- Replace type-aware ESLint with oxlint
  ([PR #4](https://github.com/thasso/pandeck/pull/4))
- Retire the completed legacy card-store and relay importers
  ([PR #13](https://github.com/thasso/pandeck/pull/13))
- Remove the unused Claude SDK session listing
  ([PR #14](https://github.com/thasso/pandeck/pull/14))
- Load jsdom and the pi SDK lazily
  ([PR #8](https://github.com/thasso/pandeck/pull/8))
- Slim the Nix package's pnpm dependencies to supported Linux platforms
  ([PR #19](https://github.com/thasso/pandeck/pull/19))
- Shard CI tests and build the reproducibility check in parallel
  ([PR #16](https://github.com/thasso/pandeck/pull/16))
- Speed up and trim the test suite
  ([PR #6](https://github.com/thasso/pandeck/pull/6),
  [PR #7](https://github.com/thasso/pandeck/pull/7),
  [PR #9](https://github.com/thasso/pandeck/pull/9),
  [PR #10](https://github.com/thasso/pandeck/pull/10),
  [PR #11](https://github.com/thasso/pandeck/pull/11),
  [PR #12](https://github.com/thasso/pandeck/pull/12),
  [PR #17](https://github.com/thasso/pandeck/pull/17))
