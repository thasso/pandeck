// An already-normalized Calendar payload with card fields that L1 must preserve.
// The web markup test uses the literal L0/L1 projections of this fixture.
export const CALENDAR_CARD_GUIDANCE =
  "The UI shows these events in a Calendar card. Do not repeat them; add only conflicts, caveats or context the card does not show. Links and Meet details are in the card; for an event's link or details, call again with render=false and a narrow range.";
export const CALENDAR_CARD_ROW_FIELDS =
  "start,end,title,response,flags (M Meet, N notes or transcript, R recording),attendees";
export const CALENDAR_FIRST_EVENT_CONTINUATION =
  "Showing events 1–1 to stay within the tool output limit. For the next events, call again with exactly the same arguments plus offset=1; if this was a rendered card, keep render:true so the next card follows. Events can repeat or be skipped if the calendar changes between calls.";

export const CALENDAR_CARD_ENVELOPE = {
  calendarSummary: "Synthetic team calendar",
  date: "2026-07-06",
};

export const CALENDAR_CARD_EVENTS = [
  {
    id: "zoom-1",
    title: "Planning on Zoom",
    htmlLink: "https://calendar.google.com/calendar/event?eid=zoom-1",
    markdownLink:
      "[Planning on Zoom](https://calendar.google.com/calendar/event?eid=zoom-1)",
    start: "2026-07-06T08:00:00Z",
    end: "2026-07-06T09:00:00Z",
    localStart: "06.07.2026, 10:00",
    localEnd: "06.07.2026, 11:00",
    duration: "1h",
    durationSeconds: 3600,
    description: "Check the launch plan.",
    selfAttendee: { responseStatus: "accepted" },
    attendees: [
      { email: "guest@example.test", displayName: "Synthetic guest" },
    ],
    meet: {
      meetingUri: "https://zoom.us/j/5550100",
      meetingCode: "not-shown",
      entryPoints: [],
    },
    conferenceLinks: [
      {
        provider: "zoom",
        label: "Zoom",
        uri: "https://zoom.us/j/5550100",
        source: "conferenceData",
      },
      {
        provider: "google-meet",
        label: "Google Meet",
        uri: "https://meet.google.com/syn-thet-icc",
        source: "description",
      },
    ],
    attachments: [
      {
        title: "Calendar notes",
        mimeType: "application/vnd.google-apps.document",
        fileUrl: "https://docs.google.com/document/d/calendar-notes/edit",
        fileId: "calendar-notes",
        iconLink: "https://example.test/icon",
        markdownLink:
          "[Calendar notes](https://docs.google.com/document/d/calendar-notes/edit)",
      },
    ],
    meetRecords: [
      {
        name: "conferenceRecords/synthetic-record",
        participantCount: 1,
        matchReason: "same code",
        startTime: "2026-07-06T08:05:00Z",
        localStart: "06.07.2026, 10:05",
        localEnd: "06.07.2026, 10:45",
        meetingUri: "https://meet.google.com/syn-thet-icc",
        participants: [
          {
            name: "conferenceRecords/synthetic-record/participants/synthetic-participant",
            signedInUser: { user: "users/synthetic" },
            participantSessions: [
              {
                startTime: "2026-07-06T08:05:00Z",
                localStart: "06.07.2026, 10:05",
                localEnd: "06.07.2026, 10:45",
                durationSeconds: 2400,
                duration: "40m",
              },
            ],
          },
        ],
        artifacts: [
          {
            kind: "transcript",
            state: "FILE_GENERATED",
            name: "conferenceRecords/synthetic-record/transcripts/agenda",
            entryCount: 12,
            driveFileId: "transcript-1",
            documentId: "transcript-1",
            localStart: "06.07.2026, 10:06",
            localEnd: "06.07.2026, 10:44",
            webViewLink: "https://docs.google.com/document/d/transcript-1/edit",
            exportUri:
              "https://docs.google.com/document/d/transcript-1/export?format=txt",
            textPreview:
              "Synthetic transcript preview from the launch meeting.",
          },
        ],
      },
    ],
  },
  {
    id: "teams-1",
    title: "Partner sync on Teams",
    htmlLink: "https://calendar.google.com/calendar/event?eid=teams-1",
    description: "Confirm the handoff.",
    meet: { meetingUri: "https://teams.microsoft.com/l/meetup-join/synthetic" },
    conferenceLinks: [
      {
        provider: "teams",
        label: "Microsoft Teams",
        uri: "https://teams.microsoft.com/l/meetup-join/synthetic",
        source: "conferenceData",
      },
    ],
  },
];
