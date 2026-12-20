import type { ShellEdgeSwipe } from "../components/shell/AppShell.tsx";

type Navigate = () => void | Promise<void>;

/**
 * What the phone's screen-edge pulls do on this screen (`app/web/docs/ui-shell.md`,
 * Small Screens): the leading edge is history Back, the trailing edge history
 * Forward, each armed only when it has somewhere to go.
 *
 * Back with nothing behind it — a deep link, a notification tap, a cold launch —
 * still leaves an object screen: a document by its own Close, anything else for
 * its section's list, PUSHED so that the list can hand the screen back. A list
 * screen with nothing behind it arms nothing.
 *
 * The list is the leftmost screen, so from it the way back to the object it was
 * opened over is a pull from the TRAILING edge: the list's Back button pushes,
 * and so does the fallback above, which leaves that object behind rather than
 * ahead. When nothing is ahead and the entry behind is an object screen, the
 * trailing edge returns to it (one history step back) and the leading edge,
 * which would only reach the same entry, stays unarmed.
 *
 * The list is drawn under the leaving screen only when Back provably lands on
 * it: the recorded href of the entry behind matches the selected section's list
 * path. Everything else gets the shell's plain backdrop.
 */
export function historyEdgeSwipe(input: {
  /** Whether the host lets the app claim the screen edges at all. */
  ownsEdges: boolean;
  canBack: boolean;
  canForward: boolean;
  /** The href recorded for the entry behind, if any. */
  backHref: string | undefined;
  /** The entry behind is known to be an object screen, not a section list. */
  backIsObjectScreen: boolean;
  /** The selected section's list path. */
  sectionPath: string;
  /** The current screen IS the section list (the left panel as a screen). */
  browserScreen: boolean;
  /** The route is a document; `documentClose` is its Close, once registered. */
  documentRoute: boolean;
  documentClose: Navigate | undefined;
  back: Navigate;
  forward: Navigate;
  /** Open the section list as a new entry, keeping the current one behind it. */
  toSection: Navigate;
}): ShellEdgeSwipe | undefined {
  if (!input.ownsEdges) return undefined;
  if (input.browserScreen) {
    const returns =
      !input.canForward && input.canBack && input.backIsObjectScreen;
    // The browser screen already shows the left panel; drawing it again
    // underneath would only duplicate the screen being pulled aside.
    const back =
      input.canBack && !returns
        ? { onNavigate: input.back, revealsLeft: false }
        : undefined;
    const forward = input.canForward
      ? { onNavigate: input.forward }
      : returns
        ? { onNavigate: input.back }
        : undefined;
    return back || forward ? { back, forward } : undefined;
  }
  let back: ShellEdgeSwipe["back"];
  if (input.canBack) {
    back = {
      onNavigate: input.back,
      revealsLeft: hrefPathname(input.backHref) === input.sectionPath,
    };
  } else if (input.documentRoute) {
    back = input.documentClose
      ? { onNavigate: input.documentClose, revealsLeft: false }
      : undefined;
  } else {
    back = { onNavigate: input.toSection, revealsLeft: true };
  }
  const forward = input.canForward ? { onNavigate: input.forward } : undefined;
  return back || forward ? { back, forward } : undefined;
}

function hrefPathname(href: string | undefined): string | undefined {
  return href?.split(/[?#]/, 1)[0];
}
