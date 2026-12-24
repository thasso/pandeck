# Confluence integration

Confluence is a Cloud wiki integration that reads pages as Markdown and writes
them through the same approval gate Jira mutations use. It is a separate
integration from Jira with its own `confluence` tool gate, but it holds **no
credentials of its own**: it is the same Atlassian site, reached with the same
account email and API token that `jiraSettings.ts` stores.

## At a glance

|                          |                                                                                                                                                                                                                                                                   |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Auth model               | Atlassian Basic auth, borrowed from the Jira integration                                                                                                                                                                                                          |
| Runtime settings file    | `DATA_DIR/settings/confluence.json` (only `enabled`)                                                                                                                                                                                                              |
| Static deployment config | `confluenceHost` (`config.ts`, defaults to `jiraHost`)                                                                                                                                                                                                            |
| Tool gate                | `confluence`                                                                                                                                                                                                                                                      |
| Owning modules           | `app/server/src/confluenceSettings.ts`, `app/server/src/atlassian/`, `app/server/src/confluenceRead.ts`, `app/server/src/confluenceMutate*.ts`, `app/server/src/confluenceAttachmentChange.ts`, `app/server/src/confluenceMutationErrors.ts`, `tools/confluence/` |
| Agent tools              | 5: search, get_page, lookup, download_attachment, mutate_page (`confluence_` prefix)                                                                                                                                                                              |
| Approval kind            | `confluencePage`                                                                                                                                                                                                                                                  |

## Credentials come from Jira

`getConfluenceToolConfig()` composes `CONFLUENCE_HOST` with the credentials
`getJiraCredsIfAvailable()` returns. Unlike Tempo, Confluence cannot degrade
when Jira is off — every Confluence call is authenticated — so its tools fail
fast with a message naming Settings → Jira rather than returning a partial
answer. The two gates stay independent: enabling Jira never exposes Confluence
tools, and the Settings page for Confluence offers only an enable switch, the
read-only host, and a connection test.

`CONFLUENCE_HOST` comes from `ASSISTANT_CONFLUENCE_HOST` → `app.json`
`confluence.host` → `JIRA_HOST`. The fallback is the normal case; the override
exists for a deployment that splits the two products across hosts.

The connection test calls `GET /wiki/rest/api/user/current` for a name and
accountId, and falls back to `GET /wiki/api/v2/spaces?limit=1` when a site
refuses the identity call — reachability is what the tools actually need.

## Client mode

