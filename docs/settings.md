# Settings

Everything the Settings page reads or writes is described in one registry,
written through one service, and pushed to every connected client. The Personal
Assistant uses the same registry and service, except settings marked `uiOnly`
are refused on every agent settings-tool path. Secrets stay out of its context
([Task-729](pa://task/729)).

## The registry

`app/shared/settingsRegistry.ts` holds one descriptor per setting:

- `path`: a dotted path into `AppSettings` (`sessionNaming.enabled`,
  `projectsRoot`). Integration secrets and OAuth connections name the patch
  field that writes them (`github.token`, `google.connection`).
- `section`: the Settings page section it appears in. `SETTINGS_SECTION_IDS`
  lives here too, and the web routes use it.
- `access`: one of
  - `value`: read and written as is.
  - `readonly`: deployment config or derived status (the Atlassian host, a
    discovered account email). Shown, never written. One the Settings page
    echoes back in a patch declares the kind it reads as, so a wrong-kind echo
    is refused.
  - `secret`: write-only. A read reports only the `configuredBy` flag. Writing
    `null` sets the `clearWith` patch flag.
  - `oauth`: connected through a browser flow. Only `null` (disconnect, via
    `clearWith`) can be written.
- `value`: the kind and bounds a write must have. The Settings page reads its
  number inputs' limits from it (`settingBounds`). Every settings message is
  kind-checked against it by `appSettingsPatchError` in
  `validateClientMessage.ts`: each present leaf of a writable setting must be
  its registry kind, and each object on the way to it an object. Bounds and
  vocabularies stay with the normalizers there, which clamp what an older or
  hand-edited client sends; the agent path checks them strictly. A `json` value
  (a model list, the peer runtime roster, skill toggles, the dictation
  vocabulary) is written whole and passes its deep check in
  `JSON_SETTING_VALIDATORS`; a test requires one for every `json` setting.
- `optional`: writing `""` removes the field, for example an account pin back to
  automatic.
- `scope`: `shared`, `box` or `secret`, where the setting lives in gateway
  client mode ("Gateway client mode: shared settings" below).
- `uiOnly`: writable through the Settings UI, refused by agent settings tools.
  `settings_read` reports it as read-only and `settingsPatchForWrites` refuses
  it unless called with `{ settingsUi: true }`, which only the Settings page's
  `writeSettings` passes. This is a tool-level restriction, not a human-only
  authorization boundary: same-user browser and WebSocket clients, including an
  agent driving the UI, can reach Settings UI writes as before.
- Strictness of app value writes follows the same split
  ([Task-1661](pa://task/1661)). A Settings UI write (`{ settingsUi: true }`)
  gets the checks an app section patch gets: the wire kind and the `json` deep
  check (`appSettingsPatchError`), with bounds and vocabularies clamped by the
  normalizers, so a number field that saves on each keystroke never raises a
  `must be between` error. Every other caller of `settingsPatchForWrites` (agent
  settings tools, onboarding, secret input, schedules) is also checked strictly
  against the descriptor (`settingValueError`: bounds, integers, enum members),
  and an out-of-range value is refused. Integration writes stay strict either
  way; the read-only and OAuth refusals ignore the option.
- `setupLink`: a `secret`'s trusted creation link (`url`, `label`, `hint`),
  shown on the card that asks for it (below). `github.token` links the classic
  token form from `GITHUB_CLASSIC_PAT_URL`, with `GITHUB_CLASSIC_PAT_SCOPES`
  preselected (`github.md`); `jira.atlassianToken` links Atlassian's API token
  page, and `brave.apiKey` the Brave Search API page. Forgejo's token page
  depends on the instance, so `forgejo.token` has none.

A section with nothing in the registry, or that shows something the registry
does not hold, says what and where in `SETTINGS_OUTSIDE_REGISTRY`: Claude and
OpenAI accounts are credential profiles, push subscriptions and port forwards
belong to a device, and the About page has nothing to set.

## Coverage

Three tests keep the registry complete:

- `app/shared/settingsRegistry.test.ts`: paths are unique, every page section
  has descriptors or an entry in `SETTINGS_OUTSIDE_REGISTRY`, and each access
  class carries the fields it needs.
- `app/server/src/settingsService.test.ts`: every leaf of `getSettings()` is
  covered by a descriptor (directly, under a `json` or `readonly` subtree, or as
  a secret's `configuredBy` flag); every descriptor points at a real value or
  patch field; every integration patch field is written by some descriptor. The
  leaves are read with every optional field filled in (an account pin on every
  slot), since defaults leave them out. `INTEGRATION_PATCH_FIELDS` lists the
  patch fields, so adding one to a `*SettingsPatch` type is a type error until
  it is listed there.
- `app/server/src/architecture.test.ts`: no module outside `settingsService.ts`
  calls `updateSettings` or an `update*Settings` writer.

## The write path

`saveSettings(patch)` in `app/server/src/settingsService.ts` takes a patch keyed
like `AppSettings`, with integration sections in their `*SettingsPatch` shape.
It writes app sections through `updateSettings` (each section replaced whole)
and integration sections through their own module, then runs what the written
sections need:

| Section written       | Effect                                                                                                                                                                                                        |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `permanentAssistant`  | A changed name, provider, model, thinking level, instructions or working directory rotates the Personal Assistant to a fresh session; a rename alone during first-run guided setup does not (`onboarding.md`) |
| `slack`               | Reconcile Socket Mode                                                                                                                                                                                         |
| `github`              | Reconcile the package proxy                                                                                                                                                                                   |
| any other integration | `notifyIntegrationToolsChanged` (live `tools/list_changed`)                                                                                                                                                   |
| `knowledgeBase`       | `notifyIntegrationToolsChanged`: the setting gates the `kb_*` tool groups                                                                                                                                     |

Then every `onSettingsChanged` listener hears which sections were written. The
hub forwards that to each connection's `settingsChanged`, which sends that
client its own `settings` (OAuth redirect URIs depend on the connection's public
URL), plus `models` after a `claudeSdk` write and `speechToTextStatus` after a
`speechToText`, `speechConversation` or `speechSynthesis` write. The writer gets
its echo the same way as everyone else, before the request's `mutationSettled`.

Each effect and each listener runs on its own, so one failure never skips the
rest or the announcement. A section counts as written once its writer has run,
even if the writer then threw, because a writer may persist before it fails.
When a write fails, the sections it reached still run their effects and are
announced, and then the write's own error is thrown. When every write lands but
an effect fails, the error says the settings were saved and names what failed.
Listener failures are only logged. A save reads full settings only when it
touches `permanentAssistant`, so one unreadable integration file never blocks
saving an unrelated section.

`schedules.paused` (Pause all) is the one app setting kept outside the settings
file: the schedule store holds it in SQLite (`schedules.md`, Late and missed),
its only source. A missing row reads as not paused; the file's own
`schedules.paused`, if any, is never read. `updateSettings` writes the file
first, without `paused`, then switches the stored value in one database
transaction that also settles the due Schedules. If that transaction throws
before commit, the switch leaves nothing behind but the file write stands, so
grace and limit values from the same patch are saved. Once it commits, a later
failure (the final settings read, or a connection's reread) follows the rules
above unchanged: the save can reject although the switch took effect, and the
section is still announced, so every client rereads the committed state.
`getSettings` projects `paused` from the store, so it opens and migrates the
database on first use, also for a caller that otherwise reads only files.

`announceSettingsWritten(sections)` covers settings a module persists on its
own: the Google, Slack and Tempo OAuth callbacks store tokens. It runs the same
effects and pushes the same per-connection update.

`settingsPatchForWrites(writes, current?, options?)` turns path-addressed writes
(`SettingsWrite`, `{ path, value }`) into such a patch. It checks each against
its descriptor, copies the rest of the current section for a leaf write into an
app section, and refuses unknown paths, read-only settings, bad values, non-null
OAuth writes and, unless `options.settingsUi`, `uiOnly` settings. With
`options.settingsUi` an app value is refused only for a wrong kind or a bad
`json` value; its bounds and vocabulary are left to the normalizers. The entry
form `{ path, key, value }` is allowed only on the map settings in
`SETTING_MAP_PATHS` (`models.compactionWindows`, `claudeSdk.aliasVersions`,
`skills`) and the row settings in `SETTING_ROW_PATHS` (`peerSpawnRuntimes`). On
a map it sets one entry of the map as `current` holds it and leaves the others;
`value: null` removes it. On a roster it addresses one row by its `id`
([Task-1661](pa://task/1661)): `null` removes the row; a complete row, whose
`id` must equal `key`, replaces it in place or is appended if no row has that
id; an object without `id` merges its fields over that row and changes nothing
if no row has that id, so a stale window never brings back a row another window
deleted. Other rows and the order stay as found. The resulting map or roster
passes the setting's deep check. `applySettingsWrite` in `settingsRegistry.ts`
adds one write of any form to a patch; the server and the Settings page's
optimistic copy both use it. The patch remembers its writes (each cloned whole,
entry key included) and its options, so a save that waits in the gateway client
mode queue is rebuilt from them (Gateway client mode, Writes).

Settings page saves send `writeSettings`: 1-64 path-addressed writes of app
`value` settings, never an integration, secret, OAuth or read-only one, each
naming only what its action changes. Every app section saves this way
([Task-1657](pa://task/1657) moved Models and the registry's "More settings"
fields, [Task-1661](pa://task/1661) the rest). A field, switch or limit writes
its own leaf (`appearance.turnStatsRow`, `sessionPeerPromptMaxHops`), never its
section's other leaves. A model slot writes its `provider`, `modelId` and
`credentialProfileId` (`""` for Automatic), plus `thinkingLevel` when the picker
sets one (`modelSlotWrites`); the memory processor always states its level.
Turning conversation on also writes `speechSynthesis.enabled: true`; turning it
off writes only `speechConversation.enabled`. The dictation vocabulary is one
unit: a rule edit writes the whole `speechToText.vocabulary` list, since rules
have no identity that holds across windows. Hide, show and reorder in Models
write `models.hidden` and `models.order`, the model list's unit; a window's
Apply or Provider default writes that model's entry of
`models.compactionWindows`, and a Claude alias row's Version select writes that
alias's entry of `claudeSdk.aliasVersions` (Latest removes it). The connection
builds the patch with `{ settingsUi: true }` against the app sections and hands
it to `saveSettings` in the same step, so a local save persists against the
values it was built from. A skill's on/off toggle writes its own entry of
`skills` (`{ path: "skills", key: name, value: "on" | "off" }`). The peer
runtime roster writes one row per action: adding sends the complete row, a
metadata edit (name, cost, description, enabled) sends that one field, removing
sends `null`. A model change sends the row's authorization tuple together:
`provider`, `modelId`, `credentialProfileId` (`""` for Automatic) and
`thinkingLevel`, the picker's level if it set one and otherwise the level the
acting window's copy holds, an unknown one verbatim. No metadata rides along,
and no write pairs a new model with a level the user never saw;
`peerRuntimeUnavailableReason` decides whether the stored pair can run. No
Settings page save sends a whole section, map or roster.

`saveSettingsUpdate(update)` is the save for a change that depends on the
current settings. `update(current)` runs exactly once, against the app sections
as they are when the save runs (no integration file is read), and answers the
path-addressed writes to make plus a result the save resolves with. The writes
go through `settingsPatchForWrites` against that same `current` and then the
routing of `saveSettings`. Locally `update` runs in the call and its writes
persist before the first `await`; in gateway client mode it runs when the save's
turn in the queue comes (Gateway client mode, Writes). No writes means nothing
is saved or announced. A throw from `update`, or a write
`settingsPatchForWrites` refuses (also after valid ones), rejects with nothing
written. Only `SettingsWrite`, `applySettingsWrite` and `settingsPatchForWrites`
know what a write looks like: the save passes the writes on unread.

The connection-test messages (`saveAndTest*`, `test*`) still answer only the
client that asked: a test result is that client's request, not shared state.
What a test persists, such as discovered models, reaches every client.

## Gateway client mode: shared settings

A box that runs as a gateway client (`ASSISTANT_GATEWAY_RELAY`) can take its
non-secret settings from the user's settings profile on the gateway
(`workers.md` "Settings profile", Task-1652), so every box of one user follows
the same choices. The box keeps a copy of the profile
(`gatewaySettingsMirror.ts`); `gatewaySettingsResolution.ts` reads from it and
`gatewaySettingsSync.ts` owns writes and effects.

The first box of a user to connect seeds the profile from its own saved settings
("Initialization" below). Until the profile is initialized, a box behaves
exactly as in local mode. The rest of this section describes a box whose profile
is initialized, unless it says otherwise.

### Scopes

Every descriptor has a `scope`:

- `shared`: held in the gateway profile, followed by every box of the user
  unless that box overrides the path. Only `access: "value"` settings can be
  shared.
- `box`: this machine only, for example paths, installed models, machine size
  and every `readonly` or `uiOnly` setting.
- `secret`: a credential or OAuth connection, or a value bound to one
  (`jira.atlassianEmail`, `tempo.apiBaseUrl`, `forgejo.baseUrl`). Secrets are
  handled as before and never go to the profile.

`app/shared/settingsRegistry.test.ts` pins the rows that are not obvious.
`peerSpawnRuntimes` is shared: approving a runtime on one box approves it on
every box.

### The gate

Resolution is active only while all of these hold:

1. The client link installed its port. Local mode never does, so it reads and
   writes neither `gateway-settings.json` nor `box-overrides.json`, and its
   `settings` and `settings_read` output is byte-identical to a box without this
   feature.
2. The edge is not known to be older than 1.19. Capability is `unknown` from
   boot until the first published connection, then `supported` or `unsupported`;
   it is never persisted. An `unsupported` edge means local mode for every
   non-secret setting.
3. The copy holds `@profile` as `{initialized: true}` for the connected user.
   After a user switch the previous user's copy is ignored until the new user's
   snapshot commits.

Otherwise every read and every write takes today's path. In the **boot window**,
before the first published connection, a cached initialized profile already
resolves, but every shared write is refused as offline (S8 below).

### Initialization

The first box of a user to reach an uninitialized profile seeds it from its own
saved settings. Nothing asks the user. One attempt is made per **identity**:
`{installation, generation, namespace, user}`, that is, the sync module's owner,
the mirror's generation serial, and the copy's namespace and user.

**The seed** (`gatewaySettingsSeed.ts`) is built from raw files only, never from
gateway values or overrides. It holds what this box would use in local mode.

- `app.json` is read strictly (`readStoredAppSettingsDocument`). A missing file
  counts as `{}`. Malformed text, `null`, an array or a primitive makes the seed
  unreadable.
- Each integration file is read through its module's `readParsed()`. A missing
  file gives the module's defaults. A read that throws, a value that is not an
  object, or a module with no registered reader makes the seed unreadable.
- Each shared leaf is read as local mode reads it. A leaf is left out when it is
  undefined, equal to its default, or invalid. An invalid leaf is logged once
  per path, without its value. Only non-default values are sent.
- Account pins are seeded as stored. They are not checked against the account
  mirror, which can still be empty.

**The attempt.** A copy is eligible when the edge is supported, the copy is
current, its user is the connected user and it has no `@profile`. Each mirror
notification queues one attempt for an eligible identity that has none yet. When
the attempt runs it checks again that the identity is unchanged and still
eligible. If not, it is abandoned and sends nothing. Otherwise it sends
`settings.write {mode: "initialize"}` with the seed (zero entries allowed),
**fenced** to the identity: the link sends only while `writeFence()` names the
same generation, namespace and user, and refuses as offline otherwise.

**Unreadable files (C10).** A box whose settings files can't be read does not
initialize and shows nothing. It logs one line per identity, naming the file and
a code, never a value. It tries again under the next identity, normally the next
connection, so fixing the file and reconnecting seeds the profile.

**Lost race.** When two boxes try at once, the edge's compare-and-set lets one
win. The other gets `already_initialized`, logs the code, shows nothing and
follows the winner's profile when it arrives. Any other refusal or transport
failure is handled the same way and retried only under the next identity.

**Follow-up.** A save on this box while the initialize is in flight goes to
`app.json`, because the box is not active yet. When the initialize's echo is
confirmed (`applied: true`) and the same identity now holds `@profile`, the box
rebuilds the seed and sends one plain write, fenced to that identity, of the
leaves that differ. A leaf reset to its default is sent as the default, an
absent optional leaf as `""`. When the echo is not confirmed within 5 s
(timeout, end of the generation, a namespace or user change) or the identity
changed, there is no follow-up. The box follows whatever profile the mirror now
holds, and that save stays in `app.json` only. This is the same accepted loss as
a shared write whose answer was lost. Nothing is replayed.

The box then activates through the gate's inactive-to-active reconcile. A
faithful seed changes no effective value, so no effects run and the Personal
Assistant does not restart.

**Gateway state loss (C11).** If the edge loses its settings store, the new
store has a new namespace and no profile. The first box to reconnect seeds it
again from its raw values, and every other box follows. Shared changes made
while the boxes followed the lost profile lived only there. To make another box
the source, use Replace from that box.

### Resolution

A shared path resolves as box override ?? gateway value ?? code default. The
layers are an ordered list in `gatewaySettingsResolution.ts`, and an
org-defaults layer (Task-1652 D5) would go between the gateway value and the
code default; nothing is built for it. A `json` value stays whole and is never
merged with `app.json`. On an `optional` leaf `""` resolves to absent, so a
gateway or override `credentialProfileId: ""` means Automatic. A gateway or
override value must pass the registry's kind and bounds and, for `json`,
`JSON_SETTING_VALIDATORS`. An invalid one counts as absent, for reads and for
write routing alike, and is logged once per path and revision without its value.

Shared leaves present only in `app.json` are not used while active: a box
follows the gateway, and its own shared values stay on disk unused.
`getSettings`, `userProfile`, `knowledgeBaseSettings`, onboarding's checks and
the integration modules' `enabled`, GitHub and Forgejo `defaultOwner` and GitHub
`packageProxyEnabled` all read the resolved values. Box and secret leaves still
come from their files.

### Writes

`saveSettings` diffs leaf by leaf against the resolved values, after the usual
normalization and pin rules, and routes only the leaves this save changes: those
in the sections it patches that it states, a model slot's account pin when it
changes that slot's provider or model, and a leaf its change normalizes. An
untouched pin the box cannot check (its account is not listed yet, as in the
boot window) stays as it is. A server-built save is decided against the settings
found when its turn in the queue comes, both which leaves it writes and their
values, so it never reverts a change that landed while it waited. A
path-addressed write (`settings_update`, secret input, onboarding, Schedules'
Pause all, the Settings page's `writeSettings`) is applied to the values found
then, with the options it was built with: a map entry write sets or removes only
its entry of the map found then, and a Settings UI write may still change a
`uiOnly` setting, also when the queued save falls back to the local save. A save
that decides which leaves to write from the current settings uses
`saveSettingsUpdate`. An account deletion clears the pins that name the account
when the cleanup runs and reports exactly those slots: a pin another box changed
meanwhile stays and is not reported, one it set to the account meanwhile is
cleared and reported. Every server-built save and every Settings page save is
path-addressed, so it names only the leaves, map entries or roster rows its
action changes.

These limits remain. The model list is one unit, so two windows that both hide
or reorder still resolve last writer wins: the later one's `models.hidden` and
`models.order` replace the earlier one's (L1). Entry writes are independent only
against the values this box holds when the save runs: the gateway stores
`models.compactionWindows`, like every `json` value, as one value, so two boxes
whose saves have both left their queues and race to the gateway can still lose
one entry (L2). The dictation vocabulary is one unit too, so two windows editing
it resolve last writer wins for the list; no other `speechToText` leaf is
touched (L3). Two windows editing the same metadata field, or the authorization
tuple, of one peer runtime row resolve last writer wins; the tuple is one unit,
so a stale model change replaces a level repaired elsewhere with the acting
window's level, never with a mix (L4). L2 covers the roster as well, since it is
a shared `json` value; `skills` is a box setting and stays out of it.

| Changed leaf                                     | Written to                                       |
| ------------------------------------------------ | ------------------------------------------------ |
| shared, its override unit overridden on any leaf | the box's override entries (below)               |
| shared, no leaf of its override unit overridden  | the gateway: one plain `settings.write`, upserts |
| box                                              | `app.json`, as today                             |
| integration credential field                     | the module's own writer, as today                |

Routing goes by override unit (`settingOverrideUnit`: a model slot's four
leaves, `models.hidden` with `models.order`, any other path alone, the model
windows `models.compactionWindows` included; requester ruling on M2,
2026-12-16). When any leaf of a unit has an override, an edit to any leaf of
that unit goes to the box. A leaf of that unit with no valid override yet (none,
or an invalid entry, which counts as absent) is first stored at the value the
box uses for it now, exactly as "Only on this box" would, and then the edit
applies. A unit whose only entries are invalid is not overridden: its edit goes
to the gateway and the invalid entry is left as it is. Partial units only exist
in older or hand-edited files, since the Settings page sets and clears whole
units. Until the first edit, a missing leaf follows the gateway while the row
shows S2; the first edit makes the unit whole. Reads never create an override.
An agent's ordinary write follows the same routing.

A changed `optional` leaf whose new value is absent (Automatic, or a pin the
sanitizer dropped) is sent and stored as `""`. The gateway write goes first. If
it fails, nothing local is written and the save throws. Once it is accepted, the
save waits up to 5 s for the echo, counted only in the namespace, user and
connection it was sent on, and then succeeds either way.

While active no save and no module self-write changes a shared field's raw value
or absence in `app.json` or an integration file. Each writer restores those
fields from the raw file before it writes, and a writer that cannot read the raw
file refuses rather than guess.

A shared write is sent only while the copy is current against a supported edge,
checked again at the moment of sending. Offline states and transport failures
show S8 verbatim: the boot window, no connection, a catch-up in progress, the 15
s bound, a closed connection, `BUSY`, or an earlier write still unanswered. An
ordinary save shows S8 and G1 as they are, with no `Failed to save … settings: `
prefix: `writeSettings`, each integration section's `update*Settings` and
save-and-test (`saveFailureText`). Any other save failure keeps its prefix. Like
every settings-save refusal it is a toast and never the viewed chat's error
(below).

> S8: "Your gateway is offline, so this shared setting can't be changed now. Try
> again later, or change it only on this box."

Every edge refusal (`settings_too_large`, `settings_unavailable`,
`not_initialized`, `invalid_params`, `state_write_failed`), an undecodable
answer and a value that fails the local pre-check show G1 verbatim.

> G1: "Your gateway couldn't save this shared setting. Try again later, or
> change it only on this box."

Only these fixed texts reach the user, never a peer's message; the log carries
the code and never a value. Override and box writes keep working while the
gateway is offline. Nothing is queued or replayed.

A save also runs the account-pin rule of "The write path" on a model slot whose
provider or model it changes (user decision Q1, Task-1652 PR3). A pin the box
cannot check yet is reset to Automatic. Shared writes are refused in the boot
window and while offline, so this reaches only an overridden slot whose provider
or model the user changes before the first published connection, or while the
gateway is offline. The save's answer shows Automatic, and the user pins the
account again. Waiting until the box knows its accounts would need a signal the
link does not have.

### Box overrides

`DATA_DIR/settings/box-overrides.json` holds `{v: 1, overrides: {path: value}}`,
mode 0600, written atomically. It is read only while active. A missing file
means no overrides; an unreadable or malformed one counts as none, is logged
once without content, and is never rewritten. Entries for paths that are not
shared are ignored. A save rewrites the value of an entry that already exists.
Only the Settings page creates and removes entries ("On the Settings page"
below); agents can never do either. The secret scan (`secretRedaction.ts`) skips
this file and the profile cache.

`setSettingOverride {paths, requestId}` stores, for each path, the value the box
uses for it now: the resolved value, or the default when nothing resolves. An
absent optional leaf is stored as `""`. `clearSettingOverride` removes the
entries, and the path follows the gateway again. **A model slot is one unit**
(`settingOverrideUnit`): naming any of `provider`, `modelId`, `thinkingLevel` or
`credentialProfileId` covers all four, so a box never runs its own provider with
the gateway's model. **The model list is one unit** too: naming `models.hidden`
or `models.order` covers both. `paths` holds 1 to 64 distinct `shared` paths.
Both run on the sync queue, work while the gateway is offline, run the effects
of any section whose effective value changed (usually only a clear does) and
answer `mutationSettled`. While the box does not follow a gateway profile both
are refused with C7. An overrides file that exists but cannot be read is never
rewritten: the action is refused with "The box's setting overrides can't be
read." Any other failure answers "Failed to save settings", never internal text
(requester ruling on M1, 2026-12-16).

> C7: "This box isn't using gateway settings right now."

### Replace

About's "Replace gateway settings with this box's" (S12) sends
`replaceGatewaySettings {requestId}`. On the sync queue the box requires the
projection to be `live`, captures the identity and builds the same seed as
initialization. It sends `settings.write {mode: "replace"}` with the seed,
fenced to that identity. The edge keeps `@profile`, upserts the seed's paths and
deletes every other path, so a path at its default on this box goes back to its
default on every box. Overrides on every box stay (S13). An uninitialized
profile is initialized by it.

The seed is this box's saved values from before it followed the gateway (user
decision C9), not what the page shows while it follows. Shared changes made
since then are replaced as well.

| Outcome                                                                  | Answer            |
| ------------------------------------------------------------------------ | ----------------- |
| Not `live` when it starts, or the identity changed before send           | C2, nothing sent  |
| This box's settings files can't be read                                  | C5, nothing sent  |
| Sent, then refused (`BUSY` included) or answered unreadably              | C4                |
| Sent, then no answer by the request bound or before the connection ended | C4                |
| The edge accepted the replace                                            | success: toast C3 |
| No port (local mode)                                                     | C2                |

What decides is whether the edge answered and accepted (requester ruling on M1,
2026-12-16). Plain shared writes keep PR2's S8 for `BUSY` and a connection that
ends unanswered; only Replace tells a sent write from one never sent.

An accepted replace is a success even when its echo is not confirmed within 5 s,
and even when the identity changed in the meantime: the gateway committed it, so
C4 would be false. C4's timeout is the request's, not the echo wait's (requester
ruling on M1, 2026-12-16). Effects run only against applied state. When the echo
was confirmed under the same identity, the box runs the effects of every changed
section at once, restarting the Personal Assistant only if its profile changed.
Otherwise the reconcile that the echo queues when it lands runs them. Either way
they run exactly once.

The UI hides Replace in local mode, so only a forged command reaches the no-port
case. It answers C2 because no approved text describes it better.

> C2: "Your gateway is offline, so its settings can't be replaced now. Try again
> when it's back."
>
> C3: "Gateway settings replaced with this box's."
>
> C4: "Your gateway couldn't replace its settings. Try again later."
>
> C5: "This box's saved settings can't be read, so your gateway's settings were
> not replaced."

### Effects

A change pushed from another box, and any activation change after boot (a
profile that becomes initialized, a reconnect to an older edge, a user switch),
runs the same effects and announcement as a local save (the table under "The
write path") for exactly the sections whose effective value changed. That
includes a Personal Assistant restart when its profile changed. An own write
runs its effects once, whether its echo lands during the save or after the 5 s
wait. Installing the port at boot runs none, because the previous process
already ran them on those values. Disconnects, catch-ups and other changes of
state alone run none either. One queue serializes active saves, active
announcements and these reconciles. A `saveSettingsUpdate` with nothing to write
leaves the queue's baseline and every effect to the reconcile of whatever
changed while it waited. In one race, a save that started inactive while
activation is reconciled may run its effects as well as the transition's; both
converge, and at worst the Personal Assistant restarts twice.

A save decides against every change this box has received before its turn, not
against the gateway itself: `settings.write` upserts carry no precondition. So a
change another box has committed at the gateway, whose push has not reached this
box when the save runs, can still be overwritten by a leaf this save writes.
Closing that window needs a gateway-side precondition, a protocol and
gateway-client version change.

### First run

A gateway client starts with onboarding `complete` (`onboarding.md`), so this
matters only for a box still in first run when it became one. Onboarding's
first-run writers do nothing while active: naming the assistant, the memory
opt-out, and pinning the assistant's model when its saved slot cannot run. The
profile's values are the user's choice, and one box must not rewrite a shared
slot for every box or create an override on its own. The pin skip is silent.
When the gateway's assistant slot cannot run on this box, starting a fresh
Personal Assistant session fails with the existing error, shown as today, and
the panel may stay on its loader. Bound sessions, runtime fallback and later run
errors are unchanged. Gateway-held accounts usually make a slot runnable on
every box, but that is not guaranteed for a box's local catalogue or harnesses.

### On the Settings page

The `settings` message carries the projection the page reads, and nothing new in
local mode (`lib/settingSources.ts`):

- `sharedSettings {state, receivedAt?}` whenever a gateway port is installed.
  `state` is `unsupported` for an edge older than 1.19, and `live` while the
  edge is supported, the copy is not stale and its user is the connected user. A
  catch-up counts as `live`, so it does not flash the offline note. Anything
  else, the boot window included, is `offline`. `receivedAt` is when the last
  complete copy was saved.
- `settingSources` (`"gateway"`, `"box"` or `"default"` per value path) and
  `gatewayValues` (overridden paths with a valid gateway value), only while the
  box follows a gateway profile.

**Sources.** While `settingSources` is present, every row that renders a
writable `shared` or `box` value shows where the value comes from
(`SettingSourceAdornment`). Read-only, secret and OAuth rows show nothing.

| Row                                     | Label              | Action                 |
| --------------------------------------- | ------------------ | ---------------------- |
| shared, from the gateway or its default | S1 "Gateway"       | S4 "Only on this box"  |
| shared, overridden on this box          | S2 "This box only" | S5 "Use gateway value" |
| box                                     | S3 "Per box"       | none                   |

A model slot shows one label for its four leaves, and its action sends all four.
The model list's `models.hidden` and `models.order` are one list on the page, so
one label and action covers both. The model windows (`models.compactionWindows`)
are a separate setting with their own label and action, so editing one part
never moves the other. `settingSourceCoverage.test.tsx` mounts every section and
fails when a shared or box value path has no label. Its exemption list gives a
reason for each entry and is empty today.

An overridden row with a gateway value shows S6, "Gateway value: {value}". The
value reads as user decision C8 says: booleans "On" or "Off", numbers and
strings as they are, an enum option by the label its row's own picker shows, an
empty or absent optional value "None", and a model slot as its model's name in
the slot picker, or its id when the picker does not list it. `json` rows show no
S6, but keep S5. Enum labels come from the pickers themselves, not the registry
(requester ruling on M2, 2026-12-16): Memory's learning mode reads "Off",
"Adaptive" or "Every turn — experimental", and the default merge strategy its
three option labels, both shared with their pickers through
`lib/settingSources.ts`. The voice picker lists each voice by its name, so the
hint does too. A slot's thinking level has no hint of its own.

Each action is a `mutationLifecycle` entry. The control is busy until
`mutationSettled` or the `error` with its `requestId`, and a refusal shows under
the control. A refusal whose row has left the page is a toast instead
(`lib/messageArrival.ts`). With no answer in 30 s the control says "The server
did not answer. Try again.", or a toast says it when the row has left. A lost
connection ends the busy state silently, as Schedules' Pause all does; the next
`settings` message shows what happened.

A command that never left the browser (its socket was down) waits in the send
queue only until its terminal: a timeout withdraws it, so it never goes out on a
later socket. That holds for every timed settings request, each withdrawing only
its own copy. One already sent keeps whatever the box did with it. An ordinary
save's, a skill toggle's or an integration section's timeout is a toast, "The
server did not answer. Try again."; Pause all's stays on its control. A settings
request keeps its owner after its terminal, so a late refusal still goes to its
control (in place, or a toast when it has left). A settings request with no
control of its own, or whose owner record is gone, is keyed to its toast
(`SETTINGS_TOAST_CONTROL`), so a new chat's first send on screen, which claims
every failure that names nothing, never takes its timeout or refusal. Every
settings request's id starts with `settings:` (overrides, Replace,
`writeSettings` (skill toggles included), each integration section's
`update*Settings`, Jira, Confluence and Tempo's save-and-test, which save before
they test, and Schedules' Pause all), so once the bounded owner record (64) has
dropped a request its refusal is still a settings toast. The other six sections'
save-and-test answers a client-mode failure in its status, or in an `error`
naming its integration, so it carries no request id. No settings failure, an
ordinary save's or a skill toggle's included, is ever the viewed chat's error or
ends its streams or run state. Neither a `settings` message (a save's echo, or a
projection-only one: gateway link down or back, a newer copy time) nor the start
of an ordinary save, a skill toggle or Pause all clears the chat's error, so a
failed first send keeps its Retry. An integration section's status reply (its
Test or Save and test result) still clears it.

**Offline note.** While `state` is `offline` and the box follows a profile, the
top of the page shows S7, with `{time}` from `receivedAt` in local time. It is a
note in the page, not a banner (`messaging.md`). Shared edits keep failing with
S8, and the override actions keep working. Without `receivedAt` it shows S7b
instead, which names no time. That happens when a cold box's first cache write
failed and the gateway then went away before a later write succeeded (user
decision during PR3 delivery).

> S7: "Can't reach your gateway. Showing the settings it last sent ({time}).
> Shared settings can't be changed until it's back; settings only on this box
> still can."
>
> S7b: "Can't reach your gateway. Showing the settings it last sent. Shared
> settings can't be changed until it's back; settings only on this box still
> can."

**About.** With `sharedSettings` present, About shows a "Gateway settings" card
(C1). An `unsupported` edge shows only S14. Otherwise it shows the S12 button,
disabled with C2 below it while `offline`. The button opens the app's
`ConfirmDialog` with S13 as its body and C6 ("Replace") to confirm. The dialog
stays busy until the request's answer. Success closes it with the C3 toast,
since nothing else on screen changes. An accepted Replace is a success even when
a local effect then fails (a Personal Assistant restart, say): the effects run
once and the failure is logged as a count, with no value. A refusal stays in the
dialog. With no answer in 30 s it shows C4, or a C4 toast when the dialog has
closed. A lost connection ends the busy state and leaves the dialog open. A
Replace still waiting for the browser's socket at its timeout is withdrawn and
never sent.

> S13: "Every box connected to your gateway will use the settings saved on this
> box, from before it followed the gateway. Settings set only on a box stay as
> they are."
>
> S14: "Your gateway can't hold settings yet, so this box uses its own."

### Settings tools in client mode

While active, every `settings_read` entry gains `scope`. A `value` entry also
gains `source`: `"gateway"`, `"box"` (an override or a box-scope value) or
`"default"`. A shared entry with an override and a valid gateway value adds
`gatewayValue`. Secret, OAuth and read-only entries gain only `scope`.
`settings_update` writes wherever the value comes from, never creates or clears
an override, and reports its saved entries the same way. While inactive both
tools return exactly today's entries. The `settings_update` description carries
S15 verbatim:

> S15: "In gateway client mode, changing a shared setting changes it on every
> box connected to the gateway, unless that box set it only for itself."

### Auto-redeem across boxes

`accountRouting.openAiResetAutoRedeemHours` is shared (`usage.md`
"Auto-redeem"). Every box with a lead above 0 runs the sweep, and 0 turns it
off. Because the default lead is 6 h, box scope would not by itself confine the
sweep to one box. A shared 0 plus a "This box only" override with a lead above 0
runs it on exactly one box; the row's "Only on this box" creates that override.
The provider's response to a duplicate concurrent consume of one credit is
unmeasured.

## Speech conversation

The Voice page (section id `voice`) starts with the Dictation and Conversation
switches, each naming a missing host capability, then groups conversation
controls separately from offline push-to-talk: an installed streaming-model
picker, endpoint silence, threads and idle release. Switching Conversation on
also enables spoken replies. The composer shows its Conversation button only
when this group and synthesis are enabled and the host has streaming STT and
TTS; it shows the dictation mic only when `speechToText.enabled` holds and the
host has a recognition model. See the
[web conversation contract](../app/web/docs/voice-conversation.md) for
auto-send, spoken content and interruption behavior.

`speechConversation` is independent of offline dictation's `speechToText` group.
Its registry entries use the Voice section. It defaults to enabled, the first
installed streaming model, four threads, a 600-second idle shutdown, and 1.2
seconds of trailing silence before the recognizer finalizes a segment. The
silence setting accepts 0.3 to 5 seconds and applies to both silence-based
endpoint rules; zero idle shutdown keeps the model resident. The intentional
exception is the 120-second hard segment cap: unbroken speech forces a final
without waiting for silence, and conversation mode auto-sends that segment as a
turn. Model ids name catalog entries, never paths. Deployment wiring and the
minimum runtime version are described in
[deployment.md](deployment.md#streaming-conversation-recognition).

The ready projection also carries `permanentAssistant`, so the shell names the
assistant before Settings is read (`onboarding.md`). It includes all three
speech settings groups, including synthesis enablement so a reload preserves the
composer's gate. It nests streaming STT availability under
`speechToText.conversation`. Settings writes echo that status to all
connections. Capability status does not depend on the user's enabled switch.
Both the browser and server check that switch before starting capture. Changes
to model, inference threads or endpoint silence take effect on the next
conversation; starting a differently configured stream while another is active
is refused rather than interrupting it. Vocabulary comes from the existing
`speechToText.vocabulary` list and is captured at conversation start, so partial
and final results use the same one-pass replacement engine as dictation.

## Speech synthesis

`speechSynthesis` uses the Voice registry section independently of STT. Defaults
are enabled, `af_heart`, speed 1, eight CPU threads and a 600-second idle
shutdown. Speed accepts 0.5 to 2; threads accept 1 to 32; idle shutdown accepts
0 to 86400 seconds, with zero keeping the model resident. Normalization clamps
numeric bounds and replaces unknown persisted voices with `af_heart`. Registry
writes reject unknown voices or out-of-range numbers before saving.

The shared `KOKORO_ENGLISH_VOICES` list contains the 28 named English speakers
from sherpa-onnx's Kokoro v1.0 table, with explicit speaker ids and a pinned
upstream source. The ready projection and `speechToTextStatus` echo report the
independent host capability as `speechToText.tts`, including a reason when
unavailable and the voice names for the picker. User enablement is separate from
host capability. Thread changes reload the model on the next request; voice and
speed changes reuse it. Preview requests may override voice/speed without saving
settings, using
[the synthesis endpoint](reference/server-speech.md#kokoro-synthesis). The Voice
page provides the named voice picker, speed and Preview voice. Preview uses
current local voice/speed values even before a settings echo; stopping it,
hiding the page or leaving Settings cancels fetch and playback.

## Personal Assistant model admission

Web and Slack prompts enter the same queue. An unavailable saved model provider
refuses new turns before the queue opens the bound session. This does not clear
the binding or prevent reading the conversation, even if a profile change left
an older session bound.

## Personal Assistant working directory

`permanentAssistant.workingDirectory` is refused on every agent settings-tool
path. This is not a boundary against the PA's shell, which can edit the settings
file directly. The user accepts that trade-off; no DATA_DIR path refusal is
imposed. Empty uses `DATA_DIR/personal-assistant`, created on demand when a
session starts. The server supplies `defaultWorkingDirectory` for the input's
placeholder, derives it on each settings read and never persists it. Existing
settings files receive the empty default without a database migration.

A non-empty value must be an absolute path to an existing directory. The server
refuses relative paths, files and unavailable directories when the directory
value changes, and normalizes valid paths with `path.resolve()` before saving.
An unchanged vanished directory does not block other profile edits or account
pin cleanup. Both harnesses receive the resolved cwd at session creation;
changing the setting rotates the singleton rather than changing a live session's
cwd. If a configured directory disappears, the next acquisition retires any
session with the old cwd, uses the dedicated default and records an
always-visible working-directory card in its transcript. A restored configured
directory likewise starts a fresh session rather than keeping the fallback cwd.
Pre-upgrade sessions in the app checkout are retired before opening. History is
kept. A synthetic notice failure does not block opening; failure to create the
default directory does, since the app requires a writable DATA_DIR. The saved
setting is left intact so the user can fix it in Settings.

The PA's native tools are for checks and errands in this directory. Project code
changes must use `worktree_create` and `session_spawn` with a developer, with
`owner: "user"` when the user will follow the work. The PA must not edit project
checkouts directly. Native access is not a sandbox or a security boundary.

## Agent tools

The Personal Assistant, and no other persona, has a deferred `settings` tool
group (`app/server/src/tools/settings/settingsTools.ts`):

- `settings_read`: with no arguments, the section list (and for each section
  without settings, why). With `section` or `paths`, each setting's value, type,
  access and hint. A `secret` reports `configured`, an `oauth` connection
  reports `connected`; neither value is in `getSettings()`, so neither can be
  returned.
- `settings_update`: path writes through `settingsPatchForWrites` and
  `saveSettings`, read back so the agent sees what was stored after
  normalization. A secret accepts only `null` (clear); any other value is
  refused with a pointer to the section's Settings page, so the user never
  pastes a token into the chat. `test` runs a section's connection test through
  `testSettingsSection`, the same tests the page runs. When the write rotates
  the assistant (`assistantChangeRotates`), the result says the user's next
  message starts a fresh Personal Assistant session. A credential the save
  dropped because its URL moved to another host (see below) is listed under
  `credentialsCleared`, with a note to ask the user again through
  `settings_request_input`.

Three read-only tools in the same group serve guided setup (`onboarding.md`) and
any later setup of the same things:

- `git_setup_read`: whether `git` runs on the session's Worker (where its
  checkouts live), its version, and the global `user.name` and `user.email`. It
  only runs `git --version` and `git config --global --get`, in the session's
  working directory. No git there is an answer (`not_installed`); a check that
  could not run, or an identity that could not be read, is an error. Node
  reports a spawn in a missing directory as ENOENT, the same as a missing `git`,
  so ENOENT counts as `not_installed` only once the directory is confirmed on
  that Worker; otherwise it is an error.
- `github_pat_setup_link`: takes the user's GitHub username, refuses one that is
  not a valid GitHub login, and returns `GITHUB_CLASSIC_PAT_URL` with
  `GITHUB_CLASSIC_PAT_SCOPES` (each scope with what it is for). It never sees or
  asks for the token.
- `integration_setup_read`: the optional integrations that can be set up from
  chat (`CHAT_INTEGRATIONS` in `tools/settings/integrationSetupTools.ts`:
  Forgejo, Jira, Confluence, Google, Slack, Tempo and web search), each with
  whether it is on and its credential set, read from `getSettings()`. One whose
  deployment lacks what it needs (the Atlassian site `jira.jiraHost`, the
  Confluence site, an OAuth client's `oauthClientConfigured`) reports
  `available: false` with that blocker. An available one lists its setup as
  setting paths: the values to ask for, the credential for
  `settings_request_input`, the switch to turn on, the section to test, and for
  Confluence the integration whose sign-in it uses (Jira).

`settings_update`, `settings_request_input`, `accounts_update` and
`accounts_sign_in` are `local` side effects, so Plan mode keeps only
`settings_read`, `accounts_read`, `models_read`, `git_setup_read`,
`github_pat_setup_link` and `integration_setup_read`.

Both tools hold four guarantees the schema alone cannot give, since neither
harness enforces it before `execute`:

- **Arguments are checked in full first.** Unknown fields, unknown sections,
  over-long arrays and a change without its own `value` are refused before
  anything is written; an omitted value is never read as `null`, so a malformed
  call cannot clear a secret or disconnect an account.
- **A failed connection test is reported in the server's words**: the section,
  the HTTP status when there was one, and the Settings page that shows the
  details. The tests' own failure text was written for that page and quotes what
  the endpoint sent back, which may echo the credential it received, and no
  scrubbing of free text can be complete (a key may be short, or replaced while
  its test is out). A success message is scrubbed of every credential stored
  before the test started, at any length, and every one stored after.
- **Everything else returned or thrown is scrubbed** by
  `app/server/src/secretRedaction.ts`. It removes every stored secret (any
  string under a token/key/secret/cookie/password key in the private settings
  files, plus the deployment secrets) as itself, URL-encoded, base64, and as a
  base64 `user:secret` basic-auth pair; a secret cut off at the end of a
  truncated message; credentials in any URL, up to the last `@` before the path;
  and `Basic`/`Bearer` header values. A base URL may carry `user:password@`.
- **A cancelled or overtaken test changes nothing.** Named sections are
  deduplicated, each test has a deadline, and the call's cancellation signal
  reaches the HTTP requests of every test that makes them directly. The rest
  (Confluence, Google, Slack) only read, so an abandoned one ends at its own
  request timeouts. Progress is streamed after each test.

A stored credential stays with the URL origin (scheme, host and port) it was
entered or connected for (`app/server/src/urlOrigin.ts`). Saving a URL on
another origin drops it in the same write, unless that write also carries a new
one: the Forgejo token, an OpenAI-compatible account's API key ("Accounts"
below), and the Tempo connection. Otherwise anyone who can change a URL, the
Personal Assistant included, could have the next call or connection test send a
secret they cannot read to a host they choose. A path change on the same origin
keeps the credential. This holds for the Settings page too, whose URL fields say
so; its forms send the URL and a re-entered token in one save. An integration
added later with a configurable URL and a stored credential must do the same in
its store. A pi session or one-shot already holding an OpenAI-compatible model
from an endpoint on another origin is refused (pi's
`Provider is not configured`) until the model is reselected or the session
reopened, so the key never follows the URL to another origin
(`docs/workers.md`).

The Google and Tempo token refreshes, which every tool and test go through,
store a refreshed token only while the stored refresh token is still the one the
request used. A refresh that returns after a disconnect therefore cannot
reconnect the account. The Tempo OAuth callback likewise stores its grant onto
the settings as they are when the token arrives, and only while its pending
state is still stored, so a disconnect or API move saved meanwhile stands. A
refresh is not cancelled mid-request: the provider may already have rotated the
refresh token, and dropping the answer would lose the grant.

The Brave, Confluence, Context7, Forgejo, GitHub, Google, Jira, Slack and Tempo
stores, and each OpenAI-compatible account's endpoint, use
`app/server/src/privateJsonFile.ts` for private JSON persistence. The helper
owns the path and error label, passes missing files to the caller's normalizer
as `undefined`, and does not cache. Only `ENOENT` counts as missing: a file that
exists but cannot be read, including one behind a directory without search
permission (which `existsSync` reports as absent), throws the labelled error, so
no store saves its defaults over data it merely could not read. Its exported
`readTextIfPresent` applies the same rule to the stores that keep their own read
paths: the app settings file (`appSettingsFile.ts`), the account registry,
`config/app.json`, Web Push VAPID keys and subscriptions, and the APNs device
list and credential (still best-effort: an unreadable credential warns and
reports push as unconfigured). Its write path is also shared by Web Push, APNs
device lists, account health and benches, usage snapshots and Jira caches. Those
stores keep their own error handling. Settings modules keep their domain
normalization, validation and public projections. Forgejo keeps its cache and
updates it only after a successful write.

Writes create the parent directory, open `<path>.tmp` with mode `0600`, and
`fchmod` the open file to `0600` before writing any JSON. This also tightens a
temporary file left with broader permissions by an interrupted write. The helper
writes pretty JSON with a trailing newline, closes the file, then atomically
replaces the destination by renaming the temporary file. It does not provide
concurrent-writer coordination or crash durability through `fsync`.

Stores with compact files request `compact: true`; pretty JSON remains the
default. `privateDirectory: "create"` creates parents with mode `0700` without
changing an existing parent's mode. `privateDirectory: "enforce"` also tightens
the immediate parent to `0700` before opening the temporary file. Web Push and
APNs require enforcement; health, benches and usage retain creation-only
privacy. Other callers keep ordinary parent-directory creation.

The credential-profile registry is not a fixed-temporary-file store. It keeps
its per-write PID/UUID temporary names, separate from this helper. Its provider
credential trees and one-time import marker are also separate contracts, as is
`authToken.ts`'s create-exclusive, non-JSON token file.

Settings-file read errors keep each store's existing name and path but never
quote the file: a `JSON.parse` failure reads "the file is not valid JSON"
(`fileReadErrorText` in `errors.ts`), because the quoted text could be a token.

## Google sign-in

Google consent runs in a browser, not the native shell's embedded webview.
Browsers open `/api/google/oauth/start` synchronously from the click. A blocked
popup is reported on the sign-in surface, not treated as a completed attempt.
Native shells first POST to the token- and origin-guarded
`/api/google/oauth/prepare`, which returns the Google consent URL with
`Cache-Control: no-store`. A typed native helper sends the pinned Google URL
through the shell's foreign-navigation guard, which opens the system browser and
keeps the app page intact. This avoids popup restrictions after the fetch. The
endpoint accepts no caller-supplied redirect or scope; it uses the same
server-generated state and callback origin as the browser start route.

The callback stores authorization and announces the updated settings even when
there is no popup opener. Google settings rechecks the connection on focus or
visibility return from the external browser. Connection cards use the same
sign-in helper and resolve through the server's connection announcement. No
native rebuild is required for shells with the foreign-navigation guard.

Local sign-in asks for full Drive access,
`https://www.googleapis.com/auth/drive`, in place of `drive.readonly`
(Task-1713): the Drive reads keep working with it, and `google_drive_upload`
needs it to create files and upload new versions. `GoogleSettings` reports
`driveUploadAuthorized`, true only when the stored grant lists exactly that
scope, beside `gmailArchiveAuthorized`. An account signed in before the change
keeps its read-only grant and must reauthorize once; until then the upload tool
refuses before any copy or request, and a card approved without the grant fails
with nothing written. Settings → Google Workspace shows the success badge only
when both write permissions are granted; otherwise its note names what is
missing: "Email archiving needs updated Google permission. Reauthorize once to
enable it.", "Drive uploads need updated Google permission. Reauthorize once to
enable them." or, for both, "Email archiving and Drive uploads need updated
Google permission. Reauthorize once to enable them." The note names no scope.

In gateway client mode (Task-1575, `docs/workers.md` "Client mode") the agents'
Google tools are the gateway's `gateway-google` group, run with the Google
account the user connected with "Connect Google" on the gateway's page.
Calendar, Meet, Drive get and Gmail accept optional `render` for the local
cards; Pandeck strips it and expands Calendar/Meet detail flags before the
gateway call. Rendered JSON replies carry local card presentation guidance so
agents know not to repeat the full result beneath the card. Gmail search uses
compact rows without per-message summaries, an accepted client-mode exception
documented in `docs/workers.md`. `GoogleSettings.credentialStore` is then
`"gateway"` (otherwise `"local"`), and Settings → Google Workspace shows a
client-mode panel: the "Use Google Workspace" toggle, usable without a local
token, with no local sign-in, account or connection badge, and the gateway's
Google connection (Task-1464). Opening the panel checks it once
(`integrations.status` for `google`, `gateway-client/1.14`, no Google API call
and no local token) and shows the connected account's email, that it is not
connected, or why it cannot be used, pointing at "your gateway's page" in plain
text; "Check again" repeats it. A failed check keeps the last answer beside its
reason, a check whose reply the socket lost is re-run when the socket comes
back, and only the newest check settles the line. The connection test answers
"Google is disabled." while off and, while on, "Google is connected on your
gateway." or "Google is not connected on your gateway." The Drive and Gmail
preview routes (`/api/google/drive/file/<id>/preview`,
`/api/google/gmail/thread/<id>/preview`, `googlePreviewHttp.ts`) run through the
gateway's Google connection as `google_drive_preview` and
`google_gmail_thread_preview`, not as agent tools. They check connection, the
Google toggle and the current tool listing before calling. A disconnected
gateway answers HTTP 503; Google off or an older edge without previews answers
409; a failed or unreadable gateway answer is 502. Errors are JSON `{error}`
objects. A missing preview tool says "This credential gateway does not offer
Google previews." An unreachable link says "The credential gateway is
unreachable; try again shortly." A link refusing tools says "The credential
gateway runs no tools." An unreadable or non-object answer says "The gateway
answered something this server can't show." Other edge failures use the bounded
gateway failure text. Successful responses have the local preview shape, without
the gateway's top-level `timeZone`.

Client-mode attachment exception: a declared attachment size that would exceed
the edge's remaining answer/call bounds is not fetched. Its preview says
`Attachment: <name> (not read through the gateway: too large)` and is marked
truncated. Edge DOCX and HTML body/attachment extraction is also bounded, but
keeps usable opening text and marks it truncated when the extraction or preview
text budget is reached. Only when no usable bounded extraction is possible does
an attachment get the same skip note. See `docs/workers.md` "Google reads" for
exact extraction limits and tradeoffs. Local mode uses the same bounded
extraction; its note reads `Attachment: <name> (not read: too large)`.

A local Google token stays stored and unread by the agent tools and preview
routes in client mode; the local OAuth routes are unchanged, so a settings card
or `settings_request_input` can still store one, as for Slack.

In gateway client mode (Task-1607, `docs/pull-requests.md` "Forgejo through the
gateway (client mode)") Forgejo runs with the token the user stored on the
gateway's page. `ForgejoSettings.credentialStore` is then `"gateway"` (otherwise
`"local"`). From gateway client 1.15 (Task-1632), the edge names its instance in
`client.hello`. Pandeck remembers it in `forgejo.json` as `gatewayBaseUrl`
without replacing the local URL or token. An explicit `null` in hello means
there is no gateway instance and is remembered as an empty URL. The remembered
value applies across disconnects and restarts. A failed write still takes effect
in memory and is retried on the next connect. A malformed hello field leaves the
last value alone; an older edge clears it and restores the local fallback. The
public `baseUrl` is the effective URL and `baseUrlFrom` says `"gateway"` or
`"local"`.

Settings → Forgejo keeps the toggle and default owner but shows the instance
read-only in every client state. The server refuses token patches before reading
settings, and refuses a different URL before writing or changing credentials:
"In client mode Forgejo uses your gateway's instance; its base URL is not set
here." An equal URL is ignored. The card checks the token on open, even when
disabled, shows the gateway's answer, and replaces "Test saved settings" with
"Check again". Its save never sends a base URL. The instance line names the
gateway's instance, says the gateway has none, or shows the earlier local URL
until a gateway of 1.15 or later names one. "Save and test" is also a check. As
for GitHub, a failed check keeps the last answer beside its reason, a check lost
with the socket runs again when it comes back, and only the newest check settles
the line. The test result shows only while the gateway is too old to report its
token. Tests make no separate Forgejo API call when the gateway supports status.
For an edge older than 1.15, Forgejo Settings skips both legacy `/version` and
`/user` probes: the old edge forwards raw API replies, which can include its
vault credential. An enabled test shows the fixed "Could not check your
gateway." result with the outdated status; the status region retains the
approved old-gateway guidance. Context7 and Web Search keep their existing
older-edge fallback. Upgrade the edge for Forgejo token status.

### Context7 and Web Search in client mode

In gateway client mode (Task-1609, `docs/workers.md` "Context7 and Brave Search
forwarding") the Context7 tools and `web_search` run with the API keys the user
stored on the gateway's page. `Context7Settings.credentialStore` and
`BraveSettings.credentialStore` are then `"gateway"` (otherwise `"local"`).
Settings → Context7 and Settings → Web Search keep the toggle and hide the key
field; each says the key is kept on the gateway and is entered there. A save
sends no key, and the server refuses a patch carrying one with a fixed text
before anything is written; clearing the local key and the toggle still apply.
The cards check the gateway on open even when disabled, show whether its key is
stored and accepted, and replace "Test the gateway's key" with "Check again".
"Save and test" is also a check, and the region keeps the Forgejo card's
lifecycle; the test result shows only while the gateway is too old to report its
key. On gateway client 1.15 or later the edge runs the probe in
`integrations.status` with `check: true`; there is no second `keyed.api` call.
For an older edge an enabled test still sends the earlier probe through
`keyed.api`. The tools never read a local key and never fall back to one, even
when the gateway is older than client 1.11 or not connected: the call fails with
a fixed text instead. Tool inputs and results are unchanged, except that an
upstream failure names the HTTP status without the upstream body, and a request
whose serialized form passes 1 MiB fails with a fixed text naming 1 MiB.
`web_fetch` needs no key and is unchanged. A local key stays stored and unread,
as for Forgejo.

### Tempo in client mode

In gateway client mode (Task-1608, `docs/jira-tempo.md` "Client mode: Tempo
through the gateway") every Tempo call runs with the Tempo API token the user
stored on the gateway's page. `TempoSettings.credentialStore` is then
`"gateway"` (otherwise `"local"`). Settings → Tempo keeps the toggle and hides
the OAuth status, Connect, Reauthorize, Disconnect and the API base URL field;
it says the token is kept on the gateway and that calls reach api.tempo.io only.
A save sends only `enabled`. Opening the enabled card, and its "Test the
gateway's token" button, send one `worklogs.list` through the gateway and report
its fixed text, Tempo's 401 as "Tempo rejected the gateway's API token; enter a
new one on the gateway's page." The OAuth start route and callback, and so a
`tempo.connection` card, refuse with "In client mode Tempo uses the API token on
the gateway's page; this server does not connect Tempo by OAuth." A patch that
moves the API base URL off `https://api.tempo.io/4` is refused before anything
is written; enabling and `clearTokens` still apply. A stored non-default base
URL makes the tools and Test refuse until a patch sets it back; the card shows
no field for that, so a settings tool must. Local Tempo tokens stay stored and
unread, and are never refreshed, as for Forgejo.

## Cards for secrets and connections

`settings_request_input` raises a `settingsInput` approval card for a `secret`
or `oauth` setting and ends the turn (`app/server/src/settingsInput.ts`,
`app/web/src/components/SettingsInputApprovalBody.tsx`):

- **Secret**: the card shows a password field, with the descriptor's `setupLink`
  above it when it has one, so the link the user follows comes from the registry
  and not from the agent's text. Save sends the value in the approving
  decision's `edits` (`SettingsInputResolutionEdits`) and nowhere else. The
  executor's `prepare` checks it and holds it in memory for that one resolution;
  `execute` writes it through `saveSettings` and runs the section's connection
  test. The stored card, the outcome the agent reads and every client see only
  "saved" and the server-written test result. A failed save is reported in the
  server's words too, since a writer's or side effect's message may carry the
  value in some encoding. The executor's `release` drops the held value however
  the resolution ends, including a failure between `prepare` and `execute`. An
  approval without a value is refused and the card stays pending. In the browser
  the field lives in a component mounted only while the card waits, so a
  dismissed, answered or replaced card keeps no typed value.
- **Connect**: the card opens the descriptor's `connectPath` (the server's OAuth
  start route) in a popup, or Google's system-browser flow in a native shell.
  The card cannot be approved before the account is connected; when the OAuth
  callback announces its section, every pending connection card it satisfied is
  approved and its outcome handed to the session. A connection the deployment
  has no OAuth client for is refused when asked for. Google
  (`google.connection`), Tempo (`tempo.connection`) and Slack
  (`slack.connection`) connect this way. Slack's OAuth stores a user and a bot
  token together, so its projection reports `slack.connected` only when both are
  present, and its `disconnect` patch flag clears both.

The card has no grant key, so "approve for session" never covers it. Asking
again for the same setting supersedes the earlier card. Claude and OpenAI
accounts sign in through the same card in `signIn` mode (see Accounts). An
automatically approved Connect or Sign in card still settles if its original
session cannot run. Its hidden outcome waits in that session's durable handoff
queue, without waking the engine, spending a delivery attempt or clearing Stop.

## Accounts

A fresh data directory has no accounts and creates none, not even a default: the
Accounts list stays empty until the user adds one, and nothing is imported from
`~/.pi` or `~/.claude`. An older install keeps its protected Default OpenAI and
Default Claude unchanged (`docs/account-routing.md`, "No account").

The accounts models run on (Claude and OpenAI logins, and OpenAI-compatible
endpoints) are credential profiles (`app/server/src/credentialProfiles.ts`),
kept outside the settings registry. The Personal Assistant reaches them through
three tools in the same `settings` group, which call the functions the Settings
page's `/api/credential-profiles` routes call:

- `accounts_read`: each account's id, name, provider, enabled state and sign-in
  status, the settings that pin it, how many sessions are bound to it, and
  whether it takes its provider's unpinned work. A login in progress never shows
  its device code or link here: the code travels only on the login dialog's
  socket, never in an account summary.
- `accounts_update`: create, rename, enable, disable or delete. Delete refuses
  an older install's protected default account or one a session is bound to, as
  the page does, and unpins the account from every setting through
  `clearProfilePins`. Only login kinds are created here; an endpoint account is
  created and its endpoint edited only on the Settings page, so no agent tool
  reads or writes a URL or key.
- `accounts_sign_in`: raises a `settingsInput` card in `signIn` mode
  (`path: accounts.<id>`, `account: { id, provider }`) and ends the turn. In the
  browser, Sign in (Continue sign-in while a login runs) opens the same login
  dialog as Settings for both providers: OpenAI's verification link and one-time
  code, or Claude's official CLI login, each with Cancel login. The card itself
  never shows a code. The card cannot be approved before the account is ready.
  `credentialProfiles.ts` announces every account change
  (`subscribeCredentialProfileChanges`: created, renamed, enabled, deleted,
  login state moved), and a sign-in card for an account that is now enabled and
  signed in is approved and its outcome handed to the session. An OpenAI login
  counts as done once its credential file changes, which nothing announces, so
  `watchSignInCards` also re-checks waiting sign-in cards every few seconds
  while any waits, and once at boot for cards a restart left waiting. An account
  that is already signed in gets no card: the tool reports it, since a new login
  would satisfy a card with the old credential before the new one exists.
- `accounts_sign_in` refuses an endpoint account
  (`ACCOUNT_KINDS[kind] .credential` is `endpoint`), naming its Settings page
  instead. Each account's Settings link comes from its kind's `settingsSection`.
- An account's raw login error is the provider's text and can quote a device
  code, link or token, so the tools never return it: an account in `error`
  status carries a server-written note pointing at its Settings page, which
  shows the error to the user.

How much earlier conversation a session hands a new engine when its runtime
switches (`sessionSwitching.handoffTokenCap`, Settings → Models, default 16,000
tokens, 1,000–64,000) is an ordinary registry setting; the handoff it caps is
`docs/session-runtime-switching.md` "Handoff".

The output cap of a pi compaction summary (`models.compactionSummaryTokenCap`,
Settings → Models, default 32,000 tokens, 4,096–128,000) is one too. Live pi
sessions apply a change at their next compaction; `docs/compaction-window.md`
"Summary budget" owns what it bounds.

A fourth, `models_read`, lists the models each enabled, signed-in account
offers, each with its `provider:modelId` key and whether the model picker shows
it (not in `models.hidden`), plus the Personal Assistant's own model key. An
account whose models cannot be listed is reported as such rather than guessed.
It reads only, so Plan mode keeps it. First-run guided setup uses it to ask
which models the picker shows (`onboarding.md`).

### Clear a gateway login

With gateway-client 1.17 or later, if the gateway is running a login that this
Pandeck server is not driving, Settings offers Clear instead of Connect. The
card says: "A login for `<name>` is still running on the gateway. If you are not
signing in to it anywhere else, choose Clear the unfinished login. An account
that never finished a login is removed."

Clear stops whichever login is current when the gateway receives the request. A
committing login finishes, and the gateway removes a cancelled first-login
account once its driver settles. Pandeck does not repeat Clear on its own. If
the result is not confirmed, Settings shows the same warning as for an
[unconfirmed account update](#openai-compatible-accounts). A Clear requested
through the API on an older gateway sends nothing and answers "the gateway does
not support clearing a login yet; update it".

### OpenAI-compatible accounts

An OpenAI-compatible endpoint is an account of its own
(`docs/account-routing.md` "Account kinds"), any number of them, never a
settings section. The registry entry holds its name, enabled switch, enterprise
flag and priority like any account; its endpoint (base URL, optional key,
thinking format, discovered models) lives in
`credential-profiles/<id>/endpoint.json`, 0600 in a 0700 directory, through
`privateJsonFile.ts` (`openAiCompatibleAccounts.ts`). Every summary and wire
payload carries `apiKeyConfigured`, never the key. A new account's id is
`openai-compatible-<12 hex>`, also the pi provider id of its models.

- `POST /api/credential-profiles` with `provider: "openai-compatible"` creates
  one, disconnected until it has a base URL and models.
- `PATCH /api/credential-profiles/<id>/endpoint` edits the endpoint and returns
  the summary. A new base URL clears the discovered models, and a new origin
  drops the key unless the same edit sets one. Changed URLs must be http or
  https, without userinfo, a query or a fragment, and at most 2048 UTF-8 bytes.
  Changed keys must be 1 to 8192 visible ASCII characters, 0x21 to 0x7e.
  `app/shared/openAiCompatibleValidation.ts` owns these rules for saves, the
  Settings form and gateway control. Saves compare after the existing URL and
  key trimming, including removing trailing URL slashes. An omitted or blank key
  keeps the saved key; `clearApiKey` removes it. Unchanged legacy values are not
  revalidated, including a re-entered identical key. They remain usable on the
  direct path, with no migration or repair. The browser checks changed URLs
  locally; key validation stays on the server because the browser cannot compare
  against a write-only secret. Errors never include either value.
- `POST /api/credential-profiles/<id>/endpoint/test` discovers the models from
  the endpoint's `/models` and stores them, returning the status and summary. It
  is cancelled when the request closes, checks that right before storing, and
  stores only while the account still exists with the endpoint and key it asked,
  keeping any edit saved meanwhile. A failure is redacted
  (`secretRedaction.ts`), since an endpoint's error body may echo the key.

**In gateway client mode** (Task-1610, `docs/workers.md` "Client mode") the
gateway owns these accounts: its vault holds the key, its registry the endpoint,
and this server keeps no `endpoint.json`. Create, the endpoint edit and Test use
the same routes and forms; the server checks a changed URL and a new key with
the same rules, then sends the change to the gateway (`remoteCompatAccounts.ts`)
and answers once its mirror shows it. Test lists the models through the gateway,
which adds the key, and saves them only for the endpoint it read: if the
endpoint changed meanwhile the test answers "The endpoint changed during
discovery. Test again to discover models for the new settings." Delete removes
the account and its key on the gateway. Rename and the enable switch work on
login and compatible accounts with an up-to-date gateway. These changes apply on
the gateway and to the user's other clients. If an older gateway cannot rename
or toggle an account, Settings shows "Update the credential gateway to rename or
disable accounts." If the update isn't confirmed, Settings shows "The credential
gateway didn't confirm this change, so Settings may be out of date. Check the
account before trying again." If the gateway reports that the account is
missing, Settings shows "Credential profile not found." A confirmed metadata
`PATCH` returns the mirrored `profile`, or `profile: null` if there is no
summary available. Open Settings re-reads on a mirrored rename or toggle without
dismissing the update's error. From gateway client 1.18 (Task-1645) the
Enterprise switch and Priority are saved on the gateway the same way, shared
with the user's other clients, and Automatic routing uses them as in local mode.
A gateway older than 1.18 gets no change that includes either; Settings shows
"Update the credential gateway to change Enterprise or Priority." A gateway that
predates compatible accounts can't create or save them. Those actions answer
"the gateway does not support OpenAI-compatible accounts yet; update it". The
gateway replaces the key with `[redacted]` in error answers and withholds an
error body it cannot check ("`/compat` error answers" there).

The gateway's own web page (Task-1617, `docs/workers.md` "The gateway's sign-in
and UI") manages the same accounts for its signed-in user: add (name, base URL,
optional key, thinking control), edit (base URL, replace or remove the key,
thinking control) and remove, with the same rules. Those changes reach this
server like any other gateway change. Its Discover models action has the gateway
read the account's models for the page, as Test here does; either one stores
them for every client. Either way the gateway, not this server, calls the
endpoint: it must be reachable from the gateway's host, which may differ from
this server's. The gateway reaches what its host reaches, and Pandeck adds no
address restriction. A company LLM gateway reachable only from the company's
devbox network, for example, works from a gateway on that network; a cloud
gateway outside it needs DNS or a route to it first, an operator prerequisite
outside Pandeck.

When the server sees an edit, a discovery result or a rename, it updates the
account's pi runtime, including one a running session or one-shot already holds.
Its next request sends the new key, sends none once the key is cleared, and a
model it holds from a replaced origin is refused unsent. A key-less endpoint is
the established exception: it pairs no credential, so nothing is at risk and
nothing is refused, and a model held from the replaced origin still sends there,
without a key (`serverCredentialPairing.ts`). A deleted account's runtime serves
nothing. Disabling changes no runtime; the next turn's admission decides. The
hub sends every connection a fresh `models` list for any compatible account
change.

**Migration of the former single endpoint.** Boot moves
`settings/openai-compatible.json` to the account `openai-compatible`, the only
id without a suffix, before any runtime exists
(`migrateOpenAiCompatibleSettingsToAccount`, from `piSdk/models.ts`). It writes
`endpoint.json`, checks its mode and reads it back, then adds the registry entry
(enterprise copied from Default OpenAI where the install has it, else personal)
and reads that back: the registry entry is the commit point. Only then is the
old file deleted. A crash at any step leaves the old file, and the next boot
converges: with the entry already there, it deletes the old file only if
`endpoint.json` still equals it and is 0600, and otherwise leaves both for
manual review, since the user may have edited the account. An old file holding
nothing is deleted; an unreadable one stays. Nothing it logs names the key or
URL, and boot goes on either way. SQL migration 0099 rebinds every session and
held peer child on an `openai-compatible` model to that account.

**Before deploying, and rolling back.** The migration keeps no backup: once it
succeeds, the only copy of the key is
`credential-profiles/openai-compatible/endpoint.json`. Take the usual copy of
`DATA_DIR` before deploying, and make sure it includes
`settings/openai-compatible.json`. A release from before the migration reads
only that old file, so after a rollback it has no compatible endpoint. Either
restore the file from the copy, or rebuild it (mode 0600) by hand:

| Old `settings/openai-compatible.json` | Source after the migration                                                       |
| ------------------------------------- | -------------------------------------------------------------------------------- |
| `baseUrl`                             | `endpoint.json` `baseUrl`                                                        |
| `apiKey`                              | `endpoint.json` `apiKey` (absent for a key-less endpoint)                        |
| `thinkingFormat`                      | `endpoint.json` `thinkingFormat`                                                 |
| `models`                              | `endpoint.json` `models`                                                         |
| `enabled`                             | the `openai-compatible` entry's `enabled` in `credential-profiles/profiles.json` |
| `name`                                | that entry's `name`                                                              |

Or enter the endpoint again in that release's Settings. Copy the key without
printing it. Only the migrated account maps back: an older release has one
endpoint, so accounts added since have no place there. Other things to know on
rollback:

- An older release skips registry entries of a kind it does not know, and drops
  them for good the next time it saves the registry. Keep the copy of
  `credential-profiles/` to restore them on rolling forward.
- SQL 0099 does not reverse. Sessions and peer children it rebound name the
  account `openai-compatible`, which an older release does not have, so they
  take its missing-account path: an explicit error, and a fork picks again.
- Pins normalized by rule P also name `openai-compatible`, and an older release
  treats them as pins to a missing account, falling back as its resolvers do.
- Rolling forward again migrates a restored old file again. If the registry
  entry survived and `endpoint.json` no longer equals the file (for example, the
  endpoint was edited in the older release), both are left for manual review, as
  after any mismatch.

**On the Settings page.** Settings → OpenAI-compatible lists one account card
per endpoint (`CredentialProfilesSection`), with the same name, enable,
enterprise and priority controls as any account, plus the base URL, a write-only
key field (the card shows only whether one is saved, with Remove key), the
thinking control, **Test** and the discovered models. "Save and discover models"
saves the endpoint and runs the same Test. "Add endpoint" creates one by name. A
card shows "No plan limits" where a login shows its plan: an endpoint has no
usage, health or Usage page entry.

**Pins.** A compatible model runs on exactly one account, so every stored pin on
such a model names it (rule P, `accountPinForModel`): a boot pass after the
migration rewrites `app.json` only when a pin changes
(`normalizeCompatibleSettingsPins`), model slots apply it on every write, and
approved peer runtimes on every save. An unpinned (Automatic) entry stays
unpinned.

## The Settings page and the registry

Each Settings section is hand-written: grouping, descriptions and controls that
depend on each other. Below it, `RegistrySettingFields`
(`app/web/src/components/RegistrySettingFields.tsx`) renders every setting of
the section that the section's own UI does not claim, from its descriptor's
label, hint, kind and bounds: a toggle, a select for an enum (a stored value
outside the choices, or none, shows as such rather than as the first choice),
the value of a read-only setting, or a text or number field. A text or number
field is edited freely and saved on blur or Enter (Escape discards); a number is
validated, rounded and clamped to its bounds only then. While the user is
editing, a value arriving from the server (another tab, the assistant, the echo
of an earlier save) never replaces what they typed. Writes go through the page's
`writeSettings` path; the server and optimistic update share
`applySettingsWrite` for merging each write into its settings patch. So a
setting added to the registry appears on the page, and to the Personal
Assistant, with no other change.

`app/web/src/components/settingsClaims.ts` lists the paths the hand-written
sections render (`RENDERED_SETTING_PATHS`) and the ones no section shows on
purpose, each with its reason (`OMITTED_SETTING_PATHS`: OAuth redirect URIs and
scopes, Slack's manual tokens). Its tests require every claimed path to be a
real setting, and every setting that needs hand-built UI (a secret, an OAuth
connection, a `json` value, a writable field of an integration section, which
saves through its own flow) to be claimed. `INTEGRATION_SETTINGS_SECTIONS` in
the registry names the integration sections; a server test keeps it equal to the
service's integration writers.
