# GitHub token

Pandeck holds one GitHub personal access token, `github.token` in Settings →
GitHub. The server uses it for the GitHub agent tools, pull requests and their
checks, notifications and background signals, private GHCR image pulls
(`container-images.md`) and the package proxy (`package-proxy.md`). It is never
passed to agent shells or sent back to the browser.

The token does not authenticate `git clone`, `fetch` or `push`. Those use the
host's own Git credentials (an SSH key, a credential helper), which Pandeck
neither sets up nor reads. In gateway client mode git goes through the gateway
instead ("Git through the gateway" below).

## Client mode

On a Pandeck server in gateway client mode, the GitHub read tools run on the
gateway edge with the user's own GitHub connection (Task-1449; contract in
`docs/workers.md`, "Gateway tools" and "Tools on the edge"), and the box needs
no token for them. The catalog's `gateway-github` group replaces the four local
read groups; Settings → GitHub's toggle and the gateway connection gate it.
Differences from the local tools:

- **Notifications** (`github_list_notifications`, Task-1615) run on the edge
  with the classic personal access token stored on the gateway page (below),
  never the user's App connection: a GitHub App cannot read notifications.
  Without such a token, or on a gateway that does not accept personal access
  tokens, the tool answers a text that says so. The answer is the local tool's.
  In server mode the local tool reads the Settings token, so it works only with
  Settings → GitHub enabled and a token stored.
- **Binary files:** `github_get_content` answers status `binary` with the file's
  metadata and a note, never its bytes; `github_download_file` fetches the whole
  file into the session's attachments (below).
- **Repositories** are named `owner/repo`; there is no default owner.
- **Org activity** needs `org` and reads the day in an optional `timeZone` (UTC
  unless given).
- **Issue search** needs a type in the query (`is:issue` or `is:pr`).

