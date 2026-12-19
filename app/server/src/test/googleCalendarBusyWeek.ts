import {
  fakeMeetCode,
  type FakeCalendarRow,
} from "./googleCalendarRangeFake.ts";

// IDs are in chronological order, including the fixture's order for the
// Tuesday 10:00 tie. No expected IDs are derived from the production filter.
const ids = [
  "mon-offsite",
  "mon-planning",
  "mon-support",
  "mon-peer",
  "mon-design",
  "mon-sales",
  "mon-lab",
  "mon-ops",
  "tue-offsite",
  "tue-1",
  "tue-2",
  "tue-3",
  "tue-4",
  "tue-5",
  "tue-6",
  "tue-7",
  "tue-8",
  "wed-1",
  "wed-2",
  "wed-3",
  "wed-4",
  "wed-5",
  "wed-6",
  "wed-7",
  "thu-1",
  "thu-2",
  "thu-3",
  "thu-4",
  "thu-5",
  "thu-6",
  "thu-7",
  "thu-8",
  "fri-1",
  "fri-2",
  "fri-3",
  "fri-4",
  "fri-5",
  "fri-6",
  "fri-7",
  "fri-8",
];

export const BUSY_WEEK_ARGS = {
  from: "2026-07-05T22:00:00Z",
  to: "2026-07-10T22:00:00Z",
};
export const BUSY_WEEK_ALL_ELIGIBLE = [
  "mon-offsite",
  "mon-planning",
  "mon-support",
  "mon-peer",
  "mon-design",
  "mon-sales",
  "mon-lab",
  "mon-ops",
  "tue-offsite",
  "tue-1",
  "tue-2",
  "tue-3",
  "tue-4",
  "tue-5",
  "tue-6",
  "tue-7",
  "tue-8",
  "wed-1",
  "wed-2",
  "wed-3",
  "wed-4",
  "wed-5",
  "wed-6",
  "thu-1",
  "thu-2",
  "thu-3",
  "thu-4",
  "thu-5",
  "thu-6",
  "thu-7",
  "thu-8",
  "fri-1",
  "fri-2",
  "fri-3",
  "fri-4",
  "fri-5",
  "fri-6",
  "fri-7",
  "fri-8",
];
export const BUSY_WEEK_ACCEPTED = [
  "mon-offsite",
  "mon-planning",
  "mon-support",
  "mon-design",
  "mon-sales",
  "mon-lab",
  "mon-ops",
  "tue-offsite",
  "tue-1",
  "tue-2",
  "tue-3",
  "tue-4",
  "tue-5",
  "tue-6",
  "tue-7",
  "tue-8",
  "wed-1",
  "wed-2",
  "wed-3",
  "wed-4",
  "wed-5",
  "wed-6",
  "thu-1",
  "thu-2",
  "thu-3",
  "thu-4",
  "thu-5",
  "thu-6",
  "thu-7",
  "thu-8",
  "fri-1",
  "fri-2",
  "fri-3",
  "fri-5",
  "fri-6",
  "fri-7",
  "fri-8",
];
export const BUSY_TUESDAY = [
  "tue-offsite",
  "tue-1",
  "tue-2",
  "tue-3",
  "tue-4",
  "tue-5",
  "tue-6",
  "tue-7",
  "tue-8",
];
export const BUSY_MEET_RECORDS = [
  "mon-planning",
  "mon-support",
  "mon-peer",
  "mon-design",
  "mon-sales",
  "mon-lab",
  "mon-ops",
  "tue-1",
  "tue-2",
  "tue-3",
];

const slot = (day: number, hour: number) =>
  `2026-07-${String(day).padStart(2, "0")}T${String(hour).padStart(2, "0")}:00:00+02:00`;

export const BUSY_WEEK_ROWS: FakeCalendarRow[] = ids.map((id, index) => {
  const day =
    index < 8 ? 6 : index < 17 ? 7 : index < 24 ? 8 : index < 32 ? 9 : 10;
  const firstSlot =
    index < 8 ? 0 : index < 17 ? 8 : index < 24 ? 17 : index < 32 ? 24 : 32;
  const hour = day === 7 ? 10 : 9 + index - firstSlot;
  const allDay = index === 0 || index === 8;
  const duration = [2, 12, 21, 33].includes(index) ? 4 : 1;
  const code = fakeMeetCode(index);
  const join =
    index === 25
      ? "https://zoom.us/j/5550100"
      : index === 26
        ? "https://teams.microsoft.com/l/meetup-join/synthetic"
        : undefined;
  const title = [
    "リリース準備のレビュー",
    "Projektplanung und Wochenstart",
    "Roadmap review: milestones and decisions",
    "Weekly team sync and cross-team updates 📅",
    "跨团队交接与下一周安排",
    "Operations handoff and backlog review",
  ][index % 6]!;
  return {
    id,
    summary: `${title} / ${id}${index % 2 ? " with the regional delivery and support team" : ""}`,
    status: index === 23 ? "cancelled" : "confirmed",
    start: allDay ? { date: `2026-07-0${day}` } : { dateTime: slot(day, hour) },
    end: allDay
      ? { date: `2026-07-0${day + 1}` }
      : { dateTime: slot(day, hour + duration) },
    htmlLink: `https://www.google.com/calendar/event?eid=${Buffer.from(`${id.padEnd(30, "Z")} calendar@example.test`).toString("base64url")}`,
    description: `<p>Agenda for ${id}. ${join ? `<a href="${join}">Join call</a>` : ""}</p><p>${"Dial-in details and meeting instructions. ".repeat(37 + ((index * 13) % 58))}</p>`,
    attendees: [
      {
        self: true,
        responseStatus: [3, 35].includes(index) ? "declined" : "accepted",
      },
      ...Array.from({ length: 7 + (index % 18) }, (_, n) => ({
        email: `attendee-${n}@example.test`,
        displayName: `Attendee ${n}`,
        responseStatus: "accepted",
      })),
    ],
    ...((index === 27 || (index > 0 && index < 26)) && !allDay && !join
      ? {
          conferenceData: {
            conferenceId: code,
            conferenceSolution: {
              key: { type: "hangoutsMeet" },
              name: "Google Meet",
            },
            entryPoints: [
              {
                entryPointType: "video",
                uri: `https://meet.google.com/${code}`,
                meetingCode: code,
              },
              {
                entryPointType: "phone",
                uri: "tel:+10000000000",
                pin: "123456",
                label: "Synthetic number",
              },
              { entryPointType: "more", uri: `https://tel.meet/${code}` },
            ],
          },
        }
      : {}),
    ...([1, 5, 12, 22, 27, 38].includes(index)
      ? {
          attachments: [
            {
              fileId: `notes-${id}`,
              title: "Synthetic meeting notes",
              mimeType: "application/vnd.google-apps.document",
              fileUrl: `https://docs.google.com/document/d/notes-${id}/edit`,
            },
          ],
        }
      : {}),
  };
});
