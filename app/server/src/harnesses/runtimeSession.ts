/**
 * The engine half of a new session whose caller resolved its runtime as a
 * harness, a provider and a model id (`docs/agent-harnesses.md`): Claude
 * names its model by id and runs under an id minted here, so `createSession`
 * checks it against every other holder; pi runs on a model handle resolved on
 * the session's account. The caller keeps everything else the session starts
 * with, and how a model the account cannot run is reported.
 */
import { randomUUID } from "node:crypto";
import type { Harness } from "@assistant/shared";
import type { NewSession, SessionStart } from "./create.ts";
import { piModelForAccount } from "./models.ts";

/** The model the runtime names, on the account it runs on. */
interface RuntimeModel {
  provider: string;
  modelId: string;
}

type RuntimeSessionEngine = (
  start: SessionStart,
  model: RuntimeModel,
) => Promise<NewSession | undefined>;

const engines: Record<Harness, RuntimeSessionEngine> = {
  "claude-sdk": async (start, model) => ({
    ...start,
    harness: "claude-sdk",
    id: randomUUID(),
    modelId: model.modelId,
  }),
  pi: async (start, model) => {
    const handle = await piModelForAccount(
      start.credentialProfileId,
      model.provider,
      model.modelId,
    );
    return handle ? { ...start, harness: "pi", model: handle } : undefined;
  },
};

/**
 * The session to create on `harness` from `start` and the resolved model:
 * undefined when the session's account cannot run that model.
 */
export function runtimeSessionSpec(
  harness: Harness,
  start: SessionStart,
  model: RuntimeModel,
): Promise<NewSession | undefined> {
  return engines[harness](start, model);
}
