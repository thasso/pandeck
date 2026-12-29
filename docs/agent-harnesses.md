# Agent harnesses

Pandeck runs sessions on `pi` (the `@earendil-works/*` SDK) and `claude-sdk`
(`@anthropic-ai/claude-agent-sdk`). Antigravity is registered but unavailable.
This document defines how app code reaches an engine and distinguishes engine
bindings from registration.

The migration landed as a series of small pull requests: the "Target" section
describes the architecture they produced, and "Status" records the steps.

## Vocabulary

- **Harness** (`Harness` in `app/shared/harnesses.ts`): which engine runs a
  session: its active engine binding (`docs/session-runtime-switching.md`
  "Engine bindings"), projected onto the session row. A session starts on one
  harness; a runtime switch the user or a coordinator chooses (Task-1485) moves
  it to the other under a new binding.
- **Saved harness** (`SavedHarness`): an explicitly recognized engine binding
  identity. It includes Antigravity for app-log history. An unavailable saved
  engine still owns its id, so execution cannot fall back to another engine.
- **Registered harness** (`RegisteredHarness`): a known identity and its
  availability. Registration alone does not grant an engine binding, an account,
  or a model offer.
- **Persona** (`AgentType` in `app/shared/protocol.ts`, field `agentType`): the
  system prompt and toolset a session presents (`assistant`, `developer`, …).
  Independent of the harness: every persona runs on either engine.
- **Backend**: one engine's implementation of the harness seam. It owns the
  engine's session store, model catalog, one-shot runner and usage query.
- **Native facts** (`SessionNativeFacts` in `harness.ts`): identity and engine
  configuration, plus an optional live part for steering, compaction status,
  tool-loading state and skill-invocation transcript. The app-owned
  `buildSessionState` projects domain state from these facts. No live part means
  a detached view. Enterprise restriction comes from the stored row, not facts.
- **Account provider** (`claude`, `openai-codex`): which kind of credential
  profile a harness signs in with.
- **Model provider**: the provider id a model picker reports (`claude-sdk` for
  Claude models, the pi provider id otherwise).

## Persona capabilities

`hasNativeTools` in `app/shared/protocol.ts` grants native shell and file tools
to Developer, Workshop and the singleton Personal Assistant on both harnesses.
Ordinary Assistant and Workflow coordinator receive none. `isCodingAgentType` is
separate: only Developer and Workshop inherit project context and library skills
or receive coding delivery and review tools. The PA keeps its dedicated prompt
without project context, even in a configured project directory.

Plan treats the PA's natives like a developer's: file edits are refused while
read, search and shell remain available. Pi registers the same Bash/Monitor
shadows and bounded search builtins; Claude grants Read/Write/Edit/Bash/Monitor/
Grep/Glob. The PA has only deferred `worktree_create` and `worktree_status` from
the coding groups, not commit, push, PR, review, removal or base-setting tools.
Without a session worktree, `worktree_create` requires an explicit `projectId`.
The configured cwd and fallback contract live in [settings.md](settings.md).
Before acquiring a bound PA, `harnessRegistry.cwdForSession` probes resident
context or persisted cwd without opening an engine. Pi reads only a 16 KB header
prefix; Claude reads metadata without its timeline log, capped at 64 KB. A
larger record has unknown cwd and is conservatively retired, with history kept,
rather than parsing a provider timeline on a view path or granting natives in an
unverified directory.

## Live account changes

