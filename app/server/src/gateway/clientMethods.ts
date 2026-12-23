/**
 * Gateway client 1.0 (plan Task-1384 §2): what an enrolled client (a Pandeck
 * server, through its relay) and the gateway edge send each other over the
 * worker protocol's framing, on the edge's mutual-TLS client port. The client
 * is who its certificate names; every method acts on that client's leases and
 * its user's accounts only.
 *
 * - `client.hello {}` answers `{clientId, userId, forgejoInstance,
 *   pageOrigin?}`. From 1.15 the instance is the canonical pinned HTTPS base
 *   URL, or null when the edge serves no Forgejo instance. Older edges omit
 *   it. `pageOrigin` is the gateway page's origin, where the user connects
 *   their accounts and integrations, and `pageOffers` the integrations that
 *   page offers ({@link PAGE_OFFERS}; unknown names are dropped): both absent
 *   when the edge serves no page, and from an edge older than them. Optional
 *   both ways, so they need no minor.
 * - `accounts.list {}` answers `{accounts}`: the user's Claude and Codex
 *   accounts, `{id, provider, name, enabled, needsLogin}`. From 1.17 they
 *   also carry `loginRunning`, including in `accounts.changed`.
 * - `leases.grant {accountId, workerId, sessionId?}` answers `{leaseId,
 *   token}`, an engine lease owned by this client.
 * - `leases.client {accountId}` answers `{leaseId, token}`: the client's
 *   lease for its own one-shots and usage, revoking its earlier one for that
 *   account.
 * - `leases.bindSession`, `leases.revoke` and `leases.reconcileWorker` as in
 *   gateway control 1.x, on this client's leases only.
 *
 * - From 1.16, `accounts.update {accountId, name?, enabled?}` answers `{}`:
 *   sets the supplied fields on the user's own login or compatible account.
 *   At least one field is required and extra keys (including `userId`) are
 *   refused. Omitted fields and compatible endpoint revisions are unchanged.
 * - `accounts.remove {accountId}` answers `{}`: removes the user's account,
 *   its leases and any login it has running, and the token file the gateway
 *   made for it.
 * - `logins.start {kind, accountId?, name?}` answers `{loginId, accountId}`:
 *   a login for the user's account, or for a new one (`logins.ts`).
 * - `logins.input {loginId, text}` and `logins.cancel {loginId}` answer `{}`,
 *   for this client's logins only.
 * - From 1.17, `logins.clear {accountId}` answers `{}`: stops the current
 *   login on the user's own account, regardless of which actor started it.
 *   Extra keys (including `userId`) are refused. A committing login finishes.
 *
 * The user's integration credentials (Task-1397), the user always the
 * client's from the registry; a `userId` in a payload is ignored:
 *
 * - `integrations.set {integration, site, email, token}` checks the
 *   credential with the integration and stores it in the vault; answers
 *   `{connected: true, kind: "token", site, email, displayName?,
 *   accountId?, connectWith}`. A gateway whose page offers "Sign in with
 *   Atlassian" (Task-1411) refuses every set `integration_sign_in_required`.
 * - `integrations.clear {integration}` answers `{}`.
 * - `integrations.status {integration, check?}` answers `{connected, kind?,
 *   site?, email?, displayName?, accountId?, problem?, connectWith}`: `kind`
 *   (`token` or `oauth`) and `site` whenever a credential is stored, `email`
 *   for an API token (an OAuth record has none), and with `check` whether it
 *   works; `problem: "rejected"` with `kind: "oauth"` also when the vault's
 *   OAuth refresh was refused. Never a token.
 * - `connectWith` on both says how this gateway makes a new connection:
 *   `oauth` on its page, or `token` through `integrations.set`. An older edge
 *   answers without it or `kind`.
 * - From 1.14 (Task-1631, Task-1464) `integrations.status` also takes
 *   `integration: "github"`, answering `{pat: null}` when the gateway takes
 *   no personal access tokens, else `{pat: {configured: false}}` or `{pat:
 *   {configured: true, login, problem?}}` (with `check`, one `GET /user`);
 *   `"slack"`, answering `{connected: true, teamName?}` or `{connected:
 *   false, problem?}`; and `"google"`, answering `{connected: true, email}`
 *   or `{connected: false, problem?}`. Never a token, its kind, when it was
 *   added or a scope. `integrations.set` and `integrations.clear` stay
 *   Atlassian's.
 * - From 1.15 (Task-1632), `integrations.status` also takes `"forgejo"`,
 *   `"context7"` and `"brave"`: see `ForgejoStatusAnswer` and
 *   `KeyedStatusAnswer`. `check: true` probes the stored credential once.
 *
 * The edge's tools (Task-1398), run with the client's user's credential:
 *
 * - `tools.list {}` answers `{tools}`: each `{name, description,
 *   inputSchema, effect, actionKey}`, and `twoPhase: true` on a write tool
 *   that runs as `tools.prepare` and `tools.apply` (1.1, Task-1463 P6a), or
 *   `file: {limitParam, defaultBytes, maxBytes}` on a file tool (1.2,
 *   Task-1441 P7a). From 1.13 (Task-1551) the list holds only the tools the
 *   user's tool exposure policy offers to Pandeck, and to a 1.13 client the
 *   answer adds `localToolsOff`: the sorted names of the tools Pandeck hosts
 *   itself (its GitHub writes and `github_get_ref_checks`) that the user
 *   turned off for Pandeck; Pandeck hides them. An older client gets no
 *   such key, an older edge sends none.
 * - A tool turned off for Pandeck is refused by `tools.call`,
 *   `tools.prepare` and `tools.apply` (any 1.x client) with `{ok: false,
 *   code: "tool_error", message}` and a fixed text naming the gateway page,
 *   before any credential read; such an apply says `effects: "none"`.
 * - `tools.call {name, args}` answers the tool's outcome, `{ok: true, text}`
 *   or `{ok: false, code, message}`, with no stream; only a malformed request
 *   fails the call. A `cancel` aborts it. A write tool is refused
 *   `invalid_params` before any credential read: a client connection writes
 *   only in two phases (1.1; a 1.0 client gets the same refusal).
 * - A file tool's `tools.call` (1.2) may instead answer `{ok: true, text,
 *   file: {name, mimeType, size, sha256}}` with exactly one byte stream,
 *   `file`: `size` its length, `sha256` its lowercase hex digest. A client
 *   reads it only with `decodeFileAnswer`, chosen by the tool it called,
 *   never by the reply. One file call runs at a time per edge; another
 *   answers `tool_error` with a fixed busy text and sends nothing upstream.
 *   A client refuses a stream on any other call's answer and keeps nothing.
 * - `tools.prepare {name, args}` (1.1) answers `{ok: true, site, items,
 *   warnings}`, the proposal the shared prepare built for the credential's
 *   site, or `{ok: false, code, message}`; nothing is written. At most
 *   `PREPARE_ANSWER_MAX_BYTES`. A `cancel` aborts it.
 * - `tools.apply {name, site, items}` (1.1) runs the approved items, every
 *   refusal before any write, and answers `{ok: true, results, effects,
 *   trimmed?}`, one result record per item, or `{ok: false, code, message,
 *   effects, itemEffects?, results?, trimmed?}`. `effects` (`none` or
 *   `possible`) says whether any write request left the edge; `itemEffects`
 *   says it per item once the items passed their check; a failure after the
 *   apply started keeps the records its working copy shows. A root `none`
 *   with any `possible` record or item is undecodable. A `cancel` starts no
 *   further item and never aborts a running request. At most
 *   `APPLY_ANSWER_MAX_BYTES`: the edge never sends a larger answer, and the
 *   client refuses one.
 *
 * Client-mode uploads (1.3, Task-1441 P8a): Pandeck sends the approved bytes
 * before the apply that writes them, on the same connection.
 *
 * - `tools.prepare` may carry `uploads: [{stagedAttachmentId, name, mimeType,
 *   size, sha256, source}]` beside `name` and `args`: the sources its upload
 *   items name by `sourceAttachmentId`. At most ten, ids unique.
 * - `uploads.open {streams: [{stagedAttachmentId, size, sha256}], work}`
 *   answers `{ok: true, uploadId}`: one to ten streams, `work` (W) the items'
 *   total bytes, at least the streams' and at most 100 MiB. It reserves the
 *   edge's one file permit, so a running download or upload answers busy.
 * - `uploads.put {uploadId, stagedAttachmentId, offset}` with exactly one
 *   bytes stream, `chunk` (1 B to 1 MiB), at exactly the bytes received so
 *   far, answers `{ok: true, received, streamComplete, sealed}`:
 *   `streamComplete` on the put that completes its stream with the declared
 *   digest, `sealed` once every stream is complete.
 * - `uploads.release {uploadId}` answers `{ok: true}` and discards an
 *   upload no apply took; it is idempotent.
 * - `tools.apply` may carry `uploadId`: the apply consumes that sealed upload,
 *   whose streams must match its upload items exactly. It answers only in the
 *   apply envelope.
 * - Each `uploads.*` request has exactly its JSON keys and no other stream;
 *   any failure answers `{ok: false, code: "tool_error", message}` with a
 *   fixed text, and a bad put or request discards the upload.
 *
 * Git credentials (1.4, Task-1446): read installation tokens for git.
 *
 * - `git.credential {host, path, access}` answers `{token, expiresAt}`: a read
 *   installation token for one GitHub repository the client's user can pull,
 *   `expiresAt` in epoch milliseconds. `host` is `github.com`, `path` is
 *   `owner/repo` or `owner/repo.git`, and `access` is exactly `read`; anything
 *   else is `invalid_params` before the vault is asked. A failure is one of
 *   `GIT_CREDENTIAL_FAILURES` with its fixed text, or `invalid_params`.
 *
 * Git push tickets (1.5, Task-1447): what authorises a push on the edge's
 * push route (`gitPush.ts`).
 *
 * - `git.pushTicket {host, path}` answers `{ticket, expiresAt}`: a ticket for
 *   the calling client and one repository, valid for 10 minutes and reusable
 *   until then, `expiresAt` in epoch milliseconds. `host` and `path` follow
 *   `git.credential`'s rules; anything else is `invalid_params`. No vault call
 *   and no GitHub credential: the route adds the user's token on the edge.
 *
 * GitHub API forwarding (1.6, Task-1448): Pandeck's own GitHub REST and
 * GraphQL calls, with the client's user's own GitHub token added on the edge
 * (`githubApi.ts`).
 *
 * - `github.api {method, path, query?, body?, ifNoneMatch?, credential?,
 *   tool?}`, exactly these keys and no stream: `method` one of GET, POST, PATCH, PUT
 *   and DELETE; `path` relative to the API root, with no scheme, host,
 *   query or fragment; `query` a flat object of strings; `body` a JSON
 *   value of at most 1 MiB encoded; `ifNoneMatch` a quoted ETag;
 *   `credential` (1.7) only `"pat"`. Anything else is `invalid_params`. The
 *   edge serves only its closed allowlist and refuses the rest
 *   `github_not_allowed`, before any vault or GitHub call.
 * - It answers `{status, headers, body, login}` for whatever status GitHub
 *   gave (2xx, 304, 3xx, 4xx and 5xx alike; no redirect is followed):
 *   `headers` only `etag`, `link` and the three `x-ratelimit-*` fields,
 *   `body` GitHub's body text, at most 16 MiB, and `login` the user's GitHub
 *   login, or the personal access token's owner. The edge scrubs the call's
 *   credential forms and their pieces from the body and drops matching headers.
 *   A `cancel` aborts the request to GitHub.
 * - `credential: "pat"` (1.7, Task-1566), with the edge's
 *   `githubPersonalTokens` switch on: sent with the user's personal access
 *   token on the gateway when its identity is proven (the GitHub connection
 *   absent, or naming the same GitHub user id); else
 *   `github_pat_other_user`, `github_identity_unproven` or the vault's
 *   code, with nothing sent. No token record, or the switch off: the user's
 *   connection exactly as without the key.
 * - `tool` (1.13, Task-1551): the Pandeck-hosted tool the request is for,
 *   one of `PANDECK_HOSTED_TOOLS`, else `invalid_params`. When the user
 *   turned that tool off for Pandeck the edge refuses `github_tool_off`
 *   after the allowlist and before any vault or GitHub call. A request
 *   without it is served as before; an older client never sends it, so its
 *   calls are not refused (configuration, not a boundary).
 * - A local refusal is only ever one of `GITHUB_API_FAILURES` with its fixed
 *   text, or `invalid_params`: the edge never makes up a GitHub-shaped status
 *   or body, so `GATEWAY_REFUSAL_MARKER` does not apply.
 *
 * Forgejo API forwarding (1.8, Task-1607): Pandeck's own Forgejo calls, with
 * the user's Forgejo access token from the vault added on the edge and sent
 * only to the edge's configured instance (`forgejoApi.ts`).
 *
 * - `forgejo.api {instance, method, path, query?, body?, mode?, maxBytes?}`,
 *   exactly these keys and no stream: `instance` the base URL Pandeck
 *   expects, checked against the pinned one and never a destination;
 *   `method` as `github.api`'s; `path` relative to `<baseUrl>/api/v1`, or in
 *   mode `bytes` to `<baseUrl>`; `query` a flat object of at most 16 keys,
 *   each a string or 1-16 strings (repeated keys); `body` JSON of at most
 *   1 MiB encoded; `mode` `json` (default), `text` or `bytes`, and
 *   `maxBytes` (1 B-25 MiB) exactly with `bytes`. Anything else is
 *   `invalid_params`.
 * - It answers `{status, totalCount, location, body, truncated, login}` for
 *   whatever status Forgejo gave (no redirect is followed): `totalCount`
 *   from `X-Total-Count` or null, `location` a 3xx's target or null, `body`
 *   always base64 of the bytes after credential-echo scrubbing; either
 *   header-derived value is null if its raw header holds credential material.
 *   `truncated` marks a cut at `maxBytes` (before any split redaction), and
 *   `login` is the token's owner. The whole answer is at most `FORGEJO_API_ANSWER_MAX`.
 * - A local refusal is only ever one of `FORGEJO_API_FAILURES` with its
 *   fixed text, or `invalid_params`; a Forgejo status, 401 included, is an
 *   answer, never a refusal.
 *
 * OpenAI-compatible accounts (1.9, Task-1610), held by the gateway: the key
 * in the vault, the endpoint metadata on the profile (`compatEndpoint.ts`).
 *
 * - `accounts.list` and `accounts.changed` also carry the user's compatible
 *   accounts, `{id, provider: "openai-compatible", name, enabled,
 *   needsLogin: false, endpoint: {baseUrl, apiKeyConfigured, thinkingFormat,
 *   models, revision}}`, but only to a peer whose handshake named 1.9 or
 *   later; never a key.
 * - `compat.save {accountId?, name?, baseUrl?, apiKey?, clearApiKey?,
 *   thinkingFormat?, models?: {forRevision, list}}`, exactly these keys,
 *   answers `{accountId}`. Without `accountId` it creates an account and
 *   needs `name`; with one it edits the user's own account and takes no
 *   `name`. `models` is accepted only for the account's current revision,
 *   else `compat_stale`. A failure is one of `COMPAT_FAILURES` with its fixed
 *   text, or `invalid_params`.
 * - `leases.grant` and `leases.client` also take the user's own compatible
 *   account, bound with no token file; `accounts.remove` removes one.
 *
 * Context7 and Brave Search forwarding (1.11, Task-1609): Pandeck's
 * `context7_*` tools, `web_search` and their Settings Tests, with the user's
 * key from the vault added on the edge's tool host and sent only to the
 * route's fixed origin (`gatewayTools/keyedApi.ts`).
 *
 * - `keyed.api {service, route, query}`, exactly these keys and no stream:
 *   `service` `context7` or `brave`, `route` a name, `query` a flat object
 *   of strings forwarded unchanged; the serialized request at most 1 MiB.
 *   Anything else is `invalid_params`. A service the edge's switch leaves
 *   off answers `keyed_not_offered` before any vault read; a route or query
 *   key the host's table does not admit answers `keyed_not_allowed`.
 * - It answers `{ok: true, body}` (the upstream's body text, at most 4 MiB)
 *   or `{ok: false, code, status?}`, `code` one of `KEYED_API_FAILURES`,
 *   `status` only with `upstream_http`. Never a key or upstream text.
 *
 * Tempo forwarding (1.12, Task-1608): Pandeck's own Tempo calls, with the
 * user's Tempo API token from the vault added on the edge's tool host and
 * sent only to `https://api.tempo.io/4` (`gatewayTools/tempoApi.ts`).
 *
 * - `tempo.api {route, id?, query, body?}`, exactly these keys and no
 *   stream: `route` a name, `id` a string, `query` a flat object of
 *   strings, `body` any JSON; the serialized request at most 1 MiB.
 *   Anything else is `invalid_params`. With the edge's `tempo` switch off it
 *   answers `tempo_not_offered` before any vault read. The host's closed
 *   allowlist then admits `worklogs.list` (GET `/worklogs`, `from`, `to`,
 *   `offset?`, `limit?`), `worklogs.search` (POST `/worklogs/search`,
 *   `offset?`, `limit?`, an object body), `worklogs.create` (POST
 *   `/worklogs`, an object body), `worklogs.update` (PUT `/worklogs/{id}`,
 *   `id` 1-12 digits, an object body) and `accounts.list` (GET `/accounts`,
 *   `offset?`, `limit?`): dates `YYYY-MM-DD`, numbers 1-7 digits, no other
 *   key, `id` and a body only where named. Anything else answers
 *   `tempo_not_allowed` before any vault read. The URL is built there from
 *   the route; no caller path reaches it.
 * - Exactly one upstream attempt, never repeated, whatever happens; no
 *   redirect is followed. It answers `{ok: true, status, body, retryAfter}`
 *   for every Tempo status, a 3xx included: `body` Tempo's text, at most
 *   16 MiB as received, `retryAfter` a short `Retry-After` value or null. The
 *   serialized answer is at most `TEMPO_API_ANSWER_MAX`, checked before it is
 *   enqueued. Else `{ok: false, code}`, `code` one of `TEMPO_API_FAILURES`,
 *   never upstream text. Retrying is Pandeck's decision.
 *
 * The user's settings profile (1.19, Task-1652, `settingsProfiles.ts`):
 * non-secret settings as state-change events (`docs/state-sync.md`), ids
 * setting paths plus the metadata id `@profile` (`{initialized: true}`,
 * present once initialized), an event `{kind: "upsert", id, revision,
 * value}` or `{kind: "delete", id, revision}`. Every answer and push names
 * the store's `namespace`; revisions compare only within it and the user.
 *
 * - `settings.subscribe {digest?}` answers `{namespace, seq, events}`, an
 *   upsert per live id, or with `digest: true` `{namespace, seq, entries:
 *   [{id, revision}]}`. `seq` is the user's last `settings.events` frame.
 * - `settings.items {ids}` (1-512 distinct ids) answers `{namespace,
 *   events}` for the ids that exist; it carries no `seq`.
 * - `settings.write {events, mode?}` answers `{revisions: [{id,
 *   revision}]}` for the touched ids only. Events (at most 512, distinct
 *   paths) carry `kind`, `id` and an upsert's `value`, never a revision or
 *   `@profile`. A plain write needs an initialized profile
 *   (`not_initialized`); `mode: "initialize"` only an uninitialized one
 *   (`already_initialized`), and it upserts `@profile` with the entries in
 *   one revision even when there are none; `mode: "replace"` takes upserts
 *   only, upserts `@profile` and deletes every path it does not name. An
 *   upsert equal to the stored value (canonical JSON) touches nothing; a
 *   batch touching nothing bumps and pushes nothing.
 * - Refusals are one of `SETTINGS_FAILURES` with its fixed text,
 *   `invalid_params`, or `STATE_WRITE_FAILED`; never a path or value.
 *
 * Gateway → client: `accounts.changed {accounts}`, the full list after any
 * change, and `logins.event {loginId, accountId, event}`, each answered `{}`.
 * From 1.13 (Task-1551), `tools.changed {}` after the user's tool exposure
 * policy changed, only to that user's 1.13 connections, answered `{}`: the
 * client lists the tools again. From 1.19, `settings.events {namespace, seq,
 * events}` carries exactly a write's touched events to every 1.19
 * connection of that user, the writer's included, answered `{}`; `seq` is
 * per user, in edge memory, one more per frame.
 */
