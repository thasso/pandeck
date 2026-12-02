import type {
  AgentType,
  SessionMode,
  WorktreeProvisionDisplay,
} from "@assistant/shared";
import {
  HostCommandProviderError,
  HostCommandRefusalError,
  type HostCommandResult,
} from "./sessionKit/hostCommandTurn.ts";
import type { RunFailureFacts } from "./session/adapters/contract.ts";
import { localPolicyRunFailure } from "./providerErrors.ts";
import { assertSessionModelEntitled } from "./sessionAccount.ts";
import { ModelUnavailableOnAccountError } from "./settingsModelSlots.ts";
import { parseCommitArgs, parsePrArgs } from "./slashCommands.ts";
import {
  type CommitWorkflowOptions,
  type CommitWorkflowResult,
  runCommitWorkflow,
  toCommitDisplay,
} from "./commitWorkflow.ts";
import { parsePushArgs, runPushWorkflow } from "./pushWorkflow.ts";
import { toLinkedPushDisplay } from "./pushLinks.ts";
import { resetMemorySessionContext } from "./memory/memoryRuntime.ts";
import { memoryScheduler } from "./memory/memoryScheduler.ts";
import { runPrWorkflow, type PrWorkflowPhase } from "./prWorkflow.ts";
import {
  assertNotFinishedSetup,
  assertSessionEnterpriseAccount,
} from "./session/runtimePrompt.ts";
import { sessionCheckoutSide } from "./workers/placement.ts";

/**
 * What a harness reports back from a manual compaction. `skipped` is a normal,
 * non-error outcome — a harness may legitimately refuse (the Claude CLI answers
 * "Not enough messages to compact." on a short conversation) — and renders as
 * plain tool output instead of a compaction card.
 */
export type HostCompactionOutcome =
  | {
      kind: "compacted";
      summary: string;
      /** Context tokens replaced by the summary. */
      tokensBefore: number;
      /** Context tokens after compaction, when the harness measures it. */
      tokensAfter?: number;
      /** First entry retained in context, when the harness exposes one. */
      firstKeptEntryId?: string;
    }
  | { kind: "skipped"; reason: string };

/**
 * What a harness reports back from a context clear. `skipped` is a normal
 * outcome — a session that never sent a turn has no context to drop — and
 * renders as plain tool output instead of a boundary card.
 */
export type HostClearOutcome =
  | {
      kind: "cleared";
      /** Context tokens dropped, when the harness measured a context size. */
      tokensBefore?: number;
    }
  | { kind: "skipped"; reason: string };

/**
 * The uniform surface every harness session exposes so the host (us, not the
 * model) can run a "tool call" — a slash command like `/commit` — and render its
 * result, identical across pi / claude-sdk. A commit is just a tool call WE make,
 * with special rendering for the result; this interface is the one seam each
 * harness implements so the dispatch + workflow live in ONE place
 * ({@link runCommitForHost}) instead of being special-cased per harness.
 *
 * Implemented by `PiLiveSession` and `ClaudeSdkSession`.
 * {@link import("./hub.ts").HarnessDriver} extends this, so any viewed session is
 * usable as a host.
 */
