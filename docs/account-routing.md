# Account routing

Credential profiles are accounts. Accounts of different kinds never mix. This
contract covers health, login alerts, temporary limit benches, account selection
at session/run start and live-session failover.

## Account kinds

`ACCOUNT_KINDS` (`app/shared/accountKinds.ts`) describes each kind; code reads
the descriptor, never the kind id:

| Kind                | Harness    | Credential | Subscription | Models             | Settings section    |
| ------------------- | ---------- | ---------- | ------------ | ------------------ | ------------------- |
| `openai-codex`      | pi         | login      | yes          | pi's catalog       | `openai`            |
| `claude`            | claude-sdk | login      | yes          | curated, as listed | `claude-sdk`        |
| `openai-compatible` | pi         | endpoint   | no           | its `/models`      | `openai-compatible` |

Only a subscription kind (`isSubscriptionAccountKind`) has limits, usage,
benches, login alerts and failover. For any other kind, usage is never read, the
health store tracks nothing (its summary health stays `unknown`), a run failure
records no login death or bench, and the Usage page does not list it
(`usagePage`).

Which account may run a model is decided per model (`accountServesModel`, and
`piAccountServesModel` where only the account id is known):

- An OpenAI-compatible model runs on exactly one account, the one whose id is
  its pi provider id: `openai-compatible` for the endpoint migrated from
  settings, `openai-compatible-<12 hex>` for every later one. No other id is in
  that grammar.
- An OpenAI account runs every other pi provider, a Claude account only Claude
  models. Nothing serves across.
- No account serves the reserved `antigravity` picker provider. It has no
  default account kind, even when the caller knows only a pi account id.
  Automatic, a saved pin, and a disabled default cannot run it. This does not
  change eligibility for `google-antigravity` or other upstream pi providers.

**Rule P.** Since a compatible model has one account, its identity fixes the
account: every stored pin on such a model names that account
(`accountPinForModel`), whatever was stored, and Automatic, health, usage or
another account never decide it (`docs/settings.md` "OpenAI-compatible accounts"
for the stored pins). Automatic on such a model is that account too, so the
router is not consulted. The rule is applied wherever a stored binding becomes a
run: settings slots, peer rows (Settings' unavailable reasons included), first
sends, workflow role configs and their cards. A workflow run's config, accepted
plan and step payloads are immutable: rule P is applied when they are read for
execution or display, never written back.

A spawn proposal whose compatible model has disappeared may choose another model
from that same endpoint. It never substitutes another endpoint or a subscription
account, even when those have usable models. Enterprise proposals keep their
exact-model and effort refusal instead of falling back. An explicit usable model
hint still resolves normally. D2 applies symmetrically: a dead non-compatible
hint cannot inherit the proposer's compatible endpoint. It may recover through
the existing non-compatible account policy; if none offers a model, the proposal
refuses. Proposals without a bound account do not discover compatible endpoints.

A native fork inherits its parent's account; nothing moves a compatible session
to another account. A native fork is therefore no cross-account recovery path:
it neither rolls a session back onto another account nor out of a disabled
endpoint. A turn on a disabled endpoint account is refused, with "Enable it to
continue this session", and the session stays bound to it.

## No account

An account exists only once the user adds one. A fresh install creates none: the
registry starts empty and listing it writes nothing. An install from before this
rule keeps its protected Default OpenAI (`default`) and Default Claude
(`claude-default`) exactly as they were: logins, bindings and protection from
rename and delete are unchanged, and nothing migrates or retires them.
`legacyDefaultProfileId` (`credentialProfiles.ts`) answers whether this install
has one. A session or record with no binding runs on it; nothing else falls back
to a default id.

Without an account of the kind a run needs, nothing runs unauthenticated, and no
directory or record is made for a missing default:

- Interactive creation and Automatic picks fail with "No enabled … account is
  available" ("No enabled enterprise …" under an enterprise requirement); a
  Claude one adds "Add or enable one in Settings > Claude SDK > Claude
  profiles.". Helper and background runs refuse with `NoEnabledAccountError`
  before any engine starts. A Claude slot says which case it is and where to fix
  it: "No Claude account is set up. Add one in Settings > Claude SDK > Claude
  profiles." or "Every Claude account is disabled. Enable one in Settings >
  Claude SDK > Claude profiles."; other kinds say "No account is available for
  this background model". A disabled protected default still runs as
  `disabled-default` first. The scanned-PDF fallback degrades with either Claude
  sentence as its note. When enabled with an unavailable saved provider, the
  fallback reports that reason before looking for a Claude account or sending
  the document.
- An unbound session's turn, fork or reopen refuses with `noAccountError` ("No …
  account is set up. Add one in Settings > Claude SDK > Claude profiles." or
  "... Settings > OpenAI > OpenAI profiles."). Its interrupted-turn evidence and
  saved cost state read nothing, and a finished run marks no account's usage.
- The usage and reset-credit routes without a `profileId` use the first enabled
  account of the kind, then the protected default, else refuse.
- The pickers offer Codex models once any OpenAI account has a login. Without
  Default OpenAI they combine the signed-in accounts' built-in and stored or
  fetched catalogs, deduplicated by model id. Warmup restores stored catalogs;
  Refresh, background refresh and login expose additions without a restart.
  Deleted accounts and accounts whose credential is gone contribute no models on
  the next read. With no login, the existing built-in lookup fallback remains,
  but the picker offers no Codex models. The global display runtime stays in
  memory with no credential; every run resolves on its own account's runtime.
  Installs with Default OpenAI keep using its catalog for Codex display.

## Health and login evidence

`CredentialProfileSummary.health` is `AccountHealth`: state `ok`, `needs-login`,
`limited` or `unknown`, `since` as epoch milliseconds or null when not observed,
and an optional short app-owned reason. `limited` carries `until` and optionally
`model`. The process-local `benchRevision` invalidates previews for changes to
any scope, including a shorter cap hidden by the card's primary bench. Missing
credentials and login rejection take precedence over limits. Never persist
provider messages or tokens in health.

`app/server/src/accountHealth.ts` owns health in memory and persists best-effort
to `DATA_DIR/cache/account-health.json`, using a private `0600` temporary file
and rename through `privateJsonFile.ts`. Health and bench files retain compact
JSON with a trailing newline. Their parents are created with `0700`, without
tightening an existing directory. The helper tightens a stale temporary file
before writing. Persistence failures leave in-memory evidence usable; health
keeps its dirty flag for a later retry. Missing or corrupt files start unknown.
A restart retains observed login failures and whether an account ever had
credentials. Only `wasConnected: true` restores connection history. Deleted
accounts are forgotten; late evidence for deleted ids is ignored. Disabled
accounts retain health but never alert or push.

Evidence rules (a gateway-served account's login evidence follows
"Gateway-served accounts" below instead):

