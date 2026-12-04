# GitHub token

Pandeck holds one GitHub personal access token, `github.token` in Settings →
GitHub. The server uses it for the GitHub agent tools, pull requests and their
checks, notifications and background signals, private GHCR image pulls
(`container-images.md`) and the package proxy (`package-proxy.md`). It is never
passed to agent shells or sent back to the browser.

The token does not authenticate `git clone`, `fetch` or `push`. Those use the
host's own Git credentials (an SSH key, a credential helper), which Pandeck
neither sets up nor reads. In gateway client mode git goes through the gateway
instead ("Git through the gateway" below).

## Client mode

On a Pandeck server in gateway client mode, the GitHub read tools run on the
gateway edge with the user's own GitHub connection (Task-1449; contract in
`docs/workers.md`, "Gateway tools" and "Tools on the edge"), and the box needs
no token for them. The catalog's `gateway-github` group replaces the four local
read groups; Settings → GitHub's toggle and the gateway connection gate it.
Differences from the local tools:

- **Notifications** (`github_list_notifications`) are not offered: a GitHub App
  cannot read them. The local tool reads the Settings token, so in server mode
  it works only with Settings → GitHub enabled and a token stored.
- **Binary files:** `github_get_content` answers status `binary` with the file's
  metadata and a note, never its bytes; `github_download_file` fetches the whole
  file into the session's attachments (below).
- **Repositories** are named `owner/repo`; there is no default owner.
- **Org activity** needs `org` and reads the day in an optional `timeZone` (UTC
  unless given).
- **Issue search** needs a type in the query (`is:issue` or `is:pr`).

`github_watch_pull_request_checks` and `github_get_ref_checks` stay in Pandeck:
on a repository the gateway's GitHub App covers they go through the gateway's
`github.api` forwarder (`docs/pull-requests.md`) with the user's connection; on
any other, with an edge of `gateway-client/1.7`, through the same forwarder with
the personal access token stored on the gateway page (below). Pull-request work
on uncovered repositories and unscoped ticket search go the same way. The
Settings token (`github.token`) then serves only the GitHub write tools,
container pulls and package pulls; with an edge older than `gateway-client/1.7`
it still serves the uncovered work too. Git never uses it.

### The personal access token on the gateway

The user stores a classic or fine-grained personal access token on the gateway
page, beside their GitHub connection (Task-1566). The vault seals it as its own
record; the edge reads it per call and never hands it out, so the box never sees
it. The gateway uses it only when its operator turned on `githubPersonalTokens`
in the edge's config (read at edge start; contract in `docs/workers.md`, "Tools
on the edge", "GitHub API forwarding" and "Git route: credential").

It is the fallback for what the user's connection cannot reach, not a second way
to the same repositories:

- **Read tools:** a repository-scoped read first asks GitHub whether the
  connection sees the repository. If it does, the read uses the connection; if
  GitHub answers 404 or 401, the read uses the token. The searches,
  `github_list_repositories` and `github_org_activity` use the token whenever
  one is stored. With no connection at all, every read uses the token.
- **Pull-request work** (`github.api`) decides by the App's coverage instead: a
  repository the App covers uses the connection, any other the token, without
  asking GitHub first.
