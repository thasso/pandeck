// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApprovalCard } from "@assistant/shared";
import { DialogProvider } from "./common/dialogs.tsx";
import { PendingApprovalsLedge } from "./PendingApprovalsLedge.tsx";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

function card(index: number): ApprovalCard {
  return {
    renderKind: "approval",
    id: `appr_${index}`,
    sessionId: "s1",
    kind: "commit",
    status: "pending",
    title: `Merge #${index} into main`,
    createdAt: index,
    body: { kind: "commit", message: "wip", files: ["a.ts"] },
  } as ApprovalCard;
}

const buttonNamed = (name: string) =>
  [...document.querySelectorAll("button")].filter(
    (button) => button.textContent === name,
  );

function mount(
  cards: ApprovalCard[],
  onRevealApproval: () => void,
  onRejectApprovals: (ids: string[]) => void = vi.fn(),
) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  act(() =>
    root!.render(
      <DialogProvider>
        <PendingApprovalsLedge
          cards={cards}
          onRevealApproval={onRevealApproval}
          onRejectApprovals={onRejectApprovals}
        />
      </DialogProvider>,
    ),
  );
  return [...container.querySelectorAll("button")];
}

describe("PendingApprovalsLedge", () => {
  it("names each waiting card and jumps to the one clicked", () => {
    const reveal = vi.fn();
    const buttons = mount([card(1), card(2)], reveal);

    expect(buttons.map((button) => button.textContent)).toEqual([
      "2 approvals waiting",
      "Reject all",
      "ApproveMerge #1 into mainShow card",
      "ApproveMerge #2 into mainShow card",
    ]);
    act(() => buttons[3]!.click());
    expect(reveal).toHaveBeenCalledWith("appr_2");
  });

  it("folds every card into one line, and starts a pile-up that way", () => {
    const names = () =>
      [...container!.querySelectorAll("button")].map((b) => b.textContent);
    const header = () => container!.querySelector("button")!;

    mount([card(1), card(2)], vi.fn());
    expect(header().getAttribute("aria-expanded")).toBe("true");
    act(() => header().click());
    expect(names()).toEqual(["2 approvals waiting", "Reject all"]);
    expect(header().getAttribute("aria-expanded")).toBe("false");
    act(() => root!.unmount());
    container!.remove();

    const reveal = vi.fn();
    mount([1, 2, 3, 4, 5].map(card), reveal);
    expect(names()).toEqual(["5 approvals waiting", "Reject all"]);
    act(() => header().click());
    expect(names()).toHaveLength(7);
    act(() => [...container!.querySelectorAll("button")].at(-1)!.click());
    expect(reveal).toHaveBeenCalledWith("appr_5");
    act(() => header().click());
    expect(names()).toHaveLength(2);
  });

  it("rejects every waiting card, folded ones too, once confirmed", async () => {
    const reject = vi.fn();
    mount([card(1), card(2), card(3), card(4)], vi.fn(), reject);

    await act(async () => buttonNamed("Reject all")[0]!.click());
    expect(document.body.textContent).toContain(
      "Reject all 4 waiting approvals?",
    );
    await act(async () => buttonNamed("Cancel")[0]!.click());
    expect(reject).not.toHaveBeenCalled();

    await act(async () => buttonNamed("Reject all")[0]!.click());
    await act(async () => buttonNamed("Reject all").at(-1)!.click());
    expect(reject).toHaveBeenCalledExactlyOnceWith([
      "appr_1",
      "appr_2",
      "appr_3",
      "appr_4",
    ]);
  });

  it("leaves a single card to its own buttons", () => {
    mount([card(1)], vi.fn());
    expect(container!.querySelectorAll("button")).toHaveLength(1);
  });
});
