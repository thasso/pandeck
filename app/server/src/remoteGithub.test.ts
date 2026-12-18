/**
 * V3 (Task-1448): client mode's GitHub port. Coverage is empty until a first
 * complete read, replaced only by a complete one, cleared only when GitHub is
 * not connected at the gateway (from any call), on a 401 to the read or on an
 * edge without `github.api`, and kept on everything else. The queue keeps 8
 * calls in flight and 256 waiting; a busy gateway is asked again 3 times.
 * Failure texts are fixed and match the edge's. Timers never outlive the port.
 */
import { afterEach, expect, test, vi } from "vitest";
import { GITHUB_API_FAILURES } from "./gateway/clientMethods.ts";
import type {
  GithubGatewayAnswer,
  GithubGatewayConfig,
  GithubGatewayRequest,
} from "./githubClient.ts";
import { githubPrincipal, githubRequest } from "./githubClient.ts";
import { resolveGithubLinkedIssues } from "./githubLinkedIssues.ts";
import {
  githubGatewayConfigFor,
  githubGatewayConfigIfCovering,
  githubGatewayCoverage,
  githubGatewayPatConfig,
  githubToolConfig,
  installRemoteGithub,
  type RemoteGithubHandle,
  type RemoteGithubLimits,
  type RemoteGithubResult,
} from "./remoteGithub.ts";

const LOGIN = "octo-user";

let handle: RemoteGithubHandle | undefined;

afterEach(() => {
  handle?.uninstall();
  handle = undefined;
  vi.useRealTimers();
});

type Handler = (
  request: GithubGatewayRequest,
  signal: AbortSignal,
) => RemoteGithubResult | Promise<RemoteGithubResult>;

function answer(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
  login = LOGIN,
): RemoteGithubResult {
  const value: GithubGatewayAnswer = {
    status,
    headers,
    body: typeof body === "string" ? body : JSON.stringify(body),
    login,
  };
  return { ok: true, answer: value };
}

function refused(code: string): RemoteGithubResult {
  return { ok: false, code };
}

/** Answers only once the call's signal fires, as a hung edge would. */
function hang(_request: GithubGatewayRequest, signal: AbortSignal) {
  return new Promise<RemoteGithubResult>((resolve) =>
    signal.addEventListener("abort", () => resolve(refused("aborted")), {
      once: true,
    }),
  );
}

const INSTALLATIONS = {
  installations: [
    { id: 1, account: { login: "Acme" }, repository_selection: "all" },
    { id: 2, account: { login: "beta" }, repository_selection: "selected" },
  ],
};

/**
 * A GitHub with one `all` installation (Acme) and one `selected` one (beta:
 * two repositories over two pages); `override` answers first when it does.
 */
function github(
  override?: (request: GithubGatewayRequest) => RemoteGithubResult | undefined,
): Handler {
  return (request) => {
    const special = override?.(request);
    if (special) return special;
    if (request.path === "/user/installations")
      return answer(200, INSTALLATIONS);
    if (request.path === "/user/installations/2/repositories")
      return request.query.page === "2"
        ? answer(200, { repositories: [{ full_name: "beta/Two" }] })
        : answer(
            200,
            { repositories: [{ full_name: "beta/one" }] },
            {
              link: '<https://api.github.com/user/installations/2/repositories?per_page=100&page=2>; rel="next"',
            },
          );
    if (/^\/repos\/[^/]+\/[^/]+\/issues\/\d+$/.test(request.path))
      return answer(200, { title: request.path, state: "open" });
    return answer(404, { message: "Not Found" });
  };
}

function install(
  handler: Handler,
  limits: Partial<RemoteGithubLimits> = {},
): {
  calls: GithubGatewayRequest[];
  signals: AbortSignal[];
  logs: string[];
  changes: () => number;
} {
  const calls: GithubGatewayRequest[] = [];
  const signals: AbortSignal[] = [];
  const logs: string[] = [];
  let changes = 0;
  handle = installRemoteGithub(
    {
      async call(request, signal) {
        calls.push(request);
        signals.push(signal);
        return handler(request, signal);
      },
    },
    {
      log: (line) => logs.push(line),
      onCoverageChanged: () => {
        changes += 1;
      },
      limits: {
        refreshMs: 1e9,
        disconnectedRefreshMs: 1e9,
        busyRetryMs: [1, 1, 1],
        ...limits,
      },
    },
  );
  return { calls, signals, logs, changes: () => changes };
}