- **Git** (clone, fetch, push through the edge's git route) uses the token only
  for a repository the edge has found the App does not cover ("Git through the
  gateway" below).
- **When it is not used:** the token belongs to a different GitHub account than
  the connection, the connection needs reconnecting, or the vault cannot read
  it. A call the token would serve (a search, `github_list_repositories`,
  `github_org_activity`, pull-request work on an uncovered repository, or a
  repository-scoped read the connection cannot see) then fails with a text that
  says what to do (replace or remove the token, reconnect, try again); it does
  not fall back to the connection. A repository-scoped read of a repository the
  connection sees keeps using the connection, except while the connection needs
  reconnecting, which stops every read until it is reconnected or the GitHub
  connection is removed on the gateway's page. The token stays stored: removing
  the token does not repair the connection.

**`github_download_file`** (client mode: on the edge; server mode: on
`github.token`) saves one whole file as a session attachment, checked against
GitHub's size and blob sha and never truncated: 25 MiB by default, `maxBytes` up
to 100 MiB (11 MiB on the edge's `/mcp`). A Git LFS file arrives as its pointer,
marked `lfsPointer: true`. Only a regular file is downloaded: the Git trees at
the ref must show the path as a plain or executable file with the same blob sha,
so a symlink (which the Contents API follows to its target) or a submodule is
refused. The bytes come from the file's raw `download_url` without any
credential, following at most three `https` redirects.

### Git through the gateway

In client mode git reaches GitHub through the relay on the box and the edge's
git route (Task-1567; contract in `docs/workers.md`, "Namespace block and route
URLs" and "Git route: credential"). The relay's credential helper hands git a
short-lived ticket. The edge adds the GitHub credential, so the box needs no
GitHub token for git.

The remote URL decides whether a repository takes the route:

- **Your own namespace** (`github.com/<login>/…`) takes it once the namespace
  block from `docs/workers.md` is in the account's `~/.gitconfig`, for https,
  scp (`git@github.com:`) and ssh remotes alike, including repositories the App
  covers.
- **An uncovered repository under another owner**, `castlabs` included, takes it
  only through its explicit route URL. Clone it with

  ```sh
  git clone http://127.0.0.1:<relay port>/github-git/castlabs/<repo>.git
  ```

  or point an existing clone at it:

  ```sh
  git remote set-url origin http://127.0.0.1:<relay port>/github-git/castlabs/<repo>.git
  ```

  `<relay port>` is the relay's `--port`; the push config's `pushInsteadOf`
  lines name it (`git config --global --get-regexp '^url\..*pushinsteadof$'`).
  Pandeck reads such a remote as the github.com repository it names. A prefix
  `insteadOf` line would not work here, because it would also catch every
  repository whose name starts the same way.

- **Covered `castlabs` repositories** stay as they are: fetches go straight to
  GitHub with a read installation token, pushes take the route through
  `pushInsteadOf`.

The edge picks one credential for every request. A fetch of a repository the App
covers uses a read installation token for that one repository, also with
`githubPersonalTokens` off. A push of a covered repository uses your GitHub
connection. The personal access token is used only when all of these hold:

- the switch is on, a token is stored, and your GitHub connection works;
- the edge found the repository uncovered: GitHub answered 404 when the edge
  looked it up with your connection, or, for a public repository, the complete
  lists of your App installations' repositories leave it out;
- the token belongs to your connection's GitHub account.

Anything the edge cannot decide (a 403, a rate limit, a redirect, a timeout)
never uses the token. A fetch then fails with "The gateway could not check
whether its GitHub App covers this repository; try again.", and a push uses your
connection as it would without a token. Without a GitHub connection the route
refuses, even with a token stored. With the switch off or no token stored, a
fetch of an uncovered repository fails with "Repository not found through the
gateway: the gateway's GitHub App does not cover it (or you have no access), and
no personal access token is in use."

A classic token with `workflow` lets a route push change files under
`.github/workflows/` in an uncovered repository; without that scope GitHub
refuses such a push. The App holds the same permission on the repositories it
covers.

## Which token, and which scopes

Pandeck asks for a **classic** token. Fine-grained tokens cannot read GitHub
Packages, so private image pulls and the package proxy would not work with one.

The scopes live in one list, `GITHUB_CLASSIC_PAT_SCOPES` in
`app/shared/settingsRegistry.ts`, and `GITHUB_CLASSIC_PAT_URL` is GitHub's new
classic token form with them preselected:

<https://github.com/settings/tokens/new?description=Pandeck&scopes=repo%2Cworkflow%2Cread%3Apackages%2Cnotifications>

| Scope           | Why Pandeck asks for it                                                                                                                                                                                                                                                                                                  |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `repo`          | Repositories, code search, issues, pull requests (create, review, merge), checks and Actions runs, private ones included. It is broad: read and write access to every repository the account can reach.                                                                                                                  |
| `workflow`      | Adding or updating files under `.github/workflows/`, which a pull-request merge through this token does when the pull request changes them. Without it GitHub may refuse that merge (it allows a workflow file whose path and content already exist on another branch). Reading and re-running Actions need only `repo`. |
| `read:packages` | Pulling private GHCR images and private packages through the package proxy. The connection test reports whether the token has it.                                                                                                                                                                                        |
| `notifications` | Reading the user's notification inbox (`github_list_notifications`) and the signals built on it.                                                                                                                                                                                                                         |

Nothing needs `read:org`, `admin:org`, `user`, `delete_repo` or any
`write:packages`/`delete:packages` scope. Team review requests are read through
REST `/user/teams`, which `repo` covers (`pull-requests.md`).

The link preselects the scopes; it grants nothing. The user can uncheck one
whose features they will not use, and should set an expiration. A token for an
organization that enforces SAML SSO must be authorized for it afterwards
(Configure SSO on the token's GitHub page). An organization that forbids classic
tokens leaves Pandeck without a token that covers everything; only one token is
supported.

## Which account

A classic token belongs to whichever GitHub account is signed in to the browser
that opens the form. The URL has no account parameter, so the username the user
gives does not choose the account. The connection test (Settings → GitHub
**Test**, or `settings_update` with `test: ["github"]`) calls `/user` and
reports "Authenticated as `<login>`." along with package-pull readiness. A
passing test proves the token authenticates, not that every repository or
package is reachable: a missing scope, SSO authorization or organization policy
still shows up later as a 403.

## Where the link appears

The same URL reaches the user three ways, all from the registry constants:

- guided setup's `github_pat_setup_link` tool, which Larry calls after the user
  gives their GitHub username and whose result lists each scope's purpose
  (`onboarding.md`);
- the `github.token` card that `settings_request_input` raises, which shows the
  link above its private field through the descriptor's `setupLink`, whatever
  the assistant wrote (`settings.md`);
- the Settings → GitHub page's token link.
