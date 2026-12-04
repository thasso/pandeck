/**
 * Literal expectations for the local Google read tools (Task-1574 AC7),
 * captured once from the code before the Google read core was extracted
 * (base 4639178a8646), with the fixtures in `googleReadFixtures.ts` and the
 * zone Europe/Berlin. Each `X` is the exact result text (`content[0].text`,
 * or the preview object as `JSON.stringify(value, null, 2)`) or the exact
 * thrown message; each `X_REQUESTS` is the requested URLs, one per line.
 * NEVER edit these to make a later change pass: a difference is a change
 * in the local tools' behavior.
 */

// google_calendar_list_events

export const CALENDAR_PLAIN = `{
  "calendarId": "primary",
  "calendarSummary": "me@example.com",
  "calendarTimeZone": "Europe/Berlin",
  "date": "2026-07-06",
  "from": "2026-07-05T22:00:00.000Z",
  "to": "2026-07-06T22:00:00.000Z",
  "localFrom": "06.07.2026, 00:00",
  "localTo": "07.07.2026, 00:00",
  "query": null,
  "includeDeclined": true,
  "includeCancelled": false,
  "includeMeetRecords": false,
  "includeMeetArtifacts": false,
  "detailLevel": "compact",
  "renderRequested": false,
  "eventCount": 3,
  "presentationGuidance": "Compact Calendar rows are returned by default. Use localStart/localEnd for user-local times and markdownLink/htmlLink for real links. Calendar presence does not prove attendance; request includeMeetRecords=true or call google_meet_list_records with participantFilter for attendance evidence. Request includeDescriptions/includeMeetArtifacts only when needed.",
  "events": [
    {
      "id": "ev-offsite",
      "title": "Offsite",
      "status": "confirmed",
      "eventType": "default",
      "htmlLink": "https://www.google.com/calendar/event?eid=ev-offsite",
      "markdownLink": "[Offsite](https://www.google.com/calendar/event?eid=ev-offsite)",
      "start": "2026-07-06",
      "end": "2026-07-07",
      "allDay": true,
      "localStart": "2026-07-06",
      "localEnd": "2026-07-07",
      "transparency": "transparent",
      "attendeeSummary": {
        "total": 0,
        "accepted": 0,
        "declined": 0,
        "tentative": 0,
        "needsAction": 0,
        "unknown": 0
      }
    },
    {
      "id": "ev-planning",
      "title": "Team planning",
      "status": "confirmed",
      "eventType": "default",
      "htmlLink": "https://www.google.com/calendar/event?eid=ev-planning",
      "markdownLink": "[Team planning](https://www.google.com/calendar/event?eid=ev-planning)",
      "location": "Room 4",
      "start": "2026-07-06T10:00:00+02:00",
      "end": "2026-07-06T11:00:00+02:00",
      "allDay": false,
      "localStart": "06.07.2026, 10:00",
      "localEnd": "06.07.2026, 11:00",
      "durationSeconds": 3600,
      "duration": "1h",
      "transparency": "opaque",
      "organizer": {
        "email": "ada@example.com",
        "displayName": "Ada Example",
        "self": false
      },
      "selfAttendee": {
        "responseStatus": "accepted",
        "optional": false
      },
      "attendeeSummary": {
        "total": 3,
        "accepted": 2,
        "declined": 0,
        "tentative": 1,
        "needsAction": 0,
        "unknown": 0
      },
      "meet": {
        "meetingCode": "abc-defg-hij",
        "meetingUri": "https://meet.google.com/abc-defg-hij",
        "solutionName": "Google Meet"
      },
      "conferenceLinks": [
        {
          "provider": "google-meet",
          "label": "Google Meet",
          "uri": "https://meet.google.com/abc-defg-hij",
          "source": "conferenceData"
        }
      ],
      "attachments": [
        {
          "fileId": "doc-1",
          "title": "Planning notes",
          "mimeType": "application/vnd.google-apps.document",
          "fileUrl": "https://docs.google.com/document/d/doc-1/edit",
          "markdownLink": "[Planning notes](https://docs.google.com/document/d/doc-1/edit)"
        }
      ]
    },
    {
      "id": "ev-vendor",
      "title": "Vendor call",
      "status": "confirmed",
      "eventType": "default",
      "htmlLink": "https://www.google.com/calendar/event?eid=ev-vendor",
      "markdownLink": "[Vendor call](https://www.google.com/calendar/event?eid=ev-vendor)",
      "start": "2026-07-06T15:00:00+02:00",
      "end": "2026-07-06T15:30:00+02:00",
      "allDay": false,
      "localStart": "06.07.2026, 15:00",
      "localEnd": "06.07.2026, 15:30",
      "durationSeconds": 1800,
      "duration": "30m",
      "transparency": "opaque",
      "selfAttendee": {
        "responseStatus": "declined",
        "optional": false
      },
      "attendeeSummary": {
        "total": 1,
        "accepted": 0,
        "declined": 1,
        "tentative": 0,
        "needsAction": 0,
        "unknown": 0
      },
      "meet": {
        "meetingCode": "xyz-abcd-efg",
        "meetingUri": "https://meet.google.com/xyz-abcd-efg"
      },
      "conferenceLinks": [
        {
          "provider": "google-meet",
          "label": "Google Meet",
          "uri": "https://meet.google.com/xyz-abcd-efg",
          "source": "conferenceData"
        }
      ]
    }
  ]
}`;

export const CALENDAR_PLAIN_REQUESTS = `https://www.googleapis.com/calendar/v3/calendars/primary/events?timeMin=2026-07-05T22%3A00%3A00.000Z&timeMax=2026-07-06T22%3A00%3A00.000Z&singleEvents=true&orderBy=startTime&maxResults=25&showDeleted=false&conferenceDataVersion=1&supportsAttachments=true
https://www.googleapis.com/calendar/v3/calendars/primary/events?timeMin=2026-07-05T22%3A00%3A00.000Z&timeMax=2026-07-06T22%3A00%3A00.000Z&singleEvents=true&orderBy=startTime&maxResults=23&showDeleted=false&conferenceDataVersion=1&supportsAttachments=true&pageToken=cal-page-2`;

export const CALENDAR_RENDER = `{
  "calendarId": "primary",
  "calendarSummary": "me@example.com",
  "calendarTimeZone": "Europe/Berlin",
  "date": "2026-07-06",
  "from": "2026-07-05T22:00:00.000Z",
  "to": "2026-07-06T22:00:00.000Z",
  "localFrom": "06.07.2026, 00:00",
  "localTo": "07.07.2026, 00:00",
  "query": null,
  "includeDeclined": true,
  "includeCancelled": false,
  "includeMeetRecords": true,
  "includeMeetArtifacts": true,
  "detailLevel": "full",
  "renderRequested": true,
  "eventCount": 3,
  "presentationGuidance": "The UI will render these events as a rich Calendar card. Do not duplicate the full event list in text; only add concise context not already visible in the card, such as conflicts, caveats, missing attendance evidence, or available Meet artifacts. Never use placeholder links like [title](...).",
  "events": [
    {
      "id": "ev-offsite",
      "iCalUID": null,
      "status": "confirmed",
      "eventType": "default",
      "title": "Offsite",
      "htmlLink": "https://www.google.com/calendar/event?eid=ev-offsite",
      "markdownLink": "[Offsite](https://www.google.com/calendar/event?eid=ev-offsite)",
      "location": null,
      "description": "",
      "start": "2026-07-06",
      "end": "2026-07-07",
      "allDay": true,
      "localStart": "2026-07-06",
      "localEnd": "2026-07-07",
      "startTimeZone": null,
      "endTimeZone": null,
      "durationSeconds": null,
      "duration": null,
      "transparency": "transparent",
      "visibility": "default",
      "creator": null,
      "organizer": null,
      "selfAttendee": null,
      "attendees": [],
      "attendeeSummary": {
        "total": 0,
        "accepted": 0,
        "declined": 0,
        "tentative": 0,
        "needsAction": 0,
        "unknown": 0
      },
      "recurrence": [],
      "recurringEventId": null,
      "originalStartTime": null,
      "created": null,
      "updated": null,
      "meet": {
        "conferenceId": null,
        "solutionName": null,
        "solutionType": null,
        "hangoutLink": null,
        "meetingUri": null,
        "meetingCode": null,
        "entryPoints": []
      },
      "conferenceLinks": [],
      "attachments": [],
      "meetRecords": []
    },
    {
      "id": "ev-planning",
      "iCalUID": "ev-planning@google.com",
      "status": "confirmed",
      "eventType": "default",
      "title": "Team planning",
      "htmlLink": "https://www.google.com/calendar/event?eid=ev-planning",
      "markdownLink": "[Team planning](https://www.google.com/calendar/event?eid=ev-planning)",
      "location": "Room 4",
      "description": "Agenda: roadmap\\nSecond line",
      "start": "2026-07-06T10:00:00+02:00",
      "end": "2026-07-06T11:00:00+02:00",
      "allDay": false,
      "localStart": "06.07.2026, 10:00",
      "localEnd": "06.07.2026, 11:00",
      "startTimeZone": "Europe/Berlin",
      "endTimeZone": "Europe/Berlin",
      "durationSeconds": 3600,
      "duration": "1h",
      "transparency": "opaque",
      "visibility": "default",
      "creator": {
        "id": null,
        "email": "ada@example.com",
        "displayName": "Ada Example",
        "self": false
      },
      "organizer": {
        "id": null,
        "email": "ada@example.com",
        "displayName": "Ada Example",
        "self": false
      },
      "selfAttendee": {
        "id": null,
        "email": "me@example.com",
        "displayName": null,
        "self": true,
        "optional": false,
        "organizer": false,
        "resource": false,
        "responseStatus": "accepted",
        "comment": null
      },
      "attendees": [
        {
          "id": null,
          "email": "ada@example.com",
          "displayName": "Ada Example",
          "self": false,
          "optional": false,
          "organizer": true,
          "resource": false,
          "responseStatus": "accepted",
          "comment": null
        },
        {
          "id": null,
          "email": "me@example.com",
          "displayName": null,
          "self": true,
          "optional": false,
          "organizer": false,
          "resource": false,
          "responseStatus": "accepted",
          "comment": null
        },
        {
          "id": null,
          "email": "bob@example.com",
          "displayName": "Bob Example",
          "self": false,
          "optional": true,
          "organizer": false,
          "resource": false,
          "responseStatus": "tentative",
          "comment": null
        }
      ],
      "attendeeSummary": {
        "total": 3,
        "accepted": 2,
        "declined": 0,
        "tentative": 1,
        "needsAction": 0,
        "unknown": 0
      },
      "recurrence": [],
      "recurringEventId": null,
      "originalStartTime": null,
      "created": "2026-06-30T09:00:00.000Z",
      "updated": "2026-07-01T10:00:00.000Z",
      "meet": {
        "conferenceId": "abc-defg-hij",
        "solutionName": "Google Meet",
        "solutionType": "hangoutsMeet",
        "hangoutLink": "https://meet.google.com/abc-defg-hij",
        "meetingUri": "https://meet.google.com/abc-defg-hij",
        "meetingCode": "abc-defg-hij",
        "entryPoints": [
          {
            "type": "video",
            "uri": "https://meet.google.com/abc-defg-hij",
            "label": "meet.google.com/abc-defg-hij",
            "meetingCode": "abc-defg-hij",
            "passcode": null,
            "accessCode": null,
            "pin": null
          },
          {
            "type": "phone",
            "uri": "tel:+49-30-0000000",
            "label": "+49 30 0000000",
            "meetingCode": null,
            "passcode": null,
            "accessCode": null,
            "pin": "123456"
          }
        ]
      },
      "conferenceLinks": [
        {
          "provider": "google-meet",
          "label": "Google Meet",
          "uri": "https://meet.google.com/abc-defg-hij",
          "source": "conferenceData"
        }
      ],
      "attachments": [
        {
          "fileId": "doc-1",
          "title": "Planning notes",
          "mimeType": "application/vnd.google-apps.document",
          "fileUrl": "https://docs.google.com/document/d/doc-1/edit",
          "iconLink": "https://example.com/doc.png",
          "markdownLink": "[Planning notes](https://docs.google.com/document/d/doc-1/edit)"
        }
      ],
      "meetRecords": [
        {
          "name": "conferenceRecords/rec-1",
          "meetingCode": "abc-defg-hij",
          "meetingUri": "https://meet.google.com/abc-defg-hij",
          "startTime": "2026-07-06T08:02:00Z",
          "endTime": "2026-07-06T08:55:00Z",
          "localStart": "06.07.2026, 10:02",
          "localEnd": "06.07.2026, 10:55",
          "overlapSeconds": 3180,
          "overlap": "53m",
          "participantCount": 2,
          "participants": [
            {
              "name": "conferenceRecords/rec-1/participants/p-1",
              "displayName": "Ada Example",
              "signedInUser": {
                "user": "users/111",
                "displayName": "Ada Example"
              },
              "participantSessions": [
                {
                  "startTime": "2026-07-06T08:02:00Z",
                  "endTime": "2026-07-06T08:30:00Z",
                  "localStart": "06.07.2026, 10:02",
                  "localEnd": "06.07.2026, 10:30",
                  "durationSeconds": 1680,
                  "duration": "28m"
                },
                {
                  "startTime": "2026-07-06T08:35:00Z",
                  "endTime": "2026-07-06T08:55:00Z",
                  "localStart": "06.07.2026, 10:35",
                  "localEnd": "06.07.2026, 10:55",
                  "durationSeconds": 1200,
                  "duration": "20m"
                }
              ]
            },
            {
              "name": "conferenceRecords/rec-1/participants/p-2",
              "displayName": "Guest Caller",
              "signedInUser": null,
              "participantSessions": [
                {
                  "startTime": "2026-07-06T08:10:00Z",
                  "endTime": "2026-07-06T08:20:00Z",
                  "localStart": "06.07.2026, 10:10",
                  "localEnd": "06.07.2026, 10:20",
                  "durationSeconds": 600,
                  "duration": "10m"
                }
              ]
            }
          ],
          "artifacts": [
            {
              "kind": "transcript",
              "name": "conferenceRecords/rec-1/transcripts/t-1",
              "state": "FILE_GENERATED",
              "startTime": "2026-07-06T08:03:00Z",
              "endTime": "2026-07-06T08:54:00Z",
              "localStart": "06.07.2026, 10:03",
              "localEnd": "06.07.2026, 10:54",
              "driveFileId": "1TranscriptDocId_abcdefghijk",
              "documentId": "1TranscriptDocId_abcdefghijk",
              "webViewLink": "https://docs.google.com/document/d/1TranscriptDocId_abcdefghijk/edit",
              "exportUri": "https://docs.google.com/document/d/1TranscriptDocId_abcdefghijk/export?format=txt",
              "destination": {
                "document": "1TranscriptDocId_abcdefghijk",
                "exportUri": "https://docs.google.com/document/d/1TranscriptDocId_abcdefghijk/export?format=txt"
              },
              "entryCount": null,
              "textPreview": null
            },
            {
              "kind": "recording",
              "name": "conferenceRecords/rec-1/recordings/r-1",
              "state": "FILE_GENERATED",
              "startTime": "2026-07-06T08:02:30Z",
              "endTime": "2026-07-06T08:54:30Z",
              "localStart": "06.07.2026, 10:02",
              "localEnd": "06.07.2026, 10:54",
              "driveFileId": "1RecordingFileId_abcdefghij",
              "documentId": null,
              "webViewLink": "https://drive.google.com/file/d/1RecordingFileId_abcdefghij/view",
              "exportUri": "https://drive.google.com/file/d/1RecordingFileId_abcdefghij/view",
              "destination": {
                "file": "1RecordingFileId_abcdefghij",
                "exportUri": "https://drive.google.com/file/d/1RecordingFileId_abcdefghij/view"
              }
            }
          ],
          "artifactSummary": {
            "total": 2,
            "transcripts": 1,
            "recordings": 1,
            "driveBacked": 2,
            "errors": 0
          },
          "artifactErrors": [],
          "matchReason": "same Meet code and overlapping time"
        }
      ]
    },
    {
      "id": "ev-vendor",
      "iCalUID": null,
      "status": "confirmed",
      "eventType": "default",
      "title": "Vendor call",
      "htmlLink": "https://www.google.com/calendar/event?eid=ev-vendor",
      "markdownLink": "[Vendor call](https://www.google.com/calendar/event?eid=ev-vendor)",
      "location": null,
      "description": "",
      "start": "2026-07-06T15:00:00+02:00",
      "end": "2026-07-06T15:30:00+02:00",
      "allDay": false,
      "localStart": "06.07.2026, 15:00",
      "localEnd": "06.07.2026, 15:30",
      "startTimeZone": null,
      "endTimeZone": null,
      "durationSeconds": 1800,
      "duration": "30m",
      "transparency": "opaque",
      "visibility": "default",
      "creator": null,
      "organizer": null,
      "selfAttendee": {
        "id": null,
        "email": "me@example.com",
        "displayName": null,
        "self": true,
        "optional": false,
        "organizer": false,
        "resource": false,
        "responseStatus": "declined",
        "comment": null
      },
      "attendees": [
        {
          "id": null,
          "email": "me@example.com",
          "displayName": null,
          "self": true,
          "optional": false,
          "organizer": false,
          "resource": false,
          "responseStatus": "declined",
          "comment": null
        }
      ],
      "attendeeSummary": {
        "total": 1,
        "accepted": 0,
        "declined": 1,
        "tentative": 0,
        "needsAction": 0,
        "unknown": 0
      },
      "recurrence": [],
      "recurringEventId": null,
      "originalStartTime": null,
      "created": null,
      "updated": null,
      "meet": {
        "conferenceId": null,
        "solutionName": null,
        "solutionType": null,
        "hangoutLink": "https://meet.google.com/xyz-abcd-efg",
        "meetingUri": "https://meet.google.com/xyz-abcd-efg",
        "meetingCode": "xyz-abcd-efg",
        "entryPoints": []
      },
      "conferenceLinks": [
        {
          "provider": "google-meet",
          "label": "Google Meet",
          "uri": "https://meet.google.com/xyz-abcd-efg",
          "source": "conferenceData"
        }
      ],
      "attachments": [],
      "meetRecords": []
    }
  ]
}`;

