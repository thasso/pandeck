import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  opendirSync,
  readSync,
  renameSync,
  type Stats,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { copyPreference } from "./preference.ts";
import { opaqueId } from "./protocol.ts";
import { antigravitySlotId } from "./slotPaths.ts";
import { shape } from "./workerContract.ts";

type Association = Readonly<{
  accountId: string;
  tag: string;
  slotId: string;
  enabled: boolean;
  retiredSlots: readonly string[];
  preference?: NonNullable<ReturnType<typeof copyPreference>>;
}>;
type Registry = Readonly<{
  version: 1;
  salt: string;
  accounts: readonly Association[];
}>;

const MAX_BYTES = 1024 * 1024;
const hex256 = (value: unknown) =>
  typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const invalid = "Antigravity account registry is missing or invalid.";
const failedWrite = "Antigravity account registry could not be saved.";
const lostWrite = "Antigravity account registry persistence is uncertain.";

export class AccountOwnershipError extends Error {
  readonly phase: "acquire" | "release" | "publication";

  constructor(phase: AccountOwnershipError["phase"]) {
    super(
      {
        acquire: "Antigravity account ownership could not be acquired.",
        release: "Antigravity account ownership release was not confirmed.",
        publication: lostWrite,
      }[phase],
    );
    this.phase = phase;
  }
}

function isRegistry(value: unknown): value is Registry {
  const data = shape(value, ["version", "salt", "accounts"]);
  if (
    data?.version !== 1 ||
    !hex256(data.salt) ||
    !Array.isArray(data.accounts)
  )
    return false;
  const accounts = new Set<string>();
  const tags = new Set<string>();
  const slots = new Set<string>();
  for (const raw of data.accounts) {
    const row = shape(
      raw,
      ["accountId", "tag", "slotId", "enabled", "retiredSlots"],
      ["preference"],
    );
    if (
      !row ||
      !opaqueId(row.accountId) ||
      typeof row.tag !== "string" ||
      !hex256(row.tag) ||
      !antigravitySlotId(row.slotId) ||
      typeof row.enabled !== "boolean" ||
      !Array.isArray(row.retiredSlots) ||
      (Object.hasOwn(row, "preference") && !copyPreference(row.preference)) ||
      accounts.has(row.accountId) ||
      tags.has(row.tag) ||
      slots.has(row.slotId)
    )
      return false;
    accounts.add(row.accountId);
    tags.add(row.tag);
    slots.add(row.slotId);
    for (const slot of row.retiredSlots) {
      if (!antigravitySlotId(slot) || slots.has(slot)) return false;
      slots.add(slot);
    }
  }
  return true;
}

const encode = (registry: Registry) => JSON.stringify(registry) + "\n";
const sameFile = (a: Stats, b: Stats) => a.dev === b.dev && a.ino === b.ino;
const privateFile = (s: Stats) =>
  s.isFile() &&
  s.nlink === 1 &&
  (s.mode & 0o7777) === 0o600 &&
  s.uid === process.getuid?.();

function readRegistry(file: string): Registry {
  try {
    const stat = lstatSync(file);
    if (!privateFile(stat) || stat.size > MAX_BYTES) throw new Error();
    const fd = openSync(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    let text: string;
    try {
      const opened = fstatSync(fd);
      if (!privateFile(opened) || !sameFile(stat, opened)) throw new Error();
      const buffer = Buffer.alloc(MAX_BYTES + 1);
      let offset = 0;
      while (offset < buffer.length) {
        const n = readSync(fd, buffer, offset, buffer.length - offset, null);
        if (n === 0) break;
        offset += n;
      }
      if (offset > MAX_BYTES) throw new Error();
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
        buffer.subarray(0, offset),
      );
    } finally {
      closeSync(fd);
    }
    const data: unknown = JSON.parse(text);
    // The writer's encoding also rules out duplicate JSON object keys.
    if (!isRegistry(data) || encode(data) !== text) throw new Error();
    return data;
  } catch {
    throw new Error(invalid);
  }
}