const reads = (calls: GithubGatewayRequest[]) =>
  calls.filter((call) => call.path === "/user/installations").length;

async function connectAndRead(calls: GithubGatewayRequest[]): Promise<void> {
  const before = reads(calls);
  handle!.connected(false);
  await vi.waitFor(() => expect(reads(calls)).toBeGreaterThan(before));
  await idle();
}

/** Lets every queued promise and zero-delay timer run. */
async function idle(): Promise<void> {
  for (let i = 0; i < 5; i += 1)
    await new Promise((resolve) => setTimeout(resolve, 5));
}

const FULL = [
  { owner: "Acme", repositories: "all" },
  { owner: "beta", repositories: 2 },
];

function coveredConfig(): GithubGatewayConfig {
  const config = githubGatewayConfigFor("acme", "anything");
  expect(config).not.toBeNull();
  return config!;
}

test("nothing is covered before the first complete read; outside client mode the coverage is null", async () => {
  expect(githubGatewayCoverage()).toBeNull();
  const { calls } = install(github());
  expect(githubGatewayCoverage()).toEqual([]);
  expect(githubGatewayConfigFor("acme", "web")).toBeNull();
  expect(githubGatewayConfigIfCovering()).toBeNull();
  expect(calls).toHaveLength(0);
});

test("a read on connect covers every repository of an all installation and only the listed ones of a selected one", async () => {
  const { calls, changes } = install(github());
  await connectAndRead(calls);
  expect(githubGatewayCoverage()).toEqual(FULL);
  expect(changes()).toBe(1);
  expect(githubGatewayConfigFor("ACME", "Anything")).not.toBeNull();
  expect(githubGatewayConfigFor("beta", "one")).not.toBeNull();
  expect(githubGatewayConfigFor("Beta", "two")).not.toBeNull();
  expect(githubGatewayConfigFor("beta", "three")).toBeNull();
  expect(githubGatewayConfigFor("gamma", "one")).toBeNull();
  expect(githubGatewayConfigIfCovering()).not.toBeNull();
  // The read pages: per_page on the first page, the Link URL's query after.
  expect(calls.map((call) => [call.path, call.query])).toEqual([
    ["/user/installations", { per_page: "100" }],
    ["/user/installations/2/repositories", { per_page: "100" }],
    ["/user/installations/2/repositories", { per_page: "100", page: "2" }],
  ]);
  expect(coveredConfig().gateway.login).toBe(LOGIN);
});

test("the 10-minute tick reads again, and a complete smaller read replaces the coverage", async () => {
  let shrunk = false;
  const { calls } = install(
    github((request) =>
      shrunk && request.path === "/user/installations"
        ? answer(200, { installations: [INSTALLATIONS.installations[1]] })
        : undefined,
    ),
    { refreshMs: 40 },
  );
  await connectAndRead(calls);
  expect(githubGatewayCoverage()).toEqual(FULL);
  shrunk = true;
  await vi.waitFor(() =>
    expect(githubGatewayCoverage()).toEqual([
      { owner: "beta", repositories: 2 },
    ]),
  );
  expect(githubGatewayConfigFor("acme", "web")).toBeNull();
});

const TRANSIENT: Array<[string, Handler, Partial<RemoteGithubLimits>?]> = [
  ["github_unreachable", () => refused("github_unreachable")],
  ["github_busy", () => refused("github_busy")],
  ["github_too_large", () => refused("github_too_large")],
  ["vault_locked", () => refused("vault_locked")],
  ["vault_unavailable", () => refused("vault_unavailable")],
  ["a lost link", () => refused("gateway_unavailable")],
  ["a timeout", hang, { callMs: 20 }],
  ["a 403", () => answer(403, { message: "Forbidden" })],
  ["a 502", () => answer(502, "<html>bad gateway</html>")],
  ["a malformed answer", () => answer(200, "not json")],
  ["an answer of the wrong shape", () => answer(200, { installations: 7 })],
];

