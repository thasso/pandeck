# Worktree ownership

Which sessions a managed worktree belongs to, and how a coordinator that spawns
peers keeps track of every worktree its work produced.

## Two edges

A spawned worktree is tied to sessions by two edges in the generic link graph
(`db/links.ts`), and they answer different questions:

- **`session —in_worktree→ worktree`** — the session RUNS there; its cwd
  resolves to that checkout. A session has at most one: relinking replaces it. A
  first send into a new worktree, `session_spawn` with a `worktreeId`, a fork
  and a Workflow Run's coordinator all write it.
- **`session —created_worktree→ worktree`** — the agent session that CREATED it
  with `worktree_create`. It is written once, at creation, and a worktree that
  already has a creator keeps it. Many per session.

`in_worktree` alone could not hold a coordinator's work: `worktree_create`
deliberately does not move its caller into the new checkout, so a coordinator
that creates three worktrees and hands each to a peer — or only `cd`s into one —
was linked to none of them. Before this edge existed more than half of the
active worktrees had no session linked at all, although the session that created
each was named in its own transcript.

A worktree a person creates, a first send provisions or a Workflow Run starts
has no creator edge: a person is not a session, and the session that runs in a
provisioned checkout is already linked `in_worktree`. Session deletion is soft
and keeps both edges, so a creator may name an archived or deleted session;
whether it still lives is the reader's question.

`WorktreeRecord.createdBySessionId` carries the creator on the wire beside
`sessionIds`.

## A spawn tree's worktrees

A session's SPAWN TREE is the session plus every peer it spawned, at any depth,
along the durable `spawned` edge — whatever the peer's ownership (a peer the
user took over is still something this session started), archive or settlement.
A child born user-owned through `session_spawn` with `owner: "user"` counts
exactly like a later takeover. Its provenance edge remains in the spawner's
worktree tree, even though its inbox card and runtime control belong to the
user. Hand back changes neither tree membership nor worktree ownership. The tree
OWNS a worktree when one of its sessions created it or runs in it. The project's
synthetic main checkout is never owned: it is neither a delivery target nor a
cleanup candidate.

Membership has ONE authority, the server. Every spawned worktree record carries
`treeSessionIds` — its holders (creator and the sessions running in it) and
every coordinator above any of them along `spawned` edges, archived, settled and
deleted ones included — and a session's tree owns the worktree exactly when the
session is listed there (`ownedBySessionTree` in
`app/shared/sessionTreeWorktrees.ts`). A list build reads all spawn edges once
(`sessionStore.spawnedParentByChild`) rather than once per row. The browser
never walks its own session list for this: that list leaves out archived
sessions, and retention archives every settled peer within a week, which would
drop exactly the leftover checkouts this exists to find.

Agents read it with `worktree_status` and `sessionTree: true`: the worktrees
owned by the CALLER's tree, each record with its `owners`, plus the tree's root
and size. A peer asking sees its own subtree, not its coordinator's. Each owned
worktree's `owners` (`sessionTreeWorktrees`) name the tree sessions holding it,
the creator first, then those running in it in record order — a session holding
both roles is listed once per role. The tree's members come from one recursive
read that searches the parent-leading primary key at both steps
(`sessionStore.spawnedDescendantIds`); it walks the same edges `treeSessionIds`
walks upward, so the two agree.

## A tree's pull requests

Every owned worktree carries its pull request as the card summary its record
holds (`WorktreeRecord.pullRequest`, `docs/pull-requests.md`), so both readers
of the tree see delivery without a provider call of their own:

- `worktree_status` with `sessionTree: true` returns each record whole, card
  summary included — a coordinator's one read for which of its peers' pull
  requests are open, red, conflicted or merged, and which checkouts are left.
