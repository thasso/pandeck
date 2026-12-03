# Submodules in worktree change lists

How the worktree read surface shows changes INSIDE git submodules, at any
nesting depth: the right-pane Worktree sections ("Uncommitted", "Changes"), the
Review tab, and the Files tree. Code:
`app/server/src/worktrees/worktreeSubmodules.ts` (expansion, identity, per-file
resolution, trees, comment ancestry) called from `worktreeDiff.ts`; web marks
via `components/worktree/SubmoduleMark.tsx`.

## What a change list carries

- Every `WorktreeChangeFile.path` is **superproject-relative**, also for a file
  inside a submodule (`ExoPlayer/libraries/…/DashMediaSource.java`). `submodule`
  names the INNERMOST submodule root holding it.
- `WorktreeChangesResponse.submodules` lists each submodule that differs in the
  scope, outer before nested (`parent` gives the chain), with its recorded
  pointer (`oldOid`, `newOid`), the checkout's HEAD for a working-tree new side
  (`checkoutOid`), `dirty` (from `git status` in the enclosing repository, for
  nested roots as for top-level ones), and row counts: `files` (this root's
  rows) and `subtreeFiles` (this root and every nested root).
- **The gitlink-row rule.** A submodule's own gitlink row stays in `files`
  exactly when its inner files are not listed (`unexpanded` is set) or the
  expansion found nothing (`subtreeFiles === 0`: a pointer moved between
  identical trees, stat-only dirt). Otherwise the inner rows replace it. A root
  is therefore never both a row and a folder; the navigator draws an expanded
  root as one decorated folder, and a fallback root as its one decorated row.
- `totals` sum every listed row.

## Which side is compared

The listing compares the commit the superproject RECORDS for the submodule on
the old side with the submodule's state on the new side, the comparison
`git diff --submodule=diff` makes: commits made inside the submodule beyond the
pointer, staged and unstaged edits, and (working-tree scope only) untracked
files all show in one list.

- Working tree: porcelain v2 `1 XY S<c><m><u> mH mI mW hH hI`. Old side `hH`;
  new side the checkout's working tree. A staged pointer bump (`hH ≠ hI`, e.g.
  `1 M. S...`) expands like checkout dirt. When the index pointer and the
  checkout disagree, the mark shows both.
- `from..to`: both gitlink oids from `diff --raw`; content read at those
  commits, whatever the checkout holds now.
- `from` only: old side the `from` gitlink, new side the checkout.
- The parent repository's `submodule.<name>.ignore` (its config over
  `.gitmodules`, as git resolves it) is followed, never overridden, both for
  whether the gitlink row appears and for what its expansion lists: `dirty` or
  `all` compares the recorded commit with the checkout's HEAD, never its working
  tree (no dirt, no untracked files); `untracked` drops untracked files. Opening
  a file compares the same way. So the list agrees with `git status`.
- Nested gitlinks come from the raw diff AND from `git status` in their
  repository (which alone reports untracked-only dirt and unresolved conflicts);
  a conflicted one always keeps its one row.
- Not expanded, with the row kept and a reason: `added`, `deleted`,
  `type-changed`, `renamed`, `conflicted`, `not-checked-out`, `unverified`,
  `commits-missing` (an object is not in the submodule's store; never fetched:
  `GIT_NO_LAZY_FETCH`), `too-many-files`, `too-many-submodules`, `too-deep`.

## Identity before any git runs inside

Pandeck starts no git process with a submodule checkout as its cwd until it is
proven to be the checkout of a gitlink its already-verified parent reported:

1. Provenance, enforced by the verifier itself in every scope: the path is an
   exact mode-160000 entry of the parent's CURRENT index (`ls-files -s` with
   `:(literal)p` and `:(exclude,glob)p/**`; that probe clears the
   literal-pathspec env it would otherwise inherit). A commit range takes its
   gitlinks from two trees, and a gitlink since removed can leave an unrelated
   clone at its path: with no index entry it is `unverified`.
2. The directory is real (no symlinked component) at exactly
   `realpath(parent)/rel`.
