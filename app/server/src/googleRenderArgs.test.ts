import { expect, test } from "vitest";
import { GOOGLE_WORKSPACE_CARD_TOOLS } from "@assistant/shared/toolCards";
import { GOOGLE_EDGE_READS } from "./gatewayTools/googleReads.ts";
import { prepareCalendarEventsRead } from "./googleCalendarRead.ts";
import { prepareMeetRecordsRead } from "./googleMeetRead.ts";
import {
  expandRenderArgs,
  GOOGLE_CARD_RENDER_TOOLS,
  renderedGoogleAnswer,
} from "./googleRenderArgs.ts";

const withoutParams = ({ params: _params, ...read }: { params: unknown }) =>
  read;

test("render expansion agrees with the independent local prepare cores", () => {
  expect(GOOGLE_CARD_RENDER_TOOLS).toEqual(GOOGLE_WORKSPACE_CARD_TOOLS);
  for (const detailLevel of [
    undefined,
    "compact",
    "standard",
    "full",
  ] as const) {
    for (const overrides of [
      {},
      { includeMeetRecords: false },
      { maxResults: 7 },
    ]) {
      const params = {
        date: "2026-07-06",
        ...(detailLevel === undefined ? {} : { detailLevel }),
        ...overrides,
        render: true,
      };
      const expanded = expandRenderArgs("google_calendar_list_events", params);
      expect(
        withoutParams(
          prepareCalendarEventsRead(params, "UTC", { cardMode: true }),
        ),
      ).toEqual(
        withoutParams(
          prepareCalendarEventsRead(expanded, "UTC", { cardMode: true }),
        ),
      );
      expect(withoutParams(prepareCalendarEventsRead(expanded, "UTC"))).toEqual(
        {
          ...withoutParams(prepareCalendarEventsRead(params, "UTC")),
          maxResults: overrides.maxResults ?? 100,
        },
      );
    }
    for (const participantFilter of [undefined, "Ada"]) {
      const params = {
        date: "2026-07-06",
        ...(detailLevel === undefined ? {} : { detailLevel }),
        ...(participantFilter === undefined ? {} : { participantFilter }),
        render: true,
      };
      expect(withoutParams(prepareMeetRecordsRead(params, "UTC"))).toEqual(
        withoutParams(
          prepareMeetRecordsRead(
            expandRenderArgs("google_meet_list_records", params),
            "UTC",
          ),
        ),
      );
    }
  }
});

test("the remote presentation adapter leaves a card digest byte-identical", () => {
  const text =
    ' {"cardShown":true,"renderRequested":false,"presentationGuidance":"Keep this"}\n';
  expect(renderedGoogleAnswer(text)).toBe(text);
});

test("every expanded flag is accepted by the edge schema", () => {
  for (const name of GOOGLE_CARD_RENDER_TOOLS) {
    const edge = GOOGLE_EDGE_READS.find((tool) => tool.name === name)!;
    for (const key of Object.keys(expandRenderArgs(name, { render: true }))) {
      expect(edge.inputSchema.properties).toHaveProperty(key);
    }
  }
});