for (const [name, failing, limits] of TRANSIENT)
  test(`the last complete coverage is kept on ${name}`, async () => {
    let fail = false;
    const handler = github();
    const { calls } = install(
      (request, signal) =>
        fail ? failing(request, signal) : handler(request, signal),
      limits,
    );
    await connectAndRead(calls);
    fail = true;
    await connectAndRead(calls);
    expect(githubGatewayCoverage()).toEqual(FULL);
  });

test("the coverage is kept when page 2 of a selected installation fails", async () => {
  let fail = false;
  const { calls } = install(
    github((request) =>
      fail && request.query.page === "2"
        ? refused("github_unreachable")
        : undefined,
    ),
  );
  await connectAndRead(calls);
  fail = true;
  await connectAndRead(calls);
  expect(calls.at(-1)?.query.page).toBe("2");
  expect(githubGatewayCoverage()).toEqual(FULL);
});

test("an installation over 3,000 repositories is an incomplete read: one fixed line, coverage kept", async () => {
  let big = false;
  const { calls, logs } = install(
    github((request) => {
      if (!big || request.path !== "/user/installations/2/repositories")
        return undefined;
      const page = Number(request.query.page ?? "1");
      return answer(
        200,
        {
          repositories: Array.from({ length: 100 }, (_, i) => ({
            full_name: `beta/r${page}-${i}`,
          })),
        },
        {
          link: `<https://api.github.com/user/installations/2/repositories?per_page=100&page=${page + 1}>; rel="next"`,
        },
      );
    }),
  );
  await connectAndRead(calls);
  big = true;
  await connectAndRead(calls);
  const pages = calls.filter((call) =>
    call.path.endsWith("/2/repositories"),
  ).length;
  // 2 pages in the first read, then exactly 30 in the capped one.
  expect(pages).toBe(32);
  expect(calls.every((call) => Number(call.query.page ?? 1) <= 30)).toBe(true);
  expect(githubGatewayCoverage()).toEqual(FULL);
  expect(logs).toEqual([
    "github coverage: an installation selects more repositories than the read covers",
  ]);
});

for (const code of ["github_not_connected", "github_reconnect"])
  test(`${code} on the read clears the coverage, then reads run every 60 s until one answers`, async () => {
    let failing = false;
    const handler = github();
    const { calls } = install(
      (request, signal) => (failing ? refused(code) : handler(request, signal)),
      { disconnectedRefreshMs: 30 },
    );
    await connectAndRead(calls);
    failing = true;
    await connectAndRead(calls);
    expect(githubGatewayCoverage()).toEqual([]);
    expect(githubGatewayConfigFor("acme", "web")).toBeNull();
    const before = reads(calls);
    await vi.waitFor(() => expect(reads(calls)).toBeGreaterThan(before + 1));
    failing = false;
    await vi.waitFor(() => expect(githubGatewayCoverage()).toEqual(FULL));
  });

for (const code of ["github_not_connected", "github_reconnect"])
  test(`${code} on a covered call clears the coverage`, async () => {
    let failing = false;
    const handler = github();
    const { calls } = install((request, signal) =>
      failing && request.path.startsWith("/repos/")
        ? refused(code)
        : handler(request, signal),
    );
    await connectAndRead(calls);
    const config = coveredConfig();
    failing = true;
    await expect(
      githubRequest(config, "GET", "/repos/acme/web/issues/1"),
    ).rejects.toThrow(
      GITHUB_API_FAILURES[code as keyof typeof GITHUB_API_FAILURES],
    );
    expect(githubGatewayCoverage()).toEqual([]);
  });

