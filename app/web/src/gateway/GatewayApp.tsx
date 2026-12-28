import { useCallback, useEffect, useMemo, useState } from "react";
import {
  decodeGatewayUiMe,
  GATEWAY_UI_ATLASSIAN_CONNECT_CODES,
  GATEWAY_UI_CSRF_HEADER,
  GATEWAY_UI_GITHUB_CONNECT_CODES,
  GATEWAY_UI_GOOGLE_CONNECT_CODES,
  GATEWAY_UI_SIGNIN_CODES,
  GATEWAY_UI_SLACK_CONNECT_CODES,
  type GatewayUiAtlassianConnectCode,
  type GatewayUiAtlassianSetRequest,
  type GatewayUiCompatSaveRequest,
  type GatewayUiGithubConnectCode,
  type GatewayUiGithubPat,
  type GatewayUiGoogleConnectCode,
  type GatewayUiMe,
  type GatewayUiSigninCode,
  type GatewayUiSlackConnectCode,
  type GatewayUiToolSet,
} from "@assistant/shared/gatewayUi";
import { useFetchState } from "../hooks/useFetchState.ts";
import {
  checkApiKey,
  checkForgejo,
  checkGithub,
  checkGithubPat,
  clearApiKey,
  clearAtlassian,
  clearForgejo,
  clearGithub,
  clearGithubPat,
  clearGoogle,
  clearSlack,
  setSlackToken,
  createEnrollmentCode,
  decideEnrollment,
  fetchAccounts,
  fetchApiKey,
  fetchAtlassian,
  fetchClients,
  fetchCoderConnection,
  fetchForgejo,
  fetchGithub,
  fetchGithubPat,
  fetchGoogle,
  fetchRequests,
  fetchSlack,
  fetchTools,
  fetchMcpConnections,
  setMcpScopes,
  revokeMcpConnection,
  describeMcpAuthorization,
  decideMcpAuthorization,
  discoverCompatModels,
  lookupEnrollment,
  mintMcpToken,
  openPandeck,
  removeAccount,
  revokeClient,
  revokeMcpToken,
  saveCompatAccount,
  setApiKey,
  setAtlassian,
  setForgejo,
  setGithubPat,
  setTool,
  startAtlassianConnect,
  startGithubConnect,
  startGoogleConnect,
  startSlackConnect,
  GatewayApiError,
} from "./gatewayApi.ts";
import {
  GatewayEnrollApproval,
  takeEnrollmentCode,
} from "./GatewayEnrollApproval.tsx";
import { GatewayPage, type GatewayPageState } from "./GatewayPage.tsx";
import {
  GatewayMcpAuthorize,
  takeMcpAuthorizeRequest,
} from "./GatewayMcpAuthorize.tsx";
import { useGatewayLogin } from "./useGatewayLogin.ts";

/** The problems only a Check finds: they come from asking GitHub live. */
function isCheckOnlyProblem(
  problem: GatewayUiGithubPat["problem"],
): problem is "rejected" | "other_user" {
  return problem === "rejected" || problem === "other_user";
}

/**
 * What the token's row shows given the plain status and the last Check's
 * answer (F002, F006). The plain status is authoritative. The Check only adds
 * its live problem (`rejected`, `other_user`), and only while the plain status
 * names the same stored record and has no problem of its own. A removed,
 * replaced or newly refused token, or a connection that no longer proves the
 * identity, shows as the plain status says.
 */
function withCheckAnswer(
  status: GatewayUiGithubPat | null,
  checked: GatewayUiGithubPat,
): GatewayUiGithubPat | null {
  if (!status || status.problem !== undefined) return status;
  const sameRecord =
    status.configured === checked.configured &&
    status.login === checked.login &&
    status.tokenKind === checked.tokenKind &&
    status.addedAt === checked.addedAt;
  return sameRecord && isCheckOnlyProblem(checked.problem)
    ? { ...status, problem: checked.problem }
    : status;
}

/**
 * The signed-in user, or null when signed out. The page talks only to its own
 * origin with its session cookie: it has no Pandeck token and no
 * `serverOrigin`.
 */
