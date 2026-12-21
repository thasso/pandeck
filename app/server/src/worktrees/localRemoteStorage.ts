import { dirname, isAbsolute, relative, sep } from "node:path";
import { checkoutFailureOf, checkoutFilesOn } from "../checkoutFileAccess.ts";
import type { WorktreeRow } from "../db/worktreeStore.ts";
import { checkoutGitOn } from "../gitExec.ts";
import type { CleanupReadScope } from "./cleanupReadScope.ts";
import { checkoutSideOf } from "./knowledgeCheckout.ts";

/** A local path, a network address (undefined), or an unresolved file path (null). */
export async function localRemotePath(
  row: WorktreeRow,
  cwd: string,
  address: string,
  signal?: AbortSignal,
  env?: NodeJS.ProcessEnv,
): Promise<string | null | undefined> {
  if (address.startsWith("file://")) {
    // For file transport Git uses the decoded pathname, not the URL host. Do
    // not apply WHATWG URL dot-segment normalization before resolving symlinks.
    const path = /^file:\/\/[^/]*(\/.*)$/s.exec(address)?.[1];
    try {
      const decoded = path && decodeURIComponent(path);
      return decoded && !decoded.includes("\0") ? decoded : null;
    } catch {
      return null;
    }
  }
  // Git recognizes an scp/transport separator only before a slash.
  if (/^[^/]*:/.test(address)) return undefined;
  if (address.startsWith("~")) {
    // upload-pack expands home paths. Let Git resolve the same user on the
    // Worker, without reading the server's environment or writing config.
    const expanded = await checkoutGitOn(
      checkoutSideOf(row),
    ).gitReadOnlyOptionalExit(
      [
        "-c",
        `pandeck.remotepath=${address}`,
        "config",
        "--type=path",
        "--get",
        "pandeck.remotepath",
      ],
      cwd,
      signal,
      env,
    );
    if (expanded.code !== 0) return null;
    address = expanded.stdout.replace(/\n$/, "");
  }
  // Preserve link/.. until the filesystem walks it.
  return isAbsolute(address) ? address : `${cwd}/${address}`;
}

const missing = (error: unknown) =>
  checkoutFailureOf(error) === "filesystem" &&
  (error as NodeJS.ErrnoException).code === "ENOENT";

function inside(root: string, path: string): boolean {
  const back = relative(root, path);
  return back !== ".." && !back.startsWith(`..${sep}`) && !isAbsolute(back);
}

const MAX_STORES = 8;
const MAX_ALTERNATES_BYTES = 8192;

type Storage =
  | { state: "inside-checkout"; common?: string }
  | { state: "unresolved" }
  | { state: "outside"; common: string; objects: string; alternates: boolean };

/** Physical repositories and object stores, read only on the checkout side. */
export async function inspectLocalRemoteStorage(
  row: WorktreeRow,
  cwd: string,
  path: string,
  signal?: AbortSignal,
  env?: NodeJS.ProcessEnv,
  scope?: CleanupReadScope,
): Promise<Storage> {
  const side = checkoutSideOf(row);
  const files =
    scope && signal ? scope.files(side, signal) : checkoutFilesOn(side);
  const { gitReadOnlyOptionalExit } = checkoutGitOn(side);
  const run = (args: string[]) => {
    const probe = () => gitReadOnlyOptionalExit(args, cwd, signal, env);
    return scope && signal ? scope.wait(signal, probe) : probe();
  };
  const real = (path: string) => files.realpath(cwd, path);
  const root = await real(row.path).catch(async (error: unknown) => {
    if (!missing(error)) throw error;
    // A dangling checkout alias is not a confirmed absent path.
    const present = await files
      .inspect(cwd, row.path, { follow: false })
      .catch((failure: unknown) => {
        if (!missing(failure)) throw failure;
        return undefined;
      });
    if (present) throw error;
    return undefined;
  });
  // The actual filesystem route matters, including symlinks and sibling
  // names beginning with the checkout's name.
  const atRisk = (path: string) => root !== undefined && inside(root, path);
  // The target can survive while the repository's link to its storage is
  // removed. Check the directory entry as well as the resolved storage path.
  const removesEntry = async (path: string) =>
    root !== undefined && atRisk(await real(dirname(path)));
  const excluded = { state: "inside-checkout" } as const;
  const unresolved = { state: "unresolved" } as const;
  const urlPath = path.replace(/\/+$/, "") || "/";
  const realUrlPath = await real(urlPath).catch((error: unknown) => {
    if (!missing(error)) throw error;
    return undefined;
  });
  let removesLocation = realUrlPath !== undefined && atRisk(realUrlPath);

  // Match upload-pack's local candidates. -C followed by rev-parse alone can
  // instead discover some enclosing repo or miss Git's optional .git suffix.
  let gitDir: string | undefined;
  for (const suffix of ["/.git", "", ".git/.git", ".git"]) {
    signal?.throwIfAborted();
    const candidate = `${urlPath}${suffix}`;
    const answer = await run(["rev-parse", "--resolve-git-dir", candidate]);
    if (answer.code !== 0) continue;
    removesLocation ||= atRisk(await real(candidate));
    gitDir = answer.stdout.replace(/\n$/, "");
    break;
  }
  if (!gitDir || gitDir.includes("\n") || !isAbsolute(gitDir))
    return unresolved;
  const admin = await real(gitDir);
  removesLocation ||= atRisk(admin) || (await removesEntry(gitDir));
  const resolved = await run([
    `--git-dir=${admin}`,
    "rev-parse",
    "--path-format=absolute",
    "--git-common-dir",
    "--git-path",
    "objects",
  ]);
  const locations = resolved.stdout.replace(/\n$/, "").split("\n");
  if (
    resolved.code !== 0 ||
    locations.length !== 2 ||
    !locations.every(isAbsolute)
  )
    return unresolved;
  const common = await real(locations[0]!);
  if (removesLocation || atRisk(common) || (await removesEntry(locations[0]!)))
    return { ...excluded, common };
  const objects = await real(locations[1]!);
  if (atRisk(objects) || (await removesEntry(locations[1]!)))
    return { ...excluded, common };

  // A file remote can have independent refs but borrow objects from a store
  // in the checkout. Bound the walk. Ambiguous storage cannot prove survival.
  const stores = new Set([objects]);
  let alternates = false;
  for (const store of stores) {
    signal?.throwIfAborted();
    const candidate = `${store}/info/alternates`;
    const alternateFile = await real(candidate).catch((error: unknown) => {
      if (!missing(error)) throw error;
      return undefined;
    });
    if (!alternateFile) continue;
    if (atRisk(alternateFile) || (await removesEntry(candidate)))
      return excluded;
    const stat = await files.inspect(cwd, alternateFile, { follow: false });
    if (stat.kind !== "file") return unresolved;
    const body = await files.readFile(
      cwd,
      alternateFile,
      MAX_ALTERNATES_BYTES + 1,
    );
    if (body.length > MAX_ALTERNATES_BYTES) return unresolved;
    alternates = true;
    for (const line of body.toString().split("\n")) {
      if (!line || line.startsWith("#")) continue;
      if (
        line.startsWith('"') ||
        line.includes("\uFFFD") ||
        line.includes("\0")
      )
        return unresolved;
      const path = isAbsolute(line) ? line : `${store}/${line}`;
      const target = await real(path);
      if (atRisk(target) || (await removesEntry(path))) return excluded;
      stores.add(target);
      if (stores.size > MAX_STORES) return unresolved;
    }
  }
  return { state: "outside", common, objects, alternates };
}
