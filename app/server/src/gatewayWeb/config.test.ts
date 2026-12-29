/**
 * The gateway UI's config file (Task-1402): what refuses to start, that no
 * refusal echoes the file, and the allow rule.
 */
import assert from "node:assert/strict";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, test } from "vitest";
import { FAKE_CLIENT } from "../test/atlassianFake.ts";
import { FAKE_GITHUB_CLIENT } from "../test/githubFake.ts";
import { FAKE_GOOGLE_CLIENT } from "../test/googleOAuthFake.ts";
import { FAKE_SLACK_CLIENT } from "../test/slackFake.ts";
import {
  admittedEmail,
  defaultDistDir,
  GatewayWebConfigError,
  loadGatewayWebConfig,
  requestedAtlassianScopes,
  type AllowRule,
} from "./config.ts";

const PW = "config-test-client-pw";

/**
 * The default list (Task-1439 P1), written out literally, not imported from
 * config.ts: a change there must show up as a failing test here.
 */
const DEFAULT_SCOPES = [
  // Classic scopes.
  "read:jira-work",
  "write:jira-work",
  "read:jira-user",
  "read:confluence-content.all",
  "write:confluence-content",
  "search:confluence",
  "read:confluence-space.summary",
  "read:confluence-content.summary",
  "readonly:content.attachment:confluence",
  "write:confluence-file",
  // Granular Jira Software.
  "read:board-scope:jira-software",
  "read:project:jira",
  "read:sprint:jira-software",
  "read:epic:jira-software",
  "read:issue-details:jira",
  "read:board-scope.admin:jira-software",
  "write:issue:jira-software",
  "write:sprint:jira-software",
  // Granular Confluence, with the two deletes last in the group.
  "read:page:confluence",
  "read:space:confluence",
  "read:comment:confluence",
  "read:attachment:confluence",
  "write:page:confluence",
  "write:comment:confluence",
  "read:label:confluence",
  "read:hierarchical-content:confluence",
  "delete:page:confluence",
  "delete:attachment:confluence",
  "offline_access",
];
const directories: string[] = [];