export interface SyntheticToolHost {
  readonly kind: AgentType;
  readonly sessionId: string;
  /**
   * Build/Plan for the session, when the harness has the mode axis. Plan is the
   * user's declared intent for the session, so the git-writing host commands
   * (`/commit`, `/push`, `/pr`) refuse under it — they are user-invoked, but
   * running them against a session the user has parked in Plan is exactly the
   * "wrote anyway" surprise Plan exists to prevent.
   */
  readonly sessionMode?: SessionMode;
  /** The account the session is bound to now, when the harness knows it. */
  readonly credentialProfileId?: string | undefined;
  /** The session's live model selection, when the harness has one. */
  modelSelection?(): {
    model?: { provider: string; id: string } | undefined;
  };
  /** Open a host-driven assistant turn carrying a single in-progress tool block. */
  beginSyntheticTool(
    name: string,
    args: unknown,
  ): { assistantId: string; toolId: string };
  /** Stream progress text into the in-flight synthetic tool block. */
  updateSyntheticTool(output: string): void;
  /**
   * Finish the synthetic turn with plain tool output. `failure` classifies an
   * error the caller decided locally (`localPolicyRunFailure`); without it the
   * runtime reads the error as the session's provider failure.
   */
  finishSyntheticTool(
    toolId: string,
    output: string,
    isError?: boolean,
    failure?: RunFailureFacts,
  ): void;
  /** Drop a normal skipped phase without persisting its wrapper tool turn. */
  discardSyntheticTool(): void;
  /**
   * Finish the synthetic turn with a rich host-command card (commit, push,
   * compaction, context clear, worktree provisioning), which replaces its tool
   * block and is the turn's durable entry.
   */
  finishSyntheticCard(result: HostCommandResult): void;
  /**
   * Compact this session's context, keeping recent history — the one genuinely
   * harness-specific step of `/compact`. pi calls its `AgentSession.compact`;
   * the Claude harness sends the CLI's own `/compact` command. Called INSIDE the
   * synthetic turn opened by {@link runCompactForHost}, so an implementation may
   * stream progress through `updateSyntheticTool`.
   */
  compactContext(customInstructions?: string): Promise<HostCompactionOutcome>;
  /**
   * Drop this session's model context entirely, keeping the app's transcript —
   * the one genuinely harness-specific step of `/clear`. pi resets its session
   * leaf so the next turn starts a new branch; the Claude harness forgets the
   * CLI resume id so the next turn opens a fresh provider session. Called
   * INSIDE the synthetic turn opened by {@link runClearForHost}.
   */
  clearContext(): Promise<HostClearOutcome>;
  /**
   * The minimal session context host slash commands need. `sessionManager` is
   * used by the commit workflow (getBranch + appendCustomEntry); pi returns its
   * engine's tool session manager (so the commit persists into pi's jsonl),
   * Claude sessions return a snapshot-backed duck (no pi persistence). `cwd` is
   * the session's git working directory, used by both `/commit` and `/push`.
   */
  commitWorkflowContext(): { sessionManager: unknown; cwd?: string };
}

/**
 * End a host command's turn with an error Pandeck decided itself. Host commands
 * make no call on the session's own provider except the harness's compaction
 * step ({@link runCompactForHost}), so a refusal, a git or workflow failure, or
 * a helper agent's error (accounted per attempt on the helper's own account,
 * `harnesses/oneShot.ts`) is never the session account's provider evidence:
 * its local-policy facts keep the runtime from re-reading the text.
 */
function finishWithLocalError(
  host: SyntheticToolHost,
  toolId: string,
  err: unknown,
): void {
  host.finishSyntheticTool(
    toolId,
    err instanceof Error ? err.message : String(err),
    true,
    localPolicyRunFailure(),
  );
}

/**
 * Refuse a git-writing host command while the session is in Plan, as a finished
 * error tool turn so the refusal is legible in the transcript. Deliberately
 * neutral wording: v1 Plan is a convention (the shell stays), so the message
 * says what did not run and how to proceed — never that Plan is read-only or
 * enforced.
 */
function refusedInPlan(
  host: SyntheticToolHost,
  name: string,
  commandText: string,
  rawArgs: string,
): boolean {
  if (host.sessionMode !== "plan") return false;
  const { toolId } = host.beginSyntheticTool(name, {
    command: commandText,
    rawArgs,
  });
  finishWithLocalError(
    host,
    toolId,
    `This session is in Plan, so ${name} did not run. Switch the session to Build first.`,
  );
  return true;
}

/**
 * Run `/commit` against any harness, uniformly: open a synthetic tool turn, run
 * the shared commit workflow (streaming progress into the tool block), then
 * render the rich commit card (or an error). The host implementation owns the
 * turn lifecycle, persistence and workspace refresh in its finish* methods.
 */
