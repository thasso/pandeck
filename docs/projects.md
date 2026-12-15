# Creating Projects

A Project is a registry record (`projectRegistry.ts`): name, display key,
description, Jira links, and the local paths that make one of its checkouts the
main checkout worktrees branch from. This document covers how one comes into
existence.

## Who creates a Project

- **The user**, in the web UI, directly. A user action needs no confirmation.
- **An agent**, only through `project_create`, which stages an approval card
  (`projectCreate` kind in `pendingApprovals.ts`). The proposal writes nothing;
  approving executes it server-side. `project_registry_write` refuses
  `upsertProject` for an id that does not exist yet and points the agent at
  `project_create`. It still updates, links, clones and archives existing
  Projects directly.

The card is the point: a new Project may also mean a new repository on a hosted
provider and a clone on disk, and the user should see all of that before any of
it happens.

## What approval does

In order, stopping at the first failure:

1. **Repository.** Either
   - _create_ it on GitHub or Forgejo under `owner` (default: the account of the
     configured token; a different owner is treated as an organization), private
     unless the agent asked otherwise, with the provider's README initialization
     (`auto_init`), so it starts with one commit; or
   - _link_ an existing clone URL. When that URL belongs to a configured
     provider (a Forgejo base-path prefix is stripped from HTTPS URLs) and the
     repository has no commits AT APPROVAL, a `README.md` is committed through
     the provider's contents API; what the proposal saw only informs the card.
     The URL must carry no credentials, query or fragment: it is stored and
     shown, and git authenticates through the host's own setup.
2. **Registry.** The Project is registered with the repository's clone URL as
   `repoUrl` (the provider's SSH URL; Forgejo's HTTPS URL when SSH is off).
3. **Clone.** Unless the agent passed `clone: false`, the repository is cloned
   into `settings.projectsRoot/<id>` and that path is registered, making it the
   main checkout.

The proposal is validated before the card exists (id free, key valid, provider
configured, repository name free, clone folder absent). Approval re-checks,
before any remote write, that the id is still free, that the clone folder is
still the one the card shows (the projects root may have changed) and still
absent; the folder is checked once more right before cloning, because the clone
helper reuses any checkout it finds. A failure after step 1 names what already
exists, and the failed card keeps the repository's clone URL, so the agent
finishes with `project_registry_write` instead of creating a second repository.

## Why an empty repository matters

A worktree branches from the main checkout's `HEAD`, and a repository with no
commits has none. Agents cannot push to a default branch, so before this flow an
empty repository was a dead end they could only report. Created repositories
therefore always carry a commit, linked empty ones get one on approval, and a
clone that is still empty (a URL on no configured provider) is called out in the
card's result: no worktree can branch from it until this checkout has a first
commit.

### A main checkout on an unborn branch

A registered repository whose current branch has no commit yet (a fresh
`git init`, an empty clone, an orphan branch) is still listed as the project's
main checkout, with its branch, path, files and changes. It has no `HEAD`, so
its record's `baseCommit` is `""`. Clean refuses it until there is a commit:
there is no committed state to return to.

Creating a worktree from it depends on what else the repository holds:

- **A brand-new repository** — no refs at all and no remote. Creating a
  new-branch worktree (`worktree_create`, the web dialog, or Workflow Run
  provisioning) first writes one EMPTY root commit, `Initial commit`, onto that
  branch, then branches from it as usual. Its author and committer are the
  host's git identity when git resolves both with auto-detection disabled
  (`user.useConfigOnly`; in client mode, the checkout's Worker answers),
  otherwise `Pandeck <pandeck@localhost>` for both. Nothing is written to
  config, and the index, working tree and untracked files are left alone. The
  commit is plumbing, so no commit hook runs; publishing its branch is an
  ordinary ref update, which runs the repository's `reference-transaction` hook
  if it has one. The commit is written under the creation lock with a
  create-only ref: a branch someone else gave its first commit meanwhile
  (another creation, or a writer outside Pandeck, even while the request was
  being checked) is used as it is, with no `Initial commit` of its own, and once
  written the commit stays even if the rest of the creation fails. Requests that
  could not succeed anyway (tracking a remote branch, another explicit base,
  including an empty one) write nothing.
- **Anything else** — another branch already has history (an orphan branch), or
  a remote is configured (an empty clone, or one whose commits were not pulled
  yet). An automatic commit could fork that history, so `worktree_create`, the
  web dialog and Workflow Run start refuse before creating anything, naming the
  branch and checkout and saying what to do: pull the remote's commits if it has
  any, otherwise make a first commit there
  (`git commit --allow-empty -m "Initial commit"` is enough).

Committing on the unborn branch itself works too. `/commit`, `worktree_commit`
and a Workflow Run's commit review the change set against the repository's empty
tree instead of `HEAD`, so everything the first commit will record is
credential-scanned and shown to the commit-message agent, and the commit is a
root commit. The rules are those of any commit; see
[Agent-facing managed commit scope](pull-requests.md#agent-facing-managed-commit-scope).