`LiveSession.credentialProfileId` is the current binding, not an immutable
creation hint. A live driver can expose
`switchAccount(profileId, admit, options)`; its backend preserves native
identity/history and rechecks admission across awaits. `requireEnterprise` in
the options sets the session's requirement in the same compare-and-set that
moves the binding. Selection, reservation, Stop handling and continuation remain
in the shared prompt/runtime path.
[Account routing](account-routing.md#live-account-switching) owns the failover
policy and replay limits.

## Account model gate

Every per-account model lookup (`listModelsForProfile`,
`availableModelsForProfile`, `findModelForProfile` in `piSdk/models.ts`, and the
hosted engine's `findForProfile`) answers only models the account serves
(`docs/account-routing.md` "Account kinds"), whatever its pi runtime holds:
every runtime carries pi's built-in providers. An OpenAI-compatible account's
runtime is in memory and registers only its own endpoint, re-registered on every
account change, including on a runtime a session or one-shot already holds; an
OpenAI account's runtime registers none. A key-less global catalog of every
compatible account serves display lookups (`findModel`, `listModels`) only.

- **Start model.** A compatible pi session always opens on a model the app chose
  and passes explicitly, so pi's restore and default selection never run there:
  the branch's last selection on the account, else the account's first model
  with a warning notice. An agent or account-switch open keeps its model or
  refuses; an account with no models refuses with "Run Test on its card in
  Settings, or start a new session."
- **After start.** `openPiEngine` checks the model the session started on
  against its account, whatever start function ran, and disposes and refuses a
  mismatch.
- **Switching model.** A live session's switch refuses a model its account does
  not serve, naming the account and pointing at a new session; a hosted engine
  resolves the switch through `findForProfile`. A native fork keeps the parent's
  account, so it is no way across accounts. The web picker disables those models
  up front (`startedModelDisabled`). A started Claude session switches too,
  between turns, among the curated models its account's listing offers
  (`docs/session-runtime-switching.md`).
- **One-shots.** The configured model, then the default helper, then the
  account's first available non-reasoning text model, else its first, each
  through the gate.

## Target

![Target harness architecture](agent-harnesses.svg)

Four layers, each depending only on the ones below it:

1. **App code** (`connection.ts`, `hub.ts`, `sessionSpawn.ts`, `workflow/`, the
   one-shot callers, model and usage readers, the web client) names no engine.
   It asks the seam for a session, a model list or a one-shot run, and branches
   on capabilities, never on a harness id.
2. **`harnesses/`** is the seam and the only module that imports both backends:
   - `harnessRegistry` (`harnesses/registry.ts`) resolves a session id to the
     store that holds it: it lists what both hold resident, finds a resident
     session, opens one by id, and wires both stores to the hub's behaviour
     (`HarnessHost`). Each engine answers through one `HarnessSessions` entry,
     so routing is a lookup by harness id, never a branch per method. An id
     belongs to one engine: a client-supplied id another engine holds is refused
     before anything is written for it (`otherHolder`), which lets a resident
     lookup answer from memory alone. Every new session is created through
     `createSession` (below) and forked through `prepareFork` (below); a rename
     (`harnessRegistry.rename`, which validates the title) and a delete's engine
     half (`harnessRegistry.remove`: dispose, then delete what it stored,
     Claude's native transcript in the background) go to the engine entry too,
     while a delete's harness-neutral cleanup runs in one flow for both, each
     step best-effort once the row is tombstoned. That cleanup deletes the
     session's tool-output artifacts whichever engine held it, so a fork's links
     into its deleted parent's artifacts stop resolving. The merged session list
     across both stores is `harnesses/sessionList.ts`'s; the hub only decides
     when it is rebuilt and who hears it. Two pi-only operations sit on the
     registry too: reopening by transcript file (`reopenTranscript`, a
     post-reload continuation) and an image from a transcript
     (`transcriptImage`).
   - `firstSendEngine` (`harnesses/firstSend.ts`) is what a session's first send
     asks of its engine. `Connection.handleFirstSend` runs one flow for both —
     view claim, persona guard, worktree, session context, genesis card, context
     links, the prompt — and the engine answers only what differs: whether it is
     switched off (`disabled`), whether the client's id becomes the session's
     (`takesClientId`, which the view claim then names), whether that id may be
     taken (`admitId`), which persona gate applies (`personaGate`; the guard
     itself stays in `connection.ts`), the account (`account`), what it resolves
     before a worktree is provisioned (`prepare`, pi's model), and how it brings
     the session live (pi mints its id and freezes the prompt evidence inside
     creation; Claude takes the client's id, links the worktree and freezes
     first), through `createSession`.
   - `createSession` (`harnesses/create.ts`) is the one place that knows each
     engine's creation sequence; a caller names what the session starts with
     (`NewSession`: persona, model, account, cwd and worktree, prompt evidence,
     title) and keeps its own admission. It calls the stores directly, never
     `hub.ts`. Every session it creates has its current library skills frozen
     before its first query, whichever engine runs it. A worktree named without
     its path runs where its edge resolves, the same for both engines and as a
     reopen would: in its checkout when that is live, else in the app CWD (a
     workflow coordinator planning a recovery). A Claude session's id is checked
     against every other holder right before its registration, with nothing
     awaited in between: with the disk scan for an id the caller names (a
     client's, or one minted for spawn, a workflow or a schedule), from memory
     and the row for one it mints itself. A Claude id that already holds a
     session reopens it: its stored settings win, while the worktree link and
     title still apply. The session preparation ports resolve pi model handles
     on the chosen account. Spawn reaches `create.ts` through a dynamic import,
     as it does `hub.ts`, because `create.ts` → the Claude store → the tool
     catalog → spawn closes a cycle; the worktree merge agent reaches it the
     same way it reaches `hub.ts`.
   - `prepareFork` (`harnesses/fork.ts`) is what a fork asks of the engine that
     holds the parent. The client names OUR log entry; each engine translates it
     into its own native cut (Claude slices its transcript inclusively, pi
     branches from the entry and needs our log cut to match its turn end) and
     refuses one it cannot make before anything is written. The fork step
     captures the parent's worktree edge, holds a spawned checkout against
     removal, and links the child to that same id. Main edges link without a
     hold. The engines refuse a changed edge when choosing the cwd. If the
     parent's checkout was already removed, the child starts unlinked in the app
     directory on either engine. Claude reads the source in the bound profile,
     trying the SDK's requested key first and then a sole matching project key,
     but writes the child at the key for its own cwd. The connection keeps the
     persona guard, the view and the reply.
   - `LiveSession` (`harness.ts`) is the one driver interface every resident
     session implements: the read surface (`HarnessDriver`), prompting through
     the runtime, and what the app changes on it (mode, thinking level, the
     model it carries into a new session). `isLiveSession` tells it from a
     storage-backed view by its `live` marker; an engine-only feature is an
     optional method (`acceptCommitDryRun`, pi only), not an `instanceof` check.
     Drivers supply `nativeFacts()`, never a `SessionState`. The app calls
     `buildSessionState` with the current view's facts for every snapshot and
     direct state send. Compact and clear join it as later steps route them
     through the registry; a rename goes through the registry's engine entry
     instead.
   - `runOneShot()` (`harnesses/oneShot.ts`) runs a single prompt on whichever
     engine a model slot names and returns one result shape: text and
     `AgentUsage`. The text is the final answer: the model's last message after
     its last tool call, never the commentary of a turn that called a tool. A
     run that failed without an answer throws `OneShotError` (carrying its
     usage) naming the provider/model and the failure. Use its `providerError`
     for status and kind; the display message adds context to the original error
     text. A run that failed after writing some answer returns it with `failure`
     set, and the caller decides: a caller that parses its answer (commit, PR,
     Task intake, memory) takes it through `completeAnswerText`, which throws
     the failure with the usage instead of handing over cut-off text. A run that
     finished without any answer text throws `EmptyAnswerError`, a
     `OneShotError` naming the provider/model, so a returned result always has
     text. A Claude model names its alias and, when different, the id the
     account ran; after an automatic retry the error names the replacement
     attempt's model and carries both attempts' usage. A timeout or engine
     exception throws a plain error and drops partial text. It records the
     internal usage session itself when asked, for every run that reported its
     usage (so not a timeout).
   - The models port (`harnesses/models.ts`) lists the models the pickers offer
     (`pickerModels`) and an account can run (`modelsForAccount`), answers
     whether an account offers an exact model (`accountOffersModel`), and
     renders a stored session's model (`storedSessionModelOption`). It also
     resolves the pi model handle a pi session is created with
     (`NewSession.model`): on an account (`piModelForAccount`), from the shared
     registry (`piModel`), or for a configured slot with its helper fallback
     (`piModelForSlot`), and re-reads the catalogs (`refreshAllModels`); the
     caller still says what a missing one means. Without a legacy Default
     OpenAI, Codex display listing and lookup use the signed-in accounts'
     resolved runtimes, unioned by model id with pi's built-in fallback. Warmup
     restores each stored catalog without fetching. Projection rechecks
     credential readiness through the same signed-in test as per-account model
     listing, not raw token expiry. An expired token awaiting gateway renewal
     does not hide a still-signed-in account's catalog. The check is synchronous
     and local, once per account per projection. A deleted or no-longer-ready
     account's catalog-only models leave the picker on the next read. The
     in-memory display runtime stays credential free and cannot fetch pi.dev's
     configured-only catalog. With a legacy default, its display catalog remains
     authoritative. This union never admits a run: account runtime lookup,
     `accountServesModel` and per-account refusal memory still decide what runs.
     `refreshAllModels` is the user's Refresh: it forces every OpenAI account's
     catalog fetch and every enabled Claude account's listing read. Creating a
     runtime fetches no catalog (pi ≥1.6), so the server refreshes the same
     runtimes without forcing once at startup and then hourly, and pi's
     four-hour freshness window decides when pi.dev is asked
     (`startModelCatalogRefresh` in `harnesses/boot.ts`).
     `subscribePickerModelsChanged` tells `hub.ts`, which pushes `models` to
     every connection, when that changes the pickers' models, when a Claude
     account's listing changes (the union may not; the per-account lists the web
     re-reads on every `models` do), and when a Claude account is enabled,
     disabled, added or removed. Without a legacy Default OpenAI, Codex login
     refreshes and resolved-account deletions also notify through this path.
     Credential file edits alone have no filesystem watcher; display reads
     recheck readiness. Every refresh of a runtime, the post-login one included,
     goes through one coordination point (`refreshRuntime` in
     `piSdk/models.ts`): pi aborts a runtime's refresh when another starts on
     it, and the aborted one resolves like a success. An unforced refresh joins
     whatever runs or is queued, so it never supersedes a forced one; a forced
     request joins a forced run, or waits for an unforced one to end and then
     runs, so the user's Refresh always gets its fetch.
   - A Claude account offers the curated options its subscription lists:
     `harnesses/claudeAccountModels.ts` keeps, in memory, the model ids each
     enabled Claude account's `GET /v1/models` returned through the gateway on
     its server lease. With the gateway off, the account's own CLI answers
     instead (`claudeCliModels.ts`): one `initialize` control request on
     stream-json stdin, then EOF, run through the spawn broker in the profile's
     minimal login environment (no turn, no token in the server), one read at a
     time; a timeout or failed exit voids it whatever it printed. It counts only
     for a subscription login: a logged-out CLI still lists generic rows, so an
     answer whose `account` names no `subscriptionType` is SIGNED-OUT, which
     makes the account unknown again (dropping its grants) and holds the
     60-second retry floor until a login (a credential change) reads at once; a
     profile holding no credential (no credential file, no confirmed Keychain
     login) is signed-out without starting a CLI. Remembered refusals apply on
     grants too, and only a gateway listing (never CLI grants, which may come
     from the CLI's cached catalog) clears them. A logged-in CLI lists its
     account's catalog, `mythos` where entitled, but one that could not fetch
     the catalog may answer generic rows, so its concrete `claude-` ids (a
     `[1m]` suffix dropped) are only GRANTS (`ClaudeModelGrants`): the account
     resolves as unknown, legacy stored pins included, except that a gated alias
     runs its granted candidates (or a granted older id of it, as a listing
     would). Each successful read replaces the grants, so a generic answer
     withdraws `mythos` until the next read, and a completed login (the
     `login-completed` change reason, possibly another subscription) fences
     older reads and drops them at once, before its read and even while the
     account is disabled (it reads once enabled), while other account changes
     keep them until a read replaces them. An answer whose `account` is
     malformed is a failed read, never signed-out. Failures log fixed texts
     only. Test suites start with no CLI runner (`test/setup.ts`), so no read
     happens unless a test injects one. An account with no successful read
     (never read, every read failed, signed out) is unknown and offers the
     curated list except the gated `mythos`; a failed or implausible read (no
     curated id) keeps the last success, and a listing saying more pages follow
     counts as failed. Reads run at startup, hourly, on the user's Refresh and
     on any credential change; a routing or admission check waits at most 10
     seconds (lease and fetch) for an unknown account's first read, and after a
     failure or a stalled read it waits again only after 60 seconds. Every read
     carries a generation, so a read started before a login or deletion never
     publishes over a later one. Each curated alias (displayed by family:
     "Opus") seeds ordered concrete candidates, newest first (`opus` =
     [`claude-opus-5-6`, `claude-opus-5-5`]; `fable` = [`claude-fable-5-2`,
     `claude-fable-5-1`]), and a flag saying whether an unknown account offers
     it (`mythos` does not). On a known listing an alias's candidates are the
     listed versions of its family (`claude-<family>-<major>[-<minor>]`, dated
     snapshots excluded) from its oldest seed up, newest first
     (`claudeAliasCandidates`), so a new release joins without a code change;
     the seeds serve unknown accounts. A family a gateway listing names that no
     curated alias covers (`claude-lyra-6`) becomes an alias too ("Lyra"),
     offered only where listed, with cautious limits (200k context, adaptive
     thinking); a session restored on it before any listing named it since boot
     runs nowhere, never as Sonnet. An exact version id (`claude-opus-5-5`,
     displayed "Opus-5.5") is a model a session can run: it pins itself and the
     session stays on it. Pickers, and every check of a saved runtime against an
     account, list each version an account runs from the alias's oldest seed up.
     `claudeSdk.aliasVersions` fixes the version an alias runs (`opus` →
     `claude-opus-5-5`) wherever an account runs it, the newest otherwise. The
     pure rule `resolveClaudeSdkModel` (`claudeSdk/modelResolution.ts`) picks
     the concrete id an account runs: a known account runs the fixed version or
     else the first candidate it lists, or a pin only if it lists that pin; an
     unknown account runs the fixed version or else the first seed of an alias
     offered without a listing, a pin that is one of the alias's seeds (D1), or
     the session's own STORED pin of the same family (D1-legacy, an older id
     such as `claude-opus-5`), and never mythos. Only existing-session checks
     pass the stored pin: turn admission (`assertSessionModelEntitled` in
     `session/runtimePrompt.ts`), the `/compact` pre-check, the query open,
     switches and explicit moves. A new start, helper, one-shot or `setModel`
     passes none, so a legacy id is refused as a new pin. The bound resolver
     (`harnesses/claudeModelResolution.ts`, which loads no engine SDK) waits the
     bounded first read, then resolves on the session's CURRENT account at every
     query open (the turn and the standalone compact), on `setModel` before
     anything changes, and for every Claude one-shot; the record keeps the
     alias, or the exact version the session chose, never the resolved id. A
     refusal names the account and model ("Private can't run Mythos.", "...
     can't run Opus-5.5."), so an account switch is refused when the new account
     does not list a session's exact version. With the Claude SDK disabled in
     settings the bound resolver runs nothing new: a resident session opening a
     new query (turn or standalone compact), a retained process's model change
     and every helper or one-shot are refused before any provider call ("Claude
     SDK is disabled in settings. Turn on "Enable Claude SDK sessions" in
     Settings > Claude SDK to run Claude models."), as local policy at a query
     open; `availability.ts` only guards opening sessions. Turning the setting
     off takes effect at the next query open: a retained process already open
     keeps taking prompts and `/compact` until its query ends (revoking it is
     [Task-1487](pa://task/1487)). So a helper set to a Claude model, and the
     scanned-PDF fallback (`convert_pdf`, on by default with Claude), need that
     setting even on a Claude login: the fallback then degrades to the low-text
     result with that refusal as its note, with no account health, retry or
     switch. `setModel` judges the model on the account the session has when the
     change runs: it holds its admission place (`claudeSdk/admissionQueue.ts`)
     through the resolve and the retained process's control call, and an account
     switch waits behind it, so the move is judged on the model the change left
     (`docs/session-runtime-switching.md`). A change whose account still differs
     after the resolve or the control call is dropped with a typed error.
     `accountLacksModel` is true when the account's resolution finds nothing,
     with a pin exactly that pin: Claude normalizes every other id it accepts
     (`claudeSessionModel`, `mythos` tested first), so another spelling or a
     dated snapshot is judged as its curated model and an unknown id as the
     default, while an exact version is judged as itself. For a pinned request
     `accountOffersModel` and routing's candidate check ask the pin itself
     (`pinnedModelOption`), not the alias's unpinned option: a known listing
     with a session's exact legacy pin (`claude-opus-5`) but not the alias's
     current candidate offers that session, still bounded by the curated
     options, the enabled integration and the effort check. A refusal before any
     provider call is local policy, never provider evidence: a turn or
     `/compact` refused at admission opens no run, and one refused at the open
     (a listing that changed in between) ends with `RunFailureFacts`
     `{kind: "unknown", localPolicy: true}`, carried by `runFailing`,
     `messageCompleted` and host-command turns alike, which health, benches,
     switches and failure classification ignore. A provider's own refusal of a
     model on an account (`model_unavailable`) is remembered instead
     (`harnesses/modelUnavailability.ts`, in memory, keyed by account, model
     provider and concrete id; `docs/account-routing.md` has its evidence and
     clearing rules): `resolveClaudeSdkModel` takes the account's refused ids
     and skips them, so `fable` with a refused 5-2 runs the listed 5-1 and a
     refused pin resolves to nothing; for every other provider
     `accountLacksModel` is true for exactly the refused (provider, id), and
     `modelsForAccount` and `accountOffersModel` leave it out. Every bound call
     site passes the marks: picker and account lists, routing, pins, admission,
     moves and the query open. A mark or clear that changes an account's marks
     notifies `subscribePickerModelsChanged`. The user's Refresh
     (`refreshAllModels`) forgets every mark first; the startup and hourly
     refreshes never do. The account projection's models come from
     `modelsByAccount`. `pickerModels` offers the union over enabled Claude
     accounts (curated when none is enabled; `mythos` only where some account
     lists it): each alias carries `follows` (the version it runs, `latest` or
     fixed by the setting; per account in the account lists), followed by its
     three newest runnable exact versions, each with `versionOf` naming its
     alias. Pickers list the versions in their own group; agent definitions keep
     pinning through the alias's `pinnedIds`. The Claude-only curated options
     sit in `harnesses/curatedModels.ts`, which loads no engine SDK, so row
     projections and the Claude adapter stay cheap: an option by id, the model
     id a session runs as (`claudeSessionModel`: an exact version, else its
     alias) and the curated ids. The usage port (`harnesses/usage.ts`) reads
     subscription usage per account kind and redeems OpenAI reset credits. It
     also resolves run-usage attribution, including the protected default used
     to reopen a legacy unbound session on an install that still has one.
   - `harnesses/boot.ts` is what the server's composition root (`index.ts`)
     starts in the engines: pi's tool binaries, its model provider sync, each
     account's model runtime, the OpenAI account login, and the one-time import
     of Default Claude's transcripts from the user's home, whose startup gate
     stops the boot until the import's boundary is durable
     (`docs/credential-distribution.md`).
   - `harnesses/storage.ts` answers where each engine keeps a session on disk
     from paths alone, loading no store: the `file` a session's ref and list
     item carry (`sessionRefFile`), the engine's own transcript
     (`engineTranscript`) and whether a reopen has what it needs
     (`storedSessionState`). The registry adds what needs the stores: the engine
     and persona a row-less session opens as (`rowlessRef`) and why a stored
     session cannot be opened (`unopenableReason`). `hub.acquireById` reopens
     the harness's persisted record, including its model, rather than treating
     the metadata list row as a new-session specification. A metadata-only
     fixture does not select the model of an existing native record.
   - `harnesses/availability.ts` says whether an existing session may be opened
     now (`existingSessionRefusal`): a Claude session waits on the Claude SDK
     setting, a pi session on its persona's availability.
   - `harnesses/runtimeSession.ts` prepares a `NewSession` for peer spawn,
     workflow roles, the Personal Assistant, worktree merge agents and
     schedules. Schedules use their frozen harness and model; other callers
     derive the harness from the picker provider. Peers, workflow roles and
     schedules name the Claude session id. The Personal Assistant and merge
     agent let creation mint it. Of these paths, only the merge agent normalizes
     the configured Claude model id to an alias and refuses a disabled Claude
     integration at this step. Only the Personal Assistant uses the pi slot
     lookup with helper fallback, including when a Claude slot reaches
     preparation with the integration disabled. Every other pi lookup here is
     exact. Claude preparation stays synchronous. Peer spawn rechecks admission
     after any pending lookup, using the resolved handle or curated option for
     its creation window. Callers still choose the account and placement and
     report a missing model. First send, handoff, fork, draft and
     existing-session flows keep their own preparation; one-shots still use
     `runOneShot`.
   - `harnesses/handoffSession.ts` (`handoffEngine`) is what a review handoff
     asks of the engine it opens a new session on: whether the persona needs the
     existing-session guard, and the account and model checks before
     `createSession`.
   - A session's tool exposure for the Tools inspector is read from
     `tools/sessionToolExposure.ts`, which the harness's store registers into
     against the session's engine handle (pi: `piStore`, from the handle's
     mirror); the reader never learns which engine answered. Live pi state
     instead hands raw loading/usage and wire sizes to `buildSessionState`,
     which applies catalog, agent, integration and mode gates. Registrations
     remain available to detached views during this migration.
3. **Engines** (`piSdk/`, `claudeSdk/`) each export one backend object and are
   the only place their SDK package is imported. Server code, `PiLiveSession`
   included, reaches a live pi engine only through `PiEngineHandle`
   (`piSdk/piEngine.ts`): reads are synchronous, commands return promises the
   consumer awaits before reading what they changed, and no member returns an
   SDK object. `submit` and `continueFailedTurn` answer a `PiEngineRun`: its
   `disposition` is what the engine actually did (`"steered"` or `"started"`,
   ahead of the turn's first event; rejected when it did nothing) and `settled`
   is pi's settlement. `PiLiveSession` acts on the disposition, not on what it
   asked for: a steer the engine ran as a prompt is a new turn, never labelled a
   steer; a refused `steerOnly` steer frees its request id for the retry; a
   continuation marks its run only once started. A session's Build/Plan flips
   run one at a time. The engine's loop policy (retry suppression, the
   compaction window's check on each run start and model change) runs behind the
   handle, before any listener sees the event. A commit dry run is recorded on
   the handle's tool session manager. Only `openPiEngine`
   (`piSdk/piEngineHost.ts`) constructs an interactive engine, and it runs on
   the session's Worker: the handle `piStore` holds is the remote handle
   (`piSdk/remotePiEngine.ts`), which answers every read from a mirror the
   engine's items keep and sends every command over the engine methods
   (`docs/workers.md` "pi engine host (W9b-2)"). `piStore` describes the session
   to open in a JSON `PiEngineOpenSpec` and holds only the handle and the JSON
   info it answers with; when the Worker connection ends it ends the session as
   an eviction does and the next acquisition reopens it. The engine applies its
   own Build/Plan tools (`setToolMode`, `commitStaged`) and prunes cold tool
   loads on `submit` (`docs/workers.md` "pi engine construction (W9b-1)"). Each
   session class composes a shared session kit (`sessionKit/`) instead of
   carrying a copy: `SessionResidency` owns the viewer set and the idle clock,
   and the engine says only when it is idle and how its store releases it.
   `hostCommandTurn.ts` emits a synthetic host-command turn (open, progress,
   discard, tool output or card) to viewers and the runtime adapter alike, while
   the engine keeps the turn's ids, running state and teardown. A host command
   ends its turn with one `finishSyntheticCard`, whichever card it renders. The
   live display-block helpers live in `session/runtime/liveBlocks.ts`. Both
   engines supply native facts to the app's state owner. Their state broadcasts
   use the injected `HarnessHost.buildSessionState` callback, so neither engine
   imports the owner. Claude requires the builder at construction, and pi
   requires its host. The Claude store refuses acquisition before wiring and
   updates already-resident sessions when its builder changes. The hub wires the
   browser-owner lookup into that callback. Connections project the current view
   directly, including after a detached view upgrades. The owner never imports
   the engine registry.
4. **`session/`**: the runtime, log and transport core and the
   `PromptableAdapter` contract are already harness-neutral and do not change.
   `session/planHint.ts` keeps each engine's Plan reminder in a table keyed by
   harness rather than branching on one.

`REGISTERED_HARNESSES` in `app/shared/harnesses.ts` contains the executable
`HARNESSES` table and the unavailable Antigravity registration. The executable
entries declare capabilities, including their background-work backends and
compaction window mapping (`compaction-window.md`). Only those entries can
execute or be chosen by ordinary writers. Read contracts also recognize a saved
Antigravity binding. The disabled internal pilot can persist one for a new
conversation; it does not make the registration executable. Claude declares the
creation default `claude-sdk/sonnet`; otherwise admission uses
`DEFAULT_HELPER_MODEL` when no model was selected.

`harnessForModelProvider` looks up exact fixed picker providers, including the
reserved `antigravity`, and defaults absent or other upstream providers to pi.
`registeredHarness` looks up an untrusted harness id without a default. Run
admission refuses either unavailable identity before choosing an account or
engine, even if a request pairs it with an executable identity. Pickers omit
unavailable models. An unavailable target already saved as pending holds the
next turn until the user changes or resets it. It never runs the old target. See
[account kinds](account-routing.md#account-kinds) for account eligibility.

## Rules

- Outside `piSdk/`, `claudeSdk/`, `harnesses/` and `test/`, a module reaches an
  engine folder only through `harnesses/`.
- App code does not compare a harness id against a literal. It reads a
  capability from `HARNESSES`, asks the backend, or looks the engine up in a
  table keyed by harness. A comparison is `==`/`===`/`!=`/`!==` with a
  harness-id literal on either side, a `case` with one, or `.includes()` on an
  array literal holding one.
- The one exception to both is the measurement modules (`promptBudgets.ts`,
  `promptInventory.ts`, `sessionAudit.ts`, `sessionAuditSources.ts`,
  `taskOverhead.ts`): they measure what each engine actually sends or spends, so
  naming the engine is their job. `harnessBoundary.test.ts` names them
  (`MEASUREMENT_MODULES`), pins exactly what each still imports and compares,
  and fails on any other module that appears. App code names what it imports
  with a string literal so the scan sees every reach; `parcelWatcher.ts`, which
  loads its native addon by a computed path, is the one pinned exception.
- The test parses every non-test `.ts` module under `app/server/src` (and fails
  if a source with another extension appears there), so comments and unrelated
  strings never count. It does not cover the web client, which reaches no engine
  and reads the shared `HARNESSES` helpers, or scripts outside the server source
  such as `scripts/bun-runtime-probe.mjs`, which imports `piSdk/models.ts` on
  purpose to probe the packaged runtime. The scan also checks that the five
  callers of `runtimeSession.ts` do not construct specs with a literal harness
  id.
- The pins in that test only shrink. A change that removes an engine import or a
  comparison deletes its entry in the same change, and a measurement module that
  needs neither any more leaves `MEASUREMENT_MODULES`; the test fails on a stale
  entry so the lists cannot drift above reality.
- Engines import no state-only projection modules. `harnessBoundary.test.ts`
  enforces a zero allowance for `sessionState.ts`, `promptQueue.ts`,
  `backgroundUpdateQueue.ts`, `tasks.ts`, `db/worktreeStore.ts` and
  `harnesses/compactionWindow.ts`. In mixed modules it forbids the named
  projection exports, including queue/peer fields, skill trails, artifacts,
  browser runtime lists and worktree status, while retaining native lifecycle
  imports. Namespace loads of mixed modules are refused; computed imports are
  pinned to the existing installed-SDK prompt-builder load in
  `piSdk/piPromptMeasure.ts`, with no projection exception.
- pi sessions load none of pi's built-in extensions (`mcp`, `codemode`,
  `tool-search`, `llama.cpp`). Only pi's CLI adds them; the SDK loader knows the
  built-ins it is handed, and `piSdk/options.ts` hands it only app extensions,
  so a `builtin:` entry in a user's pi settings cannot enable one either. pi
  therefore reads no `mcpServers` config, and tools reach it only through the
  direct adapter. External MCP servers are the app's proxied tool groups, whose
  stdio client is the standalone `@earendil-works/pi-mcp` for both harnesses.
- Unchanged by this migration: SDK packages stay inside their folders
  (`architecture.test.ts`), app prompts go through `runtimePrompt.ts`, app tools
  come from `tools/catalog.ts`, and background work goes through the ports in
  `backgroundWork/backends.ts`. In gateway client mode the gateway's tools are
  one more catalog group, and a pi open waits for the gateway's first tool
  listing so its up-front registration holds them (`docs/workers.md` "Client
  mode").

## Antigravity ACP pilot client

Antigravity's registration is unavailable. It does not use the internal ACP
client or account library in `app/server/src/antigravity/`. The application
never loads the pilot. Its `localHost.ts` is a standalone Node execution option
for Linux and macOS, outside the server's request path. It is not a fallback.
`brokerHost.ts` is the pilot's adoption-only host for the shared Worker. It uses
the existing spawn broker on Linux and macOS. It does not create slots, run
interactive login or start the CLI directly.

The trusted operator supplies the absolute path to the installed official CLI
and an existing private profile root intended for `DATA_DIR`. One local host and
one account owner use that root, with no competing writer. The host resolves
both paths and checks that the executable is outside the root. The standalone
host can create private `<slot-id>/{home,work}` directories exclusively. Both
hosts can adopt existing private directories explicitly. Slot IDs are single
lowercase segments, not emails or account IDs. Adoption rejects symlinks below
the root. A slot ID is never reissued by the same host, even after failure. The
adapter does not read, copy, sync or delete stored credentials, inject provider
tokens, or pool subscriptions. A separate `HOME` prevents accidental profile
mix-ups. It is not a sandbox or keyring boundary. The local credentials are
accessible to same-user and root-equivalent processes.

Every command uses a replacement `HOME`-only environment and no shell. ACP runs
in the synthetic workspace; status, login, logout and quota run in the home. No
caller can override that authority on a connected view.

`adopt` verifies an existing login without prompting. `login` requires a fresh
host-provisioned slot and explicit absence, then runs `login --no-browser` in
the host's private operator terminal. For the local host, the operator supplies
an already-open read/write TTY descriptor distinct from the host's standard
streams. The host borrows it for the login, attaches it directly to all three
child streams and does not close it. Missing or non-TTY descriptors are refused.
Pandeck sees only the exit code, never terminal input or output. A successful
exit must be followed by a fresh positive `login --status`. The parser accepts
only the observed CLI 1.6.2 Google OAuth success and explicit empty-home result,
with exact exit, channel and line shape. An offline exit or an unfamiliar
response is unavailable, not signed out. The reported email is compared exactly;
it is not an immutable OAuth subject. The ephemeral owner pins it only in
memory. Diagnostics omit it, host paths and command output.

An idle account can explicitly re-login in a fresh slot for the same identity.
Only a verified replacement retires the old view. Within an owner's lifetime, a
different identity needs a different account ID, even after retirement. Before
opening ACP, reading quota or logging out, the owner checks the current login
again. Unavailable status blocks that call; explicit absence or drift retires
the view. A local `disconnect` starts no process. `logout` retires the view
before dispatch and requires fresh signed-out evidence after a successful exit.
An uncertain logout never restores the view and a confirmed local logout does
not prove provider revocation. The owner never deletes or reads saved
credentials.

The host enforces command deadlines (20 seconds for status and logout, ten
minutes for private login) and bounds captured output on each pipe. It fails
rather than returning a truncated receipt. Each invocation has its own process
group. The host confirms leader exit and group disappearance, including when a
remaining member holds a pipe. Cleanup is bounded; failure to confirm quiet
fences the slot in that host. For the broker host, the server records the group
before it authorizes the target to run. Missing broker receipts fence the slot
and retire its connected view even if a cleanup signal succeeded. This covers
children that stay in the group, not processes that leave it. Even an unreaped
zombie can prevent a quiet receipt. The owner refuses concurrent operations for
the same account, including while setup fails or a cancelled command exits. An
open session holds admission between turns and after Stop, until awaited
disposal and host cleanup. Different accounts with distinct slots can proceed
independently.

The underlying client opens or resumes one ACP v1 session per child with exact
model and effort in default mode. It streams text and tool status, denies ACP
permission requests, and bounds I/O, deadlines and shutdown. Resume handles are
scoped to a fresh in-memory generation. For the ephemeral owner, a new local
host is an explicit operator recovery step only after the old host and its
children are known to have stopped. There is no automatic recovery. The owner
must explicitly adopt the existing login, and old handles cannot resume. Turn
counts and `usage --json` readings do not enter the app's usage cache; missing
quota buckets are not login evidence.

The pilot's internal `openInProcessAntigravity` uses the same in-process Worker
as pi and Claude. Loading the module registers one dispatcher with no default
account. For each unleased open, a trusted caller lends the factory bound to its
connected view. The private payload carries a single-use open ID, the in-memory
generation, exact model and effort, and an optional native resume handle. The
dispatcher spends the matching loan before calling the account owner and rejects
it if its connection ended. The ordinary opener accepts only an exact resume
handle it issued for that generation. The persistent owner can authorize one
private loan from the saved binding, without issuing a caller-supplied native
handle. Neither path launches the CLI directly. Only synthetic tests call this
composition. Ordinary boot does not load it, and there is no production Worker
registration or ordinary account configuration.

The remote adapter supports ordinary text turns and Stop. It does not forward
native tool calls, permission requests or chunk IDs to the app as tools,
approvals or transcript anchors. The runtime writes the log. Only per-turn
input, output and cache token counts enter that log; quota and the other native
counters stay out of app usage.

Prompt items belong to one command, and the channel applies them before settling
its answer. The bridge bounds per-turn output. Failure, cutoff or cancellation
preserves partial text without claiming a complete reply. On runtime teardown,
this adapter hands off accepted text synchronously so the runtime can record it
inside the aborted run. No text, usage or result from a previous turn can answer
a newly admitted prompt that was never sent. This closes the transcript, not the
native process. The separate explicit close still waits for the account owner's
native cleanup receipt before removing the channel. Disconnect retires the
adapter without proving cleanup; it never redials or replays work. After
confirmed release, the ordinary opener can explicitly resume in the same live
account generation in a fresh child.

### Persistent account ownership on the devbox

`persistentAccounts.ts` owns the private registry and broker adoption. The
standalone setup command uses this owner; the application does not. Reopening
never creates a missing registry, discovers accounts or starts the CLI. Only
explicit enrollment checks and records a preprovisioned login.

The 0600 `.accounts.json` records logical account IDs, their current and retired
slot IDs, a private salted equality tag of the exact observed email and whether
the association is enabled. An association may also carry a model and effort
preference. Prior v1 rows without it remain readable and unset; reads do not
rewrite them. Older pilot builds reject rows containing a preference. The
registry never contains the email, credentials, conversation IDs or live
generation keys. Keep the root and its metadata private. The tag only compares
the CLI's reported email. It does not identify a stable OAuth subject or detect
someone replacing a login in place. Never repurpose or copy a slot. The internal
owner's explicit replacement operation requires a fresh slot and the same
identity; the terminal command cannot replace an account. Even with the same
email, old bindings to the previous slot remain invalid and the new association
starts with no preference. Another account ID cannot claim a committed identity
or slot, including a disabled one.

A clean close preserves the association, not the live view. A later owner can
resolve an enabled account only by naming its exact original slot. First use
rechecks the saved identity before issuing a fresh generation; status, quota and
Worker opens still check the login before use. Quiet failures to obtain status
can be retried explicitly. Confirmed absence or drift durably disables the
association. Disconnect disables it without a CLI call. Logout verifies first
and commits the disable before asking the CLI to log out. An interrupted or
failed logout leaves it disabled.

The owner creates an exclusive `.owner` marker in the canonical root before
reading or changing the registry. Close stops new admission and refuses to
release while work or native cleanup is still pending. A leftover marker blocks
reopening; age, PID and a later successful process receipt do not clear it. To
recover offline, stop the owner and confirm that all its CLI groups are gone.
Reconcile any uncertain registry write or unrecorded disable before removing the
marker. If you cannot establish which account associations should still be
allowed, leave the root blocked. There is no programmatic unlock. The next use
still checks the login. See
[backup and restore guidance](deployment.md#host-and-data).

### Set up an Antigravity account on the devbox

This command is for the trusted operator in a Node source checkout with
workspace dependencies installed. It does not activate the pilot or add an
account to Settings, the chat picker or automatic work. Use an existing data
directory and the installed official CLI. Set both paths explicitly; the command
does not use `PATH` or choose a data directory for you. Use `pnpm --silent` for
every setup invocation: pnpm can otherwise echo rejected arguments and the
checkout path in its own diagnostics. The setup command's errors are sanitized,
but pnpm's output is separate. Replace the example paths and names with your
own:

```sh
export DATA_DIR='/home/alice/assistant-data'
export ANTIGRAVITY_CLI='/home/alice/bin/agy'
pnpm --silent --filter @assistant/server run antigravity:setup init
pnpm --silent --filter @assistant/server run antigravity:setup prepare slot-one
```

Run `init` once. It creates `DATA_DIR/antigravity` privately or initializes an
existing empty 0700 directory owned by you. It refuses to reset an existing
registry. `prepare` makes fresh private `slot-one/home` and `slot-one/work`
directories under that root while holding the registry owner. It will not reuse
an existing, committed or retired slot. If preparation was interrupted, inspect
any remnants offline and pick a fresh name; nothing is removed for you. Account
aliases and slot names take 1 to 64 lowercase letters, digits or hyphens and
must start with a letter or digit. Choose aliases, not email addresses. Older
opaque account IDs outside this grammar are not shown or managed by the terminal
command.

After `prepare` exits, **you** sign in in a private terminal outside Pandeck. Do
not ask an agent to run this step or share its terminal output. Use the fresh
slot's home, never your normal home or a used slot:

```sh
slot_home="$DATA_DIR/antigravity/slot-one/home"
(
  cd "$slot_home" &&
    env -i HOME="$slot_home" "$ANTIGRAVITY_CLI" login --no-browser
)
```

Wait for the login and its children to finish. Do not operate the slot at the
same time from another terminal or owner. Back at the checkout, enroll and list:

```sh
pnpm --silent --filter @assistant/server run antigravity:setup enroll personal slot-one
pnpm --silent --filter @assistant/server run antigravity:setup list
pnpm --silent --filter @assistant/server run antigravity:setup select personal slot-one gemini-4-hydrogen low
```

Enrollment runs only the broker's bounded `login --status` in that slot. It
requires affirmative status and confirmed quiet before recording the
association. It refuses existing aliases (including disabled accounts),
committed slots and duplicate identities. An offline, unfamiliar or cancelled
status is not success. After a clean refusal or interruption, `list` can tell
you what actually committed; retry explicitly only once you know the status
process stopped and the slot is safe. For lost cleanup or release, follow the
offline ownership procedure above instead. Never clear a marker based on its age
or a PID alone.

`list` shows configured state, not current login or model entitlement. `select`
saves a pair only for the exact enabled alias and its current slot, without
running the CLI. The candidates are Helium (`gemini-helium`) and Hydrogen
(`gemini-4-hydrogen`), with `low`, `medium`, `high` or `xhigh` effort. These are
observed ACP choices, not a promise that an account can use any pair. Nothing is
selected by default. There is no terminal command to open a conversation.

### Explicit native continuation in the disabled pilot

`createConversation` verifies the named enabled account and slot, opens a new
native conversation, verifies exact model, effort and default mode, then
persists the returned native id with a new Pandeck id. The internal
`createConfiguredConversation` uses the same path with a snapshot of the exact
current account and slot's saved preference. It refuses an unset preference. On
that intentional open, the CLI must advertise the exact model and then the exact
effort after the model changes. There is no discovery open or fallback. An
unsupported pair can leave an orphaned native conversation, but no local binding
or prompt. A later preference edit only affects new configured opens.
`resumeConversation` takes only the Pandeck id and never uses those preferences.
The live row and its first active binding must still agree, and a Stop hold must
be absent. The owner compares the installation and exact enabled slot before it
probes the login. Another initialized root or a replacement slot is not the
original profile, even with the same email. Copying the whole private tree or a
login replacement indistinguishable to the CLI is outside this check. Do not
copy or repurpose that tree.

The owner issues a fresh generation after a clean restart. It verifies login
again before ACP launch even with a cached view, then sends `session/resume`
with the saved native id and verifies the saved model, effort and default mode.
An omitted id echo is allowed by ACP; a conflicting echo is not. This checks
what the CLI reports; it cannot detect silent substitution the CLI never
reports. The saved binding is unchanged. Pending app selections are neither
applied nor cleared. The owner checks eligibility through setup and before any
new prompt; revoked authority never grants a replacement open. If local
persistence fails after creation, the opened adapter is closed without claiming
a native rollback.

Both operations stop at returning a verified adapter. Restart, reads and wakes
start no native work. No prompt or interrupted turn is replayed, no history is
sent to ACP, and no new conversation is substituted on failure. Old Worker
resume handles stay invalid after restart. A disk-backed synthetic test verifies
continuation through the existing Worker and broker; it is not an activation or
a live provider result.

Before activation, verify two distinct real identities. Two homes signed into
one identity are not that proof. Verify the official CLI on supported runtimes
and define production account/session admission and restart ownership. Enforce
host, workspace, configuration, native-tool and MCP approval policy outside this
client. ACP denial covers only actions that ask for permission, and the pilot
has no app MCP correlation. If the server and broker both die, a group does not
confirm quiet, or a program leaves its group, the operator must confirm cleanup
before adopting in a new host.

## Status

| Step | Change                                                                        | State  |
| ---- | ----------------------------------------------------------------------------- | ------ |
| 1    | This contract and the boundary ratchet                                        | landed |
| 2    | Remove leftovers: identity helpers, unused types, stale comments, copied code | landed |
| 3    | One persona type (`AgentType` in `shared/`) replaces three identical unions   | landed |
| 4    | `HARNESSES` descriptor in `shared/`, read by server and web                   | landed |
| 5    | `runOneShot()` and its 10 callers                                             | landed |
| 6    | Models and usage ports                                                        | landed |
| 7    | `LiveSession` interface; no `instanceof` on session classes                   | landed |
| 8a   | Shared session kit: viewers and idle clock (`SessionResidency`)               | landed |
| 8b   | Shared session kit: synthetic host-command turns                              | landed |
| 9    | `HarnessRegistry` over both stores; `hub.ts` stops dispatching by hand        | landed |
| 10   | One first-send path for both harnesses                                        | landed |
| 11a  | `createSession`; the first send creates through it                            | landed |
| 11b  | Spawn and the workflow create through `createSession`                         | landed |
| 11c  | Every other creation caller on `createSession`                                | landed |
| 11d  | Fork, delete and rename through the registry                                  | landed |
| 12a  | Model resolution and engine boot through `harnesses/`                         | landed |
| 12b  | Session storage, availability and connection lookups through `harnesses/`     | landed |
| 12c  | Hub list and pi lookups, a tool-exposure seam, the review-handoff branch      | landed |
| 12d  | Allowlists down to named measurement modules; tighten the `CLAUDE.md` rule    | landed |

Every step has landed; the rules above keep the boundary where the migration
left it.

An id belongs to one engine, enforced in three places. Each store refuses to
register an id the other holds resident (`setHeldElsewhere`, wired by the
registry): the last word, whichever path asks. A Claude first send, the one path
that takes a client-supplied id, refuses an id another engine holds resident, on
record or on disk (`otherHolder`) before it writes anything. `createSession`,
which every creation goes through, checks again with nothing awaited before the
session registers: the disk included for an id its caller names, memory and the
row for one it mints itself, which no transcript can hold.

Out of scope: splitting `ClaudeSdkSession.ts` internally. Step 8 removes its
duplicated plumbing first, which makes that split a separate, smaller change.
