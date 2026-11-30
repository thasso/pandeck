# Agent definitions

**Status:** implemented by [Task-780](pa://task/780): the shared library core
([Task-781](pa://task/781)), the agent library with its `agent_*` tools
([Task-782](pa://task/782)), spawning by name ([Task-783](pa://task/783)), and
the UI ([Task-784](pa://task/784)). Model lists and agents in proposals:
[Task-795](pa://task/795); the new-session page's single Agent row with free
model picks: [Task-796](pa://task/796); both part of [Task-794](pa://task/794).

An agent definition is a user-authored Markdown file that describes a reusable
agent: which persona it builds on, which models it may run on and at what
effort, which tools it must not use, and the role instructions it follows. Any
session can spawn one by name ("spawn a test-reviewer agent"), and the result is
an ordinary peer session the user can watch and take over.

## Skill or agent

A skill and an agent definition answer different questions:

- A **skill** says how to do something. It loads into the context of the agent
  that is already running, when that agent asks for it.
- An **agent definition** says who does it. Spawning one creates a fresh session
  with its own context, persona, model, effort, narrowed tools, and role
  instructions, and that session reports back to whoever spawned it.

Use an agent definition when the job needs fresh context, a different model, or
fewer tools than the caller has. A reviewer that must not share the
implementer's context and must not push is the typical case. Procedures that any
agent can follow in place stay skills, and an agent definition can mount skills
for its own use.

Other tools have the same idea: opencode reads `.opencode/agent/*.md` and Claude
Code reads `.claude/agents/*.md`. Both run their agents in-process as subagents.
Pandeck runs each one as a full peer session through the existing
`session_spawn` path, so the frontmatter keys match theirs where the meaning
matches (`name`, `description`, `model`, `tools`) and differ where Pandeck needs
more.

## The library

Definitions live in `DATA_DIR/agents`, a dedicated Git working tree owned by the
user. It follows every storage rule of the skills library (`docs/skills.md`):
lazy idempotent bootstrap with `git init -b main` and nothing more, the user
owns branches and remotes, hand-authoring is first-class, and tool mutations
refuse to run while the tree holds uncommitted changes. Reads, creation and
rollback share the core's inode-anchored filesystem access on Linux and macOS;
see
[Working-tree scan and diagnostics](skills.md#working-tree-scan-and-diagnostics).

```text
DATA_DIR/agents/
  <source-folder>/
    AGENT.md
    ... optional supporting files
```

The layout is the skills layout with `AGENT.md` in place of `SKILL.md`. That is
deliberate: the scanner, the anchored no-follow reads, rename as a folder move,
delete, and the supporting-file tools all work unchanged. A definition rarely
needs supporting files, since reference material belongs in a skill that the
definition mounts, but the layout costs nothing to keep.

## The file

```markdown
---
name: test-reviewer
description:
  Verifies that the tests a branch adds fail without its code changes. Use after
  an implementer reports done.
persona: developer
model: [openai-codex/gpt-6.1-sol, opus]
effort: high
tools:
  deny: [worktree_commit, worktree_push, worktree_create_pull_request]
---

You are a test reviewer. ...
```

| Key                | Required | Meaning                                                                                                                                                                      |
| ------------------ | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`             | yes      | Declared name; same rule as skills (`isSafeEntryName` in `app/shared/library.ts`).                                                                                           |
| `description`      | yes      | When to use this agent. What callers see when they choose one. Same bounds as a skill description.                                                                           |
| `persona`          | yes      | `developer` or `assistant`, the same values `session_spawn` accepts as `agentType`.                                                                                          |
| `model`            | yes      | One model, or a list of 1-8; the first is the default. See [Model and effort](#model-and-effort).                                                                            |
| `effort`           | no       | A `ThinkingLevel`. Fitted to the levels each model supports. Defaults to `medium`, fitted the same way.                                                                      |
| `peer-turns`       | no       | Initial concurrent counted peer-turn cap, an integer 1-16. Omitted means 4. Applied only at creation, including first sends and approved proposals; forks do not inherit it. |
| `tools.deny`       | no       | Tools this agent must not have. Can only narrow the persona's tools. See [Tools](#tools).                                                                                    |
| `skills`           | no       | Library skills to mount for this agent, on top of the globally enabled set. `developer` only.                                                                                |
| `compactionWindow` | no       | Creation-time compaction window, a whole number from 1 to 1,000,000 tokens. Uses the user's range, clamped per model.                                                        |
| `inheritGrants`    | no       | `true` or `false`: whether a session spawned as it inherits approvals when the spawn row does not say.                                                                       |

The body is the role instructions. It must be non-empty, and the whole
`AGENT.md` has a size bound (`maxManifestBytes`, 16 KiB) so a definition cannot
carry a prompt the persona budgets never accounted for.

One rule decides validity, and the scanner and the authoring tools ask it from
both sides, as `library/entryManifest.ts` does for skills. A hand-written file
the rule rejects shows up as a scan diagnostic. The tools refuse to write one.

Changing, adding or removing `peer-turns` through an agent tool requires the
`agentDefinition` approval card, just like a runtime change. A direct spawn-row
`peerTurnCap` overrides this default, but cannot exceed the spawner's own cap.
The user can override or reset the stored session cap in the inspector later;
resume never reapplies the definition default.

### Compaction window

`compactionWindow` is a creation default, including the user's first send from
the agent picker. A `session_spawn` row overrides it, even when the row is
higher. With neither, the provider default applies. Direct spawns take the
current definition; proposals seal the default on the card. Resume does not
reapply it. A scheduled session applies that default once during its start. An
interrupted start never applies it again.

The definition uses the user's range, so Claude clamps a 50,000-token default up
to 100,000. An empty range drops the default with a note. Each listed model's
preview reports its clamped value. pi previews assume pi's default reserve;
creation checks the actual settings, never raises the preview's numeric value,
and may set a value where the estimate found no range. The result and inspector
explain any difference. See [Compaction window](compaction-window.md).

Adding, changing or removing this field through `agent_create` or `agent_edit`
requires the `agentDefinition` card, with before/after and per-model estimates.
A save failure after creation leaves an idle session, names its id and sends no
opening prompt.

## Model and effort

`model` is one model or a list of them (`model: [sol, opus]`). The list is the
set of runtimes the user approved for this definition: a spawn may pick any
listed model without asking, and the first is the one it runs on when the caller
names none, subject to the spawn-time account-health fallback below. A model
listed twice, by the same spec in another case or by two specs that resolve to
the same connected model, is refused.

Each entry takes:

1. An exact model id from a connected account (`gpt-6-luna`). This pins a
   version. When two providers offer the same id, `provider/id`
   (`openai-codex/gpt-6-luna`, or a pin such as `claude-sdk/claude-opus-5-5`)
   names one of them.
2. A Claude family alias: `opus`, `sonnet`, `haiku`, `fable`, `mythos`. With the
   Claude integration enabled these are the Claude SDK's own model ids, so
   `opus` follows the newest Opus the session's account lists; without it, an
   alias is matched like any short name (rule 3) and can be ambiguous. A
   concrete Claude id (`claude-fable-5-1`) pins a version: it resolves to its
   alias only while it is one of that alias's candidates and some enabled
   account runs it (`pinnedModelIdsFor` in `harnesses/models.ts`), and is
   refused otherwise, never carried along to a newer one. A pinned session runs
   only on an account that lists its pin; an account whose listing is unknown
   runs a candidate pin of the same alias, or the session's own stored older pin
   of that family, but never a `mythos` pin (`docs/agent-harnesses.md` models
   port).
3. A short name (`luna`) that matches exactly one model id from the connected
   accounts on a whole hyphen-separated token. More than one match, or none, is
   a validation error, never a guess.

The resolved model decides the provider and therefore the harness, so one
definition can run on Claude and on pi. `effort` is fitted to the levels each
model supports (`clampThinkingLevelForModel`, which tries the next level up
before the next one down), as spawn already does for thinking hints. A
definition without `effort` runs at `medium` (`AGENT_DEFAULT_EFFORT`), fitted
the same way. The card shows the level per model, and approval checks it like an
explicit one (`checkAgentRuntime`).

Validation at write time checks that every listed model resolves against the
accounts connected right now. A spawn resolves them again and needs only the one
it runs on (`checkModel: "each"`). Direct automatic fallback may use disabled
accounts to identify known models, never to authorize a start. A model that
stopped resolving because its account was removed refuses with the reason. There
is no fallback to another model for a resolution failure: an unavailable default
refuses and names the listed models that can run, and the caller picks one
explicitly. A default that still resolves but has no enabled account in scope,
or whose router pick is `no-eligible-account` because every enabled account in
scope is benched, unhealthy or cannot offer the runtime, may instead use the
next listed model with an eligible account. Alternatives are tried in definition
order, skipping unresolved models and degraded picks. `requiresEnterprise`
constrains every pick, so a healthy personal account never makes an
enterprise-only alternative available.

An explicit spawn-row `modelId` never falls back, even when its accounts are
benched. A caller-selected account also stays exact. If no listed alternative
has an eligible account, the original router's degraded default remains the
choice, preserving its existing best-effort start policy. Without a default
account or an eligible alternative, the spawn refuses. A missing or unresolvable
default and a provider/model lookup failure still refuse, rather than trigger
health fallback.

The spawn result, `operation: "agents"` and the session inspector report the
model actually selected and the reason for any substitution. The frozen
session-agent record stores `modelFallbackReason` beside that runtime. A reason
can include the selected account's bench reset time, in UTC; it does not claim
that every account resets at that time. Health is read again immediately before
creation. This is only a spawn-time model choice. A running session changes
engine only by a runtime switch, which is never automatic: the user chooses it,
or a coordinator within the listed models or with approval
(`docs/session-runtime-switching.md`). Only direct `session_spawn` and that
tool's `agents` preview opt into health fallback. Browser agent listings and
first sends retain their default-model policy, so temporary benches do not
silently change the new-session prefill.

### The account

A definition never names an account. `accountFor` in `agents/agentSpawn.ts`
calls `pickAccount` at the chosen listed model and its effective effort, without
preferring the proposer's account. Both structural validation and the late
creation read use that policy. The model and effort never change to suit an
account. A selected account that does not offer the model refuses the spawn.

The sender's enterprise requirement is captured before library or structural
awaits; a row's own `requiresEnterprise: true` adds to it. It constrains both
picks and is persisted on the child. A personal account is refused, never
substituted, and no enabled enterprise account means no spawn. Explicit approved
peer runtimes still use their named accounts; see
[Account routing](account-routing.md).

## Tools

`tools.deny` lists tools the spawned session must not have. It narrows the
persona's normal toolset and can never add to it. Entries are:

- **App tools** by their unprefixed name (`worktree_push`, not
  `mcp__pa__worktree_push`). They leave the session's toolset entirely
  (`withoutDeniedTools` in `agents/sessionAgent.ts`): Claude's session tool
  server neither lists nor serves them (`claudeSdk/toolServer.ts`), and pi never
  registers them (`piSdk/options.ts`), nor can its `find_tools` find or load
  them. pi also excludes the name itself, so a pi built-in or extension tool of
  the same name (`ls`) stays off whatever the repository's pi settings enable.
- **Native capabilities** by harness-neutral names: `bash`, `edit`, `write`, for
  the `developer` persona (an `assistant` has none). Claude drops them from
  `tools:` and therefore lists them in `disallowedTools` (`bash` → `Bash` and
  `Monitor`, which runs commands too; `edit` → `Edit`, `MultiEdit`,
  `NotebookEdit`; `write` → `Write`). pi excludes its built-ins of the same
  names. `bash` stands for command execution as a whole, so in pi it also
  excludes `powershell` and drops the background `bash` and `monitor` tools.
  Reading stays available to every agent.

An entry naming a tool the persona does not have, or no tool at all, is a
validation error. A typo would otherwise silently leave a tool enabled. Names
are at most 64 characters, and a refusal quotes a few unknown ones plus a count.
`session_send_prompt` cannot be denied: a spawned agent reports back with it,
and its coordinator, which has no watchdog, would otherwise wait on silence.

Removing a deny entry gives back a tool the persona has anyway, so it is not an
escalation. Approvals, Plan mode, and every other gate apply to the spawned
session exactly as they apply to any session of that persona. That includes
"Approve for session" grants its spawn ancestors passed down to the sessions
they start, which cover its cards unless it was spawned with
`inheritGrants: false` ([approvals.md](approvals.md#inherited-grants)).

`inheritGrants` is that spawn choice's default for this agent. The precedence is
row, then definition, then inherit: an explicit `inheritGrants` on the
`session_spawn` row always wins, even `true` over a definition's `false`. A
direct spawn takes the value from the definition read the session is created
from (the second read below). A propose card fixes it at proposal and shows it
("Won't inherit your approvals"); approval executes what the card showed, even
if the definition changed meanwhile. The value is not frozen in `session_agent`:
it only decides the spawn edge. Set it to `false` for roles that should ask for
everything themselves, such as reviewers, verifiers and explorers.

## Authoring tools

The `agent_*` tools are the shared library tool factory
(`tools/library/libraryTools.ts`) with the agent kind's spec
(`tools/agents/agentLibraryTools.ts`): `agent_list`, `agent_get`,
`agent_read_file`, `agent_create`, `agent_edit`, `agent_manage_files`,
`agent_rename`, `agent_delete`, `agent_history`, `agent_diff`. They are one
deferred catalog group (`agents`) for the `assistant`, `personal-assistant`,
`developer`, and `workshop` personas. Reads are `sideEffects: "none"` and
mutations `"local"`, so Plan mode exposes only the reads. Every mutation needs a
reason, may name a Task, and is one commit with `Agent-*` provenance trailers.
Every library tool, `skill_*` included, checks its arguments against the schema
it declares before doing anything (`withCheckedArguments` in
`tools/library/libraryTools.ts`): not every adapter enforces the schema, and a
wrong shape is refused rather than coerced into the file.

`agent_create` takes the definition as fields (`persona`, `models`, `effort`,
`peerTurns`, `compactionWindow`, `denyTools`, `skills`, `inheritGrants`, `body`)
and renders `AGENT.md` deterministically (`formatAgentManifest`): one model as a
plain value, several as a list. Before anything reaches the user, the definition
must satisfy the content rule and the runtime check (`agents/agentRuntime.ts`):
every model resolves against the enabled accounts, the denied tools are the
persona's own or native, the skills are valid library skills.

### Runtime and creation-default changes need approval

The Settings roster of approved peer runtimes exists so the user controls what
spawned sessions cost. A definition that names its own model moves that control
into the file. A hand edit is the user's own choice. An agent-tool mutation that
sets what a definition runs as or on therefore goes through an `agentDefinition`
approval card (`docs/approvals.md`). The persona counts: it decides the tools,
and a developer has native Bash, Edit and Write an assistant does not. The
session grant for these cards is labelled to say so. A create or edit stopped
before its card exists leaves none, so no grant can execute it later.

- **Create** always sets a model, so every `agent_create` is a card. It shows
  the persona, the models as written, the connected model each resolved to with
  the effort it runs at (`resolvedModels`, the default first), the effort as
  written, and the complete `AGENT.md`. Nothing is written until approval; the
  executor checks the runtime again and creates the entry.
- **Edit** is previewed first (`previewEntryEdit`). When the result changes
  `persona`, the listed models (their order included: the first is the default)
  or `effort`, `peer-turns` or `compactionWindow`, it is a card showing before
  and after, and the executor applies the same edits only if every model still
  resolves to what the card showed, at the effort the card showed, and the
  locked result is byte-for-byte the `AGENT.md` the card showed, so a hand edit
  made while the card waited refuses rather than being carried along. An edit
  may never change the declared name: the card names its target by it. Any other
  edit commits directly; inside the locked write it is judged again
  (`editEntrySource`'s `check`), and the file must still hold the bytes that
  were judged when the write starts: persona, models, effort, peer-turn cap and
  compaction window must still be unchanged, and the denied tools and skills
  must still exist. An `inheritGrants` edit commits directly too: a spawn row
  can set the same thing, and only grants the user passed down can reach the
  session either way. Every locked agent edit, approved or direct, also re-reads
  the file after its check and refuses if a hand edit landed meanwhile, leaving
  that edit in place. A direct edit does not re-resolve the model, so a
  definition whose account went away can still have its instructions fixed.
- Rename, delete and supporting files never change what a definition runs on and
  commit directly; `AGENT.md` itself is refused by `agent_manage_files` under
  any case, since a case-insensitive filesystem opens `agent.md` as the
  manifest.

## Spawning by name

`session_spawn` has:

- `operation: "agents"`, read-only and available in Plan: every definition with
  its description, persona, and the model, effort and account it would run on
  now. A definition that cannot be spawned is listed with the reason, so a
  caller knows why one it was told about cannot be used. One whose default model
  cannot run still lists the other models that resolve, to name as `modelId`
  (their accounts are checked only when one is named); the agents topic carries
  them as `models` beside the `problem`, the failed default marked with its
  reason. The answer is bounded like `agent_list` (200 rows, the true total
  stated), with descriptions and reasons cut at 300 characters; a definition
  left out can still be spawned by name. Spawning an invalid one is refused with
  at most three of its distinct problems and how many more there are
  (`notFoundReason`).
- An `agent` field on a `spawn` row, naming a definition. The row then takes no
  `profileId` and no `agentType`; stating either is refused. Persona and effort
  come from the definition, the model is the listed one `modelId` names (by its
  spec, its `provider/id`, its id or its pinned version; ambiguous names are
  refused) or else the first, and the account comes from the account function. A
  model the definition does not list, `provider` and `thinkingLevel` are refused
  with a pointer to `propose`. `worktreeId` is still required for a `developer`
  definition. `title` and `prompt` stay required: the prompt is the target and
  the task, the definition is the role.
- An `agent` field on a `propose` row, also without `agentType`. The card shows
  the role beside the persona and starts from the definition's default runtime
  unless the row hints another; the user picks any runtime there. Approval reads
  the definition again (`approvedAgentOf` in `sessionSpawn.ts`) and refuses,
  leaving the card pending, when it is gone, cannot run, or now has another
  persona. The session runs the role on exactly the approved runtime, with the
  grant inheritance the card showed.

The opening prompt still carries the coordinator's session id and the
instruction to report back, as for any spawn.

A spawn reads the definition twice (`resolveAgentSpawn` in
`agents/agentSpawn.ts`). The first read, with every row's structural check,
turns an unknown, invalid or unrunnable definition into a tool error with
nothing created. The second runs immediately before the row's session is
created, like a roster row's late resolution: a definition edited in between
runs as edited, one that stopped resolving fails that row, and one whose persona
changed fails it too, since the row was checked for the old persona. A pi row
looks its model up after that read, so the definition is read once more after
the lookup and the row fails unless it is byte-for-byte the one resolved
(`assertAgentUnchanged`). A card-approved row reads its role only after the
lookup.

### What a spawn freezes

The second read is frozen in the insert-only `session_agent` table (migration
`0079_session_agent.sql`): name, the `AGENT.md` git blob id (of the bytes on
disk, in the library repository's own object format, SHA-1 or SHA-256), persona,
provider, model, the concrete version a definition pinned (`claude-opus-5-5`
rather than `opus`), effective effort, the models the definition lists
(`listedModels`, the choices a runtime resolved for at spawn), who chose that
runtime (`runtimeSource`: `definition` for a listed model, `approval` for a
proposal card; a row stored before this existed reads as `definition`), deny
list, the definition's own skills, and the body text. A card-approved runtime
carries no pin: it follows normal session model rules. Like `session_skills`,
the first insert wins for the session's life, a fork copies the parent's row,
and resumes read the row rather than the library. Editing or deleting a
definition affects new spawns only. A row that does not parse fails closed: the
session refuses to run rather than run without its role and its denied tools.

The session runs the model it was spawned on, never one a harness picks:

- A Claude query of a pinned definition runs the pinned version while the
  session is on the definition's alias, however the alias is mapped later
  (`claudeQueryModel` in `claudeSdk/options.ts`, which also picks the model a
  retained process switches to). Every query open resolves it on the session's
  current account (`harnesses/claudeModelResolution.ts`): an account that does
  not run the pin refuses the turn as local policy rather than run another
  version, and Automatic, moves and switches pick only accounts that run it. A
  model the user switched the session to runs as usual, resolved the same way
  per account.
- pi restores a session's model from its messages. An agent session without any
  (a fork before the first prompt, a spawn reopened before it ran) starts on its
  branch's last selected model, else the frozen one, and refuses when the
  account no longer offers it. One whose model pi cannot restore refuses to
  resume rather than fall back to another (`piSdk/piStore.ts`).

### Switching a child

An owning coordinator may switch its still-owned direct child with
`session_control` `set_runtime` (`session-runtime-switching.md` "Coordinator
switching"). For a child spawned from a definition, a model in its frozen
`listedModels` and any effort are set at once; any other model needs a
`sessionRuntime` approval card. A frozen row without the list is read as listing
only its own model, so it never switches more freely than the definition
allowed. A child without a definition has nothing to vouch for a switch: any
model or effort change needs the card. An account alone keeps the older
same-kind move rule and is set at once for any owned child.

### How the definition reaches the model

- The body is one more system-prompt layer, `## Agent definition: <name>`,
  appended after the persona's layers on both harnesses (`agentPromptLayer`). It
  survives compaction and the coordinator cannot paraphrase it away, which it
  could if the body travelled in the opening prompt. It ends by naming the
  denied tools, since the persona's own layers may still mention them.
- The deny list removes tools as described in "Tools".
- `skills` joins the globally enabled skills in the session's frozen skill list
  (`sessionSkillPreset`), so the skills runtime mounts them through the existing
  path.

The session inspector's Agent section shows the frozen name, model, effort, who
chose the runtime, denied tools, skills and blob id; the name opens the
definition on the Agents page (`/settings/agents?entry=<name>`), as the library
holds it now.

## Shared library core

Agents are the second Git-backed library, and they are not a copy of the first.
The kind-neutral parts of the skills library are one core that takes a
`LibraryKind` ([Task-781](pa://task/781), implemented):

| Module                                            | Owns                                                                          |
| ------------------------------------------------- | ----------------------------------------------------------------------------- |
| `library/libraryKind.ts`                          | The descriptor: nouns, manifest file, trailer prefix, manifest rule, publish. |
| `library/libraryStore.ts`                         | Bootstrap, clean-tree refusal, locked commit with provenance, history, diff.  |
| `library/entrySource.ts`                          | Anchored no-follow access to an entry's files.                                |
| `library/libraryScanner.ts`                       | Scan and diagnostics, with the manifest rule supplied by the kind.            |
| `library/entryManifest.ts`                        | The shared `name` + `description` rule, formatting, declared-name rewrite.    |
| `library/libraryAuthoring.ts`                     | Create, edit, rename, delete, manage files, post-write scan check.            |
| `library/entryFiles.ts`, `library/entryDetail.ts` | Bounded file tree and reads, one entry by declared name.                      |
| `tools/library/libraryTools.ts`                   | The tool factory that builds a kind's `<prefix>_*` group.                     |
| `app/shared/library.ts`                           | Kind-neutral summary, diagnostic, file-tree and detail wire types.            |

A kind supplies its descriptor, its manifest rule (built from the shared one),
how a create renders its manifest, and the consequences its rename and delete
tools report. Skills are `skills/skillLibrary.ts` (descriptor, store, topic),
`skills/createSkill.ts` and `tools/skills/skillLibraryTools.ts` (the factory
spec). The `skill_*` tools the factory builds are byte-identical to the
hand-written ones they replaced: names, labels, descriptions and parameter
schemas.

These stay skills-only: the global on/off map, session freezing
(`sessionSkills.ts`), the runtime materializer, and invocation tracking. Agents
have their own freeze (above) and no on/off map: a definition the user does not
want is deleted or renamed. The browser reads are per library too: one topic and
list message (`library/libraryPublish.ts`), one HTTP surface
(`library/libraryHttp.ts`) and one settings page (`LibrarySettingsSection`)
serve both (see "UI").

The core's wire and message vocabulary is kind-neutral where a kind name would
be wrong for another kind: the file-level diagnostic codes are
`missing-manifest`, `unreadable-manifest` and `symlinked-source`, a detail read
answers `kind: "entry"`, and a removal moves its tree aside as
`.pa-removing-<uuid>`. Every message the core builds that names the kind
(`skill`, `skills repository`, `Skill-*` trailers) comes from the descriptor, so
those are unchanged for skills. The low-level filesystem errors in
`entrySource.ts` have no kind and say `library` instead
(`symlinked library source`); they reach an agent only embedded in a write or
edit refusal.

A kind with fields beyond `name` and `description` builds its rule with
`parseManifestWith`, which runs the shared checks and hands the kind the same
frontmatter mapping and issue list. `LibraryKind<M>` types that manifest for
code holding the concrete kind; the store and the core see only the base
`LibraryKind`, so kind-specific code (agent spawning) uses its own kind
directly. `library/libraryKind.test.ts` proves the core with a fixture kind
(`WIDGET.md`, `Widget-*` trailers) that is not a skill.

`parseManifest` judges content only: the core may hand it a body clipped to its
own read bounds. A kind that bounds its manifest's size sets `maxManifestBytes`,
and the core enforces that from the file's real size at every scan, detail read,
source read, edit, rename and create, and when the manifest is read as a file,
reporting `manifest-too-large`. Skills set none and keep their large bodies. A
rule may read the body only when `maxManifestBytes` is within the core's
smallest read bound (256 KiB), so every path hands it the whole file; otherwise
it depends on the frontmatter alone.

The test for "shared enough": adding a third library kind needs a manifest rule,
a kind descriptor, a create renderer, and nothing else.

## UI

Settings → Agents (`/settings/agents`) is the shared library page
(`LibrarySettingsSection`), the one Settings → Skills uses: the list, the
folders that need a fix with their reason, one entry's files, and its recent
commits. Each row adds what the definition would run on right now (persona,
default model, pinned version, effort, and the other listed models), or why it
cannot start. Nothing on the page writes; definitions change through the
`agent_*` tools or by hand.

Both pages read through the same server pieces, one per library:

- **Topic.** `skills` and `agents` each answer a subscribe with one
  `libraryList` message (`library/libraryPublish.ts`). The agents list also
  carries `agentRuntimes`, each definition's default runtime with every listed
  model (`models`), or its problem (`agents/agentLibraryList.ts`), and is
  republished after every agent mutation and every refused agent first send. A
  skill change does not republish it, so a definition that names a skill just
  deleted or renamed shows as runnable until the next subscribe or refusal.
- **HTTP.** `/api/<library>/detail`, `/file` and `/history`
  (`library/libraryHttp.ts`).

The new-session page has one "Agent" row (`NewSessionQuickStart`): the plain
personas, then the definitions. To the user both answer who runs the session; a
definition adds its role on top of its persona. The definitions' part of the row
reserves its place while the first read is out, keeps its pills with an
indicator through a rescan, says a failed read in place, and adds nothing for an
empty library. A persona pill is selected only while no definition is.

Picking a definition stages its persona and pre-fills its first listed model
that resolves and that an enabled account can run, at its effort (`agentPrefill`
in `lib/stagedSession.ts`), on an account of that model's provider. A definition
with no such model is not offered, with its reason below the row; the accounts
must be read first. After that the model, effort and account pickers are free:
the pick lives on the staged session record, and a model, effort, account or
Build/Plan pick keeps it, since what the user picks to run a role is their
approval. Picking a persona pill (or the composer's persona picker) leaves the
role, as do clicking the picked definition again, a fresh start and leaving the
page; staging a worktree for the same persona keeps it. Picking a definition
sets the persona exactly as the persona pills do: an `assistant` one keeps a
staged worktree, and a `developer` one needs a worktree before the composer
sends. A first send retried after a failure, from the composer or a Retry
button, runs what the pickers show then: engine, persona, account and its
enterprise requirement, model, effort and agent (`reissuedFirstSend`), on the
draft's own session id. A comment-review draft offers no definitions: its
handoff creates the session without a first send. The definitions and the pick
belong to `/sessions/create`, where the `agents` topic is held; the Sessions
list route shows the draft without them, so a pick is dropped there. Every fresh
draft (a new session, one for a Task, project, file or worktree, a pull request
or review, or a document's comments sent to a new session) also retires a first
send held for retry.

On that page the pick follows the agents list
(`hooks/useStagedAgentReconcile.ts`), and never undoes what leaving the page
spent: a definition that is gone, broken beyond its models, or now runs as
another persona is dropped. Its runtime is never restaged: what the pickers show
is what the first send runs. A persona is never switched under the user: it
decides which worktree the draft needs, and a draft whose first send is held for
retry offers no persona or worktree picker. The account a definition suggests
does not turn Automatic into a pin. A compatible explicit account stays picked;
staging a definition on another provider clears that incompatible pin to
Automatic. Fresh drafts reset account intent, and no account choice is saved as
a default. Missing, disabled or demoted explicit accounts remain selected and
are refused rather than replaced. A staged definition skips the composer's model
checks, since its pre-filled model may be one Settings → Models hides from the
pickers; the server checks it against the account.

The first send carries `agent` with the runtime the pickers show. The server
(`harnesses/firstSend.ts`) reads the definition for its role and freezes it on
exactly that runtime (`resolveAgentOnRuntime` in `agents/agentSpawn.ts`): a
listed model at the definition's effort freezes as `runtimeSource: definition`
with its pin, any other runtime as `runtimeSource: user` without one. The
account must offer the model. A send naming no runtime runs the definition's
default, resolved before Automatic picks an account. The role is read again
right before the session is created (a worktree provisioned first can take
seconds), so a hand edit then is what it freezes. A Claude send names its own
id, and an agent only ever starts a NEW session (`SessionAgentConflictError`):
an existing one would keep its own runtime and account whatever the send names.
The one reuse is finishing a creation that failed after writing its agent row,
and only with byte-for-byte that definition and runtime; a plain creation may
not take such an id over either. A persona or engine that no longer matches the
definition refuses the send, republishing the agents list so the draft follows
it: after a persona change the agent is no longer picked and the next send is a
plain session of the draft's persona. `appAudit.test.ts` holds `App` to the
fresh-draft and re-issue helpers.

## Out of scope

- **Workflow roles.** The code-delivery recipe could later fill a role from a
  definition. `docs/agent-workflows.md` lists declarative definitions as
  deferred, and this design does not change that.
- **Repository-local definitions** such as `.pandeck/agents/`. The user-owned
  library comes first.
- **Allow lists and widening.** A definition only ever removes tools.
