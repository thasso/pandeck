/**
 * The gateway's own browser page and its API (Task-1402, `docs/workers.md`
 * "The gateway's sign-in and UI"). The edge serves both from one origin; the
 * page reaches the API with its session cookie only, never a Pandeck token.
 * Import-free: the edge's `gatewayWeb/` and the page's entry both load it.
 */

/** `GET /api/me`: the signed-in user. The id comes only from the session. */
export interface GatewayUiMe {
  userId: string;
  email: string;
  label: string;
  /** The page config has a `pandeck` section: the page offers Open Pandeck. */
  pandeck?: true;
}

/** Every refusal body of the page's API, a fixed code and nothing else. */
export interface GatewayUiError {
  error:
    | "signed_out"
    | "forbidden"
    | "unavailable"
    | "unknown_account"
    | "unknown_login"
    | "login_unavailable"
    | "bad_request"
    | "unknown_client"
    | "limit_reached"
    | "integration_invalid"
    | "integration_rejected"
    | "integration_unreachable"
    | "vault_locked"
    | "vault_unavailable"
    | "tools_unavailable"
    | "integration_busy"
    | "integration_sign_in_required"
    | "integration_site_missing"
    | "integration_site_ambiguous"
    | "integration_not_configured"
    | "integration_team_mismatch"
    | "integration_account_mismatch"
    | "integration_denied"
    | "github_pat_other_user"
    | "github_identity_unproven"
    | "vault_unsealed"
    | "unknown_request"
    | "rate_limited"
    | "unknown_tool"
    | "unavailable_channel"
    | "unknown_grant"
    | "session_changed"
    | "compat_invalid_url"
    | "compat_invalid_key"
    | "compat_stale"
    | "coder_not_configured"
    | "coder_forbidden"
    // Model discovery's (Task-1617 PR2).
    | "compat_unreachable"
    | "compat_tls"
    | "compat_rejected"
    | "compat_not_found"
    | "compat_failed"
    | "compat_timeout"
    | "compat_invalid_models"
    | "compat_credential_echo"
    | "compat_key_missing"
    | GatewayUiPandeckRefusal;
}

/**
 * Why Open Pandeck did not answer a workspace: no Coder user has the signed-in
 * email, two of the user's workspaces match, a workspace of the configured name
 * is not one of them, a create or start was refused, the workspace may not be
 * started here (dormant, an update it would force), deletion is queued, a stop
 * or cancellation is in progress, a canceled build needs a stop first, a poll
 * found it stopped or deleted, its build failed, the app is missing, Coder
 * refused the gateway, or Coder did not answer.
 */
export type GatewayUiPandeckRefusal =
  | "pandeck_no_account"
  | "pandeck_ambiguous"
  | "pandeck_name_taken"
  | "pandeck_failed"
  | "pandeck_not_startable"
  | "pandeck_stopping"
  | "pandeck_deleting"
  | "pandeck_needs_stop"
  | "pandeck_stopped"
  | "pandeck_build_failed"
  | "pandeck_app_missing"
  | "pandeck_denied"
  | "pandeck_unreachable";

/** Only a click may write. Polls stay on the workspace returned by that click. */
export type GatewayUiPandeckStep =
  { poll: false } | { poll: true; workspaceId: string };

/** The gateway only compares the displayed user to the session. */
export type GatewayUiPandeckOpenRequest = GatewayUiPandeckStep & {
  userId: string;
};

/**
 * `POST /api/pandeck/open`, only where the page config has a `pandeck`
 * section (404 otherwise): the signed-in user's Pandeck workspace in Coder,
 * found, started or created. `url` only when `ready`: the app link Coder
 * answers for that workspace.
 */
export type GatewayUiPandeck = {
  workspaceId: string;
  workspaceName: string;
} & ({ state: "preparing" } | { state: "ready"; url: string });

/** A login account's provider, and the kind of login a start begins. */
export type GatewayUiProvider = "claude" | "openai-codex";

/** A Claude or Codex account, as `GET /api/accounts` lists it. */
export interface GatewayUiLoginAccount {
  id: string;
  provider: GatewayUiProvider;
  name: string;
  /** Its first login has not succeeded, or renewal found it logged out. */
  needsLogin: boolean;
}

/** One discovered model of a compatible account, as the page shows it. */
export interface GatewayUiCompatModel {
  id: string;
  name: string;
  contextWindow: number;
}

/**
 * A compatible account's endpoint as the page sees it (Task-1617): whether a
 * key is stored, never the key. `thinkingFormat` is the edge's to check; the
 * page shows what it gets.
 */
export interface GatewayUiCompatEndpoint {
  /** Empty until one is saved. */
  baseUrl: string;
  apiKeyConfigured: boolean;
  thinkingFormat: string;
  models: GatewayUiCompatModel[];
  /** Bumped by every accepted save. */
  revision: number;
}

/** An edge-owned OpenAI-compatible account (Task-1610, Task-1617). */
export interface GatewayUiCompatAccount {
  id: string;
  provider: "openai-compatible";
  name: string;
  endpoint: GatewayUiCompatEndpoint;
}

/** One of the signed-in user's accounts, told apart by `provider`. */
export type GatewayUiAccount = GatewayUiLoginAccount | GatewayUiCompatAccount;

export interface GatewayUiAccounts {
  accounts: GatewayUiAccount[];
}

/**
 * `POST /api/accounts/compat/save` (Task-1617): without `accountId` a create
 * named `name`, with it an edit of that account's base URL, key and thinking
 * format; `clearApiKey` drops a stored key. The edge applies Pandeck's edit
 * rules and answers `GatewayUiCompatSave`. The key is never answered.
 */
export interface GatewayUiCompatSaveRequest {
  accountId?: string;
  name?: string;
  baseUrl?: string;
  apiKey?: string;
  clearApiKey?: boolean;
  thinkingFormat?: string;
}

/** What a compatible save answers: the account it created or edited. */
export interface GatewayUiCompatSave {
  accountId: string;
}

/**
 * `POST /api/accounts/compat/test` (Task-1617 PR2), "Discover models": the
 * edge calls the account's `GET <baseUrl>/models` with its stored key and
 * saves a valid, credential-checked list for the revision it read. Success
 * shows the endpoint answered, not that a chat works.
 */
export interface GatewayUiCompatTestRequest {
  accountId: string;
}

/** What a discovery answers: how many models it saved. */
export interface GatewayUiCompatTest {
  models: number;
}

/**
 * `POST /api/logins/start`: a login for the user's account `accountId`, or,
 * without it, for a new account named `name` (the provider's name if empty).
 */
export interface GatewayUiLoginStartRequest {
  kind: GatewayUiProvider;
  accountId?: string;
  name?: string;
}

/** What a start answers: the login to read, and its account. */
export interface GatewayUiLoginStart {
  loginId: string;
  accountId: string;
}

export type GatewayUiLoginState = "running" | "ready" | "error" | "cancelled";

/**
 * Why a login ended other than ready, a fixed code the page turns into its
 * own text: the login failed, ran past its deadline, was started again from
 * elsewhere, could not run now, or its session ended. Never provider text.
 */
export const GATEWAY_UI_LOGIN_REASONS = [
  "failed",
  "timed_out",
  "superseded",
  "unavailable",
  "session_ended",
] as const;
export type GatewayUiLoginReason = (typeof GATEWAY_UI_LOGIN_REASONS)[number];

/**
 * `GET /api/logins/read?login=<id>&cursor=<n>`: the login's state, its
 * output from `cursor` on and the cursor to read from next. A ChatGPT login's
 * `device` appears once both its link and code are known.
 */
export interface GatewayUiLogin {
  state: GatewayUiLoginState;
  reason?: GatewayUiLoginReason;
  output: string;
  cursor: number;
  device?: { verificationUri: string; userCode: string };
}

/**
 * Why a sign-in did not create a session, as `/?signin=<code>` after the
 * callback: the account is not admitted, the sign-in took too long or was not
 * started in this browser, the provider exchange or the ID token failed, or
 * the gateway holds too many sign-ins or sessions.
 */
export const GATEWAY_UI_SIGNIN_CODES = [
  "denied",
  "expired",
  "failed",
  "busy",
] as const;
export type GatewayUiSigninCode = (typeof GATEWAY_UI_SIGNIN_CODES)[number];

/**
 * Why a stored Atlassian credential cannot be used now; `rejected` is
 * Atlassian refusing the vault's refresh of an OAuth record.
 */
export const GATEWAY_UI_ATLASSIAN_PROBLEMS = [
  "vault_locked",
  "vault_unavailable",
  "invalid",
  "rejected",
] as const;
export type GatewayUiAtlassianProblem =
  (typeof GATEWAY_UI_ATLASSIAN_PROBLEMS)[number];

/**
 * How an Atlassian credential was made: an API token, or "Sign in with
 * Atlassian" (OAuth 2.0 3LO, Task-1411).
 */
export type GatewayUiAtlassianKind = "token" | "oauth";

/**
 * `GET /api/integrations/atlassian` and what a set answers: whether the
 * user's Atlassian credential is stored, with its kind, site and email. Never
 * a token, which the edge does not answer.
 */
export interface GatewayUiAtlassian {
  connected: boolean;
  /** Whenever a record was read, and `oauth` on `problem: "rejected"`. */
  kind?: GatewayUiAtlassianKind;
  /**
   * How a new connection is made on this gateway: `oauth` where it has an
   * Atlassian OAuth client (a set is then refused
   * `integration_sign_in_required`), else `token`.
   */
  connectWith: GatewayUiAtlassianKind;
  site?: string;
  email?: string;
  /** Atlassian's name for the account, from the check a set ran. */
  displayName?: string;
  problem?: GatewayUiAtlassianProblem;
  /**
   * What the deployment fixes ahead of time: its Atlassian site, and the
   * signed-in email when the deployment binds the credential to it. A set
   * uses these whatever the request says; the page shows no field for them.
   */
  preset?: GatewayUiAtlassianPreset;
}

export interface GatewayUiAtlassianPreset {
  site?: string;
  email?: string;
}

/** `POST /api/integrations/atlassian/set`: checked, then stored. */
export interface GatewayUiAtlassianSetRequest {
  site: string;
  email: string;
  token: string;
}

