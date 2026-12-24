# Gateway MCP for coding harnesses

The credential gateway serves its integration tools (Jira, Confluence, Slack,
GitHub, Google) as an MCP server. A coding harness such as Claude Code, Codex,
OpenCode or pi can use them with your gateway connections and keep no
integration credential of its own. Pandeck's own sessions need none of this:
they reach the same tools over the relay's client link.

There are two ways to connect:

|                        | Direct, with sign-in                                                            | Through an enrolled machine's relay                    |
| ---------------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------ |
| Where the harness runs | Any computer with a browser                                                     | A devbox or laptop enrolled as a gateway client        |
| Address                | `https://<gateway page>/mcp`                                                    | `http://127.0.0.1:<relay port>/mcp`                    |
| How it authenticates   | Signs in on the gateway page; tokens refresh themselves                         | A static MCP token plus the relay's client certificate |
| Tools                  | The ones you tick for that connection, editable later                           | All tools switched on for `/mcp`                       |
| A leaked token         | Works from anywhere until it expires (1 hour; refresh 30 days) or you revoke it | Useless without that machine's key                     |
| Needs                  | The operator's `mcpOAuth` switch                                                | A running relay                                        |

The binding contracts are in [workers.md](workers.md): "The gateway's sign-in
and UI" (direct) and "Tools on the edge" (`/mcp` itself). How the relay is
deployed is in [deployment.md](deployment.md), "Gateway client units".

## Direct connection with sign-in

```text
harness ──HTTPS, Bearer <access token>──▶ https://<gateway page>/mcp
browser ──sign in, choose tools──▶ gateway page ──code──▶ harness on 127.0.0.1
```

### Before you start

- **The operator turned it on.** The gateway page config needs
  `"mcpOAuth": true` (NixOS: `ownGateway.ui.mcpOAuth = true`) and an edge
  restart. Without it the address answers 404 and the page shows no **Connected
  apps** card.
- **Your integrations are connected** on the gateway page, as for the relay.
- **The address.** The **Connected apps** card shows it with a Copy button: the
  page's origin followed by `/mcp`, for example
  `https://gateway.example.org/mcp`.

### Add the server and sign in

Each harness finds the gateway's sign-in by itself; give it only the address. On
first use it opens your browser on the gateway page. Sign in if asked, check the
name and callback port, tick the tools this connection may use (reads are
ticked, writes are not) and select **Approve**. The browser then returns to the
harness.

The examples raise each harness's time limit to 300 s for the same reason as the
relay setup below: the slowest tool may take 155 s, and a file answer up to 120
s more to arrive.

- **Claude Code:**

  ```sh
  claude mcp add-json --scope user pandeck-gateway \
    '{"type":"http","url":"https://gateway.example.org/mcp","timeout":300000}'
  ```

  Then run `/mcp` in a session, select `pandeck-gateway` and authenticate.

- **Codex:** in `~/.codex/config.toml`:

  ```toml
  [mcp_servers.pandeck-gateway]
  url = "https://gateway.example.org/mcp"
  tool_timeout_sec = 300
  ```

  Then run `codex mcp login pandeck-gateway`.

- **OpenCode:** in `opencode.json`, leave OAuth on:

  ```jsonc
  {
    "mcp": {
      "servers": {
        "pandeck-gateway": {
          "type": "remote",
          "url": "https://gateway.example.org/mcp",
          "protocol": "legacy",
        },
      },
    },
  }
  ```

  Then run `opencode mcp auth pandeck-gateway`, or sign in from `/mcps`.

- **pi:** `pi mcp add pandeck-gateway --url https://gateway.example.org/mcp`,
  add `"timeout": 300` to the entry in `~/.pi/agent/mcp.json`, then run
  `pi mcp login pandeck-gateway` or `/mcp login pandeck-gateway`.

When the harness runs over SSH or in a container, the browser's last redirect to
`127.0.0.1` lands on your own computer, not the harness's. Claude Code, OpenCode
and pi then let you paste that page's address into their sign-in prompt.

### Change or end a connection

