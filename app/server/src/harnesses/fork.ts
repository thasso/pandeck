/**
 * Forking a session on either engine (`docs/agent-harnesses.md` step 11d). The
 * client names OUR log entry; each engine branches at its own native id, so
 * each translates the pick into its own cut and refuses one it cannot make.
 * The caller keeps what is not the engine's: resolving the session, the
 * persona guard, the view and what the client is told.
 */
import {
  isHarness,
  savedHarnessDriveRefusal,
  type AgentType,
  type Harness,
} from "@assistant/shared";
import { assertSessionDrive, sessionDriveRefusal } from "./sessionDrive.ts";
import { claudeSdkStore } from "../claudeSdk/claudeSdkStore.ts";
import { claudeTranscriptHolder } from "../claudeSdk/profileSessionStore.ts";
import type { SessionEngineBinding } from "../db/sessionEngineBinding.ts";
import { sessionStore } from "../db/sessionStore.ts";
import {
  getWorktree,
  linkSessionToWorktree,
  worktreeIdForSession,
} from "../db/worktreeStore.ts";
import { admitWorktreeHolder } from "../db/worktreeAdmission.ts";
import type { LiveSession } from "../harness.ts";
import { piStore } from "../piSdk/piStore.ts";
import { sessionRuntime } from "../session/runtimeInstance.ts";
import { beginWorktreeFork } from "../session/sessionRunLease.ts";
import { piNativeFile } from "../sessionStorage.ts";
import { isMainWorktreeId } from "../worktrees/worktreeResolve.ts";
import { broadcastWorktreeEdgeChange } from "../worktrees/worktrees.ts";
import { inheritCompactionWindow } from "./compactionWindow.ts";

/** The native anchors OUR log holds around the picked entry. */
type ForkAnchors = ReturnType<typeof sessionRuntime.forkAnchors>;

/** A fork the client asked for, at an entry its session still has. */
interface ForkRequest {
  id: string;
  kind: AgentType;
  file: string;
  /** OUR id for the row the user picked; the fork's lineage carries it. */
  entryId: string;
  position: "before" | "at";
  anchors: ForkAnchors;
  /**
   * The binding to cut, when the session switched engines; absent, the engine
   * cuts what the session's row and its own record name, as before.
   */
  binding?: SessionEngineBinding;
}

/** A fork refused before anything was written, or one ready to run. */
type PreparedFork = { refusal: string } | { fork(): Promise<LiveSession> };

interface ForkCheckout {
  expectedWorktreeId: string | undefined;
  unlinked: boolean;
}

type EngineFork =
  { refusal: string } | { fork(checkout: ForkCheckout): Promise<LiveSession> };

/**
 * Check that the engine can make the fork, then hand back the step that makes
 * it. A refusal comes before anything is written for the child.
 *
 * A session that switched engines is cut by the engine binding that OWNS the
 * chosen entry (`docs/session-runtime-switching.md` "Forks"), which need not be
 * the active one: its harness, native session, account, model and effort. Only
 * that native session's own entries can name the cut. The child starts with
 * that one binding.
 */
export function prepareFork(
  harness: Harness,
  request: ForkRequest,
): PreparedFork {
  const refusal = sessionDriveRefusal(request.id);
  if (refusal) return { refusal };
  const owner = owningBinding(request);
  const engine = owner?.binding.harness ?? harness;
  if (!isHarness(engine)) return { refusal: savedHarnessDriveRefusal(engine)! };
  const prepared = engines[engine](owner ? { ...request, ...owner } : request);
  if ("refusal" in prepared) return prepared;
  return {
    fork: async () => {
      assertSessionDrive(request.id);
      // Capture, admit and hold without yielding to removal. Main still links
      // but is never held; a checkout that is already removed does neither.
      const edge = worktreeIdForSession(request.id);
      const spawned = edge !== undefined && !isMainWorktreeId(edge);
      const removed = spawned && getWorktree(edge)?.status === "removed";
      const linkTo = removed ? undefined : edge;
      if (linkTo) admitWorktreeHolder(linkTo, "execution");
      const release = linkTo && spawned ? beginWorktreeFork(linkTo) : undefined;
      try {
        const live = await prepared.fork({
          expectedWorktreeId: edge,
          unlinked: removed,
        });
        // Both stores checked the captured edge when picking the child's cwd.
        // A later relink of the parent cannot retarget this child. The DB link
        // still checks admission, under the same hold as the engine work.
        if (linkTo) {
          linkSessionToWorktree(live.sessionId, linkTo);
          broadcastWorktreeEdgeChange();
        }
        await inheritCompactionWindow(request.id, live);
        return live;
      } finally {
        release?.();
      }
    },
  };
}

