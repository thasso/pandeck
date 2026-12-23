/**
 * A `SessionStore` rooted at ONE credential profile's Claude config directory.
 *
 * Interactive queries reach a profile's transcripts through the environment:
 * `claudeProfileEnvironment` sets `CLAUDE_CONFIG_DIR` on the subprocess, so a
 * named profile's sessions live under
 * `DATA_DIR/credential-profiles/<id>/claude/projects/<projectKey>/`. The SDK's
 * session MUTATION helpers (`forkSession`, `deleteSession`) take no env: they
 * run in this process and resolve the local root from OUR environment, which is
 * the default profile's. Their `dir` option only picks the project key WITHIN a
 * root, so it cannot reach another profile's transcripts.
 *
 * Mutating `process.env.CLAUDE_CONFIG_DIR` around each call would be the obvious
 * shortcut and is not safe here: sessions on different profiles run
 * concurrently, so a global flip races every other in-flight call. Instead we
 * hand the SDK an explicit store bound to one profile's root, which is the
 * supported override and stays correct under concurrency.
 *
 * The on-disk layout mirrors the CLI's exactly — `<root>/projects/<projectKey>/
 * <sessionId>.jsonl`, one JSON object per line — because the CLI itself reads
 * and writes these files whenever the session next runs.
 */
import {
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  rename,
  rm,
  type FileHandle,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  claudeConfigDir,
  legacyDefaultProfileId,
  listCredentialProfiles,
  noAccountError,
} from "../credentialProfiles.ts";

/** The SDK's `SessionKey`, minimally typed (we only key on these fields). */
interface SessionKeyLike {
  projectKey: string;
  sessionId: string;
  /** Set for subagent transcripts; undefined is the main one. */
  subpath?: string;
}

type StoreEntry = Record<string, unknown>;

function transcriptPath(root: string, key: SessionKeyLike): string {
  const base = join(root, "projects", key.projectKey);
  return key.subpath
    ? join(base, key.sessionId, `${key.subpath}.jsonl`)
    : join(base, `${key.sessionId}.jsonl`);
}

function readEntries(path: string): StoreEntry[] | null {
  if (!existsSync(path)) return null;
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return null;
  }
  const out: StoreEntry[] = [];
  // Tolerate a torn final line: the CLI may be mid-append.
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      out.push(JSON.parse(trimmed) as StoreEntry);
    } catch {
      continue;
    }
  }
  return out;
}

/**
 * The store for `profileId`'s transcripts. Only the operations the session
 * mutations actually use are implemented: `load` + `append` (fork) and `delete`.
 * The listing operations stay unimplemented on purpose — PA never lists native
 * sessions, and the SDK treats a missing optional member as "unsupported"
 * rather than as an empty result, which is the honest answer here.
 *
 * ASYMMETRY worth knowing: without `listSubkeys` the SDK materializes only the
 * MAIN transcript, so a fork copies the conversation but not the session's
 * subagent/sidechain transcripts, while `delete` DOES remove the whole subagent
 * directory. Deleting more than we copy is the safe direction — a child never
 * inherits subagent history it cannot resume, and a deleted session leaves
 * nothing behind — but implement `listSubkeys` here if forks ever need it.
 */
export function claudeProfileSessionStore(profileId: string | undefined) {
  // An unbound session's store is the protected default's, where it exists.
  const account = profileId ?? legacyDefaultProfileId("claude");
  if (account === undefined) throw noAccountError("claude");
  const root = claudeConfigDir(account);
  return {
    root,
    async load(key: SessionKeyLike): Promise<StoreEntry[] | null> {
      return readEntries(transcriptPath(root, key));
    },
    async append(key: SessionKeyLike, entries: StoreEntry[]): Promise<void> {
      const path = transcriptPath(root, key);
      mkdirSync(dirname(path), { recursive: true });
      const body = entries.map((entry) => JSON.stringify(entry)).join("\n");
      if (!body) return;
      const existing = existsSync(path) ? readFileSync(path, "utf8") : "";
      const needsNewline = existing.length > 0 && !existing.endsWith("\n");
      writeFileSync(path, `${needsNewline ? "\n" : ""}${body}\n`, {
        flag: existing ? "a" : "w",
      });
    },
    async delete(key: SessionKeyLike): Promise<void> {
      // The main transcript AND the session's subagent directory, matching what
      // the SDK's own local deletion removes.
      rmSync(transcriptPath(root, key), { force: true });
      rmSync(join(root, "projects", key.projectKey, key.sessionId), {
        recursive: true,
        force: true,
      });
    },
  };
}

