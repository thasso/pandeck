/**
 * Resolving a session id to the files and metadata `sessionAudit.ts` reads.
 *
 * Two resolvers, one shape:
 *
 * - {@link resolveAuditSource} runs INSIDE the server (the `session_audit`
 *   tool): metadata comes from `sessionStore`, and the deleted/out-of-scope
 *   classification of `resolveInspectableSession` applies unchanged, so the
 *   audit can never reach a session the inspection tools refuse.
 * - {@link resolveAuditSourceFromDataDir} runs from the CLI against a data
 *   directory that may not be this process's own. It opens `app.sqlite3`
 *   READ-ONLY (never `getDb()`, which would migrate the user's live database
 *   from a checkout) and applies the same deleted/out-of-scope refusal itself.
 *
 * Neither writes anything.
 */
import { isHarness } from "@assistant/shared";
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR } from "./config.ts";
import {
  claudeProjectsDirIn,
  CREDENTIAL_PROFILES_ROOT,
  isSafeCredentialProfileId,
} from "./credentialProfilePaths.ts";
import { DEFAULT_CLAUDE_PROFILE_ID } from "./credentialProfiles.ts";
import { objectRefsForSession } from "./db/sessionObjectStore.ts";
import { readSessionSnapshot } from "./db/sessionSnapshotRead.ts";
import { sessionStore } from "./db/sessionStore.ts";
import type { PromptConditions } from "./promptConditions.ts";
import { piSessionFile } from "./piSessionFile.ts";
import { canonicalSessionLogPath } from "./sessionStorage.ts";
import type {
  AuditCallSource,
  PersistedUsageTotals,
  SessionAuditSource,
} from "./sessionAudit.ts";
import {
  cleanSessionId,
  resolveInspectableSession,
  SessionInspectionError,
} from "./tools/sessions/sessionInspection.ts";

export interface AuditSourceOptions {
  /**
   * The credential-profiles root whose `<account>/claude/projects` holds a
   * Claude session's CLI transcript: by default this process's root in process
   * and `<dataDir>/credential-profiles` from the CLI. Pass `undefined`
   * explicitly to skip the join (the app's own data dir then answers
   * everything it can on its own).
   */
  credentialProfilesRoot?: string | undefined;
}

/**
 * The session's own account's transcript directory: a session with no account
 * ran as `claude-default`. Undefined when the join is off or the stored id is
 * not a safe directory name.
 */
function claudeProjectsDirFor(
  profilesRoot: string | undefined,
  credentialProfileId: string | undefined,
): string | undefined {
  if (!profilesRoot) return undefined;
  const account = credentialProfileId ?? DEFAULT_CLAUDE_PROFILE_ID;
  return isSafeCredentialProfileId(account)
    ? claudeProjectsDirIn(profilesRoot, account)
    : undefined;
}

