import { afterEach, expect, it, vi } from "vitest";
import { createJiraApi, type JiraApiRequest } from "./jiraApi.ts";
import type { ToolCaller } from "./host.ts";
const request: JiraApiRequest = {
  site: "a.atlassian.net",
  method: "GET",
  path: "/rest/api/3/myself",
};
function caller(
  site = request.site,
  oauth = false,
): Omit<ToolCaller, "exposed"> {
  return {
    clientId: "client",
    credential: vi.fn(async () => ({
      ok: true as const,
      credential: JSON.stringify(
        oauth
          ? {
              site,
              kind: "atlassian-oauth",
              cloudId: "12345678-1234-1234-1234-123456789abc",
              accessToken: "t",
            }
          : {
              site,
              email: "test@example.org",
              token: "t",
            },
      ),
    })),
  };
}
afterEach(() => vi.unstubAllGlobals());
it("refuses routes and other-site credentials before fetch", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const api = createJiraApi(() => {});
  const c = caller();
  expect(
    await api({ ...request, path: "/rest/api/3/issue/A-1/../x" }, c),
  ).toEqual({ ok: false, code: "jira_not_allowed" });
  expect(c.credential).not.toHaveBeenCalled();
  expect(await api(request, caller("b.atlassian.net"))).toEqual({
    ok: false,
    code: "jira_other_site",
  });
  expect(await api(request, caller("b.atlassian.net", true))).toEqual({
    ok: false,
    code: "jira_other_site",
  });
  expect(fetch).not.toHaveBeenCalled();
});
it("maps credential failures without fetching", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const api = createJiraApi(() => {});
  for (const [outcome, code] of [
    [{ ok: false, absent: true }, "jira_not_connected"],
    [{ ok: false, rejected: true }, "jira_rejected"],
    [{ ok: false, locked: true }, "jira_vault_unavailable"],
    [{ ok: false, unavailable: true }, "jira_vault_unavailable"],
    [{ ok: true, credential: "invalid" }, "jira_rejected"],
  ] as const) {
    expect(
      await api(request, {
        clientId: "client",
        credential: async () => outcome,
      }),
    ).toEqual({ ok: false, code });
  }
  expect(fetch).not.toHaveBeenCalled();
});

it("holds eight slots after completion until answer settlement", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("{}")),
  );
  const api = createJiraApi(() => {});
  const c = caller();
  const settlements: Array<() => void> = [];
  c.onSettled = (fn) => settlements.push(fn);
  for (let i = 0; i < 8; i++) expect((await api(request, c)).ok).toBe(true);
  expect(await api(request, c)).toEqual({ ok: false, code: "jira_busy" });
  expect(c.credential).toHaveBeenCalledTimes(8);
  settlements.shift()!();
  expect((await api(request, c)).ok).toBe(true);
  for (const settle of settlements) settle();
});
it("returns only fixed error codes and upstream status, not error text", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("SENSITIVE-MARKER", { status: 404 })),
  );
  const log = vi.fn();
  const api = createJiraApi(log);
  expect(await api(request, caller())).toEqual({
    ok: false,
    code: "jira_http",
    status: 404,
  });
  expect(JSON.stringify(log.mock.calls)).not.toContain("SENSITIVE-MARKER");
  expect(JSON.stringify(log.mock.calls)).not.toContain(request.site);
});
it("allows all eight routes and repeated account ids", async () => {
  const fetch = vi.fn(async () => new Response("{}"));
  vi.stubGlobal("fetch", fetch);
  const api = createJiraApi(() => {});
  for (const oauth of [false, true])
    for (const [method, path] of [
      ["GET", "issue/A-1"],
      ["GET", "issue/A-1/editmeta"],
      ["POST", "issue/bulkfetch"],
      ["POST", "search/jql"],
      ["GET", "project/A"],
      ["GET", "myself"],
      ["GET", "field"],
      ["GET", "user/bulk"],
    ] as const) {
      expect(
        (
          await api(
            {
              ...request,
              method,
              path: `/rest/api/3/${path}`,
              ...(path === "user/bulk"
                ? { query: { accountId: ["a", "b"] } }
                : {}),
            },
            caller(request.site, oauth),
          )
        ).ok,
      ).toBe(true);
    }
  expect(fetch).toHaveBeenCalledTimes(16);
});
