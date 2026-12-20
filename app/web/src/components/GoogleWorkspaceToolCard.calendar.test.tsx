// @vitest-environment jsdom
import type { DisplayBlock } from "@assistant/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test } from "vitest";
import { GoogleWorkspaceToolCard } from "./GoogleWorkspaceToolCard.tsx";
import { toolBlockIsVisible } from "./tools/registry.tsx";
import fixture from "./calendarCardBudget.fixture.json";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function render(payload: object, key = "page") {
  const block: Extract<DisplayBlock, { kind: "tool" }> = {
    kind: "tool",
    toolId: key,
    name: "google_calendar_list_events",
    args: { render: true },
    done: true,
    isError: false,
    output: JSON.stringify(payload),
  };
  expect(toolBlockIsVisible(block, false)).toBe(true);
  act(() => root.render(<GoogleWorkspaceToolCard key={key} block={block} />));
}

function expandRows() {
  const buttons = container.querySelectorAll<HTMLButtonElement>(
    'button[aria-label="Show description and attendance details"]',
  );
  act(() => buttons.forEach((button) => button.click()));
  return buttons.length;
}

const next = { truncated: true, firstEventNumber: 7, nextOffset: 18 };
const sixEvents = Array.from({ length: 6 }, (_, index) => ({
  title: `Event ${index + 7}`,
}));

test("a D16 row shows the Meet note with empty Minutes and Attendance cells", () => {
  const href = "https://docs.google.com/document/d/notes-only/edit";
  render({
    events: [
      {
        title: "Planning",
        meetDetailsNotLoaded: true,
        meetRecords: [],
        attachments: [{ title: "Meeting notes", fileUrl: href }],
      },
    ],
  });
  const cells = container.querySelectorAll("tbody tr:first-child td");
  expect(cells).toHaveLength(7);
  expect(cells[2]?.textContent).toBe("PlanningMeet details didn't load");
  expect(cells[5]?.innerHTML).toBe("");
  expect(cells[6]?.innerHTML).toBe("");
  expect(expandRows()).toBe(1);
  expect(container.querySelector(`a[href="${href}"]`)?.textContent).toContain(
    "Meeting notes",
  );
});

test("L1 preserves collapsed and expanded markup, including links, provider labels and artifact state", () => {
  render(fixture.original);
  const before = container.innerHTML;
  expect(expandRows()).toBe(2);
  const expanded = container.innerHTML;

  // Reuse the same mounted controls so Base UI's generated tooltip IDs stay
  // stable. Compare the entire DOM in both expanded and collapsed states.
  render(fixture.trimmed);
  expect(container.innerHTML).toBe(expanded);
  const closeButtons = container.querySelectorAll<HTMLButtonElement>(
    'button[aria-label="Hide details"]',
  );
  expect(closeButtons).toHaveLength(2);
  act(() => closeButtons.forEach((button) => button.click()));
  expect(container.innerHTML).toBe(before);
  expect(expandRows()).toBe(2);
  for (const href of [
    "https://calendar.google.com/calendar/event?eid=zoom-1",
    "https://calendar.google.com/calendar/event?eid=teams-1",
    "https://zoom.us/j/5550100",
    "https://teams.microsoft.com/l/meetup-join/synthetic",
    "https://docs.google.com/document/d/calendar-notes/edit",
    "https://docs.google.com/document/d/transcript-1/edit",
  ])
    expect(container.querySelector(`a[href="${href}"]`)).not.toBeNull();
  for (const [label, icon] of [
    ["Zoom", "Z"],
    ["Microsoft Teams", "T"],
  ]) {
    const link = container.querySelector(
      `a[aria-label="Open ${label} (conferenceData)"]`,
    );
    expect(link?.textContent).toBe(icon);
    expect(link?.hasAttribute("data-base-ui-tooltip-trigger")).toBe(true);
  }
  expect(
    container.querySelector('a[aria-label^="Open Google Meet"]'),
  ).toBeNull();
  expect(container.textContent).toContain("users/synthetic");
  expect(container.textContent).toContain("40m");
  expect(container.textContent).toContain("12 entries");
  expect(container.textContent).toContain(
    "Synthetic transcript preview from the launch meeting.",
  );
  expect(
    container.querySelector(
      '[title="1 Meet record(s), 1 participant session(s), 1 Meet artifact(s)"]',
    ),
  ).not.toBeNull();
  expect(
    [...container.querySelectorAll('[data-slot="badge"]')].some(
      (badge) => badge.textContent === "FILE_GENERATED",
    ),
  ).toBe(true);
});