test("a 401 on the read clears the coverage; a 401 on a covered call does not", async () => {
  let readFails = false;
  const handler = github();
  const { calls } = install((request, signal) =>
    request.path.startsWith("/repos/")
      ? answer(401, { message: "Bad credentials" })
      : readFails && request.path === "/user/installations"
        ? answer(401, { message: "Bad credentials" })
        : handler(request, signal),
  );
  await connectAndRead(calls);
  await expect(
    githubRequest(coveredConfig(), "GET", "/repos/acme/web/issues/1"),
  ).rejects.toThrow(/HTTP 401/);
  expect(githubGatewayCoverage()).toEqual(FULL);
  readFails = true;
  await connectAndRead(calls);
  expect(githubGatewayCoverage()).toEqual([]);
});

test("unknown_method clears the coverage and reads again only on the next connect", async () => {
  let old = false;
  const handler = github();
  const { calls } = install(
    (request, signal) =>
      old ? refused("unknown_method") : handler(request, signal),
    { refreshMs: 20, disconnectedRefreshMs: 20 },
  );
  await connectAndRead(calls);
  old = true;
  await connectAndRead(calls);
  expect(githubGatewayCoverage()).toEqual([]);
  const count = calls.length;
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(calls.length).toBe(count);
  old = false;
  await connectAndRead(calls);
  expect(githubGatewayCoverage()).toEqual(FULL);
});

for (const code of [
  "github_not_connected",
  "github_reconnect",
  "unknown_method",
])
  test(`F004: ${code} from a covered call during a read voids that read: its late complete answer neither restores the coverage nor resets the cadence`, async () => {
    let hold = false;
    let cleared = false;
    let release!: () => void;
    let arrived = false;
    const handler = github();
    const { calls } = install(
      (request, signal) => {
        // The read's last page, asked with the old token, answers late.
        if (
          hold &&
          request.path === "/user/installations/2/repositories" &&
          request.query.page === "2"
        ) {
          hold = false;
          arrived = true;
          return new Promise<RemoteGithubResult>((resolve) => {
            release = () =>
              resolve(handler(request, signal) as RemoteGithubResult);
          });
        }
        return cleared ? refused(code) : handler(request, signal);
      },
      { refreshMs: 1e9, disconnectedRefreshMs: 30 },
    );
    await connectAndRead(calls);
    expect(githubGatewayCoverage()).toEqual(FULL);
    const config = coveredConfig();
    hold = true;
    handle!.connected(false);
    await vi.waitFor(() => expect(arrived).toBe(true));
    cleared = true;
    await expect(
      githubRequest(config, "GET", "/repos/acme/web/issues/1"),
    ).rejects.toThrow();
    expect(githubGatewayCoverage()).toEqual([]);
    release();
    await idle();
    expect(githubGatewayCoverage()).toEqual([]);
    const before = reads(calls);
    if (code === "unknown_method") {
      // Re-read only on the next connect.
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(reads(calls)).toBe(before);
    } else {
      // The 60 s cadence (30 ms here), not 10 minutes.
      await vi.waitFor(() => expect(reads(calls)).toBeGreaterThan(before + 1));
    }
    expect(githubGatewayCoverage()).toEqual([]);
  });

test("O9: a 404 on page 1 of a selected installation keeps the coverage and runs exactly one immediate re-read", async () => {
  let gone = false;
  const { calls } = install(
    github((request) =>
      gone && request.path === "/user/installations/2/repositories"
        ? answer(404, { message: "Not Found" })
        : undefined,
    ),
  );
  await connectAndRead(calls);
  gone = true;
  const before = reads(calls);
  handle!.connected(false);
  await vi.waitFor(() => expect(reads(calls)).toBe(before + 2));
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(reads(calls)).toBe(before + 2);
  expect(githubGatewayCoverage()).toEqual(FULL);
});