`github_watch_pull_request_checks` and `github_get_ref_checks` stay in Pandeck,
with their wait and background modes (the gateway's `/mcp` endpoint offers a
`github_get_ref_checks` of its own: one current snapshot, no waiting, each check
run's output excerpt cut at 1,000 characters; Pandeck never lists it): on a
repository the gateway's GitHub App covers they go through the gateway's
`github.api` forwarder (`docs/pull-requests.md`) with the user's connection; on
any other, with an edge of `gateway-client/1.7` or newer, through the same
forwarder with the personal access token stored on the gateway page (below).
Pull-request work on uncovered repositories, unscoped ticket search and the
GitHub write tools (below) go the same way. The Settings token (`github.token`)
then serves only container pulls, package pulls and `project_create` repository
creation, link checks and README seeding on github.com; with an edge older than
`gateway-client/1.7` it still serves the uncovered work too. Git never uses it.

Settings → GitHub in client mode (Task-1631) shows the gateway's token first: on
open it asks the edge (`integrations.status` for `github`, with a check,
`gateway-client/1.14`) and shows its GitHub login, that the gateway holds none,
that it takes none, or why it cannot be used, each pointing at "your gateway's
page" in plain text. The token on this machine follows as an optional field with
its own "Test this machine's token". A failed check keeps the last answer beside
its reason; a check whose reply the socket lost is retired and re-run when the
socket comes back, and only the newest check settles the line. An edge before
1.14 shows "too old to report" without a request. Nothing is stored.

### Write tools in client mode

The GitHub write tools
(`github_{create,edit,ready,review,comment,assign,close}_pull_request`,
`github_resolve_review_thread`, `github_mutate_issue`, `github_delete_branch`
and `github_rerun_actions_run`) stay in Pandeck with their cards, grants and
texts unchanged (Task-1450). Their requests take the pull-request work's route
per repository (`githubWriteConfigFor`, the `githubConfigForRepo` choice), the
proposal's reads and the executor's writes alike:

- **Server mode:** the Settings token, as before.
- **Client mode, an edge with `gateway-client/1.7` or newer:** a repository the
  gateway's GitHub App covers writes as the user's GitHub connection; any other
  through the token stored on the gateway page, under its identity proof
  (above). The Settings token is not used. Before the first connect after a
  start, and while GitHub is not connected at the gateway, every repository
  takes the gateway's token route. While the link is down, the call fails with
  the gateway's text; it never falls back to the Settings token.
- **Client mode, an older edge:** a covered repository still writes as the
  connection; any other uses the Settings token.
- **Settings → GitHub off** refuses the tools in every mode, before any request.
- **The gateway page's Pandeck switch** (Task-1551, `gateway-client/1.13`): each
  write tool, and `github_get_ref_checks`, has a Pandeck switch in the page's
  Tools section. A tool the user turns off leaves Pandeck's sessions (the edge
  lists it in `localToolsOff` and sends `tools.changed`), and a stale call is
  refused in Pandeck before any request. Every request of these tools also names
  its tool (`github.api`'s `tool`) to a 1.13 edge, which refuses a switched-off
  one with "This tool is turned off for Pandeck on the gateway page." before
  anything is read or sent. An edge before 1.13 has no switch. A Pandeck before
  1.13 sends no `tool`, so the edge does not refuse its calls. The switch is
  configuration, not a security boundary (`docs/workers.md`, "Tool exposure
  policy").

`@me` resolves on every proposal through `GET /user` on the same route, never
cached, and only when GitHub's login equals the login the gateway reports for
that answer; otherwise the tool answers that it could not resolve `@me`. So
`@me` names the account that will write. An edge that does not yet forward a
request a tool needs refuses it with "The gateway does not forward this GitHub
request." before anything is written: on such an edge, creating, editing,
commenting on, readying and closing a pull request (without deleting its branch)
and commenting on an issue work; labels, assignees, reviews, review requests,
replies, thread resolution, issue create and edit, branch deletes, re-runs and
`@me` do not.

The card carries no route: it holds the same operation on either route, and the
executor picks the route when it runs. A card proposed on one route and approved
after the route changed (the gateway's GitHub connection added or removed, the
edge updated) writes as the route's account at execution. The Settings token's
account and the gateway's are not proven to be the same GitHub user.

**Trust.** The user decides each card in Pandeck; the edge never sees the card.
It authenticates the client's enrolled identity and forwards that client's
allowlisted `github.api` requests (`docs/workers.md`, "GitHub API forwarding"),
the same trust the pull-request flows and the Jira and Confluence `tools.apply`
writes have. A process that can reach the client's link can therefore send an
allowlisted write without a card and without the executors' checks (default
branch and protection, the job belonging to the run, ignored edits, thread
membership); the allowlist, GitHub's own permissions and rulesets, and the
edge's per-call log still apply. On a box whose Settings token is the same
account and reaches the same repositories, that adds nothing the token did not
already allow; on a box without one, it adds the write tools' operations. The
page's Pandeck switch (above) does not change this: it hides and refuses a tool
for Pandeck, while a process that builds its own untagged request is not
refused. The separate `/mcp` tools below do not use that forwarder or change
Pandeck's cards.

### Write tools on `/mcp`

The gateway page has a separate `/mcp` switch for each of these eleven GitHub
writes. Each is off by default for each user:

- `github_create_pull_request`
- `github_edit_pull_request`
- `github_ready_pull_request`
- `github_review_pull_request`
- `github_comment_pull_request`
- `github_resolve_review_thread`
- `github_assign_pull_request`
- `github_close_pull_request`
- `github_mutate_issue`
- `github_rerun_actions_run`
- `github_delete_branch`

When enabled, a call writes immediately without a gateway approval card. The
pull-request tools remain in Pandeck too, with their existing approval cards.
They use the same C′ user-credential route as the other GitHub `/mcp` writes.
With a usable App connection and PAT, covered or uncertain repositories use the
user's App token; a PAT is used only for proven-uncovered coverage when its
account matches the connection. With no App connection, an enabled usable PAT
can serve the call. The edge chooses one credential and never uses an
installation token for a write. See
[Tools on the edge](workers.md#tools-on-the-edge) for the route checks. Pass the
repository as `owner/repo`.

The edge never retries a write. If a call is cancelled, times out, or loses its
answer, check GitHub before retrying.

`github_delete_branch` refuses the whole call if any target branch is the head
or base of an open PR, unless you explicitly pass `closePullRequests: true`. The
PR check is a snapshot: deleting a branch may still close a PR opened after the
check. The checked-tip guard prevents deleting a moved branch; it cannot prevent
that PR race.

`github_resolve_review_thread` needs the GraphQL thread id from
`github_get_pull_request` with `includeReviewThreads: true`, not a numeric
comment id.

`github_close_pull_request` closes without merging. `deleteBranch` defaults to
false; setting it to true is the explicit request to delete the head branch
after a confirmed close. The edge keeps a fork or unreported head, a moved tip,
a branch used as the head of another open pull request, a branch targeted as the
base of another open pull request, or a branch whose dependents cannot be
checked. GitHub checks are snapshots, so another pull request can appear between
the checks and deletion, and deleting the branch can close it. The deletion's
`beforeOid` protects a moved tip, not that pull-request race. Unlike
`github_delete_branch`, closing needs no `closePullRequests` opt-in. See
[Tools on the edge](workers.md#tools-on-the-edge) for answer shapes, failure
texts and limits.

### The personal access token on the gateway

The user stores a classic or fine-grained personal access token on the gateway
page, beside their GitHub connection (Task-1566). The vault seals it as its own
record; the edge reads it per call and never hands it out, so the box never sees
it. The gateway uses it only when its operator turned on `githubPersonalTokens`
in the edge's config (read at edge start; contract in `docs/workers.md`, "Tools
on the edge", "GitHub API forwarding" and "Git route: credential").

The gateway chooses between the App connection and the stored token by
operation:

- **Read tools:** a repository-scoped read first asks GitHub whether the
  connection sees the repository. If it does, the read uses the connection; if
  GitHub answers 404 or 401, the read uses the token. The searches,
  `github_list_repositories` and `github_org_activity` use the token whenever
  one is stored. With no connection at all, every read uses the token.
- **Notifications** use only the token, and only a classic one with the
  `notifications` scope can read them. A token of another GitHub account than
  the connection, or a connection that needs reconnecting, stops them with a
  text that says what to do.
- **Pull-request work and the write tools** (`github.api`) decide by the App's
  coverage instead: a repository the App covers uses the connection, any other
  the token, without asking GitHub first.
- **Writes on `/mcp`** also use App coverage, but the edge checks it when an App
  connection and a usable PAT both exist (see above).
- **Git** (clone, fetch and push through the edge's git route) uses the token
  for any repository on a PAT-only gateway. With an App, the edge must first
  prove that the App does not cover the repository. See "Git through the
  gateway" below.
- **When it is not used:** the token belongs to a different GitHub account than
  the connection, the connection needs reconnecting, or the vault cannot read
  it. A call the token would serve (a search, `github_list_repositories`,
  `github_org_activity`, pull-request work or a write tool's request on an
  uncovered repository, or a repository-scoped read the connection cannot see)
  then fails with a text that says what to do (replace or remove the token,
  reconnect, try again); it does not fall back to the connection. A
  repository-scoped read of a repository the connection sees keeps using the
  connection, except while the connection needs reconnecting, which stops every
  read until it is reconnected or the GitHub connection is removed on the
  gateway's page. The token stays stored: removing the token does not repair the
  connection.

A GitHub pull request Watch reads on the pull-request lane
([GitHub pull request state](watches.md#github-pull-request-state)). Through the
gateway's PAT-request config it binds the requested lane and the account
`GET /user` proved, not the credential the edge chose for the request. Its CI
evidence for one commit
([CI evidence reads](pull-requests.md#ci-evidence-reads)) uses the same lane and
the two existing routes the edge already allows, `commits/{oid}/check-runs` and
`commits/{oid}/status` with a lowercase commit and `per_page=100`; it adds no
route. A GitHub CI Watch ([GitHub CI outcome](watches.md#github-ci-outcome))
sends only these: `GET /user`, the pull request read when it follows one, and
that check-runs and status pair. **Watch the resulting build**
([Watches](watches.md#watch-the-resulting-build)) reads the merged pull request
once while creating its Watch, never while polling the pinned commit. A GitHub
review Watch
([GitHub pull request reviews](watches.md#github-pull-request-reviews)) sends
`GET /user`, the pull request read and the review list
([Review evidence reads](pull-requests.md#review-evidence-reads)) on the same
lane, through the `pulls/{number}/reviews` route the edge already allows; it
adds no route. A pull request's inline review comment list
([Review comment evidence reads](pull-requests.md#review-comment-evidence-reads))
is read the same way on the same lane, through `pulls/{number}/comments`, the
edge's one entry added for it (`pulls.reviewComments`); an edge without that
entry refuses it and the read fails as unsupported, with no fallback to the
local token. A GitHub review discussion Watch
([GitHub review discussion replies](watches.md#github-review-discussion-replies))
reads only that list, `GET /user` and the pull request on the same lane: one
list per pull request group, shared across the discussions it follows. Its
create and delivery need no other route, and it never writes to GitHub. The
review discussion resolution reads
([Review discussion resolution reads](pull-requests.md#review-discussion-resolution-reads))
use the same lane and routes the edge already allows: the original-comment
lookup as a `graphql.query` repository read and the state as the exact
`graphql.reviewThread` document. They add no route, gateway policy or forwarded
header. A discussion resolution Watch
([GitHub review discussion resolution](watches.md#github-review-discussion-resolution))
reads only these, `GET /user` and the pull request, and never writes to GitHub.
The general comment reads
([General comment evidence reads](pull-requests.md#general-comment-evidence-reads))
use the same lane: the comment list as a `graphql.query` repository read, and
the username lookup as the exact `graphql.watchUser` document, the edge's one
entry added for them. An edge without that entry refuses the lookup, which fails
as unsupported with no fallback to the local token; the comment list still works
there. A pull request comment Watch
([GitHub pull request comments](watches.md#github-pull-request-comments)) reads
only these, `GET /user` and the pull request, looks a username up only while it
is proposed and created, and never writes to GitHub. The issue state read
(`githubIssueState` in `gitHosting.ts`) uses the same lane as one
`graphql.query` repository read: `repository { issueOrPullRequest }` by number,
asking only the type, node ID, number, state and repository. It adds no route,
gateway policy or forwarded header. A number that names a pull request is
refused from the type alone, never read as one. An issue Watch
([GitHub issue state](watches.md#github-issue-state)) reads only this and
`GET /user`, and never writes to GitHub. The issue comment read
(`githubIssueComments` in `gitHosting.ts`) is one more `graphql.query`
repository read on the same lane: the same `issueOrPullRequest` by number and
issue proof fields, plus `comments(first:100, after:…)` asking per comment only
its numeric ID, creation time and author type, and a User's numeric account ID.
No text, title, login, URL or timeline. It reads by the validated number and the
issue's exact node ID from an earlier proof, at most ten pages of 100, and
counts only a whole list: every page must prove that same open or closed issue
node, with one total, exact page lengths, fresh cursors and unique IDs. More
than 1,000 comments are refused on the first page; a pull request number, a
moved issue, another node or any answer with GraphQL errors, partial data
included, proves nothing. Only GitHub's `Bot` type is a bot; a missing author or
another actor type is neither a User nor a Bot. The first page's proven state is
handed to the caller once, so one list can also serve an issue state check; a
later page's failure does not take it back. A username lookup for an issue uses
the issue a setup read proved, through the same `graphql.watchUser` document. It
adds no route, gateway policy or forwarded header, and never writes to GitHub.
An issue comment Watch
([GitHub issue comments](watches.md#github-issue-comments)) reads only these,
`GET /user` and the issue state read, looks a username up only while it is
proposed and created, and never writes to GitHub.

The review request reads (`githubReviewRequestEvidence.ts`, sent by
`gitHosting.ts`, guarded by `reviewRequestRepository`, `reviewRequests` and
`teamMembership` in `watches/watchGithub.ts`) serve only the review request
Watch ([GitHub review requests](watches.md#github-review-requests)): its
proposal reads the repository preview, its creation, execution and checks the
scan and, for My teams or both, the team read. They use the same lane and routes
the edge already allows, and add no route, scope, gateway policy or forwarded
header:

- The repository preview is one `graphql.query` repository read asking only the
  repository's node ID and `nameWithOwner`. It lists no pull request and reads
  no team.
- The scan is a `graphql.query` repository read of open pull requests, drafts
  included, oldest first: `pullRequests(states:[OPEN], first:100, after:…)`. Per
  pull request it asks only the node ID, number, state and
  `reviewRequests(first:100)`. Per request it asks only the request's node ID,
  the reviewer's type and a User's or Team's numeric `databaseId`. No title,
  author, body, URL, login, slug, review or search. Its Team field needs
  `read:org`, so a page asks it only while a My teams or both Watch still needs
  it, checked again at the page's send; a Me scan never does
  (`GITHUB_REVIEW_REQUESTS_DIRECT`, the same document without
  `... on Team{databaseId}`).
- Unlike the Pull Requests inventory (`githubTeamScope.ts`), the scan never
  remembers a refusal and never reads teams from a cached or best-effort answer.
  Only a whole `200` whose every error is a complete `read:org` refusal, without
  data or a rate limit, counts as GitHub refusing the Team field, after the
  account, cancellation and throttle checks. Its content is dropped. Team
  Watches fail with a fixed text offering Me, and the same page is asked once
  more without the Team field only while a Me Watch still needs it. Any other
  error answer fails as before, with no second send.
- Every page must name the requested repository, ignoring ASCII case, with one
  node ID. With a pin, that must be the pinned node. The first page proves the
  repository before any continuation is asked for.
- At most ten pages of 100. Only a whole scan counts: one total, exact page
  lengths, fresh cursors, literal `OPEN`, distinct pull request node IDs and
  numbers, distinct request node IDs, and every inner list complete on its page
  with no next page. Over 1,000 open pull requests are refused on the first
  page. A pull request with more than 100 requests is refused when it is seen.
  An answer with GraphQL errors, partial data included, proves nothing. An empty
  repository is a whole, empty scan.
- A requested reviewer is a User or a Team by type and positive numeric ID,
  never by login, slug or a bare number, so user 7 and team 7 differ. GitHub's
  `Bot` and `Mannequin` never match. A page without the Team field knows a
  `Team` only by its type, as a reviewer that is not the viewer. An explicit
  null reviewer on an otherwise whole answer is unidentified: never a match,
  never proof of absence, and on a page with the Team field it ends that scan's
  use for team choices. A missing reviewer, another type, a missing or
  unselected ID refuses the scan. Only a scan read with the Team field on every
  page and no unidentified reviewer can match My teams or both, even when it is
  empty.
- Team membership is one `user.teams` page, `GET /user/teams?per_page=100`, on
  the same lane and proven account. It counts only as a complete array of fewer
  than 100 distinct positive numeric team IDs. A next page in any form, or 100
  rows or more, is refused because the edge allows no second page. Zero rows is
  an empty visible membership. Only visible memberships count, never inferred
  parent teams. The result is opaque: it answers whether one team ID is visible
  and holds no names, slugs or records. It is never cached beyond the client's
  ordinary same-account ETag revalidation. It is separate from the pull-request
  view's 15-minute slug cache ([Pull requests](pull-requests.md)), which never
  serves it.
- A choice of Me needs only the viewer's proven numeric account ID, never the
  team read. One batch shares the team read among checks on the same proof (lane
  and account), never across batches or accounts. It leaves, and is retried
  after a busy answer, only while at least one waiting check is still current
  and wanted. Refusals carry fixed texts. A team read GitHub denies, one that
  isn't a usable list, and one with 100 rows or more each have their own text
  telling the user to choose Me; a throttle, a dropped connection or another
  transport failure keeps the ordinary retry text and never suggests Me.

They never write to GitHub.

The workflow run read (`githubActionsRunEvidence.ts`, sent by `githubActionsRun`
in `gitHosting.ts`, guarded by `actionsRun` in `watches/watchGithub.ts`) proves
one GitHub Actions run's identity and completion. It serves only the Actions run
Watch ([GitHub Actions runs](watches.md#github-actions-runs)): its proposal, its
creation or execution, and each check read the run once after the account proof,
so a preview costs 2 requests and a check `1 + 1` per group of Watches on the
same route, account, run and pins; a delivery or agent resume proves the account
only and never reads the run. It uses the same lane and the route the edge
already allows for `github_get_actions_run`, `actions.run`, and adds no route,
scope, gateway policy or forwarded header:

- One `GET /repos/{owner}/{repo}/actions/runs/{run_id}` with no query, after the
  lane's `GET /user` proof. The owner and repository must pass the Watch
  repository grammar and the run ID must be 1 to 999,999,999,999 before anything
  is sent. It reads no jobs, logs, attempts, lists or check runs, never follows
  a returned URL or redirect, and never falls back to another lane. Each call
  costs one REST core request; nothing is shared or kept beyond the client's
  ordinary same-account ETag revalidation, whose answer is proven again like a
  fresh one.
- It is bounded to 15 seconds including any gateway queue wait, guarded at each
  send and busy retry by the check's currency, its demand and the core budget,
  and counts only as an effective `200` with no next page, made as the proven
  account.
- The answer must name exactly that run: the same numeric `id`, a
  `repository.full_name` that passes the same ASCII grammar and then matches
  ignoring case, a positive `repository.id`, run and repository node IDs of 1 to
  256 printable non-space ASCII characters, `html_url` exactly
  `https://github.com/{full_name}/actions/runs/{id}`, and a positive
  `run_attempt`. A fork's `head_repository` never counts. With pins, the run
  node and the repository's ID and node must match exactly; a run ID that now
  names another run is refused, never retargeted.
- `status` decides completion, and `conclusion` must be present. `queued`,
  `in_progress`, `requested`, `waiting` or `pending` with a null conclusion is
  waiting. `completed` keeps `success`, `failure`, `cancelled`, `timed_out`,
  `action_required`, `neutral`, `skipped`, `stale` and `startup_failure` as
  themselves, any later lowercase token as `other`, and a null conclusion as
  `unavailable`; neither of the last two means success. Any other status, a
  waiting status with a conclusion, or a malformed conclusion proves nothing.
- Only the run ID, attempt, status, label and the three private IDs are kept,
  never a workflow name, branch, commit, actor, title or link. Failures carry
  fixed texts: an invalid locator, a run GitHub does not show, an answer that
  proves nothing, a replaced run, an edge without the route, another account, a
  throttle (a `429`, or a `403` with a rate-limit sign, including a whole-zero
  remainder without a reset), a denial, or any other failure, a timeout and a
  redirect included.

It never writes to GitHub.

The workflow read (`githubActionsWorkflowEvidence.ts`, sent by
`githubWorkflowRepository`, `githubActionsWorkflow` and
`githubActionsWorkflowRunsPage` in `gitHosting.ts`, guarded by `actionsWorkflow`
in `watches/watchGithub.ts`) proves one workflow's identity and a prefix of its
runs, newest first. Pure transitions in
`watches/watchGithubActionsWorkflowScan.ts` judge that prefix against a private
cursor for the workflow Watch ([Watches](watches.md#github-actions-workflows)).
Each read uses the lane already proven for the check and adds two read-only edge
routes and no scope or forwarded header:

- Without pins, one `GET /repos/{owner}/{repo}` (the existing `repo.get`) proves
  the repository's numeric and node IDs: `full_name` passes the Watch repository
  grammar and then matches ignoring case. Then one
  `GET /repos/{owner}/{repo}/actions/workflows/{file}` (`actions.workflow`, no
  query) reads the workflow by its file name: one ASCII segment ending `.yml` or
  `.yaml`, no leading dot, at most 91 characters before the extension. The edge
  matches the same grammar. The answer must name a workflow ID of 1 to
  999,999,999,999 with a node ID, `path` exactly `.github/workflows/{file}`, and
  `url` exactly
  `https://api.github.com/repos/{owner}/{repo}/actions/workflows/{id}`. Its
  state, name, badge and default branch are never read, and a catalog or display
  name is never searched. With pins, a file that now names another workflow is
  refused, never retargeted. Neither detail answer is ever paged: one with any
  effective `Link` header, live or served from the cache, proves nothing.
- Run pages are
  `GET /repos/{owner}/{repo}/actions/workflows/{workflow_id}/runs?per_page=100&page={n}`
  (`actions.workflowRuns`, `n` from 1 to 10, no other filter), by the proven
  numeric ID, one at a time, and only while the caller asks for the next. Each
  page must hold exactly the rows its `total_count` leaves for it. Every row
  must prove itself as a run answer of the run read, of the pinned repository ID
  and node, with the pinned `workflow_id`, the same `path` and a positive
  `run_number`, even when no Watch needs that row. Run IDs, nodes and numbers
  are unique and numbers strictly descend.
- The page's effective `Link` header must name exactly one next page exactly
  when the total leaves more rows. Every relation it supplies names a page of
  the same workflow, in the numeric `repositories/{id}` or named form, with only
  `per_page=100` and the page, in either order: `next` page `n + 1`; `prev` page
  `n - 1` and `first` page 1, only past page 1; `last` the total's last page,
  only before it. Only `next` is required, none is followed, and an empty first
  page names none. Any other parameter, relation, duplicate, escape, port,
  userinfo or fragment proves nothing. A cached page is served on a same-account
  `304` with its cached `Link`; a live `Link` on the `304` replaces it and is
  checked again, as the answer's own even when another answer updated the entry
  meanwhile.
- Later pages must keep the same total and continue the order without repeating
  a row. A page that moved between reads is refused, never merged or retried in
  the scan. After each proven page the caller gets the prefix so far, so a
  deeper page's failure never takes back a shorter prefix. With pins, an empty
  first page names no repository, so the repository read proves it instead.
- Each read is bounded to 15 seconds including gateway queue wait, busy retries,
  the body and its cancellation, and to 16 MiB of body, the stream cancelled
  past it. An answer the bound overtakes is never parsed or cached. A `429` or
  rate-limited `403` stays a throttle with its account, quota and deadline even
  when its body cannot be read or its cancellation fails. It never follows a
  redirect or returned URL, never falls back to another lane, and is guarded at
  each send and busy retry by currency, the caller's demand for that page and
  the core budget. It counts only as an effective `200` made as the proven
  account. A scan costs the account proof, the repository read when unpinned,
  the workflow read and 1 to 10 run pages, all REST core.
- Only IDs, run numbers, attempts, `waiting` or `completed` with the run read's
  conclusion labels are kept, never names, branches, commits, actors, titles,
  links or GitHub's text. Failures carry fixed texts: an invalid file, a
  workflow GitHub does not show, an answer that proves nothing (an oversize or
  torn page included), another repository, a replaced workflow, an edge without
  the routes (`unsupported`, never another route), another account, a throttle,
  a denial or any other failure. The transitions add a broken continuity gap and
  the 1,000-run limit, each keeping the Watch's place.

It never writes to GitHub.

**`github_download_file`** (client mode: on the edge; server mode: on
`github.token`) saves one whole file as a session attachment, checked against
GitHub's size and blob sha and never truncated: 25 MiB by default, `maxBytes` up
to 100 MiB. On the edge's `/mcp` the limits are the same; a file over 11,534,336
bytes comes back as a one-time download command instead of inside the result
(Task-1714, [gateway-mcp.md](gateway-mcp.md#download-large-files)). A Git LFS
file arrives as its pointer, marked `lfsPointer: true`. Only a regular file is
downloaded: the Git trees at the ref must show the path as a plain or executable
file with the same blob sha, so a symlink (which the Contents API follows to its
target) or a submodule is refused. The bytes come from the file's raw
`download_url` without any credential, following at most three `https`
redirects.

### Git through the gateway

In client mode git reaches GitHub through the relay on the box and the edge's
git route (Task-1567; contract in `docs/workers.md`, "Namespace block and route
URLs" and "Git route: credential"). The relay's credential helper hands git a
short-lived ticket. The edge adds the GitHub credential, so the box needs no
GitHub token for git.

**Without a GitHub App.** Enable `githubPersonalTokens` in the gateway page
config, restart the edge, and store your PAT on the page. With NixOS
`gatewayClient.git.enable` and `git.fetchThroughRoute`, standard
`https://github.com/` clone and fetch URLs take the route with the PAT.
`git.fetchThroughRoute` defaults on with `ownGateway.enable`. SSH fetch URLs are
unchanged. Ordinary pushes take the route for `git.pushOwners`; explicit HTTPS
GitHub `pushurl` values also take the route regardless of owner. Git LFS
endpoints are not served by the route. Use remote URLs without userinfo or a
trailing slash. If you have not stored a token, the route refuses with
`pat-missing`: "No GitHub personal access token is stored on the gateway; add
one on the gateway page."

**With a GitHub App.** In the Coder config, the remote URL decides whether a
repository takes the route:

- **Your own namespace** (`github.com/<login>/…`) takes it once the namespace
  block from `docs/workers.md` is in the account's `~/.gitconfig`, for https,
  scp (`git@github.com:`) and ssh remotes alike, including repositories the App
  covers.
- **An uncovered repository under another owner**, `castlabs` included, takes it
  only through its explicit route URL. Clone it with

  ```sh
  git clone http://127.0.0.1:<relay port>/github-git/castlabs/<repo>.git
  ```

  or point an existing clone at it:

  ```sh
  git remote set-url origin http://127.0.0.1:<relay port>/github-git/castlabs/<repo>.git
  ```

  `<relay port>` is the relay's `--port`; the push config's `pushInsteadOf`
  lines name it (`git config --global --get-regexp '^url\..*pushinsteadof$'`).
  Pandeck reads such a remote as the github.com repository it names. A prefix
  `insteadOf` line would not work here, because it would also catch every
  repository whose name starts the same way.

- **Covered `castlabs` repositories** stay as they are: fetches go straight to
  GitHub with a read installation token, pushes take the route through
  `pushInsteadOf`.

The edge picks one credential for every request. A fetch of a repository the App
covers uses a read installation token for that one repository, also with
`githubPersonalTokens` off. A push of a covered repository uses your GitHub
connection. The personal access token is used only when all of these hold:

- the switch is on, a token is stored, and your GitHub connection works;
- the edge found the repository uncovered: GitHub answered 404 when the edge
  looked it up with your connection, or, for a public repository, the complete
  lists of your App installations' repositories leave it out;
- the token belongs to your connection's GitHub account.

Anything the edge cannot decide (a 403, a rate limit, a redirect, a timeout)
never uses the token. A fetch then fails with "The gateway could not check
whether its GitHub App covers this repository; try again.", and a push uses your
connection as it would without a token. An App gateway refuses without a GitHub
connection, even with a token stored. With the switch off or no token stored, a
fetch of an uncovered repository fails with "Repository not found through the
gateway: the gateway's GitHub App does not cover it (or you have no access), and
no personal access token is in use."

A classic token with `workflow` lets a route push change files under
`.github/workflows/` in a repository whose push uses the PAT. Without that scope
GitHub refuses such a push. The App holds the same permission on the
repositories it covers.

## Which token, and which scopes

Pandeck asks for a **classic** token. Fine-grained tokens cannot read GitHub
Packages, so private image pulls and the package proxy would not work with one.

The scopes live in one list, `GITHUB_CLASSIC_PAT_SCOPES` in
`app/shared/settingsRegistry.ts`, and `GITHUB_CLASSIC_PAT_URL` is GitHub's new
classic token form with them preselected:

<https://github.com/settings/tokens/new?description=Pandeck&scopes=repo%2Cworkflow%2Cread%3Apackages%2Cnotifications>

| Scope           | Why Pandeck asks for it                                                                                                                                                                                                                                                                                                  |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `repo`          | Repositories, code search, issues, pull requests (create, review, merge), checks and Actions runs, private ones included. It is broad: read and write access to every repository the account can reach.                                                                                                                  |
| `workflow`      | Adding or updating files under `.github/workflows/`, which a pull-request merge through this token does when the pull request changes them. Without it GitHub may refuse that merge (it allows a workflow file whose path and content already exist on another branch). Reading and re-running Actions need only `repo`. |
| `read:packages` | Pulling private GHCR images and private packages through the package proxy. The connection test reports whether the token has it.                                                                                                                                                                                        |
| `notifications` | Reading the user's notification inbox (`github_list_notifications`) and the signals built on it.                                                                                                                                                                                                                         |

Nothing needs `admin:org`, `user`, `delete_repo` or any
`write:packages`/`delete:packages` scope. `read:org` is optional: GitHub serves
no field of a requested reviewer TEAM (not even its name) without it, so a token
lacking it still lists every pull request, but review requests to your teams are
unknown, and the Pull Requests view says so (`pull-requests.md`, "Team review
requests"). A review request Watch for Me works without it; one for My teams or
both fails with a text offering Me
([GitHub review requests](watches.md#github-review-requests)). Your team
membership itself is read through REST `/user/teams`, which `repo` covers.

The link preselects the scopes; it grants nothing. The user can uncheck one
whose features they will not use, and should set an expiration. A token for an
organization that enforces SAML SSO must be authorized for it afterwards
(Configure SSO on the token's GitHub page). An organization that forbids classic
tokens leaves Pandeck without a token that covers everything; only one token is
supported.

## Which account

A classic token belongs to whichever GitHub account is signed in to the browser
that opens the form. The URL has no account parameter, so the username the user
gives does not choose the account. The connection test (Settings → GitHub
**Test**, or `settings_update` with `test: ["github"]`) calls `/user` and
reports "Authenticated as `<login>`." along with package-pull readiness. A
passing test proves the token authenticates, not that every repository or
package is reachable: a missing scope, SSO authorization or organization policy
still shows up later as a 403.

## Where the link appears

The same URL reaches the user three ways, all from the registry constants:

- guided setup's `github_pat_setup_link` tool, which Larry calls after the user
  gives their GitHub username and whose result lists each scope's purpose
  (`onboarding.md`);
- the `github.token` card that `settings_request_input` raises, which shows the
  link above its private field through the descriptor's `setupLink`, whatever
  the assistant wrote (`settings.md`);
- the Settings → GitHub page's token link.