export async function runCommitForHost(
  host: SyntheticToolHost,
  rawArgs: string,
): Promise<void> {
  assertNotFinishedSetup(host.sessionId);
  const args = parseCommitArgs(rawArgs);
  const commandText = `/commit${rawArgs.trim() ? ` ${rawArgs.trim()}` : ""}`;
  if (refusedInPlan(host, "/commit", commandText, rawArgs)) return;
  const { toolId } = host.beginSyntheticTool("/commit", {
    command: commandText,
    rawArgs,
  });
  try {
    const { sessionManager, cwd } = host.commitWorkflowContext();
    const result: CommitWorkflowResult = await runCommitWorkflow({
      source: "slash",
      sessionManager: sessionManager as NonNullable<
        CommitWorkflowOptions["sessionManager"]
      >,
      sessionKind: host.kind,
      sessionId: host.sessionId,
      ...(cwd !== undefined ? { cwd } : {}),
      side: sessionCheckoutSide(host.sessionId),
      dryRun: args.dryRun,
      force: args.force,
      additionalContext: args.additionalContext,
      commandText,
      onProgress: (message) => host.updateSyntheticTool(message),
    });
    host.finishSyntheticCard({
      kind: "commit",
      commit: toCommitDisplay(result),
    });
  } catch (err) {
    finishWithLocalError(host, toolId, err);
  }
}

/**
 * Run `/push` against any harness, uniformly (same synthetic-tool surface as
 * `/commit`): open a synthetic tool turn, run the app-side push workflow
 * (streaming progress into the tool block), then render plain tool output. See
 * {@link import("./pushWorkflow.ts").runPushWorkflow} for why native push is unavailable.
 */
export async function runPushForHost(
  host: SyntheticToolHost,
  rawArgs: string,
): Promise<void> {
  assertNotFinishedSetup(host.sessionId);
  const args = parsePushArgs(rawArgs);
  const commandText = `/push${rawArgs.trim() ? ` ${rawArgs.trim()}` : ""}`;
  if (refusedInPlan(host, "/push", commandText, rawArgs)) return;
  const { toolId } = host.beginSyntheticTool("/push", {
    command: commandText,
    rawArgs,
  });
  try {
    const { cwd } = host.commitWorkflowContext();
    const side = sessionCheckoutSide(host.sessionId);
    const result = await runPushWorkflow({
      ...(cwd !== undefined ? { cwd } : {}),
      side,
      force: args.force,
      ...(args.remote !== undefined ? { remote: args.remote } : {}),
      ...(args.branch !== undefined ? { branch: args.branch } : {}),
      onProgress: (message) => host.updateSyntheticTool(message),
    });
    host.finishSyntheticCard({
      kind: "push",
      push: await toLinkedPushDisplay(side, result),
    });
  } catch (err) {
    finishWithLocalError(host, toolId, err);
  }
}

/** Run `/pr` as sequential commit, push, and pull-request synthetic turns. */
export async function runPrForHost(
  host: SyntheticToolHost,
  rawArgs: string,
): Promise<void> {
  assertNotFinishedSetup(host.sessionId);
  const args = parsePrArgs(rawArgs);
  const commandText = `/pr${rawArgs.trim() ? ` ${rawArgs.trim()}` : ""}`;
  // /pr is commit + push phases, so it takes the same Plan refusal.
  if (refusedInPlan(host, "/pr", commandText, rawArgs)) return;
  let activeToolId: string | undefined;

  const phaseName = (phase: PrWorkflowPhase): string =>
    phase === "commit" ? "/commit" : phase === "push" ? "/push" : "/pr";

  try {
    const { sessionManager, cwd } = host.commitWorkflowContext();
    const side = sessionCheckoutSide(host.sessionId);
    await runPrWorkflow({
      sessionManager,
      ...(cwd !== undefined ? { cwd } : {}),
      side,
      sessionKind: host.kind,
      sessionId: host.sessionId,
      args,
      commandText,
      presenter: {
        begin(phase, phaseArgs) {
          activeToolId = host.beginSyntheticTool(
            phaseName(phase),
            phaseArgs,
          ).toolId;
          return activeToolId;
        },
        progress(message) {
          host.updateSyntheticTool(message);
        },
        discard() {
          host.discardSyntheticTool();
          activeToolId = undefined;
        },
        finishCommit(result) {
          host.finishSyntheticCard({
            kind: "commit",
            commit: toCommitDisplay(result),
          });
          activeToolId = undefined;
        },
        async finishPush(result) {
          host.finishSyntheticCard({
            kind: "push",
            push: await toLinkedPushDisplay(side, result),
          });
          activeToolId = undefined;
        },
        // The rich pull-request card lives in the store (`pullRequestCards.ts`),
        // injected like an approval; this turn just finishes with plain text.
        finishPullRequestTool(message, isError) {
          if (activeToolId) {
            if (isError) finishWithLocalError(host, activeToolId, message);
            else host.finishSyntheticTool(activeToolId, message, false);
          }
          activeToolId = undefined;
        },
      },
    });
  } catch (err) {
    if (activeToolId) {
      finishWithLocalError(host, activeToolId, err);
      return;
    }
    try {
      const fallback = host.beginSyntheticTool("/pr", {
        command: commandText,
        rawArgs,
      });
      finishWithLocalError(host, fallback.toolId, err);
    } catch {
      // Another run claimed the idle gap between phases. Preserve the original
      // workflow failure for Connection's outer error handler.
      throw err;
    }
  }
}