3. Its `.git` is a real directory, or a bounded one-line gitfile whose target,
   resolved as git resolves it (through the filesystem, never lexically), equals
   its own spelling, so no symlink and no `link/..` detour lies on the way, and
   lies inside `<parent git dir>/modules/` or `<parent common dir>/modules/`,
   each a non-symlinked directory resolving to itself. A `commondir` file is
   held to the same rule (or lies inside the git dir). This covers both
   Pandeck's linked-worktree layout (`.git/worktrees/<n>/modules/…`) and a main
   checkout.
4. Only then `rev-parse` must agree on toplevel, git dir and common dir.

A gitfile with an ABSOLUTE target through a symlinked directory (older git,
`--separate-git-dir`, a symlinked home or `/var` on macOS) fails closed as
`unverified`; the relative gitfiles `git submodule` writes are walked from the
checkout's canonical path and pass.

A tree request walks DOWN from the superproject the same way: only an ancestor
holding a `.git` entry is a candidate, so a repo without nested checkouts costs
no git, and a directory under an untracked clone lists empty with nothing run in
it (with "show ignored" its entries still come from the filesystem, which runs
no git, as before). A non-zero git exit or a filesystem failure is an answer (a
fallback reason); a Worker or spawn failure rejects the request.

This boundary is about the processes PANDECK starts. Git itself, running a
verified repository's `status` or working-tree `diff`, descends into that
repository's populated submodules to see their dirt, exactly as a plain
`git status` there does, under the repository's own submodule configuration.
That recursion predates this feature (the status scan always ran it) and is not
claimed to be prevented.

## Bounds

Expansion runs only for HTTP reads (`changes`, `file-diff`, `tree`). The status
scan and the watcher's `worktreeChanges` push stay superproject-only; the web
drops that push and refetches the HTTP list on the paired status move. Per
change list: at most 2,000 inner rows (tracked plus untracked, counted BEFORE
any stat work), 32 submodule roots, 4 nesting levels, and 1 MiB of git output
per pass and 8 MiB in total (raw output bytes). A pass past its cap is stopped
(`gitBoundedStdout`'s `stopWhenTruncated`), and the root falls back; the
superproject's rows and the other roots survive. Roots are expanded in sorted
order, so the same ones fall back each time. Cost when no gitlink differs: zero
extra processes.

## One file

`file-diff` never re-expands a whole submodule. It finds the gitlink row whose
path prefixes the file, descends nested gitlinks hop by hop (each found by exact
path on both sides), and diffs that one path in the innermost repository. The
client sends the listing row's `oldPath` and `status` as hints: a rename is
paired only when git confirms that exact pair, an add or delete that agrees with
the listing is trusted, and only a hint-less or mismatched request pays one
bounded unscoped rename search. The patch's paths, including `rename from/to`,
are superproject-relative. A symlink's working side is its link text (git's
blob) in this diff only; the Files view still reads the target.

## What submodule files do not get (yet)

- **Line comments.** Anchoring resolves blobs, HEAD and renames in the
  superproject repo. The UI offers none on a path inside a submodule (Review,
  the Files view, `vs base`), and the server refuses an anchor whose path has a
  gitlink ancestor in the source the anchor actually reads: the ref's tree for a
  ref anchor, HEAD's for an old-side anchor, and for a new-side (working file)
  anchor the index plus the path its symlinks resolve to, checked out or not. A
  gitlink staged away with plain files in its place is a superproject folder, as
  the change list shows it.
- **File history and ref reads.** The Files view hides History for such a file,
  and its header chip says why. `GET file` answers `submodule` from the
  filesystem first (only ancestors holding a `.git` entry are probed); until
  that answer arrives History shows disabled and comments are not offered, so
  nothing flashes or blinks out. Known edge: files left behind under a gitlink
  whose `.git` entry was deleted are not recognised there (the `vs base` diff
  still names the submodule); the server's comment guard stays authoritative and
  refuses them.
- **Tree entries.** `submodule.checkedOut` only says a `.git` entry is present;
  entering the folder verifies it, and a checkout failing verification lists
  empty.
- **Commit, Push, sync.** `WorktreeGitStatus` keeps superproject semantics: a
  content-dirty gitlink counts as one changed path, as `git status` says. Every
  submodule mark says the inner changes are not part of this worktree's Commit;
  only the pointer is.
- **Live refresh of a user's own edits inside a submodule.** Submodule trees
  stay out of the file watch (`child-processes.md`); tool-call rescans, commits
  and views refresh them.
