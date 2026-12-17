# Session Watches

A Jira Watch checks for new comments on one issue and prompts the existing
session when it finds a match. Open a session's inspector and choose **Watches →
Add Watch**. The inspector shows the last check, newest batch of matches, errors
and delivery status. It also lets you pause, resume or remove a Watch. There is
no agent tool, new-session target or all-Watches page in this version.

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
and up to three locators, and one delivery outcome. It keeps no credentials,
external comment bodies or author names. There are limits of 20 Watches per
session and 200 per server, including ended Watches until removed. The browser
only requests and receives the list for its viewed session.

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
