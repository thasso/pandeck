# Jira & Tempo integrations

Jira and Tempo are two **independent** integrations that ship together because
Tempo reuses Jira credentials for issue enrichment. This document is the split
contract for the work tracked under the "Split Jira and Tempo into independent
integrations" epic; it is the source of truth the implementing slices reference.

## Two integrations at a glance

|                          | Jira                                                                                                                                                                                                                                                                                                                                                                                | Tempo                                                                                             |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| Auth model               | Token / Basic (`atlassianEmail:atlassianToken`)                                                                                                                                                                                                                                                                                                                                     | OAuth 2.0 (connect / reauthorize / disconnect)                                                    |
| Runtime settings file    | `DATA_DIR/settings/jira.json`                                                                                                                                                                                                                                                                                                                                                       | `DATA_DIR/settings/tempo.json`                                                                    |
| Static deployment config | `jiraHost` (`config.ts`)                                                                                                                                                                                                                                                                                                                                                            | OAuth client id/secret (`config.ts`)                                                              |
| Tool gate                | `jira`                                                                                                                                                                                                                                                                                                                                                                              | `tempo`                                                                                           |
| Owning module            | `app/server/src/jiraSettings.ts`                                                                                                                                                                                                                                                                                                                                                    | `app/server/src/tempoSettings.ts`                                                                 |
| Agent tools              | 5: `jira_get_issue`, `jira_search_issues`, `jira_lookup` (kind=fields\|projects\|users\|issueLinkTypes\|sprints\|attachments), `jira_download_attachment` (one attachment into the session's store, "Attachments" below), `jira_mutate_issue` (create/edit/comment, Markdown→ADF, transitions/fields + issue-link add/remove, backlog rank, sprint edits, local attachment uploads) | 4: `tempo_list_worklogs`, `tempo_export_worklogs`, `tempo_export_report`, `tempo_mutate_worklogs` |

The two integrations enable, configure, test, and gate their tools
independently.

In gateway client mode (Task-1398, `docs/workers.md` "Client mode") the agents'
Jira tools are the gateway's: the catalog's `gateway-jira` group, gated by
`gatewayJira` (the gateway is connected and Jira is `enabled`), replaces the
local five. The same Settings → Jira toggle governs it, and a call while it is
off answers the same disabled text. Today the gateway offers `jira_get_issue`,
`jira_search_issues`, `jira_lookup`, `jira_download_attachment` and
`jira_mutate_issue`. The download is a gateway file tool (Task-1704): the edge
answers the bytes, and Pandeck checks them and stages them as a `jira` session
attachment in the local tool's result shape (`docs/workers.md` "Gateway file
tools"). The write runs in two phases: it prepares on the gateway and raises the
local `jiraIssue` approval card, which the gateway applies once approved, never
locally (`docs/approvals.md` "Gateway-prepared cards", `docs/workers.md`
"Gateway writes"). Over OAuth, `jira_lookup kind=sprints` works for a grant made
after the user signs in with Atlassian again, because the gateway's default list
now asks for the Jira Software scopes (Task-1439 P1). A grant from before that
keeps being refused. Against a gateway that signs in with Atlassian (Task-1411),
Settings → Jira takes no email or token: the user connects on the gateway's
page, and the card keeps enable with "Save and test" and clear
(`docs/workers.md` "Credentials").

Pandeck's own linked-ticket enrichment, ticket search and all Tempo Jira reads
also use the gateway in client mode, through read-only `jira.api` in gateway
client 1.10. Jira must be enabled and the gateway credential must name
normalized `JIRA_HOST`. No local credential is read or used as fallback. When
readiness is missing, readers await one status refresh for up to 5 s, throttled
to once per 60 s. A not-connected or other-site refusal forces a refresh. Late
status answers still update readiness. Linked tickets return an empty list when
Jira is not connected or names another site.

## Jira cache files

`jiraCacheFile.ts` owns host-safe paths under `DATA_DIR/cache/jira` and tolerant
JSON reads. Its writes use `privateJsonFile.ts` for pretty JSON with a trailing
newline and atomic rename of a `0600` temporary file. Even a leftover temporary
file is tightened before writing. The cache consumers keep their own TTLs and
normalization; missing or corrupt files still read as `null`.

## Dependency: Tempo needs Jira

Tempo's OAuth token authorizes only the Tempo API. Tempo reuses the Jira
integration's read config for:

- **Worklog issue enrichment** — resolving issue key, summary, and URL for the
  issue ids returned by Tempo worklogs.
- **Author resolution** — resolving `authorAccountId` from Jira
  `GET /rest/api/3/myself`.

`getTempoToolConfig()` composes the Tempo OAuth credentials (in client mode the
gateway marker instead, "Client mode: Tempo through the gateway") with the Jira
read config from async `getJiraReadConfig()` in `jiraSettings`, local Basic or
the site-pinned gateway variant. The `getTempoToolConfig().jira` seam stays the
same for Tempo's own transport. When Jira is disabled/unconfigured and no
`authorAccountId` is cached in `tempo.json`, the two tools degrade as follows
(Tasks 34–36 implement this consistently):

- **`tempo_list_worklogs`** — never throws solely because Jira is off. Author
  resolution is skipped, so the call behaves as `includeAllAuthors` (all visible
  authors, no author filter) and says so in its output. Issue enrichment is
  skipped: worklogs carry raw Tempo issue ids only, with no
  key/summary/`issueUrl` and no `jiraHost` links, plus guidance to enable Jira
  for enrichment. A **cached** `authorAccountId` (from a prior Jira resolution)
  still lets the default author filter work even while Jira is off, but
  enrichment stays unavailable.
- **`tempo_mutate_worklogs`** — **requires the Jira integration enabled and
  configured, regardless of any cached `authorAccountId`.** It validates each
  row's issue key and Tempo activity through live Jira calls (`jiraGet`
  issue/editmeta) before proposing writes, which a cached author id cannot
  substitute for. When Jira is disabled or unconfigured it fails fast with a
  clear "enable the Jira integration" message rather than proposing an
  unvalidated write. (The `authorAccountId` cache only helps
  `tempo_list_worklogs` author filtering; it never makes mutation available.)