The **Connected apps** card lists each connection with its tools, when it
connected, when it was last used and when it ends unless used. Ticking or
unticking a tool applies to the connection's next call; the harness sees the new
list the next time it lists tools, usually in its next session. **Revoke** ends
the connection and its tokens at once; the harness must sign in again.

A connection ends by itself 30 days after the harness last refreshed its token
(it refreshes each hour while in use), and always after 90 days. If a copied
refresh token is used, a refresh with the other copy, before that copy would
have expired, ends the connection.

### What to know about security

- **Callbacks are local only.** The gateway sends a sign-in code only to `http`
  callbacks on `127.0.0.1`, `localhost` or `[::1]`, and only after your click on
  **Approve** while signed in. Approve only sign-ins you just started.
- **The name is the harness's own claim.** The dialog shows it "as reported";
  any program can call itself "Claude Code".
- **Offboarding.** Removing someone from the page's allow rule does not end
  their connections. The operator runs
  `gateway-admin --state-dir <edge state> mcp-grants revoke --user <id>`
  (`mcp-grants list` shows them), which takes effect on a running edge.
- **Tokens are not tied to a machine.** Anyone who copies a harness's stored
  tokens can use them from anywhere until they expire or you revoke the
  connection. Grant writes only to connections that need them: writes apply at
  once, with no approval card.

### Troubleshooting a direct connection

| What you see                                   | Cause                                                                                                     | Fix                                                |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| 404 on the address                             | The operator's `mcpOAuth` switch is off.                                                                  | Ask the operator to turn it on.                    |
| "Unknown client" or "Unknown callback" page    | The harness's registration no longer matches.                                                             | Remove and add the server again in the harness.    |
| `invalid_redirect_uri` when adding             | The harness asked for a callback that is not on loopback.                                                 | Use a harness that signs in with a local callback. |
| The dialog says the request is no longer valid | The sign-in link is damaged or invalid.                                                                   | Start the sign-in again from the harness.          |
| The dialog says you signed in as someone else  | You switched gateway accounts in another tab.                                                             | Reload the page, check the account, then approve.  |
| 401 after it worked                            | The connection was revoked or expired, or its refresh token was used by another process at the same time. | Sign in again from the harness.                    |
| A tool is missing                              | It is not ticked for the connection, or switched off for `/mcp` under **Tools**.                          | Tick it under **Connected apps** or switch it on.  |

## Through an enrolled machine's relay

The harness talks to the machine's relay, never to the gateway directly:

```text
harness ──HTTP──▶ relay on 127.0.0.1:<port>/mcp ──mutual TLS──▶ gateway edge /mcp
        Authorization: Bearer <MCP token>
```

A request needs both the relay's client certificate, which the relay adds, and
the MCP token of that same client, which the harness sends.

### Before you start

You need:

- **An enrolled machine with a running relay.** On a host with the NixOS module
  (`gatewayClient.enable`), the relay listens on loopback port 8795 and keeps
  its state in `/var/lib/pandeck-relay`. Elsewhere, use the `--port` and
  `--state-dir` your `pandeck-relay run` was started with.
- **Your integrations connected on the gateway page.** `/mcp` lists every tool
  that is switched on, connected or not. A tool whose integration is not
  connected answers with a text that says so, for example "Slack is not
  connected for this user; connect it on the gateway's page."
- **The MCP token of this machine's client** (next section).

The endpoint is `http://127.0.0.1:<port>/mcp`. `localhost` works too; other
names for the same address do not.

### 1. Get the MCP token

Each enrolled client has at most one MCP token. It has the form `pgmcp_`
followed by 43 base64url characters. It works only through that client's relay.

- **From enrollment.** A relay enrolled with a current Pandeck already has one:
  it made the token itself and wrote it to `<state-dir>/mcp-token` (mode 0600).
  Only its hash ever left the machine.
- **From the gateway page.** Under **Clients**, a client without a token shows
  **Create MCP token**. A client with a token offers **Replace MCP token** and
  **Revoke MCP token** in its menu. A new token is shown once: copy it before
  you close the dialog.