test("O10: after uninstall no timer is pending, the running read is aborted and no further call is made", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  let holdRead = false;
  const handler = github();
  const { calls, signals } = install(
    (request, signal) =>
      holdRead ? hang(request, signal) : handler(request, signal),
    { refreshMs: 10 * 60_000, disconnectedRefreshMs: 60_000 },
  );
  handle!.connected(false);
  await vi.waitFor(() => expect(githubGatewayCoverage()).toEqual(FULL));
  // The 10-minute read is scheduled; hold the next read open.
  expect(vi.getTimerCount()).toBe(1);
  holdRead = true;
  handle!.connected(false);
  await vi.waitFor(() => expect(signals.length).toBe(4));
  const running = signals.at(-1)!;
  expect(running.aborted).toBe(false);
  handle!.uninstall();
  handle = undefined;
  expect(running.aborted).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
  expect(githubGatewayCoverage()).toBeNull();
  const count = calls.length;
  await vi.advanceTimersByTimeAsync(11 * 60_000);
  expect(calls.length).toBe(count);
});

test("a call after uninstall fails as gateway-unavailable without reaching the link", async () => {
  const { calls } = install(github());
  await connectAndRead(calls);
  const config = coveredConfig();
  handle!.uninstall();
  handle = undefined;
  const count = calls.length;
  await expect(
    githubRequest(config, "GET", "/repos/acme/web/issues/1"),
  ).rejects.toThrow(
    "The credential gateway is unreachable; try again shortly.",
  );
  expect(calls.length).toBe(count);
});

/* ----------------------------------- queue ---------------------------------- */

test("20 linked refs against a cap of 8 all resolve, never more than 8 in flight", async () => {
  let inFlight = 0;
  let peak = 0;
  const handler = github();
  const { calls } = install(async (request, signal) => {
    if (!request.path.startsWith("/repos/")) return handler(request, signal);
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 5));
    inFlight -= 1;
    return handler(request, signal);
  });
  await connectAndRead(calls);
  const refs = Array.from({ length: 20 }, (_, i) => `acme/web#${i + 1}`);
  const issues = await resolveGithubLinkedIssues(githubGatewayConfigFor, refs);
  expect(issues.map((issue) => issue.ref)).toEqual(refs);
  expect(peak).toBe(8);
});

test("an aborted waiting call leaves the queue and is never sent", async () => {
  const releases: Array<() => void> = [];
  const handler = github();
  const { calls } = install((request, signal) =>
    request.path.startsWith("/repos/")
      ? new Promise((resolve) =>
          releases.push(() => resolve(handler(request, signal) as never)),
        )
      : handler(request, signal),
  );
  await connectAndRead(calls);
  const config = coveredConfig();
  const held = Array.from({ length: 8 }, (_, i) =>
    githubRequest(config, "GET", `/repos/acme/web/issues/${i + 1}`),
  );
  const controller = new AbortController();
  const waiting = githubRequest(config, "GET", "/repos/acme/web/issues/99", {
    signal: controller.signal,
  });
  const after = githubRequest(config, "GET", "/repos/acme/web/issues/100");
  await idle();
  expect(releases).toHaveLength(8);
  controller.abort(new Error("caller stopped"));
  await expect(waiting).rejects.toThrow("caller stopped");
  for (const release of releases.splice(0)) release();
  await Promise.all(held);
  await vi.waitFor(() => expect(releases).toHaveLength(1));
  releases[0]!();
  await after;
  const sent = calls.map((call) => call.path);
  expect(sent).not.toContain("/repos/acme/web/issues/99");
  expect(sent).toContain("/repos/acme/web/issues/100");
});

test("the 257th waiting call is refused with a fixed text", async () => {
  const releases: Array<() => void> = [];
  const handler = github();
  const { calls } = install((request, signal) =>
    request.path.startsWith("/repos/")
      ? new Promise((resolve) =>
          releases.push(() => resolve(handler(request, signal) as never)),
        )
      : handler(request, signal),
  );
  await connectAndRead(calls);
  const config = coveredConfig();
  const queued = Array.from({ length: 8 + 256 }, (_, i) =>
    githubRequest(config, "GET", `/repos/acme/web/issues/${i + 1}`),
  );
  await idle();
  await expect(
    githubRequest(config, "GET", "/repos/acme/web/issues/999"),
  ).rejects.toThrow(
    "Too many GitHub requests are waiting for the gateway; try again.",
  );
  const drain = setInterval(() => {
    for (const release of releases.splice(0)) release();
  }, 1);
  await Promise.all(queued);
  clearInterval(drain);
});