## Jira (token auth)

Static deployment config (`config.ts`, never committed as a real value):

- `jiraHost` — the Atlassian host, e.g. `example.atlassian.net`. Sourced from
  `ASSISTANT_JIRA_HOST` env → the app config's `jira.host`, with no default:
  without one, Jira, Confluence, and Tempo report themselves unconfigured. It is
  **not** user-editable in Settings.

Runtime settings (`jira.json`, owned by `jiraSettings.ts`):

- `enabled`, `atlassianEmail`, `atlassianToken`.
- Public projection hides the token (`atlassianTokenConfigured`); the token
  itself is never sent to the browser.

`jiraSettings.ts` owns:

- `getJiraSettings()` — public projection (includes `jiraHost` for display,
  `enabled`, `atlassianEmail`, `atlassianTokenConfigured`).
- `getJiraToolConfig()` — full credentials for tools (moved here from the
  combined module); throws with a `Settings → Jira` hint when disabled or
  missing creds.
- `updateJiraSettings(patch)` — persists
  `enabled`/`atlassianEmail`/`atlassianToken` (with `clearAtlassianToken`).
- `testJiraSettings()` — `GET /rest/api/3/myself` with Basic auth; resolves and
  reports display name + `accountId`.

Jira has no OAuth; the token approach stays for now (Atlassian OAuth deferred).

Tempo is not the only consumer of these credentials: the Confluence integration
borrows the same email and token for the same Atlassian site. Its contract is
`docs/confluence.md`; Jira and Confluence remain independent gates.

### Ticket content and creation

`jira_mutate_issue` prepares approval-gated creates, edits, comments, backlog
ranks, and sprint edits. Descriptions and comments accept CommonMark/GFM and are
converted by `app/server/src/tools/jira/jiraMarkdown.ts` to Atlassian Document
Format. Native ADF is used for headings, emphasis/strike, links, lists and task
markers, blockquotes, code, rules, and tables. Since Jira descriptions cannot
embed arbitrary Markdown HTML or remote Markdown images directly, raw HTML is
preserved visibly as an HTML code block and images become linked alt text rather
than being dropped.

Create items support `parentIssue` (including `Sub-task` creation), known and
advanced fields, and post-create `linkChanges`. Edit items expose `summary` and
`description` directly; `description: null` clears it. Markdown content links
remain clickable text; they are separate from native Jira issue relationships.

Before staging an approval, optional create fields check expanded Jira
`createmeta`, comment and native-link requests check Jira's issue-scoped
`COMMENT_ISSUES`/`LINK_ISSUES` permissions (including the target of a new link),
and first-class summary/description edits check the issue's `editmeta` fields.
These checks turn known permission/screen restrictions into an immediate
actionable tool error instead of an approval that can only fail. Jira may still
reject a write after staging if configuration changes concurrently. A create is
itself successful once Jira returns the new key: if a subsequent requested
native link fails, the approval reports the created key plus a non-fatal warning
rather than claiming that no issue was created.

