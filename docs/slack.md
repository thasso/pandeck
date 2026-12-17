# Slack integration

## App configuration

The Pandeck Slack app uses OAuth for personal and bot credentials and outbound
Socket Mode for private interactions. It requires no public Slack event
endpoint, so a Tailscale-only deployment remains private.

Socket Mode, and with it the message-shortcut intake and the private Assistant
conversation below, is **off by default**. `ASSISTANT_SLACK_SOCKET_MODE=1` opts
an instance in; gateway client mode (`ASSISTANT_GATEWAY_RELAY`) keeps it off
even then. The app is single-tenant (one app token, one pinned workspace and
user, one connection per app, a bot token the gateway vault does not hold), so
it does not fit a multi-user gateway deployment until it is redesigned around
the gateway. Off, `config.ts` resolves the app-level token empty and the Socket
Mode client reports `disabled`. The OAuth sign-in, the Web API read tools and
the connection test do not depend on it. Settings carry it as the read-only
`slack.socketMode`, and **Settings → Task intake agent** shows a notice while it
is off, since only the shortcut feeds that agent.

## Personal Web API tools

Documented Slack reads use only the connected personal user OAuth token, through
separate capabilities for message search, one-conversation history, one thread,
and personal unread aggregation. A single unread call enumerates bounded
accessible public/private channels, DMs, and group DMs; reads messages after
each user-specific `last_read`; labels DMs/MPIMs; and supports
conversation/person filters plus global/per-conversation limits. Missing markers
are returned as uncertainty rather than zero unread. Optional unread-thread
expansion is explicitly best-effort because Slack exposes no global personal
thread-read marker, so replies on older roots can be absent.

Search hits can opt into bounded thread and nearby-channel expansion; reply hits
include their bounded root/thread context. Focused thread reads require the root
timestamp exposed as `threadTs` by search/conversation results and paginate
within configured limits. Conversation reads accept IDs, channel names, or an
unambiguous person name for a DM; MPIMs are labeled by participants. User
discovery matches normalized username, display name, real name, and—only when
`users:read.email` was granted—email. Duplicate names and deleted-only matches
return bounded candidates instead of guessing. Message output resolves authors
plus user, channel, and user-group references to readable names while retaining
stable Slack IDs in structured fields. Workspace-and-token-scoped metadata
caches expire after five minutes.

Message results also preserve bounded Block Kit links, legacy attachment
metadata, and file ids/metadata without exposing Slack private download URLs.
The focused `slack_file_read` capability accepts one returned file id plus
optional originating conversation/message/thread metadata. It uses `files.info`
and authenticated private downloads with the personal user token, manual bounded
redirects restricted to Slack-owned file hosts, a 15-second timeout, a 20 MiB
hard download ceiling (10 MiB default), and a 100,000-character hard extraction
ceiling (20,000 default). A file whose declared or served MIME type is text-like
is decoded inline (`content`); PDFs, images and other binaries are downloaded
and staged as a session attachment (`saved_attachment`). External, deleted and
permission-restricted files return metadata or a status only. The shared core is
`slackFileRead.ts`. Authorization headers and private/signed URLs are never
included in results or errors.

Every result identifies the personal OAuth identity boundary and preserves real
message permalinks. These tools receive only personal user credentials, never
bot credentials. Integration enable changes push MCP `tools/list_changed`, so
live pi and Claude sessions reconcile their active tool lists without
restarting.

In gateway client mode (Task-1455, `docs/workers.md` "Client mode") the agents'
Slack tools are the gateway's: the catalog's `gateway-slack` group, gated by
`gatewaySlack` (the gateway is connected and Slack is `enabled`), replaces the
local group. The gateway offers `slack_search`, `slack_conversation_read`,
`slack_thread_read` and `slack_unread`, run with the Slack account the user
connected with "Sign in with Slack" on the gateway's page or, on a gateway
configured with `slack.userTokens` (Task-1620), with the Slack user token
(`xoxp-`) the user pasted there. The gateway checks a pasted token with
`auth.test` before keeping it, never rotates it, and offers no sign-in beside
it; it stays valid at Slack until the user revokes it there. The gateway also
offers `slack_file_read` (Task-1614) on the client link only, never on its
`/mcp` endpoint: the edge runs the local tool's core with that token and answers
the local results, a binary as a gateway file answer that Pandeck stages as the
session attachment the local tool saves (`saved_attachment`, source `slack`).
Client-mode exception: an inline answer over the gateway's 60,000-character
answer budget keeps the longest prefix of `content` that fits, ending in "…",
with `contentTruncated: true`; with no `content` to cut it fails as too large.
The edge withholds the whole answer, never redacting it, when the token or its
JSON-escaped form appears anywhere in it, file bytes included ("The gateway
withheld this Slack file: its content contains the gateway's own Slack
credential."). The gateway transfers one file at a time ("Gateway file tools" in
`docs/workers.md`). Settings → Slack then shows a client-mode panel: the "Use
Slack" toggle without a local sign-in or connection badge, and the gateway's
Slack connection (Task-1464). Opening the panel, and each toggle, checks it
(`integrations.status` for `slack`, `gateway-client/1.14`, no Slack API call)
and shows the workspace's name, that it is not connected, or why it cannot be
used, pointing at "your gateway's page" in plain text; only the newest check
settles the line, a failed one keeps the last answer beside its reason, and one
whose reply the socket lost is re-run when the socket comes back. The connection
test answers "Slack is disabled." while off and, while on, "Slack is connected
on your gateway." or "Slack is not connected on your gateway." Old local Slack
tokens stay stored and unread by the agent tools. Socket Mode, the
message-shortcut intake and the Slack Assistant conversation are off in client
mode (see "App configuration").

