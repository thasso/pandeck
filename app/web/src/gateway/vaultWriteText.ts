import { GatewayApiError } from "./gatewayApi.ts";

export const VAULT_WRITE_UNKNOWN_TEXT =
  "The gateway did not confirm the change. It may still complete. Reload the page to see the result.";

/** For writes only. A read or check has no credential change to confirm. */
export function vaultWriteUnknownText(error: unknown): string | undefined {
  return error instanceof GatewayApiError && error.code === "vault_unavailable"
    ? VAULT_WRITE_UNKNOWN_TEXT
    : undefined;
}
