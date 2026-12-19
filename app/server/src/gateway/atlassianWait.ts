/** Past the first 30 s grant; the vault's retry can outlive this wait. */
export const ATLASSIAN_GET_WAIT_MS = 35_000;
/** Past the 30 s code exchange and 8 s site list, with some lane slack. */
export const ATLASSIAN_CONNECT_WAIT_MS = 45_000;

/** Bound the edge's wait without cancelling the vault's grant or write. */
export async function waitForAtlassianVault<T>(
  answer: Promise<T>,
  waitMs: number,
): Promise<T | { ok: false; unavailable: true }> {
  const unavailable = { ok: false, unavailable: true } as const;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      answer,
      new Promise<typeof unavailable>((resolve) => {
        timer = setTimeout(() => resolve(unavailable), waitMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