Replacing a token makes the old one stop working at once. That includes the copy
in `<state-dir>/mcp-token`. The relay never uses that file, so you can overwrite
it with the new token or keep the token somewhere else.

Use the page when your harness runs under an account that cannot read the
relay's state. Under the NixOS module, for example, the file belongs to the
Pandeck service user.

Every example below reads the token from an environment variable, so no config
file holds it:

```sh
export PANDECK_MCP_TOKEN="$(cat /var/lib/pandeck-relay/mcp-token)"
```

Set it where the harness starts: your shell profile, a direnv file or the
service's environment.

### 2. Check the endpoint

```sh
curl -sS http://127.0.0.1:8795/mcp \
  -H "Authorization: Bearer $PANDECK_MCP_TOKEN" \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

A JSON-RPC answer with a `tools` array means the relay, the client certificate
and the token all work. Anything else is covered under
[Troubleshooting](#troubleshooting-through-the-relay).

### 3. Configure the harness

All four examples use the server name `pandeck-gateway`, port 8795 and
`PANDECK_MCP_TOKEN`. Change them to match your machine.

Every example also raises the harness's time limit to 300 s. The gateway answers
each call in one JSON response, after the tool has finished, and allows a call
up to 155 s (`confluence_download_attachment` and `jira_download_attachment` may
take 150 s). A file answer then has up to 120 s more for its body to arrive; the
large-file command has a separate 120 s start window,
[below](#download-large-files). Most tools finish in seconds, but a client with
a 60 s limit would cut off the slow ones.

#### Claude Code

Add the server for your user, in single quotes so that Claude Code, not your
shell, expands the variable when it loads the server:

```sh
claude mcp add-json --scope user pandeck-gateway '{
  "type": "http",
  "url": "http://127.0.0.1:8795/mcp",
  "headers": { "Authorization": "Bearer ${PANDECK_MCP_TOKEN}" },
  "timeout": 300000
}'
```

The same entry works in a project's `.mcp.json` under `mcpServers`. `timeout` is
in milliseconds: without it, Claude Code waits only 60 s for an HTTP server to
start answering. Check the server with `claude mcp list`, or with `/mcp` in a
session.

To read the token file on each connection instead of an environment variable,
replace `headers` with a `headersHelper`: a command that prints
`{"Authorization": "Bearer <token>"}`.

#### Codex

In `~/.codex/config.toml`, or a trusted project's `.codex/config.toml`:

```toml
[mcp_servers.pandeck-gateway]
url = "http://127.0.0.1:8795/mcp"
bearer_token_env_var = "PANDECK_MCP_TOKEN"
tool_timeout_sec = 300
```

`tool_timeout_sec` defaults to 60. Check the server with `codex mcp list`, or
with `/mcp` in a session.

#### OpenCode

In `~/.config/opencode/opencode.json`, or a project's `opencode.json`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "servers": {
      "pandeck-gateway": {
        "type": "remote",
        "url": "http://127.0.0.1:8795/mcp",
        "oauth": false,
        "protocol": "legacy",
        "headers": { "Authorization": "Bearer {env:PANDECK_MCP_TOKEN}" },
      },
    },
  },
}
```

- `"oauth": false` stops OpenCode from starting an OAuth sign-in when the
  gateway answers 401.
- `"protocol": "legacy"` skips OpenCode's probe for the 2026-07-28 protocol
  revision, which the gateway does not speak. Without it, OpenCode falls back
  after the probe fails.
- OpenCode's tool-call limit defaults to 12 hours, so no timeout is needed.

#### pi

```sh
pi mcp add pandeck-gateway --url http://127.0.0.1:8795/mcp \
  --bearer-token-env-var PANDECK_MCP_TOKEN
```

This writes the user-level `~/.pi/agent/mcp.json`. Then add `"timeout": 300`
(seconds; the default is 60) to the entry, or write the entry by hand:

```json
{
  "mcpServers": {
    "pandeck-gateway": {
      "url": "http://127.0.0.1:8795/mcp",
      "headers": { "Authorization": "Bearer ${PANDECK_MCP_TOKEN}" },
      "timeout": 300
    }
  }
}
```

