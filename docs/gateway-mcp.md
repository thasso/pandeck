# Gateway MCP for coding harnesses

The credential gateway serves its integration tools (Jira, Confluence, Slack,
GitHub, Google) as an MCP server. Any coding harness on an enrolled machine,
such as Claude Code, Codex, OpenCode or pi, can use them with the user's gateway
connections and keep no integration credential of its own.

The harness talks to the machine's relay, never to the gateway directly:

```text
harness ──HTTP──▶ relay on 127.0.0.1:<port>/mcp ──mutual TLS──▶ gateway edge /mcp
        Authorization: Bearer <MCP token>
```

A request needs both the relay's client certificate, which the relay adds, and
the MCP token of that same client, which the harness sends. Pandeck's own
sessions do not need any of this: they reach the same tools over the relay's
client link.

This is a user guide. The binding contract for `/mcp` is in
[workers.md](workers.md), "Tools on the edge"; how the relay is deployed is in
[deployment.md](deployment.md), "Gateway client units".

## Before you start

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

## 1. Get the MCP token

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

## 2. Check the endpoint

```sh
curl -sS http://127.0.0.1:8795/mcp \
  -H "Authorization: Bearer $PANDECK_MCP_TOKEN" \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

A JSON-RPC answer with a `tools` array means the relay, the client certificate
and the token all work. Anything else is covered under
[Troubleshooting](#troubleshooting).

## 3. Configure the harness

All four examples use the server name `pandeck-gateway`, port 8795 and
`PANDECK_MCP_TOKEN`. Change them to match your machine.

Every example also raises the harness's time limit to 300 s. The gateway answers
each call in one JSON response, after the tool has finished, and allows a call
up to 155 s (`confluence_download_attachment` may take 150 s); a file answer
then has up to 120 s more to arrive. Most tools finish in seconds, but a client
with a 60 s limit would cut off the slow ones.

### Claude Code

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

### Codex

In `~/.codex/config.toml`, or a trusted project's `.codex/config.toml`:

```toml
[mcp_servers.pandeck-gateway]
url = "http://127.0.0.1:8795/mcp"
bearer_token_env_var = "PANDECK_MCP_TOKEN"
tool_timeout_sec = 300
```

`tool_timeout_sec` defaults to 60. Check the server with `codex mcp list`, or
with `/mcp` in a session.

### OpenCode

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

### pi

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

### Other MCP clients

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

## Choose which tools `/mcp` offers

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

**Writes on `/mcp` apply immediately.** No approval card appears in Pandeck or
on the gateway page. The harness's own permission prompt is the only check, so
keep it on for these tools. A call that the harness cancels may still have
applied. Each write tool's description says so too.

The switches are configuration, not a security boundary. Every process on an
enrolled machine runs as you and can reach both channels.

## Troubleshooting

| What you see                                                      | Cause                                                                               | Fix                                                                                                                                               |
| ----------------------------------------------------------------- | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Connection refused                                                | The relay is not running, or the port is wrong.                                     | Start the relay (`sudo systemctl start pandeck-relay` under NixOS; `systemctl status pandeck-relay` shows why it stopped) and check its `--port`. |
| 401 `mcp token required`                                          | No token, a wrong one, one that was replaced or revoked, or another client's token. | Run the `curl` check. Create or replace the token on the gateway page for the client this relay is enrolled as.                                   |
| 401 although the `curl` check passes                              | The harness does not see `PANDECK_MCP_TOKEN`, or the expansion syntax is wrong.     | Set the variable where the harness starts. Use `${VAR}` for Claude Code and pi, `{env:VAR}` for OpenCode and the variable's name for Codex.       |
| 403 `origin not allowed`                                          | The client sends an `Origin` header (a browser).                                    | Use a non-browser client.                                                                                                                         |
| 400 before any tool runs                                          | A JSON-RPC batch or an unsupported `mcp-protocol-version`.                          | Use a client within the protocol range above. For OpenCode, set `"protocol": "legacy"`.                                                           |
| 502, or 503 marked `Pandeck gateway:`                             | The relay cannot reach the gateway (502), or is shutting down or full (503).        | Check the relay's log and the gateway's reachability, then retry.                                                                                 |
| The harness gives up after about 60 s                             | Its time limit is shorter than the tool needs.                                      | Raise it as shown for your harness.                                                                                                               |
| 504                                                               | The call exceeded the gateway's own bound (the longest tool deadline plus 5 s).     | Retry. For a write, first check whether it applied.                                                                                               |
| A tool is missing                                                 | It is switched off for `/mcp`; every GitHub write starts off.                       | Turn it on in the **Tools** card.                                                                                                                 |
| "… is not connected for this user" or "… rejected the credential" | The integration is not connected on the gateway page, or its credential expired.    | Connect or reconnect it on the gateway page.                                                                                                      |

Revoking the client on the gateway page ends its MCP token too. The machine then
has to enroll again, and the new enrollment brings a new token.