export const CALENDAR_RENDER_REQUESTS = `https://www.googleapis.com/calendar/v3/calendars/primary/events?timeMin=2026-07-05T22%3A00%3A00.000Z&timeMax=2026-07-06T22%3A00%3A00.000Z&singleEvents=true&orderBy=startTime&maxResults=25&showDeleted=false&conferenceDataVersion=1&supportsAttachments=true
https://www.googleapis.com/calendar/v3/calendars/primary/events?timeMin=2026-07-05T22%3A00%3A00.000Z&timeMax=2026-07-06T22%3A00%3A00.000Z&singleEvents=true&orderBy=startTime&maxResults=23&showDeleted=false&conferenceDataVersion=1&supportsAttachments=true&pageToken=cal-page-2
https://meet.googleapis.com/v2/conferenceRecords?filter=space.meeting_code+%3D+%22abc-defg-hij%22+AND+start_time+%3E%3D+%222026-07-05T22%3A00%3A00.000Z%22+AND+start_time+%3C+%222026-07-06T22%3A00%3A00.000Z%22&pageSize=100
https://meet.googleapis.com/v2/spaces/space-1
https://meet.googleapis.com/v2/conferenceRecords/rec-1/participants?pageSize=100
https://meet.googleapis.com/v2/conferenceRecords/rec-1/participants?pageSize=100&pageToken=participants-2
https://meet.googleapis.com/v2/conferenceRecords/rec-1/participants/p-1/participantSessions?pageSize=100
https://meet.googleapis.com/v2/conferenceRecords/rec-1/participants/p-2/participantSessions?pageSize=100
https://meet.googleapis.com/v2/conferenceRecords/rec-1/transcripts?pageSize=100
https://meet.googleapis.com/v2/conferenceRecords/rec-1/recordings?pageSize=100
https://meet.googleapis.com/v2/conferenceRecords?filter=space.meeting_code+%3D+%22xyz-abcd-efg%22+AND+start_time+%3E%3D+%222026-07-05T22%3A00%3A00.000Z%22+AND+start_time+%3C+%222026-07-06T22%3A00%3A00.000Z%22&pageSize=100`;

export const CALENDAR_ENRICHMENT_FAILURE = `{
  "calendarId": "primary",
  "calendarSummary": "me@example.com",
  "calendarTimeZone": "Europe/Berlin",
  "date": "2026-07-06",
  "from": "2026-07-05T22:00:00.000Z",
  "to": "2026-07-06T22:00:00.000Z",
  "localFrom": "06.07.2026, 00:00",
  "localTo": "07.07.2026, 00:00",
  "query": null,
  "includeDeclined": true,
  "includeCancelled": false,
  "includeMeetRecords": true,
  "includeMeetArtifacts": true,
  "detailLevel": "compact",
  "renderRequested": false,
  "eventCount": 3,
  "presentationGuidance": "Compact Calendar rows are returned by default. Use localStart/localEnd for user-local times and markdownLink/htmlLink for real links. Calendar presence does not prove attendance; request includeMeetRecords=true or call google_meet_list_records with participantFilter for attendance evidence. Request includeDescriptions/includeMeetArtifacts only when needed.",
  "events": [
    {
      "id": "ev-offsite",
      "title": "Offsite",
      "status": "confirmed",
      "eventType": "default",
      "htmlLink": "https://www.google.com/calendar/event?eid=ev-offsite",
      "markdownLink": "[Offsite](https://www.google.com/calendar/event?eid=ev-offsite)",
      "start": "2026-07-06",
      "end": "2026-07-07",
      "allDay": true,
      "localStart": "2026-07-06",
      "localEnd": "2026-07-07",
      "transparency": "transparent",
      "attendeeSummary": {
        "total": 0,
        "accepted": 0,
        "declined": 0,
        "tentative": 0,
        "needsAction": 0,
        "unknown": 0
      }
    },
    {
      "id": "ev-planning",
      "title": "Team planning",
      "status": "confirmed",
      "eventType": "default",
      "htmlLink": "https://www.google.com/calendar/event?eid=ev-planning",
      "markdownLink": "[Team planning](https://www.google.com/calendar/event?eid=ev-planning)",
      "location": "Room 4",
      "start": "2026-07-06T10:00:00+02:00",
      "end": "2026-07-06T11:00:00+02:00",
      "allDay": false,
      "localStart": "06.07.2026, 10:00",
      "localEnd": "06.07.2026, 11:00",
      "durationSeconds": 3600,
      "duration": "1h",
      "transparency": "opaque",
      "organizer": {
        "email": "ada@example.com",
        "displayName": "Ada Example",
        "self": false
      },
      "selfAttendee": {
        "responseStatus": "accepted",
        "optional": false
      },
      "attendeeSummary": {
        "total": 3,
        "accepted": 2,
        "declined": 0,
        "tentative": 1,
        "needsAction": 0,
        "unknown": 0
      },
      "meet": {
        "meetingCode": "abc-defg-hij",
        "meetingUri": "https://meet.google.com/abc-defg-hij",
        "solutionName": "Google Meet"
      },
      "conferenceLinks": [
        {
          "provider": "google-meet",
          "label": "Google Meet",
          "uri": "https://meet.google.com/abc-defg-hij",
          "source": "conferenceData"
        }
      ],
      "attachments": [
        {
          "fileId": "doc-1",
          "title": "Planning notes",
          "mimeType": "application/vnd.google-apps.document",
          "fileUrl": "https://docs.google.com/document/d/doc-1/edit",
          "markdownLink": "[Planning notes](https://docs.google.com/document/d/doc-1/edit)"
        }
      ],
      "meetRecords": [
        {
          "meetingCode": "abc-defg-hij",
          "meetingUri": "https://meet.google.com/abc-defg-hij",
          "startTime": "2026-07-06T08:02:00Z",
          "endTime": "2026-07-06T08:55:00Z",
          "localStart": "06.07.2026, 10:02",
          "localEnd": "06.07.2026, 10:55",
          "overlapSeconds": 3180,
          "overlap": "53m",
          "participantCount": 2,
          "artifactSummary": {
            "total": 1,
            "transcripts": 0,
            "recordings": 1,
            "driveBacked": 1,
            "errors": 1
          },
          "artifacts": [
            {
              "kind": "recording",
              "driveFileId": "1RecordingFileId_abcdefghij"
            }
          ],
          "artifactErrors": [
            "transcripts: Google Meet API returned HTTP 500: {\\"error\\":{\\"code\\":500,\\"message\\":\\"Internal error.\\",\\"status\\":\\"INTERNAL\\"}}"
          ],
          "matchReason": "same Meet code and overlapping time"
        }
      ]
    },
    {
      "id": "ev-vendor",
      "title": "Vendor call",
      "status": "confirmed",
      "eventType": "default",
      "htmlLink": "https://www.google.com/calendar/event?eid=ev-vendor",
      "markdownLink": "[Vendor call](https://www.google.com/calendar/event?eid=ev-vendor)",
      "start": "2026-07-06T15:00:00+02:00",
      "end": "2026-07-06T15:30:00+02:00",
      "allDay": false,
      "localStart": "06.07.2026, 15:00",
      "localEnd": "06.07.2026, 15:30",
      "durationSeconds": 1800,
      "duration": "30m",
      "transparency": "opaque",
      "selfAttendee": {
        "responseStatus": "declined",
        "optional": false
      },
      "attendeeSummary": {
        "total": 1,
        "accepted": 0,
        "declined": 1,
        "tentative": 0,
        "needsAction": 0,
        "unknown": 0
      },
      "meet": {
        "meetingCode": "xyz-abcd-efg",
        "meetingUri": "https://meet.google.com/xyz-abcd-efg"
      },
      "conferenceLinks": [
        {
          "provider": "google-meet",
          "label": "Google Meet",
          "uri": "https://meet.google.com/xyz-abcd-efg",
          "source": "conferenceData"
        }
      ]
    }
  ]
}`;

export const CALENDAR_ENRICHMENT_FAILURE_REQUESTS = `https://www.googleapis.com/calendar/v3/calendars/primary/events?timeMin=2026-07-05T22%3A00%3A00.000Z&timeMax=2026-07-06T22%3A00%3A00.000Z&singleEvents=true&orderBy=startTime&maxResults=25&showDeleted=false&conferenceDataVersion=1&supportsAttachments=true
https://www.googleapis.com/calendar/v3/calendars/primary/events?timeMin=2026-07-05T22%3A00%3A00.000Z&timeMax=2026-07-06T22%3A00%3A00.000Z&singleEvents=true&orderBy=startTime&maxResults=23&showDeleted=false&conferenceDataVersion=1&supportsAttachments=true&pageToken=cal-page-2
https://meet.googleapis.com/v2/conferenceRecords?filter=space.meeting_code+%3D+%22abc-defg-hij%22+AND+start_time+%3E%3D+%222026-07-05T22%3A00%3A00.000Z%22+AND+start_time+%3C+%222026-07-06T22%3A00%3A00.000Z%22&pageSize=100
https://meet.googleapis.com/v2/spaces/space-1
https://meet.googleapis.com/v2/conferenceRecords/rec-1/participants?pageSize=100
https://meet.googleapis.com/v2/conferenceRecords/rec-1/participants?pageSize=100&pageToken=participants-2
https://meet.googleapis.com/v2/conferenceRecords/rec-1/participants/p-1/participantSessions?pageSize=100
https://meet.googleapis.com/v2/conferenceRecords/rec-1/participants/p-2/participantSessions?pageSize=100
https://meet.googleapis.com/v2/conferenceRecords/rec-1/transcripts?pageSize=100
https://meet.googleapis.com/v2/conferenceRecords/rec-1/recordings?pageSize=100
https://meet.googleapis.com/v2/conferenceRecords?filter=space.meeting_code+%3D+%22xyz-abcd-efg%22+AND+start_time+%3E%3D+%222026-07-05T22%3A00%3A00.000Z%22+AND+start_time+%3C+%222026-07-06T22%3A00%3A00.000Z%22&pageSize=100`;

export const CALENDAR_MEET_RECORDS_FAILURE = `Google Meet API returned HTTP 500: {"error":{"code":500,"message":"Internal error.","status":"INTERNAL"}}`;

export const CALENDAR_MEET_RECORDS_FAILURE_REQUESTS = `https://www.googleapis.com/calendar/v3/calendars/primary/events?timeMin=2026-07-05T22%3A00%3A00.000Z&timeMax=2026-07-06T22%3A00%3A00.000Z&singleEvents=true&orderBy=startTime&maxResults=25&showDeleted=false&conferenceDataVersion=1&supportsAttachments=true
https://www.googleapis.com/calendar/v3/calendars/primary/events?timeMin=2026-07-05T22%3A00%3A00.000Z&timeMax=2026-07-06T22%3A00%3A00.000Z&singleEvents=true&orderBy=startTime&maxResults=23&showDeleted=false&conferenceDataVersion=1&supportsAttachments=true&pageToken=cal-page-2
https://meet.googleapis.com/v2/conferenceRecords?filter=space.meeting_code+%3D+%22abc-defg-hij%22+AND+start_time+%3E%3D+%222026-07-05T22%3A00%3A00.000Z%22+AND+start_time+%3C+%222026-07-06T22%3A00%3A00.000Z%22&pageSize=100`;

// google_drive_search_files

export const DRIVE_SEARCH_PLAIN = `{
  "query": "Planning",
  "driveQuery": "trashed = false and (name contains 'Planning' or fullText contains 'Planning')",
  "folderId": null,
  "date": null,
  "meetingArtifactsOnly": false,
  "fileCount": 3,
  "nextPageToken": null,
  "presentationGuidance": "Use webViewLink/markdownLink for user-facing links. To read a document, call google_drive_get_file with its fileId; do not infer contents from the file name alone.",
  "files": [
    {
      "id": "doc-1",
      "name": "Planning notes",
      "mimeType": "application/vnd.google-apps.document",
      "webViewLink": "https://docs.google.com/document/d/doc-1/edit",
      "markdownLink": "[Planning notes](https://docs.google.com/document/d/doc-1/edit)",
      "modifiedTime": "2026-07-06T07:15:00.000Z",
      "localModified": "06.07.2026, 09:15",
      "size": null
    },
    {
      "id": "pdf-1",
      "name": "Slides.pdf",
      "mimeType": "application/pdf",
      "webViewLink": "https://drive.google.com/file/d/pdf-1/view",
      "markdownLink": "[Slides.pdf](https://drive.google.com/file/d/pdf-1/view)",
      "modifiedTime": "2026-07-06T07:15:00.000Z",
      "localModified": "06.07.2026, 09:15",
      "size": 52341
    },
    {
      "id": "txt-1",
      "name": "notes.txt",
      "mimeType": "text/plain",
      "webViewLink": "https://drive.google.com/file/d/txt-1/view",
      "markdownLink": "[notes.txt](https://drive.google.com/file/d/txt-1/view)",
      "modifiedTime": "2026-07-06T07:15:00.000Z",
      "localModified": "06.07.2026, 09:15",
      "size": 26
    }
  ]
}`;

export const DRIVE_SEARCH_PLAIN_REQUESTS = `https://www.googleapis.com/drive/v3/files?q=trashed+%3D+false+and+%28name+contains+%27Planning%27+or+fullText+contains+%27Planning%27%29&pageSize=3&fields=nextPageToken%2Cfiles%28id%2Cname%2CmimeType%2Cdescription%2CwebViewLink%2CwebContentLink%2CiconLink%2CcreatedTime%2CmodifiedTime%2Csize%2Cparents%2Cowners%28displayName%2CemailAddress%29%2ClastModifyingUser%28displayName%2CemailAddress%29%2CexportLinks%2CshortcutDetails%29&orderBy=modifiedTime+desc&includeItemsFromAllDrives=true&supportsAllDrives=true
https://www.googleapis.com/drive/v3/files?q=trashed+%3D+false+and+%28name+contains+%27Planning%27+or+fullText+contains+%27Planning%27%29&pageSize=1&fields=nextPageToken%2Cfiles%28id%2Cname%2CmimeType%2Cdescription%2CwebViewLink%2CwebContentLink%2CiconLink%2CcreatedTime%2CmodifiedTime%2Csize%2Cparents%2Cowners%28displayName%2CemailAddress%29%2ClastModifyingUser%28displayName%2CemailAddress%29%2CexportLinks%2CshortcutDetails%29&orderBy=modifiedTime+desc&includeItemsFromAllDrives=true&supportsAllDrives=true&pageToken=drive-page-2`;

export const DRIVE_SEARCH_FOLDER = `{
  "query": null,
  "driveQuery": "trashed = false and 'folder-1' in parents and (mimeType = 'application/vnd.google-apps.document' or mimeType = 'application/pdf' or mimeType contains 'video/') and (name contains 'notes' or name contains 'transcript' or name contains 'Transcript' or fullText contains 'Meeting notes' or fullText contains 'Transcript') and ((createdTime >= '2026-07-05T22:00:00.000Z' and createdTime < '2026-07-06T22:00:00.000Z') or (modifiedTime >= '2026-07-05T22:00:00.000Z' and modifiedTime < '2026-07-06T22:00:00.000Z'))",
  "folderId": "folder-1",
  "date": "2026-07-06",
  "meetingArtifactsOnly": true,
  "fileCount": 3,
  "nextPageToken": null,
  "presentationGuidance": "Use webViewLink/markdownLink for user-facing links. To read a document, call google_drive_get_file with its fileId; do not infer contents from the file name alone.",
  "files": [
    {
      "id": "doc-1",
      "name": "Planning notes",
      "mimeType": "application/vnd.google-apps.document",
      "webViewLink": "https://docs.google.com/document/d/doc-1/edit",
      "markdownLink": "[Planning notes](https://docs.google.com/document/d/doc-1/edit)",
      "modifiedTime": "2026-07-06T07:15:00.000Z",
      "localModified": "06.07.2026, 09:15",
      "size": null
    },
    {
      "id": "pdf-1",
      "name": "Slides.pdf",
      "mimeType": "application/pdf",
      "webViewLink": "https://drive.google.com/file/d/pdf-1/view",
      "markdownLink": "[Slides.pdf](https://drive.google.com/file/d/pdf-1/view)",
      "modifiedTime": "2026-07-06T07:15:00.000Z",
      "localModified": "06.07.2026, 09:15",
      "size": 52341
    },
    {
      "id": "txt-1",
      "name": "notes.txt",
      "mimeType": "text/plain",
      "webViewLink": "https://drive.google.com/file/d/txt-1/view",
      "markdownLink": "[notes.txt](https://drive.google.com/file/d/txt-1/view)",
      "modifiedTime": "2026-07-06T07:15:00.000Z",
      "localModified": "06.07.2026, 09:15",
      "size": 26
    }
  ]
}`;

export const DRIVE_SEARCH_FOLDER_REQUESTS = `https://www.googleapis.com/drive/v3/files?q=trashed+%3D+false+and+%27folder-1%27+in+parents+and+%28mimeType+%3D+%27application%2Fvnd.google-apps.document%27+or+mimeType+%3D+%27application%2Fpdf%27+or+mimeType+contains+%27video%2F%27%29+and+%28name+contains+%27notes%27+or+name+contains+%27transcript%27+or+name+contains+%27Transcript%27+or+fullText+contains+%27Meeting+notes%27+or+fullText+contains+%27Transcript%27%29+and+%28%28createdTime+%3E%3D+%272026-07-05T22%3A00%3A00.000Z%27+and+createdTime+%3C+%272026-07-06T22%3A00%3A00.000Z%27%29+or+%28modifiedTime+%3E%3D+%272026-07-05T22%3A00%3A00.000Z%27+and+modifiedTime+%3C+%272026-07-06T22%3A00%3A00.000Z%27%29%29&pageSize=20&fields=nextPageToken%2Cfiles%28id%2Cname%2CmimeType%2Cdescription%2CwebViewLink%2CwebContentLink%2CiconLink%2CcreatedTime%2CmodifiedTime%2Csize%2Cparents%2Cowners%28displayName%2CemailAddress%29%2ClastModifyingUser%28displayName%2CemailAddress%29%2CexportLinks%2CshortcutDetails%29&orderBy=name_natural&includeItemsFromAllDrives=true&supportsAllDrives=true
https://www.googleapis.com/drive/v3/files?q=trashed+%3D+false+and+%27folder-1%27+in+parents+and+%28mimeType+%3D+%27application%2Fvnd.google-apps.document%27+or+mimeType+%3D+%27application%2Fpdf%27+or+mimeType+contains+%27video%2F%27%29+and+%28name+contains+%27notes%27+or+name+contains+%27transcript%27+or+name+contains+%27Transcript%27+or+fullText+contains+%27Meeting+notes%27+or+fullText+contains+%27Transcript%27%29+and+%28%28createdTime+%3E%3D+%272026-07-05T22%3A00%3A00.000Z%27+and+createdTime+%3C+%272026-07-06T22%3A00%3A00.000Z%27%29+or+%28modifiedTime+%3E%3D+%272026-07-05T22%3A00%3A00.000Z%27+and+modifiedTime+%3C+%272026-07-06T22%3A00%3A00.000Z%27%29%29&pageSize=18&fields=nextPageToken%2Cfiles%28id%2Cname%2CmimeType%2Cdescription%2CwebViewLink%2CwebContentLink%2CiconLink%2CcreatedTime%2CmodifiedTime%2Csize%2Cparents%2Cowners%28displayName%2CemailAddress%29%2ClastModifyingUser%28displayName%2CemailAddress%29%2CexportLinks%2CshortcutDetails%29&orderBy=name_natural&includeItemsFromAllDrives=true&supportsAllDrives=true&pageToken=drive-page-2`;