A header value may also be a command, so the entry can read the file directly:
`"Authorization": "!echo Bearer $(cat /var/lib/pandeck-relay/mcp-token)"`. Check
the server with `pi mcp list`, or with `/mcp` in a session, and run `/reload`
after editing the file. Older pi releases without built-in MCP need an extension
such as `pi-mcp-adapter`.

#### Other MCP clients

Any client works if it meets all of these:

- **Transport.** It speaks Streamable HTTP. `/mcp` is stateless and answers
  every POST with `application/json`. GET and DELETE answer 405, and no
  server-to-client stream exists.
- **Authorization.** It sends `Authorization: Bearer <token>` on every request.
- **No `Origin` header.** A browser-based client, such as MCP Inspector's web
  UI, is refused with 403.
- **Protocol version.** It uses a protocol revision from 2024-10-07 to
  2025-11-25.
- **One message per request.** It sends no JSON-RPC batches. A body over 1 MiB
  is refused.

### Troubleshooting through the relay

| What you see                                                      | Cause                                                                               | Fix                                                                                                                                               |
| ----------------------------------------------------------------- | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Connection refused                                                | The relay is not running, or the port is wrong.                                     | Start the relay (`sudo systemctl start pandeck-relay` under NixOS; `systemctl status pandeck-relay` shows why it stopped) and check its `--port`. |
| 401 `mcp token required`                                          | No token, a wrong one, one that was replaced or revoked, or another client's token. | Run the `curl` check. Create or replace the token on the gateway page for the client this relay is enrolled as.                                   |
| 401 although the `curl` check passes                              | The harness does not see `PANDECK_MCP_TOKEN`, or the expansion syntax is wrong.     | Set the variable where the harness starts. Use `${VAR}` for Claude Code and pi, `{env:VAR}` for OpenCode and the variable's name for Codex.       |
| 403 `client_revoked`, or the relay exited with status 3           | The gateway revoked this machine's client certificate.                              | [Re-enroll the relay](deployment.md#gateway-client-units). Replacing the MCP token does not restore the machine identity.                         |
| 403 `origin not allowed`                                          | The client sends an `Origin` header (a browser).                                    | Use a non-browser client.                                                                                                                         |
| 400 before any tool runs                                          | A JSON-RPC batch or an unsupported `mcp-protocol-version`.                          | Use a client within the protocol range above. For OpenCode, set `"protocol": "legacy"`.                                                           |
| 502, or 503 marked `Pandeck gateway:`                             | The relay cannot reach the gateway (502), or is shutting down or full (503).        | Check the relay's log and the gateway's reachability, then retry.                                                                                 |
| The harness gives up after about 60 s                             | Its time limit is shorter than the tool needs.                                      | Raise it as shown for your harness.                                                                                                               |
| 504                                                               | The call exceeded the gateway's own bound (the longest tool deadline plus 5 s).     | Retry. For a write, first check whether it applied.                                                                                               |
| A tool is missing                                                 | It is switched off for `/mcp`; every GitHub write starts off.                       | Turn it on in the **Tools** card.                                                                                                                 |
| "… is not connected for this user" or "… rejected the credential" | The integration is not connected on the gateway page, or its credential expired.    | Connect or reconnect it on the gateway page.                                                                                                      |

Revoking the client on the gateway page ends its MCP token too. The machine then
has to enroll again, and the new enrollment brings a new token.

## Choose which tools `/mcp` offers

This applies to both ways of connecting; a direct connection also needs the
tool's scope ticked under **Connected apps**.

The gateway page's **Tools** card has a switch per tool for each channel:
**Pandeck** (your Pandeck sessions) and **/mcp** (harnesses using this guide). A
switch is per user, so it applies to all of your machines. A tool that is off
disappears from `tools/list`, and a call to it answers "This tool is turned off
for /mcp on the gateway page."

By default `/mcp` offers every read tool and these writes:

- `jira_mutate_issue`
- `confluence_mutate_page`
- `google_gmail_archive`

All eleven GitHub writes, including the pull-request ones such as
`github_create_pull_request`, `github_mutate_issue` and `github_delete_branch`,
are off on `/mcp` until you switch them on. Switching one on for `/mcp` does not
change its Pandeck switch.

