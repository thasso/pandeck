import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test } from "vitest";
import {
  CLAUDE_CLI_MODELS_FAILED_TEXT,
  CLAUDE_CLI_MODELS_MALFORMED_TEXT,
  CLAUDE_CLI_MODELS_TIMEOUT_TEXT,
  CLAUDE_CLI_SIGNED_OUT,
  fetchClaudeModelIdsViaCli,
  setClaudeCliModelsExecForTests,
} from "./claudeCliModels.ts";
import {
  claudeConfigDir,
  createCredentialProfile,
  deleteCredentialProfile,
} from "./credentialProfiles.ts";
import type { BrokerExecOutcome, BrokerExecRequest } from "./spawnBroker.ts";
import { cliInitializeStdout } from "./test/claudeListings.ts";

type Request = BrokerExecRequest & { encoding: "utf8" };

/** What an entitled subscription's CLI answers, abridged. */
const ENTITLED_ROWS = [
  { value: "default", resolvedModel: "claude-opus-5-5" },
  { value: "opus", resolvedModel: "claude-opus-5-5" },
  { value: "fable", resolvedModel: "claude-fable-5-2" },
  { value: "sonnet", resolvedModel: "claude-sonnet-5-5" },
  { value: "haiku", resolvedModel: "claude-haiku-5-5" },
  { value: "claude-fable-5-1", resolvedModel: "claude-fable-5-1" },
  { value: "claude-opus-5" },
  { value: "claude-mythos-5-2", resolvedModel: "claude-mythos-5-2" },
  { value: "claude-mythos-5-1", resolvedModel: "claude-mythos-5-1" },
  { value: "opus[1m]", resolvedModel: "claude-opus-5-5[1m]" },
  { value: "claude-mythos-5-2[1m]" },
];

/** The rows a logged-out profile still answers. */
const GENERIC_ROWS = ENTITLED_ROWS.slice(0, 5);

const answered = (
  stdout: string,
  error: BrokerExecOutcome<string>["error"] = null,
): BrokerExecOutcome<string> => ({ error, stdout, stderr: "" });

const profiles: string[] = [];
/** A Claude account; logged in (a credential file present) unless asked. */
function claudeAccount({ loggedIn = true } = {}): string {
  const { id } = createCredentialProfile({
    name: "Model listing",
    provider: "claude",
  });
  profiles.push(id);
  if (loggedIn) {
    mkdirSync(claudeConfigDir(id), { recursive: true });
    writeFileSync(join(claudeConfigDir(id), ".credentials.json"), "{}");
  }
  return id;
}

afterEach(() => {
  setClaudeCliModelsExecForTests(undefined);
  for (const id of profiles.splice(0)) deleteCredentialProfile(id);
});

test("suites read nothing until a test sets a runner", async () => {
  assert.equal(
    await fetchClaudeModelIdsViaCli(claudeAccount(), 1_000),
    undefined,
  );
});

test("a profile holding no credential answers signed-out without starting a CLI", async () => {
  let runs = 0;
  setClaudeCliModelsExecForTests(async () => {
    runs += 1;
    return answered(cliInitializeStdout(ENTITLED_ROWS));
  });
  assert.equal(
    await fetchClaudeModelIdsViaCli(claudeAccount({ loggedIn: false }), 1_000),
    CLAUDE_CLI_SIGNED_OUT,
  );
  assert.equal(runs, 0);
});

test("a subscription login lists its concrete ids, mythos included", async () => {
  setClaudeCliModelsExecForTests(async () =>
    answered(cliInitializeStdout(ENTITLED_ROWS)),
  );
  const ids = await fetchClaudeModelIdsViaCli(claudeAccount(), 1_000);
  assert.deepEqual(
    new Set(ids),
    new Set([
      "claude-opus-5-5",
      "claude-fable-5-2",
      "claude-sonnet-5-5",
      "claude-haiku-5-5",
      "claude-fable-5-1",
      "claude-opus-5",
      "claude-mythos-5-2",
      "claude-mythos-5-1",
    ]),
  );
});

test("a profile without a subscription login answers signed-out, though its CLI lists generic rows", async () => {
  setClaudeCliModelsExecForTests(async () =>
    answered(cliInitializeStdout(GENERIC_ROWS, {})),
  );
  assert.equal(
    await fetchClaudeModelIdsViaCli(claudeAccount(), 1_000),
    CLAUDE_CLI_SIGNED_OUT,
  );
  setClaudeCliModelsExecForTests(async () =>
    answered(cliInitializeStdout(ENTITLED_ROWS, { subscriptionType: " " })),
  );
  assert.equal(
    await fetchClaudeModelIdsViaCli(claudeAccount(), 1_000),
    CLAUDE_CLI_SIGNED_OUT,
  );
});

