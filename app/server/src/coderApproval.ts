import type { CoderProposal, CoderQueued } from "@assistant/shared/gatewayUi";
import { CODER_UNCERTAIN, nothingChanged } from "./coderOutcome.ts";
import { registerApprovalExecutor } from "./pendingApprovals.ts";
import type { RemoteCoderApproval } from "./remoteCoder.ts";

function summary(proposal: CoderProposal, answer: CoderQueued): string {
  const { workspaceName: name, build } = answer;
  const number = `(build #${build.number})`;
  switch (proposal.impact) {
    case "create_start":
      return `Creation of ${name} queued ${number}. Check that it started.`;
    case "start_version":
      return `Start of ${name} at ${proposal.toVersion.name} with the new values queued ${number}. Check that it started.`;
    case "restart_active":
      return `Stop of ${name} queued ${number}. Coder starts it at the template's active version only after the stop succeeds; check that it started.`;
    case "stop":
      return `Stop of ${name} queued ${number}.`;
    case "delete":
      return `Deletion of ${name} queued ${number}. The workspace and its disk are destroyed when the build finishes; check that it is gone.`;
  }
}

/** Register even on a non-client boot so stored cards fail closed. Only boot receives the installer. */
export function registerCoderApproval(): (
  approval: RemoteCoderApproval,
) => void {
  let port: RemoteCoderApproval | undefined;
  registerApprovalExecutor("coderWorkspace", {
    async execute(card, _context, assertAuthorized) {
      if (card.body.kind !== "coderWorkspace" || card.status !== "executing")
        throw new Error("This Coder approval is not executing.");
      if (!port) throw new Error(nothingChanged("gateway_unavailable"));
      const { kind: _kind, ...proposal } = card.body;
      assertAuthorized?.();
      const call = await port.apply(proposal).catch(() => {
        throw new Error(CODER_UNCERTAIN);
      });
      if (call.outcome === "notSent")
        throw new Error(nothingChanged(call.code));
      if (call.outcome === "answer") {
        if (call.answer.ok)
          return { resultSummary: summary(proposal, call.answer) };
        if ("effects" in call.answer && call.answer.effects === "none")
          throw new Error(
            `${nothingChanged(call.answer.code)} Ask for a new proposal if still wanted.`,
          );
      }
      throw new Error(CODER_UNCERTAIN);
    },
  });
  return (approval) => {
    port = approval;
  };
}
