/**
 * A Claude account's model listing without the credential gateway: the
 * official CLI's own answer to one `initialize` control request, asked through
 * the spawn broker (`claudeCredentialStatus.ts` asks `auth status` the same
 * way). The CLI asks with its profile's login, so the server never holds a
 * token, and no turn runs: stdin closes after the request.
 *
 * Only a subscription login counts. A logged-out profile still answers with a
 * generic list, so a response whose `account` names no `subscriptionType` is
 * "signed-out", never evidence that narrows or grants: the cache drops what
 * the account granted before. A logged-in CLI lists its account's catalog,
 * gated models (mythos) included, but one that could not fetch it may answer
 * generic rows, so its ids are only grants (`ClaudeModelGrants`).
 * Only `claude-` ids are kept, an alias row (`opus`, `default`) contributing
 * the concrete id it resolves to, without a context suffix such as `[1m]`.
 *
 * Failures throw fixed texts: CLI output and account fields are never logged.
 */
import { claudeLoginEnvironmentFrom } from "./claudeLoginDriver.ts";
import {
  claudeProfileEnvironment,
  claudeProfileHasCredential,
} from "./credentialProfiles.ts";
import { claudeCliPath } from "./runtimeAssets.ts";
import {
  brokerExecFile,
  type BrokerExecOutcome,
  type BrokerExecRequest,
} from "./spawnBroker.ts";
import { userHomeDir } from "./userHome.ts";

export const CLAUDE_CLI_MODELS_TIMEOUT_TEXT =
  "Claude model listing from the CLI timed out.";
export const CLAUDE_CLI_MODELS_FAILED_TEXT =
  "Claude model listing from the CLI failed.";
export const CLAUDE_CLI_MODELS_MALFORMED_TEXT =
  "Claude model listing from the CLI was not recognised.";

/** The CLI answered, and its profile has no subscription login. */
export const CLAUDE_CLI_SIGNED_OUT = "signed-out";

const REQUEST_ID = "pa-model-listing";
const INITIALIZE_LINE =
  JSON.stringify({
    type: "control_request",
    request_id: REQUEST_ID,
    request: { subtype: "initialize" },
  }) + "\n";

/** The CLI in stream-json mode, no settings, nothing persisted. */
const CLI_ARGS = [
  "--print",
  "--input-format",
  "stream-json",
  "--output-format",
  "stream-json",
  "--verbose",
  "--setting-sources",
  "",
  "--no-session-persistence",
];

/** The initialize answer also carries commands and agents. */
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

type Exec = (
  req: BrokerExecRequest & { encoding: "utf8" },
) => Promise<BrokerExecOutcome<string>>;

/**
 * How reads run the CLI; undefined reads nothing, as with the gateway off.
 * Suites start with none (`test/setup.ts`), so none spawns a real CLI.
 */
let exec: Exec | undefined = (req) => brokerExecFile(req);

/** Tests only: how reads run the CLI, or none to read nothing. */
export function setClaudeCliModelsExecForTests(next: Exec | undefined): void {
  exec = next;
}

/** One read at a time: a refresh of every account never bursts CLIs. */
let queue: Promise<unknown> = Promise.resolve();

/**
 * The `initialize` answer in the CLI's stream-json output: its success
 * payload, "error" when the CLI refused it, or null when there is none.
 */
function initializeResponse(
  stdout: string,
): Record<string, unknown> | "error" | null {
  for (const line of stdout.split("\n")) {
    if (!line.includes(REQUEST_ID)) continue;
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      continue;
    }
    const outer = (message as { type?: unknown; response?: unknown }) ?? {};
    if (outer.type !== "control_response") continue;
    const response = outer.response as
      | { request_id?: unknown; subtype?: unknown; response?: unknown }
      | undefined;
    if (response?.request_id !== REQUEST_ID) continue;
    if (response.subtype !== "success") return "error";
    const payload = response.response;
    return payload !== null && typeof payload === "object"
      ? (payload as Record<string, unknown>)
      : null;
  }
  return null;
}

