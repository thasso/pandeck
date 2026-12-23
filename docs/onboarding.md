# First-run onboarding

What a new install shows before it can run anything, and how it hands over to
the normal app. A fresh install creates no accounts, so its account list is
empty and nothing can start until the user connects one.

First run has three states: the welcome screen while no account works
(`pending`), then a guided setup chat with the Personal Assistant (`setup`),
then the normal app (`complete`). Guided setup covers the assistant's name, how
Pandeck works and the accounts (step 3a), then Git and GitHub (step 3b), then
the other integrations, memory and a first request (step 3c). It asks nothing
that is fine-tuning before first use: the model picker and the Projects and
worktree folders keep their defaults and stay in Settings.

## The onboarding state

The server owns whether an install is on its first run
(`app/server/src/onboarding.ts`). `DATA_DIR/onboarding.json` holds
`{ "state": "pending" }`, `"setup"` or `"complete"`, written atomically with
mode 0600. It only moves forward: `pending → setup → complete`.

- **Decided once, at boot.** With no file, boot classifies the install before
  anything it does can change the answer. It is fresh only when it has no app
  settings file (`DATA_DIR/settings/app.json`), no session rows and no
  credential profiles. A gateway client (`ASSISTANT_GATEWAY_RELAY`) is no
  exception: its accounts arrive from the gateway after boot, and their first
  mirror (`mirrorRemoteCredentialProfiles`) is an account change that begins
  setup like any other (below). A fresh install is written `pending`, anything
  else `complete`. Later boots read the file, so an established install never
  sees first run and is never renamed or re-pinned. A file holding `setup` reads
  back as `setup`, so a reload or restart returns to the setup chat. An
  unreadable file, or an unknown state, reads as `complete`.
- **Boot never fails over the marker.** If the decision cannot be read or
  persisted (no space, read-only disk, a blocked path), the server warns and
  treats the install as `complete` in memory for this boot: no welcome, no
  naming. A later boot decides again.
- **`complete` is final.** Nothing moves an install back to `pending` or
  `setup`.
- **The server begins setup.** While `pending`, it checks for a usable account
  wherever it learns accounts may have changed: an account created, enabled,
  signed in, an endpoint saved or its models discovered
  (`subscribeCredentialProfileChanges`), the Claude SDK switch saved, an account
  listing, and boot. An account is usable when it is enabled, signed in
  (`status: "ready"`) and offers at least one model. The model check is what
  makes a Claude account count only while Settings → Claude SDK is on. Each
  check first persists the memory opt-out (below) and goes no further when it
  fails. On a gateway client a check also goes no further until the link is
  published (`gatewayClientConnected`): accounts mirror before the link finishes
  connecting, and a link that stalls or fails after that could run nothing, so
  setup waits, and the link's connect triggers another check (the same accounts
  fire no further change). Checks never overlap, and once past `pending` they
  cost nothing.
- **Order into setup.** Leaving `pending` runs in an order where any failure
  leaves it `pending` for the next check to retry: pin the assistant's model
  (below; a no-op once it can run), name the assistant (below; a no-op once
  named), retire a Personal Assistant conversation bound before setup (so the
  next one carries the setup prompt), persist `setup`, take it in memory, then
  broadcast it once. On a gateway client whose settings profile no box has
  initialized, the box then seeds the profile from what these steps saved
  (`settings.md`, First run). A pin or name that was saved but whose follow-up
  effects failed counts as done and is neither redone nor undone. The pin goes
  first because a leaf write carries the whole current section: written after
  the name, the default model would be stored as if the user had chosen it.
