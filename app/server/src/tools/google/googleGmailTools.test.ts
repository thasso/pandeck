/**
 * Literal characterization of `google_gmail_read` and the Gmail thread
 * preview (Task-1574 AC7): the exact result text and request list of today's
 * local code for the fixtures in `googleReadFixtures.ts`. Later commits keep
 * these expectations; only the mock wiring may move. Every test loads the
 * module afresh, so the label cache starts empty and each request list holds
 * the labels read.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

vi.mock("../../googleSettings.ts", () => ({
  getGoogleToolConfig: () => ({ enabled: true }),
  ensureGoogleAccessToken: async () => "google-test-token",
}));
vi.mock("../../userProfile.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../userProfile.ts")>()),
  userTimeZone: () => "Europe/Berlin",
}));

import * as L from "../../test/googleReadLiterals.ts";
import {
  type GoogleFetchStub,
  stubGoogleFetch,
} from "../../test/googleReadFixtures.ts";

type GmailModule = typeof import("./googleGmailTools.ts");

let gmail: GmailModule;

const context = {
  toolCallId: "gmail-literal",
  session: {
    sessionId: "gmail-literal",
    harness: "pi" as const,
    agentType: "assistant" as const,
  },
  signal: new AbortController().signal,
};

async function resultText(params: Record<string, unknown>): Promise<string> {
  const tool = gmail.assistantGoogleGmailTools[0]!;
  const result = await tool.execute(params as never, context);
  const first = result.content[0];
  return first?.type === "text" ? first.text : "<no text content>";
}

function expectRouted(stub: GoogleFetchStub): void {
  expect(stub.unrouted).toEqual([]);
  for (const request of stub.seen)
    expect(request.auth).toBe("Bearer google-test-token");
}

beforeEach(async () => {
  vi.resetModules();
  gmail = await import("./googleGmailTools.ts");
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("google_gmail_read literals", () => {
  test("search", async () => {
    const stub = stubGoogleFetch();
    expect(
      await resultText({
        mode: "search",
        query: "newer:2026/07/01",
        labelIds: ["INBOX", " Label_1 "],
        maxResults: 5,
      }),
    ).toBe(L.GMAIL_SEARCH);
    expect(stub.requestLines()).toBe(L.GMAIL_SEARCH_REQUESTS);
    expectRouted(stub);
  });

  test("search with render: true", async () => {
    const stub = stubGoogleFetch();
    expect(await resultText({ mode: "search", render: true })).toBe(
      L.GMAIL_SEARCH_RENDER,
    );
    expect(stub.requestLines()).toBe(L.GMAIL_SEARCH_RENDER_REQUESTS);
    expectRouted(stub);
  });

  test("thread", async () => {
    const stub = stubGoogleFetch();
    expect(await resultText({ mode: "thread", threadId: "th-1" })).toBe(
      L.GMAIL_THREAD,
    );
    expect(stub.requestLines()).toBe(L.GMAIL_THREAD_REQUESTS);
    expectRouted(stub);
  });

  test("message", async () => {
    const stub = stubGoogleFetch();
    expect(await resultText({ mode: "message", messageId: "msg-1" })).toBe(
      L.GMAIL_MESSAGE,
    );
    expect(stub.requestLines()).toBe(L.GMAIL_MESSAGE_REQUESTS);
    expectRouted(stub);
  });
});

describe("Gmail thread preview literals", () => {
  test("thread preview reads its readable attachment", async () => {
    const stub = stubGoogleFetch();
    const preview = await gmail.getGmailThreadTextPreview("th-1");
    expect(JSON.stringify(preview, null, 2)).toBe(L.GMAIL_THREAD_PREVIEW);
    expect(stub.requestLines()).toBe(L.GMAIL_THREAD_PREVIEW_REQUESTS);
    expectRouted(stub);
  });
});
