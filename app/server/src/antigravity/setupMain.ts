import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { AccountOwnershipError } from "./accountRegistry.ts";
import {
  copyPreference,
  preferenceEfforts,
  preferenceModels,
} from "./preference.ts";
import {
  antigravitySlotId,
  canonicalAntigravityExecutable,
  canonicalAntigravityPaths,
} from "./slotPaths.ts";

type Command =
  | { verb: "help" }
  | { verb: "init" }
  | { verb: "list" }
  | { verb: "prepare"; slotId: string }
  | { verb: "enroll"; accountId: string; slotId: string }
  | {
      verb: "select";
      accountId: string;
      slotId: string;
      preference: NonNullable<ReturnType<typeof copyPreference>>;
    };

const usage = `Usage: pnpm --silent --filter @assistant/server run antigravity:setup <command>

  help
  init
  prepare SLOT
  enroll ACCOUNT SLOT
  list
  select ACCOUNT SLOT MODEL EFFORT

Set DATA_DIR (an existing directory) and ANTIGRAVITY_CLI (the installed executable)
to absolute paths. ACCOUNT and SLOT are 1-64 lowercase letters, digits or hyphens,
starting with a letter or digit. After prepare exits, sign in yourself outside
Pandeck: run the official CLI's login --no-browser in the slot's private home,
with an empty environment except for HOME pointing to that home. Wait for login
and its children to exit before enroll. See docs/agent-harnesses.md.

Model candidates: ${preferenceModels.map(({ label, id }) => `${label} (${id})`).join(", ")}.
Effort candidates: ${preferenceEfforts.join(", ")}.
List and select use local configuration, not live login status or entitlement.
`;

function parse(args: string[]): Command | undefined {
  const [verb, first, second, model, effort] = args;
  if (
    args.length === 1 &&
    (verb === "help" || verb === "init" || verb === "list")
  )
    return { verb };
  if (verb === "prepare" && args.length === 2 && antigravitySlotId(first))
    return { verb, slotId: first };
  if (!antigravitySlotId(first) || !antigravitySlotId(second)) return undefined;
  if (verb === "enroll" && args.length === 3)
    return { verb, accountId: first, slotId: second };
  if (verb === "select" && args.length === 5) {
    const preference = copyPreference({ model, effort });
    if (preference)
      return { verb, accountId: first, slotId: second, preference };
  }
  return undefined;
}

class SetupError extends Error {}

function setupPaths(initialize: boolean) {
  try {
    const { DATA_DIR, ANTIGRAVITY_CLI } = process.env;
    if (!DATA_DIR || !isAbsolute(DATA_DIR) || !ANTIGRAVITY_CLI)
      throw new Error();
    const cli = canonicalAntigravityExecutable(ANTIGRAVITY_CLI);
    const parent = realpathSync.native(DATA_DIR);
    if (!lstatSync(parent).isDirectory()) throw new Error();
    const profileRoot = join(parent, "antigravity");
    const existing = lstatSync(profileRoot, { throwIfNoEntry: false });
    if (existing ? !existing.isDirectory() : !initialize) throw new Error();
    if (!existing) mkdirSync(profileRoot, { mode: 0o700 });
    return canonicalAntigravityPaths(cli, profileRoot);
  } catch {
    throw new SetupError(
      "Expected an existing absolute DATA_DIR, a private antigravity directory (create with init), and an absolute executable ANTIGRAVITY_CLI outside it.",
    );
  }
}

const uncertain =
  "Private registry release or persistence was not confirmed. Stop and reconcile offline before retrying.";
const interrupted =
  "Enrollment was interrupted. After clean release, use list to check whether the association was committed.";

