import { isDeepStrictEqual } from "node:util";
import type {
  ApprovalCard,
  WatchChangeApprovalBody,
  WatchChangeSnapshot,
} from "@assistant/shared";
import {
  watchEnded,
  watchHasPendingMatch,
  type WatchCommand,
  type WatchCreate,
  type WatchEdit,
} from "@assistant/shared/watches";
import {
  effectiveWatchState,
  isGithubIssueCommentWatch,
  isGithubIssueWatch,
  isGithubReviewRequestWatch,
  isGithubActionsRunWatch,
  isGithubActionsWorkflowWatch,
  isGithubPullRequestCommentWatch,
  isGithubReviewWatch,
  isGithubSourceWatch,
  isGithubThreadReplyWatch,
  isGithubThreadResolutionWatch,
  isGmailWatch,
  isJiraWatch,
  isSlackWatch,
  reviewRequestsDamaged,
  actionsRunDamaged,
  actionsWorkflowDamaged,
  gmailDamaged,
  sessionBoundTargetAgrees,
  usableProgress,
  watchStore,
  type WatchDefinition,
  type WatchRecord,
} from "../db/watchStore.ts";
import { approvalStore } from "../db/approvalStore.ts";
import type { SessionMeta } from "../db/sessionStore.ts";
import {
  approvalForId,
  createApproval,
  registerApprovalExecutor,
} from "../pendingApprovals.ts";
import { SlackWatchError } from "../slackWatchRead.ts";
import { publishWatchRowsNow } from "../stateTopics.ts";
import {
  agentWatchTarget,
  assertAgentWatch,
  watchAgentCaller,
} from "./watchAgentAuthority.ts";
import {
  changeWatch,
  editedWatchDefinition,
  previewWatchCreate,
  saveWatchCreate,
  watchCreateBinding,
  type WatchCreateBinding,
  type WatchCreatePreview,
} from "./watchCommands.ts";
import {
  connectWatchJira,
  sameWatchAuthority,
  WatchJiraError,
  watchJiraReason,
} from "./watchJira.ts";
import { WatchGithubError, watchGithubBatch } from "./watchGithub.ts";
import { savedReviewDefinition } from "./watchGithubReviews.ts";
import {
  publicThreadReplySettings,
  publicThreadReplySource,
  savedThreadReplyDefinition,
  savedThreadReplyState,
} from "./watchGithubThreadReplies.ts";
import {
  publicThreadResolutionSource,
  savedThreadResolutionState,
} from "./watchGithubThreadResolution.ts";
import {
  publicPullRequestCommentSource,
  savedPullRequestCommentState,
} from "./watchGithubPullRequestComments.ts";
import { publicIssueSource, savedIssueState } from "./watchGithubIssueState.ts";
import {
  publicIssueCommentSource,
  savedIssueCommentState,
} from "./watchGithubIssueComments.ts";
import {
  publicReviewRequestSource,
  savedReviewRequestState,
} from "./watchGithubReviewRequests.ts";
import {
  publicActionsRunSettings,
  publicActionsRunSource,
  savedActionsRunState,
} from "./watchGithubActionsRun.ts";
import {
  publicActionsWorkflowSettings,
  publicActionsWorkflowSource,
  savedActionsWorkflowState,
} from "./watchGithubActionsWorkflow.ts";
import { connectSlackWatch } from "./watchSlack.ts";
import { GmailWatchError, gmailWatchFailure } from "../gmailWatchRead.ts";
import { identifyGmailWatch } from "./watchGmail.ts";
import {
  gmailBindingOf,
  GMAIL_WATCH_TEXTS,
  publicGmailSettings,
  publicGmailSource,
  savedGmailState,
} from "./watchGmailState.ts";

type ControlOperation = "pause" | "resume" | "delete";
export type AgentWatchOperation =
  | { operation: "create"; command: WatchCreate }
  | { operation: "update"; id: string; version: number; edit: WatchEdit }
  | { operation: ControlOperation; id: string; version: number };

const TITLES: Record<WatchChangeApprovalBody["operation"], string> = {
  create: "Create a Watch",
  update: "Edit a Watch",
  pause: "Pause a Watch",
  resume: "Resume a Watch",
  delete: "Remove a Watch",
};

function targetSnapshot(row: SessionMeta): WatchChangeApprovalBody["target"] {
  return {
    sessionId: row.id,
    title: row.title.slice(0, 200),
    archived: row.archivedAt !== undefined,
  };
}