// google_drive_get_file

export const DRIVE_GET_DOC = `{
  "file": {
    "id": "doc-1",
    "name": "Planning notes",
    "mimeType": "application/vnd.google-apps.document",
    "description": "Notes from the planning meeting",
    "webViewLink": "https://docs.google.com/document/d/doc-1/edit",
    "webContentLink": null,
    "markdownLink": "[Planning notes](https://docs.google.com/document/d/doc-1/edit)",
    "iconLink": "https://example.com/icons/doc-1.png",
    "createdTime": "2026-07-01T09:00:00.000Z",
    "modifiedTime": "2026-07-06T07:15:00.000Z",
    "localCreated": "01.07.2026, 11:00",
    "localModified": "06.07.2026, 09:15",
    "size": null,
    "parents": [
      "folder-1"
    ],
    "owners": [
      {
        "displayName": "Ada Example",
        "emailAddress": "ada@example.com"
      }
    ],
    "lastModifyingUser": {
      "displayName": "Bob Example",
      "emailAddress": "bob@example.com"
    },
    "exportMimeTypes": [
      "text/markdown",
      "text/plain"
    ],
    "shortcutTargetId": null,
    "shortcutTargetMimeType": null
  },
  "exportMimeType": "text/markdown",
  "truncated": false,
  "textCharCount": 52,
  "renderRequested": false,
  "presentationGuidance": "The text field is available as context. Summarize or answer from it, and cite markdownLink/webViewLink when useful.",
  "text": "# Planning notes\\n\\n- Roadmap: ship *v2*\\n- Owner: Ada\\n"
}`;

export const DRIVE_GET_DOC_REQUESTS = `https://www.googleapis.com/drive/v3/files/doc-1?fields=id%2Cname%2CmimeType%2Cdescription%2CwebViewLink%2CwebContentLink%2CiconLink%2CcreatedTime%2CmodifiedTime%2Csize%2Cparents%2Cowners(displayName%2CemailAddress)%2ClastModifyingUser(displayName%2CemailAddress)%2CexportLinks%2CshortcutDetails&supportsAllDrives=true
https://www.googleapis.com/drive/v3/files/doc-1/export?mimeType=text%2Fmarkdown`;

export const DRIVE_GET_RENDER = `{
  "file": {
    "id": "doc-1",
    "name": "Planning notes",
    "mimeType": "application/vnd.google-apps.document",
    "description": "Notes from the planning meeting",
    "webViewLink": "https://docs.google.com/document/d/doc-1/edit",
    "webContentLink": null,
    "markdownLink": "[Planning notes](https://docs.google.com/document/d/doc-1/edit)",
    "iconLink": "https://example.com/icons/doc-1.png",
    "createdTime": "2026-07-01T09:00:00.000Z",
    "modifiedTime": "2026-07-06T07:15:00.000Z",
    "localCreated": "01.07.2026, 11:00",
    "localModified": "06.07.2026, 09:15",
    "size": null,
    "parents": [
      "folder-1"
    ],
    "owners": [
      {
        "displayName": "Ada Example",
        "emailAddress": "ada@example.com"
      }
    ],
    "lastModifyingUser": {
      "displayName": "Bob Example",
      "emailAddress": "bob@example.com"
    },
    "exportMimeTypes": [
      "text/markdown",
      "text/plain"
    ],
    "shortcutTargetId": null,
    "shortcutTargetMimeType": null
  },
  "exportMimeType": "text/markdown",
  "truncated": false,
  "textCharCount": 52,
  "renderRequested": true,
  "presentationGuidance": "The UI will render this Drive document preview. Do not duplicate the full text in prose; summarize or answer the user's question. Use markdownLink/webViewLink for citation when needed.",
  "text": "# Planning notes\\n\\n- Roadmap: ship *v2*\\n- Owner: Ada\\n"
}`;

export const DRIVE_GET_RENDER_REQUESTS = `https://www.googleapis.com/drive/v3/files/doc-1?fields=id%2Cname%2CmimeType%2Cdescription%2CwebViewLink%2CwebContentLink%2CiconLink%2CcreatedTime%2CmodifiedTime%2Csize%2Cparents%2Cowners(displayName%2CemailAddress)%2ClastModifyingUser(displayName%2CemailAddress)%2CexportLinks%2CshortcutDetails&supportsAllDrives=true
https://www.googleapis.com/drive/v3/files/doc-1/export?mimeType=text%2Fmarkdown`;

export const DRIVE_GET_FALLBACK_500 = `{
  "file": {
    "id": "doc-1",
    "name": "Planning notes",
    "mimeType": "application/vnd.google-apps.document",
    "description": "Notes from the planning meeting",
    "webViewLink": "https://docs.google.com/document/d/doc-1/edit",
    "webContentLink": null,
    "markdownLink": "[Planning notes](https://docs.google.com/document/d/doc-1/edit)",
    "iconLink": "https://example.com/icons/doc-1.png",
    "createdTime": "2026-07-01T09:00:00.000Z",
    "modifiedTime": "2026-07-06T07:15:00.000Z",
    "localCreated": "01.07.2026, 11:00",
    "localModified": "06.07.2026, 09:15",
    "size": null,
    "parents": [
      "folder-1"
    ],
    "owners": [
      {
        "displayName": "Ada Example",
        "emailAddress": "ada@example.com"
      }
    ],
    "lastModifyingUser": {
      "displayName": "Bob Example",
      "emailAddress": "bob@example.com"
    },
    "exportMimeTypes": [
      "text/markdown",
      "text/plain"
    ],
    "shortcutTargetId": null,
    "shortcutTargetMimeType": null
  },
  "exportMimeType": "text/plain",
  "truncated": false,
  "textCharCount": 44,
  "renderRequested": false,
  "presentationGuidance": "The text field is available as context. Summarize or answer from it, and cite markdownLink/webViewLink when useful.",
  "text": "Planning notes\\n\\nRoadmap: ship v2\\nOwner: Ada\\n"
}`;

export const DRIVE_GET_FALLBACK_500_REQUESTS = `https://www.googleapis.com/drive/v3/files/doc-1?fields=id%2Cname%2CmimeType%2Cdescription%2CwebViewLink%2CwebContentLink%2CiconLink%2CcreatedTime%2CmodifiedTime%2Csize%2Cparents%2Cowners(displayName%2CemailAddress)%2ClastModifyingUser(displayName%2CemailAddress)%2CexportLinks%2CshortcutDetails&supportsAllDrives=true
https://www.googleapis.com/drive/v3/files/doc-1/export?mimeType=text%2Fmarkdown
https://www.googleapis.com/drive/v3/files/doc-1/export?mimeType=text%2Fplain`;

export const DRIVE_GET_FALLBACK_401 = `{
  "file": {
    "id": "doc-1",
    "name": "Planning notes",
    "mimeType": "application/vnd.google-apps.document",
    "description": "Notes from the planning meeting",
    "webViewLink": "https://docs.google.com/document/d/doc-1/edit",
    "webContentLink": null,
    "markdownLink": "[Planning notes](https://docs.google.com/document/d/doc-1/edit)",
    "iconLink": "https://example.com/icons/doc-1.png",
    "createdTime": "2026-07-01T09:00:00.000Z",
    "modifiedTime": "2026-07-06T07:15:00.000Z",
    "localCreated": "01.07.2026, 11:00",
    "localModified": "06.07.2026, 09:15",
    "size": null,
    "parents": [
      "folder-1"
    ],
    "owners": [
      {
        "displayName": "Ada Example",
        "emailAddress": "ada@example.com"
      }
    ],
    "lastModifyingUser": {
      "displayName": "Bob Example",
      "emailAddress": "bob@example.com"
    },
    "exportMimeTypes": [
      "text/markdown",
      "text/plain"
    ],
    "shortcutTargetId": null,
    "shortcutTargetMimeType": null
  },
  "exportMimeType": "text/plain",
  "truncated": false,
  "textCharCount": 44,
  "renderRequested": false,
  "presentationGuidance": "The text field is available as context. Summarize or answer from it, and cite markdownLink/webViewLink when useful.",
  "text": "Planning notes\\n\\nRoadmap: ship v2\\nOwner: Ada\\n"
}`;

export const DRIVE_GET_FALLBACK_401_REQUESTS = `https://www.googleapis.com/drive/v3/files/doc-1?fields=id%2Cname%2CmimeType%2Cdescription%2CwebViewLink%2CwebContentLink%2CiconLink%2CcreatedTime%2CmodifiedTime%2Csize%2Cparents%2Cowners(displayName%2CemailAddress)%2ClastModifyingUser(displayName%2CemailAddress)%2CexportLinks%2CshortcutDetails&supportsAllDrives=true
https://www.googleapis.com/drive/v3/files/doc-1/export?mimeType=text%2Fmarkdown
https://www.googleapis.com/drive/v3/files/doc-1/export?mimeType=text%2Fplain`;

export const DRIVE_GET_ALL_401 = `Could not export Google Workspace file doc-1. Tried text/markdown: Google Drive API returned HTTP 401: {"error":{"code":401,"message":"Request had invalid authentication credentials.","status":"UNAUTHENTICATED"}}; text/plain: Google Drive API returned HTTP 401: {"error":{"code":401,"message":"Request had invalid authentication credentials.","status":"UNAUTHENTICATED"}}`;

export const DRIVE_GET_ALL_401_REQUESTS = `https://www.googleapis.com/drive/v3/files/doc-1?fields=id%2Cname%2CmimeType%2Cdescription%2CwebViewLink%2CwebContentLink%2CiconLink%2CcreatedTime%2CmodifiedTime%2Csize%2Cparents%2Cowners(displayName%2CemailAddress)%2ClastModifyingUser(displayName%2CemailAddress)%2CexportLinks%2CshortcutDetails&supportsAllDrives=true
https://www.googleapis.com/drive/v3/files/doc-1/export?mimeType=text%2Fmarkdown
https://www.googleapis.com/drive/v3/files/doc-1/export?mimeType=text%2Fplain`;

export const DRIVE_GET_TEXT = `{
  "file": {
    "id": "txt-1",
    "name": "notes.txt",
    "mimeType": "text/plain",
    "description": null,
    "webViewLink": "https://drive.google.com/file/d/txt-1/view",
    "webContentLink": null,
    "markdownLink": "[notes.txt](https://drive.google.com/file/d/txt-1/view)",
    "iconLink": "https://example.com/icons/txt-1.png",
    "createdTime": "2026-07-01T09:00:00.000Z",
    "modifiedTime": "2026-07-06T07:15:00.000Z",
    "localCreated": "01.07.2026, 11:00",
    "localModified": "06.07.2026, 09:15",
    "size": 26,
    "parents": [
      "folder-1"
    ],
    "owners": [
      {
        "displayName": "Ada Example",
        "emailAddress": "ada@example.com"
      }
    ],
    "lastModifyingUser": {
      "displayName": "Bob Example",
      "emailAddress": "bob@example.com"
    },
    "exportMimeTypes": [],
    "shortcutTargetId": null,
    "shortcutTargetMimeType": null
  },
  "exportMimeType": "text/plain",
  "truncated": false,
  "textCharCount": 26,
  "renderRequested": false,
  "presentationGuidance": "The text field is available as context. Summarize or answer from it, and cite markdownLink/webViewLink when useful.",
  "text": "Plain text notes\\nline two\\n"
}`;

export const DRIVE_GET_TEXT_REQUESTS = `https://www.googleapis.com/drive/v3/files/txt-1?fields=id%2Cname%2CmimeType%2Cdescription%2CwebViewLink%2CwebContentLink%2CiconLink%2CcreatedTime%2CmodifiedTime%2Csize%2Cparents%2Cowners(displayName%2CemailAddress)%2ClastModifyingUser(displayName%2CemailAddress)%2CexportLinks%2CshortcutDetails&supportsAllDrives=true
https://www.googleapis.com/drive/v3/files/txt-1?alt=media&supportsAllDrives=true`;