function syncDirectory(root: string) {
  const fd = openSync(
    root,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function saveRegistry(root: string, file: string, data: Registry) {
  const bytes = encode(data);
  if (Buffer.byteLength(bytes) > MAX_BYTES || !isRegistry(data))
    return "unchanged" as const;
  const temporary = join(root, `.accounts-${randomUUID()}.tmp`);
  let created = false;
  let published = false;
  try {
    const fd = openSync(temporary, "wx", 0o600);
    created = true;
    try {
      if (!privateFile(fstatSync(fd))) throw new Error();
      writeFileSync(fd, bytes);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, file);
    published = true;
    syncDirectory(root);
    return "committed" as const;
  } catch {
    if (published) return "uncertain" as const;
    if (created) {
      try {
        unlinkSync(temporary);
      } catch {
        return "uncertain" as const;
      }
    }
    return "unchanged" as const;
  }
}

/** Caller supplies the canonical, installation-private directory. No CLI work. */
export function openAccountRegistry(root: string, initialize: boolean) {
  const marker = join(root, ".owner");
  const file = join(root, ".accounts.json");
  let identity: Stats | undefined;
  let released = false;
  let poisoned = false;

  function release() {
    if (released) return;
    try {
      if (poisoned || !identity || !sameFile(identity, lstatSync(marker)))
        throw new Error();
      unlinkSync(marker);
      syncDirectory(root);
      released = true;
    } catch {
      // Do not try another unlink: a successor may own the name now.
      poisoned = true;
      throw new AccountOwnershipError("release");
    }
  }

  try {
    const stat = lstatSync(root);
    if (
      !stat.isDirectory() ||
      (stat.mode & 0o7777) !== 0o700 ||
      stat.uid !== process.getuid?.()
    )
      throw new Error();
    const fd = openSync(marker, "wx", 0o600);
    try {
      identity = fstatSync(fd);
      if (!privateFile(identity)) throw new Error();
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    syncDirectory(root);
  } catch {
    if (identity) release();
    throw new AccountOwnershipError("acquire");
  }

  function bootstrap(): Registry {
    let next: Registry;
    let result: ReturnType<typeof saveRegistry>;
    try {
      const dir = opendirSync(root);
      try {
        let entry;
        while ((entry = dir.readSync()) !== null)
          if (entry.name !== ".owner") throw new Error();
      } finally {
        dir.closeSync();
      }
      next = {
        version: 1,
        salt: randomBytes(32).toString("hex"),
        accounts: [],
      };
      result = saveRegistry(root, file, next);
    } catch {
      throw new Error(
        "Antigravity account initialization failed. An empty private root is required.",
      );
    }
    if (result === "committed") return next;
    if (result === "unchanged") throw new Error(failedWrite);
    poisoned = true;
    throw new AccountOwnershipError("publication");
  }

  let state: Registry;
  try {
    state = initialize ? bootstrap() : readRegistry(file);
  } catch (error) {
    if (!poisoned) release();
    throw error;
  }

  // A root discriminator, not a path or a reusable login equality tag.
  const installation = createHash("sha256")
    .update("pandeck:antigravity:installation:v1\0")
    .update(state.salt)
    .digest("hex");
  return {
    installation,
    associations: () => state.accounts,
    tag: (email: string) =>
      createHash("sha256")
        .update(state.salt)
        .update("\0")
        .update(email)
        .digest("hex"),
    replace(association: Association, required: boolean) {
      if (released || poisoned) throw new Error(failedWrite);
      let result: ReturnType<typeof saveRegistry> = "unchanged";
      try {
        const next = {
          ...state,
          accounts: [
            ...state.accounts.filter(
              (row) => row.accountId !== association.accountId,
            ),
            association,
          ],
        };
        result = saveRegistry(root, file, next);
        if (result === "committed") state = next;
      } catch {
        // Encoding or temporary name creation failed before publication.
      }
      if (result !== "committed") {
        if (required || result === "uncertain") poisoned = true;
        throw new Error(result === "uncertain" ? lostWrite : failedWrite);
      }
    },
    failed: () => poisoned,
    release,
  };
}
