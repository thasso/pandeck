/**
 * Each user's tool exposure policy (Task-1551): per tool, on or off for each
 * of the two channels the edge tells apart, Pandeck's client link
 * (`pandeck`) and `/mcp` (`mcp`). It is configuration, not a security
 * boundary: every process on an enrolled machine runs as the user and can
 * reach both channels.
 *
 * Only the user's explicit toggles are stored, in `toolExposure.json` under
 * `stateDir` (`{v: 1, users: [{userId, set: [{name, channel, enabled}]}]}`),
 * written whole through the private atomic writer. Everything else follows
 * the default rule: on for Pandeck; on `/mcp` for every read, and for a write
 * only when it is in `MCP_DEFAULT_ON_WRITES`. With nothing stored every
 * channel behaves as before the policy.
 *
 * A missing file is empty. An unreadable one, or one of another version, is
 * logged once and the defaults apply, which can turn a switched-off tool
 * back on; the file is left as it is until the next successful set replaces
 * it. Entries for names the catalog no longer has are kept and inert. Data
 * only: the tool host builds and logs every tool refusal (`gatewayTools/`),
 * this module only answers whether a name is exposed.
 */
import { join } from "node:path";
import { createPrivateJsonFile } from "../privateJsonFile.ts";
import { StateWriteError, isOwnerId } from "./state.ts";

export type ToolChannel = "pandeck" | "mcp";
type ToolEffect = "read" | "write";

/**
 * The tools Pandeck hosts itself in client mode and runs through
 * `github.api` (Task-1450 PR7): the 11 GitHub writes and
 * `github_get_ref_checks`. Their Pandeck switch is enforced by Pandeck
 * (`localToolsOff`) and, for a call that names its tool, by `github.api`.
 * One the edge also runs on `/mcp` (an `mcpOnly` edge tool of the same name,
 * Task-1551 B1: `github_get_ref_checks`) gets that tool's `/mcp` cell.
 * `toolExposure.test.ts` pins the names to Pandeck's catalog.
 */
export const PANDECK_HOSTED_TOOLS: readonly {
  name: string;
  effect: ToolEffect;
}[] = [
  { name: "github_assign_pull_request", effect: "write" },
  { name: "github_close_pull_request", effect: "write" },
  { name: "github_comment_pull_request", effect: "write" },
  { name: "github_create_pull_request", effect: "write" },
  { name: "github_delete_branch", effect: "write" },
  { name: "github_edit_pull_request", effect: "write" },
  { name: "github_get_ref_checks", effect: "read" },
  { name: "github_mutate_issue", effect: "write" },
  { name: "github_ready_pull_request", effect: "write" },
  { name: "github_rerun_actions_run", effect: "write" },
  { name: "github_resolve_review_thread", effect: "write" },
  { name: "github_review_pull_request", effect: "write" },
];

const PANDECK_HOSTED_NAMES: ReadonlySet<string> = new Set(
  PANDECK_HOSTED_TOOLS.map((tool) => tool.name),
);

/** Whether `name` is a Pandeck-hosted tool `github.api` may be tagged with. */
export function isPandeckHostedTool(name: string): boolean {
  return PANDECK_HOSTED_NAMES.has(name);
}

/** The writes `/mcp` ran before the policy, so on there by default. */
const MCP_DEFAULT_ON_WRITES: ReadonlySet<string> = new Set([
  "jira_mutate_issue",
  "confluence_mutate_page",
  "google_gmail_archive",
]);

/** One tool the policy knows, and on which channels it can run. */
interface CatalogEntry {
  name: string;
  effect: ToolEffect;
  pandeck: boolean;
  mcp: boolean;
}

/** The edge host's listings the catalog is built from. */
interface CatalogHost {
  list(exposed: (name: string) => boolean): readonly {
    name: string;
    effect: ToolEffect;
  }[];
  mcpList(exposed: (name: string) => boolean): readonly {
    name: string;
    effect: ToolEffect;
  }[];
  clientOnlyNames(): readonly string[];
}