- The session inspector's **Worktrees from this session** group draws the owned
  worktrees — a checkout shared with its peers included; only a tree that owns
  nothing but the worktree the session runs in, which Details names, draws no
  group — as worktree rows with that mark (`app/web/docs/ui-shell.md`). The
  panel holds the Worktrees topic whenever it shows a session — gating it on the
  held list would gate the subscription on the collection it keeps fresh, and a
  session's first worktree would never arrive. While it shows them the app holds
  a git watch on exactly those worktrees, so each row states live dirt and
  drift. Until the list answers, a session with a peer reserves the group, or
  states a failed read with its retry; a failed refresh keeps the rows and
  states the failure beside them.

`session_spawn` writes a peer's `spawned` edge after the peer's checkout was
created and broadcast, so it broadcasts the worktree list once more after that
edge exists: a coordinator already watching sees its new peer's worktree in its
tree at once.

Nothing here removes a worktree. A merged pull request leaves its checkout where
it is; whether to keep working in it or remove it stays the user's call.

## Safe branch removal

Every removal — the worktree's Remove, `worktree_remove`, `session_settle`,
merge and run cleanup — protects uncommitted files independently of branch
deletion. Keeping the branch preserves its commits and needs no delivery proof.
Deleting it without force requires one of these proofs for its exact current
tip:

- semantic containment in the recorded base or the refreshed remote base;
- ancestry in a head freshly advertised by another repository's named remote;
  stale remote-tracking refs alone do not count, and an unavailable remote
  supplies no proof;
- ancestry in the provider-observed head of a merged PR card for this worktree,
  or for the implementation worktree named by its base branch in the same
  repository. Removed implementation rows still supply their PR receipts.

A merged card alone is not sufficient. Its creation head is not proof of what
landed after a force-push, and a new local commit after the merged head stays
protected. Marking a card merged without an explicit current head clears its
older head observation, including degraded reads and best-effort action
fallbacks. Semantic containment remains base-specific; an arbitrary sibling
local branch or a matching patch on a remote branch is not a substitute.

Remote preservation checks run before the repository lock and pass exact
advertised heads into the locked rechecks. A remote pointing into the same Git
common directory cannot certify the branch being deleted. Unknown remote head
objects fail closed rather than assuming ancestry.

When existing proofs fail, Remove fetches the named remote's base without moving
the local base or writing `FETCH_HEAD`. An unavailable or deleted base supplies
no new proof. The worktree's Remove (`retireWorktree`) can still use a freshly
verified remote head or merged receipt when refreshing the base fails. Both
paths recheck the exact tip under the repository lock before removing the
checkout, and again during oid-bound branch cleanup. A branch reused since
removal is never deleted by a retry.

These proofs matter after squash merges: later changes to the same files can
make `merge-tree` conflict even though the earlier branch was delivered. Review
checkouts can also outlive a deleted or rebased implementation branch. Neither
case justifies discarding commits outside the proven head. If a review tip
predates a rebase and the implementation ref is gone, ancestry in the merged
head may not hold. Without another proof, keep that branch or explicitly force
its deletion.

## Settling from the agent

A user done with a session and its checkout can say so to the agent instead of
going through the worktree page. `session_settle` (deferred, Session controls)
settles the CALLING session once its current turn ends, as the user's Settle
would; `removeWorktree: true` first removes that session's own worktree and
deletes its branch. The session's header ⋯ also offers **Remove worktree…** for
a managed checkout, which opens the same verified dialog as the worktree page.

Neither can happen mid-turn: removal refuses a running session, and settling is
soft, so the turn's own outcome would pull a session settled mid-turn back into
the inbox. `sessionSelfSettle.ts` therefore splits the request:

- **When asked**, it refuses outright (the tool throws, nothing is held) for a
  coordinator-owned child, whose coordinator owns its settlement; a session with
  no managed worktree or in the main checkout, when removal was asked; `force`
  without `removeWorktree`; and any refusal `preflightRetireWorktree` gives.
  That preflight asks what removal will ask, without mutating: the local git
  guards (`assertWorktreeRemovable`, shared with `removeWorktree`), the
  worktree's session gate with the caller left out
  (`worktreeSettleBlockedReasonExcept`), the base refresh and, unforced,
  delivery containment.
