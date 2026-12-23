/** Owner-bound Coder port. The authenticated gateway user comes from the caller, not the payload. */
import { credentialForms, credentialMatcher } from "../credentialEcho.ts";
import type { TokenEndpoint } from "./claudeRenewal.ts";
import {
  coderActions,
  extendWorkspace,
  scheduledStop,
  startWorkspace,
  wakeStart,
} from "./coderActions.ts";
import { deriveConfig } from "./coderConfig.ts";
import { coderJson, coderOrigin, coderWrite } from "./coderHttp.ts";
import {
  coderInt,
  coderObject,
  coderRows,
  displayableValue,
  isWorkspaceName,
  PARAMETER_LIMIT,
  projectForm,
  projectTemplate,
  projectWorkspace,
} from "./coderProjection.ts";
import { coderReads } from "./coderReads.ts";
import {
  CoderRefusal,
  decodeCoderRequest,
  refuse,
  statusCode,
  type CoderFailure,
  type CoderRequest,
} from "./coderRequest.ts";
import { coderUser, readCoderToken } from "./coderToken.ts";
import { UserOperationRefusal, type UserOperations } from "./userOperations.ts";
import type { VaultPort } from "./vaultPort.ts";

const READ_TIMEOUT_MS = 15_000;
const WRITE_TIMEOUT_MS = 30_000;
export const WAKE_PROBE_TIMEOUT_MS = 10_000;
const MAX_BYTES = 4 * 1024 * 1024;
const WORKSPACE_LIMIT = 100;

export type ScheduleWakePins = {
  workspaceId: string;
  deploymentOrigin: string;
  coderUserId: string;
};

class ScheduleWakeBindingChanged extends Error {}

