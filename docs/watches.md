# Session Watches

A Jira Watch checks for new comments on one issue and prompts the existing
session when it finds a match. Open a session's inspector and choose **Watches →
Add Watch**. The inspector shows the last check, newest batch of matches, errors
and delivery status. It also lets you pause, resume or remove a Watch. All
Watches across sessions are on the Watches page; see
[Managing Watches](#managing-watches). There is no agent tool or new-session
target in this version.

## Which comments match

- **Start now** uses Jira's creation time. Comments at or before the server time
  when you ask to create the Watch don't count. This assumes the server and Jira
  clocks agree.
- To include replies that arrived between posting and setting up the Watch,
  enter the ID of the comment you posted. Jira must return that comment on the
  selected issue. The Watch starts strictly after its creation time and numeric
  ID, even if other replies are already present.
- An optional author account ID must match exactly. A Watch never matches the
  connected Jira account's own comments or comments whose author Jira doesn't
  identify. This prevents a comment posted by Pandeck's Jira integration from
  waking the Watch that prompted it. Jira writes through unrelated identities
  aren't covered by this rule.
- Comments on closed issues count. Edits and repeated reads don't create a new
  event. For comments with the same creation timestamp, numeric comment ID
  breaks ties.
- **On the first match** takes the oldest matching comment and never takes
  another, even if delivery is interrupted. **On new matches** coalesces one
  scan's matches into a single turn; the count covers the batch, and links and
  excerpts cover the newest three. While a batch waits for delivery, the Watch
  keeps its place and looks for further comments after the batch settles.

## Checks and authority

The server checks independently of Schedules or open sessions. Healthy Watches
check every three minutes, with a short dispatch tick. Watches due together on
the same Jira issue normally share a read when their site, connection mode and
account match. A tick has up to four concurrent scans and a shared two-minute
deadline. Errors back off up to an hour. An HTTP 429 also pauses new scans on
the integration for at least five minutes.

Watches use the enabled Jira integration, without falling back between local and
gateway credentials. Creation resolves the issue to its stable Jira ID and binds
the Watch to that Jira site, mode and account. A replacement credential for the
same account works. A different site, mode or account doesn't inherit existing
Watches. The server checks current settings before each new read, again when
queued or retried gateway requests are sent, and before saving or admitting a
result. Requests already sent may finish. The credential gateway checks the
exact credential it uses before each Watch comment read; see
[Jira API forwarding](workers.md#credential-echo).

Jira exposes offset pages, not an event stream. The Watch reads newest first as
far back as its cursor, verifies page shape, totals, order and unique comment
IDs, and rechecks the head on a multi-page scan. A read failure, visible page
shift or timeout leaves all cursors unchanged. At the 100-page limit, a verified
scan can still serve Watches whose cursors are strictly newer than the oldest
comment read. Older cursors and cursors at that timestamp stay put and report an
error. A backlog beyond that limit needs a nearer starting comment or a new
Watch.

If a shared scan in the first wave hits the tick deadline, older cursors back
off and check separately until they complete a scan. The newest cursors stay due
and read again from the first page. Cursors at the same timestamp can still
share a scan. Groups that didn't start, or ran out of time after starting late
in the tick, stay due without a failure. No partial result from an expired tick
is reused.

Jira cannot report comments deleted or hidden before a check, nor give a
consistent snapshot during every possible concurrent visibility change. The
Watch doesn't infer such events.

A Watch stores its definition and a cursor, the most recent batch's ID, count
and up to three locators, one delivery outcome, and the history described under
[Managing Watches](#managing-watches). It keeps no credentials, external comment
bodies or author names. There are limits of 20 Watches per session and 200 per
server, including ended Watches until removed.

## Pending, paused and interrupted delivery

A match and its new cursor commit together. The Watch events delivery lane
starts a new turn through the same admission path as other automatic prompts. It
never steers or sends on the user's behalf. An owed human queue, busy session,
Stop, or an unavailable target can leave a match pending. An active, unexpired
Watch keeps a settled session out of [automatic archive](session-retention.md),
even while a match is pending. You can still archive the session yourself.
Restoring an archived session allows its pending match to run; the Watch never
unarchives it. Checks can continue against Jira while the session is archived.
Deleting the session removes its Watches.

Pausing stops checking and holds unadmitted delivery. Resuming catches up from
the existing cursor, including comments posted during the pause. Removing a
Watch drops its pending batch. Expiry ends checks and drops any unadmitted
batch, even when paused. Pause, removal or expiry cannot take back a turn
already added to chat. They fence stale asynchronous checks and offers at the
final admission check.

The configured prompt and its Watch provenance appear in chat, with links to the
Jira comments. The runtime receives bounded, marked untrusted excerpts
separately as model context, not as instructions or authority. An excerpt
reflects what's visible when delivery starts and can differ from the original
comment. The app-owned chat log keeps the configured prompt and locators, not
the excerpts. Normal tool rules, approvals and unread handling apply.

A durable attempt marker precedes admission. If the server restarts during
delivery, it reads the session log by the batch's stable request ID. A confirmed
append isn't sent again; interrupted bookkeeping is shown in the inspector. A
confirmed absence can retry if the Watch still permits it. An unreadable or
uncertain log never causes an automatic replay. A stopped or failed turn that
already reached chat stays visible and isn't rerun for that batch.

## Managing Watches

The **Watches** page (`/watches`) lists every Watch the user can see, across
sessions, as Current (active and paused) or Ended (completed and expired).
Watches with a failing check or a stuck delivery sort first. Each row shows the
issue, a link to its session, the run setting, state, last check and errors,
with pause or resume and remove. The page belongs to the Schedules section: the
Schedules browser has an **All Watches** row and the Schedules page header a
**Watches** link, which is how a phone reaches it. While a session has an active
Watch, its header shows a Watch chip that links to that Watch, or to the page
when there are several.

A Watch's detail (`/watches/:id`) shows its status, session, the fixed source
(issue, author filter, starting point), its settings and its history. The
inspector rows link each name to that detail.

- **Editing.** The name, prompt, run setting and expiry can change. The issue,
  author filter and starting point can't; watching something else needs a new
  Watch from the session. The form edits against a saved baseline: settings and
  the one version they belong to, from a single detail read and never from the
  list summary. The form keeps the user's raw input for each field they touched,
  whitespace included, and compares it with the baseline as the server
  normalizes it (names collapse inner whitespace, both trim), so only real
  changes are dirty or sent. An edit carries the version its changes were
  started from, and the server refuses a stale one with a message to review the
  current settings; the form keeps the changes and offers **Discard and
  reload**. It never moves them onto someone else's newer version by itself. An
  applied edit is answered with `watchSaved` and the version it saved (unchanged
  for a no-op) before it settles. The form remembers what each save sent and the
  baseline it was sent against. When the save applies, a field left as sent
  drops out and a field changed since, even back to its old value, stays as the
  next change against the saved version, whichever of the detail and the
  acknowledgement arrives first. Until the detail catches up, the baseline is
  the one the save was sent against plus what it sent, so further saves build on
  it even if the re-read fails. A detail answer never replaces a newer version
  with an older one. When a newer version from elsewhere arrives, a touched
  field that was no change takes that version's value. A received `watchSaved`
  confirms the edit even if the connection drops before settlement. A timeout or
  disconnect without that reply leaves the save unconfirmed, not refused. The
  form keeps the draft, including fields changed back while waiting. It doesn't
  infer success from a detail read or retry the edit. A delayed `watchSaved` can
  still confirm the same request. Otherwise, **Review saved settings** reads and
  shows the saved values without throwing away the draft. **Keep draft**
  explicitly uses the reviewed version for the next save; **Back to draft**
  returns without choosing that version. Only a separate **Save changes** sends
  another write, still subject to the version check and the pending and ended
  locks.
- **Pending matches.** While a match is waiting for or in delivery, the prompt
  and run setting are locked and the server refuses changes to them, so a match
  is never delivered with a different prompt than the one it matched under. The
  name and expiry can still change. If the match arrives mid-edit, the locked
  fields show their saved values; an unsaved change to them is kept, not sent,
  and the page says so until the match is delivered.
- **Ended Watches** can only be removed; their fields show the saved settings.
- **Failures.** A refused pause, resume, edit or remove shows where it was made
  only while that surface still draws it: a page row filtered away or gone, an
  inspector row while its Watches section is folded, a closed detail or a closed
  create dialog doesn't claim it, and the shell announces it in a toast naming
  the Watch. The create dialog's fields lock while its create is pending.
- **History** keeps the newest 20 match batches per Watch, each with its time,
  count, up to three comment links and latest delivery outcome. No bodies or
  author names. Removing a Watch drops its history.

Pause, resume, edit and remove work from any connection for a Watch whose
session the user can see, archived sessions included, without opening the
session and without a Jira call, so they also work while the Jira integration is
off. Creation still requires the session to be open, as above.

Watches travel as the `watches` [state topic](state-sync.md), held by every
connection. Its items are summaries: no prompt, author filter or starting point.
The prompt, source and history are a per-Watch read the browser makes only while
a detail is open, and repeats when that Watch's revision moves or the connection
returns. A failed list snapshot shows on the list with **Retry**, which
resubscribes however often it fails. A removed Watch, or one whose session is
deleted, leaves a tombstone with its definition, cursor and history cleared, so
other clients see the delete; the server purges tombstones after 30 days.
