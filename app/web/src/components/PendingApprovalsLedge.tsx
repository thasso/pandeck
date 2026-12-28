import { useState } from "react";
import {
  ArrowDown,
  ChevronDown,
  ChevronRight,
  ShieldAlert,
} from "lucide-react";
import type { ApprovalCard } from "@assistant/shared";
import { Button } from "@/components/ui/button";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item";
import { useDialogs } from "./common/dialogs.tsx";

/**
 * How many pending cards the strip lists on its own. A session rarely holds more
 * than one — a proposing tool ends the agent's turn — so a longer pile-up starts
 * folded to its one-line header, never growing the composer's shelf unasked.
 */
const PENDING_APPROVALS_LEDGE_LIMIT = 3;

export interface PendingApprovalsLedgeProps {
  /** The viewed session's cards still waiting on the user, oldest first. */
  cards: readonly ApprovalCard[];
  /** Jump to one card in the transcript and flash it. */
  onRevealApproval: (approvalId: string) => void;
  /** Reject these cards, the ones the strip held when the user asked. */
  onRejectApprovals: (approvalIds: string[]) => void;
}

/**
 * @component PendingApprovalsLedge
 * @purpose Names every approval card the session on screen is waiting on, and
 * takes the reader to it in one tap.
 * @useWhen The viewed session holds a PENDING approval card; the host renders
 * nothing otherwise.
 * @avoidWhen Deciding one card: Approve and Reject stay on the card, which is
 * where its body can be read. The strip answers only a pile-up, and only with
 * "Reject all": refusing needs no reading, approving does.
 * @intent A card is anchored at the tool call that proposed it, and an agent
 * that keeps talking afterwards buries it under its own reply. Waiting on the
 * user is a CONDITION (`docs/messaging.md`), so it stays in view on the
 * surface the user is typing into until the card is answered — the same
 * shelf that holds the session's peers and background work. It sits on top of
 * that shelf so it appearing and going away does not move the lines below it.
 * @related ComposerLedge, ApprovalCard, SpawnedSessionsLedge,
 * BackgroundWorkLedge
 */
export function PendingApprovalsLedge({
  cards,
  onRevealApproval,
  onRejectApprovals,
}: PendingApprovalsLedgeProps) {
  const dialogs = useDialogs();
  /** What the user chose; until then, the number of cards decides. */
  const [choice, setChoice] = useState<boolean | null>(null);
  // A single card is one line already: it gets no header and never folds.
  const single = cards.length === 1;
  const open =
    single || (choice ?? cards.length <= PENDING_APPROVALS_LEDGE_LIMIT);
  const Chevron = open ? ChevronDown : ChevronRight;
  const rejectAll = async () => {
    const ids = cards.map((card) => card.id);
    const confirmed = await dialogs.confirm({
      title: `Reject all ${ids.length} waiting approvals?`,
      body: "None of these actions will run. The agent is told you declined them.",
      confirmLabel: "Reject all",
    });
    if (confirmed) onRejectApprovals(ids);
  };
  return (
    <div data-pending-approvals-ledge className="min-w-0">
      {single ? null : (
        <div className="flex items-center">
          <Button
            variant="ghost"
            size="sm"
            // As the other strips' headers: square, filled under Button's
            // transparent border. Warning: every card here waits on the user.
            className="min-w-0 flex-1 justify-start rounded-none bg-clip-border text-sm text-warning"
            aria-expanded={open}
            onClick={() => setChoice(!open)}
          >
            <ShieldAlert aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate text-left">
              {cards.length} approvals waiting
            </span>
            <Chevron aria-hidden="true" />
          </Button>
          <Button
            variant="ghost"
            size="sm"
            className="rounded-none bg-clip-border"
            onClick={() => void rejectAll()}
          >
            Reject all
          </Button>
        </div>
      )}
      {open ? (
        <div className="flex max-h-72 min-w-0 flex-col overflow-y-auto">
          {cards.map((card) => (
            <Item
              key={card.id}
              size="xs"
              render={
                <button
                  type="button"
                  onClick={() => onRevealApproval(card.id)}
                  aria-label={`Show the approval card “${card.title}”`}
                  title={card.summary ?? card.title}
                />
              }
            >
              <ItemMedia variant="icon">
                <ShieldAlert className="text-warning" />
              </ItemMedia>
              <ItemContent className="min-w-0">
                <ItemTitle className="w-full">
                  <span className="text-warning">
                    {/* A settings-input card asks for a value, not a yes. */}
                    {card.body.kind === "settingsInput" ? "Enter" : "Approve"}
                  </span>
                  <span className="truncate font-normal">{card.title}</span>
                </ItemTitle>
              </ItemContent>
              <ItemActions className="text-muted-foreground">
                Show card
                <ArrowDown className="size-3.5" />
              </ItemActions>
            </Item>
          ))}
        </div>
      ) : null}
    </div>
  );
}