import { createHash } from "node:crypto";
import type { CoderFailureCode } from "../../../shared/gatewayUi.ts";
import {
  CODER_ANSWER_BYTES,
  CODER_REQUEST_BYTES,
  coderAnswerMatches,
  isCoderFailureCode,
  isCoderId,
  workspaceStatuses,
  type CoderClientAnswer,
  type CoderClientRequest,
  type CoderOp,
} from "../coderWire.ts";
import type { Payload } from "../workerProtocol/codec.ts";
import {
  isSlackWatchAnswer,
  isSlackWatchRequest,
  type SlackWatchAnswer,
  type SlackWatchRequest,
} from "../slackWatchContract.ts";
import {
  WorkerMethodError,
  type ConnectionProtocol,
} from "../workerProtocol/connection.ts";
import type { OpenAiCompatibleThinkingFormat } from "../../../shared/openAiCompatibleValidation.ts";
import {
  isThinkingFormat,
  parseCompatEndpoint,
  parseCompatModels,
  type CompatEndpoint,
  type CompatModel,
} from "./compatEndpoint.ts";
import { normalizeForgejoInstance } from "../../../shared/forgejoInstance.ts";
import { isForgejoLogin } from "./forgejoToken.ts";
import type { LeaseProvider } from "./leases.ts";
import type { LoginEvent, LoginStart } from "./logins.ts";
import { isLeaseProvider, isProfileId } from "./profiles.ts";
import { isOwnerId } from "./state.ts";
import {
  SETTINGS_BATCH_MAX,
  SETTINGS_ENTRIES_MAX,
  SETTINGS_PROFILE_ID,
  boundedSettingsValue,
  isProfileMetadata,
  isRevision,
  isSettingId,
  isSettingPath,
  isSettingsNamespace,
  type SettingsEvent,
  type SettingsRefusal,
  type SettingsWriteEvent,
  type SettingsWriteMode,
} from "./settingsProfiles.ts";
import { isPandeckHostedTool } from "./toolExposure.ts";
import { INVALID_PARAMS } from "./controlMethods.ts";
import type {
  ApplyAnswer,
  ApplyRequest,
  Effects,
  KeyedApiAnswer,
  KeyedApiRequest,
  PrepareAnswer,
  TempoApiAnswer,
  TempoApiRequest,
  ToolAnswer,
  ToolFailureCode,
} from "./edgeTools.ts";

/**
 * 1.1 (Task-1463 P6a) adds `tools.prepare` and `tools.apply`, 1.2 (Task-1441
 * P7a) file answers, 1.3 (Task-1441 P8a) the upload methods and fields, 1.4
 * (Task-1446) adds `git.credential`, 1.5 (Task-1447) adds `git.pushTicket`,
 * 1.6 (Task-1448) adds `github.api`, 1.7 (Task-1566) its `credential:
 * "pat"`, 1.8 (Task-1607) `forgejo.api`, 1.9 (Task-1610) OpenAI-compatible
 * accounts and `compat.save`, 1.10 (Task-1399) read-only, site-pinned `jira.api`,
 * 1.11 (Task-1609) `keyed.api` for Context7 and Brave Search, 1.12
 * (Task-1608) `tempo.api`, 1.13 (Task-1551) `tools.changed`, `tools.list`'s
 * `localToolsOff` and `github.api`'s `tool`, 1.14 (Task-1631) the GitHub,
 * Slack and Google `integrations.status`, and 1.15 (Task-1632) the Forgejo,
 * Context7 and Brave `integrations.status` and `client.hello` instance.
 * 1.16 (Task-1616) adds `accounts.update`; 1.17 adds `logins.clear` and
 * `loginRunning`; 1.18 (Task-1645) adds the accounts' `enterprise` and
 * `priority`, listed and changed through `accounts.update`; 1.19
 * (Task-1652) the settings profile methods and `settings.events`; 1.20 adds
 * `slack.watch`, the server-only Slack thread read; 1.21 (Task-1687) adds
 * opt-in tool card payloads; 1.22 (Task-1695) adds the owner-bound `coder.api`.
 * 1.23 (Task-1696) adds `scheduleWake.*`. Every 1.x peer connects.
 */
export const GATEWAY_CLIENT_VERSION = "gateway-client/1.23";
export const SCHEDULE_WAKE_MINOR = 23;
export const CODER_API_MINOR = 22;
export const TOOL_CARD_PAYLOAD_MINOR = 21;
export const SLACK_WATCH_MINOR = 20;
export const JIRA_API_MINOR = 10;
/** The minor that adds `keyed.api` (Task-1609): Pandeck sends it to no older edge. */
export const KEYED_API_MINOR = 11;
/** The minor that adds `tempo.api` (Task-1608): Pandeck sends it to no older edge. */
export const TEMPO_API_MINOR = 12;

