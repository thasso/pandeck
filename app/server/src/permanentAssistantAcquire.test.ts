/**
 * The Personal Assistant singleton is created once however many callers ask
 * for it at the same time.
 *   pnpm --filter @assistant/server test src/permanentAssistantAcquire.test.ts
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, test, vi } from "vitest";
import { seedLegacyDefaultAccounts } from "./test/legacyDefaultAccounts.ts";

const tmp = mkdtempSync(join(tmpdir(), "permanent-assistant-acquire-"));
process.env.ASSISTANT_CWD = tmp;
process.env.DATA_DIR = join(tmp, "data");
mkdirSync(join(tmp, "data", "settings"), { recursive: true });
writeFileSync(
  join(tmp, "data", "settings", "app.json"),
  JSON.stringify({
    claudeSdk: { enabled: true },
    permanentAssistant: { provider: "claude-sdk", modelId: "sonnet" },
  }),
);

const { claudeSdkStore } = await import("./claudeSdk/claudeSdkStore.ts");
const {
  permanentAssistantSessionId,
  permanentAssistantViewableId,
  rotatePermanentAssistantSession,
} = await import("./permanentAssistant.ts");
const { sessionStore } = await import("./db/sessionStore.ts");
const create = await import("./harnesses/create.ts");
const { harnessRegistry } = await import("./harnesses/registry.ts");
const { permanentAssistantStore } =
  await import("./db/permanentAssistantStore.ts");
const { getSettings } = await import("./settings.ts");
const { saveSettings } = await import("./settingsService.ts");
const { permanentAssistantProfileInstructions } =
  await import("./permanentAssistantProfile.ts");
const { hub } = await import("./hub.ts");
const { memoryScheduler } = await import("./memory/memoryScheduler.ts");

/** Creations answered in order as `assistant-1`, `assistant-2`, ... */
function assistantCreations() {
  const created: string[] = [];
  vi.spyOn(create, "createSession").mockImplementation(async () => {
    const id = `assistant-${created.length + 1}`;
    created.push(id);
    return { id, sessionId: id } as never;
  });
  return created;
}

/** The bound singleton `old`, answered as a real Personal Assistant. */
function boundOld(lookup?: Promise<void>) {
  permanentAssistantStore.setSessionId("old");
  vi.spyOn(harnessRegistry, "cwdForSession").mockReturnValue(
    join(tmp, "data", "personal-assistant"),
  );
  vi.spyOn(hub, "acquireById").mockImplementation(async (id: string) => {
    if (id !== "old") return undefined;
    await lookup;
    return {
      id: "old",
      sessionId: "old",
      agentType: "personal-assistant",
      createRuntimeAdapter() {},
    } as never;
  });
}

function held() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => (release = resolve));
  return { promise, release };
}

// Runs on an install that still has its protected default accounts.
await seedLegacyDefaultAccounts();

afterAll(() => rmSync(tmp, { recursive: true, force: true }));
afterEach(() => {
  vi.restoreAllMocks();
  permanentAssistantStore.clearSessionId();
});

test("concurrent callers share one new singleton, and it is the one bound", async () => {
  const acquire = vi
    .spyOn(claudeSdkStore, "acquire")
    .mockImplementation((id: string) => ({ id, sessionId: id }) as never);

  const [first, second] = await Promise.all([
    permanentAssistantSessionId(),
    permanentAssistantSessionId(),
  ]);

  assert.equal(acquire.mock.calls.length, 1);
  assert.equal(first, second);
  assert.equal(permanentAssistantStore.sessionId(), first);
  assert.deepEqual(acquire.mock.calls[0]?.[1], {
    agentType: "personal-assistant",
    credentialProfileId: acquire.mock.calls[0]?.[1]?.credentialProfileId,
    modelId: "sonnet",
    cwd: join(tmp, "data", "personal-assistant"),
    thinkingLevel: getSettings().permanentAssistant.thinkingLevel,
    additionalSystemPrompt: permanentAssistantProfileInstructions(
      getSettings().permanentAssistant,
    ),
  });
});

test("creation uses the configured cwd and records a lost-directory fallback in the transcript", async () => {
  const cwd = join(tmp, "configured-cwd");
  mkdirSync(cwd);
  await saveSettings({
    permanentAssistant: {
      ...getSettings().permanentAssistant,
      workingDirectory: cwd,
    },
  });
  const finish = vi.fn();
  const createSpy = vi.spyOn(create, "createSession").mockResolvedValue({
    id: "configured",
    sessionId: "configured",
    beginSyntheticTool: () => ({ toolId: "notice" }),
    finishSyntheticTool: finish,
  } as never);
  await permanentAssistantSessionId();
  assert.equal(createSpy.mock.calls[0]?.[0].cwd, cwd);
  assert.equal(finish.mock.calls.length, 0);
  await rotatePermanentAssistantSession();
  rmSync(cwd, { recursive: true });
  await permanentAssistantSessionId();
  assert.equal(
    createSpy.mock.calls[1]?.[0].cwd,
    join(tmp, "data", "personal-assistant"),
  );
  assert.match(
    finish.mock.calls[0]?.[1],
    /configured Personal Assistant working directory is unavailable/,
  );
  await saveSettings({
    permanentAssistant: {
      ...getSettings().permanentAssistant,
      workingDirectory: "",
    },
  });
});