async function fetchMe(
  _key: string,
  signal: AbortSignal,
): Promise<GatewayUiMe | null> {
  const response = await fetch("/api/me", {
    credentials: "same-origin",
    signal,
  });
  if (response.status === 401) return null;
  if (!response.ok) throw new Error("unavailable");
  const me = decodeGatewayUiMe(await response.json());
  if (!me) throw new Error("unavailable");
  return me;
}

/** The keyed services' statuses, `null` where the gateway does not offer one. */
const fetchContext7Key = (_key: string, signal: AbortSignal) =>
  fetchApiKey("context7", signal);
const fetchBraveKey = (_key: string, signal: AbortSignal) =>
  fetchApiKey("brave", signal);
const fetchTempoKey = (_key: string, signal: AbortSignal) =>
  fetchApiKey("tempo", signal);

/** The callback's `?signin=` code; an unknown one reads as `failed`. */
function signinCode(search: string): GatewayUiSigninCode | undefined {
  const code = new URLSearchParams(search).get("signin");
  if (code === null) return undefined;
  return (GATEWAY_UI_SIGNIN_CODES as readonly string[]).includes(code)
    ? (code as GatewayUiSigninCode)
    : "failed";
}

/**
 * The Atlassian callback's `?atlassian=` code (Task-1411). Only a fixed code
 * is kept; any other value is dropped unread, never shown.
 */
function atlassianCode(
  search: string,
): GatewayUiAtlassianConnectCode | undefined {
  const code = new URLSearchParams(search).get("atlassian");
  return code !== null &&
    (GATEWAY_UI_ATLASSIAN_CONNECT_CODES as readonly string[]).includes(code)
    ? (code as GatewayUiAtlassianConnectCode)
    : undefined;
}

/**
 * The Slack callback's `?slack=` code (Task-1453), kept as `atlassianCode`
 * keeps its own: only a fixed code, any other value dropped unread.
 */
function slackCode(search: string): GatewayUiSlackConnectCode | undefined {
  const code = new URLSearchParams(search).get("slack");
  return code !== null &&
    (GATEWAY_UI_SLACK_CONNECT_CODES as readonly string[]).includes(code)
    ? (code as GatewayUiSlackConnectCode)
    : undefined;
}

/**
 * The GitHub callback's `?github=` code (Task-1445), kept as `slackCode`
 * keeps its own: only a fixed code, any other value dropped unread.
 */
function githubCode(search: string): GatewayUiGithubConnectCode | undefined {
  const code = new URLSearchParams(search).get("github");
  return code !== null &&
    (GATEWAY_UI_GITHUB_CONNECT_CODES as readonly string[]).includes(code)
    ? (code as GatewayUiGithubConnectCode)
    : undefined;
}

/**
 * The Google callback's `?google=` code (Task-1573), kept as `slackCode`
 * keeps its own: only a fixed code, any other value dropped unread.
 */
function googleCode(search: string): GatewayUiGoogleConnectCode | undefined {
  const code = new URLSearchParams(search).get("google");
  return code !== null &&
    (GATEWAY_UI_GOOGLE_CONNECT_CODES as readonly string[]).includes(code)
    ? (code as GatewayUiGoogleConnectCode)
    : undefined;
}

/** Takes the query parameter `key` out of the address, keeping the rest. */
function dropQueryKey(key: string): void {
  const { pathname, search, hash } = window.location;
  const query = new URLSearchParams(search);
  if (!query.has(key)) return;
  query.delete(key);
  const rest = query.toString();
  window.history.replaceState(
    window.history.state,
    "",
    pathname + (rest ? `?${rest}` : "") + hash,
  );
}

