import { describe, expect, it } from "vitest";
import { historyEdgeSwipe } from "./historyEdgeSwipe.ts";

const back = () => {};
const forward = () => {};
const replaceWithSection = () => {};
const documentClose = () => {};

/** An object screen in the native shell with no history either way. */
function plan(overrides: Partial<Parameters<typeof historyEdgeSwipe>[0]>) {
  return historyEdgeSwipe({
    ownsEdges: true,
    canBack: false,
    canForward: false,
    backHref: undefined,
    sectionPath: "/tasks",
    browserScreen: false,
    documentRoute: false,
    documentClose: undefined,
    back,
    forward,
    replaceWithSection,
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

  it("leaves an object screen with no history for its section list", () => {
    expect(plan({})?.back).toEqual({
      onNavigate: replaceWithSection,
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
