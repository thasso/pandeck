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

`google_calendar_list_events` returns at most 4,500 UTF-8 bytes of compact JSON
per successful answer, including in client mode. The shared core fits to 4,244
bytes, leaving 256 bytes for the edge's time zone and the client's render
wording. This is a conservative budget for the Claude MCP limit of 5,000 tokens,
not a proven conversion: it assumes at most one token per byte and room for the
SDK wrapper. Verify both local and client mode on a busy week after deployment
(AC11). The global MCP limit is unchanged.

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

Meet enrichment runs for the returned events and at most one rejected candidate
per successful page. Calendar may fetch one extra Google page without requesting
Meet data to verify that a rejected candidate is the last eligible event. If the
full page then fits without continuation fields, the answer is complete.

Deploy the gateway with or before clients: older gateways still send unbounded
Calendar answers, and older clients do not display the new disclosures.