/**
 * `POST /api/integrations/atlassian/connect`: where the browser goes to sign
 * in with Atlassian. The URL carries this start's state, and only it does.
 */
export interface GatewayUiAtlassianConnectStart {
  authorizeUrl: string;
}

/** Atlassian's authorization endpoint, the only place a start sends to. */
export const ATLASSIAN_AUTHORIZE_URL = "https://auth.atlassian.com/authorize";

/**
 * Why "Sign in with Atlassian" did not connect, as `/?atlassian=<code>` after
 * `/auth/atlassian/callback` (a success goes to `/` with no code). The page
 * shows only these and ignores any other value.
 */
export const GATEWAY_UI_ATLASSIAN_CONNECT_CODES = [
  "rejected",
  "unreachable",
  "site_missing",
  "site_ambiguous",
  "not_configured",
  "vault_locked",
  "vault_unavailable",
  "busy",
  "tools_unavailable",
  "signed_out",
  "expired",
  "failed",
  "denied",
] as const;
export type GatewayUiAtlassianConnectCode =
  (typeof GATEWAY_UI_ATLASSIAN_CONNECT_CODES)[number];

/**
 * Why a stored Slack record cannot be used now; `rejected` is Slack refusing
 * the vault's refresh (Task-1453).
 */
export const GATEWAY_UI_SLACK_PROBLEMS = [
  "vault_locked",
  "vault_unavailable",
  "invalid",
  "rejected",
] as const;
export type GatewayUiSlackProblem = (typeof GATEWAY_UI_SLACK_PROBLEMS)[number];

/**
 * `GET /api/integrations/slack`: whether this gateway offers Slack (its UI
 * config names `slack.clientId` for "Sign in with Slack", or turns
 * `slack.userTokens` on) and whether the user's Slack record is stored, with
 * the workspace's name when it passes `isGatewayUiDisplayText`. `paste`
 * (Task-1620) means the page offers the "Slack user token" form instead of
 * the sign-in: the user pastes their own token, `POST
 * /api/integrations/slack/token`. Never a token.
 */
export interface GatewayUiSlack {
  offered: boolean;
  paste?: true;
  connected: boolean;
  teamName?: string;
  problem?: GatewayUiSlackProblem;
}

/**
 * `POST /api/integrations/slack/token` (Task-1620): exactly the pasted
 * token, at most `GATEWAY_UI_SLACK_TOKEN_MAX_CHARS`; the edge checks its
 * shape (`xoxp-` only) and asks Slack whose it is.
 */
export interface GatewayUiSlackTokenSetRequest {
  token: string;
}

/** Above the edge's longest accepted Slack user token (255). */
export const GATEWAY_UI_SLACK_TOKEN_MAX_CHARS = 300;

/**
 * `POST /api/integrations/slack/connect`: where the browser goes to sign in
 * with Slack. The URL carries this start's state, and only it does.
 */
export interface GatewayUiSlackConnectStart {
  authorizeUrl: string;
}

/** Slack's authorization endpoint, the only place a start sends to. */
export const SLACK_AUTHORIZE_URL = "https://slack.com/oauth/v2/authorize";

/**
 * Why "Sign in with Slack" did not connect, as `/?slack=<code>` after
 * `/auth/slack/callback` (a success goes to `/` with no code). The page shows
 * only these and ignores any other value.
 */
export const GATEWAY_UI_SLACK_CONNECT_CODES = [
  "rejected",
  "unreachable",
  "team_mismatch",
  "not_configured",
  "vault_locked",
  "vault_unavailable",
  "busy",
  "tools_unavailable",
  "signed_out",
  "expired",
  "failed",
  "denied",
] as const;
export type GatewayUiSlackConnectCode =
  (typeof GATEWAY_UI_SLACK_CONNECT_CODES)[number];

/**
 * Why a stored GitHub record cannot be used now; `rejected` is GitHub
 * refusing the vault's refresh (Task-1445).
 */
export const GATEWAY_UI_GITHUB_PROBLEMS = [
  "vault_locked",
  "vault_unavailable",
  "invalid",
  "rejected",
] as const;
export type GatewayUiGithubProblem =
  (typeof GATEWAY_UI_GITHUB_PROBLEMS)[number];

/**
 * `GET /api/integrations/github`: whether this gateway offers "Connect
 * GitHub" (its UI config names `github.clientId`) and whether the user's
 * GitHub record is stored, with the GitHub login when it passes
 * `isGatewayUiGithubLogin`. Never a token.
 */
export interface GatewayUiGithub {
  offered: boolean;
  connected: boolean;
  login?: string;
  problem?: GatewayUiGithubProblem;
  /**
   * The user's stored personal access token belongs to another GitHub
   * account than this connection, so it is not used (Task-1566).
   */
  patProblem?: "other_user";
}

/**
 * Why a stored GitHub personal access token is not used now (Task-1566):
 * GitHub refused it (`rejected`, only a check finds this), it belongs to
 * another GitHub account than the user's connection (`other_user`), or the
 * connection exists but cannot prove its account until it is reconnected
 * (`identity_unproven`).
 */
export const GATEWAY_UI_GITHUB_PAT_PROBLEMS = [
  "rejected",
  "other_user",
  "identity_unproven",
] as const;
export type GatewayUiGithubPatProblem =
  (typeof GATEWAY_UI_GITHUB_PAT_PROBLEMS)[number];

/** GitHub's two personal access token formats. */
export const GATEWAY_UI_GITHUB_PAT_KINDS = ["classic", "fine-grained"] as const;
export type GatewayUiGithubPatKind =
  (typeof GATEWAY_UI_GITHUB_PAT_KINDS)[number];

/**
 * `GET /api/integrations/github-pat` (and the answer to its `set` and
 * `check`), only where the gateway's `githubPersonalTokens` switch is on
 * (404 otherwise): whether the user stored a personal access token, its
 * owner's login, kind, when it was added (epoch milliseconds) and why it is
 * not used now. Never the token.
 */
export interface GatewayUiGithubPat {
  configured: boolean;
  login?: string;
  tokenKind?: GatewayUiGithubPatKind;
  addedAt?: number;
  problem?: GatewayUiGithubPatProblem;
}

/**
 * `POST /api/integrations/github-pat/set`: exactly the token, at most
 * `GATEWAY_UI_GITHUB_PAT_MAX_CHARS`; the server checks its shape.
 */
export interface GatewayUiGithubPatSetRequest {
  token: string;
}

/** Above GitHub's longest personal access token (255). */
export const GATEWAY_UI_GITHUB_PAT_MAX_CHARS = 300;

/**
 * Why a stored Forgejo token is not used now (Task-1607): Forgejo refused
 * it (`rejected`, only a check finds this), or the record no longer fits
 * the gateway's configured instance (`reconnect`: the operator changed the
 * instance, or the record does not decode).
 */
export const GATEWAY_UI_FORGEJO_PROBLEMS = ["rejected", "reconnect"] as const;
export type GatewayUiForgejoProblem =
  (typeof GATEWAY_UI_FORGEJO_PROBLEMS)[number];

/**
 * `GET /api/integrations/forgejo` (and the answer to its `set` and `check`),
 * only where the gateway's page config names a Forgejo instance (404
 * otherwise): the instance, whether the user stored an access token for
 * it, its owner's login, when it was added (epoch milliseconds) and why it
 * is not used now. Never the token.
 */
export interface GatewayUiForgejo {
  /** The configured instance, `https://host[:port][/path]`. */
  baseUrl: string;
  configured: boolean;
  login?: string;
  addedAt?: number;
  problem?: GatewayUiForgejoProblem;
}

/**
 * `POST /api/integrations/forgejo/set`: exactly the token, at most
 * `GATEWAY_UI_FORGEJO_TOKEN_MAX_CHARS`; the server checks its shape.
 */
export interface GatewayUiForgejoSetRequest {
  token: string;
}

/** Only the state of the authenticated user's Coder connection, never its token. */
export type GatewayUiCoderConnection =
  | { configured: false }
  | { configured: true; username: string; problem?: "rejected" }
  | { configured: true; problem: "reconnect" };

export type CoderWorkspaceStatus =
  | "pending"
  | "starting"
  | "running"
  | "stopping"
  | "stopped"
  | "failed"
  | "canceling"
  | "canceled"
  | "deleting"
  | "deleted";
export type CoderVersionRef = { id: string; name: string };
export type CoderParameterLabel = { name: string; displayName: string };
export type CoderAddedParameter = CoderParameterLabel & {
  value: string | null;
  masked: boolean;
};
export type CoderParameterChange = CoderParameterLabel & {
  from: string | null;
  to: string;
};
export type CoderChoice = { name: string; value: string };

type CoderBinding = {
  v: 1;
  deploymentUrl: string;
  coderUserId: string;
  coderUsername: string;
};
type CoderTarget = {
  workspaceId: string;
  workspaceName: string;
  latestBuildId: string;
  status: CoderWorkspaceStatus;
};

/** The exact prepared payload; apply sends it back without display fields or edits. */
export type CoderProposal = CoderBinding &
  (
    | {
        operation: "create";
        impact: "create_start";
        name: string;
        templateId: string;
        templateName: string;
        versionId: string;
        versionName: string;
        presetId: string | null;
        presetName: string | null;
        choices: CoderChoice[];
        effective: (CoderAddedParameter & {
          source: "choice" | "preset" | "default";
        })[];
      }
    | (CoderTarget & {
        operation: "configure";
        impact: "restart_active" | "start_version";
        templateId: string;
        status: "running" | "stopped";
        fromVersion: CoderVersionRef;
        toVersion: CoderVersionRef;
        activeVersionId: string;
        changes: CoderParameterChange[];
        added: CoderAddedParameter[];
        removed: CoderParameterLabel[];
      })
    | (CoderTarget & { operation: "stop"; impact: "stop" })
    | (CoderTarget & {
        operation: "delete";
        impact: "delete";
        templateName: string;
      })
  );

