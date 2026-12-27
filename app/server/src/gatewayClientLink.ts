/**
 * Client mode (plan Task-1384 §4, M15): the server's {@link GatewayLink} to a
 * remote gateway it reaches through the relay (`relay/relay.ts`). Gateway
 * client 1.0 runs over the relay's Unix socket; engines spend their leases at
 * the relay's loopback port, which adds the client's TLS identity.
 *
 * The gateway owns the accounts: on connect and on every `accounts.changed`
 * the link mirrors them into the credential profile registry
 * (`mirrorRemoteCredentialProfiles`), metadata only, so routing, pins and
 * Automatic work on them unchanged. Nothing is pushed. The first connect
 * reconciles the in-process Worker with no live lease; a lost connection is
 * dialled again every 2 s, without a reconcile, and grants in between fail
 * with U7's text. The server's own requests spend a client lease
 * (`leases.client`), one per account for this boot. Logins are the gateway's
 * (Task-1385): `remoteLogins.ts` drives them through `logins.*`, and the
 * login-hold calls refuse here. A lost connection marks the running logins
 * interrupted, and every connect has them reconciled with the gateway. The user's Atlassian credential is the
 * gateway's too (Task-1397): `remoteIntegrations.ts` sets, clears and reads
 * its status through `integrations.*`; after every connect the link reads
 * the status and announces the Jira section, so Settings shows it. The
 * gateway's tools (Task-1398) are listed on every connect before the
 * connection is published (`remoteTools.ts`), and the agents' calls go out
 * as `tools.call`, each bounded at 40 s. A gateway write (gateway client 1.1,
 * Task-1463 P6b) proposes with `tools.prepare`, bounded the same, and an
 * approved one applies with `tools.apply`, bounded at 55 s, whose outcome
 * says whether the edge provably never saw it. A file tool's call (gateway
 * client 1.2, Task-1441 P7a) is `tools.call` bounded at 215 s and read only
 * as a file answer; one runs at a time, and its slot is held until the
 * request retires, so late 100 MiB answers never stack. A client-mode upload
 * (gateway client 1.3, Task-1441 P8a) opens a reservation with
 * `uploads.open` and sends the approved bytes as `uploads.put` chunks of at
 * most 1 MiB, each bounded at 30 s; the apply that consumes it is bounded
 * for its bytes, `uploadApplyCallMs(W)`, at most 155 s. GitHub work for a
 * repository the gateway's GitHub App installation covers (gateway client
 * 1.6, Task-1448) goes out as `github.api` through `remoteGithub.ts`, which
 * reads the coverage after every connect; any other repository's, with
 * `credential: "pat"` (1.7, Task-1566), only to an edge whose handshake
 * named 1.7 or later. Every Forgejo request (gateway client 1.8, Task-1607)
 * goes out as `forgejo.api` through `remoteForgejo.ts`, only to an edge
 * whose handshake named 1.8 or later; its answer is decoded for the call's
 * own body bound. OpenAI-compatible accounts (1.9, Task-1610) are the
 * gateway's as well, key in its vault: the mirror carries their endpoint
 * without a key, and `remoteCompatAccounts.ts` creates, edits and tests them
 * through the port installed here, which sends `compat.save` only to an
 * edge that named 1.9 or later and answers once the re-listed mirror shows
 * the save.
 *
 * Gateway client 1.13 (Task-1551): the edge's `tools.changed` makes the link
 * list the tools again, one listing at a time with at most one more queued;
 * a failed relist keeps the current listing (the edge still refuses what is
 * off). A Pandeck-hosted GitHub tool's `github.api` request names its tool,
 * and the link sends that name only to an edge whose handshake named 1.13 or
 * later, decided per send on the connection that carries it.
 *
 * Gateway client 1.14 (Task-1631, Task-1464): Settings → GitHub, Slack and
 * Google read the gateway's personal access token and connections with
 * `integrations.status`, sent only to an edge that named 1.14 or later.
 * In 1.15 Forgejo, Context7 and Brave get the same status check, and the
 * link remembers the Forgejo instance from hello.
 *
 * Gateway client 1.19 (Task-1652): the user's settings profile. After each
 * published connection the link tells `gatewaySettingsMirror.ts` whether its
 * handshake named 1.19; against one that did, the mirror catches up through
 * `settings.subscribe` and `settings.items`, each bounded at 15 s, and keeps
 * `settings.events` pushes in `DATA_DIR/settings/gateway-settings.json`.
 * Nothing reads that copy yet, and model links never wait for it.
 */
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import type {
  GatewayCheckReason,
  GatewayCheckUnavailable,
  ScheduleWakeStatus,
} from "@assistant/shared";
import {
  installRemoteCredentialProfileUpdater,
  mirrorRemoteCredentialProfiles,
  type RemoteCredentialProfile,
} from "./credentialProfiles.ts";
import { DATA_DIR } from "./config.ts";
import { errorText } from "./errors.ts";
import type { ForgejoGatewayRequest } from "./forgejoClient.ts";
import {
  forgetGatewayForgejoInstance,
  rememberGatewayForgejoInstance,
} from "./forgejoSettings.ts";
import type { GithubGatewayRequest } from "./githubClient.ts";
import {
  ACCOUNT_ROUTING_MINOR,
  ACCOUNT_UPDATE_MINOR,
  CLIENT_METHODS,
  CLIENT_REVOKED,
  CODER_API_MINOR,
  FORGEJO_API_MINOR,
  FORGEJO_KEYED_STATUS_MINOR,
  COMPAT_ACCOUNTS_MINOR,
  COMPAT_FAILURES,
  GATEWAY_CLIENT_PROTOCOL,
  GITHUB_API_PAT_MINOR,
  INTEGRATION_STATUS_MINOR,
  JIRA_API_MINOR,
  KEYED_API_MAX_REQUEST_BYTES,
  KEYED_API_MINOR,
  LOGIN_CLEAR_MINOR,
  SCHEDULE_WAKE_MINOR,
  SETTINGS_MINOR,
  TEMPO_API_MAX_REQUEST_BYTES,
  TEMPO_API_MINOR,
  SLACK_WATCH_MINOR,
  GMAIL_WATCH_MINOR,
  TOOL_CARD_PAYLOAD_MINOR,
  TOOLS_CHANGED_MINOR,
  decodeJiraApiAnswer,
  decodeSlackWatchAnswer,
  decodeGmailWatchAnswer,
  decodeKeyedApiAnswer,
  decodeTempoApiAnswer,
  FileAnswerRefusal,
  decodeAccounts,
  decodeClientIdentity,
  decodeCoderClientAnswer,
  decodeCompatSaved,
  decodeFileAnswer,
  decodeForgejoApiAnswer,
  decodeForgejoInstance,
  decodeForgejoStatusAnswer,
  decodeGithubApiAnswer,
  decodeGithubPatStatusAnswer,
  decodeGoogleStatusAnswer,
  decodeIntegrationStatus,
  decodeKeyedStatusAnswer,
  decodeSlackStatusAnswer,
  decodeScheduleWakeAttendedAnswer,
  decodeScheduleWakeProbe,
  decodeScheduleWakeReleaseAnswer,
  decodeScheduleWakeSetAnswer,
  decodeSettingsEventsFrame,
  decodeSettingsItemsAnswer,
  decodeSettingsSubscribeAnswer,
  decodeSettingsWriteAnswer,
  encodeSettingsWriteRequest,
  decodeLocalToolsOff,
  decodeLoginEvent,
  decodeApplyAnswer,
  decodeLoginStarted,
  decodePrepareAnswer,
  decodeToolAnswer,
  decodeToolListing,
  decodeUploadOpenAnswer,
  decodeUploadPutAnswer,
  decodeUploadReleaseAnswer,
  gatewayClientSpeaks,
  encodeClientMessage,
  encodeCoderClientRequest,
  isCompatFailure,
  shownClientVersion,
  UNKNOWN_ACCOUNT,
  UNKNOWN_LOGIN,
  type ClientAccount,
  type StatusIntegration,
} from "./gateway/clientMethods.ts";
import {
  decodeLeaseGranted,
  decodeLeaseRevoked,
  decodeLeasesRevoked,
  encodeControlDone,
} from "./gateway/controlMethods.ts";
import {
  GATEWAY_LOGIN_UNAVAILABLE_TEXT,
  GatewayUnavailableError,
  installGatewayLink,
  type GatewayConnectionState,
  type GatewayLink,
} from "./gatewayLink.ts";
import { createGatewaySettingsMirror } from "./gatewaySettingsMirror.ts";
import {
  GatewaySettingsWriteError,
  type GatewaySettingsFence,
} from "./gatewaySettingsResolution.ts";
import { installGatewaySettings } from "./gatewaySettingsSync.ts";
import {
  gatewayCheckReason,
  IntegrationRefusal,
  installRemoteGatewayStatusPort,
  installRemoteIntegrationPort,
  isIntegrationRefusalCode,
  atlassianStatusReceiver,
} from "./remoteIntegrations.ts";
import { installRemoteJiraPort } from "./remoteJira.ts";
import { installSlackWatchPort } from "./watches/slackWatchPort.ts";
import { installGmailWatchPort } from "./watches/gmailWatchPort.ts";
import { installRemoteKeyedApiPort } from "./remoteKeyedApi.ts";
import {
  createRemoteCoderPorts,
  type RemoteCoderApproval,
} from "./remoteCoder.ts";
import { installRemoteTempoPort } from "./remoteTempo.ts";
import type { ScheduleWakeLink } from "./schedules/scheduleWakePublisher.ts";
import {
  installRemoteForgejo,
  type RemoteForgejoResult,
} from "./remoteForgejo.ts";
import {
  installRemoteGithub,
  type RemoteGithubResult,
} from "./remoteGithub.ts";
import {
  installRemoteLoginPort,
  remoteLoginEvent,
  remoteLoginsDisconnected,
  remoteLoginsReconnected,
} from "./remoteLogins.ts";
import {
  RemoteToolRefusal,
  acceptRemoteTools,
  applyListing,
  installRemoteToolPort,
  markDisconnected,
  type RemoteFileAnswer,
  type RemotePrepareAnswer,
  type RemoteUploadPort,
  type RemoteToolAnswer,
  type RemoteToolDescriptor,
} from "./remoteTools.ts";
import {
  COMPAT_UNSUPPORTED_TEXT,
  RemoteCompatRefusal,
  installRemoteCompatPort,
} from "./remoteCompatAccounts.ts";
import type { Payload } from "./workerProtocol/codec.ts";
import {
  BUSY,
  UNKNOWN_METHOD,
  WorkerConnection,
  type ConnectionLimits,
  WorkerRequestError,
  WorkerRequestNotSentError,
} from "./workerProtocol/connection.ts";
import type { EngineGatewayAccess } from "./workerProtocol/engineMethods.ts";
import { dialUnixSocket } from "./workerProtocol/unixSocketTransport.ts";

