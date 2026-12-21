/**
 * `session_settle`: the calling session settles itself once its current turn
 * ends, optionally removing its own worktree first, when the user says they
 * are done with it (`docs/worktree-ownership.md` "Settling from the agent"). The
 * request is checked now and carried out at turn end by
 * `sessionSelfSettle.ts`; this tool only validates and reports.
 */
import { defineAgentTool, type AgentTool } from "../../mcp/tool.ts";

type SessionSettleParams = { removeWorktree?: unknown; force?: unknown };

const PARAMS = new Set(["removeWorktree", "force"]);

export function sessionSettleTools(): AgentTool[] {
  return [makeSessionSettleTool()];
}

function makeSessionSettleTool() {
  return defineAgentTool<SessionSettleParams>({
    name: "session_settle",
    label: "Settle This Session",
    description:
      "Only when the user says they are done with THIS session: settle it out of their inbox once this turn ends, exactly as their Settle would, with the peers it still coordinates. removeWorktree first removes this session's own worktree and deletes its branch, with the same checks as the user's Remove worktree; the main checkout is never removed. Everything is checked now: a refusal throws and nothing is scheduled. Stop your own background work first. If something blocks it at turn end, the session stays in the inbox with the reason on its card.",
    searchHint:
      "settle done finished close this session remove own worktree clean up self",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        removeWorktree: {
          type: "boolean",
          default: false,
          description:
            "Also remove this session's worktree and its local branch; the branch must be delivered to its base.",
        },
        force: {
          type: "boolean",
          default: false,
          description:
            "With removeWorktree: discard uncommitted files and undelivered commits. Only when the user explicitly said to throw that work away.",
        },
      },
    } as const,
    async execute(params, ctx) {
      for (const key of Object.keys(params))
        if (!PARAMS.has(key))
          throw new Error(`session_settle does not accept "${key}".`);
      const removeWorktree = flag(params.removeWorktree, "removeWorktree");
      const force = flag(params.force, "force");
      // Lazy: the request reaches `hub.ts`, which reaches the catalog back.
      const { requestSelfSettle } = await import("../../sessionSelfSettle.ts");
      const answer = await requestSelfSettle(ctx.session.sessionId, {
        removeWorktree,
        force,
      });
      return textResult(
        answer.worktreeId
          ? `When this turn ends, worktree ${answer.worktreeId} will be removed and this session settled. End your turn now.`
          : "This session will be settled when this turn ends. End your turn now.",
      );
    },
  });
}

function flag(value: unknown, name: string): boolean {
  if (value === undefined) return false;
  if (typeof value !== "boolean") throw new Error(`${name} must be a boolean.`);
  return value;
}

function textResult(text: string) {
  return { content: [{ type: "text" as const, text }] };
}
