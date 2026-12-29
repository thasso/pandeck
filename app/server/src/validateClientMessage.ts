/**
 * Inbound WebSocket trust boundary: validate every {@link ClientMessage} before
 * it reaches {@link Connection.handle}. The web client emits well-typed messages,
 * but the socket is untrusted input — malformed payloads would otherwise surface
 * as opaque `TypeError`s (`msg.text.trim()`, `request.title.trim()`) or silently
 * corrupt `settings.json` through a `writeSettings` patch.
 *
 * Dependency-free by design (no zod): a small per-type validator registry keyed
 * by `ClientMessage["type"]`. Each entry's field spec is mapped from its own
 * message variant: every field, including optional fields, needs a check, and
 * extra spec keys fail compilation. Custom checks refine those same specs.
 * New message types or fields fail the build until covered. Lookup uses a `Map`
 * so untrusted `raw.type` (`"__proto__"`, `"constructor"`, …) cannot select a
 * bogus validator via the prototype chain.
 *
 * Depth is proportional to risk: rigorous on the flagged sinks (`writeSettings`
 * persisted settings, `saveTask.request.title`) and required handler arguments,
 * shallow structural checks (right field present, right primitive/array/object
 * kind) elsewhere. Enum/string-union values are validated as strings only —
 * over-validation here risks rejecting legitimate messages, and downstream code
 * normalizes those values.
 */
import {
  BROADCAST_TOPICS,
  INITIATIVE_LAYOUT_COLLAPSE_LIMIT,
  registeredHarness,
  unavailableHarnessReason,
  isSessionPeerTurnCap,
  isPeerRuntimeRelativeCost,
  isThinkingLevel,
  parseRuntimeAccount,
  parseClaudeVersion,
  parseRuntimeModel,
  MAX_INBOX_POSITIONS,
  MAX_PEER_RUNTIME_DESCRIPTION_CHARS,
  PULL_REQUEST_CARD_ACTIONS,
  PULL_REQUEST_MERGE_METHODS,
  SPEECH_TO_TEXT_LIMITS,
  WORKFLOW_ROLE_SET_BOUNDS,
  type BroadcastTopic,
  type ClientMessage,
} from "@assistant/shared";
import {
  INTEGRATION_SETTINGS_SECTIONS,
  SETTING_MAP_PATHS,
  SETTING_ROW_PATHS,
  SETTINGS_REGISTRY,
  settingDescriptor,
  settingRowWriteError,
  type SettingValueSpec,
} from "@assistant/shared/settingsRegistry";
import { scheduleTargetShapeError } from "@assistant/shared/schedules";
import { isJiraMutationItemIndex } from "@assistant/shared/jiraMutation";
import {
  GITHUB_CI_WATCH_EVENTS,
  GITHUB_REVIEW_WATCH_EVENTS,
  GITHUB_WATCH_EVENTS,
  githubWatchRepo,
  githubWatchSha,
  githubIssueWatchStartAllowed,
  githubWatchStartAllowed,
  isGithubThreadPullNumber,
  isGithubIssueWatchNumber,
  GITHUB_REVIEW_REQUEST_RECIPIENTS,
  type GithubReviewRequestRecipient,
  githubActionsRunLocator,
  isGithubActionsWorkflowEvent,
  isGithubActionsWorkflowFile,
  isGithubThreadResolutionPullNumber,
  isGithubWatchLogin,
  isGithubWatchNumber,
  SLACK_CHANNEL_ID,
  SLACK_TS,
  SLACK_USER_ID,
} from "@assistant/shared/watches";

