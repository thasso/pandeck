/**
 * One-shot helper runs on either harness (`docs/agent-harnesses.md`): a single
 * prompt, no persisted session, no tools unless the caller passes an explicit
 * allowlist. The model's picker provider selects the engine; callers never
 * branch on it.
 *
 * Both engines answer with the same {@link OneShotResult}, whose text is the
 * final answer: the model's last message after its last tool call, never the
 * commentary of a turn that called a tool. A run that failed without an answer throws
 * {@link OneShotError} naming the provider/model and the failure; a run that
 * failed after writing some of its answer returns that text with
 * {@link OneShotResult.failure} set, and the caller decides whether partial
 * output is usable ({@link completeAnswerText} refuses it). A run that
 * finished without any answer text throws {@link EmptyAnswerError}: a returned
 * result always has text. A timeout or an engine exception drops its partial
 * text and reports no new consumption.
 * Automatic account failures caused by limits or a dead login retry once on a
 * different account. Each measured attempt is recorded separately; returned
 * usage sums consumption, including any discarded first-attempt output.
 *
 * Under the credential gateway each attempt spends its account's server lease
 * (`gatewayLink.ts`); a gateway that cannot grant one fails the attempt, never
 * falling back to the account's own credential.
 */
import {
  CLAUDE_SDK_PROVIDER,
  unavailableHarnessReason,
  type Harness,
  type ProviderErrorInfo,
  type ThinkingLevel,
} from "@assistant/shared";
import type { AgentUsage } from "@assistant/shared/session";
import {
  OUTPUT_LIMIT_FAILURE,
  runClaudeSdkOneShot,
} from "../claudeSdk/oneShot.ts";
import type { ClaudeUsage } from "../claudeSdk/messageMapper.ts";
import type { AgentTool } from "../mcp/tool.ts";
import {
  findPiModelExact,
  PiGatewayModelUnavailableError,
  runPiOneShot,
  selectPiModelWithFallback,
  type PiRegistryModel,
} from "../piSdk/oneShot.ts";
import type { EngineGatewayAccess } from "../workerProtocol/engineMethods.ts";
import { sessionStore } from "../db/sessionStore.ts";
import {
  observeAccountHealth,
  reportAccountRunWorking,
  reportAccountRunFailure,
} from "../accountHealth.ts";
import {
  analyzeProviderError,
  loginEnded,
  runFailureFacts,
} from "../providerErrors.ts";
import { errorText } from "../errors.ts";
import {
  EnterpriseAccountRequiredError,
  resolveSlotAccount,
} from "../settingsModelSlots.ts";
import { credentialProfileById } from "../credentialProfiles.ts";
import { resolveClaudeAccountModel } from "./claudeModelResolution.ts";
import type { RunFailureFacts } from "../session/adapters/contract.ts";
import { sourceRequiresEnterprise } from "../sessionEnterprise.ts";

export interface OneShotRequest {
  /** The configured model; its picker provider selects the harness. */
  model: { provider: string; modelId: string };
  thinkingLevel: ThinkingLevel;
  /** Optional explicit slot pin. Unset selects an account for each run. */
  credentialProfileId?: string | undefined;
  /** Require an enterprise account for this automatically derived helper run. */
  requiresEnterprise?: boolean;
  /** Canonical sources of prompt/context; their true flag overrides caller false. */
  sourceSessionIds?: readonly string[];
  /**
   * What happens when the account does not offer the configured model.
   * `"helper"` (default) falls back to a cheap helper model; `"none"` refuses
   * with {@link NoHelperModelError}. Only pi accounts can lack a model.
   */
  modelFallback?: "helper" | "none";
  /** Message of the {@link NoHelperModelError}; only pi can lack a model. */
  noModelMessage?: string;
  systemPrompt: string;
  prompt: string;
  timeoutMs: number;
  timeoutMessage: string;
  /** Explicit app-tool allowlist; built-in tools stay off on both engines. */
  tools?: AgentTool[];
  /** Claude only: model/tool turn cap when tools are enabled (pi has none). */
  maxTurns?: number;
  /** Binary documents for the single user turn. Claude only; pi refuses. */
  documents?: Array<{ mimeType: string; dataBase64: string }>;
  /** Record the run as an internal usage session under this purpose. */
  record?: { purpose: string; title: string; parentSessionId?: string };
}