In gateway client mode (Task-1439, `docs/workers.md` "Client mode") the agents'
Confluence tools are the gateway's: the catalog's `gateway-confluence` group,
gated by `gatewayConfluence` (the gateway is connected and Confluence is
`enabled`; Jira's toggle plays no part), replaces the local group. Its three
reads are offered: `confluence_search`, `confluence_get_page` and
`confluence_lookup`, with the edge's names and schemas, run with the gateway's
Atlassian connection. The edge's `confluence_mutate_page` (below) is offered
too, in two phases: it prepares on the gateway and raises the local
`confluencePage` approval card, which the gateway applies once approved, never
locally (`docs/approvals.md` "Gateway-prepared cards", `docs/workers.md`
"Gateway writes"). So is `confluence_download_attachment` (Task-1441): the edge
downloads with the gateway's connection and sends the file back, and Pandeck
checks its size and digest, stages it into the session's attachments and answers
the local tool's result (`docs/workers.md` "Gateway file tools").
`remoteTools.ts` accepts no other Confluence name. With Confluence off a call
answers the local tools' text, "Confluence tools are disabled. Enable them in
Settings → Confluence."

Settings → Confluence then reads no local credential. `ConfluenceSettings` gains
`credentialStore: "gateway"`, and `credentialsAvailable` says whether the
gateway's last Atlassian status had a credential stored, without verifying it.
The connection test makes no call: it says the connection is the gateway's and
points to Settings → Jira to test it, or that the gateway has none stored. The
card reads "Uses the gateway's Atlassian connection (Settings → Jira)." Outside
client mode the projection has no `credentialStore` key and nothing changes.

## Two API versions, on purpose

Pages, spaces, comments, labels and attachments are read and written on **v2**
(`/wiki/api/v2`). CQL search never moved to v2, so `confluence_search` uses
**v1** (`/wiki/rest/api/search`), and label writes are v1 as well
(`/wiki/rest/api/content/{id}/label`), as are attachment uploads, which v2 has
no endpoint for. `atlassian/confluenceClient.ts` owns both and
`atlassian/atlassianFetch.ts` is the single transport, shared with
`jiraClient.ts`: reads retry through `httpRetry.ts` because Atlassian answers
bulk work with 429, and a write gets ONE attempt so a page the server already
committed is never replayed.

Two API details cause most failures and are handled centrally:

- An ADF body travels as a JSON **string** in `body.value`, never as a nested
  object (`adfBodyPayload`).
- `/wiki/api/v2/pages/{id}/footer-comments` returns only top-level comments;
  replies need `/wiki/api/v2/footer-comments/{id}/children`, which
  `confluence_get_page` walks so a discussion does not read as unanswered.

## Formatting: ADF both ways

Confluence and Jira share Atlassian Document Format, so the converters live in
`app/server/src/atlassian/` and serve both products:

- **Write** — `adfFromMarkdown.ts#markdownToAdf` maps CommonMark/GFM to native
  ADF (headings, marks, links, lists, task markers, quotes, code, rules,
  tables). Raw HTML is preserved as an HTML code block and images become linked
  alt text: a real Confluence image needs an uploaded attachment plus
  `mediaSingle`/`media` nodes. Attachments can be uploaded, but a body does not
  create the nodes that embed them.
- **Read** — `adfToMarkdown.ts` renders the much wider node set a page uses.
  Tables become GFM, panels become labelled blockquotes, expands keep their
  title, task and decision lists become checkable items, `status` and `date`
  render inline, layouts flatten to sequential blocks, and macros
  (`extension`/`bodiedExtension`/`inlineExtension`) become a visible
  `[macro: name param=value]` marker with their body underneath. Media becomes
  `[attachment: name]`. **Nothing renders as an empty string**: a silently
  dropped macro reads as a page that says less than it does.
- **Legacy fallback** — a page whose content predates the current editor can
  answer `atlas_doc_format` with an empty body. `fetchPageWithBody` then
  re-requests `body-format=storage` and `storageToMarkdown.ts` converts the
  XHTML with Turndown plus explicit rules for tables, `<ac:structured-macro>`
  and `<ri:attachment>`. The page reports which representation it came from as
  `bodySource`.

## Writes never round-trip a page through Markdown

`markdownToAdf` can only produce the nodes Markdown has. Rebuilding a page from
its own Markdown rendering therefore deletes every macro, layout and image on
it. The write path is built around that fact:

- **`append` (the default) and `prepend` splice ADF.** `spliceAdf` concatenates
  the new document's blocks with the page's existing ADF blocks, so untouched
  content — including everything Markdown cannot express — survives verbatim.
- **`replace` is the only destructive placement.** It has to be named
  explicitly. `lossyAdfNodes` lists the node types the page holds that Markdown
  cannot carry back; they travel on the proposal as `lossyNodes`, the tool
  reports them as a warning, and the approval card states them above the Approve
  button.
- **A legacy storage-format page refuses `append`/`prepend`** with an error
  telling the agent to confirm a rewrite and propose `replace` instead: there is
  no ADF to splice into, and silently rewriting the page would be the worst
  outcome.
- **The splice target is a CHECKED document, not "some JSON".** `parseAdfBody`
  requires a root `{ type: "doc", content: [...] }`; `"text"`, `{}` and `[]` all
  parse as JSON but have no blocks, and splicing into one would write the
  addition alone over the page. Anything else is treated as no ADF at all, which
  sends the read to the storage fallback and makes the write refuse. `spliceAdf`
  takes that validated document as its type, so the check cannot be skipped by a
  new caller.

## Version safety

An approval can sit unanswered for minutes. `confluence_mutate_page` records the
page version it prepared against as `baseVersion`; `readVerifiedPage` re-reads
the page at execution and refuses when the version moved, rather than writing
`version.number = n+1` over somebody else's save. Confluence's own optimistic
locking would not catch this, because the executor would be sending the newer
number.

Three properties make that guard total rather than best-effort:

- **Every write to an existing page verifies**, including `delete`. A delete has
  no version precondition in the API and nothing to undo afterwards, so it gets
  the same re-read; the remaining window is one round trip rather than the whole
  approval wait, and the API cannot close it entirely.
- **A page that reports no version cannot be proposed against at all.** Staging
  refuses, because an absent `baseVersion` leaves nothing to compare later.
- **A missing `baseVersion` at execution is a refusal, not a skipped check.** A
  card persisted before that staging rule existed fails instead of writing
  unverified.

## Deletes go to the trash, once

`confluence_mutate_page` never deletes permanently. The only content DELETEs are
`DELETE /wiki/api/v2/pages/{id}` and `DELETE /wiki/api/v2/attachments/{id}`,
each with no query string, and the only other DELETE removes a label (v1). No
module has an operation, flag or parameter for a permanent delete.

A `delete` or `deleteAttachment` goes ahead only when the deleted resource is
reported with `status` exactly `current`. The check runs on reads the tool
already makes: the page or attachment read at staging, and the verify read at
execution, after its version check. Anything else refuses, a missing status
included, because a read that says nothing about state proves nothing. The
refusals are "Page <id> is not confirmed current (status <s>); nothing was
deleted." and "<file name> is not confirmed current (status <s>); nothing was
deleted.", where `<s>` is the status only when it matches `^[a-z_]{1,20}$` and
`unknown` otherwise. So replaying an approved delete sends no second DELETE: the
second verify read finds the item trashed, without a status, or gone (404).
Every other operation ignores status.

`requireCurrentForDelete` in `app/server/src/confluenceMutationErrors.ts`
enforces this; `confluenceMutate.ts`, `confluenceMutateApply.ts` and
`confluenceAttachmentChange.ts` call it from their delete paths only. It is
proof from the read, not a conditional DELETE: as with the version check, a
change made elsewhere between the read and the DELETE is not caught.

## Tool surface

- **`confluence_search`** — CQL search. Named filters (`text`, `title`,
  `spaceKeys`, `label`, `type`, `updatedSince`) compile to CQL, with a raw `cql`
  escape hatch used verbatim. Returns compact rows (id, title, space, url,
  excerpt) and never a body; `nextStart` continues the listing.
- **`confluence_get_page`** — one page as Markdown, `maxChars` bounded (12000
  default, 1000 floor) with an explicit `truncated` flag. Comments (with
  replies), labels, children and attachments are opt-in. Reports `lossyNodes`,
  `bodySource` and `version`.
- **`confluence_lookup`** — discovery and continuation in one tool: `spaces`,
  `pageTree` (the direct children of a page, or every page in a space at any
  depth — the v2 space endpoint is not root-only), `labels`, `attachments`,
  `comments`, and `replies` for one comment's thread. Every kind takes
  `maxResults` and `cursor` and returns `nextCursor`.
- **`confluence_download_attachment`** — one attachment, by id or by page and
  file name, into the session attachment store (source `confluence`). The result
  is the session attachment id and host path, never the bytes, so the file
  continues into `read_attachment`, `convert_pdf`, `kb_write` or an upload. 50
  MiB by default, 100 MiB at most; a larger file is refused rather than
  truncated.
- **`confluence_mutate_page`** — approval-gated `create`, `edit`, `comment`,
  `delete`, `uploadAttachment` and `deleteAttachment`, at most 10 items per
  approval. Every item is validated against the live site before the approval is
  staged, so a missing space, an unreadable page or an unsupported placement is
  a tool error rather than an approval that can only fail.

The three reads share their schemas, descriptions and runs with the credential
gateway's edge (`app/server/src/confluenceRead.ts`), which offers them to
enrolled machines with the user's own Atlassian credential. The edge answers the
same payload compact, with fixed error texts and a 60,000-character result
ceiling: `docs/workers.md` "Tools on the edge". All three schemas refuse unknown
arguments.

`confluence_download_attachment` shares its schema, description and download
core with the edge too (`app/server/src/confluenceDownload.ts`, Task-1441). The
edge's tool (`gatewayTools/confluenceDownload.ts`) answers fixed texts and the
file's bytes, one transfer at a time per edge: `docs/workers.md` "File answers".
On `/mcp` it has the client default and cap (50 MiB and 100 MiB, Task-1714). It
returns a file of at most 11,534,336 bytes inside the result (Task-1441 P7b): a
small UTF-8 text file as text, a small PNG, JPEG, GIF or WebP image as an image,
and any other file as a saved file, after a JSON part with the attachment's
metadata and the file's name, type, size and SHA-256. A larger file comes back
as that JSON with `transport` and a one-time download command instead
(`docs/workers.md` "`/mcp` file results";
[gateway-mcp.md](gateway-mcp.md#download-large-files)).

`confluence_mutate_page`'s prepare and apply live beside `tools/confluence/` in
modules the local tool and the edge share: `confluenceMutate.ts` (schema,
description, prepare), `confluenceMutateApply.ts` (apply),
`confluenceAttachmentChange.ts` (attachment staging and apply) and
`confluenceMutationErrors.ts` (typed errors, signal helpers and the delete
guard). The local tool wraps them with its settings, the session attachment
store and the approval card. `docs/workers.md` "Tools on the edge" lists their
seams.

The edge offers `confluence_mutate_page` too (Task-1463 P5b,
`app/server/src/gatewayTools/confluenceMutatePage.ts`), with the user's own
Atlassian credential and no approval card: the client's approval of the call is
the user's consent, and Confluence changes as soon as the call runs. Its
schema's structure is the local one. It differs as follows:

- **Uploads come from the caller's machine.** In client mode (Task-1441 P8a)
  Pandeck freezes each source into the session's attachments, the card shows the
  file as the local card does, and on approval Pandeck sends the approved bytes
  to the edge before the apply that writes them (`docs/workers.md` "Gateway
  uploads" and "Client-mode uploads"). On `/mcp` (Task-1470) the harness first
  sends each file with `gateway_upload_begin` and its upload commands
  (`docs/workers.md` "`/mcp` transfers", user guide `docs/gateway-mcp.md`). Its
  `uploadAttachment` item then names `sourceUploadRef`, `fileName` (required,
  1-255 characters, as declared at begin), `size` and `sha256` instead of
  `sourceAttachmentId` or `sourcePath`. One call takes every file of one begin,
  at most 10 and 100 MiB together; the edge checks each file's bytes and digest
  before reading the credential, and any mismatch writes nothing. With
  `attachmentId` (a new version) `fileName` must equal that attachment's title,
  else the call is refused with nothing written. The result repeats each item's
  `fileName`, `size` and `sha256`, which the harness's prompt showed for
  approval.
- **A sign-in from before the upload scope gets a 403.** Uploads need
  `write:confluence-file`, which the gateway asks for since Task-1439 P1. A user
  whose Atlassian grant is older keeps the old scopes, so Confluence refuses the
  upload with 403. The POST has left by then, so the card fails with "Some
  failed changes may have been partly written before they failed; …"
  (`docs/approvals.md` "Gateway-prepared cards") although nothing was written.
  Reconnect Atlassian on the gateway's page, then ask for the upload again.
- **Deletes follow the gateway's scope list.** A `delete` runs only when the
  scope list the gateway asks Atlassian for holds `delete:page:confluence`, and
  a `deleteAttachment` only when it holds `delete:attachment:confluence`;
  otherwise the whole call is refused the same way. The default list holds both.
  They stay trash only, behind the same positive-status check as the local tool
  ("Deletes go to the trash, once"), which does not catch a change made
  elsewhere between the read and the DELETE.
- **Links are vetted.** Confluence gives a link in one of two kinds. A
  site-relative `_links.webui` becomes an absolute link on the site, kept when
  it passes the edge's link rules. An absolute link, which the core passes
  through as Confluence gave it, is kept only when it lies under
  `https://<site>/`; a link to any other host is omitted, and the row keeps its
  page id.
- **The result is compact and bounded.** Ids, versions and texts are checked and
  capped, and the answer stays under 55,000 characters. After a timeout or
  interrupt, wait 60 s before reading the pages or retrying.

`docs/workers.md` "Tools on the edge" ("Confluence write") holds the full
contract: deadlines, texts, caps and the shrink order.

## Attachments

Attachment writes live in `app/server/src/confluenceAttachmentChange.ts` and
ride the same `confluencePage` approval as page writes, with an `attachment`
object on the item. `tools/confluence/confluenceAttachments.ts` keeps the
session attachment store side: freezing an upload's bytes and reading them back.

- **`uploadAttachment`** takes its bytes from `sourceAttachmentId` (a session
  attachment) or `sourcePath` (an absolute host path). The file name defaults to
  the source's; naming an attachment the page already has, or passing its
  `attachmentId`, uploads a new version of it, and `versionMessage` becomes the
  version comment. A new file posts to `…/child/attachment`, a new version to
  `…/child/attachment/{id}/data`, both multipart with
  `X-Atlassian-Token: no-check` ("The upload body is streamed").
- **`deleteAttachment`** moves one attachment to the trash through
  `DELETE /wiki/api/v2/attachments/{id}`, only when it is reported `current`
  ("Deletes go to the trash, once").

**What uploads is what was approved.** Staging copies a host file into the
session attachment store and records the copy's id and SHA-256 on the item. A
session attachment source is pinned the same way. Execution re-hashes the staged
bytes and refuses on a mismatch or a missing file, so editing the source after
proposing does not change the upload.

**The upload body is streamed** (Task-1441 P8a,
`app/server/src/atlassian/multipartUpload.ts`). Every upload, local or on the
gateway's edge, sends one `multipart/form-data` body that is byte for byte what
`FormData` would send, a `file` part and then the fields, except for the
boundary. It is pulled in pieces of at most 1 MiB, each a fresh copy of the
already verified bytes, never a view, so the bytes are never held a second time
as a `Blob` or a whole body. `atlassianFetch` sends it with `duplex: "half"`, an
explicit `Content-Length` and no retry. Each piece is hashed before it is handed
to fetch; only when the digest equals the approved SHA-256 does the body go on
with the CRLF, the fields and the closing boundary. Otherwise the stream errors
and no closing boundary is ever sent, so Confluence never sees a complete body.
Such a failure reaches the card as may have written, never as nothing written:
the request had started. Two designs are rejected for any upload, after
measurement on both runtimes: file-backed Blobs (`fs.openAsBlob`, `Bun.file`),
which on Bun silently uploaded a file changed after its check and on Node
crashed the process with an uncaught `NotReadableError`, and keeping `FormData`,
which held about four times the file on Node.

**Attachments carry their own version guard.** Confluence versions an attachment
separately from its page, so page `baseVersion` says nothing about it. Staging
records the version of the attachment an upload replaces or a delete removes,
and execution re-reads it and refuses on drift. The same thing happens when a
proposed new file finds that a file with the same name was added in the
meantime. An attachment item neither needs nor records a page version.

**Downloads send credentials only to the site.** `atlassianDownload` takes a
site-relative path only. Confluence redirects an attachment download to
Atlassian's media host with a signed URL; fetch drops `Authorization` on that
cross-origin hop.

## Nothing truncates silently

Every listing these tools read is paged, and each one answers with the cursor to
continue at: `nextStart` for CQL search, `nextCursor` for each
`confluence_lookup` kind, and `moreComments` / `moreLabels` / `moreChildren` /
`moreAttachments` beside the optional sections of `confluence_get_page`, plus
`moreReplies` on a comment whose thread ran past one page. A null cursor means
the list is complete. This mirrors the rule the Tempo read tools already follow
(`docs/jira-tempo.md`): a page that reads as complete when it is not is worse
than one that says it has more.

**Every cursor these tools report is accepted back by one of them.** That is the
half that makes the rule worth anything: a cursor with nothing to hand it to
only names what the reader cannot reach. `confluence_lookup` is the continuation
surface for all of them, which is why it carries `comments` and `replies` kinds
alongside the discovery ones — `moreComments` continues as `kind=comments` with
`page` and `cursor`, and `moreReplies` as `kind=replies` with the comment's
`commentId` and `cursor`. `moreReplies` is that cursor, not a boolean, for the
same reason.

## Protocol and UI

`app/shared/protocol.ts` carries `ConfluenceSettings`,
`ConfluenceSettingsPatch`, `ConfluenceConnectionStatus`, the client messages
`updateConfluenceSettings` / `saveAndTestConfluenceSettings` /
`testConfluenceSettings`, the server message `confluenceStatus`, and the
`confluencePage` approval body with `ConfluencePageMutationItemDisplay`.

The proposal's `currentBody` is clipped to 4000 characters on the server: it is
edit context for the card, not the page's content, and a full page body has no
business crossing the wire on every proposal.

`ConfluencePageApprovalBody.tsx` renders each item as the write it will be — the
action, the target page and space, the Markdown body as Confluence will show it,
label changes, and the loss warning for a `replace` or a `delete`. An attachment
item shows the file name, size, media type, whether it is a new file or which
version it replaces, where the bytes came from, and a trash warning for a
delete.