/**
 * The binding that wrote the chosen entry, and the anchors read within its
 * native session, for a session with more than one binding. A session that
 * never switched answers undefined and forks exactly as it always did.
 *
 * A binding owns the log entries from its `startedSeq` up to the next
 * binding's. Its native session also holds what the bindings it resumed
 * (`resumedSeq`, a return) wrote, so those entries may name the cut too; an
 * entry another native session wrote never does.
 */
function owningBinding(
  request: ForkRequest,
): { binding: SessionEngineBinding; anchors: ForkAnchors } | undefined {
  const all = sessionStore.bindings(request.id);
  const seq = request.anchors.seq;
  if (all.length < 2 || seq === undefined) return undefined;
  const ordered = [...all].sort((a, b) => a.seq - b.seq);
  const owner = ordered.filter((binding) => binding.startedSeq <= seq).at(-1);
  if (!owner) return undefined;
  const range = (binding: SessionEngineBinding) => {
    const next = ordered.find((other) => other.seq === binding.seq + 1);
    return { from: binding.startedSeq, to: next?.startedSeq ?? Infinity };
  };
  const chain = [range(owner)];
  const seen = new Set([owner.seq]);
  for (
    let resumed = owner.resumedSeq;
    resumed !== undefined && !seen.has(resumed);
  ) {
    seen.add(resumed);
    const earlier = ordered.find((binding) => binding.seq === resumed);
    if (!earlier) break;
    chain.push(range(earlier));
    resumed = earlier.resumedSeq;
  }
  const anchors = sessionRuntime.forkAnchors(
    request.id,
    request.entryId,
    (entrySeq) =>
      chain.some(({ from, to }) => entrySeq >= from && entrySeq < to),
  );
  return { binding: owner, anchors };
}

const NO_ANCHOR =
  "Failed to fork session: this message has no provider anchor to branch from.";