export type CoderChoices = Record<string, string>;
export type CoderPrepare =
  | {
      operation: "create";
      name: string;
      versionId: string;
      presetId?: string;
      choices: CoderChoices;
    }
  | {
      operation: "configure";
      workspaceId: string;
      versionId?: string;
      changes: CoderChoices;
    }
  | { operation: "stop" | "delete"; workspaceId: string };

export type CoderBuild = {
  id: string;
  number: number;
  status: CoderWorkspaceStatus;
  transition: "start" | "stop" | "delete";
};
export type CoderWorkspace = {
  id: string;
  name: string;
  templateId: string;
  templateName: string;
  templateDisplayName: string;
  outdated: boolean;
  dormant: boolean;
  automaticUpdates: "always" | "never";
  requireActiveVersion: boolean;
  latestBuild: CoderBuild & {
    versionId: string;
    versionName: string;
    createdAt: string;
    deadline?: string;
    maxDeadline?: string;
  };
};
export type CoderTemplate = {
  id: string;
  name: string;
  displayName: string;
  description: string;
  activeVersionId: string;
  requireActiveVersion: boolean;
  deprecated: boolean;
};
export type CoderVersion = CoderVersionRef & {
  createdAt: string;
  active: boolean;
};
export type CoderPreset = {
  id: string;
  name: string;
  description: string;
  default: boolean;
  values: ({ name: string } & ({ value: string } | { masked: true }))[];
};
export type CoderParameter = CoderParameterLabel & {
  description: string;
  type: "string" | "number" | "bool" | "list(string)";
  formType:
    | ""
    | "radio"
    | "slider"
    | "input"
    | "dropdown"
    | "checkbox"
    | "switch"
    | "multi-select"
    | "tag-select"
    | "textarea";
  mutable: boolean;
  required: boolean;
  ephemeral: boolean;
  masked: boolean;
  order: number;
  options: { name: string; description: string; value: string }[];
  validation: {
    min?: number;
    max?: number;
    monotonic?: "increasing" | "decreasing";
    regex?: string;
  };
  value?: string;
  default?: string;
};
type CoderDiagnostic = {
  severity: "warning" | "error";
  code?: string;
  parameter?: string;
};
export type CoderForm = {
  parameters: CoderParameter[];
  diagnostics: CoderDiagnostic[];
};
type CoderConfigProblem =
  | "coder_previous_invalid"
  | "coder_form_error"
  | "coder_immutable"
  | "coder_monotonic"
  | "coder_unsupported_parameter";
export type CoderConfig = CoderForm & {
  status: "running" | "stopped";
  fromVersion: CoderVersionRef;
  toVersion: CoderVersionRef;
  activeVersionId: string;
  problems: { code: CoderConfigProblem; parameter?: string }[];
  added: CoderAddedParameter[];
  removed: CoderParameterLabel[];
};

export type CoderFailureCode =
  | CoderConfigProblem
  | "invalid_params"
  | "coder_not_configured"
  | "coder_not_connected"
  | "coder_reconnect"
  | "vault_locked"
  | "vault_unavailable"
  | "integration_rejected"
  | "coder_forbidden"
  | "coder_gone"
  | "coder_conflict"
  | "coder_refused"
  | "coder_unavailable"
  | "coder_unexpected"
  | "coder_not_owner"
  | "coder_busy"
  | "coder_changed"
  | "coder_name_taken"
  | "coder_not_stopped"
  | "coder_start_needs_stop"
  | "coder_start_would_update"
  | "coder_not_running"
  | "coder_extend_limit"
  | "coder_not_configurable"
  | "coder_not_stoppable"
  | "coder_not_deletable"
  | "coder_stop_first"
  | "coder_requires_active"
  | "coder_no_change";
export type CoderEffects = "none" | "possible";
export type CoderQueued = {
  outcome: "queued";
  workspaceId: string;
  workspaceName: string;
  build: CoderBuild;
};
export type CoderExtended = {
  outcome: "extended";
  workspaceId: string;
  workspaceName: string;
  deadline: string;
};
export interface CoderAnswers {
  list: { workspaces: CoderWorkspace[]; truncated: boolean };
  get: { workspace: CoderWorkspace };
  templates: { templates: CoderTemplate[] };
  versions: { versions: CoderVersion[] };
  presets: { presets: CoderPreset[] };
  form: CoderForm;
  config: CoderConfig;
  start: CoderQueued;
  extend: CoderExtended;
  prepare: { proposal: CoderProposal };
  apply: CoderQueued & {
    operation: CoderProposal["operation"];
    impact: CoderProposal["impact"];
  };
}
export type CoderAnswer<Op extends keyof CoderAnswers = keyof CoderAnswers> =
  | { [K in Op]: { ok: true; op: K } & CoderAnswers[K] }[Op]
  | { ok: false; code: CoderFailureCode; effects?: CoderEffects }
  | ({ ok: false; code: "coder_form_error" } & CoderForm);

/** Rebuild the Coder status rather than forwarding fields from its port. */
export function decodeGatewayUiCoderConnection(
  value: unknown,
): GatewayUiCoderConnection | undefined {
  if (!isRecord(value)) return undefined;
  if (value.configured === false) return { configured: false };
  if (value.configured !== true) return undefined;
  if (value.problem === "reconnect")
    return { configured: true, problem: "reconnect" };
  if (
    typeof value.username !== "string" ||
    !/^[a-zA-Z0-9_-]{1,64}(?![\s\S])/.test(value.username) ||
    (value.problem !== undefined && value.problem !== "rejected")
  )
    return undefined;
  return value.problem === "rejected"
    ? { configured: true, username: value.username, problem: value.problem }
    : { configured: true, username: value.username };
}

/** Above the edge's longest accepted Forgejo token (255). */
export const GATEWAY_UI_FORGEJO_TOKEN_MAX_CHARS = 300;

/**
 * Why a stored Context7 or Brave Search API key (Task-1609) or Tempo API
 * token (Task-1608) is not used now: the service refused it (`rejected`, only a check finds
 * this), or the record does not decode (`reconnect`).
 */
export const GATEWAY_UI_API_KEY_PROBLEMS = ["rejected", "reconnect"] as const;
export type GatewayUiApiKeyProblem =
  (typeof GATEWAY_UI_API_KEY_PROBLEMS)[number];

/**
 * `GET /api/integrations/context7`, `/api/integrations/brave` and
 * `/api/integrations/tempo` (and the answer to their `set` and `check`), only where the gateway's switch for
 * that service is on (404 otherwise): whether the user stored an API key,
 * when it was added (epoch milliseconds) and why it is not used now. Never
 * the key.
 */
export interface GatewayUiApiKey {
  configured: boolean;
  addedAt?: number;
  problem?: GatewayUiApiKeyProblem;
}

/**
 * `POST /api/integrations/context7/set`, `/brave/set` or `/tempo/set`:
 * exactly the key,
 * at most `GATEWAY_UI_API_KEY_MAX_CHARS`; the server checks its shape.
 */
export interface GatewayUiApiKeySetRequest {
  key: string;
}

/** Above the edge's longest accepted API key (512). */
export const GATEWAY_UI_API_KEY_MAX_CHARS = 600;

/** A Forgejo user name as the edge accepts one. */
const FORGEJO_LOGIN_RE = /^[A-Za-z0-9._-]{1,255}$/;
/** An `https://` instance, printable ASCII; the edge normalized it. */
const FORGEJO_BASE_URL_RE = /^https:\/\/[\x21-\x7e]{1,2040}$/;

/**
 * `POST /api/integrations/github/connect`: where the browser goes to
 * authorize the gateway's GitHub App. The URL carries this start's state,
 * and only it does.
 */
export interface GatewayUiGithubConnectStart {
  authorizeUrl: string;
}

/** GitHub's authorization endpoint, the only place a start sends to. */
export const GITHUB_AUTHORIZE_URL = "https://github.com/login/oauth/authorize";

/**
 * Why "Connect GitHub" did not connect, as `/?github=<code>` after
 * `/auth/github/callback` (a success goes to `/` with no code). The page
 * shows only these and ignores any other value.
 */
export const GATEWAY_UI_GITHUB_CONNECT_CODES = [
  "rejected",
  "unreachable",
  "not_configured",
  "vault_locked",
  "vault_unavailable",
  "busy",
  "signed_out",
  "expired",
  "failed",
  "denied",
] as const;
export type GatewayUiGithubConnectCode =
  (typeof GATEWAY_UI_GITHUB_CONNECT_CODES)[number];

/**
 * `POST /api/integrations/github/check`: the repository whose read access
 * the user checks, both names passing `isGatewayUiGithubRepoName`, and no
 * other member.
 */
export interface GatewayUiGithubCheckRequest {
  owner: string;
  repo: string;
}

/**
 * The check's answer: the repository as checked (`owner/repo`) and when the
 * read token the vault would hand out expires, epoch milliseconds. Never the
 * token. A refusal is a `GatewayUiError`.
 */
export interface GatewayUiGithubCheck {
  repository: string;
  expiresAt: number;
}

/**
 * The gateway's GitHub name rules, the same as the vault's (`isGithubLogin`
 * and `isGithubTokenRequest` in the server's `gateway/vaultMethods.ts`,
 * which the page cannot import; a server test runs both over one table).
 */
const GITHUB_LOGIN_RE = /^[A-Za-z0-9-]{1,39}$/;
const GITHUB_REPO_RE = /^[A-Za-z0-9._-]{1,100}$/;

/** A GitHub user or organization name: a login, or a repository's owner. */
export function isGatewayUiGithubLogin(value: unknown): value is string {
  return typeof value === "string" && GITHUB_LOGIN_RE.test(value);
}

/**
 * A repository a check may name: `owner` a GitHub login and `repo` 1-100 of
 * `A-Za-z0-9._-`, never `.` or `..`.
 */
export function isGatewayUiGithubRepoName(
  owner: unknown,
  repo: unknown,
): boolean {
  return (
    isGatewayUiGithubLogin(owner) &&
    typeof repo === "string" &&
    GITHUB_REPO_RE.test(repo) &&
    repo !== "." &&
    repo !== ".."
  );
}

/**
 * Why a stored Google record cannot be used now; `rejected` is Google
 * refusing the vault's refresh (Task-1573).
 */