- **Pinning the assistant's model.** When the saved Personal Assistant slot has
  no stored model, or one that no enabled, signed-in account can run, the server
  runs the assistant on the account it just found, as leaf writes of
  `permanentAssistant.provider`, `modelId`, `thinkingLevel` and
  `credentialProfileId`: Claude's `opus` alias at medium thinking; on OpenAI the
  default helper model (`DEFAULT_HELPER_MODEL`) when the account offers it, else
  its first Codex model; on an OpenAI-compatible endpoint its first model. The
  latter two start at high thinking, clamped to what the model supports. A
  stored slot that can run is never touched. The runnability check is async, so
  the write re-reads the slot in its synchronous step and leaves a model another
  writer saved meanwhile in place. The normal settings effects run. While
  gateway-resolved settings are active, the pin, the naming, the memory write
  and the gateway Claude SDK switch below are skipped (`settings.md` "Gateway
  client mode: shared settings", First run).
- **Naming.** When no Personal Assistant name is saved (none, blank, or the
  default "Personal Assistant"), the server saves **Larry**. It is a leaf write:
  the stored name is re-read and the rest of the section taken from the current
  settings in the same synchronous step as the write, so a value another writer
  saved is never replaced, and the normal settings effects (rotating the
  Personal Assistant, announcing the change) run. A saved name is never
  overwritten. An established install keeps "Personal Assistant".
- **Memory starts off.** Memory's defaults leave it on (`agent-memory.md`),
  which an established install keeps. On a fresh install it would load into
  turns, capture them and run the paid memory processor before the user agreed,
  so a `pending` install has memory off in two ways:
  - **Persisted.** Right after boot writes `pending`, and on every later boot
    and check while the install stays `pending`, the server writes
    `memory.loadingEnabled: false`, `memory.learningMode: "off"` and
    `memory.maintenanceEnabled: false` as leaf writes through the normal
    settings path, only the fields the settings file does not hold. The rest of
    the section keeps its defaults; a memory setting already saved is the user's
    choice and stands. A write that landed but whose follow-up effects failed
    counts as done. A failure never fails boot: it is retried, and setup does
    not begin until it has landed, because the pin and name writes may rotate
    the assistant, which flushes its memory queue.
  - **Enforced.** While the state is `pending`, the memory gate
    (`memory/memoryGate.ts`) treats all three as off whatever is stored: no turn
    of any persona loads memory, no observation is captured, a queued one is
    dropped rather than processed, and maintenance runs no consolidation. That
    covers the moment before the write lands, the transition into setup, and a
    saved "on" until setup begins.

  Established installs are `complete` from their first boot, so neither part
  ever applies there.

- **Account health is not read**, on purpose. An enabled, signed-in account
  whose login the provider later rejects (`needs-login`) keeps the normal shell
  and the app status alert (`account-routing.md`).

- **Finishing setup.** `finishOnboarding()` ends `setup`. Two things call it:
  the setup screen's **Finish setup** button (`POST /api/onboarding/finish`,
  answering `{ state }`), and the assistant's `onboarding_finish` tool when the
  user says they are done or want to skip the rest. It rotates the Personal
  Assistant first, so the assistant's next conversation is a fresh one without
  setup instructions, then persists `complete`, takes it in memory and
  broadcasts it once. A failure leaves `setup` and reports it; finishing again
  retries. Overlapping calls share one run. Outside `setup` it changes nothing:
  the route answers the current state, the tool refuses.
- **The setup conversation runs nothing after setup.** Rotation only rebinds the
  singleton; the setup session itself stays on disk and readable, and can still
  be reached (a view left open, a `/sessions/<id>` link, a peer or session tool,
  a queued message, a resume). Its prompt was frozen with the setup section and
  finish tool, and frozen prompts never change, so once the state is no longer
  `setup` the prompt door (`session/runtimePrompt.ts`) refuses every turn in a
  session whose frozen conditions carry `guidedSetup`, before the runtime
  session and any append, with "Setup is finished. Continue in your Personal
  Assistant." (`SetupFinishedError`). That covers prompts, steers,
  provider-initiated turns and account-recovery continuations. Host commands
  (`/compact`, `/clear`, `/commit`, `/push`, `/pr`) are refused the same way at
  admission: each runner in `hostSlashCommands.ts` checks first, before a
  synthetic turn opens, whichever dispatcher (the viewed session, the prompt
  queue) calls it; `/compact` checks again after its memory flush, right before
  the model-backed compaction. Automatic compaction only happens inside a turn,
  and the helper one-shots (naming, status) bring their own system prompt, so
  neither can carry the setup prompt. The turn that called `onboarding_finish`
  itself runs to its end. A send or host command from the browser refused this
  way carries `setupFinished: true` on its `error`.

The `ready` snapshot carries `onboarding`, and each change is broadcast once as
`{ type: "onboarding", state }`. The browser keeps it as live state only: it is
`null` until `ready` and never restored from the shell cache. The welcome screen
shows only while it is `pending`, the setup screen only while it is `setup`.
Unknown is never first run, and the account projection, cached or live, only
fills the card's rows.

## The welcome screen

On the New Session routes (`/sessions/create` and `/sessions`), first run
replaces the agent/account picker with the welcome screen
(`components/FirstRunWelcome.tsx`, hosted by `components/FirstRunSetup.tsx`):