/** Return the harness-independent server runner for a host slash command. */
/**
 * Host slash commands that touch nothing but the session's OWN context, so the
 * missing-worktree guard does not apply to them: they resolve no cwd, and the
 * app-CWD fallback that guard exists to prevent cannot happen. Refusing one
 * would only strand a session whose checkout vanished — clearing its context is
 * exactly the kind of recovery still worth allowing.
 *
 * Everything else stays guarded by default, which is why this lists the EXEMPT
 * commands rather than the cwd-dependent ones: `/commit`, `/push` and `/pr` act
 * on the checkout, and `/compact` spawns a provider query in the session's cwd.
 */
export const CONTEXT_ONLY_SLASH_COMMANDS: ReadonlySet<string> = new Set([
  "clear",
]);

/**
 * The runner every dispatcher (the viewed session, the prompt queue) calls for
 * a host command. Each runner refuses the finished guided setup conversation
 * first, before any synthetic turn opens (`docs/onboarding.md`): it is
 * read-only once setup is over, and `/compact` would send its frozen setup
 * prompt to the provider.
 */
export function hostSlashCommandRunner(
  name: string,
): ((host: SyntheticToolHost, rawArgs: string) => Promise<void>) | undefined {
  if (name === "commit") return runCommitForHost;
  if (name === "push") return runPushForHost;
  if (name === "pr") return runPrForHost;
  if (name === "compact") return runCompactForHost;
  if (name === "clear") return runClearForHost;
  return undefined;
}

/**
 * Run `/compact` against any harness, uniformly (same synthetic-tool surface as
 * `/commit`): flush pending memory observations BEFORE context is replaced, let
 * the harness compact, then reset the delivered memory snapshot so the next turn
 * re-injects it (Task 96/99) and render the compaction card.
 *
 * A harness that declines to compact reports `skipped`, which is plain tool
 * output and leaves the memory snapshot alone — nothing was replaced.
 */