export const GATEWAY_UI_GOOGLE_PROBLEMS = [
  "vault_locked",
  "vault_unavailable",
  "invalid",
  "rejected",
] as const;
export type GatewayUiGoogleProblem =
  (typeof GATEWAY_UI_GOOGLE_PROBLEMS)[number];

/** What a Google grant may cover, in the order the page lists them. */
export const GATEWAY_UI_GOOGLE_AREAS = [
  "gmail",
  "drive",
  "calendar",
  "meet",
] as const;
export type GatewayUiGoogleArea = (typeof GATEWAY_UI_GOOGLE_AREAS)[number];

const GOOGLE_SCOPE_PREFIX = "https://www.googleapis.com/auth/";

/** The granted scopes, any one of which covers an area. */
const GOOGLE_AREA_SCOPES: Record<GatewayUiGoogleArea, readonly string[]> = {
  gmail: ["gmail.modify", "gmail.readonly"],
  // The full scope (Task-1713, the edge's default) reads Drive too.
  drive: ["drive", "drive.readonly"],
  calendar: ["calendar.readonly"],
  meet: ["meetings.space.readonly"],
};

/**
 * The areas a granted scope string (space-separated, as Google answers it
 * and the vault stores it) covers, in `GATEWAY_UI_GOOGLE_AREAS` order: what
 * the user granted, never what the connect asked for.
 */
export function gatewayUiGoogleAreas(scope: string): GatewayUiGoogleArea[] {
  const granted = new Set(scope.split(" "));
  return GATEWAY_UI_GOOGLE_AREAS.filter((area) =>
    GOOGLE_AREA_SCOPES[area].some((name) =>
      granted.has(`${GOOGLE_SCOPE_PREFIX}${name}`),
    ),
  );
}

/**
 * `GET /api/integrations/google`: whether this gateway offers "Connect
 * Google" (its UI config names `google.clientId`) and whether the user's
 * Google record is stored, with the account's email when it passes
 * `isGatewayUiDisplayText` and the areas its grant covers. Never a token.
 */
export interface GatewayUiGoogle {
  offered: boolean;
  connected: boolean;
  email?: string;
  /** With `connected`: the covered areas, in `GATEWAY_UI_GOOGLE_AREAS` order. */
  granted?: GatewayUiGoogleArea[];
  problem?: GatewayUiGoogleProblem;
}

/**
 * `POST /api/integrations/google/connect`: where the browser goes to
 * connect Google. The URL carries this start's state, and only it does.
 */
export interface GatewayUiGoogleConnectStart {
  authorizeUrl: string;
}

/** Google's authorization endpoint, the only place a start sends to. */
export const GOOGLE_AUTHORIZE_URL =
  "https://accounts.google.com/o/oauth2/v2/auth";

/**
 * Why "Connect Google" did not connect, as `/?google=<code>` after
 * `/auth/google/callback` (a success goes to `/` with no code). The page
 * shows only these and ignores any other value.
 */
export const GATEWAY_UI_GOOGLE_CONNECT_CODES = [
  "account_mismatch",
  "not_configured",
  "unavailable",
  "signed_out",
  "expired",
  "failed",
  "denied",
] as const;
export type GatewayUiGoogleConnectCode =
  (typeof GATEWAY_UI_GOOGLE_CONNECT_CODES)[number];

const MAX_DISPLAY_TEXT_UNITS = 256;
/** Unicode category C (Cc, Cf, Cs, Co, Cn) and the line/paragraph separators. */
const UNDISPLAYABLE = /[\p{C}\p{Zl}\p{Zp}]/u;

/**
 * A provider's name the page may show and a log never holds (a Slack
 * workspace's, Task-1453): 1-256 UTF-16 units, not only whitespace, and no
 * control, format (bidi and zero-width included), surrogate, private-use or
 * unassigned character, nor a line or paragraph separator.
 */
export function isGatewayUiDisplayText(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_DISPLAY_TEXT_UNITS &&
    value.trim() !== "" &&
    !UNDISPLAYABLE.test(value)
  );
}

/** One of the user's active clients, as `GET /api/clients` lists it. */
export interface GatewayUiClient {
  id: string;
  label: string;
  /** Epoch milliseconds of its enrollment. */
  createdAt: number;
  /** Whether it has an MCP token; never the token. */
  mcpToken: boolean;
}

export interface GatewayUiClients {
  clients: GatewayUiClient[];
}

/** `POST /api/clients/code`: a one-time code, shown once, then gone. */
export interface GatewayUiEnrollmentCode {
  code: string;
  validForSeconds: number;
}

/** `POST /api/clients/mcp-token`: the client's new MCP token, shown once. */
export interface GatewayUiMcpToken {
  token: string;
}

/** What a machine says it is; shown, never trusted (Task-1410). */
export type GatewayUiEnrollmentKind = "devbox" | "laptop" | "other";

/**
 * `POST /api/enrollments/lookup`: a machine's pending enrollment request, as
 * the machine reported it. Name and kind are the machine's own claims; `from`
 * is the address its request came from. Epoch milliseconds.
 */
export interface GatewayUiEnrollmentRequest {
  name: string;
  kind: GatewayUiEnrollmentKind;
  from: string;
  createdAt: number;
  expiresAt: number;
}

/**
 * The bodies of `POST /api/enrollments/lookup` and `/decide`. The user code
 * travels only in a POST body, never in a URL; a decision answers 204.
 */
export interface GatewayUiEnrollmentLookupRequest {
  userCode: string;
}

export interface GatewayUiEnrollmentDecideRequest {
  userCode: string;
  approve: boolean;
}

/** How a logged request ended (`docs/workers.md` "Request log"). */
export const GATEWAY_UI_REQUEST_OUTCOMES = [
  "forwarded",
  "refused",
  "observed",
  "failed",
  "overflow",
] as const;
export type GatewayUiRequestOutcome =
  (typeof GATEWAY_UI_REQUEST_OUTCOMES)[number];

/** The class of the credential a client sent; never a value. */
const GATEWAY_UI_CLIENT_CREDENTIALS = [
  "none",
  "placeholder",
  "lease",
  "mcp-token",
  "other",
] as const;
type GatewayUiClientCredential = (typeof GATEWAY_UI_CLIENT_CREDENTIALS)[number];

/**
 * One request a client of the user sent the gateway (Task-1430 C3). Never a
 * header value, query, body, token, lease id or raw session key.
 */
export interface GatewayUiRequest {
  /** Increasing within one `epoch`. */
  seq: number;
  /** The edge's start: when it changes, earlier cursors mean nothing. */
  epoch: string;
  /** Epoch milliseconds the request started. */
  at: number;
  client: { id: string; label: string };
  via: "gateway" | "relay";
  /** The relay's request id. */
  rid?: string;
  /** The logical upstream host; `""` when no route matched. */
  host: string;
  method: string;
  /** Pathname only, at most 200 characters. */
  path: string;
  /** The matched template, else the path; first-seen is keyed on it. */
  pathKey: string;
  /** What the client was answered, or null when it got no status. */
  status: number | null;
  outcome: GatewayUiRequestOutcome;
  /** A fixed code: a refusal case, an error code or a fixed word. */
  reason?: string;
  /** Only on `overflow` and `relay-restarted` notes. */
  count?: number;
  /** Machine requests on token routes only: whether evidence lists it. */
  listed?: boolean;
  /** The account's registry name. */
  account?: string;
  /** The first 12 hex of the session key's SHA-256. */
  session?: string;
  clientCredential: GatewayUiClientCredential;
  clientCookie: boolean;
  requestBytes: number;
  responseBytes: number;
  durationMs: number;
  /** The first request with this host, method and `pathKey`. */
  firstSeen: boolean;
}

/**
 * `GET /api/requests?epoch=&after=`: the session user's requests after the
 * cursor, oldest first, at most 500. A cursor from another epoch reads from
 * the oldest kept.
 */
export interface GatewayUiRequests {
  epoch: string;
  requests: GatewayUiRequest[];
}

/** Every mutation sends this header with the value `1` (and its Origin). */
export const GATEWAY_UI_CSRF_HEADER = "x-gateway-ui";

/** A well-formed `GatewayUiMe`, or undefined. */
export function decodeGatewayUiMe(value: unknown): GatewayUiMe | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { userId, email, label } = value as Record<string, unknown>;
  if (
    typeof userId !== "string" ||
    userId === "" ||
    typeof email !== "string" ||
    typeof label !== "string"
  )
    return undefined;
  return {
    userId,
    email,
    label,
    ...((value as Record<string, unknown>).pandeck === true
      ? { pandeck: true as const }
      : {}),
  };
}

export function decodeGatewayUiPandeckOpenRequest(
  value: unknown,
): GatewayUiPandeckOpenRequest | undefined {
  if (!isRecord(value)) return undefined;
  const { userId, poll, workspaceId } = value;
  if (typeof userId !== "string" || !userId || userId.length > 256)
    return undefined;
  const keys = Object.keys(value).length;
  if (poll === false && keys === 2) return { userId, poll };
  return poll === true &&
    keys === 3 &&
    typeof workspaceId === "string" &&
    workspaceId.length > 0 &&
    workspaceId.length <= 256
    ? { userId, poll, workspaceId }
    : undefined;
}

/**
 * A well-formed `GatewayUiPandeck`, or undefined: a `ready` answer must carry
 * an `https://` `url`; a `preparing` one never keeps one.
 */
export function decodeGatewayUiPandeck(
  value: unknown,
): GatewayUiPandeck | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { state, workspaceId, workspaceName, url } = value as Record<
    string,
    unknown
  >;
  if (
    (state !== "preparing" && state !== "ready") ||
    typeof workspaceId !== "string" ||
    workspaceId === "" ||
    typeof workspaceName !== "string" ||
    workspaceName === ""
  )
    return undefined;
  if (state === "preparing") return { state, workspaceId, workspaceName };
  if (typeof url !== "string" || !url.startsWith("https://")) return undefined;
  return { state, workspaceId, workspaceName, url };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const isProvider = (value: unknown): value is GatewayUiProvider =>
  value === "claude" || value === "openai-codex";