export const DRIVE_GET_TRUNCATED = `{
  "file": {
    "id": "long-1",
    "name": "long.txt",
    "mimeType": "text/plain",
    "description": null,
    "webViewLink": "https://drive.google.com/file/d/long-1/view",
    "webContentLink": null,
    "markdownLink": "[long.txt](https://drive.google.com/file/d/long-1/view)",
    "iconLink": "https://example.com/icons/long-1.png",
    "createdTime": "2026-07-01T09:00:00.000Z",
    "modifiedTime": "2026-07-06T07:15:00.000Z",
    "localCreated": "01.07.2026, 11:00",
    "localModified": "06.07.2026, 09:15",
    "size": 13000,
    "parents": [
      "folder-1"
    ],
    "owners": [
      {
        "displayName": "Ada Example",
        "emailAddress": "ada@example.com"
      }
    ],
    "lastModifyingUser": {
      "displayName": "Bob Example",
      "emailAddress": "bob@example.com"
    },
    "exportMimeTypes": [],
    "shortcutTargetId": null,
    "shortcutTargetMimeType": null
  },
  "exportMimeType": "text/plain",
  "truncated": true,
  "textCharCount": 12001,
  "renderRequested": false,
  "presentationGuidance": "The text field is available as context. Summarize or answer from it, and cite markdownLink/webViewLink when useful.",
  "text": "line 0001\\nline 0002\\nline 0003\\nline 0004\\nline 0005\\nline 0006\\nline 0007\\nline 0008\\nline 0009\\nline 0010\\nline 0011\\nline 0012\\nline 0013\\nline 0014\\nline 0015\\nline 0016\\nline 0017\\nline 0018\\nline 0019\\nline 0020\\nline 0021\\nline 0022\\nline 0023\\nline 0024\\nline 0025\\nline 0026\\nline 0027\\nline 0028\\nline 0029\\nline 0030\\nline 0031\\nline 0032\\nline 0033\\nline 0034\\nline 0035\\nline 0036\\nline 0037\\nline 0038\\nline 0039\\nline 0040\\nline 0041\\nline 0042\\nline 0043\\nline 0044\\nline 0045\\nline 0046\\nline 0047\\nline 0048\\nline 0049\\nline 0050\\nline 0051\\nline 0052\\nline 0053\\nline 0054\\nline 0055\\nline 0056\\nline 0057\\nline 0058\\nline 0059\\nline 0060\\nline 0061\\nline 0062\\nline 0063\\nline 0064\\nline 0065\\nline 0066\\nline 0067\\nline 0068\\nline 0069\\nline 0070\\nline 0071\\nline 0072\\nline 0073\\nline 0074\\nline 0075\\nline 0076\\nline 0077\\nline 0078\\nline 0079\\nline 0080\\nline 0081\\nline 0082\\nline 0083\\nline 0084\\nline 0085\\nline 0086\\nline 0087\\nline 0088\\nline 0089\\nline 0090\\nline 0091\\nline 0092\\nline 0093\\nline 0094\\nline 0095\\nline 0096\\nline 0097\\nline 0098\\nline 0099\\nline 0100\\nline 0101\\nline 0102\\nline 0103\\nline 0104\\nline 0105\\nline 0106\\nline 0107\\nline 0108\\nline 0109\\nline 0110\\nline 0111\\nline 0112\\nline 0113\\nline 0114\\nline 0115\\nline 0116\\nline 0117\\nline 0118\\nline 0119\\nline 0120\\nline 0121\\nline 0122\\nline 0123\\nline 0124\\nline 0125\\nline 0126\\nline 0127\\nline 0128\\nline 0129\\nline 0130\\nline 0131\\nline 0132\\nline 0133\\nline 0134\\nline 0135\\nline 0136\\nline 0137\\nline 0138\\nline 0139\\nline 0140\\nline 0141\\nline 0142\\nline 0143\\nline 0144\\nline 0145\\nline 0146\\nline 0147\\nline 0148\\nline 0149\\nline 0150\\nline 0151\\nline 0152\\nline 0153\\nline 0154\\nline 0155\\nline 0156\\nline 0157\\nline 0158\\nline 0159\\nline 0160\\nline 0161\\nline 0162\\nline 0163\\nline 0164\\nline 0165\\nline 0166\\nline 0167\\nline 0168\\nline 0169\\nline 0170\\nline 0171\\nline 0172\\nline 0173\\nline 0174\\nline 0175\\nline 0176\\nline 0177\\nline 0178\\nline 0179\\nline 0180\\nline 0181\\nline 0182\\nline 0183\\nline 0184\\nline 0185\\nline 0186\\nline 0187\\nline 0188\\nline 0189\\nline 0190\\nline 0191\\nline 0192\\nline 0193\\nline 0194\\nline 0195\\nline 0196\\nline 0197\\nline 0198\\nline 0199\\nline 0200\\nline 0201\\nline 0202\\nline 0203\\nline 0204\\nline 0205\\nline 0206\\nline 0207\\nline 0208\\nline 0209\\nline 0210\\nline 0211\\nline 0212\\nline 0213\\nline 0214\\nline 0215\\nline 0216\\nline 0217\\nline 0218\\nline 0219\\nline 0220\\nline 0221\\nline 0222\\nline 0223\\nline 0224\\nline 0225\\nline 0226\\nline 0227\\nline 0228\\nline 0229\\nline 0230\\nline 0231\\nline 0232\\nline 0233\\nline 0234\\nline 0235\\nline 0236\\nline 0237\\nline 0238\\nline 0239\\nline 0240\\nline 0241\\nline 0242\\nline 0243\\nline 0244\\nline 0245\\nline 0246\\nline 0247\\nline 0248\\nline 0249\\nline 0250\\nline 0251\\nline 0252\\nline 0253\\nline 0254\\nline 0255\\nline 0256\\nline 0257\\nline 0258\\nline 0259\\nline 0260\\nline 0261\\nline 0262\\nline 0263\\nline 0264\\nline 0265\\nline 0266\\nline 0267\\nline 0268\\nline 0269\\nline 0270\\nline 0271\\nline 0272\\nline 0273\\nline 0274\\nline 0275\\nline 0276\\nline 0277\\nline 0278\\nline 0279\\nline 0280\\nline 0281\\nline 0282\\nline 0283\\nline 0284\\nline 0285\\nline 0286\\nline 0287\\nline 0288\\nline 0289\\nline 0290\\nline 0291\\nline 0292\\nline 0293\\nline 0294\\nline 0295\\nline 0296\\nline 0297\\nline 0298\\nline 0299\\nline 0300\\nline 0301\\nline 0302\\nline 0303\\nline 0304\\nline 0305\\nline 0306\\nline 0307\\nline 0308\\nline 0309\\nline 0310\\nline 0311\\nline 0312\\nline 0313\\nline 0314\\nline 0315\\nline 0316\\nline 0317\\nline 0318\\nline 0319\\nline 0320\\nline 0321\\nline 0322\\nline 0323\\nline 0324\\nline 0325\\nline 0326\\nline 0327\\nline 0328\\nline 0329\\nline 0330\\nline 0331\\nline 0332\\nline 0333\\nline 0334\\nline 0335\\nline 0336\\nline 0337\\nline 0338\\nline 0339\\nline 0340\\nline 0341\\nline 0342\\nline 0343\\nline 0344\\nline 0345\\nline 0346\\nline 0347\\nline 0348\\nline 0349\\nline 0350\\nline 0351\\nline 0352\\nline 0353\\nline 0354\\nline 0355\\nline 0356\\nline 0357\\nline 0358\\nline 0359\\nline 0360\\nline 0361\\nline 0362\\nline 0363\\nline 0364\\nline 0365\\nline 0366\\nline 0367\\nline 0368\\nline 0369\\nline 0370\\nline 0371\\nline 0372\\nline 0373\\nline 0374\\nline 0375\\nline 0376\\nline 0377\\nline 0378\\nline 0379\\nline 0380\\nline 0381\\nline 0382\\nline 0383\\nline 0384\\nline 0385\\nline 0386\\nline 0387\\nline 0388\\nline 0389\\nline 0390\\nline 0391\\nline 0392\\nline 0393\\nline 0394\\nline 0395\\nline 0396\\nline 0397\\nline 0398\\nline 0399\\nline 0400\\nline 0401\\nline 0402\\nline 0403\\nline 0404\\nline 0405\\nline 0406\\nline 0407\\nline 0408\\nline 0409\\nline 0410\\nline 0411\\nline 0412\\nline 0413\\nline 0414\\nline 0415\\nline 0416\\nline 0417\\nline 0418\\nline 0419\\nline 0420\\nline 0421\\nline 0422\\nline 0423\\nline 0424\\nline 0425\\nline 0426\\nline 0427\\nline 0428\\nline 0429\\nline 0430\\nline 0431\\nline 0432\\nline 0433\\nline 0434\\nline 0435\\nline 0436\\nline 0437\\nline 0438\\nline 0439\\nline 0440\\nline 0441\\nline 0442\\nline 0443\\nline 0444\\nline 0445\\nline 0446\\nline 0447\\nline 0448\\nline 0449\\nline 0450\\nline 0451\\nline 0452\\nline 0453\\nline 0454\\nline 0455\\nline 0456\\nline 0457\\nline 0458\\nline 0459\\nline 0460\\nline 0461\\nline 0462\\nline 0463\\nline 0464\\nline 0465\\nline 0466\\nline 0467\\nline 0468\\nline 0469\\nline 0470\\nline 0471\\nline 0472\\nline 0473\\nline 0474\\nline 0475\\nline 0476\\nline 0477\\nline 0478\\nline 0479\\nline 0480\\nline 0481\\nline 0482\\nline 0483\\nline 0484\\nline 0485\\nline 0486\\nline 0487\\nline 0488\\nline 0489\\nline 0490\\nline 0491\\nline 0492\\nline 0493\\nline 0494\\nline 0495\\nline 0496\\nline 0497\\nline 0498\\nline 0499\\nline 0500\\nline 0501\\nline 0502\\nline 0503\\nline 0504\\nline 0505\\nline 0506\\nline 0507\\nline 0508\\nline 0509\\nline 0510\\nline 0511\\nline 0512\\nline 0513\\nline 0514\\nline 0515\\nline 0516\\nline 0517\\nline 0518\\nline 0519\\nline 0520\\nline 0521\\nline 0522\\nline 0523\\nline 0524\\nline 0525\\nline 0526\\nline 0527\\nline 0528\\nline 0529\\nline 0530\\nline 0531\\nline 0532\\nline 0533\\nline 0534\\nline 0535\\nline 0536\\nline 0537\\nline 0538\\nline 0539\\nline 0540\\nline 0541\\nline 0542\\nline 0543\\nline 0544\\nline 0545\\nline 0546\\nline 0547\\nline 0548\\nline 0549\\nline 0550\\nline 0551\\nline 0552\\nline 0553\\nline 0554\\nline 0555\\nline 0556\\nline 0557\\nline 0558\\nline 0559\\nline 0560\\nline 0561\\nline 0562\\nline 0563\\nline 0564\\nline 0565\\nline 0566\\nline 0567\\nline 0568\\nline 0569\\nline 0570\\nline 0571\\nline 0572\\nline 0573\\nline 0574\\nline 0575\\nline 0576\\nline 0577\\nline 0578\\nline 0579\\nline 0580\\nline 0581\\nline 0582\\nline 0583\\nline 0584\\nline 0585\\nline 0586\\nline 0587\\nline 0588\\nline 0589\\nline 0590\\nline 0591\\nline 0592\\nline 0593\\nline 0594\\nline 0595\\nline 0596\\nline 0597\\nline 0598\\nline 0599\\nline 0600\\nline 0601\\nline 0602\\nline 0603\\nline 0604\\nline 0605\\nline 0606\\nline 0607\\nline 0608\\nline 0609\\nline 0610\\nline 0611\\nline 0612\\nline 0613\\nline 0614\\nline 0615\\nline 0616\\nline 0617\\nline 0618\\nline 0619\\nline 0620\\nline 0621\\nline 0622\\nline 0623\\nline 0624\\nline 0625\\nline 0626\\nline 0627\\nline 0628\\nline 0629\\nline 0630\\nline 0631\\nline 0632\\nline 0633\\nline 0634\\nline 0635\\nline 0636\\nline 0637\\nline 0638\\nline 0639\\nline 0640\\nline 0641\\nline 0642\\nline 0643\\nline 0644\\nline 0645\\nline 0646\\nline 0647\\nline 0648\\nline 0649\\nline 0650\\nline 0651\\nline 0652\\nline 0653\\nline 0654\\nline 0655\\nline 0656\\nline 0657\\nline 0658\\nline 0659\\nline 0660\\nline 0661\\nline 0662\\nline 0663\\nline 0664\\nline 0665\\nline 0666\\nline 0667\\nline 0668\\nline 0669\\nline 0670\\nline 0671\\nline 0672\\nline 0673\\nline 0674\\nline 0675\\nline 0676\\nline 0677\\nline 0678\\nline 0679\\nline 0680\\nline 0681\\nline 0682\\nline 0683\\nline 0684\\nline 0685\\nline 0686\\nline 0687\\nline 0688\\nline 0689\\nline 0690\\nline 0691\\nline 0692\\nline 0693\\nline 0694\\nline 0695\\nline 0696\\nline 0697\\nline 0698\\nline 0699\\nline 0700\\nline 0701\\nline 0702\\nline 0703\\nline 0704\\nline 0705\\nline 0706\\nline 0707\\nline 0708\\nline 0709\\nline 0710\\nline 0711\\nline 0712\\nline 0713\\nline 0714\\nline 0715\\nline 0716\\nline 0717\\nline 0718\\nline 0719\\nline 0720\\nline 0721\\nline 0722\\nline 0723\\nline 0724\\nline 0725\\nline 0726\\nline 0727\\nline 0728\\nline 0729\\nline 0730\\nline 0731\\nline 0732\\nline 0733\\nline 0734\\nline 0735\\nline 0736\\nline 0737\\nline 0738\\nline 0739\\nline 0740\\nline 0741\\nline 0742\\nline 0743\\nline 0744\\nline 0745\\nline 0746\\nline 0747\\nline 0748\\nline 0749\\nline 0750\\nline 0751\\nline 0752\\nline 0753\\nline 0754\\nline 0755\\nline 0756\\nline 0757\\nline 0758\\nline 0759\\nline 0760\\nline 0761\\nline 0762\\nline 0763\\nline 0764\\nline 0765\\nline 0766\\nline 0767\\nline 0768\\nline 0769\\nline 0770\\nline 0771\\nline 0772\\nline 0773\\nline 0774\\nline 0775\\nline 0776\\nline 0777\\nline 0778\\nline 0779\\nline 0780\\nline 0781\\nline 0782\\nline 0783\\nline 0784\\nline 0785\\nline 0786\\nline 0787\\nline 0788\\nline 0789\\nline 0790\\nline 0791\\nline 0792\\nline 0793\\nline 0794\\nline 0795\\nline 0796\\nline 0797\\nline 0798\\nline 0799\\nline 0800\\nline 0801\\nline 0802\\nline 0803\\nline 0804\\nline 0805\\nline 0806\\nline 0807\\nline 0808\\nline 0809\\nline 0810\\nline 0811\\nline 0812\\nline 0813\\nline 0814\\nline 0815\\nline 0816\\nline 0817\\nline 0818\\nline 0819\\nline 0820\\nline 0821\\nline 0822\\nline 0823\\nline 0824\\nline 0825\\nline 0826\\nline 0827\\nline 0828\\nline 0829\\nline 0830\\nline 0831\\nline 0832\\nline 0833\\nline 0834\\nline 0835\\nline 0836\\nline 0837\\nline 0838\\nline 0839\\nline 0840\\nline 0841\\nline 0842\\nline 0843\\nline 0844\\nline 0845\\nline 0846\\nline 0847\\nline 0848\\nline 0849\\nline 0850\\nline 0851\\nline 0852\\nline 0853\\nline 0854\\nline 0855\\nline 0856\\nline 0857\\nline 0858\\nline 0859\\nline 0860\\nline 0861\\nline 0862\\nline 0863\\nline 0864\\nline 0865\\nline 0866\\nline 0867\\nline 0868\\nline 0869\\nline 0870\\nline 0871\\nline 0872\\nline 0873\\nline 0874\\nline 0875\\nline 0876\\nline 0877\\nline 0878\\nline 0879\\nline 0880\\nline 0881\\nline 0882\\nline 0883\\nline 0884\\nline 0885\\nline 0886\\nline 0887\\nline 0888\\nline 0889\\nline 0890\\nline 0891\\nline 0892\\nline 0893\\nline 0894\\nline 0895\\nline 0896\\nline 0897\\nline 0898\\nline 0899\\nline 0900\\nline 0901\\nline 0902\\nline 0903\\nline 0904\\nline 0905\\nline 0906\\nline 0907\\nline 0908\\nline 0909\\nline 0910\\nline 0911\\nline 0912\\nline 0913\\nline 0914\\nline 0915\\nline 0916\\nline 0917\\nline 0918\\nline 0919\\nline 0920\\nline 0921\\nline 0922\\nline 0923\\nline 0924\\nline 0925\\nline 0926\\nline 0927\\nline 0928\\nline 0929\\nline 0930\\nline 0931\\nline 0932\\nline 0933\\nline 0934\\nline 0935\\nline 0936\\nline 0937\\nline 0938\\nline 0939\\nline 0940\\nline 0941\\nline 0942\\nline 0943\\nline 0944\\nline 0945\\nline 0946\\nline 0947\\nline 0948\\nline 0949\\nline 0950\\nline 0951\\nline 0952\\nline 0953\\nline 0954\\nline 0955\\nline 0956\\nline 0957\\nline 0958\\nline 0959\\nline 0960\\nline 0961\\nline 0962\\nline 0963\\nline 0964\\nline 0965\\nline 0966\\nline 0967\\nline 0968\\nline 0969\\nline 0970\\nline 0971\\nline 0972\\nline 0973\\nline 0974\\nline 0975\\nline 0976\\nline 0977\\nline 0978\\nline 0979\\nline 0980\\nline 0981\\nline 0982\\nline 0983\\nline 0984\\nline 0985\\nline 0986\\nline 0987\\nline 0988\\nline 0989\\nline 0990\\nline 0991\\nline 0992\\nline 0993\\nline 0994\\nline 0995\\nline 0996\\nline 0997\\nline 0998\\nline 0999\\nline 1000\\nline 1001\\nline 1002\\nline 1003\\nline 1004\\nline 1005\\nline 1006\\nline 1007\\nline 1008\\nline 1009\\nline 1010\\nline 1011\\nline 1012\\nline 1013\\nline 1014\\nline 1015\\nline 1016\\nline 1017\\nline 1018\\nline 1019\\nline 1020\\nline 1021\\nline 1022\\nline 1023\\nline 1024\\nline 1025\\nline 1026\\nline 1027\\nline 1028\\nline 1029\\nline 1030\\nline 1031\\nline 1032\\nline 1033\\nline 1034\\nline 1035\\nline 1036\\nline 1037\\nline 1038\\nline 1039\\nline 1040\\nline 1041\\nline 1042\\nline 1043\\nline 1044\\nline 1045\\nline 1046\\nline 1047\\nline 1048\\nline 1049\\nline 1050\\nline 1051\\nline 1052\\nline 1053\\nline 1054\\nline 1055\\nline 1056\\nline 1057\\nline 1058\\nline 1059\\nline 1060\\nline 1061\\nline 1062\\nline 1063\\nline 1064\\nline 1065\\nline 1066\\nline 1067\\nline 1068\\nline 1069\\nline 1070\\nline 1071\\nline 1072\\nline 1073\\nline 1074\\nline 1075\\nline 1076\\nline 1077\\nline 1078\\nline 1079\\nline 1080\\nline 1081\\nline 1082\\nline 1083\\nline 1084\\nline 1085\\nline 1086\\nline 1087\\nline 1088\\nline 1089\\nline 1090\\nline 1091\\nline 1092\\nline 1093\\nline 1094\\nline 1095\\nline 1096\\nline 1097\\nline 1098\\nline 1099\\nline 1100\\nline 1101\\nline 1102\\nline 1103\\nline 1104\\nline 1105\\nline 1106\\nline 1107\\nline 1108\\nline 1109\\nline 1110\\nline 1111\\nline 1112\\nline 1113\\nline 1114\\nline 1115\\nline 1116\\nline 1117\\nline 1118\\nline 1119\\nline 1120\\nline 1121\\nline 1122\\nline 1123\\nline 1124\\nline 1125\\nline 1126\\nline 1127\\nline 1128\\nline 1129\\nline 1130\\nline 1131\\nline 1132\\nline 1133\\nline 1134\\nline 1135\\nline 1136\\nline 1137\\nline 1138\\nline 1139\\nline 1140\\nline 1141\\nline 1142\\nline 1143\\nline 1144\\nline 1145\\nline 1146\\nline 1147\\nline 1148\\nline 1149\\nline 1150\\nline 1151\\nline 1152\\nline 1153\\nline 1154\\nline 1155\\nline 1156\\nline 1157\\nline 1158\\nline 1159\\nline 1160\\nline 1161\\nline 1162\\nline 1163\\nline 1164\\nline 1165\\nline 1166\\nline 1167\\nline 1168\\nline 1169\\nline 1170\\nline 1171\\nline 1172\\nline 1173\\nline 1174\\nline 1175\\nline 1176\\nline 1177\\nline 1178\\nline 1179\\nline 1180\\nline 1181\\nline 1182\\nline 1183\\nline 1184\\nline 1185\\nline 1186\\nline 1187\\nline 1188\\nline 1189\\nline 1190\\nline 1191\\nline 1192\\nline 1193\\nline 1194\\nline 1195\\nline 1196\\nline 1197\\nline 1198\\nline 1199\\nline 1200\\n…"
}`;

export const DRIVE_GET_TRUNCATED_REQUESTS = `https://www.googleapis.com/drive/v3/files/long-1?fields=id%2Cname%2CmimeType%2Cdescription%2CwebViewLink%2CwebContentLink%2CiconLink%2CcreatedTime%2CmodifiedTime%2Csize%2Cparents%2Cowners(displayName%2CemailAddress)%2ClastModifyingUser(displayName%2CemailAddress)%2CexportLinks%2CshortcutDetails&supportsAllDrives=true
https://www.googleapis.com/drive/v3/files/long-1?alt=media&supportsAllDrives=true`;

export const DRIVE_GET_STREAM_EXPORT = `{
  "file": {
    "id": "stream-doc",
    "name": "Streamed doc",
    "mimeType": "application/vnd.google-apps.document",
    "description": null,
    "webViewLink": "https://drive.google.com/file/d/stream-doc/view",
    "webContentLink": null,
    "markdownLink": "[Streamed doc](https://drive.google.com/file/d/stream-doc/view)",
    "iconLink": "https://example.com/icons/stream-doc.png",
    "createdTime": "2026-07-01T09:00:00.000Z",
    "modifiedTime": "2026-07-06T07:15:00.000Z",
    "localCreated": "01.07.2026, 11:00",
    "localModified": "06.07.2026, 09:15",
    "size": null,
    "parents": [
      "folder-1"
    ],
    "owners": [
      {
        "displayName": "Ada Example",
        "emailAddress": "ada@example.com"
      }
    ],
    "lastModifyingUser": {
      "displayName": "Bob Example",
      "emailAddress": "bob@example.com"
    },
    "exportMimeTypes": [],
    "shortcutTargetId": null,
    "shortcutTargetMimeType": null
  },
  "exportMimeType": "text/plain",
  "truncated": false,
  "textCharCount": 21,
  "renderRequested": false,
  "presentationGuidance": "The text field is available as context. Summarize or answer from it, and cite markdownLink/webViewLink when useful.",
  "text": "Recovered plain text\\n"
}`;

