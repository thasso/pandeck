/**
 * The engine half of a new session whose caller resolved its runtime as a
 * harness, a provider and a model id (`docs/agent-harnesses.md`): Claude
 * names its model by id and runs under an id minted here, so `createSession`
 * checks it against every other holder; pi runs on a model handle resolved on
 * the session's account. The caller hands over the runtime as it froze it and
 * never reads its engine: the session does not exist yet, so there is no
 * `activeEngine` to ask, and this seam converts the frozen choice into the
 * engine's spec without deriving, defaulting or replacing any part of it. The
 * caller keeps everything else the session starts with, and how a model the
 * account cannot run is reported.
 */
import { randomUUID } from "node:crypto";
import type { Harness } from "@assistant/shared";
import type { NewSession, SessionStart } from "./create.ts";
import { piModelForAccount } from "./models.ts";

/** The resolved runtime: the engine, and the model it runs on the account. */
interface ResolvedRuntime {
  readonly harness: Harness;
  readonly provider: string;
  readonly modelId: string;
}

type RuntimeSessionEngine = (
  start: SessionStart,
  model: ResolvedRuntime,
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
 * The session to create from `start` on the engine and model `runtime` names:
 * undefined when the session's account cannot run that model.
 */
export function runtimeSessionSpec(
  start: SessionStart,
  runtime: ResolvedRuntime,
): Promise<NewSession | undefined> {
  return engines[runtime.harness](start, runtime);
}