/** Exactly these members, no other. */
const hasExactKeys = (
  value: Record<string, unknown>,
  keys: readonly string[],
): boolean =>
  Object.keys(value).length === keys.length &&
  keys.every((key) => Object.hasOwn(value, key));

/** A compatible request's text field: at most the edge's field bound. */
export const GATEWAY_UI_COMPAT_FIELD_MAX_CHARS = 8192;
const MAX_COMPAT_ID_CHARS = 128;
const MAX_THINKING_FORMAT_CHARS = 64;

const isCompatId = (value: unknown): value is string =>
  typeof value === "string" &&
  value !== "" &&
  value.length <= MAX_COMPAT_ID_CHARS;

const isCompatText = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length <= GATEWAY_UI_COMPAT_FIELD_MAX_CHARS;

const isThinkingFormatText = (value: unknown): value is string =>
  typeof value === "string" &&
  value !== "" &&
  value.length <= MAX_THINKING_FORMAT_CHARS;

const isPositiveCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

function decodeCompatModel(value: unknown): GatewayUiCompatModel | undefined {
  if (!isRecord(value) || !hasExactKeys(value, ["id", "name", "contextWindow"]))
    return undefined;
  const { id, name, contextWindow } = value;
  return typeof id === "string" &&
    id !== "" &&
    typeof name === "string" &&
    isPositiveCount(contextWindow)
    ? { id, name, contextWindow }
    : undefined;
}

/**
 * A compatible account with exactly its members and its endpoint's, so an
 * entry carrying anything else (an `apiKey`) is refused whole.
 */
function decodeCompatAccount(
  entry: Record<string, unknown>,
): GatewayUiCompatAccount | undefined {
  if (!hasExactKeys(entry, ["id", "provider", "name", "endpoint"]))
    return undefined;
  const { id, name, endpoint } = entry;
  if (typeof id !== "string" || id === "" || typeof name !== "string")
    return undefined;
  if (
    !isRecord(endpoint) ||
    !hasExactKeys(endpoint, [
      "baseUrl",
      "apiKeyConfigured",
      "thinkingFormat",
      "models",
      "revision",
    ])
  )
    return undefined;
  const { baseUrl, apiKeyConfigured, thinkingFormat, models, revision } =
    endpoint;
  if (
    !isCompatText(baseUrl) ||
    typeof apiKeyConfigured !== "boolean" ||
    !isThinkingFormatText(thinkingFormat) ||
    !Array.isArray(models) ||
    !isCount(revision)
  )
    return undefined;
  const decoded: GatewayUiCompatModel[] = [];
  for (const model of models as unknown[]) {
    const one = decodeCompatModel(model);
    if (!one) return undefined;
    decoded.push(one);
  }
  return {
    id,
    provider: "openai-compatible",
    name,
    endpoint: {
      baseUrl,
      apiKeyConfigured,
      thinkingFormat,
      models: decoded,
      revision,
    },
  };
}

/**
 * A well-formed `GatewayUiAccounts`, or undefined: every entry a login
 * account (rebuilt from its fields) or a compatible one (exact members);
 * one entry of another provider or shape refuses the whole list.
 */
export function decodeGatewayUiAccounts(
  value: unknown,
): GatewayUiAccounts | undefined {
  if (!isRecord(value) || !Array.isArray(value.accounts)) return undefined;
  const accounts: GatewayUiAccount[] = [];
  for (const entry of value.accounts as unknown[]) {
    if (!isRecord(entry)) return undefined;
    if (entry.provider === "openai-compatible") {
      const compat = decodeCompatAccount(entry);
      if (!compat) return undefined;
      accounts.push(compat);
      continue;
    }
    const { id, provider, name, needsLogin } = entry;
    if (
      typeof id !== "string" ||
      id === "" ||
      !isProvider(provider) ||
      typeof name !== "string" ||
      typeof needsLogin !== "boolean"
    )
      return undefined;
    accounts.push({ id, provider, name, needsLogin });
  }
  return { accounts };
}

const COMPAT_SAVE_REQUEST_KEYS: ReadonlySet<string> = new Set([
  "accountId",
  "name",
  "baseUrl",
  "apiKey",
  "clearApiKey",
  "thinkingFormat",
]);

/**
 * A compatible save request (Task-1617): only its own members, each of its
 * type and within `GATEWAY_UI_COMPAT_FIELD_MAX_CHARS`, or undefined, so a
 * request carrying any other member (a `userId` or `models`) is refused
 * whole. Structure only: the create and edit rules, the URL, the key and
 * the thinking format are the edge's to judge.
 */
export function decodeGatewayUiCompatSaveRequest(
  value: unknown,
): GatewayUiCompatSaveRequest | undefined {
  if (!isRecord(value) || Array.isArray(value)) return undefined;
  if (Object.keys(value).some((key) => !COMPAT_SAVE_REQUEST_KEYS.has(key)))
    return undefined;
  const { accountId, name, baseUrl, apiKey, clearApiKey, thinkingFormat } =
    value;
  if (
    !optional(accountId, isCompatId) ||
    !optional(name, isCompatText) ||
    !optional(baseUrl, isCompatText) ||
    !optional(apiKey, isCompatText) ||
    !optional(clearApiKey, isBoolean) ||
    !optional(thinkingFormat, isCompatText)
  )
    return undefined;
  return {
    ...(accountId !== undefined ? { accountId } : {}),
    ...(name !== undefined ? { name } : {}),
    ...(baseUrl !== undefined ? { baseUrl } : {}),
    ...(apiKey !== undefined ? { apiKey } : {}),
    ...(clearApiKey !== undefined ? { clearApiKey } : {}),
    ...(thinkingFormat !== undefined ? { thinkingFormat } : {}),
  };
}

/** A compatible save's answer: exactly the account's id, or undefined. */
export function decodeGatewayUiCompatSave(
  value: unknown,
): GatewayUiCompatSave | undefined {
  if (!isRecord(value) || !hasExactKeys(value, ["accountId"])) return undefined;
  return isCompatId(value.accountId)
    ? { accountId: value.accountId }
    : undefined;
}

/** A discovery request: exactly `{accountId}`, or undefined. */
export function decodeGatewayUiCompatTestRequest(
  value: unknown,
): GatewayUiCompatTestRequest | undefined {
  if (
    !isRecord(value) ||
    Array.isArray(value) ||
    !hasExactKeys(value, ["accountId"])
  )
    return undefined;
  return isCompatId(value.accountId)
    ? { accountId: value.accountId }
    : undefined;
}

/** The edge's model bound: a count above it is no answer of its. */
const MAX_COMPAT_MODELS = 1000;

/** A discovery's answer: exactly `{models}`, a count 0..1000, or undefined. */
export function decodeGatewayUiCompatTest(
  value: unknown,
): GatewayUiCompatTest | undefined {
  if (!isRecord(value) || !hasExactKeys(value, ["models"])) return undefined;
  const { models } = value;
  return typeof models === "number" &&
    Number.isSafeInteger(models) &&
    models >= 0 &&
    models <= MAX_COMPAT_MODELS
    ? { models }
    : undefined;
}

/** A well-formed `GatewayUiLoginStart`, or undefined. */
export function decodeGatewayUiLoginStart(
  value: unknown,
): GatewayUiLoginStart | undefined {
  if (!isRecord(value)) return undefined;
  const { loginId, accountId } = value;
  if (
    typeof loginId !== "string" ||
    loginId === "" ||
    typeof accountId !== "string" ||
    accountId === ""
  )
    return undefined;
  return { loginId, accountId };
}

/** A well-formed `GatewayUiLogin`, or undefined; an unknown reason drops. */
export function decodeGatewayUiLogin(
  value: unknown,
): GatewayUiLogin | undefined {
  if (!isRecord(value)) return undefined;
  const { state, reason, output, cursor, device } = value;
  if (
    state !== "running" &&
    state !== "ready" &&
    state !== "error" &&
    state !== "cancelled"
  )
    return undefined;
  if (
    typeof output !== "string" ||
    typeof cursor !== "number" ||
    !Number.isInteger(cursor) ||
    cursor < 0
  )
    return undefined;
  const login: GatewayUiLogin = { state, output, cursor };
  if ((GATEWAY_UI_LOGIN_REASONS as readonly unknown[]).includes(reason))
    login.reason = reason as GatewayUiLoginReason;
  if (device !== undefined) {
    if (
      !isRecord(device) ||
      typeof device.verificationUri !== "string" ||
      typeof device.userCode !== "string"
    )
      return undefined;
    login.device = {
      verificationUri: device.verificationUri,
      userCode: device.userCode,
    };
  }
  return login;
}

const optionalText = (value: unknown): value is string | undefined =>
  value === undefined || typeof value === "string";

const isAtlassianKind = (value: unknown): value is GatewayUiAtlassianKind =>
  value === "token" || value === "oauth";

/**
 * A well-formed `GatewayUiAtlassian`, or undefined; an unknown problem or
 * kind drops, a missing or unknown `connectWith` refuses.
 */
export function decodeGatewayUiAtlassian(
  value: unknown,
): GatewayUiAtlassian | undefined {
  if (!isRecord(value)) return undefined;
  const {
    connected,
    kind,
    connectWith,
    site,
    email,
    displayName,
    problem,
    preset,
  } = value;
  if (
    typeof connected !== "boolean" ||
    !isAtlassianKind(connectWith) ||
    !optionalText(site) ||
    !optionalText(email) ||
    !optionalText(displayName)
  )
    return undefined;
  let fixed: GatewayUiAtlassianPreset | undefined;
  if (preset !== undefined) {
    if (!isRecord(preset)) return undefined;
    const presetSite = preset.site;
    const presetEmail = preset.email;
    if (!optionalText(presetSite) || !optionalText(presetEmail))
      return undefined;
    fixed = {
      ...(presetSite !== undefined ? { site: presetSite } : {}),
      ...(presetEmail !== undefined ? { email: presetEmail } : {}),
    };
  }
  return {
    connected,
    ...(isAtlassianKind(kind) ? { kind } : {}),
    connectWith,
    ...(site !== undefined ? { site } : {}),
    ...(email !== undefined ? { email } : {}),
    ...(displayName !== undefined ? { displayName } : {}),
    ...((GATEWAY_UI_ATLASSIAN_PROBLEMS as readonly unknown[]).includes(problem)
      ? { problem: problem as GatewayUiAtlassianProblem }
      : {}),
    ...(fixed ? { preset: fixed } : {}),
  };
}