## Internal Slack Watch reads

The server adapter in `watches/watchSlack.ts` reads Slack threads by
conversation ID and exact root timestamp. This is a read path for
[Watches](watches.md#slack-thread-replies), not a Slack send or an agent tool.
Creating a Watch reads only the exact root to prove it exists. Local reads use
the active personal user token and verify its workspace and user with
`auth.test`, including configured workspace pins. In client mode the
[gateway](workers.md) uses the calling registry user's current Slack OAuth or
pasted personal token, only if `slack_thread_read` is allowed for Pandeck. Both
modes require Slack enabled. Neither uses a bot or falls back to another
credential source. A saved binding names the team, user and credential source,
not the token. Rotation for the same binding can work on a fresh check;
connection changes invalidate results already in flight if detected.

The adapter verifies a new root separately. For a previously verified root it
can read one page at a time in a fixed `(after, through]` timestamp window,
using Slack's six fractional digits without converting timestamps to numbers.
Pages can omit the root; this does not verify a new root. Follow a fresh Slack
cursor even if the page has no replies after the watermark. Overlapping pages
can repeat already observed timestamps without adding matches. The event time is
the original reply timestamp, whether or not Slack marks it edited. An edit
notice is not a reply. A scan is complete only on an explicit final page.
Missing or repeated continuation, malformed rows, limits and transport failures
leave the scan incomplete. Only a complete scan can advance a saved watermark,
and only to an observed timestamp, never to the query's clock-based upper bound.
If a narrower retry finishes empty, the next check tries the full current window
without skipping that prefix. If it cannot finish, the following check returns
to the planned narrower search. The fallback upper bound survives restart; the
poller rebuilds any further search bounds from fresh Slack reads. Slack
pagination is not a snapshot. A reply that becomes visible at or behind a saved
watermark will not be replayed. No raw message bodies are returned by paging. An
exact reply excerpt is at most 2,000 characters of transient text with links and
references removed, no blocks, attachments or file URLs.

Each request makes one bounded upstream attempt with no retry. There are up to
four active reads per app or edge client, a 15-second deadline per request, a
512 KiB Slack body limit, up to 15 rows per page and 64 pages per scan. HTTP 429
retains a numeric `Retry-After` of 1–3,600 seconds for the caller. The Watch app
uses five minutes when no valid delay is available, including Slack JSON
`ratelimited` errors. It records the longest active cooldown for that team, user
and credential source in SQLite. The same quota row retains the lane spacing
times for [Watch reopening order](watches.md#slack-thread-replies). The app
purges expired quota records and stores no credentials, bodies or Slack paging
cursors. The gate is for Watch `conversations.replies` calls, not `auth.test`,
Jira or other Slack tools. An older gateway refuses this adapter without sending
a read or trying the local credentials.

## OAuth and Socket Mode setup

Configure the Slack app with:

- **OAuth redirect URL:** `<public assistant origin>/api/slack/oauth/callback`.
- **OAuth scopes:** grant at least the `DEFAULTS.slack.userScopes` and
  `botScopes` lists in `app/server/src/config.ts`; a deployment config overrides
  `slack.userScopes`/`slack.botScopes` only to match an app that grants a
  different set. The server sends bot scopes through `scope` and personal scopes
  through `user_scope`.
- **OAuth app credentials:** keep the nonsecret client id in `slack.clientId` or
  `ASSISTANT_SLACK_CLIENT_ID`. Supply the client secret only through
  `ASSISTANT_SLACK_CLIENT_SECRET`.
- **Socket Mode:** enabled, using the app-level token supplied only through
  `ASSISTANT_SLACK_APP_TOKEN`, on the one instance that also sets
  `ASSISTANT_SLACK_SOCKET_MODE=1` and is not in gateway client mode.
- **Interactivity:** enabled; no Request URL is required when Socket Mode is
  enabled.
- **Message shortcut:**
  - Name: `Create task in Pandeck`
  - Callback ID: `personal_assistant_create_task`
  - Location: Messages
- **Event subscription:** `message.im` for private bot conversations.
- **App Home:** Messages tab enabled for private bot conversations.

Exactly one instance of this deployment may hold a Socket Mode connection for
the app: Slack load-balances each event across all open connections, so a second
connected instance silently receives a share of the real DMs and shortcuts, into
its own DATA_DIR. Socket Mode is opt-in for that reason (see "App
configuration"). `ASSISTANT_SLACK_APP_DISABLED=1` is the stronger kill switch
for an instance that must not be that one: `config.ts` resolves the captured app
token, client id, and client secret to the empty string, so the client reports
`disabled` and never calls `apps.connections.open`. PR previews set it
regardless of their preview-only environment files (see `docs/deployment.md`);
user/bot OAuth tokens under `DATA_DIR` are untouched, so the Web API read tools
above still work there.

OAuth scopes and the pinned workspace/team are owned by `config/app.json` and
`app/server/src/slackSettings.ts`. The end-user browser receives only enablement
and connection booleans—not scopes, workspace/user IDs, redirect details, or
credentials. Existing authorization is checked automatically when Settings
opens; recovery is sign out, then sign in again. OAuth state is ten-minute,
single-use state consumed before token exchange.

## Private message-shortcut intake

`app/server/src/slackShortcutIntake.ts` consumes authorized `message_action`
envelopes from `slackSocketMode.ts`. Socket Mode acknowledges envelopes before
any intake work.

Intake behavior:

1. Reject shortcuts not sent by the connected user in the configured workspace.
2. Persist a minimal Task before remote enrichment, using a deterministic Slack
   archive URL as its source link and attaching the active project selected in
   **Settings → Task intake agent**, when configured.
3. Fetch the selected message, bounded thread/nearby context, permalink,
   conversation name, and user display names with personal user OAuth. Socket
   envelopes are capped at 1 MB; intake Web API responses are streamed with a 1
   MB limit and 15-second timeout; message text, attachment collections, private
   feedback blocks, and generated Task context are bounded before persistence.
4. Run the configurable Task Intake Agent over that bounded context. It can
   perform up to ten targeted read-only research calls through enabled Personal
   Assistant integrations (for example Slack, Gmail, Drive, Calendar, Jira,
   project registry, Tasks, and Knowledge Base); native file/shell tools and
   every mutation tool remain unavailable. All retrieved content is treated as
   untrusted source material.
5. Strictly validate its `{ title, description }` JSON output. Descriptions
   begin with `## Action`, add Context/Details/Open questions only when useful,
   and omit source metadata already stored by the app. Update the Task with the
   curated title/description and source link. If Slack context, research, or
   curation fails, retain the Task and a durable retry marker; using the
   shortcut again retries the complete enrichment flow.
6. Immediately after the minimal Task is persisted, open the invoking user's
   private Pandeck App DM and post a styled “Task accepted” progress message.
   Update that same message with the curated Task title or a retryable failure,
   plus links to the permanent PA Task route and original Slack message. If that
   Slack message already has a completed intake Task, post a fresh linked “Task
   already exists” message in the App DM. Interaction-response and ephemeral
   delivery remain fallback-only; never post a reaction or visible message in a
   shared channel.

The optional automatic project is resolved against the current project registry
for each new intake. A missing or archived configured project is skipped rather
than blocking Task persistence. The source link identifies the Slack message by
channel and timestamp. Its metadata title uses a human conversation label such
as `#product`, `DM with Burcin Aksay`, or `group DM with …`; the curator is told
not to duplicate that link/label in the Task description. Repeated envelope
delivery or repeated shortcut use reuses the existing Task. Task Intake Agent
provider, model, thinking level, and additive style instructions are configured
in **Settings → Task intake agent**. If context loading or curation fails, the
minimal/context-enriched Task remains marked as pending; using the shortcut
again retries enrichment.

Task writes push an authoritative active Task list to every connected web
client, and each fresh web connection receives the current list so browser tabs
and installed PWAs converge instead of retaining separate cached lists.

Message bodies and interaction response URLs are not written to server logs.
Logs contain only redacted receipt/result metadata. Interaction response URLs
are accepted only on Slack's HTTPS hooks host; malformed, oversized,
wrong-workspace, wrong-user, and duplicate envelopes fail closed.

## Private Assistant conversation

Authorized `message.im` events are consumed by `slackAssistantChat.ts` and
de-duplicated by workspace/channel/message timestamp before entering the
permanent Assistant's durable FIFO queue. Bot messages, message subtypes, empty
messages, and other users are ignored.

The bot immediately posts `Working on it…`, or a queued notice when another turn
is active. Queue completion converts common model Markdown to Slack `mrkdwn` and
updates that same private bot message with the answer; failures replace it with
retry guidance. `chat.update` is not tied to a short-lived interaction response
URL, so long-running turns do not expire, and transient final-update failures
are retried with backoff. A failed placeholder post never loses the queued user
request. Slack does not expose a supported Web API for making a bot emit the
native “is typing” indicator, so the private placeholder is the durable progress
signal. Slack and web therefore share one singleton conversation and strictly
ordered turns.
