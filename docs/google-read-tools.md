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