test("asks the brokered CLI one initialize request in the profile's minimal environment", async () => {
  let seen: Request | undefined;
  setClaudeCliModelsExecForTests(async (req) => {
    seen = req;
    return answered(cliInitializeStdout(ENTITLED_ROWS));
  });
  const profileId = claudeAccount();
  // An inherited Claude variable (any CLAUDE_/ANTHROPIC_ name is scrubbed)
  // never reaches the CLI; a non-credential sentinel stands in for one.
  const inherited = "CLAUDE_CODE_INHERITED_SENTINEL";
  process.env[inherited] = "1";
  try {
    await fetchClaudeModelIdsViaCli(profileId, 1_000);
  } finally {
    delete process.env[inherited];
  }
  assert.ok(seen);
  assert.equal(seen.env.CLAUDE_CONFIG_DIR, claudeConfigDir(profileId));
  assert.equal(seen.env[inherited], undefined);
  assert.equal(seen.awaitExit, true);
  assert.ok(seen.signal);
  assert.deepEqual(seen.args.slice(0, 5), [
    "--print",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
  ]);
  const lines = String(seen.input).trim().split("\n");
  assert.equal(lines.length, 1, "one request, then EOF: no turn");
  const request = JSON.parse(lines[0] ?? "") as {
    type: string;
    request: { subtype: string };
  };
  assert.equal(request.type, "control_request");
  assert.equal(request.request.subtype, "initialize");
});

test("failures throw fixed texts, never the CLI's output", async () => {
  const profileId = claudeAccount();
  const cliDetail = "cli-output-marker";
  const cases: Array<
    [string, () => Promise<BrokerExecOutcome<string>>, string]
  > = [
    [
      "spawn failure",
      async () => {
        throw new Error(cliDetail);
      },
      CLAUDE_CLI_MODELS_FAILED_TEXT,
    ],
    [
      "non-zero exit without an answer",
      async () => answered(cliDetail, { code: 1, message: cliDetail }),
      CLAUDE_CLI_MODELS_FAILED_TEXT,
    ],
    [
      "an error answer",
      async () =>
        answered(
          JSON.stringify({
            type: "control_response",
            response: {
              subtype: "error",
              request_id: "pa-model-listing",
              error: cliDetail,
            },
          }),
        ),
      CLAUDE_CLI_MODELS_FAILED_TEXT,
    ],
    [
      "no answer",
      async () => answered(`${cliDetail}\n{"type":"system"}`),
      CLAUDE_CLI_MODELS_MALFORMED_TEXT,
    ],
    [
      "a valid answer, then a failed exit",
      async () =>
        answered(cliInitializeStdout(ENTITLED_ROWS), {
          code: 1,
          message: cliDetail,
        }),
      CLAUDE_CLI_MODELS_FAILED_TEXT,
    ],
    [
      "a valid answer, then output past the buffer",
      async () =>
        answered(cliInitializeStdout(ENTITLED_ROWS), {
          code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
          message: cliDetail,
        }),
      CLAUDE_CLI_MODELS_FAILED_TEXT,
    ],
    ...[undefined, [], {}, { subscriptionType: "Claude Team" }].map(
      (account): [string, () => Promise<BrokerExecOutcome<string>>, string] => [
        `a success whose account is ${JSON.stringify(account)}`,
        async () =>
          answered(
            JSON.stringify({
              type: "control_response",
              response: {
                subtype: "success",
                request_id: "pa-model-listing",
                response: { models: ENTITLED_ROWS, account },
              },
            }),
          ),
        CLAUDE_CLI_MODELS_MALFORMED_TEXT,
      ],
    ),
    [
      "models not a list",
      async () =>
        answered(
          cliInitializeStdout(cliDetail as unknown as typeof ENTITLED_ROWS),
        ),
      CLAUDE_CLI_MODELS_MALFORMED_TEXT,
    ],
  ];
  for (const [name, run, text] of cases) {
    setClaudeCliModelsExecForTests(run);
    await assert.rejects(
      fetchClaudeModelIdsViaCli(profileId, 1_000),
      (err: Error) => {
        assert.equal(err.message, text, name);
        return true;
      },
    );
  }
});

test("a read that outlives its timeout is cancelled and reported as one", async () => {
  let cancelled = false;
  setClaudeCliModelsExecForTests(
    (req) =>
      new Promise((resolve) => {
        req.signal?.addEventListener("abort", () => {
          cancelled = true;
          // It had already printed a valid answer, then hung: still a timeout.
          resolve(
            answered(cliInitializeStdout(ENTITLED_ROWS), {
              code: "ABORT_ERR",
              message: "aborted",
            }),
          );
        });
      }),
  );
  await assert.rejects(
    fetchClaudeModelIdsViaCli(claudeAccount(), 20),
    new RegExp(CLAUDE_CLI_MODELS_TIMEOUT_TEXT),
  );
  assert.equal(cancelled, true);
});

test("reads run one at a time, and a failed one does not block the next", async () => {
  let running = 0;
  let peak = 0;
  let calls = 0;
  setClaudeCliModelsExecForTests(async () => {
    calls += 1;
    running += 1;
    peak = Math.max(peak, running);
    await new Promise((resolve) => setTimeout(resolve, 5));
    running -= 1;
    if (calls === 1) throw new Error("first fails");
    return answered(cliInitializeStdout(ENTITLED_ROWS));
  });
  const a = claudeAccount();
  const b = claudeAccount();
  const results = await Promise.allSettled([
    fetchClaudeModelIdsViaCli(a, 1_000),
    fetchClaudeModelIdsViaCli(b, 1_000),
    fetchClaudeModelIdsViaCli(a, 1_000),
  ]);
  assert.equal(peak, 1);
  assert.deepEqual(
    results.map((r) => r.status),
    ["rejected", "fulfilled", "fulfilled"],
  );
});