/**
 * The SDK keys a fork's read and write by the destination cwd. Keep its writes
 * there; only the main source transcript may be read from a different key in
 * the same profile. A missing or ambiguous source cannot name a cut.
 */
export function claudeForkSourceStore(
  profileId: string | undefined,
  sourceId: string,
) {
  const store = claudeProfileSessionStore(profileId);
  return {
    ...store,
    async load(key: SessionKeyLike): Promise<StoreEntry[] | null> {
      const entries = await store.load(key);
      if (
        entries?.length ||
        key.sessionId !== sourceId ||
        key.subpath !== undefined
      )
        return entries;
      const matches = await transcriptProjectKeys(store.root, sourceId).catch(
        (error: unknown) => {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
          throw error;
        },
      );
      if (matches.length > 1)
        throw new Error(
          "Cannot fork: the Claude source transcript is ambiguous in its account.",
        );
      const projectKey = matches[0];
      return projectKey !== undefined && projectKey !== key.projectKey
        ? store.load({ ...key, projectKey })
        : null;
    },
  };
}

/** The account's project directories holding the native transcript `providerSessionId`. */
async function transcriptProjectKeys(
  root: string,
  providerSessionId: string,
): Promise<string[]> {
  if (!/^[a-z0-9][a-z0-9_-]*$/i.test(providerSessionId))
    throw new Error("The Claude session id cannot name a transcript.");
  const source = join(root, "projects");
  const matches: string[] = [];
  for (const key of await readdir(source, { withFileTypes: true })) {
    if (!key.isDirectory()) continue;
    try {
      const file = await lstat(
        join(source, key.name, `${providerSessionId}.jsonl`),
      );
      if (!file.isFile())
        throw new Error("The Claude transcript is not a regular file.");
      matches.push(key.name);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return matches;
}

/**
 * Whether the account holds exactly one native transcript `providerSessionId`,
 * which a query can resume; false for a missing or unreadable store.
 */
export async function claudeTranscriptResumable(
  profileId: string,
  providerSessionId: string,
): Promise<boolean> {
  try {
    return (
      (
        await transcriptProjectKeys(
          claudeConfigDir(profileId),
          providerSessionId,
        )
      ).length === 1
    );
  } catch {
    return false;
  }
}

/**
 * The account that holds native transcript `providerSessionId`: the first of
 * `preferred` that does, else any Claude account (the set the delete sweep
 * scans, {@link removeClaudeSessionFromAllProfiles}); undefined when none does.
 */
export async function claudeTranscriptHolder(
  providerSessionId: string,
  preferred: readonly string[],
): Promise<string | undefined> {
  const candidates = new Set([
    ...preferred,
    ...listCredentialProfiles()
      .filter((profile) => profile.provider === "claude")
      .map((profile) => profile.id),
  ]);
  for (const profileId of candidates)
    if (await claudeTranscriptResumable(profileId, providerSessionId))
      return profileId;
  return undefined;
}

/** Stage full native history; commit removes the source, rollback the destination. */
export async function copyClaudeSessionForAccount(
  previous: string,
  next: string,
  providerSessionId: string,
): Promise<{ commit: () => Promise<void>; rollback: () => Promise<void> }> {
  const matches = await transcriptProjectKeys(
    claudeConfigDir(previous),
    providerSessionId,
  );
  if (matches.length !== 1)
    throw new Error(
      "Cannot locate the complete Claude transcript for this account switch.",
    );
  const projectKey = matches[0]!;
  const from = join(claudeConfigDir(previous), "projects", projectKey);
  const to = join(claudeConfigDir(next), "projects", projectKey);
  await mkdir(to, { recursive: true });
  if (!(await lstat(to)).isDirectory())
    throw new Error("The destination Claude project is not a directory.");
  const temporary = await mkdtemp(join(to, ".account-switch-"));
  const main = `${providerSessionId}.jsonl`;
  const remove = async (base: string): Promise<void> => {
    await Promise.all([
      rm(join(base, main), { force: true }),
      rm(join(base, providerSessionId), { recursive: true, force: true }),
    ]);
  };
  let installed = false;
  const copy = (path: string, destination: string) =>
    cp(path, destination, {
      recursive: true,
      filter: async (entry) => {
        const stat = await lstat(entry);
        if (!stat.isFile() && !stat.isDirectory())
          throw new Error(
            "Claude session copying requires regular files and directories.",
          );
        return true;
      },
    });
  try {
    await copy(join(from, main), join(temporary, main));
    let subagents = false;
    try {
      await lstat(join(from, providerSessionId));
      subagents = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (subagents)
      await copy(
        join(from, providerSessionId),
        join(temporary, providerSessionId),
      );
    await rename(join(temporary, main), join(to, main));
    installed = true;
    await rm(join(to, providerSessionId), { recursive: true, force: true });
    if (subagents)
      await rename(
        join(temporary, providerSessionId),
        join(to, providerSessionId),
      );
  } catch (error) {
    if (installed)
      await remove(to).catch(() => {
        console.warn(
          "[claude] Account-switch destination rollback failed; session deletion will retry.",
        );
      });
    throw error;
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
  return { commit: () => remove(from), rollback: () => remove(to) };
}

/** DELETE also sweeps leftovers from failed best-effort account moves. */
export async function removeClaudeSessionFromAllProfiles(
  providerSessionId: string,
  boundProfileId?: string,
): Promise<void> {
  if (!/^[a-z0-9][a-z0-9_-]*$/i.test(providerSessionId))
    throw new Error("The Claude session id cannot name a transcript.");
  // The registry lists the protected default where the install still has it;
  // no directory is made for one it does not.
  const ids = new Set([
    ...listCredentialProfiles()
      .filter((profile) => profile.provider === "claude")
      .map((profile) => profile.id),
    ...(boundProfileId ? [boundProfileId] : []),
  ]);
  for (const id of ids) {
    const root = join(claudeConfigDir(id), "projects");
    let directories;
    try {
      directories = await readdir(root, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        console.warn(
          "[claude] Could not scan a profile for deleted-session transcript cleanup.",
        );
      continue;
    }
    const remove = async (base: string) => {
      const removed = await Promise.allSettled([
        rm(join(base, `${providerSessionId}.jsonl`), { force: true }),
        rm(join(base, providerSessionId), { force: true, recursive: true }),
      ]);
      if (removed.some((result) => result.status === "rejected"))
        console.warn(
          "[claude] Deleted-session transcript cleanup failed in a profile.",
        );
    };
    for (const directory of directories) {
      if (!directory.isDirectory()) continue;
      const base = join(root, directory.name);
      await remove(base);
      try {
        const staged = await readdir(base, { withFileTypes: true });
        for (const stage of staged) {
          if (stage.isDirectory() && stage.name.startsWith(".account-switch-"))
            await remove(join(base, stage.name));
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT")
          console.warn(
            "[claude] Could not scan staged deleted-session transcripts.",
          );
      }
    }
  }
}

/** How far back from a transcript's end a saved `cost-state` is looked for. */
const COST_STATE_SCAN_MAX_BYTES = 64 * 1024 * 1024;
const COST_STATE_SCAN_CHUNK_BYTES = 256 * 1024;
/** Far beyond one `cost-state` entry (a few hundred bytes per model). */
const COST_STATE_LINE_MAX_BYTES = 256 * 1024;

/**
 * The last valid `cost-state` entry `providerSessionId`'s transcript saved, if
 * any. A resumed or forked CLI continues its running totals from it, so the
 * first `result` of that query already carries what the entry holds. The
 * entry is the CLI's own record and its shape is not part of the SDK's types;
 * callers treat it as a hint to verify, never as billing truth. The project
 * key is found by looking, not by re-deriving the CLI's path sanitizing.
 *
 * Read like the CLI reads it: backwards from the end, where it is appended at
 * each exit, in bounded chunks and at most {@link COST_STATE_SCAN_MAX_BYTES}.
 * Only a regular file is read — opened non-blocking and without following a
 * link, so a FIFO or a link planted under the name can neither hang nor
 * redirect the turn that is starting.
 */
export async function lastSavedCostState(
  profileId: string | undefined,
  providerSessionId: string,
): Promise<StoreEntry | undefined> {
  const account = profileId ?? legacyDefaultProfileId("claude");
  if (account === undefined) return undefined;
  const projects = join(claudeConfigDir(account), "projects");
  let keys: string[];
  try {
    keys = await readdir(projects);
  } catch {
    return undefined;
  }
  const name = `${providerSessionId}.jsonl`;
  for (const projectKey of keys) {
    let handle: FileHandle;
    try {
      handle = await open(
        join(projects, projectKey, name),
        constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
      );
    } catch {
      continue;
    }
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) return undefined;
      return await scanBackForCostState(handle, stat.size, providerSessionId);
    } finally {
      await handle.close();
    }
  }
  return undefined;
}

async function scanBackForCostState(
  handle: FileHandle,
  size: number,
  providerSessionId: string,
): Promise<StoreEntry | undefined> {
  // Lines are cut on newline BYTES and decoded whole, so a chunk boundary
  // inside a multi-byte character never corrupts the line holding it. Each
  // chunk is searched natively and only once; the line still open to its
  // left is carried as pieces, and dropped once it outgrows any `cost-state`
  // entry, so a multi-megabyte tool result costs one pass, not one per chunk.
  let end = size;
  let open: Buffer[] = [];
  let openBytes = 0;
  const carry = (piece: Buffer): void => {
    if (openBytes > COST_STATE_LINE_MAX_BYTES) return;
    open.unshift(piece);
    openBytes += piece.length;
  };
  const closeOpenLine = (head: Buffer): StoreEntry | undefined => {
    const entry =
      openBytes + head.length > COST_STATE_LINE_MAX_BYTES
        ? undefined
        : costStateLine(Buffer.concat([head, ...open]), providerSessionId);
    open = [];
    openBytes = 0;
    return entry;
  };
  while (end > 0 && size - end < COST_STATE_SCAN_MAX_BYTES) {
    const start = Math.max(0, end - COST_STATE_SCAN_CHUNK_BYTES);
    const chunk = Buffer.alloc(end - start);
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, start);
    const block = chunk.subarray(0, bytesRead);
    end = start;
    let lineEnd = block.length;
    let newline = lineEnd > 0 ? block.lastIndexOf(0x0a, lineEnd - 1) : -1;
    if (newline !== -1) {
      const entry = closeOpenLine(block.subarray(newline + 1, lineEnd));
      if (entry) return entry;
      lineEnd = newline;
      newline = lineEnd > 0 ? block.lastIndexOf(0x0a, lineEnd - 1) : -1;
    }
    while (newline !== -1) {
      const line = block.subarray(newline + 1, lineEnd);
      if (line.length <= COST_STATE_LINE_MAX_BYTES) {
        const entry = costStateLine(line, providerSessionId);
        if (entry) return entry;
      }
      lineEnd = newline;
      newline = lineEnd > 0 ? block.lastIndexOf(0x0a, lineEnd - 1) : -1;
    }
    carry(block.subarray(0, lineEnd));
  }
  return end === 0 ? closeOpenLine(Buffer.alloc(0)) : undefined;
}

/** A transcript line that is this session's well-formed `cost-state`, if so. */
function costStateLine(
  line: Buffer,
  providerSessionId: string,
): StoreEntry | undefined {
  if (!line.includes('"cost-state"')) return undefined;
  let entry: StoreEntry;
  try {
    entry = JSON.parse(line.toString("utf8")) as StoreEntry;
  } catch {
    // A torn final line: the CLI may be mid-append.
    return undefined;
  }
  if (entry.type !== "cost-state") return undefined;
  if (entry.sessionId !== providerSessionId) return undefined;
  if (!isCount(entry.totalCostUSD)) return undefined;
  const models = entry.modelUsage;
  if (!models || typeof models !== "object") return undefined;
  for (const usage of Object.values(models as Record<string, unknown>)) {
    if (!usage || typeof usage !== "object") return undefined;
    for (const value of Object.values(usage as Record<string, unknown>))
      if (typeof value === "number" && !isCount(value)) return undefined;
  }
  return entry;
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}