export const DRIVE_GET_STREAM_EXPORT_REQUESTS = `https://www.googleapis.com/drive/v3/files/stream-doc?fields=id%2Cname%2CmimeType%2Cdescription%2CwebViewLink%2CwebContentLink%2CiconLink%2CcreatedTime%2CmodifiedTime%2Csize%2Cparents%2Cowners(displayName%2CemailAddress)%2ClastModifyingUser(displayName%2CemailAddress)%2CexportLinks%2CshortcutDetails&supportsAllDrives=true
https://www.googleapis.com/drive/v3/files/stream-doc/export?mimeType=text%2Fmarkdown
https://www.googleapis.com/drive/v3/files/stream-doc/export?mimeType=text%2Fplain`;

export const DRIVE_GET_STREAM_MEDIA = `stream reset after the prefix`;

export const DRIVE_GET_STREAM_MEDIA_REQUESTS = `https://www.googleapis.com/drive/v3/files/stream-txt?fields=id%2Cname%2CmimeType%2Cdescription%2CwebViewLink%2CwebContentLink%2CiconLink%2CcreatedTime%2CmodifiedTime%2Csize%2Cparents%2Cowners(displayName%2CemailAddress)%2ClastModifyingUser(displayName%2CemailAddress)%2CexportLinks%2CshortcutDetails&supportsAllDrives=true
https://www.googleapis.com/drive/v3/files/stream-txt?alt=media&supportsAllDrives=true`;

export const DRIVE_GET_FOLDER = `Team folder is a Drive folder. List its contents with google_drive_search_files folderId="folder-1", or fetch the whole folder with google_drive_download.`;

export const DRIVE_GET_FOLDER_REQUESTS = `https://www.googleapis.com/drive/v3/files/folder-1?fields=id%2Cname%2CmimeType%2Cdescription%2CwebViewLink%2CwebContentLink%2CiconLink%2CcreatedTime%2CmodifiedTime%2Csize%2Cparents%2Cowners(displayName%2CemailAddress)%2ClastModifyingUser(displayName%2CemailAddress)%2CexportLinks%2CshortcutDetails&supportsAllDrives=true`;

export const DRIVE_GET_NON_TEXT = `File Slides.pdf has MIME type application/pdf, which is not readable as text. Use google_drive_download to retrieve the file, or open webViewLink.`;

export const DRIVE_GET_NON_TEXT_REQUESTS = `https://www.googleapis.com/drive/v3/files/pdf-1?fields=id%2Cname%2CmimeType%2Cdescription%2CwebViewLink%2CwebContentLink%2CiconLink%2CcreatedTime%2CmodifiedTime%2Csize%2Cparents%2Cowners(displayName%2CemailAddress)%2ClastModifyingUser(displayName%2CemailAddress)%2CexportLinks%2CshortcutDetails&supportsAllDrives=true`;

// Drive text preview (getGoogleDriveFileTextPreview)

export const DRIVE_PREVIEW = `{
  "file": {
    "id": "doc-1",
    "name": "Planning notes",
    "mimeType": "application/vnd.google-apps.document",
    "description": "Notes from the planning meeting",
    "webViewLink": "https://docs.google.com/document/d/doc-1/edit",
    "webContentLink": null,
    "markdownLink": "[Planning notes](https://docs.google.com/document/d/doc-1/edit)",
    "iconLink": "https://example.com/icons/doc-1.png",
    "createdTime": "2026-07-01T09:00:00.000Z",
    "modifiedTime": "2026-07-06T07:15:00.000Z",
    "localCreated": "01.07.2026, 11:00",
    "localModified": "06.07.2026, 09:15",
    "size": null,
    "parents": [
      "folder-1"
    ],
    "owners": [
      {
        "displayName": "Ada Example",
        "emailAddress": "ada@example.com"
      }
    ],
    "lastModifyingUser": {
      "displayName": "Bob Example",
      "emailAddress": "bob@example.com"
    },
    "exportMimeTypes": [
      "text/markdown",
      "text/plain"
    ],
    "shortcutTargetId": null,
    "shortcutTargetMimeType": null
  },
  "exportMimeType": "text/markdown",
  "truncated": false,
  "textCharCount": 52,
  "text": "# Planning notes\\n\\n- Roadmap: ship *v2*\\n- Owner: Ada\\n"
}`;

export const DRIVE_PREVIEW_REQUESTS = `https://www.googleapis.com/drive/v3/files/doc-1?fields=id%2Cname%2CmimeType%2Cdescription%2CwebViewLink%2CwebContentLink%2CiconLink%2CcreatedTime%2CmodifiedTime%2Csize%2Cparents%2Cowners(displayName%2CemailAddress)%2ClastModifyingUser(displayName%2CemailAddress)%2CexportLinks%2CshortcutDetails&supportsAllDrives=true
https://www.googleapis.com/drive/v3/files/doc-1/export?mimeType=text%2Fmarkdown`;

// google_gmail_read

export const GMAIL_SEARCH = `{
  "mode": "search",
  "query": "newer:2026/07/01",
  "resultSizeEstimate": 2,
  "returned": 2,
  "renderRequested": false,
  "presentationGuidance": "Search results are thread-level metadata/snippets only. Use mode=thread with a selected threadId before summarizing email body contents.",
  "threads": [
    {
      "id": "th-1",
      "gmailUrl": "https://mail.google.com/mail/u/0/#all/th-1",
      "subject": "Re: Planning agenda",
      "snippet": "Attached the owner list",
      "unread": true,
      "messageCount": 2,
      "localLatestDate": "06.07.2026, 09:45",
      "latestFrom": "Me <me@example.com>",
      "participants": [
        {
          "name": "Ada Example",
          "email": "ada@example.com",
          "label": "Ada Example <ada@example.com>"
        },
        {
          "name": "Me",
          "email": "me@example.com",
          "label": "Me <me@example.com>"
        }
      ],
      "labels": [
        "INBOX",
        "UNREAD",
        "IMPORTANT",
        "Projects",
        "SENT",
        "STARRED"
      ]
    },
    {
      "id": "th-2",
      "gmailUrl": "https://mail.google.com/mail/u/0/#all/th-2",
      "subject": "Weekly report",
      "snippet": "Your weekly report is ready",
      "unread": false,
      "messageCount": 1,
      "localLatestDate": "05.07.2026, 18:00",
      "latestFrom": "reports@example.com",
      "participants": [
        {
          "name": null,
          "email": "reports@example.com",
          "label": "reports@example.com"
        }
      ],
      "labels": [
        "CATEGORY_UPDATES"
      ]
    }
  ]
}`;

export const GMAIL_SEARCH_REQUESTS = `https://gmail.googleapis.com/gmail/v1/users/me/labels
https://gmail.googleapis.com/gmail/v1/users/me/threads?q=newer%3A2026%2F07%2F01&maxResults=5&includeSpamTrash=false&labelIds=INBOX&labelIds=Label_1
https://gmail.googleapis.com/gmail/v1/users/me/threads/th-2?format=metadata&metadataHeaders=Subject&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Cc&metadataHeaders=Date&metadataHeaders=Message-ID&metadataHeaders=In-Reply-To&metadataHeaders=References
https://gmail.googleapis.com/gmail/v1/users/me/threads/th-1?format=metadata&metadataHeaders=Subject&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Cc&metadataHeaders=Date&metadataHeaders=Message-ID&metadataHeaders=In-Reply-To&metadataHeaders=References`;

export const GMAIL_SEARCH_RENDER = `{
  "mode": "search",
  "query": "in:inbox",
  "resultSizeEstimate": 2,
  "returned": 2,
  "renderRequested": true,
  "availableCategories": [
    {
      "id": "CATEGORY_PERSONAL",
      "name": "CATEGORY_PERSONAL"
    },
    {
      "id": "CATEGORY_UPDATES",
      "name": "CATEGORY_UPDATES"
    }
  ],
  "presentationGuidance": "The UI renders these Gmail threads as a wide table. Search results intentionally contain metadata/snippets only; expanding a row in the browser loads the thread body without adding it to assistant context. Use mode=thread only if the assistant needs selected body text as context.",
  "threads": [
    {
      "id": "th-1",
      "gmailUrl": "https://mail.google.com/mail/u/0/#all/th-1",
      "subject": "Re: Planning agenda",
      "snippet": "Attached the owner list",
      "unread": true,
      "inbox": true,
      "starred": true,
      "important": true,
      "messageCount": 2,
      "firstDate": "2026-07-06T07:30:00.000Z",
      "latestDate": "2026-07-06T07:45:00.000Z",
      "localFirstDate": "06.07.2026, 09:30",
      "localLatestDate": "06.07.2026, 09:45",
      "latestFrom": "Me <me@example.com>",
      "participants": [
        {
          "name": "Ada Example",
          "email": "ada@example.com",
          "label": "Ada Example <ada@example.com>"
        },
        {
          "name": "Me",
          "email": "me@example.com",
          "label": "Me <me@example.com>"
        }
      ],
      "labels": [
        "INBOX",
        "UNREAD",
        "IMPORTANT",
        "Projects",
        "SENT",
        "STARRED"
      ],
      "labelIds": [
        "INBOX",
        "UNREAD",
        "IMPORTANT",
        "Label_1",
        "SENT",
        "STARRED"
      ],
      "messages": [
        {
          "id": "msg-1",
          "threadId": "th-1",
          "date": "2026-07-06T07:30:00.000Z",
          "localDate": "06.07.2026, 09:30",
          "from": "\\"Ada Example\\" <ada@example.com>",
          "fromName": "Ada Example",
          "fromEmail": "ada@example.com",
          "to": "me@example.com",
          "subject": "Planning agenda",
          "snippet": "Here is the agenda for Monday",
          "unread": true,
          "labels": [
            "INBOX",
            "UNREAD",
            "IMPORTANT",
            "Projects"
          ],
          "labelIds": [
            "INBOX",
            "UNREAD",
            "IMPORTANT",
            "Label_1"
          ],
          "gmailUrl": "https://mail.google.com/mail/u/0/#all/th-1"
        },
        {
          "id": "msg-2",
          "threadId": "th-1",
          "date": "2026-07-06T07:45:00.000Z",
          "localDate": "06.07.2026, 09:45",
          "from": "Me <me@example.com>",
          "fromName": "Me",
          "fromEmail": "me@example.com",
          "to": "\\"Ada Example\\" <ada@example.com>",
          "subject": "Re: Planning agenda",
          "snippet": "Attached the owner list",
          "unread": false,
          "labels": [
            "INBOX",
            "SENT",
            "STARRED"
          ],
          "labelIds": [
            "INBOX",
            "SENT",
            "STARRED"
          ],
          "gmailUrl": "https://mail.google.com/mail/u/0/#all/th-1"
        }
      ]
    },
    {
      "id": "th-2",
      "gmailUrl": "https://mail.google.com/mail/u/0/#all/th-2",
      "subject": "Weekly report",
      "snippet": "Your weekly report is ready",
      "unread": false,
      "inbox": false,
      "starred": false,
      "important": false,
      "messageCount": 1,
      "firstDate": "2026-07-05T16:00:00.000Z",
      "latestDate": "2026-07-05T16:00:00.000Z",
      "localFirstDate": "05.07.2026, 18:00",
      "localLatestDate": "05.07.2026, 18:00",
      "latestFrom": "reports@example.com",
      "participants": [
        {
          "name": null,
          "email": "reports@example.com",
          "label": "reports@example.com"
        }
      ],
      "labels": [
        "CATEGORY_UPDATES"
      ],
      "labelIds": [
        "CATEGORY_UPDATES"
      ],
      "messages": [
        {
          "id": "msg-3",
          "threadId": "th-2",
          "date": "2026-07-05T16:00:00.000Z",
          "localDate": "05.07.2026, 18:00",
          "from": "reports@example.com",
          "fromName": null,
          "fromEmail": "reports@example.com",
          "to": "me@example.com",
          "subject": "Weekly report",
          "snippet": "Your weekly report is ready",
          "unread": false,
          "labels": [
            "CATEGORY_UPDATES"
          ],
          "labelIds": [
            "CATEGORY_UPDATES"
          ],
          "gmailUrl": "https://mail.google.com/mail/u/0/#all/th-2"
        }
      ]
    }
  ]
}`;

export const GMAIL_SEARCH_RENDER_REQUESTS = `https://gmail.googleapis.com/gmail/v1/users/me/labels
https://gmail.googleapis.com/gmail/v1/users/me/threads?q=in%3Ainbox&maxResults=10&includeSpamTrash=false
https://gmail.googleapis.com/gmail/v1/users/me/threads/th-2?format=metadata&metadataHeaders=Subject&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Cc&metadataHeaders=Date&metadataHeaders=Message-ID&metadataHeaders=In-Reply-To&metadataHeaders=References
https://gmail.googleapis.com/gmail/v1/users/me/threads/th-1?format=metadata&metadataHeaders=Subject&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Cc&metadataHeaders=Date&metadataHeaders=Message-ID&metadataHeaders=In-Reply-To&metadataHeaders=References`;

export const GMAIL_THREAD = `{
  "mode": "thread",
  "threadId": "th-1",
  "gmailUrl": "https://mail.google.com/mail/u/0/#all/th-1",
  "subject": "Re: Planning agenda",
  "unread": true,
  "messageCount": 2,
  "latestDate": "2026-07-06T07:45:00.000Z",
  "localLatestDate": "06.07.2026, 09:45",
  "participants": [
    {
      "name": "Ada Example",
      "email": "ada@example.com",
      "label": "Ada Example <ada@example.com>"
    },
    {
      "name": "Me",
      "email": "me@example.com",
      "label": "Me <me@example.com>"
    }
  ],
  "labels": [
    "INBOX",
    "UNREAD",
    "IMPORTANT",
    "Projects",
    "SENT",
    "STARRED"
  ],
  "labelIds": [
    "INBOX",
    "UNREAD",
    "IMPORTANT",
    "Label_1",
    "SENT",
    "STARRED"
  ],
  "availableCategories": [
    {
      "id": "CATEGORY_PERSONAL",
      "name": "CATEGORY_PERSONAL"
    },
    {
      "id": "CATEGORY_UPDATES",
      "name": "CATEGORY_UPDATES"
    }
  ],
  "totalTextCharCount": 92,
  "truncated": false,
  "presentationGuidance": "This thread body was loaded on demand. Cite gmailUrl when useful; do not duplicate long email text unless the user asks.",
  "messages": [
    {
      "id": "msg-1",
      "threadId": "th-1",
      "date": "2026-07-06T07:30:00.000Z",
      "localDate": "06.07.2026, 09:30",
      "from": "\\"Ada Example\\" <ada@example.com>",
      "fromName": "Ada Example",
      "fromEmail": "ada@example.com",
      "to": "me@example.com",
      "subject": "Planning agenda",
      "snippet": "Here is the agenda for Monday",
      "unread": true,
      "labels": [
        "INBOX",
        "UNREAD",
        "IMPORTANT",
        "Projects"
      ],
      "labelIds": [
        "INBOX",
        "UNREAD",
        "IMPORTANT",
        "Label_1"
      ],
      "gmailUrl": "https://mail.google.com/mail/u/0/#all/th-1",
      "text": "Hi team,\\n\\nHere is the agenda for Monday.\\n\\nThanks, Ada",
      "textCharCount": 53,
      "truncated": false,
      "attachments": []
    },
    {
      "id": "msg-2",
      "threadId": "th-1",
      "date": "2026-07-06T07:45:00.000Z",
      "localDate": "06.07.2026, 09:45",
      "from": "Me <me@example.com>",
      "fromName": "Me",
      "fromEmail": "me@example.com",
      "to": "\\"Ada Example\\" <ada@example.com>",
      "subject": "Re: Planning agenda",
      "snippet": "Attached the owner list",
      "unread": false,
      "labels": [
        "INBOX",
        "SENT",
        "STARRED"
      ],
      "labelIds": [
        "INBOX",
        "SENT",
        "STARRED"
      ],
      "gmailUrl": "https://mail.google.com/mail/u/0/#all/th-1",
      "text": "Attached the owner list.\\nSee you there.",
      "textCharCount": 39,
      "truncated": false,
      "attachments": [
        {
          "filename": "owners.csv",
          "mimeType": "text/csv",
          "attachmentId": "att-1",
          "size": 30
        },
        {
          "filename": "logo.png",
          "mimeType": "image/png",
          "attachmentId": "att-2",
          "size": 1200
        }
      ]
    }
  ],
  "renderRequested": false
}`;

export const GMAIL_THREAD_REQUESTS = `https://gmail.googleapis.com/gmail/v1/users/me/labels
https://gmail.googleapis.com/gmail/v1/users/me/threads/th-1?format=full`;

export const GMAIL_MESSAGE = `{
  "mode": "message",
  "messageId": "msg-1",
  "threadId": "th-1",
  "renderRequested": false,
  "presentationGuidance": "This is one selected Gmail message body. Cite gmailUrl when useful.",
  "message": {
    "id": "msg-1",
    "threadId": "th-1",
    "date": "2026-07-06T07:30:00.000Z",
    "localDate": "06.07.2026, 09:30",
    "from": "\\"Ada Example\\" <ada@example.com>",
    "fromName": "Ada Example",
    "fromEmail": "ada@example.com",
    "to": "me@example.com",
    "subject": "Planning agenda",
    "snippet": "Here is the agenda for Monday",
    "unread": true,
    "labels": [
      "INBOX",
      "UNREAD",
      "IMPORTANT",
      "Projects"
    ],
    "labelIds": [
      "INBOX",
      "UNREAD",
      "IMPORTANT",
      "Label_1"
    ],
    "gmailUrl": "https://mail.google.com/mail/u/0/#all/th-1",
    "text": "Hi team,\\n\\nHere is the agenda for Monday.\\n\\nThanks, Ada",
    "textCharCount": 53,
    "truncated": false,
    "attachments": []
  }
}`;

export const GMAIL_MESSAGE_REQUESTS = `https://gmail.googleapis.com/gmail/v1/users/me/labels
https://gmail.googleapis.com/gmail/v1/users/me/messages/msg-1?format=full`;

// Gmail thread preview (getGmailThreadTextPreview)

