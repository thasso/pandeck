# Google read tools

The edge Google read tools use the server's 30-second default deadline, except
`google_calendar_list_events` and `google_meet_list_records`, which each have a
120-second deadline. Calendar reads may enrich events with Meet data; Meet reads
may fetch participant sessions, calendar matches, artifacts and transcripts. The
longer bounds allow those requested expansions to complete. They do not change
the deadline for Drive search, Drive file reads or Gmail reads.

The MCP request lifecycle is derived from the longest deadline of the visible
tools, with the existing five-second margin. This keeps MCP alive long enough
for the bounded host call to finish; it does not increase any tool's deadline.

## Calendar answer budget

A plain `google_calendar_list_events` answer returns at most 4,500 UTF-8 bytes
of JSON, including the fallback used with older gateways. The shared core fits
to 4,244 bytes, leaving 256 bytes for the edge's time zone and the client's
render wording. This is a conservative budget for the Claude MCP limit of 5,000
tokens, not a proven conversion: it assumes at most one token per byte and room
for the SDK wrapper. Verify both local and client mode on a busy week after
deployment (AC11). The global MCP limit is unchanged.

Render still defaults to full detail. When the answer is too large, Calendar
first removes fields the card does not read (`reducedFields`), then shortens
long descriptions and transcript previews and limits participants where that
saves bytes. The card discloses shortened descriptions and omitted participants.
If the events still do not fit, Calendar returns a page. An oversized first
event can be returned alone with minimal detail (`omittedDetails`). The
displayed calendar name, calendar ID, echoed query and calendar time zone also
have string caps measured after JSON escaping. If even the minimum answer cannot
fit, both routes fail with: “The Calendar answer could not be reduced below the
tool output limit. Narrow the date range or add a query.”

When `nextOffset` is present, repeat the call with that `offset` and every other
argument unchanged, including `render`. The cursor counts raw Google rows,
including filtered rows; event numbers on the card count only eligible events. A
call scans up to 500 new rows after skipping to the cursor. An empty page can
still continue. `omittedEventCount` counts eligible rows already fetched beyond
the returned events; `moreBeyondFetched` means there may be more on Google.
Offsets range from 0 to 2,000. At `scanLimitReached` there is no cursor: narrow
the range or add a query. Calendar changes and a different Google tie order for
events that start at the same time can cause skips or repeats between calls.

For reads outside card mode, Meet enrichment runs for the returned events and at
most one rejected candidate per successful page. Calendar may fetch one extra
Google page without requesting Meet data to verify that a rejected candidate is
the last eligible event. If the full page then fits without continuation fields,
the answer is complete.

## Event descriptions

Calendar event descriptions and Meet calendar-match descriptions are plain text
from the shared HTML scanner in `googleAttachmentRead.ts`, the one Gmail uses.
They are at most 4,000 and 2,000 UTF-16 units; a decoded character entity can
end one unit past that. `…` is appended when the text is cut or markup is left
unterminated. The whole description is scanned. The Calendar byte fitter may
shorten a description further (`descriptionShortened`).

## Calendar card mode

With `render: true`, one call returns a Calendar card and a separate model
digest. `maxResults` defaults to 100. The card fits to 200,000 UTF-8 bytes; the
digest fits to 4,244 before the edge adds `timeZone`. Both contain the same
events, use the same cursor, and must fit before another event is admitted. The
card keeps the existing page and continuation copy. For a tool call with
`render: false`, ask for a narrow range to get the details as text.

The digest groups compact rows by local date. Its `rowFields` is
`start,end,title,response,flags (M Meet, N notes or transcript, R recording),attendees`.
`N` follows the card's notes rule: a Calendar attachment named like notes (or
with a notes-like MIME type), or a Meet artifact other than a recording. The
digest guidance is:

> The UI shows these events in a Calendar card. Do not repeat them; add only
> conflicts, caveats or context the card does not show. Links and Meet details
> are in the card; for an event's link or details, call again with render=false
> and a narrow range.

