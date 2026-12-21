# Manage Coder workspaces through the gateway

Use **Coder workspaces** on the gateway page to manage your own workspaces,
including ones that don't run Pandeck. Pandeck agents in gateway client mode can
use the same operations through tools. This is separate from
[native activity reporting](coder-activity.md), which works on the local
workspace agent socket and needs neither a gateway nor a Coder user token.

## Set up the connection

1. Upgrade the gateway edge and its sealing vault together. Coder needs
   `gateway-vault/1.12` or later. For agent tools, use a Pandeck client and edge
   that speak `gateway-client/1.22` or later. The gateway page does not need a
   Pandeck client.
2. In the edge's mode-0600
   [UI JSON file](workers.md#the-gateways-sign-in-and-ui), passed to
   `--ui-config`, add the following top-level member alongside the existing UI
   settings, then restart the edge:

   ```json
   {
     "coderWorkspaces": { "url": "https://coder.example.org" }
   }
   ```

   Use one HTTPS origin, with an optional port and no path, query, fragment or
   credentials. The Coder endpoint must present a publicly trusted TLS
   certificate for that host. The edge never follows redirects. The separate
   `coder` section configures Google proof for machine enrollment; it does not
   enable workspace management. No Internal Devbox changes are needed.

3. Sign in to the gateway and use **Connect Coder**. Paste a token for your own
   Coder account, never a shared or administrator token. The gateway checks
   `/users/me` at the configured origin and seals the token in the vault, bound
   to that origin and Coder user ID. No token goes in the config, on a
   workspace, into an agent prompt or back to the browser. The gateway does not
   provision or rotate tokens.
4. Use **Check** to test the stored connection without rebinding it. **Replace**
   connects with a new token. **Remove** clears the vault record; revoke the
   token in Coder if it should no longer work there. A changed origin or account
   requires reconnecting. If the vault is locked, ask the gateway operator to
   unlock it.

For Coder v2.37.15, source review suggests `user:read` for the identity check,
`coder:workspaces.create` for template and workspace reads and lifecycle
operations other than delete, and `workspace:delete` if deletion is needed.
These are candidate scopes, not a live scoped-token test. Before relying on the
integration, the operator still needs to confirm the deployed origin and TLS,
token permissions, template evaluation and lifecycle behavior on the installed
Coder version. No live setup or mutation smoke test was performed for this
delivery.

## Supported operations

Agents do not need a card for reads, start or extend. Create, configure, stop
and delete always require approval.

| Operation                                             | Agent tool               | What to check                                                                                                                                                                                   |
| ----------------------------------------------------- | ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| List, inspect and read current configuration          | `coder_workspaces_read`  | The list covers owned workspaces without a template filter. It returns up to 100 and indicates truncation. Inspect and configure by workspace UUID.                                             |
| Read templates, versions, presets and parameter forms | `coder_templates_read`   | Read the available templates and their non-archived versions, including which is active. Evaluate the selected version with the intended inputs.                                                |
| Start                                                 | `coder_workspace_start`  | Requires a stopped, non-dormant workspace. Starts its last version. If policy would force an update, use configure instead. A failed or canceled start must be stopped first.                   |
| Extend                                                | `coder_workspace_extend` | Requires a running start build with an extendable deadline. Add 1 to 24 whole hours to the later of now or the existing deadline, subject to Coder's maximum. This cannot shorten the deadline. |
| Create, configure, stop or delete                     | `coder_workspace_manage` | Review a fresh proposal and approve each operation separately. The gateway page asks for its own confirmation for these actions.                                                                |

Create takes a name and explicit version UUID, and optionally a creation preset
and explicit choices. Review the selected template, version, preset, effective
values and start impact. An existing name, a deprecated template or a disallowed
version can block creation. The edge sends only the explicit choices and the
optional preset ID. Coder applies the preset and defaults.

For configure, start with the workspace's current configuration, not a new
template form. The page evaluates the form again as you change values. The agent
can ask for `config` with the target version and proposed changes before asking
for approval. Review the version change, explicit parameter changes, additions,
removals and whether the box stops or starts:

- **Running:** Configure ends work and queues a stop. If that succeeds, Coder
  tries to start the box at the template version active when the child start
  runs. This is not a pinned restart. If the active version changes before
  submission, the gateway refuses the proposal. A change after submission can
  affect the version or leave the box stopped if the child start fails. To
  choose another version, stop the box first.
- **Stopped:** Configure starts the explicit version with the new values. Use
  the active version ID if the template or workspace requires it, including when
  automatic updates are set to `always`. The manage tool requires a version ID
  even if you're keeping the same version. Dormant workspaces and builds in
  other states cannot be configured here.

Stop applies to a running workspace or a failed or canceled start. Delete one
immutable workspace target at a time, after any in-flight build has settled.
**Deleting destroys this workspace and its disk. Files on it cannot be
recovered.** The gateway page requires typing the exact name shown. The agent
card shows the target and warning and requires a fresh click for that specific
deletion. There are no standing grants, bulk deletes or automatic cleanup.

## Parameters and their limits

The gateway uses Coder's dynamic evaluation with the connected Coder owner
explicitly supplied. It has no classic-parameter fallback. Only projected fields
are returned. Raw workspace or build payloads, scripts, environment variables,
resources, logs, tokens and raw diagnostics stay out of responses. A form
problem can return usable controls and sanitized diagnostics (severity and, when
available, a checked code and parameter name), without diagnostic summaries or
details. Correct or remove the rejected inputs before proposing again.

- You cannot set masked, ephemeral or unsupported fields here. The gateway
  withholds the values, defaults and options for masked or ephemeral controls.
  Coder carries masked values forward where its rules permit and uses defaults
  for ephemeral parameters on later builds. Create refuses a required hidden or
  ephemeral field if the evaluated inputs do not supply a valid value. Presets
  are creation-only, and you cannot explicitly set a parameter the selected
  preset already supplies. You can still list, inspect, start, extend, stop and
  delete owned workspaces whose templates use masked or ephemeral fields,
  subject to the usual checks and approvals.
- A carried value, including an empty string, needs a usable unmasked definition
  in the target render with previous inputs, the target render with final inputs
  and, if the version changes, the source render with previous inputs. This also
  protects earlier values shown in a diff, defaults and options. A missing
  definition, error control, failed classification or masked/ephemeral
  definition withholds values and blocks edits for that field. Removed fields
  are names only.
- A genuinely new field has no previous build entry. An earlier **successful**
  render may omit it, but any earlier render that names it must provide a usable
  unmasked definition. A failed source render withholds values and blocks edits
  even for new fields. A top-level failure when evaluating previous inputs on
  the target blocks configure submission altogether.
- Classification relies on the styling Coder reports, including `mask_input`.
  Missing or malformed reported styling does not prove a value safe. Coder can
  silently discard broken template styling before reporting it. Do not treat
  workspace parameters as a secret store.
- An existing immutable value cannot change. For an existing value with a
  numeric monotonic rule, `increasing` permits equality or a larger value and
  `decreasing` permits equality or a smaller value. Both values must parse as
  finite decimal numbers (exponents are allowed). Invalid forms and choices that
  would violate the rule are refused before submission.
- Plain string choices must be single-line with no Unicode control characters,
  even in a textarea. For `list(string)` multi-select, the page accepts one item
  per line and the tools accept string arrays. There are at most 64 choices or
  changes and 4 KiB per encoded value. New workspace names are 1 to 32 ASCII
  letters, digits or hyphens, beginning and ending with a letter or digit.

## Trust, failures and recovery

The gateway trusts the Pandeck server to enforce the agent approval click. It
does not independently verify the click. This is not a security boundary against
a process sharing that server's OS account. Such a process could delete any of
the user's owned Coder workspaces without a click. Normal agent tooling requires
a fresh, exact approval each time. The gateway page separately requires the
typed name for deletion.

The Pandeck card stores what was approved; the page submits what it displayed.
The edge checks identity, deployment, schema, ownership and the immutable
target, then re-derives and compares the proposal against current Coder state.
It cannot certify that otherwise valid request inputs are the ones the user saw.
There is no signing scheme or guarantee against a race after the final upstream
check. No arbitrary Coder API calls, template administration, SSH, remote agent
execution or scheduling are provided.

Build receipts mean **queued**, not complete. Check the workspace in Coder or
refresh its status to see what happened. Extend reports the updated deadline. A
stale proposal, changed target, name conflict or policy refusal needs a fresh
read and decision. The gateway returns fixed failure reasons, not Coder's
response text. If it says nothing changed, correct the stated cause before
asking again. The gateway page keeps your create or configure draft open after
an apply refusal that confirms nothing changed, unless the workspace is no
longer yours or the connection needs attention. Review and confirm a new
proposal to apply it. If the gateway cannot confirm the effect after sending a
request, check Coder first. Nothing automatically retries an ambiguous write.

Stopping, configuring or deleting the workspace running this Pandeck may
interrupt the session before the result is recorded. An interrupted approval can
remain **Running** after restart. The server does not replay it. Check Coder
before asking for a fresh proposal.