export async function runCompactForHost(
  host: SyntheticToolHost,
  rawArgs: string,
): Promise<void> {
  // Refused before any synthetic turn, like a busy session.
  assertNotFinishedSetup(host.sessionId);
  // Compaction runs the session's model: an account not entitled to it is
  // refused like a turn, before any synthetic turn or run exists.
  await assertSessionModelEntitled({
    sessionId: host.sessionId,
    credentialProfileId: host.credentialProfileId,
    model: host.modelSelection?.()?.model,
  });
  // Setup may have finished while the check awaited.
  assertNotFinishedSetup(host.sessionId);
  const customInstructions = rawArgs.trim() || undefined;
  const commandText = `/compact${customInstructions ? ` ${customInstructions}` : ""}`;
  const { toolId } = host.beginSyntheticTool("/compact", {
    command: commandText,
    rawArgs,
  });
  // Set only while the harness compacts: the one step that may ask the
  // session's provider, so the only one whose failure is provider evidence.
  let compacting = false;
  try {
    assertSessionEnterpriseAccount(host);
    host.updateSyntheticTool("Compacting session context…");
    // Flush pending observations BEFORE compaction so they are learned from the
    // real conversation rather than the summary; single-flight, so a redundant
    // trigger (e.g. an automatic compaction racing this one) is harmless.
    await memoryScheduler.flushBeforeReset(host.sessionId);
    // Setup may have finished during the flush; compaction is model-backed.
    assertNotFinishedSetup(host.sessionId);
    compacting = true;
    const result = await host.compactContext(customInstructions);
    compacting = false;
    if (result.kind === "skipped") {
      host.finishSyntheticTool(toolId, result.reason, false);
      return;
    }
    resetMemorySessionContext(host.sessionId);
    host.finishSyntheticCard({
      kind: "compaction",
      compaction: {
        summary: result.summary,
        tokensBefore: result.tokensBefore,
        ...(result.tokensAfter !== undefined
          ? { tokensAfter: result.tokensAfter }
          : {}),
        ...(result.firstKeptEntryId
          ? { firstKeptEntryId: result.firstKeptEntryId }
          : {}),
      },
    });
  } catch (err) {
    // Everything around the compaction step is PA's own: the enterprise
    // refusal, the memory flush, the setup check, the card. Inside it, the
    // harness's typed refusals (the listing changed after the check above, a
    // compaction already running, a Stop) are still PA's, made before any
    // provider call; any other error is the provider's, classified as such.
    if (
      !compacting ||
      err instanceof ModelUnavailableOnAccountError ||
      err instanceof HostCommandRefusalError
    ) {
      finishWithLocalError(host, toolId, err);
      return;
    }
    // The harness read the provider's structured answer: keep its facts.
    if (err instanceof HostCommandProviderError) {
      host.finishSyntheticTool(toolId, err.message, true, err.failure);
      return;
    }
    host.finishSyntheticTool(
      toolId,
      err instanceof Error ? err.message : String(err),
      true,
    );
  }
}

/**
 * Run `/clear` against any harness, uniformly (same synthetic-tool surface as
 * `/compact`): flush pending memory observations BEFORE context goes away, let
 * the harness drop it, then reset the delivered memory snapshot so the next turn
 * re-injects it and render the boundary card.
 *
 * `/clear` takes no arguments and is allowed in Plan — it writes nothing outside
 * the session. The mid-turn refusal (a running turn owns the very context this
 * would pull away) is `beginSyntheticTool`'s own, thrown before any turn exists
 * and surfaced by the dispatcher, exactly as for `/compact`: a running-state
 * check AFTER that call would always fire, since opening the synthetic turn is
 * itself what sets the session running.
 */
export async function runClearForHost(host: SyntheticToolHost): Promise<void> {
  assertNotFinishedSetup(host.sessionId);
  const { toolId } = host.beginSyntheticTool("/clear", { command: "/clear" });
  try {
    host.updateSyntheticTool("Clearing session context…");
    // Same ordering as /compact: observations are learned from the real
    // conversation, which only exists until the clear lands.
    await memoryScheduler.flushBeforeReset(host.sessionId);
    const result = await host.clearContext();
    if (result.kind === "skipped") {
      host.finishSyntheticTool(toolId, result.reason, false);
      return;
    }
    resetMemorySessionContext(host.sessionId);
    host.finishSyntheticCard({
      kind: "contextClear",
      contextClear:
        result.tokensBefore !== undefined
          ? { tokensBefore: result.tokensBefore }
          : {},
    });
  } catch (err) {
    finishWithLocalError(host, toolId, err);
  }
}

/**
 * Record an ALREADY-COMPLETED worktree provision as this session's genesis card,
 * through the same synthetic-turn surface the slash commands use.
 *
 * Unlike `/commit` and friends, the work does not happen inside the turn: the
 * checkout has to exist before the session does (a session's cwd is fixed at
 * construction in both harnesses), so the first send provisions first and calls
 * this once the session is live. The card is therefore always terminal, and the
 * whole thing is decoration — a harness that refuses to open a synthetic turn
 * (a queued dev reload, say) must not take the user's turn down with it.
 */
export function recordWorktreeProvisionForHost(
  host: SyntheticToolHost,
  provision: WorktreeProvisionDisplay,
): void {
  try {
    host.beginSyntheticTool("worktree", {
      command: "new worktree",
      branch: provision.branch,
      baseBranch: provision.baseBranch,
    });
    host.finishSyntheticCard({ kind: "worktreeProvision", provision });
  } catch {
    // The worktree exists and the session runs in it; a missing card is cosmetic.
  }
}