Card mode keeps a four-event window from the next eligible event and runs at
most four Meet chains together. It does not fetch another page just to fill the
window. At most four enrichments can belong to events outside the returned page;
all chains settle before the page returns. The edge allows 600 requests for
Calendar card calls only. Meet chains draw from that pool one request at a time,
with nothing reserved up front. A chain may send a request only if 50 requests
remain after it for Calendar pages, plus 30 for each older chain still running.
The 30 of headroom covers the heaviest chain of the live busy week (28
requests), so younger chains cannot drain what the head chain still needs. Each
chain has a ceiling of 100 requests. An event without a Meet code starts no
chain. Local chains have no request ceiling or floor. Chains stop starting at 60
seconds and stop running at 90 seconds, or 15 seconds before an earlier call
deadline. The call deadline is 120 seconds on both routes.

A terminal enrichment error on the edge fails the call even on a discarded row.
A call abort never returns a page. An event whose enrichment stops on a local
budget ends the page before that event, except if it is the first event. The
first stays on the page with no Meet records and the note
`Meet details didn't load`. Its Calendar attachments stay available subject to
the same card size budget.

The edge requires both Calendar and Meet access for a card call, even if the
request omits or disables the Meet flags. Client mode uses card mode only when
the edge supports gateway-client 1.21; older edges keep their text-backed card
paging. Deploy both sides to use card mode in client mode. The edge's `/mcp`
route never uses card mode.

### Card page log line

Each published card page logs exactly one line with the `[tools]` prefix. On the
edge, the tool host writes it to the gateway journal directly after the call's
`tool google_calendar_list_events … ok <ms>` line. Locally, it goes to the
server log. A call that fails, is cancelled, times out or is over the card cap
logs no line. The line carries only enums and integers. It never contains event
text, ids, emails, names, links, calendar names or input strings.

```
calendar card end=<end> first_meet=<none|meet cause> events=<n> offset=<n> next_offset=<n|none> requests=<n> cap=<n|unlimited> meet_requests=<n> max_chain_requests=<n> chains_started=<n> chains_completed=<n> chains_stopped=<n> chains_failed=<n> chains_discarded=<n> peak_chains=<n> elapsed_ms=<n> digest_bytes=<n> card_bytes=<n>
```

`end` names the branch that published the page:

- `end_of_range`: every event in the range is on the page, including after the
  one-page lookahead.
- `scan_limit`: the 500-row scan bound.
- `max_results`: `maxResults` events are admitted.
- `card_floor`: the first event fits only as a floor row, so the page ends
  before the next event's Meet outcome.
- `digest_fit`, `card_fit` and `card_and_digest_fit`: the next event fails the
  digest fit, the card fit, or both.
- `meet_start_budget`, `meet_cutoff`, `request_reservation` and
  `meet_chain_allotment`: an event after the first has no Meet details, and the
  value names the cause. These are the 60-second start budget, the cutoff (a
  refused start or a stopped chain), the edge request pool reaching its floor (a
  refused start or a running chain stopped before its next request), and the
  chain's 100-request ceiling. Local reads never report the last two.
- `meet_closed`: this should never appear, because a close, fatal error or abort
  never publishes a page. If it is logged, treat it as a bug.

`first_meet` reports D16, where the first event stays on the page without Meet
details. It uses the same Meet cause values, or `none` when the first event has
Meet details. `events`, `offset` and `next_offset` describe the published page.
`next_offset` is `none` when the page is complete or at `scanLimitReached`.

`requests` counts the Google API requests of the whole call: Calendar pages,
Meet chains and, on the edge, the Calendar timezone read when one is made. It
excludes the token refresh and the vault read. On the edge, `cap` is 600.
Locally, it is `unlimited`, and counting does not change the local chains'
unbounded budget. `meet_requests` is the total sent by Meet chains.
`max_chain_requests` is the most that any one chain sent.

The `chains_*` fields count only events with a Meet lookup. An event without a
Meet code starts no chain and is not counted. Every started chain counts once,
as `chains_completed` (enriched), `chains_stopped` (ceiling, pool floor, cutoff
or close) or `chains_failed` (a non-terminal error on a row the page did not
use). `chains_stopped` is an aggregate, including discarded chains closed after
the page ended, so it does not tell which branch ended the page.
`chains_discarded` overlaps those three. It counts started chains whose event is
not on the page, including the chain that ended the page. `peak_chains` is the
largest number of chains running at the same time.

