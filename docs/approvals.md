# Approvals and session grants

Every agent-proposed mutation that needs the user's consent goes through one
approval card (`app/server/src/pendingApprovals.ts`, `ApprovalCard` in
`app/shared/protocol.ts`). The agent's tool creates the card and ends its turn,
the user answers, the server executes, and the outcome reaches the agent as a
hidden prompt through `agentHandoffs.ts`.

## The cards

| Card kind                 | Raised by                                                                                                                                  | Grant keys                                                                                                                        |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| `githubPullRequest`       | `github_{create,edit,review,comment,assign,close}_pull_request`                                                                            | `github:create` … `github:close`                                                                                                  |
| `githubIssue`             | `github_mutate_issue`                                                                                                                      | `githubIssue:create` … `githubIssue:label`                                                                                        |
| `githubBranchDelete`      | `github_delete_branch`                                                                                                                     | `githubBranchDelete`                                                                                                              |
| `forgejoPullRequest`      | `forgejo_{create,edit,review,comment,close}_pull_request`                                                                                  | `forgejo:create` … `forgejo:close`                                                                                                |
| `forgejoRelease`          | `forgejo_create_release`                                                                                                                   | `forgejoRelease`                                                                                                                  |
| `jiraIssue`               | `jira_mutate_issue`                                                                                                                        | `jira:edit`, `jira:create`, `jira:comment`, `jira:rank`, `jira:sprint`, `jira:uploadAttachment`                                   |
| `confluencePage`          | `confluence_mutate_page`                                                                                                                   | `confluence:create`, `…:edit`, `…:comment`, `…:delete`                                                                            |
| `tempoWorklog`            | `tempo_mutate_worklogs`                                                                                                                    | `tempo:create`, `tempo:update`                                                                                                    |
| `gmailArchive`            | `google_gmail_archive`                                                                                                                     | `gmailArchive`                                                                                                                    |
| `googleDriveUpload`       | `google_drive_upload`                                                                                                                      | `googleDrive:create`, `googleDrive:replace`                                                                                       |
| `sessionSpawn`            | `session_spawn` with `operation: "propose"`                                                                                                | `sessionSpawn`                                                                                                                    |
| `managedPullRequestMerge` | `worktree_finish_pull_request` into the default branch                                                                                     | `managedPullRequestMerge`                                                                                                         |
| `managedCommitOverride`   | `worktree_commit` with `force: true`                                                                                                       | none: never granted                                                                                                               |
| `projectCreate`           | `project_create`                                                                                                                           | `projectCreate`                                                                                                                   |
| `agentDefinition`         | `agent_create`, `agent_edit` changing `persona`, `model` (the list), `effort`, `peer-turns` or `compactionWindow`                          | `agentDefinition`                                                                                                                 |
| `approvalGrantsRequest`   | `approval_grants_request`                                                                                                                  | none: never granted                                                                                                               |
| `settingsInput`           | `settings_request_input`, `accounts_sign_in`                                                                                               | none: never granted                                                                                                               |
| `sessionRuntime`          | `session_control` `set_runtime` changing a child's model to one its definition does not list, or a definition-less child's model or effort | none: never granted                                                                                                               |
| `scheduleChange`          | not raised yet; `schedule_manage` (`docs/schedules.md`, "Who may change what")                                                             | `schedule`, only when every row is a grant row                                                                                    |
| `watchChange`             | `watch_manage` ([Watches](watches.md#agent-tools))                                                                                         | `watch:create`, `watch:update`, `watch:pause`, `watch:resume` or `watch:delete`; only for a Watch targeting the proposing session |
| `coderWorkspace`          | `coder_workspace_manage` ([Coder workspaces](coder-workspaces.md))                                                                         | none: never granted                                                                                                               |

`github_resolve_review_thread` also raises a `githubPullRequest` card, with
operation `resolveThread`. Resolving and reopening both use `github:comment`,
including existing and inherited grants. The grant's displayed coverage includes
these thread actions; no new grant key is required. See
[pull-requests.md](pull-requests.md#resolving-provider-review-threads).

A `watchChange` card shows one exact, non-editable operation. Other targets
always require a click. A create binds the exact reviewed source and the
authority its proposal resolved, held on the server, not on the card: the Jira
site, account, issue and any anchor comment; the Slack workspace, user and
credential source; or the GitHub route and account with the pull request node (a
CI Watch: the repository ID, and the node when following; a comment Watch for
one user: also the account ID the username named at proposal, which execution's
lookup must answer again; an issue Watch: the issue node instead, never its
state, which execution reads again as the baseline; an issue comment Watch: the
issue node and, for one user, that account ID, whatever the issue's state; a
review request Watch: the repository node only, never a pull request, request or
team, which execution reads again; an Actions run Watch: the run's node ID and
the repository's ID and node ID, never its status or conclusion, which execution
reads again, and always Once; a workflow Watch: the repository's ID and node ID
and the workflow's ID and node ID, never a run, which execution reads again as
the baseline). Existing Watches are bound by ID and definition/state fences. The
executor rechecks the grant or approval, the reviewed target and the expiry
after its asynchronous reads and again before writing. Every Slack and GitHub
create, and an issue, issue comment, review request, Actions run or workflow
Watch's resume, also requires the card to be still executing. A review request,
Actions run or workflow Watch change of any operation runs only the record as it
was set executing: the resolution hands its executor a private copy taken before
the executing card is broadcast, and the card it executes and the stored record
at every guard must keep that copy's ID, caller session, kind, executing status,
body and private context. GitHub review, review discussion, discussion
resolution, pull request comment, issue, issue comment, review request, Actions
run and workflow creates, and an issue, issue comment, review request, Actions
run or workflow Watch resume's account proof, check synchronously right before
each request leaves, including after a gateway queue wait and before a retry, so
a revoked grant stops them unsent ([Agent tools](watches.md#agent-tools)). A
pull request comment, issue, issue comment, review request, Actions run or
workflow create's proposal checks its caller, target, expiry and cancellation
the same way at each preview read and after the last, so it makes no card once
its caller can't, and a damaged comment or issue Watch's resume is refused at
proposal; so is a damaged issue comment, review request, Actions run or workflow
Watch's. A review request create's card says that requests already pending count
at once and can prompt the session right away. An Actions run create's card says
that a run already finished at execution prompts the session right away, once,
whatever the conclusion. A workflow create's card says that execution reads the
repository, the workflow and its newest runs again, that attempts among them
already finished never prompt while unfinished runs are followed, and which runs
count; its resume card says that the next check catches up from where the Watch
stopped, counting new runs and the latest attempt of followed runs even beyond
the newest 100, and that a rerun of a run last seen finished is picked up only
among the newest 100. An issue create's card says whether an issue already
closed at execution prompts the session right away; only a Closed create can ask
for that. `watch:delete` may be granted on a card, not from the inspector's
picker.

A `coderWorkspace` card records one exact create, configure, stop or delete
proposal. Each requires a fresh click on its pending card, with no edits. A
delete card names one immutable target and warns of permanent disk loss. The
executor sends the stored proposal through the typed Coder approval port; it
does not rebuild choices or replay an interrupted execution. The gateway
rechecks the proposal against live Coder state but trusts the Pandeck server to
enforce the click. See
[trust and recovery](coder-workspaces.md#trust-failures-and-recovery).

A `managedPullRequestMerge` card that confirmed a GitHub merge into the default
branch offers [Watch the resulting build](watches.md#watch-the-resulting-build)
in its own session's chat.

The `commit` kind remains readable for stored cards; nothing creates it today.

A `settingsInput` card asks the user for a secret or an account connection the
Personal Assistant may not handle itself (`docs/settings.md`). It has no grant
key, so no earlier decision answers it and it is never auto-approved. A secret
card can be approved only with the value in the decision's edits: `prepare`
holds it in memory for that one resolution, `execute` writes it, and the
executor's `release` hook (called in a `finally` around the whole resolution)
drops it however the resolution ends. The stored card never carries it. A
sign-in card (`signIn` mode, raised by `accounts_sign_in`) refuses approval
until its Claude or OpenAI account is enabled and signed in, and is approved
when the account change is announced. A connection card refuses approval until
the account is connected and is approved by the server when the OAuth callback
announces the grant.

A `managedCommitOverride` card asks the user to commit past a commit review that
blocked a managed worktree commit. It shows that approving overrides the review,
every blocker, the agent's reason, the branch, the scope (all or staged
changes), and the proposed message and files. It has no grant key for the same
reason as `settingsInput`: each override answers its own findings, so the card
offers only Approve and Reject and is never auto-approved. The tool and executor
contract is in [pull-requests.md](pull-requests.md#commit-review-override).

`github_rerun_actions_run` writes without a card: a re-run loses nothing and is
what an agent watching CI needs inside its loop. A branch-delete card binds the
commit each branch pointed at when proposed; its executor re-checks the default
branch and protection, then deletes through GraphQL `updateRefs` with that
commit as `beforeOid`. REST `DELETE /git/refs` takes no expected value, so a
push landing between a read and that call would delete the new tip; the atomic
check refuses it instead.

GitHub answers 2xx while silently ignoring issue changes the token may not make
(assignees, labels, state without push access), so the `githubIssue` executor
checks each response: an ignored edit step fails the card and names the steps
that landed, and a create that lost labels or assignees stays executed with a
warning, because the issue exists.

In gateway client mode the GitHub cards are the same cards (Task-1450): the
proposal's reads and the executor's writes go through the gateway's `github.api`
forwarder per repository (`docs/github.md`, "Write tools in client mode"), with
the user's GitHub connection or the token stored on the gateway page added on
the edge. The card records no `context.via`; the executor picks the route when
it runs. `github_rerun_actions_run` stays card-free. An edge that does not
forward a request a card needs fails it with "The gateway does not forward this
GitHub request." at proposal, or at execution before that request; an executor
that had already landed steps names them, as for any partial failure.

All eleven GitHub writes on the gateway's `/mcp` have no approval card and write
in the call once enabled: `github_mutate_issue`, `github_rerun_actions_run`,
`github_delete_branch`, `github_create_pull_request`,
`github_edit_pull_request`, `github_ready_pull_request`,
`github_review_pull_request`, `github_comment_pull_request`,
`github_resolve_review_thread`, `github_assign_pull_request` and
`github_close_pull_request`. Pandeck's pull-request tools continue to use their
existing `githubPullRequest` cards.

A card may record the route it was prepared for in its server-only context
(`context.via`, Task-1463). An executor lists the routes it applies in `routes`;
at the start of a resolution, before `prepare` or `execute` runs and whether a
click or a grant approved it, a card whose route its executor does not list
fails with "This change was prepared for a route this server version can't
apply. Nothing was written; ask for it again." A card without a route runs as
before, and a rejection never consults the executor. The `jiraIssue`,
`confluencePage` and `gmailArchive` executors list `gateway` (below); a routed
card left behind by a release that no longer lists its route fails closed.

## Gateway-prepared cards

In gateway client mode (`docs/workers.md` "Client mode"), `jira_mutate_issue`,
`confluence_mutate_page`, `google_gmail_archive` and `google_drive_upload`
prepare on the gateway and raise the same `jiraIssue`, `confluencePage`,
`gmailArchive` or `googleDriveUpload` card as the local tools, with context
`{via: "gateway"}` (Task-1463 P6b, Task-1576, Task-1713); the Gmail and Drive
cards' context also holds `googleSubject`, the gateway's Google account id,
which is its apply's `site` and never part of the body. The card, its grant keys
and the idle and boot paths are unchanged. Approved, by a click or a grant, the
kind's executor sends the card's items to the gateway's `tools.apply`
(`tools/gateway/remoteApply.ts`); it never reads local credentials, on any path.

Before it sends, in order: the body's kind; client mode, else "This change was
prepared on the credential gateway, which this server no longer uses. Nothing
was written; ask for it again."; the items without result fields through the
closed proposal check and the Atlassian site pattern (for Gmail and Drive, a
`googleSubject` of printable ASCII up to 253 characters), else "This proposal
can't be sent to the gateway. Nothing was written; ask for it again."; then a
wait of up to 15 s for the link's first listing after a boot. With nothing
awaited between check and send it then rechecks the connection ("The credential
gateway is unreachable. Nothing was written; ask for the change again."), the
product's toggle (its disabled text plus "Nothing was written.") and the
listing's two-phase offer ("The gateway no longer offers this change. Nothing
was written."). After the wait there is no reconnect wait.

After the send, one table decides the card:

| What came back                                                                                      | The card                                                                  |
| --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| not sent (no connection)                                                                            | failed, unreachable, nothing written                                      |
| a failure the edge certifies `effects: "none"`                                                      | failed, its message plus "Nothing was written." unless it says so already |
| the edge's `unknown_tool` refusal                                                                   | failed, the no-longer-offered text, nothing written                       |
| a failure with `effects: "possible"`                                                                | failed, may have written; its checked results merged                      |
| a success, every record checked                                                                     | the local summary, plus the notices below                                 |
| every item failed                                                                                   | failed, the local all-failed text, plus the notices below                 |
| lost, timed out (55 s; an upload's `uploadApplyCallMs(W)`, at most 155 s), unreadable, a bad record | failed, may have written; nothing merged                                  |

"May have written" reads: "The gateway did not confirm the result. Changes may
have been written, and a change already sent can still finish within about a
minute. Wait a minute, then check the site; ask again only for what is missing.
Don't approve the same change again unchecked." A Gmail card's reads: "The
gateway did not confirm the archive. Some of these emails may already be
archived, and an archive already sent can still finish within about a minute.
Wait a minute, then check the inbox; ask again only for what is still there.
Don't approve the same archive again unchecked." Its records must each be
exactly `{messageId, effects: "possible"}` for the item sent, and success shows
the local "Archived N emails". A summary gains "Some result details were too
long to return." when the edge trimmed results, and "Some failed changes may
have been partly written before they failed; …" when an item that failed may
have written. An all-failed card ends "Nothing was written." only when the edge
certifies no write left it. Only a request never sent, or an answer certified
`effects: "none"`, claims nothing was written; an item's error can still quote
Jira's or Confluence's own reason, whatever it says, and that quote never
decides a claim. Every record is checked before any is merged, so a card is
never half-merged. An answer that arrives after the 55 s bound is dropped and
never changes the decided card.

**Upload cards** (Task-1441 P8a, `docs/workers.md` "Gateway uploads"). A
`confluencePage` or `jiraIssue` card with `uploadAttachment` items shows each
file as the local card does, from a copy frozen into the session's attachments
before the proposal. Approved, the executor sends those bytes to the gateway
(`uploads.open`, then 1 MiB `uploads.put`s) after the wait for the first listing
and before the rechecks, which then also require the connection that took the
bytes. A failure up to the send fails the card with nothing written: the
gateway's own text for a refused open or put (busy, or an expired upload), "The
approved file is no longer the same on this server; nothing was written. Ask for
the upload again." for a copy that changed or a put answer that disagrees with
what was sent, and unreachable for a lost one. The apply is bounded at
`uploadApplyCallMs(W)`: the gateway's upload deadline (45 s plus 1 s per started
MiB of the items' bytes, at most 145 s) plus 10 s, at most 155 s. Wherever the
table says "may have written", a Confluence upload card reads: "The gateway did
not confirm the result. Changes may have been written, and an upload already
sent can still finish within about three minutes. Wait three minutes, then check
the page; ask again only for what is missing. Don't approve the same upload
again unchecked." For Jira: "The gateway did not confirm the result. Changes may
have been written, and an upload already sent can still finish within about
three minutes. Wait three minutes, then check the issue; ask again only for what
is missing. Don't approve the same upload again unchecked." Three minutes
exceeds the gateway's 145 s plus margin.

**Drive upload cards** (Task-1713). `google_drive_upload` raises one
`googleDriveUpload` card for exactly one file: a new file in a folder (My
Drive's root by default), optionally converted into a Google Doc, Sheet or
Slides file when Drive's `importFormats` lists the source type, or a new version
of one stored, non-Google file, which keeps its name and folder and whose
earlier version Drive keeps. The source is a session attachment or an absolute
host path, 1 byte to 100 MiB, frozen and hashed into the session's attachments
before the card, as for Jira and Confluence uploads; editing the host file
afterwards changes nothing. The proposal reads the folder or the file and
refuses a shortcut, a trashed or read-only target, a Google Docs-type file and a
conversion Drive does not offer; a failed proposal discards its own copies, and
the committed-card rule below applies. Approved, the executor rechecks the
folder or the file (a replace refuses a file whose head revision or type
changed), proves the staged bytes against the approved size and SHA-256, then
starts one Drive resumable upload and sends exactly those bytes, the last piece
only after the digest matched. A refusal up to that send fails the card with
nothing written. Once the bytes are sent, an unreadable or unexpected answer
fails it with "Google Drive did not confirm the upload; the file may already be
there. Check Drive before asking again." (an HTTP status, when there was one,
follows "upload"). The local apply is bounded by the gateway's upload deadline
for the file's size (`uploadApplyDeadlineMs` in `uploadApplyDeadline.ts`, the
one formula both use), over the token, the rechecks, the initiation and the
send; expiring before the send fails the card with "Google Drive did not start
the upload; nothing was written.", after it with the uncertain text above. The
local proposal's token and reads are bounded at 45 s. Executed, the item carries
the file's id, name, type and Drive link. Both apply paths need the
`https://www.googleapis.com/auth/drive` grant: the local one in Settings
("Google sign-in"), the gateway's on its page.

A gateway-prepared Drive card (Task-1713 M2) is an upload card as above: its one
frozen copy is opened and put on the gateway, then applied naming the upload.
The gateway's refusals before its upload left (a changed account, a missing
scope, a moved head revision, Drive not starting the upload) fail the card with
nothing written. Wherever the table says "may have written", it reads: "The
gateway did not confirm the upload. The file may already be in Google Drive, and
an upload already sent can still finish within about three minutes. Wait three
minutes, then check Google Drive; ask again only if the file is missing. Don't
approve the same upload again unchecked." Its one record must be exactly
`{effects: "possible", fileId, name, mimeType, webViewLink?}` and fit the item
(a replace keeps its file id, a conversion has the Google type), and its link
must be a Drive or Docs link, which becomes the card's result link; any other
record is "may have written". Success shows the local summary ("Uploaded <name>
to Google Drive.").

On the gateway's `/mcp` (Task-1713 M3), `google_drive_upload` has no approval
card and writes in the call once switched on (it is off by default): the
harness's permission prompt is the only check, as for the other `/mcp` writes
([gateway-mcp.md](gateway-mcp.md#upload-files-from-your-machine)).

Items apply in order. An item that started finishes; once the connection drops
or the bound expires the edge starts no further item, and the card says it may
have written.

In client mode for any of these products, a failed proposal discards the
host-path copies it made only if the approval store confirms that no card of its
own kind references them. A committed card keeps its copies even if notification
or transfer fails. A local Jira upload uses the same committed-card rule.
Existing session attachments are never discarded by the proposal.

### Rolling P6b back

Reverting P6b registers both executors without `routes`, so every gateway card
fails closed with the route text above: approved by hand, under a grant at idle,
at boot, or after a switch to local mode. A card that was `executing` at the
restart is never retried. The operator approves each step:

1. Decide the rollback and note the time. Nothing is deleted from approval data
   by hand, ever.
2. Deploy the revert. New proposals stop, since the remote write tools are gone.
   Pending gateway cards stay pending, approving one fails closed, and the user
   may deny them.
3. For each card that was `executing` at the restart, and each card that failed
   with "may have written", wait at least two minutes after the deploy (four
   minutes for a card with an upload), then check the target issue or page in
   Atlassian and record only "written" or "not written" per card. No identifiers
   or content leave the machine. There is no blind retry, and no client timer
   proves that a write ended.
4. Only after step 3, switch modes if wanted. The guard still refuses gateway
   cards in local mode.
5. Reverting P6a as well needs steps 1-4 first and no pending gateway card left
   (the user denies them): without P6a's guard, a gateway card would reach the
   local executor.

## Proposed text

A card that proposes prose (a pull-request or issue description, a comment, a
review summary, release notes, a Jira ticket, a Confluence body) renders it as
Markdown the way the target will show it, clipped to a preview, with a "Read
full …" dialog that carries the card's own Approve and Reject
(`ProposalText.tsx`). A review's dialog holds the summary and every inline
comment, since approving submits all of them; the card lists only the first
eight.

An edit that replaces a whole text also records the text it replaces when the
agent proposes it: `previousPrBody` on the GitHub and Forgejo description edits,
`previousTitle` and `previousIssueBody` on a `githubIssue` edit. The card then
offers "Show changes", a diff of the Markdown source with the whole document as
context. The record is a snapshot: a description changed on the provider after
the proposal is still overwritten by the approved write. The pull-request read
goes through `gitHosting.ts`, and every such read is bounded like any provider
request (`proposalSnapshot` in `pendingApprovals.ts`). A failed or timed-out
read proposes the card without the record rather than refusing it. A cancelled
tool call creates no card.

## Superseded cards

A proposing tool can pass `supersedes` to `createApproval`. In the same store
write that adds the new card, every still-pending card of the same session that
matches becomes `superseded` (with `supersededBy`): it leaves the pending strip,
stops marking the session as waiting, and can no longer be decided. A card with
a decision in flight is never superseded. The agent gets no outcome for the old
card; the new card's outcome answers both.

`managedPullRequestMerge` supersedes an earlier card for the same provider,
repository and pull request number, so re-staging a merge after new commits
leaves one card to approve. `managedCommitOverride` supersedes the session's
earlier override for the same worktree.

## Finding a card

A card sits right after the tool call that proposed it, so an agent that keeps
working afterwards pushes it up the transcript. Two things point back at it,
both described in `messaging.md` ("The agent is blocked on the user"):

- The composer's `PendingApprovalsLedge` names every card the viewed session is
  waiting on and jumps to it. A covered card (`autoApproved`) waits on nobody,
  so the strip leaves it out. Two or more cards sit under an "N approvals
  waiting" header that folds them all to that line; more than three start
  folded.
- Each proposing tool's result ends with `approvalCardReference(card)`, a
  `pa://approval/<id>` link the agent puts in its reply. It renders with the
  card's live status and opens the card through the same jump.

## Rejecting several cards

With two or more cards waiting, the strip offers "Reject all" behind a
confirmation. There is no "Approve all": approving needs the card's body read.

`rejectApprovals` carries the ids the strip held when the user pressed it, so a
card proposed while the confirmation was open stays pending. The server rejects
those still pending in that session and leaves alone any already decided or with
a decision in flight. The agent gets one outcome prompt naming them all: one per
card would start one turn per card.

## Session grants

"Approve for session" on a pending card approves it AND records every operation
it performs as a grant for that session. A grant is an operation, never a
target: `jira:comment` covers a comment on any issue. Keys and labels come from
`approvalGrantKeys`/`approvalGrantLabel` in `app/shared/approvalGrants.ts`.
Every card kind with a grant key offers the button. Keyless kinds such as
`settingsInput`, `managedCommitOverride` and `coderWorkspace` never do. The
server ignores the grant part of a for-session decision on such a card.

- **Scope.** Every grant has one (`ApprovalGrant.inheritable`). "This session
  only" (false) covers the holder's own cards. "This session and the sessions it
  starts" (true) also covers every session spawned below it (Inherited grants,
  below). Every new grant is this session only, card-only keys included; passing
  one down is always the user's explicit choice. The card's "Approve for
  session" grants this session only, and the menu beside it offers both scopes;
  that one choice applies to every key the card grants
  (`resolveApproval.grantInheritable`, ignored without `forSession`). The
  inspector's Allow… dialog has a box for the same choice, unticked by default
  (`grantApprovalForSession.inheritable`). A grant request card sets the scope
  per key (Requesting grants up front, below).
- **Card-only keys.** `GrantableOperation.cardOnly` marks the operations hardest
  to undo: `managedPullRequestMerge`, `githubBranchDelete`, `github:close`,
  `forgejo:close`, `forgejoRelease`, `confluence:delete` and
  `confluence:deleteAttachment`. They are approved only on a card, either their
  own or an up-front grant request card, and never from the inspector
  (`grantableAheadOfTime` refuses them).
- **Re-granting only widens.** Approving for session a key the session already
  holds keeps the original grant (its time and source card) and widens it when
  the user chose "the sessions it starts". It never narrows one: that is an
  explicit scope change in the inspector.

- **Coverage.** A new card runs on its own only when EVERY key it performs is
  granted. A mixed Jira or Confluence batch with one ungranted operation waits
  for a click like any other card. A card that performs nothing is never
  covered.
- **The card still exists.** A covered card is created, stored and shown with
  `autoApproved: true`. It does not mark the session as waiting and raises no
  push.
- **When it runs.** Never inside the proposing tool call: that turn may still
  hold what the executor needs (a default-branch merge reserves the very
  worktree the turn runs in). It runs on the session's next idle edge
  (`runAutoApprovals`, from the idle hook in `index.ts`), before queued handoffs
  drain, through the same `prepare`/`execute` path as a click. A session's
  covered cards run oldest first. A merge-when-ready job creates its card at
  ready time with the requester's current grant coverage, not at launch. The job
  commits immediately before card creation and reports `autoApproved` when
  covered; the executor still follows this idle-edge path. Each card's outcome
  goes into the durable handoff queue (`enqueueAgentHandoff`) in the same
  synchronous step that records the card as terminal, with no await in between.
  A later card that hangs, or a graceful restart, therefore cannot lose it; only
  a hard kill between those two synchronous writes could. If the queue refuses
  the write, the card keeps its status and shows that the agent could not be
  told. Delivery starts only after the whole batch, because delivering an
  outcome starts the agent's next turn. Boot resumes the covered cards a restart
  left pending, one batch per session; a card already executing is not retried.
- **Other turns during a batch.** Holding delivery back only stops the batch's
  OWN outcomes from starting a turn. Anything else that can start one still
  does: a prompt from the user, a peer prompt, a background completion, or
  another decision's handoff. That is deliberate. Holding the handoff queue for
  a batch would not stop the other sources, and it would make the user's own
  answers wait behind executors that can run for minutes. An executor that needs
  the session idle refuses safely instead, exactly as it does for a clicked
  approval: a default-branch merge that finds its worktree busy merges nothing,
  and the card fails with that reason.
- **Revoking.** Revoking removes the grant; a card already executing finishes. A
  covered card that has not started yet is re-checked under its decision lock,
  before and after `prepare`, and with its grant gone becomes an ordinary
  pending card. A `prepare` refusal does the same, with the reason on the card.
- **Lifetime.** Grants are stored beside the cards (see Storage) on the session
  that was granted them, and last until revoked. They reach no unrelated
  session. A session spawned below the holder inherits the ones passed down
  through a live lookup (Inherited grants, below); nothing is copied to it.
- **Where the user sees them.** The card that created a grant shows it, with its
  scope, and Revoke. The session inspector's Approvals section lists them all,
  each own grant with its scope and a control to pass it down (confirmed) or
  keep it to this session; one section action does either for all of the
  session's own grants at once. The server sends the session's full list as
  `approvalGrants`, empty included, when a session is viewed and after every
  change; `revokeApprovalGrant` withdraws one key, and
  `setApprovalGrantScope { sessionId, keys, inheritable }` sets the scope of the
  session's own grants named in `keys`, ignoring keys it does not hold.
  Narrowing works like a revoke for the sessions below: a covered card there
  that has not started is handed back by the same re-check.

### Requesting grants up front

An agent that knows what a long run needs asks once, at the start, with the
deferred tool `approval_grants_request`
(`tools/approvals/approvalGrantsRequestTool.ts`): grant keys, each with
`alsoSpawnedSessions` (default false), an optional `peerTurnCap`, and a `reason`
shown on the card.

- **What is requestable.** Every key in `GRANTABLE_OPERATIONS`
  (`requestableUpFront`), card-only ones included: the user decided that a
  long-running session may ask for a default-branch merge this way. Tag keys,
  the keyless kinds (`settingsInput`, `managedCommitOverride`,
  `approvalGrantsRequest`, `coderWorkspace`) and unknown keys throw, and nothing
  is created. A grant never adds a tool an agent definition denies.
- **No card for what is held.** A key is dropped when its effective scope is at
  least the requested one. `effectiveGrantScope` reads it live and takes the
  strongest over the chain, not the nearest holder's: the session's own
  inheritable grant, or any ancestor's inheritable grant that reaches it, counts
  as inheritable; its own session-only grant alone counts as this session. A
  requested cap at or below `directPeerTurnCapOf` is dropped too. If nothing is
  left the tool says "already granted" and creates no card; otherwise it creates
  ONE card for the rest, supersedes the session's earlier pending request card,
  and ends the agent's turn. A key the session holds for itself only but asks to
  pass down is listed as a widening.
- **Keyless, never auto-approved.** `approvalGrantKeys` returns nothing for the
  request card, so no grant covers it, it never runs on an idle edge, and it
  offers no "Approve for session". Only the user's click grants keys or raises
  the cap; the tool itself writes nothing.
- **The card.** Each row shows the operation's label and `covers` text, a tick,
  and a "sessions it starts" box; card-only rows are marked and say they are
  normally approved one card at a time and whom approving covers. One control
  sets the scope of every ticked row, and the cap row has a tick and a bounded
  number (above the current cap, at most 16). Approve sends
  `ApprovalGrantsRequestResolutionEdits` (`keys` with a scope each, optional
  `peerTurnCap`) only when something changed, and is disabled when nothing is
  ticked. `prepare` refuses a key the card does not list, a cap out of bounds, a
  cap the card did not ask for, or an empty selection, leaving the card pending
  and nothing changed; it stores the settled selection as `body.approved`.
- **Execution.** Grants first: `grantRequestedOperations` writes every ticked
  key with its scope in one transaction (widen only, `sourceApprovalId` = the
  card), and refuses any card that is not an approved, executing request. The
  result goes on the live body (`body.result`: granted keys with the scope held
  afterwards, declined keys). Then the cap, in one synchronous step:
  `directPeerTurnCapOf`, and `setSessionPeerTurnCap` only when the approved
  value is higher. A cap already at or above it is left alone and reported as
  unchanged; the setter never lowers it, and an unticked or absent cap never
  calls it.
- **Outcome.** The agent's handoff lists each granted key with its scope, the
  declined keys and the cap result. If the setter throws, the grants stay, the
  card fails, and its error, which reaches the handoff, names the granted and
  declined keys before the cap failure. The executed or failed card shows the
  same lists, and Revoke for the grants it created.

### Inherited grants

A spawned session's card is covered when every key it performs is held by the
session itself, whatever the scope, or held as inheritable ("the sessions it
starts") by an ancestor on its spawn chain. Each key may have a different
holder, so a mixed Jira batch can be covered by one ancestor's `jira:comment`
and another's `jira:edit`.

- **Live lookup, nothing copied.** Creation and both re-checks before a covered
  card runs (before and after `prepare`) call the same lookup (`grantCoverage`
  in `pendingApprovals.ts`), which walks the `spawned` edges up from the session
  (`sessionStore.spawnGrantAncestors`, one indexed edge read per level) and
  reads each session's grants. Nothing is cached between checks. No grant row is
  ever written for a descendant, so revoking or narrowing on the holder is the
  whole change: the next check of every descendant sees it, and a covered card
  that has not started is handed back exactly as for a local revoke.
- **Only what the user passed down.** An ancestor's grant counts only when it is
  inheritable. That holds for every key, card-only ones included
  (`managedPullRequestMerge`, `githubBranchDelete`, `forgejoRelease`, the
  Confluence deletes, `gitTag:*`) and `sessionSpawn`, `projectCreate` and
  `agentDefinition`: a merge grant stays with the session that received it
  unless the user passes it down, and then a descendant can merge into the
  default branch without asking. Keyless kinds (`settingsInput`,
  `managedCommitOverride`) stay uncovered. The edge's owner is never read:
  coordinator-owned, born user-owned and taken-over children all inherit. An
  agent definition's denied tools still apply.
- **Nearest holder.** The session's own grant wins, then the nearest ancestor
  holding the key as inheritable. An ancestor's session-only grant of the key is
  skipped, not a stop: a farther ancestor's inheritable grant still covers. One
  helper (`inheritedGrants` in `pendingApprovals.ts`) applies this rule for both
  coverage and the inspector, so they cannot disagree. The holder it finds is
  what the inspector shows and what the card records.
- **Where the walk stops.** At a session nothing spawned, at an edge spawned
  with `inheritGrants: false`, at a soft-deleted parent (the user can no longer
  open it to revoke), or at a session already visited. An archived ancestor
  still counts. A purged session's edges go with it (FK cascade).
- **Opting out.** A `session_spawn` row (`spawn` or `propose`) with
  `inheritGrants: false` creates a session nothing above it reaches, nor its own
  spawns through it. Its OWN inheritable grants still reach its descendants. A
  row that does not set it takes its agent definition's `inheritGrants`
  ([agent-definitions.md](agent-definitions.md#the-file)), else inherits; an
  explicit row value always wins. An already-granted check describes the current
  session's effective scope, not a prediction about future children: a later
  `inheritGrants: false` deliberately opts out even when the current session
  holds an inheritable key. The choice is fixed at spawn: the propose card shows
  "Won't inherit your approvals" on such a row but does not offer to change it,
  and Take over / Hand back keep it.
- **Edges from before inheritance inherit.** An edge with no flag inherits, so
  peers spawned before this shipped, reviewers included, started inheriting on
  deploy. Revoke on the ancestor to stop it.
- **In the inspector.** The `approvalGrants` frame carries the session's OWN
  list in `grants` (the only one its cards and the inspector revoke from or
  rescope), `inherited` (each key an ancestor passes down, with `heldBy` the
  nearest such holder, own keys included) and `inheritance`
  (`{ parentSessionId, inherits }`, for a spawned session). An inherited row
  reads "Inherited from <session>" and has no Revoke or Allow; an own grant an
  ancestor also holds keeps Revoke and says it is still covered by that
  session's grant until revoked there; an opted-out session says it does not
  inherit. Every grant or scope change on a session that changes something
  re-sends the lists of that session and of every session spawned below it,
  built from one per-call memo so each session's grants and each edge are read
  once. Deleting an ancestor sends nothing: coverage refuses at once, and the
  list catches up on the next view or grant change.
- **On the card.** An auto-approved card covered by an ancestor's grant carries
  `inheritedGrants: [{ key, fromSessionId }]`, one entry per key a session other
  than its own covered, and shows "Covered by <session>'s grant". It is set at
  creation, re-stamped from the holders that still stand when the card starts
  executing, cleared when the card is handed back, and never set on a clicked
  approval.

## Storage

Cards live in the `approvals` table and grants in `approval_grants` (migration
0063, `db/approvalStore.ts`). A card row holds the card and its execution
context as JSON, exactly as the old file did, plus the columns reads select by:
`session_id`, `status`, `auto_approved` and `created_at_ms`. `seq` is insertion
order for both tables, so a session's cards and grants come back oldest first.
The pending cards have their own partial index. The attention set, a session's
auto-approval batch and supersession read only pending rows. Showing a session
reads only its own cards, while its grant view also looks up live grants on
inheriting ancestors. A patch that leaves a card unchanged writes nothing.
Granting a key the session already holds keeps the original grant, widening its
scope when asked.

A grant's scope is `approval_grants.inheritable` (migration 0091,
`INTEGER NOT NULL DEFAULT 0`). No row was rewritten: a grant stored before the
column existed reads as this session only, so after that deploy the descendants
of older sessions stopped inheriting those grants until the user passes them
down. `setGrantInheritable` updates one row by its `(session_id, key)` unique
index.

The spawn-edge opt-out adds no table. It is `"inheritGrants": false` in the
spawned edge's `session_links.metadata_json`, written only when false.
`parseSpawnInheritance` (`db/sessionStore.ts`) fails closed: SQL NULL and a JSON
object without the property inherit; invalid JSON, JSON `null`, a scalar, an
array and any present value other than the written `false` (even `true`) do not.
`setSpawnedOwnership`, the one metadata rewriter, writes the opt-out back
whenever the old metadata did not inherit, so a corrupt edge becomes a
well-formed non-inheriting one.

`reconcileLegacyPartialApprovalCard` still runs on every read, as it did on
every read of the file, so a card stored in the old partial-failure shape reads
repaired.

Until 0063 both lived in `DATA_DIR/pending-approvals.json`, read and rewritten
whole. A one-time boot import moved them into these tables and renamed the file
to `pending-approvals.json.imported-<ms>.bak`. That importer is retired, like
the pull-request cards' one ([pull-requests.md](pull-requests.md#storage)): the
server neither reads nor deletes a leftover `pending-approvals.json`.
