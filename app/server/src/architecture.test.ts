/**
 * Architecture guardrails for the normalized session runtime prompt path and
 * the harness/tool import boundaries.
 *
 * The app-level prompt path should converge on:
 *   app code -> runtime prompt facade/view -> SessionRuntime -> LiveRuntimeSession -> adapter -> raw engine prompt
 *
 * Direct engine prompts are forbidden outside adapter bridges. Adapter
 * construction stays hidden behind factory functions, and app code reaches
 * SessionRuntime.prompt only through the runtime prompt facade.
 *
 * Import boundaries: the pi SDK is owned by `piSdk/` and the Claude Agent SDK
 * by `claudeSdk/`; the harness-neutral tool layer (`mcp/`, `tools/`) must
 * import neither — pi runs tools through its direct adapter, Claude by mounting
 * the session tool server. `@earendil-works/pi-mcp` is the one exception: a
 * standalone MCP client with no pi dependencies, used by both harnesses.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "vitest";

const SRC_ROOT = dirname(fileURLToPath(import.meta.url));

const ENGINE_PROMPT_BRIDGE_FILES = new Set([
  "session/adapters/claudeSdk.ts",
  "session/adapters/pi.ts",
]);

const ADAPTER_CONSTRUCTION_FILES = new Set([
  "session/adapters/claudeSdk.ts",
  "session/adapters/pi.ts",
]);

const RUNTIME_PROMPT_BRIDGE_FILES = new Set(["session/runtimePrompt.ts"]);

/**
 * A pi SDK import. `pi-mcp` is excluded: it is a standalone MCP client with no
 * pi dependencies, so the harness-neutral proxied-server layer may use it.
 */
const PI_SDK_IMPORT = /from\s+"@earendil-works\/(?!pi-mcp")/;

/** A path INTO one of the two provider folders, at any depth. */
const PROVIDER_FOLDER_SPECIFIER = /(?:^|\/)(?:claudeSdk|piSdk)\//;

/**
 * Every module specifier in `source`, whatever import form carries it: a
 * static or type-only import and a re-export all read `from "x"`, a dynamic
 * one reads `import("x")`, and a side-effect one is a bare `import "x"`.
 *
 * Extraction and detection live together deliberately. Splitting them is what
 * let a gap hide: a test that starts from an already-extracted specifier
 * cannot see an import form the extractor never matched.
 */