`elapsed_ms` is the card core's time from its start through the close of the
last chain, on the same clock as the Meet budgets. The whole call's time is on
the adjacent `tool … ok` line. `digest_bytes` and `card_bytes` are the UTF-8
sizes of the published digest text and card payload, including the edge's
`timeZone`.

## Internal Gmail Watch reads

`gmailWatchRead.ts` reads one Gmail thread's metadata for a Watch. It is not an
agent tool, and it shares nothing with `google_gmail_read`'s previews,
summaries, attachments or response validator. The only thread request is
`GET https://gmail.googleapis.com/gmail/v1/users/me/threads/<id>?format=metadata`
with one header selector: `metadataHeaders=From` for a sender-filtered check,
otherwise `metadataHeaders=Date`, which only stops Gmail from returning every
header. Date is discarded and never compared. No Subject, body or attachment is
requested. Thread and message IDs match `^[A-Za-z0-9_-]{1,128}$`.

The read requires HTTP 200 with no redirect from the fixed origin, and streams
the body with a 2 MiB decoded limit (16 KiB for the profile), cancellation and
deadline through the last byte. Unused and error bodies are cancelled. Errors
map to fixed codes and messages without Google's text: 429, and a 403 whose
reason is a rate or quota limit, become `rate_limited` with a `Retry-After` of
1–3,600 seconds when Google sends a valid one; 401 is `rejected`; 400 and 404
are `not_found`; a scope 403 is `scope`. Retained data is checked for a
credential echo.

The answer must have the exact thread ID, no `nextPageToken`, and 1–1,000
messages with distinct valid IDs; a message's `threadId`, when present, must
agree. Missing or empty `labelIds` means no labels. Gmail's label vocabulary is
open, so any label ID counts, except an empty, padded, blank or overlong one or
one with a control character. Such a label, a broken label, header or payload
structure, a duplicate, a mismatch or more than 1,000 messages fails the whole
read; a partial prefix is never used. The result is each message ID with a
qualifying flag. A message labelled `DRAFT`, `SENT`, `SPAM` or `TRASH` never
qualifies. `INBOX`, unread state and reply headers do not matter, so an archived
reply qualifies. A thread read sees the messages visible now, not removed ones.

A sender filter is one ASCII dot-atom address: one `@`, at most 64 local and 254
total characters, at least two nonempty DNS labels. Outer ASCII spaces are
trimmed in one pass from each end, a control character is refused before
trimming, and comparison is ASCII case-insensitive with dots and plus tags kept.
There is no alias expansion. With a filter, a message qualifies only when it has
exactly one case-insensitive `From` header that is a bare address or one
trailing angle address after an optional plain or quoted display name, and that
address equals the filter. Lists, extra mailboxes, trailing text, nested angles
and controls do not qualify. This is a match rule, not sender authentication.
Raw headers are never stored or sent.

Every operation proves the mailbox again. Locally, Pandeck requires Google
enabled, a configured OAuth client and an actually granted Gmail readonly or
modify scope, refreshes the access token if needed, reads
`/gmail/v1/users/me/profile` with the same bearer as the thread, and pins a
domain-separated SHA-256 digest of the OAuth client ID, refresh grant and
profile address. The cached account email is never proof. While an operation
runs, its bearer must stay the live access token with the same unexpired
deadline at each dispatch and at acceptance; otherwise it answers `unavailable`
and sends nothing more. An ordinary refresh of the same grant, or a later
expiry, keeps completed results current. A refresh that changes Gmail access,
and any other Google settings write, a disconnect and restore included, makes
earlier results stale, even if Gmail access returns later. In client mode the
[gateway](workers.md) answers `gmail.watch` from the registry user's vault view
and pins a digest of the OIDC subject; no local credential is read. The digest
is an equality check, never a credential, and stays private. A replaced grant or
changed mailbox answers `identity_changed`.

[Gmail thread reply Watches](watches.md#gmail-thread-replies) are the only
caller, through `watches/watchGmail.ts`. Setup and the approval of a create
prove the account and read the thread without `From`; checks read with the saved
sender, if any; delivery and resume only prove the saved binding and never read
the thread. Every operation passes the saved binding as `expected`, so another
account fails instead of being adopted, and a transient `identity_changed` or
`unavailable` keeps the Watch's progress for the next scheduled try. A
`rate_limited` answer holds every Gmail Watch read for that binding until its
cooldown ends.
