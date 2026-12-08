import { type GoogleReadContext, LOCAL_POLICY } from "../../googleApi.ts";

/**
 * The Google read core's context for a local tool (Task-1574): the local
 * user's token and zone, one cache key for the single local user, and the
 * policy that keeps today's local behavior.
 */
export function localGoogleContext(
  accessToken: string,
  timeZone: string,
  signal?: AbortSignal,
): GoogleReadContext {
  return {
    accessToken,
    timeZone,
    ...(signal ? { signal } : {}),
    cacheKey: "local",
    policy: LOCAL_POLICY,
  };
}
