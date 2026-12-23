import { describe, expect, it } from "vitest";
import { historyEdgeSwipe } from "./historyEdgeSwipe.ts";

const back = () => {};
const forward = () => {};
const toSection = () => {};
const documentClose = () => {};

/** An object screen in the native shell with no history either way. */
function plan(overrides: Partial<Parameters<typeof historyEdgeSwipe>[0]>) {
  return historyEdgeSwipe({
    ownsEdges: true,
    canBack: false,
    canForward: false,
    backHref: undefined,
    backIsObjectScreen: false,
    sectionPath: "/tasks",
    browserScreen: false,
    documentRoute: false,
    documentClose: undefined,
    back,
    forward,
    toSection,
    ...overrides,
  });
}

describe("historyEdgeSwipe", () => {
  it("arms nothing where the host keeps the edges", () => {
    expect(
      plan({ ownsEdges: false, canBack: true, canForward: true }),
    ).toBeUndefined();
  });

  it("retraces history in both directions when there is somewhere to go", () => {
    const swipe = plan({ canBack: true, canForward: true, backHref: "/x" });
    expect(swipe?.back?.onNavigate).toBe(back);
    expect(swipe?.forward?.onNavigate).toBe(forward);
  });

  it("reveals the section list only when Back provably lands on it", () => {
    expect(
      plan({ canBack: true, backHref: "/tasks?filter=open#top" })?.back
        ?.revealsLeft,
    ).toBe(true);
    // Another section's list, an object, or an entry never recorded: the
    // shell must not draw a page it is not going to.
    for (const backHref of ["/schedules", "/tasks/7", undefined])
      expect(plan({ canBack: true, backHref })?.back?.revealsLeft).toBe(false);
  });

  it("does not draw the list under the list itself", () => {
    const swipe = plan({
      canBack: true,
      backHref: "/tasks",
      browserScreen: true,
    });
    expect(swipe?.back?.revealsLeft).toBe(false);
  });

  it("hands the list's object back from the trailing edge", () => {
    // The list's Back button (or the no-history fallback) pushed the list over
    // the object, so the object is BEHIND it: the trailing edge returns there,
    // and the leading edge, which would reach the same entry, stays unarmed.
    expect(
      plan({
        browserScreen: true,
        canBack: true,
        backHref: "/tasks/7",
        backIsObjectScreen: true,
      }),
    ).toEqual({ back: undefined, forward: { onNavigate: back } });
  });

  it("keeps real Forward on the list when something is ahead", () => {
    // Arrived by history Back: the object is ahead, and whatever is behind is
    // still the leading edge's.
    expect(
      plan({
        browserScreen: true,
        canBack: true,
        canForward: true,
        backHref: "/tasks/3",
        backIsObjectScreen: true,
      }),
    ).toEqual({
      back: { onNavigate: back, revealsLeft: false },
      forward: { onNavigate: forward },
    });
  });

  it("does not return to another list from the trailing edge", () => {
    expect(
      plan({ browserScreen: true, canBack: true, backHref: "/schedules" }),
    ).toEqual({
      back: { onNavigate: back, revealsLeft: false },
      forward: undefined,
    });
  });

  it("leaves an object screen with no history for its section list", () => {
    expect(plan({})?.back).toEqual({
      onNavigate: toSection,
      revealsLeft: true,
    });
  });

  it("leaves a deep-linked document by its own Close", () => {
    expect(plan({ documentRoute: true, documentClose })?.back).toEqual({
      onNavigate: documentClose,
      revealsLeft: false,
    });
    expect(plan({ documentRoute: true })).toBeUndefined();
  });

  it("arms no Back on a list screen with nothing behind it", () => {
    expect(plan({ browserScreen: true })).toBeUndefined();
    expect(plan({ browserScreen: true, canForward: true })).toEqual({
      back: undefined,
      forward: { onNavigate: forward },
    });
  });
});