test("github_busy is asked again 3 times, then reported", async () => {
  let busy = 0;
  const handler = github();
  const { calls } = install((request, signal) => {
    if (!request.path.startsWith("/repos/")) return handler(request, signal);
    if (busy > 0) {
      busy -= 1;
      return refused("github_busy");
    }
    return handler(request, signal);
  });
  await connectAndRead(calls);
  const config = coveredConfig();
  busy = 3;
  await expect(
    githubRequest(config, "GET", "/repos/acme/web/issues/1"),
  ).resolves.toMatchObject({ status: 200 });
  busy = 4;
  const before = calls.length;
  await expect(
    githubRequest(config, "GET", "/repos/acme/web/issues/2"),
  ).rejects.toThrow(GITHUB_API_FAILURES.github_busy);
  expect(calls.length - before).toBe(4);
});

/* -------------------------------- failure texts ------------------------------- */

test("each failure code maps to the edge's fixed text; unknown_method asks for a gateway update", async () => {
  let code = "";
  const handler = github();
  const { calls } = install((request, signal) =>
    request.path.startsWith("/repos/") && code
      ? refused(code)
      : handler(request, signal),
  );
  await connectAndRead(calls);
  const config = coveredConfig();
  for (const [failure, text] of Object.entries(GITHUB_API_FAILURES)) {
    code = failure;
    await expect(
      githubRequest(config, "GET", "/repos/acme/web/issues/1"),
    ).rejects.toThrow(text);
    // A clearing code clears; read again so the next case stays covered.
    if (!githubGatewayConfigFor("acme", "web")) {
      code = "";
      await connectAndRead(calls);
    }
  }
  code = "unknown_method";
  await expect(
    githubRequest(config, "GET", "/repos/acme/web/issues/1"),
  ).rejects.toThrow(
    "The gateway does not forward GitHub requests; update the gateway.",
  );
  code = "invalid_params";
  await connectAndRead(calls);
  await expect(
    githubRequest(config, "GET", "/repos/acme/web/issues/1"),
  ).rejects.toThrow("The gateway refused the GitHub request.");
});

test("the 20 s bound settles a hung call with a fixed text and cancels it", async () => {
  const handler = github();
  const { calls, signals } = install(
    (request, signal) =>
      request.path.startsWith("/repos/")
        ? hang(request, signal)
        : handler(request, signal),
    { callMs: 20 },
  );
  await connectAndRead(calls);
  await expect(
    githubRequest(coveredConfig(), "GET", "/repos/acme/web/issues/1"),
  ).rejects.toThrow(
    "The gateway did not answer the GitHub request in time; try again.",
  );
  expect(signals.at(-1)?.aborted).toBe(true);
});

/* ------------------- the personal access token config (1.7) ------------------- */

test("V5: the PAT config exists in client mode unless the edge is known older than 1.7, or has no github.api", async () => {
  expect(githubGatewayPatConfig()).toBeNull();
  const handler = github();
  let code = "";
  const { calls } = install((request, signal) =>
    code && request.path.startsWith("/repos/")
      ? refused(code)
      : handler(request, signal),
  );
  // Before the first connect the version is unknown.
  expect(githubGatewayPatConfig()?.credential).toBe("pat");
  handle!.connected(false);
  expect(githubGatewayPatConfig()).toBeNull();
  await idle();
  handle!.connected(true);
  expect(githubGatewayPatConfig()?.credential).toBe("pat");
  await connectAndRead(calls);
  // `connectAndRead` reconnects as 1.6.
  expect(githubGatewayPatConfig()).toBeNull();
  handle!.connected(true);
  await idle();
  const pat = githubGatewayPatConfig()!;
  code = "unknown_method";
  await expect(githubRequest(pat, "GET", "/repos/gamma/web")).rejects.toThrow(
    "update the gateway",
  );
  expect(githubGatewayPatConfig()).toBeNull();
  handle!.connected(true);
  expect(githubGatewayPatConfig()).not.toBeNull();
  handle!.uninstall();
  handle = undefined;
  expect(githubGatewayPatConfig()).toBeNull();
});