export interface OneShotResult {
  /**
   * The final answer: the model's last message, after its last tool call.
   * Never blank: a run without answer text throws instead.
   */
  text: string;
  usage: AgentUsage;
  /** The run ended in an error or was aborted after writing {@link text}. */
  failure?: string;
}

/** A helper failure carrying the run's measured usage. */
export class OneShotError extends Error {
  readonly usage: AgentUsage;
  /** For failed runs without an answer, the classification before adding display context. */
  readonly providerError?: ProviderErrorInfo;

  constructor(
    message: string,
    usage: AgentUsage,
    providerError?: ProviderErrorInfo,
  ) {
    super(message);
    this.name = "OneShotError";
    this.usage = usage;
    if (providerError) this.providerError = providerError;
  }
}

/**
 * The model finished its answer without any text: no error, no cut-off, just
 * nothing to read (for example only reasoning). Carries what it consumed.
 */
export class EmptyAnswerError extends OneShotError {
  constructor(answeredBy: string, usage: AgentUsage) {
    super(
      `${answeredBy} finished its answer without any text, so there is no answer to use.`,
      usage,
    );
    this.name = "EmptyAnswerError";
  }
}

/**
 * The run's text when it is the whole answer. Partial text from a run that
 * failed after writing it throws {@link OneShotError} with that failure and
 * the run's usage, for callers that cannot use a cut-off answer.
 */
export function completeAnswerText(result: OneShotResult): string {
  if (result.failure !== undefined)
    throw new OneShotError(result.failure, result.usage);
  return result.text;
}

/** No model on the request's account can run it. */
export class NoHelperModelError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NoHelperModelError";
  }
}

interface EngineRun extends OneShotResult {
  failureStatus?: number;
  /** The engine saw the provider's structured model-not-found signal. */
  failureModelUnavailable?: true;
  harness: Harness;
  /** `provider/model` that ran the attempt, for errors about its answer. */
  answeredBy: string;
  /** Provider and model to record the run under. */
  recordedProvider: string;
  recordedModel: string;
}

type ResolvedOneShotRequest = OneShotRequest & { credentialProfileId: string };

type AttemptResult =
  | {
      run: EngineRun;
      failure?: RunFailureFacts;
      providerError?: ProviderErrorInfo;
    }
  | { error: unknown; failure?: RunFailureFacts; policyRejection?: true };

/**
 * Run one helper prompt, retrying an automatic account once after a limit, a
 * dead login or a model the account cannot run.
 */
