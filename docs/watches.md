# Session Watches

A Watch checks an exact Jira issue, Slack thread, GitHub pull request, GitHub
commit, GitHub issue, GitHub Actions run, GitHub Actions workflow or Gmail
thread and prompts the existing session when it finds a match. To add a Watch,
open a session's inspector and choose **Watches → Add Watch**, then pick Jira
issue comments, Slack thread replies, GitHub pull request state, GitHub CI
outcome, GitHub pull request reviews, GitHub review discussion replies, GitHub
review discussion resolution, GitHub pull request comments, a GitHub issue being
closed or reopened, GitHub issue comments, GitHub review requests in one
repository, one GitHub Actions run finishing, the runs of one GitHub Actions
workflow finishing or new messages in one Gmail thread. The inspector shows the
last check, newest batch of matches, errors and delivery status. It also lets
you pause, resume or remove a Watch. All Watches across sessions are on the
Watches page; see [Managing Watches](#managing-watches). Agents can
[propose Watches](#agent-tools) for existing sessions. Watches never create
sessions.

## Which Jira comments match

- **Start now** uses Jira's creation time. Comments at or before the server time
  when you ask to create the Watch don't count. This assumes the server and Jira
  clocks agree.
- To include replies that arrived between posting and setting up the Watch,
  enter the ID of the comment you posted, or use the posted comment's
  [Watch for replies](#watch-for-replies). Jira must return that comment on the
  selected issue. The Watch starts strictly after its creation time and numeric
  ID, even if other replies are already present.
- An optional author, [chosen by name](#choosing-an-author) or entered as an
  account ID, must match that account ID exactly. A Watch never matches the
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

## Slack thread replies

Slack Watches bind the exact conversation and root timestamp to the connected
personal Slack account (workspace, user and credential source). A new token for
that same account and source can work on the next check; a different account or
source cannot take over. The
[Slack read adapter](slack.md#internal-slack-watch-reads) checks the binding
before fetching a page and again before a check or delivery can take effect.
Local and gateway credentials never substitute for each other. A Slack Watch
uses the same inspector, management controls and [agent tools](#agent-tools) as
Jira.

To add one, choose **Slack thread replies** in the create form and enter exact
IDs: the conversation ID (`C…`, `G…` or a DM's `D…`) and the root message's
timestamp, both from Slack's **Copy link** on the thread's first message. The
link's `p1717426730000100` is the timestamp `1717426730.000100`. The form and
server refuse links, names, lower case and timestamps without six fractional
digits rather than guess. An optional member ID (`U…` or `W…`) filters replies;
the connected account's own ID is refused because its replies never match.
Switching sources keeps separate Jira and Slack drafts, including each filter
and start. The name, prompt, run setting and expiry are shared. Before saving,
the server connects to the enabled Slack account and reads the exact root once.
A missing root, a reply given as the root, or an account, workspace or
credential change before the save refuses the create. Like Jira, only the open
session can create it on that connection. The thread, user filter and start are
fixed afterwards. Nothing is posted to Slack, and there is no shortcut after
sending a Slack message.

**New replies only** starts at the server clock when the create is requested, or
when an agent's card runs, never earlier than the root. **Include existing
replies** starts at the root, so replies already in the thread can prompt the
session as soon as the checks catch up to them. The cursor and reply IDs keep
Slack's six fractional digits. A new human reply still counts if it was edited
before the check. It counts only at its original timestamp, never at the edit
time. The root, previously seen timestamps, edit notices, hidden messages, bots,
the connected account's own messages and replies without a known user do not
count. An optional exact Slack user ID filters replies. Once takes the earliest
match. Continuous keeps the batch count and links to the newest three. The
definition, cursor, batch and history hold no Slack message bodies or private
file URLs.

Due Watches with the same authority and thread can share a scan, even with
different user filters. A check follows Slack cursors through an entire fixed
time window, including pages with no new replies. The upper bound limits the
query; it is not evidence that Slack time has advanced. Only a complete scan can
advance a Watch's saved cursor or queue a match. Once stops at its first match.
Otherwise the cursor advances to the newest Slack timestamp returned, even if
that row did not match, and stays put if no newer row was returned. A shared
scan cannot move a newer Watch's cursor backward.

A failed shared scan splits different cursor depths on retry so a deep backlog
does not keep a newer Watch from checking. If Slack rate-limits a continuation,
the next scan can use a smaller fixed upper timestamp. If that prefix comes back
empty, the next check tries the full current window. If that check fails, the
Watch resumes the narrower search where it left off at its next eligible check.
Each attempt starts at the oldest saved cursor in the group and must prove
completion before it can move any cursor. The fallback upper bound is a retry
hint, not proof of coverage. Slack's paging cursors and partial results never
survive an attempt. Slack scans run separately from Jira, with at most two at a
time, six groups per dispatch, 60 seconds per group and 64 pages per scan. A
scan that cannot finish leaves a visible error and does not move the cursor.

A reply can still count after an empty check whose query already covered its
timestamp, as long as it is newer than the Watch's saved cursor. Slack offers no
transactional snapshot. The Watch cannot recover replies it never saw at or
behind a newer timestamp it has already saved, or infer the contents of a reply
that Slack hides or deletes before the Watch can read it.

Only delivery reads text, from at most the newest matched reply, even for a
burst. If that reply is gone or no longer visible, the turn can use the typed
reply links without an excerpt, after rechecking the Slack connection. Other
read or authority failures leave delivery pending. Polls, deliveries and root
reads share an authority-scoped `conversations.replies` cooldown that survives
restart. The cooldown stops new reads but does not invalidate a complete result
already in flight. After any rate limit, the authority uses restricted pacing
through the cooldown and for an hour afterward. Polling and delivery still space
successful starts within each lane three minutes apart. At an opening, the lane
that did not last use the slot gets first refusal when it has due work. A read
that fails after the cooldown reopens also passes first refusal, so an unhealthy
resource cannot keep taking openings. A rate limit before the next reopening
does not switch the order. The order comes from the saved spacing times, so it
survives restart and does not depend on which identity check finishes first.
Root reads and scan continuations obey the shared cooldown, not the lane's start
spacing.

The oldest waiting scan group gets the next polling attempt. A check that starts
goes behind groups already waiting, even if an edit or cancellation prevents
saving the result. If a cooldown or a competing lane closes the slot before the
scan reads, the group keeps its place.

For delivery, the next batch on a paced account is the one waiting longest since
it matched or last used a read opportunity, whichever came later. This order
applies across sessions and when there is no poll due. Only the batch that
reached Slack can move to the back of the order. A 429 that arrives after
another batch used the opening still delays retries, but does not cost the
refused batch its place. The Watch stores the current batch's last-use time. A
failed excerpt stays pending and can be retried without holding up other batches
or sending an unverified excerpt.

The regular session scheduler controls admission. If it doesn't reach the Watch
offer for a session, the next offer looks past all batches for that session.
This temporary session order carries across openings, so an expired offer or a
competing poll doesn't send delivery back to the same declined session. A
session that reaches the Watch lane again after Resume or an idle edge can
return to the ordinary batch order. Declines never change a batch's saved read
age.

A declined pass releases its offer, and delivery cannot hold off polling in that
opening for more than three minutes. A paused or held target cannot keep a
checking sibling out. Other accounts can still use the remaining workers.
Neither lane sleeps through a cooldown. App logs keep the configured prompt and
locators, not the excerpt, which is marked as untrusted model context.

## GitHub pull request state

A GitHub Watch waits for one event on one GitHub.com pull request: the lifecycle
events **Merged**, **Closed without merging** or **Reopened**, or the change
events **Head commit changed** or **Merge conflict**
([Head changes and conflicts](#head-changes-and-conflicts)). To add one, choose
**GitHub pull request state** in the create form and enter the base repository
as exactly `owner/repo` and the pull request number. Links are refused rather
than taken apart. The form keeps its own draft beside the Jira and Slack ones.
Each check uses the narrow lifecycle read in
[Lifecycle reads](pull-requests.md#lifecycle-reads): a fresh `GET /user` that
proves the account, then one `GET /repos/{owner}/{repo}/pulls/{number}`. It
keeps only the state (open, closed without merging or merged) and, for a change
event, the head commit and conflict verdict of that same answer. Titles, bodies,
authors and links are never read into the Watch.

Creation needs Settings → GitHub enabled and takes `githubConfigForRepo`'s route
for the repository with no fallback: the local PAT, the gateway's App user
config, or the gateway's PAT-request config. The last is a request lane, not
proof of which credential the edge used
([The personal access token on the gateway](github.md#the-personal-access-token-on-the-gateway)).
The Watch binds that route, the proven numeric account ID and the pull request's
node ID on the server. A renamed login for the same account ID still works, and
so does a rotated token for it. Another route or account, or a pull request
whose node ID changed, never inherits the Watch: its checks fail with a fixed
message and back off, and the Watch keeps its state. Summaries, tools and cards
show none of the binding. With GitHub disabled, no Watch read is sent.

The Watch saves the last state a check verified, and only a change between two
checks counts:

- **Closed without merging** matches open to closed without a merge.
- **Reopened** matches closed without merging back to open, so it counts only
  after a check has seen the pull request closed.
- **Merged** matches open or closed to merged.

An unchanged state never matches. A merge ends every GitHub Watch on that pull
request: one waiting for it completes once its delivery settles, any other
completes at the check that saw the merge and says the merge ended it. Once and
Continuous apply otherwise, so a Continuous Watch can match each close or each
reopen. Creating a Watch on a pull request that has already merged is refused,
except a **Merged** Watch that includes the current state.

**Changes from now** records the state seen at creation, or at execution for an
approved create. **Include its current state**, offered only for **Merged** and
**Closed without merging**, also matches at creation when the pull request is
already merged or closed without merging, and that match is marked "when
created". An approval pins the route, account and node ID it resolved, not the
state: execution reads the pull request again and starts from what it sees then.
An approval missing that pin fails rather than adopting whatever pull request
the number names now.

Healthy GitHub Watches check about every five minutes. Watches due together on
the same route, account, repository, number and node ID share one account proof
and one pull request read. A tick serves up to six such groups, two at a time,
within a two-minute deadline; the rest stay due for the next tick without a
failure. A gateway request waiting in its queue or for a busy retry leaves only
while a Watch still needs it: the account proof while any group waiting for it
is still on that route and has a current Watch, a pull request's first read
while its own group does. A read stopped this way records nothing, and a later
group on the route proves the account anew. Errors keep the saved state and back
off up to an hour. A throttled answer stops every GitHub Watch read, checks and
deliveries alike, until the deadline GitHub named, else for 15 minutes, even if
the Watch that asked was edited, paused, removed or expired while its read was
out. While the route's REST core budget is below the 500-request reserve that
pull request cards also keep, reads wait until the window resets, without
counting as a failure. A GraphQL read waits the same way while the route's
separate GraphQL budget is below 500 points; neither budget holds the other's
reads, and an unknown budget holds nothing. That shared cooldown lives in memory
and does not survive a restart. The Watches whose read was throttled also save
the deadline as their next check, or as the retry time of the match they were
delivering, and keep it through an edit, pause, resume or restart; a Watch that
was removed or ended meanwhile stays that way.

Polling sees snapshots, not events. A change undone between checks, while the
Watch is paused or waiting on a delivery, or while the server is down isn't
seen: a close and reopen in between looks unchanged, and a close followed by a
merge is a merge. Resuming rechecks the account, not the pull request, and an
approved resume fails if GitHub is turned off or its connection changes before
the Watch is enabled; the next check compares with the saved state.

Delivery proves the account again with `GET /user` and reads nothing else. It
waits while the route is throttled, under the reserve or answering as another
account. The turn's marked untrusted context says which change a check saw and
when, not the pull request's current state, and grants no authority over the
pull request. A head change also names the previous and new head commit with
links and says nothing about who pushed; a conflict names the head it was
confirmed on. Before connecting, delivery refuses a saved match whose event,
commits or saved progress don't agree, or that carries a field a check never
writes. Summaries, details and `watch_read` show a head change or conflict match
only as a check of that Watch writes it, rebuilt from its pull request, event
and full commits and dropping any other field. A saved match those facts can't
rebuild is left out: the summary keeps its delivery state, history keeps its
other entries, and the stored match stays as it was. Only those two Watches show
a head change or conflict match.

### Head changes and conflicts

**Head commit changed** and **Merge conflict** Watch an open pull request. They
start only from now: the head commit and conflict verdict at creation, or at
execution for an approved create, are the starting point, and an include-current
start is refused in the form, the server and the agent tool. A pull request that
is closed or merged is refused; one whose conflict check GitHub is still
computing (`mergeable: null`) is refused with a retryable message; an answer
without a valid head, or for a conflict without conflict evidence, fails with a
fixed message. They add no request: the check's single pull request read
supplies both, and a CI confirmation read is never used for them.

- **Head commit changed** saves the head commit. A check seeing any other head
  matches and moves the saved head, so a push, a force-push back to an earlier
  commit and a rebase all count; several pushes between checks count once, a
  push undone between checks isn't seen, and who pushed isn't known. An answer
  without a valid head fails the check and keeps the saved head.
- **Merge conflict** needs two checks in a row to see `mergeable: false` on the
  same head commit and base branch (`base.sha` may move). The first is only a
  suspicion; `null` drops it without changing anything else, `true` clears it,
  and a different head or base branch starts a new one. The confirming check
  matches and remembers the head. That conflict must clear (`true`) before
  another can match, even after a push. A conflict already showing at creation
  counts as one that must clear first. A confirmed conflict arrives about five
  to ten minutes after GitHub first reports it.

A close or merge ends both at the check that sees it, without a match, and the
Watch says which ended it; a match already owed is still delivered. A Watch
whose saved progress is unreadable fails its checks with a message to create a
new Watch, never guesses a baseline and never counts as merged; a check that
sees the pull request closed or merged still ends it.

## GitHub CI outcome

A CI Watch waits for one CI outcome on GitHub.com: **First failure**, **All
checks finished** or **All checks passed**. It either follows an open pull
request's head, wherever later pushes move it, or stays on one commit. To add
one, choose **GitHub CI outcome** in the create form, enter the repository as
exactly `owner/repo`, then pick **Follow a pull request** with its number or
**This commit** with the full 40-character SHA. A branch, tag, short SHA or link
is refused on its field before any request; the SHA is lowercased. Only the
chosen target is sent, so a number typed before switching to a commit never
travels. Source, outcome, target and start can't be edited later.

Each check reads the commit's CI evidence
([CI evidence reads](pull-requests.md#ci-evidence-reads)): the latest check runs
and the combined status, one page each, never workflow runs, jobs, branch
protection or merge readiness. That gives one outcome:

| Outcome | Meaning                                     |
| ------- | ------------------------------------------- |
| none    | no check runs or statuses yet               |
| pending | something still runs and nothing failed     |
| failing | something failed while something still runs |
| failure | everything finished and something failed    |
| success | everything finished and nothing failed      |

Skipped and neutral checks count as passed; cancelled, timed out, action
required, startup failure and stale ones, and a failed or errored status, as
failed. **First failure** holds at failing or failure, **All checks finished**
at failure or success, **All checks passed** at success. A missing, truncated,
contradictory or paged answer is an error, never an empty or green outcome.

The Watch saves the commit and outcome of the last verified check. A check
matches when the outcome holds now and the commit changed, or it didn't hold at
the saved check, or, for **All checks finished**, the finished outcome changed
(failure after a rerun turns green, or the reverse). So **First failure** fires
once per failure and not again when the remaining checks finish, and a new head
that fails again matches again. Once and Continuous apply as usual. The match
and its marked untrusted context name the full commit, the outcome, whether all
checks had finished, the check time and, when following, the pull request.

**Follow a pull request** needs an open pull request; creating one on a closed
or merged pull request is refused, and the form suggests watching a commit
instead. Each check reads the pull request first, through the same lifecycle
read as a pull request state Watch. A merge or close ends the Watch without a
match and says which one. An open pull request with no readable head is an
error. When the head's outcome matches, the pull request is read once more: if
it is still open at the same head the match is saved; if it closed or merged
meanwhile, every CI Watch following it in that check ends, matching or not,
except one edited, paused, removed or expired during that read, which sees the
pull request at its next check; if the head moved the match is dropped, the
saved commit and outcome stay, and the new head is checked at the next ordinary
check. A nonmatching check sends no second read. **This commit** never reads a
pull request and never ends by itself.

**Outcomes from now** records the commit and outcome seen at creation, or at
execution for an approved create. **Include the current outcome** also matches
at creation when the current outcome already holds, and that match is marked
"when created". Creation reads the pull request (when following), then the CI
evidence, then the pull request again, and refuses when it closed or moved in
between. Creation, binding and failures follow the pull request state Watch: it
binds the route, the proven account ID, the repository's numeric ID and, when
following, the pull request's node ID on the server. A check whose CI evidence
names another repository ID, or whose pull request has another node ID, fails
with a fixed message and keeps the saved state. An approval pins the same, never
the head or the outcome: execution starts from what it reads then.

CI Watches share the pull request state Watches' polling: about every five
minutes, six groups per tick, two at a time, within the two-minute deadline, the
same backoff, throttle hold and budget reserve. A followed pull request is one
group with every pull request state Watch on it; each pinned commit is its own
group. Within a tick one account proof serves every group on the route, and one
check-runs and status pair serves every Watch on the same commit, whether it
follows a pull request or pins that commit. A pull request group sends one
`GET /user`, one pull request read, one pair per head and, only on a match, one
confirmation read. A Watch that fails, is throttled or is paused while its read
is out keeps its saved commit and outcome.

Polling sees snapshots, not events. An outcome that comes and goes between
checks, during a pause or delivery, or while the server is down isn't seen; a
check registered after a read is not in it; a rerun ending in the same outcome
looks unchanged; and the two requests are not one atomic snapshot. A pull
request that merged before a check ends a following Watch even if its last head
went green meanwhile. Resuming rechecks the account and compares the next check
with the saved commit and outcome. Delivery proves the account again and reads
nothing else; a match saved at one head is delivered as that head, even after
later pushes. A CI Watch never merges, reruns or changes anything, and its
context grants no such authority.

## GitHub pull request reviews

A review Watch prompts the session when another account submits a review on one
open GitHub.com pull request. To add one, choose **GitHub pull request reviews**
in the create form, enter the repository as exactly `owner/repo` and the pull
request number, and pick an event:

| Event             | Matches a new review that is                               |
| ----------------- | ---------------------------------------------------------- |
| Review submitted  | an approval, a change request, or a comment with a summary |
| Approval received | an approval                                                |
| Changes requested | a change request                                           |

The start is always now: reviews already on the pull request never match.
Creation, and execution of an approved create, proves the account, reads the
pull request (it must be open), reads the complete review list with each full
page confirmed, then reads the pull request again and refuses when it closed or
was replaced in between. Every submitted review in that list, by anyone, is the
Watch's baseline. A review submitted between an agent's proposal and its
approval is in the baseline too. Source, event, pull request and start can't be
edited later. A create with any other field, a repository link or an unsafe
number is refused before any read. Right before each request leaves, including
after a gateway queue wait and before a busy retry, creation rechecks that the
user's connection still has the session open, or that the approval is still
executing under its grant for the same target, and that the expiry hasn't
passed. The first failed check stops creation: nothing more is sent and no Watch
is written.

Each check reads the complete review list
([Review evidence reads](pull-requests.md#review-evidence-reads)). The Watch
keeps the set of submitted review IDs it has seen, at most 999. A review matches
only the first time a check sees its ID, judged as it is then:

- It must be by a proven account other than the connected one. Your own reviews
  and reviews without a known author never match. No bot names are guessed.
- An approval or change request counts even without text. A comment counts only
  with a nonblank summary: an inline-only review is a thread reply, not a
  review, so watch that thread separately.
- A review first seen dismissed doesn't match. A known review that is later
  edited, dismissed or shown again never matches again. Distinct reviews by one
  reviewer each count.

Every newly seen ID joins the set, matching or not. A check never relies on
review IDs, page order or clocks being monotonic, so a review with a lower ID
that appears late still matches. Matches go in submission order, then by ID.
Once takes the earliest and ends. Continuous saves one batch per check with the
full count and the newest three reviews. A list over 999 reviews, or one that
would push the set over 999, fails the Watch with a fixed message; the set is
never trimmed to fit. A corrupt saved set fails only that Watch, without a read,
and is never treated as empty. So does a Watch whose saved source, account
binding or pull request node ID isn't exactly what creation wrote: it gets no
read of its own and owes nothing new, and its delivery and an agent's resume are
refused, never run under whichever account or pull request is current.

A merged or closed pull request still gets one final review check, with every
full page confirmed. Without a match the Watch ends and says the final check
found no match. With a match the Watch stays owed, even when Continuous, and
ends when that delivery settles, including after a restart. A failed final check
keeps the set and retries; a pull request that reopens before a successful final
check is followed as usual. A completed Watch never polls again; a reopened pull
request needs a new Watch. Nothing is inferred from the current head or from
whether an approval enabled the merge.

The match and its marked untrusted context name each review's ID, link
(`…/pull/N#pullrequestreview-ID`), the verdict when first seen and its
submission time, plus the total count, the check time and, after the final
check, whether the pull request had merged or closed. No review text, reviewer,
current state or other upstream data is stored, shown or sent to the model, and
the context grants no authority to merge, reply or resolve. Delivery proves the
account again and reads nothing else. Before that, the saved batch must be
exactly what a check wrote: only its generated ID, count, check time and
reviews, times a date can hold, and a count and reviews the saved set can
account for. Otherwise it stays owed as it is, with no read and no turn. The
summary and history show only what they can rebuild from a batch's own facts,
never compared with today's set. History takes a batch's facts only from the
check that found it. Later saves of that batch (delivery, retry, pause, restart,
expiry) update only its delivery outcome, and only while the batch still equals
what the check recorded. Evidence that delivery refuses never rewrites, adds or
evicts a history entry.

Review Watches share the pull request group's polling with state, head change,
conflict and followed CI Watches: one `GET /user` per route, one pull request
read per group, then the CI reads, then one review list for every due review
Watch in the group, judged by that first pull request read. A single-page group
costs three reads plus any CI work; a list of `p` pages costs `p` reads, at most
`2p - 1` on the final check. Creation costs four reads for one page, an agent's
proposal two, each delivery attempt one. A CI read that fails fails only the CI
Watches, and a review read that fails only the review Watches. A close first
seen only by a CI confirmation waits for the next review check. No review page
is sent once no Watch still needs it, nor for an owed or idle Watch. The same
interval, backoff, throttle hold and budget reserve apply.

Polling sees snapshots, not events. A review hidden until later can appear new;
a review removed, dismissed or changed before a check first sees it, or one
visible only after the final check, can be missed; and pages are not one atomic
snapshot.

## GitHub review discussion replies

A review discussion Watch prompts the session when another account replies to
one inline review discussion on an open GitHub.com pull request. To add one,
choose **GitHub review discussion replies** in the create form and paste the
link of the discussion's original inline comment, exactly
`https://github.com/owner/repo/pull/N#discussion_rID` (surrounding spaces are
trimmed). Any other link, a path or query, a number with a leading zero, a pull
request number over 12 digits or an ID beyond a safe integer is refused before
any read. The form sends only the repository, pull request number and comment
ID; there is no author filter, event or shortcut. The start is always now:
replies already in the discussion never match.

Only direct replies to that original comment count: comments elsewhere on the
pull request, general pull request comments, submitted reviews and resolving or
reopening the discussion never match. A link to a reply is refused, never
replaced by the comment it replies to, so paste the original comment's link.

Creation, and execution of an approved create, proves the account, reads the
pull request (it must be open), reads the complete inline comment list with each
full page confirmed
([Review comment evidence reads](pull-requests.md#review-comment-evidence-reads)),
then reads the pull request again and refuses when it closed or was replaced in
between. The requested comment must be on that list as a top-level comment;
every direct reply to it, by anyone, is the Watch's baseline, including one
posted between an agent's proposal and its approval. An agent's proposal reads
only the account and the pull request, so its card shows the comment as
requested; the comment is checked when the create executes. A single-page create
costs four reads, a proposal two. The same send-time rechecks as a review create
apply: the first failed check stops creation, nothing more is sent and no Watch
is written. Source, pull request, comment and start can't be edited later.

The Watch keeps the set of direct reply IDs it has seen, at most 999, never
trimmed and never a highest ID. A reply matches only the first time a check sees
its ID under the original comment, and only when a proven account other than the
connected one wrote it, by numeric account ID. Your own replies and replies
without a known author never match, but every newly seen reply joins the set
either way, so an edit, a removal and a later reappearance never match again. A
lower ID that appears late still matches. Matches go by creation time, then ID.
Once takes the earliest and ends; Continuous saves one batch per check with the
full count and the newest three replies.

Each check reads the complete inline comment list. A list over 999 comments
fails with its own size message; a discussion whose seen replies would pass 999
fails with a different one. If the list shows the original comment as a reply,
or a reply the Watch saw under another comment, the Watch fails and asks for a
new Watch, keeping its set. An original comment that is no longer listed, such
as a deleted one, is no contradiction: replies naming its ID still count. A
corrupt saved set, or a saved source, account binding, pull request node ID,
name, prompt reaction, frequency or expiry other than exactly what creation or
an edit wrote, fails only that Watch before grouping, so it takes no group slot
and sends no request, and is never treated as empty. A saved expiry other than a
whole epoch-ms instant is no deadline: it never ends that Watch, shows it as
expired or stops another Watch's check, delivery or read. Its delivery is
refused, and an agent's resume is refused before its account proof, also when
the saved state changed after the proposal; a valid owed final match still
resumes. No card edits such a Watch, but it can still be paused and removed.
Summaries, details, `watch_read` and cards show only its valid locator fields
and settings as rebuilt scalars; a damaged field shows as empty (`""`, `0`,
Once, no expiry) and names or links nothing.

A merged or closed pull request gets one final check with every full page
confirmed. Without a match the Watch ends and says the final check found no new
reply. With a match it stays owed, even when Continuous, and ends when that
delivery settles, including after a restart. A failed final check keeps the set
and retries; a pull request that reopens before then is followed as usual.

The match and its marked untrusted context name the repository, pull request,
original comment, its link, the total count, the check time and, after the final
check, whether the pull request had merged or closed, plus each reply's ID, link
(`…/pull/N#discussion_rID`) and creation time. No comment text, author, path,
diff or other upstream data is stored, shown or sent to the model, and the
context grants no authority to reply, resolve or merge. Delivery proves the
account again and reads nothing else. The saved batch must be exactly what a
check wrote, with replies the saved set holds; otherwise it stays owed with no
read and no turn, with its reason and a retry an interval later, and is set
aside before its ID, match time or prompt is used, so another Watch's batch in
the same session still delivers. A damaged batch left delivering at a restart
names no session log entry: it stays as stored, neither settled nor replayed,
owes no turn and never stops the recovery of other Watches. A chat turn links
its replies only when the origin is a batch exactly as a check writes it: one
discussion, one to three unique replies oldest first and a count they cover.
Summary, history and delivery outcome follow the review Watch rules above.

Discussion Watches share the pull request group's polling: one `GET /user` per
route, one pull request read per group, then CI and review reads, then one
inline comment list per group, shared by every due discussion Watch on that pull
request whatever comment it follows. A single-page group with lifecycle,
discussion Watches on two comments costs three reads. A failed comment read
fails only the discussion Watches; no page is sent once none of them still needs
it, nor for an owed or idle Watch, and no model runs on a check without a match.

Polling sees snapshots, not events. A reply removed before a check first sees
it, or visible only after the final check, can be missed, a reply's creation
time is not when it became visible, and pages are not one atomic snapshot.

## GitHub review discussion resolution

A discussion resolution Watch prompts the session when a check sees one inline
review discussion on an open GitHub.com pull request resolved after a check saw
it unresolved. To add one, choose **GitHub review discussion resolution** in the
create form and paste the original inline comment's link, exactly as for
[review discussion replies](#github-review-discussion-replies); the pull request
number must also fit GraphQL's `Int` (at most 2,147,483,647). The form keeps its
own draft, separate from the replies form. The start is always now and there is
no event, author filter or shortcut.

Anyone may resolve it, the connected account included; GitHub's answer doesn't
say who or when, and the Watch never claims either. Creation, and execution of
an approved create, proves the account, reads the pull request (it must be
open), finds the review thread the original comment opens by reading every
thread of the pull request
([Review discussion resolution reads](pull-requests.md#review-discussion-resolution-reads)),
reads that thread's state and reads the pull request again, refusing one closed
or replaced in between. A pull request with more than 1,000 discussions is
refused, as is a reply's or unlisted comment's link: a reply's parent is never
adopted. The state read is the baseline. A discussion already resolved then
never matches until a check sees it reopened, including one resolved between an
agent's proposal and its approval. A proposal reads only the account and the
pull request, so its card shows the comment as requested. A create with up to
100 discussions costs five reads, a proposal two; the same send-time rechecks as
a reply create apply, and no Watch is written when one fails. The Watch keeps
the thread's node ID and the last state it saw, both private; source, pull
request, comment and start can't be edited later.

Each check reads only that thread's state. A match is a check seeing it resolved
after the previous successful check saw it unresolved. A check seeing it
reopened rearms the Watch silently. Once ends after its first match is
delivered; Continuous matches again after each observed reopen. A failed read
keeps the saved state and retries with the usual backoff. A discussion GitHub no
longer shows, deleted or out of the account's sight, fails that Watch and
retries; it never ends it or counts as resolved. A merged or closed pull request
gets one final read: without a match the Watch ends and says so; with one it
stays owed and ends when that delivery settles, including after a restart. A
failed final read retries, and a pull request that reopens before then is
followed as usual. A saved Watch other than exactly what creation, a check or a
delivery writes is damaged: its source, binding, thread ID or state, a missing
or null progress, and any progress field (check time, error, failure count,
retry deadline, end reason, batch or delivery status, a status missing on a
batch) count alike. So do fields that are each valid but that no writer
combines. A pending match belongs only to an active or paused Watch, and a
delivering one also to an expired Watch, whose attempt was already under way. A
completed Watch owes nothing. An owed match never carries a failed check's count
or reason: the check that matched cleared both, and none runs until the match
settles. A delivery's own retry and detail are separate. An expired status
belongs only to an expired Watch. A retry deadline belongs only to a match that
is owed or expired. An end reason belongs only to a Watch completed by a final
check without a match, with nothing owed or closing. A settled match on a live
Watch is normal, whatever its frequency. A damaged Watch is skipped before
grouping, with nothing read, sent, delivered or settled, and is never treated as
unresolved. No automatic write rewrites or replaces it, not even a check that
ran while it was damaged; only its next check moves to the longest backoff.
Expiry, pause, delete, and the user's resume and expiry edits still work and
keep the progress as stored. History records nothing from a damaged state,
including when expiry or a pause changes only the Watch's state around it. An
agent's update is refused at proposal and again at execution. An agent's resume
may be proposed, but its execution is refused before the account proof. An owed
batch whose saved state isn't resolved is never delivered. Projections are
rebuilt from checked scalars only, never the thread ID or state. A damaged Watch
shows a fixed reason as its check error. It also shows that reason as its
delivery detail while it claims a match is owed, when that status is whole
enough to show. Status text that names the Watch's thread or pull request node
ID is dropped wherever a status is shown or recorded: in the summary, in an
outcome written to history and when a stored history entry is shown. The stored
entry itself is left as it is.

The match and its marked untrusted context name the repository, pull request,
original comment, its link, the check time and, after the final check, whether
the pull request had merged or closed. They say a check saw the discussion
resolved after an earlier check saw it unresolved: not who resolved it, when,
whether it was reopened since, or its current state, and they grant no authority
to reply, resolve, reopen or merge. No comment text, author, thread ID or GitHub
text is stored, shown or sent to the model. Delivery proves the account again,
reads nothing else and checks that the saved state is unchanged after that
proof. Each send of that proof, also after a gateway queue wait or before a busy
retry, needs the batch still owed and the session free to start it; otherwise
the attempt yields unsent and the batch stays owed as stored. Damaged batches,
recovery, history and chat links follow the reply Watch rules; a chat turn links
the original comment only for a batch exactly as a check writes it.

Resolution Watches share the pull request group's polling: after the shared
account proof and pull request read, one GraphQL node read per distinct thread,
shared by every due Watch on it, in any session, read one after another. Two
sessions on one discussion, a second discussion and a lifecycle Watch cost four
requests per check. A group reads at most six threads per tick, oldest due
first; the rest stay due and untouched for the next tick, costing nothing extra.
A refusal about one thread fails only its Watches. A throttle fails the thread
being read and stops the rest, which keep their state and wait for the shared
cooldown; an unsent hold is recorded on every thread it stopped. Every read also
keeps the route's GraphQL budget above its reserve. No read is sent for a
paused, owed, edited or removed Watch, and no model runs on a check without a
match.

Polling samples a state about every five minutes, not events: a discussion
resolved and reopened between checks, or while paused, is missed, and the pull
request read and the thread read are not one atomic snapshot.

## GitHub pull request comments

A pull request comment Watch prompts the session when a check sees new general
comments on an open GitHub.com pull request: entries of the conversation
timeline, never inline review comments, review summaries or edits. To add one,
choose **GitHub pull request comments** in the create form, enter the repository
as `owner/repo` and the pull request number (at most GraphQL's `Int`), and pick
**Whose comments count**. No filter is assumed; the three choices are explicit:

- **Everyone** counts every new comment, the connected account's own and
  comments whose author GitHub no longer shows included. A reply posted for this
  Watch, by the user or an agent, makes a Continuous Watch match again.
- **Bots** counts only authors GitHub itself types as `Bot` (GitHub Apps and
  similar), never an account by its name.
- **One user** asks for a GitHub username, which the form trims, drops one
  leading `@` from and otherwise sends as typed. Creation looks it up once and
  keeps the account ID it names; it must not be the connected account. A later
  rename still matches that account, and a new owner of the name doesn't. The
  name is never looked up again, also not on resume.

The start is always now. Creation, and execution of an approved create, proves
the account, reads the pull request (it must be open), for one user looks the
username up, reads the complete comment list
([General comment evidence reads](pull-requests.md#general-comment-evidence-reads))
and reads the pull request again, refusing one closed or replaced in between.
Every comment that list shows, whoever wrote it, is seen and never matches,
including one posted between an agent's proposal and its approval. A pull
request with more than 1,000 comments is refused. A proposal reads only the
account, the pull request and, for one user, the username, never a comment; its
card pins the route, account, pull request node ID and that user's account ID on
the server, and execution accepts only them: a username that names another
account by then fails the card before the list is read. The proposal itself
rechecks its caller (not archived, not in Plan mode), the target session, the
expiry and cancellation right before each of its reads leaves, including after a
gateway queue wait and before a busy retry, and again after its last read: a
proposal its caller can no longer make sends nothing more and makes no card. One
create slot and a 45-second deadline cover every read, with the same send-time
rechecks as a reply create; no Watch is written when one fails. Source, pull
request, filter, username and start can't be edited later.

Each check reads the complete list once more. A match is any comment ID the
Watch hasn't seen whose author the filter counts; every listed ID joins the seen
set, matched or not, and stays there. A comment created later with a lower ID
still counts. Matches are ordered by creation time, then ID: Once takes the
earliest, counts one and ends after its delivery; Continuous delivers each
check's batch once, with the full count and the newest three comments. A Watch
keeps at most 1,000 seen IDs and never evicts one: a check that would pass that
fails the Watch with its own text, keeps the cursor and asks for a new Watch. A
failed read keeps the cursor and retries with the usual backoff. A merged or
closed pull request gets one final list: without a match the Watch ends and says
so; with one it stays owed, closing, and ends when that delivery settles,
including after a restart. A pull request that reopens before then is followed
as usual. Damaged saved state follows the
[resolution Watch rules](#github-review-discussion-resolution): its definition,
filter, pins, seen set, batch or any progress field other than exactly what
creation, a check or a delivery writes is skipped before grouping and never
read, delivered, settled or rewritten; history keeps the newest 20 entries. The
last match, owed or already settled, names only comments the seen set holds and
counts no more than it holds, since the check that matched them saw them all; a
seen set that contradicts it is damaged, because the next check would count
those comments again. Only an owed match must fit the frequency of today: a
settled Continuous batch stays valid after an edit to Once. Unlike a resolution
Watch, an agent's resume of a damaged comment Watch is refused at the proposal,
so no card is made, and again at execution before and after its account proof;
pause and removal still work.

The match and its marked untrusted context name the repository, pull request,
total count, check time, each kept comment's ID, creation time and link
(`…/pull/N#issuecomment-ID`, built locally) and, after the final check, whether
the pull request had merged or closed. They never name the filter, username,
author, account or node ID, carry no comment text and grant no authority to
reply, review or merge. Delivery proves the account again, reads no comment or
username, and admits each batch once (`watch:<batch ID>`). Summaries and
`watch_read` lists show only the repository and pull request; the filter and
username appear only in the detail, the create and approval cards, as entered.

A comment Watch's status shows only fixed server text, whatever its username,
account or pull request. A check error shows exactly as a check writes it, such
as a permission refusal or either 1,000-comment limit; any other saved text,
which no check of this kind writes, shows as the generic read failure, so a
failed check never looks healthy. A delivery detail shows, and is recorded in
history, only when it is exactly a reason a delivery or its recovery writes; any
other detail is dropped and its status kept, in the summary, in an outcome
written to history (a pause included) and when a stored entry is shown. The
saved progress and stored entry themselves are left as they are.

Comment Watches share the pull request group's polling: after the shared account
proof and pull request read, one list read serves every due comment Watch on
that pull request, whatever its filter and session. Three filters and a
lifecycle Watch on one pull request cost three requests per check, with no
username read. Demand is checked before each page: once no Watch still needs the
list, no further page leaves and nothing is committed.

## GitHub issue state

An issue Watch prompts the session when a check sees one GitHub.com issue
**Closed** or **Reopened**. To add one, choose **GitHub issue closed or
reopened** in the create form, enter the repository as exactly `owner/repo` and
the issue number (at most GraphQL's `Int`), and pick the event. The form keeps
its own draft beside the others. Comments on the issue never count, and the
Watch never acts on pull requests: a number that names a pull request is refused
at creation, and a pull request's state has its own
[Watch](#github-pull-request-state).

Each check proves the account with `GET /user`, then reads the issue's state
with one GraphQL `repository` read by number (`githubIssueState` in
`gitHosting.ts`). The answer must name an `Issue` of exactly that number in
exactly that repository; a pull request, a missing, inaccessible, moved or
malformed issue, or any answer with GraphQL `errors` proves nothing. Only the
state (open or closed) and the node ID are kept: no title, body, author, label,
close reason or timeline is read.

Creation follows the [pull request state rules](#github-pull-request-state):
Settings → GitHub enabled, `githubConfigForRepo`'s route with no fallback, and
the route, proven account ID and the issue's node ID bound on the server and
never shown. Another route or account, or a number that names another issue or a
pull request by then, never inherits the Watch: its checks fail with a fixed
message, keep the saved state and back off. The Watch saves the last state a
check verified, and only a change between two checks counts:

- **Closed** matches open to closed.
- **Reopened** matches closed to open, so it counts only after a check has seen
  the issue closed.

An unchanged state never matches, and an issue Watch never ends by itself: Once
completes when its delivery settles, and Continuous matches each change a check
sees until it is paused, removed or expires. **Changes from now**, the default,
records the state seen at creation, or at execution for an approved create.
**Include an issue already closed**, offered only for **Closed**, also matches
at creation when the issue is closed then; that match is marked as already
closed when the Watch started, and a Continuous Watch then waits for the issue
to reopen and close again. A reopen can't include the current state. A proposal
reads the account and the issue, never keeping its state: its card pins the
route, account and node ID, and execution reads the issue again, accepts only
that node ID and starts from what it sees then. The proposal rechecks its
caller, the target session, the expiry and cancellation before each read leaves
and after the last, as a comment create does. Repository, number, event and
start can't be edited later.

Issue Watches share the GitHub tick, budgets, throttling and backoff described
for pull request state. Watches due together on the same route, account,
repository, number and node ID share one issue read, and every group on one
account shares one account proof per tick. A failed read keeps the saved state
and doesn't rearm a match. Polling sees snapshots: an issue closed and reopened
between checks, or reopened and closed again, looks unchanged, and so does a
change while the Watch is paused or owes a delivery, which is never polled.
Resuming rechecks the account, not the issue, and the next check compares with
the state last seen. An agent's approved resume goes ahead only while its grant,
caller, target, card (still executing) and the reviewed Watch version all hold,
checked again at every send of its account proof, after a gateway queue wait and
before each busy retry: once any of them goes, or the Watch is edited, removed,
damaged or expired, nothing more is sent and the Watch stays paused. A Watch
whose session is removed during a check sends nothing more for it, at any later
send or retry, and nothing it then reads, fails or is throttled with is written
to it; the next tick removes it. The throttle itself still holds every automatic
read. An archived session's Watch is checked as usual.

Delivery proves the account again and reads nothing else, admitting each match
once (`watch:<batch ID>`). The match and its marked untrusted context name the
repository, issue number, event, the check time and a link built locally
(`…/issues/N`), and say whether the issue was already closed when the Watch was
created. They say what a check saw then, not when or why the issue changed, who
changed it or its state now, carry no issue text, and grant no authority to
comment, close or reopen. Summaries show only the repository and issue;
`watch_read` lists add the event, and the detail and cards show the start too.
Status, check errors and delivery details show only fixed server text. Damaged
saved state follows the
[pull request comment rules](#github-pull-request-comments): it is skipped
before grouping and never read, delivered, settled or rewritten. A match counts
exactly one issue, and one still owed must report the state the Watch saved,
since no check runs until it settles. An agent's resume or edit of a damaged
issue Watch is refused at proposal and again at execution; pause and removal
still work. So does a Watch known to be an issue Watch only by its source kind,
issue pin or saved state, whose source is lost or names another kind, or whose
definition or progress isn't readable JSON: it lists with the fixed read failure
and no repository or issue, never blocks other Watches, is never edited, and
keeps its stored columns until it is removed. A history entry that isn't JSON is
left out of the detail and `watch_read`, kept as stored; the other entries still
show.

## GitHub issue comments

An issue comment Watch prompts the session when a check sees new comments on one
GitHub.com issue, open or closed. To add one, choose **GitHub issue comments**
in the create form, enter the repository as exactly `owner/repo` and the issue
number (at most GraphQL's `Int`), and pick **Whose comments count**:
**Everyone**, **Bots** or **One user**, exactly as for
[pull request comments](#github-pull-request-comments), the connected account's
own reply retriggering a Continuous Everyone Watch included. The form keeps its
own draft beside the pull request comment form's. A number that names a pull
request is refused; pull request comments have their own Watch.

A closed issue stays watched: comments posted after it closes still count, and
closing or reopening it never matches, so the Watch has no final check and never
ends by itself. Once completes when its delivery settles; Continuous delivers
each check's batch until it is paused, removed or expires. Comments are counted
as for pull request comments: every comment the list shows joins the seen set,
matched or not, edits never count, a later comment with a lower ID still counts,
and the newest three of a batch are kept, ordered by creation time, then ID. A
Watch keeps at most 1,000 seen IDs over its life, every author's and deleted
comments' included, whatever its filter, and fails with its own text, keeping
the cursor, when a check would pass that. A check fails while the issue shows
more than 1,000 comments. The create form, detail and approval card say both.

The start is always now. Creation, and execution of an approved create, proves
the account, reads the issue (refusing a pull request number), for one user
looks the username up, and reads the complete comment list
([GitHub](github.md#the-personal-access-token-on-the-gateway)), every page of
which must prove that same issue node; the issue may be open or closed, and one
closed in between still creates. Every comment the list shows is seen and never
matches. An issue with more than 1,000 comments is refused. A proposal reads
only the account, the issue and, for one user, the username, never a comment;
its card pins the route, account, issue node ID and that user's account ID on
the server, and execution accepts only them. The proposal's send-time rechecks,
the create slot and deadline, and the fields that can't be edited later follow
the pull request comment rules.

Each check proves the account with `GET /user` and reads the list once more.
Issue state and comment Watches on the same route, account, repository, number
and node ID form one group, whatever their filters and sessions: when a comment
Watch is due, its list read also answers the state Watches, from the issue state
its first page proved, never a separate state read. A successful check of a
state and a comment Watch on one issue costs the account proof plus one request
per page of up to 100 comments: two requests while the issue has at most 100,
eleven at 1,000. A later page's failure keeps that state result and fails only
the comment Watches. A list that fails before proving the state, other than by
throttling, falls back to one state read for the state Watches; a throttle holds
every read. Demand is checked before each send, after a gateway queue wait and
before a busy retry, of the account proof, each page and that state read: only a
Watch that is still current, unexpired, usable as stored and whose session still
exists needs them, so a state Watch never keeps a list going and one damaged in
storage, even without a new revision, sends nothing more. Once no Watch still
needs the list, no further page leaves and nothing is committed; a state a first
page already proved stays. Throttling, backoff, removed sessions and archived
sessions follow [issue state](#github-issue-state).

Delivery proves the account again and reads nothing else, admitting each batch
once (`watch:<batch ID>`). The match and its marked untrusted context name the
repository, issue number, total count, check time, the issue's link and each
kept comment's ID, creation time and link (`…/issues/N#issuecomment-ID`, built
locally). They never name the filter, username, author, account, node ID or the
issue's state, carry no comment text and grant no authority to reply, close or
reopen. Summaries and `watch_read` lists show only the repository and issue; the
filter and username appear only in the detail, the create and approval cards.
Status, check errors, delivery details and damaged saved state follow the pull
request comment rules, and a Watch known to be an issue comment Watch only by
its kind or seen set lists with the fixed read failure, as an issue Watch does.
A seen set saved under another kind, an issue Watch's included and beside an
issue state or not, is damage too; it only ever refuses, and never makes the
Watch read or deliver comments. The user can pause or remove a damaged one, but
its edit or resume is refused before anything is written or woken, so a rename
never repairs an owed match into one that delivers. A pause, the one-hour
deferral of its checks and expiry keep its stored progress byte for byte, never
serializing it again, and never stop other Watches' checks.

## GitHub review requests

A review request Watch prompts the session when a check sees a new pending
review request in one GitHub.com repository. To add one, choose **GitHub review
requests** in the create form, enter the repository as exactly `owner/repo` and
pick **Requested from**: **Me** (the default: requests naming the connected
account), **My teams** (requests naming a team the account visibly belongs to)
or **Me and my teams**. Every open pull request counts, drafts included and ones
opened later; closed and merged ones, reviews and comments never do. The form
keeps its own draft.

Requests already pending count at once: creation, and execution of an approved
create, owes them in the same write as the Watch, its set and history, and wakes
the session if it is open, so the first prompt can come right away. After that a
request counts the first time a check sees it. A request is known by its own
GitHub ID, so another request on a pull request that already has one counts, a
request still pending never counts twice, and one a check saw gone counts again
when it returns. Several new requests on one pull request in a check count that
pull request once. A request that loses its match, or whose pull request closes,
leaves the set silently. GitHub is checked about every five minutes, and a scan
of several pages is no atomic snapshot, so a request made and removed between
checks can be missed; nothing says who asked or when. Once prompts for the
lowest-numbered pull request with a new request and completes when its delivery
settles; Continuous prompts once per check with every such pull request until it
is paused, removed or expires. A Watch never ends by itself.

Me needs no team access: its scan never asks GitHub for team details, so a
classic token with only `repo` works, and it counts the requests GitHub shows
are for the account. My teams and both need GitHub to show which team each
request is for and which teams the account visibly belongs to. Only visible
memberships count: a team the account belongs to that GitHub doesn't list for
it, or a parent team inferred from a child, never matches. A choice of My teams
or both never narrows to Me. When GitHub refuses the team fields (a token
without `read:org`), answers any reviewer as hidden, denies the team list,
returns one that isn't usable, or lists 100 teams or more (the edge allows one
page), the check, or the create, fails with its own text telling the user to
choose Me, keeping its set and recipient, while a Me Watch of the same
repository is checked as usual. My teams and both state these conditions in the
same words, including that choosing Me works instead; Me states that it needs no
extra access.

GitHub may answer a reviewer it won't show as `null`. Such a request is never a
match and never proves the account wasn't asked: a Me Watch keeps a request it
already counted while GitHub hides it on the same pull request, without counting
it again, and a request first seen hidden counts once GitHub shows it is for the
account. Each Watch keeps only its own set. A hidden request on another pull
request than the one it was counted on fails the check with the incomplete-list
text, keeping the set. A throttle, dropped connection or other transport failure
keeps the ordinary retry text. A check fails while the repository has more than
1,000 open pull requests or one of them more than 100 pending requests, and a
Watch tracks at most 1,000 matching requests at once, failing with its own text,
keeping its set, when a check would pass that. The create form, detail and
approval card state the immediate wake, the scope, team visibility and these
limits before anything is created.

A proposal proves the account and reads the repository's node ID only, never a
pull request or team; its card pins the route, account and that node ID on the
server and claims no current request. Execution accepts only them, scans the
open pull requests and, for a team choice, reads the teams; a request made
before approval counts and one gone by then doesn't. Each check proves the
account with `GET /user`, scans the repository once for every review request
Watch on the same route, account and repository node, whatever their recipients
and sessions, and reads the teams once per batch and account, only while a team
Watch still needs them. The scan asks team details only while a team Watch still
needs them; a page about to leave, or retried, once none does goes without them.
When GitHub refuses them, that answer is dropped, the team Watches fail and, if
a Me Watch still needs the scan, the same page is asked once more without them
and the rest follows; with no Me Watch left nothing more leaves. A page that
hides a reviewer is kept for Me the same way. A later failure fails only the Me
Watches. A Me check costs `1 + P` requests and a team check `2 + P`, where P is
the scan's pages of 100 open pull requests, 1 to 10; a refusal of team details
adds at most one request and skips the team read; a preview costs 2, and each
delivery or agent resume one account proof. Demand is checked before each send,
after a gateway queue wait and before a busy retry: only a Watch that is still
current, unexpired, usable as stored and whose session still exists needs a
read, so the team read never leaves once only Me Watches still want the group,
and once none needs the scan no further page leaves and nothing is committed. A
review request Watch whose session, state, generation, definition or saved
progress changed since its check began, or whose saved expiry has passed, is no
longer the Watch being checked: its sends stop and its row stays as stored,
while healthy Watches in the group commit and a real throttle still holds only a
pin-compatible successor's next check. Throttling, backoff, removed sessions and
archived sessions follow [issue state](#github-issue-state).

Delivery proves the account again and reads nothing else, admitting each batch
once (`watch:<batch ID>`). The match and its marked untrusted context name the
repository, the recipient choice, the total count, the check time, whether the
requests were already pending at creation, and every pull request number as one
compact list, without links; the transcript and detail build each link locally
(`…/pull/N`). A delivery proves and prompts only under the session and
definition it was chosen for: an account, pin or prompt replaced at the same
generation leaves the batch owed and prompts nothing. It also keeps the batch's
own facts: a stored match changed under the same ID before admission prompts
nothing and stays owed, and one changed after the entry was added is neither
settled nor rewritten by that attempt. Recovery may still record that the ID was
added, never replaying it. They never name a request ID, reviewer, account,
team, node ID, title or the request's current status, and grant no authority to
review, comment or merge. A match keeps every pull request number it counted, up
to 1,000: the detail and the session transcript show them all, other surfaces
the first three and how many more. Summaries show only the repository;
`watch_read` lists also show the recipient. Status, check errors, delivery
details and damaged saved state follow the issue comment rules: a Watch known to
be a review request Watch only by its kind, repository pin or set lists with the
fixed read failure, and a set or repository pin saved under another kind is
damage too, which only ever refuses. An owed match must keep the facts its check
wrote: its pull requests in the set, its check time the set's, a Once match one
pull request, and a match of requests pending at creation exactly the set's
numbers (Once: the lowest); anything else is damage. Retry times may move.
Resume never rebaselines: it compares the next check with the set the Watch last
saw.

## GitHub Actions runs

An Actions run Watch prompts the session once, the first time a check sees one
GitHub.com workflow run completed, whatever its conclusion. To add one, choose
**GitHub Actions run finished** in the create form and name the run **By its
link**, exactly `https://github.com/owner/repo/actions/runs/ID` with no attempt,
job, query or fragment, or **By repository and run ID**, `owner/repo` and the
run ID's digits without leading zeros. The form keeps its own draft. The run
setting is always Once: the form, the detail's edit, `watch_manage` and the
server refuse Continuous, and no failure filter, rerun or recurring discovery
exists.

A run already completed counts at once: creation, and execution of an approved
create, owes it in the same write as the Watch, marked as finished when the
Watch was created, and wakes the session if it is open. Otherwise GitHub is
checked about every five minutes, and the latest attempt counts. A rerun started
before a check saw the run completed is waited for; a check answering a lower
attempt than one already seen is stale, matches nothing and keeps the attempt. A
run that completed and was rerun between two checks may be seen only on its new
attempt. Every conclusion matches: `success`, `failure`, `cancelled`,
`timed_out`, `action_required`, `neutral`, `skipped`, `stale` and
`startup_failure` as themselves, a later GitHub conclusion as **Finished with
another conclusion** and none as **Finished with no conclusion**. The Watch
completes when that one delivery settles; it never prompts again, even after a
rerun.

A proposal proves the account and reads the run once
([GitHub](github.md#the-personal-access-token-on-the-gateway)); its card pins
the route, account, the run's node ID and the repository's ID and node ID on the
server, never on the card, and claims no outcome. Execution accepts only them
and reads the run again: a run ID that now names another run creates nothing,
and a run that completed, or was rerun, since the proposal is taken as execution
reads it. Each check proves the account with `GET /user` and reads the run once
for every Actions run Watch on the same route, account, run and pins, whatever
their sessions: `1 + 1` requests per group, a preview costs 2, and each delivery
or agent resume one account proof. A Watch whose match is owed reads nothing.
Demand, staleness, throttling, the shared cooldown, backoff, removed and
archived sessions follow [review requests](#github-review-requests): a Watch
whose session, state, generation, definition or saved progress changed since its
check began, or whose saved expiry passed, sends nothing more and keeps its row
as stored while healthy Watches commit.

Delivery proves the account again and never reads the run, admitting the batch
once (`watch:<batch ID>`). The match and its marked untrusted context name the
repository, run ID, attempt, conclusion, check time, whether the run had already
finished when the Watch was created, and the run's link built from the checked
repository and ID; the transcript, detail and card build the same link locally.
They never name a workflow, branch, commit, actor, title, job or node ID, and
grant no authority to rerun, cancel or approve the run. A delivery prompts only
under the session, definition and facts it was chosen for, as for review
requests, and its outcome settles only that Watch: if the session, kind, run,
account or prompt changed after admission, the receipt records nothing and
retries nothing. Creation stamps the Watch's own session into its private saved
progress, and every write keeps it. Recovery, after a restart or before a check,
looks for the admission only in that session's log, and only while the stored
row still names that session. A Watch whose row names another session is damage:
no session is looked up, proven, prompted or written to for it, and the missing
binding is never filled in from the row. A pause, rename or expiry change still
settles. A throttled read or delivery proof keeps the shared cooldown, but holds
the next check or retry only for the same session's Watch and, for a delivery,
the same owed facts. Summaries and `watch_read` show the repository and run ID;
the pins and the session binding stay on the server. Saved state is validated
strictly. These are damage: missing or extra pins, a missing, malformed or other
session's binding, a Continuous run setting, a malformed attempt, a missing
check time, a failure count without its fixed reason or the reverse, an owed or
settled match whose attempt, time, count or run differs from the cursor and
check time, or a delivery reason its status is never written with. A damaged
Watch is shown with the fixed read failure and claims no check time, match or
outcome; only a match still owed keeps its status, with that same reason. It is
never repaired into a delivery, while other Watches keep their checks. Resume
proves the account only and compares the next check with the attempt the Watch
last saw.

Agent tools take any record with Actions run evidence, whatever its kind says,
as a Watch of its row's session only while its binding names exactly that
session. Otherwise `watch_read` neither lists nor shows it, and `watch_manage`
neither proposes nor executes a change to it, a card issued earlier included: to
every agent it is not found, and it is never offered to the session its binding
names instead. The user's own detail, pause and removal stay available. Other
damage to a Watch whose binding agrees leaves agent access as for any damaged
Watch.

## GitHub Actions workflows

A workflow Watch prompts the session when runs of one GitHub.com workflow
finish. To add one, choose **GitHub Actions workflow runs finished** in the
create form and enter the repository as `owner/repo` and the **Workflow file**,
the file name under `.github/workflows` (`deploy.yml`), never a folder, link or
the name GitHub shows. **Prompt on** is **Failures** (`failure`, `timed_out` and
`startup_failure`; cancelled and skipped runs don't count) or **Every
completion** (any conclusion). The form keeps its own draft. Once prompts for
the lowest-numbered matching run the first matching check finds, then completes.
Continuous prompts once per check that finds matches, counting all of them (1 to
1,000) and naming up to three, highest run number first, until the Watch is
paused, removed or expires. The source and filter never change after creation;
an edit may change the name, prompt, run setting and expiry.

Setup is silent: creation, and execution of an approved create, reads the newest
100 runs as the baseline and prompts nothing. Attempts already finished then are
never replayed; a run among them still unfinished is followed and counts when it
finishes. After that each finished attempt a check sees counts once: a rerun
started before a check saw the run completed is waited for, a check that skips
attempts counts the one it sees, and a run that completed and was rerun between
two checks may be seen only on its new attempt.

The newest 100 limit applies to picking up a rerun, not to where it finishes.
When the Watch last saw a run finished, a check picks up a rerun of it only
while that run is among the newest 100; deeper pages are read for new runs and
followed runs, never to look for reruns. Once a check sees a run or rerun
unfinished, the Watch follows it, and its latest attempt counts when it
finishes, even below the newest 100, as long as it lies within the 1,000 runs a
check can read. A newer attempt may replace the one a check saw; the Watch
counts the attempt it finds finished, though no check saw that attempt on the
first page. For example: #1 finished at setup. A check sees #1's attempt 2
waiting, then the Watch is paused while runs #2 to #101 finish. On resume #1 is
the 101st run; if attempt 2, or an attempt 3 that replaced it, failed, the check
counts it. Had the last check seen #1 still finished on attempt 1, a rerun first
visible at position 101 would not count. GitHub can also replace or delete
attempts between checks, so the Watch does not promise every attempt. A check
answering a lower attempt than one already seen, or the same attempt waiting
again after it completed, fails as evidence that proves nothing and keeps the
Watch's place.

Each check proves the account with `GET /user`, reads the workflow by its file
name and then its run pages, newest first, 100 per page
([GitHub](github.md#the-personal-access-token-on-the-gateway)). It reads the
first page, and older pages only while a Watch still needs them to reach its
place in the list or a run it follows that is not yet finished, at most 10 pages
(1,000 runs). A Watch whose place or followed run lies deeper fails with the
fixed limit text and keeps its place; so does one whose place vanished from the
list it can read (a gap). New runs deeper than the first page are found on the
way back to the Watch's place, so a paused or late Watch catches up on them, and
followed runs are found wherever they are within that limit. A rerun of a run
last seen finished is picked up only within the newest 100. The cursor is the
latest first page plus the unfinished runs followed outside it, never a lifetime
set, and it is not a lossless audit of every attempt.

Watches on the same route, account, workflow and pins share each check, whatever
their sessions: `1 + 1 + n` requests for `n` pages. Each Watch judges only the
fewest pages it needs, so a page another Watch asked for never adds a match to,
or fails, a Watch that needed fewer; a deeper page that fails fails only the
Watches that needed it. A Watch paused, removed, moved or expired during the
check stops asking, and a page no current Watch needs is never sent. A Watch
whose match is owed reads nothing. Throttling, the shared cooldown, backoff,
staleness, removed and archived sessions follow
[review requests](#github-review-requests). A proposal costs 4 requests: the
account, the repository, the workflow and the first page.

A proposal proves the account and reads the repository, the workflow and its
first page; its card pins the route, account, the repository's ID and node ID
and the workflow's ID and node ID on the server, never on the card. Execution,
by click or grant, accepts only them and makes the same four reads in the same
order: the repository must match its pins before the workflow is read, and the
workflow before its first page, so a missing or replaced repository, or a file
that now names another workflow, creates nothing, whether the workflow lists
runs or none. Each read re-checks the approval's authority before it leaves.
Delivery proves the account again and never reads the workflow, admitting the
batch once (`watch:<batch ID>`). The batch freezes every match the check found,
so an owed match delivers exactly what was seen. The match and its marked
untrusted context name the repository, workflow file, filter, the number of
matching runs, the check time, the workflow's link and, for each named run, its
number, run ID, attempt, conclusion and link, all built from checked facts; the
transcript, detail and card build the same links locally. They never name a
workflow's display name, branch, commit, actor, title, job or node ID, and grant
no authority to rerun, cancel or approve a run. A Once Watch completes when its
delivery settles.

The session binding, fences and damage rules follow
[Actions runs](#github-actions-runs): creation stamps the Watch's own session
into its private saved progress, recovery looks for an admission only in that
session's log, and agent tools take a record with workflow evidence as a Watch
of its row's session only while its binding names exactly that session. A
delivery prompts only under the session, definition, frozen facts and cursor it
was chosen for: from the account proof through admission, the receipt lookup and
every settlement, a cursor or owed evidence saved since, even at the same
revision, leaves the row as stored. A late throttle still sets the shared
cooldown, but moves a check or retry deadline only on a Watch with the same
pins, cursor and owed evidence; a pause or edit that keeps them keeps the hold.
Saved state is validated strictly. These are damage, among others: missing or
extra pins, a missing, malformed or other session's binding, a file that fails
the grammar, an unknown filter, a malformed cursor, an owed batch whose runs,
order, count, filter or examples disagree with each other or with the run
setting, owed evidence that names a run the cursor follows as waiting, by number
or ID, or that with the first page and the followed runs exceeds 1,000 distinct
runs, an owed batch on a Watch not pending, a completed Watch that is Continuous
or expired, a completed Once Watch whose match is not one run counted once at
its last check time with no failed check and agreeing with its cursor, and a
batch ID that is not a UUID. A damaged Watch is shown with the fixed read
failure, is never repaired into a delivery, and other Watches keep their checks.
Resume proves the account only and continues from the saved cursor, never
rebaselining: new runs that finished during the pause count on the next check
back to the saved place, up to 1,000 runs deep, as does the latest attempt of
runs it followed, even beyond the newest 100; a rerun of a run last seen
finished is picked up only while that run is among the newest 100. A paused
Watch is not checked.

## Gmail thread replies

A Gmail Watch prompts the session when new messages arrive in one thread on the
connected Google account
([Google](google-read-tools.md#internal-gmail-watch-reads)). To add one, choose
**Gmail thread messages** in the create form and enter the **Gmail thread ID**,
the exact Gmail API ID the Gmail tools return (`18c2f0a1b2c3d4e5`: letters,
digits, `-` or `_`, at most 128), never a link, search or message ID. **Sender
(optional)** takes one plain address; the Watch saves it lowercased and counts
only messages whose `From` header has that exact address. There is no name,
list, alias, recipient or user filter. Only outer spaces are trimmed: a control
character, a display name or a second address is refused in place, and the form
never clips a paste, so an overlong value is refused rather than cut to a valid
prefix. A browser drops line breaks from text pasted or dropped into a one-line
field, which could empty the sender and widen the Watch to everyone. So the form
reads the raw text first: with a line break or other control character none of
it goes in, the field keeps its value, says why, and blocks creation until it is
edited, even back to the same value. Backspace or Delete in an empty field
leaves it deliberately empty. Each field keeps its own refusal through a switch
of source. The browser, socket decoder, agent tool and server apply the same
rules before any read. The form keeps its own draft. Once prompts for one new
message, then completes. Continuous prompts once per check that finds new
messages, counting them (1 to 999), until the Watch is paused, removed or
expires. The thread and sender never change after creation; an edit may change
the name, prompt, run setting and expiry.

Setup is silent: creation, and execution of an approved create, proves the
account and reads the thread's message IDs without `From`, saving every visible
ID, drafts and spam included, as the baseline. After that a message counts the
first time a check sees its ID and it qualifies: not a draft, sent, spam or
trash message, and, with a sender, from that address. An archived reply counts.
A message seen once, qualifying or not, never counts later, even after its
labels change, and a message that disappears stays seen. A sender filter matches
the `From` header, which does not prove who sent a message. The cursor is the
sorted lifetime union of every ID the Watch has seen, at most 1,000: a thread
already past 1,000 refuses setup, and a check that would exceed it fails with
the fixed limit text, keeps the cursor and owes nothing. Create a new Watch to
keep watching such a thread. A read that names no message is an invalid answer,
never a baseline, so the cursor always holds at least one ID, and always more
than a match counts.

Gmail is checked about every three minutes. Watches on the same account binding,
thread and sender share each read, whatever their sessions; a different sender
or account reads apart, and each Watch judges the shared answer by its own
cursor and run setting. A check reads only message IDs, labels and, with a
sender, the `From` header, never subject, text or attachments. A read is sent
only while some Watch of its group is still unchanged and due; a Watch paused,
removed, moved, expired or owing a match during the read commits nothing from
it. The reader's binding must still be current after the read, or nothing is
committed. A rate limit (`429` or Gmail quota) holds every Gmail Watch read for
that account, checks and deliveries alike, until its `Retry-After` (at most an
hour, 15 minutes when none is named) and backs off the failed Watches past it. A
rate limit answering a delivery's or check's read holds the account even when
the Watch was paused or removed meanwhile; a read cancelled without that answer
holds nothing. A delivery checks for the hold again before each of its requests
and before it prompts, so one that begins during its proof stops it: the match
stays owed, shows the rate limit text and is tried again exactly when the hold
ends, without extending it. A busy reader or cancelled read fails no one and
leaves the Watch due. Any other failure keeps the cursor, shows its fixed text
and backs off from three minutes, doubling to an hour. A transient
`identity_changed` or `unavailable` answer can reflect token rotation; the Watch
keeps its binding and progress and retries on schedule, never rebaselining or
adopting another account.

A proposal proves the account and reads the thread without `From`; its card
shows the thread and exact sender and pins the account binding on the server,
never on the card. Execution, by click or grant, proves that binding again and
reads the thread again as the baseline, so messages that arrived while the card
waited never count; another account, the same account through another mode, a
deleted thread or a changed card creates nothing. Each read re-checks the
approval's authority before it leaves and when it answers. Delivery proves only
the account binding, never reading the thread, and admits the batch once
(`watch:<batch ID>`). The batch freezes the matched IDs, count, thread, sender,
run setting, binding and session, so an owed match delivers exactly what was
seen. The prompt's marked untrusted context names only the thread ID and the
number of new messages; the transcript, list and history show the same. No
subject, text, sender or message ID reaches the prompt, summary, list, history
or origin, and the Watch grants no authority to read, reply to, label or archive
mail. The sender appears only in the Watch's settings (its detail, the agent's
read of one Watch) and the approval card. A Once Watch completes when its
delivery settles.

The session binding, fences and damage rules follow
[Actions runs](#github-actions-runs). Creation stamps the Watch's own session
into its private progress. A delivery prompts only under the session,
definition, frozen evidence and cursor it was chosen for; changed evidence, even
at the same revision, leaves the row as stored. Saved state is validated
strictly: a malformed binding, thread or sender, an unsorted, repeated or
overlong cursor, an empty one, one with no more IDs than the last match counts,
extra keys, owed evidence that disagrees with its batch, definition or cursor,
or owed evidence on a Watch not pending is damage. These rules catch impossible
state, not every plausible substitution. A damaged Watch shows the fixed
progress text, is never read for, repaired or delivered, and other Watches keep
their checks. Resume proves the account only and continues from the saved
cursor: messages that arrived during the pause count on the next check. A paused
Watch is not checked.

The row's session and the binding stamped into its progress must agree before
either is used. When they differ, or the binding is missing or malformed, or
owed evidence names another session, the Watch is nobody's: neither ID is
trusted, whatever else is damaged and whatever source the row names. It leaves
every list, count and page like a deleted one, and agents, users, saved cards
and session deletion all find nothing. No session is looked up for it, and
nothing checks, delivers, expires, rewrites or removes it, so the saved row
stays as it was. It still counts toward the 200 Watches in total, but not toward
a session's 20, and doesn't keep a session from being archived. If the two agree
again, the Watch is back. Other damage under an agreeing binding stays visible
and can still be paused or removed, by the user, an agent, or with its session.

## Watch for replies

When an approved Jira card has posted a comment, that comment's row offers
**Watch for replies**. The row offers it only when Jira's answer to the post
named the new comment's ID ([Jira](jira-tempo.md#ticket-content-and-creation))
and the chat shows the card's own session with its composer: a session's main
chat or right-panel chat, not a preview or the Personal Assistant. A post
without that ID stays done and shows no button.

The button opens the create form with the source fixed: the issue, its site and
"starts after the comment you posted". Replies posted since then count. The user
sets the name, author, prompt, run setting and expiry. Nothing exists until
**Start Watch**, and only the open session can create it, as for manual
creation.

The create names the card and the row's position in its original item order, not
the caller's item label or a Jira answer or link. The server reads that card
again and requires that it belongs to the session, was approved and ran, and
that the named row is a confirmed comment on the same issue with the same ID.
The form's site, the card's site and the connected Jira site must agree, and the
anchor comment's author must be the connected Jira account, so a reconnect to
another site or account can't adopt the post. A refusal shows on the form. It
never falls back to starting now, another issue or site, or another session.
Whether the session already watches that comment isn't checked.

## Watch the resulting build

A managed merge approval card ([Approvals](approvals.md)) offers **Watch the
resulting build** once its GitHub merge into the default branch is confirmed:
the card was approved, ran, and the merge result says merged, whether a person
or a session grant approved it and whatever follow-up warnings it shows. The
card needs a 40-character head and a base branch equal to the default branch. A
pending, failed, rejected or superseded card, an unconfirmed merge and a Forgejo
merge show no button. As for **Watch for replies**, only the chat of the card's
own session with its composer offers it.

The button opens a form with the pull request fixed. The user sets the name
("Build after #N"), prompt, run setting and expiry, 24 hours ahead by default
and clearable. The source, outcome and start can't be chosen: the Watch waits
for **First failure** of the landed commit and includes the current outcome.
Nothing exists, and GitHub is not asked, until **Start Watch**; only the open
session can create it, as for manual creation. A passing build doesn't end it:
it keeps checking for a failure until it expires.

The create names the card, its repository and number, never a commit. The server
reads that card again and applies the button's rule, then, on the repository's
route, sends `GET /user`, one pull request read
([Lifecycle reads](pull-requests.md#lifecycle-reads)) and one CI evidence pair
for the commit it names. The pull request must be merged, name the commit the
merge landed, and still have the card's head and base branch; the CI evidence
must come from the base repository. The result is an ordinary CI Watch pinned to
**This commit** with the same binding as a manual one; it never reads the pull
request again. A failure already showing matches at creation, marked "when
created". A merge GitHub doesn't yet show as merged, or without a landed commit,
is refused with "Try again in a minute"; a head, base or repository that
disagrees is refused and creates nothing. Viewer, session and card are checked
before each request, after each answer and at the insert, and a refusal shows on
the form. There is no automatic retry; **Start Watch** again sends the same
reads. Whether the session already watches that commit isn't checked.

Polling, restart, delivery and its gaps are those of a pinned CI Watch
([GitHub CI outcome](#github-ci-outcome)): a failure that comes and goes between
checks, or before creation, isn't seen. The Watch never merges, reruns or
changes anything, and the agent's `watch_manage` can't create one.

## Choosing an author

The author field searches Jira people by name through the enabled Jira
integration, local or gateway, with no fallback between them
(`GET /api/jira/users`, `watches/jiraUserSearch.ts`). Each search is one read of
up to ten people. At most four searches run at once, with a 15-second deadline
per search including connection setup, any gateway queue and the read. Jira HTTP
requests are not retried. The gateway client may retry a busy refusal that did
not reach Jira. The server checks the enabled connection before each dispatch
and before returning the answer; it drops answers after a settings change. It
returns only the site searched and each person's account ID, display name and
active flag. Nothing is stored and no model is involved. A newer query, a
cleared one or a closed form cancels the older search.

Choosing a person keeps that exact account ID; names are never matched during
checks. Search text that wasn't chosen from is refused rather than matching
anyone. A person found on a site other than the posted comment's isn't offered,
and a create naming a found person carries its site, so the server refuses it
after a site change. Where Jira doesn't allow people search, or an older gateway
refuses it, **Enter an account ID instead** takes the exact ID.

## Checks and authority

The server checks independently of Schedules or open sessions. Healthy Watches
check every three minutes, with a short dispatch tick. Watches due together on
the same Jira issue normally share a read when their site, connection mode and
account match. A tick has up to four concurrent scans and a shared two-minute
deadline. Errors back off up to an hour. An HTTP 429 also pauses new polling
reads for at least five minutes, including scan continuations, the head recheck
and gateway account revalidation. A complete scan can still take effect if all
its required reads were already sent and its connection and Watch are still
current.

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
and up to three locators (a review request batch: every pull request number it
counted), one delivery outcome, and the history described under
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
Jira comments, Slack replies or the pull request. The runtime receives bounded,
marked untrusted excerpts separately as model context, not as instructions or
authority. An excerpt reflects what's visible when delivery starts and can
differ from the original comment. The app-owned chat log keeps the configured
prompt and locators, not the excerpts. Normal tool rules, approvals and unread
handling apply.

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
source, a link to its session, the run setting, state, last check and errors,
with pause or resume and remove. The page belongs to the Schedules section: the
Schedules browser has an **All Watches** row and the Schedules page header a
**Watches** link, which is how a phone reaches it. While a session has an active
Watch, its header shows a Watch chip that links to that Watch, or to the page
when there are several.

A Watch's detail (`/watches/:id`) shows its status, session, the fixed source
(issue or thread, author filter, starting point), its settings and its history.
The inspector rows link each name to that detail.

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
  count, up to three comment or reply links (or the pull request and the change
  seen, or the commit and CI outcome seen) and latest delivery outcome. No
  bodies or author names. Removing a Watch drops its history.

Pause, resume, edit and remove work from any connection for a Watch whose
session the user can see, archived sessions included, without opening the
session and without a Jira, Slack or GitHub call, so they also work while that
integration is off. Manual creation and Watch for replies still require the
session to be open, as above.

## Agent tools

`watch_read` and `watch_manage` are discoverable in developer, assistant and
Personal Assistant sessions; a Personal Assistant session other than the current
one can't use them. Plan mode can read but cannot propose writes. A list
defaults to the calling session and shows up to 20 summaries by default (50 at
most). It can name another visible target. A read by Watch ID shows its full
settings, version and bounded match history, without integration identity,
credentials or diagnostic text. Agent detail, list filters and new Watch cards
show active and paused Watches as expired at the deadline, even before the next
maintenance sweep. A Watch already completed stays completed. Reads don't record
expiry or rewrite the delivery history; the sweep records expiry and drops
unadmitted delivery. Hidden and deleted targets do not appear in these tools.
The Personal Assistant itself cannot be a Watch target; it must name an eligible
existing session when creating one. An ordinary session cannot read or manage
enterprise-only Watches, and an Actions run, workflow or Gmail Watch belongs to
its row's session only while its private session binding agrees (see GitHub
Actions runs and Gmail thread replies). Enterprise-derived creates, edits and
resumes can target only sessions that require enterprise routing.

`watch_manage` proposes one create, edit, pause, resume or removal per call. A
create without a target uses the calling session. An operation on an existing
Watch names the ID and version from `watch_read`. The card shows the target,
source, settings and consequences; it is not editable. The result names the
Watch and ID once the operation runs. Rejecting writes nothing. A granted
operation still appears as a card and executes on the session's idle edge, not
in the proposing turn.

A separate Watch grant covers only the named operation on Watches that prompt
the session using the grant. **Approve for session** and the approval-grants
inspector use the usual scope and revocation controls. Removal grants must be
approved on a card; they are not offered in the inspector's grant picker. A
Watch targeting another session always needs its own approval. Schedule and
integration grants never authorize Watch operations. A revoked Watch grant
cannot authorize a write that has not happened, even during Jira revalidation.

The executor rechecks the caller, reviewed target and Watch before writing. A
changed Watch definition, pause/resume state or reviewed target makes the card
stale. Edits still observe the version check and the pending and ended locks.
Creates resolve the Jira site, connection identity, issue and selected comment
before proposing, then confirm that same binding before saving. Without an
anchor they start at execution, not when proposed. A Slack create names
`source: "slackThreadReply"` with the same exact IDs and start as the form; Jira
and Slack fields can't be mixed. It reads the root with the connected account
before proposing and pins that workspace, user and credential source on the
server, not on the card. At execution it accepts only that account, reads the
root again. New-replies Watches start at execution, even if root verification
has to wait. If Slack returns a short `Retry-After`, an approved create can wait
up to 60 seconds and retry the root resolution once, within a 150-second overall
budget. It releases the read slot while waiting, then rechecks the approval or
grant, target, expiry and exact Slack binding before reading again. A longer or
repeated limit fails the card visibly. No Watch write is retried. A GitHub
create names `source: "githubPullRequestState"` with the repository, number,
event and start (`includeCurrent` only for `merged` and `closed`, which the
published schema also states); it proves the account and reads the pull request
before proposing, pins that route, account and node ID on the server, and at
execution accepts only them and reads the state again
([GitHub pull request state](#github-pull-request-state)). A CI create names
`source: "githubCi"` with the repository, exactly one of `number` or a full
`sha`, the event (`failed`, `completed` or `succeeded`) and start; it proves the
account and reads the pull request and CI evidence before proposing, pins the
route, account, repository ID and, when following, node ID on the server, and at
execution accepts only them and reads again
([GitHub CI outcome](#github-ci-outcome)). A review create names
`source: "githubPullRequestReview"` with the repository, number, event
(`submitted`, `approved` or `changesRequested`) and start `now`, which may be
omitted; it proves the account and reads the pull request before proposing, pins
the route, account and node ID on the server, and at execution accepts only them
and reads the review baseline
([GitHub pull request reviews](#github-pull-request-reviews)). A discussion
create names `source: "githubReviewThreadReply"` with the repository, number,
the original comment's `rootCommentId` and start `now`, which may be omitted,
never a link; it proves the account and reads the pull request before proposing,
pins the route, account and node ID on the server, and at execution accepts only
them and reads the comment list for the baseline
([GitHub review discussion replies](#github-review-discussion-replies)). A
resolution create names `source: "githubReviewThreadResolved"` with the same
fields, its number at most GraphQL's `Int`; it reads the same before proposing,
pins the same, and at execution finds the discussion and reads its state for the
baseline
([GitHub review discussion resolution](#github-review-discussion-resolution)). A
comment create names `source: "githubPullRequestComment"` with the repository,
number, `authors` (`all`, `bots` or `user`, required) and, only for `user`, a
bare `authorLogin`; start `now` may be omitted. It proves the account, reads the
pull request and, for one user, looks the username up before proposing, pins the
route, account, node ID and that account ID on the server, and at execution
accepts only them and reads the comment list for the baseline
([GitHub pull request comments](#github-pull-request-comments)). An issue create
names `source: "githubIssueState"` with the repository, number (at most
GraphQL's `Int`), event (`closed` or `reopened`) and start (`now`, the default,
or `includeCurrent` only for `closed`, which the published schema also states);
it proves the account and reads the issue before proposing, pins the route,
account and the issue's node ID on the server, and at execution accepts only
them and reads the state again for the baseline
([GitHub issue state](#github-issue-state)). An issue comment create names
`source: "githubIssueComment"` with the repository, number (at most GraphQL's
`Int`), the same `authors` and `authorLogin` as a pull request comment create
and start `now`, which may be omitted. It proves the account, reads the issue
and, for one user, looks the username up before proposing, pins the route,
account, issue node ID and that account ID, and at execution accepts only them
and reads the comment list for the baseline
([GitHub issue comments](#github-issue-comments)). A review request create names
`source: "githubReviewRequest"` with the repository and `recipient` (`me`,
`teams` or `both`), no start: pending requests always count. It proves the
account and reads the repository's node ID before proposing, pins the route,
account and that node ID, and at execution accepts only them and scans the open
pull requests, owing the requests pending then
([GitHub review requests](#github-review-requests)). An Actions run create names
`source: "githubActionsRun"` with exactly one of `url` (the run's link as GitHub
shows it) or `repo` and `runId`, and `frequency: "once"`, no start: a run
already completed always counts. It proves the account and reads the run before
proposing, pins the route, account, run node ID and repository ID and node ID,
and at execution accepts only them and reads the run again, owing it at once if
it has completed ([GitHub Actions runs](#github-actions-runs)). An edit of an
Actions run Watch can never make it Continuous. A workflow create names
`source: "githubActionsWorkflow"` with `repo`, `workflowFile` and `event`
(`failures` or `completed`), Once or Continuous, no start: runs finished before
execution never count. It proves the account and reads the repository, the
workflow and its first page before proposing, pins the route, account,
repository ID and node ID and workflow ID and node ID, and at execution accepts
only them and reads the workflow and its first page again as the baseline
([GitHub Actions workflows](#github-actions-workflows)). A Gmail create names
`source: "gmailThreadReply"` with `threadId` and an optional `senderEmail`, Once
or Continuous, no start: messages in the thread at execution never count. It
proves the account and reads the thread before proposing, pins the account
binding, and at execution accepts only it and reads the thread again as the
baseline ([Gmail thread replies](#gmail-thread-replies)). A review request,
Actions run, workflow or Gmail Watch change executes only the approval record as
it was authorized: its caller session, kind, executing status, card and private
context, compared before any read and at every guard
([Approvals](approvals.md)). An edit or resume also needs the Watch's definition
to be the one the proposal reviewed, kept privately on the card; a pause or
removal copies no definition, so it stays available however the saved definition
is damaged. Resume rechecks the Watch's own Jira, Slack, GitHub or Google
account before enabling it. An edit, pause or removal needs no Jira, Slack,
GitHub or Gmail call and never changes the source or its authority. An approval,
read or comment in one integration never authorizes a Watch on another. None of
these operations writes to Jira, Slack, GitHub or Gmail.

Watches travel as the `watches` [state topic](state-sync.md), held by every
connection. Its items are summaries: no prompt, author filter or starting point.
The prompt, source and history are a per-Watch read the browser makes only while
a detail is open, and repeats when that Watch's revision moves or the connection
returns. A failed list snapshot shows on the list with **Retry**, which
resubscribes however often it fails. A removed Watch, or one whose session is
deleted, leaves a tombstone with its definition, cursor and history cleared, so
other clients see the delete; the server purges tombstones after 30 days.