const IMPORT_SPECIFIER_PATTERNS = [
  /\bfrom\s*["']([^"']+)["']/g,
  /\bimport\s*\(\s*["']([^"']+)["']/g,
  /\bimport\s+["']([^"']+)["']/g,
];

function providerFolderImports(source: string): string[] {
  const found: string[] = [];
  for (const pattern of IMPORT_SPECIFIER_PATTERNS)
    for (const match of source.matchAll(pattern)) {
      const specifier = match[1] ?? "";
      if (PROVIDER_FOLDER_SPECIFIER.test(specifier)) found.push(specifier);
    }
  return found;
}

const ADAPTER_FACTORY_FILES = new Set([
  "claudeSdk/ClaudeSdkSession.ts",
  "piSdk/PiLiveSession.ts",
  "session/adapters/claudeSdk.ts",
  "session/adapters/pi.ts",
]);

test("harness SDK imports stay inside their harness folders", () => {
  const piViolations: string[] = [];
  const claudeViolations: string[] = [];
  const toolLayerViolations: string[] = [];
  const providerFolderViolations: string[] = [];

  for (const file of sourceFiles(SRC_ROOT)) {
    const rel = relative(SRC_ROOT, file);
    const source = readFileSync(file, "utf8");

    // The pi SDK is only imported under piSdk/ (session lifecycle, options,
    // models, one-shot runs, and the AgentTool→pi adapter live there).
    if (!rel.startsWith("piSdk/") && PI_SDK_IMPORT.test(source)) {
      piViolations.push(`${rel}: import the pi SDK only under piSdk/`);
    }

    // The Claude Agent SDK is only imported under claudeSdk/.
    if (
      !rel.startsWith("claudeSdk/") &&
      /from\s+"@anthropic-ai\/claude-agent-sdk"/.test(source)
    ) {
      claudeViolations.push(
        `${rel}: import the Claude Agent SDK only under claudeSdk/`,
      );
    }

    // The harness-neutral tool layer must not depend on either agent SDK.
    // `backgroundWork/` is the same kind of boundary: it governs background work
    // for BOTH harnesses through narrow backend ports, so it may not learn what
    // a Claude Query or a pi AgentSession is.
    if (
      (rel.startsWith("mcp/") ||
        rel.startsWith("tools/") ||
        rel.startsWith("backgroundWork/")) &&
      (PI_SDK_IMPORT.test(source) ||
        /from\s+"@anthropic-ai\/claude-agent-sdk/.test(source))
    ) {
      toolLayerViolations.push(
        `${rel}: mcp/, tools/ and backgroundWork/ are harness-neutral — no pi or Claude SDK imports`,
      );
    }

    // Neutrality is about the provider FOLDERS too, not just the two SDK
    // packages: `backgroundWork/` reaches a backend through the ports in
    // `backends.ts`, so importing `claudeSdk/` or `piSdk/` would defeat the
    // boundary while importing neither package. Without this the SDK check
    // above is a no-op here, since the global rules already forbid those two
    // packages everywhere outside their own folders.
    if (rel.startsWith("backgroundWork/"))
      for (const specifier of providerFolderImports(source))
        providerFolderViolations.push(
          `${rel}: backgroundWork/ must not import ${specifier} — go through backends.ts`,
        );
  }

  assert.deepEqual(piViolations, [], "pi SDK imports must stay inside piSdk/");
  assert.deepEqual(
    claudeViolations,
    [],
    "Claude Agent SDK imports must stay inside claudeSdk/",
  );
  assert.deepEqual(
    toolLayerViolations,
    [],
    "the tool and background-work layers must stay harness-neutral",
  );
  assert.deepEqual(
    providerFolderViolations,
    [],
    "backgroundWork/ must not reach into claudeSdk/ or piSdk/",
  );
});

test("the background-work provider-folder guard rejects every import form", () => {
  // The scan above is a regression check that passes while nothing violates
  // it, which is exactly when a broken guard looks healthy — so the helper is
  // exercised on real SOURCE here, not on an already-extracted specifier. That
  // distinction matters: an EXTRACTOR gap (a dynamic or bare import the regex
  // never sees) is invisible to a test that starts from a specifier.
  for (const source of [
    `import { ClaudeSdkSession } from "../claudeSdk/ClaudeSdkSession.ts";`,
    `import type { PiSession } from "../piSdk/PiLiveSession.ts";`,
    `export { runQuery } from "../claudeSdk/query.ts";`,
    `export * from "../piSdk/index.ts";`,
    `const mod = await import("../piSdk/oneShot.ts");`,
    `void import("../claudeSdk/oneShot.ts");`,
    `import "../piSdk/register.ts";`,
    `import x from "../../server/src/claudeSdk/query.ts";`,
  ])
    assert.notDeepEqual(
      providerFolderImports(source),
      [],
      `must be rejected: ${source}`,
    );

  for (const source of [
    `import { backgroundWorkStore } from "../db/backgroundWorkStore.ts";`,
    `import type { Harness } from "@assistant/shared";`,
    `const mod = await import("./backends.ts");`,
    `import "node:crypto";`,
    // A folder NAMED in prose is not an import of it; this file's own doc
    // comments and the reference docs mention both folders constantly.
    `// see claudeSdk/ClaudeSdkSession.ts and piSdk/PiLiveSession.ts`,
    // A different folder that merely ends in the same letters.
    `import { thing } from "../notClaudeSdkish/thing.ts";`,
  ])
    assert.deepEqual(
      providerFolderImports(source),
      [],
      `must be allowed: ${source}`,
    );
});

test("pi provider-native background tools use the shared native-tool capability predicate", () => {
  const source = readFileSync(join(SRC_ROOT, "piSdk/piEngineHost.ts"), "utf8");
  assert.match(
    source,
    /hasNativeTools\(kind\)[\s\S]{0,120}createPiBackgroundTools/,
  );
  assert.doesNotMatch(
    source,
    /kind\s*===\s*["'](?:workshop|developer)["'][\s\S]{0,120}createPiBackgroundTools/,
  );
});

test("runtime prompt architecture boundaries do not gain new bypasses", () => {
  const directEnginePromptCalls: string[] = [];
  const adapterConstructionViolations: string[] = [];
  const runtimePromptViolations: string[] = [];
  const adapterFactoryViolations: string[] = [];

  for (const file of sourceFiles(SRC_ROOT)) {
    const rel = relative(SRC_ROOT, file);
    const lines = readFileSync(file, "utf8").split(/\r?\n/);

    lines.forEach((line, index) => {
      const trimmed = line.trim();
      if (!trimmed) return;

      if (
        !ENGINE_PROMPT_BRIDGE_FILES.has(rel) &&
        /\b(?:live|sdk|driver)\.prompt\s*\(/.test(line)
      ) {
        directEnginePromptCalls.push(`${rel}:${trimmed}`);
      }

      if (
        !ADAPTER_CONSTRUCTION_FILES.has(rel) &&
        /\bnew\s+(?:PiAdapter|ClaudeSdkAdapter)\s*\(/.test(line)
      ) {
        adapterConstructionViolations.push(
          `${rel}:${index + 1}: construct adapters only in the runtime attachment layer`,
        );
      }

      if (
        !RUNTIME_PROMPT_BRIDGE_FILES.has(rel) &&
        /\b(?:sessionRuntime|runtime)\.prompt\s*\(/.test(line)
      ) {
        runtimePromptViolations.push(
          `${rel}:${index + 1}: call runtime prompts through the runtime prompt facade/view`,
        );
      }

      if (
        !ADAPTER_FACTORY_FILES.has(rel) &&
        /\b(?:createPiAdapter|createClaudeSdkAdapter)\b/.test(line)
      ) {
        adapterFactoryViolations.push(
          `${rel}:${index + 1}: adapter factories are only for engine-owned createRuntimeAdapter methods`,
        );
      }
    });
  }

  assert.deepEqual(
    directEnginePromptCalls.sort(),
    [],
    "direct engine prompts must stay behind adapter bridges",
  );
  assert.deepEqual(
    adapterConstructionViolations,
    [],
    "adapter constructors must stay hidden behind runtime attachment/factory code",
  );
  assert.deepEqual(
    runtimePromptViolations,
    [],
    "app code should not call SessionRuntime.prompt directly",
  );
  assert.deepEqual(
    adapterFactoryViolations,
    [],
    "adapter factories must stay hidden behind engine-owned createRuntimeAdapter methods",
  );
});

/** Every module and package `entry` reaches through value imports. */
function staticReach(entry: string): { modules: string[]; packages: string[] } {
  const VALUE_IMPORT =
    /^\s*(?:import|export)\s+(?!type\b)(?:[^;]*?\s+from\s+)?["']([^"']+)["']/gms;
  const seen = new Set<string>();
  const packages = new Set<string>();
  const queue = [join(SRC_ROOT, entry)];
  while (queue.length) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    for (const match of readFileSync(file, "utf8").matchAll(VALUE_IMPORT)) {
      const specifier = match[1] ?? "";
      if (specifier.startsWith(".")) queue.push(join(dirname(file), specifier));
      else packages.add(specifier);
    }
  }
  return {
    modules: [...seen].map((file) => relative(SRC_ROOT, file)),
    packages: [...packages],
  };
}

function engineLoads(reach: { modules: string[]; packages: string[] }) {
  return [
    // piSdk/models.ts loads the pi SDK at import time.
    ...reach.modules.filter((rel) => rel === "piSdk/models.ts"),
    ...reach.packages.filter(
      (name) =>
        (name.startsWith("@earendil-works/") &&
          name !== "@earendil-works/pi-mcp") ||
        name === "@anthropic-ai/claude-agent-sdk",
    ),
  ];
}

/**
 * Helper runs are reached from tool modules and most of the server, so the
 * entry point must not load the pi SDK (~0.75s) before a pi run needs it:
 * `piSdk/oneShot.ts` loads it on first use (`docs/agent-harnesses.md`).
 */
test("runOneShot loads no engine SDK until a run needs it", () => {
  const reach = staticReach("harnesses/oneShot.ts");
  assert.ok(
    reach.modules.includes("piSdk/oneShot.ts"),
    "the walk reaches the runner",
  );
  assert.deepEqual(engineLoads(reach), []);
});

/**
 * Session-list rows name a Claude model through the curated list, which must
 * stay cheap: `harnesses/models.ts` reaches pi's registry, this module may not.
 */
test("curated model options load no engine SDK", () => {
  assert.deepEqual(engineLoads(staticReach("harnesses/curatedModels.ts")), []);
});

/**
 * Every Claude query open, retained model change and one-shot resolves its
 * concrete id through the bound resolver (`docs/agent-harnesses.md`), so it
 * may not reach pi's registry through the models port.
 */
test("the bound Claude model resolver loads no engine SDK", () => {
  const reach = staticReach("harnesses/claudeModelResolution.ts");
  assert.ok(
    reach.modules.includes("claudeSdk/modelResolution.ts"),
    "the walk reaches the pure rule",
  );
  assert.deepEqual(engineLoads(reach), []);
});

/**
 * The remembered model refusals (`harnesses/modelUnavailability.ts`) are read
 * by the bound Claude resolver, so the store stays as light as it is.
 */
test("the model-refusal store loads no engine SDK", () => {
  assert.deepEqual(
    engineLoads(staticReach("harnesses/modelUnavailability.ts")),
    [],
  );
});

/**
 * Remembered model refusals clear wholesale only on the user's Refresh
 * (`refreshAllModels`) and an account's completed login or deletion
 * (`accountHealth.ts`), never from a background refresh or a timer
 * (`docs/account-routing.md`, Task-1483 D-2).
 */
test("only the user's Refresh and account health forget model refusals wholesale", () => {
  const STORE_IMPORT =
    /import\s*\{([^}]*)\}\s*from\s*"[./]*(?:harnesses\/)?modelUnavailability\.ts"/g;
  const clearers = (name: string) =>
    sourceFiles(SRC_ROOT)
      .filter((path) =>
        [...readFileSync(path, "utf8").matchAll(STORE_IMPORT)].some((match) =>
          new RegExp(`\\b${name}\\b`).test(match[1] ?? ""),
        ),
      )
      .map((path) => relative(SRC_ROOT, path))
      .sort();
  assert.deepEqual(clearers("clearAll"), ["harnesses/models.ts"]);
  assert.deepEqual(clearers("clearAccount"), ["accountHealth.ts"]);
  assert.deepEqual(clearers("clearListedModels"), [
    "harnesses/claudeAccountModels.ts",
  ]);
});

/**
 * Session creation sits below app code (`docs/agent-harnesses.md`): it reaches
 * the hub's behaviour only through what the hub hands the registry, never by
 * importing `hub.ts` or the connection.
 */
test("session creation, the first send and forks import neither the hub nor the connection", () => {
  for (const entry of [
    "harnesses/create.ts",
    "harnesses/firstSend.ts",
    "harnesses/fork.ts",
  ]) {
    const { modules } = staticReach(entry);
    // The walk must see the engines, or a miss below would prove nothing.
    assert.ok(
      modules.includes("claudeSdk/claudeSdkStore.ts"),
      `${entry} walk never reached the Claude store`,
    );
    assert.ok(!modules.includes("hub.ts"), `${entry} reaches hub.ts`);
    assert.ok(
      !modules.includes("connection.ts"),
      `${entry} reaches connection.ts`,
    );
  }
});

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "dist") continue;
    const path = join(dir, name);
    const stat = statSync(path);
    if (stat.isDirectory()) {
      out.push(...sourceFiles(path));
    } else if (name.endsWith(".ts") && !name.endsWith(".test.ts")) {
      out.push(path);
    }
  }
  return out;
}

test("peer-prompt delivery never steers/interrupts a target or emits an info notice", () => {
  const engine = readFileSync(join(SRC_ROOT, "peerPrompt.ts"), "utf8");
  // Task 88: peer prompts are delivered as fresh turns; never steer/abort a busy
  // target. The one steer is the recipient's USER asking for it from the
  // composer queue (Task 759): `steerPeerPrompt`, reached only from that command.
  const steerStart = engine.indexOf("async function steerPeerPrompt(");
  assert.ok(steerStart >= 0, "steerPeerPrompt exists");
  const steerEnd = engine.indexOf("\n}\n", steerStart);
  const outsideSteer =
    engine.slice(0, steerStart) + engine.slice(steerEnd + "\n}\n".length);
  assert.equal(
    /steer\s*:/.test(outsideSteer),
    false,
    "automatic peer-prompt delivery must not pass steer",
  );
  const callers = engine.match(/\bsteerPeerPrompt\(/g) ?? [];
  assert.equal(
    callers.length,
    2,
    "steerPeerPrompt is declared once and called only by sendQueuedPeerPromptNow",
  );
  const sendNow = engine.slice(
    engine.indexOf("export async function sendQueuedPeerPromptNow("),
    steerStart,
  );
  assert.match(sendNow, /steerPeerPrompt\(/);
  assert.equal(
    /\.abort\s*\(/.test(engine),
    false,
    "peer-prompt delivery must not abort/interrupt a target",
  );
  // Task 104: the engine emits no global notices; state lives on the durable card/thread.
  assert.equal(
    /type\s*:\s*"notice"/.test(engine),
    false,
    "peer-prompt engine must not emit notices",
  );

  // Task 104: the drain-on-open path emits no informational notice either.
  const connection = readFileSync(join(SRC_ROOT, "connection.ts"), "utf8");
  const start = connection.indexOf("private async deliverPendingAgentRelays(");
  assert.ok(start >= 0, "deliverPendingAgentRelays method exists");
  const body = connection.slice(
    start,
    connection.indexOf("\n  private ", start + 1),
  );
  assert.equal(
    /type\s*:\s*"notice"/.test(body),
    false,
    "peer-prompt delivery on session open must not emit a notice",
  );
});

/**
 * State-sync (docs/state-sync.md): for a MIGRATED domain, a mutation travels on
 * the wire only as state events. Tasks is the pilot, so no Task mutation reply
 * and no Task broadcast may carry a full collection — the whole point of the
 * model is that a status toggle stops pushing ~140 KB of list to every browser,
 * and a single well-meaning `list:` rider puts it straight back.
 */
test("Task mutations carry no full-collection payload", () => {
  const sources = sourceFiles(SRC_ROOT).map((path) => ({
    name: relative(SRC_ROOT, path),
    source: readFileSync(path, "utf8"),
  }));

  // The snapshot is built in exactly one place: the `tasks.ts` builder. Its
  // one type-level spelling, `Extract<ServerMessage, …>`, builds nothing.
  assert.deepEqual(
    sources.flatMap(({ name, source }) =>
      [
        ...source.matchAll(
          /(?<!Extract<ServerMessage,\s*\{\s*)type:\s*"taskList"/g,
        ),
      ].map(() => name),
    ),
    ["tasks.ts"],
    "`taskList` is the subscribe/read answer only; mutations answer with events",
  );
  // And the builder answers only a subscribe or a read: the kernel's snapshot
  // and the connection's `listTasks` answer. Any other caller — the hub, the
  // kernel wiring, a new module — would be a list riding a mutation.
  const calls = sources.flatMap(({ name, source }) =>
    [...source.matchAll(/(?<!function )\btaskListMessage\(/g)].map((match) => ({
      name,
      source,
      at: match.index,
    })),
  );
  const within = (source: string, at: number, from: string, to: string) =>
    source.indexOf(from) >= 0 &&
    source.indexOf(from) < at &&
    at < source.indexOf(to, source.indexOf(from));
  assert.deepEqual(
    calls
      .map(({ name, source, at }) =>
        name === "tasks.ts"
          ? within(source, at, "export const taskStateTopic", "satisfies")
            ? "snapshot"
            : `tasks.ts@${at}`
          : name === "connection.ts"
            ? within(source, at, "private onListTasks(", "private onSaveTask(")
              ? "onListTasks"
              : `connection.ts@${at}`
            : name,
      )
      .sort(),
    ["onListTasks", "snapshot"],
    "the `taskList` builder is called only by the snapshot and onListTasks",
  );

  // The mutator's direct reply carries the full item and nothing collective.
  const protocolPath = join(SRC_ROOT, "..", "..", "shared", "protocol.ts");
  const protocol = readFileSync(protocolPath, "utf8");
  for (const message of ["taskSaved", "taskProjectsAssigned"]) {
    const declaration = protocol.slice(
      protocol.indexOf(`type: "${message}"`),
      protocol.indexOf(`type: "${message}"`) + 200,
    );
    const shape = declaration.slice(0, declaration.indexOf("}"));
    assert.equal(
      /\blist\b/.test(shape),
      false,
      `${message} must not carry a list; the rows are state events`,
    );
  }
});

/**
 * Sessions is a migrated domain too (`docs/session-list.md`): a row change
 * travels only as `sessions` state events. Exactly two server messages carry
 * a top-level `sessions` array — the subscribe answer and the archived read's
 * reply — and each is built in one place. `pnpm run typecheck` holds every
 * other send to the protocol, so the protocol is what this guards.
 */
test("session rows travel as events; only the snapshot and the archived reply carry a list", () => {
  const protocol = readFileSync(
    join(SRC_ROOT, "..", "..", "shared", "protocol.ts"),
    "utf8",
  );
  const start = protocol.indexOf("export type ServerMessage =");
  const union = protocol.slice(start, protocol.indexOf("\nexport ", start + 1));
  const members = union.split(/(?=\btype: ")/).slice(1);
  assert.deepEqual(
    members
      .filter((member) => /^\s*sessions\??:/m.test(member))
      .map((member) => /^type: "([^"]+)"/.exec(member)?.[1])
      .sort(),
    ["archivedSessions", "sessionList"],
    "a new message with a `sessions` list would ride rows outside the topic",
  );
  const builders = sourceFiles(SRC_ROOT).flatMap((path) =>
    [
      ...readFileSync(path, "utf8").matchAll(
        /\btype:\s*"(sessionList|archivedSessions)",/g,
      ),
    ].map((match) => `${relative(SRC_ROOT, path)}:${match[1]}`),
  );
  assert.deepEqual(builders.sort(), [
    "connection.ts:archivedSessions",
    "sessionsTopic.ts:sessionList",
  ]);
});

/** Every non-test `.ts`/`.tsx` under `dir`, test helper folders excluded. */
function productionSources(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (["node_modules", "dist", "test"].includes(name)) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...productionSources(path));
    else if (/\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name))
      out.push(path);
  }
  return out;
}

test("the retired session-list messages are gone from shared, server and web", () => {
  const app = join(SRC_ROOT, "..", "..");
  const offenders = ["shared", "server/src", "web/src"].flatMap((root) =>
    productionSources(join(app, root))
      .filter((path) =>
        /\bsessionUpdated\b|["']listSessions["']/.test(
          readFileSync(path, "utf8"),
        ),
      )
      .map((path) => relative(app, path)),
  );
  assert.deepEqual(offenders, []);
});

/**
 * The invariant is the audit's alone (`docs/state-sync.md`, "Failure
 * boundary"): an ordinary failure constructing one would escape every command
 * boundary, and `instanceof` misses one from a re-imported module, so code
 * recognises it by brand (`isStateTopicInvariant`).
 */
test("only the test-mode audit raises the state-topic invariant", () => {
  const constructs: string[] = [];
  const instanceChecks: string[] = [];
  for (const path of sourceFiles(SRC_ROOT)) {
    const source = readFileSync(path, "utf8");
    const name = relative(SRC_ROOT, path);
    if (/\bnew StateTopicInvariantError\b/.test(source)) constructs.push(name);
    if (/instanceof\s+StateTopicInvariantError\b/.test(source))
      instanceChecks.push(name);
  }
  assert.deepEqual(constructs, ["sessionsTopic.ts"]);
  assert.deepEqual(instanceChecks, []);
});

/**
 * Settings writes go through `settingsService.saveSettings`

 * ([Task-729](pa://task/729)), which runs each section's side effects and
 * pushes the result to every client. A direct call to a section writer skips
 * both: the change lands on disk while open Settings pages and live sessions
 * keep the old values. Tests may still seed settings directly: `sourceFiles`
 * skips `*.test.ts`.
 */
test("settings are written only through the settings service", () => {
  const writer = /\bupdate(?:[A-Z][A-Za-z0-9]*)?Settings\s*\(/g;
  const offenders: string[] = [];
  for (const path of sourceFiles(SRC_ROOT)) {
    const file = relative(SRC_ROOT, path);
    if (file === "settingsService.ts") continue;
    // Comments may name a writer; only code calls one.
    const source = readFileSync(path, "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/.*$/gm, "");
    for (const match of source.matchAll(writer)) {
      // A writer's own definition is not a call.
      const before = source.slice(Math.max(0, match.index - 16), match.index);
      if (/function\s+$/.test(before)) continue;
      offenders.push(`${file}: ${match[0]}`);
    }
  }
  assert.deepEqual(offenders, []);
});

/**
 * Bun's `os.homedir()` ignores a `HOME` change made after startup, so a test
 * that redirects `HOME` would still write the user's real `~/.claude`. Server
 * code resolves home only through `userHome.ts`, which reads `HOME` per call.
 */
test("server code resolves the home directory only through userHome.ts", () => {
  const offenders: string[] = [];
  for (const path of sourceFiles(SRC_ROOT)) {
    const file = relative(SRC_ROOT, path);
    // The test setup reads Bun's launch home on purpose, to refuse a run that
    // could reach the real one.
    if (file === "userHome.ts" || file === "test/setup.ts") continue;
    // A `//` after `:` is a URL, not a comment, and must not hide a call.
    const source = readFileSync(path, "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/(^|[^:])\/\/.*$/gm, "$1");
    if (/\bhomedir\b/.test(source)) offenders.push(file);
  }
  assert.deepEqual(
    offenders,
    [],
    "resolve the home directory with userHomeDir() from userHome.ts",
  );
});

/**
 * Pandeck no longer reads the user's home directory for Claude: every account,
 * `claude-default` included, lives under `DATA_DIR/credential-profiles/`
 * (`docs/credential-distribution.md`). The one-time transcript import is the
 * only module that may join home with `.claude`, and it only reads there. The
 * list is exact: an entry the code no longer needs fails too.
 */
test("only the home transcript import joins the home directory with .claude", () => {
  const home = /\buserHomeDir\b|\bprocess\.env\.HOME\b|\benv\.HOME\b/;
  const claudeDir = /["'`/]\.claude(?![\w.-])/;
  const offenders: string[] = [];
  for (const path of sourceFiles(SRC_ROOT)) {
    const file = relative(SRC_ROOT, path);
    // Comments may name `~/.claude`; only code reads it.
    const source = readFileSync(path, "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/(^|[^:])\/\/.*$/gm, "$1");
    if (home.test(source) && claudeDir.test(source)) offenders.push(file);
  }
  assert.deepEqual(offenders, ["claudeSdk/homeTranscriptImport.ts"]);
});

test("the home import refusal precedes local/client gateway startup, login drivers and listening", () => {
  const source = readFileSync(join(SRC_ROOT, "index.ts"), "utf8");
  const gate = source.indexOf(
    "const homeImportRefusal = await homeTranscriptImportStartupRefusal();",
  );
  const refused = source.indexOf(
    "if (homeImportRefusal !== undefined) {",
    gate,
  );
  const exit = source.indexOf("process.exit(1);", refused);
  assert.ok(gate >= 0 && refused > gate && exit > refused);
  for (const call of [
    "if (GATEWAY_RELAY)",
    "startGatewayClientLink({",
    "startGatewayLink({",
    "loginDrivers: {",
    "server.listen(",
  ])
    assert.ok(
      source.indexOf(call) > exit,
      `${call} must wait for the whole-service import gate`,
    );
});

/**
 * The Claude token endpoint override is a test seam (RD-G5a-4): production
 * code only declares it and hands it down, from the link's or the standalone
 * process's options to the gateway's to its renewal. No env, config, settings
 * or control path sets it; neither the server's composition (`index.ts`) nor
 * the gateway's entry (`gateway/main.ts`) passes it, and tests reach the
 * process through `gateway/processFixture.ts`. So a refresh token goes only
 * to `platform.claude.com`.
 */
test("only tests and the probe set the gateway's Claude token endpoint", () => {
  const mentions: string[] = [];
  for (const path of sourceFiles(SRC_ROOT)) {
    const file = relative(SRC_ROOT, path);
    if (file.startsWith("test/")) continue;
    for (const line of readFileSync(path, "utf8").split("\n"))
      if (/claude(Token)?Endpoint/.test(line))
        mentions.push(`${file}: ${line.trim()}`);
  }
  assert.deepEqual(mentions.sort(), [
    "gateway/gateway.ts: claudeEndpoint: options.claudeTokenEndpoint,",
    "gateway/gateway.ts: claudeTokenEndpoint?: TokenEndpoint;",
    'gateway/process.ts: | "claudeTokenEndpoint"',
    'gateway/processFixture.ts: claudeTokenEndpoint: NonNullable<GatewayOptions["claudeTokenEndpoint"]>;',
    "gateway/processFixture.ts: claudeTokenEndpoint: options.claudeTokenEndpoint,",
    "gateway/renewal.ts: claudeEndpoint?: TokenEndpoint | undefined;",
    "gateway/renewal.ts: options.claudeEndpoint,",
    "gatewayLink.ts: ...(options.claudeTokenEndpoint",
    "gatewayLink.ts: ? { claudeTokenEndpoint: options.claudeTokenEndpoint }",
    'gatewayLink.ts: claudeTokenEndpoint?: GatewayOptions["claudeTokenEndpoint"];',
  ]);
});

/**
 * The gateway write modules are leaves of the tool graph (Task-1463 P6b,
 * P6B-F1): `catalog → remoteToolGroup → remoteWrites → card leaves`, the
 * local executors reach `remoteApply` (M2), and both share only the leaves,
 * so no load order can meet a cycle. The Drive download's client staging
 * and the local tool share only the core `googleDriveDownload.ts`
 * (Task-1576 D-CORE); the Slack file read's, only `slackFileRead.ts`
 * (Task-1614). The Drive upload core and its card leaf (Task-1713) reach
 * no local tool either, so the gateway can share them (M2).
 */
test("the gateway write and file tools and the card leaves reach no catalog, tool group or local tool module", () => {
  const FORBIDDEN = [
    "tools/catalog.ts",
    "tools/gateway/remoteToolGroup.ts",
    "tools/jira/jiraTools.ts",
    "tools/confluence/confluenceTools.ts",
    "tools/google/googleGmailArchiveTools.ts",
    "tools/google/googleDriveTools.ts",
    "tools/google/googleDriveUploadTools.ts",
    "tools/slack/slackTools.ts",
  ];
  for (const entry of [
    "tools/gateway/remoteWrites.ts",
    "tools/gateway/remoteApply.ts",
    "tools/gateway/remoteFiles.ts",
    "tools/jira/jiraProposalCard.ts",
    "tools/confluence/confluenceProposalCard.ts",
    "gmailArchive.ts",
    "googleDriveDownload.ts",
    "googleDriveWrite.ts",
  ]) {
    const reach = staticReach(entry);
    assert.ok(reach.modules.length > 1, `the walk from ${entry} imports`);
    assert.deepEqual(
      reach.modules.filter((module) => FORBIDDEN.includes(module)),
      [],
      entry,
    );
  }
  assert.ok(
    staticReach("tools/gateway/remoteWrites.ts").modules.includes(
      "tools/jira/jiraProposalCard.ts",
    ),
    "the walk reaches the leaves",
  );
  // The Gmail archive leaf (Task-1576) loads only the closed rule kit.
  assert.deepEqual(staticReach("gmailArchive.ts").modules.toSorted(), [
    "gmailArchive.ts",
    "mutationCheckRules.ts",
  ]);
  // So do the Drive upload leaf (Task-1713) and its verified body.
  assert.deepEqual(staticReach("googleDriveUpload.ts").modules.toSorted(), [
    "googleDriveUpload.ts",
    "mutationCheckRules.ts",
  ]);
  assert.deepEqual(staticReach("verifiedUploadBody.ts").modules, [
    "verifiedUploadBody.ts",
  ]);
  // The texts both share load nothing at all.
  assert.deepEqual(staticReach("tools/gateway/remoteWriteRules.ts").modules, [
    "tools/gateway/remoteWriteRules.ts",
  ]);
  // The read and file texts (Task-1441 P7a) load only remoteTools' types.
  assert.deepEqual(staticReach("tools/gateway/remoteReadRules.ts").modules, [
    "tools/gateway/remoteReadRules.ts",
  ]);
});

/**
 * One summary owner per product (Task-1463 P6b, M2): the local apply and the
 * gateway's apply count and word a result through the same function, so
 * the two paths cannot drift apart.
 */
test("each product's apply summary is defined exactly once", () => {
  for (const name of [
    "summarizeJiraApplication",
    "summarizeConfluenceApplication",
    "summarizeGmailArchive",
  ]) {
    const definitions: string[] = [];
    for (const path of sourceFiles(SRC_ROOT)) {
      const source = readFileSync(path, "utf8");
      if (new RegExp(`function ${name}\\b`).test(source))
        definitions.push(relative(SRC_ROOT, path));
    }
    assert.equal(definitions.length, 1, `${name}: ${definitions.join(", ")}`);
  }
});