const engines: Record<Harness, (request: ForkRequest) => EngineFork> = {
  /**
   * The SDK slices its transcript INCLUSIVELY, so the two positions differ only
   * in where the cut lands: "at" keeps the chosen assistant turn, while
   * "before" cuts at the turn PRECEDING the chosen prompt. Both the native cut
   * and OUR slice stop at the same entry.
   */
  "claude-sdk": ({ id, entryId, position, anchors, binding }) => {
    const cut =
      position === "at"
        ? { anchor: anchors.own, entryId }
        : { anchor: anchors.previous, entryId: anchors.previousEntryId };
    if (!cut.anchor || !cut.entryId)
      return {
        refusal:
          position === "at"
            ? NO_ANCHOR
            : "Failed to fork session: there is nothing before this prompt to branch from.",
      };
    const { anchor, entryId: keepThroughEntryId } = cut;
    return {
      fork: async (checkout) =>
        claudeSdkStore.forkSession(id, {
          ...checkout,
          anchor,
          keepThroughEntryId,
          ...(binding ? { binding: await claudeBindingCut(id, binding) } : {}),
          forkOrigin: {
            harness: "claude-sdk",
            parentSessionId: id,
            parentEntryId: entryId,
            position,
            createdAt: Date.now(),
          },
        }),
    };
  },

  pi: ({ id, kind, file: activeFile, entryId, position, anchors, binding }) => {
    // Every pi binding's transcript is the app id's (D1), whichever engine is
    // active now.
    const file = binding
      ? piNativeFile(id, binding.nativeSessionId ?? id)
      : activeFile;
    // pi branches FROM the selected native entry (it walks to the parent itself
    // for a "before" fork), so it always wants that entry's OWN anchor. Our log
    // id in its place would reach the store as an id it cannot resolve.
    if (!anchors.own) return { refusal: NO_ANCHOR };
    const cut = piForkCut(id, entryId, position, anchors);
    // An "at" fork whose turn end cannot be named on BOTH sides is refused
    // rather than cut: our copy always runs to the end of the turn, so
    // branching pi anywhere earlier hands the child tool calls whose results
    // nothing holds.
    if (!cut.anchor)
      return {
        refusal:
          "Failed to fork session: this turn has no provider anchor for its end to branch from.",
      };
    // OUR cut is validated BEFORE pi branches: its branch writes a session file
    // that nothing would reference if the copy then proved impossible, and
    // unlike the Claude path there is nothing to undo.
    if (cut.logCut && !sessionRuntime.canForkLogAt(id, cut.logCut))
      return {
        refusal: "Cannot fork: selected message is no longer available.",
      };
    const { anchor, logCut } = cut;
    return {
      fork: async (checkout) => {
        // `entryId` travels alongside the native anchor: the fork's recorded
        // lineage must carry OUR id, since the client resolves `parentEntryId`
        // against its own transcript and pi's ids name nothing there.
        const live = await piStore.forkSession(
          kind,
          file,
          anchor,
          position,
          entryId,
          {
            ...checkout,
            ...(binding
              ? { credentialProfileId: binding.credentialProfileId }
              : {}),
          },
        );
        // Seed the child's durable transcript. pi branches its OWN session
        // file and leaves our log untouched, so without this the fork opens on
        // an empty chat beside a pi session carrying the whole history. (The
        // Claude store does it inside its fork, where the session record is
        // derived from the same copy.)
        if (logCut) sessionRuntime.forkLog(id, live.sessionId, logCut);
        return live;
      },
    };
  },
};

/**
 * What a Claude fork of an earlier binding cuts and runs on, not the record's:
 * its native session, read from the account that holds it now
 * ({@link nativeAccount}), and its model and effort.
 */
async function claudeBindingCut(
  sessionId: string,
  binding: SessionEngineBinding,
) {
  const native = binding.nativeSessionId;
  const account = native
    ? await nativeAccount(sessionId, binding, native)
    : binding.credentialProfileId;
  return {
    ...(native ? { nativeSessionId: native } : {}),
    ...(account ? { credentialProfileId: account } : {}),
    ...(binding.model ? { modelId: binding.model } : {}),
    ...(binding.thinkingLevel ? { thinkingLevel: binding.thinkingLevel } : {}),
  };
}

/**
 * The account whose store holds `native`, `binding`'s Claude transcript, now.
 *
 * Where it went is derived first ({@link nativeHolder}) and then checked on
 * disk, because one move is not recorded: an in-place account move carries
 * only the active binding's CURRENT native session, so one a /clear replaced
 * stays on an account the binding no longer names. Then the session's other
 * Claude accounts (newest binding first) and every Claude account are asked,
 * the set the delete sweep scans. Native ids are the SDK's UUIDs, so a store
 * holding this one holds this session's transcript. When none does, the
 * derived account stands and the fork fails at its load as before.
 */
async function nativeAccount(
  sessionId: string,
  binding: SessionEngineBinding,
  native: string,
): Promise<string | undefined> {
  const derived = nativeHolder(sessionId, binding, native).credentialProfileId;
  const chain = sessionStore
    .bindings(sessionId)
    .filter((other) => other.harness === binding.harness)
    .sort((a, b) => b.seq - a.seq)
    .flatMap((other) =>
      other.credentialProfileId ? [other.credentialProfileId] : [],
    );
  return (
    (await claudeTranscriptHolder(native, [
      ...(derived ? [derived] : []),
      ...chain,
    ])) ?? derived
  );
}