async function run(
  command: Exclude<Command, { verb: "help" }>,
  signal: AbortSignal,
) {
  // Slot and registry operations share the existing exclusive owner. Importing
  // the pilot does not start the Worker, broker or database.
  const paths = setupPaths(command.verb === "init");
  const pilot = await import("./persistentAccounts.ts");
  if (signal.aborted) throw new SetupError(interrupted);
  if (command.verb === "init") {
    try {
      pilot.initializePersistentAntigravityAccounts(paths);
    } catch (error) {
      if (error instanceof AccountOwnershipError) throw error;
      throw new SetupError(
        "Initialization failed. An empty private root is required.",
      );
    }
    return "Initialized the private Antigravity registry.";
  }

  const owner = (() => {
    try {
      return pilot.openPersistentAntigravityAccounts(paths);
    } catch (error) {
      if (error instanceof AccountOwnershipError) throw error;
      throw new SetupError(
        "Private registry is missing or invalid. Initialize an empty root or inspect existing state offline.",
      );
    }
  })();
  const execute = async () => {
    switch (command.verb) {
      case "list": {
        const lines = [
          "Local Antigravity configuration (not live login or entitlement):",
        ];
        let omitted = false;
        for (const {
          accountId,
          slotId,
          enabled,
          preference,
        } of owner.configured()) {
          if (!antigravitySlotId(accountId)) {
            omitted = true;
            continue;
          }
          lines.push(
            `${accountId}  ${slotId}  ${enabled ? "enabled" : "disabled"}  ${preference ? `${preference.model} ${preference.effort}` : "unset"}`,
          );
        }
        if (omitted)
          lines.push(
            "Some prior account IDs cannot be shown or managed by this command.",
          );
        if (lines.length === 1) lines.push("No configured accounts.");
        return lines.join("\n");
      }
      case "prepare":
        try {
          owner.prepareSlot(command.slotId);
        } catch {
          throw new SetupError(
            "Could not prepare a fresh slot. Inspect any remnants offline and choose an unused slot name.",
          );
        }
        return "Prepared a private slot. Sign in yourself in its private home before enrollment.";
      case "enroll":
        try {
          await owner.enrollFresh(command.accountId, command.slotId, signal);
        } catch {
          if (signal.aborted) throw new SetupError(interrupted);
          throw new SetupError(
            "Enrollment refused or status unavailable. Use a new account alias and fresh prepared slot with a verified private login.",
          );
        }
        if (signal.aborted) throw new SetupError(interrupted);
        return "Enrolled a verified Antigravity association.";
      case "select":
        try {
          owner.selectPreference(
            { accountId: command.accountId, slotId: command.slotId },
            command.preference,
          );
        } catch {
          throw new SetupError(
            "Preference was not saved. Check the exact enabled account and current slot with list.",
          );
        }
        return "Saved the local preference for future new conversations.";
    }
  };
  const receipt = await execute().then(
    (output) => ({ ok: true as const, output }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  try {
    owner.close();
  } catch {
    throw new SetupError(uncertain);
  }
  if (!receipt.ok) throw receipt.error;
  return receipt.output;
}

async function main() {
  const command = parse(process.argv.slice(2));
  if (!command) {
    console.error(`Invalid command or arguments.\n\n${usage}`);
    process.exitCode = 2;
    return;
  }
  if (command.verb === "help") {
    console.log(usage);
    return;
  }

  const controller = new AbortController();
  const cancel = (signal: NodeJS.Signals) => {
    process.exitCode = signal === "SIGINT" ? 130 : 143;
    controller.abort();
  };
  if (command.verb === "enroll") {
    process.on("SIGINT", cancel);
    process.on("SIGTERM", cancel);
  }
  try {
    const result = await run(command, controller.signal);
    if (controller.signal.aborted) throw new SetupError(interrupted);
    console.log(result);
  } catch (error) {
    const message =
      error instanceof SetupError
        ? error.message
        : error instanceof AccountOwnershipError
          ? error.phase === "acquire"
            ? "Could not take exclusive ownership. Check private permissions and whether another owner or a leftover marker blocks the registry."
            : uncertain
          : "Antigravity setup could not complete.";
    console.error(message);
    process.exitCode ||= 1;
  } finally {
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
  }
}

await main();
