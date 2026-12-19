import { afterEach, expect, test, vi } from "vitest";
import {
  forgejoPrincipal,
  forgejoRequest,
  knownForgejoLogin,
  resolveForgejoLogin,
  type ForgejoGatewayTransport,
} from "./forgejoClient.ts";
import {
  forgejoViewerReview,
  viewerReviewReadAs,
} from "./forgejoViewerReview.ts";

afterEach(() => vi.restoreAllMocks());

test("gateway identity is fresh without unrelated I/O and failures never return cached identity", async () => {
  let owner = "alice";
  let latest: string | null = null;
  let fail = false;
  const send = vi.fn(async () => {
    if (fail) throw new Error("unreachable");
    latest = owner;
    return {
      status: 200,
      totalCount: null,
      location: null,
      truncated: false,
      login: owner,
      body: Buffer.from(JSON.stringify({ login: owner })),
    };
  });
  const config = {
    baseUrl: "https://identity.example",
    gateway: {
      get login() {
        return latest;
      },
      send,
    },
  };
  expect(await resolveForgejoLogin(config)).toBe("alice");
  owner = "bob";
  expect(await resolveForgejoLogin(config)).toBe("bob");
  fail = true;
  expect(await resolveForgejoLogin(config)).toBeNull();
  expect(send).toHaveBeenCalledTimes(3);
});

test("gateway config and response principals share normalized instance and login scope", async () => {
  const gateway: ForgejoGatewayTransport = {
    login: "Alice",
    async send() {
      return {
        status: 200,
        totalCount: null,
        location: null,
        truncated: false,
        login: "ALICE",
        body: Buffer.from("{}"),
      };
    },
  };
  const first = { baseUrl: "https://ONE.example:443/forgejo/api/v1/", gateway };
  const same = { baseUrl: "https://one.example/forgejo", gateway };
  const otherHost = { baseUrl: "https://two.example/forgejo", gateway };
  const otherPath = { baseUrl: "https://one.example", gateway };
  const key = forgejoPrincipal(first);
  expect(key).toBe(forgejoPrincipal(same));
  expect(key).not.toBe(forgejoPrincipal(otherHost));
  expect(key).not.toBe(forgejoPrincipal(otherPath));
  expect((await forgejoRequest(first, "GET", "/user")).principal).toBe(key);
});

test("local-token login caching and token/instance separation stay unchanged", async () => {
  const fetch = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(
      async () => new Response(JSON.stringify({ login: "local-alice" })),
    );
  const config = {
    baseUrl: "https://local-identity.example",
    token: "fixture-token",
  };
  expect(await resolveForgejoLogin(config)).toBe("local-alice");
  expect(await resolveForgejoLogin(config)).toBe("local-alice");
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(forgejoPrincipal(config)).not.toBe(
    forgejoPrincipal({ ...config, token: "other-fixture" }),
  );
  expect(forgejoPrincipal(config)).not.toBe(
    forgejoPrincipal({ ...config, baseUrl: "https://other-local.example" }),
  );
  expect(await resolveForgejoLogin({ ...config, token: "" })).toBeNull();
  expect(fetch).toHaveBeenCalledTimes(1);
});

test("the known login is the one /user proved under exactly this principal", async () => {
  vi.spyOn(globalThis, "fetch").mockImplementation(
    async () => new Response(JSON.stringify({ login: "Known-Alice" })),
  );
  const config = {
    baseUrl: "https://known-identity.example",
    token: "known-fixture",
  };
  expect(knownForgejoLogin(config)).toBeNull();
  expect(await resolveForgejoLogin(config)).toBe("Known-Alice");
  expect(knownForgejoLogin(config)).toBe("Known-Alice");
  // A replaced token proves nothing until it is asked.
  expect(knownForgejoLogin({ ...config, token: "replaced" })).toBeNull();
  expect(knownForgejoLogin({ ...config, token: "" })).toBeNull();

  // Through the gateway: the /user login of the account that answered last,
  // unproven once the edge's token answers as someone else.
  let owner = "gw-alice";
  let latest: string | null = null;
  const gateway: ForgejoGatewayTransport = {
    get login() {
      return latest;
    },
    async send() {
      latest = owner;
      return {
        status: 200,
        totalCount: null,
        location: null,
        truncated: false,
        login: owner,
        body: Buffer.from(JSON.stringify({ login: "Renamed-Alice" })),
      };
    },
  };
  const viaGateway = { baseUrl: "https://known-gateway.example", gateway };
  expect(await resolveForgejoLogin(viaGateway)).toBe("Renamed-Alice");
  expect(knownForgejoLogin(viaGateway)).toBe("Renamed-Alice");
  owner = "gw-bob";
  await forgejoRequest(viaGateway, "GET", "/version");
  expect(knownForgejoLogin(viaGateway)).toBeNull();
});

test("a same-token account rename is seen within a minute, never bound as none", async () => {
  let account = "original";
  const fetch = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(
      async () => new Response(JSON.stringify({ login: account })),
    );
  let now = 1_000_000;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const config = {
    baseUrl: "https://rename-identity.example",
    token: "rename-fixture",
  };
  expect(await resolveForgejoLogin(config)).toBe("original");
  const before = forgejoViewerReview(
    { kind: "complete", reviews: [] },
    "original",
  );

  // Renamed at Forgejo; the token is unchanged.
  account = "renamed";
  now += 30_000;
  expect(await resolveForgejoLogin(config)).toBe("original");
  now += 31_000;
  const login = await resolveForgejoLogin(config);
  expect(login).toBe("renamed");
  expect(fetch).toHaveBeenCalledTimes(2);

  // The review list names the renamed account: read as it, the review counts.
  const evidence = forgejoViewerReview(
    {
      kind: "complete",
      reviews: [
        {
          id: 1,
          user: { login: "renamed" },
          state: "APPROVED",
          submitted_at: new Date(0).toISOString(),
        },
      ],
    },
    login ?? "",
  );
  expect(evidence.latest?.verdict).toBe("approved");
  // Served against the login proven now, the old "none" is dropped.
  const known = knownForgejoLogin(config);
  expect(known).toBe("renamed");
  expect(viewerReviewReadAs(evidence, known)).toBe(true);
  expect(viewerReviewReadAs(before, known)).toBe(false);
});