- A greeting headed **Welcome to Pandeck**, rendered with the shared
  assistant-message renderer (`AssistantMessage`). The app writes it; it is
  never stored and never generated by a model. It introduces the assistant by
  its saved name, shown as plain text, or as **Larry** when no name is saved,
  and says why an account is needed.
- A full-width card, **Connect your first AI account**, with one row per account
  kind, named as Settings names them: Claude, OpenAI (sign-in with a ChatGPT
  plan, the `openai-codex` kind) and an OpenAI-compatible endpoint.
- The real composer below it, visible but inert: it takes no text, shows only
  its field and a disabled Send, and its placeholder says to connect an account.
  The New Session screen's "no visible models" refusal is not shown here.

### The account card

Each row either creates the first account of its kind or continues an earlier
one, so an interrupted sign-in resumes on the same account instead of creating
another (`firstAccountSteps`). An enabled account is preferred over a disabled
one of the same kind.

| The row's account                  | Button           | What it does                                    |
| ---------------------------------- | ---------------- | ----------------------------------------------- |
| none yet (Claude, OpenAI)          | Sign in          | creates the account, opens the sign-in dialog   |
| none yet (endpoint)                | Set up           | creates the account, opens its Settings section |
| disabled                           | Turn on          | enables it                                      |
| login still running                | Continue sign-in | reopens the sign-in dialog                      |
| not signed in, or sign-in failed   | Sign in (again)  | opens the sign-in dialog                        |
| Claude, signed in, Claude SDK off  | Continue         | turns Settings → Claude SDK on                  |
| endpoint without address or models | Continue setup   | opens its Settings section                      |

A new account is named after its kind ("Claude", "OpenAI", "OpenAI-compatible")
until the user renames it in Settings.

Sign-in uses Settings' own login dialog (`AccountLoginDialog`): Claude's
authorization link and code paste, or OpenAI's device code for a ChatGPT plan.
Nothing about the sign-in enters the chat. When the login finishes the dialog
closes by itself and the account list is re-read, and the server ends first run
when it sees the account; there is no second confirm step. A Claude account runs
only while Settings → Claude SDK is on, which is off by default, so a Claude
sign-in finished from the card, or its Continue, turns that switch on. Once the
server confirms the switch changed (its `settings` message), the browser reads
the accounts again as a new request rather than joining one that started before
it. Continue also re-reads at once, for a switch that was already on. Cancelling
closes the dialog and leaves the account for the row to continue later.

An endpoint is configured where it always is, in Settings → OpenAI-compatible
endpoints: the card creates the account and opens that section. Settings' Close
returns to the welcome screen on wide layouts, and the nav bar's New Session on
every layout.

### On a gateway client