function snapshot(
  definition: WatchDefinition | WatchCreatePreview,
  row?: WatchRecord,
  now = Date.now(),
): WatchChangeSnapshot {
  // A review discussion, discussion resolution, pull request comment, issue,
  // issue comment, review request, Actions run or workflow Watch's card
  // shows only
  // rebuilt scalars: a damaged restore never puts a
  // stored object, pin or foreign key on it. A comment Watch's username is
  // the one entered, never the account ID it was resolved to.
  const { name, source, prompt, frequency, expiresAtMs } =
    definition.source.kind === "githubReviewThreadReply"
      ? {
          ...publicThreadReplySettings(definition),
          source: publicThreadReplySource(definition.source),
        }
      : definition.source.kind === "githubReviewThreadResolved"
        ? {
            ...publicThreadReplySettings(definition),
            source: publicThreadResolutionSource(definition.source),
          }
        : definition.source.kind === "githubPullRequestComment"
          ? {
              ...publicThreadReplySettings(definition),
              source: publicPullRequestCommentSource(definition.source),
            }
          : definition.source.kind === "githubIssueState"
            ? {
                ...publicThreadReplySettings(definition),
                source: publicIssueSource(definition.source),
              }
            : definition.source.kind === "githubIssueComment"
              ? {
                  ...publicThreadReplySettings(definition),
                  source: publicIssueCommentSource(definition.source),
                }
              : definition.source.kind === "githubReviewRequest"
                ? {
                    ...publicThreadReplySettings(definition),
                    source: publicReviewRequestSource(definition.source),
                  }
                : definition.source.kind === "githubActionsRun"
                  ? {
                      ...publicActionsRunSettings(definition),
                      source: publicActionsRunSource(definition.source),
                    }
                  : definition.source.kind === "githubActionsWorkflow"
                    ? {
                        ...publicActionsWorkflowSettings(definition),
                        source: publicActionsWorkflowSource(definition.source),
                      }
                    : definition.source.kind === "gmailThreadReply"
                      ? {
                          // The exact settings reviewed: the sender filter
                          // too, never the account binding.
                          ...publicGmailSettings(definition),
                          source: publicGmailSource(definition.source, true),
                        }
                      : { ...definition, prompt: definition.reaction.prompt };
  const state = row ? effectiveWatchState(row, now) : "active";
  // A damaged discussion resolution, pull request comment, issue or issue
  // comment Watch owes nothing it could deliver.
  const progress = row && usableProgress(row);
  return {
    name,
    source,
    prompt,
    frequency,
    ...(expiresAtMs === undefined ? {} : { expiresAtMs }),
    state,
    // Expiry drops an unadmitted match, but does not stop an attempt already in delivery.
    pendingMatch:
      !!progress &&
      watchHasPendingMatch(progress) &&
      (state !== "expired" || progress.delivery?.state === "delivering"),
  };
}

function liveWatch(id: string): WatchRecord {
  const row = watchStore.get(id);
  if (!row) throw new Error("Watch not found.");
  return row;
}

function prompts(operation: WatchChangeApprovalBody["operation"]): boolean {
  return operation !== "pause" && operation !== "delete";
}

function assertLiveOperation(
  operation: WatchChangeApprovalBody["operation"],
  state: WatchChangeSnapshot["state"],
) {
  if (operation !== "delete" && watchEnded({ state }))
    throw new Error("This Watch has ended.");
}