/**
 * A well-formed `GatewayUiAtlassianConnectStart`, or undefined: the URL must
 * be Atlassian's authorization endpoint, so the page never navigates
 * anywhere else.
 */
export function decodeGatewayUiAtlassianConnectStart(
  value: unknown,
): GatewayUiAtlassianConnectStart | undefined {
  if (!isRecord(value) || typeof value.authorizeUrl !== "string")
    return undefined;
  let url: URL;
  try {
    url = new URL(value.authorizeUrl);
  } catch {
    return undefined;
  }
  return `${url.origin}${url.pathname}` === ATLASSIAN_AUTHORIZE_URL &&
    url.username === "" &&
    url.password === "" &&
    url.hash === ""
    ? { authorizeUrl: url.href }
    : undefined;
}

/**
 * A well-formed `GatewayUiSlack`, or undefined: both booleans required, an
 * unknown problem, a `paste` other than `true` and a `teamName` failing
 * `isGatewayUiDisplayText` dropped.
 */
export function decodeGatewayUiSlack(
  value: unknown,
): GatewayUiSlack | undefined {
  if (!isRecord(value)) return undefined;
  const { offered, paste, connected, teamName, problem } = value;
  if (typeof offered !== "boolean" || typeof connected !== "boolean")
    return undefined;
  return {
    offered,
    ...(paste === true ? { paste } : {}),
    connected,
    ...(isGatewayUiDisplayText(teamName) ? { teamName } : {}),
    ...((GATEWAY_UI_SLACK_PROBLEMS as readonly unknown[]).includes(problem)
      ? { problem: problem as GatewayUiSlackProblem }
      : {}),
  };
}

/**
 * A well-formed `GatewayUiSlackConnectStart`, or undefined: the URL must be
 * Slack's authorization endpoint, so the page never navigates anywhere else.
 */
export function decodeGatewayUiSlackConnectStart(
  value: unknown,
): GatewayUiSlackConnectStart | undefined {
  if (!isRecord(value) || typeof value.authorizeUrl !== "string")
    return undefined;
  let url: URL;
  try {
    url = new URL(value.authorizeUrl);
  } catch {
    return undefined;
  }
  return `${url.origin}${url.pathname}` === SLACK_AUTHORIZE_URL &&
    url.username === "" &&
    url.password === "" &&
    url.hash === ""
    ? { authorizeUrl: url.href }
    : undefined;
}

/**
 * A well-formed `GatewayUiGithub`, or undefined: both booleans required, an
 * unknown problem and a `login` failing `isGatewayUiGithubLogin` dropped, and
 * any other member (a `token`) never kept.
 */
export function decodeGatewayUiGithub(
  value: unknown,
): GatewayUiGithub | undefined {
  if (!isRecord(value)) return undefined;
  const { offered, connected, login, problem } = value;
  if (typeof offered !== "boolean" || typeof connected !== "boolean")
    return undefined;
  return {
    offered,
    connected,
    ...(isGatewayUiGithubLogin(login) ? { login } : {}),
    ...((GATEWAY_UI_GITHUB_PROBLEMS as readonly unknown[]).includes(problem)
      ? { problem: problem as GatewayUiGithubProblem }
      : {}),
    ...(value.patProblem === "other_user"
      ? { patProblem: "other_user" as const }
      : {}),
  };
}

/**
 * A well-formed `GatewayUiGithubPat`, or undefined: `configured` required;
 * a `login` failing `isGatewayUiGithubLogin`, an unknown kind or problem and
 * an `addedAt` that is not a positive finite number dropped; any other
 * member (a `token`) never kept.
 */
export function decodeGatewayUiGithubPat(
  value: unknown,
): GatewayUiGithubPat | undefined {
  if (!isRecord(value)) return undefined;
  const { configured, login, tokenKind, addedAt, problem } = value;
  if (typeof configured !== "boolean") return undefined;
  if (!configured) return { configured };
  return {
    configured,
    ...(isGatewayUiGithubLogin(login) ? { login } : {}),
    ...((GATEWAY_UI_GITHUB_PAT_KINDS as readonly unknown[]).includes(tokenKind)
      ? { tokenKind: tokenKind as GatewayUiGithubPatKind }
      : {}),
    ...(typeof addedAt === "number" && Number.isFinite(addedAt) && addedAt > 0
      ? { addedAt }
      : {}),
    ...((GATEWAY_UI_GITHUB_PAT_PROBLEMS as readonly unknown[]).includes(problem)
      ? { problem: problem as GatewayUiGithubPatProblem }
      : {}),
  };
}

/**
 * A set request: exactly `token`, a string of 1 to
 * `GATEWAY_UI_GITHUB_PAT_MAX_CHARS`, or undefined, so a request carrying
 * any other member (a `userId` or `login`) is refused whole.
 */
export function decodeGatewayUiGithubPatSetRequest(
  value: unknown,
): GatewayUiGithubPatSetRequest | undefined {
  if (!isRecord(value)) return undefined;
  const keys = Object.keys(value);
  if (keys.length !== 1 || keys[0] !== "token") return undefined;
  const { token } = value;
  return typeof token === "string" &&
    token.length > 0 &&
    token.length <= GATEWAY_UI_GITHUB_PAT_MAX_CHARS
    ? { token }
    : undefined;
}

/**
 * A well-formed `GatewayUiForgejo`, or undefined: an `https://` `baseUrl`
 * and `configured` required; a login of another shape, an unknown problem
 * and an `addedAt` that is not a positive finite number dropped; any other
 * member (a `token`) never kept.
 */
export function decodeGatewayUiForgejo(
  value: unknown,
): GatewayUiForgejo | undefined {
  if (!isRecord(value)) return undefined;
  const { baseUrl, configured, login, addedAt, problem } = value;
  if (
    typeof baseUrl !== "string" ||
    !FORGEJO_BASE_URL_RE.test(baseUrl) ||
    typeof configured !== "boolean"
  )
    return undefined;
  if (!configured) return { baseUrl, configured };
  return {
    baseUrl,
    configured,
    ...(typeof login === "string" && FORGEJO_LOGIN_RE.test(login)
      ? { login }
      : {}),
    ...(typeof addedAt === "number" && Number.isFinite(addedAt) && addedAt > 0
      ? { addedAt }
      : {}),
    ...((GATEWAY_UI_FORGEJO_PROBLEMS as readonly unknown[]).includes(problem)
      ? { problem: problem as GatewayUiForgejoProblem }
      : {}),
  };
}

/**
 * A pasted Slack token's request (Task-1620): exactly `token`, a string of 1
 * to `GATEWAY_UI_SLACK_TOKEN_MAX_CHARS`, or undefined, so a request carrying
 * any other member (a `userId` or `team`) is refused whole. Structure only:
 * the token's shape is the edge's to judge.
 */
export function decodeGatewayUiSlackTokenSetRequest(
  value: unknown,
): GatewayUiSlackTokenSetRequest | undefined {
  if (!isRecord(value)) return undefined;
  const keys = Object.keys(value);
  if (keys.length !== 1 || keys[0] !== "token") return undefined;
  const { token } = value;
  return typeof token === "string" &&
    token.length > 0 &&
    token.length <= GATEWAY_UI_SLACK_TOKEN_MAX_CHARS
    ? { token }
    : undefined;
}

/**
 * A Forgejo set request: exactly `token`, a string of 1 to
 * `GATEWAY_UI_FORGEJO_TOKEN_MAX_CHARS`, or undefined, so a request carrying
 * any other member (a `userId` or `baseUrl`) is refused whole.
 */
export function decodeGatewayUiForgejoSetRequest(
  value: unknown,
): GatewayUiForgejoSetRequest | undefined {
  if (!isRecord(value)) return undefined;
  const keys = Object.keys(value);
  if (keys.length !== 1 || keys[0] !== "token") return undefined;
  const { token } = value;
  return typeof token === "string" &&
    token.length > 0 &&
    token.length <= GATEWAY_UI_FORGEJO_TOKEN_MAX_CHARS
    ? { token }
    : undefined;
}

/**
 * A well-formed `GatewayUiApiKey`, or undefined: `configured` required; an
 * unknown problem and an `addedAt` that is not a positive finite number
 * dropped; any other member (a `key`) never kept.
 */
export function decodeGatewayUiApiKey(
  value: unknown,
): GatewayUiApiKey | undefined {
  if (!isRecord(value)) return undefined;
  const { configured, addedAt, problem } = value;
  if (typeof configured !== "boolean") return undefined;
  if (!configured) return { configured };
  return {
    configured,
    ...(typeof addedAt === "number" && Number.isFinite(addedAt) && addedAt > 0
      ? { addedAt }
      : {}),
    ...((GATEWAY_UI_API_KEY_PROBLEMS as readonly unknown[]).includes(problem)
      ? { problem: problem as GatewayUiApiKeyProblem }
      : {}),
  };
}

/**
 * An API key set request: exactly `key`, a string of 1 to
 * `GATEWAY_UI_API_KEY_MAX_CHARS`, or undefined, so a request carrying any
 * other member (a `userId` or `service`) is refused whole.
 */
export function decodeGatewayUiApiKeySetRequest(
  value: unknown,
): GatewayUiApiKeySetRequest | undefined {
  if (!isRecord(value)) return undefined;
  const keys = Object.keys(value);
  if (keys.length !== 1 || keys[0] !== "key") return undefined;
  const { key } = value;
  return typeof key === "string" &&
    key.length > 0 &&
    key.length <= GATEWAY_UI_API_KEY_MAX_CHARS
    ? { key }
    : undefined;
}

/**
 * A well-formed `GatewayUiGithubConnectStart`, or undefined: the URL must be
 * GitHub's authorization endpoint, so the page never navigates anywhere else.
 */