The approval card (`app/web/src/components/JiraIssueApprovalBody.tsx`) shows a
create as the ticket it will become: project and type, summary, parent, every
requested field, the description rendered as Markdown (clipped in the card,
never on the wire), and any native links. A comment renders its body the same
way. "Read full ticket" / "Read full comment" opens the whole proposal in a
modal-band dialog with the card's own Approve/Reject, so a decision from there
is the same act as one on the card. The dialog is not a document-viewer route:
until Jira accepts it the ticket exists only on the card.

A local approval can write only on the Jira origin that staged it. This also
applies to a pending card restored after a restart and to approval through a
session grant. Equivalent spellings of the same origin are accepted. A missing,
invalid or different site fails the entire approval before any write. The card's
site is never replaced, and local approved writes do not follow redirects.
Gateway cards still use their own site-bound gateway apply route.

A posted comment keeps the numeric ID from Jira's own answer to the post
(`resultCommentId`, `^[1-9][0-9]{0,31}$`), locally and through the gateway's
two-phase result, and the result summary names it ("comment 10042 on PA-7").
Nothing else from that answer is kept. An answer without a valid ID leaves the
item without one; the post still counts as done and is never retried for it. A
failed item, or another operation, never carries one. The ID is what the card's
**Watch for replies** starts after
([Session Watches](watches.md#watch-for-replies)).

Every card names people, not account ids: an assignee or any user-valued field
(`{ accountId }` or a list of them) is shown by Jira display name, resolved
while staging through `GET /rest/api/3/user/bulk` in batches of 100
(`app/server/src/jiraUsers.ts`). The account ids stay in the change's
server-side `value` and are what Jira receives. A name that cannot be resolved
does not block staging; the card shows that account id instead.

### Issue links

Native Jira issue-link relationships (Blocks, Relates, Duplicate, Cloners, …)
are supported for reading, discovery, and approval-gated mutation:

- **Link types are site-global, not per-project.**
  `GET /rest/api/3/issueLinkType` returns every type available on the whole Jira
  site; company- and team-managed projects draw from the same set. They are
  cached per-host in `jiraIssueLinkTypeCache.ts` (7-day TTL, mirroring
  `jiraFieldCache.ts`) — no per-project keying.
- **Discover:** `jira_lookup kind=issueLinkTypes` returns
  `{ id, name, inward, outward }` (cache-backed), so an agent learns the exact
  type name and its inward/outward phrases.
- **Read:** `jira_get_issue` always includes normalized `issueLinks` for the
  issue (each: `id`, `type`, `direction` inward/outward, `relationship` phrase,
  and the other issue). The `id` is required to remove a link.
- **Mutate:** each `jira_mutate_issue` item may carry `linkChanges`, alongside
  its transition/field edits, under the same approval flow.
  `{ op: "add", type, direction, issue }` creates a link
  (`POST /rest/api/3/issueLink`; for `direction: "outward"` the subject issue is
  the `outwardIssue`, e.g. "A blocks B"). `{ op: "remove", linkId }` deletes a
  link (`DELETE /rest/api/3/issueLink/{id}`). Per-link execution results are
  surfaced back on each change.

### Backlog ranking

Jira's own ordering is the Agile rank API; the LexoRank value behind it is
opaque and is never written as a field. `jira_mutate_issue` carries it as
`operation: "rank"` under the same approval gate as every other Jira write:

- **Request:** `rankIssues` lists the issue keys to move IN THE ORDER THEY
  SHOULD END UP; `rankPosition` is `before`/`after` (with `rankTargetIssue`) or
  `top`/`bottom` (bounded by `rankBoardId` or `rankParentIssue`).
- **Top and bottom are resolved, not requested.** Jira has no "move to top"
  call, so the server reads a BOUNDED ordering — the board's backlog
  (`GET /rest/agile/1.0/board/{id}/backlog`), its epic list
  (`…/board/{id}/epic`) when the issues are epics, or
  `parent = X ORDER BY Rank ASC` — and ranks against whichever issue currently
  sits at that end. The read stops at 100 issues; a `bottom` that hits the
  ceiling returns a warning saying so, because the end of the window may not be
  the end of the backlog.
- **A batch is a CHAIN, not one call.** The first issue takes the requested
  position, every later issue is ranked after its predecessor
  (`PUT /rest/agile/1.0/issue/rank`, one issue per call). Jira leaves the
  resulting order of a multi-issue rank unspecified; a chain states it, and a
  step that fails leaves the applied prefix in the requested relative order with
  the remaining issues untouched rather than ranked against an issue that never
  moved. Execution stops at the first failure and the error names what applied
  and what was not attempted; each step also carries its own outcome.
- **Validated before staging:** every issue (and target) exists, they share one
  project and one hierarchy level (epics, standard issues and sub-tasks are
  separately ranked lists), a given board covers that project, a given parent
  owns every issue, and Jira grants `SCHEDULE_ISSUES` on each. Each of these is
  an immediate tool error rather than an approval that can only fail.
- **Result:** after execution the item carries `rankResultOrder`, the ordering
  Jira reports for the scope (or for the issues involved, when the position was
  relative), and the approval summary repeats it.

### Sprints

A sprint is not an issue: its name, dates and goal live on the board's sprint
object, so no issue edit reaches them. Moving an issue INTO a sprint stays an
ordinary issue edit of the sprint field.

- **Discover:** `jira_lookup kind=sprints` lists the sprints of `boardId`, or of
  every board showing `projectKey` (a board without sprints, such as kanban, is
  skipped and named in `boardsWithoutSprints`). Each sprint carries `id`,
  `name`, `state`, `startDate`, `endDate`, and its `goal` and origin `boardId`
  when set. `sprintStates` defaults to active and future; closed sprints list
  newest first by end instant. Pages advance by the rows Jira actually returned.
- **Capped reads are never exhaustive.** A project reads at most 10 boards and
  each board at most 500 sprints (Jira serves them oldest first). A read cut by
  either cap sets `boardsTruncated` or `sprintReadCappedOnBoards`, forces
  `exhausted: false`, and adds a `note` saying how to narrow the request, so a
  sprint beyond the window never looks absent.
- **Request:** `operation: "sprint"` with `sprintId` and any of `sprintName`,
  `sprintStartDate`, `sprintEndDate`, `sprintGoal` (empty clears it). Dates are
  ISO 8601 date-times WITH an offset, so the instant never depends on the
  server's zone; a bare day or an impossible calendar date (Feb 30) is rejected
  rather than rolled over.
- **Validated before staging:** the sprint is read
  (`GET /rest/agile/1.0/sprint/{id}`); only properties that differ from it are
  kept, and a request that changes nothing is an error. A closed sprint's dates
  are refused, and the resulting end must follow the resulting start.
- **Execution:** one partial update (`POST /rest/agile/1.0/sprint/{id}`)
  carrying only the changed properties. A 2xx is not proof: Jira silently
  ignores date changes on a closed sprint, and a sprint can close between
  staging and approval. Every change is compared with the sprint Jira returns;
  none landing fails the item, some landing leaves a warning naming the rest.
  The sprint's state is never written: starting or completing a sprint moves its
  issues and stays a board action. Jira's own refusal, for example a missing
  Manage Sprints permission, lands on the item.
- **Result:** the item records the sprint Jira returned (`sprint.result`), the
  approval summary states its dates, and the result link opens the sprint's
  issues (`sprint = {id}`). The card shows each change from → to, dates in the
  viewer's local time.

### Attachments

Listing and downloading run in the shared core `jiraAttachments.ts`, so the
local tools, client mode and the edge answer the same fields. Upload works
locally and in client mode (Task-1704).

- **List:** `jira_lookup kind=attachments` with `issue` (a key or id) reads
  `GET /rest/api/3/issue/{key}?fields=attachment` and answers
  `{ kind, issue: { key, issueUrl }, total, startAt, returned, nextStartAt?, truncated?, attachments }`.
  Each entry is `{ id, filename, mimeType, size, created, author }`, `author`
  the display name or null; Jira's `content`, `thumbnail` and `self` URLs are
  never answered. Entries sort newest first, ties by id descending, so pages are
  stable. `maxResults` defaults to 50, at most 100; a page also stops before
  50,000 serialized characters, sets `truncated: true`, and `nextStartAt`
  continues it. File names cap at 512 characters and other strings at 255,
  marked with `…`, so every page advances. A missing `issue` is refused before
  any request.
- **Download:** `jira_download_attachment` with `attachmentId` (digits, as the
  listing gives it) reads the metadata (`GET /rest/api/3/attachment/{id}`), then
  the bytes (`GET /rest/api/3/attachment/content/{id}`). Both paths are built
  from the id alone; a URL in the metadata is never followed. A declared size
  over the limit is refused before the content request; a stream that runs over
  it is refused with nothing staged. The file lands in the session's attachment
  store with source `jira`, and the result is
  `{ status: "saved_attachment", attachment, sessionAttachment }`, where
  `sessionAttachment` holds `id`, `name`, `mimeType`, `size` and `path`. The
  bytes never enter the agent's context: it inspects them with
  `read_attachment`, `convert_pdf` or `convert_xlsx`, reads `path` in parts, or
  copies the file into the KB with `kb_write` (`sourceAttachmentId`). It can
  also change the file and attach it back with
  `jira_mutate_issue operation=uploadAttachment`.
- **Upload:** `jira_mutate_issue operation=uploadAttachment` takes an `issue`
  and exactly one of `sourceAttachmentId` (a current-session attachment) or
  `sourcePath` (an absolute path to a regular file on this host). The optional
  `fileName` defaults to the source name. Prepare checks the issue and its
  filenames (4 MiB), `CREATE_ATTACHMENTS` permission (64 KiB), and attachment
  settings (64 KiB). It refuses if attachments are disabled. The site's
  `uploadLimit`, when valid and smaller, lowers the local freeze bound before
  any copy is written. In client mode Pandeck freezes on its own host and
  declares the copies to the edge, which checks the site limit before a card can
  be raised. A same-name attachment warns but does not block the proposal: Jira
  keeps both files.

  The card names the file, size, type and source. Approval (including an
  automatic approval under the `jira:uploadAttachment` session grant) checks the
  frozen file's SHA-256 before sending one multipart POST. The digest is not
  shown. A missing or changed staged file fails without a write. If prepare
  fails before the card is committed, it discards this proposal's host-path
  copies. Committed cards keep their copies even after approval, rejection or
  expiry. Existing session attachments are pinned, not copied or removed. In
  client mode Pandeck sends the approved bytes through the gateway upload store
  before apply, and the edge sends the multipart POST. The edge refuses
  two-phase calls without an upload context before contacting Jira. Deploy the
  edge first (see `docs/workers.md` "Gateway uploads").

  On `/mcp` (Task-1470) the harness first sends each file to the gateway with
  `gateway_upload_begin` and its upload commands, then names it in an item with
  `issue`, `sourceUploadRef`, `fileName` (required, 1-255 characters, the name
  declared at begin), `size` and `sha256`, all as declared; `sourceAttachmentId`
  and `sourcePath` are not offered there. A call takes every file of one begin,
  at most 10 and 100 MiB together, and the edge checks each one's bytes and
  digest before reading the credential; any mismatch writes nothing. The result
  repeats each item's `fileName`, `size` and `sha256`. There is no card: the
  harness's own prompt, which shows those fields, is the approval
  (`docs/workers.md` "`/mcp` transfers", user guide `docs/gateway-mcp.md`).

- **Never through `jira.api`:** all three refuse the gateway credential variant
  before any request, since its read drops the byte bound. Client mode uses the
  gateway's own file tool instead.
- **Edge texts:** every edge failure is a fixed text chosen by reason or HTTP
  status: an invalid id, not found or not visible (404), the credential's remedy
  (401/403), over the limit (naming `maxBytes` and the route's cap), metadata
  over its read, a list over its read, or failed. None quotes Jira's body, a
  file name or a URL.

| Path                           | Default    | Override                                                                                                          | Ceiling and why                                                       | Beyond the ceiling |
| ------------------------------ | ---------- | ----------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- | ------------------ |
| Attachment list, Jira read     | n/a        | none                                                                                                              | 4 MiB of issue JSON (memory; the edge `jira.api` bound)               | Fixed refusal      |
| Attachment list, result        | 50 entries | `maxResults` ≤ 100; `startAt`/`nextStartAt`                                                                       | 50,000 serialized characters (edge answers 60,000)                    | Page on            |
| Attachment metadata, Jira read | n/a        | none                                                                                                              | 256 KiB                                                               | Fixed refusal      |
| Download, local                | 50 MiB     | `maxBytes` ≤ 100 MiB                                                                                              | 100 MiB held in memory                                                | Task-1705          |
| Download, client mode          | 50 MiB     | `maxBytes` ≤ 100 MiB                                                                                              | the edge's file permit and the 102 MiB link frame                     | Task-1705          |
| Download, `/mcp`               | 50 MiB     | `maxBytes` ≤ 100 MiB; above 11,534,336 B a one-time download command                                              | the edge's file permit, as in client mode                             | Task-1705          |
| Upload, local                  | 100 MiB    | None; a lower site limit applies                                                                                  | 100 MiB per file                                                      | Task-1705          |
| Upload, client mode            | 100 MiB    | None; a lower site limit applies                                                                                  | 100 MiB per file and per proposal                                     | Task-1705          |
| Upload, `/mcp`                 | 100 MiB    | None; a lower site limit applies                                                                                  | 100 MiB and 10 files per `gateway_upload_begin`, sent before the call | Task-1705          |
| After download                 | n/a        | `read_attachment maxCharacters`; Read with offset/limit on `path`; `convert_pdf`/`convert_xlsx` by `attachmentId` | their own bounds                                                      | n/a                |

Retained ceilings and absences: Jira's issue read has no attachment paging, so
an issue whose attachment list exceeds 4 MiB of JSON cannot be listed; a file
over 100 MiB cannot be downloaded or uploaded until Task-1705. On `/mcp` a file
of at most 11,534,336 bytes arrives in the result; a larger one, up to the
call's limit, arrives as a one-time download command (Task-1714;
[gateway-mcp.md](gateway-mcp.md#download-large-files)). Jira attachments cannot
be deleted or renamed by these tools.

## Tempo (OAuth 2.0)

Static deployment config (`config.ts`):

- Client id: the app config's `tempo.oauthClientId`, overridden by
  `ASSISTANT_TEMPO_OAUTH_CLIENT_ID` or `TEMPO_OAUTH_CLIENT_ID`.
- Client secret: only `ASSISTANT_TEMPO_OAUTH_CLIENT_SECRET` from the private
  deployment environment. The former `TEMPO_OAUTH_CLIENT_SECRET` alias is
  discarded, not accepted. A `configured` projection reports whether the id and
  secret are both present.

Runtime settings (`tempo.json`, reworked by `tempoSettings.ts`) — Tempo-only:

- `enabled`, `apiBaseUrl` (defaults to the public Tempo Cloud API).
- OAuth state: `accessToken`, `refreshToken`, `accessTokenExpiresAt`,
  `oauthState`, `oauthStateCreatedAt`, `oauthRedirectUri`.
- `authorAccountId` (cached after first Jira resolution).
- Public projection: `enabled`, `apiBaseUrl`, `redirectUri`,
  `oauthClientConfigured`, `refreshTokenConfigured`, and the connected account
  id when known. Tokens are never sent to the browser.

The reworked module drops the combined shape's `tempoToken`, `jiraHost`,
`atlassianEmail`, and `atlassianToken` — those now belong to Jira. There is **no
migration**: the stale combined `tempo.json` is wiped and the app starts clean.

### OAuth flow (mirrors Google Workspace)

- HTTP routes in `index.ts`: `GET /api/tempo/oauth/start` (302 redirect to the
  Tempo authorization URL) and `GET /api/tempo/oauth/callback` (renders
  `oauthHtml`). Both are added to the unauthenticated-path allowlist alongside
  the Google/Slack callbacks, and `oauthHtml`'s provider union gains `"tempo"`.
- CSRF `state` validation, authorization-code exchange, access + refresh token
  persistence in `tempo.json`, and refresh-on-expiry (`ensureTempoAccessToken`).
- **Connect** and **Reauthorize** both navigate to `/api/tempo/oauth/start`.
  **Disconnect** is a settings patch that clears the stored tokens/state.
- Connection test / token refresh: `ensureTempoAccessToken` refreshes when the
  access token is missing or within 60s of expiry, then the test calls Tempo
  `GET {apiBaseUrl}/worklogs?limit=1` with the bearer token.
- Registered redirect URL: `<public assistant origin>/api/tempo/oauth/callback`.

Concrete Tempo OAuth 2.0 (authorization code) endpoints, pinned against Tempo's
docs:

- **Authorize** (instance-hosted, on the Atlassian site = `JIRA_HOST`):
  `https://<JIRA_HOST>/plugins/servlet/ac/io.tempo.jira/oauth-authorize/` with
  `client_id`, `redirect_uri`, `response_type=code`, `state`, and
  `access_type=tenant_user` (user-scoped authorization; Tempo uses `access_type`
  instead of OAuth scopes).
- **Token** (`POST https://api.tempo.io/oauth/token/`,
  `application/x-www-form-urlencoded`): code exchange
  (`grant_type=authorization_code`, `client_id`, `client_secret`,
  `redirect_uri`, `code`) and refresh (`grant_type=refresh_token`, …,
  `refresh_token`); response carries `access_token`, `expires_in`, and
  `refresh_token`.
- No OAuth `scope` parameter is sent.

### Client mode: Tempo through the gateway

In gateway client mode (Task-1608) the client link installs `remoteTempo.ts`'s
port, and from then on every Tempo call goes out as `tempo.api` (gateway client
1.12, `docs/workers.md` "Tempo API forwarding"): `tempo_list_worklogs`, the
`tempo_mutate_worklogs` proposal's account read, the approved worklog card's
writes, `tempo_export_worklogs` and the Settings Test. The edge adds the user's
Tempo API token from the gateway's page and calls the fixed
`https://api.tempo.io/4`; the token needs Tempo's worklog view and manage and
account view permissions. `getTempoToolConfig()` then answers
`{gateway: true, authorAccountId, jira}` instead of `{apiBaseUrl, accessToken}`
(the `TempoAuth` union), and every caller routes through
`tempoWorklogFetch.ts#tempoCall` with a named route (`worklogs.list`,
`worklogs.search`, `worklogs.create`, `worklogs.update`, `accounts.list`), the
same path, query and body as the local URL.

- **No local credential, no fallback.** Client mode never reads the local access
  or refresh token, never refreshes OAuth and never uses a custom `apiBaseUrl`:
  a stored non-default base is refused with a fixed text. The port stays
  installed whatever the edge's version or link state, so an edge before 1.12, a
  disconnected link or any gateway failure fails the call with a fixed text from
  `remoteTempo.ts` instead of reaching Tempo another way.
- **Reads** keep the shared policy below: `tempoCall` runs them through
  `httpRetry.ts#retrying`, so a Tempo 429/502/503/504, a transient gateway code
  (`failed`, `timeout`, `tempo_busy`, `gateway_unavailable`) or a lost answer is
  asked again with the same attempts, `Retry-After`, backoff and `onRetry`.
  Fixed refusals (`key_not_connected`, `tempo_not_offered`, `vault_locked`, …)
  are final. Page size stays 1000.
- **Writes** (`worklogs.create`, `worklogs.update`) make exactly one `tempo.api`
  request, whatever comes back: a 429 or 503, a busy or failed code, an
  unreachable gateway or an answer lost after sending fails that row, and the
  user decides whether to write again. `remoteTempo.ts` itself never repeats a
  request.
- **Answers.** A non-2xx status throws `Tempo API returned HTTP <status>:` with
  at most 400 characters of Tempo's body, as locally; a 401 says the gateway's
  token was rejected and to enter a new one on the gateway's page.
- **Jira** enrichment and the proposal's Jira reads keep using
  `getJiraReadConfig()`, the gateway Jira variant in client mode.
- **OAuth** start and callback refuse client mode with a fixed text, and
  Settings shows the gateway card (`docs/settings.md` "Tempo in client mode").

## Reading worklogs at scale

Tempo's list endpoint is paged and never reports a total, and Jira answers bulk
enrichment with HTTP 429. The read tools therefore share one contract
(`tools/tempo/tempoWorklogFetch.ts`, `tempoJiraJoin.ts`, `tempoReportRows.ts`):

- **Never silently truncate.** `tempo_list_worklogs` takes `offset` and
  `maxResults` (page size, ≤ 1000) and answers `nextOffset`/`exhausted`; a
  non-null `nextOffset` is the raw Tempo offset to continue from, also when a
  client-side author filter dropped part of a page. Ranges longer than a page
  belong to `tempo_export_worklogs`.
- **Server-side filters.** `projectKeys`/`issueKeys` are resolved to Jira ids
  (project ids cached a week under `DATA_DIR/cache/jira/projects-<host>.json`,
  issue ids through `POST /rest/api/3/issue/bulkfetch`) and sent to Tempo's
  `POST /worklogs/search`; numeric ids pass through so the filter also works
  with Jira off.
- **Jira is optional per call.** `jiraEnrichment: false` skips every Jira call
  (raw issue ids only; symbolic key filters and uncached own-author filtering
  are refused with guidance) so a Tempo read cannot fail on a Jira rate limit.
- **Compact output.** `output: "totals"` with `groupBy` (issue, project, author,
  date, month, activity, issueType) returns aggregate rows and no worklogs.
- **Retry, reads only.** `jiraClient` and the Tempo fetch go through
  `httpRetry.ts#fetchWithRetry` (in Tempo client mode its loop,
  `httpRetry.ts#retrying`): 429/502/503/504 and network errors retry up to five
  times, honoring `Retry-After`, otherwise exponential backoff with jitter; an
  aborted tool call stops the wait. GETs retry by default; a POST gets one
  attempt unless the caller opts in (`retry: true` on Jira JQL search and
  bulkfetch, and on Tempo `/worklogs/search`), so an issue, comment, link or
  worklog the server already committed is never replayed.

### Exports (`tempo_export_worklogs`, `tempo_export_report`)

`tempo_export_worklogs` extracts a whole range (all authors by default) into
`DATA_DIR/tempo-exports/<exportId>/`:

- `checkpoint.json` — parameters (resolved project/issue ids, author filter,
  requested `jiraFields`, unioned with any later request) and the date windows
  (`windowDays`, default 7) with their status. Each window is fetched completely
  (all pages), appended to `worklogs.jsonl`, then marked done. A failure throws
  with the `exportId`; calling again with `exportId` resumes at the first
  pending window. A crash between append and checkpoint repeats one window,
  which the read-side dedup (last write per worklog id wins) absorbs.
- `issues.json` / `users.json` — the Jira join cache: issue key, summary, type,
  status, project, labels and any requested `jiraFields` (`customfield_<id>`,
  flattened to display strings) plus account id → display name
  (`GET /rest/api/3/user/bulk`). The join runs after extraction, persists after
  every 100-issue batch, and on failure marks the export
  `jiraEnrichment: "partial"` instead of throwing — the Tempo rows are already
  on disk and a re-run with the same `exportId` completes the join without
  touching Tempo.
- `worklogs.csv` / `worklogs.json` / `manifest.json` — the deliverables: one row
  per worklog (date, start time, seconds/hours, issue id/key/summary/type/
  project/labels/URL, author id/name, activity, description, timestamps, extra
  fields), and the manifest with row count, total seconds, an order-independent
  sha256 over `worklogId:seconds` pairs, duplicates removed, issue/author counts
  and enrichment state. Links are `/api/files/...` download URLs; the files are
  never copied into chat.

`tempo_export_report` aggregates a complete export by the same dimensions plus
any joined `customfield_<id>`, with filters for a date sub-range (exact 2025
hours of an issue opened in 2024), issue keys, projects, authors, activities and
include/exclude labels; missing fields are joined into the cache first.
`persist: true` writes the whole aggregate as `report-<stamp>.csv` beside the
export. Without `exportId` it lists the exports and their state. Neither tool
writes to Tempo or Jira.

## Tool gates

`IntegrationToolGates` replaces the single `jiraTempo` gate with independent
`jira` and `tempo` booleans:

- `integrationToolsForGates`: `jira` gates the five Jira tools
  (`jira_get_issue`, `jira_search_issues`, the consolidated `jira_lookup`,
  `jira_download_attachment`, `jira_mutate_issue`); `tempo` gates the four Tempo
  tools.
- `assistantIntegrationTools()`: `jira: getJiraSettings().enabled`,
  `tempo: getTempoSettings().enabled`.
- Tool-level credential checks remain defense in depth. Tempo tools additionally
  consume the Jira config for enrichment and degrade (raw ids) rather than
  failing when Jira is off.

## Protocol (`app/shared/protocol.ts`)

- **Jira (new):** `JiraSettings`, `JiraSettingsPatch`, `JiraConnectionStatus`.
  Client messages: `updateJiraSettings`, `saveAndTestJiraSettings`,
  `testJiraSettings`. Server message: `jiraStatus`.
- **Tempo (reshaped):** `TempoSettings` (OAuth-shaped, analogous to
  `GoogleSettings`, with `credentialStore: "local" | "gateway"`),
  `TempoSettingsPatch` (`enabled?`, `apiBaseUrl?`, `clearTokens?`),
  `TempoConnectionStatus`. Server message: `tempoStatus`.

  The Task-32/33 deliverable "OAuth connect / reauthorize / disconnect + update
  apiBaseUrl + status" is realized **exactly like Google Workspace** — there are
  **no** dedicated connect/reauthorize WebSocket messages; the protocol is:
  - **Connect / Reauthorize** — the Settings UI navigates the browser to the
    HTTP route `GET /api/tempo/oauth/start` (both use the same route;
    reauthorize re-runs consent). This is deliberately not a WebSocket message.
  - **Disconnect** — client message `updateTempoSettings` (or
    `saveAndTestTempoSettings`) with a `TempoSettingsPatch` carrying
    `clearTokens: true`.
  - **Update apiBaseUrl / enabled** — `updateTempoSettings` /
    `saveAndTestTempoSettings` with the non-secret fields.
  - **Status / test** — client message `testTempoSettings` → server
    `tempoStatus`.

- `AppSettings` in `settings.ts` gains `jira: getJiraSettings()` alongside the
  reshaped `tempo: getTempoSettings()`.

## Settings UI (`app/web`)

The single "Jira & Tempo" section becomes two independent settings pages —
`jira` and `tempo` nav entries (`settingsSections.tsx` + the `SettingsSection`
ids in `useSessionRouting.ts`), each rendering its own card in
`SettingsPage.tsx`, matching Google/Slack styling and status affordances. Both
auto-verify existing credentials when opened:

- **Jira page:** enable toggle, `atlassianEmail`, API token paste + clear, Save
  & Test with status. `jiraHost` is shown read-only (static config), not edited.
  Jira keeps the explicit token-entry + test in its primary flow because it has
  no OAuth round-trip.
- **Tempo page:** enable toggle, `apiBaseUrl`, OAuth Connect / Reauthorize /
  Disconnect (popup + auto-verify on completion) with connection status, and a
  note that Tempo needs the Jira integration for issue enrichment (raw issue ids
  when Jira is disabled).