export async function proposeWatchChange(
  callerId: string,
  toolCallId: string,
  input: AgentWatchOperation,
  signal?: AbortSignal,
): Promise<ApprovalCard> {
  const caller = watchAgentCaller(callerId, true);
  const operation = input.operation;
  const row = operation === "create" ? undefined : liveWatch(input.id);
  const targetId =
    input.operation === "create" ? input.command.sessionId : row!.sessionId;
  if (row) assertAgentWatch(caller, row);
  const target = targetSnapshot(
    agentWatchTarget(caller, targetId, prompts(operation)),
  );
  let settings: WatchChangeSnapshot;
  let before: WatchChangeSnapshot | undefined;
  let context: Record<string, unknown>;
  if (input.operation === "create") {
    // Rechecked at each preview send that supports it and after its last
    // read: a caller or target lost meanwhile sends nothing more.
    const plan = await previewWatchCreate(input.command, signal, () => {
      signal?.throwIfAborted();
      assertTarget(callerId, operation, target);
    });
    // Do not propose against a target that changed while the source resolved.
    assertTarget(callerId, operation, target);
    settings = snapshot(plan.definition);
    context = { createBinding: watchCreateBinding(plan) };
  } else {
    const stored = row!;
    if (stored.version !== input.version)
      throw new Error(
        "This Watch changed. Read it again before proposing a change.",
      );
    const now = Date.now();
    const current = snapshot(stored.definition, stored, now);
    assertLiveOperation(operation, current.state);
    // An edit card would show rebuilt stand-ins as the settings to save. A
    // damaged pull request comment, issue or issue comment Watch's resume
    // card is refused here too, as nothing could ever approve it; other
    // kinds' resume cards are refused at execution, before their account
    // proof.
    if (
      operation === "update" ||
      (operation === "resume" &&
        (isGithubPullRequestCommentWatch(stored) ||
          isGithubIssueWatch(stored) ||
          isGithubIssueCommentWatch(stored) ||
          isGithubReviewRequestWatch(stored) ||
          reviewRequestsDamaged(stored) ||
          isGithubActionsRunWatch(stored) ||
          actionsRunDamaged(stored) ||
          isGithubActionsWorkflowWatch(stored) ||
          actionsWorkflowDamaged(stored) ||
          isGmailWatch(stored) ||
          gmailDamaged(stored)))
    )
      assertUsableWatch(operation, stored);
    if (input.operation === "update") {
      before = current;
      settings = snapshot(
        editedWatchDefinition(stored, input.version, input.edit, now),
        stored,
        now,
      );
    } else if (operation === "pause" || operation === "resume") {
      before = current;
      settings = {
        ...current,
        state: operation === "pause" ? "paused" : "active",
      };
    } else settings = current;
    context = {
      generation: stored.generation,
      version: stored.version,
      // A review request, Actions run or workflow Watch's edit or resume
      // card is bound to the whole definition it was proposed against, validated
      // above and kept on the server: its source, pins, account and settings
      // are never shown on the card. A pause or removal needs none of it, so
      // a damaged definition is never copied into its approval.
      ...((isGithubReviewRequestWatch(stored) ||
        isGithubActionsRunWatch(stored) ||
        isGithubActionsWorkflowWatch(stored) ||
        isGmailWatch(stored)) &&
      (operation === "update" || operation === "resume")
        ? { reviewedDefinition: stored.definition }
        : {}),
    };
  }
  signal?.throwIfAborted();
  return createApproval({
    sessionId: callerId,
    kind: "watchChange",
    title: TITLES[operation],
    sourceToolCallId: toolCallId,
    body: {
      kind: "watchChange",
      operation,
      target,
      settings,
      grantEligible: targetId === callerId,
      ...(row ? { watchId: row.id } : {}),
      ...(before ? { before } : {}),
    },
    context,
  });
}

function assertTarget(
  callerId: string,
  operation: WatchChangeApprovalBody["operation"],
  reviewed: WatchChangeApprovalBody["target"],
) {
  const caller = watchAgentCaller(callerId, true);
  const live = targetSnapshot(
    agentWatchTarget(caller, reviewed.sessionId, prompts(operation)),
  );
  if (live.title !== reviewed.title || live.archived !== reviewed.archived)
    throw new Error(
      "The target session changed. Ask for the Watch change again.",
    );
}

/**
 * A review discussion or discussion resolution Watch whose saved state is
 * damaged can still be paused or removed, but no card edits it (it would
 * save the card's rebuilt stand-ins) or resumes it (its checks and delivery
 * would refuse it anyway). A discussion resolution Watch's edit needs its
 * whole saved state usable, progress included, at the proposal and again at
 * execution. Its resume may be proposed, but execution refuses it before
 * the account proof, and checks a healthy one again after that proof. A
 * pull request comment, issue or issue comment Watch is held the same way,
 * except that its resume is also refused at the proposal, and its resume
 * proves only the account: neither a username nor the issue is read again.
 * So is a review request Watch, whose resume reads no pull request or team,
 * and any record carrying review request evidence that isn't exactly what
 * that kind writes (`reviewRequestsDamaged`), whatever its kind. An Actions
 * run Watch is held the same way: its resume reads no run, and its evidence
 * on any kind (`actionsRunDamaged`) refuses an edit or resume. So does a
 * workflow Watch's (`savedActionsWorkflowState`, `actionsWorkflowDamaged`):
 * its resume reads no workflow and moves neither cursor nor hold. So does a
 * Gmail Watch's (`savedGmailState`, `gmailDamaged`): its resume proves only
 * the account, reads no thread and never takes a new baseline.
 */