- **When that turn completes**, it runs the user's own seams: `retireWorktree`
  (the same verified flow as Remove), then `settleSessionWithPeers` through the
  session's current outcome revision, so the peers it still coordinates leave
  with it. Every gate is asked again there, including the caller's own: a queued
  prompt, running background work or a pending approval refuses.
- **A refusal at turn end** keeps the session in the inbox: it is unsettled if
  removal already settled it, and the reason is recorded as its run failure,
  shown on its card and dismissable like one. The agent is not woken.

A held request belongs to the turn that made it. A later request in the same
turn replaces it; a stopped or failed turn drops it, since the user then has
something to look at first; a restart drops it with the turn it interrupted.
`force` discards uncommitted files and undelivered commits only when the user
explicitly said to throw that work away.

## The cleanup queue

**Worktree cleanup** lists active spawned worktrees by checkout id, each
classified **Ready**, **Blocked** or **Needs inspection** from cached facts
(`GET /api/worktrees/cleanup`, `worktrees/worktreeCleanup.ts`). A merged or
closed pull request with a covered checkout appears through that checkout's
report instead of a duplicate Needs cleanup row. If the cleanup read fails or
does not cover that id, the PR keeps its own row. The row opens the checkout's
cleanup report. Only single-item removal is available.

### Purpose

Every creation path records why a worktree exists, as `worktrees.purpose_json`
(migration 0116, additive): `review` with the pull request's identity
(`pullRequestViewCheckout.ts`), `feature` from an agent's `worktree_create`, a
Workflow Run or a first send, `user` from the new-worktree dialog. A row created
before the column has none and reads unknown — no backfill — and a malformed
value reads as absent. Without a record the queue infers `feature` from a
creator, holder or card, else `unknown`; inference never yields `review`, so a
reused feature tree is never mistaken for disposable review work.

A review purpose also records `reviewedHead`: the pull-request head the app last
placed that checkout at, set at creation. Only an update that MOVED the checkout
from exactly the recorded head onto the head the provider reported advances it
(`recordWorktreeReviewedHead`, a compare-and-set). An update that finds the
checkout already there records nothing: its own commit, pushed to the pull
request's branch, makes the provider report a local tip. Nor does a move from
any other head. It is the only write to a purpose after creation and never
changes its kind.

### Classification

`classifyWorktreeCleanup` is pure and lists EVERY reason that applies; any
blocking reason makes the row Blocked, any other makes it Needs inspection, none
makes it Ready.

- **Blocked** — live work: a live holder (its creator or a session running in
  it), a live coordinator above one, an open Workflow Run, a merge in flight, a
  pull-request card still being created, an open pull request. Live is the
  removal guard's own sense: neither settled, archived nor deleted. Unpreserved
  work: uncommitted files, commits only this checkout holds, a branch diverged
  from its upstream. A live blocker skips the git read entirely.
- **Needs inspection** — what only a person can judge: an unknown origin; a
  person's checkout no session used; activity within the last day
  (`CLEANUP_QUIET_MS`); a missing folder or a git read that did not answer; a
  HEAD off its branch; ignored files removal would delete; content git status
  does not show (`unaccounted-content`, see I1): a non-empty gitlink directory
  with no `.git`, or a file whose edits the index hides; local review threads or
  review sets removal would delete, including the main checkout's threads whose
  branch subject is this worktree (deleting its branch purges them); pushed work
  never merged, worded "closed without merging" when its pull request was
  closed. A REVIEW checkout of a MERGED pull request whose tip is on the
  author's branch is Ready: the work is the author's and stays on their branch.
  One of a CLOSED pull request is Ready only when its tip is its `reviewedHead`
  or an ancestor of it (`facts.reviewOnly`): a review tree later used for
  feature work, or one with no recorded head, stays closed-unmerged.
- **Ready** — nothing above applies, and the tip is preserved (`preservedBy`):
  in the local base, the base's remote-tracking branch, a merged card's observed
  head, or the branch's own upstream.