- Missing credentials derive `needs-login` with "Not connected." on Settings
  cards, independent of setup status and overriding observed `ok`.
  Never-connected accounts, including an older install's unused defaults, do not
  raise app-wide alerts. An account whose credentials were previously present
  does alert when they vanish, including through Connect, failure and
  cancellation. The derived condition is never persisted or pushed; only its
  prior connection history is durable. Health reads are pure lookups. Registry
  listing is the single publication point: it reads credential presence, records
  connection history and broadcasts only a changed alert projection. Runtime
  success never establishes credential-presence history. Every health mutation
  ends with one listing. File changes alone have no filesystem watch; the next
  listing clears a derived alert when credentials reappear, even without a
  registry event. Observed rejection remains until positive proof.
- In direct local macOS mode, stored Claude OAuth can also be proved by the
  official CLI's `auth status --json` (`loggedIn: true`,
  `authMethod: claude.ai`). It runs with the account's isolated
  `CLAUDE_CONFIG_DIR`, Default Claude's included; it never imports the user's
  normal home login. The bounded subprocess runs at boot, every 30 seconds and
  after every zero-exit login without a credential file, whatever the cached
  presence says. That last check never joins a probe already running, which may
  predate the login, but runs after it, so its answer lands last. PA retains
  only a presence boolean, publishes changes through the registry, and preserves
  previous evidence on failed or malformed probes. A login that appears clears
  only a failed login's error that was already there when its probe started; a
  newer failure or a connecting login's state stays. API keys do not count as a
  subscription login. Gateway and relay modes never run these probes: their
  file-backed or remote readiness remains authoritative.
- OpenAI usage with `available: true` marks the account `ok`; `rejected` marks
  it `needs-login`. `not-signed-in` is not runtime evidence because an
  unreadable or partially rewritten auth file also produces it. Credential
  absence is derived separately. `expired` changes nothing: the read-only reader
  sees an old access token, while pi can refresh it on use. `forbidden` changes
  nothing: the usage endpoint may be restricted.
- Claude usage proves `ok` only when `rateLimitsAvailable === true`. Missing
  rate limits and timeouts change nothing. Only an error clearly identifying a
  dead login marks it `needs-login`.
- A session failure must carry normalized kind `auth` and the structured
  `RunFailureFacts.loginDeath` fact, classified from raw provider evidence
  before display sanitization. The classifier's narrow wording is: 401,
  unauthorized, authentication_error, invalid API key, "please run /login", not
  logged or signed in, OAuth token expired/revoked, rejected/expired/revoked
  refresh credentials, no API key, or invalid_grant. A refresh-failed wrapper
  alone proves nothing. Known HTTP status overrides wording. Claude sessions and
  one-shots preserve `api_error_status` independently of the provider's text;
  the classifier also recognizes an explicit `API Error: NNN` wrapper. A 5xx
  response never proves login death, whatever its wording. A 401 response
  classifies as auth and proves login death even with a non-auth body. Claude
  403 proves login death only when the wording explicitly says a token or
  credential was revoked, expired or rejected. Generic Unauthorized,
  authentication_error or permission wording on a 403 does not. OpenAI/Codex
  keeps its stricter rule: a run failure without a known HTTP status never
  proves login death. The installed pi-ai 1.11.0 Codex SSE transport drops HTTP
  status and returns only `error.message`, so bare Unauthorized cannot
  distinguish a 401 from a 403 or 503. Status-bearing token-refresh failures
  prove rejection on 401, or on 400 with invalid_grant or explicitly
  revoked/expired/rejected credentials. Codex 403 never proves login death.
  Preserved structured HTTP status still takes precedence over wording. A
  normalized session completion, including failure, marks account usage dirty.
  With a browser connected, the cache revalidates after its 30-second debounce,
  respecting minimum intervals and backoff. The usage reader's 401 `rejected`
  supplies login-death evidence and publishes the alert to that connected
  client. Read-only expiry and forbidden usage remain non-evidence. The same
  status-aware predicate sets the login-death fact; auth classification alone
  does not. Only the classifier sees provider wording, in memory.
- A host command's synthetic turn (`hostSlashCommands.ts`) asks the session's
  provider only in `/compact`'s compaction step, so only that step's failure is
  classified as provider evidence. Every other error such a turn ends with is
  Pandeck's own and carries `RunFailureFacts`
  `{kind: "unknown", localPolicy: true}`, whatever its wording or the account's
  name: a Plan, enterprise or entitlement refusal, the Claude SDK disabled, a
  git, workflow or memory-flush failure, `/clear`, a pi dry-run accept, and a
  helper agent's error (that helper's one-shot records its own account's
  evidence). A harness refusal inside the compaction step made before any
  provider call is typed (`HostCommandRefusalError`,
  `ModelUnavailableOnAccountError`) and local too. pi raises its own refusals as
  plain errors, so its engine observes `session_before_compact`
  (`piSdk/compactionPreconditions.ts`), which pi emits after its preconditions
  (a model, something to compact) and before request auth, routing and the
  summary call. A failure before it is returned as a structured refusal across
  the Worker and is local; any failure after it, auth included, keeps its
  provider classification.
- A Claude compaction (retained or standalone) fails, never skips, on any frame
  an ordinary turn reads as a provider failure (`frameProviderFailure` in
  `ClaudeSdkSession.ts`: an error `result`, a synthetic assistant `error`, an
  assistant refusal, `model_refusal_no_fallback`). It keeps the same structured
  facts (status, refusal category, `model_unavailable` with the executing id) a
  turn would, so health and model memory follow as for a turn. Only the failure
  is read; the frame is not replayed into the transcript. After its
  `compact_boundary` the CLI replays the history it kept under the uuids the
  boundary lists in `preserved_messages.uuids`; a frame with one of those uuids
  is old history and never counts, while any other frame after the boundary
  still does (`noteCompactionFrameFailure`). Whether the CLI's `/compact` emits
  the non-result frames is unconfirmed (its native binary is opaque); handling
  them is defensive.