function assertUsableWatch(
  operation: WatchChangeApprovalBody["operation"],
  row: WatchRecord,
) {
  if (
    (isGithubThreadReplyWatch(row) &&
      ((operation === "update" &&
        !savedThreadReplyDefinition(row.definition)) ||
        (operation === "resume" && "error" in savedThreadReplyState(row)))) ||
    (isGithubThreadResolutionWatch(row) &&
      (operation === "update" || operation === "resume") &&
      "error" in savedThreadResolutionState(row)) ||
    (isGithubPullRequestCommentWatch(row) &&
      (operation === "update" || operation === "resume") &&
      "error" in savedPullRequestCommentState(row)) ||
    (isGithubIssueWatch(row) &&
      (operation === "update" || operation === "resume") &&
      "error" in savedIssueState(row)) ||
    (isGithubIssueCommentWatch(row) &&
      (operation === "update" || operation === "resume") &&
      "error" in savedIssueCommentState(row)) ||
    (isGithubReviewRequestWatch(row) &&
      (operation === "update" || operation === "resume") &&
      "error" in savedReviewRequestState(row)) ||
    (isGithubActionsRunWatch(row) &&
      (operation === "update" || operation === "resume") &&
      "error" in savedActionsRunState(row)) ||
    (isGithubActionsWorkflowWatch(row) &&
      (operation === "update" || operation === "resume") &&
      "error" in savedActionsWorkflowState(row)) ||
    (isGmailWatch(row) &&
      (operation === "update" || operation === "resume") &&
      "error" in savedGmailState(row)) ||
    ((operation === "update" || operation === "resume") &&
      (reviewRequestsDamaged(row) ||
        actionsRunDamaged(row) ||
        actionsWorkflowDamaged(row) ||
        gmailDamaged(row)))
  )
    throw new Error(new WatchGithubError("progress").message);
}

function assertReviewedWatch(
  body: WatchChangeApprovalBody,
  context: Record<string, unknown>,
) {
  if (!body.watchId) throw new Error("Missing reviewed Watch.");
  const row = liveWatch(body.watchId);
  // An Actions run or workflow Watch whose binding stopped agreeing with its
  // row is no longer one any agent may manage, whatever its card reviewed.
  if (!sessionBoundTargetAgrees(row)) throw new Error("Watch not found.");
  if (
    row.sessionId !== body.target.sessionId ||
    row.generation !== context.generation ||
    row.version !== context.version
  )
    throw new Error(
      "This Watch changed after the proposal. Ask for the change again.",
    );
  if (
    !isJiraWatch(row) &&
    !isSlackWatch(row) &&
    !isGithubSourceWatch(row) &&
    !isGmailWatch(row)
  )
    throw new Error("This Watch's source is not supported.");
  if (row.definition.source.kind !== body.settings.source.kind)
    throw new Error(
      "This Watch changed after the proposal. Ask for the change again.",
    );
  // A review request, Actions run or workflow Watch's edit or resume needs
  // the very
  // definition its card was proposed against, however it got replaced: a
  // missing binding never falls back to the stored one. A pause or removal
  // stays safe.
  if (
    (isGithubReviewRequestWatch(row) ||
      isGithubActionsRunWatch(row) ||
      isGithubActionsWorkflowWatch(row) ||
      isGmailWatch(row) ||
      body.settings.source.kind === "githubReviewRequest" ||
      body.settings.source.kind === "githubActionsRun" ||
      body.settings.source.kind === "githubActionsWorkflow" ||
      body.settings.source.kind === "gmailThreadReply") &&
    (body.operation === "update" || body.operation === "resume") &&
    !isDeepStrictEqual(context.reviewedDefinition, row.definition)
  )
    throw new Error(
      "This Watch changed after the proposal. Ask for the change again.",
    );
  assertLiveOperation(body.operation, effectiveWatchState(row, Date.now()));
  assertUsableWatch(body.operation, row);
  return row;
}