Preservation is read from LOCAL refs only, so the list never touches the
network. Ignored files are what `git ls-files --others --ignored --directory`
reports, less rebuildable caches (`worktreeIgnoredFiles.ts`): a WHOLE ignored
directory named `node_modules`, `dist`, `.venv` and the like, or a tool's own
cache file. A file git reports by itself always counts, whatever directory it
sits in — `config/build/.env` is not a build cache — and so do `.env` files and
local databases. Every populated submodule is asked the same question, at any
depth, with paths reported from the worktree root (`vendor/sub/.env`): a
superproject's own status never shows a submodule's ignored files, and a
submodule checkout is what makes removal pass a derived `--force` that deletes
them.

### The guarantees

Three invariants hold for every removal, the queue's and the single-item Remove
and Retire alike. Each is enforced in one place, so a new path inherits it
rather than needing its own guard.

**I1 — unknown content is never Ready and never deleted.** One scan,
`scanCheckoutContent` (`worktrees/worktreeIgnoredFiles.ts`), answers what
removal would delete: per checkout (the root, then every populated submodule at
any depth) `git status --porcelain=v1 -uall --ignore-submodules=none` and
`git ls-files --others --ignored --exclude-standard --directory` and
`git ls-files -v -z`, plus a walk of every gitlink. A gitlink directory with no
`.git` (never initialized, deinit'd, or its `.git` deleted) is invisible to the
first two commands, so a non-empty one is `unaccounted`. So is a tracked file
flagged assume-unchanged (a lowercase `ls-files -v` tag) or skip-worktree (`S`)
whose path exists: git status never reports its edits, so the scan cannot tell
whether removal would lose one. A skip-worktree path a sparse checkout left
absent holds nothing and does not count. A git read that fails, or that warns it
could not open a directory (git still exits 0 for that), throws
`CheckoutContentUnverifiableError`. The SAME scan, with the same flags, feeds
the classification (`dirtyFiles`, `ignoredFiles`, `unaccountedContent`; a throw
makes the row unknown), the unforced pre-lock guard (`assertWorktreeRemovable`),
the I3 last look and the derived submodule `--force` (`deriveSubmoduleForce`),
which applies `--force` only when that scan proved nothing is at risk. A nested
repository shows as untracked and so counts as uncommitted work.

**I2 — no live holder appears on a retiring or retired worktree.** Every write
that can make a session or run hold a spawned worktree calls a choke point in
`db/worktreeAdmission.ts`, inside the write's own transaction:

- `admitWorktreeHolder` — `linkSessionToWorktree` (fork, new session, relink),
  `attachRunWorktree` and `recordWorktreeCreator`. Refused with
  `WorktreeBeingRemovedError` while the gate is closed, and, for an execution
  holder (a link or a run), with `WorktreeRetiredError` once the row is removed.
  A creator edge on a removed row is history and is allowed; the backfill skips
  rows being removed.
- `admitLiveSessionTree` — `setSettled(false)`, `setArchived(false)`,
  `restoreForScheduledDelivery`, and `linkSpawned` (which makes its parent a
  coordinator). Refused while any worktree held by that session or by a session
  it spawned, at any depth, is being removed. A session whose worktree is
  already removed may still be restored: nothing is left to lose.

A fork admits and holds its parent's captured spawned checkout before starting
native work. The hold blocks removal until the child is linked; it does not
count as a prompt or block checked delivery. A synthetic main edge still links
without a hold. If the parent's checkout was already removed, both engines start
the child unlinked in the app directory. Claude records that cwd explicitly and
writes the child's native transcript under its project key. The parent
transcript stays where it was.

`db/worktreeAdmission.test.ts` scans the server for every write to these edges,
the run's worktree, the liveness flags and spawn edges, and fails on one outside
a function that calls a choke point unless it is listed there with its reason
(the run outcome bump, `dismissRunFailure`, task edges, the archive batch).

**I3 — re-verified at the last moment.** Inside the repository lock, after
tracked work stopped and immediately before Git deletes anything,
`removeWorktreeGated`'s `verifyAtDestruction` runs the I1 scan again, unforced,
and then asks the caller's blockers once more (`verifyIdle`). For the
single-item removal (`retireWorktree`) those are the session gate's blockers: a
linked session running, with a queued prompt, or waiting on an approval. Idle
linked sessions are settled with the checkout, not refused, and coordinators
elsewhere never gate a single removal, as on main. The question is asked after
every git read, so only `git worktree remove` follows it. Any change refuses
with nothing removed (`WorktreeNoLongerIdleError` reaches the caller as a
session refusal). Only this last look can follow the stop of tracked work, and
it refuses only when something changed after every earlier check passed.

The list runs git status four at a time, only while the Pull Requests section is
on screen (`hooks/useWorktreeCleanup.ts`, beside the inventory's poll). It is
single-flight and cached for 30 seconds and may serve a cached git status; any
retirement drops the cache and the computation in flight. The pull-request facts
come from the inventory snapshot, so they can lag the provider by one poll.

### Cleanup report

`GET /api/worktrees/:id/cleanup-report` reads one active spawned checkout on
demand. The route takes only the registry id. A missing, removed or synthetic id
has no report; a missing folder on an active record is different and can still
have a managed branch to check. The queue keeps its cheap local reads, cache and
live-use short circuit. A report checks the folder and branch even when a live
session, coordinator, run or pull request blocks the queue. It reads session
metadata and local records without loading a harness or sending session or
review bodies. PR card and inventory observations have their own provenance and
times; the inventory need not be available.

The report separates checkout-only files and local review notes from Git
history. File evidence uses the removal scan's flags, cache exclusions and
submodule walk, with bounded path samples and lower bounds on incomplete reads.
A submodule's own history is not verified. Local review sets and thread roots
are counted separately from main checkout threads that name this branch.
Deleting the checkout purges its notes; main branch notes are purged only on
verified branch deletion (or separately when the owning merge finishes).
Sessions retain their conversation history and links. Tasks, workflows and pull
requests survive. Removing the folder also removes any local Git storage inside
it, including an ignored backup.

The checkout and common repository are verified on the checkout's Worker side.
The report reads the real HEAD and the managed ref, rechecks identities and tips
before returning them, and withholds proof off-branch or if identity changes.
Unreadable sources and missing objects stay unknown. No checkout, index, ref,
`FETCH_HEAD`, background fetch interest or inventory cache is changed. The
checks are observations, not a simultaneous snapshot or a hold on worktree
changes.

- **Exact history on a remote** means the tip was reachable from a named ref
  freshly advertised by a named fetch remote. The report says when and names
  both refs and tips. An advanced remote only proves ancestry when the object is
  readable locally. File remotes into the same common repository or with shared
  object stores are excluded, and an independent file remote is labelled local.
  When a file remote's repository, Git directory or object storage is inside the
  checkout, it cannot prove the branch survives removal. The check resolves
  paths and dependencies on the Worker, including aliases. The report names the
  remote, not its URL, and explains that removing the folder removes the
  backup's storage. A deleted ref or a cached tracking branch gives no proof; a
  remote can move or disappear immediately after the check. The report does not
  scan push-only URLs, tags or unconfigured remotes.
- **Delivered** means an identity-bound merged card's provider-observed head
  matches the exact tip and a fresh provider detail read confirms that head
  merged into the recorded base. This covers squash merges without claiming that
  the original commits survived. A receipt reachable from a later tip covers
  only the earlier delivery; a card status, accepted creation SHA or unrelated
  patch match is not a receipt. Do not equate this narrower read-only report
  with removal's separate, semantic base containment check.
- **Local base** means the exact history is reachable from another local branch.
  It is not upstream. When known, the commit count and sample are relative to
  that local base; a second count compares those commits with the readable
  advertised refs checked here. Partial and unknown results do not prove
  anything is absent elsewhere.

Only two report reads at a time are admitted. Checkout identity and its final
recheck each have 3 seconds. The intervening read stage has 6.5 seconds, with up
to 4.5 seconds per remote or provider read. The report stops waiting on probe
deadlines or client cancellation even if a Worker has not replied. A separate
limit of 32 outstanding report and assessment verification probes includes
abandoned waits until the underlying operation actually settles. The limit does
not cancel other Worker traffic or let one missing reply claim a report slot. An
incomplete read is not proof of absence. The report retains independent
observations but drops Git and delivery proof if checkout identity cannot be
rechecked. At most four named remotes and four associated PRs are read, and the
number of advertised heads compared is capped.

### Optional AI assessment

**Ask AI to assess** opens an editable question. Only **Run assessment** or
**Retry assessment** sends it. **Edit question** returns focus to the editor
without running the model. The authenticated
`POST /api/worktrees/:id/cleanup-assessment` accepts only `evidenceId` and
`question` (800 characters; a 4 KiB JSON body cap). The id belongs to the
current in-memory report for one active spawned checkout. The latest read
replaces it, even on failure. The server expires reports 60 seconds after the
check started; at most 24 evidence entries live in the process. The browser
counts the same budget from the start of its request. It uses local elapsed and
wall-clock intervals so network latency and sleep count without comparing with
the server clock. A forward local clock jump can expire the report early; a
backward jump does not restore time. The server timestamp still names the check.
The browser rechecks freshness on wake and before report actions, including
removal confirmation. Expiry stops new runs and removal on that check, without
changing server verification. The app drops late answers and marks advice
received while valid as outdated. Recheck, navigation, removal, or a known
change in the checkout or tip discards it.

The configured PR helper receives a bounded projection of recovery and blocker
facts, counts, sampled PR facts, up to six linked Task titles and statuses, and
up to six session titles and recorded outcome kinds. Task and session metadata
carry their recorded update times. Labels are redacted before truncation;
missing, limited and omitted records are marked. The helper gets no file
contents or names, remote addresses, raw logs, descriptions, PR or review
bodies, or chat transcripts. It does not get status cards, which don't retain
provenance for every session they summarize. A Task title with no known user or
session origin is omitted.

Enterprise routing includes all linked holders, the creator and coordinator
ancestors, origins of direct and prior-owner receipt cards, joined inventory
sources, and sessions of the sampled Tasks. A display cap never relaxes routing.
Unknown or capped provenance requires enterprise; a missing eligible model fails
without a downgrade. Card and Task source IDs remain server-side. The server
checks source policy and related records, registry identity and local evidence
before and after the run. It compares the projection actually sent as well.
Remote advertisements and PR reads remain timed observations.

At most two assessments run at once, one per checkout, with a request deadline
and bounded model attempts. Each before/after verification has 3 seconds and
shares the report's probe budget. A timed-out verifier cannot leave the
assessment slot held, but a model attempt still holds its slot until it settles.
The helper has no tools and creates no user session, stored assessment or
delegated job. It assesses completion for the question and selects up to two
evidence references. A recorded Task status can support an apparent completion
judgment; a Git copy or successful session turn alone cannot. The server
validates the references against the shared records. It writes the short reasons
and displays them as plain text, never arbitrary model prose. Where the records
don't establish completion, the answer says so.

The app's recommendation is separate from the completion judgment. Known local
loss or use requires Keep; incomplete evidence or uncertain completion cannot
yield Remove. Keeping the branch preserves its ref, not checkout-only files or
notes. No advice authorizes removal, and the report and its removal checks
continue to work without AI.

### Preflight and removal

`POST /api/worktrees/cleanup/preflight` classifies the named ids NOW — a forced,
authoritative git status — and returns each with its facts and its full tip
(`facts.head`); an id that names no active spawned worktree answers
`unavailable`. The browser does not call it today; it is the check a later bulk
removal (C1b) builds on.

The report's **Remove worktree…** opens the same verified dialog and consent
ladder (`useWorktreeRetire`) as the worktree and session surfaces. The first
confirmation from the report asks for verification, never force based on the
report or queue. It runs `retireWorktree`: refresh the base, re-prove
containment for unforced branch deletion, refuse a running, queued or waiting
linked session, then remove under the repository lock with the I1 scan and the
I3 last look. Neither a fresh remote head nor a fetched base counts for branch
deletion if the file remote depends on this checkout's storage. Retire and its
preflight apply this rule before passing a refreshed base OID to Remove. Keeping
the branch still skips the delivery guard and keeps the local ref, not the
backup inside the folder. The queue's cached evidence stays advisory. An
unforced removal refuses uncommitted files and unaccounted content; branch
deletion also refuses an unpreserved tip. Like main, removal still deletes the
root checkout's ignored files (a `.env`); the queue names them on the row as
"Removal deletes …" under Needs inspection, so the user sees them before
choosing Remove.

An admitted prompt or in-flight fork refuses the removal hold with the same
retryable "A run is starting in this worktree right now" session refusal. From
the removal hold until the removal returns, the worktree's removal gate is
closed (`enterWorktreeRemoval`, `db/worktreeAdmission.ts`): new or revived
holders are refused (I2), and so is publishing a review comment or set on it, or
a main-checkout comment whose branch subject it is, in the same synchronous step
as the write. Sessions linked before the hold settle with the checkout.

### Deferred: bulk removal (C1b)

Removing several worktrees in one action is not part of this queue yet. Main's
idle-worktrees section had a bulk "retire idle" act; this queue replaces that
section and drops the act for now. C1b will add the selection, its server route
and the per-item preconditions that consent needs (the idle rule over live
coordinators and open runs, an expected tip, no review notes), each re-checked
under the repository lock.

### The view

The server orders rows Ready, then Needs inspection, then Blocked, most idle
first. The section filters them by state (All, Ready, Inspect, Blocked, with
counts within the selected project). The toolbar's Cleanup reason includes this
section in every PR grouping. Ready means ready to inspect, not ready to remove.
Click the row, press Enter, or choose **Inspect** to open
`/pull-requests/cleanup/:id`. Arrow keys move between visible PR and cleanup
rows from the row or its action. **Open worktree** remains available from the
report. The row has no Remove action. When removal finishes, the queue reloads
with the worktree inventory. The section is its own read and still shows while
the pull-request inventory is loading or has failed. Nothing is ever removed
automatically.

## The creator backfill

Worktrees created before `worktree_create` recorded its caller get their creator
from a one-time boot backfill (`worktrees/worktreeCreatorBackfill.ts`), run off
the boot path and recorded in `worktree_creator_backfill` (migration 0078) with
its summary. A log that cannot be read is counted (`unreadable`) and skipped;
any other failure records nothing and is retried on the next start. A creator
already recorded is never replaced, and every edge the backfill writes carries
`{ source: "backfill" }` metadata, so exactly those edges can be found again.

The evidence is the creating session's own app log: a `worktree_create` call
(pi's bare name or Claude's `mcp__pa__worktree_create`) and the result paired
with it by `toolCallId`, whose JSON must name the row's id, path and project. A
worktree id merely mentioned — a `worktree_status` listing, a pasted path — is
not a claim. A fork copies its parent's history and stamps every copied entry
`inheritedFrom`; those entries are skipped. As a second guard, the creator must
have EXISTED when the worktree was created, and more than one such claimant
links nothing.

Every session created before the newest candidate is read — `updatedAt` is not a
lifetime bound, since metadata writes are best-effort and a log can hold a turn
its row never recorded — streamed line by line, and only lines that can carry a
call or its result are parsed, the entry's role deciding which. The reader
(`worktreeCreateLogScan.ts`) imports nothing but `node:fs` and `node:readline`,
so it runs as-is under Bun; on the real logs Node and Bun 1.4 return the same
claims. On the deployment it was written for it read about 3,000 logs in under a
minute and named a creator for 559 of 1,047 creator-less rows, with no ambiguous
claim. The rest carry no such evidence: a person, a first send or a Workflow Run
made them, or the log that would say otherwise is gone.