function parseConditions(
  json: string | undefined,
): PromptConditions | undefined {
  if (!json) return undefined;
  try {
    const parsed = JSON.parse(json);
    return parsed && typeof parsed === "object"
      ? (parsed as PromptConditions)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The Claude CLI transcript for one provider session id, found by scanning the
 * per-project directories. Returns undefined when the CLI history is gone —
 * a normal outcome the report degrades on rather than failing.
 */
function claudeTranscriptPath(
  providerSessionId: string | undefined,
  projectsDir: string | undefined,
): string | undefined {
  if (!providerSessionId || !projectsDir || !existsSync(projectsDir))
    return undefined;
  // The transcript file is named after the provider session id inside one of
  // the project dirs; probing the direct path per dir avoids listing them all.
  for (const dir of readdirSync(projectsDir)) {
    const candidate = join(projectsDir, dir, `${providerSessionId}.jsonl`);
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // Not in this project dir (or unreadable) — keep looking.
    }
  }
  return undefined;
}

/**
 * The provider-call transcript. `piFile` names a pi session's native file: the
 * caller resolves it, because only the in-process caller may consult the live
 * store; the CLI derives it from its own data directory.
 */
function callTranscriptFor(
  sessionId: string,
  harness: string,
  providerSessionId: string | undefined,
  dataDir: string,
  projectsDir: string | undefined,
  piFile: () => string,
): {
  transcript?: { source: AuditCallSource; path: string };
  warning?: string;
} {
  if (!isHarness(harness))
    return { warning: "This saved engine has no native audit reader." };
  if (harness === "pi") {
    const path = piFile();
    if (existsSync(path)) return { transcript: { source: "pi-native", path } };
    return {
      warning:
        "This pi session has no native.jsonl, so provider calls cannot be resolved.",
    };
  }
  const transcript = claudeTranscriptPath(providerSessionId, projectsDir);
  if (transcript)
    return { transcript: { source: "claude-transcript", path: transcript } };
  const store = join(dataDir, "claude-sdk", `${sessionId}.json`);
  if (existsSync(store))
    return {
      transcript: { source: "claude-store", path: store },
      warning:
        "No Claude CLI transcript for this session; the SDK store keeps whole turns and cannot resolve provider calls.",
    };
  return {
    warning:
      "No Claude CLI transcript and no SDK store for this session; provider calls cannot be resolved.",
  };
}

/** In-process resolution for the `session_audit` tool. Throws the inspection error. */
export function resolveAuditSource(
  sessionId: string,
  options: AuditSourceOptions = {},
): SessionAuditSource {
  const resolved = resolveInspectableSession(sessionId);
  const meta = resolved.meta;
  const warnings = resolved.warning ? [resolved.warning] : [];
  // The native transcript is the active engine binding's: its harness, its
  // native id, and (Claude) the account whose profile holds it.
  const binding = sessionStore.activeBinding(meta.id);
  const harness = binding?.harness ?? meta.harness;
  const projectsDir = isHarness(harness)
    ? claudeProjectsDirFor(
        "credentialProfilesRoot" in options
          ? options.credentialProfilesRoot
          : CREDENTIAL_PROFILES_ROOT,
        binding ? binding.credentialProfileId : meta.credentialProfileId,
      )
    : undefined;
  const calls = callTranscriptFor(
    meta.id,
    harness,
    binding ? binding.nativeSessionId : meta.providerSessionId,
    DATA_DIR,
    projectsDir,
    () => piSessionFile(meta.id),
  );
  if (calls.warning) warnings.push(calls.warning);
  const totals = sessionStore.getUsageTotals(meta.id);
  const conditions = parseConditions(sessionStore.getPromptConditions(meta.id));
  const attachedTaskId = attachedTaskIdFromStore(meta.id);
  return {
    sessionId: meta.id,
    meta: {
      title: meta.title,
      harness,
      agentType: meta.agentType,
      createdAtMs: meta.createdAt,
      updatedAtMs: meta.updatedAt,
      ...(meta.model ? { model: meta.model } : {}),
      ...(meta.provider ? { provider: meta.provider } : {}),
      ...(meta.thinkingLevel ? { thinkingLevel: meta.thinkingLevel } : {}),
      archived: meta.archivedAt != null,
      messageCount: meta.messageCount,
    },
    logPath: canonicalSessionLogPath(meta.id),
    ...(calls.transcript ? { callTranscript: calls.transcript } : {}),
    ...(totals ? { persistedUsage: totals as PersistedUsageTotals } : {}),
    ...(conditions ? { promptConditions: conditions } : {}),
    ...(attachedTaskId ? { attachedTaskId } : {}),
    warnings,
  };
}

/** The Task a session opened on (`session → context → task`), when it has one. */
function attachedTaskIdFromStore(sessionId: string): string | undefined {
  try {
    return objectRefsForSession(sessionId).find(
      (ref) => ref.objectType === "task",
    )?.id;
  } catch {
    return undefined;
  }
}

/**
 * CLI resolution against any data directory, through the read-only snapshot
 * facade in `db/` (this module writes no SQL of its own). Only file PATHS and
 * plain metadata survive into the source; the database handle does not.
 */
export function resolveAuditSourceFromDataDir(
  sessionId: string,
  dataDir: string,
  options: AuditSourceOptions = {},
): SessionAuditSource {
  const id = cleanSessionId(sessionId);
  const snapshot = readSessionSnapshot(dataDir, id);
  if (!snapshot)
    throw new SessionInspectionError(
      "unknown",
      `No session found with id ${id} under ${dataDir}.`,
    );
  const row = snapshot.session;
  // The same refusals `resolveInspectableSession` applies in-process.
  if (row.deleted)
    throw new SessionInspectionError(
      "deleted",
      `Session ${id} was deleted and can no longer be inspected.`,
    );
  if (row.scope !== "user")
    throw new SessionInspectionError(
      "internal",
      `Session ${id} is not a user session (${row.scope}) and is not inspectable.`,
    );

  const { harness } = row;
  const projectsDir = isHarness(harness)
    ? claudeProjectsDirFor(
        "credentialProfilesRoot" in options
          ? options.credentialProfilesRoot
          : join(dataDir, "credential-profiles"),
        row.credentialProfileId,
      )
    : undefined;
  const calls = callTranscriptFor(
    id,
    harness,
    row.providerSessionId,
    dataDir,
    projectsDir,
    // Never `piSessionFile`: it reads the binding through `getDb()`, which
    // migrates, even when `dataDir` is this process's own. Every pi binding's
    // native id is its app id (`piNativeFile` refuses any other), so the
    // directory layout alone names the file.
    () => join(dataDir, "sessions", id, "native.jsonl"),
  );
  const conditions = parseConditions(snapshot.promptConditionsJson);

  return {
    sessionId: id,
    meta: {
      title: row.title,
      harness,
      agentType: row.agentType,
      createdAtMs: row.createdAtMs,
      updatedAtMs: row.updatedAtMs,
      ...(row.model ? { model: row.model } : {}),
      ...(row.provider ? { provider: row.provider } : {}),
      ...(row.thinkingLevel ? { thinkingLevel: row.thinkingLevel } : {}),
      archived: row.archived,
      messageCount: row.messageCount,
    },
    logPath: join(dataDir, "sessions", id, "log.jsonl"),
    ...(calls.transcript ? { callTranscript: calls.transcript } : {}),
    ...(snapshot.usage ? { persistedUsage: snapshot.usage } : {}),
    ...(conditions ? { promptConditions: conditions } : {}),
    ...(snapshot.attachedTaskId
      ? { attachedTaskId: snapshot.attachedTaskId }
      : {}),
    ...(calls.warning ? { warnings: [calls.warning] } : {}),
  };
}