const CLIENT_VERSION_RE =
  /^gateway-client\/(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/;

/** Whether a peer's handshake `version` speaks gateway client 1.`minor`. */
export function gatewayClientSpeaks(
  version: string | undefined,
  minor: number,
): boolean {
  const match = CLIENT_VERSION_RE.exec(version ?? "");
  return match?.[1] === "1" && Number(match[2]) >= minor;
}

/** The minor that adds `github.api`'s `credential: "pat"` (Task-1566). */
export const GITHUB_API_PAT_MINOR = 7;

/** The minor that adds `forgejo.api` (Task-1607): Pandeck sends it to no older edge. */
export const FORGEJO_API_MINOR = 8;

/** The minor that adds OpenAI-compatible accounts (Task-1610). */
export const COMPAT_ACCOUNTS_MINOR = 9;

/**
 * The minor that adds `tools.changed`, `localToolsOff` and `github.api`'s
 * `tool` (Task-1551).
 */
export const TOOLS_CHANGED_MINOR = 13;

/**
 * The minor that adds GitHub, Slack and Google to `integrations.status`
 * (Task-1631): Pandeck asks no older edge.
 */
export const INTEGRATION_STATUS_MINOR = 14;

/** The minor that adds Forgejo, Context7 and Brave status and the hello instance. */
export const FORGEJO_KEYED_STATUS_MINOR = 15;

/** The minor that adds `accounts.update` (Task-1616). */
export const ACCOUNT_UPDATE_MINOR = 16;

/** The minor that adds `logins.clear` and `loginRunning` (Task-1616). */
export const LOGIN_CLEAR_MINOR = 17;

/**
 * The minor that adds the accounts' `enterprise` and `priority` (Task-1645):
 * listed only to 1.18 peers, sent by Pandeck to no older edge.
 */
export const ACCOUNT_ROUTING_MINOR = 18;

/**
 * The minor that adds the settings profile methods and `settings.events`
 * (Task-1652): pushed only to 1.19 peers, called by Pandeck on no older edge.
 */
export const SETTINGS_MINOR = 19;

/** A handshake version as a log may show it: the pattern's, else `unknown`. */
export function shownClientVersion(version: string | undefined): string {
  return version !== undefined && CLIENT_VERSION_RE.test(version)
    ? version
    : "unknown";
}

export const GATEWAY_CLIENT_PROTOCOL: ConnectionProtocol = {
  version: GATEWAY_CLIENT_VERSION,
  compatible: (version) => CLIENT_VERSION_RE.exec(version)?.[1] === "1",
};

export const CLIENT_METHODS = {
  hello: "client.hello",
  listAccounts: "accounts.list",
  grant: "leases.grant",
  clientLease: "leases.client",
  bindSession: "leases.bindSession",
  revoke: "leases.revoke",
  reconcileWorker: "leases.reconcileWorker",
  removeAccount: "accounts.remove",
  updateAccount: "accounts.update",
  loginStart: "logins.start",
  loginInput: "logins.input",
  loginCancel: "logins.cancel",
  loginClear: "logins.clear",
  integrationSet: "integrations.set",
  integrationClear: "integrations.clear",
  integrationStatus: "integrations.status",
  toolsList: "tools.list",
  toolsCall: "tools.call",
  toolsPrepare: "tools.prepare",
  toolsApply: "tools.apply",
  uploadsOpen: "uploads.open",
  uploadsPut: "uploads.put",
  uploadsRelease: "uploads.release",
  gitCredential: "git.credential",
  gitPushTicket: "git.pushTicket",
  githubApi: "github.api",
  forgejoApi: "forgejo.api",
  compatSave: "compat.save",
  jiraApi: "jira.api",
  slackWatch: "slack.watch",
  keyedApi: "keyed.api",
  tempoApi: "tempo.api",
  coderApi: "coder.api",
  scheduleWakeSet: "scheduleWake.set",
  scheduleWakeAttended: "scheduleWake.attended",
  scheduleWakeRelease: "scheduleWake.release",
  /** Gateway → client, 1.23 (Task-1696). */
  scheduleWakeProbe: "scheduleWake.probe",
  /** 1.19 (Task-1652). */
  settingsSubscribe: "settings.subscribe",
  settingsItems: "settings.items",
  settingsWrite: "settings.write",
  /** Gateway → client. */
  accountsChanged: "accounts.changed",
  loginEvent: "logins.event",
  /** Gateway → client, 1.13 (Task-1551). */
  toolsChanged: "tools.changed",
  /** Gateway → client, 1.19 (Task-1652). */
  settingsEvents: "settings.events",
} as const;

/** The client's certificate is unknown or revoked: the connection ends. */
export const CLIENT_REVOKED = "client_revoked";
/** The account is not the client's user's, or not a login. */
export const UNKNOWN_ACCOUNT = "unknown_account";
/** No login by this id for this client. */
export const UNKNOWN_LOGIN = "unknown_login";
/** The gateway runs no driver for this kind of login. */
export const LOGIN_UNAVAILABLE = "login_unavailable";

/**
 * The integration methods' failures (Task-1397), each with one fixed text
 * the gateway sends and the client may show.
 */
const INTEGRATION_FAILURES = {
  integration_invalid: "The site, email or API token is not valid.",
  integration_rejected: "Atlassian rejected the email and API token.",
  integration_unreachable: "Atlassian could not check the credential.",
  vault_locked: "The vault is locked.",
  vault_unavailable: "The vault did not answer; check the Jira status.",
  tools_unavailable: "This gateway runs no tools.",
  integration_busy:
    "Another change to this credential is still running. Try again.",
  integration_sign_in_required:
    "This gateway connects Jira only with Sign in with Atlassian on its page.",
} as const;
export type IntegrationFailure = keyof typeof INTEGRATION_FAILURES;

export function isIntegrationFailure(code: string): code is IntegrationFailure {
  return Object.hasOwn(INTEGRATION_FAILURES, code);
}

export function integrationFailure(code: IntegrationFailure): never {
  throw new WorkerMethodError(code, INTEGRATION_FAILURES[code]);
}

/**
 * `git.credential`'s failures (1.4, Task-1446), each with one fixed text. Its
 * own table, never routed through {@link integrationFailure}: the relay's git
 * credential helper picks its own stderr line by code and never prints these.
 */
export const GIT_CREDENTIAL_FAILURES = {
  git_not_connected:
    "GitHub is not connected at the gateway; connect it on the gateway page.",
  git_reconnect:
    "The gateway's GitHub sign-in no longer works; connect GitHub again on the gateway page.",
  git_denied:
    "No read access to this repository, or the gateway's GitHub App is not installed on it.",
  git_busy:
    "Too many git credential requests from this machine at once; try again.",
  vault_locked: "The vault is locked.",
  vault_unavailable: "The gateway could not get a git credential; try again.",
} as const;
export type GitCredentialFailure = keyof typeof GIT_CREDENTIAL_FAILURES;

export function gitCredentialFailure(code: GitCredentialFailure): never {
  throw new WorkerMethodError(code, GIT_CREDENTIAL_FAILURES[code]);
}

/**
 * `github.api`'s failures (1.6, Task-1448), each with one fixed text. They
 * are typed method failures, never a made-up GitHub status or body, so no
 * text here reaches a GitHub-error reader and none carries the refusal
 * marker.
 */
export const GITHUB_API_FAILURES = {
  github_not_connected:
    "GitHub is not connected at the gateway; connect it on the gateway page.",
  github_reconnect:
    "The gateway's GitHub sign-in no longer works; connect GitHub again on the gateway page.",
  vault_locked: "The vault is locked.",
  vault_unavailable:
    "The gateway could not read its GitHub connection; try again.",
  github_not_allowed: "The gateway does not forward this GitHub request.",
  github_busy:
    "Too many GitHub requests through the gateway at once; try again.",
  github_unreachable: "The gateway could not reach GitHub; try again.",
  github_too_large: "GitHub's answer is too large for the gateway to forward.",
  // 1.7 (Task-1566): a `credential: "pat"` call whose identity is not proven.
  github_pat_other_user:
    "The personal access token on the gateway belongs to another GitHub account than your GitHub connection; replace or remove it on the gateway page.",
  github_identity_unproven:
    "Your GitHub connection on the gateway needs to be connected again before its personal access token can be used; reconnect or remove GitHub on the gateway page.",
  // 1.13 (Task-1551): a request tagged with a tool the user turned off.
  github_tool_off: "This tool is turned off for Pandeck on the gateway page.",
} as const;
export type GithubApiFailure = keyof typeof GITHUB_API_FAILURES;

export function githubApiFailure(code: GithubApiFailure): never {
  throw new WorkerMethodError(code, GITHUB_API_FAILURES[code]);
}

/**
 * `forgejo.api`'s failures (1.8, Task-1607), each with one fixed text that
 * names the gateway page where it helps. Never a made-up Forgejo status or
 * body.
 */
export const FORGEJO_API_FAILURES = {
  forgejo_not_allowed: "The gateway does not forward this Forgejo request.",
  forgejo_not_configured:
    "This gateway has no Forgejo instance configured; ask its operator to set one.",
  forgejo_other_instance:
    "The gateway forwards Forgejo requests only to its configured instance, and Settings → Forgejo names another one.",
  forgejo_busy:
    "Too many Forgejo requests through the gateway at once; try again.",
  forgejo_not_connected:
    "Forgejo is not connected at the gateway; enter an access token on the gateway page.",
  forgejo_reconnect:
    "The gateway's Forgejo token no longer fits its instance; enter it again on the gateway page.",
  vault_locked: "The vault is locked.",
  vault_unavailable: "The gateway could not read its Forgejo token; try again.",
  forgejo_unreachable: "The gateway could not reach Forgejo; try again.",
  forgejo_too_large:
    "Forgejo's answer is too large for the gateway to forward.",
} as const;
export type ForgejoApiFailure = keyof typeof FORGEJO_API_FAILURES;

export function forgejoApiFailure(code: ForgejoApiFailure): never {
  throw new WorkerMethodError(code, FORGEJO_API_FAILURES[code]);
}

/**
 * `compat.save`'s failures (1.9, Task-1610), each with one fixed text that
 * names no URL, key or upstream text.
 */
export const COMPAT_FAILURES = {
  unknown_account: "The gateway holds no such account for this user.",
  compat_invalid_url:
    "Base URL must be an http or https URL without userinfo, a query or a fragment.",
  compat_invalid_key:
    "API key must contain 1 to 8192 visible ASCII characters (0x21 to 0x7e), without spaces or control characters.",
  compat_invalid_models:
    "The gateway cannot keep these models: too many, or one is malformed.",
  compat_stale:
    "The endpoint changed during discovery. Test again to discover models for the new settings.",
  limit_reached:
    "The gateway keeps at most 16 OpenAI-compatible accounts per user.",
  integration_busy:
    "Another change to your OpenAI-compatible accounts is still running. Try again.",
  vault_locked: "The vault is locked.",
  vault_unavailable: "The gateway's vault did not answer; try again.",
} as const;
export type CompatFailure = keyof typeof COMPAT_FAILURES;

export function isCompatFailure(code: string): code is CompatFailure {
  return Object.hasOwn(COMPAT_FAILURES, code);
}

/**
 * A `compat.save` refusal's code: one of `COMPAT_FAILURES`, or
 * `INVALID_PARAMS` for a request `decodeCompatSave` refused; undefined for
 * any other error, which is no refusal.
 */
export function compatSaveRefusal(
  err: unknown,
): CompatFailure | typeof INVALID_PARAMS | undefined {
  if (!(err instanceof WorkerMethodError)) return undefined;
  if (err.code === INVALID_PARAMS) return INVALID_PARAMS;
  return isCompatFailure(err.code) ? err.code : undefined;
}

export function compatError(code: CompatFailure): WorkerMethodError {
  return new WorkerMethodError(code, COMPAT_FAILURES[code]);
}

export function compatFailure(code: CompatFailure): never {
  throw compatError(code);
}

/** Why a status answer is not connected. */
type IntegrationProblem =
  | "vault_locked"
  | "vault_unavailable"
  | "invalid"
  | "rejected"
  | "unreachable"
  | "failed";
const INTEGRATION_PROBLEMS = new Set<string>([
  "vault_locked",
  "vault_unavailable",
  "invalid",
  "rejected",
  "unreachable",
  "failed",
]);

type IntegrationKind = "token" | "oauth";
const isIntegrationKind = (value: unknown): value is IntegrationKind =>
  value === "token" || value === "oauth";

export interface IntegrationStatus {
  connected: boolean;
  /** How the stored credential was made; absent from an older edge. */
  kind?: IntegrationKind;
  /** How the gateway makes a new connection; absent from an older edge. */
  connectWith?: IntegrationKind;
  site?: string;
  email?: string;
  displayName?: string;
  accountId?: string;
  problem?: IntegrationProblem;
}

/** A login account: Claude or Codex. */
export interface ClientLoginAccount {
  id: string;
  provider: LeaseProvider;
  name: string;
  enabled: boolean;
  needsLogin: boolean;
  /** Absent before gateway-client 1.17. */
  loginRunning?: boolean;
  /** Absent before gateway-client 1.18. */
  enterprise?: boolean;
  /** Absent before gateway-client 1.18. */
  priority?: number;
}

/** An OpenAI-compatible account (1.9): its endpoint metadata, never a key. */
export interface ClientCompatAccount {
  id: string;
  provider: "openai-compatible";
  name: string;
  enabled: boolean;
  needsLogin: false;
  endpoint: CompatEndpoint;
  /** Absent before gateway-client 1.18. */
  enterprise?: boolean;
  /** Absent before gateway-client 1.18. */
  priority?: number;
}

export type ClientAccount = ClientLoginAccount | ClientCompatAccount;

/** `compat.save`'s request, as the edge decodes it. */
export interface CompatSave {
  accountId?: string;
  name?: string;
  baseUrl?: string;
  apiKey?: string;
  clearApiKey?: boolean;
  thinkingFormat?: OpenAiCompatibleThinkingFormat;
  models?: { forRevision: number; list: CompatModel[] };
}

/**
 * The integrations a gateway page can offer its users, as `client.hello`'s
 * `pageOffers` names them: non-secret deployment switches, never a
 * credential's state.
 */
export const PAGE_OFFERS = [
  "github",
  "jira",
  "tempo",
  "google",
  "slack",
  "forgejo",
  "brave",
  "context7",
] as const;

export type PageOffer = (typeof PAGE_OFFERS)[number];

export interface ClientIdentity {
  clientId: string;
  userId: string;
  /** The gateway page's origin; only an `http(s)` origin is kept. */
  pageOrigin?: string;
  /**
   * What the gateway's page offers, known names only; absent from an edge
   * that serves no page or predates the field.
   */
  pageOffers?: readonly PageOffer[];
}

export interface ClientGrant {
  accountId: string;
  workerId: string;
  sessionId?: string;
}

function invalid(what: string): never {
  throw new WorkerMethodError(INVALID_PARAMS, `Invalid ${what}.`);
}

function malformed(what: string): never {
  throw new Error(`The gateway's ${what} is malformed.`);
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function encodeClientMessage(value: object): Payload {
  return { json: { ...value } };
}

/**
 * An `http(s)` origin, or undefined: the page link is shown to the user, so
 * anything else (another scheme, a path, credentials) is dropped, never an
 * error, and an edge without one still connects.
 */
function webOrigin(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 512) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
    if (url.username || url.password) return undefined;
    return url.origin === value ? value : undefined;
  } catch {
    return undefined;
  }
}

function coderJsonOnly(payload: Payload): Record<string, unknown> | undefined {
  // The frame assembler materializes empty stream maps even for JSON-only messages.
  if (
    [payload.text, payload.bytes, payload.byteParts].some(
      (streams) => streams && Object.keys(streams).length,
    )
  )
    return undefined;
  return record(payload.json);
}

/** `coder.api` is JSON-only; the edge Coder port decodes the closed op and its fields. */
export function decodeCoderClientInput(
  payload: Payload,
): Record<string, unknown> {
  return coderJsonOnly(payload) ?? invalid("Coder request");
}

export function encodeCoderClientRequest(
  request: CoderClientRequest,
): Payload | undefined {
  if (Buffer.byteLength(JSON.stringify(request)) > CODER_REQUEST_BYTES)
    return undefined;
  return encodeClientMessage(request);
}

export function encodeCoderClientAnswer(answer: CoderClientAnswer): Payload {
  if (Buffer.byteLength(JSON.stringify(answer)) <= CODER_ANSWER_BYTES)
    return encodeClientMessage(answer);
  return encodeClientMessage({
    ok: false,
    code: "coder_unexpected",
    // Never certify that a refused projection reversed a write.
    ...(answer.ok && "outcome" in answer ? { effects: "possible" } : {}),
  });
}

export function decodeCoderClientAnswer<K extends CoderOp>(
  request: CoderClientRequest<K>,
  payload: Payload,
): CoderClientAnswer<K> | undefined {
  const row = coderJsonOnly(payload);
  if (!row || Buffer.byteLength(JSON.stringify(row)) > CODER_ANSWER_BYTES)
    return undefined;
  return coderAnswerMatches(request, row) ? row : undefined;
}

const wakeReasons = [
  "not_configured",
  "not_connected",
  "reconnect",
  "vault_unavailable",
  "not_bound",
  "conflict",
  "rebind_needed",
  "state_write",
] as const;
const wakeOutcomes = [
  "started",
  "running",
  "failed",
  "uncertain",
  "missing",
] as const;
const releaseRefusals = [
  "not_owner",
  "not_releasable",
  "attended",
  "used",
  "replaced",
  "not_running",
  "failed",
  "uncertain",
] as const;

export type ScheduleWakeReason = (typeof wakeReasons)[number];
export type WakeWorkspaceStatus =
  (typeof workspaceStatuses)[number] | "dormant";
export type LastScheduleWake = {
  dueAtMs: number;
  outcome: (typeof wakeOutcomes)[number];
  code?: CoderFailureCode | "client_online" | "state_write";
  workspaceStatus?: WakeWorkspaceStatus;
};

type WakeReceipt = { buildId: string; dueAtMs: number; attended: boolean };
export type ScheduleWakeSetAnswer = (
  | { support: "available" }
  | { support: "unavailable"; reason: ScheduleWakeReason }
) & {
  stored: boolean;
  scheduledStart?: WakeReceipt;
  lastWake?: LastScheduleWake;
};
export type ScheduleWakeReleaseAnswer =
  { released: true } | { refused: (typeof releaseRefusals)[number] };

type WakeBoot = { bootId: string };
export type ScheduleWakeSet = WakeBoot & { dueAtMs: number | null };
export type ScheduleWakeRelease = WakeBoot & { buildId: string };

export function isWakeBootId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{32}$/.test(value);
}

export function isWakeInstant(value: unknown): value is number {
  return Number.isSafeInteger(value);
}

const isOneOf = <T>(value: unknown, choices: readonly T[]): value is T =>
  choices.includes(value as T);

function wakeKeys(
  row: Record<string, unknown>,
  required: string[],
  optional: string[],
): boolean {
  return (
    required.every((key) => Object.hasOwn(row, key)) &&
    Object.keys(row).every(
      (key) => required.includes(key) || optional.includes(key),
    )
  );
}

export function isLastScheduleWake(value: unknown): value is LastScheduleWake {
  const row = record(value);
  return (
    !!row &&
    wakeKeys(row, ["dueAtMs", "outcome"], ["code", "workspaceStatus"]) &&
    isWakeInstant(row.dueAtMs) &&
    isOneOf(row.outcome, wakeOutcomes) &&
    (!Object.hasOwn(row, "code") ||
      row.code === "client_online" ||
      row.code === "state_write" ||
      isCoderFailureCode(row.code)) &&
    (!Object.hasOwn(row, "workspaceStatus") ||
      row.workspaceStatus === "dormant" ||
      isOneOf(row.workspaceStatus, workspaceStatuses))
  );
}

function isWakeReceipt(value: unknown): value is WakeReceipt {
  const row = record(value);
  return (
    !!row &&
    exactKeys(row, ["buildId", "dueAtMs", "attended"]) &&
    isCoderId(row.buildId) &&
    isWakeInstant(row.dueAtMs) &&
    typeof row.attended === "boolean"
  );
}

export function decodeScheduleWakeSet(payload: Payload): ScheduleWakeSet {
  const row = coderJsonOnly(payload);
  if (
    !row ||
    !exactKeys(row, ["dueAtMs", "bootId"]) ||
    !isWakeBootId(row.bootId) ||
    (row.dueAtMs !== null && !isWakeInstant(row.dueAtMs))
  )
    invalid("Schedule wake set");
  return { dueAtMs: row.dueAtMs, bootId: row.bootId };
}

export function decodeScheduleWakeAttended(payload: Payload): WakeBoot {
  const row = coderJsonOnly(payload);
  if (!row || !exactKeys(row, ["bootId"]) || !isWakeBootId(row.bootId))
    invalid("Schedule wake attendance");
  return { bootId: row.bootId };
}

export function decodeScheduleWakeRelease(
  payload: Payload,
): ScheduleWakeRelease {
  const row = coderJsonOnly(payload);
  if (
    !row ||
    !exactKeys(row, ["bootId", "buildId"]) ||
    !isWakeBootId(row.bootId) ||
    !isCoderId(row.buildId)
  )
    invalid("Schedule wake release");
  return { bootId: row.bootId, buildId: row.buildId };
}

export function decodeScheduleWakeProbe(payload: Payload): void {
  const row = coderJsonOnly(payload);
  if (!row || !exactKeys(row, [])) invalid("Schedule wake probe");
}

export function decodeScheduleWakeSetAnswer(
  payload: Payload,
): ScheduleWakeSetAnswer {
  const row = coderJsonOnly(payload);
  if (
    !row ||
    typeof row.stored !== "boolean" ||
    !wakeKeys(
      row,
      row.support === "unavailable"
        ? ["stored", "support", "reason"]
        : ["stored", "support"],
      ["scheduledStart", "lastWake"],
    ) ||
    (Object.hasOwn(row, "scheduledStart") &&
      !isWakeReceipt(row.scheduledStart)) ||
    (Object.hasOwn(row, "lastWake") && !isLastScheduleWake(row.lastWake))
  )
    malformed("Schedule wake set answer");
  const receipt = {
    stored: row.stored,
    ...(isWakeReceipt(row.scheduledStart)
      ? { scheduledStart: row.scheduledStart }
      : {}),
    ...(isLastScheduleWake(row.lastWake) ? { lastWake: row.lastWake } : {}),
  };
  if (row.support === "available") return { ...receipt, support: "available" };
  if (row.support === "unavailable" && isOneOf(row.reason, wakeReasons)) {
    const { lastWake } = receipt;
    if (
      row.reason === "state_write" &&
      (receipt.stored ||
        receipt.scheduledStart ||
        (lastWake &&
          (lastWake.outcome !== "failed" ||
            lastWake.code !== "state_write" ||
            lastWake.workspaceStatus !== undefined)))
    )
      malformed("Schedule wake set answer");
    return { ...receipt, support: "unavailable", reason: row.reason };
  }
  malformed("Schedule wake set answer");
}

export function decodeScheduleWakeAttendedAnswer(payload: Payload): {
  applied: boolean;
} {
  const row = coderJsonOnly(payload);
  if (!row || !exactKeys(row, ["applied"]) || typeof row.applied !== "boolean")
    malformed("Schedule wake attendance answer");
  return { applied: row.applied };
}

export function decodeScheduleWakeReleaseAnswer(
  payload: Payload,
): ScheduleWakeReleaseAnswer {
  const row = coderJsonOnly(payload);
  if (row && exactKeys(row, ["released"]) && row.released === true)
    return { released: true };
  if (
    row &&
    exactKeys(row, ["refused"]) &&
    isOneOf(row.refused, releaseRefusals)
  )
    return { refused: row.refused };
  malformed("Schedule wake release answer");
}

