/**
 * Golden baseline for the eleven one-shot GitHub reads (Task-1449 M1a): the
 * exact `content[0].text` and `details` each local tool answers, or the
 * message it throws, for the fixtures in `__golden__/githubReadFixtures.ts`,
 * through the real client with only the global `fetch` stubbed, plus every
 * request the tool sent.
 *
 * The expected files in `__golden__/` were captured once from the tools as
 * they stood before the read core moved out of `githubTools.ts` (`a4237857`)
 * and are frozen: a failure here means a tool's text, error or requests
 * changed (values, key order or whitespace), and the code is what gets fixed,
 * never the golden.
 *
 * - `<case>.txt`: the text, or the thrown message, with no trailing newline.
 * - `<case>.requests.txt`: the requests, sorted, one per line.
 */
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { ToolCallContext } from "../../mcp/tool.ts";
import {
  GITHUB_FIXTURE_PNG_BYTES,
  GITHUB_READ_CASES,
  githubFixtureFetch,
  type GithubReadToolName,
} from "./__golden__/githubReadFixtures.ts";

vi.mock("../../githubSettings.ts", async (importActual) => ({
  ...(await importActual<typeof import("../../githubSettings.ts")>()),
  getGithubToolConfig: vi.fn(),
  getGithubDefaultOwner: vi.fn(),
}));
vi.mock("../../userProfile.ts", async (importActual) => ({
  ...(await importActual<typeof import("../../userProfile.ts")>()),
  userTimeZone: () => "Europe/Berlin",
}));
vi.mock("../../sessionAttachments.ts", async (importActual) => ({
  ...(await importActual<typeof import("../../sessionAttachments.ts")>()),
  stageSessionAttachment: vi.fn(
    (_sessionId: string, input: { name: string; bytes: Uint8Array }) => ({
      id: "att-golden-0001",
      name: input.name,
      mimeType: "image/png",
      size: input.bytes.byteLength,
    }),
  ),
}));

const { getGithubToolConfig, getGithubDefaultOwner } =
  await import("../../githubSettings.ts");
const { stageSessionAttachment } = await import("../../sessionAttachments.ts");
const tools = await import("./githubTools.ts");

type Tool = {
  name: string;
  execute: (
    params: never,
    ctx: ToolCallContext,
  ) => Promise<{
    content: Array<{ type: string; text?: string }>;
    details?: unknown;
  }>;
};

const TOOLS: Record<GithubReadToolName, Tool> = {
  github_search_issues: tools.githubSearchIssuesTool,
  github_get_issue: tools.githubGetIssueTool,
  github_get_pull_request: tools.githubGetPullRequestTool,
  github_org_activity: tools.githubOrgActivityTool,
  github_list_repositories: tools.githubListRepositoriesTool,
  github_search_repositories: tools.githubSearchRepositoriesTool,
  github_search_code: tools.githubSearchCodeTool,
  github_get_content: tools.githubGetContentTool,
  github_list_actions_runs: tools.githubListActionsRunsTool,
  github_get_actions_run: tools.githubGetActionsRunTool,
  github_get_actions_job_log: tools.githubCiTools.find(
    (tool) => tool.name === "github_get_actions_job_log",
  )!,
};

const GOLDEN_DIR = new URL("./__golden__/", import.meta.url);

function golden(file: string): string {
  return readFileSync(new URL(file, GOLDEN_DIR), "utf8");
}

const SESSION_ID = "golden-session";

beforeEach(() => {
  // A frozen clock: 2026-07-13 12:00 in Berlin, for the "today" default.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-07-13T10:00:00Z"));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("local GitHub read text (frozen golden baseline)", () => {
  test.each(GITHUB_READ_CASES.map((c, index) => [c.name, c, index] as const))(
    "%s",
    async (_name, readCase, index) => {
      // A token of its own per case: the client's per-token state (ETags,
      // the login) never carries from one case into another.
      const token = `FAKE-GITHUB-TOKEN-SENTINEL-${String(index + 1).padStart(4, "0")}`;
      vi.mocked(getGithubToolConfig).mockReturnValue({
        token,
        apiBaseUrl: "https://api.github.com",
      });
      vi.mocked(getGithubDefaultOwner).mockReturnValue(
        readCase.defaultOwner ?? "acme",
      );
      const requests: string[] = [];
      const unknown: string[] = [];
      vi.stubGlobal(
        "fetch",
        githubFixtureFetch(readCase.routes, token, requests, unknown),
      );
      const ctx: ToolCallContext = {
        toolCallId: `golden-${readCase.name}`,
        session: {
          sessionId: SESSION_ID,
          harness: "pi",
          agentType: "assistant",
        },
        signal: new AbortController().signal,
      };

      let text: string | undefined;
      let details: unknown;
      let thrown: unknown;
      try {
        const result = await TOOLS[readCase.tool].execute(
          readCase.params as never,
          ctx,
        );
        const block = result.content[0];
        text = block?.type === "text" ? block.text : undefined;
        details = result.details;
      } catch (err) {
        thrown = err;
      }

      expect(unknown).toEqual([]);
      if (readCase.throws) {
        expect(text).toBeUndefined();
        expect(thrown).toBeInstanceOf(Error);
        // `toBe` is `Object.is`: for strings, exact equality, byte for byte.
        expect((thrown as Error).message).toBe(golden(`${readCase.name}.txt`));
      } else {
        expect(thrown).toBeUndefined();
        expect(typeof text).toBe("string");
        expect(text).toBe(golden(`${readCase.name}.txt`));
        // `details` is the same payload, keys in the same order.
        expect(JSON.stringify(details)).toBe(text);
      }
      expect([...requests].sort().join("\n")).toBe(
        golden(`${readCase.name}.requests.txt`),
      );
      const output = text ?? (thrown as Error).message;
      expect(output.includes("FAKE-GITHUB-TOKEN-SENTINEL")).toBe(false);
    },
  );

  test("a binary file is staged with the session's id, its name and bytes", async () => {
    const readCase = GITHUB_READ_CASES.find(
      (c) => c.name === "get-content-binary-staged",
    )!;
    vi.mocked(getGithubToolConfig).mockReturnValue({
      token: "FAKE-GITHUB-TOKEN-SENTINEL-STAGE",
      apiBaseUrl: "https://api.github.com",
    });
    vi.mocked(getGithubDefaultOwner).mockReturnValue("acme");
    vi.stubGlobal(
      "fetch",
      githubFixtureFetch(
        readCase.routes,
        "FAKE-GITHUB-TOKEN-SENTINEL-STAGE",
        [],
        [],
      ),
    );
    await TOOLS.github_get_content.execute(readCase.params as never, {
      toolCallId: "golden-stage",
      session: { sessionId: SESSION_ID, harness: "pi", agentType: "assistant" },
      signal: new AbortController().signal,
    });
    expect(vi.mocked(stageSessionAttachment).mock.calls).toEqual([
      [
        SESSION_ID,
        {
          name: "logo.png",
          mimeType: "",
          bytes: Buffer.from(GITHUB_FIXTURE_PNG_BYTES),
          source: "agent",
        },
      ],
    ]);
  });
});