test("V5: the PAT config sends credential pat and keeps its own login and principal", async () => {
  const handler = github();
  const { calls } = install((request, signal) =>
    request.path === "/repos/gamma/web"
      ? answer(200, {}, {}, request.credential === "pat" ? "octo-pat" : LOGIN)
      : handler(request, signal),
  );
  handle!.connected(true);
  await vi.waitFor(() => expect(githubGatewayCoverage()).toEqual(FULL));
  const pat = githubGatewayPatConfig()!;
  const user = githubGatewayConfigFor("acme", "web")!;
  expect(pat.gateway.login).toBeNull();
  calls.length = 0;
  const viaPat = await githubRequest(pat, "GET", "/repos/gamma/web");
  expect(calls.map((call) => call.credential)).toEqual(["pat"]);
  expect(viaPat.principal).toBe("gateway-pat:octo-pat");
  expect(githubPrincipal(pat)).toBe("gateway-pat:octo-pat");
  expect(githubPrincipal(user)).toBe(`gateway:${LOGIN}`);
  calls.length = 0;
  const viaUser = await githubRequest(user, "GET", "/repos/gamma/web");
  expect(calls.map((call) => call.credential)).toEqual([undefined]);
  expect(viaUser.principal).toBe(`gateway:${LOGIN}`);
  // The same login under both credentials still names two principals.
  expect(githubPrincipal({ ...pat, gateway: user.gateway })).toBe(
    `gateway-pat:${LOGIN}`,
  );
  expect(pat.gateway.login).toBe("octo-pat");
});

test.each([
  [
    "github_pat_other_user",
    "The personal access token on the gateway belongs to another GitHub account than your GitHub connection; replace or remove it on the gateway page.",
  ],
  [
    "github_identity_unproven",
    "Your GitHub connection on the gateway needs to be connected again before its personal access token can be used; reconnect or remove GitHub on the gateway page.",
  ],
  [
    "pat_unsupported",
    "The gateway does not forward GitHub requests with its personal access token; update the gateway.",
  ],
])(
  "V5: %s answers its fixed text and keeps the coverage",
  async (code, text) => {
    const handler = github();
    install((request, signal) =>
      request.credential === "pat" ? refused(code) : handler(request, signal),
    );
    handle!.connected(true);
    await vi.waitFor(() => expect(githubGatewayCoverage()).toEqual(FULL));
    const pat = githubGatewayPatConfig()!;
    await expect(
      githubRequest(pat, "GET", "/repos/gamma/web/issues/1"),
    ).rejects.toThrow(text);
    expect(githubGatewayCoverage()).toEqual(FULL);
    // An edge the link found older than 1.7 gets no PAT config until the
    // next connect says otherwise.
    expect(githubGatewayPatConfig() === null).toBe(code === "pat_unsupported");
  },
);

