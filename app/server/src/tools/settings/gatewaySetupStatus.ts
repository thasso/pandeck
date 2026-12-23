/**
 * First-run setup's view of what the gateway holds (`docs/onboarding.md`):
 * the client link's status port, asked with a bound so a slow or absent
 * gateway answers `unavailable` instead of holding the tool call. Every
 * answer is the port's own secret-free view (states, logins), never a
 * credential.
 */
import type { GatewayCheckUnavailable } from "@assistant/shared";
import {
  GATEWAY_STATUS_UNAVAILABLE,
  remoteGatewayStatusPort,
  type RemoteGatewayStatusPort,
} from "../../remoteIntegrations.ts";

/** How long setup waits for one gateway status answer. */
export const GATEWAY_STATUS_WAIT_MS = 8_000;

/** One status port call, or `unavailable` without a port, on failure or timeout. */
export async function askGatewayStatus<T>(
  call: (port: RemoteGatewayStatusPort) => Promise<T>,
): Promise<T | GatewayCheckUnavailable> {
  const port = remoteGatewayStatusPort();
  if (!port) return GATEWAY_STATUS_UNAVAILABLE;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      call(port),
      new Promise<GatewayCheckUnavailable>((resolve) => {
        timer = setTimeout(
          () => resolve(GATEWAY_STATUS_UNAVAILABLE),
          GATEWAY_STATUS_WAIT_MS,
        );
      }),
    ]);
  } catch {
    return GATEWAY_STATUS_UNAVAILABLE;
  } finally {
    clearTimeout(timer);
  }
}
