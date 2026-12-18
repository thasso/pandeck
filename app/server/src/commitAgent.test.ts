import assert from "node:assert/strict";
import { beforeEach, test, vi } from "vitest";
import {
  EmptyAnswerError,
  OneShotError,
  runOneShot,
} from "./harnesses/oneShot.ts";
import { generateCommitMessageJson } from "./commitAgent.ts";

vi.mock("./harnesses/oneShot.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./harnesses/oneShot.ts")>()),
  runOneShot: vi.fn(),
}));

const settings = {
  provider: "openai-codex",
  modelId: "gpt-6-luna",
  thinkingLevel: "medium",
} as const;

beforeEach(() => {
  vi.mocked(runOneShot).mockReset();
});

test("a complete answer is parsed into the commit result", async () => {
  vi.mocked(runOneShot).mockResolvedValue({
    text: '{"status":"commit","subject":"Fix the thing","body":[]}',
    usage: {},
  });
  const result = await generateCommitMessageJson("prompt", settings);
  assert.equal(result.status, "commit");
  assert.equal(result.subject, "Fix the thing");
});

// Task-1654: both used to surface as "Commit agent returned invalid JSON:
// JSON Parse error: Unexpected EOF".
test("a cut-off answer fails with the run's failure, never a JSON parse error", async () => {
  vi.mocked(runOneShot).mockResolvedValue({
    text: '{"status":"commit","subject":"Fix',
    usage: { outputTokens: 9 },
    failure: "Our servers are currently overloaded",
  });
  await assert.rejects(
    generateCommitMessageJson("prompt", settings),
    (err: unknown) =>
      err instanceof OneShotError &&
      err.message === "Our servers are currently overloaded" &&
      err.usage.outputTokens === 9,
  );
});

test("an answer without any text fails naming the model, never a JSON parse error", async () => {
  vi.mocked(runOneShot).mockRejectedValue(
    new EmptyAnswerError("openai-codex/gpt-6-luna", { outputTokens: 7 }),
  );
  await assert.rejects(
    generateCommitMessageJson("prompt", settings),
    (err: unknown) =>
      err instanceof EmptyAnswerError &&
      /^openai-codex\/gpt-6-luna finished its answer without any text/.test(
        err.message,
      ) &&
      !/JSON/.test(err.message),
  );
});