export function decodeClientIdentity(payload: Payload): ClientIdentity {
  const answer = record(payload.json);
  if (
    !answer ||
    typeof answer.clientId !== "string" ||
    typeof answer.userId !== "string"
  )
    malformed("hello answer");
  const pageOrigin = webOrigin(answer.pageOrigin);
  const pageOffers = Array.isArray(answer.pageOffers)
    ? PAGE_OFFERS.filter((offer) =>
        (answer.pageOffers as unknown[]).includes(offer),
      )
    : undefined;
  return {
    clientId: answer.clientId,
    userId: answer.userId,
    ...(pageOrigin ? { pageOrigin } : {}),
    ...(pageOffers ? { pageOffers } : {}),
  };
}

/** A named instance, explicitly no instance, or an absent/malformed hello field. */
export function decodeForgejoInstance(
  payload: Payload,
): string | null | undefined {
  const value = record(payload.json)?.forgejoInstance;
  if (value === null) return null;
  return typeof value === "string" && normalizeForgejoInstance(value) === value
    ? value
    : undefined;
}

/** A listed account's routing values (1.18): kept when present and valid. */
function decodeRouting(a: Record<string, unknown>): {
  enterprise?: boolean;
  priority?: number;
} {
  if (
    (Object.hasOwn(a, "enterprise") && typeof a.enterprise !== "boolean") ||
    (Object.hasOwn(a, "priority") && !Number.isSafeInteger(a.priority))
  )
    malformed("account list");
  return {
    ...(typeof a.enterprise === "boolean" ? { enterprise: a.enterprise } : {}),
    ...(typeof a.priority === "number" ? { priority: a.priority } : {}),
  };
}

/**
 * An account list. A compatible entry needs its endpoint metadata, and no
 * entry may carry an `apiKey` member.
 */
export function decodeAccounts(payload: Payload): ClientAccount[] {
  const accounts = record(payload.json)?.accounts;
  if (!Array.isArray(accounts)) malformed("account list");
  return accounts.map((value: unknown): ClientAccount => {
    const a = record(value);
    if (
      !a ||
      Object.hasOwn(a, "apiKey") ||
      !isProfileId(a.id) ||
      typeof a.name !== "string" ||
      typeof a.enabled !== "boolean" ||
      typeof a.needsLogin !== "boolean"
    )
      malformed("account list");
    const routing = decodeRouting(a);
    if (a.provider === "openai-compatible") {
      const endpoint =
        a.endpoint === undefined ? undefined : parseCompatEndpoint(a.endpoint);
      if (!endpoint || a.needsLogin || Object.hasOwn(a, "loginRunning"))
        malformed("account list");
      return {
        id: a.id,
        provider: a.provider,
        name: a.name,
        enabled: a.enabled,
        needsLogin: false,
        endpoint,
        ...routing,
      };
    }
    if (
      !isLeaseProvider(a.provider) ||
      a.endpoint !== undefined ||
      (Object.hasOwn(a, "loginRunning") && typeof a.loginRunning !== "boolean")
    )
      malformed("account list");
    return {
      id: a.id,
      provider: a.provider,
      name: a.name,
      enabled: a.enabled,
      needsLogin: a.needsLogin,
      ...(typeof a.loginRunning === "boolean"
        ? { loginRunning: a.loginRunning }
        : {}),
      ...routing,
    };
  });
}

/** Unlike actor-bound cancel, Clear takes only an account id. */
export function decodeLoginClear(payload: Payload): string {
  const body = record(payload.json);
  if (
    !body ||
    Object.keys(body).some((key) => key !== "accountId") ||
    hasStreams(payload)
  )
    invalid("logins.clear request");
  if (!isProfileId(body.accountId)) invalid("account id");
  return body.accountId;
}

export interface AccountUpdate {
  name?: string;
  enabled?: boolean;
  /** 1.18: the account serves work that requires Enterprise. */
  enterprise?: boolean;
  /** 1.18: the account's Automatic routing Priority, a safe integer. */
  priority?: number;
}

const ACCOUNT_UPDATE_KEYS = new Set([
  "accountId",
  "name",
  "enabled",
  "enterprise",
  "priority",
]);

/** The client supplies only the account id and the fields to change. */
export function decodeAccountUpdate(
  payload: Payload,
): AccountUpdate & { accountId: string } {
  const body = record(payload.json);
  if (!body || Object.keys(body).some((key) => !ACCOUNT_UPDATE_KEYS.has(key)))
    invalid("accounts.update request");
  const { accountId, name, enabled, enterprise, priority } = body;
  if (!isProfileId(accountId)) invalid("account id");
  if (Object.hasOwn(body, "name") && typeof name !== "string")
    invalid("account name");
  if (Object.hasOwn(body, "enabled") && typeof enabled !== "boolean")
    invalid("enabled state");
  if (Object.hasOwn(body, "enterprise") && typeof enterprise !== "boolean")
    invalid("enterprise flag");
  if (Object.hasOwn(body, "priority") && !Number.isSafeInteger(priority))
    invalid("priority");
  if (
    name === undefined &&
    enabled === undefined &&
    enterprise === undefined &&
    priority === undefined
  )
    invalid("accounts.update request");
  return {
    accountId,
    ...(typeof name === "string" ? { name } : {}),
    ...(typeof enabled === "boolean" ? { enabled } : {}),
    ...(typeof enterprise === "boolean" ? { enterprise } : {}),
    ...(typeof priority === "number" ? { priority } : {}),
  };
}

const COMPAT_SAVE_KEYS = new Set([
  "accountId",
  "name",
  "baseUrl",
  "apiKey",
  "clearApiKey",
  "thinkingFormat",
  "models",
]);
const MAX_COMPAT_FIELD_CHARS = 8192;

/**
 * `compat.save`'s request: only its own keys, each typed and bounded; the
 * edit rules themselves are the edge's (`compatAccounts.ts`).
 */
export function decodeCompatSave(payload: Payload): CompatSave {
  const body = record(payload.json);
  if (!body || Object.keys(body).some((key) => !COMPAT_SAVE_KEYS.has(key)))
    invalid("compat.save request");
  const { accountId, name, baseUrl, apiKey, clearApiKey, thinkingFormat } =
    body;
  const text = (value: unknown): value is string =>
    typeof value === "string" && value.length <= MAX_COMPAT_FIELD_CHARS;
  if (accountId !== undefined && !isProfileId(accountId)) invalid("account id");
  if (
    name !== undefined &&
    (typeof name !== "string" || name.trim().length === 0 || name.length > 200)
  )
    invalid("account name");
  // A create names the account; an edit cannot rename it.
  if ((accountId === undefined) === (name === undefined))
    invalid("compat.save request");
  if (baseUrl !== undefined && !text(baseUrl)) invalid("base URL");
  if (apiKey !== undefined && !text(apiKey)) invalid("API key");
  if (clearApiKey !== undefined && typeof clearApiKey !== "boolean")
    invalid("clearApiKey");
  if (thinkingFormat !== undefined && !isThinkingFormat(thinkingFormat))
    invalid("thinking format");
  let models: CompatSave["models"];
  if (body.models !== undefined) {
    const m = record(body.models);
    if (
      !m ||
      Object.keys(m).length !== 2 ||
      typeof m.forRevision !== "number" ||
      !Number.isSafeInteger(m.forRevision) ||
      m.forRevision < 0 ||
      !Array.isArray(m.list)
    )
      invalid("models");
    if (accountId === undefined) invalid("models");
    const list = parseCompatModels(m.list);
    if (!list) compatFailure("compat_invalid_models");
    models = { forRevision: m.forRevision, list };
  }
  return {
    ...(accountId !== undefined ? { accountId } : {}),
    ...(name !== undefined ? { name: name as string } : {}),
    ...(baseUrl !== undefined ? { baseUrl } : {}),
    ...(apiKey !== undefined ? { apiKey } : {}),
    ...(clearApiKey !== undefined ? { clearApiKey } : {}),
    ...(thinkingFormat !== undefined ? { thinkingFormat } : {}),
    ...(models ? { models } : {}),
  };
}

/** `compat.save`'s answer. */
export function decodeCompatSaved(payload: Payload): string {
  const accountId = record(payload.json)?.accountId;
  if (!isProfileId(accountId)) malformed("compat.save answer");
  return accountId;
}

export function decodeClientGrant(payload: Payload): ClientGrant {
  const { accountId, workerId, sessionId } = record(payload.json) ?? {};
  if (!isProfileId(accountId)) invalid("account id");
  if (!isOwnerId(workerId)) invalid("Worker id");
  if (sessionId === undefined) return { accountId, workerId };
  if (!isOwnerId(sessionId)) invalid("session id");
  return { accountId, workerId, sessionId };
}

export function decodeAccountId(payload: Payload): string {
  const accountId = record(payload.json)?.accountId;
  if (!isProfileId(accountId)) invalid("account id");
  return accountId;
}

export function decodeLoginStart(payload: Payload): LoginStart {
  const { kind, accountId, name } = record(payload.json) ?? {};
  if (!isLeaseProvider(kind)) invalid("login kind");
  if (accountId !== undefined && !isProfileId(accountId)) invalid("account id");
  if (name !== undefined && (typeof name !== "string" || name.length > 200))
    invalid("account name");
  return {
    kind,
    ...(accountId !== undefined ? { accountId } : {}),
    ...(name !== undefined ? { name } : {}),
  };
}

export function decodeLoginStarted(payload: Payload): {
  loginId: string;
  accountId: string;
} {
  const { loginId, accountId } = record(payload.json) ?? {};
  if (typeof loginId !== "string" || !isProfileId(accountId))
    malformed("login start answer");
  return { loginId, accountId };
}

export function decodeLoginId(payload: Payload): string {
  const loginId = record(payload.json)?.loginId;
  if (typeof loginId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(loginId))
    invalid("login id");
  return loginId;
}

export function decodeLoginInput(payload: Payload): {
  loginId: string;
  text: string;
} {
  const text = record(payload.json)?.text;
  if (typeof text !== "string") invalid("login input");
  return { loginId: decodeLoginId(payload), text };
}

function integrationOf(value: unknown): "atlassian" {
  if (value !== "atlassian") invalid("integration");
  return value;
}

/** `integrations.set`: the integration and the raw fields its parser checks. */
export function decodeIntegrationSet(payload: Payload): {
  integration: "atlassian";
  input: { site: unknown; email: unknown; token: unknown };
} {
  const { integration, site, email, token } = record(payload.json) ?? {};
  return {
    integration: integrationOf(integration),
    input: { site, email, token },
  };
}

export function decodeIntegration(payload: Payload): "atlassian" {
  return integrationOf(record(payload.json)?.integration);
}

/** The integrations `integrations.status` reads. */
export type StatusIntegration =
  | "atlassian"
  | "github"
  | "slack"
  | "google"
  | "forgejo"
  | "context7"
  | "brave";
const STATUS_INTEGRATIONS = new Set<unknown>([
  "atlassian",
  "github",
  "slack",
  "google",
  "forgejo",
  "context7",
  "brave",
]);

export function decodeIntegrationStatusRequest(payload: Payload): {
  integration: StatusIntegration;
  check: boolean;
} {
  const body = record(payload.json) ?? {};
  if (body.check !== undefined && typeof body.check !== "boolean")
    invalid("check");
  if (!STATUS_INTEGRATIONS.has(body.integration)) invalid("integration");
  return {
    integration: body.integration as StatusIntegration,
    check: body.check === true,
  };
}

const text = (value: unknown, max: number): string | undefined =>
  typeof value === "string" && value.length <= max ? value : undefined;

/** A `integrations.set` or `integrations.status` answer, on the client. */
export function decodeIntegrationStatus(payload: Payload): IntegrationStatus {
  const answer = record(payload.json);
  if (!answer || typeof answer.connected !== "boolean")
    malformed("integration status");
  const site = text(answer.site, 255);
  const email = text(answer.email, 254);
  const displayName = text(answer.displayName, 200);
  const accountId = text(answer.accountId, 200);
  const problem =
    typeof answer.problem === "string" &&
    INTEGRATION_PROBLEMS.has(answer.problem)
      ? (answer.problem as IntegrationProblem)
      : undefined;
  return {
    connected: answer.connected,
    ...(isIntegrationKind(answer.kind) ? { kind: answer.kind } : {}),
    ...(isIntegrationKind(answer.connectWith)
      ? { connectWith: answer.connectWith }
      : {}),
    ...(site !== undefined ? { site } : {}),
    ...(email !== undefined ? { email } : {}),
    ...(displayName !== undefined ? { displayName } : {}),
    ...(accountId !== undefined ? { accountId } : {}),
    ...(problem !== undefined ? { problem } : {}),
  };
}

/** Why the gateway's personal access token is not used now (1.14). */
type GithubPatProblemAnswer = "rejected" | "other_user" | "identity_unproven";
const GITHUB_PAT_PROBLEMS = new Set<unknown>([
  "rejected",
  "other_user",
  "identity_unproven",
]);

/**
 * `integrations.status {integration: "github"}` (1.14): `null` when the
 * gateway takes no personal access tokens. Never the token.
 */
export interface GithubPatStatusAnswer {
  pat:
    | null
    | { configured: false }
    | { configured: true; login: string; problem?: GithubPatProblemAnswer };
}

/** Why a stored Slack or Google record is not usable now (1.14). */
type ConnectionProblemAnswer =
  "vault_locked" | "vault_unavailable" | "invalid" | "rejected";
const CONNECTION_PROBLEMS = new Set<unknown>([
  "vault_locked",
  "vault_unavailable",
  "invalid",
  "rejected",
]);

/** `integrations.status {integration: "slack"}` (1.14). */
export type SlackStatusAnswer =
  | { connected: true; teamName?: string }
  | { connected: false; problem?: ConnectionProblemAnswer };

/** `integrations.status {integration: "google"}` (1.14): never the scope. */
export type GoogleStatusAnswer =
  | { connected: true; email: string }
  | { connected: false; problem?: ConnectionProblemAnswer };

/** A GitHub login as GitHub allows it: 1-39 letters, digits and hyphens. */
const GITHUB_LOGIN_RE = /^[A-Za-z0-9-]{1,39}$/;

/**
 * A 1.14 GitHub status answer, on the client: strict, so an answer outside
 * the closed shape is malformed rather than partly shown.
 */
export function decodeGithubPatStatusAnswer(
  payload: Payload,
): GithubPatStatusAnswer {
  const answer = record(payload.json);
  if (!answer || !Object.hasOwn(answer, "pat")) malformed("github status");
  if (answer.pat === null) return { pat: null };
  const pat = record(answer.pat);
  if (!pat || typeof pat.configured !== "boolean") malformed("github status");
  if (!pat.configured) return { pat: { configured: false } };
  if (typeof pat.login !== "string" || !GITHUB_LOGIN_RE.test(pat.login))
    malformed("github status login");
  if (pat.problem !== undefined && !GITHUB_PAT_PROBLEMS.has(pat.problem))
    malformed("github status problem");
  return {
    pat: {
      configured: true,
      login: pat.login,
      ...(pat.problem !== undefined
        ? { problem: pat.problem as GithubPatProblemAnswer }
        : {}),
    },
  };
}

/** A not-connected Slack or Google answer, or malformed. */
function notConnectedAnswer(
  answer: Record<string, unknown>,
  what: string,
): { connected: false; problem?: ConnectionProblemAnswer } {
  if (answer.problem === undefined) return { connected: false };
  if (!CONNECTION_PROBLEMS.has(answer.problem)) malformed(`${what} problem`);
  return {
    connected: false,
    problem: answer.problem as ConnectionProblemAnswer,
  };
}

/** A 1.14 Slack status answer, on the client; a long workspace name is malformed. */
export function decodeSlackStatusAnswer(payload: Payload): SlackStatusAnswer {
  const answer = record(payload.json);
  if (!answer || typeof answer.connected !== "boolean")
    malformed("slack status");
  if (!answer.connected) return notConnectedAnswer(answer, "slack status");
  if (answer.teamName === undefined || answer.teamName === "")
    return { connected: true };
  const teamName = text(answer.teamName, 200);
  if (teamName === undefined) malformed("slack status team");
  return { connected: true, teamName };
}