`google_drive_upload` is off on `/mcp` by default too. Switched on, it uploads
one file from the harness's machine to Google Drive
([below](#upload-files-from-your-machine)). A direct connection needs no new
scope for it: the Google write scope (`google:write`, the one the Gmail archive
uses) covers it.

**Writes on `/mcp` apply immediately.** No approval card appears in Pandeck or
on the gateway page. The harness's own permission prompt is the only check, so
keep it on for these tools. A call that the harness cancels may still have
applied. Each write tool's description says so too.

The switches are configuration, not a security boundary. Every process on an
enrolled machine runs as you and can reach both channels.

## Upload files from your machine

`jira_mutate_issue` and `confluence_mutate_page` can attach files that are on
the harness's machine, and `google_drive_upload` can upload one to Google Drive,
over either way of connecting. The gateway never reads your disk: the harness
sends each file to a one-time upload address first, then names it in the write.

1. The agent calls `gateway_upload_begin` with each file's destination
   `fileName`, `size` in bytes and lowercase hex `sha256`: 1 to 10 files, at
   most 100 MiB in all.
2. The answer gives each file a `sourceUploadRef` and a `put.command`:

   ```sh
   printf 'Authorization: Bearer %s\n' '<secret>' | curl -q -fsS --max-redirs 0 -H @- -T <local file> '<url>'
   ```

   The agent replaces `<local file>` with the file's path and runs each command
   on its own, within 120 seconds of the begin. Each address takes one file
   once, with exactly the declared size, and answers "Received."

3. The agent calls the write tool once, with an item per file that names its
   `sourceUploadRef` and repeats its `fileName`, `size` and `sha256`: an
   `uploadAttachment` item for Jira or Confluence, one `create` or `replace`
   item for Drive. The gateway checks the received bytes against them and writes
   nothing on a mismatch. Unused uploads expire.

For Drive, `fileName` means what the operation says. A `create` names the new
file `fileName`, without its extension when `convertTo` converts it into a
Google Doc, Sheet or Slides file; to choose another name, declare it at begin. A
`replace` uploads a new version of the file named by `fileId`, which keeps its
name, folder and id; `fileName` only names the uploaded source, and nothing is
renamed. The answer repeats the file Drive reports and what `fileName` meant.
Once the write has claimed the upload, any refusal uses it up: begin and send
the file again before retrying.

`gateway_upload_begin` appears only while one of these write tools is on for
`/mcp` (and, for a direct connection, ticked under **Connected apps**). The
address works only on the way the begin came in: through the same relay, or
directly on the gateway page. Turning the write off before a file is sent
refuses that file. On the gateway's page and model-port listeners, an
unsupported HTTP `Expect` header gets a closing `417` response and leaves the
upload address usable.

**Your approval.** The write's permission prompt shows each file's target, name,
size and SHA-256; approve it only when they match what you meant to send.
Sending bytes to the gateway writes nothing anywhere, so `gateway_upload_begin`
is marked read-only. Whether the harness still asks about it depends on its
mode: Claude Code asks for it in manual mode, as for any read tool.

**Approve each command on its own.** The tool asks the agent to run each upload
command alone, not chained with other commands. If it chains them, Claude Code
may offer to stop asking for a broad pattern such as `printf *`. Decline: such a
rule lets later commands run without your review. Each secret works only once
either way.

**Where the secret appears.** It is in the agent's transcript and, while the
command runs, in the argv of the agent's own shell on that machine, for at most
120 seconds and one use. It never appears in `curl`'s argv, in the URL or in
gateway logs. A direct connection's address is bearer-only: whoever holds the
secret within that window can send the file. A proxy between the harness and the
gateway must not log the `Authorization` header.

| What you see                                                                     | Cause                                                                                   | Fix                                                                             |
| -------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| "The file's length does not match the size declared … The address still works …" | The path points to another file, or the file was sent chunked or with a different size. | Fix the path and run the same command again, on its own, within 120 seconds.    |
| "This upload address is not valid, already used or expired …"                    | The 120 seconds passed, the address was used, or the secret is wrong.                   | Call `gateway_upload_begin` again.                                              |
| "Uploading through this relay needs a newer relay; nothing was uploaded."        | The machine's relay is older than the gateway.                                          | Update the relay ([deployment.md](deployment.md#gateway-client-units)).         |
| "The gateway is already transferring a file …"                                   | The gateway moves one file at a time, and another upload or download is under way.      | Retry when it finishes, or after the other upload expires (at most 10 minutes). |
| "The files named do not match the upload …"                                      | The write left out a `sourceUploadRef` or changed a file's name, size or SHA-256.       | Start again with `gateway_upload_begin`; the upload was discarded.              |
| A write that uploaded files timed out or was interrupted                         | Interrupting does not stop the write on the gateway.                                    | Wait 150 seconds before reading the target or retrying.                         |

## Download large files

`jira_download_attachment`, `confluence_download_attachment`,
`github_download_file` and `google_drive_download` have the same limits on
`/mcp` as in Pandeck: 50 MiB by default (GitHub 25 MiB), at most 100 MiB. A file
of at most 11,534,336 bytes comes back inside the result, as before. A larger
one comes back as a one-time download command, over either way of connecting:

1. The answer's JSON holds the tool's usual metadata, `transport` with the
   file's name, type, size and SHA-256, and a `download.command`:

   ```sh
   printf 'Authorization: Bearer %s\n' '<secret>' | curl -q -fsS --max-redirs 0 -H @- -o <output file> '<url>'
   ```

2. The agent replaces `<output file>` with the path to save to and runs the
   command on its own, within 120 seconds of the answer. The address sends the
   file once.
3. The agent checks that the saved file's SHA-256 equals `transport.sha256`.

The file must be fully read within the 120 s writer limit. This is an upper
bound, not a success guarantee. On a direct page connection, the socket's 10 s
inactivity timer may cut a very slow reader earlier; native progress semantics
are not verified. Direct `/mcp` remains disabled in production pending
[Task-1719](deployment.md#releasing-mcp-transfers). Relay connections do not use
that page idle timer. If a transfer is interrupted, the address is used up; call
the tool again.

**One file at a time.** The gateway keeps a large file in memory from the tool's
answer until its download finishes or its address expires, about four minutes at
most. Meanwhile other downloads and uploads answer "The gateway is already
transferring a file …".

**Approve each command on its own**, as for uploads: decline a broad rule such
as `printf *`. The download tools stay marked read-only; running the command is
the agent's own shell action, under the harness's approval. The secret appears
where an upload's does (the agent's transcript and its own shell's argv, at most
120 seconds and one use), never in `curl`'s argv, the URL or gateway logs. A
direct connection's address is bearer-only.

| What you see                                                                                             | Cause                                                                                                                                     | Fix                                                                                             |
| -------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| "This download address is not valid, already used or expired …"                                          | The 120 seconds passed, the address was used, or the secret is wrong.                                                                     | Call the download tool again.                                                                   |
| `curl` fails part-way, or the saved file's SHA-256 differs                                               | The transfer was interrupted, hit the 120 s writer limit, or the direct page's earlier socket inactivity timeout; the address is used up. | Call the download tool again and run the new command on its own.                                |
| "This tool is turned off for /mcp on the gateway page; nothing was sent."                                | The tool was switched off after it answered.                                                                                              | Switch it back on and call it again.                                                            |
| "Downloading a file over 11534336 bytes through this relay needs a newer relay; nothing was downloaded." | The machine's relay is older than the gateway.                                                                                            | Update the relay ([deployment.md](deployment.md#gateway-client-units)).                         |
| "Files over 11534336 bytes cannot be downloaded on this connection; nothing was downloaded."             | The connection gives the gateway no address to answer with.                                                                               | Connect through an up-to-date relay. Direct `/mcp` is disabled in production pending Task-1719. |
| "The gateway is already transferring a file …"                                                           | Another download or upload holds the gateway's one transfer.                                                                              | Retry when it finishes, or after its address expires.                                           |