/**
 * The Watch's own saved account must still be the connected one. Returns the
 * synchronous check the resume repeats right before its write. A GitHub
 * proof runs `beforeDispatch` at each actual send (after a gateway queue
 * wait, before every busy retry); its throw leaves the proof unsent and
 * reaches the caller unchanged.
 */
async function assertResumeConnection(
  row: WatchRecord,
  beforeDispatch?: () => void,
): Promise<() => void> {
  // A review Watch restored without its exact source and pins proves
  // nothing: an unbound proof would resume it under today's account. A
  // review discussion Watch's whole saved state was checked with the row.
  if (isGithubReviewWatch(row) && !savedReviewDefinition(row.definition))
    throw new Error(new WatchGithubError("progress").message);
  if (isGithubSourceWatch(row)) {
    const { source, authority } = row.definition;
    const [owner, repo] = source.repo.split("/") as [string, string];
    const reason = (error: unknown) =>
      new Error(
        error instanceof WatchGithubError
          ? error.message
          : "Couldn't check the Watch's GitHub connection. Try again.",
      );
    let refused: { error: unknown } | undefined;
    const guard = beforeDispatch && {
      beforeDispatch: () => {
        try {
          beforeDispatch();
        } catch (error) {
          refused = { error };
          throw error;
        }
      },
    };
    try {
      const github = await watchGithubBatch({
        signal: AbortSignal.timeout(45_000),
        ...guard,
      }).connect({ owner, repo }, authority);
      github.assertCurrent();
      // The proven connection, kept to the write: a disable or new token
      // after the proof must not resume the Watch.
      return () => {
        try {
          github.assertCurrent();
        } catch (error) {
          throw reason(error);
        }
      };
    } catch (error) {
      if (refused?.error === error) throw error;
      throw reason(error);
    }
  }
  if (isGmailWatch(row)) {
    // Checked with the row (`assertUsableWatch`): a damaged binding is
    // never proven, so a resume never adopts today's account.
    if ("error" in savedGmailState(row))
      throw new Error(GMAIL_WATCH_TEXTS.progress);
    let refused: { error: unknown } | undefined;
    const demand = () => {
      if (!beforeDispatch) return true;
      try {
        beforeDispatch();
        return true;
      } catch (error) {
        refused ??= { error };
        return false;
      }
    };
    try {
      // The account only: no thread read, cursor or new baseline.
      const live = await identifyGmailWatch({
        expected: gmailBindingOf(row.definition.authority),
        signal: AbortSignal.timeout(45_000),
        demand,
      });
      if (!live.isCurrent()) throw new GmailWatchError("identity_changed");
      // The proven connection, kept to the write.
      return () => {
        if (!live.isCurrent())
          throw new Error(new GmailWatchError("identity_changed").message);
      };
    } catch (error) {
      if (refused) throw refused.error;
      throw new Error(gmailWatchFailure(error).message);
    }
  }
  if (isSlackWatch(row)) {
    try {
      const live = await connectSlackWatch({
        expected: row.definition.authority,
        signal: AbortSignal.timeout(45_000),
      });
      await live.assertCurrent();
      if (!live.isCurrent()) throw new SlackWatchError("identity_changed");
    } catch (error) {
      throw new Error(
        error instanceof SlackWatchError
          ? error.message
          : "Couldn't check the Watch's Slack connection. Try again.",
      );
    }
    return () => {};
  }
  try {
    const jira = await connectWatchJira(AbortSignal.timeout(45_000));
    if (!sameWatchAuthority(row, jira))
      throw new WatchJiraError(
        "Restore the Watch's Jira connection to resume it.",
      );
    await jira.assertCurrent();
    if (!jira.isCurrent())
      throw new WatchJiraError(
        "The Jira connection changed. Ask for the Watch change again.",
      );
  } catch (error) {
    throw new Error(watchJiraReason(error));
  }
  return () => {};
}

/** The record an approval executor was handed as authorized. */
type AuthorizedRecord = {
  readonly card: ApprovalCard;
  readonly context: Record<string, unknown>;
};

/** The sources whose changes run only the record as it was authorized. */
const PINNED_SOURCES: ReadonlySet<string> = new Set([
  "githubReviewRequest",
  "githubActionsRun",
  "githubActionsWorkflow",
  "gmailThreadReply",
]);

/**
 * Whether any card in play, or the Watch it names, is a review request,
 * Actions run or workflow one: the card handed to execution, the record as authorized,
 * the live record, or the stored Watch. A replaced card can't take its run
 * out of the check, whichever kind it now names.
 */