export function decodeGatewayUiGithubConnectStart(
  value: unknown,
): GatewayUiGithubConnectStart | undefined {
  if (!isRecord(value) || typeof value.authorizeUrl !== "string")
    return undefined;
  let url: URL;
  try {
    url = new URL(value.authorizeUrl);
  } catch {
    return undefined;
  }
  return `${url.origin}${url.pathname}` === GITHUB_AUTHORIZE_URL &&
    url.username === "" &&
    url.password === "" &&
    url.hash === ""
    ? { authorizeUrl: url.href }
    : undefined;
}

/**
 * A check request: exactly `owner` and `repo` passing
 * `isGatewayUiGithubRepoName`, or undefined, so a request carrying any other
 * member (an `access`, `token` or `userId`) is refused whole.
 */
export function decodeGatewayUiGithubCheckRequest(
  value: unknown,
): GatewayUiGithubCheckRequest | undefined {
  if (!isRecord(value)) return undefined;
  const keys = Object.keys(value);
  if (keys.length !== 2 || !keys.includes("owner") || !keys.includes("repo"))
    return undefined;
  const { owner, repo } = value;
  return isGatewayUiGithubRepoName(owner, repo)
    ? { owner: owner as string, repo: repo as string }
    : undefined;
}

/**
 * A well-formed `GatewayUiGithubCheck`, or undefined: the repository as
 * `owner/repo` GitHub names and a finite, positive `expiresAt`; any other
 * member (a `token`) never kept.
 */
export function decodeGatewayUiGithubCheck(
  value: unknown,
): GatewayUiGithubCheck | undefined {
  if (!isRecord(value)) return undefined;
  const { repository, expiresAt } = value;
  if (typeof repository !== "string") return undefined;
  const slash = repository.indexOf("/");
  if (
    slash < 0 ||
    !isGatewayUiGithubRepoName(
      repository.slice(0, slash),
      repository.slice(slash + 1),
    )
  )
    return undefined;
  return typeof expiresAt === "number" &&
    Number.isFinite(expiresAt) &&
    expiresAt > 0
    ? { repository, expiresAt }
    : undefined;
}

/**
 * A well-formed `GatewayUiGoogle`, or undefined: both booleans required, an
 * unknown problem and an `email` failing `isGatewayUiDisplayText` dropped,
 * `granted` kept only as known areas in their order, and any other member
 * (a `scope` or a token) never kept.
 */
export function decodeGatewayUiGoogle(
  value: unknown,
): GatewayUiGoogle | undefined {
  if (!isRecord(value)) return undefined;
  const { offered, connected, email, granted, problem } = value;
  if (typeof offered !== "boolean" || typeof connected !== "boolean")
    return undefined;
  return {
    offered,
    connected,
    ...(isGatewayUiDisplayText(email) ? { email } : {}),
    ...(Array.isArray(granted)
      ? {
          granted: GATEWAY_UI_GOOGLE_AREAS.filter((area) =>
            granted.includes(area),
          ),
        }
      : {}),
    ...((GATEWAY_UI_GOOGLE_PROBLEMS as readonly unknown[]).includes(problem)
      ? { problem: problem as GatewayUiGoogleProblem }
      : {}),
  };
}

/**
 * A well-formed `GatewayUiGoogleConnectStart`, or undefined: the URL must be
 * Google's authorization endpoint, so the page never navigates anywhere else.
 */
export function decodeGatewayUiGoogleConnectStart(
  value: unknown,
): GatewayUiGoogleConnectStart | undefined {
  if (!isRecord(value) || typeof value.authorizeUrl !== "string")
    return undefined;
  let url: URL;
  try {
    url = new URL(value.authorizeUrl);
  } catch {
    return undefined;
  }
  return `${url.origin}${url.pathname}` === GOOGLE_AUTHORIZE_URL &&
    url.username === "" &&
    url.password === "" &&
    url.hash === ""
    ? { authorizeUrl: url.href }
    : undefined;
}

/** A well-formed `GatewayUiClients`, or undefined. */
export function decodeGatewayUiClients(
  value: unknown,
): GatewayUiClients | undefined {
  if (!isRecord(value) || !Array.isArray(value.clients)) return undefined;
  const clients: GatewayUiClient[] = [];
  for (const entry of value.clients as unknown[]) {
    if (!isRecord(entry)) return undefined;
    const { id, label, createdAt, mcpToken } = entry;
    if (
      typeof id !== "string" ||
      id === "" ||
      typeof label !== "string" ||
      typeof createdAt !== "number" ||
      !Number.isFinite(createdAt) ||
      typeof mcpToken !== "boolean"
    )
      return undefined;
    clients.push({ id, label, createdAt, mcpToken });
  }
  return { clients };
}

/** A well-formed `GatewayUiEnrollmentCode`, or undefined. */
export function decodeGatewayUiEnrollmentCode(
  value: unknown,
): GatewayUiEnrollmentCode | undefined {
  if (!isRecord(value)) return undefined;
  const { code, validForSeconds } = value;
  if (
    typeof code !== "string" ||
    code === "" ||
    typeof validForSeconds !== "number" ||
    !Number.isInteger(validForSeconds) ||
    validForSeconds <= 0
  )
    return undefined;
  return { code, validForSeconds };
}

/** A well-formed `GatewayUiMcpToken`, or undefined. */
export function decodeGatewayUiMcpToken(
  value: unknown,
): GatewayUiMcpToken | undefined {
  if (!isRecord(value)) return undefined;
  const { token } = value;
  return typeof token === "string" && token !== "" ? { token } : undefined;
}

const ENROLLMENT_KINDS: readonly GatewayUiEnrollmentKind[] = [
  "devbox",
  "laptop",
  "other",
];

/** A well-formed `GatewayUiEnrollmentRequest`, or undefined. */
export function decodeGatewayUiEnrollmentRequest(
  value: unknown,
): GatewayUiEnrollmentRequest | undefined {
  if (!isRecord(value)) return undefined;
  const { name, kind, from, createdAt, expiresAt } = value;
  if (
    typeof name !== "string" ||
    name === "" ||
    !ENROLLMENT_KINDS.includes(kind as GatewayUiEnrollmentKind) ||
    typeof from !== "string" ||
    typeof createdAt !== "number" ||
    !Number.isFinite(createdAt) ||
    typeof expiresAt !== "number" ||
    !Number.isFinite(expiresAt)
  )
    return undefined;
  return {
    name,
    kind: kind as GatewayUiEnrollmentKind,
    from,
    createdAt,
    expiresAt,
  };
}

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const isText = (value: unknown): value is string => typeof value === "string";

const isBoolean = (value: unknown): value is boolean =>
  typeof value === "boolean";

/** Absent, or passes `check`. */
const optional = <T>(
  value: unknown,
  check: (value: unknown) => value is T,
): value is T | undefined => value === undefined || check(value);

/** A well-formed `GatewayUiRequest`, or undefined. */
function decodeGatewayUiRequest(value: unknown): GatewayUiRequest | undefined {
  if (!isRecord(value) || !isRecord(value.client)) return undefined;
  const v = value;
  const client = value.client;
  if (
    !isCount(v.seq) ||
    !isText(v.epoch) ||
    typeof v.at !== "number" ||
    !Number.isFinite(v.at) ||
    !isText(client.id) ||
    !isText(client.label) ||
    (v.via !== "gateway" && v.via !== "relay") ||
    !optional(v.rid, isText) ||
    !isText(v.host) ||
    !isText(v.method) ||
    !isText(v.path) ||
    !isText(v.pathKey) ||
    (v.status !== null && !isCount(v.status)) ||
    !GATEWAY_UI_REQUEST_OUTCOMES.includes(
      v.outcome as GatewayUiRequestOutcome,
    ) ||
    !optional(v.reason, isText) ||
    !optional(v.count, isCount) ||
    !optional(v.listed, isBoolean) ||
    !optional(v.account, isText) ||
    !optional(v.session, isText) ||
    !GATEWAY_UI_CLIENT_CREDENTIALS.includes(
      v.clientCredential as GatewayUiClientCredential,
    ) ||
    !isBoolean(v.clientCookie) ||
    !isCount(v.requestBytes) ||
    !isCount(v.responseBytes) ||
    !isCount(v.durationMs) ||
    !isBoolean(v.firstSeen)
  )
    return undefined;
  return {
    seq: v.seq,
    epoch: v.epoch,
    at: v.at,
    client: { id: client.id, label: client.label },
    via: v.via,
    ...(v.rid === undefined ? {} : { rid: v.rid }),
    host: v.host,
    method: v.method,
    path: v.path,
    pathKey: v.pathKey,
    status: v.status,
    outcome: v.outcome as GatewayUiRequestOutcome,
    ...(v.reason === undefined ? {} : { reason: v.reason }),
    ...(v.count === undefined ? {} : { count: v.count }),
    ...(v.listed === undefined ? {} : { listed: v.listed }),
    ...(v.account === undefined ? {} : { account: v.account }),
    ...(v.session === undefined ? {} : { session: v.session }),
    clientCredential: v.clientCredential as GatewayUiClientCredential,
    clientCookie: v.clientCookie,
    requestBytes: v.requestBytes,
    responseBytes: v.responseBytes,
    durationMs: v.durationMs,
    firstSeen: v.firstSeen,
  };
}

/** A well-formed `GatewayUiRequests`, or undefined. */
export function decodeGatewayUiRequests(
  value: unknown,
): GatewayUiRequests | undefined {
  if (
    !isRecord(value) ||
    typeof value.epoch !== "string" ||
    !Array.isArray(value.requests)
  )
    return undefined;
  const requests: GatewayUiRequest[] = [];
  for (const entry of value.requests as unknown[]) {
    const request = decodeGatewayUiRequest(entry);
    if (!request) return undefined;
    requests.push(request);
  }
  return { epoch: value.epoch, requests };
}

/* ------------------------- tool exposure (Task-1551) ------------------------ */

/** The two channels the edge tells apart: Pandeck's client link and `/mcp`. */
export const GATEWAY_UI_TOOL_CHANNELS = ["pandeck", "mcp"] as const;
export type GatewayUiToolChannel = (typeof GATEWAY_UI_TOOL_CHANNELS)[number];

/**
 * One tool's switch on one channel: not available there, or on/off, whether
 * that is the default or the user's own setting, and what the default is.
 */
