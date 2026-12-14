import {
  installRemoteGatewayStatusPort,
  type RemoteGatewayStatusPort,
} from "../remoteIntegrations.ts";

/** A test opts in to each status route it exercises. */
export function installTestGatewayStatusPort(
  routes: Partial<RemoteGatewayStatusPort>,
): () => void {
  const unused = () =>
    Promise.reject(new Error("Unexpected gateway status check"));
  return installRemoteGatewayStatusPort({
    githubPat: unused,
    slack: unused,
    google: unused,
    forgejo: unused,
    apiKey: unused,
    ...routes,
  });
}
