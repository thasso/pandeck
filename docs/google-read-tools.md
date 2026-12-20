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
Calendar card calls only, with an allotment of 100 per Meet chain and a reserve
of 50 for Calendar pages. Local chains have no request allotment. Chains stop
starting at 60 seconds and stop running at 90 seconds, or 15 seconds before an
earlier call deadline. The call deadline is 120 seconds on both routes.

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