function reviewRequestChange(cards: Array<ApprovalCard | undefined>): boolean {
  return cards.some((card) => {
    const body = card?.body;
    if (body?.kind !== "watchChange") return false;
    const row = body.watchId ? watchStore.get(body.watchId) : undefined;
    return (
      PINNED_SOURCES.has(body.settings.source.kind) ||
      (!!body.before && PINNED_SOURCES.has(body.before.source.kind)) ||
      (!!row &&
        (isGithubReviewRequestWatch(row) ||
          isGithubActionsRunWatch(row) ||
          isGithubActionsWorkflowWatch(row) ||
          isGmailWatch(row)))
    );
  });
}

/**
 * The executing identity of a record: its ID, caller session, approval
 * kind, executing status, reviewed body and private context, exactly as
 * authorized.
 */
function sameExecution(
  authorized: AuthorizedRecord,
  card: ApprovalCard,
  context: Record<string, unknown>,
): boolean {
  return (
    card.id === authorized.card.id &&
    card.sessionId === authorized.card.sessionId &&
    card.kind === authorized.card.kind &&
    card.status === "executing" &&
    authorized.card.status === "executing" &&
    isDeepStrictEqual(card.body, authorized.card.body) &&
    isDeepStrictEqual(context, authorized.context)
  );
}