/* ------------------------------ kind predicates ----------------------------- */

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function isString(value: unknown): value is string {
  return typeof value === "string";
}
function isBoolean(value: unknown): value is boolean {
  return typeof value === "boolean";
}
function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}
function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((item) => typeof item === "string")
  );
}
function hasOwn(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

/* ------------------------------ field-spec helper --------------------------- */

interface FieldCheck {
  check: (value: unknown) => boolean;
  /** Human label of the expected kind, used in rejection reasons. */
  kind: string;
}

interface FieldSpec extends FieldCheck {
  optional?: false;
}

/** Reusable kind specs for the field checkers below. */
const STRING: FieldSpec = { check: isString, kind: "a string" };
const BOOLEAN: FieldSpec = { check: isBoolean, kind: "a boolean" };
const NUMBER: FieldSpec = { check: isFiniteNumber, kind: "a finite number" };
/** A count or revision: never negative, never fractional, never a float id. */
const COUNT: FieldSpec = {
  check: (value: unknown) =>
    Number.isSafeInteger(value) && (value as number) >= 0,
  kind: "a non-negative integer",
};
const STRING_ARRAY: FieldSpec = {
  check: isStringArray,
  kind: "a string array",
};
const ARRAY: FieldSpec = { check: Array.isArray, kind: "an array" };
/** A `{ provider, id }` model pick. */
const RUNTIME_MODEL: FieldSpec = {
  check: (value: unknown) => parseRuntimeModel(value) !== undefined,
  kind: "a { provider, id } model",
};
/** A thinking level this build knows. */
const THINKING_LEVEL: FieldSpec = {
  check: isThinkingLevel,
  kind: "a known thinking level",
};
/** Automatic, or one account by id. */
const RUNTIME_ACCOUNT: FieldSpec = {
  check: (value: unknown) => parseRuntimeAccount(value) !== undefined,
  kind: 'an account ({ kind: "automatic" } or { kind: "account", id })',
};
/** A map's collapsed epics: bounded Task ids, the server drops what does not apply. */
const COLLAPSED_EPICS: FieldSpec = {
  check: (value: unknown) =>
    isStringArray(value) &&
    value.length <= INITIATIVE_LAYOUT_COLLAPSE_LIMIT &&
    value.every((id) => id.length > 0 && id.length <= 32),
  kind: `at most ${INITIATIVE_LAYOUT_COLLAPSE_LIMIT} Task ids`,
};
const OBJECT: FieldSpec = { check: isPlainObject, kind: "an object" };
/** A Settings gateway check's correlation id (Task-1631). */
const CHECK_ID: FieldSpec = {
  check: (value: unknown) =>
    Number.isSafeInteger(value) && (value as number) >= 1,
  kind: "a positive integer",
};
const GATEWAY_CHECK = { checkId: CHECK_ID };
/** The grant keys one scope change names: a session's own list, bounded. */
const GRANT_KEYS: FieldSpec = {
  check: (value: unknown) =>
    isStringArray(value) &&
    value.length >= 1 &&
    value.length <= 256 &&
    value.every((key) => key.length > 0 && key.length <= 4096),
  kind: "1 to 256 grant keys",
};
/** A compaction window in whole tokens, or `null` to clear it. */
const COMPACTION_WINDOW_TOKENS: FieldSpec = {
  check: (value: unknown) =>
    value === null || (Number.isSafeInteger(value) && (value as number) > 0),
  kind: "a positive integer or null",
};

/**
 * The background updates a Recover or Dismiss names: one Recover's worth at
 * most (`BACKGROUND_RECOVERY_BATCH`), each a bounded safe identity.
 */
const BACKGROUND_REFS: FieldSpec = {
  check: (value: unknown) =>
    Array.isArray(value) &&
    value.length >= 1 &&
    value.length <= 20 &&
    value.every(
      (ref) =>
        isPlainObject(ref) &&
        isString(ref.itemId) &&
        ref.itemId.length > 0 &&
        ref.itemId.length <= 200 &&
        Number.isSafeInteger(ref.revision) &&
        (ref.revision as number) >= 0 &&
        (ref.attemptId === null ||
          (isString(ref.attemptId) &&
            ref.attemptId.length > 0 &&
            ref.attemptId.length <= 200)),
    ),
  kind: "1 to 20 background update identities",
};

interface OptionalFieldSpec extends FieldCheck {
  optional: true;
}

function optional(spec: FieldSpec): OptionalFieldSpec {
  return { ...spec, optional: true };
}

type MessageFields<K extends ClientMessage["type"]> = Omit<
  Extract<ClientMessage, { type: K }>,
  "type"
>;

/** All wire fields need a spec, even when the client may omit them. */
export type MessageFieldSpecs<K extends ClientMessage["type"]> =
  keyof MessageFields<K> extends never
    ? Record<string, never>
    : {
        [P in keyof MessageFields<K>]-?: Record<never, never> extends Pick<
          MessageFields<K>,
          P
        >
          ? OptionalFieldSpec
          : FieldSpec;
      };

type FieldSpecMap = Record<string, FieldSpec>;

/** Each present field must be the right kind. Absent fields are allowed. */
function checkOptionalFields(
  obj: Record<string, unknown>,
  spec: FieldSpecMap,
): string | null {
  for (const [field, { check, kind }] of Object.entries(spec)) {
    if (hasOwn(obj, field) && obj[field] !== undefined && !check(obj[field])) {
      return `${field} must be ${kind}`;
    }
  }
  return null;
}

/** Every listed field must be present and the right kind. */
function checkRequiredFields(
  obj: Record<string, unknown>,
  spec: FieldSpecMap,
): string | null {
  for (const [field, { check, kind }] of Object.entries(spec)) {
    if (!hasOwn(obj, field) || obj[field] === undefined)
      return `${field} is required and must be ${kind}`;
    if (!check(obj[field])) return `${field} must be ${kind}`;
  }
  return null;
}

type Validator = (msg: Record<string, unknown>) => string | null;

const WATCH_ID = /^[a-f\d-]{36}$/;

function optionalString(value: unknown, max: number): boolean {
  return (
    value === undefined || (typeof value === "string" && value.length <= max)
  );
}

function watchEditShape(edit: unknown): boolean {
  if (!edit || typeof edit !== "object" || Array.isArray(edit)) return false;
  const { name, prompt, frequency, expiresAtMs, ...rest } = edit as Record<
    string,
    unknown
  >;
  return (
    Object.keys(rest).length === 0 &&
    optionalString(name, 120) &&
    optionalString(prompt, 8000) &&
    (frequency === undefined ||
      frequency === "once" ||
      frequency === "continuous") &&
    (expiresAtMs === undefined ||
      expiresAtMs === null ||
      (typeof expiresAtMs === "number" && Number.isSafeInteger(expiresAtMs)))
  );
}

function postedCommentShape(value: unknown): boolean {
  if (value === undefined) return true;
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const { approvalId, itemIndex } = value as Record<string, unknown>;
  return (
    typeof approvalId === "string" &&
    approvalId.length > 0 &&
    approvalId.length <= 200 &&
    isJiraMutationItemIndex(itemIndex)
  );
}

const CREATE_SETTINGS = [
  "kind",
  "sessionId",
  "name",
  "prompt",
  "frequency",
  "expiresAtMs",
];
const JIRA_CREATE_KEYS = new Set([
  ...CREATE_SETTINGS,
  "issueKey",
  "authorAccountId",
  "afterCommentId",
  "site",
  "postedComment",
]);
const SLACK_CREATE_KEYS = new Set([
  ...CREATE_SETTINGS,
  "source",
  "channelId",
  "threadTs",
  "actorUserId",
  "start",
]);

const GITHUB_CREATE_KEYS = new Set([
  ...CREATE_SETTINGS,
  "source",
  "repo",
  "number",
  "event",
  "start",
]);
const GITHUB_CI_CREATE_KEYS = new Set([...GITHUB_CREATE_KEYS, "sha"]);
const GITHUB_THREAD_REPLY_CREATE_KEYS = new Set([
  ...CREATE_SETTINGS,
  "source",
  "repo",
  "number",
  "rootCommentId",
  "start",
]);
const GITHUB_COMMENT_CREATE_KEYS = new Set([
  ...CREATE_SETTINGS,
  "source",
  "repo",
  "number",
  "authors",
  "authorLogin",
  "start",
]);
const GITHUB_REVIEW_REQUEST_CREATE_KEYS = new Set([
  ...CREATE_SETTINGS,
  "source",
  "repo",
  "recipient",
  "start",
]);
const GITHUB_ACTIONS_RUN_CREATE_KEYS = new Set([
  ...CREATE_SETTINGS,
  "source",
  "url",
  "repo",
  "runId",
]);
const GITHUB_ACTIONS_WORKFLOW_CREATE_KEYS = new Set([
  ...CREATE_SETTINGS,
  "source",
  "repo",
  "workflowFile",
  "event",
]);
const GMAIL_CREATE_KEYS = new Set([
  ...CREATE_SETTINGS,
  "source",
  "threadId",
  "senderEmail",
]);
const MERGED_BUILD_CREATE_KEYS = new Set([
  ...CREATE_SETTINGS,
  "source",
  "approvalId",
  "repo",
  "number",
]);

/** One source's fields only: a create mixing sources' fields is refused. */
function watchCreateShape(command: Record<string, unknown>): boolean {
  const slack = command.source === "slackThreadReply";
  const github = command.source === "githubPullRequestState";
  const ci = command.source === "githubCi";
  const review = command.source === "githubPullRequestReview";
  const thread = command.source === "githubReviewThreadReply";
  const resolution = command.source === "githubReviewThreadResolved";
  const comment = command.source === "githubPullRequestComment";
  const issue = command.source === "githubIssueState";
  const issueComment = command.source === "githubIssueComment";
  const reviewRequest = command.source === "githubReviewRequest";
  const actionsRun = command.source === "githubActionsRun";
  const actionsWorkflow = command.source === "githubActionsWorkflow";
  const gmail = command.source === "gmailThreadReply";
  const mergedBuild = command.source === "githubMergedBuild";
  if (
    command.source !== undefined &&
    !slack &&
    !github &&
    !ci &&
    !review &&
    !thread &&
    !resolution &&
    !comment &&
    !issue &&
    !issueComment &&
    !reviewRequest &&
    !actionsRun &&
    !actionsWorkflow &&
    !gmail &&
    !mergedBuild
  )
    return false;
  const keys = mergedBuild
    ? MERGED_BUILD_CREATE_KEYS
    : gmail
      ? GMAIL_CREATE_KEYS
      : actionsWorkflow
        ? GITHUB_ACTIONS_WORKFLOW_CREATE_KEYS
        : actionsRun
          ? GITHUB_ACTIONS_RUN_CREATE_KEYS
          : reviewRequest
            ? GITHUB_REVIEW_REQUEST_CREATE_KEYS
            : comment || issueComment
              ? GITHUB_COMMENT_CREATE_KEYS
              : thread || resolution
                ? GITHUB_THREAD_REPLY_CREATE_KEYS
                : ci
                  ? GITHUB_CI_CREATE_KEYS
                  : github || review || issue
                    ? GITHUB_CREATE_KEYS
                    : slack
                      ? SLACK_CREATE_KEYS
                      : JIRA_CREATE_KEYS;
  if (Object.keys(command).some((key) => !keys.has(key))) return false;
  const settings =
    typeof command.sessionId === "string" &&
    command.sessionId.length > 0 &&
    command.sessionId.length <= 200 &&
    typeof command.name === "string" &&
    command.name.length <= 120 &&
    typeof command.prompt === "string" &&
    command.prompt.length <= 8000 &&
    (command.frequency === "once" || command.frequency === "continuous") &&
    (command.expiresAtMs === undefined ||
      (typeof command.expiresAtMs === "number" &&
        Number.isSafeInteger(command.expiresAtMs)));
  if (!settings) return false;
  if (mergedBuild)
    return (
      typeof command.approvalId === "string" &&
      command.approvalId.trim().length > 0 &&
      command.approvalId.length <= 200 &&
      githubWatchRepo(command.repo) !== undefined &&
      isGithubWatchNumber(command.number)
    );
  if (ci)
    return (
      githubWatchRepo(command.repo) !== undefined &&
      (command.number === undefined) !== (command.sha === undefined) &&
      (command.number === undefined || isGithubWatchNumber(command.number)) &&
      (command.sha === undefined ||
        githubWatchSha(command.sha) !== undefined) &&
      GITHUB_CI_WATCH_EVENTS.some((event) => event === command.event) &&
      (command.start === "now" || command.start === "includeCurrent")
    );
  // An explicit author filter, never broadened: a username only with, and
  // always with, one user's comments.
  if (comment || issueComment)
    return (
      githubWatchRepo(command.repo) !== undefined &&
      (issueComment
        ? isGithubIssueWatchNumber(command.number)
        : isGithubThreadResolutionPullNumber(command.number)) &&
      (command.authors === "user"
        ? isGithubWatchLogin(command.authorLogin)
        : (command.authors === "all" || command.authors === "bots") &&
          !("authorLogin" in command)) &&
      command.start === "now"
    );
  // Once only, and exactly one of the run's link or its repository and ID.
  if (actionsRun)
    return (
      command.frequency === "once" &&
      githubActionsRunLocator(command) !== undefined
    );
  // Bounded strings, passed as typed: the create trims outer spaces and
  // refuses, with its reason, anything that isn't one exact thread ID or one
  // sender address. A sender sent at all is a filter, never dropped.
  if (gmail)
    return (
      typeof command.threadId === "string" &&
      command.threadId.length <= 256 &&
      (command.senderEmail === undefined ||
        (typeof command.senderEmail === "string" &&
          command.senderEmail.length <= 320))
    );
  // One repository, one exact workflow file and an explicit filter.
  if (actionsWorkflow)
    return (
      githubWatchRepo(command.repo) !== undefined &&
      isGithubActionsWorkflowFile(command.workflowFile) &&
      isGithubActionsWorkflowEvent(command.event)
    );
  // An explicit recipient, never defaulted, and the one start.
  if (reviewRequest)
    return (
      githubWatchRepo(command.repo) !== undefined &&
      GITHUB_REVIEW_REQUEST_RECIPIENTS.includes(
        command.recipient as GithubReviewRequestRecipient,
      ) &&
      command.start === "includeCurrent"
    );
  // includeCurrent only for closed: a reopen needs a closed issue seen first.
  if (issue)
    return (
      githubWatchRepo(command.repo) !== undefined &&
      isGithubIssueWatchNumber(command.number) &&
      githubIssueWatchStartAllowed(command.event, command.start)
    );
  if (resolution)
    return (
      githubWatchRepo(command.repo) !== undefined &&
      isGithubThreadResolutionPullNumber(command.number) &&
      isGithubWatchNumber(command.rootCommentId) &&
      command.start === "now"
    );
  if (thread)
    return (
      githubWatchRepo(command.repo) !== undefined &&
      isGithubThreadPullNumber(command.number) &&
      isGithubWatchNumber(command.rootCommentId) &&
      command.start === "now"
    );
  if (review)
    return (
      githubWatchRepo(command.repo) !== undefined &&
      isGithubWatchNumber(command.number) &&
      GITHUB_REVIEW_WATCH_EVENTS.some((event) => event === command.event) &&
      command.start === "now"
    );
  if (github)
    return (
      githubWatchRepo(command.repo) !== undefined &&
      isGithubWatchNumber(command.number) &&
      GITHUB_WATCH_EVENTS.some((event) => event === command.event) &&
      githubWatchStartAllowed(command.event, command.start)
    );
  if (slack)
    return (
      typeof command.channelId === "string" &&
      SLACK_CHANNEL_ID.test(command.channelId) &&
      typeof command.threadTs === "string" &&
      SLACK_TS.test(command.threadTs) &&
      (command.actorUserId === undefined ||
        (typeof command.actorUserId === "string" &&
          SLACK_USER_ID.test(command.actorUserId))) &&
      (command.start === "now" || command.start === "afterRoot")
    );
  return (
    typeof command.issueKey === "string" &&
    command.issueKey.length <= 100 &&
    optionalString(command.authorAccountId, 128) &&
    optionalString(command.afterCommentId, 32) &&
    optionalString(command.site, 260) &&
    postedCommentShape(command.postedComment)
  );
}

function watchCommandShape(command: Record<string, unknown>): boolean {
  switch (command.kind) {
    case "create":
      return watchCreateShape(command);
    case "update":
      return (
        typeof command.id === "string" &&
        WATCH_ID.test(command.id) &&
        typeof command.version === "number" &&
        Number.isSafeInteger(command.version) &&
        watchEditShape(command.edit)
      );
    case "setPaused":
    case "delete":
      return (
        typeof command.id === "string" &&
        WATCH_ID.test(command.id) &&
        (command.kind === "delete" || typeof command.paused === "boolean")
      );
    default:
      return false;
  }
}

interface MessageSpec {
  fields: Record<string, FieldSpec | OptionalFieldSpec>;
  refine?: Validator;
}

type MessageRegistry = {
  [K in ClientMessage["type"]]: {
    fields: MessageFieldSpecs<K>;
    refine?: Validator;
  };
};

/** Preserve literal keys so the registry can reject extra spec fields too. */
function fields<
  R extends FieldSpecMap,
  O extends FieldSpecMap = Record<never, never>,
>(
  required: R,
  optionalFields?: O & Record<Extract<keyof R, keyof O>, never>,
  refine?: Validator,
): {
  // Infer keys only from arguments, never from a registry entry's context.
  fields: NoInfer<R> & { [P in keyof NoInfer<O>]: OptionalFieldSpec };
  refine?: Validator;
} {
  const optionalSpecs = Object.fromEntries(
    Object.entries(optionalFields ?? {}).map(([key, spec]) => [
      key,
      optional(spec),
    ]),
  ) as { [P in keyof O]: OptionalFieldSpec };
  return {
    fields: { ...required, ...optionalSpecs },
    ...(refine ? { refine } : {}),
  };
}

/** Structural assignability alone would allow extra keys returned by fields(). */
function defineRegistry<R extends MessageRegistry>(
  registry: R &
    Record<Exclude<keyof R, keyof MessageRegistry>, never> & {
      [K in keyof MessageRegistry]: {
        fields: Record<
          Exclude<keyof R[K]["fields"], keyof MessageFieldSpecs<K>>,
          never
        >;
      };
    },
): R {
  return registry;
}

/** Zero-payload messages still participate in the per-field contract. */
const NONE = fields({});

/** Run every field check before the optional whole-message refinement. */
function compileValidator(spec: MessageSpec): Validator {
  return (msg) => {
    for (const [field, check] of Object.entries(spec.fields)) {
      if (!hasOwn(msg, field) || msg[field] === undefined) {
        if ("optional" in check && check.optional) continue;
        return `${field} is required and must be ${check.kind}`;
      }
      if (!check.check(msg[field])) return `${field} must be ${check.kind}`;
    }
    return spec.refine?.(msg) ?? null;
  };
}

const LIVE_BODY_KINDS = new Set([
  "thinking",
  "toolInput",
  "toolOutput",
  "toolCardPayload",
]);

/** A bounded list of well-formed body keys; the handler scopes them to the viewed session. */
const validateSetLiveBodySubscriptions: Validator = (msg) => {
  const required = checkRequiredFields(msg, {
    sessionId: STRING,
    bodies: ARRAY,
  });
  if (required) return required;
  const bodies = msg.bodies as unknown[];
  if (bodies.length > 200) return "bodies must hold at most 200 keys";
  for (const body of bodies) {
    if (!isPlainObject(body)) return "bodies must hold objects";
    const key = body as Record<string, unknown>;
    if (!isString(key.streamId)) return "bodies[].streamId must be a string";
    if (!Number.isSafeInteger(key.blockIndex) || (key.blockIndex as number) < 0)
      return "bodies[].blockIndex must be a non-negative integer";
    if (!isString(key.kind) || !LIVE_BODY_KINDS.has(key.kind))
      return "bodies[].kind must be a live body kind";
  }
  return null;
};

/* --------------------------- prompt attachments ----------------------------- */

// PromptAttachment fields dereferenced immediately after dispatch: PiLiveSession
// inspects `a.mimeType.startsWith(...)`, `a.name`, `a.id`, `a.data`, `a.size`,
// and Claude attachment saving relies on `id`/`name`/`data`. Validate those
// kinds so a `{}` or wrong-kind entry can't crash the handler.
const ATTACHMENT_REQUIRED: FieldSpecMap = {
  id: STRING,
  name: STRING,
  mimeType: STRING,
  data: STRING,
  size: NUMBER,
};
const ATTACHMENT_OPTIONAL: FieldSpecMap = { role: STRING };

/**
 * An approval decision, optionally carrying the user's per-row edits. Only the
 * structure is checked here: which rows exist, and whether a model/account the
 * edit names may actually run, is the executor's `prepare` decision — it can
 * refuse while leaving the card pending, which this boundary cannot.
 */
/** Room for any token plus surrounding whitespace; the executor trims and re-bounds it. */
const MAX_SETTINGS_INPUT_CHARS = 16_384;

function validateResolveApproval(msg: Record<string, unknown>): string | null {
  const required = checkRequiredFields(msg, {
    approvalId: STRING,
    decision: STRING,
  });
  if (required) return required;
  const forSession = checkOptionalFields(msg, {
    forSession: BOOLEAN,
    grantInheritable: BOOLEAN,
  });
  if (forSession) return forSession;
  if (!hasOwn(msg, "edits") || msg.edits === undefined) return null;
  if (!isPlainObject(msg.edits)) return "edits must be an object";
  if (!isString(msg.edits.kind)) return "edits.kind must be a string";
  // A settings-input secret: kind-checked and bounded here, judged by the
  // card's executor. The value itself never appears in a rejection reason.
  if (msg.edits.kind === "settingsInput")
    return isString(msg.edits.value) &&
      msg.edits.value.length <= MAX_SETTINGS_INPUT_CHARS
      ? null
      : `edits.value must be a string of at most ${MAX_SETTINGS_INPUT_CHARS} characters`;
  // A grant request selection: shape only; the card's executor judges which
  // keys and which cap it may carry.
  if (msg.edits.kind === "approvalGrantsRequest") {
    if (!Array.isArray(msg.edits.keys)) return "edits.keys must be an array";
    for (const key of msg.edits.keys) {
      if (!isPlainObject(key)) return "each edits.keys entry must be an object";
      const entry = checkRequiredFields(key, {
        key: STRING,
        inheritable: BOOLEAN,
      });
      if (entry) return entry;
    }
    return checkOptionalFields(msg.edits, { peerTurnCap: NUMBER });
  }
  if (msg.edits.kind === "scheduleChange")
    return scheduleChangeEditsError(msg.edits);
  if (!Array.isArray(msg.edits.items)) return "edits.items must be an array";
  for (const item of msg.edits.items) {
    if (!isPlainObject(item)) return "each edits.items entry must be an object";
    const rowId = checkRequiredFields(item, { rowId: STRING });
    if (rowId) return rowId;
    const optional = checkOptionalFields(item, {
      skip: BOOLEAN,
      owner: STRING,
      provider: STRING,
      modelId: STRING,
      credentialProfileId: STRING,
      thinkingLevel: STRING,
    });
    if (optional) return optional;
    if (
      item.owner !== undefined &&
      item.owner !== "coordinator" &&
      item.owner !== "user"
    )
      return 'edits.items owner must be "coordinator" or "user"';
  }
  return null;
}

const SCHEDULE_CHANGE_EDIT_KEYS = new Set([
  "rowId",
  "prompt",
  "timing",
  "runtime",
]);
const SCHEDULE_RUNTIME_KEYS = new Set([
  "provider",
  "modelId",
  "thinkingLevel",
  "credentialProfileId",
]);

/**
 * A Schedule change card's edits: per row only a prompt, a zone-less timing
 * and a whole runtime. Authority, the target and the name never travel in an
 * edit. Whether the timing is still ahead and the runtime can run is the
 * card's executor's `prepare` decision.
 */
function scheduleChangeEditsError(
  edits: Record<string, unknown>,
): string | null {
  if (!Array.isArray(edits.items)) return "edits.items must be an array";
  for (const item of edits.items) {
    if (!isPlainObject(item)) return "each edits.items entry must be an object";
    const rowId = checkRequiredFields(item, { rowId: STRING });
    if (rowId) return rowId;
    const foreign = Object.keys(item).find(
      (key) => !SCHEDULE_CHANGE_EDIT_KEYS.has(key),
    );
    if (foreign !== undefined) return `edits.items ${foreign} is not editable`;
    if (hasOwn(item, "prompt") && !isString(item.prompt))
      return "edits.items prompt must be a string";
    if (hasOwn(item, "timing")) {
      const timing = scheduleTimingInputError(
        item.timing,
        "edits.items timing",
      );
      if (timing) return timing;
    }
    if (hasOwn(item, "runtime")) {
      const runtime = scheduleRuntimeEditError(item.runtime);
      if (runtime) return runtime;
    }
  }
  return null;
}

/** A whole runtime: each field optional, the model named as a pair or not at all. */
function scheduleRuntimeEditError(runtime: unknown): string | null {
  if (!isPlainObject(runtime)) return "edits.items runtime must be an object";
  const foreign = Object.keys(runtime).find(
    (key) => !SCHEDULE_RUNTIME_KEYS.has(key),
  );
  if (foreign !== undefined)
    return `edits.items runtime.${foreign} is not a runtime field`;
  for (const key of ["provider", "modelId", "credentialProfileId"] as const)
    if (
      hasOwn(runtime, key) &&
      (!isString(runtime[key]) || runtime[key].length === 0)
    )
      return `edits.items runtime.${key} must be a non-empty string`;
  if (hasOwn(runtime, "provider") !== hasOwn(runtime, "modelId"))
    return "edits.items runtime.provider and runtime.modelId must be set together";
  if (
    hasOwn(runtime, "thinkingLevel") &&
    !isThinkingLevel(runtime.thinkingLevel)
  )
    return "edits.items runtime.thinkingLevel must be a thinking level";
  return null;
}

/** A jump target: the two kinds carry different ids, so each is checked as its own shape. */
function validateTimelineAnchorTarget(
  msg: Record<string, unknown>,
): string | null {
  const required = checkRequiredFields(msg, { requestId: STRING });
  if (required) return required;
  const target = msg.target;
  if (!isPlainObject(target)) return "target must be an object";
  if (target.kind === "peerPrompt")
    return checkRequiredFields(target, { messageKey: STRING })
      ? "target.messageKey is required and must be a string"
      : null;
  if (target.kind === "entry")
    return checkRequiredFields(target, { sessionId: STRING, entryId: STRING })
      ? "target.sessionId and target.entryId are required and must be strings"
      : null;
  if (target.kind === "approval")
    return checkRequiredFields(target, { approvalId: STRING })
      ? "target.approvalId is required and must be a string"
      : null;
  return "target.kind must be peerPrompt, entry or approval";
}

function validateTimelineCache(value: unknown): string | null {
  if (!isPlainObject(value)) return "timelineCache must be an object";
  const fieldsError = checkRequiredFields(value, {
    projectionVersion: NUMBER,
    startIndex: NUMBER,
    entryCount: NUMBER,
    lastEntryId: {
      check: (v) => v === null || isString(v),
      kind: "a string or null",
    },
    lastEntrySeq: {
      check: (v) => v === null || isFiniteNumber(v),
      kind: "a finite number or null",
    },
    fingerprint: STRING,
  });
  if (fieldsError) return `timelineCache.${fieldsError}`;
  if (
    !Number.isInteger(value.projectionVersion) ||
    (value.projectionVersion as number) < 1
  )
    return "timelineCache.projectionVersion must be a positive integer";
  if (!Number.isInteger(value.entryCount) || (value.entryCount as number) < 0)
    return "timelineCache.entryCount must be a non-negative integer";
  if (!Number.isInteger(value.startIndex) || (value.startIndex as number) < 0)
    return "timelineCache.startIndex must be a non-negative integer";
  if (
    value.lastEntrySeq !== null &&
    (!Number.isInteger(value.lastEntrySeq) ||
      (value.lastEntrySeq as number) < 0)
  )
    return "timelineCache.lastEntrySeq must be null or a non-negative integer";
  if (
    (value.entryCount as number) === 0 &&
    (value.lastEntryId !== null || value.lastEntrySeq !== null)
  )
    return "an empty timelineCache must have null anchors";
  if (
    (value.entryCount as number) > 0 &&
    (typeof value.lastEntryId !== "string" || value.lastEntrySeq === null)
  )
    return "a non-empty timelineCache requires last-entry anchors";
  return null;
}

function validateAttachments(value: unknown): string | null {
  if (!Array.isArray(value)) return "must be an array";
  for (let i = 0; i < value.length; i += 1) {
    const item = value[i];
    if (!isPlainObject(item)) return `[${i}] must be an object`;
    const required = checkRequiredFields(item, ATTACHMENT_REQUIRED);
    if (required) return `[${i}].${required}`;
    const optional = checkOptionalFields(item, ATTACHMENT_OPTIONAL);
    if (optional) return `[${i}].${optional}`;
  }
  return null;
}

/** Reason for an optional `attachments` array on a message, prefixed for context. */
function checkAttachments(msg: Record<string, unknown>): string | null {
  if (!hasOwn(msg, "attachments") || msg.attachments === undefined) return null;
  const reason = validateAttachments(msg.attachments);
  if (!reason) return null;
  return `attachments${reason.startsWith("[") ? "" : " "}${reason}`;
}

/** Paths one override request may name (Task-1652). */
const OVERRIDE_PATHS_MAX = 64;

/**
 * `setSettingOverride` / `clearSettingOverride`: 1-64 distinct registry paths,
 * each of scope `shared`. Box and secret settings are never overridden.
 */
const validateOverridePaths: Validator = (msg) => {
  const paths = msg.paths as string[];
  if (paths.length === 0 || paths.length > OVERRIDE_PATHS_MAX)
    return `paths must name 1 to ${OVERRIDE_PATHS_MAX} settings`;
  if (new Set(paths).size !== paths.length) return "paths must be distinct";
  if (paths.some((path) => settingDescriptor(path)?.scope !== "shared"))
    return "paths must name shared settings";
  return null;
};

/** Writes one `writeSettings` message may carry (Task-1657). */
const SETTINGS_WRITES_MAX = 64;

/** The settings a write may address one entry or row of. */
const ENTRY_PATHS = [...SETTING_MAP_PATHS, ...SETTING_ROW_PATHS];

/**
 * `writeSettings`: 1-64 writes, each `{ path, value }` or, on a map or row
 * setting, `{ path, key, value }`, naming an app `value` setting. A row write's
 * value is `null` or an object whose `id`, if any, is its `key` (Task-1661
 * D1). Integration, secret, OAuth and read-only settings never travel here;
 * value kinds, map entries and rows are checked on the patch they build
 * (`settingsPatchForWrites`), before anything is saved.
 */
const validateSettingsWrites: Validator = (msg) => {
  const writes = msg.writes as unknown[];
  if (writes.length === 0 || writes.length > SETTINGS_WRITES_MAX)
    return `writes must hold 1 to ${SETTINGS_WRITES_MAX} writes`;
  for (const [i, write] of writes.entries()) {
    if (!isPlainObject(write)) return `writes[${i}] must be an object`;
    const extra = Object.keys(write).find(
      (field) => field !== "path" && field !== "key" && field !== "value",
    );
    if (extra) return `writes[${i}].${extra} is not allowed`;
    if (!isString(write.path)) return `writes[${i}].path must be a string`;
    const descriptor = settingDescriptor(write.path);
    const section = write.path.split(".")[0] ?? "";
    if (
      descriptor?.access !== "value" ||
      INTEGRATION_SETTINGS_SECTIONS.includes(section)
    )
      return `writes[${i}].path must name an app setting`;
    if (!hasOwn(write, "value") || write.value === undefined)
      return `writes[${i}].value is required`;
    if (hasOwn(write, "key")) {
      const isRows = SETTING_ROW_PATHS.includes(write.path);
      if (!isRows && !SETTING_MAP_PATHS.includes(write.path))
        return `writes[${i}].key is allowed only on ${ENTRY_PATHS.join(", ")}`;
      if (!isString(write.key) || write.key.length === 0)
        return `writes[${i}].key must be a non-empty string`;
      const rowReason = isRows
        ? settingRowWriteError(write.key, write.value)
        : null;
      if (rowReason) return `writes[${i}].value ${rowReason}`;
    }
  }
  return null;
};

/* ------------------------ settings patches (key sink) ----------------------- */

/**
 * The wire kind of a registry value. Kinds are all a settings message must
 * get right: bounds and vocabularies stay with the normalizers, which clamp a
 * hand-edited or older client's value instead of refusing it. The agent path
 * is strict on top (`settingValueError` in `settingsPatchForWrites`).
 */
function kindOf(spec: SettingValueSpec): FieldSpec | undefined {
  switch (spec.kind) {
    case "boolean":
      return BOOLEAN;
    case "string":
    case "enum":
      return STRING;
    case "integer":
    case "number":
      return NUMBER;
    case "json":
      return undefined;
  }
}

/**
 * The one MAP-valued setting: global skill toggles
 * ([Task-613](pa://task/613)). Its keys are declared skill names, so there is
 * no field spec to check — every value must be exactly one of the two states.
 * A wrong-kind value is rejected rather than normalized away, so a client that
 * misunderstands the section cannot quietly erase a toggle the user set.
 */
function validateSkillToggles(value: unknown): string | null {
  if (!isPlainObject(value)) return "must be an object";
  for (const [name, state] of Object.entries(value))
    if (state !== "on" && state !== "off")
      return `.${name} must be "on" or "off"`;
  return null;
}

/**
 * Dictation corrections. The vocabulary is replaced whole and its normalizer
 * answers a non-array with an empty list, so an unchecked malformed patch
 * would silently delete every correction the user added.
 */
function validateVocabulary(vocabulary: unknown): string | null {
  if (!Array.isArray(vocabulary)) return "must be an array";
  if (vocabulary.length > SPEECH_TO_TEXT_LIMITS.vocabularyEntries)
    return `must have at most ${SPEECH_TO_TEXT_LIMITS.vocabularyEntries} entries`;
  for (let i = 0; i < vocabulary.length; i += 1) {
    const entry: unknown = vocabulary[i];
    if (!isPlainObject(entry)) return `[${i}] must be an object`;
    const reason = checkRequiredFields(entry, { from: STRING, to: STRING });
    if (reason) return `[${i}].${reason}`;
  }
  return null;
}

/**
 * The approved peer runtimes ([Task-595](pa://task/595)).
 *
 * A patch here REPLACES the whole roster, and the normalizer answers "not an
 * array" with an empty list — so an unvalidated `peerSpawnRuntimes: "oops"`
 * would not be rejected, it would silently delete every runtime the user
 * approved. Rejecting the malformed patch is the only outcome that preserves
 * the standing approvals.
 */
function validatePeerSpawnRuntimes(value: unknown): string | null {
  if (!Array.isArray(value)) return "must be an array";
  for (let i = 0; i < value.length; i += 1) {
    const row = value[i];
    if (!isPlainObject(row)) return `[${i}] must be an object`;
    const required = checkRequiredFields(row, {
      id: STRING,
      modelId: STRING,
    });
    if (required) return `[${i}].${required}`;
    // `thinkingLevel` is kind-checked and no more. A vocabulary check here
    // cannot tell a client INVENTING a level from one PRESERVING the level a
    // row already stores — every patch holds the whole roster, and a row's
    // model change carries the level its window shows (Task-1661 D1) — and
    // rejecting the message would freeze renaming,
    // enabling or re-picking the model of a legacy row behind replacing its
    // level, which is the opposite of retaining it for repair. Nothing is lost:
    // settings store the value verbatim, `peerRuntimeUnavailableReason` refuses
    // any level outside the vocabulary, and `resolveApprovedPeerRuntime` will
    // not spawn on it. An unrecognized level can be recorded; it can never run.
    // Relative cost is different: read normalization maps every legacy invalid
    // label to `unknown`, so no legitimate round trip needs to preserve one and
    // a newly invented label can be rejected without making a row unsavable.
    const optional = checkOptionalFields(row, {
      name: STRING,
      relativeCost: STRING,
      description: STRING,
      credentialProfileId: STRING,
      provider: STRING,
      thinkingLevel: STRING,
      enabled: BOOLEAN,
    });
    if (optional) return `[${i}].${optional}`;
    if (
      row.relativeCost !== undefined &&
      !isPeerRuntimeRelativeCost(row.relativeCost)
    )
      return `[${i}].relativeCost must be low, medium, high, or unknown`;
    if (
      typeof row.description === "string" &&
      row.description.length > MAX_PEER_RUNTIME_DESCRIPTION_CHARS
    )
      return `[${i}].description must be at most ${MAX_PEER_RUNTIME_DESCRIPTION_CHARS} characters`;
  }
  return null;
}

/** Model key to a positive whole number of tokens. */
function validateModelCompactionWindows(value: unknown): string | null {
  if (!isPlainObject(value)) return "must be an object";
  for (const [key, tokens] of Object.entries(value)) {
    if (!key.includes(":"))
      return `.${key} must be a model key ("provider:modelId")`;
    if (!Number.isSafeInteger(tokens) || (tokens as number) <= 0)
      return `.${key} must be a positive whole number of tokens`;
  }
  return null;
}

/** Claude alias to one exact version of that alias's family. */
function validateClaudeAliasVersions(value: unknown): string | null {
  if (!isPlainObject(value)) return "must be an object";
  for (const [alias, version] of Object.entries(value)) {
    if (
      typeof version !== "string" ||
      parseClaudeVersion(version)?.family !== alias
    )
      return `.${alias} must name one exact ${alias} version`;
  }
  return null;
}

/**
 * Deep checks for the `json` settings, which are written whole. Keyed by
 * registry path; a test requires one for every `json` descriptor. A reason
 * starting with `.` or `[` names a part inside the value.
 */
export const JSON_SETTING_VALIDATORS: Record<
  string,
  (value: unknown) => string | null
> = {
  "models.hidden": (value) =>
    isStringArray(value) ? null : "must be a string array",
  "models.order": (value) =>
    isStringArray(value) ? null : "must be a string array",
  "models.compactionWindows": validateModelCompactionWindows,
  "claudeSdk.aliasVersions": validateClaudeAliasVersions,
  "speechToText.vocabulary": validateVocabulary,
  skills: validateSkillToggles,
  peerSpawnRuntimes: validatePeerSpawnRuntimes,
};

/**
 * The registry settings checked against every settings patch: the writable
 * ones, and the read-only ones a client echoes back, which declare the kind
 * they read as.
 */
const CHECKED_SETTINGS = SETTINGS_REGISTRY.filter(
  (descriptor) =>
    descriptor.value &&
    (descriptor.access === "value" || descriptor.access === "readonly"),
);

/**
 * Why an `AppSettings` patch must not reach `updateSettings`, or null. Every
 * patch `settingsPatchForWrites` builds passes it (`settingsService.ts`): the
 * Settings UI's `writeSettings`, agents, onboarding and schedules.
 *
 * The checks come from the settings registry
 * (`@assistant/shared/settingsRegistry`): every present leaf of a checked
 * setting must be its registry kind, every object on the way to it must be an
 * object, and every `json` setting passes its deep check. Fields the registry
 * does not name are left to the normalizers, which ignore them.
 */
export function appSettingsPatchError(patch: unknown): string | null {
  if (!isPlainObject(patch)) return "patch must be an object";
  for (const descriptor of CHECKED_SETTINGS) {
    const keys = descriptor.path.split(".");
    let node: Record<string, unknown> = patch;
    let reached = true;
    for (let i = 0; i < keys.length - 1; i += 1) {
      const key = keys[i]!;
      if (!hasOwn(node, key) || node[key] === undefined) {
        reached = false;
        break;
      }
      const next = node[key];
      if (!isPlainObject(next))
        return `patch.${keys.slice(0, i + 1).join(".")} must be an object`;
      node = next;
    }
    const leaf = keys[keys.length - 1]!;
    if (!reached || !hasOwn(node, leaf) || node[leaf] === undefined) continue;
    const value = node[leaf];
    const spec = descriptor.value!;
    const kind = kindOf(spec);
    const reason = kind
      ? kind.check(value)
        ? null
        : `must be ${kind.kind}`
      : (JSON_SETTING_VALIDATORS[descriptor.path]?.(value) ?? null);
    if (reason)
      return `patch.${descriptor.path}${/^[.[]/.test(reason) ? "" : " "}${reason}`;
  }
  return null;
}

/* --------------------------- bespoke validators ----------------------------- */

// Topics select a fan-out set on the connection, so an unknown one is rejected
// rather than normalized downstream: it would silently subscribe to nothing.
const validateTopics: Validator = (msg) => {
  if (!Array.isArray(msg.topics)) return "topics must be an array";
  for (const topic of msg.topics) {
    if (!isString(topic) || !BROADCAST_TOPICS.includes(topic as BroadcastTopic))
      return `topics must name known broadcast topics (${BROADCAST_TOPICS.join(", ")})`;
  }
  if (msg.digests === undefined) return null;
  if (!Array.isArray(msg.digests)) return "digests must be an array";
  for (const topic of msg.digests) {
    if (
      topic !== "tasks" &&
      topic !== "projects" &&
      topic !== "initiatives" &&
      topic !== "sessions" &&
      topic !== "schedules" &&
      topic !== "watches"
    )
      return "digests currently supports only tasks, projects, initiatives, sessions, schedules and watches";
    if (!msg.topics.includes(topic))
      return "digests must be a subset of topics";
  }
  return null;
};

const validateGetStateItems: Validator = (msg) => {
  if (
    msg.topic !== "tasks" &&
    msg.topic !== "projects" &&
    msg.topic !== "initiatives" &&
    msg.topic !== "sessions" &&
    msg.topic !== "schedules" &&
    msg.topic !== "watches"
  )
    return "topic must be tasks, projects, initiatives, sessions, schedules or watches";
  if (!Array.isArray(msg.ids) || !msg.ids.every(isString))
    return "ids must be an array of strings";
  if (!isString(msg.requestId)) return "requestId must be a string";
  return null;
};

/* ------------------------- Schedules (user writes) -------------------------- */

const SCHEDULE_PATCH_KEYS = new Set([
  "prompt",
  "timing",
  "targetSessionId",
  "newSessionTarget",
  "runtime",
]);
const SCHEDULE_NEW_SESSION_TARGET_KEYS = new Set([
  "agentType",
  "agent",
  "projectId",
  "taskId",
]);

/**
 * A new-session edit's target and runtime, in the shared target validator's
 * own texts: its shape (no kind) and the runtime's, never a kind switch. The
 * retarget-runtime read judges its scope with this same check.
 */
export function scheduleNewSessionPatchError(
  patch: Record<string, unknown>,
): string | null {
  if (
    hasOwn(patch, "targetSessionId") &&
    (hasOwn(patch, "newSessionTarget") || hasOwn(patch, "runtime"))
  )
    return "patch.targetSessionId is not editable";
  if (hasOwn(patch, "runtime")) {
    const runtime = patch.runtime;
    if (!isPlainObject(runtime)) return "patch.runtime must be an object";
    const foreign = Object.keys(runtime).find(
      (key) => !SCHEDULE_RUNTIME_KEYS.has(key),
    );
    if (foreign !== undefined)
      return `patch.runtime.${foreign} is not editable`;
  }
  if (!hasOwn(patch, "newSessionTarget")) {
    if (!hasOwn(patch, "runtime")) return null;
    // The runtime alone, against a definition target: nothing is required.
    return scheduleTargetShapeError({
      kind: "newSession",
      agentType: "assistant",
      agent: "probe",
      projectId: "probe",
      runtime: patch.runtime,
    });
  }
  const target = patch.newSessionTarget;
  if (!isPlainObject(target)) return "patch.newSessionTarget must be an object";
  const foreign = Object.keys(target).find(
    (key) => !SCHEDULE_NEW_SESSION_TARGET_KEYS.has(key),
  );
  if (foreign !== undefined)
    return `patch.newSessionTarget.${foreign} is not editable`;
  return scheduleTargetShapeError({
    ...target,
    kind: "newSession",
    // A persona's runtime is completed from its base on the server.
    agent: target.agent ?? "probe",
    runtime: hasOwn(patch, "runtime") ? patch.runtime : {},
  });
}

/** The keys each timing kind takes from a client: never a zone. */
const SCHEDULE_TIMING_KEYS: Record<string, readonly string[]> = {
  once: ["kind", "date", "time"],
  daily: ["kind", "time", "startsOn", "endsOn"],
  weekdays: ["kind", "time", "startsOn", "endsOn"],
  weekly: ["kind", "days", "time", "startsOn", "endsOn"],
  monthly: ["kind", "day", "time", "startsOn", "endsOn"],
};

/** The fields each kind needs; their values are judged by the timing rules. */
const SCHEDULE_TIMING_REQUIRED: Record<string, FieldSpecMap> = {
  once: { date: STRING, time: STRING },
  daily: { time: STRING },
  weekdays: { time: STRING },
  weekly: { days: STRING_ARRAY, time: STRING },
  monthly: { day: NUMBER, time: STRING },
};

/**
 * A user timing: exactly its kind's keys. The zone is the Schedule's own and
 * never travels, so `timeZone` is refused like any other foreign key.
 */
function scheduleTimingInputError(
  value: unknown,
  path = "patch.timing",
): string | null {
  if (!isPlainObject(value)) return `${path} must be an object`;
  const kind = value.kind;
  if (!isString(kind) || !hasOwn(SCHEDULE_TIMING_KEYS, kind))
    return `${path}.kind must be once, daily, weekdays, weekly or monthly`;
  const allowed = SCHEDULE_TIMING_KEYS[kind]!;
  const foreign = Object.keys(value).find((key) => !allowed.includes(key));
  if (foreign !== undefined)
    return `${path}.${foreign} is not a ${kind} timing field`;
  const required = checkRequiredFields(value, SCHEDULE_TIMING_REQUIRED[kind]!);
  if (required) return `${path}.${required}`;
  const window = checkOptionalFields(value, {
    startsOn: STRING,
    endsOn: STRING,
  });
  return window ? `${path}.${window}` : null;
}

/**
 * Only what the user may edit: a non-empty patch of `prompt`, `timing`,
 * `targetSessionId`, and a new-session Schedule's `newSessionTarget` and
 * `runtime`. Authority (`controlledBy`, `createdBy`, `cardless`), the
 * name, `enabled` and the zone are refused before anything runs.
 */
const validateUpdateSchedule: Validator = (msg) => {
  const patch = msg.patch;
  if (!isPlainObject(patch)) return "patch must be an object";
  const keys = Object.keys(patch);
  if (keys.length === 0) return "patch must change at least one field";
  const foreign = keys.find((key) => !SCHEDULE_PATCH_KEYS.has(key));
  if (foreign !== undefined) return `patch.${foreign} is not editable`;
  if (hasOwn(patch, "prompt") && !isString(patch.prompt))
    return "patch.prompt must be a string";
  if (
    hasOwn(patch, "targetSessionId") &&
    (!isString(patch.targetSessionId) || patch.targetSessionId.length === 0)
  )
    return "patch.targetSessionId must be a non-empty string";
  const newSession = scheduleNewSessionPatchError(patch);
  if (newSession) return newSession;
  if (hasOwn(patch, "timing")) return scheduleTimingInputError(patch.timing);
  return null;
};

const validateSaveTask: Validator = (msg) => {
  if (!isPlainObject(msg.request)) return "request must be an object";
  // A create needs a title; an update may omit it to leave the stored one alone.
  // Other request fields are normalized downstream, so a plain-object guard is
  // sufficient there.
  const hasId = isString(msg.request.id) && msg.request.id.length > 0;
  if (msg.request.title !== undefined && !isString(msg.request.title))
    return "request.title must be a string";
  if (!hasId && !isString(msg.request.title))
    return "request.title is required when creating a task";
  return null;
};

const validatePrompt: Validator = checkAttachments;

const validateQueuePrompt: Validator = (msg) => {
  const required = checkRequiredFields(msg, {
    sessionId: STRING,
    text: STRING,
  });
  if (required) return required;
  const attachments = checkAttachments(msg);
  if (attachments) return attachments;
  if (!hasOwn(msg, "command") || msg.command === undefined) return null;
  if (!isPlainObject(msg.command)) return "command must be an object";
  const command = checkRequiredFields(msg.command, {
    name: STRING,
    rawArgs: STRING,
  });
  return command ? `command.${command}` : null;
};

const validateHarnessSend: Validator = (msg) => {
  if (!isString(msg.id)) return "id is required and must be a string";
  if (!isString(msg.harness)) return "harness is required and must be a string";
  const entry = registeredHarness(msg.harness);
  if (!entry) return "harness is not a known harness";
  if (!isString(msg.agentType))
    return "agentType is required and must be a string";
  if (!isString(msg.text)) return "text is required and must be a string";
  const attachments = checkAttachments(msg);
  if (attachments) return attachments;
  return entry.availability === "unavailable" ? entry.reason : null;
};

const validateNewSession: Validator = (msg) => {
  if (hasOwn(msg, "model") && msg.model !== undefined) {
    const model = msg.model;
    if (!isPlainObject(model)) return "model must be an object";
    if (!isString(model.provider)) return "model.provider must be a string";
    if (!isString(model.id)) return "model.id must be a string";
  }
  const harness = msg.harness;
  return isString(harness) ? (unavailableHarnessReason(harness) ?? null) : null;
};

const validateAssignTaskProjects: Validator = (msg) => {
  if (!Array.isArray(msg.updates))
    return "updates is required and must be an array";
  for (let i = 0; i < msg.updates.length; i += 1) {
    const update = msg.updates[i];
    if (!isPlainObject(update)) return `updates[${i}] must be an object`;
    if (!isString(update.id)) return `updates[${i}].id must be a string`;
    if (update.projectId !== null && !isString(update.projectId))
      return `updates[${i}].projectId must be a string or null`;
  }
  return null;
};

/**
 * The ceiling gate's answer. `raise` is the only choice carrying numbers, and
 * they are the run's new ceilings — the handler floors them at each limit's
 * minimum and refuses to lower, but caps nothing: a raise at the gate is the
 * user's explicit decision, so this guards only the shape it dereferences.
 */
const validateAnswerWorkflowCeiling: Validator = (msg) => {
  const required = checkRequiredFields(msg, {
    runId: STRING,
    choice: STRING,
  });
  if (required) return required;
  const choice = msg.choice;
  if (
    choice !== "raise" &&
    choice !== "deliver" &&
    choice !== "re-evaluate" &&
    choice !== "cancel"
  )
    return "choice";
  if (choice !== "raise") return null;
  if (!isPlainObject(msg.raise)) return "raise";
  if (msg.raise.mode === "set") {
    if (!isPlainObject(msg.raise.ceilings)) return "raise.ceilings";
    const limits = checkRequiredFields(msg.raise.ceilings, {
      maxIterations: NUMBER,
      maxReviewPasses: NUMBER,
    });
    return limits ? `raise.ceilings.${limits}` : null;
  }
  if (msg.raise.mode !== "raise-by") return "raise.mode";
  if (!isPlainObject(msg.raise.amounts)) return "raise.amounts";
  const amounts = checkOptionalFields(msg.raise.amounts, {
    maxIterations: NUMBER,
    maxReviewPasses: NUMBER,
  });
  if (amounts) return `raise.amounts.${amounts}`;
  return typeof msg.raise.amounts.maxIterations === "number" ||
    typeof msg.raise.amounts.maxReviewPasses === "number"
    ? null
    : "raise.amounts";
};

const validateAnswerWorkflowCommitCheck: Validator = (msg) => {
  const required = checkRequiredFields(msg, {
    runId: STRING,
    choice: STRING,
  });
  if (required) return required;
  return msg.choice === "send-to-implementer" || msg.choice === "commit-anyway"
    ? null
    : "choice";
};

// The start handler re-validates semantics (known thinking level, prompt
// override bound); this guards the shape the handler dereferences.
const validateStartWorkflowRun: Validator = (msg) => {
  const required = checkRequiredFields(msg, {
    taskId: STRING,
    requestId: STRING,
    config: OBJECT,
  });
  if (required) return required;
  const startOptional = checkOptionalFields(msg, { baseBranch: STRING });
  if (startOptional) return startOptional;
  if (msg.limits !== undefined) {
    if (!isPlainObject(msg.limits)) return "limits";
    const limits = checkRequiredFields(msg.limits, {
      maxIterations: NUMBER,
      maxReviewPasses: NUMBER,
    });
    if (limits) return `limits.${limits}`;
  }
  const root = msg.config as Record<string, unknown>;
  if (!isPlainObject(root.coordinator))
    return "config.coordinator must be an object";
  const coordinatorError =
    checkRequiredFields(root.coordinator, {
      provider: STRING,
      modelId: STRING,
      thinkingLevel: STRING,
    }) ??
    checkOptionalFields(root.coordinator, {
      credentialProfileId: STRING,
      promptOverride: STRING,
    });
  if (coordinatorError) return `config.coordinator.${coordinatorError}`;
  if (!isPlainObject(root.roles)) return "config.roles must be an object";
  for (const role of ["implementer", "reviewer", "fixer", "verdict"] as const) {
    const candidates = root.roles[role];
    const bounds = WORKFLOW_ROLE_SET_BOUNDS[role];
    if (
      !Array.isArray(candidates) ||
      candidates.length < bounds.min ||
      candidates.length > bounds.max
    )
      return `config.roles.${role} must be an array of ${bounds.min}..${bounds.max} configurations`;
    for (const [index, config] of candidates.entries()) {
      const path = `config.roles.${role}[${index}]`;
      if (!isPlainObject(config)) return `${path} must be an object`;
      const roleError =
        checkRequiredFields(config, {
          provider: STRING,
          modelId: STRING,
          thinkingLevel: STRING,
          family: STRING,
        }) ??
        checkOptionalFields(config, {
          credentialProfileId: STRING,
          promptOverride: STRING,
          notes: STRING,
        });
      if (roleError) return `${path}.${roleError}`;
    }
  }
  const optional = checkOptionalFields(root, {
    earlyPush: BOOLEAN,
    ciTimeoutMs: NUMBER,
    ciPollIntervalMs: NUMBER,
    implementerPromptOverride: STRING,
    reviewerPromptOverride: STRING,
  });
  return optional ? `config.${optional}` : null;
};

const validateCommentTarget = (value: unknown): string | null => {
  if (!isPlainObject(value)) return "target must be an object";
  switch (value.kind) {
    case "worktree":
      if (!isString(value.worktreeId))
        return "target.worktreeId must be a string";
      if (!isString(value.path)) return "target.path must be a string";
      if (value.side !== "old" && value.side !== "new")
        return "target.side must be 'old' or 'new'";
      return isString(value.revision)
        ? null
        : "target.revision must be a string";
    case "session":
      if (!isString(value.sessionId))
        return "target.sessionId must be a string";
      if (!isString(value.entryId)) return "target.entryId must be a string";
      return Number.isInteger(value.blockIndex)
        ? null
        : "target.blockIndex must be an integer";
    default:
      return "target.kind is invalid";
  }
};

const validateGenericAddComment: Validator = (msg) => {
  const targetError = validateCommentTarget(msg.target);
  if (targetError) return targetError;
  if (!isString(msg.body)) return "body is required and must be a string";
  const optional = checkOptionalFields(msg, { requestId: STRING });
  if (optional) return optional;
  if (msg.selectors === undefined) return null;
  const selectors = msg.selectors;
  if (!isPlainObject(selectors)) return "selectors must be an object";
  if (!isPlainObject(selectors.quote))
    return "selectors.quote must be an object";
  if (
    !isString(selectors.quote.exact) ||
    !isString(selectors.quote.prefix) ||
    !isString(selectors.quote.suffix)
  )
    return "selectors.quote fields must be strings";
  if (
    isPlainObject(msg.target) &&
    msg.target.kind === "worktree" &&
    selectors.quote.exact !== "" &&
    !isPlainObject(selectors.position)
  )
    return "selectors.position is required and must be an object";
  if (selectors.position !== undefined) {
    if (!isPlainObject(selectors.position))
      return "selectors.position must be an object";
    const { start, end } = selectors.position;
    if (
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      (start as number) < 0 ||
      (end as number) <= (start as number)
    )
      return "selectors.position must be a positive integer range";
  }
  if (selectors.block !== undefined) {
    if (
      !isPlainObject(selectors.block) ||
      !isString(selectors.block.id) ||
      (selectors.block.endId !== undefined &&
        !isString(selectors.block.endId)) ||
      !Number.isInteger(selectors.block.occurrence) ||
      (selectors.block.occurrence as number) < 1
    )
      return "selectors.block must have an id and positive occurrence";
  }
  return null;
};

const validateAttachComments: Validator = (msg) => {
  if (!isStringArray(msg.threadIds))
    return "threadIds is required and must be a string array";
  if (msg.threadIds.length < 1 || msg.threadIds.length > 20)
    return "threadIds must contain between 1 and 20 ids";
  if (isString(msg.sessionId) && msg.session === undefined) return null;
  const session = msg.session;
  if (!isPlainObject(session)) return "sessionId or session is required";
  if (session.kind === "existing") {
    if (!isString(session.sessionId))
      return "session.sessionId must be a string";
    return checkOptionalFields(session, { additionalPrompt: STRING });
  }
  if (session.kind === "new") {
    const harness = session.harness;
    if (!isString(harness))
      return "session.harness must be 'pi' or 'claude-sdk'";
    const entry = registeredHarness(harness);
    if (!entry) return "session.harness must be 'pi' or 'claude-sdk'";
    const optional = checkOptionalFields(session, {
      agentType: STRING,
      modelProvider: STRING,
      modelId: STRING,
      thinkingLevel: STRING,
      mode: STRING,
      credentialProfileId: STRING,
      requiresEnterprise: BOOLEAN,
      additionalPrompt: STRING,
    });
    if (optional) return optional;
    return (
      checkAttachments(session) ??
      (entry.availability === "unavailable" ? entry.reason : null)
    );
  }
  return "session.kind must be 'existing' or 'new'";
};

/* ------------------------------- the registry ------------------------------- */

// Each entry is bound to its own ClientMessage variant, with no missing or
// extra spec fields. The object only seeds the Map, never an untrusted lookup.
const REGISTRY = defineRegistry({
  prompt: fields(
    { text: STRING },
    {
      attachments: ARRAY,
      attachTaskId: STRING,
      projectId: STRING,
      fileContext: STRING,
      clientRequestId: STRING,
      skill: STRING,
    },
    validatePrompt,
  ),
  runSlashCommand: fields({ name: STRING, rawArgs: STRING }),
  queuePrompt: fields(
    { sessionId: STRING, text: STRING },
    { attachments: ARRAY, command: OBJECT },
    validateQueuePrompt,
  ),
  updateQueuedPrompt: fields({ sessionId: STRING, id: STRING, text: STRING }),
  removeQueuedPrompt: fields({ sessionId: STRING, id: STRING }),
  removeHeldInput: fields({
    sessionId: STRING,
    id: STRING,
    requestId: STRING,
  }),
  moveQueuedPrompt: fields({ sessionId: STRING, id: STRING, toIndex: NUMBER }),
  clearPromptQueue: fields({ sessionId: STRING }),
  sendQueuedPromptNow: fields({ sessionId: STRING, id: STRING }),
  resumePromptQueue: fields({ sessionId: STRING }),
  sendQueuedPeerPromptNow: fields({ sessionId: STRING, id: STRING }),
  withdrawQueuedPeerPrompt: fields({ sessionId: STRING, id: STRING }),
  withdrawPeerRequest: fields({ sessionId: STRING, id: STRING }),
  recoverBackgroundUpdates: fields({
    sessionId: STRING,
    items: BACKGROUND_REFS,
  }),
  dismissBackgroundUpdates: fields({
    sessionId: STRING,
    items: BACKGROUND_REFS,
  }),
  acceptCommitDryRun: fields({ entryId: STRING }),
  respondToQuestion: fields({ response: OBJECT }),
  abort: NONE,
  loadTimelineBlock: fields({
    entryId: STRING,
    blockIndex: NUMBER,
    kind: STRING,
  }),
  setLiveBodySubscriptions: fields(
    { sessionId: STRING, bodies: ARRAY },
    {},
    validateSetLiveBodySubscriptions,
  ),
  loadTimelineRange: fields(
    { sessionId: STRING, beforeSeq: NUMBER },
    { limit: NUMBER },
  ),
  setModel: fields({ provider: STRING, id: STRING }),
  setThinkingLevel: fields({ level: STRING }),
  setSessionMode: fields({ mode: STRING }),
  refreshModels: fields({ requestId: STRING }),
  requestSettings: NONE,
  newSession: fields(
    { agentType: STRING },
    {
      harness: STRING,
      model: OBJECT,
      thinkingLevel: STRING,
      mode: STRING,
      worktreeId: STRING,
    },
    validateNewSession,
  ),
  loadSession: fields({ id: STRING }, { timelineCache: OBJECT }, (msg) => {
    const required = checkRequiredFields(msg, { id: STRING });
    if (required) return required;
    return hasOwn(msg, "timelineCache") && msg.timelineCache !== undefined
      ? validateTimelineCache(msg.timelineCache)
      : null;
  }),
  openPermanentAssistant: fields({}, { timelineCache: OBJECT }, (msg) =>
    hasOwn(msg, "timelineCache") && msg.timelineCache !== undefined
      ? validateTimelineCache(msg.timelineCache)
      : null,
  ),
  releaseSessionView: fields({ sessionId: STRING }),
  loadArchivedSessions: fields({ requestId: STRING }),
  ping: fields({ id: STRING }),
  clientPresence: fields({ visible: BOOLEAN, focused: BOOLEAN }),
  userInteraction: fields({}, {}, (msg) =>
    Object.keys(msg).length === 1 ? null : "Unexpected interaction fields",
  ),
  resolveObjectLinks: fields({ requestId: STRING, uris: STRING_ARRAY }),
  deleteSession: fields({ id: STRING }, { requestId: STRING }),
  archiveSession: fields(
    { id: STRING },
    { archived: BOOLEAN, requestId: STRING },
  ),
  // `throughRevision` is REQUIRED: a settle that states no observed revision
  // would acknowledge whatever the server holds, hiding an outcome the client
  // never rendered.
  settleSession: fields(
    { id: STRING, throughRevision: COUNT },
    {
      settled: BOOLEAN,
      requestId: STRING,
    },
  ),
  // The failure the clicked row showed: its revision is required for the same
  // reason, and an omitted `errorAt` matches only a row with no error record.
  dismissSessionFailure: fields(
    { id: STRING, outcomeRevision: COUNT },
    { errorAt: COUNT, requestId: STRING },
  ),
  // Same rule for a Workflow Run's Settle (Task-677): the observed revision is
  // required, so a stale item cannot acknowledge an outcome it never rendered.
  settleWorkflowRun: fields(
    { runId: STRING, throughRevision: COUNT },
    { requestId: STRING },
  ),
  setInboxPositions: fields(
    { positions: ARRAY },
    { requestId: STRING },
    (msg) => {
      const { positions } = msg;
      if (!Array.isArray(positions) || positions.length === 0)
        return "positions is required and must be a non-empty array";
      if (positions.length > MAX_INBOX_POSITIONS)
        return `positions may carry at most ${MAX_INBOX_POSITIONS} entries`;
      for (const entry of positions as unknown[]) {
        if (!isPlainObject(entry)) return "each position must be an object";
        const missing =
          entry.kind === "session"
            ? checkRequiredFields(entry, { id: STRING, position: NUMBER })
            : entry.kind === "run"
              ? checkRequiredFields(entry, { runId: STRING, position: NUMBER })
              : 'each position\'s kind must be "session" or "run"';
        if (missing) return missing;
      }
      return null;
    },
  ),
  renameSession: fields({ id: STRING, title: STRING }, { requestId: STRING }),
  setCompactionWindow: fields(
    {
      sessionId: STRING,
      tokens: COMPACTION_WINDOW_TOKENS,
    },
    { requestId: STRING },
  ),
  regenerateSessionTitle: fields({ id: STRING }, { guidance: STRING }),
  setSpawnOwnership: fields(
    {
      id: STRING,
      ownership: {
        check: (value: unknown) =>
          value === "taken-over" || value === "coordinator",
        kind: '"taken-over" or "coordinator"',
      },
    },
    { requestId: STRING },
  ),
  acknowledgeMissingWorktree: fields({ id: STRING }),
  forkSession: fields({ id: STRING, entryId: STRING, position: STRING }),
  createDraftSession: fields(
    { agentType: STRING, draftText: STRING },
    { notice: STRING },
  ),
  memoryList: fields({ requestId: STRING }, { filter: OBJECT }),
  memoryGet: fields({ requestId: STRING, id: STRING }),
  memoryMutate: fields({ requestId: STRING, operation: OBJECT }),
  memoryLoads: fields(
    { requestId: STRING, sessionId: STRING },
    { limit: NUMBER },
  ),
  memoryStatus: fields({ requestId: STRING }),
  resolveTimelineAnchor: fields(
    { requestId: STRING, target: OBJECT },
    {},
    validateTimelineAnchorTarget,
  ),
  writeSettings: fields(
    { writes: ARRAY },
    { requestId: STRING },
    validateSettingsWrites,
  ),
  setSettingOverride: fields(
    { paths: STRING_ARRAY, requestId: STRING },
    {},
    validateOverridePaths,
  ),
  clearSettingOverride: fields(
    { paths: STRING_ARRAY, requestId: STRING },
    {},
    validateOverridePaths,
  ),
  replaceGatewaySettings: fields({ requestId: STRING }),
  updateJiraSettings: fields({ patch: OBJECT }, { requestId: STRING }),
  saveAndTestJiraSettings: fields({ patch: OBJECT }, { requestId: STRING }),
  testJiraSettings: NONE,
  updateConfluenceSettings: fields({ patch: OBJECT }, { requestId: STRING }),
  saveAndTestConfluenceSettings: fields(
    { patch: OBJECT },
    { requestId: STRING },
  ),
  testConfluenceSettings: NONE,
  updateTempoSettings: fields({ patch: OBJECT }, { requestId: STRING }),
  saveAndTestTempoSettings: fields({ patch: OBJECT }, { requestId: STRING }),
  testTempoSettings: NONE,
  updateGoogleSettings: fields({ patch: OBJECT }, { requestId: STRING }),
  saveAndTestGoogleSettings: fields({ patch: OBJECT }, GATEWAY_CHECK),
  testGoogleSettings: fields({}, GATEWAY_CHECK),
  updateSlackSettings: fields({ patch: OBJECT }, { requestId: STRING }),
  saveAndTestSlackSettings: fields({ patch: OBJECT }, GATEWAY_CHECK),
  testSlackSettings: fields({}, GATEWAY_CHECK),
  updateBraveSettings: fields({ patch: OBJECT }, { requestId: STRING }),
  saveAndTestBraveSettings: fields({ patch: OBJECT }, GATEWAY_CHECK),
  testBraveSettings: fields({}, GATEWAY_CHECK),
  updateContext7Settings: fields({ patch: OBJECT }, { requestId: STRING }),
  saveAndTestContext7Settings: fields({ patch: OBJECT }, GATEWAY_CHECK),
  testContext7Settings: fields({}, GATEWAY_CHECK),
  updateGithubSettings: fields({ patch: OBJECT }, { requestId: STRING }),
  saveAndTestGithubSettings: fields({ patch: OBJECT }, GATEWAY_CHECK),
  testGithubSettings: fields({}, GATEWAY_CHECK),
  updateForgejoSettings: fields({ patch: OBJECT }, { requestId: STRING }),
  saveAndTestForgejoSettings: fields({ patch: OBJECT }, GATEWAY_CHECK),
  testForgejoSettings: fields({}, GATEWAY_CHECK),
  subscribe: fields({ topics: ARRAY }, { digests: ARRAY }, validateTopics),
  unsubscribe: fields({ topics: ARRAY }, {}, validateTopics),
  stopBackgroundWork: fields({ itemId: STRING, requestId: STRING }),
  stopAllBackgroundWork: fields({ ownerSessionId: STRING, requestId: STRING }),
  refreshUsage: fields({}, { ambient: BOOLEAN }),
  listTasks: fields({ request: OBJECT }),
  getStateItems: fields(
    { topic: STRING, ids: STRING_ARRAY, requestId: STRING },
    {},
    validateGetStateItems,
  ),
  saveTask: fields(
    { request: OBJECT },
    { requestId: STRING },
    validateSaveTask,
  ),
  assignTaskProjects: fields(
    { updates: ARRAY },
    { requestId: STRING },
    validateAssignTaskProjects,
  ),
  listProjects: fields({}, { request: OBJECT }),
  getProject: fields({ id: STRING, requestId: STRING }),
  getInitiative: fields(
    { id: STRING, requestId: STRING },
    { collapsed: COLLAPSED_EPICS },
  ),
  saveProject: fields({ id: STRING, patch: OBJECT }, { requestId: STRING }),
  provisionProjectRepo: fields({ id: STRING }, { requestId: STRING }),
  removeProjectRepo: fields({ id: STRING }, { requestId: STRING }),
  archiveProject: fields({ id: STRING }, { requestId: STRING }),
  deleteProject: fields({ id: STRING }, { requestId: STRING }),
  reorderProjects: fields(
    { orderedIds: STRING_ARRAY },
    { placements: ARRAY, requestId: STRING },
  ),
  archiveTask: fields({ id: STRING }, { archived: BOOLEAN, requestId: STRING }),
  deleteTask: fields({ id: STRING }, { requestId: STRING }),
  getTask: fields({ id: STRING, requestId: STRING }),
  getWatchDetail: fields({ id: STRING, requestId: STRING }, {}, (msg) =>
    WATCH_ID.test(msg.id as string) ? null : "Invalid Watch id",
  ),
  changeWatch: fields({ requestId: STRING, command: OBJECT }, {}, (msg) =>
    watchCommandShape(msg.command as Record<string, unknown>)
      ? null
      : "Invalid Watch command",
  ),
  updateSchedule: fields(
    { id: STRING, patch: OBJECT, requestId: STRING },
    {},
    validateUpdateSchedule,
  ),
  setScheduleEnabled: fields({
    id: STRING,
    enabled: BOOLEAN,
    requestId: STRING,
  }),
  deleteSchedule: fields({ id: STRING, requestId: STRING }),
  setSchedulesPaused: fields({ paused: BOOLEAN, requestId: STRING }),
  getScheduleHistory: fields({ id: STRING, requestId: STRING }),
  listComments: fields({ target: OBJECT }, { requestId: STRING }, (msg) =>
    validateCommentTarget(msg.target),
  ),
  unwatchComments: fields({ target: OBJECT }, {}, (msg) =>
    validateCommentTarget(msg.target),
  ),
  addComment: fields(
    { target: OBJECT, body: STRING },
    { requestId: STRING, selectors: OBJECT },
    validateGenericAddComment,
  ),
  replyComment: fields(
    { threadId: STRING, body: STRING },
    { parentId: STRING, requestId: STRING },
  ),
  resolveComment: fields(
    { threadId: STRING, resolved: BOOLEAN },
    { requestId: STRING },
  ),
  editComment: fields(
    { commentId: STRING, body: STRING },
    { requestId: STRING },
  ),
  deleteComment: fields(
    { threadId: STRING },
    { commentId: STRING, requestId: STRING },
  ),
  attachComments: fields(
    { threadIds: STRING_ARRAY },
    { sessionId: STRING, session: OBJECT, requestId: STRING },
    validateAttachComments,
  ),
  reorderTasks: fields(
    { orderedIds: STRING_ARRAY },
    { placements: ARRAY, requestId: STRING },
  ),
  cancelPostReloadContinuation: NONE,
  harnessSend: fields(
    { id: STRING, harness: STRING, agentType: STRING, text: STRING },
    {
      attachments: ARRAY,
      modelProvider: STRING,
      modelId: STRING,
      thinkingLevel: STRING,
      mode: STRING,
      attachTaskId: STRING,
      projectId: STRING,
      fileContext: STRING,
      worktreeId: STRING,
      createWorktreeInProjectId: STRING,
      agent: STRING,
      compactionWindow: COMPACTION_WINDOW_TOKENS,
      clientRequestId: STRING,
      requiresEnterprise: BOOLEAN,
      credentialProfileId: STRING,
    },
    validateHarnessSend,
  ),
  resolveApproval: fields(
    { approvalId: STRING, decision: STRING },
    { edits: OBJECT, forSession: BOOLEAN, grantInheritable: BOOLEAN },
    validateResolveApproval,
  ),
  revokeApprovalGrant: fields({ sessionId: STRING, key: STRING }),
  setSessionRequiresEnterprise: fields({ sessionId: STRING }),
  listSessionAccountMoveTargets: fields({
    sessionId: STRING,
    requestId: STRING,
  }),
  estimateSessionHandoff: fields({
    sessionId: STRING,
    requestId: STRING,
  }),
  setPendingRuntime: fields(
    { sessionId: STRING, requestId: STRING },
    {
      model: RUNTIME_MODEL,
      thinkingLevel: THINKING_LEVEL,
      account: RUNTIME_ACCOUNT,
    },
    (msg) =>
      msg.model === undefined &&
      msg.thinkingLevel === undefined &&
      msg.account === undefined
        ? "setPendingRuntime needs a model, thinkingLevel or account"
        : null,
  ),
  clearPendingRuntime: fields({ sessionId: STRING, requestId: STRING }),
  continueOnModel: fields({
    sessionId: STRING,
    requestId: STRING,
    failureAt: NUMBER,
    model: RUNTIME_MODEL,
  }),
  setSessionPeerTurnCap: fields({
    sessionId: STRING,
    cap: {
      check: (value) => value === null || isSessionPeerTurnCap(value),
      kind: "an integer from 1 to 16, or null",
    },
  }),
  grantApprovalForSession: fields(
    { sessionId: STRING, key: STRING },
    { inheritable: BOOLEAN },
  ),
  setApprovalGrantScope: fields({
    sessionId: STRING,
    keys: GRANT_KEYS,
    inheritable: BOOLEAN,
  }),
  resolvePullRequestCardTask: fields({
    cardId: STRING,
    taskId: {
      check: (value) => value === null || isString(value),
      kind: "a string or null",
    },
  }),
  pullRequestCardAction: fields(
    { cardId: STRING, action: STRING },
    {
      mergeMethod: STRING,
      deleteBranch: BOOLEAN,
      baseBranch: STRING,
      requestId: STRING,
    },
    (msg) => {
      if (!hasOwn(msg, "cardId") || !isString(msg.cardId))
        return "cardId is required and must be a string";
      if (
        !isString(msg.action) ||
        !(PULL_REQUEST_CARD_ACTIONS as readonly string[]).includes(msg.action)
      )
        return `action must be one of ${PULL_REQUEST_CARD_ACTIONS.join(", ")}`;
      // The method is a per-merge decision, so it is required exactly for `merge`
      // rather than defaulted here: no surface may merge with a method the user
      // did not pick.
      if (msg.action === "merge") {
        if (
          !isString(msg.mergeMethod) ||
          !(PULL_REQUEST_MERGE_METHODS as readonly string[]).includes(
            msg.mergeMethod,
          )
        )
          return `mergeMethod must be one of ${PULL_REQUEST_MERGE_METHODS.join(", ")} for a merge`;
        if (!isString(msg.baseBranch) || !msg.baseBranch)
          return "baseBranch is required for a merge";
      } else if (hasOwn(msg, "mergeMethod") && !isString(msg.mergeMethod)) {
        return "mergeMethod must be a string";
      }
      if (hasOwn(msg, "baseBranch") && !isString(msg.baseBranch))
        return "baseBranch must be a string";
      // Keeping the remote branch is an explicit opt-out, so only a real boolean
      // is accepted: a truthy string must never read as "delete it".
      if (hasOwn(msg, "deleteBranch") && typeof msg.deleteBranch !== "boolean")
        return "deleteBranch must be a boolean";
      if (hasOwn(msg, "requestId") && !isString(msg.requestId))
        return "requestId must be a string";
      return null;
    },
  ),
  listWorktrees: fields({}, { projectId: STRING }),
  proposeWorktreeName: fields(
    { projectId: STRING, requestId: STRING },
    { taskId: STRING, context: STRING },
  ),
  createWorktree: fields(
    { projectId: STRING, name: STRING },
    { taskId: STRING, sessionId: STRING },
  ),
  startWorkflowRun: fields(
    { taskId: STRING, requestId: STRING, config: OBJECT },
    { baseBranch: STRING, limits: OBJECT },
    validateStartWorkflowRun,
  ),
  answerWorkflowCeiling: fields(
    { runId: STRING, choice: STRING },
    { raise: OBJECT },
    validateAnswerWorkflowCeiling,
  ),
  answerWorkflowCommitCheck: fields(
    { runId: STRING, choice: STRING },
    {},
    validateAnswerWorkflowCommitCheck,
  ),
  pauseWorkflowRun: fields({ runId: STRING }, { reason: STRING }),
  resumeWorkflowRun: fields({ runId: STRING }),
  cancelWorkflowRun: fields({ runId: STRING }),
  deleteWorkflowRun: fields({
    runId: STRING,
    deleteWorktree: BOOLEAN,
    archiveSessions: BOOLEAN,
  }),
  retryWorkflowRun: fields({ runId: STRING }),
  rebaseAndReviewWorkflowRun: fields({ runId: STRING }),
  // Same rule as `pullRequestCardAction`: this IS that merge, reached from the
  // run, so the method stays a per-merge decision the click has to carry and
  // keeping the remote branch stays an explicit boolean opt-out.
  mergeWorkflowRun: fields(
    { runId: STRING, mergeMethod: STRING },
    { deleteBranch: BOOLEAN, requestId: STRING },
    (msg) => {
      if (!hasOwn(msg, "runId") || !isString(msg.runId))
        return "runId is required and must be a string";
      if (
        !isString(msg.mergeMethod) ||
        !(PULL_REQUEST_MERGE_METHODS as readonly string[]).includes(
          msg.mergeMethod,
        )
      )
        return `mergeMethod must be one of ${PULL_REQUEST_MERGE_METHODS.join(", ")}`;
      if (hasOwn(msg, "deleteBranch") && typeof msg.deleteBranch !== "boolean")
        return "deleteBranch must be a boolean";
      if (hasOwn(msg, "requestId") && !isString(msg.requestId))
        return "requestId must be a string";
      return null;
    },
  ),
  cleanUpWorkflowRun: fields({ runId: STRING }, { requestId: STRING }),
  watchWorktree: fields({ worktreeId: STRING }),
  unwatchWorktree: fields({ worktreeId: STRING }),
  mergeWorktree: fields({ worktreeId: STRING }, { strategy: STRING }),
});

// Look up validators through a Map (clean lookup semantics, no prototype chain),
// so a spoofed `raw.type` of "__proto__"/"constructor"/"toString" cannot resolve
// to an inherited member and bypass validation.
const VALIDATORS = new Map<ClientMessage["type"], Validator>(
  (Object.entries(REGISTRY) as Array<[ClientMessage["type"], MessageSpec]>).map(
    ([type, spec]) => [type, compileValidator(spec)],
  ),
);

export type ValidateClientMessageResult =
  | { ok: true; msg: ClientMessage }
  | { ok: false; type: string; reason: string };

/**
 * Validate a parsed inbound WS payload against the per-type registry. On success
 * the payload is returned narrowed to {@link ClientMessage}; on failure the
 * offending message type and a structured reason are returned for a rejection.
 */
export function validateClientMessage(
  raw: unknown,
): ValidateClientMessageResult {
  if (!isPlainObject(raw))
    return { ok: false, type: "unknown", reason: "message must be an object" };
  const type = raw.type;
  if (!isString(type))
    return { ok: false, type: "unknown", reason: "missing string `type`" };
  const validator = VALIDATORS.get(type as ClientMessage["type"]);
  if (!validator) return { ok: false, type, reason: "unknown message type" };
  const reason = validator(raw);
  if (reason) return { ok: false, type, reason };
  return { ok: true, msg: raw as ClientMessage };
}