/**
 * The binding whose account `native`, `binding`'s native Claude transcript, was
 * last moved to. A return resumes the newest Claude binding's native session
 * as it ended (`planResume` in `engineSwitch.ts`), copying it to the return's
 * account and removing the earlier copy. So a return (`resumedSeq`) moved
 * `native` on only while the binding it resumed still named it; once a /clear
 * gave that binding a new native session, later returns moved the new one and
 * `native` stayed with it. Never inferred from equal native ids of unrelated
 * bindings.
 */
function nativeHolder(
  sessionId: string,
  binding: SessionEngineBinding,
  native: string,
): SessionEngineBinding {
  const all = sessionStore.bindings(sessionId);
  let holder = binding;
  const seen = new Set([binding.seq]);
  while (holder.nativeSessionId === native) {
    const next = all
      .filter(
        (other) =>
          other.resumedSeq === holder.seq &&
          other.harness === binding.harness &&
          !seen.has(other.seq),
      )
      .sort((a, b) => b.seq - a.seq)[0];
    if (!next) break;
    seen.add(next.seq);
    holder = next;
  }
  return holder;
}

/**
 * The two halves of a pi fork, which must name the SAME point: the native id
 * pi branches at, and OUR log entry the copy runs through.
 *
 * "before" is the simpler half: pi walks to the selected prompt's PARENT, so
 * we copy through the entry immediately preceding that prompt in our log —
 * anchored or not, because a copy needs no anchor. Cutting at the nearest
 * ANCHORED entry instead would drop a turn that was left unbound (the
 * reconciliation refuses a turn it cannot place with certainty) from the
 * child's transcript while pi's branch still carries it in context. For the
 * first prompt there is nothing before it, so the copy is empty — which is
 * what pi answers with a fresh session too.
 *
 * "at" takes the work, because ONE of our assistant entries is the whole pi
 * turn: natively that turn is `assistant(call) → result → … → final
 * assistant`, while our log holds the aggregated entry followed by its tool
 * results. So the two cuts run to each transcript's own end of that turn — our
 * copy through the last owned tool result (`forkCutEntryId`), pi through the
 * turn's terminal native id (`ownTurnEnd`, which the post-turn scan resolved).
 * Cutting pi at the entry's own native message instead would hand the child
 * tool calls whose results nothing holds and drop the turn's final answer,
 * while our copy showed both.
 *
 * An entry anchored BEFORE turn ends were resolved has no `ownTurnEnd`, and
 * its `own` is whatever that older binding recorded — the message that OPENED
 * the turn, not its end. Those keep the rule they were written under: cut pi
 * at the anchor of OUR turn-end entry, the last row both transcripts agree on.
 * When that entry carries no anchor either — the common shape of a legacy
 * multi-cycle turn, whose positional binding stopped before its tool results —
 * there is NO id that names the end of the turn, so the fork is refused
 * (`anchor` undefined) rather than cut at the opening message: our copy would
 * carry results and a final answer the child's provider context never got.
 * Nothing here repairs such a binding.
 */
function piForkCut(
  id: string,
  entryId: string,
  position: "before" | "at",
  anchors: ForkAnchors,
): { anchor?: string; logCut?: string } {
  if (position === "before")
    return {
      anchor: anchors.own!,
      ...(anchors.precedingEntryId ? { logCut: anchors.precedingEntryId } : {}),
    };
  const logCut = sessionRuntime.forkCutEntryId(id, entryId) ?? entryId;
  if (anchors.ownTurnEnd) return { anchor: anchors.ownTurnEnd, logCut };
  // Legacy binding: only OUR turn-end entry's own anchor can name the end.
  const legacyTurnEndAnchor = sessionRuntime.forkAnchors(id, logCut).own;
  return legacyTurnEndAnchor
    ? { anchor: legacyTurnEndAnchor, logCut }
    : { logCut };
}
