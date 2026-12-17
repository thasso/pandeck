import { useCallback, useEffect, useMemo, useState } from "react";
import type { WatchCommand } from "@assistant/shared/watches";
import type { AssistantActions, UIState } from "../../hooks/useAssistant.ts";
import { errorOf, isPending } from "../../lib/loadState.ts";
import { useOnScreen } from "../shell/onScreen.tsx";

export type WatchControlActions = Pick<
  AssistantActions,
  "changeWatch" | "claimWatchControls"
>;

/**
 * The Watch writes one mounted surface sent (`docs/watches.md`, Web). The
 * surface shows its own writes' refusals in place and claims those keys only
 * while on screen AND while it draws their failure home (`homes`: the row,
 * form or dialog that renders the refusal). A refusal whose sender is gone,
 * hidden, filtered out or closed is announced by the hook instead. Another
 * surface's write only shows as busy here.
 */
export function useWatchControls(
  surface: string,
  mutations: UIState["watchMutations"],
  actions: WatchControlActions,
  homes: readonly string[],
) {
  const { changeWatch, claimWatchControls } = actions;
  const onScreen = useOnScreen();
  const [sent, setSent] = useState<ReadonlySet<string>>(() => new Set());
  const send = useCallback(
    (command: WatchCommand) => {
      const requestId = changeWatch(command);
      if (requestId) setSent((current) => new Set([...current, requestId]));
      return requestId;
    },
    [changeWatch],
  );
  const homeSet = useMemo(() => new Set(homes), [homes]);
  const owned = useMemo(
    () =>
      Object.entries(mutations)
        .filter(
          ([key, mutation]) => homeSet.has(key) && sent.has(mutation.requestId),
        )
        .map(([key]) => key)
        .sort(),
    [mutations, sent, homeSet],
  );
  const joined = onScreen ? owned.join("\n") : "";
  useEffect(() => {
    claimWatchControls(surface, joined ? joined.split("\n") : []);
  }, [claimWatchControls, joined, surface]);
  useEffect(
    () => () => claimWatchControls(surface, []),
    [claimWatchControls, surface],
  );
  const busy = useCallback(
    (key: string) => {
      const mutation = mutations[key];
      return mutation !== undefined && isPending(mutation.load);
    },
    [mutations],
  );
  const errorFor = useCallback(
    (key: string) => {
      const mutation = mutations[key];
      return mutation && sent.has(mutation.requestId)
        ? errorOf(mutation.load)
        : undefined;
    },
    [mutations, sent],
  );
  /** This surface's write under `key` was acknowledged. */
  const savedBy = useCallback(
    (key: string, requestId: string | undefined) => {
      const mutation = mutations[key];
      return (
        requestId !== undefined &&
        mutation?.requestId === requestId &&
        mutation.load.status === "ready"
      );
    },
    [mutations],
  );
  return { send, busy, errorFor, savedBy };
}
