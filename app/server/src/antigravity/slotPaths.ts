import {
  accessSync,
  constants,
  lstatSync,
  mkdirSync,
  realpathSync,
  statSync,
} from "node:fs";
import { dirname, isAbsolute, join } from "node:path";

function privateDirectory(path: string) {
  // lstat on each child of the canonical root; none may be a symlink.
  const stat = lstatSync(path);
  if (!stat.isDirectory() || (stat.mode & 0o077) !== 0)
    throw new Error("Expected a private directory.");
  return stat;
}

function containedBy(root: ReturnType<typeof privateDirectory>, cli: string) {
  // Directory identity also catches spelling aliases on case-insensitive disks.
  for (let dir = dirname(cli); ; dir = dirname(dir)) {
    const parent = statSync(dir);
    if (parent.dev === root.dev && parent.ino === root.ino) return true;
    if (dirname(dir) === dir) return false;
  }
}

export function canonicalAntigravityExecutable(input: string) {
  if (!isAbsolute(input)) throw new Error();
  const cli = realpathSync.native(input);
  if (!statSync(cli).isFile()) throw new Error();
  accessSync(cli, constants.X_OK);
  return cli;
}

export function canonicalAntigravityPaths(cliInput: string, rootInput: string) {
  try {
    if (!isAbsolute(rootInput)) throw new Error();
    const profileRoot = realpathSync.native(rootInput);
    const cli = canonicalAntigravityExecutable(cliInput);
    if (containedBy(privateDirectory(profileRoot), cli)) throw new Error();
    return { cli, profileRoot };
  } catch {
    throw new Error("Invalid Antigravity local CLI or profile root.");
  }
}

export function antigravitySlotId(id: unknown): id is string {
  return typeof id === "string" && /^[a-z0-9][a-z0-9-]{0,63}$/.test(id);
}

/** A host owns a private root exclusively and can issue each slot ID once. */
export function bindAntigravitySlotPaths(cliInput: string, rootInput: string) {
  const { cli, profileRoot: root } = canonicalAntigravityPaths(
    cliInput,
    rootInput,
  );
  const issued = new Set<string>();

  return (id: string, fresh: boolean) => {
    if (!antigravitySlotId(id) || issued.has(id))
      throw new Error("Invalid or already issued Antigravity local slot ID.");
    issued.add(id);
    const path = join(root, id);
    const home = join(path, "home");
    const workspace = join(path, "work");
    try {
      for (const dir of [path, home, workspace]) {
        if (fresh) mkdirSync(dir, { mode: 0o700 });
        else privateDirectory(dir);
      }
    } catch {
      throw new Error("Could not bind Antigravity local slot directories.");
    }
    return { cli, home, workspace };
  };
}