afterEach(() => {
  for (const dir of directories.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

function fixture(change: (config: Record<string, unknown>) => void = () => {}) {
  const dir = mkdtempSync(join(tmpdir(), "gateway-web-config-"));
  directories.push(dir);
  const dist = join(dir, "dist");
  writeFileSync(join(dir, "cert.pem"), "CERT");
  writeFileSync(join(dir, "key.pem"), "KEY");
  mkdirSync(dist);
  writeFileSync(join(dist, "gateway.html"), "<!doctype html>");
  const config: Record<string, unknown> = {
    port: 8443,
    publicOrigin: "https://gateway.example.org",
    certFile: join(dir, "cert.pem"),
    keyFile: join(dir, "key.pem"),
    distDir: dist,
    oidc: {
      issuer: "https://issuer.example",
      clientId: "client",
      clientSecret: PW,
    },
    allow: {
      emailDomains: ["Example.org"],
      emails: [],
      claims: { hd: "example.org" },
    },
  };
  change(config);
  const file = join(dir, "ui.json");
  writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
  return { dir, file };
}

function refusal(file: string): string {
  try {
    loadGatewayWebConfig(file);
  } catch (err) {
    assert.ok(err instanceof GatewayWebConfigError);
    assert.ok(!err.message.includes(PW), "the refusal holds no secret");
    return err.message;
  }
  assert.fail("the config was accepted");
}

test("a well-formed file loads, lowercasing the rule", () => {
  const { file, dir } = fixture();
  const config = loadGatewayWebConfig(file);
  assert.equal(config.port, 8443);
  assert.equal(config.publicOrigin, "https://gateway.example.org");
  assert.equal(config.certPem, "CERT");
  assert.equal(config.keyPem, "KEY");
  assert.equal(config.distDir, join(dir, "dist"));
  assert.deepEqual(config.oidc, {
    issuer: "https://issuer.example",
    clientId: "client",
    clientSecret: PW,
  });
  assert.deepEqual(config.allow, {
    emailDomains: ["example.org"],
    emails: [],
    claims: { hd: "example.org" },
  });
});

test("the Atlassian preset is optional and, when given, fixes the site and the sign-in email", () => {
  assert.equal(loadGatewayWebConfig(fixture().file).atlassian, undefined);
  const { file } = fixture(
    (c) =>
      (c.atlassian = { site: " team.atlassian.net ", emailFromSignIn: true }),
  );
  assert.deepEqual(loadGatewayWebConfig(file).atlassian, {
    site: "team.atlassian.net",
    emailFromSignIn: true,
    scopes: DEFAULT_SCOPES,
  });
  const siteOnly = fixture((c) => (c.atlassian = { site: "t.atlassian.net" }));
  assert.deepEqual(loadGatewayWebConfig(siteOnly.file).atlassian, {
    site: "t.atlassian.net",
    emailFromSignIn: false,
    scopes: DEFAULT_SCOPES,
  });
});

test("the Atlassian OAuth client: clientId and clientSecret each load alone or together; empty ones refuse without echoing", () => {
  const load = (atlassian: Record<string, unknown>) =>
    loadGatewayWebConfig(fixture((c) => (c.atlassian = atlassian)).file)
      .atlassian;
  assert.deepEqual(load({ clientId: FAKE_CLIENT.clientId }), {
    emailFromSignIn: false,
    clientId: FAKE_CLIENT.clientId,
    scopes: DEFAULT_SCOPES,
  });
  assert.deepEqual(load({ clientSecret: FAKE_CLIENT.clientSecret }), {
    emailFromSignIn: false,
    clientSecret: FAKE_CLIENT.clientSecret,
    scopes: DEFAULT_SCOPES,
  });
  assert.deepEqual(
    load({
      site: "t.atlassian.net",
      clientId: FAKE_CLIENT.clientId,
      clientSecret: FAKE_CLIENT.clientSecret,
    }),
    {
      site: "t.atlassian.net",
      emailFromSignIn: false,
      clientId: FAKE_CLIENT.clientId,
      clientSecret: FAKE_CLIENT.clientSecret,
      scopes: DEFAULT_SCOPES,
    },
  );
  for (const [atlassian, field] of [
    [
      { clientId: "", clientSecret: FAKE_CLIENT.clientSecret },
      /atlassian\.clientId/,
    ],
    [
      { clientId: " ", clientSecret: FAKE_CLIENT.clientSecret },
      /atlassian\.clientId/,
    ],
    [
      { clientId: FAKE_CLIENT.clientId, clientSecret: "" },
      /atlassian\.clientSecret/,
    ],
    [
      { clientId: FAKE_CLIENT.clientId, clientSecret: 7 },
      /atlassian\.clientSecret/,
    ],
  ] as const) {
    const message = refusal(fixture((c) => (c.atlassian = atlassian)).file);
    assert.match(message, field);
    assert.doesNotMatch(
      message,
      new RegExp(`${FAKE_CLIENT.clientId}|${FAKE_CLIENT.clientSecret}`),
    );
  }
});

/** Task-1420 R6: what the Slack tools read as the user, in that order. */
const R6_SLACK_SCOPES = [
  "search:read",
  "channels:history",
  "groups:history",
  "im:history",
  "mpim:history",
  "channels:read",
  "groups:read",
  "im:read",
  "mpim:read",
  "files:read",
  "users:read",
  "users:read.email",
  "usergroups:read",
];

test("the Slack OAuth client: clientId and clientSecret each load alone or together; empty ones refuse without echoing", () => {
  const { clientId, clientSecret } = FAKE_SLACK_CLIENT;
  const userScopes = R6_SLACK_SCOPES;
  const load = (slack: unknown) =>
    loadGatewayWebConfig(fixture((c) => (c.slack = slack)).file).slack;
  assert.equal(loadGatewayWebConfig(fixture().file).slack, undefined);
  assert.deepEqual(load({}), { userScopes });
  assert.deepEqual(load({ clientId }), { clientId, userScopes });
  assert.deepEqual(load({ clientSecret }), { clientSecret, userScopes });
  assert.deepEqual(load({ clientId, clientSecret }), {
    clientId,
    clientSecret,
    userScopes,
  });
  // Atlassian's preset is untouched beside it.
  const both = loadGatewayWebConfig(
    fixture((c) => {
      c.slack = { clientId };
      c.atlassian = { clientId: FAKE_CLIENT.clientId };
    }).file,
  );
  assert.deepEqual(both.slack, { clientId, userScopes });
  assert.equal(both.atlassian?.clientId, FAKE_CLIENT.clientId);
  for (const [slack, field] of [
    [{ clientId: "", clientSecret }, /slack\.clientId/],
    [{ clientId: " ", clientSecret }, /slack\.clientId/],
    [{ clientId, clientSecret: "" }, /slack\.clientSecret/],
    [{ clientId, clientSecret: 7 }, /slack\.clientSecret/],
    ["x", /slack must be an object/],
    [[clientId], /slack must be an object/],
  ] as const) {
    const message = refusal(fixture((c) => (c.slack = slack)).file);
    assert.match(message, field);
    assert.doesNotMatch(message, new RegExp(`${clientId}|${clientSecret}`));
  }
});

test("slack.userScopes: absent gives the 13 R6 scopes; a valid list drops duplicates; a bad one refuses naming the field only", () => {
  const { clientId } = FAKE_SLACK_CLIENT;
  const load = (slack: unknown) =>
    loadGatewayWebConfig(fixture((c) => (c.slack = slack)).file).slack;
  assert.deepEqual(load({ clientId })?.userScopes, R6_SLACK_SCOPES);
  assert.equal(R6_SLACK_SCOPES.length, 13);
  assert.deepEqual(
    load({
      clientId,
      userScopes: [
        "search:read",
        "files:read",
        "search:read",
        "users:read.email",
      ],
    })?.userScopes,
    ["search:read", "files:read", "users:read.email"],
  );
  // Without clientId the section parses; nothing is offered (server.ts).
  assert.deepEqual(load({ userScopes: ["files:read"] }), {
    userScopes: ["files:read"],
  });
  const tooMany = Array.from({ length: 65 }, (_, i) => `scope${i}:read`);
  for (const userScopes of [
    [],
    tooMany,
    ["chat:write,files:read"],
    ["search read"],
    ["Search:read"],
    ["files:read", 7],
    "files:read",
    { scope: "files:read" },
  ]) {
    const message = refusal(
      fixture((c) => (c.slack = { clientId, userScopes })).file,
    );
    assert.match(message, /slack\.userScopes/);
    for (const value of [
      "chat:write",
      "search read",
      "Search:read",
      "scope64:read",
      clientId,
    ])
      assert.ok(!message.includes(value), message);
  }
});

test("slack.teamId: a Slack team id is kept; anything else refuses naming the field only", () => {
  const { clientId } = FAKE_SLACK_CLIENT;
  const load = (slack: unknown) =>
    loadGatewayWebConfig(fixture((c) => (c.slack = slack)).file).slack;
  assert.equal(load({ clientId, teamId: "T0123ABC" })?.teamId, "T0123ABC");
  assert.deepEqual(load({ teamId: "T0123ABC" }), {
    teamId: "T0123ABC",
    userScopes: R6_SLACK_SCOPES,
  });
  for (const teamId of ["t0123", "X0123", "T", `T${"A".repeat(31)}`, 42]) {
    const message = refusal(
      fixture((c) => (c.slack = { clientId, teamId })).file,
    );
    assert.match(message, /slack\.teamId/);
    assert.ok(!message.includes(String(teamId)) || teamId === "T", message);
    assert.ok(!message.includes(clientId), message);
  }
});

test("slack.userTokens: off unless exactly true; exclusive with slack.clientId; refusals echo no value (Task-1620)", () => {
  const { clientId, clientSecret } = FAKE_SLACK_CLIENT;
  const load = (slack: unknown) =>
    loadGatewayWebConfig(fixture((c) => (c.slack = slack)).file).slack;
  assert.equal(load({})?.userTokens, undefined);
  assert.equal(load({ userTokens: false })?.userTokens, undefined);
  assert.deepEqual(load({ userTokens: true, teamId: "T0123ABC" }), {
    teamId: "T0123ABC",
    userScopes: R6_SLACK_SCOPES,
    userTokens: true,
  });
  // Off beside the OAuth client: the sign-in as before.
  assert.deepEqual(load({ clientId, userTokens: false }), {
    clientId,
    userScopes: R6_SLACK_SCOPES,
  });
  for (const value of [
    "yes",
    "true",
    1,
    null,
    {},
    [true],
    FAKE_MISPLACED_VALUE,
  ]) {
    const message = refusal(
      fixture((c) => (c.slack = { userTokens: value })).file,
    );
    assert.equal(
      message,
      "gateway UI config: slack.userTokens must be true or false",
    );
  }
  for (const slack of [
    { userTokens: true, clientId },
    { userTokens: true, clientId, clientSecret },
  ]) {
    const message = refusal(fixture((c) => (c.slack = slack)).file);
    assert.equal(
      message,
      "gateway UI config: slack.userTokens and slack.clientId exclude each other: one Slack mode per deployment",
    );
    assert.ok(!message.includes(clientId), message);
    assert.ok(!message.includes(clientSecret), message);
  }
});

test("atlassian.scopes: absent gives the default list; a list keeps case, drops duplicates and always ends with offline_access", () => {
  const scopes = (value: unknown) =>
    loadGatewayWebConfig(
      fixture(
        (c) =>
          (c.atlassian = {
            clientId: FAKE_CLIENT.clientId,
            ...(value === undefined ? {} : { scopes: value }),
          }),
      ).file,
    ).atlassian?.scopes;
  assert.deepEqual(scopes(undefined), DEFAULT_SCOPES);
  assert.deepEqual(scopes(["read:jira-work"]), [
    "read:jira-work",
    "offline_access",
  ]);
  assert.deepEqual(scopes(["Read:Jira-Work"]), [
    "Read:Jira-Work",
    "offline_access",
  ]);
  assert.deepEqual(
    scopes(["offline_access", "read:jira-work", "read:jira-work"]),
    ["offline_access", "read:jira-work"],
  );
  assert.equal(
    scopes(Array.from({ length: 64 }, (_, i) => `s${i}`))?.length,
    65,
  );
});

test("requestedAtlassianScopes: the loaded list, or the default without a UI config or without atlassian.scopes (Task-1463 P5b)", () => {
  // No UI config, and a UI config with no atlassian section: the default.
  assert.deepEqual(requestedAtlassianScopes(), DEFAULT_SCOPES);
  const plain = loadGatewayWebConfig(fixture().file);
  assert.equal(plain.atlassian, undefined);
  assert.deepEqual(requestedAtlassianScopes(plain), DEFAULT_SCOPES);
  // An override is what the gateway asks for, offline_access appended.
  const override = loadGatewayWebConfig(
    fixture(
      (c) =>
        (c.atlassian = {
          clientId: FAKE_CLIENT.clientId,
          scopes: ["read:page:confluence", "delete:page:confluence"],
        }),
    ).file,
  );
  assert.deepEqual(requestedAtlassianScopes(override), [
    "read:page:confluence",
    "delete:page:confluence",
    "offline_access",
  ]);
  // A fresh copy each time: a caller cannot change the default.
  requestedAtlassianScopes().push("x");
  assert.deepEqual(requestedAtlassianScopes(), DEFAULT_SCOPES);
});

test("atlassian.scopes refuses a non-list, an empty or spaced entry, a long entry and more than 64 entries, naming only the field", () => {
  const SENTINEL = "FAKE_SCOPE_SENTINEL";
  for (const value of [
    SENTINEL,
    [SENTINEL, ""],
    [SENTINEL, `${SENTINEL} x`],
    [SENTINEL, 7],
    [`${SENTINEL}\u00e9`],
    [`${SENTINEL}${"x".repeat(128)}`],
    Array.from({ length: 65 }, (_, i) => `${SENTINEL}${i}`),
  ]) {
    const message = refusal(
      fixture((c) => (c.atlassian = { scopes: value })).file,
    );
    assert.match(message, /^gateway UI config: atlassian\.scopes /);
    assert.doesNotMatch(message, new RegExp(SENTINEL));
  }
});

test("the default list is also a valid atlassian.scopes override: the same list comes back, 29 distinct entries, within the 2,048-character bound", () => {
  const config = loadGatewayWebConfig(
    fixture(
      (c) =>
        (c.atlassian = {
          clientId: FAKE_CLIENT.clientId,
          scopes: DEFAULT_SCOPES,
        }),
    ).file,
  );
  assert.deepEqual(config.atlassian?.scopes, DEFAULT_SCOPES);
  assert.equal(DEFAULT_SCOPES.length, 29);
  assert.equal(new Set(DEFAULT_SCOPES).size, DEFAULT_SCOPES.length);
  // The vault refuses a token answer whose `scope` exceeds MAX_SCOPE_CHARS
  // (2,048) in app/server/src/gateway/vaultAtlassian.ts, so connect would fail.
  assert.ok(DEFAULT_SCOPES.join(" ").length <= 2_048);
});

/** Synthetic: Coder's Google client id and a v02-style Coder token. */
const FAKE_CODER_CLIENT_ID = "FAKE_coder-google-client.apps.example";
const FAKE_CODER_API_TOKEN = "FAKE_coder-api-token-sentinel";
const GOOGLE = "https://accounts.google.com";

/** The fixture with Google as its issuer and `coder` as given. */
function coderFixture(coder: unknown, issuer = GOOGLE) {
  return fixture((c) => {
    (c.oidc as Record<string, unknown>).issuer = issuer;
    c.coder = coder;
  });
}

test("the coder preset: absent leaves coder undefined; given, both keys load", () => {
  assert.equal(loadGatewayWebConfig(fixture().file).coder, undefined);
  assert.deepEqual(
    loadGatewayWebConfig(
      coderFixture({
        googleClientId: ` ${FAKE_CODER_CLIENT_ID} `,
        automaticApproval: true,
      }).file,
    ).coder,
    { googleClientId: FAKE_CODER_CLIENT_ID, automaticApproval: true },
  );
  // Turned off, the client id stays.
  assert.deepEqual(
    loadGatewayWebConfig(
      coderFixture({
        googleClientId: FAKE_CODER_CLIENT_ID,
        automaticApproval: false,
      }).file,
    ).coder,
    { googleClientId: FAKE_CODER_CLIENT_ID, automaticApproval: false },
  );
});

test("coderWorkspaces pins an HTTPS origin independently of Google enrollment", () => {
  assert.equal(loadGatewayWebConfig(fixture().file).coderWorkspaces, undefined);
  const independent = loadGatewayWebConfig(
    fixture((c) => {
      c.coderWorkspaces = { url: "https://Coder.Example.test:8443/" };
    }).file,
  );
  assert.equal(independent.coder, undefined);
  assert.deepEqual(independent.coderWorkspaces, {
    url: "https://coder.example.test:8443",
  });
  const both = loadGatewayWebConfig(
    fixture((c) => {
      (c.oidc as Record<string, unknown>).issuer = GOOGLE;
      c.coder = {
        googleClientId: FAKE_CODER_CLIENT_ID,
        automaticApproval: true,
      };
      c.coderWorkspaces = { url: "https://Coder.Example.test:443" };
    }).file,
  );
  assert.deepEqual(both.coder, {
    googleClientId: FAKE_CODER_CLIENT_ID,
    automaticApproval: true,
  });
  assert.deepEqual(both.coderWorkspaces, { url: "https://coder.example.test" });
});

test("coderWorkspaces refuses more than an HTTPS origin without echoing any value", () => {
  const host = "coder.example.test";
  for (const value of [
    null,
    [],
    {},
    { url: `http://${host}` },
    { url: `https://${host}/path` },
    { url: `https://${host}/path/..` },
    { url: `https://${host}?` },
    { url: `https://${host}/#` },
    { url: `https://@${host}` },
    { url: `https://${host}:0` },
    { url: `https://${host}\n` },
    { url: `https://${host}\u0000` },
    { url: `https://${host}`, token: FAKE_CODER_API_TOKEN },
  ]) {
    const message = refusal(
      fixture((c) => {
        c.coderWorkspaces = value;
      }).file,
    );
    assert.match(message, /^gateway UI config: coderWorkspaces/);
    assert.ok(!message.includes(host));
    assert.ok(!message.includes(FAKE_CODER_API_TOKEN));
  }
});

test("the coder preset refuses a missing or empty id, a non-boolean switch, an unknown key and a non-Google issuer, naming the field and no value", () => {
  const valid = {
    googleClientId: FAKE_CODER_CLIENT_ID,
    automaticApproval: true,
  };
  const cases: [string, unknown, string | undefined, RegExp][] = [
    ["not an object", "x", undefined, /^gateway UI config: coder must be/],
    ["a list", [valid], undefined, /^gateway UI config: coder must be/],
    [
      "missing id",
      { automaticApproval: true },
      undefined,
      /^gateway UI config: coder\.googleClientId /,
    ],
    [
      "empty id",
      { ...valid, googleClientId: " " },
      undefined,
      /^gateway UI config: coder\.googleClientId /,
    ],
    [
      "id not a string",
      { ...valid, googleClientId: 7 },
      undefined,
      /^gateway UI config: coder\.googleClientId /,
    ],
    [
      "missing switch",
      { googleClientId: FAKE_CODER_CLIENT_ID },
      undefined,
      /^gateway UI config: coder\.automaticApproval /,
    ],
    [
      "switch a string",
      { ...valid, automaticApproval: "true" },
      undefined,
      /^gateway UI config: coder\.automaticApproval /,
    ],
    [
      "an apiToken",
      { ...valid, apiToken: FAKE_CODER_API_TOKEN },
      undefined,
      /^gateway UI config: coder takes only /,
    ],
    [
      "another issuer",
      valid,
      "https://issuer.example",
      /^gateway UI config: coder needs oidc\.issuer https:\/\/accounts\.google\.com$/,
    ],
    [
      "Google's issuer with a slash",
      valid,
      "https://accounts.google.com/",
      /^gateway UI config: coder needs oidc\.issuer /,
    ],
  ];
  for (const [name, coder, issuer, expected] of cases) {
    const message = refusal(coderFixture(coder, issuer).file);
    assert.match(message, expected, name);
    assert.ok(!message.includes(FAKE_CODER_CLIENT_ID), `${name}: no id`);
    assert.ok(!message.includes(FAKE_CODER_API_TOKEN), `${name}: no token`);
    assert.ok(!message.includes("apiToken"), `${name}: no key from the file`);
  }
});

/** Synthetic: what a misplaced App secret or key path would hold. */
const FAKE_MISPLACED_VALUE = "FAKE_github-misplaced-sentinel";

test("the github preset: absent leaves github undefined; given, only the client id loads", () => {
  assert.equal(loadGatewayWebConfig(fixture().file).github, undefined);
  assert.deepEqual(
    loadGatewayWebConfig(
      fixture(
        (c) => (c.github = { clientId: ` ${FAKE_GITHUB_CLIENT.clientId} ` }),
      ).file,
    ).github,
    { clientId: FAKE_GITHUB_CLIENT.clientId },
  );
});

test("the github preset takes exactly clientId: anything else refuses, naming the field and no value", () => {
  const cases: [string, unknown, RegExp][] = [
    ["not an object", "x", /^gateway UI config: github must be an object$/],
    ["null", null, /^gateway UI config: github must be an object$/],
    [
      "a list",
      [{ clientId: FAKE_GITHUB_CLIENT.clientId }],
      /^gateway UI config: github must be an object$/,
    ],
    ["missing id", {}, /^gateway UI config: github\.clientId /],
    ["empty id", { clientId: " " }, /^gateway UI config: github\.clientId /],
    [
      "id not a string",
      { clientId: 7 },
      /^gateway UI config: github\.clientId /,
    ],
    ...["clientSecret", "appId", "privateKeyFile", "unexpected"].map(
      (key): [string, unknown, RegExp] => [
        `a ${key}`,
        { clientId: FAKE_GITHUB_CLIENT.clientId, [key]: FAKE_MISPLACED_VALUE },
        /^gateway UI config: github takes only clientId$/,
      ],
    ),
  ];
  for (const [name, github, expected] of cases) {
    const message = refusal(fixture((c) => (c.github = github)).file);
    assert.match(message, expected, name);
    assert.ok(!message.includes(FAKE_MISPLACED_VALUE), `${name}: no value`);
    assert.ok(
      !message.includes(FAKE_GITHUB_CLIENT.clientId),
      `${name}: no client id`,
    );
  }
});

test("githubPersonalTokens: off unless exactly true; any other value refuses without echoing it (Task-1566)", () => {
  assert.equal(
    loadGatewayWebConfig(fixture().file).githubPersonalTokens,
    false,
  );
  for (const value of [true, false])
    assert.equal(
      loadGatewayWebConfig(
        fixture((c) => (c.githubPersonalTokens = value)).file,
      ).githubPersonalTokens,
      value,
    );
  for (const value of ["true", 1, null, {}, [true], FAKE_MISPLACED_VALUE]) {
    const message = refusal(
      fixture((c) => (c.githubPersonalTokens = value)).file,
    );
    assert.equal(
      message,
      "gateway UI config: githubPersonalTokens must be true or false",
    );
  }
});

for (const key of ["context7", "braveSearch", "tempo"] as const)
  test(`${key}: off unless exactly true; any other value refuses without echoing it (Task-1609, Task-1608)`, () => {
    assert.equal(loadGatewayWebConfig(fixture().file)[key], false);
    for (const value of [true, false])
      assert.equal(
        loadGatewayWebConfig(fixture((c) => (c[key] = value)).file)[key],
        value,
      );
    for (const value of ["true", 1, null, {}, [true], FAKE_MISPLACED_VALUE]) {
      const message = refusal(fixture((c) => (c[key] = value)).file);
      assert.equal(message, `gateway UI config: ${key} must be true or false`);
    }
  });

test("forgejo: absent by default; baseUrl normalized; anything else refuses without echoing it (Task-1607)", () => {
  assert.equal(loadGatewayWebConfig(fixture().file).forgejo, undefined);
  assert.deepEqual(
    loadGatewayWebConfig(
      fixture(
        (c) => (c.forgejo = { baseUrl: "https://Git.Example.test/forgejo/" }),
      ).file,
    ).forgejo,
    { baseUrl: "https://git.example.test/forgejo" },
  );
  for (const value of [
    "https://git.example.test",
    [],
    { baseUrl: "http://git.example.test" },
    { baseUrl: "https://u:p@git.example.test" },
    { baseUrl: "https://git.example.test/?q=1" },
    { baseUrl: FAKE_MISPLACED_VALUE },
    { baseUrl: "https://git.example.test", token: FAKE_MISPLACED_VALUE },
  ]) {
    const message = refusal(fixture((c) => (c.forgejo = value)).file);
    assert.match(message, /^gateway UI config: forgejo/);
    assert.ok(!message.includes(String(FAKE_MISPLACED_VALUE)), message);
  }
});

/**
 * D-S1 (Task-1573), in that order: the default "Connect Google" scopes, with
 * Drive's full scope in place of `drive.readonly` (Task-1713 AC1).
 */
const D_S1_GOOGLE_SCOPES = [
  "openid",
  "email",
  "profile",
  "https://www.googleapis.com/auth/calendar.readonly",
  "https://www.googleapis.com/auth/drive",
  "https://www.googleapis.com/auth/gmail.modify",
  "https://www.googleapis.com/auth/meetings.space.readonly",
];

test("the Google OAuth client: clientId and clientSecret each load alone or together; empty ones refuse without echoing", () => {
  const { clientId, clientSecret } = FAKE_GOOGLE_CLIENT;
  const scopes = D_S1_GOOGLE_SCOPES;
  const load = (google: unknown) =>
    loadGatewayWebConfig(fixture((c) => (c.google = google)).file).google;
  assert.equal(loadGatewayWebConfig(fixture().file).google, undefined);
  assert.deepEqual(load({}), { scopes });
  assert.deepEqual(load({ clientId }), { clientId, scopes });
  assert.deepEqual(load({ clientSecret }), { clientSecret, scopes });
  assert.deepEqual(load({ clientId, clientSecret }), {
    clientId,
    clientSecret,
    scopes,
  });
  // The page's own sign-in client is untouched beside it.
  const both = loadGatewayWebConfig(
    fixture((c) => (c.google = { clientId })).file,
  );
  assert.deepEqual(both.google, { clientId, scopes });
  assert.equal(both.oidc.clientId, "client");
  for (const [google, field] of [
    [{ clientId: "", clientSecret }, /google\.clientId/],
    [{ clientId: " ", clientSecret }, /google\.clientId/],
    [{ clientId, clientSecret: "" }, /google\.clientSecret/],
    [{ clientId, clientSecret: 7 }, /google\.clientSecret/],
    ["x", /google must be an object/],
    [[clientId], /google must be an object/],
  ] as const) {
    const message = refusal(fixture((c) => (c.google = google)).file);
    assert.match(message, field);
    assert.doesNotMatch(message, new RegExp(`${clientId}|${clientSecret}`));
  }
});

test("google.scopes: absent gives D-S1; a list keeps case, drops duplicates and always has openid and email; a bad one refuses naming the field only", () => {
  const { clientId } = FAKE_GOOGLE_CLIENT;
  const load = (scopes: unknown) =>
    loadGatewayWebConfig(fixture((c) => (c.google = { clientId, scopes })).file)
      .google?.scopes;
  assert.deepEqual(load(undefined), D_S1_GOOGLE_SCOPES);
  // The default list fits the vault's 2,048-character scope bound.
  assert.ok(D_S1_GOOGLE_SCOPES.join(" ").length <= 2_048);
  const drive = "https://www.googleapis.com/auth/drive.readonly";
  // openid and email are put first when missing, kept where given.
  assert.deepEqual(load([drive]), ["openid", "email", drive]);
  assert.deepEqual(load([drive, "email"]), ["openid", drive, "email"]);
  assert.deepEqual(load(["email", "openid", drive, drive]), [
    "email",
    "openid",
    drive,
  ]);
  assert.deepEqual(load([]), ["openid", "email"]);
  const SENTINEL = "FAKE_GOOGLE_SCOPE_SENTINEL";
  for (const value of [
    SENTINEL,
    [SENTINEL, ""],
    [SENTINEL, `${SENTINEL} x`],
    [SENTINEL, 7],
    [`${SENTINEL}\u00e9`],
    [`${SENTINEL}${"x".repeat(128)}`],
    Array.from({ length: 65 }, (_, i) => `${SENTINEL}${i}`),
  ]) {
    const message = refusal(
      fixture((c) => (c.google = { clientId, scopes: value })).file,
    );
    assert.match(message, /^gateway UI config: google\.scopes /);
    assert.doesNotMatch(message, new RegExp(SENTINEL));
  }
});

test("the port defaults to 443", () => {
  const { file } = fixture((c) => delete c.port);
  assert.equal(loadGatewayWebConfig(file).port, 443);
});

test("a file group or others can read refuses to start", () => {
  const { file } = fixture();
  chmodSync(file, 0o640);
  assert.match(refusal(file), /group or others/);
  chmodSync(file, 0o604);
  assert.match(refusal(file), /group or others/);
});

test("each unsafe or incomplete setting refuses with a fixed message", () => {
  const cases: [string, (c: Record<string, unknown>) => void, RegExp][] = [
    [
      "http origin",
      (c) => (c.publicOrigin = "http://gateway.example.org"),
      /publicOrigin/,
    ],
    [
      "origin with a path",
      (c) => (c.publicOrigin = "https://gateway.example.org/ui"),
      /publicOrigin/,
    ],
    [
      "origin with a slash",
      (c) => (c.publicOrigin = "https://gateway.example.org/"),
      /publicOrigin/,
    ],
    [
      "http issuer",
      (c) =>
        ((c.oidc as Record<string, unknown>).issuer = "http://issuer.example"),
      /oidc.issuer/,
    ],
    [
      "no client secret",
      (c) => delete (c.oidc as Record<string, unknown>).clientSecret,
      /oidc.clientSecret/,
    ],
    [
      "empty allow rule",
      (c) => (c.allow = { emailDomains: [], emails: [] }),
      /at least one/,
    ],
    ["no allow rule", (c) => delete c.allow, /allow/],
    [
      "claim not a string",
      (c) =>
        (c.allow = { emailDomains: ["example.org"], claims: { hd: true } }),
      /allow.claims/,
    ],
    ["missing cert", (c) => (c.certFile = "/nonexistent/cert.pem"), /certFile/],
    ["missing key", (c) => (c.keyFile = "/nonexistent/key.pem"), /keyFile/],
    ["no gateway.html", (c) => (c.distDir = "/nonexistent"), /gateway.html/],
    ["port out of range", (c) => (c.port = 70_000), /port/],
    ["atlassian not an object", (c) => (c.atlassian = "x"), /atlassian/],
    [
      "empty atlassian site",
      (c) => (c.atlassian = { site: " " }),
      /atlassian.site/,
    ],
    [
      "emailFromSignIn not a boolean",
      (c) => (c.atlassian = { emailFromSignIn: "yes" }),
      /atlassian.emailFromSignIn/,
    ],
  ];
  for (const [name, change, expected] of cases)
    assert.match(refusal(fixture(change).file), expected, name);
});

test("a file that is not JSON refuses without echoing it", () => {
  const { file } = fixture();
  writeFileSync(file, `{"oidc": {"clientSecret": "${PW}"`, { mode: 0o600 });
  assert.match(refusal(file), /not valid JSON/);
});

test("the allow rule: a verified email by domain or address, and every claim", () => {
  const allow: AllowRule = {
    emailDomains: ["example.org"],
    emails: ["guest@example.net"],
    claims: { hd: "example.org" },
  };
  const ok = {
    email: "P@Example.org",
    email_verified: true,
    hd: "example.org",
  };
  assert.equal(admittedEmail(allow, ok), "p@example.org");
  assert.equal(
    admittedEmail(allow, { ...ok, email: "guest@example.net" }),
    "guest@example.net",
  );
  for (const claims of [
    { ...ok, email_verified: "true" },
    { ...ok, email_verified: 1 },
    { ...ok, email_verified: undefined },
    { ...ok, email: undefined },
    { ...ok, email: "" },
    { ...ok, email: "@example.org" },
    { ...ok, email: "p@sub.example.org" },
    { ...ok, email: "other@example.net" },
    { ...ok, hd: "example.net" },
    { ...ok, hd: undefined },
  ])
    assert.equal(
      admittedEmail(allow, claims),
      undefined,
      JSON.stringify(claims),
    );
});

test("without distDir, the source reads the checkout's build and a bundle the directory beside it", () => {
  const checkout = resolve(
    fileURLToPath(new URL(".", import.meta.url)),
    "../../../web/dist-gateway",
  );
  assert.equal(defaultDistDir(), checkout);
  assert.equal(
    defaultDistDir("file:///opt/pandeck/runtime/gateway-edge.js"),
    "/opt/pandeck/runtime/gateway-web",
  );
  // The default is checked like a named directory.
  const { file } = fixture((config) => delete config.distDir);
  try {
    assert.equal(loadGatewayWebConfig(file).distDir, checkout);
  } catch (err) {
    assert.ok(err instanceof GatewayWebConfigError);
    assert.match(err.message, /distDir holds no gateway\.html/);
  }
});

/** Synthetic: the Open Pandeck section (AISYS-18). */
const FAKE_PANDECK = {
  coderUrl: "https://coder.example",
  token: "FAKE_pandeck-coder-token-sentinel",
  templateId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
  appSlug: "pandeck",
};

test("the pandeck section: absent leaves it undefined; given, the four keys load", () => {
  assert.equal(loadGatewayWebConfig(fixture().file).pandeck, undefined);
  assert.deepEqual(
    loadGatewayWebConfig(fixture((c) => (c.pandeck = FAKE_PANDECK)).file)
      .pandeck,
    FAKE_PANDECK,
  );
  // Coder answers ids lowercase; an upper-case UUID loads lowercase.
  assert.equal(
    loadGatewayWebConfig(
      fixture(
        (c) =>
          (c.pandeck = {
            ...FAKE_PANDECK,
            templateId: FAKE_PANDECK.templateId.toUpperCase(),
          }),
      ).file,
    ).pandeck?.templateId,
    FAKE_PANDECK.templateId,
  );
});

test("the pandeck section refuses a bad or extra key, naming the field and never the token", () => {
  const cases: [string, unknown, RegExp][] = [
    ["not an object", "x", /pandeck must be an object$/],
    [
      "an extra key",
      { ...FAKE_PANDECK, workspaceName: "x" },
      /pandeck takes only /,
    ],
    [
      "http Coder",
      { ...FAKE_PANDECK, coderUrl: "http://coder.example" },
      /pandeck\.coderUrl must be an https:\/\/ URL$/,
    ],
    [
      "a path",
      { ...FAKE_PANDECK, coderUrl: "https://coder.example/x" },
      /pandeck\.coderUrl must be https:\/\/host\[:port\] with no path$/,
    ],
    ["no token", { ...FAKE_PANDECK, token: "" }, /pandeck\.token /],
    [
      "a template name",
      { ...FAKE_PANDECK, templateId: "devbox-pandeck" },
      /pandeck\.templateId must be a UUID$/,
    ],
    [
      "a bad slug",
      { ...FAKE_PANDECK, appSlug: "Pan deck" },
      /pandeck\.appSlug must be a Coder app slug$/,
    ],
    // Coder's slugs are lowercase; a number (an `s` after it) is read as a port.
    [
      "slug Pandeck",
      { ...FAKE_PANDECK, appSlug: "Pandeck" },
      /pandeck\.appSlug must be a Coder app slug$/,
    ],
    [
      "slug 3000",
      { ...FAKE_PANDECK, appSlug: "3000" },
      /pandeck\.appSlug must be a Coder app slug$/,
    ],
    [
      "slug 80s",
      { ...FAKE_PANDECK, appSlug: "80s" },
      /pandeck\.appSlug must be a Coder app slug$/,
    ],
  ];
  for (const [name, pandeck, expected] of cases) {
    const message = refusal(fixture((c) => (c.pandeck = pandeck)).file);
    assert.match(message, expected, name);
    assert.ok(!message.includes(FAKE_PANDECK.token), `${name}: no token`);
  }
});
