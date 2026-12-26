/**
 * The suggested next prompt: what the helper reads, what counts as an answer,
 * and that one reply costs at most one model call.
 */
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { afterEach, beforeEach, test, vi } from "vitest";
import type { PromptSuggestionSettings } from "@assistant/shared";
import { sessionStore } from "./db/sessionStore.ts";
import { sessionRuntime } from "./session/runtimeInstance.ts";
import { canonicalSessionLogPath } from "./sessionStorage.ts";

vi.mock("./harnesses/oneShot.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./harnesses/oneShot.ts")>()),
  runOneShot: vi.fn(),
}));

const { runOneShot } = await import("./harnesses/oneShot.ts");
const { NoEnabledAccountError } = await import("./settingsModelSlots.ts");
const { cleanSuggestion, suggestPrompt, suggestionTranscript } =
  await import("./promptSuggestion.ts");

const settings: PromptSuggestionSettings = {
  enabled: true,
  provider: "claude-sdk",
  modelId: "haiku",
  thinkingLevel: "off",
};
const usage = {} as Awaited<ReturnType<typeof runOneShot>>["usage"];

let counter = 0;
let sessionId = "";

function writeLog(...rows: unknown[]): void {
  const path = canonicalSessionLogPath(sessionId);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, rows.map((row) => JSON.stringify(row)).join("\n"));
}
const message = (role: string, id: string, text: string) => ({
  type: "message",
  id,
  role,
  content: [{ type: "text", text }],
});

/** A fresh id: a session's engine is fixed when its row is created. */
function claudeSession(): void {
  sessionId = `suggestion-session-${counter++}`;
  sessionStore.upsert({
    id: sessionId,
    harness: "claude-sdk",
    agentType: "developer",
  });
}

beforeEach(() => {
  sessionId = `suggestion-session-${counter++}`;
  sessionStore.upsert({
    id: sessionId,
    harness: "pi",
    agentType: "developer",
  });
  vi.mocked(runOneShot).mockReset();
  vi.mocked(runOneShot).mockResolvedValue({
    text: "yes, push it and open the PR",
    usage,
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dirname(canonicalSessionLogPath(sessionId)), {
    recursive: true,
    force: true,
  });
});

test("the helper reads visible turns and keeps the end of a long reply", () => {
  writeLog(
    message("user", "u1", "<memory>\nprivate\n</memory>\nfix the redirect"),
    { ...message("toolResult", "t1", "file.ts"), toolName: "Bash" },
    message("assistant", "a1", `${"x".repeat(5_000)} Should I push it?`),
  );
  const transcript = suggestionTranscript(sessionId);
  assert.ok(transcript);
  assert.match(transcript.replyId, /^a1/);
  assert.match(transcript.text, /^User:\nfix the redirect/);
  assert.match(transcript.text, /Should I push it\?$/);
  assert.doesNotMatch(transcript.text, /private|file\.ts/);
  assert.ok(transcript.text.length < 2_200);
});

test("a prompt the transcript hides is not sent as the user's words", () => {
  writeLog(
    message("user", "u1", "fix the redirect"),
    message("assistant", "a1", "Fixed."),
    { ...message("user", "u2", "Hand over to the next engine"), hidden: true },
    message("assistant", "a2", "Should I push it?"),
  );
  assert.equal(
    suggestionTranscript(sessionId)?.text,
    [
      "User:\nfix the redirect",
      "Assistant:\nFixed.",
      "Assistant:\nShould I push it?",
    ].join("\n\n---\n\n"),
  );
});

test("nothing is suggested unless an assistant reply is last", async () => {
  assert.equal(await suggestPrompt(sessionId, settings), null);
  writeLog(message("assistant", "a1", "Done."), message("user", "u1", "Hi"));
  assert.equal(await suggestPrompt(sessionId, settings), null);
  assert.equal(vi.mocked(runOneShot).mock.calls.length, 0);
});

test("switched off, unknown and running sessions make no call", async () => {
  writeLog(message("assistant", "a1", "Push it?"));
  assert.equal(
    await suggestPrompt(sessionId, { ...settings, enabled: false }),
    null,
  );
  assert.equal(await suggestPrompt("no-such-session", settings), null);
  vi.spyOn(sessionRuntime, "isRunning").mockReturnValue(true);
  assert.equal(await suggestPrompt(sessionId, settings), null);
  assert.equal(vi.mocked(runOneShot).mock.calls.length, 0);
});

test("one reply costs one call, and the next reply another", async () => {
  writeLog(message("assistant", "a1", "Push it?"));
  const both = await Promise.all([
    suggestPrompt(sessionId, settings),
    suggestPrompt(sessionId, settings),
  ]);
  assert.deepEqual(both, [
    "yes, push it and open the PR",
    "yes, push it and open the PR",
  ]);
  assert.equal(vi.mocked(runOneShot).mock.calls.length, 1);
  assert.deepEqual(vi.mocked(runOneShot).mock.calls[0]?.[0].sourceSessionIds, [
    sessionId,
  ]);
  writeLog(
    message("assistant", "a1", "Push it?"),
    message("assistant", "a2", "Pushed. Merge it?"),
  );
  await suggestPrompt(sessionId, settings);
  assert.equal(vi.mocked(runOneShot).mock.calls.length, 2);
});

test("a failed or cut-off call rejects and is not remembered", async () => {
  writeLog(message("assistant", "a1", "Push it?"));
  vi.mocked(runOneShot).mockResolvedValueOnce({
    text: "yes, pu",
    usage,
    failure: "cut off",
  });
  await assert.rejects(suggestPrompt(sessionId, settings), /cut off/);
  assert.equal(
    await suggestPrompt(sessionId, settings),
    "yes, push it and open the PR",
  );
});

test("without an account for the configured model, the session's engine runs it", async () => {
  claudeSession();
  writeLog(message("assistant", "a1", "Push it?"));
  vi.mocked(runOneShot).mockRejectedValueOnce(
    new NoEnabledAccountError("openai-codex"),
  );
  assert.equal(
    await suggestPrompt(sessionId, {
      ...settings,
      provider: "openai-codex",
      modelId: "gpt-6-luna",
      credentialProfileId: "gone",
    }),
    "yes, push it and open the PR",
  );
  const [, retry] = vi.mocked(runOneShot).mock.calls;
  assert.equal(retry?.[0].model.provider, "claude-sdk");
  assert.equal(retry?.[0].model.modelId, "haiku");
  assert.equal(retry?.[0].credentialProfileId, undefined);
  assert.deepEqual(retry?.[0].sourceSessionIds, [sessionId]);
});

test("a run that failed is not repeated on the session's engine", async () => {
  claudeSession();
  writeLog(message("assistant", "a1", "Push it?"));
  vi.mocked(runOneShot).mockRejectedValueOnce(new Error("overloaded"));
  await assert.rejects(
    suggestPrompt(sessionId, { ...settings, provider: "openai-codex" }),
    /overloaded/,
  );
  assert.equal(vi.mocked(runOneShot).mock.calls.length, 1);
});

test("only a short line to say counts as a suggestion", () => {
  assert.equal(cleanSuggestion(' "yes,\n push it" '), "yes, push it");
  assert.equal(cleanSuggestion("NONE"), null);
  assert.equal(cleanSuggestion("None."), null);
  assert.equal(cleanSuggestion("NO"), null);
  assert.equal(cleanSuggestion("no, keep it"), "no, keep it");
  assert.equal(cleanSuggestion("/commit"), null);
  assert.equal(cleanSuggestion("word ".repeat(60)), null);
  assert.equal(cleanSuggestion("  "), null);
});
