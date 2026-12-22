import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  PullRequestInventoryItem,
  PullRequestInventoryResponse,
} from "@assistant/shared";
import { useFetchState } from "./useFetchState.ts";
import {
  fetchPullRequestInventory,
  refreshPullRequestInventory,
} from "../lib/pullRequestsApi.ts";
import {
  dataOf,
  failed,
  idle,
  loading,
  mapData,
  type LoadState,
} from "../lib/loadState.ts";
import { showToast, TOAST_DWELL_MS } from "../lib/toast.ts";

/**
 * While a Pull Requests surface is on screen. This polls the server's local
 * persisted snapshot; provider refresh runs independently in the server. Keeping
 * the browser poll scoped to a visible surface still avoids useless HTTP work.
 */
const INVENTORY_POLL_MS = 60_000;
/** Follow the first server refresh without waiting a minute for it to finish. */
const COLD_REFRESH_POLL_MS = 2_000;

/** One inventory, fetched once for the whole app. */
const INVENTORY_KEY = "pull-requests";

export type PullRequestInventoryNotice = "idle" | "disabled" | "failed";

export interface PullRequestInventory {
  /** The listed pull requests, in the five-state model. */
  state: LoadState<PullRequestInventoryItem[]>;
  /** A provider-side condition the visible surface can act on. */
  notice: PullRequestInventoryNotice | undefined;
  /**
   * Why, for a `failed` notice, as the server's sentences; a string so the
   * props carrying it stay stable while it does.
   */
  noticeDetail: string | undefined;
  /**
   * What the answered lists could not read (the server's
   * `sync.limitations`), shown whatever the notice; those facts are unknown
   * on the rows. A string, for stable props.
   */
  limitation: string | undefined;
  /** Oldest project refresh represented. Absent until a snapshot lands. */
  fetchedAt: number | undefined;
  /** Refetch now, keeping what is on screen (R2) — the retry behind an `ErrorNote`. */
  reload: () => void;
  /**
   * Have the server read the PROVIDERS now, past its caches, then refetch.
   * `reload` only re-reads the server's snapshot, which it rebuilds every five
   * minutes; this is the user's Refresh. A press while one runs is ignored.
   */
  refresh: () => void;
  /** A `refresh` is running; rows stay on screen under the indicator (R2). */
  refreshing: boolean;
  /**
   * Counts `refresh` presses, bumped when one STARTS: a surface with reads of
   * its own (the detail page's conversation) re-reads them on a change.
   */
  refreshCount: number;
}

/**
 * The app's pull-request projection: ONE poller for the section's browser and
 * the detail page alike.
 *
 * The detail page deliberately has no fetch of its own. It addresses a pull
 * request the inventory already carries, and a second read could let the two
 * surfaces disagree about the same pull request.
 *
 * `active` is "a Pull Requests surface is visible", and it is the whole gate: a
 * window parked on a conversation asks for nothing. Going inactive parks the
 * fetch state at `idle` and drops the data, so the next visit performs a real
 * first load rather than painting an answer of unknown age as current — moving
 * between the index and a detail route keeps ONE key, so that navigation never
 * blanks.
 */
export function usePullRequestInventory(active: boolean): PullRequestInventory {
  const { state, reload } = useFetchState<PullRequestInventoryResponse>(
    INVENTORY_KEY,
    useCallback(
      (_key: string, signal: AbortSignal) => fetchPullRequestInventory(signal),
      [],
    ),
    { enabled: active },
  );

  const response = dataOf(state);
  const fetchedAt = response?.fetchedAt ?? undefined;
  const [refreshing, setRefreshing] = useState(false);
  const [refreshCount, setRefreshCount] = useState(0);
  // A POST can go unanswered even if GET still works. Keep that action's
  // failure beside the snapshot it tried to refresh, until retry or newer data.
  const [requestFailure, setRequestFailure] = useState<{
    fetchedAt: number | undefined;
  }>();
  const view = useRef({ active, fetchedAt });
  useEffect(() => {
    view.current = { active, fetchedAt };
    if (!active) setRequestFailure(undefined);
    return () => {
      view.current.active = false;
    };
  }, [active, fetchedAt]);
  const cold = response?.status === "cold";
  const coldRefreshing = cold && response.sync.refreshing;
  const refreshFailed =
    response?.sync.failed ||
    (requestFailure && requestFailure.fetchedAt === fetchedAt);
  const notice = !active
    ? undefined
    : refreshFailed
      ? "failed"
      : coldRefreshing
        ? undefined
        : response && !response.sync.automatic
          ? "disabled"
          : cold
            ? "idle"
            : undefined;
  const noticeDetail =
    notice === "failed" && response?.sync.failed
      ? response.sync.failureReasons?.join(" ") || undefined
      : undefined;
  const limitation =
    (active && response?.sync.limitations?.join(" ")) || undefined;

  // Only watch closely when a cold response actually reports work. Wait for
  // each GET to answer before scheduling another, so a slow local read is not
  // continually aborted. A manual POST always schedules a GET when it settles.
  useEffect(() => {
    if (
      !active ||
      refreshing ||
      state.status === "loading" ||
      state.status === "refreshing"
    )
      return;
    const timer = setTimeout(
      reload,
      coldRefreshing && state.status !== "error"
        ? COLD_REFRESH_POLL_MS
        : INVENTORY_POLL_MS,
    );
    return () => clearTimeout(timer);
  }, [active, coldRefreshing, refreshing, reload, state]);

  const items = useMemo(() => {
    if (cold) {
      if (state.status === "error")
        return failed<PullRequestInventoryItem[]>(state.error);
      // A cold answer is never a collection. Only an in-flight build can give
      // it a loading placeholder; notices cover the other cold outcomes.
      return coldRefreshing && !notice
        ? loading<PullRequestInventoryItem[]>()
        : idle<PullRequestInventoryItem[]>();
    }
    return mapData(state, (response) => response.items);
  }, [cold, coldRefreshing, notice, state]);
  // The guard is a ref: two presses inside one render would both read a
  // stale `refreshing`.
  const refreshingRef = useRef(false);
  const refresh = useCallback(() => {
    if (refreshingRef.current) return;
    refreshingRef.current = true;
    setRefreshing(true);
    setRefreshCount((count) => count + 1);
    const reportFailure = () => {
      if (view.current.active)
        setRequestFailure({ fetchedAt: view.current.fetchedAt });
      else
        showToast("Could not refresh pull requests.", {
          tone: "error",
          durationMs: TOAST_DWELL_MS,
        });
    };
    void refreshPullRequestInventory()
      .then((response) => {
        // A partial refresh has a usable snapshot but may still be missing rows.
        if (response.sync.failed && !view.current.active) reportFailure();
        else setRequestFailure(undefined);
      }, reportFailure)
      .finally(() => {
        // Read after success AND failure. GET can see a retained snapshot, the
        // new failure state, or an even newer snapshot than the POST returned.
        reload();
        refreshingRef.current = false;
        setRefreshing(false);
      });
  }, [reload]);
  return {
    state: items,
    notice,
    noticeDetail,
    limitation,
    fetchedAt,
    reload,
    refresh,
    refreshing,
    refreshCount,
  };
}
