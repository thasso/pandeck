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

// Independent digest oracle: local slots, capped title prefixes and flags from the fixture above/below.
const jp = "リリース準備のレビュー /…";
const review = "Roadmap review: milestones and deci…";
const sync = "Weekly team sync and cross-team upd…";
const zh = "跨团队交接与下一周安排 /…";
const ops = "Operations handoff and backlog revi…";
export const BUSY_WEEK_DIGEST_ROWS = [
  ["mon-offsite", "2026-07-06", ["all-day", "all-day", jp, "accepted", "", 8]],
  [
    "mon-planning",
    "2026-07-06",
    [
      "10:00",
      "11:00",
      "Projektplanung und Wochenstart / mo…",
      "accepted",
      "MN",
      9,
    ],
  ],
  [
    "mon-support",
    "2026-07-06",
    ["11:00", "15:00", review, "accepted", "MN", 10],
  ],
  ["mon-peer", "2026-07-06", ["12:00", "13:00", sync, "declined", "MN", 11]],
  ["mon-design", "2026-07-06", ["13:00", "14:00", zh, "accepted", "MN", 12]],
  ["mon-sales", "2026-07-06", ["14:00", "15:00", ops, "accepted", "MN", 13]],
  ["mon-lab", "2026-07-06", ["15:00", "16:00", jp, "accepted", "MN", 14]],
  [
    "mon-ops",
    "2026-07-06",
    [
      "16:00",
      "17:00",
      "Projektplanung und Wochenstart / mo…",
      "accepted",
      "MN",
      15,
    ],
  ],
  [
    "tue-offsite",
    "2026-07-07",
    ["all-day", "all-day", review, "accepted", "", 16],
  ],
  ["tue-1", "2026-07-07", ["10:00", "11:00", sync, "accepted", "MN", 17]],
  ["tue-2", "2026-07-07", ["10:00", "11:00", zh, "accepted", "MN", 18]],
  ["tue-3", "2026-07-07", ["10:00", "11:00", ops, "accepted", "MN", 19]],
  ["tue-4", "2026-07-07", ["10:00", "14:00", jp, "accepted", "MN", 20]],
  [
    "tue-5",
    "2026-07-07",
    [
      "10:00",
      "11:00",
      "Projektplanung und Wochenstart / tu…",
      "accepted",
      "M",
      21,
    ],
  ],
  ["tue-6", "2026-07-07", ["10:00", "11:00", review, "accepted", "M", 22]],
  ["tue-7", "2026-07-07", ["10:00", "11:00", sync, "accepted", "M", 23]],
  ["tue-8", "2026-07-07", ["10:00", "11:00", zh, "accepted", "M", 24]],
  ["wed-1", "2026-07-08", ["09:00", "10:00", ops, "accepted", "M", 25]],
  ["wed-2", "2026-07-08", ["10:00", "11:00", jp, "accepted", "M", 8]],
  [
    "wed-3",
    "2026-07-08",
    [
      "11:00",
      "12:00",
      "Projektplanung und Wochenstart / we…",
      "accepted",
      "M",
      9,
    ],
  ],
  ["wed-4", "2026-07-08", ["12:00", "13:00", review, "accepted", "M", 10]],
  ["wed-5", "2026-07-08", ["13:00", "17:00", sync, "accepted", "M", 11]],
  ["wed-6", "2026-07-08", ["14:00", "15:00", zh, "accepted", "MN", 12]],
  ["thu-1", "2026-07-09", ["09:00", "10:00", jp, "accepted", "M", 14]],
  [
    "thu-2",
    "2026-07-09",
    [
      "10:00",
      "11:00",
      "Projektplanung und Wochenstart / th…",
      "accepted",
      "",
      15,
    ],
  ],
  ["thu-3", "2026-07-09", ["11:00", "12:00", review, "accepted", "", 16]],
  ["thu-4", "2026-07-09", ["12:00", "13:00", sync, "accepted", "MN", 17]],
  ["thu-5", "2026-07-09", ["13:00", "14:00", zh, "accepted", "", 18]],
  ["thu-6", "2026-07-09", ["14:00", "15:00", ops, "accepted", "", 19]],
  ["thu-7", "2026-07-09", ["15:00", "16:00", jp, "accepted", "", 20]],
  [
    "thu-8",
    "2026-07-09",
    [
      "16:00",
      "17:00",
      "Projektplanung und Wochenstart / th…",
      "accepted",
      "",
      21,
    ],
  ],
  ["fri-1", "2026-07-10", ["09:00", "10:00", review, "accepted", "", 22]],
  ["fri-2", "2026-07-10", ["10:00", "14:00", sync, "accepted", "", 23]],
  ["fri-3", "2026-07-10", ["11:00", "12:00", zh, "accepted", "", 24]],
  ["fri-4", "2026-07-10", ["12:00", "13:00", ops, "declined", "", 25]],
  ["fri-5", "2026-07-10", ["13:00", "14:00", jp, "accepted", "", 8]],
  [
    "fri-6",
    "2026-07-10",
    [
      "14:00",
      "15:00",
      "Projektplanung und Wochenstart / fr…",
      "accepted",
      "",
      9,
    ],
  ],
  ["fri-7", "2026-07-10", ["15:00", "16:00", review, "accepted", "N", 10]],
  ["fri-8", "2026-07-10", ["16:00", "17:00", sync, "accepted", "", 11]],
] as const;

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