export function createCoderApi(options: {
  deploymentUrl?: string | undefined;
  endpoint?: TokenEndpoint | undefined;
  vault: Pick<VaultPort, "integrationGet">;
  users: Pick<UserOperations, "coderStatus">;
  log: (line: string) => void;
  deadline?: ((ms: number) => AbortSignal) | undefined;
}) {
  const origin =
    options.deploymentUrl === undefined
      ? undefined
      : coderOrigin(options.deploymentUrl);
  if (options.deploymentUrl !== undefined && !origin)
    throw new Error("Invalid Coder workspace origin");

  // Only live scheduled writes can wait behind a scheduled writer, without
  // reserving any Coder read or probe time yet. Manual writers fail fast.
  const writers = new Map<
    string,
    "manual" | Set<(admitted: boolean) => void>
  >();
  const deadline =
    options.deadline ?? ((ms: number) => AbortSignal.timeout(ms));

  function bounded(ms: number, caller?: AbortSignal): AbortSignal {
    const limit = deadline(ms);
    return caller ? AbortSignal.any([caller, limit]) : limit;
  }

  async function context(
    userId: string,
    signal: AbortSignal,
    callerSignal: AbortSignal | undefined,
    pins?: ScheduleWakePins,
  ) {
    const deployment = origin ?? refuse("coder_not_configured");
    if (pins && pins.deploymentOrigin !== deployment.origin)
      throw new ScheduleWakeBindingChanged();
    if (signal.aborted) refuse("coder_unavailable");
    const stored = await readCoderToken(
      options.vault,
      userId,
      deployment.origin,
      signal,
    );
    switch (stored.kind) {
      case "absent":
        return refuse("coder_not_connected");
      case "locked":
        return refuse("vault_locked");
      case "unavailable":
        return refuse("vault_unavailable");
      case "reconnect":
        return refuse("coder_reconnect");
      case "ok":
        break;
    }
    const { record } = stored;
    if (pins && pins.coderUserId !== record.coderUserId)
      throw new ScheduleWakeBindingChanged();
    const json = async (path: string, body?: string): Promise<unknown> => {
      const reply = await coderJson({
        origin: deployment,
        token: record.token,
        endpoint: options.endpoint,
        signal,
        path,
        ...(body === undefined ? {} : { body }),
        maxBytes: MAX_BYTES,
      });
      switch (reply.kind) {
        case "ok":
          return reply.body;
        case "status":
          return refuse(statusCode(reply.status));
        case "unexpected":
          return refuse("coder_unexpected");
        case "unavailable":
          return refuse("coder_unavailable");
      }
    };
    const reads = coderReads(json, record.coderUserId);
    let writeAccepted = false;
    async function write(method: "POST" | "PUT", path: string, body: object) {
      if (signal.aborted) refuse("coder_unavailable");
      const reply = await coderWrite({
        origin: deployment,
        token: record.token,
        endpoint: options.endpoint,
        signal: bounded(WRITE_TIMEOUT_MS, callerSignal),
        path,
        method,
        body: JSON.stringify(body),
        maxBytes: MAX_BYTES,
      });
      switch (reply.kind) {
        case "ok":
          writeAccepted = true;
          return reply.body;
        case "status":
          throw new CoderRefusal(
            statusCode(reply.status),
            reply.status >= 400 && reply.status < 500 ? "none" : "possible",
          );
        case "unexpected":
          throw new CoderRefusal("coder_unexpected", "possible");
        case "unavailable":
          throw new CoderRefusal(
            "coder_unavailable",
            reply.handshake ? "possible" : "none",
          );
      }
    }
    // Check only the projected answer, not the raw object (discarded fields can
    // contain secrets). Use the same credential-echo detection as other collectors.
    const matcher = credentialMatcher(credentialForms(record.token));
    function checked<T>(answer: T): T {
      function echoes(value: unknown): boolean {
        if (typeof value === "string") return matcher.holds(value);
        return (
          !!value &&
          typeof value === "object" &&
          Object.values(value).some(echoes)
        );
      }
      if (echoes(answer))
        throw new CoderRefusal(
          "coder_unexpected",
          writeAccepted ? "possible" : "none",
        );
      return answer;
    }
    return { deployment, record, json, reads, write, checked };
  }

  async function run(
    read: CoderRequest,
    userId: string,
    signal: AbortSignal,
    callerSignal: AbortSignal | undefined,
  ) {
    if (read.op === "status") {
      if (!origin) refuse("coder_not_configured");
      if (signal.aborted) refuse("coder_unavailable");
      return {
        ok: true as const,
        op: read.op,
        status: await options.users.coderStatus(userId, {
          check: false,
          signal,
        }),
      };
    }
    const { deployment, record, json, reads, write, checked } = await context(
      userId,
      signal,
      callerSignal,
    );
    const { evaluate, presets: presetsOf } = reads;
    function safeNames(
      form: ReturnType<typeof projectForm>,
      requireValue = false,
    ): Set<string> {
      return new Set(
        form.parameters
          .filter((p) => !p.masked && (!requireValue || p.value !== undefined))
          .map((p) => p.name),
      );
    }
    switch (read.op) {
      case "list": {
        const answer = coderObject(
          await json(
            `/api/v2/workspaces?q=owner%3Ame&limit=${WORKSPACE_LIMIT}`,
          ),
        );
        const rows = coderRows(answer.workspaces);
        const workspaces = rows
          .slice(0, WORKSPACE_LIMIT)
          .map(coderObject)
          .filter((row) => row.owner_id === record.coderUserId)
          .map(projectWorkspace);
        return checked({
          ok: true as const,
          op: read.op,
          workspaces,
          truncated:
            rows.length > WORKSPACE_LIMIT ||
            coderInt(answer.count) > rows.length,
        });
      }
      case "get":
        return checked({
          ok: true as const,
          op: read.op,
          workspace: await reads.workspace(read.workspaceId),
        });
      case "config": {
        const workspace = await reads.workspace(read.workspaceId);
        const { changes: _changes, ...config } = await deriveConfig(
          reads,
          workspace,
          read,
          "preview",
        );
        return checked({ ok: true as const, op: read.op, ...config });
      }
      case "start":
        return checked({
          ok: true as const,
          op: read.op,
          ...(await startWorkspace(
            reads,
            write,
            record.coderUserId,
            read.workspaceId,
          )),
        });
      case "extend":
        return checked({
          ok: true as const,
          op: read.op,
          ...(await extendWorkspace(
            reads,
            write,
            read.workspaceId,
            read.hours,
          )),
        });
      case "prepare":
      case "apply": {
        const actions = coderActions({
          reads,
          write,
          checked,
          deploymentUrl: deployment.origin,
          ownerId: record.coderUserId,
          username: record.username,
          async currentUsername() {
            const user = await coderUser(
              deployment.origin,
              record.token,
              options.endpoint,
              signal,
            );
            switch (user.kind) {
              case "rejected":
                return refuse("integration_rejected");
              case "forbidden":
                return refuse("coder_forbidden");
              case "unreachable":
                return refuse("coder_unavailable");
              case "invalid":
                return refuse("coder_reconnect");
              case "ok":
                if (user.id !== record.coderUserId) refuse("coder_reconnect");
                return user.username;
            }
          },
        });
        if (read.op === "prepare")
          return checked({
            ok: true as const,
            op: read.op,
            proposal: await actions.prepare(read),
          });
        return checked({
          ok: true as const,
          op: read.op,
          operation: read.proposal.operation,
          impact: read.proposal.impact,
          ...(await actions.apply(read.proposal)),
        });
      }
      case "templates":
        return checked({
          ok: true as const,
          op: read.op,
          templates: coderRows(await json("/api/v2/templates")).map(
            projectTemplate,
          ),
        });
      case "versions": {
        const template = await reads.template(read.templateId);
        const versions = await reads.versions(template);
        return checked({ ok: true as const, op: read.op, versions });
      }
      case "presets": {
        const rows = await presetsOf(read.versionId);
        const presets = [];
        const baseline = rows.some(({ values }) => values.size > 0)
          ? safeNames(projectForm(await evaluate(read.versionId, new Map())))
          : new Set<string>();
        for (const {
          id,
          name,
          description,
          default: isDefault,
          values,
        } of rows) {
          // A preset can change what its version renders. Require a usable,
          // unmasked definition both before and with the preset's inputs, and
          // a valid effective value in the selected render.
          const selected = [...values.keys()].some((key) => baseline.has(key))
            ? safeNames(
                projectForm(await evaluate(read.versionId, values)),
                true,
              )
            : new Set<string>();
          presets.push({
            id,
            name,
            description,
            default: isDefault,
            values: [...values].map(([key, value]) =>
              baseline.has(key) && selected.has(key) && displayableValue(value)
                ? { name: key, value }
                : { name: key, masked: true as const },
            ),
          });
        }
        return checked({ ok: true as const, op: read.op, presets });
      }
      case "form": {
        const inputs = new Map(read.choices);
        let withhold: ((name: string) => boolean) | undefined;
        if (read.presetId !== undefined) {
          const preset = (await presetsOf(read.versionId)).find(
            (p) => p.id === read.presetId,
          );
          if (!preset) refuse("coder_gone");
          for (const [name, value] of preset.values) {
            if (inputs.has(name)) refuse("coder_unsupported_parameter");
            inputs.set(name, value);
          }
          if (inputs.size > PARAMETER_LIMIT)
            refuse("coder_unsupported_parameter");
          if (preset.values.size > 0) {
            const baseline = safeNames(
              projectForm(await evaluate(read.versionId, new Map())),
            );
            withhold = (name) => !baseline.has(name);
          }
        }
        const form = projectForm(
          await evaluate(read.versionId, inputs),
          withhold,
        );
        // A bad value on a supported control (or on its sibling) is a form
        // error, not evidence that the control itself is unsupported.
        const safe = safeNames(form);
        if ([...read.choices.keys()].some((name) => !safe.has(name)))
          refuse("coder_unsupported_parameter");
        if (form.invalid)
          return checked({
            ok: false as const,
            code: "coder_form_error" as const,
            parameters: form.parameters,
            diagnostics: form.diagnostics,
          });
        return checked({
          ok: true as const,
          op: read.op,
          parameters: form.parameters,
          diagnostics: form.diagnostics,
        });
      }
    }
  }

  const failed = (
    code: CoderFailure | "binding_changed",
    effects: "none" | "possible" = "none",
  ) => ({ kind: "failed" as const, code, effects });

  async function scheduledWrite<T>(
    userId: string,
    caller: AbortSignal,
    operation: () => Promise<T>,
  ) {
    if (caller.aborted) return failed("coder_unavailable");
    const held = writers.get(userId);
    if (held === "manual") return failed("coder_busy");
    const waiting = held ?? new Set<(admitted: boolean) => void>();
    if (held) {
      const admitted = await new Promise<boolean>((resolve) => {
        const finish = (admitted: boolean) => {
          waiting.delete(finish);
          caller.removeEventListener("abort", cancel);
          resolve(admitted);
        };
        const cancel = () => finish(false);
        waiting.add(finish);
        caller.addEventListener("abort", cancel, { once: true });
      });
      if (!admitted) return failed("coder_unavailable");
    } else {
      writers.set(userId, waiting);
    }
    try {
      // A caller can abort after admission but before this continuation runs.
      if (caller.aborted) return failed("coder_unavailable");
      return await operation();
    } finally {
      const next = waiting.values().next().value;
      // Keep the lock held across the handoff so a manual call can't barge in.
      if (next) next(true);
      else writers.delete(userId);
    }
  }

  type CoderContext = Awaited<ReturnType<typeof context>>;
  async function internal<T>(
    userId: string,
    pins: ScheduleWakePins | undefined,
    caller: AbortSignal,
    readMs: number,
    operation: (ctx: CoderContext, signal: AbortSignal) => Promise<T>,
  ) {
    try {
      const signal = bounded(readMs, caller);
      const ctx = await context(userId, signal, caller, pins);
      return await operation(ctx, signal);
    } catch (error) {
      if (error instanceof ScheduleWakeBindingChanged)
        return failed("binding_changed");
      if (error instanceof CoderRefusal)
        return failed(error.code, error.effects);
      return failed("coder_unexpected");
    }
  }

  return {
    // These functions are only wired to Schedule wake, never to `coder.api`.
    resolveWorkspace(userId: string, label: string, signal: AbortSignal) {
      return internal(
        userId,
        undefined,
        signal,
        READ_TIMEOUT_MS,
        async ({ deployment, record, reads, checked }) => {
          const [owner, name, extra] = label.split("/");
          if (
            extra !== undefined ||
            owner?.toLowerCase() !== record.username.toLowerCase() ||
            !isWorkspaceName(name)
          )
            refuse("coder_not_owner");
          const workspaceId = await reads.namedWorkspace(name);
          return checked({
            kind: "resolved" as const,
            pins: {
              workspaceId,
              deploymentOrigin: deployment.origin,
              coderUserId: record.coderUserId,
            },
          });
        },
      );
    },
    confirm(userId: string, pins: ScheduleWakePins, signal: AbortSignal) {
      return internal(
        userId,
        pins,
        signal,
        READ_TIMEOUT_MS,
        async ({ reads, checked }) => {
          checked((await reads.workspace(pins.workspaceId)).id);
          return { kind: "confirmed" as const };
        },
      );
    },
    wakeStart(
      userId: string,
      pins: ScheduleWakePins,
      signal: AbortSignal,
      guards: {
        current: () => boolean;
        probe: (signal: AbortSignal) => Promise<boolean>;
        beforeWrite: (
          probeAnswered: boolean,
        ) => "cancelled" | "client_online" | undefined;
      },
    ) {
      return scheduledWrite(userId, signal, async () => {
        if (!guards.current()) return { kind: "cancelled" as const };
        return internal(
          userId,
          pins,
          signal,
          READ_TIMEOUT_MS + WAKE_PROBE_TIMEOUT_MS,
          async ({ reads, write, checked }, preWrite) =>
            checked(
              await wakeStart(
                reads,
                write,
                pins.coderUserId,
                pins.workspaceId,
                () => guards.probe(preWrite),
                guards.beforeWrite,
              ),
            ),
        );
      });
    },
    scheduledStop(
      userId: string,
      pins: ScheduleWakePins,
      buildId: string,
      signal: AbortSignal,
      veto: () => "attended" | "replaced" | undefined,
    ) {
      return scheduledWrite(userId, signal, async () => {
        const refused = veto();
        if (refused) return { kind: "refused" as const, refused };
        return internal(
          userId,
          pins,
          signal,
          READ_TIMEOUT_MS,
          async ({ reads, write, checked }) => {
            const answer = checked(
              await scheduledStop(
                reads,
                write,
                pins.coderUserId,
                pins.workspaceId,
                buildId,
                veto,
              ),
            );
            return "refused" in answer
              ? { kind: "refused" as const, refused: answer.refused }
              : { kind: "released" as const };
          },
        );
      });
    },
    async call(userId: string, input: unknown, signal?: AbortSignal) {
      const started = performance.now();
      let read: CoderRequest;
      try {
        read = decodeCoderRequest(input);
      } catch {
        options.log("coder.api: invalid invalid_params 0ms");
        const op =
          input && typeof input === "object" && "op" in input
            ? input.op
            : undefined;
        return {
          ok: false as const,
          code: "invalid_params" as const,
          ...(op === "prepare" ||
          op === "apply" ||
          op === "start" ||
          op === "extend"
            ? { effects: "none" as const }
            : {}),
        };
      }
      const writing =
        read.op === "apply" || read.op === "start" || read.op === "extend";
      if (writing && writers.has(userId)) {
        options.log(`coder.api: ${read.op} coder_busy 0ms`);
        return {
          ok: false as const,
          code: "coder_busy" as const,
          effects: "none" as const,
        };
      }
      if (writing) writers.set(userId, "manual");
      const answer = await run(
        read,
        userId,
        bounded(READ_TIMEOUT_MS, signal),
        signal,
      )
        .catch((error: unknown) => ({
          ok: false as const,
          code:
            error instanceof CoderRefusal
              ? error.code
              : error instanceof UserOperationRefusal &&
                  (error.code === "vault_locked" ||
                    error.code === "vault_unavailable")
                ? error.code
                : ("coder_unexpected" as const),
          ...(writing || read.op === "prepare"
            ? {
                effects:
                  error instanceof CoderRefusal
                    ? error.effects
                    : ("none" as const),
              }
            : {}),
        }))
        .finally(() => {
          if (writing) writers.delete(userId);
        });
      options.log(
        `coder.api: ${read.op} ${answer.ok ? "ok" : answer.code} ${Math.round(performance.now() - started)}ms`,
      );
      return answer;
    },
  };
}