export async function runOneShot(
  request: OneShotRequest,
): Promise<OneShotResult> {
  const unavailable = unavailableHarnessReason(
    undefined,
    request.model.provider,
  );
  if (unavailable) throw new Error(unavailable);
  const requiresEnterprise = sourceRequiresEnterprise(
    [
      ...(request.sourceSessionIds ?? []),
      ...(request.record?.parentSessionId
        ? [request.record.parentSessionId]
        : []),
    ],
    request.requiresEnterprise,
  );
  // Freeze provenance before the picker or engine can yield to deletion/demotion.
  request = { ...request, requiresEnterprise };
  const { profileId } = await resolveSlotAccount({
    ...request.model,
    requiresEnterprise,
    thinkingLevel: request.thinkingLevel,
    ...(request.credentialProfileId !== undefined
      ? { credentialProfileId: request.credentialProfileId }
      : {}),
  });
  let attempt = await runAttempt({
    ...request,
    credentialProfileId: profileId,
  });
  let previousUsage: AgentUsage | undefined;
  const failure = attempt.failure;
  // A failed pin's automatic fallback is still explicit, never a retry license.
  if (
    !request.credentialProfileId?.trim() &&
    (failure?.kind === "quota" ||
      failure?.kind === "rate_limit" ||
      // The refused account is marked by now, so the pick skips it.
      failure?.kind === "model_unavailable" ||
      (failure !== undefined &&
        loginEnded(failure, await gatewayServes(profileId))))
  ) {
    const { pickAccount } = await import("../accountRouter.ts");
    // Failure to find a replacement must not obscure the original outcome.
    const next = await pickAccount({
      model: request.model,
      thinkingLevel: request.thinkingLevel,
      excludeProfileIds: [profileId],
      requiresEnterprise,
      allowDisabledDefault: !requiresEnterprise,
    }).catch(() => null);
    if (
      next?.profileId &&
      next.profileId !== profileId &&
      (!requiresEnterprise || !next.degraded)
    ) {
      const replacement = await runAttempt({
        ...request,
        credentialProfileId: next.profileId,
      });
      // A candidate demoted after selection is unavailable, not a new run failure.
      if (!("error" in replacement && replacement.policyRejection)) {
        if ("run" in attempt) previousUsage = attempt.run.usage;
        attempt = replacement;
      }
    }
  }
  if ("error" in attempt) {
    // A replacement's unmeasured exception must not erase billed first-attempt usage.
    if (previousUsage && Object.keys(previousUsage).length)
      throw new OneShotError(errorText(attempt.error), previousUsage);
    throw attempt.error;
  }
  const { run } = attempt;
  const usage = previousUsage
    ? combinedUsage(previousUsage, run.usage)
    : run.usage;
  if (!run.text.trim())
    throw run.failure !== undefined
      ? new OneShotError(
          `${run.answeredBy} stopped without an answer: ${run.failure}`,
          usage,
          attempt.providerError,
        )
      : new EmptyAnswerError(run.answeredBy, usage);
  return {
    text: run.text,
    usage,
    ...(run.failure !== undefined ? { failure: run.failure } : {}),
  };
}

