import { checkoutGitOn } from "./gitExec.ts";
import type { CheckoutSide } from "./workers/placement.ts";

/**
 * The object id of the empty tree in the repository at `cwd`: the tree of an
 * empty commit, and what an unborn branch's content is compared against.
 *
 * Asked of git, never hardcoded: a SHA-256 repository has a different empty
 * tree. Without `-w` nothing is written; git resolves the well-known empty tree
 * without the object being stored. Any failure, including an abort, rejects.
 */
export async function emptyTreeOid(
  side: CheckoutSide,
  cwd: string,
  signal?: AbortSignal,
): Promise<string> {
  const { git } = checkoutGitOn(side);
  return (
    await git(["hash-object", "-t", "tree", "/dev/null"], cwd, signal)
  ).stdout.trim();
}