export const GMAIL_THREAD_PREVIEW = `{
  "mode": "thread",
  "threadId": "th-1",
  "gmailUrl": "https://mail.google.com/mail/u/0/#all/th-1",
  "subject": "Re: Planning agenda",
  "unread": true,
  "messageCount": 2,
  "latestDate": "2026-07-06T07:45:00.000Z",
  "localLatestDate": "06.07.2026, 09:45",
  "participants": [
    {
      "name": "Ada Example",
      "email": "ada@example.com",
      "label": "Ada Example <ada@example.com>"
    },
    {
      "name": "Me",
      "email": "me@example.com",
      "label": "Me <me@example.com>"
    }
  ],
  "labels": [
    "INBOX",
    "UNREAD",
    "IMPORTANT",
    "Projects",
    "SENT",
    "STARRED"
  ],
  "labelIds": [
    "INBOX",
    "UNREAD",
    "IMPORTANT",
    "Label_1",
    "SENT",
    "STARRED"
  ],
  "availableCategories": [
    {
      "id": "CATEGORY_PERSONAL",
      "name": "CATEGORY_PERSONAL"
    },
    {
      "id": "CATEGORY_UPDATES",
      "name": "CATEGORY_UPDATES"
    }
  ],
  "totalTextCharCount": 161,
  "truncated": false,
  "presentationGuidance": "This thread body was loaded on demand. Cite gmailUrl when useful; do not duplicate long email text unless the user asks.",
  "messages": [
    {
      "id": "msg-1",
      "threadId": "th-1",
      "date": "2026-07-06T07:30:00.000Z",
      "localDate": "06.07.2026, 09:30",
      "from": "\\"Ada Example\\" <ada@example.com>",
      "fromName": "Ada Example",
      "fromEmail": "ada@example.com",
      "to": "me@example.com",
      "subject": "Planning agenda",
      "snippet": "Here is the agenda for Monday",
      "unread": true,
      "labels": [
        "INBOX",
        "UNREAD",
        "IMPORTANT",
        "Projects"
      ],
      "labelIds": [
        "INBOX",
        "UNREAD",
        "IMPORTANT",
        "Label_1"
      ],
      "gmailUrl": "https://mail.google.com/mail/u/0/#all/th-1",
      "text": "Hi team,\\n\\nHere is the agenda for Monday.\\n\\nThanks, Ada",
      "textCharCount": 53,
      "truncated": false,
      "attachments": []
    },
    {
      "id": "msg-2",
      "threadId": "th-1",
      "date": "2026-07-06T07:45:00.000Z",
      "localDate": "06.07.2026, 09:45",
      "from": "Me <me@example.com>",
      "fromName": "Me",
      "fromEmail": "me@example.com",
      "to": "\\"Ada Example\\" <ada@example.com>",
      "subject": "Re: Planning agenda",
      "snippet": "Attached the owner list",
      "unread": false,
      "labels": [
        "INBOX",
        "SENT",
        "STARRED"
      ],
      "labelIds": [
        "INBOX",
        "SENT",
        "STARRED"
      ],
      "gmailUrl": "https://mail.google.com/mail/u/0/#all/th-1",
      "text": "Attached the owner list.\\nSee you there.\\n\\n---\\n\\nAttachment: owners.csv (text/csv)\\nname,role\\nAda,lead\\nBob,notes",
      "textCharCount": 108,
      "truncated": false,
      "attachments": [
        {
          "filename": "owners.csv",
          "mimeType": "text/csv",
          "attachmentId": "att-1",
          "size": 30
        },
        {
          "filename": "logo.png",
          "mimeType": "image/png",
          "attachmentId": "att-2",
          "size": 1200
        }
      ]
    }
  ]
}`;

export const GMAIL_THREAD_PREVIEW_REQUESTS = `https://gmail.googleapis.com/gmail/v1/users/me/labels
https://gmail.googleapis.com/gmail/v1/users/me/threads/th-1?format=full
https://gmail.googleapis.com/gmail/v1/users/me/messages/msg-2/attachments/att-1`;

// google_meet_list_records

export const MEET_RANGE = `{
  "filter": "start_time >= \\"2026-07-05T22:00:00.000Z\\" AND start_time < \\"2026-07-06T22:00:00.000Z\\"",
  "date": null,
  "from": "2026-07-05T22:00:00.000Z",
  "to": "2026-07-06T22:00:00.000Z",
  "meetingCode": null,
  "participantFilter": null,
  "includeSpaceDetails": false,
  "includeParticipants": false,
  "includeParticipantSessions": false,
  "includeCalendarMatches": false,
  "includeArtifacts": true,
  "includeTranscriptEntries": true,
  "calendarId": "primary",
  "detailLevel": "full",
  "renderRequested": false,
  "recordCount": 1,
  "presentationGuidance": "Compact Meet records are returned by default. Use localStart/localEnd and compact participant sessions for attendance evidence. Use participantFilter to narrow to the user when possible. Request detailLevel=standard/full, includeArtifacts, or google_drive_get_file only for specific records needing deeper context.",
  "records": [
    {
      "name": "conferenceRecords/rec-1",
      "spaceName": "spaces/space-1",
      "meetingCode": null,
      "meetingUri": null,
      "startTime": "2026-07-06T08:02:00Z",
      "endTime": "2026-07-06T08:55:00Z",
      "localStart": "06.07.2026, 10:02",
      "localEnd": "06.07.2026, 10:55",
      "expireTime": "2026-08-05T08:55:00Z",
      "participantCount": 0,
      "participants": [],
      "calendarMatches": [],
      "artifacts": [
        {
          "kind": "transcript",
          "name": "conferenceRecords/rec-1/transcripts/t-1",
          "state": "FILE_GENERATED",
          "startTime": "2026-07-06T08:03:00Z",
          "endTime": "2026-07-06T08:54:00Z",
          "localStart": "06.07.2026, 10:03",
          "localEnd": "06.07.2026, 10:54",
          "driveFileId": "1TranscriptDocId_abcdefghijk",
          "documentId": "1TranscriptDocId_abcdefghijk",
          "webViewLink": "https://docs.google.com/document/d/1TranscriptDocId_abcdefghijk/edit",
          "exportUri": "https://docs.google.com/document/d/1TranscriptDocId_abcdefghijk/export?format=txt",
          "destination": {
            "document": "1TranscriptDocId_abcdefghijk",
            "exportUri": "https://docs.google.com/document/d/1TranscriptDocId_abcdefghijk/export?format=txt"
          },
          "entryCount": 2,
          "textPreview": "Hello everyone.\\nLet us start with the roadmap."
        },
        {
          "kind": "recording",
          "name": "conferenceRecords/rec-1/recordings/r-1",
          "state": "FILE_GENERATED",
          "startTime": "2026-07-06T08:02:30Z",
          "endTime": "2026-07-06T08:54:30Z",
          "localStart": "06.07.2026, 10:02",
          "localEnd": "06.07.2026, 10:54",
          "driveFileId": "1RecordingFileId_abcdefghij",
          "documentId": null,
          "webViewLink": "https://drive.google.com/file/d/1RecordingFileId_abcdefghij/view",
          "exportUri": "https://drive.google.com/file/d/1RecordingFileId_abcdefghij/view",
          "destination": {
            "file": "1RecordingFileId_abcdefghij",
            "exportUri": "https://drive.google.com/file/d/1RecordingFileId_abcdefghij/view"
          }
        }
      ],
      "artifactSummary": {
        "total": 2,
        "transcripts": 1,
        "recordings": 1,
        "driveBacked": 2,
        "errors": 0
      },
      "artifactErrors": []
    }
  ]
}`;

export const MEET_RANGE_REQUESTS = `https://meet.googleapis.com/v2/conferenceRecords?filter=start_time+%3E%3D+%222026-07-05T22%3A00%3A00.000Z%22+AND+start_time+%3C+%222026-07-06T22%3A00%3A00.000Z%22&pageSize=100
https://meet.googleapis.com/v2/conferenceRecords/rec-1/transcripts?pageSize=100
https://meet.googleapis.com/v2/conferenceRecords/rec-1/transcripts/t-1/entries?pageSize=100
https://meet.googleapis.com/v2/conferenceRecords/rec-1/recordings?pageSize=100`;

export const MEET_ARTIFACTS = `{
  "filter": "start_time >= \\"2026-07-05T22:00:00.000Z\\" AND start_time < \\"2026-07-06T22:00:00.000Z\\"",
  "date": "2026-07-06",
  "from": "2026-07-05T22:00:00.000Z",
  "to": "2026-07-06T22:00:00.000Z",
  "meetingCode": null,
  "participantFilter": null,
  "includeSpaceDetails": false,
  "includeParticipants": false,
  "includeParticipantSessions": false,
  "includeCalendarMatches": false,
  "includeArtifacts": true,
  "includeTranscriptEntries": true,
  "calendarId": "primary",
  "detailLevel": "full",
  "renderRequested": false,
  "recordCount": 1,
  "presentationGuidance": "Compact Meet records are returned by default. Use localStart/localEnd and compact participant sessions for attendance evidence. Use participantFilter to narrow to the user when possible. Request detailLevel=standard/full, includeArtifacts, or google_drive_get_file only for specific records needing deeper context.",
  "records": [
    {
      "name": "conferenceRecords/rec-1",
      "spaceName": "spaces/space-1",
      "meetingCode": null,
      "meetingUri": null,
      "startTime": "2026-07-06T08:02:00Z",
      "endTime": "2026-07-06T08:55:00Z",
      "localStart": "06.07.2026, 10:02",
      "localEnd": "06.07.2026, 10:55",
      "expireTime": "2026-08-05T08:55:00Z",
      "participantCount": 0,
      "participants": [],
      "calendarMatches": [],
      "artifacts": [
        {
          "kind": "transcript",
          "name": "conferenceRecords/rec-1/transcripts/t-1",
          "state": "FILE_GENERATED",
          "startTime": "2026-07-06T08:03:00Z",
          "endTime": "2026-07-06T08:54:00Z",
          "localStart": "06.07.2026, 10:03",
          "localEnd": "06.07.2026, 10:54",
          "driveFileId": "1TranscriptDocId_abcdefghijk",
          "documentId": "1TranscriptDocId_abcdefghijk",
          "webViewLink": "https://docs.google.com/document/d/1TranscriptDocId_abcdefghijk/edit",
          "exportUri": "https://docs.google.com/document/d/1TranscriptDocId_abcdefghijk/export?format=txt",
          "destination": {
            "document": "1TranscriptDocId_abcdefghijk",
            "exportUri": "https://docs.google.com/document/d/1TranscriptDocId_abcdefghijk/export?format=txt"
          },
          "entryCount": 2,
          "textPreview": "Hello everyone.\\nLet us start with the roadmap."
        },
        {
          "kind": "recording",
          "name": "conferenceRecords/rec-1/recordings/r-1",
          "state": "FILE_GENERATED",
          "startTime": "2026-07-06T08:02:30Z",
          "endTime": "2026-07-06T08:54:30Z",
          "localStart": "06.07.2026, 10:02",
          "localEnd": "06.07.2026, 10:54",
          "driveFileId": "1RecordingFileId_abcdefghij",
          "documentId": null,
          "webViewLink": "https://drive.google.com/file/d/1RecordingFileId_abcdefghij/view",
          "exportUri": "https://drive.google.com/file/d/1RecordingFileId_abcdefghij/view",
          "destination": {
            "file": "1RecordingFileId_abcdefghij",
            "exportUri": "https://drive.google.com/file/d/1RecordingFileId_abcdefghij/view"
          }
        }
      ],
      "artifactSummary": {
        "total": 2,
        "transcripts": 1,
        "recordings": 1,
        "driveBacked": 2,
        "errors": 0
      },
      "artifactErrors": []
    }
  ]
}`;

export const MEET_ARTIFACTS_REQUESTS = `https://meet.googleapis.com/v2/conferenceRecords?filter=start_time+%3E%3D+%222026-07-05T22%3A00%3A00.000Z%22+AND+start_time+%3C+%222026-07-06T22%3A00%3A00.000Z%22&pageSize=100
https://meet.googleapis.com/v2/conferenceRecords/rec-1/transcripts?pageSize=100
https://meet.googleapis.com/v2/conferenceRecords/rec-1/transcripts/t-1/entries?pageSize=100
https://meet.googleapis.com/v2/conferenceRecords/rec-1/recordings?pageSize=100`;

export const MEET_PARTICIPANTS = `{
  "filter": "start_time >= \\"2026-07-05T22:00:00.000Z\\" AND start_time < \\"2026-07-06T22:00:00.000Z\\"",
  "date": "2026-07-06",
  "from": "2026-07-05T22:00:00.000Z",
  "to": "2026-07-06T22:00:00.000Z",
  "meetingCode": null,
  "participantFilter": null,
  "includeSpaceDetails": false,
  "includeParticipants": true,
  "includeParticipantSessions": true,
  "includeCalendarMatches": false,
  "includeArtifacts": true,
  "includeTranscriptEntries": true,
  "calendarId": "primary",
  "detailLevel": "full",
  "renderRequested": false,
  "recordCount": 1,
  "presentationGuidance": "Compact Meet records are returned by default. Use localStart/localEnd and compact participant sessions for attendance evidence. Use participantFilter to narrow to the user when possible. Request detailLevel=standard/full, includeArtifacts, or google_drive_get_file only for specific records needing deeper context.",
  "records": [
    {
      "name": "conferenceRecords/rec-1",
      "spaceName": "spaces/space-1",
      "meetingCode": null,
      "meetingUri": null,
      "startTime": "2026-07-06T08:02:00Z",
      "endTime": "2026-07-06T08:55:00Z",
      "localStart": "06.07.2026, 10:02",
      "localEnd": "06.07.2026, 10:55",
      "expireTime": "2026-08-05T08:55:00Z",
      "participantCount": 2,
      "participants": [
        {
          "name": "conferenceRecords/rec-1/participants/p-1",
          "displayName": "Ada Example",
          "signedInUser": {
            "user": "users/111",
            "displayName": "Ada Example"
          },
          "anonymousUser": null,
          "phoneUser": null,
          "earliestStartTime": "2026-07-06T08:02:00Z",
          "latestEndTime": "2026-07-06T08:55:00Z",
          "localEarliestStart": "06.07.2026, 10:02",
          "localLatestEnd": "06.07.2026, 10:55",
          "participantSessions": [
            {
              "name": "conferenceRecords/rec-1/participants/p-1/participantSessions/s-1",
              "startTime": "2026-07-06T08:02:00Z",
              "endTime": "2026-07-06T08:30:00Z",
              "localStart": "06.07.2026, 10:02",
              "localEnd": "06.07.2026, 10:30",
              "durationSeconds": 1680,
              "duration": "28m"
            },
            {
              "name": "conferenceRecords/rec-1/participants/p-1/participantSessions/s-2",
              "startTime": "2026-07-06T08:35:00Z",
              "endTime": "2026-07-06T08:55:00Z",
              "localStart": "06.07.2026, 10:35",
              "localEnd": "06.07.2026, 10:55",
              "durationSeconds": 1200,
              "duration": "20m"
            }
          ]
        },
        {
          "name": "conferenceRecords/rec-1/participants/p-2",
          "displayName": "Guest Caller",
          "signedInUser": null,
          "anonymousUser": {
            "displayName": "Guest Caller"
          },
          "phoneUser": null,
          "earliestStartTime": "2026-07-06T08:10:00Z",
          "latestEndTime": "2026-07-06T08:20:00Z",
          "localEarliestStart": "06.07.2026, 10:10",
          "localLatestEnd": "06.07.2026, 10:20",
          "participantSessions": [
            {
              "name": "conferenceRecords/rec-1/participants/p-2/participantSessions/s-3",
              "startTime": "2026-07-06T08:10:00Z",
              "endTime": "2026-07-06T08:20:00Z",
              "localStart": "06.07.2026, 10:10",
              "localEnd": "06.07.2026, 10:20",
              "durationSeconds": 600,
              "duration": "10m"
            }
          ]
        }
      ],
      "calendarMatches": [],
      "artifacts": [
        {
          "kind": "transcript",
          "name": "conferenceRecords/rec-1/transcripts/t-1",
          "state": "FILE_GENERATED",
          "startTime": "2026-07-06T08:03:00Z",
          "endTime": "2026-07-06T08:54:00Z",
          "localStart": "06.07.2026, 10:03",
          "localEnd": "06.07.2026, 10:54",
          "driveFileId": "1TranscriptDocId_abcdefghijk",
          "documentId": "1TranscriptDocId_abcdefghijk",
          "webViewLink": "https://docs.google.com/document/d/1TranscriptDocId_abcdefghijk/edit",
          "exportUri": "https://docs.google.com/document/d/1TranscriptDocId_abcdefghijk/export?format=txt",
          "destination": {
            "document": "1TranscriptDocId_abcdefghijk",
            "exportUri": "https://docs.google.com/document/d/1TranscriptDocId_abcdefghijk/export?format=txt"
          },
          "entryCount": 2,
          "textPreview": "Hello everyone.\\nLet us start with the roadmap."
        },
        {
          "kind": "recording",
          "name": "conferenceRecords/rec-1/recordings/r-1",
          "state": "FILE_GENERATED",
          "startTime": "2026-07-06T08:02:30Z",
          "endTime": "2026-07-06T08:54:30Z",
          "localStart": "06.07.2026, 10:02",
          "localEnd": "06.07.2026, 10:54",
          "driveFileId": "1RecordingFileId_abcdefghij",
          "documentId": null,
          "webViewLink": "https://drive.google.com/file/d/1RecordingFileId_abcdefghij/view",
          "exportUri": "https://drive.google.com/file/d/1RecordingFileId_abcdefghij/view",
          "destination": {
            "file": "1RecordingFileId_abcdefghij",
            "exportUri": "https://drive.google.com/file/d/1RecordingFileId_abcdefghij/view"
          }
        }
      ],
      "artifactSummary": {
        "total": 2,
        "transcripts": 1,
        "recordings": 1,
        "driveBacked": 2,
        "errors": 0
      },
      "artifactErrors": []
    }
  ]
}`;

export const MEET_PARTICIPANTS_REQUESTS = `https://meet.googleapis.com/v2/conferenceRecords?filter=start_time+%3E%3D+%222026-07-05T22%3A00%3A00.000Z%22+AND+start_time+%3C+%222026-07-06T22%3A00%3A00.000Z%22&pageSize=100
https://meet.googleapis.com/v2/conferenceRecords/rec-1/participants?pageSize=100
https://meet.googleapis.com/v2/conferenceRecords/rec-1/participants?pageSize=100&pageToken=participants-2
https://meet.googleapis.com/v2/conferenceRecords/rec-1/participants/p-1/participantSessions?pageSize=100
https://meet.googleapis.com/v2/conferenceRecords/rec-1/participants/p-2/participantSessions?pageSize=100
https://meet.googleapis.com/v2/conferenceRecords/rec-1/transcripts?pageSize=100
https://meet.googleapis.com/v2/conferenceRecords/rec-1/transcripts/t-1/entries?pageSize=100
https://meet.googleapis.com/v2/conferenceRecords/rec-1/recordings?pageSize=100`;