/** Health and accounting belong to each attempt, including discarded partial output. */
async function runAttempt(
  request: ResolvedOneShotRequest,
): Promise<AttemptResult> {
  // A Claude run executes the id its account resolves. An account not entitled
  // to the model is PA's refusal, before any provider call: no health
  // observation, no failure facts, never a retry.
  let sdkModelId: string | undefined;
  if (request.model.provider === CLAUDE_SDK_PROVIDER) {
    try {
      sdkModelId = await resolveClaudeAccountModel(
        request.credentialProfileId,
        request.model.modelId,
      );
    } catch (err) {
      return { error: err, policyRejection: true };
    }
  }
  const startedAt = Date.now();
  const observation = observeAccountHealth(request.credentialProfileId);
  let healthModelProvider = request.model.provider;
  let healthModelId = request.model.modelId;
  // The concrete id the provider was asked to run: Claude's resolved id, pi's
  // model id. A model-unavailable failure marks exactly this one.
  const executing = (): { executingModelId?: string } => {
    const id = sdkModelId ?? healthModelId;
    return id ? { executingModelId: id } : {};
  };
  let run: EngineRun;
  try {
    assertCurrentEnterpriseAccount(request);
    run =
      sdkModelId !== undefined
        ? await runOnClaude(request, sdkModelId)
        : await runOnPi(request, (provider, modelId) => {
            healthModelProvider = provider;
            healthModelId = modelId;
          });
  } catch (err) {
    const message = errorText(err);
    const statusCode =
      typeof err === "object" &&
      err !== null &&
      "status" in err &&
      typeof err.status === "number"
        ? err.status
        : undefined;
    const modelUnavailable =
      typeof err === "object" &&
      err !== null &&
      "modelUnavailable" in err &&
      err.modelUnavailable === true;
    const failure = runFailureFacts(
      analyzeProviderError(message, {
        provider: healthModelProvider,
        ...(healthModelId ? { model: healthModelId } : {}),
        ...(statusCode !== undefined ? { statusCode } : {}),
        ...(modelUnavailable ? { modelUnavailable: true } : {}),
      }),
      executing(),
    );
    if (err instanceof EnterpriseAccountRequiredError)
      return { error: err, failure, policyRejection: true };
    reportAccountRunFailure(
      request.credentialProfileId,
      failure,
      healthModelProvider,
      observation,
    );
    return { error: err, failure };
  }
  // Keep the original verdict: callers must not classify the display message.
  const providerError =
    run.failure !== undefined
      ? analyzeProviderError(run.failure, {
          provider: healthModelProvider,
          ...(healthModelId ? { model: healthModelId } : {}),
          ...(run.failureStatus !== undefined
            ? { statusCode: run.failureStatus }
            : {}),
          ...(run.failureModelUnavailable ? { modelUnavailable: true } : {}),
        })
      : undefined;
  const failure = providerError
    ? runFailureFacts(providerError, executing())
    : undefined;
  if (failure)
    reportAccountRunFailure(
      request.credentialProfileId,
      failure,
      healthModelProvider,
      observation,
    );
  else
    reportAccountRunWorking(
      request.credentialProfileId,
      healthModelProvider,
      observation,
      healthModelId,
    );
  if (request.record)
    sessionStore.createInternalUsageSession({
      purpose: request.record.purpose,
      title: request.record.title,
      harness: run.harness,
      provider: run.recordedProvider,
      model: run.recordedModel,
      thinkingLevel: request.thinkingLevel,
      requiresEnterprise: request.requiresEnterprise === true,
      ...(request.record.parentSessionId !== undefined
        ? { parentSessionId: request.record.parentSessionId }
        : {}),
      usage: run.usage,
      startedAt,
      completedAt: Date.now(),
    });
  return {
    run,
    ...(failure && providerError ? { failure, providerError } : {}),
  };
}

async function runOnClaude(
  request: ResolvedOneShotRequest,
  sdkModelId: string,
): Promise<EngineRun> {
  const gateway = await serverGatewayAccess(request.credentialProfileId);
  const result = await runClaudeSdkOneShot({
    modelId: request.model.modelId,
    sdkModelId,
    thinkingLevel: request.thinkingLevel,
    credentialProfileId: request.credentialProfileId,
    systemPrompt: request.systemPrompt,
    prompt: request.prompt,
    timeoutMs: request.timeoutMs,
    timeoutMessage: request.timeoutMessage,
    ...(request.tools ? { tools: request.tools } : {}),
    ...(request.maxTurns !== undefined ? { maxTurns: request.maxTurns } : {}),
    ...(request.documents ? { documents: request.documents } : {}),
    ...(gateway ? { gateway } : {}),
  });
  return {
    harness: "claude-sdk",
    // The configured model, and the id its account ran when that differs.
    answeredBy: `${request.model.provider}/${request.model.modelId}${
      sdkModelId === request.model.modelId ? "" : ` (${sdkModelId})`
    }`,
    recordedProvider: "claude",
    recordedModel: request.model.modelId,
    text: result.text,
    usage: agentUsageFromClaude(result.usage),
    ...(result.failure !== undefined ? { failure: result.failure } : {}),
    ...(result.failureStatus !== undefined
      ? { failureStatus: result.failureStatus }
      : {}),
    ...(result.failureModelUnavailable
      ? { failureModelUnavailable: true as const }
      : {}),
  };
}