test("shortened descriptions, omitted participants and floor rows never read as missing detail", () => {
  render({
    events: [
      {
        title: "Shortened description and participants",
        description: "Visible part…",
        descriptionShortened: true,
        meetRecords: [
          {
            participants: Array.from({ length: 10 }, (_, n) => ({
              displayName: `Guest ${n}`,
            })),
            participantsOmitted: 2,
          },
        ],
      },
      {
        title: "Floor event",
        omittedDetails: ["attachments", "description", "meetRecords"],
      },
    ],
  });
  expect(expandRows()).toBe(2);
  for (const text of [
    "Shortened to fit the answer size. Open the event in Google Calendar for the full text.",
    "+2 more participants not shown",
    "Details not shown to fit the answer size.",
  ])
    expect(container.textContent).toContain(text);
  const floor = [...container.querySelectorAll("tr")].find((row) =>
    row.textContent?.includes("Floor event"),
  );
  expect(
    [...floor!.querySelectorAll("td")]
      .slice(-2)
      .map((cell) => cell.textContent),
  ).toEqual(["not shown", "not shown"]);
  const markup = container.innerHTML;
  expect(markup).toContain("at least 0 participant session(s)");
  for (const text of [
    "no participant sessions",
    "No matching Meet attendance record",
    "No description.",
  ])
    expect(markup).not.toContain(text);
});

test.each([
  [false, 4, "Events 7–12 of 16", "More events follow."],
  [true, 4, "Events 7–12 of at least 16", "More events follow."],
  [true, 0, "Events 7–12 (more may follow)", "More events may follow."],
])(
  "paged header and footer: more=%s omitted=%i",
  (moreBeyondFetched, omittedEventCount, header, footer) => {
    render({
      ...next,
      events: sixEvents,
      moreBeyondFetched,
      omittedEventCount,
    });
    expect(container.textContent).toContain(header);
    expect(container.textContent).toContain(
      `${footer} The assistant continues from event 13.`,
    );
  },
);

test("empty filtered page keeps the continuation without an inverted event range", () => {
  render({
    truncated: true,
    nextOffset: 500,
    omittedEventCount: 0,
    moreBeyondFetched: true,
    firstEventNumber: 1,
    events: [],
  });
  expect(container.textContent).toContain(
    "No events in this part of the range.",
  );
  expect(container.textContent).toContain(
    "More events may follow. The assistant continues from event 1.",
  );
  expect(container.textContent).not.toMatch(/Events \d+–\d+/);
  expect(container.textContent).not.toContain("No calendar events found.");
});

test("a terminal scan-limit result has no more-pages promise", () => {
  // The driver test uses this same terminal offset and event ordinal.
  render({
    truncated: true,
    scanLimitReached: true,
    offset: 2000,
    firstEventNumber: 2001,
    eventCount: 1,
    omittedEventCount: 99,
    moreBeyondFetched: false,
    events: [{ title: "dense-2000" }],
    continuation:
      "Showing events 2001–2001. This range has too many calendar entries to page through further; narrow the date range or add a query to see the rest.",
  });
  expect(container.textContent).toContain("Events 2001–2001 of 2100");
  expect(container.textContent).toContain(
    "Too many events in this range to page through. Ask for a shorter range or add a query.",
  );
  expect(container.textContent).not.toContain("The assistant continues");
});

test("a complete last page uses the earlier ordinal without a footer", () => {
  render({
    offset: 18,
    firstEventNumber: 13,
    events: [{ title: "Last event" }],
  });
  expect(container.textContent).toContain("Events 13–13 of 13");
  expect(container.textContent).not.toContain("The assistant continues");
  render({ events: [] });
  expect(container.textContent).toContain("No calendar events found.");
});