export type GatewayUiToolCell =
  | { available: false }
  | {
      available: true;
      enabled: boolean;
      source: "default" | "set";
      defaultEnabled: boolean;
    };

export interface GatewayUiToolRow {
  name: string;
  effect: "read" | "write";
  pandeck: GatewayUiToolCell;
  mcp: GatewayUiToolCell;
}

/** `GET /api/tools`: every gateway tool, by name. */
export interface GatewayUiTools {
  tools: GatewayUiToolRow[];
}

/**
 * `POST /api/tools/set`: turn `name` on or off for `channel`, or with
 * `enabled: null` go back to the default.
 */
export interface GatewayUiToolSet {
  name: string;
  channel: GatewayUiToolChannel;
  enabled: boolean | null;
}

/** A tool name as the gateway names its tools. */
export function isGatewayUiToolName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 128 &&
    /^[a-z][a-z0-9_]*$/.test(value)
  );
}

function isToolChannel(value: unknown): value is GatewayUiToolChannel {
  return (
    typeof value === "string" &&
    (GATEWAY_UI_TOOL_CHANNELS as readonly string[]).includes(value)
  );
}

/** Exactly `{name, channel, enabled}`, or undefined. */
export function decodeGatewayUiToolSet(
  value: unknown,
): GatewayUiToolSet | undefined {
  if (!isRecord(value)) return undefined;
  const keys = Object.keys(value).sort();
  if (keys.join(",") !== "channel,enabled,name") return undefined;
  const { name, channel, enabled } = value;
  if (!isGatewayUiToolName(name) || !isToolChannel(channel)) return undefined;
  if (enabled !== null && typeof enabled !== "boolean") return undefined;
  return { name, channel, enabled };
}

function decodeToolCell(value: unknown): GatewayUiToolCell | undefined {
  if (!isRecord(value)) return undefined;
  if (value.available === false) return { available: false };
  if (
    value.available !== true ||
    typeof value.enabled !== "boolean" ||
    (value.source !== "default" && value.source !== "set") ||
    typeof value.defaultEnabled !== "boolean"
  )
    return undefined;
  return {
    available: true,
    enabled: value.enabled,
    source: value.source,
    defaultEnabled: value.defaultEnabled,
  };
}

/** A well-formed `GatewayUiTools`, or undefined. */
export function decodeGatewayUiTools(
  value: unknown,
): GatewayUiTools | undefined {
  if (!isRecord(value) || !Array.isArray(value.tools)) return undefined;
  const tools: GatewayUiToolRow[] = [];
  for (const entry of value.tools as unknown[]) {
    if (!isRecord(entry) || !isGatewayUiToolName(entry.name)) return undefined;
    if (entry.effect !== "read" && entry.effect !== "write") return undefined;
    const pandeck = decodeToolCell(entry.pandeck);
    const mcp = decodeToolCell(entry.mcp);
    if (!pandeck || !mcp) return undefined;
    tools.push({ name: entry.name, effect: entry.effect, pandeck, mcp });
  }
  return { tools };
}

/* ------------------ direct /mcp connections (OAuth sign-in) ----------------- */

/**
 * One scope a direct `/mcp` connection can hold: an integration's read or
 * write tools, named `<integration>:<effect>`, with the tools it covers now.
 */
export interface GatewayUiMcpScope {
  scope: string;
  integration: string;
  effect: "read" | "write";
  tools: string[];
}

/** One connection the signed-in user approved. Times are epoch ms. */
export interface GatewayUiMcpGrant {
  id: string;
  /** What the harness calls itself; not verified. */
  clientName: string;
  scopes: string[];
  createdAt: number;
  lastUsedAt: number;
  /** When it ends unless the harness refreshes it first. */
  expiresAt: number;
}

/** `GET /api/mcp/connections`: the endpoint, its scopes and the user's grants. */
export interface GatewayUiMcpConnections {
  endpoint: string;
  scopes: GatewayUiMcpScope[];
  grants: GatewayUiMcpGrant[];
}

/** `POST /api/mcp/authorize/describe`: what an authorization request asks. */
export interface GatewayUiMcpAuthorization {
  clientName: string;
  /** `host:port` of the harness's callback on the user's computer. */
  callback: string;
  scopes: GatewayUiMcpScope[];
  /** The scopes ticked before the user changes anything. */
  defaultScopes: string[];
}

/**
 * `POST /api/mcp/authorize/decide`; the request is the consent fragment's.
 * `userId` is the user the dialog showed: the session must still be theirs.
 */
export interface GatewayUiMcpDecision {
  request: string;
  userId: string;
  approve: boolean;
  scopes: string[];
}

/** Where the browser goes next: the harness's callback with code or error. */
export interface GatewayUiMcpRedirect {
  redirect: string;
}

/** `POST /api/mcp/connections/set`: the grant's new scopes, replacing all. */
export interface GatewayUiMcpGrantSet {
  grantId: string;
  scopes: string[];
}

const MCP_SCOPE_RE = /^[a-z][a-z0-9]*:(read|write)$/;
/** Longer than any authorization request the gateway sends to its page. */
const MAX_MCP_REQUEST_CHARS = 8192;

const isMcpScopeList = (value: unknown): value is string[] =>
  Array.isArray(value) &&
  value.length <= 64 &&
  value.every((scope) => typeof scope === "string" && MCP_SCOPE_RE.test(scope));

const isMcpGrantId = (value: unknown): value is string =>
  typeof value === "string" && /^mg_[0-9a-f]{24}$/.test(value);

const isTimeMs = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function decodeMcpScope(value: unknown): GatewayUiMcpScope | undefined {
  if (
    !isRecord(value) ||
    typeof value.scope !== "string" ||
    !MCP_SCOPE_RE.test(value.scope) ||
    typeof value.integration !== "string" ||
    (value.effect !== "read" && value.effect !== "write") ||
    !Array.isArray(value.tools) ||
    !value.tools.every(isGatewayUiToolName)
  )
    return undefined;
  return {
    scope: value.scope,
    integration: value.integration,
    effect: value.effect,
    tools: [...(value.tools as string[])],
  };
}

function decodeMcpScopes(value: unknown): GatewayUiMcpScope[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const scopes: GatewayUiMcpScope[] = [];
  for (const entry of value) {
    const scope = decodeMcpScope(entry);
    if (!scope) return undefined;
    scopes.push(scope);
  }
  return scopes;
}

/** A well-formed `GatewayUiMcpConnections`, or undefined. */
export function decodeGatewayUiMcpConnections(
  value: unknown,
): GatewayUiMcpConnections | undefined {
  if (
    !isRecord(value) ||
    typeof value.endpoint !== "string" ||
    !Array.isArray(value.grants)
  )
    return undefined;
  const scopes = decodeMcpScopes(value.scopes);
  if (!scopes) return undefined;
  const grants: GatewayUiMcpGrant[] = [];
  for (const entry of value.grants as unknown[]) {
    if (
      !isRecord(entry) ||
      !isMcpGrantId(entry.id) ||
      typeof entry.clientName !== "string" ||
      !isMcpScopeList(entry.scopes) ||
      !isTimeMs(entry.createdAt) ||
      !isTimeMs(entry.lastUsedAt) ||
      !isTimeMs(entry.expiresAt)
    )
      return undefined;
    grants.push({
      id: entry.id,
      clientName: entry.clientName,
      scopes: [...entry.scopes],
      createdAt: entry.createdAt,
      lastUsedAt: entry.lastUsedAt,
      expiresAt: entry.expiresAt,
    });
  }
  return { endpoint: value.endpoint, scopes, grants };
}

/** A well-formed `GatewayUiMcpAuthorization`, or undefined. */
export function decodeGatewayUiMcpAuthorization(
  value: unknown,
): GatewayUiMcpAuthorization | undefined {
  if (
    !isRecord(value) ||
    typeof value.clientName !== "string" ||
    typeof value.callback !== "string" ||
    !isMcpScopeList(value.defaultScopes)
  )
    return undefined;
  const scopes = decodeMcpScopes(value.scopes);
  if (!scopes) return undefined;
  return {
    clientName: value.clientName,
    callback: value.callback,
    scopes,
    defaultScopes: [...value.defaultScopes],
  };
}

/** A well-formed `GatewayUiMcpRedirect`, or undefined. */
export function decodeGatewayUiMcpRedirect(
  value: unknown,
): GatewayUiMcpRedirect | undefined {
  return isRecord(value) &&
    typeof value.redirect === "string" &&
    /^http:\/\//.test(value.redirect)
    ? { redirect: value.redirect }
    : undefined;
}

/** `{request}`, a consent fragment's request; other fields are ignored. */
export function decodeGatewayUiMcpRequestRef(
  value: unknown,
): string | undefined {
  return isRecord(value) &&
    typeof value.request === "string" &&
    value.request !== "" &&
    value.request.length <= MAX_MCP_REQUEST_CHARS
    ? value.request
    : undefined;
}

/** `{request, userId, approve, scopes}`; the server only compares `userId`. */
export function decodeGatewayUiMcpDecision(
  value: unknown,
): GatewayUiMcpDecision | undefined {
  const request = decodeGatewayUiMcpRequestRef(value);
  if (
    request === undefined ||
    !isRecord(value) ||
    typeof value.userId !== "string" ||
    value.userId === "" ||
    value.userId.length > 256 ||
    typeof value.approve !== "boolean" ||
    !isMcpScopeList(value.scopes)
  )
    return undefined;
  return {
    request,
    userId: value.userId,
    approve: value.approve,
    scopes: [...value.scopes],
  };
}

/** `{grantId, scopes}`; other fields are ignored. */
export function decodeGatewayUiMcpGrantSet(
  value: unknown,
): GatewayUiMcpGrantSet | undefined {
  return isRecord(value) &&
    isMcpGrantId(value.grantId) &&
    isMcpScopeList(value.scopes)
    ? { grantId: value.grantId, scopes: [...value.scopes] }
    : undefined;
}

/** `{grantId}`; other fields are ignored. */
export function decodeGatewayUiMcpGrantRef(value: unknown): string | undefined {
  return isRecord(value) && isMcpGrantId(value.grantId)
    ? value.grantId
    : undefined;
}