/** A 1.14 Google status answer, on the client. */
export function decodeGoogleStatusAnswer(payload: Payload): GoogleStatusAnswer {
  const answer = record(payload.json);
  if (!answer || typeof answer.connected !== "boolean")
    malformed("google status");
  if (!answer.connected) return notConnectedAnswer(answer, "google status");
  const email = text(answer.email, 254);
  if (!email) malformed("google status email");
  return { connected: true, email };
}

type CredentialStatus<Identity = object> =
  | null
  | { configured: false }
  | ({ configured: true; problem?: "rejected" | "reconnect" } & Identity);

/** Forgejo token status, null when no instance is configured. */
export interface ForgejoStatusAnswer {
  token: CredentialStatus<{ login?: string }>;
}

/** Context7 or Brave key status, null when the edge does not serve it. */
export interface KeyedStatusAnswer {
  key: CredentialStatus;
}

function decodeCredentialStatus<Identity extends object>(
  value: unknown,
  what: string,
  identity: (entry: Record<string, unknown>) => Identity,
): CredentialStatus<Identity> {
  if (value === null) return null;
  const entry = record(value);
  if (!entry || typeof entry.configured !== "boolean") malformed(what);
  const { problem } = entry;
  if (
    problem !== undefined &&
    problem !== "rejected" &&
    problem !== "reconnect"
  )
    malformed(what);
  const projectedIdentity = identity(entry);
  if (!entry.configured) {
    if (problem !== undefined || Object.keys(projectedIdentity).length !== 0)
      malformed(what);
    return { configured: false };
  }
  return {
    ...projectedIdentity,
    configured: true,
    ...(problem !== undefined ? { problem } : {}),
  };
}

export function decodeForgejoStatusAnswer(
  payload: Payload,
): ForgejoStatusAnswer {
  return {
    token: decodeCredentialStatus(
      record(payload.json)?.token,
      "Forgejo status",
      ({ login }) => {
        if (login === undefined) return {};
        if (!isForgejoLogin(login)) malformed("Forgejo status login");
        return { login };
      },
    ),
  };
}

export function decodeKeyedStatusAnswer(payload: Payload): KeyedStatusAnswer {
  return {
    key: decodeCredentialStatus(
      record(payload.json)?.key,
      "API key status",
      () => ({}),
    ),
  };
}

const LOGIN_STATES = new Set(["running", "ready", "error", "cancelled"]);

/** A `logins.event` from the gateway, or undefined when malformed. */
export function decodeLoginEvent(
  payload: Payload,
): { loginId: string; accountId: string; event: LoginEvent } | undefined {
  const { loginId, accountId, event } = record(payload.json) ?? {};
  const e = record(event);
  if (typeof loginId !== "string" || !isProfileId(accountId) || !e)
    return undefined;
  const at = { loginId, accountId };
  if (e.type === "output" && typeof e.text === "string")
    return { ...at, event: { type: "output", text: e.text } };
  if (e.type === "url" && typeof e.url === "string")
    return { ...at, event: { type: "url", url: e.url } };
  if (e.type === "code" && typeof e.code === "string")
    return { ...at, event: { type: "code", code: e.code } };
  if (
    e.type === "state" &&
    typeof e.state === "string" &&
    LOGIN_STATES.has(e.state) &&
    (e.error === undefined || typeof e.error === "string")
  )
    return {
      ...at,
      event: {
        type: "state",
        state: e.state as Extract<LoginEvent, { type: "state" }>["state"],
        ...(typeof e.error === "string" ? { error: e.error } : {}),
      },
    };
  return undefined;
}

const TOOL_NAME_RE = /^[a-z][a-z0-9_]{0,63}$/;

/** `tools.call`: the tool's name, arguments and optional card opt-in. */
export function decodeToolCall(payload: Payload): {
  name: string;
  args: Record<string, unknown>;
  cardPayload?: true;
} {
  const { name, args, cardPayload } = record(payload.json) ?? {};
  if (typeof name !== "string" || !TOOL_NAME_RE.test(name))
    invalid("tool name");
  const object = args === undefined ? {} : record(args);
  if (!object) invalid("tool arguments");
  return {
    name,
    args: object,
    ...(cardPayload === true ? { cardPayload: true } : {}),
  };
}

/** A `tools.list` answer's entries, unchecked: the client accepts them. */
export function decodeToolListing(payload: Payload): unknown[] {
  const tools = record(payload.json)?.tools;
  if (!Array.isArray(tools)) malformed("tool list");
  return tools;
}

/**
 * A `tools.list` answer's `localToolsOff` (1.13): the Pandeck-hosted tools
 * the user turned off for Pandeck, sorted and without repeats. An edge
 * before 1.13 sends none, which is none off; a name this side does not host
 * is skipped, so a newer edge's list stays readable.
 */
export function decodeLocalToolsOff(payload: Payload): string[] {
  const off = record(payload.json)?.localToolsOff;
  if (off === undefined) return [];
  if (!Array.isArray(off)) malformed("tools turned off");
  return [
    ...new Set(
      off.filter(
        (name): name is string =>
          typeof name === "string" && isPandeckHostedTool(name),
      ),
    ),
  ].sort();
}

const TOOL_FAILURE_CODES = new Set<string>([
  "unknown_tool",
  "invalid_params",
  "tool_error",
  "result_too_large",
  "timeout",
  "cancelled",
  "failed",
] satisfies ToolFailureCode[]);
const TOOL_MESSAGE_MAX = 500;

/** A failure answer's code and message, capped; an unknown code is `failed`. */
function toolFailure(answer: Record<string, unknown>): {
  ok: false;
  code: ToolFailureCode;
  message: string;
} {
  return {
    ok: false,
    code:
      typeof answer.code === "string" && TOOL_FAILURE_CODES.has(answer.code)
        ? (answer.code as ToolFailureCode)
        : "failed",
    message:
      typeof answer.message === "string"
        ? answer.message.slice(0, TOOL_MESSAGE_MAX)
        : "",
  };
}

/** Whether `payload` carries any named text or byte stream. */
function hasStreams(payload: Payload): boolean {
  return (
    Object.keys(payload.text ?? {}).length > 0 ||
    Object.keys(payload.bytes ?? {}).length > 0
  );
}

/**
 * A `tools.call` answer, on the client: an unknown code reads as `failed`.
 * A stream is a {@link FileAnswerRefusal} `unexpected` here, whatever the
 * JSON says: a file answer is read only by `decodeFileAnswer`, for a call
 * made as a file call (Task-1441 P7a, G1).
 */
export function decodeToolAnswer(
  payload: Payload,
  options?: { cardPayload?: boolean },
): ToolAnswer {
  if (hasStreams(payload)) throw new FileAnswerRefusal("unexpected");
  const answer = record(payload.json);
  if (answer?.ok === true && typeof answer.text === "string") {
    if (options?.cardPayload && answer.cardPayload !== undefined) {
      if (typeof answer.cardPayload !== "string")
        malformed("tool card payload");
      return { ok: true, text: answer.text, cardPayload: answer.cardPayload };
    }
    return { ok: true, text: answer.text };
  }
  if (answer?.ok !== false) malformed("tool answer");
  return toolFailure(answer);
}

/**
 * An answer the client refuses for carrying, or being, a file it cannot take
 * (Task-1441 P7a, G4): `unexpected` for a stream on a plain call or a file
 * answer's shape or size, `corrupted` for a digest that does not match.
 * Nothing of it may be kept. The message names only the reason; the agent's
 * fixed text is the caller's (`tools/gateway/remoteReadRules.ts`).
 */
export class FileAnswerRefusal extends Error {
  constructor(readonly reason: "unexpected" | "corrupted") {
    super(`The gateway's file answer is ${reason}.`);
  }
}

/** A decoded file tool answer: a file, a plain success, or the failure. */
export type FileAnswer =
  | {
      kind: "file";
      text: string;
      file: { name: string; mimeType: string; size: number; sha256: string };
      bytes: Uint8Array;
    }
  | { kind: "plain"; text: string }
  | { kind: "failure"; code: ToolFailureCode; message: string };

/** The longest result text a tool answers (the edge's 60k budget). */
const FILE_TEXT_MAX = 60_000;
const FILE_NAME_MAX = 1024;
const FILE_MIME_MAX = 1024;
const SHA256_RE = /^[0-9a-f]{64}$/;

const exactKeys = (value: Record<string, unknown>, keys: string[]) => {
  const own = Object.keys(value);
  return (
    own.length === keys.length && keys.every((key) => Object.hasOwn(value, key))
  );
};

/**
 * A file tool's `tools.call` answer (Task-1441 P7a, G4 and H3), at most
 * `maxBytes` (the call's effective limit), checked in order: exact keys, the
 * one `file` stream, its size, its digest, then the name and MIME bounds and
 * the text. Tool-neutral: the tool's own adapter checks the text's fields.
 * Throws `FileAnswerRefusal`.
 */
export function decodeFileAnswer(
  payload: Payload,
  expect: { maxBytes: number },
): FileAnswer {
  const unexpected = (): never => {
    throw new FileAnswerRefusal("unexpected");
  };
  const answer = record(payload.json) ?? unexpected();
  if (answer.ok === false) {
    if (hasStreams(payload) || !exactKeys(answer, ["ok", "code", "message"]))
      unexpected();
    const { code, message } = toolFailure(answer);
    return { kind: "failure", code, message };
  }
  if (answer.ok !== true || typeof answer.text !== "string") unexpected();
  const text = answer.text as string;
  if (exactKeys(answer, ["ok", "text"])) {
    if (hasStreams(payload) || text.length > FILE_TEXT_MAX) unexpected();
    return { kind: "plain", text };
  }
  // 1. Exact keys.
  const file = record(answer.file);
  if (
    !exactKeys(answer, ["ok", "text", "file"]) ||
    !file ||
    !exactKeys(file, ["name", "mimeType", "size", "sha256"])
  )
    unexpected();
  // 2. Exactly one byte stream, `file`, and no text stream.
  const streams = Object.keys(payload.bytes ?? {});
  const bytes = payload.bytes?.file;
  if (
    Object.keys(payload.text ?? {}).length > 0 ||
    streams.length !== 1 ||
    !(bytes instanceof Uint8Array)
  )
    unexpected();
  // 3. Its size, within the call's limit.
  const { name, mimeType, size, sha256 } = file!;
  if (
    !Number.isSafeInteger(size) ||
    size !== bytes!.byteLength ||
    (size as number) > expect.maxBytes
  )
    unexpected();
  // 4. Its digest.
  if (
    typeof sha256 !== "string" ||
    !SHA256_RE.test(sha256) ||
    createHash("sha256").update(bytes!).digest("hex") !== sha256
  )
    throw new FileAnswerRefusal("corrupted");
  // 5. Name, MIME type and text bounds.
  if (
    typeof name !== "string" ||
    name.length < 1 ||
    name.length > FILE_NAME_MAX ||
    typeof mimeType !== "string" ||
    mimeType.length > FILE_MIME_MAX ||
    text.length > FILE_TEXT_MAX
  )
    unexpected();
  return {
    kind: "file",
    text,
    file: {
      name: name as string,
      mimeType: mimeType as string,
      size: size as number,
      sha256,
    },
    bytes: bytes!,
  };
}

/** One upload source a `tools.prepare` declares (1.3). */
export interface UploadMeta {
  stagedAttachmentId: string;
  name: string;
  mimeType: string;
  size: number;
  sha256: string;
  source: string;
}

/**
 * The upload bounds, mirrored from the edge's store
 * (`gatewayTools/uploads.ts`), which checks them again: `gateway/` imports no
 * tool module.
 */
const UPLOAD_MAX_BYTES = 100 * 1024 * 1024;
export const UPLOAD_CHUNK_MAX_BYTES = 1024 * 1024;
const UPLOAD_MAX_STREAMS = 10;
const UPLOAD_TEXT_MAX = 1024;
/** A staged attachment id: 1-128 printable ASCII characters. */
const STAGED_ID_RE = /^[\x20-\x7e]{1,128}$/;
/** An upload id as the edge mints it, `upl-` and 32 hex digits. */
const UPLOAD_ID_RE = /^upl-[0-9a-f]{32}$/;

const isUploadSize = (value: unknown): value is number =>
  Number.isSafeInteger(value) &&
  (value as number) >= 1 &&
  (value as number) <= UPLOAD_MAX_BYTES;
const isBoundedText = (value: unknown): value is string =>
  typeof value === "string" && value.length <= UPLOAD_TEXT_MAX;

/** v02 AC2's `uploads`: 1-10 exact entries, ids unique, else undefined. */
function uploadMetas(value: unknown): UploadMeta[] | undefined {
  if (
    !Array.isArray(value) ||
    value.length < 1 ||
    value.length > UPLOAD_MAX_STREAMS
  )
    return undefined;
  const ids = new Set<string>();
  const out: UploadMeta[] = [];
  for (const raw of value) {
    const entry = record(raw);
    if (
      !entry ||
      !exactKeys(entry, [
        "stagedAttachmentId",
        "name",
        "mimeType",
        "size",
        "sha256",
        "source",
      ])
    )
      return undefined;
    const { stagedAttachmentId, name, mimeType, size, sha256, source } = entry;
    if (
      typeof stagedAttachmentId !== "string" ||
      !STAGED_ID_RE.test(stagedAttachmentId) ||
      ids.has(stagedAttachmentId) ||
      !isBoundedText(name) ||
      !isBoundedText(mimeType) ||
      !isBoundedText(source) ||
      !isUploadSize(size) ||
      typeof sha256 !== "string" ||
      !SHA256_RE.test(sha256)
    )
      return undefined;
    ids.add(stagedAttachmentId);
    out.push({ stagedAttachmentId, name, mimeType, size, sha256, source });
  }
  return out;
}

/**
 * `tools.prepare`: as `tools.call`, plus the optional `uploads` (1.3), never
 * read from `args`.
 */
export function decodeToolPrepare(payload: Payload): {
  name: string;
  args: Record<string, unknown>;
  uploads?: UploadMeta[];
} {
  const { name, args } = decodeToolCall(payload);
  const call = { name, args };
  const raw = record(payload.json)?.uploads;
  if (raw === undefined) return call;
  const uploads = uploadMetas(raw);
  if (!uploads) invalid("uploads");
  return { ...call, uploads };
}

const SITE_MAX = 253;

/**
 * `tools.apply`: the tool's name, the site the proposal was prepared for and
 * the approved items, an array; the tool checks the items themselves.
 */
export function decodeToolApply(payload: Payload): {
  name: string;
  request: ApplyRequest;
  uploadId?: string;
} {
  const { name, site, items, uploadId } = record(payload.json) ?? {};
  if (typeof name !== "string" || !TOOL_NAME_RE.test(name))
    invalid("tool name");
  if (typeof site !== "string" || site.length === 0 || site.length > SITE_MAX)
    invalid("site");
  if (!Array.isArray(items)) invalid("items");
  if (uploadId === undefined) return { name, request: { site, items } };
  if (typeof uploadId !== "string" || !UPLOAD_ID_RE.test(uploadId))
    invalid("upload id");
  // The id is the listener's, never part of the request the tool sees.
  return { name, request: { site, items }, uploadId };
}

/** A `git.credential` request, as sent; the edge validates the values. */
export interface GitCredentialRequest {
  host: string;
  path: string;
  access: string;
}

/**
 * `git.credential` (1.4): a JSON object with exactly `host`, `path` and
 * `access`, each a string, and no stream; anything else is `invalid_params`.
 */
export function decodeGitCredentialRequest(
  payload: Payload,
): GitCredentialRequest {
  const request = record(payload.json);
  if (
    !request ||
    hasOtherStreams(payload) ||
    Object.keys(request).sort().join(",") !== "access,host,path" ||
    typeof request.host !== "string" ||
    typeof request.path !== "string" ||
    typeof request.access !== "string"
  )
    invalid("git credential request");
  return { host: request.host, path: request.path, access: request.access };
}

/** `git.credential`'s answer: a fresh object, never the vault's own. */
export function encodeGitCredential(credential: {
  token: string;
  expiresAt: number;
}): Payload {
  return {
    json: { token: credential.token, expiresAt: credential.expiresAt },
  };
}

/** A `git.pushTicket` request, as sent; the edge validates the values. */
export interface GitPushTicketRequest {
  host: string;
  path: string;
}

