import { useEffect, useRef } from "react";
import { CONNECTION_LOST } from "../lib/gatewayStatus.ts";
import type { LoadState } from "../lib/loadState.ts";

/**
 * A client-mode Settings section's gateway check (Task-1631, Task-1464):
 * once per mount, on open, whatever the local toggle says; and once more
 * when the socket comes back after a disconnect retired the check
 * (`connection_lost`), so a reply lost with the old socket never leaves the
 * line stale while the section stays open. Outside client mode it does
 * nothing.
 */
export function useGatewayCheck<T>(
  gateway: boolean,
  slice: LoadState<T>,
  connected: boolean,
  check: () => void,
): void {
  const checkRef = useRef(check);
  useEffect(() => {
    checkRef.current = check;
  });

  const checkedOnOpen = useRef(false);
  useEffect(() => {
    if (!gateway || checkedOnOpen.current) return;
    checkedOnOpen.current = true;
    checkRef.current();
  }, [gateway]);

  const wasConnected = useRef(connected);
  const lost = slice.status === "error" && slice.error === CONNECTION_LOST;
  useEffect(() => {
    const reconnected = connected && !wasConnected.current;
    wasConnected.current = connected;
    if (gateway && reconnected && lost) checkRef.current();
  }, [connected, gateway, lost]);
}
