/** Installed at boot. Without it automatic offers cannot admit work. */
let wake:
  | ((sessionId: string, reminders?: boolean, endedRunId?: string) => void)
  | undefined;
let observe: ((sessionId: string) => Promise<void> | undefined) | undefined;

export function setDeliveryWake(
  next: typeof wake,
  observed?: typeof observe,
): void {
  wake = next;
  observe = observed;
}

/** True when the scheduler owns this offer; false before boot wiring. */
export function wakeSessionDelivery(
  sessionId: string,
  reminders = false,
  endedRunId?: string,
): boolean {
  if (!wake) return false;
  wake(sessionId, reminders, endedRunId);
  return true;
}

/** Offer a pass without waiting for it. Watch quota can yield until this offer
 * settles, even when acquisition or higher-priority delivery is asynchronous. */
export function offerSessionDelivery(sessionId: string): Promise<void> {
  if (observe) return observe(sessionId) ?? Promise.resolve();
  wakeSessionDelivery(sessionId);
  return Promise.resolve();
}