/**
 * `git.pushTicket` (1.5): a JSON object with exactly `host` and `path`, each a
 * string, and no stream; anything else, an `access` member included, is
 * `invalid_params`. The method never mints a GitHub credential.
 */
export function decodeGitPushTicketRequest(
  payload: Payload,
): GitPushTicketRequest {
  const request = record(payload.json);
  if (
    !request ||
    hasOtherStreams(payload) ||
    Object.keys(request).sort().join(",") !== "host,path" ||
    typeof request.host !== "string" ||
    typeof request.path !== "string"
  )
    invalid("git push ticket request");
  return { host: request.host, path: request.path };
}

/** `git.pushTicket`'s answer: the ticket and its expiry, epoch milliseconds. */
export function encodeGitPushTicket(ticket: {
  ticket: string;
  expiresAt: number;
}): Payload {
  return { json: { ticket: ticket.ticket, expiresAt: ticket.expiresAt } };
}

/** `github.api`'s methods. */
export type GithubApiMethod = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
const GITHUB_API_METHODS = new Set<string>([
  "GET",
  "POST",
  "PATCH",
  "PUT",
  "DELETE",
]);
const GITHUB_API_KEYS = new Set([
  "method",
  "path",
  "query",
  "body",
  "ifNoneMatch",
  "credential",
  "tool",
]);
/** Printable ASCII after the root, no query or fragment, never `//`. */
const GITHUB_API_PATH_RE = /^\/(?!\/)[\x21-\x22\x24-\x3e\x40-\x7e]{0,2047}$/;
const GITHUB_API_QUERY_KEY_RE = /^[a-z_]{1,32}$/;
const GITHUB_API_QUERY_KEYS_MAX = 16;
const GITHUB_API_QUERY_VALUE_MAX = 2048;
/** A quoted ETag, weak or strong, in printable ASCII. */
const GITHUB_API_ETAG_RE = /^(?:W\/)?"[\x21\x23-\x7e]*"$/;
const GITHUB_API_ETAG_MAX = 256;
const GITHUB_API_BODY_MAX_BYTES = 1024 * 1024;

/** A `github.api` request whose shape decoded; the allowlist is the edge's. */
export interface GithubApiRequest {
  method: GithubApiMethod;
  path: string;
  query: Readonly<Record<string, string>>;
  /** The JSON body, encoded once here; absent when the request has none. */
  body?: { value: unknown; text: string };
  ifNoneMatch?: string;
  /**
   * 1.7 (Task-1566): send with the user's personal access token on the
   * gateway, under the identity rule (`githubApi.ts`); absent, the user's
   * GitHub connection.
   */
  credential?: "pat";
  /**
   * 1.13 (Task-1551): the Pandeck-hosted tool this request is for, checked
   * against the user's policy; attribution only, it changes no routing.
   */
  tool?: string;
}