async function executeWatchChange(
  card: ApprovalCard,
  context: Record<string, unknown>,
  assertAuthorized?: () => void,
  authorized?: AuthorizedRecord,
) {
  const body = card.body;
  if (
    !assertAuthorized ||
    body.kind !== "watchChange" ||
    body.grantEligible !== (body.target.sessionId === card.sessionId)
  )
    throw new Error("Invalid Watch approval.");
  // A review request change runs only the record as it was authorized,
  // before its executing card was broadcast: the card handed here, and the
  // stored record at every guard, must still be that one.
  const pinned = reviewRequestChange([
    card,
    authorized?.card,
    approvalForId(card.id),
  ]);
  const changed = () =>
    new Error("This Watch approval changed. Ask for the change again.");
  if (pinned && (!authorized || !sameExecution(authorized, card, context)))
    throw changed();
  const trusted = pinned ? authorized : undefined;
  const { operation, settings } = body;
  // An issue, issue comment, review request, Actions run or workflow Watch's
  // resume,
  // like a create, runs only while its card is still the executing one:
  // rechecked at every send of its account proof too.
  const issueResume =
    operation === "resume" &&
    (settings.source.kind === "githubIssueState" ||
      settings.source.kind === "githubIssueComment" ||
      settings.source.kind === "githubReviewRequest" ||
      settings.source.kind === "githubActionsRun" ||
      settings.source.kind === "githubActionsWorkflow" ||
      settings.source.kind === "gmailThreadReply");
  const assertAllowed = () => {
    assertAuthorized();
    if (
      ((operation === "create" && settings.source.kind !== "jiraComment") ||
        issueResume) &&
      approvalForId(card.id)?.status !== "executing"
    )
      throw new Error("This Watch approval is no longer executing.");
    if (trusted) {
      const current = approvalForId(card.id);
      const stored = approvalStore.get(card.id);
      if (
        !current ||
        !stored ||
        !sameExecution(trusted, current, stored.context)
      )
        throw changed();
    }
    assertTarget(card.sessionId, operation, body.target);
  };
  assertAllowed();
  let id: string;
  if (operation === "create") {
    const binding = context.createBinding as WatchCreateBinding | undefined;
    const { source } = settings;
    // The card's source and the pinned server context must be the same one.
    if (
      !binding?.authority ||
      (source.kind === "jiraComment"
        ? JSON.stringify(binding.source) !== JSON.stringify(source)
        : !isDeepStrictEqual(binding.source, source))
    )
      throw new Error("Missing reviewed Watch connection.");
    // An Actions run card names Once or nothing: never run it otherwise.
    if (source.kind === "githubActionsRun" && settings.frequency !== "once")
      throw new Error("Invalid Watch approval.");
    const common = {
      kind: "create" as const,
      sessionId: body.target.sessionId,
      name: settings.name,
      prompt: settings.prompt,
      frequency: settings.frequency,
      ...(settings.expiresAtMs === undefined
        ? {}
        : { expiresAtMs: settings.expiresAtMs }),
    };
    id = await saveWatchCreate(
      source.kind === "githubCi"
        ? {
            ...common,
            source: source.kind,
            repo: source.repo,
            ...(source.sha !== undefined
              ? { sha: source.sha }
              : { number: source.number }),
            event: source.event,
            start: source.start.kind,
          }
        : source.kind === "githubReviewThreadReply" ||
            source.kind === "githubReviewThreadResolved"
          ? {
              ...common,
              source: source.kind,
              repo: source.repo,
              number: source.number,
              rootCommentId: source.rootCommentId,
              start: source.start.kind,
            }
          : source.kind === "githubPullRequestComment" ||
              source.kind === "githubIssueComment"
            ? {
                ...common,
                source: source.kind,
                repo: source.repo,
                number: source.number,
                ...(source.authors === "user"
                  ? { authors: source.authors, authorLogin: source.authorLogin }
                  : { authors: source.authors }),
                start: source.start.kind,
              }
            : source.kind === "githubPullRequestReview"
              ? {
                  ...common,
                  source: source.kind,
                  repo: source.repo,
                  number: source.number,
                  event: source.event,
                  start: source.start.kind,
                }
              : source.kind === "githubPullRequestState"
                ? {
                    ...common,
                    source: source.kind,
                    repo: source.repo,
                    number: source.number,
                    event: source.event,
                    start: source.start.kind,
                  }
                : source.kind === "githubIssueState"
                  ? {
                      ...common,
                      source: source.kind,
                      repo: source.repo,
                      number: source.number,
                      event: source.event,
                      start: source.start.kind,
                    }
                  : source.kind === "githubActionsWorkflow"
                    ? {
                        ...common,
                        source: source.kind,
                        repo: source.repo,
                        workflowFile: source.workflowFile,
                        event: source.event,
                      }
                    : source.kind === "githubActionsRun"
                      ? {
                          ...common,
                          // Always Once: the reviewed card says so, and the
                          // create refuses anything else.
                          frequency: "once" as const,
                          source: source.kind,
                          repo: source.repo,
                          runId: source.runId,
                        }
                      : source.kind === "githubReviewRequest"
                        ? {
                            ...common,
                            source: source.kind,
                            repo: source.repo,
                            recipient: source.recipient,
                            start: source.start.kind,
                          }
                        : source.kind === "gmailThreadReply"
                          ? {
                              ...common,
                              source: source.kind,
                              threadId: source.threadId,
                              ...(source.senderEmail === undefined
                                ? {}
                                : { senderEmail: source.senderEmail }),
                            }
                          : source.kind === "slackThreadReply"
                            ? {
                                ...common,
                                source: source.kind,
                                channelId: source.channelId,
                                threadTs: source.threadTs,
                                ...(source.actorUserId
                                  ? { actorUserId: source.actorUserId }
                                  : {}),
                                start: source.start.kind,
                              }
                            : {
                                ...common,
                                issueKey: source.issueKey,
                                ...(source.authorAccountId
                                  ? { authorAccountId: source.authorAccountId }
                                  : {}),
                                ...(source.start.kind === "afterComment"
                                  ? { afterCommentId: source.start.commentId }
                                  : {}),
                              },
      assertAllowed,
      binding,
    );
  } else {
    let row = assertReviewedWatch(body, context);
    if (operation === "resume") {
      // Starting checks/delivery must not approve resuming under a replacement identity.
      const assertConnection = await assertResumeConnection(
        row,
        issueResume
          ? () => {
              assertAllowed();
              assertReviewedWatch(body, context);
            }
          : undefined,
      );
      assertAllowed();
      row = assertReviewedWatch(body, context);
      assertConnection();
    }
    id = row.id;
    const command: Exclude<WatchCommand, { kind: "create" }> =
      operation === "update"
        ? {
            kind: "update",
            id,
            version: row.version,
            edit: {
              name: settings.name,
              frequency: settings.frequency,
              prompt: settings.prompt,
              expiresAtMs: settings.expiresAtMs ?? null,
            },
          }
        : operation === "delete"
          ? { kind: "delete", id }
          : { kind: "setPaused", id, paused: operation === "pause" };
    // No await between the live checks and the shared command's synchronous write.
    await changeWatch(command, () => false);
  }
  publishWatchRowsNow();
  return { resultSummary: `${TITLES[operation]}: ${settings.name} (${id}).` };
}

registerApprovalExecutor("watchChange", { execute: executeWatchChange });