/**
 * Whether the CLI answered for a claude.ai subscription login. Only a
 * well-formed `account` (an object naming its `apiProvider`, as both a
 * logged-in and a logged-out CLI answer) can say no; anything else is
 * malformed, so it never revokes what the account granted before.
 */
function subscriptionLogin(payload: Record<string, unknown>): boolean {
  const account = payload.account;
  if (account === null || typeof account !== "object" || Array.isArray(account))
    throw new Error(CLAUDE_CLI_MODELS_MALFORMED_TEXT);
  const { apiProvider, subscriptionType } = account as {
    apiProvider?: unknown;
    subscriptionType?: unknown;
  };
  if (typeof apiProvider !== "string")
    throw new Error(CLAUDE_CLI_MODELS_MALFORMED_TEXT);
  return typeof subscriptionType === "string" && subscriptionType.trim() !== "";
}

/** The concrete ids the CLI's model rows name. */
function listedIds(models: unknown): string[] {
  if (!Array.isArray(models)) throw new Error(CLAUDE_CLI_MODELS_MALFORMED_TEXT);
  const ids = new Set<string>();
  for (const row of models) {
    if (row === null || typeof row !== "object") continue;
    const { value, resolvedModel } = row as {
      value?: unknown;
      resolvedModel?: unknown;
    };
    for (const raw of [resolvedModel, value]) {
      if (typeof raw !== "string") continue;
      // A context-size variant (`claude-opus-5-5[1m]`) runs the same model.
      const id = raw.replace(/\[\d+m\]$/i, "");
      if (id.startsWith("claude-")) ids.add(id);
    }
  }
  return [...ids];
}

async function read(
  run: Exec,
  profileId: string,
  timeoutMs: number,
): Promise<string[] | typeof CLAUDE_CLI_SIGNED_OUT> {
  const signal = AbortSignal.timeout(timeoutMs);
  let outcome: BrokerExecOutcome<string>;
  try {
    outcome = await run({
      file: claudeCliPath(),
      args: CLI_ARGS,
      cwd: userHomeDir(),
      env: claudeLoginEnvironmentFrom(claudeProfileEnvironment(profileId)),
      encoding: "utf8",
      maxBuffer: MAX_OUTPUT_BYTES,
      input: INITIALIZE_LINE,
      signal,
      awaitExit: true,
    });
  } catch {
    throw new Error(
      signal.aborted
        ? CLAUDE_CLI_MODELS_TIMEOUT_TEXT
        : CLAUDE_CLI_MODELS_FAILED_TEXT,
    );
  }
  // The CLI exits 0 once stdin closes: a timeout or any failed exit voids the
  // run, whatever answer it printed first.
  if (signal.aborted) throw new Error(CLAUDE_CLI_MODELS_TIMEOUT_TEXT);
  if (outcome.error) throw new Error(CLAUDE_CLI_MODELS_FAILED_TEXT);
  const payload = initializeResponse(outcome.stdout);
  if (payload === "error") throw new Error(CLAUDE_CLI_MODELS_FAILED_TEXT);
  if (payload === null) throw new Error(CLAUDE_CLI_MODELS_MALFORMED_TEXT);
  if (!subscriptionLogin(payload)) return CLAUDE_CLI_SIGNED_OUT;
  return listedIds(payload.models);
}

/**
 * The model ids the account's CLI lists for its subscription login;
 * {@link CLAUDE_CLI_SIGNED_OUT} when the CLI answered without one, or at once,
 * with no CLI started, when the profile holds no credential at all (no file,
 * no confirmed Keychain login: a CLI could only answer signed-out, and a login
 * found later is a credential change that reads again); undefined when no CLI
 * reader is set. Reads queue one at a time; the timeout counts from this
 * read's own start.
 */
export function fetchClaudeModelIdsViaCli(
  profileId: string,
  timeoutMs: number,
): Promise<string[] | typeof CLAUDE_CLI_SIGNED_OUT | undefined> {
  const run = exec;
  if (!run) return Promise.resolve(undefined);
  if (!claudeProfileHasCredential(profileId))
    return Promise.resolve(CLAUDE_CLI_SIGNED_OUT);
  const result = queue.then(() => read(run, profileId, timeoutMs));
  queue = result.catch(() => undefined);
  return result;
}