async function runOnPi(
  request: ResolvedOneShotRequest,
  onModel: (provider: string, modelId: string) => void,
): Promise<EngineRun> {
  if (request.documents?.length)
    throw new Error("Document input needs a Claude model.");
  const model = await piModelFor(request);
  assertCurrentEnterpriseAccount(request);
  if (!model) throw noHelperModel(request);
  onModel(model.provider, model.id);
  const gateway = await serverGatewayAccess(request.credentialProfileId);
  let result;
  try {
    result = await runPiOneShot({
      model,
      credentialProfileId: request.credentialProfileId,
      thinkingLevel: request.thinkingLevel,
      systemPrompt: request.systemPrompt,
      prompt: request.prompt,
      timeoutMs: request.timeoutMs,
      timeoutMessage: request.timeoutMessage,
      ...(request.tools ? { tools: request.tools } : {}),
      ...(gateway ? { gateway } : {}),
    });
  } catch (err) {
    // The gateway serves the account no such model: as if it had none.
    if (err instanceof PiGatewayModelUnavailableError)
      throw noHelperModel(request);
    throw err;
  }
  return {
    harness: "pi",
    answeredBy: `${model.provider}/${model.id}`,
    recordedProvider: "pi",
    recordedModel: model.id,
    text: result.text,
    usage: result.usage,
    ...(result.stopReason
      ? {
          failure:
            result.errorMessage?.trim() ||
            (result.stopReason === "length"
              ? OUTPUT_LIMIT_FAILURE
              : `The model stopped with ${result.stopReason}.`),
        }
      : {}),
  };
}

/**
 * The attempt's server lease under the gateway, else undefined. The link loads
 * on the first run: its static reach includes pi's SDK.
 */
async function serverGatewayAccess(
  profileId: string,
): Promise<EngineGatewayAccess | undefined> {
  const { serverGatewayAccess } = await import("../gatewayLink.ts");
  return serverGatewayAccess(profileId);
}

/** Whether the gateway renews the attempt's login (`loginEnded`). */
async function gatewayServes(profileId: string): Promise<boolean> {
  const profile = credentialProfileById(profileId);
  if (!profile) return false;
  const { gatewayServesProfile } = await import("../gatewayLink.ts");
  return gatewayServesProfile(profile);
}

function noHelperModel(request: ResolvedOneShotRequest): NoHelperModelError {
  return new NoHelperModelError(
    request.noModelMessage ?? "No model is available for this helper run.",
  );
}

function assertCurrentEnterpriseAccount(request: ResolvedOneShotRequest): void {
  if (
    request.requiresEnterprise &&
    !credentialProfileById(request.credentialProfileId)?.enterprise
  )
    throw new EnterpriseAccountRequiredError();
}

function piModelFor(
  request: ResolvedOneShotRequest,
): Promise<PiRegistryModel | undefined> {
  const model = {
    provider: request.model.provider,
    modelId: request.model.modelId,
  };
  return request.modelFallback === "none"
    ? findPiModelExact(model, request.credentialProfileId)
    : selectPiModelWithFallback(model, request.credentialProfileId);
}

/** Sum consumption, but keep the final attempt's context snapshots. */
function combinedUsage(first: AgentUsage, last: AgentUsage): AgentUsage {
  const usage = { ...last };
  for (const key of [
    "inputTokens",
    "outputTokens",
    "cacheReadTokens",
    "cacheCreationTokens",
    "costUSD",
  ] as const) {
    if (first[key] !== undefined || last[key] !== undefined)
      usage[key] = (first[key] ?? 0) + (last[key] ?? 0);
  }
  return usage;
}

function agentUsageFromClaude(usage: ClaudeUsage): AgentUsage {
  return {
    ...(usage.inputTokens !== undefined
      ? { inputTokens: usage.inputTokens }
      : {}),
    ...(usage.outputTokens !== undefined
      ? { outputTokens: usage.outputTokens }
      : {}),
    ...(usage.cacheReadTokens !== undefined
      ? { cacheReadTokens: usage.cacheReadTokens }
      : {}),
    ...(usage.cacheWriteTokens !== undefined
      ? { cacheCreationTokens: usage.cacheWriteTokens }
      : {}),
  };
}