/** A gateway status read: the decoded answer, an older edge, or a closed reason. */
type GatewayStatusAnswer<A> =
  | { ok: true; value: A }
  | { ok: "outdated"; peerVersion: string | undefined }
  | { ok: false; reason: GatewayCheckReason };

/** A status read that got no answer about the credential. */
function gatewayStatusFailure(
  answer: Exclude<GatewayStatusAnswer<unknown>, { ok: true }>,
): { state: "outdated" } | GatewayCheckUnavailable {
  return answer.ok === "outdated"
    ? { state: "outdated" }
    : { state: "unavailable", reason: answer.reason };
}

/**
 * A not-connected Slack or Google answer: a record the vault could not read
 * is a reason, not a problem with the connection.
 */
function gatewayConnectionProblem(
  problem:
    "vault_locked" | "vault_unavailable" | "invalid" | "rejected" | undefined,
):
  | { state: "absent" }
  | { state: "problem"; problem: "invalid" | "rejected" }
  | GatewayCheckUnavailable {
  if (problem === undefined) return { state: "absent" };
  if (problem === "invalid" || problem === "rejected")
    return { state: "problem", problem };
  return { state: "unavailable", reason: problem };
}

const READY_TIMEOUT_MS = 10_000;
/** The in-process Worker's id, as `gatewayLink.ts` names it. */
const IN_PROCESS_WORKER_ID = "local";
const REDIAL_MS = 2_000;
/** Bounds ordinary gateway reads beyond the edge's own 30 s. */
const TOOL_CALL_MS = 40_000;
/** Enriched Google reads need to outlast the edge's 120 s deadline. */
const GOOGLE_LONG_READS = new Set([
  "google_calendar_list_events",
  "google_meet_list_records",
  "google_gmail_thread_preview",
]);
const GOOGLE_READ_CALL_MS = 130_000;
/**
 * Bounds an approved gateway write beyond the edge's own 45 s apply deadline
 * (Task-1463 P6b); it has no caller signal.
 */
const APPLY_CALL_MS = 55_000;
/**
 * Bounds a file tool's call (Task-1441 P7a, G1): the edge's own 150 s
 * `FILE_DEADLINE_MS` (`gatewayTools/confluenceDownload.ts`, which this
 * server may not import), 60 s for up to 102 MiB to arrive (about 1.7 MB/s),
 * and a 5 s margin.
 */
const FILE_CALL_MS = 150_000 + 60_000 + 5_000;
/**
 * A file call stopped here (timeout or cancel) whose request has not retired
 * this long after it was sent ends the link (Task-1441 P7a, H1): past the
 * edge's longest legitimate path, 150 s deadline + 65 s output + 1 s grace.
 */
const FILE_RETIRE_MS = 300_000;
const MIB = 1024 * 1024;
/**
 * Bound `uploads.open` and each `uploads.put` (Task-1441 P8a, v09 P3): one
 * put is at most 1 MiB, so 30 s is far past P7a's assumed 1.7 MB/s floor.
 */
const OPEN_CALL_MS = 30_000;
const PUT_CALL_MS = 30_000;
/** Bounds one logical settings read or write (Task-1652 AC11, PR2 AC8). */
const SETTINGS_READ_MS = 15_000;
// The edge bounds confirm/resolve to 15 seconds. Leave time for the link.
const SCHEDULE_WAKE_CALL_MS = 20_000;
// Release can use both the edge's 15 s read and its separate 30 s write bound.
const SCHEDULE_WAKE_RELEASE_MS = 50_000;
/**
 * How long a settings write waits for its own echo before the save returns
 * (Task-1652 PR2 AC9); a later echo is reconciled like any push.
 */
const SETTINGS_ECHO_WAIT_MS = 5_000;

/**
 * Bounds an apply that consumes an upload of `work` bytes (Task-1441 P8a,
 * v09 P3): the edge's own upload deadline, 45 s plus 1 s per started MiB
 * and at most 145 s (`uploadApplyDeadlineMs` in `uploadApplyDeadline.ts`,
 * re-exported by `gatewayTools/uploads.ts`, which this server may not import),
 * plus 10 s, at most 155 s. A table test pins both copies.
 */
export function uploadApplyCallMs(work: number): number {
  const edge = Math.min(145_000, 45_000 + 1_000 * Math.ceil(work / MIB));
  return Math.min(155_000, edge + 10_000);
}
/**
 * What the edge may send this server (Task-1441 P7a, G4): one maximal file
 * answer, 100 MiB plus its 2 MiB headroom, beside 4 MiB of ordinary traffic.
 * The link serves only `accounts.changed`, `logins.event`, `tools.changed`
 * and `settings.events`.
 */
const LINK_LIMITS: ConnectionLimits = {
  maxMessageBytes: 102 * MIB,
  maxBufferedBytes: 106 * MIB,
  maxPartialMessages: 8,
  maxServing: 256,
};

/** An answer the link's decoder refused; `cause` is the decoder's error. */
class UndecodableAnswer extends Error {}

function decodeOrThrow<A>(
  decode: (payload: Payload) => A,
  payload: Payload,
): A {
  try {
    return decode(payload);
  } catch (err) {
    throw new UndecodableAnswer("undecodable answer", { cause: err });
  }
}

export interface GatewayClientLinkOptions {
  /** The relay's client-protocol socket. */
  socketPath: string;
  /** The relay's loopback model port. */
  relayPort: number;
  log?: (line: string) => void;
  /** Boot composition only: pass the sealed apply capability to the approval executor. */
  installCoderApproval?: (approval: RemoteCoderApproval) => void;
  scheduleWake?: ScheduleWakeLink;
}

function failure(err: unknown): string {
  return err instanceof WorkerRequestError ? err.code : errorText(err);
}

function loginUnavailable(): Error {
  return new Error(GATEWAY_LOGIN_UNAVAILABLE_TEXT);
}