test("a pre-upgrade PA in the app checkout is retired before native access", async () => {
  sessionStore.upsert({
    id: "upgrade-old",
    harness: "claude-sdk",
    agentType: "personal-assistant",
  });
  permanentAssistantStore.setSessionId("upgrade-old");
  vi.spyOn(harnessRegistry, "cwdForSession").mockReturnValue(tmp);
  const open = vi
    .spyOn(hub, "acquireById")
    .mockRejectedValue(new Error("must not reopen old cwd"));
  const flush = vi
    .spyOn(memoryScheduler, "flushBeforeReset")
    .mockResolvedValue();
  assistantCreations();
  assert.equal(permanentAssistantViewableId(), undefined);
  assert.equal(await permanentAssistantSessionId(), "assistant-1");
  assert.equal(open.mock.calls.length, 0);
  assert.deepEqual(flush.mock.calls, [["upgrade-old"]]);
  assert.ok(sessionStore.get("upgrade-old"), "history metadata is kept");
});

test("a vanished session cwd falls back, then returns to the configured directory when restored", async () => {
  const before = getSettings().permanentAssistant;
  const cwd = join(tmp, "restorable");
  mkdirSync(cwd);
  await saveSettings({
    permanentAssistant: { ...before, workingDirectory: cwd },
  });
  const cwds = new Map<string, string>();
  vi.spyOn(harnessRegistry, "cwdForSession").mockImplementation((id) =>
    cwds.get(id),
  );
  vi.spyOn(hub, "acquireById").mockRejectedValue(
    new Error("cannot acquire vanished cwd"),
  );
  vi.spyOn(memoryScheduler, "flushBeforeReset").mockResolvedValue();
  const notice = vi.fn();
  vi.spyOn(create, "createSession").mockImplementation(async (spec) => {
    const id = `restored-${cwds.size}`;
    cwds.set(id, spec.cwd!);
    sessionStore.upsert({
      id,
      harness: "claude-sdk",
      agentType: "personal-assistant",
    });
    return {
      id,
      sessionId: id,
      beginSyntheticTool: () => ({ toolId: "notice" }),
      finishSyntheticTool: notice,
    } as never;
  });
  try {
    const first = await permanentAssistantSessionId();
    assert.equal(cwds.get(first), cwd);
    rmSync(cwd, { recursive: true });
    assert.equal(permanentAssistantViewableId(), undefined);
    const fallback = await permanentAssistantSessionId();
    assert.notEqual(fallback, first);
    assert.equal(cwds.get(fallback), before.defaultWorkingDirectory);
    assert.equal(
      JSON.parse(notice.mock.calls[0]?.[1]).renderKind,
      "workingDirectoryNotice",
    );
    mkdirSync(cwd);
    const restored = await permanentAssistantSessionId();
    assert.notEqual(restored, fallback);
    assert.equal(cwds.get(restored), cwd);
    assert.ok(sessionStore.get(first));
    assert.ok(sessionStore.get(fallback));
  } finally {
    await saveSettings({ permanentAssistant: before });
  }
});

test("a refused fallback notice never prevents opening the PA", async () => {
  const before = getSettings().permanentAssistant;
  const cwd = join(tmp, "notice-refused");
  mkdirSync(cwd);
  await saveSettings({
    permanentAssistant: { ...before, workingDirectory: cwd },
  });
  rmSync(cwd, { recursive: true });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(create, "createSession").mockResolvedValue({
    id: "opened-despite-notice",
    beginSyntheticTool: () => {
      throw new Error("reload queued");
    },
  } as never);
  assert.equal(await permanentAssistantSessionId(), "opened-despite-notice");
  await saveSettings({ permanentAssistant: before });
});

test("pi singleton creation receives the resolved working directory too", async () => {
  const before = getSettings().permanentAssistant;
  const models = await import("./harnesses/models.ts");
  const fallback = { provider: "openai-codex", id: "test" } as never;
  const slotLookup = vi
    .spyOn(models, "piModelForSlot")
    .mockResolvedValue(fallback);
  const cwd = join(tmp, "pi-cwd");
  mkdirSync(cwd);
  await saveSettings({
    permanentAssistant: {
      ...before,
      provider: "github-copilot",
      workingDirectory: cwd,
    },
  });
  const createSpy = vi.spyOn(create, "createSession").mockResolvedValue({
    id: "pi-assistant",
    sessionId: "pi-assistant",
  } as never);
  await permanentAssistantSessionId();
  const spec = createSpy.mock.calls[0]?.[0];
  assert.equal(spec?.harness, "pi");
  assert.equal(spec.cwd, cwd);
  assert.equal(spec.model, fallback);
  assert.deepEqual(slotLookup.mock.calls, [
    [getSettings().permanentAssistant, spec.credentialProfileId],
  ]);
  await saveSettings({ permanentAssistant: before });
});