/**
 * Every tool the policy knows: the edge's client-link tools (Pandeck
 * available, `/mcp` when `/mcp` admits it), then its `/mcp`-only ones
 * (`/mcp` only, Task-1551 B1), then the Pandeck-hosted ones, merged into an
 * edge tool of the same name, which keeps its `/mcp` cell. The edge's tools
 * are fixed at its start, so the catalog is too. A client-only edge tool
 * (Pandeck's card previews) is card plumbing, not an agent tool: it has no
 * entry, and the host always offers it to the client link.
 */
export function exposureCatalog(
  host: CatalogHost | undefined,
): readonly CatalogEntry[] {
  const entries = new Map<string, CatalogEntry>();
  if (host) {
    const mcpListed = host.mcpList(() => true);
    const mcp = new Set(mcpListed.map((tool) => tool.name));
    const clientOnly = new Set(host.clientOnlyNames());
    for (const tool of host.list(() => true))
      if (!clientOnly.has(tool.name))
        entries.set(tool.name, {
          name: tool.name,
          effect: tool.effect,
          pandeck: true,
          mcp: mcp.has(tool.name),
        });
    // What `/mcp` lists and the client link does not: the `/mcp`-only tools.
    for (const tool of mcpListed)
      if (!entries.has(tool.name))
        entries.set(tool.name, {
          name: tool.name,
          effect: tool.effect,
          pandeck: false,
          mcp: true,
        });
  }
  for (const tool of PANDECK_HOSTED_TOOLS) {
    const edge = entries.get(tool.name);
    entries.set(
      tool.name,
      edge
        ? { ...edge, pandeck: true }
        : { ...tool, pandeck: true, mcp: false },
    );
  }
  return [...entries.values()];
}

/** The value a channel has with no stored toggle. */
function defaultEnabled(entry: CatalogEntry, channel: ToolChannel): boolean {
  if (channel === "pandeck") return true;
  return entry.effect === "read" || MCP_DEFAULT_ON_WRITES.has(entry.name);
}

/** One channel's cell for one tool, as the page shows it. */
type ExposureCell =
  | { available: false }
  | {
      available: true;
      enabled: boolean;
      source: "default" | "set";
      defaultEnabled: boolean;
    };

interface ExposureRow {
  name: string;
  effect: ToolEffect;
  pandeck: ExposureCell;
  mcp: ExposureCell;
}

type SetRefusal = "unknown_tool" | "unavailable_channel";

export interface ToolExposure {
  /** The effective value; an unknown tool or unavailable channel is off. */
  allows(userId: string, channel: ToolChannel, name: string): boolean;
  /**
   * Stores the user's toggle, or removes it with `null`. The file is written
   * before memory changes; a failed write throws `StateWriteError` and
   * leaves the policy as it was.
   */
  set(
    userId: string,
    name: string,
    channel: ToolChannel,
    enabled: boolean | null,
  ): { ok: true } | { ok: false; code: SetRefusal };
  /** Every catalog tool with its two cells for this user. */
  rows(userId: string): ExposureRow[];
  /** The Pandeck-hosted tools this user turned off for Pandeck, sorted. */
  localToolsOff(userId: string): string[];
}

const VERSION = 1;
const FILE_NAME = "toolExposure.json";
/** Longer than any tool name; a stored name beyond it is not a record. */
const MAX_NAME_LENGTH = 128;
const NAME_RE = /^[a-z][a-z0-9_]*$/;

/** A user's toggles, keyed `<channel> <name>`. */
type Toggles = Map<string, boolean>;

const keyOf = (channel: ToolChannel, name: string) => `${channel} ${name}`;

function isChannel(value: unknown): value is ToolChannel {
  return value === "pandeck" || value === "mcp";
}

function isToolName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= MAX_NAME_LENGTH &&
    NAME_RE.test(value)
  );
}

/** The document's users, or undefined when it is not a version 1 document. */
function parseDocument(
  stored: unknown,
  skip: () => void,
): Map<string, Toggles> | undefined {
  const users = new Map<string, Toggles>();
  if (stored === undefined) return users;
  const document = stored as Record<string, unknown> | null;
  if (
    typeof document !== "object" ||
    document === null ||
    document.v !== VERSION ||
    !Array.isArray(document.users)
  )
    return undefined;
  for (const user of document.users as unknown[]) {
    const record = user as Record<string, unknown> | null;
    if (
      typeof record !== "object" ||
      record === null ||
      !isOwnerId(record.userId) ||
      !Array.isArray(record.set) ||
      users.has(record.userId)
    ) {
      skip();
      continue;
    }
    const toggles: Toggles = new Map();
    for (const entry of record.set as unknown[]) {
      const item = entry as Record<string, unknown> | null;
      if (
        typeof item !== "object" ||
        item === null ||
        !isToolName(item.name) ||
        !isChannel(item.channel) ||
        typeof item.enabled !== "boolean" ||
        toggles.has(keyOf(item.channel, item.name))
      ) {
        skip();
        continue;
      }
      toggles.set(keyOf(item.channel, item.name), item.enabled);
    }
    if (toggles.size > 0) users.set(record.userId, toggles);
  }
  return users;
}