/** The relay's status survives exit, even if Pandeck did not have a dial open. */
function relayRevoked(socketPath: string): boolean {
  const expected = `${CLIENT_REVOKED}\n`;
  try {
    const fd = openSync(
      `${socketPath}.revoked`,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const entry = fstatSync(fd);
      if (
        !entry.isFile() ||
        entry.uid !== process.geteuid?.() ||
        (entry.mode & 0o777) !== 0o600 ||
        entry.size !== expected.length
      )
        return false;
      const bytes = Buffer.alloc(expected.length);
      return (
        readSync(fd, bytes) === bytes.length && bytes.toString() === expected
      );
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
}

/** Starts the remote link and installs it; it never throws on a dial. */
export function startGatewayClientLink(
  options: GatewayClientLinkOptions,
): GatewayLink {
  const log =
    options.log ??
    ((line: string) => console.log(`[gateway-client-link] ${line}`));
  const baseUrl = `http://127.0.0.1:${options.relayPort}`;
  let connection: WorkerConnection | undefined;
  let connecting: WorkerConnection | undefined;
  let closing = false;
  let revoked: "marker" | "handshake" | undefined;
  let reconciled = false;
  let redial: ReturnType<typeof setTimeout> | undefined;
  const needsLogin = new Map<string, boolean>();
  const pendingAccountPush = new WeakMap<WorkerConnection, symbol>();
  /** Connections that heard `tools.changed` before they were published. */
  const changedWhileConnecting = new WeakSet<WorkerConnection>();
  let relisting = false;
  let relistAgain = false;
  const serverLeases = new Map<string, Promise<EngineGatewayAccess>>();
  const stateListeners = new Set<(state: GatewayConnectionState) => void>();
  const stateNow = (): GatewayConnectionState =>
    revoked ? "revoked" : connection ? "connected" : "connecting";
  const stateChanged = (): void => {
    const state = stateNow();
    for (const listener of [...stateListeners]) listener(state);
  };
  let resolveReady!: (ok: boolean) => void;
  const nextReadiness = () =>
    new Promise<boolean>((resolve) => {
      resolveReady = resolve;
    });
  let ready = nextReadiness();
  const markRevoked = (source: NonNullable<typeof revoked>): void => {
    if (closing || revoked) return;
    revoked = source;
    clearTimeout(redial);
    redial = undefined;
    serverLeases.clear();
    connection?.end("the client is revoked on the gateway");
    connecting?.end("the client is revoked on the gateway");
    resolveReady(false);
    options.scheduleWake?.disconnected(true);
    stateChanged();
    log("this client was revoked on the gateway; re-enroll");
    if (source === "marker") schedule();
  };

  // Client mode from the start: no local account shows before the mirror.
  mirrorRemoteCredentialProfiles([]);

  const mirror = (accounts: ClientAccount[]): void => {
    needsLogin.clear();
    for (const account of accounts)
      needsLogin.set(account.id, account.needsLogin);
    for (const id of serverLeases.keys())
      if (!needsLogin.has(id)) serverLeases.delete(id);
    mirrorRemoteCredentialProfiles(
      accounts.map((account): RemoteCredentialProfile => ({ ...account })),
    );
  };

  /**
   * One bounded settings read (AC11, AC20): the answer, or `undefined` when
   * it failed, was refused or timed out (logged by code); `retired` settles
   * with the raw request, which a timeout only cancels.
   */
  const settingsRead = <A>(
    opened: WorkerConnection,
    method: string,
    body: object,
    decode: (payload: Payload) => A,
  ) => {
    let retired = Promise.resolve();
    const answer = boundedToolRequest<A | undefined>(
      opened,
      method,
      encodeClientMessage(body),
      new AbortController().signal,
      decode,
      (code) => {
        log(`${method}: ${code}`);
        return undefined;
      },
      SETTINGS_READ_MS,
      (request) => {
        retired = request.then(
          () => undefined,
          () => undefined,
        );
      },
    ).catch((err: unknown) => {
      log(
        `${method}: ${failure(err instanceof UndecodableAnswer ? err.cause : err)}`,
      );
      return undefined;
    });
    return { answer, retired };
  };
  const settingsMirror = createGatewaySettingsMirror<WorkerConnection>({
    cachePath: join(DATA_DIR, "settings", "gateway-settings.json"),
    port: {
      snapshot: (opened) =>
        settingsRead(opened, CLIENT_METHODS.settingsSubscribe, {}, (payload) =>
          decodeSettingsSubscribeAnswer(payload, false),
        ),
      digest: (opened) =>
        settingsRead(
          opened,
          CLIENT_METHODS.settingsSubscribe,
          { digest: true },
          (payload) => decodeSettingsSubscribeAnswer(payload, true),
        ),
      items: (opened, ids) =>
        settingsRead(
          opened,
          CLIENT_METHODS.settingsItems,
          { ids },
          decodeSettingsItemsAnswer,
        ),
      ended: (opened) => opened.isEnded,
    },
    decodeSnapshot: (json) => decodeSettingsSubscribeAnswer({ json }, false),
    log,
  });

  /**
   * A raw `settings.write` whose logical wait timed out stays unretired until
   * the edge answers or the connection ends; no other write goes meanwhile.
   */
  let settingsWriteUnretired = false;
  let settingsWrites: Promise<void> = Promise.resolve();
  const offline = (): Error => new GatewaySettingsWriteError("offline");
  const refused = (): Error => new GatewaySettingsWriteError("refused");
  /**
   * One write (Task-1652 PR2 AC8, AC9; PR3 AC7): the `offline` kind (S8) for
   * any transport failure or a copy other than `fence`'s, marked
   * `unanswered` once the request was sent (no answer by its bound, the
   * connection ending first, the serving-cap refusal), the `refused` kind
   * (G1) for any edge refusal, undecodable answer or failed pre-check, with
   * only the code logged. Then the fenced, bounded wait for its echo, whose
   * outcome it answers.
   */
  const writeSettings = async (
    upserts: { id: string; value: unknown }[],
    options: {
      mode?: "initialize" | "replace";
      fence?: GatewaySettingsFence;
    } = {},
  ): Promise<{ applied: boolean }> => {
    const method = CLIENT_METHODS.settingsWrite;
    if (settingsWriteUnretired) {
      log(`${method}: an earlier write is unretired`);
      throw offline();
    }
    const target = settingsMirror.writeFence();
    if (!target || connection !== target.connection) throw offline();
    const { fence } = options;
    if (
      fence &&
      (fence.generation !== target.fence.generation ||
        fence.namespace !== target.fence.namespace ||
        fence.userId !== target.fence.userId)
    ) {
      log(`${method}: the settings copy changed since the write was planned`);
      throw offline();
    }
    let payload: Payload;
    try {
      payload = encodeSettingsWriteRequest(upserts, options.mode);
    } catch {
      log(`${method}: refused before sending`);
      throw refused();
    }
    let sent = false;
    settingsWriteUnretired = true;
    const retire = (): void => {
      settingsWriteUnretired = false;
    };
    let answer: { revisions: { id: string; revision: number }[] } | undefined;
    let unanswered: "timeout" | undefined;
    try {
      answer = await boundedToolRequest(
        target.connection,
        method,
        payload,
        new AbortController().signal,
        decodeSettingsWriteAnswer,
        (code) => {
          log(`${method}: ${code}`);
          // `cancelled`: withdrawn before it was sent.
          if (code === "timeout") unanswered = code;
          return undefined;
        },
        SETTINGS_READ_MS,
        (request) => {
          sent = true;
          void request.then(retire, retire);
        },
      );
    } catch (err) {
      if (!sent) retire();
      if (err instanceof UndecodableAnswer) {
        log(`${method}: undecodable answer`);
        throw refused();
      }
      log(`${method}: ${failure(err)}`);
      // The serving-cap refusal is transport (S8) in any spelling; every
      // other peer code is the edge refusing the write (G1).
      const busy =
        err instanceof WorkerRequestError && err.code.toLowerCase() === BUSY;
      if (err instanceof WorkerRequestError && !busy) throw refused();
      if (!sent) throw offline();
      throw new GatewaySettingsWriteError("offline", busy ? "busy" : "ended");
    }
    if (!answer) throw new GatewaySettingsWriteError("offline", unanswered);
    const applied = await settingsMirror.awaitRevisions(
      target.fence,
      answer.revisions,
      SETTINGS_ECHO_WAIT_MS,
    );
    return { applied };
  };
  const uninstallSettings = installGatewaySettings({
    view: () => settingsMirror.view(),
    subscribe: (listener) => settingsMirror.subscribe(listener),
    write(upserts, options) {
      const run = settingsWrites.then(() => writeSettings(upserts, options));
      settingsWrites = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },
  });

  const ownsAccountMirror = (opened: WorkerConnection): boolean =>
    !closing &&
    !opened.isEnded &&
    (connection === opened || connecting === opened);

  const listAndMirrorAccounts = async (
    opened: WorkerConnection,
  ): Promise<void> => {
    // Await the connection's reply directly, without another async wrapper.
    // A push decoded *after* that reply has applied synchronously, but its
    // marker has not drained yet. A push decoded *before* it has drained.
    const listed = await opened.request(
      CLIENT_METHODS.listAccounts,
      encodeClientMessage({}),
    );
    if (!ownsAccountMirror(opened)) return;
    const accounts = decodeAccounts(listed);
    if (!pendingAccountPush.has(opened)) mirror(accounts);
  };

  const dial = async (): Promise<WorkerConnection> => {
    const endpoint = await dialUnixSocket(options.socketPath);
    const opened: WorkerConnection = new WorkerConnection(endpoint, {
      handshake: { role: "worker", workerId: "pandeck-server" },
      protocol: GATEWAY_CLIENT_PROTOCOL,
      limits: LINK_LIMITS,
      handlers: {
        [CLIENT_METHODS.scheduleWakeProbe]: (payload) => {
          decodeScheduleWakeProbe(payload);
          return Promise.resolve(encodeControlDone());
        },
        [CLIENT_METHODS.accountsChanged]: (payload) => {
          if (ownsAccountMirror(opened)) {
            const accounts = decodeAccounts(payload);
            // Apply before any following login event reads the mirror. Mark
            // this push until its place in the microtask queue has passed, so
            // an earlier list reply in this read cannot overwrite it.
            const mark = Symbol();
            pendingAccountPush.set(opened, mark);
            queueMicrotask(() => {
              if (pendingAccountPush.get(opened) === mark)
                pendingAccountPush.delete(opened);
            });
            mirror(accounts);
          }
          return Promise.resolve(encodeControlDone());
        },
        [CLIENT_METHODS.loginEvent]: (payload) => {
          const decoded = decodeLoginEvent(payload);
          if (decoded) remoteLoginEvent(decoded.loginId, decoded.event);
          return Promise.resolve(encodeControlDone());
        },
        [CLIENT_METHODS.toolsChanged]: () => {
          // Before its connection is published, the connect relists after.
          if (connection === opened) relist();
          else changedWhileConnecting.add(opened);
          return Promise.resolve(encodeControlDone());
        },
        [CLIENT_METHODS.settingsEvents]: (payload) => {
          // An undecodable frame makes the mirror take a snapshot.
          let frame: ReturnType<typeof decodeSettingsEventsFrame> | undefined;
          try {
            frame = decodeSettingsEventsFrame(payload);
          } catch (err) {
            log(`${CLIENT_METHODS.settingsEvents}: ${errorText(err)}`);
          }
          settingsMirror.frame(opened, frame);
          return Promise.resolve(encodeControlDone());
        },
      },
      onEnd: (reason, { refusal }) => {
        settingsMirror.disconnected(opened);
        const wasConnected = connection === opened;
        if (wasConnected) {
          connection = undefined;
          markDisconnected();
          // Login events sent meanwhile are lost (the gateway keeps none).
          remoteLoginsDisconnected();
        }
        if (revoked) return;
        if (!closing) {
          if (relayRevoked(options.socketPath)) return markRevoked("marker");
          if (
            refusal?.reason === CLIENT_REVOKED &&
            GATEWAY_CLIENT_PROTOCOL.compatible(refusal.version)
          )
            return markRevoked("handshake");
        }
        if (wasConnected) {
          options.scheduleWake?.disconnected();
          stateChanged();
        }
        if (closing) return;
        log(`connection ended: ${reason}`);
        schedule();
      },
    });
    return opened;
  };

  const connect = async (): Promise<void> => {
    redial = undefined;
    if (closing || revoked === "handshake") return;
    if (relayRevoked(options.socketPath)) {
      if (revoked === "marker") schedule();
      else markRevoked("marker");
      return;
    }
    if (revoked === "marker") {
      // A marker belongs to the last relay run. While it exists, the timer
      // only checks the file. A successful relay start retires it, so even
      // a link that started first can try the new relay.
      revoked = undefined;
      reconciled = false;
      ready = nextReadiness();
      stateChanged();
      if (closing) return;
    }
    let opened: WorkerConnection | undefined;
    try {
      opened = await dial();
      connecting = opened;
      const hello = await opened.request(
        CLIENT_METHODS.hello,
        encodeClientMessage({}),
      );
      const { clientId, userId } = decodeClientIdentity(hello);
      await listAndMirrorAccounts(opened);
      if (!reconciled) {
        // This boot holds no lease yet: an earlier boot's engines died with it.
        const { revoked } = decodeLeasesRevoked(
          await opened.request(
            CLIENT_METHODS.reconcileWorker,
            encodeClientMessage({ workerId: IN_PROCESS_WORKER_ID, live: [] }),
          ),
        );
        reconciled = true;
        log(`revoked ${revoked.length} engine leases of earlier boots`);
      }
      const listing = await listTools(opened);
      // A dial that ended meanwhile has scheduled its redial; it publishes
      // nothing, nor does a closing link.
      if (closing || opened.isEnded) {
        opened.end("the server link closed");
        return;
      }
      applyListing(listing.tools, listing.localToolsOff);
      forgejo.connected(
        gatewayClientSpeaks(opened.peerVersion, FORGEJO_API_MINOR),
      );
      // Publish the connection only after the effective URL reflects this edge.
      try {
        if (
          gatewayClientSpeaks(opened.peerVersion, FORGEJO_KEYED_STATUS_MINOR)
        ) {
          const instance = decodeForgejoInstance(hello);
          if (instance === undefined)
            log("the gateway did not name a valid Forgejo instance");
          else rememberGatewayForgejoInstance(instance ?? "");
        } else {
          forgetGatewayForgejoInstance();
        }
      } catch {
        log("could not update the remembered Forgejo instance");
      }
      connection = opened;
      publishScheduleWakeConnection(opened);
      stateChanged();
      log(`the gateway speaks ${shownClientVersion(opened.peerVersion)}`);
      log(`ready as client ${clientId} of user ${userId}`);
      if (changedWhileConnecting.has(opened)) relist();
      remoteLoginsReconnected();
      resolveReady(true);
      // Never awaited: the settings catch-up starts after publication (AC11).
      settingsMirror.connected(
        opened,
        userId,
        gatewayClientSpeaks(opened.peerVersion, SETTINGS_MINOR),
      );
      void readIntegrationStatus(opened);
      github.connected(
        gatewayClientSpeaks(opened.peerVersion, GITHUB_API_PAT_MINOR),
      );
    } catch (err) {
      if (closing || revoked) return;
      if (relayRevoked(options.socketPath)) return markRevoked("marker");
      log(`unavailable: ${failure(err)}`);
      // An unpublished dial goes with its failed connect; the redial replaces it.
      if (opened && connection !== opened) opened.end("the connect failed");
      schedule();
    } finally {
      if (connecting === opened) connecting = undefined;
    }
  };

  /**
   * The gateway's tools and the Pandeck-hosted ones it names turned off; a
   * gateway without tools lists none.
   */
  const listTools = async (
    opened: WorkerConnection,
  ): Promise<{
    tools: RemoteToolDescriptor[];
    localToolsOff: string[];
  }> => {
    try {
      const answer = await opened.request(
        CLIENT_METHODS.toolsList,
        encodeClientMessage({}),
      );
      return {
        tools: acceptRemoteTools(decodeToolListing(answer)),
        localToolsOff: decodeLocalToolsOff(answer),
      };
    } catch (err) {
      if (
        err instanceof WorkerRequestError &&
        (err.code === "tools_unavailable" || err.code === UNKNOWN_METHOD)
      )
        return { tools: [], localToolsOff: [] };
      throw err;
    }
  };

  /**
   * Lists the tools again on the published connection (`tools.changed`):
   * one listing at a time, and a change heard meanwhile runs one more. A
   * listing whose connection is no longer published is dropped (its
   * successor listed on connect); a failed one keeps the current listing.
   */
  const relist = (): void => {
    if (relisting) {
      relistAgain = true;
      return;
    }
    relisting = true;
    void (async () => {
      try {
        do {
          relistAgain = false;
          const opened = connection;
          if (!opened) return;
          try {
            const listing = await listTools(opened);
            if (connection !== opened) continue;
            applyListing(listing.tools, listing.localToolsOff);
            log(
              `tools listed again: ${listing.tools.length} tool(s), ${listing.localToolsOff.length} turned off`,
            );
          } catch (err) {
            log(
              `${CLIENT_METHODS.toolsList}: ${failure(err)}; keeping the current tools`,
            );
          }
        } while (relistAgain);
      } finally {
        relisting = false;
      }
    })();
  };

  /** The stored credential's status, so a restarted server shows it. */
  const readIntegrationStatus = async (
    opened: WorkerConnection,
  ): Promise<void> => {
    try {
      const receive = atlassianStatusReceiver();
      receive(
        decodeIntegrationStatus(
          await opened.request(
            CLIENT_METHODS.integrationStatus,
            encodeClientMessage({ integration: "atlassian", check: false }),
          ),
        ),
      );
    } catch (err) {
      log(`${CLIENT_METHODS.integrationStatus}: ${failure(err)}`);
      return;
    }
    try {
      const { announceSettingsWritten } = await import("./settingsService.ts");
      await announceSettingsWritten(["jira"]);
    } catch (err) {
      log(`announcing the Jira status failed: ${errorText(err)}`);
    }
  };

  const schedule = (): void => {
    if (closing || revoked === "handshake" || redial) return;
    redial = setTimeout(() => void connect(), REDIAL_MS);
    redial.unref();
  };

  const readyWithin = (ms: number): Promise<boolean> =>
    revoked
      ? Promise.resolve(false)
      : new Promise((resolve) => {
          const timer = setTimeout(() => resolve(false), ms);
          void ready.then((ok) => {
            clearTimeout(timer);
            resolve(ok);
          });
        });

  const relayConnection = (): WorkerConnection => {
    if (!connection) throw new Error("the relay is not connected");
    return connection;
  };
  const request = async (method: string, payload: Payload): Promise<Payload> =>
    relayConnection().request(method, payload);

  const grantClientLease = async (
    accountId: string,
  ): Promise<EngineGatewayAccess> => {
    if (!(await readyWithin(READY_TIMEOUT_MS)))
      throw new GatewayUnavailableError();
    try {
      const granted = decodeLeaseGranted(
        await request(
          CLIENT_METHODS.clientLease,
          encodeClientMessage({ accountId }),
        ),
      );
      return { baseUrl, leaseToken: granted.token };
    } catch (err) {
      log(
        `${CLIENT_METHODS.clientLease} (account ${accountId}): ${failure(err)}`,
      );
      throw new GatewayUnavailableError();
    }
  };

  // Discovery and server-side runs own the same single-flight server lease.
  // A second grant would revoke the first at the edge.
  const serverAccess = (profileId: string): Promise<EngineGatewayAccess> => {
    if (closing || revoked)
      return Promise.reject(new GatewayUnavailableError());
    const known = serverLeases.get(profileId);
    if (known) return known;
    const granting = grantClientLease(profileId);
    serverLeases.set(profileId, granting);
    void granting.catch(() => {
      if (serverLeases.get(profileId) === granting)
        serverLeases.delete(profileId);
    });
    return granting;
  };

  const changeAccount = async (
    method:
      typeof CLIENT_METHODS.updateAccount | typeof CLIENT_METHODS.loginClear,
    body: object,
    minor: number,
    unsupportedText: string,
  ): Promise<void> => {
    if (!(await readyWithin(READY_TIMEOUT_MS))) throw loginUnavailable();
    const opened = connection;
    if (!opened) throw loginUnavailable();
    if (!gatewayClientSpeaks(opened.peerVersion, minor))
      throw new Error(unsupportedText);
    let refusal: Error | undefined;
    try {
      await opened.request(method, encodeClientMessage(body));
    } catch (err) {
      refusal = new Error(
        err instanceof WorkerRequestError && err.code === UNKNOWN_ACCOUNT
          ? "Credential profile not found."
          : "The credential gateway didn't confirm this change, so Settings may be out of date. Check the account before trying again.",
      );
    }
    // Even a failed answer may have changed the gateway. Never replay the
    // write. Try one list on the same connection; if that fails, leave the
    // mirror to push or reconnect and preserve the write's own outcome.
    try {
      await listAndMirrorAccounts(opened);
    } catch {
      // Keep the mirror.
    }
    if (refusal) throw refusal;
  };
  // A patch with Enterprise or Priority needs 1.18 as a whole: an older edge
  // gets none of it, not even its name or enabled change.
  const uninstallProfileUpdater = installRemoteCredentialProfileUpdater(
    (accountId, patch) =>
      patch.enterprise !== undefined || patch.priority !== undefined
        ? changeAccount(
            CLIENT_METHODS.updateAccount,
            { accountId, ...patch },
            ACCOUNT_ROUTING_MINOR,
            "Update the credential gateway to change Enterprise or Priority.",
          )
        : changeAccount(
            CLIENT_METHODS.updateAccount,
            { accountId, ...patch },
            ACCOUNT_UPDATE_MINOR,
            "Update the credential gateway to rename or disable accounts.",
          ),
  );
  const uninstallLogins = installRemoteLoginPort({
    async start(start) {
      if (!(await readyWithin(READY_TIMEOUT_MS)))
        throw new Error(GATEWAY_LOGIN_UNAVAILABLE_TEXT);
      const opened = relayConnection();
      const started = decodeLoginStarted(
        await opened.request(
          CLIENT_METHODS.loginStart,
          encodeClientMessage(start),
        ),
      );
      // A new account is usually pushed before the start is answered.
      if (!needsLogin.has(started.accountId))
        await listAndMirrorAccounts(opened);
      log(`logins.start (account ${started.accountId}): ok`);
      return started;
    },
    async input(loginId, text) {
      await request(
        CLIENT_METHODS.loginInput,
        encodeClientMessage({ loginId, text }),
      );
    },
    async remove(accountId) {
      const opened = relayConnection();
      await opened.request(
        CLIENT_METHODS.removeAccount,
        encodeClientMessage({ accountId }),
      );
      // The mirror drops it now, not only at the next `accounts.changed`.
      await listAndMirrorAccounts(opened);
    },
    clear: (accountId) =>
      changeAccount(
        CLIENT_METHODS.loginClear,
        { accountId },
        LOGIN_CLEAR_MINOR,
        "the gateway does not support clearing a login yet; update it",
      ),
    async cancel(loginId) {
      try {
        await request(
          CLIENT_METHODS.loginCancel,
          encodeClientMessage({ loginId }),
        );
        return "cancelled";
      } catch (err) {
        if (err instanceof WorkerRequestError && err.code === UNKNOWN_LOGIN)
          return "unknown";
        throw err;
      }
    },
  });
  const uninstallCompat = installRemoteCompatPort({
    async save(save) {
      if (!(await readyWithin(READY_TIMEOUT_MS)))
        throw new Error(GATEWAY_LOGIN_UNAVAILABLE_TEXT);
      const opened = connection;
      if (!opened) throw new Error(GATEWAY_LOGIN_UNAVAILABLE_TEXT);
      if (!gatewayClientSpeaks(opened.peerVersion, COMPAT_ACCOUNTS_MINOR))
        throw new Error(COMPAT_UNSUPPORTED_TEXT);
      let accountId: string;
      try {
        accountId = decodeCompatSaved(
          await opened.request(
            CLIENT_METHODS.compatSave,
            encodeClientMessage({ ...save }),
          ),
        );
      } catch (err) {
        // Only the fixed texts this server knows; never the gateway's own.
        if (err instanceof WorkerRequestError && isCompatFailure(err.code))
          throw new RemoteCompatRefusal(err.code, COMPAT_FAILURES[err.code]);
        throw err;
      }
      // The mirror shows the save before it is answered.
      await listAndMirrorAccounts(opened);
      log(`${CLIENT_METHODS.compatSave} (account ${accountId}): ok`);
      return accountId;
    },
    access: serverAccess,
  });
  const integrationRequest = async (
    method: string,
    json: object,
  ): Promise<Payload> => {
    if (!(await readyWithin(READY_TIMEOUT_MS)))
      throw new IntegrationRefusal("gateway_unavailable");
    try {
      return await request(
        method,
        encodeClientMessage({ integration: "atlassian", ...json }),
      );
    } catch (err) {
      log(`${method}: ${failure(err)}`);
      throw new IntegrationRefusal(
        err instanceof WorkerRequestError && isIntegrationRefusalCode(err.code)
          ? err.code
          : "gateway_unavailable",
      );
    }
  };
  /**
   * One `integrations.status` read bounded like a tool read. Edges older
   * than the integration's minor are not asked. Refusals, timeouts and
   * malformed answers become closed reasons; no edge text is kept.
   */
  const gatewayStatusRequest = async <A>(
    integration: Exclude<StatusIntegration, "atlassian">,
    minor: number,
    check: boolean,
    decode: (payload: Payload) => A,
  ): Promise<GatewayStatusAnswer<A>> => {
    if (!(await readyWithin(READY_TIMEOUT_MS)))
      return { ok: false, reason: "gateway_unavailable" };
    const opened = connection;
    if (!opened) return { ok: false, reason: "gateway_unavailable" };
    if (!gatewayClientSpeaks(opened.peerVersion, minor))
      return { ok: "outdated", peerVersion: opened.peerVersion };
    const method = CLIENT_METHODS.integrationStatus;
    try {
      return await boundedToolRequest<GatewayStatusAnswer<A>>(
        opened,
        method,
        encodeClientMessage({ integration, check }),
        new AbortController().signal,
        (payload) => ({ ok: true, value: decode(payload) }),
        () => ({ ok: false, reason: "gateway_unavailable" }),
      );
    } catch (err) {
      const reason = gatewayCheckReason(
        err instanceof WorkerRequestError ? err.code : undefined,
      );
      log(`${method} (${integration}): ${reason}`);
      return { ok: false, reason };
    }
  };
  /**
   * One `github.api` call on the current connection. Its signal cancels it
   * and settles it at once; the edge's late answer retires the request
   * unread. It never throws: a failure is the edge's code, or
   * `gateway_unavailable` when the link could not ask or read the answer.
   * A `credential: "pat"` request goes only to an edge whose handshake
   * named 1.7 or later; an older one never sees the key
   * (`pat_unsupported`). A request's `tool` goes only to an edge whose
   * handshake named 1.13 or later; an older one gets the request without it.
   */
  const githubCall = async (
    request: GithubGatewayRequest,
    signal: AbortSignal,
  ): Promise<RemoteGithubResult> => {
    const opened = connection;
    if (!opened) return { ok: false, code: "gateway_unavailable" };
    if (
      request.credential !== undefined &&
      !gatewayClientSpeaks(opened.peerVersion, GITHUB_API_PAT_MINOR)
    )
      return { ok: false, code: "pat_unsupported" };
    const aborted: RemoteGithubResult = { ok: false, code: "aborted" };
    let stop = (): void => {};
    const stopped = new Promise<RemoteGithubResult>((resolve) => {
      stop = () => resolve(aborted);
      signal.addEventListener("abort", stop, { once: true });
    });
    if (signal.aborted) return aborted;
    const { tool, ...untagged } = request;
    const sent =
      tool !== undefined &&
      gatewayClientSpeaks(opened.peerVersion, TOOLS_CHANGED_MINOR)
        ? { ...untagged, tool }
        : untagged;
    try {
      return await Promise.race([
        opened
          .request(CLIENT_METHODS.githubApi, encodeClientMessage(sent), signal)
          .then((answer): RemoteGithubResult =>
            signal.aborted
              ? aborted
              : { ok: true, answer: decodeGithubApiAnswer(answer) },
          ),
        stopped,
      ]);
    } catch (err) {
      if (err instanceof WorkerRequestNotSentError && signal.aborted)
        return aborted;
      if (err instanceof WorkerRequestError)
        return { ok: false, code: err.code };
      log(`${CLIENT_METHODS.githubApi}: ${failure(err)}`);
      return { ok: false, code: "gateway_unavailable" };
    } finally {
      signal.removeEventListener("abort", stop);
    }
  };
  const github = installRemoteGithub(
    { call: githubCall },
    {
      log,
      onCoverageChanged: () => {
        void import("./settingsService.ts")
          .then(({ announceSettingsWritten }) =>
            announceSettingsWritten(["github"]),
          )
          .catch((err: unknown) =>
            log(`announcing the GitHub coverage failed: ${errorText(err)}`),
          );
      },
    },
  );
  /**
   * One `forgejo.api` call on the current connection, as `githubCall`: its
   * signal cancels and settles it at once, and it never throws. Only an
   * edge whose handshake named 1.8 or later is asked (`unknown_method`
   * otherwise, nothing sent); the answer is decoded for at most
   * `maxBodyBytes` of body.
   */
  const forgejoCall = async (
    request: ForgejoGatewayRequest,
    maxBodyBytes: number,
    signal: AbortSignal,
  ): Promise<RemoteForgejoResult> => {
    const opened = connection;
    if (!opened) return { ok: false, code: "gateway_unavailable" };
    if (!gatewayClientSpeaks(opened.peerVersion, FORGEJO_API_MINOR))
      return { ok: false, code: "unknown_method" };
    const aborted: RemoteForgejoResult = { ok: false, code: "aborted" };
    let stop = (): void => {};
    const stopped = new Promise<RemoteForgejoResult>((resolve) => {
      stop = () => resolve(aborted);
      signal.addEventListener("abort", stop, { once: true });
    });
    if (signal.aborted) return aborted;
    try {
      return await Promise.race([
        opened
          .request(
            CLIENT_METHODS.forgejoApi,
            encodeClientMessage(request),
            signal,
          )
          .then((answer): RemoteForgejoResult =>
            signal.aborted
              ? aborted
              : {
                  ok: true,
                  answer: decodeForgejoApiAnswer(answer, maxBodyBytes),
                },
          ),
        stopped,
      ]);
    } catch (err) {
      if (err instanceof WorkerRequestNotSentError && signal.aborted)
        return aborted;
      if (err instanceof WorkerRequestError)
        return { ok: false, code: err.code };
      log(`${CLIENT_METHODS.forgejoApi}: ${failure(err)}`);
      return { ok: false, code: "gateway_unavailable" };
    } finally {
      signal.removeEventListener("abort", stop);
    }
  };
  const forgejo = installRemoteForgejo({ call: forgejoCall });
  const uninstallSlackWatch = installSlackWatchPort({
    peer: () =>
      connection &&
      (gatewayClientSpeaks(connection.peerVersion, SLACK_WATCH_MINOR)
        ? connection
        : "unsupported"),
    async call(peer, request, signal) {
      const opened = connection;
      if (!opened || opened !== peer) return { ok: false, code: "unavailable" };
      if (!gatewayClientSpeaks(opened.peerVersion, SLACK_WATCH_MINOR))
        return { ok: false, code: "unsupported" };
      try {
        return decodeSlackWatchAnswer(
          await opened.request(
            CLIENT_METHODS.slackWatch,
            encodeClientMessage(request),
            signal,
          ),
        );
      } catch {
        return {
          ok: false,
          code: signal.aborted ? "cancelled" : "unavailable",
        };
      }
    },
  });
  const uninstallGmailWatch = installGmailWatchPort({
    peer: () =>
      connection &&
      (gatewayClientSpeaks(connection.peerVersion, GMAIL_WATCH_MINOR)
        ? connection
        : "unsupported"),
    async call(peer, request, signal) {
      const opened = connection;
      if (!opened || opened !== peer) return { ok: false, code: "unavailable" };
      if (!gatewayClientSpeaks(opened.peerVersion, GMAIL_WATCH_MINOR))
        return { ok: false, code: "unsupported" };
      try {
        return decodeGmailWatchAnswer(
          await opened.request(
            CLIENT_METHODS.gmailWatch,
            encodeClientMessage(request),
            signal,
          ),
        );
      } catch {
        return {
          ok: false,
          code: signal.aborted ? "cancelled" : "unavailable",
        };
      }
    },
  });
  const uninstallJira = installRemoteJiraPort({
    available: () =>
      !!connection &&
      gatewayClientSpeaks(connection.peerVersion, JIRA_API_MINOR),
    async call(request, signal) {
      const opened = connection;
      if (!opened) return { ok: false, code: "gateway_unavailable" };
      if (!gatewayClientSpeaks(opened.peerVersion, JIRA_API_MINOR))
        return { ok: false, code: "jira_unsupported" };
      try {
        return decodeJiraApiAnswer(
          await opened.request(
            CLIENT_METHODS.jiraApi,
            encodeClientMessage(request),
            signal,
          ),
        );
      } catch {
        return {
          ok: false,
          code: signal.aborted ? "cancelled" : "gateway_unavailable",
        };
      }
    },
  });
  // Context7 and Brave Search (Task-1609): installed whatever the edge
  // speaks, so client mode never uses a local key; an edge before 1.11 is
  // sent nothing.
  const uninstallKeyed = installRemoteKeyedApiPort({
    state: () =>
      !connection
        ? "gateway_unavailable"
        : gatewayClientSpeaks(connection.peerVersion, KEYED_API_MINOR)
          ? "ready"
          : "keyed_unsupported",
    async call(request, signal) {
      const opened = connection;
      if (!opened) return { ok: false, code: "gateway_unavailable" };
      if (!gatewayClientSpeaks(opened.peerVersion, KEYED_API_MINOR))
        return { ok: false, code: "keyed_unsupported" };
      // The edge's own measure of its 1 MiB bound (`decodeKeyedApiRequest`).
      if (
        Buffer.byteLength(JSON.stringify(request)) > KEYED_API_MAX_REQUEST_BYTES
      )
        return { ok: false, code: "request_too_large" };
      try {
        return decodeKeyedApiAnswer(
          await opened.request(
            CLIENT_METHODS.keyedApi,
            encodeClientMessage(request),
            signal,
          ),
        );
      } catch (err) {
        if (signal.aborted) return { ok: false, code: "cancelled" };
        if (err instanceof WorkerRequestError)
          return { ok: false, code: err.code };
        log(`${CLIENT_METHODS.keyedApi}: ${failure(err)}`);
        return { ok: false, code: "gateway_unavailable" };
      }
    },
  });
  // Tempo (Task-1608): installed whatever the edge speaks, so client mode
  // never uses a local token or OAuth; an edge before 1.12 is sent nothing.
  // One request per call: the caller owns read retries, writes have none.
  const uninstallTempo = installRemoteTempoPort({
    state: () =>
      !connection
        ? "gateway_unavailable"
        : gatewayClientSpeaks(connection.peerVersion, TEMPO_API_MINOR)
          ? "ready"
          : "tempo_unsupported",
    async call(request, signal) {
      const opened = connection;
      if (!opened) return { ok: false, code: "gateway_unavailable" };
      if (!gatewayClientSpeaks(opened.peerVersion, TEMPO_API_MINOR))
        return { ok: false, code: "tempo_unsupported" };
      // The edge's own measure of its 1 MiB bound (`decodeTempoApiRequest`).
      if (
        Buffer.byteLength(JSON.stringify(request)) > TEMPO_API_MAX_REQUEST_BYTES
      )
        return { ok: false, code: "request_too_large" };
      try {
        return decodeTempoApiAnswer(
          await opened.request(
            CLIENT_METHODS.tempoApi,
            encodeClientMessage(request),
            signal,
          ),
        );
      } catch (err) {
        if (signal.aborted) return { ok: false, code: "cancelled" };
        if (err instanceof WorkerRequestError)
          return { ok: false, code: err.code };
        log(`${CLIENT_METHODS.tempoApi}: ${failure(err)}`);
        return { ok: false, code: "gateway_unavailable" };
      }
    },
  });
  const uninstallIntegrations = installRemoteIntegrationPort({
    async set(input) {
      return decodeIntegrationStatus(
        await integrationRequest(CLIENT_METHODS.integrationSet, input),
      );
    },
    async clear() {
      await integrationRequest(CLIENT_METHODS.integrationClear, {});
    },
    async status(check) {
      return decodeIntegrationStatus(
        await integrationRequest(CLIENT_METHODS.integrationStatus, { check }),
      );
    },
  });
  const uninstallGatewayStatus = installRemoteGatewayStatusPort({
    async githubPat(check) {
      const answer = await gatewayStatusRequest(
        "github",
        INTEGRATION_STATUS_MINOR,
        check,
        decodeGithubPatStatusAnswer,
      );
      if (answer.ok === "outdated")
        return {
          state: "outdated",
          patRoute: gatewayClientSpeaks(
            answer.peerVersion,
            GITHUB_API_PAT_MINOR,
          ),
        };
      if (answer.ok === false)
        return { state: "unavailable", reason: answer.reason };
      const { pat } = answer.value;
      if (pat === null) return { state: "off" };
      if (!pat.configured) return { state: "absent" };
      return pat.problem === undefined
        ? { state: "connected", login: pat.login }
        : { state: "problem", problem: pat.problem, login: pat.login };
    },
    async slack() {
      const answer = await gatewayStatusRequest(
        "slack",
        INTEGRATION_STATUS_MINOR,
        false,
        decodeSlackStatusAnswer,
      );
      if (answer.ok !== true) return gatewayStatusFailure(answer);
      const slack = answer.value;
      if (slack.connected)
        return {
          state: "connected",
          ...(slack.teamName !== undefined ? { teamName: slack.teamName } : {}),
        };
      return gatewayConnectionProblem(slack.problem);
    },
    async google() {
      const answer = await gatewayStatusRequest(
        "google",
        INTEGRATION_STATUS_MINOR,
        false,
        decodeGoogleStatusAnswer,
      );
      if (answer.ok !== true) return gatewayStatusFailure(answer);
      const google = answer.value;
      if (google.connected) return { state: "connected", email: google.email };
      return gatewayConnectionProblem(google.problem);
    },
    async forgejo(check) {
      const answer = await gatewayStatusRequest(
        "forgejo",
        FORGEJO_KEYED_STATUS_MINOR,
        check,
        decodeForgejoStatusAnswer,
      );
      if (answer.ok !== true) return gatewayStatusFailure(answer);
      const { token } = answer.value;
      if (token === null) return { state: "off" };
      if (!token.configured) return { state: "absent" };
      const identity = token.login === undefined ? {} : { login: token.login };
      return token.problem === undefined
        ? { state: "connected", ...identity }
        : { state: "problem", problem: token.problem, ...identity };
    },
    async apiKey(service, check) {
      const answer = await gatewayStatusRequest(
        service,
        FORGEJO_KEYED_STATUS_MINOR,
        check,
        decodeKeyedStatusAnswer,
      );
      if (answer.ok !== true) return gatewayStatusFailure(answer);
      const { key } = answer.value;
      if (key === null) return { state: "off" };
      if (!key.configured) return { state: "absent" };
      return key.problem === undefined
        ? { state: "connected" }
        : { state: "problem", problem: key.problem };
    },
  });
  /**
   * One bounded tool request: the caller's abort and the local bound share
   * one controller, so either settles the call now with `stopped(code)` and
   * sends a cancel; the edge's late answer retires the request and is dropped
   * unread, never decoded. An answer `decode` refuses throws
   * {@link UndecodableAnswer}. `sent` sees the request itself, which settles
   * only when the edge answers or the connection ends.
   */
  const boundedToolRequest = async <A>(
    opened: WorkerConnection,
    method: string,
    payload: Payload,
    signal: AbortSignal,
    decode: (payload: Payload) => A,
    stopped: (code: "timeout" | "cancelled") => A,
    ms = TOOL_CALL_MS,
    sent?: (request: Promise<Payload>) => void,
  ): Promise<A> => {
    const controller = new AbortController();
    let timedOut = false;
    let stop = (): void => {};
    const settled = new Promise<A>((resolve) => {
      stop = () => resolve(stopped(timedOut ? "timeout" : "cancelled"));
      controller.signal.addEventListener("abort", stop, { once: true });
    });
    const cancel = (): void => controller.abort();
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) cancel();
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, ms);
    const request = opened.request(method, payload, controller.signal);
    sent?.(request);
    try {
      return await Promise.race([
        request.then((answer) =>
          // A late answer lost the race already; it is never decoded.
          controller.signal.aborted ? settled : decodeOrThrow(decode, answer),
        ),
        settled,
      ]);
    } catch (err) {
      // Withdrawn before it was sent: the call always read this as cancelled.
      if (err instanceof WorkerRequestNotSentError) return stopped("cancelled");
      throw err;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
      controller.signal.removeEventListener("abort", stop);
    }
  };

  const decodeWakeSet = (payload: Payload) => {
    const answer = decodeScheduleWakeSetAnswer(payload);
    const status: ScheduleWakeStatus =
      answer.support === "unavailable"
        ? {
            state: "unavailable",
            reason: answer.reason,
            remembered: answer.stored,
          }
        : answer.stored
          ? { state: "available" }
          : {
              state: "unavailable",
              reason: "gateway_unavailable",
              remembered: false,
            };
    const last = answer.lastWake;
    if (last && last.outcome !== "running" && last.outcome !== "started")
      status.lastWake = { ...last, outcome: last.outcome };
    return {
      status,
      ...(answer.stored &&
        answer.scheduledStart && { scheduledStart: answer.scheduledStart }),
    };
  };

  const publishScheduleWakeConnection = (opened: WorkerConnection): void => {
    if (!options.scheduleWake) return;
    if (!gatewayClientSpeaks(opened.peerVersion, SCHEDULE_WAKE_MINOR)) {
      options.scheduleWake.connected(null);
      return;
    }
    options.scheduleWake.connected({
      set(input, signal) {
        let retired = Promise.resolve();
        const answer = boundedToolRequest<
          ReturnType<typeof decodeWakeSet> | undefined
        >(
          opened,
          CLIENT_METHODS.scheduleWakeSet,
          encodeClientMessage(input),
          signal,
          decodeWakeSet,
          () => undefined,
          SCHEDULE_WAKE_CALL_MS,
          (request) => {
            retired = request.then(
              () => undefined,
              () => undefined,
            );
          },
        ).catch((err: unknown) => {
          if (!(err instanceof WorkerRequestError)) return undefined;
          const reason =
            err.code === "state_write_failed"
              ? "state_write"
              : err.code === "schedule_wake_outdated"
                ? "old_gateway"
                : err.code === CLIENT_REVOKED
                  ? "client_revoked"
                  : undefined;
          return (
            reason &&
            ({
              status: { state: "unavailable", reason, remembered: false },
            } as const)
          );
        });
        return { answer, retired };
      },
      async attended(bootId, signal) {
        const answer = await boundedToolRequest<
          ReturnType<typeof decodeScheduleWakeAttendedAnswer> | undefined
        >(
          opened,
          CLIENT_METHODS.scheduleWakeAttended,
          encodeClientMessage({ bootId }),
          signal,
          decodeScheduleWakeAttendedAnswer,
          () => undefined,
          SCHEDULE_WAKE_CALL_MS,
        ).catch(() => undefined);
        // Both valid applied values are acknowledgements. Refused, malformed
        // and timed-out responses retain the pending bit.
        return answer !== undefined;
      },
      async release(input, signal) {
        if (connection !== opened || opened.isEnded || signal.aborted)
          return false;
        return boundedToolRequest(
          opened,
          CLIENT_METHODS.scheduleWakeRelease,
          encodeClientMessage(input),
          signal,
          (payload) => "released" in decodeScheduleWakeReleaseAnswer(payload),
          () => false,
          SCHEDULE_WAKE_RELEASE_MS,
        ).catch(() => false);
      },
    });
  };

  /**
   * A request the link could not make, or an answer it refused, as the tool
   * groups' refusal: a file it cannot take is its own (Task-1441 P7a).
   */
  const toolRefusal = (method: string, err: unknown): RemoteToolRefusal => {
    const cause = err instanceof UndecodableAnswer ? err.cause : err;
    log(`${method}: ${failure(cause)}`);
    if (cause instanceof FileAnswerRefusal)
      return new RemoteToolRefusal(
        cause.reason === "corrupted" ? "corrupted_file" : "unexpected_file",
      );
    return new RemoteToolRefusal(
      err instanceof WorkerRequestError && err.code === "tools_unavailable"
        ? "tools_unavailable"
        : "gateway_unavailable",
    );
  };

  /**
   * One bounded upload request (Task-1441 P8a): its decoded answer, the
   * edge's refusal text included; the link's own failure, an answer it
   * refused and the bound passing all throw {@link RemoteToolRefusal}. No
   * log line holds the upload's id, a name or a byte.
   */
  const uploadRequest = async <A>(
    method: string,
    payload: Payload,
    decode: (payload: Payload) => A,
    ms: number,
  ): Promise<A> => {
    const opened = connection;
    if (!opened) throw new RemoteToolRefusal("gateway_unavailable");
    let answer: A | undefined;
    try {
      answer = await boundedToolRequest<A | undefined>(
        opened,
        method,
        payload,
        new AbortController().signal,
        decode,
        () => undefined,
        ms,
      );
    } catch (err) {
      if (err instanceof UndecodableAnswer) {
        log(`${method}: ${failure(err.cause)}`);
        throw new RemoteToolRefusal("undecodable");
      }
      throw toolRefusal(method, err);
    }
    if (answer === undefined) {
      log(`${method}: no answer in time`);
      throw new RemoteToolRefusal("gateway_unavailable");
    }
    return answer;
  };
  const uploads: RemoteUploadPort = {
    async open(streams, work) {
      const answer = await uploadRequest(
        CLIENT_METHODS.uploadsOpen,
        encodeClientMessage({
          streams: streams.map(({ stagedAttachmentId, size, sha256 }) => ({
            stagedAttachmentId,
            size,
            sha256,
          })),
          work,
        }),
        decodeUploadOpenAnswer,
        OPEN_CALL_MS,
      );
      return answer.ok ? answer : { ok: false, message: answer.message };
    },
    async put(uploadId, stagedAttachmentId, offset, chunk) {
      const answer = await uploadRequest(
        CLIENT_METHODS.uploadsPut,
        {
          json: { uploadId, stagedAttachmentId, offset },
          bytes: { chunk },
        },
        decodeUploadPutAnswer,
        PUT_CALL_MS,
      );
      return answer.ok ? answer : { ok: false, message: answer.message };
    },
    release(uploadId) {
      // Sent without waiting (v03 K3); the edge discards it on its own
      // timers or the connection's end when this never arrives.
      const opened = connection;
      if (!opened || opened.isEnded) return;
      opened
        .request(
          CLIENT_METHODS.uploadsRelease,
          encodeClientMessage({ uploadId }),
        )
        .then((payload) => {
          if (!decodeUploadReleaseAnswer(payload).ok)
            log(`${CLIENT_METHODS.uploadsRelease}: refused`);
        })
        .catch((err: unknown) => {
          log(`${CLIENT_METHODS.uploadsRelease}: ${failure(err)}`);
        });
    },
  };

  /** The one file call this server runs at a time (Task-1441 P7a, G2). */
  let fileCall: object | undefined;

  const uninstallTools = installRemoteToolPort({
    async call(name, args, signal, options) {
      const opened = connection;
      if (!opened) throw new RemoteToolRefusal("gateway_unavailable");
      const cardPayload =
        options?.cardPayload === true &&
        gatewayClientSpeaks(opened.peerVersion, TOOL_CARD_PAYLOAD_MINOR);
      try {
        return await boundedToolRequest<RemoteToolAnswer>(
          opened,
          CLIENT_METHODS.toolsCall,
          encodeClientMessage({
            name,
            args,
            ...(cardPayload ? { cardPayload } : {}),
          }),
          signal,
          (payload) => decodeToolAnswer(payload, { cardPayload }),
          (code) => ({ ok: false, code, message: "" }),
          GOOGLE_LONG_READS.has(name) ? GOOGLE_READ_CALL_MS : TOOL_CALL_MS,
        );
      } catch (err) {
        throw toolRefusal(CLIENT_METHODS.toolsCall, err);
      }
    },
    async callFile(name, args, signal, expect, use) {
      const opened = connection;
      if (!opened) throw new RemoteToolRefusal("gateway_unavailable");
      if (fileCall) throw new RemoteToolRefusal("file_busy");
      // The slot is free again only when both are done: the request retired
      // (answered or its connection ended) and `use` has finished with it.
      const slot = {};
      fileCall = slot;
      let retired = false;
      let used = false;
      let retireTimer: ReturnType<typeof setTimeout> | undefined;
      const release = (): void => {
        if (!retired || !used || fileCall !== slot) return;
        fileCall = undefined;
        clearTimeout(retireTimer);
      };
      const watch = (request: Promise<Payload>): void => {
        retireTimer = setTimeout(() => {
          log(`${CLIENT_METHODS.toolsCall}: a file answer did not retire`);
          opened.end("a file answer did not retire in time");
        }, FILE_RETIRE_MS);
        retireTimer.unref?.();
        void request
          .catch(() => undefined)
          .then(() => {
            retired = true;
            release();
          });
      };
      try {
        let answer: RemoteFileAnswer;
        try {
          answer = await boundedToolRequest<RemoteFileAnswer>(
            opened,
            CLIENT_METHODS.toolsCall,
            encodeClientMessage({ name, args }),
            signal,
            (payload) => decodeFileAnswer(payload, expect),
            (code) => ({ kind: "failure", code, message: "" }),
            FILE_CALL_MS,
            watch,
          );
        } catch (err) {
          throw toolRefusal(CLIENT_METHODS.toolsCall, err);
        }
        return await use(answer);
      } finally {
        // Withdrawn before it was sent: nothing will retire it.
        if (!retireTimer) retired = true;
        used = true;
        release();
      }
    },
    async prepare(name, args, signal, declared) {
      const opened = connection;
      if (!opened) throw new RemoteToolRefusal("gateway_unavailable");
      try {
        return await boundedToolRequest<RemotePrepareAnswer>(
          opened,
          CLIENT_METHODS.toolsPrepare,
          encodeClientMessage({
            name,
            args,
            ...(declared
              ? { uploads: declared.map((entry) => ({ ...entry })) }
              : {}),
          }),
          signal,
          decodePrepareAnswer,
          (code) => ({ ok: false, code, message: "" }),
        );
      } catch (err) {
        if (err instanceof UndecodableAnswer) {
          log(`${CLIENT_METHODS.toolsPrepare}: ${failure(err.cause)}`);
          throw new RemoteToolRefusal("undecodable");
        }
        throw toolRefusal(CLIENT_METHODS.toolsPrepare, err);
      }
    },
    async apply(name, site, items, upload) {
      // Not sent is claimed only when the edge provably never saw the
      // request: no open connection right before it, or the connection's own
      // "not sent" error. Every other failure after the request may have
      // written (Task-1463 P6b, M2/D2), an error answer included: a
      // `WorkerRequestError` frame is `lost`. A decoded answer, `ok: false`
      // included, is the edge's own certificate and passes through whole;
      // only its `effects: "none"` lets the executor say nothing was written
      // (D6(i), M2).
      const opened = connection;
      if (!opened || opened.isEnded) return { outcome: "notSent" };
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const expired = new Promise<"timeout">((resolve) => {
        timer = setTimeout(
          () => {
            // Asks the edge to start no further item; a late answer is
            // dropped unread.
            controller.abort();
            resolve("timeout");
          },
          upload ? uploadApplyCallMs(upload.work) : APPLY_CALL_MS,
        );
      });
      let payload: Payload;
      try {
        const sent = await Promise.race([
          opened.request(
            CLIENT_METHODS.toolsApply,
            encodeClientMessage({
              name,
              site,
              items,
              ...(upload ? { uploadId: upload.uploadId } : {}),
            }),
            controller.signal,
          ),
          expired,
        ]);
        if (sent === "timeout") {
          log(`${CLIENT_METHODS.toolsApply}: no answer in time`);
          return { outcome: "timeout" };
        }
        payload = sent;
      } catch (err) {
        log(`${CLIENT_METHODS.toolsApply}: ${failure(err)}`);
        return err instanceof WorkerRequestNotSentError
          ? { outcome: "notSent" }
          : { outcome: "lost" };
      } finally {
        clearTimeout(timer);
      }
      try {
        return { outcome: "answer", answer: decodeApplyAnswer(payload) };
      } catch (err) {
        log(`${CLIENT_METHODS.toolsApply}: ${failure(err)}`);
        return { outcome: "undecodable" };
      }
    },
    uploads,
  });
  const coder = createRemoteCoderPorts(
    () => (closing ? undefined : connection),
    {
      supports: (version) => gatewayClientSpeaks(version, CODER_API_MINOR),
      encode: encodeCoderClientRequest,
      decode: decodeCoderClientAnswer,
      send: (peer, payload, signal) =>
        peer.request(CLIENT_METHODS.coderApi, payload, signal),
    },
  );
  let uninstall: () => void = () => {};
  const link: GatewayLink = {
    coder: coder.requests,
    get ready() {
      return ready;
    },
    connectionState: stateNow,
    onConnectionState(listener) {
      stateListeners.add(listener);
      return () => {
        stateListeners.delete(listener);
      };
    },
    gateway: undefined,
    baseUrl,
    async grantEngineLease({ workerId, sessionId, profileId }) {
      if (!(await readyWithin(READY_TIMEOUT_MS))) {
        log(`${CLIENT_METHODS.grant} (account ${profileId}): not ready`);
        throw new GatewayUnavailableError();
      }
      try {
        return decodeLeaseGranted(
          await request(
            CLIENT_METHODS.grant,
            encodeClientMessage({
              accountId: profileId,
              workerId: workerId ?? IN_PROCESS_WORKER_ID,
              ...(sessionId !== undefined ? { sessionId } : {}),
            }),
          ),
        );
      } catch (err) {
        log(`${CLIENT_METHODS.grant} (account ${profileId}): ${failure(err)}`);
        throw new GatewayUnavailableError();
      }
    },
    serverAccess,
    async bindLeaseSession(leaseId, sessionId) {
      try {
        await request(
          CLIENT_METHODS.bindSession,
          encodeClientMessage({ leaseId, sessionId }),
        );
      } catch (err) {
        log(
          `${CLIENT_METHODS.bindSession} (lease ${leaseId}): ${failure(err)}`,
        );
      }
    },
    async revokeLease(leaseId, reason) {
      try {
        decodeLeaseRevoked(
          await request(
            CLIENT_METHODS.revoke,
            encodeClientMessage({ leaseId, reason }),
          ),
        );
      } catch (err) {
        log(`${CLIENT_METHODS.revoke} (lease ${leaseId}): ${failure(err)}`);
      }
    },
    // Logins move into the gateway with slice 4 (Task-1385).
    acquireLoginHold: () => Promise.reject(loginUnavailable()),
    registerLoginWriter: () => Promise.reject(loginUnavailable()),
    releaseLoginHold: () => Promise.resolve(),
    forceReleaseLoginHold: () => Promise.resolve(),
    loginStatus: () => undefined,
    onLoginStatus: () => () => {},
    credentialStatus(profileId) {
      const value = needsLogin.get(profileId);
      return value === undefined ? undefined : { needsLogin: value };
    },
    // The remote gateway's needs-login arrives only on its account list, and
    // health keeps the error classifier for these accounts.
    reportsCredentialStatus: false,
    onCredentialStatus: () => () => {},
    needsLoginProfiles: () => [],
    async close() {
      if (closing) return;
      closing = true;
      resolveReady(false);
      serverLeases.clear();
      uninstall();
      uninstallProfileUpdater();
      uninstallLogins();
      uninstallCompat();
      uninstallIntegrations();
      uninstallGatewayStatus();
      uninstallJira();
      uninstallSlackWatch();
      uninstallGmailWatch();
      uninstallKeyed();
      uninstallTempo();
      github.uninstall();
      forgejo.uninstall();
      uninstallTools();
      uninstallSettings();
      settingsMirror.close();
      if (redial) clearTimeout(redial);
      connection?.end("the server link closed");
      mirrorRemoteCredentialProfiles(undefined);
    },
  };
  options.installCoderApproval?.(coder.approval);
  uninstall = installGatewayLink(link);
  void connect();
  return link;
}