function githubApiQuery(value: unknown): Record<string, string> {
  if (value === undefined) return {};
  const query = record(value);
  if (!query) invalid("GitHub API request");
  const keys = Object.keys(query);
  if (keys.length > GITHUB_API_QUERY_KEYS_MAX) invalid("GitHub API request");
  const out: Record<string, string> = {};
  for (const key of keys) {
    const item = query[key];
    if (
      !GITHUB_API_QUERY_KEY_RE.test(key) ||
      typeof item !== "string" ||
      item.length > GITHUB_API_QUERY_VALUE_MAX
    )
      invalid("GitHub API request");
    // Defined, not assigned: `out.__proto__ = item` would drop the key, and
    // the allowlist must see every key the client sent to refuse it.
    Object.defineProperty(out, key, {
      value: item,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

/**
 * `github.api` (1.6; `credential` 1.7; `tool` 1.13): the request's shape only, before the allowlist and
 * before anything is asked of the vault or GitHub. Exactly the known keys,
 * `method` and `path` required, and no stream; anything else is
 * `invalid_params`.
 */
export const JIRA_API_FAILURES = new Set([
  "jira_not_allowed",
  "jira_busy",
  "jira_other_site",
  "jira_not_connected",
  "jira_rejected",
  "jira_vault_unavailable",
  "jira_http",
  "result_too_large",
  "timeout",
  "cancelled",
  "failed",
]);

export function decodeJiraApiRequest(
  payload: Payload,
): Parameters<import("./edgeTools.ts").EdgeTools["host"]["jiraApi"]>[0] {
  const r = record(payload.json);
  if (
    !r ||
    hasOtherStreams(payload) ||
    Buffer.byteLength(JSON.stringify(r)) > 65536 ||
    Object.keys(r).some(
      (k) => !["site", "method", "path", "query", "body"].includes(k),
    ) ||
    typeof r.site !== "string" ||
    !/^[a-z0-9][a-z0-9-]{0,62}\.atlassian\.net$/.test(r.site) ||
    !["GET", "POST"].includes(String(r.method)) ||
    typeof r.path !== "string" ||
    !r.path.startsWith("/rest/api/3/") ||
    /[?#\\\\]|\/\/|\.\.|%2f/i.test(r.path) ||
    (r.method !== "POST" && Object.hasOwn(r, "body"))
  )
    invalid("Jira API request");
  if (r.query !== undefined) {
    const q = record(r.query);
    if (
      !q ||
      Object.values(q).some(
        (v) =>
          typeof v !== "string" &&
          !(
            Array.isArray(v) &&
            v.length <= 100 &&
            v.every((x) => typeof x === "string")
          ),
      )
    )
      invalid("Jira API request");
  }
  return r as unknown as Parameters<
    import("./edgeTools.ts").EdgeTools["host"]["jiraApi"]
  >[0];
}

export function decodeJiraApiAnswer(
  payload: Payload,
): Awaited<ReturnType<import("./edgeTools.ts").EdgeTools["host"]["jiraApi"]>> {
  const r = record(payload.json);
  if (!r || hasOtherStreams(payload)) throw new Error("Invalid Jira answer");
  if (
    r.ok === true &&
    typeof r.body === "string" &&
    Buffer.byteLength(r.body) <= 4 * 1024 * 1024 &&
    Object.keys(r).every((k) => ["ok", "body"].includes(k))
  )
    return { ok: true, body: r.body };
  if (
    r.ok === false &&
    typeof r.code === "string" &&
    Object.keys(r).every((k) => ["ok", "code", "status"].includes(k)) &&
    (r.status === undefined ||
      (Number.isInteger(r.status) &&
        Number(r.status) >= 100 &&
        Number(r.status) <= 599))
  )
    return {
      ok: false,
      code: JIRA_API_FAILURES.has(r.code) ? r.code : "failed",
      ...(typeof r.status === "number" ? { status: r.status } : {}),
    };
  throw new Error("Invalid Jira answer");
}

export function decodeSlackWatchRequest(payload: Payload): SlackWatchRequest {
  if (hasOtherStreams(payload) || !isSlackWatchRequest(payload.json))
    invalid("Slack Watch request");
  return payload.json;
}

export function decodeSlackWatchAnswer(payload: Payload): SlackWatchAnswer {
  if (hasOtherStreams(payload) || !isSlackWatchAnswer(payload.json))
    throw new Error("Invalid Slack Watch answer");
  return payload.json;
}

/**
 * `keyed.api` (1.11, Task-1609): `{service, route, query}`, `service`
 * `context7` or `brave`, `route` a name the host's table admits or refuses,
 * `query` string values only, passed through unchanged (any character).
 * The answer is `{ok: true, body}` with the upstream's body text (at most
 * 4 MiB) or `{ok: false, code, status?}`, `code` one of these; an unknown
 * one decodes as `failed`.
 */
export const KEYED_API_FAILURES = new Set([
  "keyed_not_allowed",
  "keyed_not_offered",
  "key_not_connected",
  "key_rejected",
  "upstream_http",
  "keyed_busy",
  "timeout",
  "cancelled",
  "result_too_large",
  "vault_locked",
  "vault_unavailable",
  "failed",
]);

/**
 * The serialized `keyed.api` request's bound: the collectors' request bound
 * (gateway/CLAUDE.md), no per-value rule; above it a request is refused.
 */
export const KEYED_API_MAX_REQUEST_BYTES = 1024 * 1024;
/** The bound on a `keyed.api` answer's body, `jira.api`'s. */
export const KEYED_API_MAX_ANSWER_BYTES = 4 * 1024 * 1024;

/**
 * A `keyed.api` request: exactly `service`, `route` and `query`, the
 * serialized JSON at most `KEYED_API_MAX_REQUEST_BYTES`; anything else is
 * `invalid_params`. Values are never inspected beyond being strings.
 */
export function decodeKeyedApiRequest(payload: Payload): KeyedApiRequest {
  const r = record(payload.json);
  if (!r || hasOtherStreams(payload)) invalid("keyed API request");
  if (Buffer.byteLength(JSON.stringify(r)) > KEYED_API_MAX_REQUEST_BYTES)
    invalid("keyed API request (larger than 1 MiB)");
  const query = record(r.query);
  if (
    Object.keys(r).some((k) => !["service", "route", "query"].includes(k)) ||
    (r.service !== "context7" && r.service !== "brave") ||
    typeof r.route !== "string" ||
    r.route.length === 0 ||
    r.route.length > 64 ||
    !query ||
    Object.values(query).some((v) => typeof v !== "string")
  )
    invalid("keyed API request");
  return {
    service: r.service,
    route: r.route,
    query: query as Record<string, string>,
  };
}

/** A `keyed.api` answer: exact members, unknown codes as `failed`. */
export function decodeKeyedApiAnswer(payload: Payload): KeyedApiAnswer {
  const r = record(payload.json);
  if (!r || hasOtherStreams(payload)) throw new Error("Invalid keyed answer");
  if (
    r.ok === true &&
    typeof r.body === "string" &&
    Buffer.byteLength(r.body) <= KEYED_API_MAX_ANSWER_BYTES &&
    Object.keys(r).every((k) => ["ok", "body"].includes(k))
  )
    return { ok: true, body: r.body };
  if (
    r.ok === false &&
    typeof r.code === "string" &&
    Object.keys(r).every((k) => ["ok", "code", "status"].includes(k)) &&
    (r.status === undefined ||
      (Number.isInteger(r.status) &&
        Number(r.status) >= 100 &&
        Number(r.status) <= 599))
  )
    return {
      ok: false,
      code: KEYED_API_FAILURES.has(r.code) ? r.code : "failed",
      ...(typeof r.status === "number" ? { status: r.status } : {}),
    };
  throw new Error("Invalid keyed answer");
}

/**
 * `tempo.api` (1.12, Task-1608): the local failures. A Tempo status, 4xx and
 * 5xx included, is an answer, never one of these; an unknown code decodes
 * as `failed`.
 */
export const TEMPO_API_FAILURES = new Set([
  "tempo_not_allowed",
  "tempo_not_offered",
  "tempo_busy",
  "key_not_connected",
  "vault_locked",
  "vault_unavailable",
  "result_too_large",
  "timeout",
  "cancelled",
  "failed",
]);

/** The serialized `tempo.api` request's bound, the collectors' (1 MiB). */
export const TEMPO_API_MAX_REQUEST_BYTES = 1024 * 1024;
/** The most of Tempo's answer body the edge reads (16 MiB). */
export const TEMPO_API_MAX_BODY_BYTES = 16 * 1024 * 1024;
/**
 * The most a serialized `tempo.api` answer may take: Forgejo's ceiling,
 * below the client's 102 MiB message limit. JSON escaping can make a body
 * up to six times longer, so the edge measures the exact serialized answer
 * and refuses a larger one `result_too_large` before it is enqueued.
 */
export const TEMPO_API_ANSWER_MAX = 56 * 1024 * 1024;
/** A `Retry-After` value as the edge passes it on; else null. */
const TEMPO_RETRY_AFTER_RE = /^[0-9A-Za-z ,:]{1,32}$/;

/**
 * A `tempo.api` request: exactly `route`, `query` and optionally `id` and
 * `body`, the serialized JSON at most `TEMPO_API_MAX_REQUEST_BYTES`; anything
 * else is `invalid_params`. Only the shape is checked here; the host's
 * allowlist judges the route, the id, the query and whether a body belongs.
 */
export function decodeTempoApiRequest(payload: Payload): TempoApiRequest {
  const r = record(payload.json);
  if (!r || hasOtherStreams(payload)) invalid("Tempo API request");
  if (Buffer.byteLength(JSON.stringify(r)) > TEMPO_API_MAX_REQUEST_BYTES)
    invalid("Tempo API request (larger than 1 MiB)");
  const query = record(r.query);
  if (
    Object.keys(r).some((k) => !["route", "id", "query", "body"].includes(k)) ||
    typeof r.route !== "string" ||
    r.route.length === 0 ||
    r.route.length > 64 ||
    (r.id !== undefined &&
      (typeof r.id !== "string" || r.id.length === 0 || r.id.length > 64)) ||
    !query ||
    Object.values(query).some((v) => typeof v !== "string")
  )
    invalid("Tempo API request");
  return {
    route: r.route,
    ...(typeof r.id === "string" ? { id: r.id } : {}),
    query: query as Record<string, string>,
    ...(Object.hasOwn(r, "body") ? { body: r.body } : {}),
  };
}

/**
 * A `tempo.api` answer: exact members, a status Tempo could send, a body of
 * at most `TEMPO_API_MAX_BODY_BYTES`, a short `retryAfter` or null; unknown
 * failure codes as `failed`. Anything else is malformed.
 */
export function decodeTempoApiAnswer(payload: Payload): TempoApiAnswer {
  const r = record(payload.json);
  if (!r || hasOtherStreams(payload)) throw new Error("Invalid Tempo answer");
  if (
    r.ok === true &&
    Object.keys(r).length === 4 &&
    Number.isInteger(r.status) &&
    Number(r.status) >= 100 &&
    Number(r.status) <= 599 &&
    typeof r.body === "string" &&
    Buffer.byteLength(r.body) <= TEMPO_API_MAX_BODY_BYTES &&
    (r.retryAfter === null ||
      (typeof r.retryAfter === "string" &&
        TEMPO_RETRY_AFTER_RE.test(r.retryAfter)))
  )
    return {
      ok: true,
      status: Number(r.status),
      body: r.body,
      retryAfter: r.retryAfter as string | null,
    };
  if (
    r.ok === false &&
    typeof r.code === "string" &&
    Object.keys(r).every((k) => ["ok", "code"].includes(k))
  )
    return {
      ok: false,
      code: TEMPO_API_FAILURES.has(r.code) ? r.code : "failed",
    };
  throw new Error("Invalid Tempo answer");
}

export function decodeGithubApiRequest(payload: Payload): GithubApiRequest {
  const request = record(payload.json);
  if (
    !request ||
    hasOtherStreams(payload) ||
    Object.keys(request).some((key) => !GITHUB_API_KEYS.has(key)) ||
    typeof request.method !== "string" ||
    !GITHUB_API_METHODS.has(request.method) ||
    typeof request.path !== "string" ||
    !GITHUB_API_PATH_RE.test(request.path)
  )
    invalid("GitHub API request");
  const query = githubApiQuery(request.query);
  let body: GithubApiRequest["body"];
  if (Object.hasOwn(request, "body")) {
    const text = JSON.stringify(request.body);
    if (
      typeof text !== "string" ||
      Buffer.byteLength(text) > GITHUB_API_BODY_MAX_BYTES
    )
      invalid("GitHub API request");
    body = { value: request.body, text };
  }
  const etag = request.ifNoneMatch;
  if (
    etag !== undefined &&
    (typeof etag !== "string" ||
      etag.length > GITHUB_API_ETAG_MAX ||
      !GITHUB_API_ETAG_RE.test(etag))
  )
    invalid("GitHub API request");
  if (Object.hasOwn(request, "credential") && request.credential !== "pat")
    invalid("GitHub API request");
  const tool = request.tool;
  if (
    Object.hasOwn(request, "tool") &&
    (typeof tool !== "string" || !isPandeckHostedTool(tool))
  )
    invalid("GitHub API request");
  return {
    method: request.method as GithubApiMethod,
    path: request.path,
    query,
    ...(body ? { body } : {}),
    ...(etag !== undefined ? { ifNoneMatch: etag } : {}),
    ...(request.credential === "pat" ? { credential: "pat" as const } : {}),
    ...(typeof tool === "string" ? { tool } : {}),
  };
}

/** The answer headers `github.api` passes on, lowercase; nothing else. */
export const GITHUB_API_ANSWER_HEADERS = [
  "etag",
  "link",
  "x-ratelimit-remaining",
  "x-ratelimit-reset",
  "x-ratelimit-resource",
] as const;

/** `github.api`'s answer: a fresh object of exactly its four members. */
export function encodeGithubApiAnswer(answer: {
  status: number;
  headers: Readonly<Record<string, string>>;
  body: string;
  login: string;
}): Payload {
  return {
    json: {
      status: answer.status,
      headers: { ...answer.headers },
      body: answer.body,
      login: answer.login,
    },
  };
}

const GITHUB_API_ANSWER_HEADER_MAX = 2048;
/** A GitHub login, as `vaultMethods.ts` checks the vault's view. */
const GITHUB_API_LOGIN_RE = /^[A-Za-z0-9-]{1,39}$/;
const GITHUB_API_ANSWER_BODY_MAX = 16 * 1024 * 1024;

/**
 * Pandeck's read of a `github.api` answer: exactly its four members, a
 * status GitHub could send, only the passed headers (each at most 2 KiB), a
 * body of at most 16 MiB and a GitHub login; anything else is malformed.
 */
export function decodeGithubApiAnswer(payload: Payload): {
  status: number;
  headers: Record<string, string>;
  body: string;
  login: string;
} {
  const answer = record(payload.json);
  const headers = record(answer?.headers);
  if (
    !answer ||
    !headers ||
    hasOtherStreams(payload) ||
    Object.keys(answer).length !== 4 ||
    !Number.isInteger(answer.status) ||
    (answer.status as number) < 100 ||
    (answer.status as number) > 599 ||
    typeof answer.body !== "string" ||
    answer.body.length > GITHUB_API_ANSWER_BODY_MAX ||
    typeof answer.login !== "string" ||
    !GITHUB_API_LOGIN_RE.test(answer.login) ||
    Object.entries(headers).some(
      ([name, value]) =>
        !(GITHUB_API_ANSWER_HEADERS as readonly string[]).includes(name) ||
        typeof value !== "string" ||
        value.length > GITHUB_API_ANSWER_HEADER_MAX,
    )
  )
    malformed("github.api answer");
  return {
    status: answer.status as number,
    headers: { ...(headers as Record<string, string>) },
    body: answer.body,
    login: answer.login,
  };
}

// --- forgejo.api (1.8, Task-1607) --------------------------------------------

/** How Pandeck reads a `forgejo.api` answer's body. */
export type ForgejoApiMode = "json" | "text" | "bytes";
const FORGEJO_API_MODES = new Set<string>(["json", "text", "bytes"]);
const FORGEJO_API_KEYS = new Set([
  "instance",
  "method",
  "path",
  "query",
  "body",
  "mode",
  "maxBytes",
]);
const FORGEJO_API_INSTANCE_MAX = 2048;
/** Forgejo's query keys: `status-types`, `created_by`, `q`. */
const FORGEJO_API_QUERY_KEY_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const FORGEJO_API_QUERY_KEYS_MAX = 16;
const FORGEJO_API_QUERY_VALUES_MAX = 16;
const FORGEJO_API_QUERY_VALUE_MAX = 2048;
const FORGEJO_API_BODY_MAX_BYTES = 1024 * 1024;
/** The most a `bytes` call may ask for: the content tool's cap. */
export const FORGEJO_API_BYTES_MAX = 25 * 1024 * 1024;
/**
 * The most a serialized `forgejo.api` answer may take (R5): below the
 * client's 102 MiB message limit with room for other answers' frames; the
 * edge refuses a larger one `forgejo_too_large` before it is enqueued.
 */
export const FORGEJO_API_ANSWER_MAX = 56 * 1024 * 1024;
const FORGEJO_API_LOCATION_MAX = 2048;
const FORGEJO_API_LOGIN_RE = /^[A-Za-z0-9._-]{1,255}$/;
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

/** A `forgejo.api` request whose shape decoded; the allowlist is the edge's. */
export interface ForgejoApiRequest {
  /** The instance Pandeck expects, as sent; checked, never routed. */
  instance: string;
  method: GithubApiMethod;
  path: string;
  /** Each key once, its values in order (a repeated key has several). */
  query: Readonly<Record<string, readonly string[]>>;
  /** The JSON body, encoded once here; absent when the request has none. */
  body?: { value: unknown; text: string };
  mode: ForgejoApiMode;
  /** Exactly in mode `bytes`. */
  maxBytes?: number;
}

function forgejoApiQuery(value: unknown): Record<string, readonly string[]> {
  if (value === undefined) return {};
  const query = record(value);
  if (!query) invalid("Forgejo API request");
  const keys = Object.keys(query);
  if (keys.length > FORGEJO_API_QUERY_KEYS_MAX) invalid("Forgejo API request");
  const isValue = (item: unknown): item is string =>
    typeof item === "string" && item.length <= FORGEJO_API_QUERY_VALUE_MAX;
  const out: Record<string, readonly string[]> = {};
  for (const key of keys) {
    const item = query[key];
    const values = Array.isArray(item) ? (item as unknown[]) : [item];
    if (
      !FORGEJO_API_QUERY_KEY_RE.test(key) ||
      values.length === 0 ||
      values.length > FORGEJO_API_QUERY_VALUES_MAX ||
      !values.every(isValue)
    )
      invalid("Forgejo API request");
    // Defined, not assigned, as `githubApiQuery` does.
    Object.defineProperty(out, key, {
      value: [...values],
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

/**
 * `forgejo.api` (1.8): the request's shape only, before the allowlist and
 * the instance check, and before anything is asked of the vault or Forgejo.
 * Exactly the known keys, `instance`, `method` and `path` required, no
 * stream, `maxBytes` exactly with mode `bytes`; anything else is
 * `invalid_params`.
 */
export function decodeForgejoApiRequest(payload: Payload): ForgejoApiRequest {
  const request = record(payload.json);
  if (
    !request ||
    hasOtherStreams(payload) ||
    Object.keys(request).some((key) => !FORGEJO_API_KEYS.has(key)) ||
    typeof request.instance !== "string" ||
    request.instance.length === 0 ||
    request.instance.length > FORGEJO_API_INSTANCE_MAX ||
    typeof request.method !== "string" ||
    !GITHUB_API_METHODS.has(request.method) ||
    typeof request.path !== "string" ||
    !GITHUB_API_PATH_RE.test(request.path)
  )
    invalid("Forgejo API request");
  const query = forgejoApiQuery(request.query);
  let body: ForgejoApiRequest["body"];
  if (Object.hasOwn(request, "body")) {
    const text = JSON.stringify(request.body);
    if (
      typeof text !== "string" ||
      Buffer.byteLength(text) > FORGEJO_API_BODY_MAX_BYTES
    )
      invalid("Forgejo API request");
    body = { value: request.body, text };
  }
  const mode = request.mode ?? "json";
  if (typeof mode !== "string" || !FORGEJO_API_MODES.has(mode))
    invalid("Forgejo API request");
  const { maxBytes } = request;
  if (
    mode === "bytes"
      ? !Number.isSafeInteger(maxBytes) ||
        (maxBytes as number) < 1 ||
        (maxBytes as number) > FORGEJO_API_BYTES_MAX
      : maxBytes !== undefined
  )
    invalid("Forgejo API request");
  return {
    instance: request.instance,
    method: request.method as GithubApiMethod,
    path: request.path,
    query,
    ...(body ? { body } : {}),
    mode: mode as ForgejoApiMode,
    ...(mode === "bytes" ? { maxBytes: maxBytes as number } : {}),
  };
}

/** `forgejo.api`'s answer, its body still bytes. */
export interface ForgejoApiAnswer {
  status: number;
  totalCount: number | null;
  location: string | null;
  body: Buffer;
  truncated: boolean;
  login: string;
}

/**
 * `forgejo.api`'s answer: a fresh object of exactly its six members, the
 * body as base64 (standard alphabet, no line breaks), which never needs JSON
 * escaping, so {@link forgejoApiAnswerBytes} is exact.
 */
export function encodeForgejoApiAnswer(answer: ForgejoApiAnswer): Payload {
  return {
    json: {
      status: answer.status,
      totalCount: answer.totalCount,
      location: answer.location,
      body: answer.body.toString("base64"),
      truncated: answer.truncated,
      login: answer.login,
    },
  };
}

/**
 * The UTF-8 length of the JSON the codec sends for an encoded answer
 * (`JSON.stringify`, as `codec.ts` does), without serializing its body
 * twice: a base64 body is its own length in JSON, plus nothing escaped.
 */
export function forgejoApiAnswerBytes(payload: Payload): number {
  const json = payload.json as Record<string, unknown>;
  const body = json.body as string;
  return Buffer.byteLength(JSON.stringify({ ...json, body: "" })) + body.length;
}

/** The base64 length of `bytes` bytes. */
export function base64Length(bytes: number): number {
  return 4 * Math.ceil(bytes / 3);
}

/**
 * Pandeck's read of a `forgejo.api` answer: exactly its six members, a
 * status Forgejo could send, a `location` only for a 3xx, a base64 body of
 * at most `maxBodyBytes` decoded, and a Forgejo login; anything else is
 * malformed.
 */
export function decodeForgejoApiAnswer(
  payload: Payload,
  maxBodyBytes: number,
): ForgejoApiAnswer {
  const answer = record(payload.json);
  const status = answer?.status;
  const location = answer?.location;
  const totalCount = answer?.totalCount;
  const body = answer?.body;
  if (
    !answer ||
    hasOtherStreams(payload) ||
    !exactKeys(answer, [
      "status",
      "totalCount",
      "location",
      "body",
      "truncated",
      "login",
    ]) ||
    !Number.isInteger(status) ||
    (status as number) < 100 ||
    (status as number) > 599 ||
    !(
      totalCount === null ||
      (Number.isSafeInteger(totalCount) && (totalCount as number) >= 0)
    ) ||
    !(
      location === null ||
      (typeof location === "string" &&
        location.length <= FORGEJO_API_LOCATION_MAX &&
        (status as number) >= 300 &&
        (status as number) < 400)
    ) ||
    typeof body !== "string" ||
    body.length % 4 !== 0 ||
    body.length > base64Length(maxBodyBytes) ||
    !BASE64_RE.test(body) ||
    typeof answer.truncated !== "boolean" ||
    typeof answer.login !== "string" ||
    !FORGEJO_API_LOGIN_RE.test(answer.login)
  )
    malformed("forgejo.api answer");
  const bytes = Buffer.from(body, "base64");
  if (bytes.length > maxBodyBytes) malformed("forgejo.api answer");
  return {
    status: status as number,
    totalCount: totalCount as number | null,
    location: location as string | null,
    body: bytes,
    truncated: answer.truncated,
    login: answer.login,
  };
}

/** Whether `payload` carries a text stream, or a bytes stream not in `allowed`. */
function hasOtherStreams(payload: Payload, allowed: string[] = []): boolean {
  return (
    Object.keys(payload.text ?? {}).length > 0 ||
    [
      ...Object.keys(payload.bytes ?? {}),
      ...Object.keys(payload.byteParts ?? {}),
    ].some((name) => !allowed.includes(name))
  );
}

/**
 * `uploads.open` (1.3): the streams and W with v02 AC6's bounds, exact keys
 * and no stream; undefined when invalid, which the edge answers with a fixed
 * refusal rather than failing the call (v03 K3).
 */
export function decodeUploadOpen(payload: Payload):
  | {
      streams: { stagedAttachmentId: string; size: number; sha256: string }[];
      work: number;
    }
  | undefined {
  const request = record(payload.json);
  if (
    !request ||
    hasOtherStreams(payload) ||
    !exactKeys(request, ["streams", "work"])
  )
    return undefined;
  const { streams: raw, work } = request;
  if (
    !Array.isArray(raw) ||
    raw.length < 1 ||
    raw.length > UPLOAD_MAX_STREAMS ||
    !Number.isSafeInteger(work)
  )
    return undefined;
  const ids = new Set<string>();
  const streams: {
    stagedAttachmentId: string;
    size: number;
    sha256: string;
  }[] = [];
  let total = 0;
  for (const value of raw) {
    const stream = record(value);
    if (!stream || !exactKeys(stream, ["stagedAttachmentId", "size", "sha256"]))
      return undefined;
    const { stagedAttachmentId, size, sha256 } = stream;
    if (
      typeof stagedAttachmentId !== "string" ||
      !STAGED_ID_RE.test(stagedAttachmentId) ||
      ids.has(stagedAttachmentId) ||
      !isUploadSize(size) ||
      typeof sha256 !== "string" ||
      !SHA256_RE.test(sha256)
    )
      return undefined;
    ids.add(stagedAttachmentId);
    total += size;
    streams.push({ stagedAttachmentId, size, sha256 });
  }
  if (total > (work as number) || (work as number) > UPLOAD_MAX_BYTES)
    return undefined;
  return { streams, work: work as number };
}

/**
 * `uploads.put` (1.3): `put` when the envelope is valid (exact keys, a
 * non-negative safe offset, exactly one bytes stream `chunk` of 1 B to
 * 1 MiB, no text stream); `uploadId` whenever the request names a
 * well-formed one, so the edge can discard that upload on a bad put. The
 * chunk is the stream's received slices when the connection delivers
 * `byteParts` (F004a), which the caller copies before it returns.
 */
export function decodeUploadPut(payload: Payload): {
  uploadId?: string;
  put?: {
    uploadId: string;
    stagedAttachmentId: string;
    offset: number;
    chunk: Uint8Array | readonly Uint8Array[];
  };
} {
  const request = record(payload.json);
  const named =
    typeof request?.uploadId === "string" && UPLOAD_ID_RE.test(request.uploadId)
      ? request.uploadId
      : undefined;
  const { stagedAttachmentId, offset } = request ?? {};
  const chunk = payload.byteParts?.chunk ?? payload.bytes?.chunk;
  const length = !chunk
    ? 0
    : chunk instanceof Uint8Array
      ? chunk.byteLength
      : chunk.reduce((sum, part) => sum + part.byteLength, 0);
  if (
    !request ||
    named === undefined ||
    !exactKeys(request, ["uploadId", "stagedAttachmentId", "offset"]) ||
    typeof stagedAttachmentId !== "string" ||
    !STAGED_ID_RE.test(stagedAttachmentId) ||
    !Number.isSafeInteger(offset) ||
    (offset as number) < 0 ||
    hasOtherStreams(payload, ["chunk"]) ||
    !chunk ||
    length < 1 ||
    length > UPLOAD_CHUNK_MAX_BYTES
  )
    return named === undefined ? {} : { uploadId: named };
  return {
    uploadId: named,
    put: {
      uploadId: named,
      stagedAttachmentId,
      offset: offset as number,
      chunk,
    },
  };
}

/** `uploads.release` (1.3): the id, exact keys and no stream; else undefined. */
export function decodeUploadRelease(payload: Payload): string | undefined {
  const request = record(payload.json);
  if (
    !request ||
    hasOtherStreams(payload) ||
    !exactKeys(request, ["uploadId"]) ||
    typeof request.uploadId !== "string" ||
    !UPLOAD_ID_RE.test(request.uploadId)
  )
    return undefined;
  return request.uploadId;
}

/** An `uploads.*` failure, on the client: always `tool_error`, its text capped. */
type UploadRefusal = { ok: false; code: "tool_error"; message: string };

function uploadRefusal(
  payload: Payload,
  answer: Record<string, unknown> | undefined,
): UploadRefusal | undefined {
  if (answer?.ok !== false) return undefined;
  if (
    hasStreams(payload) ||
    !exactKeys(answer, ["ok", "code", "message"]) ||
    answer.code !== "tool_error" ||
    typeof answer.message !== "string"
  )
    malformed("upload answer");
  return {
    ok: false,
    code: "tool_error",
    message: answer.message.slice(0, TOOL_MESSAGE_MAX),
  };
}

/** An `uploads.open` answer, on the client (1.3). */
export function decodeUploadOpenAnswer(
  payload: Payload,
): { ok: true; uploadId: string } | UploadRefusal {
  const answer = record(payload.json);
  const refused = uploadRefusal(payload, answer);
  if (refused) return refused;
  if (
    !answer ||
    hasStreams(payload) ||
    !exactKeys(answer, ["ok", "uploadId"]) ||
    answer.ok !== true ||
    typeof answer.uploadId !== "string" ||
    !UPLOAD_ID_RE.test(answer.uploadId)
  )
    malformed("upload answer");
  return { ok: true, uploadId: answer.uploadId };
}

/** An `uploads.put` answer, on the client (1.3). */
export function decodeUploadPutAnswer(
  payload: Payload,
):
  | { ok: true; received: number; streamComplete: boolean; sealed: boolean }
  | UploadRefusal {
  const answer = record(payload.json);
  const refused = uploadRefusal(payload, answer);
  if (refused) return refused;
  if (
    !answer ||
    hasStreams(payload) ||
    !exactKeys(answer, ["ok", "received", "streamComplete", "sealed"]) ||
    answer.ok !== true ||
    !Number.isSafeInteger(answer.received) ||
    (answer.received as number) < 1 ||
    (answer.received as number) > UPLOAD_MAX_BYTES ||
    typeof answer.streamComplete !== "boolean" ||
    typeof answer.sealed !== "boolean" ||
    (answer.sealed && !answer.streamComplete)
  )
    malformed("upload answer");
  return {
    ok: true,
    received: answer.received as number,
    streamComplete: answer.streamComplete as boolean,
    sealed: answer.sealed as boolean,
  };
}

/** An `uploads.release` answer, on the client (1.3). */
export function decodeUploadReleaseAnswer(
  payload: Payload,
): { ok: true } | UploadRefusal {
  const answer = record(payload.json);
  const refused = uploadRefusal(payload, answer);
  if (refused) return refused;
  if (
    !answer ||
    hasStreams(payload) ||
    !exactKeys(answer, ["ok"]) ||
    answer.ok !== true
  )
    malformed("upload answer");
  return { ok: true };
}

/**
 * The answers' ceilings in UTF-8 bytes of their JSON (P6-F3). They mirror
 * the edge's own (`gatewayTools/twoPhase.ts`), which `clientMethods.test.ts`
 * pins equal: `gateway/` imports no tool module.
 */
export const APPLY_ANSWER_MAX_BYTES = 524_288;
export const PREPARE_ANSWER_MAX_BYTES = 1_048_576 + 32_768;
/** Each product's closed check applies its own item bound (Atlassian 10, Gmail 200). */
const PHASE_ITEMS_MAX = 200;
const PREPARE_WARNINGS_MAX = 10;

function withinCap(payload: Payload, max: number, what: string): void {
  if (Buffer.byteLength(JSON.stringify(payload.json ?? null)) > max)
    malformed(`${what} (over its size)`);
}

/** Up to 200 plain objects, else undefined. */
function records(value: unknown): Record<string, unknown>[] | undefined {
  if (!Array.isArray(value) || value.length > PHASE_ITEMS_MAX) return undefined;
  const out: Record<string, unknown>[] = [];
  for (const entry of value) {
    const object = record(entry);
    if (!object) return undefined;
    out.push(object);
  }
  return out;
}

/** Anything but a plain `none` may have written. */
function effectsOf(value: unknown): Effects {
  return value === "none" ? "none" : "possible";
}

/**
 * A `tools.prepare` answer, on the client: shallow. The client checks the
 * items with the closed proposal check before it shows them.
 */
export function decodePrepareAnswer(payload: Payload): PrepareAnswer {
  withinCap(payload, PREPARE_ANSWER_MAX_BYTES, "prepare answer");
  const answer = record(payload.json);
  if (answer?.ok === false) return toolFailure(answer);
  const items = records(answer?.items);
  const warnings = answer?.warnings;
  if (
    answer?.ok !== true ||
    typeof answer.site !== "string" ||
    !items ||
    !Array.isArray(warnings) ||
    warnings.length > PREPARE_WARNINGS_MAX ||
    !warnings.every((warning) => typeof warning === "string")
  )
    malformed("prepare answer");
  return { ok: true, site: answer.site, items, warnings: [...warnings] };
}

/**
 * A `tools.apply` answer, on the client: shallow. The client checks each
 * record with the product's result contract. A failure's effects read
 * `possible` unless the edge said `none`; its `itemEffects` and `results`
 * stay only when well formed. A root `none` beside a `possible` record or
 * item is undecodable (P6a v03 "Nonblocking precision"): the edge never
 * sends one.
 */
export function decodeApplyAnswer(payload: Payload): ApplyAnswer {
  withinCap(payload, APPLY_ANSWER_MAX_BYTES, "apply answer");
  const answer = record(payload.json);
  if (answer?.ok === false) {
    const items = answer.itemEffects;
    const itemEffects =
      Array.isArray(items) && items.length <= PHASE_ITEMS_MAX
        ? items.map(effectsOf)
        : undefined;
    const results = records(answer.results);
    const failure: ApplyAnswer = {
      ...toolFailure(answer),
      effects: effectsOf(answer.effects),
      ...(itemEffects ? { itemEffects } : {}),
      ...(results ? { results } : {}),
      ...(results && answer.trimmed === true ? { trimmed: true as const } : {}),
    };
    return consistent(failure, [
      ...(itemEffects ?? []),
      ...(results ?? []).map((result) => result.effects),
    ]);
  }
  const results = records(answer?.results);
  if (
    answer?.ok !== true ||
    !results ||
    (answer.effects !== "none" && answer.effects !== "possible") ||
    (answer.trimmed !== undefined && answer.trimmed !== true)
  )
    malformed("apply answer");
  return consistent(
    {
      ok: true,
      results,
      effects: answer.effects,
      ...(answer.trimmed ? { trimmed: true as const } : {}),
    },
    results.map((result) => result.effects),
  );
}

/** `answer`, unless its root says `none` while a record or item says `possible`. */
function consistent(answer: ApplyAnswer, parts: unknown[]): ApplyAnswer {
  if (answer.effects === "none" && parts.includes("possible"))
    malformed("apply answer (its effects disagree)");
  return answer;
}

/**
 * The settings profile methods' failures (1.19, Task-1652), each with one
 * fixed text that names no path or value.
 */
export const SETTINGS_FAILURES: Record<SettingsRefusal, string> = {
  settings_unavailable: "The gateway cannot read its settings profiles.",
  already_initialized: "The settings profile is already initialized.",
  not_initialized: "The settings profile is not initialized yet.",
  settings_too_large: "The settings change exceeds the gateway's limits.",
};

export function settingsFailure(code: SettingsRefusal): never {
  throw new WorkerMethodError(code, SETTINGS_FAILURES[code]);
}

function settingsBody(payload: Payload, what: string): Record<string, unknown> {
  const body = record(payload.json);
  if (!body || hasStreams(payload)) invalid(what);
  return body;
}

/** `settings.subscribe {digest?}`: whether the client asks for a digest. */
export function decodeSettingsSubscribe(payload: Payload): boolean {
  const body = settingsBody(payload, "settings.subscribe request");
  if (
    Object.keys(body).some((key) => key !== "digest") ||
    (Object.hasOwn(body, "digest") && typeof body.digest !== "boolean")
  )
    invalid("settings.subscribe request");
  return body.digest === true;
}

/** `settings.items {ids}`: 1-512 distinct setting ids, `@profile` allowed. */
export function decodeSettingsItems(payload: Payload): string[] {
  const body = settingsBody(payload, "settings.items request");
  if (!exactKeys(body, ["ids"]) || !Array.isArray(body.ids))
    invalid("settings.items request");
  const ids: unknown[] = body.ids;
  if (ids.length === 0) invalid("settings.items request");
  if (ids.length > SETTINGS_BATCH_MAX) settingsFailure("settings_too_large");
  if (!ids.every(isSettingId) || new Set(ids).size !== ids.length)
    invalid("setting id");
  return ids;
}

const SETTINGS_WRITE_MODES = new Set<unknown>(["initialize", "replace"]);

/**
 * `settings.write {events, mode?}`: at most 512 events on distinct setting
 * paths (never `@profile`), no revision, upserts only with `replace`, each
 * value within its bounds.
 */
export function decodeSettingsWrite(payload: Payload): {
  events: SettingsWriteEvent[];
  mode?: SettingsWriteMode;
} {
  const body = settingsBody(payload, "settings.write request");
  if (
    Object.keys(body).some((key) => key !== "events" && key !== "mode") ||
    !Array.isArray(body.events) ||
    (Object.hasOwn(body, "mode") && !SETTINGS_WRITE_MODES.has(body.mode))
  )
    invalid("settings.write request");
  const mode = body.mode as SettingsWriteMode | undefined;
  const raw: unknown[] = body.events;
  if (raw.length > SETTINGS_BATCH_MAX) settingsFailure("settings_too_large");
  const seen = new Set<string>();
  const events = raw.map((value): SettingsWriteEvent => {
    const event = record(value);
    if (!event || !isSettingPath(event.id) || seen.has(event.id))
      invalid("settings event");
    seen.add(event.id);
    if (event.kind === "delete" && mode !== "replace") {
      if (!exactKeys(event, ["kind", "id"])) invalid("settings event");
      return { kind: "delete", id: event.id };
    }
    if (event.kind !== "upsert" || !exactKeys(event, ["kind", "id", "value"]))
      invalid("settings event");
    if (boundedSettingsValue(event.value) === undefined)
      settingsFailure("settings_too_large");
    return { kind: "upsert", id: event.id, value: event.value };
  });
  return { events, ...(mode === undefined ? {} : { mode }) };
}

/**
 * The events of an edge's settings answer or frame: at most `max`, distinct
 * ids, each value within its bounds, `@profile` only as its metadata upsert.
 */
function decodeSettingsEvents(
  value: unknown,
  max: number,
  upsertsOnly: boolean,
  what: string,
): SettingsEvent[] {
  if (!Array.isArray(value) || value.length > max) malformed(what);
  const seen = new Set<string>();
  return value.map((item: unknown): SettingsEvent => {
    const event = record(item);
    if (
      !event ||
      !isSettingId(event.id) ||
      seen.has(event.id) ||
      !isRevision(event.revision)
    )
      malformed(what);
    seen.add(event.id);
    if (
      event.kind === "delete" &&
      !upsertsOnly &&
      event.id !== SETTINGS_PROFILE_ID &&
      exactKeys(event, ["kind", "id", "revision"])
    )
      return { kind: "delete", id: event.id, revision: event.revision };
    if (
      event.kind !== "upsert" ||
      !exactKeys(event, ["kind", "id", "revision", "value"]) ||
      boundedSettingsValue(event.value) === undefined ||
      (event.id === SETTINGS_PROFILE_ID && !isProfileMetadata(event.value))
    )
      malformed(what);
    return {
      kind: "upsert",
      id: event.id,
      revision: event.revision,
      value: event.value,
    };
  });
}

/** Every live id plus `@profile`. */
const SETTINGS_SNAPSHOT_MAX = SETTINGS_ENTRIES_MAX + 1;
/** A replace's upserts and deletes, plus `@profile`. */
const SETTINGS_FRAME_MAX = 2 * SETTINGS_ENTRIES_MAX + 1;

const isSeq = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0;

export interface SettingsSnapshotAnswer {
  namespace: string;
  seq: number;
  events: SettingsEvent[];
}

export interface SettingsDigestAnswer {
  namespace: string;
  seq: number;
  entries: { id: string; revision: number }[];
}

/** An edge's `settings.subscribe` answer, snapshot or digest as asked. */
export function decodeSettingsSubscribeAnswer(
  payload: Payload,
  digest: false,
): SettingsSnapshotAnswer;
export function decodeSettingsSubscribeAnswer(
  payload: Payload,
  digest: true,
): SettingsDigestAnswer;
export function decodeSettingsSubscribeAnswer(
  payload: Payload,
  digest: boolean,
): SettingsSnapshotAnswer | SettingsDigestAnswer {
  const what = "settings snapshot";
  const answer = record(payload.json);
  if (
    !answer ||
    hasStreams(payload) ||
    !exactKeys(answer, ["namespace", "seq", digest ? "entries" : "events"]) ||
    !isSettingsNamespace(answer.namespace) ||
    !isSeq(answer.seq)
  )
    malformed(what);
  const { namespace, seq } = answer;
  if (!digest)
    return {
      namespace,
      seq,
      events: decodeSettingsEvents(
        answer.events,
        SETTINGS_SNAPSHOT_MAX,
        true,
        what,
      ),
    };
  const entries = answer.entries;
  if (!Array.isArray(entries) || entries.length > SETTINGS_SNAPSHOT_MAX)
    malformed(what);
  const seen = new Set<string>();
  return {
    namespace,
    seq,
    entries: entries.map((item: unknown) => {
      const entry = record(item);
      if (
        !entry ||
        !exactKeys(entry, ["id", "revision"]) ||
        !isSettingId(entry.id) ||
        seen.has(entry.id) ||
        !isRevision(entry.revision)
      )
        malformed(what);
      seen.add(entry.id);
      return { id: entry.id, revision: entry.revision };
    }),
  };
}

/** An edge's `settings.items` answer: upserts only, no `seq`. */
export function decodeSettingsItemsAnswer(payload: Payload): {
  namespace: string;
  events: SettingsEvent[];
} {
  const what = "settings items answer";
  const answer = record(payload.json);
  if (
    !answer ||
    hasStreams(payload) ||
    !exactKeys(answer, ["namespace", "events"]) ||
    !isSettingsNamespace(answer.namespace)
  )
    malformed(what);
  return {
    namespace: answer.namespace,
    events: decodeSettingsEvents(answer.events, SETTINGS_BATCH_MAX, true, what),
  };
}

/** A `settings.events` frame from the edge: at least one event, `seq` ≥ 1. */
export function decodeSettingsEventsFrame(payload: Payload): {
  namespace: string;
  seq: number;
  events: SettingsEvent[];
} {
  const what = "settings.events frame";
  const frame = record(payload.json);
  if (
    !frame ||
    hasStreams(payload) ||
    !exactKeys(frame, ["namespace", "seq", "events"]) ||
    !isSettingsNamespace(frame.namespace) ||
    !isRevision(frame.seq)
  )
    malformed(what);
  const events = decodeSettingsEvents(
    frame.events,
    SETTINGS_FRAME_MAX,
    false,
    what,
  );
  if (events.length === 0) malformed(what);
  return { namespace: frame.namespace, seq: frame.seq, events };
}

/**
 * A box's `settings.write` body (Task-1652): upserts only, checked against the
 * edge's own bounds before sending. A plain write names at least one path; an
 * `initialize` or `replace` may name none. Throws on any write the edge would
 * refuse as malformed or too large.
 */
export function encodeSettingsWriteRequest(
  upserts: readonly { id: string; value: unknown }[],
  mode?: SettingsWriteMode,
): Payload {
  if (
    (mode === undefined && upserts.length === 0) ||
    upserts.length > SETTINGS_BATCH_MAX ||
    (mode !== undefined && !SETTINGS_WRITE_MODES.has(mode))
  )
    throw new Error("settings write out of bounds");
  const seen = new Set<string>();
  for (const { id, value } of upserts) {
    if (!isSettingPath(id) || seen.has(id))
      throw new Error("settings write path refused");
    seen.add(id);
    if (boundedSettingsValue(value) === undefined)
      throw new Error("settings write value out of bounds");
  }
  return encodeClientMessage({
    events: upserts.map(({ id, value }) => ({ kind: "upsert", id, value })),
    ...(mode === undefined ? {} : { mode }),
  });
}

/**
 * An edge's `settings.write` answer: the touched ids' new revisions, deletes
 * and `@profile` included. A `replace` touches up to every old path, every
 * named path and `@profile`, so the bound is a frame's, not a batch's.
 */
export function decodeSettingsWriteAnswer(payload: Payload): {
  revisions: { id: string; revision: number }[];
} {
  const what = "settings write answer";
  const answer = record(payload.json);
  if (
    !answer ||
    hasStreams(payload) ||
    !exactKeys(answer, ["revisions"]) ||
    !Array.isArray(answer.revisions) ||
    answer.revisions.length > SETTINGS_FRAME_MAX
  )
    malformed(what);
  const seen = new Set<string>();
  const revisions = (answer.revisions as unknown[]).map((item) => {
    const entry = record(item);
    if (
      !entry ||
      !exactKeys(entry, ["id", "revision"]) ||
      !isSettingId(entry.id) ||
      seen.has(entry.id) ||
      !isRevision(entry.revision)
    )
      malformed(what);
    seen.add(entry.id);
    return { id: entry.id, revision: entry.revision };
  });
  return { revisions };
}