A gateway client's accounts are the gateway's (`docs/workers.md`, "Client
mode"). The card's rows still work, because creating an account there starts its
first login on the gateway (`remoteLogins.ts`, `remoteCompatAccounts.ts`), but
they are not the way on. The screen reads `gatewayStatus.client` (Wire, below):

- **Not connected yet.** The greeting and a card headed **Connecting to your
  Pandeck gateway** with a spinner, and no account rows: none could work before
  the link is up, and one already connected on the gateway may be about to
  arrive. The greeting says the gateway has to be reached first. After 20 s
  (`GATEWAY_SLOW_MS`) the card becomes **Can't reach your Pandeck gateway**,
  without the spinner, and says (as an alert) that this Pandeck keeps trying and
  moves on by itself once it connects, and to ask whoever runs the gateway
  whether it is up. The link keeps dialling; nothing here retries, and a connect
  replaces the card.
- **Connected, with a page.** The card is headed **Connect your AI
  subscription**: the accounts live on the gateway, and its primary action is
  **Open your gateway's page**, an external link to the origin the gateway
  named. A row that continues an account the gateway already has (turn on,
  finish a sign-in, Continue for the Claude SDK) stays in view, being this
  machine's step; the rows that create a new account are behind **Or connect one
  from here**. The greeting points to the page.
- **Connected, without a page** (none, or an older edge). The card as in
  standalone mode, adding that accounts connected here are kept on the gateway;
  the greeting says to connect one below.

Setup begins once the link is published and the gateway's mirror carries a
usable account, whether it was connected from this card or on the gateway's
page. A gateway Claude account counts as soon as it is signed in: while
`pending`, each check first turns the Claude SDK on when the gateway holds an
enabled, signed-in Claude account and `claudeSdk.enabled` was never saved (a
saved value, on or off, stands; while the gateway's shared settings are active
the switch is the profile's and nothing is written). A user whose gateway
already had one sees only the connecting card, briefly. A standalone install
keeps the card's Continue.

### The assistant's name

The greeting introduces the saved name as plain text, or **Larry** while none is
saved; the server saves Larry when setup begins (above).

### The focused shell

While the welcome screen shows, the shell omits both side panels, the desktop
top bar (with its back/forward arrows) and the mobile edge-back gesture
(`welcomeScreen` in `App.tsx`). The saved layout preferences are not changed, so
the panels come back as they were. The chat header is hidden; the greeting's
heading names the screen.

Anywhere the sidebar does show during first run (Settings), its navigation bar
offers only New Session, which shows the welcome screen while first run lasts,
and Settings, without changing the saved slot order (`Sidebar`'s `firstRunNav`).
So on a phone, Back from Settings leads to a nav bar that returns to the welcome
screen.

## Guided setup

When the state becomes `setup`, the browser opens `/assistant`, the Personal
Assistant's chat, wherever the account was finished (the welcome screen or
Settings). While `setup` lasts, the New Session routes lead back to it,
replacing their history entry so Back does not bounce.

### The setup screen

- The same focused shell as the welcome screen (`focusedShell` in `App.tsx`): no
  side panels, desktop top bar or edge-back. The sidebar's reduced nav (New
  Session and Settings) applies too.
- A compact header headed **Welcome to Pandeck** with **Finish setup**
  (`components/GuidedSetup.tsx`, `GuidedSetupHeader`), an outline button that
  asks once, in the shared `ConfirmDialog` ("Skip the rest of setup?", with
  **Keep going** and **Finish setup**), before it ends setup: right after an
  account connects it is the only button on screen, and read as the way on it
  ended setup before the user had said a word. The dialog's button shows busy
  while the request runs; a failure shows in the dialog and setup stays. Success
  needs nothing local: the server's broadcast removes the header and brings back
  the normal shell around the same chat.
- When setup ends while `/assistant` shows the setup conversation (by the button
  or the tool), the view stays on it until its current turn has ended, so the
  assistant's closing reply is not cut off, and then opens the assistant's
  current conversation (`reopenPermanentAssistant` in `useSessionRouting`). A
  reload or a later visit opens that one anyway. A send refused with
  `setupFinished` (a retained view, a deep link) lands the browser on
  `/assistant` the same way.
- An app-authored greeting (`GuidedSetupGreeting`, text from `setupGreeting` in
  `lib/firstRun.ts`), rendered with the shared `AssistantMessage`, that says the
  account is connected and asks whether to keep the assistant's name or choose
  another. It is never stored and never generated. Before the first message it
  stands in for the transcript; afterwards it sits above the first durable row
  (`MessageList`'s `intro`, shown once the transcript reaches its start). It
  shows on every load while `setup` lasts.
- The real composer, enabled.

### After setup

An empty Personal Assistant conversation outside setup, the one setup's end
opens included, shows an app-authored introduction in place of a blank page
(`AssistantIntro`, text from `assistantIntro` in `lib/firstRun.ts`): the saved
name as is, and a few things to ask in the user's own words (what it can do, a
task, a Knowledge Base note, a coding session in its own worktree, connecting
GitHub or integrations). Like the greetings it is never stored or generated, and
it goes once the conversation has its first message.

### The setup conversation

A Personal Assistant session created while the state is `setup` freezes the
`guidedSetup` prompt condition (`promptConditions.ts`; the acquisition passes it
as evidence). Like every condition it is decided once, at session start, so a
session started before setup never gains it and the setup session keeps it until
it is rotated. Unlike the others it fails closed: a stored record without the
key, or a caller with no conditions, gets no setup section and no eager finish
tool.

That session carries `config/prompts/onboarding-setup.md`: the app already
greeted the user and asked about the name, so their first message answers it. A
rename during `setup` does not rotate the assistant: it would wipe the live
setup chat (`assistantChangeRotates` in `settingsService.ts`, which both the
rotation effect and `settings_update`'s restart note use). Any other profile
change rotates as always. A Claude session keeps the name it started with in its
profile line, so the setup section tells the assistant to use a newly chosen
name from then on.

After the name come, one at a time and each skippable:

1. **How Pandeck works**, in a few lines: anything can be asked in words; code
   work runs in a coding session (from New Session, or one the assistant starts)
   in its own Git worktree with a review screen; a merge into a default branch,
   like other writes needing consent, waits for the user's approval card; after
   setup the navigation shows Sessions, Tasks, Projects, Knowledge and Settings.
   The assistant asks whether anything is unclear.
2. **Accounts**, as one sentence from `accounts_read`: which accounts are
   connected (not which one the assistant runs on: `accounts_read` lists pins
   and session counts, not this session's binding), and that more can be added
   later. Only if the user wants one now does it create it (`accounts_update`, a
   name distinct within its provider) and hand its sign-in to
   `accounts_sign_in`; never a secret in chat. On a gateway client
   `accounts_update` cannot add one: its `create` refuses, naming where the user
   adds it instead, Settings (whose account page starts the first sign-in on the
   gateway) or the gateway's page.

Then the developer steps, integrations and memory below, a suggestion of one or
two first requests that fit what was set up, and the offer to finish, which
calls `onboarding_finish`. The settings tools, `git_setup_read`,
`github_pat_setup_link` and `integration_setup_read` among them, stay deferred,
and the section tells the assistant to load them by name: they are 10 tools in
one group, more than a "settings" search loads at once. `onboarding_finish` is
eager only in this session (`eagerWhen: "guidedSetup"`) and deferred in every
other Personal Assistant session, where it refuses.

### Developer steps (3b)

The section orders them; each tool's description carries its own rules
(`settings.md` for the tools, `github.md` for the token). On a gateway client
the credentials are the gateway's, entered on its page (`github.md` "Client
mode", `settings.md`), so the tools say so instead of offering a token card;
their answers carry the page origin as `page` (null when the gateway named
none).

1. **Git.** Silent when all is set; otherwise the assistant says what is
   missing. `git_setup_read` reports whether `git` runs on the session's Worker,
   its version, and whether the global `user.name` and `user.email` are set,
   following global includes but not repository-local identity. This also reads
   the NixOS gateway client's read-only global overlay; native settings remain
   operator-managed as described in `deployment.md` "Gateway client units". Its
   description has the assistant call it before saying anything about Git,
   report what it returns and never change the host's Git config; only the setup
   prompt adds that a healthy check stays silent, since the tool serves every
   Personal Assistant session. It is read-only, and a check that could not run
   is an error, never "not installed".
2. **GitHub**, if the user wants it. The assistant calls `github_pat_setup_link`
   without a username first. On a gateway client whose page offers no GitHub
   (`pageOffers` without `github`), it answers `offered: false` and the
   assistant leaves GitHub off. On a gateway client it answers `gateway: true`
   and a note: GitHub connects on the gateway's page, no `github.token` is
   requested, and once the user says GitHub is connected one `settings_update`
   turns `github.enabled` on. The answer also carries `gatewayPat`, the
   gateway's personal access token as the client link's status port reports it
   now, asked with a bound (`gatewaySetupStatus.ts`; its login when connected,
   else absent, off, a problem, or unavailable), because the `github` test on a
   gateway client checks only this machine and returns only `ok` and a message
   to the agent; calling the tool again after the user connects shows the new
   state. `settings_read`'s `github.gatewayCoverage` names the owners the
   gateway's GitHub App covers, and a connected `gatewayPat` login is the tested
   login for `github.defaultOwner`. Otherwise the assistant asks for their
   GitHub username, never a token, and calls it again with it, which refuses an
   invalid login and returns the classic token link with the scopes and what
   each is for, which the assistant shows. The token is entered only in the
   private card `settings_request_input` raises for `github.token`; that card
   shows the same link above its field (the registry's `setupLink`). Once the
   token is saved, one `settings_update` turns `github.enabled` on and runs the
   `github` test, whose "Authenticated as …" names the login. The assistant
   saves the username as `github.defaultOwner` only when that login matches it
   or the user confirms which is right. Declining leaves GitHub off.

### Integrations and memory (3c)

1. **Integrations.** `integration_setup_read` lists what can be set up from
   chat: Forgejo, Jira, Confluence, Google, Slack, Tempo and web search. The
   list is computed from the settings, not written into the prompt, because what
   a deployment can offer differs: Jira and Confluence need the Atlassian site
   the deployment configures, Google, Slack and Tempo an OAuth client only the
   deployment holds (Tempo the Atlassian site too). One without it reports its
   blocker, which the assistant explains rather than asking for a credential it
   cannot use; `settings_request_input` refuses such a connection anyway. The
   assistant offers the available ones in one multi-choice `ask_questions` card
   with a choice for none. For each chosen one, in turn: the non-secret values
   (`forgejo.baseUrl`, optionally `forgejo.defaultOwner`; `jira.atlassianEmail`)
   through `settings_update`; the credential only through
   `settings_request_input` (`forgejo.token`, `jira.atlassianToken`,
   `brave.apiKey`; the `google.connection`, `slack.connection` and
   `tempo.connection` OAuth cards); then one `settings_update` that turns the
   switch on and runs the section's test. Values come first because moving
   Forgejo to another host clears its token. Confluence has no credential of its
   own: it signs in with Jira's and works only while Jira is on, so it is set up
   after Jira, and the assistant asks before setting up Jira if the user chose
   only Confluence. A service the user did not choose is never turned on. The
   Jira and Brave cards link to where the credential is created (`setupLink`,
   `settings.md`). On a gateway client, a section whose projection says
   `credentialStore: "gateway"` reports `setup.connectOnGateway` instead of
   `setup.credential`, with no `credentialSet`; the tool's answer adds
   `gateway.page`. The user connects it on the gateway's page and says when it
   is done; then the switch goes on and the test runs as above. A credential
   store on the gateway does not prove the gateway offers the service, so each
   such section also reports `gatewayState`: what the client link's status port
   says, asked in parallel and each bounded (connected, absent, a problem or
   outdated; `unavailable` when it did not answer; `unknown` for Jira and Tempo,
   which it cannot be asked about). Whether the gateway offers the service at
   all is the page's `pageOffers` from `client.hello` (`workers.md`, "The
   gateway page"), never a credential state: a section whose offer is missing
   from it, Confluence with Jira's, is unavailable ("your gateway does not offer
   it"), as is one whose status is `off`. An older edge names no offers; then
   the answer says `gateway.offersKnown: false` and the tool tells the assistant
   that a page with no card for a service means the gateway does not offer it.
   Forgejo's instance is the gateway's to pin: its `forgejo.baseUrl` is never
   asked there but reported as `setup.fixed`, and a gateway that names none
   makes Forgejo unavailable. Such a section needs no OAuth client of this
   server's (the gateway brings its own), and Tempo needs no Atlassian site of
   this server's (the gateway's Tempo reads and tests without it). Jira is
   page-only while the gateway signs in with Atlassian (`jira.gatewaySignIn`):
   then it asks no email, the gateway keeping it with the sign-in. A gateway
   that does not sign in with Atlassian takes Jira's email and token from
   Settings → Jira, which sends them together (`updateGatewayJira`, which
   refuses a new email without its token, while `settings_request_input` saves
   only the token): there Jira reports `setup.connectInSettings`
   (`/settings/jira`) with `credentialSet` and no `ask` or `credential`, the
   assistant links that form, and once the user says it is saved the switch goes
   on and the test runs, with or without a gateway page. Jira and Confluence
   still need this server's Atlassian site.

   GitHub has its own step above. Context7 is not offered: it is a coding docs
   lookup few users need, a one-key setup in Settings when they do. The browser
   tools need no setup, only display preferences.

2. **Memory.** Memory is off on a fresh install (above). The assistant reads
   `memory.loadingEnabled`, `memory.learningMode` and
   `memory.maintenanceEnabled`, says what memory does and whether it is on, and
   if it is off asks whether to turn it on. Only an explicit yes writes `true`,
   `adaptive` and `true`; a no or a skip changes nothing. The three switch
   independently (`agent-memory.md`), so turning on loading alone would not
   learn anything.

## Wire

The `ready` settings projection carries `permanentAssistant`, so the greeting
names the assistant before Settings has ever been read. `OnboardingState` is
`"pending" | "setup" | "complete"`, carried on `ready` and the `onboarding`
broadcast. An `error` answering a send to the finished setup conversation
carries `setupFinished: true`; the client counts them (`setupFinishedRefusals`)
rather than reading the sentence.

A gateway client's `gatewayStatus` message (replayed on connect, broadcast on
change) also carries `client: { connected, pageOrigin? }`
(`GatewayClientStatus`): whether its link to the gateway is up, and the page
origin from the gateway's `client.hello`. No other server's carries `client`.
The browser keeps it as `gatewayClient`, null until such a message arrives.