export const MEET_CALENDAR_MATCHES = `{
  "filter": "start_time >= \\"2026-07-05T22:00:00.000Z\\" AND start_time < \\"2026-07-06T22:00:00.000Z\\"",
  "date": "2026-07-06",
  "from": "2026-07-05T22:00:00.000Z",
  "to": "2026-07-06T22:00:00.000Z",
  "meetingCode": null,
  "participantFilter": null,
  "includeSpaceDetails": true,
  "includeParticipants": false,
  "includeParticipantSessions": false,
  "includeCalendarMatches": true,
  "includeArtifacts": true,
  "includeTranscriptEntries": true,
  "calendarId": "primary",
  "detailLevel": "full",
  "renderRequested": false,
  "recordCount": 1,
  "presentationGuidance": "Compact Meet records are returned by default. Use localStart/localEnd and compact participant sessions for attendance evidence. Use participantFilter to narrow to the user when possible. Request detailLevel=standard/full, includeArtifacts, or google_drive_get_file only for specific records needing deeper context.",
  "records": [
    {
      "name": "conferenceRecords/rec-1",
      "spaceName": "spaces/space-1",
      "meetingCode": "abc-defg-hij",
      "meetingUri": "https://meet.google.com/abc-defg-hij",
      "startTime": "2026-07-06T08:02:00Z",
      "endTime": "2026-07-06T08:55:00Z",
      "localStart": "06.07.2026, 10:02",
      "localEnd": "06.07.2026, 10:55",
      "expireTime": "2026-08-05T08:55:00Z",
      "participantCount": 0,
      "participants": [],
      "calendarMatches": [
        {
          "id": "ev-planning",
          "title": "Team planning",
          "htmlLink": "https://www.google.com/calendar/event?eid=ev-planning",
          "markdownLink": "[Team planning](https://www.google.com/calendar/event?eid=ev-planning)",
          "description": "Agenda: roadmap\\nSecond line",
          "start": "2026-07-06T10:00:00+02:00",
          "end": "2026-07-06T11:00:00+02:00",
          "localStart": "06.07.2026, 10:00",
          "localEnd": "06.07.2026, 11:00",
          "meetingCode": "abc-defg-hij",
          "responseStatus": "accepted",
          "overlapSeconds": 3180,
          "overlap": "53m",
          "matchReason": "same Meet code and overlapping time"
        }
      ],
      "artifacts": [
        {
          "kind": "transcript",
          "name": "conferenceRecords/rec-1/transcripts/t-1",
          "state": "FILE_GENERATED",
          "startTime": "2026-07-06T08:03:00Z",
          "endTime": "2026-07-06T08:54:00Z",
          "localStart": "06.07.2026, 10:03",
          "localEnd": "06.07.2026, 10:54",
          "driveFileId": "1TranscriptDocId_abcdefghijk",
          "documentId": "1TranscriptDocId_abcdefghijk",
          "webViewLink": "https://docs.google.com/document/d/1TranscriptDocId_abcdefghijk/edit",
          "exportUri": "https://docs.google.com/document/d/1TranscriptDocId_abcdefghijk/export?format=txt",
          "destination": {
            "document": "1TranscriptDocId_abcdefghijk",
            "exportUri": "https://docs.google.com/document/d/1TranscriptDocId_abcdefghijk/export?format=txt"
          },
          "entryCount": 2,
          "textPreview": "Hello everyone.\\nLet us start with the roadmap."
        },
        {
          "kind": "recording",
          "name": "conferenceRecords/rec-1/recordings/r-1",
          "state": "FILE_GENERATED",
          "startTime": "2026-07-06T08:02:30Z",
          "endTime": "2026-07-06T08:54:30Z",
          "localStart": "06.07.2026, 10:02",
          "localEnd": "06.07.2026, 10:54",
          "driveFileId": "1RecordingFileId_abcdefghij",
          "documentId": null,
          "webViewLink": "https://drive.google.com/file/d/1RecordingFileId_abcdefghij/view",
          "exportUri": "https://drive.google.com/file/d/1RecordingFileId_abcdefghij/view",
          "destination": {
            "file": "1RecordingFileId_abcdefghij",
            "exportUri": "https://drive.google.com/file/d/1RecordingFileId_abcdefghij/view"
          }
        }
      ],
      "artifactSummary": {
        "total": 2,
        "transcripts": 1,
        "recordings": 1,
        "driveBacked": 2,
        "errors": 0
      },
      "artifactErrors": []
    }
  ]
}`;

export const MEET_CALENDAR_MATCHES_REQUESTS = `https://meet.googleapis.com/v2/conferenceRecords?filter=start_time+%3E%3D+%222026-07-05T22%3A00%3A00.000Z%22+AND+start_time+%3C+%222026-07-06T22%3A00%3A00.000Z%22&pageSize=100
https://meet.googleapis.com/v2/spaces/space-1
https://www.googleapis.com/calendar/v3/calendars/primary/events?timeMin=2026-07-05T22%3A00%3A00.000Z&timeMax=2026-07-06T22%3A00%3A00.000Z&singleEvents=true&orderBy=startTime&maxResults=250&showDeleted=false&conferenceDataVersion=1&supportsAttachments=true
https://www.googleapis.com/calendar/v3/calendars/primary/events?timeMin=2026-07-05T22%3A00%3A00.000Z&timeMax=2026-07-06T22%3A00%3A00.000Z&singleEvents=true&orderBy=startTime&maxResults=250&showDeleted=false&conferenceDataVersion=1&supportsAttachments=true&pageToken=cal-page-2
https://meet.googleapis.com/v2/conferenceRecords/rec-1/transcripts?pageSize=100
https://meet.googleapis.com/v2/conferenceRecords/rec-1/transcripts/t-1/entries?pageSize=100
https://meet.googleapis.com/v2/conferenceRecords/rec-1/recordings?pageSize=100`;

export const MEET_TRANSCRIPTS_500 = `{
  "filter": "start_time >= \\"2026-07-05T22:00:00.000Z\\" AND start_time < \\"2026-07-06T22:00:00.000Z\\"",
  "date": "2026-07-06",
  "from": "2026-07-05T22:00:00.000Z",
  "to": "2026-07-06T22:00:00.000Z",
  "meetingCode": null,
  "participantFilter": null,
  "includeSpaceDetails": false,
  "includeParticipants": false,
  "includeParticipantSessions": false,
  "includeCalendarMatches": false,
  "includeArtifacts": true,
  "includeTranscriptEntries": true,
  "calendarId": "primary",
  "detailLevel": "full",
  "renderRequested": false,
  "recordCount": 1,
  "presentationGuidance": "Compact Meet records are returned by default. Use localStart/localEnd and compact participant sessions for attendance evidence. Use participantFilter to narrow to the user when possible. Request detailLevel=standard/full, includeArtifacts, or google_drive_get_file only for specific records needing deeper context.",
  "records": [
    {
      "name": "conferenceRecords/rec-1",
      "spaceName": "spaces/space-1",
      "meetingCode": null,
      "meetingUri": null,
      "startTime": "2026-07-06T08:02:00Z",
      "endTime": "2026-07-06T08:55:00Z",
      "localStart": "06.07.2026, 10:02",
      "localEnd": "06.07.2026, 10:55",
      "expireTime": "2026-08-05T08:55:00Z",
      "participantCount": 0,
      "participants": [],
      "calendarMatches": [],
      "artifacts": [
        {
          "kind": "recording",
          "name": "conferenceRecords/rec-1/recordings/r-1",
          "state": "FILE_GENERATED",
          "startTime": "2026-07-06T08:02:30Z",
          "endTime": "2026-07-06T08:54:30Z",
          "localStart": "06.07.2026, 10:02",
          "localEnd": "06.07.2026, 10:54",
          "driveFileId": "1RecordingFileId_abcdefghij",
          "documentId": null,
          "webViewLink": "https://drive.google.com/file/d/1RecordingFileId_abcdefghij/view",
          "exportUri": "https://drive.google.com/file/d/1RecordingFileId_abcdefghij/view",
          "destination": {
            "file": "1RecordingFileId_abcdefghij",
            "exportUri": "https://drive.google.com/file/d/1RecordingFileId_abcdefghij/view"
          }
        }
      ],
      "artifactSummary": {
        "total": 1,
        "transcripts": 0,
        "recordings": 1,
        "driveBacked": 1,
        "errors": 1
      },
      "artifactErrors": [
        "transcripts: Google Meet API returned HTTP 500: {\\"error\\":{\\"code\\":500,\\"message\\":\\"Internal error.\\",\\"status\\":\\"INTERNAL\\"}}"
      ]
    }
  ]
}`;

export const MEET_TRANSCRIPTS_500_REQUESTS = `https://meet.googleapis.com/v2/conferenceRecords?filter=start_time+%3E%3D+%222026-07-05T22%3A00%3A00.000Z%22+AND+start_time+%3C+%222026-07-06T22%3A00%3A00.000Z%22&pageSize=100
https://meet.googleapis.com/v2/conferenceRecords/rec-1/transcripts?pageSize=100
https://meet.googleapis.com/v2/conferenceRecords/rec-1/recordings?pageSize=100`;

export const MEET_RECORDINGS_500 = `{
  "filter": "start_time >= \\"2026-07-05T22:00:00.000Z\\" AND start_time < \\"2026-07-06T22:00:00.000Z\\"",
  "date": "2026-07-06",
  "from": "2026-07-05T22:00:00.000Z",
  "to": "2026-07-06T22:00:00.000Z",
  "meetingCode": null,
  "participantFilter": null,
  "includeSpaceDetails": false,
  "includeParticipants": false,
  "includeParticipantSessions": false,
  "includeCalendarMatches": false,
  "includeArtifacts": true,
  "includeTranscriptEntries": true,
  "calendarId": "primary",
  "detailLevel": "full",
  "renderRequested": false,
  "recordCount": 1,
  "presentationGuidance": "Compact Meet records are returned by default. Use localStart/localEnd and compact participant sessions for attendance evidence. Use participantFilter to narrow to the user when possible. Request detailLevel=standard/full, includeArtifacts, or google_drive_get_file only for specific records needing deeper context.",
  "records": [
    {
      "name": "conferenceRecords/rec-1",
      "spaceName": "spaces/space-1",
      "meetingCode": null,
      "meetingUri": null,
      "startTime": "2026-07-06T08:02:00Z",
      "endTime": "2026-07-06T08:55:00Z",
      "localStart": "06.07.2026, 10:02",
      "localEnd": "06.07.2026, 10:55",
      "expireTime": "2026-08-05T08:55:00Z",
      "participantCount": 0,
      "participants": [],
      "calendarMatches": [],
      "artifacts": [
        {
          "kind": "transcript",
          "name": "conferenceRecords/rec-1/transcripts/t-1",
          "state": "FILE_GENERATED",
          "startTime": "2026-07-06T08:03:00Z",
          "endTime": "2026-07-06T08:54:00Z",
          "localStart": "06.07.2026, 10:03",
          "localEnd": "06.07.2026, 10:54",
          "driveFileId": "1TranscriptDocId_abcdefghijk",
          "documentId": "1TranscriptDocId_abcdefghijk",
          "webViewLink": "https://docs.google.com/document/d/1TranscriptDocId_abcdefghijk/edit",
          "exportUri": "https://docs.google.com/document/d/1TranscriptDocId_abcdefghijk/export?format=txt",
          "destination": {
            "document": "1TranscriptDocId_abcdefghijk",
            "exportUri": "https://docs.google.com/document/d/1TranscriptDocId_abcdefghijk/export?format=txt"
          },
          "entryCount": 2,
          "textPreview": "Hello everyone.\\nLet us start with the roadmap."
        }
      ],
      "artifactSummary": {
        "total": 1,
        "transcripts": 1,
        "recordings": 0,
        "driveBacked": 1,
        "errors": 1
      },
      "artifactErrors": [
        "recordings: Google Meet API returned HTTP 500: {\\"error\\":{\\"code\\":500,\\"message\\":\\"Internal error.\\",\\"status\\":\\"INTERNAL\\"}}"
      ]
    }
  ]
}`;

export const MEET_RECORDINGS_500_REQUESTS = `https://meet.googleapis.com/v2/conferenceRecords?filter=start_time+%3E%3D+%222026-07-05T22%3A00%3A00.000Z%22+AND+start_time+%3C+%222026-07-06T22%3A00%3A00.000Z%22&pageSize=100
https://meet.googleapis.com/v2/conferenceRecords/rec-1/transcripts?pageSize=100
https://meet.googleapis.com/v2/conferenceRecords/rec-1/transcripts/t-1/entries?pageSize=100
https://meet.googleapis.com/v2/conferenceRecords/rec-1/recordings?pageSize=100`;

export const MEET_ENTRIES_500 = `{
  "filter": "start_time >= \\"2026-07-05T22:00:00.000Z\\" AND start_time < \\"2026-07-06T22:00:00.000Z\\"",
  "date": "2026-07-06",
  "from": "2026-07-05T22:00:00.000Z",
  "to": "2026-07-06T22:00:00.000Z",
  "meetingCode": null,
  "participantFilter": null,
  "includeSpaceDetails": false,
  "includeParticipants": false,
  "includeParticipantSessions": false,
  "includeCalendarMatches": false,
  "includeArtifacts": true,
  "includeTranscriptEntries": true,
  "calendarId": "primary",
  "detailLevel": "full",
  "renderRequested": false,
  "recordCount": 1,
  "presentationGuidance": "Compact Meet records are returned by default. Use localStart/localEnd and compact participant sessions for attendance evidence. Use participantFilter to narrow to the user when possible. Request detailLevel=standard/full, includeArtifacts, or google_drive_get_file only for specific records needing deeper context.",
  "records": [
    {
      "name": "conferenceRecords/rec-1",
      "spaceName": "spaces/space-1",
      "meetingCode": null,
      "meetingUri": null,
      "startTime": "2026-07-06T08:02:00Z",
      "endTime": "2026-07-06T08:55:00Z",
      "localStart": "06.07.2026, 10:02",
      "localEnd": "06.07.2026, 10:55",
      "expireTime": "2026-08-05T08:55:00Z",
      "participantCount": 0,
      "participants": [],
      "calendarMatches": [],
      "artifacts": [
        {
          "kind": "transcript",
          "name": "conferenceRecords/rec-1/transcripts/t-1",
          "state": "FILE_GENERATED",
          "startTime": "2026-07-06T08:03:00Z",
          "endTime": "2026-07-06T08:54:00Z",
          "localStart": "06.07.2026, 10:03",
          "localEnd": "06.07.2026, 10:54",
          "driveFileId": "1TranscriptDocId_abcdefghijk",
          "documentId": "1TranscriptDocId_abcdefghijk",
          "webViewLink": "https://docs.google.com/document/d/1TranscriptDocId_abcdefghijk/edit",
          "exportUri": "https://docs.google.com/document/d/1TranscriptDocId_abcdefghijk/export?format=txt",
          "destination": {
            "document": "1TranscriptDocId_abcdefghijk",
            "exportUri": "https://docs.google.com/document/d/1TranscriptDocId_abcdefghijk/export?format=txt"
          },
          "entryCount": null,
          "textPreview": "Could not load transcript entries: Google Meet API returned HTTP 500: {\\"error\\":{\\"code\\":500,\\"message\\":\\"Internal error.\\",\\"status\\":\\"INTERNAL\\"}}"
        },
        {
          "kind": "recording",
          "name": "conferenceRecords/rec-1/recordings/r-1",
          "state": "FILE_GENERATED",
          "startTime": "2026-07-06T08:02:30Z",
          "endTime": "2026-07-06T08:54:30Z",
          "localStart": "06.07.2026, 10:02",
          "localEnd": "06.07.2026, 10:54",
          "driveFileId": "1RecordingFileId_abcdefghij",
          "documentId": null,
          "webViewLink": "https://drive.google.com/file/d/1RecordingFileId_abcdefghij/view",
          "exportUri": "https://drive.google.com/file/d/1RecordingFileId_abcdefghij/view",
          "destination": {
            "file": "1RecordingFileId_abcdefghij",
            "exportUri": "https://drive.google.com/file/d/1RecordingFileId_abcdefghij/view"
          }
        }
      ],
      "artifactSummary": {
        "total": 2,
        "transcripts": 1,
        "recordings": 1,
        "driveBacked": 2,
        "errors": 0
      },
      "artifactErrors": []
    }
  ]
}`;

export const MEET_ENTRIES_500_REQUESTS = `https://meet.googleapis.com/v2/conferenceRecords?filter=start_time+%3E%3D+%222026-07-05T22%3A00%3A00.000Z%22+AND+start_time+%3C+%222026-07-06T22%3A00%3A00.000Z%22&pageSize=100
https://meet.googleapis.com/v2/conferenceRecords/rec-1/transcripts?pageSize=100
https://meet.googleapis.com/v2/conferenceRecords/rec-1/transcripts/t-1/entries?pageSize=100
https://meet.googleapis.com/v2/conferenceRecords/rec-1/recordings?pageSize=100`;