test("a rotation retires a creation under way: the new profile's singleton is bound", async () => {
  let finishOld!: () => void;
  const created: string[] = [];
  vi.spyOn(create, "createSession").mockImplementation(async () => {
    const id = `assistant-${created.length + 1}`;
    created.push(id);
    // The first creation is still under way when the profile rotates.
    if (created.length === 1)
      await new Promise<void>((resolve) => (finishOld = resolve));
    return { id, sessionId: id } as never;
  });

  const old = permanentAssistantSessionId();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await rotatePermanentAssistantSession();
  const current = permanentAssistantSessionId();
  finishOld();

  assert.equal(await current, "assistant-2");
  // The old caller is answered by the current singleton too, not by the one
  // its retired creation made.
  assert.equal(await old, "assistant-2");
  assert.equal(permanentAssistantStore.sessionId(), "assistant-2");
  assert.deepEqual(created, ["assistant-1", "assistant-2"]);
});

test("an acquisition asked for during a rotation waits for the old singleton to be abandoned", async () => {
  const created = assistantCreations();
  boundOld();
  const flush = held();
  vi.spyOn(memoryScheduler, "flushBeforeReset").mockReturnValue(flush.promise);

  const rotating = rotatePermanentAssistantSession();
  const id = permanentAssistantSessionId();
  flush.release();
  await rotating;

  assert.equal(await id, "assistant-1");
  assert.equal(permanentAssistantStore.sessionId(), "assistant-1");
  assert.deepEqual(created, ["assistant-1"]);
});

test("a rotation while the bound singleton is looked up retires that answer", async () => {
  const created = assistantCreations();
  const lookup = held();
  boundOld(lookup.promise);
  vi.spyOn(memoryScheduler, "flushBeforeReset").mockResolvedValue(undefined);

  const id = permanentAssistantSessionId();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await rotatePermanentAssistantSession();
  lookup.release();

  assert.equal(await id, "assistant-1");
  assert.equal(permanentAssistantStore.sessionId(), "assistant-1");
  assert.deepEqual(created, ["assistant-1"]);
});

test("overlapping rotations never clear the singleton bound after them", async () => {
  assistantCreations();
  boundOld();
  // The scheduler flushes a session once: a second flush of the same session
  // returns at once while the first is still running.
  const flush = held();
  vi.spyOn(memoryScheduler, "flushBeforeReset")
    .mockReturnValueOnce(flush.promise)
    .mockResolvedValue(undefined);

  const flushes = vi.mocked(memoryScheduler.flushBeforeReset);

  const first = rotatePermanentAssistantSession();
  const second = rotatePermanentAssistantSession();
  const id = permanentAssistantSessionId();
  await new Promise((resolve) => setTimeout(resolve, 0));
  flush.release();
  await Promise.all([first, second]);

  assert.equal(await id, "assistant-1");
  assert.equal(permanentAssistantStore.sessionId(), "assistant-1");
  // The second rotation waited for the first: it found nothing left to
  // abandon, so the old singleton was flushed once, and reset after it.
  assert.deepEqual(flushes.mock.calls, [["old"]]);
});

test("an acquisition caught between two rotations creates only the current singleton", async () => {
  const created = assistantCreations();
  boundOld();
  const flush = held();
  vi.spyOn(memoryScheduler, "flushBeforeReset")
    .mockReturnValueOnce(flush.promise)
    .mockResolvedValue(undefined);

  const first = rotatePermanentAssistantSession();
  const id = permanentAssistantSessionId();
  const second = rotatePermanentAssistantSession();
  flush.release();
  await Promise.all([first, second]);

  assert.equal(await id, "assistant-1");
  assert.equal(permanentAssistantStore.sessionId(), "assistant-1");
  assert.deepEqual(created, ["assistant-1"]);
});

test("a failed rotation does not fail the acquisitions that waited for it", async () => {
  assistantCreations();
  boundOld();
  sessionStore.upsert({
    id: "old",
    harness: "claude-sdk",
    agentType: "personal-assistant",
  });
  vi.spyOn(memoryScheduler, "flushBeforeReset").mockRejectedValue(
    new Error("flush failed"),
  );

  const rotating = rotatePermanentAssistantSession();
  const id = permanentAssistantSessionId();

  await assert.rejects(rotating, /flush failed/);
  // Settled, if failed: the singleton opens from storage again.
  assert.equal(permanentAssistantViewableId(), "old");
  // Nothing was abandoned, so the bound singleton still answers.
  assert.equal(await id, "old");
});

test("the singleton is not opened from storage while a rotation abandons it", async () => {
  boundOld();
  sessionStore.upsert({
    id: "old",
    harness: "claude-sdk",
    agentType: "personal-assistant",
  });
  const flush = held();
  vi.spyOn(memoryScheduler, "flushBeforeReset").mockReturnValue(flush.promise);
  assert.equal(permanentAssistantViewableId(), "old");

  const rotating = rotatePermanentAssistantSession();
  assert.equal(permanentAssistantViewableId(), undefined);
  flush.release();
  await rotating;
  assert.equal(permanentAssistantViewableId(), undefined);
});