export function GatewayApp({
  reload = () => window.location.reload(),
}: {
  /** After sign-out; tests observe it. */
  reload?: () => void;
}) {
  // A machine's `#enroll=` code leaves the address before the first fetch.
  const [enrollCode, setEnrollCode] = useState(takeEnrollmentCode);
  // A harness's `#mcp-authorize=` request likewise (direct `/mcp`).
  const [mcpRequest, setMcpRequest] = useState(takeMcpAuthorizeRequest);
  useEffect(() => {
    const onHashChange = () => {
      const code = takeEnrollmentCode();
      if (code) setEnrollCode(code);
      const request = takeMcpAuthorizeRequest();
      if (request) setMcpRequest(request);
    };
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);
  // Each callback's code is read once and leaves the address on its own; the
  // kept code outlives the `/api/me` load that decides where it shows.
  const [connectCode] = useState(() => atlassianCode(window.location.search));
  const [slackConnectCode] = useState(() => slackCode(window.location.search));
  const [githubConnectCode] = useState(() =>
    githubCode(window.location.search),
  );
  const [googleConnectCode] = useState(() =>
    googleCode(window.location.search),
  );
  useEffect(() => {
    dropQueryKey("atlassian");
    dropQueryKey("slack");
    dropQueryKey("github");
    dropQueryKey("google");
  }, []);
  const { state } = useFetchState("me", fetchMe);
  const [signingOut, setSigningOut] = useState(false);
  const signedIn =
    (state.status === "ready" || state.status === "refreshing") &&
    state.data !== null;
  const { state: accounts, reload: reloadAccounts } = useFetchState(
    signedIn ? "accounts" : null,
    fetchAccounts,
  );
  const { state: atlassian, reload: reloadAtlassian } = useFetchState(
    signedIn ? "atlassian" : null,
    fetchAtlassian,
  );
  const { state: slack, reload: reloadSlack } = useFetchState(
    signedIn ? "slack" : null,
    fetchSlack,
  );
  const { state: github, reload: reloadGithub } = useFetchState(
    signedIn ? "github" : null,
    fetchGithub,
  );
  const { state: githubPat, reload: reloadGithubPat } = useFetchState(
    signedIn ? "github-pat" : null,
    fetchGithubPat,
  );
  const { state: google, reload: reloadGoogle } = useFetchState(
    signedIn ? "google" : null,
    fetchGoogle,
  );
  const { state: forgejo, reload: reloadForgejo } = useFetchState(
    signedIn ? "forgejo" : null,
    fetchForgejo,
  );
  const { state: coder, reload: reloadCoder } = useFetchState(
    signedIn ? "coder-connection" : null,
    fetchCoderConnection,
  );
  const { state: context7, reload: reloadContext7 } = useFetchState(
    signedIn ? "context7" : null,
    fetchContext7Key,
  );
  const { state: brave, reload: reloadBrave } = useFetchState(
    signedIn ? "brave" : null,
    fetchBraveKey,
  );
  const { state: tempo, reload: reloadTempo } = useFetchState(
    signedIn ? "tempo" : null,
    fetchTempoKey,
  );
  const { state: clients, reload: reloadClients } = useFetchState(
    signedIn ? "clients" : null,
    fetchClients,
  );
  const { state: tools, reload: reloadTools } = useFetchState(
    signedIn ? "tools" : null,
    fetchTools,
  );
  const { state: mcpConnections, reload: reloadMcpConnections } = useFetchState(
    signedIn ? "mcp-connections" : null,
    fetchMcpConnections,
  );
  /**
   * A change answers the stored list, which the card shows; only a failed
   * change reads the list again, so no older read lands after a newer change.
   */
  const mcpConnectionsProps = useMemo(
    () => ({
      connections: mcpConnections,
      setScopes: (grantId: string, scopes: string[]) =>
        setMcpScopes(grantId, scopes).catch((err: unknown) => {
          reloadMcpConnections();
          throw err;
        }),
      revoke: (grantId: string) =>
        revokeMcpConnection(grantId).catch((err: unknown) => {
          reloadMcpConnections();
          throw err;
        }),
    }),
    [mcpConnections, reloadMcpConnections],
  );
  /** A switch change, then the list again, whether or not it was saved. */
  const toolsProps = useMemo(
    () => ({
      tools,
      set: (request: GatewayUiToolSet) => setTool(request).finally(reloadTools),
    }),
    [tools, reloadTools],
  );
  const login = useGatewayLogin(reloadAccounts);
  const saveAtlassian = useCallback(
    async (request: GatewayUiAtlassianSetRequest) => {
      const answer = await setAtlassian(request);
      reloadAtlassian();
      return answer;
    },
    [reloadAtlassian],
  );
  const removeAtlassian = useCallback(async () => {
    await clearAtlassian();
    reloadAtlassian();
  }, [reloadAtlassian]);
  const removeSlack = useCallback(async () => {
    await clearSlack();
    reloadSlack();
  }, [reloadSlack]);
  /** A pasted token, then the status again, whether or not it was kept. */
  const saveSlackToken = useCallback(
    (token: string) => setSlackToken(token).finally(reloadSlack),
    [reloadSlack],
  );
  /**
   * The last Check's answer (F002). The plain status reloaded beside it never
   * asks GitHub and cannot know a rejection, so the row adds the Check's
   * problem to it (`withCheckAnswer`), until the next explicit change to the
   * token or the connection.
   */
  const [checkedPat, setCheckedPat] = useState<GatewayUiGithubPat | null>(null);
  const removeGithub = useCallback(async () => {
    setCheckedPat(null);
    await clearGithub();
    reloadGithub();
    reloadGithubPat();
  }, [reloadGithub, reloadGithubPat]);
  /** A token change, then both statuses again, whether or not it was done. */
  const thenReloadGithub = useCallback(
    <T,>(run: Promise<T>): Promise<T> =>
      run.finally(() => {
        reloadGithubPat();
        reloadGithub();
      }),
    [reloadGithub, reloadGithubPat],
  );
  const patStatus = useMemo(
    () =>
      checkedPat &&
      (githubPat.status === "ready" || githubPat.status === "refreshing")
        ? { ...githubPat, data: withCheckAnswer(githubPat.data, checkedPat) }
        : githubPat,
    [checkedPat, githubPat],
  );
  const githubPatProps = useMemo(
    () => ({
      status: patStatus,
      set: (token: string) => {
        setCheckedPat(null);
        return thenReloadGithub(setGithubPat(token));
      },
      check: () => {
        setCheckedPat(null);
        return thenReloadGithub(
          checkGithubPat().then((answer) => {
            setCheckedPat(answer);
            return answer;
          }),
        );
      },
      clear: () => {
        setCheckedPat(null);
        return thenReloadGithub(clearGithubPat());
      },
    }),
    [patStatus, thenReloadGithub],
  );
  /** A set or clear, then the status again, whether or not it was done. */
  const forgejoProps = useMemo(
    () => ({
      status: forgejo,
      set: (token: string) => setForgejo(token).finally(reloadForgejo),
      // The answer is the status; the card keeps its problem on the row.
      check: checkForgejo,
      clear: () => clearForgejo().finally(reloadForgejo),
    }),
    [forgejo, reloadForgejo],
  );
  /** As Forgejo's, one card per keyed service the gateway offers. */
  const apiKeyProps = useMemo(
    () =>
      (
        [
          ["context7", context7, reloadContext7],
          ["brave", brave, reloadBrave],
          ["tempo", tempo, reloadTempo],
        ] as const
      ).map(([service, status, reload]) => ({
        service,
        status,
        set: (key: string) => setApiKey(service, key).finally(reload),
        check: () => checkApiKey(service),
        clear: () => clearApiKey(service).finally(reload),
      })),
    [context7, reloadContext7, brave, reloadBrave, tempo, reloadTempo],
  );
  const removeGoogle = useCallback(async () => {
    await clearGoogle();
    reloadGoogle();
  }, [reloadGoogle]);
  /** A client mutation, then the list again, whether or not it was done. */
  const thenReload = useCallback(
    <T,>(run: Promise<T>): Promise<T> => run.finally(reloadClients),
    [reloadClients],
  );
  const clientsProps = {
    clients,
    createCode: createEnrollmentCode,
    revoke: (clientId: string) => thenReload(revokeClient(clientId)),
    mintMcpToken: (clientId: string) => thenReload(mintMcpToken(clientId)),
    revokeMcpToken: (clientId: string) => thenReload(revokeMcpToken(clientId)),
    reload: reloadClients,
  };
  // Every answer reloads the list once, a refusal or an unconfirmed save
  // too: the page shows what the gateway holds, never a guess. The one
  // exception is a discovery refused as `unknown_account` (Task-1617 R7):
  // that row stays, with its text, until the page or another action reloads.
  const remove = useCallback(
    (accountId: string) => removeAccount(accountId).finally(reloadAccounts),
    [reloadAccounts],
  );
  const saveCompat = useCallback(
    (request: GatewayUiCompatSaveRequest) =>
      saveCompatAccount(request).finally(reloadAccounts),
    [reloadAccounts],
  );
  const discoverCompat = useCallback(
    (accountId: string) =>
      discoverCompatModels(accountId).then(
        (answer) => {
          reloadAccounts();
          return answer;
        },
        (err: unknown) => {
          const gone =
            err instanceof GatewayApiError && err.code === "unknown_account";
          if (!gone) reloadAccounts();
          throw err;
        },
      ),
    [reloadAccounts],
  );

  const signOut = useCallback(() => {
    setSigningOut(true);
    void fetch("/auth/logout", {
      method: "POST",
      credentials: "same-origin",
      headers: { [GATEWAY_UI_CSRF_HEADER]: "1" },
    })
      .catch(() => undefined)
      .then(reload);
  }, [reload]);

  const closeEnrollment = useCallback(
    (approved: boolean) => {
      setEnrollCode(null);
      if (approved) reloadClients();
    },
    [reloadClients],
  );

  const signin = signinCode(window.location.search);
  const page: GatewayPageState =
    state.status === "error"
      ? { kind: "unavailable" }
      : state.status === "ready" || state.status === "refreshing"
        ? state.data
          ? { kind: "signedIn", me: state.data }
          : {
              kind: "signedOut",
              ...(signin ? { signin } : {}),
              ...(connectCode === "signed_out"
                ? { atlassianSignedOut: true }
                : {}),
              ...(slackConnectCode === "signed_out"
                ? { slackSignedOut: true }
                : {}),
              ...(githubConnectCode === "signed_out"
                ? { githubSignedOut: true }
                : {}),
              ...(googleConnectCode === "signed_out"
                ? { googleSignedOut: true }
                : {}),
              ...(enrollCode ? { enrollmentWaiting: true } : {}),
              ...(mcpRequest ? { mcpAuthorizeWaiting: true } : {}),
            }
        : { kind: "loading" };

  return (
    <>
      <GatewayPage
        state={page}
        onSignOut={signOut}
        signingOut={signingOut}
        accounts={{ accounts, login, remove, saveCompat, discoverCompat }}
        pandeck={
          page.kind === "signedIn"
            ? {
                open: (step) =>
                  openPandeck({ userId: page.me.userId, ...step }),
              }
            : undefined
        }
        atlassian={{
          status: atlassian,
          save: saveAtlassian,
          clear: removeAtlassian,
          connect: startAtlassianConnect,
          callback: connectCode,
        }}
        slack={{
          status: slack,
          clear: removeSlack,
          connect: startSlackConnect,
          save: saveSlackToken,
          callback: slackConnectCode,
        }}
        github={{
          status: github,
          clear: removeGithub,
          connect: startGithubConnect,
          check: checkGithub,
          callback: githubConnectCode,
          pat: githubPatProps,
        }}
        google={{
          status: google,
          clear: removeGoogle,
          connect: startGoogleConnect,
          callback: googleConnectCode,
        }}
        forgejo={forgejoProps}
        coder={{ status: coder, reloadStatus: reloadCoder }}
        apiKeys={apiKeyProps}
        clients={clientsProps}
        requests={{ fetchRequests }}
        tools={toolsProps}
        mcpConnections={mcpConnectionsProps}
      />
      {page.kind === "signedIn" && mcpRequest && !enrollCode ? (
        <GatewayMcpAuthorize
          key={mcpRequest}
          request={mcpRequest}
          email={page.me.email}
          userId={page.me.userId}
          describe={describeMcpAuthorization}
          decide={decideMcpAuthorization}
          onClose={() => setMcpRequest(null)}
        />
      ) : null}
      {page.kind === "signedIn" && enrollCode ? (
        <GatewayEnrollApproval
          key={enrollCode}
          userCode={enrollCode}
          email={page.me.email}
          lookup={lookupEnrollment}
          decide={decideEnrollment}
          onClose={closeEnrollment}
        />
      ) : null}
    </>
  );
}
