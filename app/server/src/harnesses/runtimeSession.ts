/**
 * Prepare the engine's creation spec for a new session. Callers own account
 * selection, admission, placement, and reporting a missing model. Exact
 * selections never fall back; only the Personal Assistant's configured slot
 * can fall back to a helper model on the chosen account.
 */
import { randomUUID } from "node:crypto";
import {
  harnessForModelProvider,
  isHarness,
  unavailableHarnessReason,
  type Harness,
  type RegisteredHarness,
} from "@assistant/shared";
import { getSettings } from "../settings.ts";
import type { NewSession, PiModel, SessionStart } from "./create.ts";
import { claudeSessionModel } from "./curatedModels.ts";
import {
  piModelForAccount,
  piModelForSlot,
  storedSessionModelOption,
} from "./models.ts";

interface ModelSelection {
  readonly provider: string;
  readonly modelId: string;
}

/** Injectable lookup and ID generation; neither decides whether to admit. */
interface NamedRuntimeDeps {
  findPiModel(
    profileId: string,
    provider: string,
    modelId: string,
  ): Promise<PiModel | undefined>;
  newSessionId(): string;
}

type CreationPolicy =
  | { kind: "named"; deps: NamedRuntimeDeps }
  | { kind: "assistant"; profileInstructions: string }
  | { kind: "merge" };

interface PreparedRuntime {
  spec: NewSession;
  windowModel: { provider: string; contextWindow?: number };
}

/** Only a pi lookup suspends; callers with a late guard must not await Claude. */
type Preparation = PreparedRuntime | Promise<PreparedRuntime | undefined>;

type RuntimeSessionEngine = (
  start: SessionStart,
  selection: ModelSelection,
  policy: CreationPolicy,
) => Preparation;

async function preparePi(
  start: SessionStart,
  selection: ModelSelection,
  policy: CreationPolicy,
): Promise<PreparedRuntime | undefined> {
  const profileId = start.credentialProfileId;
  const { provider, modelId } = selection;
  let model: PiModel | undefined;
  switch (policy.kind) {
    case "named":
      model = await policy.deps.findPiModel(profileId, provider, modelId);
      break;
    case "assistant":
      model = await piModelForSlot(selection, profileId);
      break;
    case "merge": {
      const { piModelForAccount: findModel } = await import("./models.ts");
      model = await findModel(profileId, provider, modelId);
      break;
    }
  }
  return model
    ? { spec: { ...start, harness: "pi", model }, windowModel: model }
    : undefined;
}

const engines: Record<Harness, RuntimeSessionEngine> = {
  pi: preparePi,
  "claude-sdk": (start, selection, policy) => {
    if (policy.kind !== "named" && !getSettings().claudeSdk.enabled) {
      if (policy.kind === "assistant")
        return preparePi(start, selection, policy);
      throw new Error(
        "Claude SDK is disabled; configure a pi model for the merge agent.",
      );
    }
    const { provider, modelId } = selection;
    const windowModel = storedSessionModelOption(
      "claude-sdk",
      provider,
      modelId,
    ) ?? { provider };
    return {
      windowModel,
      spec: {
        ...start,
        harness: "claude-sdk",
        modelId:
          policy.kind === "merge" ? claudeSessionModel(modelId) : modelId,
        ...(policy.kind === "named" ? { id: policy.deps.newSessionId() } : {}),
        ...(policy.kind === "assistant"
          ? { additionalSystemPrompt: policy.profileInstructions }
          : {}),
      },
    };
  },
};

function runtimeEngine(
  harness: RegisteredHarness,
  provider: string,
): RuntimeSessionEngine {
  const unavailable = unavailableHarnessReason(harness, provider);
  if (unavailable) throw new Error(unavailable);
  if (!isHarness(harness)) throw new Error("Unknown session harness.");
  return engines[harness];
}

/** Exact peer/workflow selection with a caller-named ID where the engine takes one. */
export function prepareNamedRuntime(
  start: SessionStart,
  selection: ModelSelection,
  deps: NamedRuntimeDeps,
): Preparation {
  return runtimeEngine(
    harnessForModelProvider(selection.provider),
    selection.provider,
  )(start, selection, {
    kind: "named",
    deps,
  });
}

/** The PA's configured slot, on the account already chosen by accountForSlot. */
export function prepareAssistantRuntime(
  start: SessionStart,
  slot: ModelSelection,
  profileInstructions: string,
): Preparation {
  return runtimeEngine(harnessForModelProvider(slot.provider), slot.provider)(
    start,
    slot,
    {
      kind: "assistant",
      profileInstructions,
    },
  );
}

/** The merge agent's exact model, refusing when its selected integration is disabled. */
export function prepareMergeRuntime(
  start: SessionStart,
  selection: ModelSelection,
): Preparation {
  return runtimeEngine(
    harnessForModelProvider(selection.provider),
    selection.provider,
  )(start, selection, { kind: "merge" });
}

/** A schedule's frozen harness and model, with the same exact named preparation. */
export async function runtimeSessionSpec(
  start: SessionStart,
  runtime: ModelSelection & { readonly harness: Harness },
): Promise<NewSession | undefined> {
  const preparation = runtimeEngine(runtime.harness, runtime.provider)(
    start,
    runtime,
    {
      kind: "named",
      deps: { findPiModel: piModelForAccount, newSessionId: randomUUID },
    },
  );
  const prepared =
    preparation instanceof Promise ? await preparation : preparation;
  return prepared?.spec;
}