test("a tool-tagged config names its tool on every request, retries included, and keeps its login, route and principal (Task-1551 V5)", async () => {
  let busy = 1;
  const handler = github();
  const { calls } = install((request, signal) =>
    request.path === "/repos/acme/web/issues/1" && busy-- > 0
      ? refused("github_busy")
      : handler(request, signal),
  );
  // An edge of 1.7 or later, so the personal access token config exists.
  handle!.connected(true);
  await vi.waitFor(() => expect(reads(calls)).toBeGreaterThan(0));
  await idle();
  const user = coveredConfig();
  const pat = githubGatewayPatConfig()!;
  const taggedUser = githubToolConfig(user, "github_mutate_issue");
  const taggedPat = githubToolConfig(pat, "github_delete_branch");
  expect(taggedUser.credential).toBeUndefined();
  expect(taggedPat.credential).toBe("pat");

  calls.length = 0;
  await githubRequest(taggedUser, "GET", "/repos/acme/web/issues/1");
  await githubRequest(taggedPat, "GET", "/repos/gamma/web/issues/2");
  // The busy answer's retry is the same tagged request.
  expect(calls.map((c) => [c.path, c.tool, c.credential])).toEqual([
    ["/repos/acme/web/issues/1", "github_mutate_issue", undefined],
    ["/repos/acme/web/issues/1", "github_mutate_issue", undefined],
    ["/repos/gamma/web/issues/2", "github_delete_branch", "pat"],
  ]);
  // Same login, same principal, so the same ETag cache and rate entries.
  expect(taggedUser.gateway.login).toBe(user.gateway.login);
  expect(githubPrincipal(taggedUser)).toBe(githubPrincipal(user));
  expect(githubPrincipal(taggedPat)).toBe(githubPrincipal(pat));
  expect(githubPrincipal(taggedPat)).not.toBe(githubPrincipal(taggedUser));
  // The untagged config is untouched.
  calls.length = 0;
  await githubRequest(user, "GET", "/repos/acme/web/issues/1");
  expect(calls[0]?.tool).toBeUndefined();
  // A token config is returned as it is.
  const token = { token: "ghp_fake", apiBaseUrl: "https://api.github.com" };
  expect(githubToolConfig(token, "github_mutate_issue")).toBe(token);
});

test("github_tool_off answers the gateway page's text and clears nothing (Task-1551 V5)", async () => {
  const handler = github();
  const { calls } = install((request, signal) =>
    request.tool === "github_mutate_issue"
      ? refused("github_tool_off")
      : handler(request, signal),
  );
  await connectAndRead(calls);
  const tagged = githubToolConfig(coveredConfig(), "github_mutate_issue");
  calls.length = 0;
  await expect(
    githubRequest(tagged, "POST", "/repos/acme/web/issues/1/labels", {
      body: { labels: ["x"] },
    }),
  ).rejects.toThrow("This tool is turned off for Pandeck on the gateway page.");
  // Refused once: no retry, and the coverage stays.
  expect(calls).toHaveLength(1);
  expect(githubGatewayCoverage()).toEqual(FULL);
});

test("onAnswer runs once per answer with its login, in the step the transport records it and before the caller resumes, through the user, PAT and tool-tagged configs; a busy retry or a refusal reports nothing early", async () => {
  let busy = 1;
  let refuse = false;
  const handler = github();
  const { calls } = install((request, signal) => {
    if (request.path === "/repos/acme/web/issues/1" && busy-- > 0)
      return refused("github_busy");
    if (refuse && request.path.startsWith("/repos/"))
      return refused("github_tool_off");
    if (request.path.startsWith("/repos/"))
      return answer(
        200,
        {},
        {},
        request.credential === "pat" ? "pat-user" : "Answerer",
      );
    return handler(request, signal);
  });
  handle!.connected(true);
  await vi.waitFor(() => expect(reads(calls)).toBeGreaterThan(0));
  await idle();
  const user = coveredConfig();
  const pat = githubGatewayPatConfig()!;
  for (const [config, login] of [
    [user, "Answerer"],
    [githubToolConfig(user, "github_mutate_issue"), "Answerer"],
    [pat, "pat-user"],
  ] as const) {
    const seen: string[] = [];
    const sending = config.gateway.send(
      { method: "GET", path: "/repos/acme/web/issues/1", query: {} },
      undefined,
      undefined,
      (answered) => seen.push(`${answered}|${config.gateway.login}`),
    );
    const answered = await sending;
    seen.push("resumed");
    expect(answered.login).toBe(login);
    expect(seen).toEqual([`${login}|${login}`, "resumed"]);
  }
  refuse = true;
  const seen: string[] = [];
  await expect(
    user.gateway.send(
      { method: "GET", path: "/repos/acme/web/issues/9", query: {} },
      undefined,
      undefined,
      (answered) => seen.push(answered),
    ),
  ).rejects.toThrow();
  expect(seen).toEqual([]);
});