- A provider refusing the model itself is evidence about that model on that
  account only, never about the login: `model_unavailable`. Claude's signal is
  structured: the CLI's synthetic assistant `error: "model_not_found"`, or a
  result with `api_error_status` 404 and `api_error_type` `not_found_error`
  (`claudeModelNotFound`); its wording ("There's an issue with the selected
  model (<id>). It may not exist or you may not have access to it.") is only the
  text-only fallback. Codex has no structured field, so only the exact anchored
  sentence counts, and only from `openai-codex`: "The '<id>' model is not
  supported when using Codex with a ChatGPT account." A gateway refusal, a
  structured content refusal, a login death, a 5xx and statuses 401, 403 and 429
  always classify as before. The failure facts carry `unavailableModelId`, the
  concrete id the run executed (Claude: the query's resolved id, never the
  alias), only when the id the message names agrees with it or it names none. An
  own-subscription run's refusal (session or one-shot), observed in the
  account's current login generation, marks that (account, model provider, id);
  it changes no health, bench, alert or switch, and `localPolicy` never marks.
  The routing hard filter below reads the marks.
- Task-1512 (`pa://task/1512`): a local `unknown-prefix` refusal uses HTTP 400
  `invalid_request_error`, preserving its marker so it is not classified or
  stored as a model refusal. The real-CLI engine-contract regression exercises
  an actual unmatched route; the CLI may make up to six fast local attempts
  within ten seconds. See `docs/workers.md` for the gateway contract and retry
  bound.
- Sessions and one-shots count only when their actual model provider is the
  account's own subscription provider: `openai-codex` or `claude-sdk`. Copilot,
  compatible-key and other pi providers can share the account directory, but
  neither their failures nor their successes change subscription health.
- A session ending `end`, a successful one-shot, or genuine completion of a
  login marks the account `ok`. Cleanup, reconnect start, cancellation, failure,
  and `connecting` returning to `ready` with an old credential do not clear it.
  Claude clears on the official CLI's successful completion. OpenAI clears on
  the device flow's own credential-store commit or resolved login. A dedicated
  login-only SDK facade captures its own successful OAuth result and matches it
  to the SDK-serialized credential before post-login snapshot synchronization.
  An unrelated runtime's token rotation cannot complete the flow. Errors or
  timeouts after commit do not reinstall setup errors; the operation still
  serializes another login until SDK synchronization settles. Completion also
  force-refreshes the account's session runtime snapshot best-effort,
  independently of the login-only facade. Deletion invalidates pending snapshot
  refresh and removes any SDK files it writes late.

Health evidence entry points are best-effort. Registry, credential-presence or
notification failures cannot change a session, one-shot or usage-fetch outcome.
Synchronous evidence failures log an app-owned warning without the dependency's
error prose.

Every async observation captures a monotonic per-account order and credential
generation before it reads credentials. Completed login advances the generation.
Older generations or operation orders cannot undo newer evidence. Session and
one-shot failures share report-time ordering while retaining their start
credential generation. Intervening usage cannot hide a later login-death
failure. Success keeps its start order. Clocks are process-local: no observation
survives restart, so a fresh clock suffices. Only state, since, reason and
wasConnected persist, and only when one changes. Wall clocks and snapshot
fetchedAt never determine precedence, so a clock rollback cannot block a
completed login.

Session health tracking uses the adapter's live model provider at the start of
each turn, and only the session's explicit credentialProfileId binding. Unbound
legacy sessions report no health; today's automatic account is irrelevant.
Tracking matches reports by run id and drops entries on every turn closure or
session disposal, even without native completion. Only a normalized provider
`end` supplies success evidence; a synthetic, fallback or disposal closure does
not.

Runtime run-failure subscribers are independent, isolated and notified once per
run. They do not replace the durable failure hook or repeat when it retries.

### Gateway-served accounts

With a link that reports credential status installed (`gatewayLink.ts`; not a
client-mode link), a Claude or Codex account is gateway-served
(`gatewayServesProfile`). The gateway is its only refresher (`docs/workers.md`
"One refresher"), so only the gateway can tell that its login died.

- **Needs-login comes only from the gateway.** The link's
  `profiles.credential {profileId, needsLogin}` reaches health through
  `gatewayHealth.ts`: `true` marks the account `needs-login` with the usual
  reason, alert and push; `false` marks it `ok`. Each report takes a fresh
  observation ticket, so older usage or run evidence cannot undo it. Missing
  credentials still derive `needs-login` as above, and the login-stuck state
  stays separate (`loginHolds.ts`).
- **A 401 is transient.** After the gateway renewed, an upstream 401 says
  nothing about the login. A run's 401 with `loginDeath`, a usage `rejected` and
  a Claude usage failure leave the state unchanged. Codex usage on the gateway
  reads no expiry and throws `OpenAI usage request failed (HTTP 401).` instead
  of `rejected` (RD-G4-3).
- **`loginEnded(facts, gatewayServed)`** (`providerErrors.ts`) is the one
  question an automatic switch or a one-shot fallback asks. For a served account
  it is `facts.gatewayNeedsLogin`, set when the failure's raw text is the
  gateway's needs-login refusal, whatever its kind; otherwise it is
  `facts.loginDeath`. Any other gateway refusal is neither.
- **Baseline.** Each time a link connection becomes ready, a socket reconnect
  included, every served account saved as `needs-login` that the gateway does
  not report becomes `unknown` (persisted), since nothing else would clear it:
  the link drops its recorded statuses at each new connection, and the hello
  resends every current one before ready. Such an account is marked replayed.
- **Replay.** A replayed account's next accepted transition consumes the mark.
  If that transition is the gateway's `needs-login`, it restores the state
  without a push: the user was already told. A run success, a completed login,
  the gateway's `false` or forgetting the account also consumes it, so a later
  dead login pushes again.
- **Client mode** keeps the rules above this section: a remote gateway's link
  does not report credential status.

## Alerts

`accountLoginAlerts` is app-wide lifecycle state, replayed after `ready` to each
new connection and broadcast on change. Only enabled accounts with an observed
rejected/dead login or previously present credentials that disappeared qualify.
It carries affected account ids, labels and providers, sorted by id. The browser
stores it in `useAssistant`.

The existing app status slot always displays a connected account-login alert,
ranked below restart and connection states. One affected account is named;
several show a count. Only this pill is interactive, linking to the first
affected account's `/settings/claude-sdk` or `/settings/openai` section.
Unmodified primary clicks use SPA navigation; the href remains for modified
clicks and accessibility. Other status pills keep passing pointer events through
to native title-bar dragging. Settings account cards show "Needs login" and the
app's short reason beside setup status, and re-read account summaries when the
login-alert projection changes while Settings is open.

Runtime evidence from usage, a session or a one-shot sends one app notification
per transition into `needs-login` for an enabled account. Repeated failures,
registry discovery, startup replay and a gateway-served account's replayed
needs-login send none. A successful login or run clears the transition, so a
later dead login can notify again. Push taps open provider settings. Delivery
and foreground handling remain the existing `deliverAppNotification` policy.
This is the user's explicit exception to the object-only messaging rule,
documented in `messaging.md`.

## Account picker

`app/server/src/accountRouter.ts` owns automatic selection. Gathering reads
account summaries, the official per-account model snapshots through the harness
models port, and `usageCache.ts`'s cached indicators. It never fetches usage or
changes the model, effort, workflow plan or provider. The ranking function is
pure; the health owner's bench store supplies the candidate fact without owning
bench state here.

For cross-origin Settings, the API CORS preflight permits `PATCH` for trusted
origins. The `PATCH` request itself still requires authentication.

Accounts carry `enterprise: boolean`, default false in the registry and wire
summary. Settings changes it with `PATCH /api/credential-profiles/:id`
`{ enterprise }`; this is metadata only and does not alter login provisioning.
Accounts also carry an integer `priority` (default 0; `{ priority }` on the same
PATCH, an integer field on the Settings account card). A PATCH may include
`name`, `enabled`, `enterprise` and `priority` together. The server validates
every supplied field before one metadata write and publication. In gateway
client mode the gateway stores both values per account and the PATCH sends them
there (gateway client 1.18, Task-1645; `docs/settings.md`); the mirror carries
them into routing unchanged. A session's `requiresEnterprise` is durable,
defaults to false and survives restore and forks. After creation it can only be
turned on, never cleared: by the user's "Require enterprise account" on the
inspector's Account row (`setSessionRequiresEnterprise`, refused for deleted and
non-user sessions), by an owning coordinator's `session_control`
`require_enterprise` on its direct child, and by cybersecurity-refusal recovery
(below). Both manual paths share `requireSessionEnterprise`. It marks only an
idle session: while a turn runs (the session runtime's running state) it refuses
with "require an enterprise account once its turn ends", so the requirement is
never set under a running turn. It also refuses a session bound to a
non-enterprise account that is no subscription login: that account alone serves
its models, so the session could never move and every later turn would be
refused. The inspector offers the action only on a subscription login, when an
enabled enterprise account of the same provider exists, and disables it with a
short hint while the session runs. Like a requirement set at creation, a later
one is inherited by children the session spawns and excludes it from memory
capture. Regular sessions may choose enterprise or personal accounts. The
enterprise requirement constrains the account executing the session and
automatically derived work. Neither normal ranking nor degradation may select a
personal account. An explicit personal pick is refused when the requirement is
set. This is an account constraint, not end-to-end data confinement.

Every session turn passes the shared `session/runtimePrompt.ts` admission check,
including restored sessions, first prompts and spawned peers on both engines. An
enterprise-required session whose bound account is missing is refused before any
append. A turn starting on a disabled bound account, or an enterprise-required
session's turn starting on a non-enterprise one, first moves the session; see
[Live account switching](#live-account-switching). Enterprise flag changes apply
to runs and one-shots admitted after the change; an already admitted run may
finish, but every steer into it passes the check like any other prompt. A
refusal names what is true: the bound account is missing, or names it as not
marked as enterprise. Policy is not rechecked inside provider engines. Manual
compaction on both engines checks the same enterprise assertion at the shared
host-command entry, before flushing memory or making its model call.

Enterprise scope follows work the session starts automatically. Spawned peers
inherit `requiresEnterprise: true`, including approval-delayed creation. An
agent may also request it per `session_spawn` row, on `spawn` and `propose`, for
approved runtimes and named definitions alike. A row's effective requirement is
the source's OR its own `requiresEnterprise: true`; `false` never relaxes an
inherited one, and a batch may mix enterprise and ordinary rows. A proposal
seals the effective value on each card item, so approval edits cannot clear it
and both settlement and creation enforce it. An explicit approved runtime naming
a personal account is refused with a clear reason, not replaced. Unpinned spawn
proposals and named agent-definition spawns use the picker at their fixed model
and effort, within enterprise accounts of the model's provider when the source
requires it, without preferring the proposer's account. Named definitions
capture scope before library awaits, re-resolve immediately before creation, and
propagate it to the child. For a direct named-agent spawn without `modelId`,
`agents/agentSpawn.ts` may respond to a default model's `no-eligible-account`
pick by trying the next listed model with a non-degraded pick. Every attempt
uses the same router and enterprise requirement; the spawn layer owns no health
or bench state. Unresolved alternatives are skipped. Explicit `modelId` and
account pins never substitute a model. No healthy alternative leaves the
original degraded default policy intact. The spawn result names the selected
model and explains the substitution, and the frozen session-agent record keeps
`modelFallbackReason`. See
[Model and effort](agent-definitions.md#model-and-effort) for the
resolution-failure boundary. This does not change the router's same-provider
live-switch policy.

Approved peer runtime definitions may approve Automatic or a specific account.
Automatic resolves at spawn time for the fixed provider, model and thinking
level, within the source's enterprise requirement. A selected account must still
offer that exact runtime, including after a degraded router pick. Explicit peer
account pins never route or degrade to Automatic. Approval edits during account
selection refuse the stale resolution; a new spawn reads the current approval.
Tombstoned source rows retain their requirement; a missing source row fails
closed. Automatic helpers reading its transcript, including naming, retitling,
status, refinement and commit/PR context, also require enterprise accounts.
Commit review override approvals retain the captured requirement in their
server-side context; execution captures it again before worktree/git awaits and
forwards it to the repeated review. A helper reading several sessions requires
enterprise if any input session does. If no eligible enterprise account is
available, skip that helper and keep its existing fallback, such as leaving the
title unchanged. Source requirements cannot be cleared by omitting a child flag
or passing false. Enterprise transcript helpers do not use degraded or
disabled-default fallbacks. Below 100%, usage remains a ranking preference;
exhausted windows with a future reset are hard-filtered as benches.

Enterprise-required sessions are excluded from memory capture entirely. Their
transcripts produce no memory observations and never enter memory processing.
There are no enterprise markers on memory cards or general data-taint tracking.

Human workflow launches are standalone, source-free user authorization. They do
not inherit requirements from the session on show. The web start sheet always
names each role's account, including enterprise accounts, so the user compares
usage meters and picks explicitly; it offers no Automatic choice. The server
still routes unpinned roles, such as those from saved configs, at their fixed
model and effort. No production caller starts a workflow from an agent session,
so workflow config carries no latent source requirement.

Deliberately outside this boundary are messages to pre-existing sessions, KB
writes, Tasks, files and other content a user or agent explicitly sends
elsewhere. The app neither restricts those actions nor tracks the content
through them. Unrelated sessions and source-free background work do not inherit
a requirement from a global setting. An unbound document-comment draft has no
session requirement until a source or enterprise intent is declared; the
existence of another enterprise session does not constrain its refinement.

Automatic candidates must be enabled, serve the model (`accountServesModel`),
not need login, offer the exact model and requested effort, and not be benched.
A Claude account offers the curated models its subscription lists through the
gateway (`GET /v1/models`) or, with the gateway off, its own CLI's answer for a
subscription login, which only grants gated models and never narrows the others
(`docs/agent-harnesses.md` models port); while its listing is unknown it offers
the curated list except the gated `mythos`. pi availability comes from each
account's isolated SDK runtime.

Entitlement is a hard filter, applied before every ranking tier and fallback: a
Claude account that cannot run the model (`lacksModel`, the per-account rule in
`docs/agent-harnesses.md` models port: a known listing with none of the alias's
candidates, or an unknown account for `mythos`) is never a candidate, not even a
degraded or last-resort one. A request carrying a pin (`pinnedModelId`, a pinned
definition's exact version) asks whether the account runs exactly that pin, so a
`claude-fable-5-2` definition never routes to an account listing only 5-1, and
an explicit move or automatic switch of a pinned session refuses or skips such
an account the same way ("Claude Y can't run claude-fable-5-2, the version this
session is pinned to."). The same pin is what offers it: a candidate's model and
effort check asks for the pinned version, not the alias's unpinned option, so an
account listing a session's exact legacy pin (`claude-opus-5`) but not `opus`'s
current candidate is a full candidate for that session, while an unpinned `opus`
request is not offered there. The pick is `model-unavailable` with no account
("No Claude account can run Claude Mythos.") only when that filter removed an
account that would otherwise have been usable (enabled, or the disabled default
where the request allows it; in scope) and nothing remains; otherwise the usual
degradation names the cause. Nothing runs. An entitlement refusal is a local
policy decision, never health, bench or switch evidence: a run it ends carries
`RunFailureFacts` `{kind: "unknown", localPolicy: true}`, which the health
tracker, the switch's `recoverable` check and failure classification ignore.
Only a failure Pandeck decided without the session's provider may set
`localPolicy`: a refusal before any provider call, or a host command's own
failure (the health evidence rules above).

A remembered provider refusal (`model_unavailable`, see the evidence rules
above; `harnesses/modelUnavailability.ts`) is the same hard filter for exactly
that account and concrete id. A Claude account whose 5-2 was refused still
offers `fable` through its listed 5-1, but never a 5-2 pin; a pi account lacks
exactly the refused (provider, id). Automatic routing skips it, all refused is
`model-unavailable`, and an explicit pin, move or next-turn admission on it is
refused with the usual "<account> can't run <model>." before any provider call.
An unpinned one-shot refused this way retries once on another account; a pinned
one does not. The marks live in memory, are empty at boot, and never expire on a
timer. Only these clear them:

- a successful gateway listing naming the id whose read started after the mark
  (one that started before it, failed, or lacks the id clears nothing; CLI
  grants never clear a mark, so with the gateway off only the cases below do);
- a successful own-subscription run on that exact (provider, id);
- the account's completed login (all its marks);
- the user's model Refresh (every mark);
- deleting the account.

Usage snapshots, create, rename, enable, disable and the background refreshes
(pi's catalog refresh, Claude's hourly unforced listing) never clear a mark by
themselves; the hourly listing still clears under the first rule.

Ranking is:

1. Fresh usage with room in both plan windows. A window the provider proves
   absent (the card's "no 5h limit") is no cap, so it counts as room with 0%
   used and no known reset. The usage projection decides proof: Claude needs the
   slot null or omitted while another window is reported; OpenAI needs every
   unlabeled plan window classified as 5-hour or weekly. Anything less (an empty
   body, an unclassifiable or malformed window) projects a window of unknown
   usage instead.
2. Missing, partial, unavailable or stale usage. A reported window whose
   percentage is missing, malformed or past its reset is partial.
3. Fresh usage at or beyond either threshold, even if the other window is
   unknown.

Within a tier, the higher manual `priority` wins first, so it never lifts a
stale, missing or exhausted account over one with fresh room. Priority never
readmits a filtered account or crosses the enterprise requirement.

Then prefer the earliest known future weekly reset, then the lowest known 5-hour
usage, then the stable account id. Unknown values sort last; stale values do not
claim a reset or headroom. Shared `USAGE_STALE_MS` determines age, and
`usageWindowPct` invalidates a cycle after its reset. Thresholds are consumed
percentages in `AppSettings.accountRouting`: `fiveHourUsedThreshold` defaults to
90 and `weeklyUsedThreshold` to 95. Room means strictly below both. Settings
exposes these under Models; storage normalizes each to 0–100.

If health/model/effort/bench filters leave none, prefer remaining enabled
accounts without `needs-login`, then unbenched accounts, then accounts offering
the fixed model and effort, before comparing usage. Provider and enterprise
scope still apply. Mark the result `no-eligible-account`. Needs-login accounts
are the last resort even when their cached usage looks better or every model
snapshot failed. Background automation alone may finally use that provider's
protected default, even disabled, marked `disabled-default`; only the
subscription kinds have one, and only on an install that still has it ("No
account"). Exclusions and enterprise constraints still apply to that fallback.
Interactive creation with no enabled account fails clearly, including the
no-enterprise-account case, and so does a `model-unavailable` pick: "No Claude
account can run <model>." The pick result carries the degradation; it never
silently crosses provider or enterprise boundaries.

New-session and settings-slot selectors default to Automatic. At creation,
Automatic applies only when no account is already bound or explicitly selected.
The server picks when the session or background run starts. A session keeps that
binding until an own-subscription limit or dead login triggers live failover
below. Bound drafts and new sessions from a parent keep the parent's current
account, even if it is disabled or unhealthy, only when that exact account
serves the child's model; otherwise the child's model decides, by rule P or
Automatic, within the same enterprise requirement. Rule P is not applied to the
inherited pin itself: a parent on an OpenAI login starting an endpoint model
gets that endpoint's account, never the login. An enterprise-required child
still refuses if that bound account is no longer tagged enterprise. Restoring an
existing session keeps its native account affinity, not today's Automatic
choice. Explicit session picks, pinned peer runtimes and workflow role accounts
remain explicit. Existing peer rows keep their account until the user selects
Automatic. An unpinned peer row stores no `credentialProfileId`, and an empty
string also means Automatic. The roster reports its account policy as Automatic;
spawn results name the actual account. Settings slots keep pins saved before
Automatic existed until the user changes them in Settings. Slots with no pin
resolve afresh on every run; an unusable pin degrades under the existing
background-automation policy: missing, disabled or pins on an account that does
not serve the model. A compatible model's slot never degrades: its account is
missing or disabled, and the run refuses. An enabled pin on an account serving
the model remains explicit despite login health or model/effort availability;
failures alert on that account, not a different one. A pin, slot or explicit
session pick, on an account whose known listing lacks the model is refused
before any run: "<account> can't run <model>." That refusal and "No <kind>
account can run <model>." end with "Refresh the model list or sign in again to
retry." (`ACCOUNT_MODEL_REFUSAL_HINT`), true whether the listing lacks the model
or the provider refused it there: Refresh re-lists every account and forgets
every remembered refusal, and a completed login does both for its account. A
first send answers that as the send's refusal, a one-shot or memory processor
run rejects, and the memory status reports the processor unavailable. An
inherited parent pin that lacks the model is dropped, and the child routes
Automatic instead. `automaticProfileIdFor` remains only a first-enabled hint for
non-routing login/usage UI, not a routing function. When the saved model has no
Automatic option, a Settings slot offers **Use Automatic** to clear its pin
without changing the model or effort.

The new-session picker names only accounts with something of their own to run
(`pickerCredentialProfiles`): an unconnected OpenAI login, or a Claude account
while the integration offers it no models, is hidden unless staged. Each
endpoint is an account card of its own, with "No plan limits" in place of the
usage meters, and Automatic stays beside them. With nothing runnable anywhere
every account stays. This filter decides cards alone, never eligibility: agent
definitions, the enterprise requirement and the server's router read every
enabled account, and a hidden login stays a router candidate with its usual
degraded answer. Other account surfaces, such as the workflow start sheet, list
every account offering models.

A started session changes model only within its bound account: the picker
disables models that account does not serve (`startedModelDisabled`), and the
host refuses them (`docs/agent-harnesses.md` "Account model gate"). A Claude
session refuses a model its account's known listing lacks ("<account> can't run
<model>."), between turns only (`docs/session-runtime-switching.md`).

`POST /api/account-router/pick` accepts `AccountPickPreviewRequest` and returns
`AccountPickPreviewResult`, so a selector can show Automatic's current account
without duplicating ranking in the browser. It uses cached usage and model
snapshots, not a usage fetch. A preview is informational: the actual start
resolves again and the account may have changed meanwhile. Browsers cannot
affect retry exclusions through this API. Its optional `scope: "background"`
previews the protected-disabled-default policy for settings slots; it never
authorizes interactive creation on a disabled account.

An automatically chosen background one-shot that reports `quota`, `rate_limit`
or a structured `loginDeath` retries once on another picked account, excluding
the failed account. Plain auth classification is not sufficient. A slot that
names an explicit pin never retries across accounts, even if that pin had to
degrade. Both attempts' reported consumption is recorded. If no replacement can
be picked, the original outcome is preserved. Each attributed limit failure also
benches its failed account, including pinned runs. Existing sessions use the
separate live-failover policy below; one-shot explicit pins remain exact.

## Limit benching

`accountHealth.ts` owns `accountBench.ts`. An explicitly attributed session turn
or background attempt on the account's own subscription provider benches on
`quota` or `rate_limit`. Other model providers, missing/deleted bindings, aborts
and unrelated errors supply no limit evidence. A future provider `resetAtMs`
wins; without one, `QUOTA_BENCH_MS` is 30 minutes and `RATE_LIMIT_BENCH_MS` is 5
minutes. A past stated reset never creates a live bench. A later limit error
does not shorten an already active bench of the same scope.

Only evidence that identifies a named model cap supplies `limitModel`. The run's
model id alone does not imply a per-model cap. Named caps bench account+model;
otherwise the whole account is benched. There is no invented JSON field or fixed
family inventory: explicit model-cap wording supplies the name, whose normalized
words must be a subset of the executing model id's words in every parsing branch
(provider branding is ignored). Without a model id, no model scope is inferred.
Generic session, request and API limits remain whole-account benches;
capitalization and digit-only normalized caps are not model evidence. Runtime
fallback classification supplies the adapter's live model id. Successful turns
carry the adapter's live model id; a success clears its whole-account bench and
matching model cap, not other model caps. A successful login alone is not proof
of quota room.

Claude HTTP 429, whether structured or in an explicit `API Error: 429` wrapper,
classifies as a limit even when the wording omits rate-limit terms. Its CLI
quota wording, including `Opus weekly limit reached ∙ resets Oct 20, 3pm` and
`You've hit your Opus limit · resets 3pm`, classifies as quota; a named cap
still requires a matching executing model. Human reset text uses the fallback
duration. The pipe suffix in `Claude AI usage limit reached|1900000000` is an
explicit epoch seconds field, forwarded as `resetAtMs: 1900000000000`.

The installed `@anthropic-ai/claude-agent-sdk` 0.3.296 manifest identifies CLI
2.1.296, commit `fdb6c17a97b6e0e3cf15e3566663fca58e7c43a9`. Its bundled
`@anthropic-ai/claude-agent-sdk-linux-x64/claude` constructs
`You've hit your ${name} · resets ${time}`, where the name is a session, weekly,
Opus or Sonnet limit. The exact pipe-form literal is not present in that build;
it is covered separately as provider error input.

Freshly fetched OpenAI/Claude windows at or above 100% with a future reset also
bench. Cold cached snapshots never hydrate bench state. Generic windows affect
the whole account. OpenAI spend control never benches: it budgets only
extra-credit usage beyond the included windows, which the provider consumes
first, so a reached or zero budget is no evidence the subscription is out. An
account whose included windows are exhausted is still benched by those windows,
which leaves its extra credits as the degraded last resort below. A usage bench
persisted from an earlier spend-control reading clears like any usage bench.
OpenAI's missing-label mapper fallback `Model limit`, generic counter titles and
numeric-only labels also affect the whole account. Counter words and units are
removed before normalizing named windows, so `Codex Spark weekly limit` still
names Spark. Named windows and active named Claude limits affect only that
model. Multiple exhausted windows of one scope use the latest reset. Missing
percentages or resets cannot create a usage bench. This consumes existing fetch
results; it adds no fetching. Each bench records its source: `usage`, `quota` or
`rate_limit`. Fresh usage clears only a usage-sourced scope, and only when all
its present windows show valid room below 100%, not when a cap disappears or
data is unavailable. Usage cannot clear, re-label or replace an active
failure-sourced bench, even at 98–99% usage; those benches end at their reset or
on a later successful own-provider run on that account/model. A failure upgrades
a usage bench's source even if its reset is unchanged. Absent generic Claude
windows are not fabricated as unknown windows.

Failures refresh their order at report time while retaining the run-start
credential generation check, just like login-death reports. Success and usage
retain their operation-start order. A concurrently running success that started
before a quota report cannot hide that report, even if it completes later.
Positive evidence and per-scope ordering stay process-local; stale positive
evidence cannot clear or resurrect a newer decision.

One unref'd timer publishes at the earliest live reset, removes expired benches
and reschedules for the next reset, so open cards and previews refresh without
another user action. Reads also ignore expired benches. Persistence in
`DATA_DIR/cache/account-health-benches.json` is best-effort, private `0600`
tmp+rename under the private cache directory, and writes only when live bench
state changes. Bench sources are persisted privately and retained across
restart; health/card summaries project only the safe limit time and model. Only
live benches are persisted: no cleared records, hydration fences, ordering
tickets or provider text. Expired benches are not restored; deleted accounts are
forgotten.

Automatic hard-filters applicable benches before normal ranking, within the same
provider/enterprise scope. If no eligible account remains, its existing degraded
policy ranks needs-login last, then benches, then model/effort and usage.
Explicit pins remain exact and do not reroute or interrupt admitted work.
`limited` is a card/preview state: “Limited until <time>”, optionally naming the
model. A live whole-account bench takes card precedence over longer model caps.
Every scope change increments `benchRevision` and publishes
`accountHealthChanged`, even if the primary card bench stays unchanged. Its
socket event refreshes both account projections and mounted Settings cards;
preview keys include the revision. Limits never enter the app-wide login alert
or push notification projection.

## Live account switching

A turn that starts on a disabled bound subscription account, or an
enterprise-required session's turn on a non-enterprise subscription account,
moves first (`moveOffDisabledAccount`, called by `session/runtimePrompt.ts`
after skill admission). An account of any other kind is the only one serving its
models, so the turn is refused instead and the session stays where it is. It
picks a non-degraded account for the session's model, effort and enterprise
requirement and moves the idle session through the same `driver.switchAccount`
as failover below. Every switch step rechecks the turn's Stop hold and recovery
admission, the target's health and bench, and the model selection, and the
facade repeats a target-bound check (binding, enabled, enterprise, health,
bench, selection) after the move and right before the turn's final admission. A
Claude session with no native id yet (new, or after `/clear`) has no history to
copy and moves by rebinding alone; failover still refuses that case. The
display-only marker `Switched from A to B — A is disabled.` (or
`— this session requires an enterprise account.`) is appended only once the turn
is admitted. The session's next run that actually starts counts as moved for the
encrypted-reasoning retry below, even if the turn that moved it was refused.
With no eligible account the turn is refused before any append with a message
naming the disabled account, or saying no eligible enterprise account is
available. A running turn, a steer into it, a steer-only message, a recovery
continuation and a provider-initiated turn (`beginRuntimeProviderTurn`) are
never moved this way. Disabling an account therefore takes effect on each bound
session's next turn. Known limit: after a requirement is set, a Claude
provider-initiated turn (a native reaction to a background completion) on the
personal account is refused at that admission and its native reaction is
discarded; the durable completion is still delivered later through an ordinary
wake, whose turn moves the session first.

An explicitly bound session can also move after its own subscription provider
reports `quota`, `rate_limit` or structured `loginDeath`. A cybersecurity
refusal (`RunFailureFacts.cyberRefusal`: Codex's "flagged for possible
cybersecurity risk"/`cyber_policy`, or a structured Claude refusal whose
`api_refusal_category` is `cyber`) on a non-enterprise account moves the session
once to an enterprise account and continues. The same compare-and-set that
changes the binding sets `requiresEnterprise`, so the session never runs on a
personal account again; with no eligible enterprise account it stays, keeps the
failure, gets a notice, and its requirement is unchanged. A refusal on an
enterprise account, and any other `content_policy` failure, never moves. Plain
auth errors, unrelated providers/errors and Stop or abort never trigger a move.
This applies to interactive, background and provider-initiated runs, including
explicitly selected session accounts. Existing Settings one-shot pins keep their
policy above.

`sessionAccountSwitch.ts` observes the normalized native run lifecycle. Health
and bench reporting happens first. At failed-run closure it reserves admission
before run waiters and idle queues can start another prompt. The engine must
finish unwinding before it changes accounts. Stop generations, automatic-turn
holds, worktree admission, model/effort and the session's enterprise requirement
are rechecked across asynchronous work and immediately before continuation.

The picker receives the current provider, model and effort, the persisted
enterprise requirement, and all accounts attempted during this turn. A degraded
result is never a replacement. Each account is selected once for failover; an
exhausted turn keeps its last failure and binding with a display note saying no
other eligible account is available. A new genuine turn resets the attempt set.
Failover ends there: it never crosses to another kind. A quota or rate-limit
failure it could not recover offers the user "Continue on <model>" of another
engine instead, which only their click takes
(`docs/session-runtime-switching.md` "Continue on another model").

A successful move updates the live binding, session row and engine record before
broadcasting state. Forks, drafts, health and usage attribution therefore follow
the current account. Ordinary metadata upserts cannot change this binding;
`sessionStore.switchCredentialProfile` is a compare-and-set against the prior
account on a nondeleted row.

Claude closes and awaits its old query epoch, copies the native JSONL and entire
subagent directory between profile roots, then resumes the same provider session
id. After the binding CAS commits, the source JSONL/subagent tree is removed
best-effort; an aborted move instead removes its destination copy. Cleanup
failures warn without transcript content or paths. Session DELETE sweeps that
native id's JSONL and subagent directory across every Claude profile and project
key, including disabled profiles and `.account-switch-*` staging directories
left by a crash, to remove leftovers. Missing native identity, missing history
or unsafe history refuses the move. See
[Claude session records](claude-session-records.md#account-failover). Pi
prepares a new account runtime and model registry on the same account-neutral
session file, preserving its id, cwd, persona, skills, mode and live wrapper.
Tool activation and its exposure/prune registrations swap only when the
replacement is admitted, then reapply the live mode so a Build/Plan change
during staging takes effect. An abandoned staged runtime leaves the old
registrations intact. Pi refuses the move if the native leaf changes during
reopen, including a late naming write, or the replacement loaded a different
leaf.

The retry needs no user message. `RuntimePromptOptions.continuation` suppresses
app-owned and Claude-record user entries. Claude receives a minimal model-only
continuation instruction. Pi uses a hidden SDK custom-message turn rather than
bare `Agent.continue`, which bypasses SDK settlement, retries, compaction and
queues. The original user input is not appended again. The failed assistant
response stays in pi's physical file; an append-only SDK context edit omits it
from the replay request. A completed pi continuation binds its trailing native
custom-message prompt without inventing an app user row. The completed-turn
boundary and scanned prompt must both explicitly flag the continuation; ordinary
turn structure and call-id checks still apply all-or-nothing. Its recovered
reply is forkable at its terminal native id, and a fork before the next user
message keeps that reply. Ordinary steering joins the open continuation without
changing its continuation boundary, including tool work completed before the
steer.

If a replacement OpenAI account explicitly rejects encrypted reasoning, one
same-account retry removes only opaque OpenAI thinking blocks from model context
through append-only edits. It retains the physical transcript, text and tool
calls/results. The fallback filters current projected message content,
preserving prior context-edit omissions and replacements rather than reviving
raw entries. No reasoning is removed preemptively, and unrelated errors cannot
activate this fallback.

Switch and refusal notices persist as app-owned `provider.notice` rows without
provider diagnostics. Reset times use the user's configured time zone. They are
display-only, never native history, model context or another user turn. Native
attempts retain their own audit/health facts, but caller waiters and failure
notices remain pending while recovery decides. Each successful move marks its
source account's usage dirty; the deferred final completion marks the current
account, so every account that ran is refreshed. Without a continuation they
receive the original failure; after switching they receive the continuation's
outcome, not a premature interruption. Continuations open new native runs
through the same admission door. Recovery is a typed busy state to queues,
peers, handoffs and host commands. It stays reserved through continuation
settlement, then release re-offers the idle edge. An unrelated idle turn cannot
replace the original caller's outcome. Claude retained hosts close only through
the background supervisor; active work refuses the switch. Pi background
processes are supervisor-owned and keep running independently of its SDK
runtime. No switch interrupts admitted work or changes running credentials.

### Moving a session by choice

The user moves a session to another account from the inspector's Runtime section
(or `/account`), and an owning coordinator moves its direct child with
`session_control` `set_runtime`. Neither moves anything at once: both set the
session's pending selection, and the move happens when its next turn is admitted
(`docs/session-runtime-switching.md`). A running session accepts the change; its
current turn finishes on the old account.

One predicate in `app/server/src/sessionAccountMove.ts` decides which accounts
qualify. It serves the picker's list (`listSessionAccountMoveTargets`,
`accountMoveTargets`), the coordinator tool's refusal and alternatives
(`accountMoveTargetRefusal`), and the recheck at apply. The source must be a
subscription login whose model it runs as a subscription model; another kind of
account is the only one serving its models, so the session cannot move. The
source may be disabled. The target must:

- be another account of the same kind, and enabled;
- serve the next turn's model (the pending one, else the current one;
  `accountServesModel`) and offer it at that effort, judged on the same
  per-account model snapshot Automatic reads;
- not need login;
- have no bench on that model. The bench is judged as Automatic judges it: an
  account-wide limit, or the model's own limit, even when the account's
  displayed bench names another model.
- be an enterprise account if the session requires one.

A pending model of another kind than the bound account's is an engine switch
(`docs/session-runtime-switching.md` "Moving to another harness"), not an
account move. The list then holds every account of the model's kind that passes
the same rules (enabled, enterprise, offers it at that effort, login, bench),
the bound account is never eligible, and the source needs no subscription login.
Automatic picks within the model's kind. The app never makes this switch itself:
failover and the disabled-account move stay within one kind. `session_control`
`set_runtime` keeps the same-kind rules for an account change that keeps the
model.

Setting the selection checks only the static rules (kind, enabled, enterprise,
offers the model); login and benches are judged at apply. A move never sets or
clears `requiresEnterprise`. The list reads the model of a resident session, or
the one the stored row names; it opens no harness.

At apply, the move runs inside the turn's admission, before model and effort,
through `switchIdleSessionAccount`: the same `driver.switchAccount` as failover
(on Claude the history copy, on pi the staged reopen), with the turn's admission
and the target's enabled state, health and bench rechecked at every engine step
and at the binding commit. The next run counts as moved for the
encrypted-reasoning retry. After the commit, a display-only marker
`Switched from A to B — chosen by you.` (or
`— chosen by its coordinating session.`) is appended. A target that cannot run
holds the turn with the reason and keeps the selection; nothing runs on the old
account (`docs/session-runtime-switching.md` "When it cannot apply").

The server answers each list request with `sessionAccountMoveTargets`; only the
latest request's answer lands. The Account row is offered only on a subscription
login.

## Gateway machine pools

A standalone harness on an enrolled machine (Claude Code, Codex, pi, OpenCode)
spends the gateway's accounts through its relay without a lease token
(Task-1424, `docs/workers.md` "Standalone harnesses"). The edge picks an account
per harness session from the client's user's pool for the route's provider and
pins it (`gateway/machinePool.ts`). The ranking is the same function as this
page's picker, `app/shared/accountRanking.ts`, which imports nothing so the edge
can use it. What differs from Pandeck's own routing:

- **Evidence.** Benches come only from the model runs the gateway forwards
  (`POST /v1/messages`, `POST /backend-api/codex/responses`), from any lease
  kind, Pandeck's engines included. Usage, credit, consume and `count_tokens`
  answers are never evidence. Pandeck's own sessions do not read these benches.
- **Stated limits only on `/anthropic`.** A 429 there is evidence only when
  Anthropic states a limit: `anthropic-ratelimit-unified-status: rejected` or a
  valid `retry-after`. A bare 429, Anthropic's answer to a subscription request
  without Claude Code's system prompt such as Claude Code's startup
  `quota_check` probe, passes through and benches, marks and moves nothing
  (Task-1428). Every `/chatgpt` 429 is evidence.
- **Resets from headers only.** A limit's stated reset is `retry-after` sent
  exactly once (whole seconds or an HTTP-date), else on `/chatgpt` the latest
  valid Codex `x-codex-*-reset-at` or `-reset-after-seconds`, on `/anthropic`
  `anthropic-ratelimit-unified-reset` (epoch seconds), so a weekly limit benches
  until its reset. No valid reset benches for `RATE_LIMIT_BENCH_MS` (5 minutes).
  As here, a past reset creates no bench and a later 429 never shortens one. No
  body is read.
- **Stickiness.** A pin moves only when its account cannot serve: unusable
  (removed, disabled, needs a login) or a long limit. A reset at most 60 s away
  (`MACHINE_SHORT_LIMIT_MS`) is short: the 429 passes through, the session
  stays, and new sessions avoid the account until the reset. Anything later, or
  no valid reset, is long and moves the session. This keeps the provider's
  prompt cache on one account; the cost is that a run of short 429s holds a
  session on its account until the harness gives up. The threshold is a
  routing-policy value: changing it needs reassessment.
- **Tried set for the whole session.** A long-limit move never goes back to an
  account the session left. Only recovery from an unusable account may return to
  a tried account, and only one whose bench has ended; otherwise the harness
  gets a marked 429 `machine-session-limited` with `retry-after`.
- **No usage yet.** The gateway reads no subscription usage, so every candidate
  ranks with usage unknown: health, bench, Priority, then stable order decide.
  Usage-aware ranking (Task-1424 PR 2) will only choose a new session's first
  account or a forced move's target, never re-pin a session that can still
  serve.
- **Priority (Task-1647).** The account's stored Priority (Task-1645, read from
  the edge's registry on every selection) orders candidates within eligibility
  as in Pandeck's picker: higher first, equal Priority by id, and a benched
  account loses to any unbenched one whatever its Priority. It decides a new
  session's account, a fresh selection, recovery from an unusable account and a
  long-limit move's target. A Priority change moves no pin that can still serve;
  running sessions stay where they are.
- **No enterprise routing.** Enterprise accounts are ordinary candidates:
  machine sessions carry no enterprise requirement, so the flag neither excludes
  nor prefers an account.