function documentOf(users: ReadonlyMap<string, Toggles>): object {
  return {
    v: VERSION,
    users: [...users].map(([userId, toggles]) => ({
      userId,
      set: [...toggles].map(([key, enabled]) => {
        const space = key.indexOf(" ");
        return {
          name: key.slice(space + 1),
          channel: key.slice(0, space),
          enabled,
        };
      }),
    })),
  };
}

/** Loads `stateDir`'s policy file for this catalog. */
export function openToolExposure(
  stateDir: string,
  catalog: readonly CatalogEntry[],
  log: (line: string) => void,
): ToolExposure {
  const file = createPrivateJsonFile(
    join(stateDir, FILE_NAME),
    "gateway tool exposure",
    { privateDirectory: "enforce" },
  );
  const byName = new Map(catalog.map((entry) => [entry.name, entry]));
  let skipped = 0;
  let users: Map<string, Toggles>;
  try {
    const loaded = file.read<unknown, Map<string, Toggles> | undefined>(
      (stored) => parseDocument(stored, () => skipped++),
    );
    if (!loaded) throw new Error("not a version 1 document");
    users = loaded;
    if (skipped > 0)
      log(
        `${FILE_NAME}: skipped ${skipped} unreadable record(s); loading the rest`,
      );
  } catch {
    log(`${FILE_NAME} unreadable; using the defaults`);
    users = new Map();
  }

  const available = (entry: CatalogEntry, channel: ToolChannel) =>
    channel === "pandeck" ? entry.pandeck : entry.mcp;

  const cellOf = (
    entry: CatalogEntry,
    channel: ToolChannel,
    toggles: Toggles | undefined,
  ): ExposureCell => {
    if (!available(entry, channel)) return { available: false };
    const fallback = defaultEnabled(entry, channel);
    const stored = toggles?.get(keyOf(channel, entry.name));
    return stored === undefined
      ? {
          available: true,
          enabled: fallback,
          source: "default",
          defaultEnabled: fallback,
        }
      : {
          available: true,
          enabled: stored,
          source: "set",
          defaultEnabled: fallback,
        };
  };

  const allows: ToolExposure["allows"] = (userId, channel, name) => {
    const entry = byName.get(name);
    if (!entry || !available(entry, channel)) return false;
    return (
      users.get(userId)?.get(keyOf(channel, name)) ??
      defaultEnabled(entry, channel)
    );
  };

  return {
    allows,
    set(userId, name, channel, enabled) {
      const entry = byName.get(name);
      if (!entry) return { ok: false, code: "unknown_tool" };
      if (!available(entry, channel))
        return { ok: false, code: "unavailable_channel" };
      const next = new Map(users);
      const toggles: Toggles = new Map(users.get(userId));
      if (enabled === null) toggles.delete(keyOf(channel, name));
      else toggles.set(keyOf(channel, name), enabled);
      if (toggles.size > 0) next.set(userId, toggles);
      else next.delete(userId);
      try {
        file.write(documentOf(next));
      } catch {
        throw new StateWriteError(`The gateway could not write ${FILE_NAME}.`);
      }
      users = next;
      return { ok: true };
    },
    rows(userId) {
      const toggles = users.get(userId);
      return catalog.map((entry) => ({
        name: entry.name,
        effect: entry.effect,
        pandeck: cellOf(entry, "pandeck", toggles),
        mcp: cellOf(entry, "mcp", toggles),
      }));
    },
    localToolsOff(userId) {
      return PANDECK_HOSTED_TOOLS.map((tool) => tool.name)
        .filter((name) => !allows(userId, "pandeck", name))
        .sort();
    },
  };
}
