# Schedules

A Schedule sends a prompt at a wall-clock time, once or repeating, either into
an existing session or as the first prompt of a new session. The user and agents
both create them; the user sees and controls every one.

This contract was agreed on 2026-11-25 ([Task-1498](pa://task/1498)). Phase 3 is
being built ([Implemented so far](#implemented-so-far)); the phases at the end
say what lands when. The motivating stories:

- A user's roadmap update agent runs automatically on Mondays at 11:00.
- An agent gets a prompt back as a reminder today at 15:45.
- A user sees the schedules set for a session, sees every schedule in one place,
  disables or removes them, and edits a schedule's prompt, target and, for new
  sessions, account, model and effort.

## Terms

- **Schedule**: the definition — prompt, timing, target, state.
- **Occurrence**: one due time of a Schedule and what became of it. The UI says
  "Next occurrences" and "History".
- **Scheduled prompts**: the delivery lane that hands an occurrence to an
  existing session.
- **Schedule clock**: the server timer that claims due occurrences.
- **Schedule wake**: the gateway's best-effort start of a stopped Coder
  workspace for its next due instant. It does not deliver the occurrence.

Do not call an occurrence a run (Workflow Runs are another concept), a reminder
(the `reminders` lane is the reply reminder) or a wake (a payload-free scheduler
request, `glossary.md`). The schedule clock is never "the scheduler": that is
the per-session delivery scheduler. A Schedule is unrelated to a Task's
`scheduledFor`, which is the day the user plans to work on the Task.

## What a Schedule holds

- **Id:** `sch_<n>`, linked as `pa://schedule/<id>`.
- **Name**, **prompt** (plain Markdown), **enabled**.
- **Timing:** `once` at a local date and time, or a repeat preset — daily,
  weekdays, weekly on chosen days, monthly on a day — at a local time, with
  optional `startsOn` and `endsOn`.
- **Time zone:** an explicit IANA zone, the user's zone when the Schedule was
  created. It does not follow later profile changes.
- **Target:** an existing session, or a new session (below).
- **createdBy:** the user, or the session that created it. History only.
- **controlledBy:** who may change it without a card (Who may change what).

Prompts carry no attachments and no `/skill` command. A prompt may ask the agent
to use a skill, and an agent definition brings its own skills. There are no
placeholders such as `{{date}}`: the occurrence header gives the time.

### Timing rules

`nextOccurrencesAfter(timing, afterMs, n)` in `app/shared/` is the one
implementation. The server arms the clock with it, the web previews the next
three occurrences with it, and the tools echo them with it.

- Local wall-clock time in the Schedule's zone. 11:00 stays 11:00 across a
  daylight-saving change.
- A local time that does not exist (spring forward) occurs at the next valid
  minute. A local time that exists twice (fall back) occurs once, at the first.
- Monthly on day 29–31 occurs on the month's last day when the month is shorter.
- `startsOn` and `endsOn` are inclusive local dates: the first and the last date
  that may occur.
- An occurrence's due time is that scheduled instant (a whole minute, or the end
  of a gap), never the time it was delivered. The function returns due times
  strictly after `afterMs`, and the clock compares them to the millisecond.
- Nothing repeats more often than once a day. Polling for a condition belongs in
  `Monitor` or background tasks, not in a Schedule.

## Targets

### An existing session

Each occurrence is delivered to that session through the scheduled prompts lane.
This is how a Schedule gets standing permissions: the user sets the session up
once, grants it what it needs (for example Jira edits, through the inspector or
`approval_grants_request`), and the Schedule prompts it repeatedly. Automatic
compaction bounds its context.

### A new session

Each occurrence starts a fresh session. The target holds a persona or agent
definition, a Project, an optional Task, and the runtime: provider, model,
account (a pinned profile or automatic) and effort.

- The session is a top-level user session: no `spawned` edge, so no inherited
  grants and no peer reporting duty. It has only what its agent definition gives
  it.
- It starts where a session the user creates in that Project starts. There is no
  worktree in the target; the agent creates one when it needs it.
- The agent definition is read at occurrence time. The Schedule's explicit
  runtime overrides the definition's defaults.
- **Enterprise requirement.** Every agent-authored creation, prompt change or
  change to a new-session target captures the proposing session's enterprise
  requirement before its first await, the way `buildSpawnProposal` does
  (`account-routing.md`). The Schedule's requirement is its previous value OR
  the captured one: it can be added, never cleared, and no card edit, UI edit or
  runtime change clears it. It is sealed server-side, not an editable field.
  Account resolution at occurrence time and session admission enforce it, even
  when the proposing session has since been deleted. A user-authored Schedule
  requires enterprise only when the user sets it.
- **A pinned account is exact.** If it is disabled, removed, stops offering the
  model or effort, or is not enterprise where required, at any point before the
  opening prompt is appended, the occurrence fails with that reason. It never
  moves to another account. With Automatic, the opening may move off a disabled
  account to another eligible one for the same model, as any turn does, never to
  a degraded pick or another model or provider.
- Title: "<Schedule name> — <local date>", e.g. "Roadmap update — Mon 30 Nov".
  The session and the Schedule are joined by a `links` edge. Deleting the
  session removes only that edge: the Schedule, its occurrences and the session
  id they recorded stay as history.
- A linked Task being completed or archived does not affect the Schedule. The
  detail view shows the Task's state.

Repeating Schedules default to a new-session target. An existing-session target
is equally supported.

## Occurrences

### Claiming

The schedule clock keeps one timer on the earliest `next_due_at_ms` of the
enabled Schedules, capped at 24 hours so it re-reads the wall clock after sleep
or drift. Every Schedule write, a change to the Schedules settings and boot
re-arm it.

The same timer carries the maintenance sweep (Retention). Its deadline is due at
boot and moves to 24 hours after each sweep that completes; re-arming never
moves it later, so a steady stream of writes cannot starve the sweep. The timer
fires at the earlier of the next due time and that deadline. A tick that fails
is logged and runs again no sooner than a minute later, never in a tight loop,
and a failed sweep keeps its deadline.

Claiming is one transaction: insert the occurrence row (unique on
`(schedule_id, due_at_ms)`) and advance `next_due_at_ms` to the next future
occurrence. An occurrence is therefore claimed at most once across restarts.

### Late and missed

- An occurrence found late — at boot, or by a timer that fired late — is claimed
  if it is no older than the grace window (setting, default 60 minutes), and
  recorded `missed` otherwise.
- At most one late occurrence per Schedule is claimed; earlier ones are
  `missed`. There is no backlog replay.
- **Pause all** (one switch on the Schedules page) stops the clock from
  claiming. Occurrences due while paused are `missed` and do not catch up on
  resume; the grace window covers server downtime only. Pause stops NEW claims
  only: an occurrence claimed before the pause stays owed and may still be
  delivered, and a due time missed while paused does not supersede it. What
  counts is when the due time fell, not when the clock got to it (a late timer,
  a failure back-off, a restart). So each switch is one transaction that first
  settles every due Schedule under the state BEFORE the switch, then flips it:
  - A due time at or before the switch instant belongs to the state before it.
    Pausing claims one that fell unpaused and was not ticked yet (latest within
    the grace window, superseding as usual); resuming records one that fell
    while paused `missed`.
  - A due time after the switch falls in the new state and is settled by its
    tick: claimed after a resume, `missed` while paused.
  - Every pause and resume settles its own interval, so a due time in an
    unpaused gap between two pauses is claimed by the second pause.

  The switch is stored in the database, never in memory, so a restart keeps it.
  If the transaction throws before it commits, nothing of it stays. Once
  committed it stands, even when the settings save then fails.

- **Edit and disable cut over the same way.** An edit first settles the
  Schedule's due times at or before the write instant under the OLD definition,
  exactly as a tick would (one late claim within the grace window, the rest
  `missed`; paused, `missed`), then applies the change. A new timing takes
  effect from its first occurrence after the write instant; a timing equal to
  the stored one keeps `next_due_at_ms`. A disable settles the same way and then
  withdraws what it claimed: a due time inside the grace window is `withdrawn`,
  an older one `missed`.

### States

`claimed` is the only open state: the occurrence is owed. It ends in exactly one
terminal state: `delivered` (existing session), `started` (new session),
`superseded`, `withdrawn`, `failed` or `missed`. Each row records the due time,
the claim time, the frozen input (below), the target session once known, and any
error.

- **Frozen input.** Claiming copies the prompt, the target and, for a new
  session, the runtime and enterprise requirement into the occurrence. Delivery
  reads only that copy, never the Schedule. An edit to the Schedule affects
  later occurrences, never a claimed one; to drop a claimed one, disable or
  delete the Schedule.
- **One undelivered occurrence per Schedule.** A newer claim for the same
  Schedule supersedes a still-`claimed` earlier one in the claim's transaction.
  The survivor is delivered when the session can take it, with no expiry; its
  header shows the original due time.
- **Disabling or deleting** a Schedule withdraws its `claimed` occurrence in the
  same transaction. Deleting also removes the Schedule's history.
- **An attempted occurrence ends by its evidence.** When a newer claim, a
  disable, an edit or a Pause boundary ends a `claimed` occurrence whose
  delivery was already attempted, the same transaction first looks for its
  admission key: found, it is `delivered`; unreadable, `failed` with "delivery
  uncertain"; absent, `superseded` or `withdrawn` as usual. This adds no state
  and no hold, and it is how "after the append nothing retracts it" holds when
  bookkeeping failed after an append.
- **Terminal states are final.** A settled occurrence never changes again.
- **What keeps it `claimed`.** A running turn, a Stop, a pending runtime
  selection that cannot apply, and a session that cannot be acquired right now
  are holds: the occurrence stays owed and is offered again on the next wake.
  Before a new session's opening prompt is admitted, only a running turn and a
  Stop are holds; a pending runtime selection that cannot apply and a session
  that cannot be acquired fail the occurrence with their concrete reason. No
  hold survives a restart for a new-session occurrence: recovery records it as
  an interrupted start.
- **What makes it `failed`.** A new session that cannot be created (agent
  definition gone, pinned account unavailable, enterprise requirement unmet); a
  new session whose start was interrupted: the process died, or creating or
  initializing the session failed, before its opening prompt was durably
  admitted, recorded as
  `Interrupted while starting the new session. The scheduled prompt was not sent.`
  (a Project or Task deleted before its opening prompt is durably admitted, at
  any point from creation through the lane's final admission check, keeps its
  own reason; a done or archived Task still counts); any other refusal or error
  before the append for an existing session (the bound account no longer offers
  the model, an unmet enterprise requirement, an unavailable checkout), recorded
  with its concrete reason; or delivery whose outcome is unknown (below). A
  runtime that returns without admitting the prompt, with no hold, is a refusal
  before the append, recorded as
  `delivery failed: the target runtime returned without admitting the scheduled prompt`.
  Only the holds above keep an occurrence `claimed`; a recorded reason is at
  most 500 characters. A failed occurrence is never retried, and its Schedule
  needs attention.

### Admission and crash safety

`delivered` and `started` mean the prompt was durably appended to the target's
transcript — not that the session exists, and not that the turn finished.

- **One admission key per occurrence**, `schedule:<occurrence id>`. It is the
  `clientRequestId` of the append for an existing session and of the opening
  prompt for a new one, as the prompt queue uses for its rows.
- **Final admission check.** The lane rechecks that the occurrence is still
  `claimed` at the last no-await admission boundary, through the lane's
  late-admission guard. A supersede, withdrawal or Stop that commits before that
  point prevents the append. For a new-session opening the same check confirms
  its Project and Task still exist, so a deletion during any earlier await fails
  it with its own reason. After the append nothing retracts it: disabling the
  Schedule does not stop that turn, and a bookkeeping failure after the append
  never stops it either. If the `delivered` settle at the append rolls back, the
  lane retries it once, right after the turn's receipt, while the occurrence is
  still `claimed`. A settle that committed but whose hand-off then failed is
  already `delivered`. Only if that retry fails too does the occurrence stay
  `claimed`, until recovery or the next ending finds the key.
- **Recovery.** At boot, and before retrying a `claimed` occurrence the server
  may have tried before, the server looks for the admission key in the target's
  canonical transcript, as peer-prompt recovery does. It reads complete records
  only; a corrupt or torn record that holds the key makes the outcome unknown.
  Found: the occurrence is `delivered` or `started`. Absent: an existing-session
  occurrence is retried. A new-session occurrence whose start was interrupted is
  never retried or resumed: recovery does not open, initialize or re-create its
  session; found, it is `started`; absent, or with no session linked, it is
  `failed` as an interrupted start. This rule is about an interrupted start and
  a restart: within one healthy process, an opening held by a running turn or a
  Stop is offered again when that hold ends. Unreadable: the outcome is unknown,
  never proof of absence, so the occurrence is `failed` with "delivery
  uncertain" and the Schedule needs attention. It is never sent twice.
- **New sessions.** Creation is keyed to the occurrence on both harnesses: the
  session row and its Schedule link are written in one transaction, and recovery
  finds the session by that key. The Claude harness accepts a supplied session
  id; pi mints its own. A new-session occurrence whose opening prompt was not
  durably admitted is `failed`. Its session is kept and linked; it may not open,
  and can be deleted. It is never initialized again, its opening prompt is never
  sent, and no second session is started.

### Overlap

No overlap check. An occurrence fires even when the previous one's session is
still running or waiting on the user: an existing-session target queues it
behind the running turn, and a new-session target starts another session.
Telling a stale previous occurrence from the user's own ongoing conversation is
not reliable.

### Retention

A Schedule keeps its last 50 terminal occurrences; older terminal rows are
pruned. A `claimed` occurrence is owed and is never pruned. After long downtime
at most the newest 50 missed due times are recorded.

A Schedule becomes `done` when it can produce no further occurrence and its last
one is terminal: a `once` Schedule after its single occurrence, a repeating one
after the last occurrence before `endsOn`. A `done` Schedule leaves the default
list for the Done filter and is deleted with its history 30 days after it became
`done`, never counted from the due or claim time: `done_at` is stamped by the
transition that leaves nothing owed and nothing due (the settle of the last
`claimed` occurrence, not its claim). A disabled Schedule's timing can run out
with no write to notice it; the maintenance sweep then stamps `done_at` at its
own time, at most a day late, never backdated to the last due date. An edit that
gives a `done` Schedule a future occurrence makes it active again. Deleting a
Schedule deletes its history.

## Delivering into an existing session

The `scheduled prompts` lane in `app/server/src/sessionDeliveryLanes.ts` sits
after the peer lanes and before background completions.
`mayJoinRunningTurn: false`: an occurrence never steers into a running turn. It
waits until the session is idle and starts a turn once the higher-priority lanes
(handoffs, the user's queue, workflow assignments, peer prompts) owe no
admissible work. It does not use the user's prompt queue, which can be paused or
held and whose rows count as the user typing.

- **Stop holds it.** An occurrence is an automatic turn
  (`steering-and-queueing.md`, "Stop holds automatic turns"). On a Stopped
  session it waits as the Schedule's one undelivered occurrence until Resume.
- **Pending cards do not hold it.** A target waiting on an approval card or a
  question still gets the occurrence as a new turn, like a queued or peer
  prompt. The card stays pending.
- **Archived and settled targets** are unarchived and unsettled at the final
  admission check, then delivered; the restore must succeed before the append,
  or the occurrence is not delivered. This differs from peer prompts on purpose:
  a weekly session the user settles is auto-archived after seven days.
- **Deleted targets** delete the Schedules that target them.
- **Never human intervention.** An occurrence does not close peer chains, does
  not reset the hop count, does not lift a Stop, and spends no hop.
- The pending runtime selection applies at admission, as for every other turn
  origin (`session-runtime-switching.md`).

### What the agent sees

The transcript entry is a user-role entry with
`origin: { kind: "schedule", scheduleId, occurrenceId, dueAtMs }`, rendered with
a ⏰ label that links to the Schedule. The model reads a header line before the
prompt:

> ⏰ Scheduled prompt "PR CI check" · schedule `sch_12` · due Wed 25 Nov 15:45
> Europe/Berlin

For a new-session target the header also links the session the previous
occurrence started, so the agent can read it with `session_read`:
`… Europe/Berlin · previous session pa://session/<id>`. Like the rest of the
header it is model-only, never in the durable prompt, and it is left out when no
earlier occurrence started a session. The opening prompt also carries the
context attachments of the target's Project and Task, as any session's first
turn does.

## Who may change what

The user changes any Schedule directly in the UI; no card. When the user edits
an agent-controlled Schedule, `controlledBy` becomes the user and `createdBy`
stays as history.

- **The user's writes** are an edit (prompt, timing, existing-session target),
  on/off, delete and Pause all: cardless, with no cardless limit. An edit and an
  on/off both make the user the controller, an on/off even when the enabled
  state does not change; a switch to the state the Schedule already has, with
  the user already in control, writes nothing. Only the fields the user changed
  travel, and the last write wins: there is no revision precondition.
- **The zone** is fixed at creation and is never edited: an edit's timing
  carries no zone and takes the stored one.
- **A user target** is any session the user can see, archived included, except
  the Personal Assistant singleton. "Can see" means the public session list, the
  picker's own source: a session that list hides, such as a retired Personal
  Assistant conversation or one not yet bound, is refused as
  `Session not found`, like a deleted one. An unchanged target is not checked
  again.

A **near target** is the agent's own session or a direct child it still owns: a
`spawned` edge from the agent AND the child still coordinator-owned. A child the
user has taken over is not a near target, though the edge remains.

Authorization is evaluated at the write, against the Schedule as stored then, by
the first matching row:

| Agent action                                                                                                                                                  | Approval                        |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- |
| Create a new-session Schedule, change a Schedule's target to a new session, or change the prompt, target or runtime of a new-session Schedule                 | card, always                    |
| Create an existing-session Schedule for a near target, or change, enable, disable or delete one this session controls whose target is and stays a near target | none, within the cardless limit |
| Anything else: other targets (grandchildren included), and any change, enabling, disabling or deletion of a Schedule this session does not control            | card, or the `schedule` grant   |

The near-target row never overrides `controlledBy` or the card-always row.

- **Cardless limit:** a session may control at most 10 Schedules it created
  without a card (setting), disabled ones included; `done` ones do not count.
  Card-approved and user-controlled Schedules do not count. The limit is checked
  on every change that makes a Schedule count (a create, or an update or enable
  that makes a `done` one active again), never on a change that adds nothing, so
  a lowered limit never blocks edits, disabling or deleting.
- **The card** shows name, prompt, timing with the next three occurrences,
  target and, for new sessions, agent, Project, account, model and effort. An
  update shows a diff. The prompt, timing and runtime are editable on the card;
  the runtime editor and its approval-time validation are the `sessionSpawn`
  card's (`prepareSpawnApproval`). Approval refuses a `once` time already in the
  past and leaves the card pending so the user can fix it; a repeating Schedule
  starts from its next future occurrence.
- **One card per call.** `schedule_manage` takes several operations and proposes
  them together.
- **The `schedule` grant key** covers the "card, or the grant" rows and never
  the "card, always" rows: those decide what an unattended new session runs, and
  the card is where the user checks that.
- An approved card makes the Schedule user-controlled.

## Agent tools

Both deferred, for the developer, assistant and personal-assistant personas; not
for workshop or workflow coordinators. Plan mode keeps `schedule_read` and drops
`schedule_manage`.

- **`schedule_read`:** list and get, filtered by target session, creator
  (`"user"` or a session id) or state (`enabled`, `disabled`, `done`). Every
  Schedule is readable by every agent session. A list returns 50 by default and
  at most 100, with `count` (rows returned) and `truncated`; each row shows its
  next and last occurrence and the prompt clipped at 200 characters plus "…". By
  id it returns the full prompt, the next three occurrences and at most 50
  history entries, newest first; a history `error` is shown as stored.
- **`schedule_manage`:** create, update, enable, disable, delete, 1 to 20
  operations per call, applied in order; each operation is written whole or not
  at all and fails alone, and the call fails only when its input is malformed or
  every operation failed. Phase 1 writes only what needs no card (the
  near-target row above): a create targets this session or a near child, and is
  always created and controlled by this session and cardless; a change needs
  this session as controller and a target that is still near, and a new target
  must be near too. Nothing in an operation sets authority, cardlessness or a
  zone.
- **Timing input.** A row never names a zone: create uses the user's profile
  zone, update the Schedule's stored zone. `once` takes a local date-time
  (seconds round up to the minute; a skipped time keeps its wall time and occurs
  when the gap ends), an ISO time with offset or `Z`, or a relative time ("in
  45m", "in 2h", "in 1d", where 1d is 24 hours). The last two are instants,
  rounded up to the minute; one that lands on the second pass of a repeated hour
  is refused, since a Schedule occurs at the first. Every supplied timing, on
  create and on update, must have a future occurrence: a past `once`, a repeat
  whose `endsOn` has passed, or an expired timing equal to the stored one fails
  its operation with `Schedule timing has no future occurrence` before anything
  is written or cut over. An update without a timing keeps the rules above, so a
  Schedule whose timing runs out by itself still becomes `done`; an agent ends a
  Schedule by disabling or deleting it.
- **Echoes.** Every create, update, enable and disable result echoes the
  Schedule with up to three next occurrences, fewer when its timing runs out
  sooner, and `[]` when it is disabled or `done`. A delete result is exactly
  `{operation, ok, id, deleted}`. Every absolute time (echoes, `next`, history
  `due`, `claimed` and `ended`) is `formatScheduleInstant` in the Schedule's
  stored zone. The 500-character bound applies to delivery and history reasons
  only, not to an operation's validation error.

The tool description must say that Schedules are for wall-clock times and
`Monitor` is for conditions, and that a prompt must stand on its own: after
compaction the session that wrote it may no longer know why ("check CI for PR
#382 in pandeck; merge if green", not "check it").

## Web

- **Schedules page** (`/schedules`, a nav item): name, target (for a new-session
  target the line "New session · {agent | persona display name} · {Project}{ ·
  Task-N}"), timing, next occurrence, last occurrence with its session, creator,
  on/off, delete, the Done filter and Pause all. Active and Done are exclusive
  filters: a disabled Schedule that is not `done` stays under Active and shows
  Off. While paused the page shows the note "Paused. No new occurrences are
  claimed: due times are recorded as missed and do not catch up on resume. An
  occurrence already claimed, including one that fell due just before pausing,
  may still be delivered."
- **Needs-attention count** on the nav item: the literal number of Schedules
  whose last occurrence `failed`, `done` and disabled ones included. There is no
  acknowledge action; deleting the Schedule or a later last occurrence clears
  it.
- **Detail** (`/schedules/:id`): editable prompt, timing and target, the
  new-session runtime, the next three occurrences, history (the 50 newest). The
  zone is read-only and shown by name ("Time zone"); every instant the detail
  shows names it through `formatScheduleInstant`. A new-session Schedule gets a
  Target section (Agent, Project, Task) and a Runtime section instead of the
  session picker, and no kind switch:
  - Agent offers the server's personas minus developer, then the agent
    definitions whose persona is not developer. Project is required. Task offers
    "No Task", the chosen Project's open Tasks, and the Schedule's current Task
    whatever its state, so a done or archived Task stays shown and selected.
    This open-only list is a presentation choice: the server still accepts any
    existing Task of the Project. Picking another Project clears the Task.
  - The Runtime section is the shared `RuntimeEditor` (`components/common/`),
    also the spawn card's model and effort controls. Its model list offers
    Automatic first, then each account's models: an Automatic pick drops a pin,
    an account's model pins it. For a definition target an unset field shows
    "Agent default ({value})" marked "from {agent}", a set one "set here", plus
    "not in {agent}'s models" when the definition does not list it, and "Use
    agent default" clears it (the model with its pin). A selected model no
    account offers stays shown by its stored id, never offered. A list still
    loading says so rather than "No models available"; a failed read shows on
    the section with Retry. The list arrives as one `LoadState` whose data is
    the app's account-model array; Retry is a separate callback.
  - D11 shows exactly what is saved: definition → definition and persona →
    persona keep the runtime and its pin, persona → definition resets every
    field to the agent default, and definition → persona shows what a
    target-only save would store, without a pin. That runtime comes from
    `GET /api/schedules/{id}/retarget-runtime?agentType=&projectId=[&taskId=]`
    (`ScheduleRetargetRuntimeResponse`; 400 for a malformed scope, 422 with the
    save's refusal text), which runs the save's own derivation and runnability
    check under the stored enterprise requirement and writes nothing. The page
    reads it keyed by Schedule, scope, `updatedAtMs` and requirement, reads it
    again when the agent library or the account models change, shows Loading or
    the refusal with Retry, and keeps Save disabled until the answer is ready.
    Save sends `newSessionTarget` only when the agent, Project or Task changed
    and `runtime` only when the user edited it, except definition → persona: its
    Save always sends the runtime shown, the user's edit or else the ready
    answer, with its pin or none (Automatic), even when Runtime was not touched
    (user decision 2026-11-29). The server checks it as any explicit runtime
    (model offered, effort supported, enterprise requirement, pin) and refuses
    one no longer valid rather than deriving another, so a configuration change
    between the read and the write never stores a model the user did not see.
    The page then shows the persisted target from the saved Schedule, never the
    preview.
  - Refusals, the developer-target refusal and the stale-kind refusal included,
    render on the page as "Couldn't save: {reason}", keeping the draft.
- **Schedule change card** (`components/ScheduleChangeApprovalBody.tsx`, inside
  `ApprovalCard`): one region per row, named by the Schedule, with its operation
  (Create, Change, Switch on, Switch off, Delete), its target (the new-session
  line, or the target session's title; "Deleted session" when it is gone) and
  its next three occurrences. An update lists each field it sets, plus each
  edited one, as Name, Prompt, Timing or Target with the old value struck and
  the new one beside it. While the card is pending, create and update rows edit
  the prompt, the timing (`ScheduleTimingFields` with ids namespaced per row)
  and, for a new-session target, the runtime through the same `RuntimeEditor`; a
  new-session row always shows one runtime line (model · effort · account,
  "Automatic" without a pin), "Requires enterprise" shows when the card's source
  requires it. Nothing edits kind, Agent, Project or Task, and no row is
  skipped. A definition's default and listed models come from the agent library,
  so clearing an override shows the real default and a newly picked model is
  judged against the definition; until the library holds the definition, the
  row's `runtimePreview` stands in for the fields it did not override. Approve
  sends `ScheduleChangeResolutionEdits` with only the groups the user set: an
  untouched card sends none, a timing carries no zone, and a runtime is the
  whole replacement. Edits survive a refused approval, which keeps the card
  pending with its reason. Once resolved the card is read-only: each written
  Schedule's name links to its detail, and a row's own failure shows verbatim in
  that row.
  - In a chat (main pane or side panel) the card gets the app's model-list read
    as a `LoadState` with its retry, the agent library, Project names and the
    Schedule opener through `SessionChatHost` → `MessageList` →
    `AssistantMessage`. `MessageList` hands these only to a row that draws a
    Schedule change card, and the Project names are keyed on their content, so a
    new list redraws that row alone and an unchanged one redraws nothing.
  - A chat on screen that draws a card with a new-session target, pending or
    resolved, reports it to the app (`SessionChat`'s
    `onScheduleChangeCardShown`; a hidden panel tab reports nothing). While any
    does, the main connection holds `projects` and `agents`
    (`scheduleChangeCardVisible` in `lib/broadcastTopics.ts`): the target line
    names the Project, and the runtime preview does not carry the definition's
    defaults or model list. An other-session target holds neither.
- **Session inspector:** the session's Schedules with an on/off switch each. A
  session a Schedule started leads its Details with "Started by Schedule
  {name}", the name linked to the detail (the Schedule's id when no summary is
  held). Its source is the session state's `startedBySchedule: { scheduleId }`,
  read from the `scheduled_by` link on every state build and never stored on the
  session row; `SessionListItem` does not carry it. The line reads "Started by
  Schedule {name} · interrupted" only when the occurrence whose `sessionId` is
  this session is `failed` with exactly the interrupted-start reason. That
  occurrence is the Schedule's `lastOccurrence` when it names this session;
  otherwise the inspector holds the Schedule's history read open, shared with an
  open detail page (the last holder to close it drops it). No interrupted flag
  is stored or sent; any other failure, or no matching occurrence, keeps the
  plain line.
- **Session header:** a chip with the next occurrence of the earliest enabled
  repeating Schedule targeting the session, linked to its detail; a `once`, a
  disabled or a `done` Schedule shows none.
- **Transcript:** a scheduled prompt's row is titled "⏰ Scheduled prompt",
  linked to `/schedules/<origin.scheduleId>` from the origin alone, so it links
  even once the Schedule is deleted (the detail then shows not found).
- There is no create button and no "Send later" in the composer: Schedules are
  created through agents.
- Occurrences notify nothing of their own; the Sessions inbox signals as for any
  turn.

## Schedule wake

On a Coder workspace in [gateway client mode](workers.md#client-mode), Pandeck
publishes the next enabled Schedule's due instant or clears it when Pause all is
on or nothing is due. It publishes after the local clock's boot tick, on a
change to the next due and when the link reconnects. User and agent Schedules
follow the same rules without an extra permission. Nothing about the prompt,
target, recurrence or Watch travels with the instant. Watches never wake a
stopped workspace automatically.

The gateway aims to queue a start five minutes before that instant. It can try
late after edge downtime. Neither the lead nor a queued build guarantees the
workspace will be ready on time. Pandeck's local clock still owns
[late and missed occurrences](#late-and-missed), including its normal grace
window at boot. The gateway makes at most one attempt for the remembered
instant, without retry on failure or replay after an ambiguous result. A vault
locked at fire blocks that attempt. See
[Coder setup and binding](coder-workspaces.md#schedule-wake-and-automatic-stop).

A manual stop or removal of the app slug does not cancel a due already saved on
the gateway. To clear it, use **Pause all** or disable/delete the last active
Schedule while Pandeck and the link are up. The client must still have its app
slug to publish the clear, so do this before removing it. Revoking the client on
the gateway is the alternative if it cannot reconnect. Pause all still lets
already claimed work finish.

Check the Schedule wake line under the pause control. When unavailable it may
say the gateway saved the current setting despite the problem, or that the
setting isn't confirmed. A saved setting can be a due instant or a clear. An
unconfirmed setting is not proof that the old due is gone. Last-wake failures or
uncertainty appear there when known. When the enabled feature is working and has
no last-wake problem, the page shows no wake warning. Check the edge log and
Coder if a build's result is uncertain.

Only an unattended scheduled start is eligible to stop. Pandeck waits until its
due time has arrived, there are no claimed occurrences, and no enabled Schedule
is due within ten minutes unless Pause all is on. Then it needs five continuous
minutes without [instance activity](coder-activity.md#what-counts-as-work). The
startup lead does not count. A turn, active background job, monitor or unexpired
active Watch can reset or prevent the countdown. A failed activity read or lost
release receipt also breaks it.

A trusted pointer press (`pointerdown`) or key press (`keydown`) in Pandeck, or
a run-starting command such as a prompt or approval, cancels automatic stop for
that startup. Reconnect, restored navigation, merely reading and wheel scrolling
do not do this by themselves. If real input arrives during the browser's resume
check, Pandeck reports it before sending held navigation when the same socket
answers. The input is not replayed on a replacement socket. If the socket is
unavailable or the report fails to send, the next real input can still count.
Pandeck does not look for SSH or IDE users. An interaction after the edge
dispatches a stop cannot undo it.

## Sync and storage

A new domain on state-change events from the start (`state-sync.md`): topic
`schedules`, summary upserts and deletes with revisions, digest resubscribe.
History is a request/response read, outside the live projection. The web always
subscribes; the inspector section and the header badge filter that state, so
`SessionListItem` gets no new field.

Tables `schedules` (definition, `next_due_at_ms`, `revision`),
`schedule_occurrences` and `schedule_pause` (Pause all, one row). Settings,
through the registry: grace window (60 minutes), cardless limit (10), Pause all.
Pause all is a registry field of the Schedules section, but the schedule store
keeps its value: the settings file holds only the other two, and the section
projects `paused` from the store.

Schedule wake status is a separate `scheduleWake` message, replayed to new
browser connections. It is not a `schedules` topic snapshot. The edge stores its
binding, due and attempt state in
[`schedule-wakes.json`](workers.md#schedule-wake-protocol).

A Coder client keeps one boolean in the private file
`DATA_DIR/schedule-wake-attendance.json`. On the first deliberate interaction it
vetoes release for this process and marks the bit pending before notifying the
gateway, even if the link is down or draining. An unreadable file counts as
pending. A new process with a pending bit sends `scheduleWake.attended` before
its first `scheduleWake.set`. A valid reply from the current connection clears
only the saved bit: `applied: true` means the edge saved the veto;
`applied: false` means there was no scheduled or in-flight start to mark. A
missing or invalid reply leaves the bit pending. Storage errors are logged and
do not block local Schedules; the current process still declines release.

Once the edge has pinned the first post-start boot, no later Pandeck process can
release that build. Before the pin, the local pending bit protects interaction
across restart. A manual run that received input but shut down or drained before
the gateway acknowledged it can therefore leave the next scheduled build to
normal Coder policy. A valid acknowledgement never rearms automatic stop in the
current process.

The user's commands each carry a `requestId`. `updateSchedule` and
`setScheduleEnabled` answer their own connection with ONE authoritative
`scheduleSaved {item, revision, requestId}` before `mutationSettled`, a no-op
on/off included; `deleteSchedule` settles through `mutationSettled`, and the
tombstone event follows. A refusal is an error naming the Schedule (target
`{type: "schedule", id}`) and never settles. On a new-session Schedule,
`updateSchedule` also takes `newSessionTarget` (persona or definition, Project,
Task; never a kind) and `runtime`, which replaces the whole runtime and may pin
an account. It validates them first, which awaits; then, on the re-read
Schedule, it re-validates once if the enterprise requirement rose meanwhile, and
checks and writes in one synchronous step. The user's edit never captures or
clears the requirement. `setSchedulesPaused` writes `schedules.paused` alone, as
a path-addressed save merged into the current Schedules section when the save
runs (in gateway client mode, after any save queued ahead of it), so a grace
window or limit saved meanwhile survives and is never sent to the gateway, and
settles only once that save has completed; a failed save is an error stamped
with the request alone, since a `{type: "schedule"}` target without an id names
the list failure. `getScheduleHistory` answers `scheduleHistory` with the 50
newest occurrences and the Schedule's revision, read in one step; `items: null`
once the Schedule is gone, `error` for a failed read. The detail page's one HTTP
read, `GET /api/schedules/{id}/retarget-runtime` behind the `/api/` token and
origin gate (`answerScheduleRetargetRuntime`), answers the definition → persona
runtime a target-only save would store (Web, D11); no WebSocket message carries
it.

### Implemented so far

Phase 1 lands in two pull requests ([Task-1502](pa://task/1502), then
[Task-1503](pa://task/1503)). Agents create Schedules for existing sessions
through the tools; there is no UI, card, grant, link or new-session target yet.

- `app/shared/schedules.ts`: the model and `nextOccurrencesAfter`.
- Migration `0108_schedule_pause.sql`: Pause all as one row with no seed. SQLite
  is its only source: the first read creates the row unpaused, and the settings
  file is never read for it. A `schedules.paused` key left in the file by an
  earlier build of this branch is ignored and dropped by the next save of the
  section.
- Migration `0107_schedules.sql`. A Schedule's target is an open union
  (`target_kind`, with `target_session_id` for an existing session), so the
  new-session target adds columns rather than a table rebuild. The zone lives in
  the timing; an occurrence freezes its own copy with the prompt, name and
  target.
- `app/server/src/db/scheduleStore.ts`. Every public write is one transaction
  that moves the revision of each Schedule it touched, occurrence changes
  included. `claimDue` settles one Schedule's due times up to now in one
  transaction: it claims the latest when the stored Pause all is off and it is
  within the grace window, records the others `missed`, supersedes an earlier
  claim and advances `next_due_at_ms`; the unique `(schedule_id, due_at_ms)`
  makes a repeat insert nothing. `setPaused` is the Pause all switch (Late and
  missed). `onClaimed` tells listeners about each claim, a switch's included,
  once and only after it committed; when the topic hand-off throws after commit,
  the listeners still hear the committed claims before the error throws.
  Settling, superseding and withdrawing move only a row still `claimed`, so a
  repeated or late settle changes nothing. A delete removes the history and
  leaves a tombstone with the delete's revision; the maintenance sweep marks
  `done` a Schedule whose timing ran out while disabled, prunes history, deletes
  Schedules 30 days after `done` and Schedules whose target session was deleted,
  and purges tombstones after 30 days.
- The `schedules` topic (`app/server/src/schedules/scheduleTopic.ts`): every
  write stamps through a change set, a live Schedule (`done` included) is a
  member, a tombstone leaves as a delete at its delete's revision. Every web
  connection holds it and diffs a digest on resubscribe.
- The `schedules` Settings section, rendered from its three registry fields. A
  save with `paused` writes the file first, then switches Pause all through
  `setPaused`; reading the settings opens the database, since `paused` comes
  from it.
- The schedule clock (`app/server/src/schedules/scheduleClock.ts`), started
  after the boot's delivery recoveries and stopped at shutdown. It claims due
  occurrences with the grace window from the settings (the store applies Pause
  all), and runs the maintenance sweep on its own deadline. While started it
  hears every claim through `onClaimed`, its own and a Pause all switch's, and
  runs its `claimed` hook once per claim with the target from the occurrence's
  frozen copy. The hook is a wake, not a durable event: a claim committed while
  the clock is stopped stays owed and is not replayed at start. It wakes the
  scheduled prompts lane for that target.
- Deleting a session deletes the Schedules that target it; the boot sweep
  catches those whose target was deleted while the server was down.

- The scheduled prompts lane and its recovery
  (`app/server/src/schedules/scheduledPrompts.ts`, the lane in
  `sessionDeliveryLanes.ts`), as "Delivering into an existing session" and
  "Admission and crash safety" describe. Each turn admits one occurrence, the
  oldest first. The model-only header line collapses and trims the name's
  whitespace and gives the due time in the occurrence's frozen zone; the durable
  transcript entry holds the raw prompt with `origin: { kind: "schedule", … }`.
  Boot recovery runs after the peer-prompt recovery offers and before the clock
  starts.
- The `schedule` origin on the durable transcript entry (its label and link
  arrive with Phase 2, below).
- A failed `schedules` snapshot or digest read answers its own collection error
  (`Failed to list Schedules: …`, target `{type: "schedule"}`) and later topics
  still answer; the page, the browser and the detail render it in place with
  Retry. The detail is its home on a phone or behind a shut or other sidebar:
  unanswered, it shows the failure instead of Loading; holding the summary, it
  keeps it and shows the failure above it.
- The agent tools (`app/server/src/tools/schedules/`), as "Agent tools"
  describes, for existing-session near targets only.

Phase 2 ([Task-1500](pa://task/1500)): the page, the detail, the inspector
section, the header chip, the transcript label and their state:

- The user's commands (`app/server/src/schedules/scheduleUserCommands.ts`) and
  their messages, as "Who may change what" and "Sync and storage" describe. The
  store's `setEnabled` takes the new controller and moves it in the same
  transaction as the switch, or alone when the enabled state stays.
- `pa://schedule/<id>` links, routed to `/schedules/<id>` and resolved to the
  Schedule's name.
- `scheduleTimingFutureError` in `app/shared/schedules.ts`: the one
  future-occurrence rule the tools, the user's commands and the editor share.
- The web state (`useAssistant`, `lib/schedules.ts`). The replica applies
  `scheduleList` and `stateEvents`; `stateEventRevisions.schedules` is defined
  only once this client applied an answer, which is what "answered" means for
  the empty state. Each user operation is a tracked mutation keyed
  `<id>:update`, `<id>:enabled`, `<id>:delete` or `schedules:pause`, and
  `scheduleAttempts` keeps what the latest write per key asked for, which Try
  again repeats. An edit, an on/off and a delete apply optimistically; nothing
  is undone by inverse. A refusal, a timeout or a disconnect recovers the
  touched rows authoritatively with `getStateItems` (Pause all with
  `requestSettings`), and `scheduleSaved` replaces the row with the server's.
  Two calls in the same tick, before React re-renders, can both send; the
  surfaces disable the control while its write is pending.
- The detail sends only the fields that differ from what the server holds now. A
  save's success clears from the draft only the fields it sent whose draft value
  is still the one sent; a field edited while the save was pending stays in the
  draft and goes with the next Save. A refusal puts the sent fields back under
  any newer edit. The fields stay editable while a save is pending.
- An invalid changed timing shows its reason under the timing fields, described
  on the fieldset (`aria-describedby`), and Save stays off. The reason is the
  user's wording of the shared rule it breaks (`scheduleTimingProblem`, worded
  by `scheduleTimingReason` in the detail and the change approval card), never
  the agent-facing `scheduleTimingError` text, or the approved no-future text
  from `scheduleTimingFutureError`. An unchanged timing is not checked, so an
  expired `once` Schedule can still save a prompt-only edit. A cleared Day of
  month stays empty and shows that reason; it is never day 0.
- A changed prompt that is empty or only whitespace keeps Save off and marks the
  prompt field invalid (`aria-invalid`), with no reason text, as the other
  required-text editors do; the server refuses it too.
- Try again after a refused save passes the same guards as Save: it is offered
  only while Save could send, and it sends the current draft.
- The page's Last cell shows the last occurrence's due time and state, and under
  them the session that occurrence went to, linked, whatever the Schedule
  targets now: "Deleted session", unlinked, once it is deleted, and nothing for
  an occurrence that reached no session.
- History reads are per open detail. A Schedule's revision moving past the one
  the held history answered (from `scheduleList`, a `stateDigest` without
  catch-up, or a recovery `stateItems`) asks again; a failed read holds its
  barrier up to the revision it was sent for, so it never loops.
- Failures stay on their surface. A refusal stamped with a Schedules request id
  carries that write's control key, and it is kept only while a mounted surface
  claims that key (`FailureHomes.controls`); otherwise it is announced, even
  while a staged first send is claiming untargeted errors. The open detail
  claims its Schedule's id for object failures. Each surface (the phone page,
  the wide page, the detail, the inspector section) reports its own claimed keys
  and the shell claims their union, so two surfaces mounted at once neither
  replace nor drop each other's claim. The Inspector never shows a session
  beside a Schedules route: it inspects the main-pane object, and with no
  Schedule inspector it stays empty there (`routeInspectsSession`). A claim
  needs the control ON SCREEN, not merely mounted: the shell frames that keep
  content mounted while hidden (the right panel, its tabs, and a phone's main
  pane under the expanded dock's sheet, a screen or an overlay) say so through
  `useOnScreen` (`components/shell/onScreen.tsx`), and a surface hidden that way
  claims and owns nothing, exactly as if it had closed. So a Save or no-answer
  outcome landing while a phone's detail is covered is announced, and uncovering
  it while the write is pending adopts it. The detail's draft is its own whether
  covered or not: a save it saw pending still updates the draft when it settles.
  A delete dialog is portaled above any cover and keeps its claim.
- A surface owns a write's outcome once it sent that write, or once it saw it
  pending, at mount included (`useScheduleOutcomes`). It claims exactly the keys
  it owns or sees pending and renders an outcome only for an owned key, so a
  page or detail reopened before a refusal lands shows it in place, with Try
  again repeating the attempt, and a refusal that lands while no surface is open
  is announced. A refusal that landed before a surface mounted is not shown
  again there. The delete dialog closes with its page; a refusal after that is
  announced.
- The routes `/schedules` and `/schedules/:id`, and a Schedules section in the
  primary nav with its own browser. `/schedules` is a section index route. On a
  wide layout the sidebar keeps the minimal browser of active Schedules beside
  the page. On a phone the browser screen IS the full page (responsive rows, the
  Active/Done filter, Pause all, each row's switch and delete), so nothing is
  reachable only behind an inert pane; a detail is an ordinary phone screen. The
  nav slot carries the needs-attention count, the one count the bar shows: over
  the icon of an icon-only slot, after the label wherever the label shows.
- Each row's switch is named by the Schedule's name and the "On" column, and its
  delete by "Delete Schedule" and the name; the Active/Done filter is named
  "Schedules".
- The target picker lists live sessions and, on first open, the archived ones
  (`loadArchivedSessions`); a failed archived read shows its error with Retry
  instead of an empty group. The Personal Assistant is never offered, and the
  current target stays listed, titled through its `pa://session` link, when no
  list holds it.
- The session inspector's Schedules section
  (`components/schedules/SessionSchedulesSection.tsx`), shown only when the
  session has Schedules (`schedulesForSession`). Each row links its name to the
  detail and carries the same `<id>:enabled` write as the page, its switch named
  by the Schedule's name, under the same ownership rule: a refusal shows
  "Couldn't save: {reason}" with Try again on the surface that owns the write.
  While the list is unanswered or failed the section is absent; the collection
  error lives on the page, the browser and the detail. The section claims only
  while it is on screen: with the panel shut, the Inspector behind another tab,
  a phone's dock not expanded, or the section folded (which unmounts its rows),
  it claims nothing, so a refusal is announced and is not shown again when it
  reappears; reappearing while a write is pending adopts it.
- The session header chip (`components/schedules/ScheduleHeaderChip.tsx`,
  `nextRepeatingForSession`), beside the title and outside its links: the due
  label from `md` up, the icon alone on a phone, and at every width the
  accessible label and tooltip "Next scheduled prompt: {instant with zone} ·
  {name}". The shell derives it from the replica; `SessionListItem` carries
  nothing.
- The transcript label: the prompt row's collapsed title is the link, through
  the host's stable `onOpenSchedule`; a modified click is left to the browser.
  The assistant reply's origin badge shows the same text unlinked.

Phase 3 ([Task-1501](pa://task/1501)), in progress:

- The new-session target in the shared model (`ScheduleNewSessionTarget` in
  `app/shared/schedules.ts`): a persona other than `developer`, or an agent
  definition, a Project, an optional Task, and runtime overrides, each field set
  only when chosen. `scheduleTargetShapeError` checks the shape of either kind,
  refusing a developer persona with the shared refusal text;
  `formatScheduleDate` gives the date of a new session's title.
- Migration `0109_schedule_new_session.sql`: the new-session target's columns on
  `schedules` and `schedule_occurrences` (persona, agent, Project, Task, and the
  runtime overrides as JSON), the sealed `requires_enterprise` flag on both, and
  an occurrence's `previous_session_id`. Existing rows read as existing-session
  targets. A claim freezes the target, its overrides and the requirement into
  the occurrence. Deleting a session deletes only the Schedules that target it
  as an existing session.
- The enterprise requirement is sealed: `schedule_manage` reads the calling
  session's requirement once per call, before any row, and ORs it into every
  create and every prompt or target change. No write clears it, a user edit or a
  target change included.
- A claimed new-session occurrence freezes `previous_session_id`: the session
  the newest earlier `started` occurrence of the same Schedule started. Failed
  and missed occurrences are skipped. Migration `0110_schedule_last_started.sql`
  keeps that session and its due time on the Schedule
  (`last_started_session_id`, `last_started_due_at_ms`), moved forward whenever
  an occurrence ends `started`, so pruning history never loses it; existing
  Schedules are backfilled from their retained history. A claim first ends the
  earlier `claimed` occurrence it supersedes, by its admission evidence, and
  only then freezes the link, so an opening admitted just before is the one
  linked.
- The store records the session a new-session occurrence started
  (`attachOccurrenceSession`, only while it is `claimed`, never replacing
  another session). Before that, a `session —scheduled_by→ schedule` link whose
  metadata names the occurrence identifies it (`linkedSessionForOccurrence`).
  Admission evidence that ends an attempted new-session occurrence settles it
  `started`, not `delivered`.
- The owed queries match a new-session opening by its started session, but only
  for a caller that holds that opening in its process
  (`schedules/scheduledOpenings.ts`).
- The clock's claim of a new-session occurrence starts its session in that
  process (`startScheduledSession`, `schedules/scheduledSessions.ts`): resolve
  the persona or agent, runtime and account (`schedules/scheduledRuntime.ts`),
  Project and Task; create the session with its row and `scheduled_by` link in
  one transaction; initialize it once (Project, Task links, compaction window);
  check the Project and Task again once initialization's last await is done,
  then attach it and owe its opening to the scheduled prompts lane with nothing
  awaited in between. No step is retried. The lane checks the transcript before
  every send of an opening, adds the Project and Task context and the
  previous-session link, checks the Project and Task once more in the opening's
  final synchronous `admit` (`scheduledContextGone`, shared with the start), so
  the lane's acquisition and the turn door's awaits are covered too, and sends a
  pinned account's opening with the turn door's `exact` account policy
  (`session/runtimePrompt.ts`).
- Boot settles every `claimed` new-session occurrence from its transcript alone,
  as "Recovery" says, and never opens, offers or re-creates its session.
- Deleting a session removes its `scheduled_by` link
  (`scheduleStore.unlinkDeletedSession`); the Schedule and its history stay.
- The session state's `startedBySchedule` (`app/server/src/sessionState.ts`,
  through `scheduleStore.scheduleIdForSession`) names the Schedule from that
  link, and the web inspector derives its back-link and `· interrupted` from it
  (`components/schedules/ScheduleBacklink.tsx`, `scheduleBacklinkOf` in
  `lib/schedules.ts`). The history read is held per surface
  (`openScheduleHistory`/`closeScheduleHistory` count holders).
- No tool or card creates a new-session Schedule yet.
- The `scheduleChange` card's wire shape (`ScheduleChangeApprovalBody` and
  `ScheduleChangeResolutionEdits`, `app/shared/protocol.ts`). Each row seals its
  `authority` (`card` or `grant`); an update lists the fields it sets in
  `changes`, so a field it sets counts as a change even when `after` repeats the
  stored value. Edits carry only a prompt, a zone-less timing and a whole
  runtime per row, checked for shape at the wire. At execution, an update that
  writes a target fails alone with the stale-kind refusal if the live target
  kind differs from the sealed `before` kind. A runtime edit whose target kind
  changes before approval leaves the card pending with the same refusal. An
  explicitly authored kind change still works when the live kind matches
  `before`; this is not a blanket compare-and-swap. `approvalGrantKeys` gives
  `schedule` only for a card whose rows are all grant rows, so a card-always row
  is never covered and its card offers no "Approve for session". The `schedule`
  grant is listed with its agreed label and coverage. The web card renders its
  rows (Web, "Schedule change card"), in chat too, where the transcript hands it
  the model-list state, agent library, Project names and Schedule opener and the
  card on screen holds the `projects` and `agents` topics.
- `settleApprovedRuntime` (`app/server/src/approvedRuntime.ts`), extracted from
  the spawn card's approve-time check, proves an approved account, model and
  effort on exactly that account: enabled, enterprise when required, serving the
  provider and still offering the model. The spawn card clamps the effort down
  as before; the schedule card's `prepare` will refuse an effort the model
  cannot run.
- `classifyScheduleOperation` (`schedules/scheduleAuthority.ts`) answers the
  authority table's first matching row (`card`, `cardless` or `grant`) from the
  stored Schedule and spawn ownership at each call; `schedule_manage` shares its
  near-target check (`isNearTarget`) but does not route through it yet.

## Phases

1. **Engine** ([Task-1499](pa://task/1499)), in two pull requests:
   - [Task-1502](pa://task/1502): model and `nextOccurrencesAfter` with DST
     tests, migration, store, the `schedules` topic wired into the web state
     engine without visible surfaces (a protocol change lands across shared,
     server and web together, root `CLAUDE.md`), the Settings section, the
     schedule clock with Pause all and retention. Inert.
   - [Task-1503](pa://task/1503): the scheduled prompts lane with crash
     recovery, the `schedule` origin with a plain "Scheduled prompt" label, and
     the tools for near targets.
2. **UI** ([Task-1500](pa://task/1500)): Schedules page, detail editor,
   inspector, header badge, transcript label, needs-attention badge.
3. **New sessions and the card** ([Task-1501](pa://task/1501)): new-session
   target, `scheduleChange` card and `schedule` grant, other-session targets,
   previous-occurrence link.

## Deferred

- Repeats more often than daily.
- Placeholders, attachments and `/skill` commands in prompts.
- Creating Schedules in the UI, and "Send later" in the composer.
- An overlap check between occurrences.
- A time zone that follows the user's profile.
- A failure signal beyond the needs-attention badge.
- Resuming an interrupted new-session start.
