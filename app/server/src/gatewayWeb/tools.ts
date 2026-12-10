/**
 * What the gateway UI needs of the edge's tool exposure policy (Task-1551),
 * defined here as `requests.ts` defines the request log: the edge's
 * composition adapts the gateway's store to it and, after a successful set,
 * tells that user's connected clients.
 *
 * The user always comes from the session, never from the body: the body
 * names only the tool, the channel and the value.
 */
import type {
  GatewayUiTools,
  GatewayUiToolSet,
} from "@assistant/shared/gatewayUi";

/** Why a set was refused; any other failure is the store's. */
export type ToolsRefusalCode = "unknown_tool" | "unavailable_channel";

export class ToolsRefusal extends Error {
  constructor(readonly code: ToolsRefusalCode) {
    super(code);
  }
}

export interface GatewayWebTools {
  /** Every gateway tool with the user's two cells. */
  list(userId: string): GatewayUiTools;
  /**
   * Stores the user's switch, or removes it with `enabled: null`. Throws
   * {@link ToolsRefusal} for an unknown tool or a channel that cannot run it;
   * any other throw is a failed write that changed nothing.
   */
  set(userId: string, request: GatewayUiToolSet): void;
}