export const MEET_TRANSCRIPTS_401 = `{
  "filter": "start_time >= \\"2026-07-05T22:00:00.000Z\\" AND start_time < \\"2026-07-06T22:00:00.000Z\\"",
  "date": "2026-07-06",
  "from": "2026-07-05T22:00:00.000Z",
  "to": "2026-07-06T22:00:00.000Z",
  "meetingCode": null,
  "participantFilter": null,
  "includeSpaceDetails": false,
  "includeParticipants": false,
  "includeParticipantSessions": false,
  "includeCalendarMatches": false,
  "includeArtifacts": true,
  "includeTranscriptEntries": true,
  "calendarId": "primary",
  "detailLevel": "full",
  "renderRequested": false,
  "recordCount": 1,
  "presentationGuidance": "Compact Meet records are returned by default. Use localStart/localEnd and compact participant sessions for attendance evidence. Use participantFilter to narrow to the user when possible. Request detailLevel=standard/full, includeArtifacts, or google_drive_get_file only for specific records needing deeper context.",
  "records": [
    {
      "name": "conferenceRecords/rec-1",
      "spaceName": "spaces/space-1",
      "meetingCode": null,
      "meetingUri": null,
      "startTime": "2026-07-06T08:02:00Z",
      "endTime": "2026-07-06T08:55:00Z",
      "localStart": "06.07.2026, 10:02",
      "localEnd": "06.07.2026, 10:55",
      "expireTime": "2026-08-05T08:55:00Z",
      "participantCount": 0,
      "participants": [],
      "calendarMatches": [],
      "artifacts": [
        {
          "kind": "recording",
          "name": "conferenceRecords/rec-1/recordings/r-1",
          "state": "FILE_GENERATED",
          "startTime": "2026-07-06T08:02:30Z",
          "endTime": "2026-07-06T08:54:30Z",
          "localStart": "06.07.2026, 10:02",
          "localEnd": "06.07.2026, 10:54",
          "driveFileId": "1RecordingFileId_abcdefghij",
          "documentId": null,
          "webViewLink": "https://drive.google.com/file/d/1RecordingFileId_abcdefghij/view",
          "exportUri": "https://drive.google.com/file/d/1RecordingFileId_abcdefghij/view",
          "destination": {
            "file": "1RecordingFileId_abcdefghij",
            "exportUri": "https://drive.google.com/file/d/1RecordingFileId_abcdefghij/view"
          }
        }
      ],
      "artifactSummary": {
        "total": 1,
        "transcripts": 0,
        "recordings": 1,
        "driveBacked": 1,
        "errors": 1
      },
      "artifactErrors": [
        "transcripts: Google Meet API returned HTTP 401: {\\"error\\":{\\"code\\":401,\\"message\\":\\"Request had invalid authentication credentials.\\",\\"status\\":\\"UNAUTHENTICATED\\"}}"
      ]
    }
  ]
}`;

export const MEET_TRANSCRIPTS_401_REQUESTS = `https://meet.googleapis.com/v2/conferenceRecords?filter=start_time+%3E%3D+%222026-07-05T22%3A00%3A00.000Z%22+AND+start_time+%3C+%222026-07-06T22%3A00%3A00.000Z%22&pageSize=100
https://meet.googleapis.com/v2/conferenceRecords/rec-1/transcripts?pageSize=100
https://meet.googleapis.com/v2/conferenceRecords/rec-1/recordings?pageSize=100`;

export const MEET_RECORDINGS_401 = `{
  "filter": "start_time >= \\"2026-07-05T22:00:00.000Z\\" AND start_time < \\"2026-07-06T22:00:00.000Z\\"",
  "date": "2026-07-06",
  "from": "2026-07-05T22:00:00.000Z",
  "to": "2026-07-06T22:00:00.000Z",
  "meetingCode": null,
  "participantFilter": null,
  "includeSpaceDetails": false,
  "includeParticipants": false,
  "includeParticipantSessions": false,
  "includeCalendarMatches": false,
  "includeArtifacts": true,
  "includeTranscriptEntries": true,
  "calendarId": "primary",
  "detailLevel": "full",
  "renderRequested": false,
  "recordCount": 1,
  "presentationGuidance": "Compact Meet records are returned by default. Use localStart/localEnd and compact participant sessions for attendance evidence. Use participantFilter to narrow to the user when possible. Request detailLevel=standard/full, includeArtifacts, or google_drive_get_file only for specific records needing deeper context.",
  "records": [
    {
      "name": "conferenceRecords/rec-1",
      "spaceName": "spaces/space-1",
      "meetingCode": null,
      "meetingUri": null,
      "startTime": "2026-07-06T08:02:00Z",
      "endTime": "2026-07-06T08:55:00Z",
      "localStart": "06.07.2026, 10:02",
      "localEnd": "06.07.2026, 10:55",
      "expireTime": "2026-08-05T08:55:00Z",
      "participantCount": 0,
      "participants": [],
      "calendarMatches": [],
      "artifacts": [
        {
          "kind": "transcript",
          "name": "conferenceRecords/rec-1/transcripts/t-1",
          "state": "FILE_GENERATED",
          "startTime": "2026-07-06T08:03:00Z",
          "endTime": "2026-07-06T08:54:00Z",
          "localStart": "06.07.2026, 10:03",
          "localEnd": "06.07.2026, 10:54",
          "driveFileId": "1TranscriptDocId_abcdefghijk",
          "documentId": "1TranscriptDocId_abcdefghijk",
          "webViewLink": "https://docs.google.com/document/d/1TranscriptDocId_abcdefghijk/edit",
          "exportUri": "https://docs.google.com/document/d/1TranscriptDocId_abcdefghijk/export?format=txt",
          "destination": {
            "document": "1TranscriptDocId_abcdefghijk",
            "exportUri": "https://docs.google.com/document/d/1TranscriptDocId_abcdefghijk/export?format=txt"
          },
          "entryCount": 2,
          "textPreview": "Hello everyone.\\nLet us start with the roadmap."
        }
      ],
      "artifactSummary": {
        "total": 1,
        "transcripts": 1,
        "recordings": 0,
        "driveBacked": 1,
        "errors": 1
      },
      "artifactErrors": [
        "recordings: Google Meet API returned HTTP 401: {\\"error\\":{\\"code\\":401,\\"message\\":\\"Request had invalid authentication credentials.\\",\\"status\\":\\"UNAUTHENTICATED\\"}}"
      ]
    }
  ]
}`;

export const MEET_RECORDINGS_401_REQUESTS = `https://meet.googleapis.com/v2/conferenceRecords?filter=start_time+%3E%3D+%222026-07-05T22%3A00%3A00.000Z%22+AND+start_time+%3C+%222026-07-06T22%3A00%3A00.000Z%22&pageSize=100
https://meet.googleapis.com/v2/conferenceRecords/rec-1/transcripts?pageSize=100
https://meet.googleapis.com/v2/conferenceRecords/rec-1/transcripts/t-1/entries?pageSize=100
https://meet.googleapis.com/v2/conferenceRecords/rec-1/recordings?pageSize=100`;

export const MEET_ENTRIES_401 = `{
  "filter": "start_time >= \\"2026-07-05T22:00:00.000Z\\" AND start_time < \\"2026-07-06T22:00:00.000Z\\"",
  "date": "2026-07-06",
  "from": "2026-07-05T22:00:00.000Z",
  "to": "2026-07-06T22:00:00.000Z",
  "meetingCode": null,
  "participantFilter": null,
  "includeSpaceDetails": false,
  "includeParticipants": false,
  "includeParticipantSessions": false,
  "includeCalendarMatches": false,
  "includeArtifacts": true,
  "includeTranscriptEntries": true,
  "calendarId": "primary",
  "detailLevel": "full",
  "renderRequested": false,
  "recordCount": 1,
  "presentationGuidance": "Compact Meet records are returned by default. Use localStart/localEnd and compact participant sessions for attendance evidence. Use participantFilter to narrow to the user when possible. Request detailLevel=standard/full, includeArtifacts, or google_drive_get_file only for specific records needing deeper context.",
  "records": [
    {
      "name": "conferenceRecords/rec-1",
      "spaceName": "spaces/space-1",
      "meetingCode": null,
      "meetingUri": null,
      "startTime": "2026-07-06T08:02:00Z",
      "endTime": "2026-07-06T08:55:00Z",
      "localStart": "06.07.2026, 10:02",
      "localEnd": "06.07.2026, 10:55",
      "expireTime": "2026-08-05T08:55:00Z",
      "participantCount": 0,
      "participants": [],
      "calendarMatches": [],
      "artifacts": [
        {
          "kind": "transcript",
          "name": "conferenceRecords/rec-1/transcripts/t-1",
          "state": "FILE_GENERATED",
          "startTime": "2026-07-06T08:03:00Z",
          "endTime": "2026-07-06T08:54:00Z",
          "localStart": "06.07.2026, 10:03",
          "localEnd": "06.07.2026, 10:54",
          "driveFileId": "1TranscriptDocId_abcdefghijk",
          "documentId": "1TranscriptDocId_abcdefghijk",
          "webViewLink": "https://docs.google.com/document/d/1TranscriptDocId_abcdefghijk/edit",
          "exportUri": "https://docs.google.com/document/d/1TranscriptDocId_abcdefghijk/export?format=txt",
          "destination": {
            "document": "1TranscriptDocId_abcdefghijk",
            "exportUri": "https://docs.google.com/document/d/1TranscriptDocId_abcdefghijk/export?format=txt"
          },
          "entryCount": null,
          "textPreview": "Could not load transcript entries: Google Meet API returned HTTP 401: {\\"error\\":{\\"code\\":401,\\"message\\":\\"Request had invalid authentication credentials.\\",\\"status\\":\\"UNAUTHENTICATED\\"}}"
        },
        {
          "kind": "recording",
          "name": "conferenceRecords/rec-1/recordings/r-1",
          "state": "FILE_GENERATED",
          "startTime": "2026-07-06T08:02:30Z",
          "endTime": "2026-07-06T08:54:30Z",
          "localStart": "06.07.2026, 10:02",
          "localEnd": "06.07.2026, 10:54",
          "driveFileId": "1RecordingFileId_abcdefghij",
          "documentId": null,
          "webViewLink": "https://drive.google.com/file/d/1RecordingFileId_abcdefghij/view",
          "exportUri": "https://drive.google.com/file/d/1RecordingFileId_abcdefghij/view",
          "destination": {
            "file": "1RecordingFileId_abcdefghij",
            "exportUri": "https://drive.google.com/file/d/1RecordingFileId_abcdefghij/view"
          }
        }
      ],
      "artifactSummary": {
        "total": 2,
        "transcripts": 1,
        "recordings": 1,
        "driveBacked": 2,
        "errors": 0
      },
      "artifactErrors": []
    }
  ]
}`;

export const MEET_ENTRIES_401_REQUESTS = `https://meet.googleapis.com/v2/conferenceRecords?filter=start_time+%3E%3D+%222026-07-05T22%3A00%3A00.000Z%22+AND+start_time+%3C+%222026-07-06T22%3A00%3A00.000Z%22&pageSize=100
https://meet.googleapis.com/v2/conferenceRecords/rec-1/transcripts?pageSize=100
https://meet.googleapis.com/v2/conferenceRecords/rec-1/transcripts/t-1/entries?pageSize=100
https://meet.googleapis.com/v2/conferenceRecords/rec-1/recordings?pageSize=100`;

export const MEET_TRANSCRIPTS_403_SCOPE = `{
  "filter": "start_time >= \\"2026-07-05T22:00:00.000Z\\" AND start_time < \\"2026-07-06T22:00:00.000Z\\"",
  "date": "2026-07-06",
  "from": "2026-07-05T22:00:00.000Z",
  "to": "2026-07-06T22:00:00.000Z",
  "meetingCode": null,
  "participantFilter": null,
  "includeSpaceDetails": false,
  "includeParticipants": false,
  "includeParticipantSessions": false,
  "includeCalendarMatches": false,
  "includeArtifacts": true,
  "includeTranscriptEntries": true,
  "calendarId": "primary",
  "detailLevel": "full",
  "renderRequested": false,
  "recordCount": 1,
  "presentationGuidance": "Compact Meet records are returned by default. Use localStart/localEnd and compact participant sessions for attendance evidence. Use participantFilter to narrow to the user when possible. Request detailLevel=standard/full, includeArtifacts, or google_drive_get_file only for specific records needing deeper context.",
  "records": [
    {
      "name": "conferenceRecords/rec-1",
      "spaceName": "spaces/space-1",
      "meetingCode": null,
      "meetingUri": null,
      "startTime": "2026-07-06T08:02:00Z",
      "endTime": "2026-07-06T08:55:00Z",
      "localStart": "06.07.2026, 10:02",
      "localEnd": "06.07.2026, 10:55",
      "expireTime": "2026-08-05T08:55:00Z",
      "participantCount": 0,
      "participants": [],
      "calendarMatches": [],
      "artifacts": [
        {
          "kind": "recording",
          "name": "conferenceRecords/rec-1/recordings/r-1",
          "state": "FILE_GENERATED",
          "startTime": "2026-07-06T08:02:30Z",
          "endTime": "2026-07-06T08:54:30Z",
          "localStart": "06.07.2026, 10:02",
          "localEnd": "06.07.2026, 10:54",
          "driveFileId": "1RecordingFileId_abcdefghij",
          "documentId": null,
          "webViewLink": "https://drive.google.com/file/d/1RecordingFileId_abcdefghij/view",
          "exportUri": "https://drive.google.com/file/d/1RecordingFileId_abcdefghij/view",
          "destination": {
            "file": "1RecordingFileId_abcdefghij",
            "exportUri": "https://drive.google.com/file/d/1RecordingFileId_abcdefghij/view"
          }
        }
      ],
      "artifactSummary": {
        "total": 1,
        "transcripts": 0,
        "recordings": 1,
        "driveBacked": 1,
        "errors": 1
      },
      "artifactErrors": [
        "transcripts: Google Meet API returned HTTP 403: {\\"error\\":{\\"code\\":403,\\"message\\":\\"Request had insufficient authentication scopes.\\",\\"errors\\":[{\\"message\\":\\"Insufficient Permission\\",\\"domain\\":\\"global\\",\\"reason\\":\\"insufficientPermissions\\"}],\\"status\\":\\"PERMISSION_DENIED\\"}}"
      ]
    }
  ]
}`;

export const MEET_TRANSCRIPTS_403_SCOPE_REQUESTS = `https://meet.googleapis.com/v2/conferenceRecords?filter=start_time+%3E%3D+%222026-07-05T22%3A00%3A00.000Z%22+AND+start_time+%3C+%222026-07-06T22%3A00%3A00.000Z%22&pageSize=100
https://meet.googleapis.com/v2/conferenceRecords/rec-1/transcripts?pageSize=100
https://meet.googleapis.com/v2/conferenceRecords/rec-1/recordings?pageSize=100`;

export const MEET_ENTRIES_403_SCOPE = `{
  "filter": "start_time >= \\"2026-07-05T22:00:00.000Z\\" AND start_time < \\"2026-07-06T22:00:00.000Z\\"",
  "date": "2026-07-06",
  "from": "2026-07-05T22:00:00.000Z",
  "to": "2026-07-06T22:00:00.000Z",
  "meetingCode": null,
  "participantFilter": null,
  "includeSpaceDetails": false,
  "includeParticipants": false,
  "includeParticipantSessions": false,
  "includeCalendarMatches": false,
  "includeArtifacts": true,
  "includeTranscriptEntries": true,
  "calendarId": "primary",
  "detailLevel": "full",
  "renderRequested": false,
  "recordCount": 1,
  "presentationGuidance": "Compact Meet records are returned by default. Use localStart/localEnd and compact participant sessions for attendance evidence. Use participantFilter to narrow to the user when possible. Request detailLevel=standard/full, includeArtifacts, or google_drive_get_file only for specific records needing deeper context.",
  "records": [
    {
      "name": "conferenceRecords/rec-1",
      "spaceName": "spaces/space-1",
      "meetingCode": null,
      "meetingUri": null,
      "startTime": "2026-07-06T08:02:00Z",
      "endTime": "2026-07-06T08:55:00Z",
      "localStart": "06.07.2026, 10:02",
      "localEnd": "06.07.2026, 10:55",
      "expireTime": "2026-08-05T08:55:00Z",
      "participantCount": 0,
      "participants": [],
      "calendarMatches": [],
      "artifacts": [
        {
          "kind": "transcript",
          "name": "conferenceRecords/rec-1/transcripts/t-1",
          "state": "FILE_GENERATED",
          "startTime": "2026-07-06T08:03:00Z",
          "endTime": "2026-07-06T08:54:00Z",
          "localStart": "06.07.2026, 10:03",
          "localEnd": "06.07.2026, 10:54",
          "driveFileId": "1TranscriptDocId_abcdefghijk",
          "documentId": "1TranscriptDocId_abcdefghijk",
          "webViewLink": "https://docs.google.com/document/d/1TranscriptDocId_abcdefghijk/edit",
          "exportUri": "https://docs.google.com/document/d/1TranscriptDocId_abcdefghijk/export?format=txt",
          "destination": {
            "document": "1TranscriptDocId_abcdefghijk",
            "exportUri": "https://docs.google.com/document/d/1TranscriptDocId_abcdefghijk/export?format=txt"
          },
          "entryCount": null,
          "textPreview": "Could not load transcript entries: Google Meet API returned HTTP 403: {\\"error\\":{\\"code\\":403,\\"message\\":\\"Request had insufficient authentication scopes.\\",\\"status\\":\\"PERMISSION_DENIED\\",\\"details\\":[{\\"@type\\":\\"type.googleapis.com/google.rpc.ErrorInfo\\",\\"reason\\":\\"ACCESS_TOKEN_SCOPE_INSUFFICIENT\\",\\"domain\\":\\"googleapis.com\\",\\"metadata\\":{\\"service\\":\\"meet.googleapis.com\\"}}]}}"
        },
        {
          "kind": "recording",
          "name": "conferenceRecords/rec-1/recordings/r-1",
          "state": "FILE_GENERATED",
          "startTime": "2026-07-06T08:02:30Z",
          "endTime": "2026-07-06T08:54:30Z",
          "localStart": "06.07.2026, 10:02",
          "localEnd": "06.07.2026, 10:54",
          "driveFileId": "1RecordingFileId_abcdefghij",
          "documentId": null,
          "webViewLink": "https://drive.google.com/file/d/1RecordingFileId_abcdefghij/view",
          "exportUri": "https://drive.google.com/file/d/1RecordingFileId_abcdefghij/view",
          "destination": {
            "file": "1RecordingFileId_abcdefghij",
            "exportUri": "https://drive.google.com/file/d/1RecordingFileId_abcdefghij/view"
          }
        }
      ],
      "artifactSummary": {
        "total": 2,
        "transcripts": 1,
        "recordings": 1,
        "driveBacked": 2,
        "errors": 0
      },
      "artifactErrors": []
    }
  ]
}`;

export const MEET_ENTRIES_403_SCOPE_REQUESTS = `https://meet.googleapis.com/v2/conferenceRecords?filter=start_time+%3E%3D+%222026-07-05T22%3A00%3A00.000Z%22+AND+start_time+%3C+%222026-07-06T22%3A00%3A00.000Z%22&pageSize=100
https://meet.googleapis.com/v2/conferenceRecords/rec-1/transcripts?pageSize=100
https://meet.googleapis.com/v2/conferenceRecords/rec-1/transcripts/t-1/entries?pageSize=100
https://meet.googleapis.com/v2/conferenceRecords/rec-1/recordings?pageSize=100`;
