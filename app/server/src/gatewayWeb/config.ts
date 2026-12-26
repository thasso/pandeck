/**
 * The gateway UI's deployment file (`--ui-config`, Task-1402): the browser
 * port and origin, the browser certificate, the OIDC client and the rule that
 * admits an account. One 0600 file, so the client secret stays out of argv.
 * Every refusal is a fixed message that echoes nothing from the file.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeForgejoInstance } from "@assistant/shared/forgejoInstance";

/** Which accounts the deployment admits; see `admittedEmail`. */
export interface AllowRule {
  /** Lowercased, without `@`. */
  emailDomains: string[];
  /** Lowercased. */
  emails: string[];
  /** Top-level string claims the ID token must carry exactly. */
  claims: Record<string, string>;
}

export interface GatewayWebConfig {
  /** 0 picks a free port. */
  port: number;
  /** `https://host[:port]`, what the browser shows; the redirect URI's base. */
  publicOrigin: string;
  certPem: string;
  keyPem: string;
  /** The built gateway entry (`defaultDistDir` unless the file names one). */
  distDir: string;
  oidc: { issuer: string; clientId: string; clientSecret: string };
  allow: AllowRule;
  /**
   * What the deployment fixes for every user's Atlassian credential: the site,
   * and whether the email is the one the user signed in with. Absent, the
   * user enters both.
   */
  atlassian?: AtlassianPreset;
  /** Slack through the vault (Task-1420): absent, the page offers no Slack. */
  slack?: SlackPreset;
  /**
   * Devbox zero-click (Task-1410 PR2): Coder's Google OAuth client, whose
   * owner tokens the edge accepts as a devbox's proof, and whether it does.
   * Absent, or `automaticApproval` false, every machine approves in the
   * browser.
   */
  coder?: CoderPreset;
  /** Pinned Coder workspace HTTPS origin, independent of Google enrollment. */
  coderWorkspaces?: { url: string };
  /**
   * "Connect GitHub" (Task-1445): the GitHub App's client id, the only key.
   * The App's secret and key stay with the vault (`--integrations-config`).
   * Absent, the page offers no GitHub.
   */
  github?: GithubPreset;
  /**
   * GitHub personal access tokens (Task-1566): `true` offers the page's
   * "Personal access token" section and lets the gateway use a stored
   * token. Absent or `false` (the default), its routes answer 404 and no
   * `github-pat` record is read. Read once at edge start.
   */
  githubPersonalTokens?: boolean;
  /**
   * "Connect Google" (Task-1573): the Google OAuth client and the scopes the
   * connect asks for. Absent, or without `clientId`, the page offers no
   * Google. The page's own sign-in (`oidc`) is unchanged by it.
   */
  google?: GooglePreset;
  /**
   * Forgejo by access token (Task-1607): the one instance the gateway sends
   * a user's Forgejo token to, normalized (`shared/forgejoInstance.ts`).
   * Absent, the page offers no Forgejo and `forgejo.api` answers
   * `forgejo_not_configured`. Read once at edge start.
   */
  forgejo?: ForgejoPreset;
  /**
   * Context7 by API key (Task-1609): `true` offers the page's Context7 card
   * and lets `keyed.api` forward Context7 requests with a stored key. Absent
   * or `false` (the default), its routes answer 404, `keyed.api` answers
   * `keyed_not_offered` and no `context7` record is read. Read once at edge
   * start.
   */
  context7?: boolean;
  /** Brave Search by API key (Task-1609), as `context7`. */
  braveSearch?: boolean;
  /**
   * Tempo by API token (Task-1608), as `context7`, but forwarded by
   * `tempo.api`, which answers `tempo_not_offered` with it off.
   */
  tempo?: boolean;
  /**
   * Direct `/mcp` with OAuth sign-in (`docs/gateway-mcp.md`): `true` serves
   * `<publicOrigin>/mcp`, the OAuth discovery documents, `/oauth/*` and the
   * page's Connected apps card. Absent or `false` (the default), all of them
   * answer 404. Read once at edge start.
   */
  mcpOAuth?: boolean;
  /**
   * Open Pandeck (AISYS-18): the Coder deployment the gateway finds, starts or
   * creates the signed-in user's Pandeck workspace in. Absent, `/api/me` has
   * no `pandeck` flag and `/api/pandeck/open` answers 404.
   */
  pandeck?: PandeckPreset;
}

export interface PandeckPreset {
  /** Coder's access URL, `https://host[:port]`. */
  coderUrl: string;
  /** The Coder API token the gateway acts with; sent only to `coderUrl`, never to the page or a log. */
  token: string;
  /** The template a user's Pandeck workspace is created from and matched by. */
  templateId: string;
  /** The template's `coder_app` slug whose link and health the page uses. */
  appSlug: string;
}

const PANDECK_KEYS = new Set(["coderUrl", "token", "templateId", "appSlug"]);
/** Coder's app slug shape: lowercase, and never a number (an `s` after it), which Coder reads as a port. */
const CODER_NAME = /^(?!\d+s?$)[a-z0-9]+(?:-[a-z0-9]+)*$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface ForgejoPreset {
  /** `https://host[:port][/path]`, normalized. */
  baseUrl: string;
}

interface GithubPreset {
  clientId: string;
}

const GITHUB_KEYS = new Set(["clientId"]);

interface CoderPreset {
  /** The OAuth client id Coder signs its users in to Google with. */
  googleClientId: string;
  automaticApproval: boolean;
}

/** The only issuer a `coder` section works with: its tokens are Google's. */
const GOOGLE_ISSUER = "https://accounts.google.com";
const CODER_KEYS = new Set(["googleClientId", "automaticApproval"]);

export interface AtlassianPreset {
  site?: string;
  emailFromSignIn: boolean;
  /**
   * The Atlassian OAuth client (Task-1411), each checked alone: whether the
   * pair is needed depends on the vault's topology, which the edge decides
   * (`gatewayEdge.ts`). Neither reaches the page.
   */
  clientId?: string;
  clientSecret?: string;
  /**
   * The scopes "Sign in with Atlassian" asks for (Task-1411 PR2): the
   * configured list or `DEFAULT_ATLASSIAN_SCOPES`, always with
   * `offline_access`, so the vault gets a refresh token.
   */
  scopes: string[];
}

export interface SlackPreset {
  /**
   * The Slack OAuth client (Task-1452), each checked alone like Atlassian's:
   * whether the pair is needed depends on the vault's topology
   * (`gatewayEdge.ts`). Neither reaches the page. `clientId` turns "Sign in
   * with Slack" on (Task-1453).
   */
  clientId?: string;
  clientSecret?: string;
  /**
   * The deployment's workspace: the authorize URL's `team` hint and the
   * vault connect's `team`, which the vault enforces.
   */
  teamId?: string;
  /**
   * The user scopes "Sign in with Slack" asks for: the configured list or
   * `DEFAULT_SLACK_USER_SCOPES`. Never a bot scope.
   */
  userScopes: string[];
  /**
   * The page's "Slack user token" form (Task-1620): each user pastes their
   * own non-rotating user token, which the edge checks with `auth.test` and
   * the vault keeps sealed as `slack-token`; the Slack tools then read only
   * that record. Strictly `true` or `false` (absent is `false`); `true`
   * together with `clientId` refuses the file: one Slack mode per
   * deployment (ruling OD2). `teamId`, when set, is enforced on a paste.
   * Present only when `true`.
   */
  userTokens?: true;
}

/**
 * Asked for when the file names no `atlassian.scopes` (Task-1439 P1). The
 * Atlassian app must hold every scope here. Changing this list makes each user
 * sign in with Atlassian again; existing grants keep their old scopes until
 * then. The granted list must fit the vault's 2,048-character bound.
 */
const DEFAULT_ATLASSIAN_SCOPES: readonly string[] = [
  // Classic scopes: Jira and Confluence v1 and v2 reads, writes and search.
  "read:jira-work",
  "write:jira-work",
  "read:jira-user",
  "read:confluence-content.all",
  "write:confluence-content",
  "search:confluence",
  "read:confluence-space.summary",
  "read:confluence-content.summary",
  "readonly:content.attachment:confluence",
  "write:confluence-file",
  // Granular Jira Software: boards, sprints, epics and rank.
  "read:board-scope:jira-software",
  "read:project:jira",
  "read:sprint:jira-software",
  "read:epic:jira-software",
  "read:issue-details:jira",
  "read:board-scope.admin:jira-software",
  "write:issue:jira-software",
  "write:sprint:jira-software",
  // Granular Confluence: pages, spaces, comments, attachments and labels.
  "read:page:confluence",
  "read:space:confluence",
  "read:comment:confluence",
  "read:attachment:confluence",
  "write:page:confluence",
  "write:comment:confluence",
  "read:label:confluence",
  "read:hierarchical-content:confluence",
  // Deletes: trash-only page and attachment deletes. Removing these two lines
  // (in this list and in config.test.ts) gives the 27-entry core list.
  "delete:page:confluence",
  "delete:attachment:confluence",
  "offline_access",
];

/**
 * The Atlassian scopes this gateway requests: the UI config's list, or the
 * default when it names none or there is no UI config. The edge's tools read
 * it once at start to decide which Confluence deletes they offer.
 */
export function requestedAtlassianScopes(ui?: GatewayWebConfig): string[] {
  return ui?.atlassian?.scopes ?? [...DEFAULT_ATLASSIAN_SCOPES];
}

const SCOPE = /^[\x21-\x7e]{1,128}$/;
const MAX_SCOPES = 64;

export interface GooglePreset {
  /**
   * The Google OAuth client, each checked alone like Slack's: whether the
   * pair is needed depends on the vault's topology (`gatewayEdge.ts`).
   * Neither reaches the page. `clientId` turns "Connect Google" on.
   */
  clientId?: string;
  clientSecret?: string;
  /**
   * The scopes "Connect Google" asks for: the configured list or
   * `DEFAULT_GOOGLE_SCOPES`, always with `openid` and `email`, which the
   * vault's identity check needs.
   */
  scopes: string[];
}

/**
 * Asked for when the file names no `google.scopes` (Task-1573, D-S1): the
 * account's identity, and what Pandeck's Google tools read (Calendar, Meet)
 * plus Gmail's read and archive and Drive's read and upload (Task-1713: the
 * full `drive` scope, which `drive.readonly` cannot upload with). No Docs
 * scope.
 */
const DEFAULT_GOOGLE_SCOPES: readonly string[] = [
  "openid",
  "email",
  "profile",
  "https://www.googleapis.com/auth/calendar.readonly",
  "https://www.googleapis.com/auth/drive",
  "https://www.googleapis.com/auth/gmail.modify",
  "https://www.googleapis.com/auth/meetings.space.readonly",
];

/** What the vault's identity check needs of every Google grant. */
const GOOGLE_IDENTITY_SCOPES = ["openid", "email"] as const;

/**
 * Asked for when the file names no `slack.userScopes`: what Pandeck's Slack
 * tools read as the user (Task-1420), and nothing to post or write.
 */
const DEFAULT_SLACK_USER_SCOPES: readonly string[] = [
  "search:read",
  "channels:history",
  "groups:history",
  "im:history",
  "mpim:history",
  "channels:read",
  "groups:read",
  "im:read",
  "mpim:read",
  "files:read",
  "users:read",
  "users:read.email",
  "usergroups:read",
];

/** A Slack scope name: no comma or space, so the comma join is unambiguous. */
const SLACK_SCOPE = /^[a-z][a-z0-9_.:-]{0,127}$/;
/** A Slack team (workspace) id, as the vault checks it. */
const SLACK_TEAM_ID = /^T[A-Z0-9]{2,30}$/;

/**
 * `slack.userScopes`: 1-64 lowercase scope names, duplicates dropped. The
 * refusal names the field only, never an entry.
 */
function slackUserScopes(value: unknown): string[] {
  if (value === undefined) return [...DEFAULT_SLACK_USER_SCOPES];
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > MAX_SCOPES ||
    value.some((v) => typeof v !== "string" || !SLACK_SCOPE.test(v))
  )
    refuse(
      `slack.userScopes must be a list of 1-${MAX_SCOPES} Slack scope names, each lowercase without commas or spaces`,
    );
  return [...new Set(value as string[])];
}

/**
 * `atlassian.scopes`: up to 64 printable-ASCII strings without spaces, case
 * kept, duplicates dropped, `offline_access` appended when missing. The
 * refusal names the field only, never an entry.
 */
function scopeList(value: unknown): string[] {
  if (value === undefined) return [...DEFAULT_ATLASSIAN_SCOPES];
  if (
    !Array.isArray(value) ||
    value.length > MAX_SCOPES ||
    value.some((v) => typeof v !== "string" || !SCOPE.test(v))
  )
    refuse(
      `atlassian.scopes must be a list of at most ${MAX_SCOPES} scopes, each 1-128 printable characters without spaces`,
    );
  const scopes = [...new Set(value as string[])];
  if (!scopes.includes("offline_access")) scopes.push("offline_access");
  return scopes;
}

export class GatewayWebConfigError extends Error {}

/**
 * Where the built gateway entry is when the file names none: under a `.ts`
 * module, `app/web/dist-gateway` in this checkout; in the Bun package,
 * `gateway-web/` beside the bundle (`docs/deployment.md#bun-package`).
 */
export function defaultDistDir(moduleUrl: string = import.meta.url): string {
  return fileURLToPath(
    new URL(
      moduleUrl.endsWith(".ts") ? "../../../web/dist-gateway" : "./gateway-web",
      moduleUrl,
    ),
  );
}

function refuse(message: string): never {
  throw new GatewayWebConfigError(`gateway UI config: ${message}`);
}

function text(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "")
    refuse(`${field} must be a non-empty string`);
  return value.trim();
}

function strings(value: unknown, field: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string"))
    refuse(`${field} must be a list of strings`);
  return (value as string[])
    .map((v) => v.trim().toLowerCase())
    .filter((v) => v !== "");
}

function httpsUrl(value: unknown, field: string): URL {
  let url: URL;
  try {
    url = new URL(text(value, field));
  } catch {
    refuse(`${field} must be an https:// URL`);
  }
  if (url.protocol !== "https:") refuse(`${field} must be an https:// URL`);
  return url;
}

function pem(file: unknown, field: string): string {
  const path = text(file, field);
  try {
    return readFileSync(path, "utf8");
  } catch {
    refuse(`${field} cannot be read`);
  }
}

/** The rule, checked; an empty one would admit nobody and refuses to start. */
function allowRule(value: unknown): AllowRule {
  if (typeof value !== "object" || value === null)
    refuse("allow must be an object");
  const raw = value as Record<string, unknown>;
  const emailDomains = strings(raw.emailDomains, "allow.emailDomains");
  const emails = strings(raw.emails, "allow.emails");
  if (emailDomains.length === 0 && emails.length === 0)
    refuse("allow needs at least one of emailDomains and emails");
  if (emailDomains.some((domain) => domain.includes("@")))
    refuse("allow.emailDomains holds domains without @");
  if (emails.some((email) => email.lastIndexOf("@") <= 0))
    refuse("allow.emails holds email addresses");
  const claims: Record<string, string> = {};
  if (raw.claims !== undefined) {
    if (typeof raw.claims !== "object" || raw.claims === null)
      refuse("allow.claims must be an object of strings");
    for (const [name, expected] of Object.entries(raw.claims)) {
      if (typeof expected !== "string")
        refuse("allow.claims must be an object of strings");
      claims[name] = expected;
    }
  }
  return { emailDomains, emails, claims };
}

function atlassianPreset(value: unknown): AtlassianPreset | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null)
    refuse("atlassian must be an object");
  const raw = value as Record<string, unknown>;
  if (
    raw.emailFromSignIn !== undefined &&
    typeof raw.emailFromSignIn !== "boolean"
  )
    refuse("atlassian.emailFromSignIn must be a boolean");
  return {
    ...(raw.site !== undefined
      ? { site: text(raw.site, "atlassian.site") }
      : {}),
    emailFromSignIn: raw.emailFromSignIn === true,
    ...(raw.clientId !== undefined
      ? { clientId: text(raw.clientId, "atlassian.clientId") }
      : {}),
    ...(raw.clientSecret !== undefined
      ? { clientSecret: text(raw.clientSecret, "atlassian.clientSecret") }
      : {}),
    scopes: scopeList(raw.scopes),
  };
}

function slackPreset(value: unknown): SlackPreset | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null || Array.isArray(value))
    refuse("slack must be an object");
  const raw = value as Record<string, unknown>;
  const userTokens = raw.userTokens === undefined ? false : raw.userTokens;
  if (typeof userTokens !== "boolean")
    refuse("slack.userTokens must be true or false");
  if (userTokens && raw.clientId !== undefined)
    refuse(
      "slack.userTokens and slack.clientId exclude each other: one Slack mode per deployment",
    );
  return {
    ...(raw.clientId !== undefined
      ? { clientId: text(raw.clientId, "slack.clientId") }
      : {}),
    ...(raw.clientSecret !== undefined
      ? { clientSecret: text(raw.clientSecret, "slack.clientSecret") }
      : {}),
    ...(raw.teamId !== undefined ? { teamId: slackTeamId(raw.teamId) } : {}),
    userScopes: slackUserScopes(raw.userScopes),
    ...(userTokens ? { userTokens } : {}),
  };
}

/** `slack.teamId`: `T` and 2-30 uppercase letters or digits. */
function slackTeamId(value: unknown): string {
  if (typeof value !== "string" || !SLACK_TEAM_ID.test(value))
    refuse("slack.teamId must be a Slack team id (T followed by 2-30 A-Z0-9)");
  return value;
}

/**
 * `coder`: both keys required and nothing else, so a key this build does not
 * use (an `apiToken`, say) refuses rather than sits unread. The refusal names
 * the field, never a value.
 */
function coderPreset(value: unknown, issuer: string): CoderPreset | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null || Array.isArray(value))
    refuse("coder must be an object");
  const raw = value as Record<string, unknown>;
  for (const key of Object.keys(raw))
    if (!CODER_KEYS.has(key))
      refuse("coder takes only googleClientId and automaticApproval");
  const googleClientId = text(raw.googleClientId, "coder.googleClientId");
  if (typeof raw.automaticApproval !== "boolean")
    refuse("coder.automaticApproval must be true or false");
  if (issuer !== GOOGLE_ISSUER)
    refuse(`coder needs oidc.issuer ${GOOGLE_ISSUER}`);
  return { googleClientId, automaticApproval: raw.automaticApproval };
}

/**
 * `github`: exactly `{clientId}`, so a `clientSecret`, `appId` or key file put
 * here by mistake refuses rather than sits unread. The refusal names the
 * field, never a value.
 */
function forgejoPreset(value: unknown): ForgejoPreset | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null || Array.isArray(value))
    refuse("forgejo must be an object");
  const raw = value as Record<string, unknown>;
  for (const key of Object.keys(raw))
    if (key !== "baseUrl") refuse("forgejo takes only baseUrl");
  const baseUrl = normalizeForgejoInstance(raw.baseUrl);
  if (baseUrl === undefined)
    refuse(
      "forgejo.baseUrl must be an https:// URL with no user, query or fragment",
    );
  return { baseUrl };
}

/**
 * `pandeck`: all four keys and nothing else; the refusal names the field,
 * never a value (the token among them).
 */
function pandeckPreset(value: unknown): PandeckPreset | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null || Array.isArray(value))
    refuse("pandeck must be an object");
  const raw = value as Record<string, unknown>;
  for (const key of Object.keys(raw))
    if (!PANDECK_KEYS.has(key))
      refuse("pandeck takes only coderUrl, token, templateId and appSlug");
  const url = httpsUrl(raw.coderUrl, "pandeck.coderUrl");
  if (url.href !== `${url.origin}/`)
    refuse("pandeck.coderUrl must be https://host[:port] with no path");
  const token = text(raw.token, "pandeck.token");
  const templateId = text(raw.templateId, "pandeck.templateId");
  if (!UUID.test(templateId)) refuse("pandeck.templateId must be a UUID");

  const appSlug = text(raw.appSlug, "pandeck.appSlug");
  if (!CODER_NAME.test(appSlug))
    refuse("pandeck.appSlug must be a Coder app slug");
  return {
    coderUrl: url.origin,
    token,
    templateId: templateId.toLowerCase(),
    appSlug,
  };
}

function coderWorkspacePreset(value: unknown): { url: string } | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null || Array.isArray(value))
    refuse("coderWorkspaces must be an object");
  const raw = value as Record<string, unknown>;
  if (Object.keys(raw).some((key) => key !== "url"))
    refuse("coderWorkspaces takes only url");
  // Check spelling before URL can normalize away a path, empty query or userinfo.
  const url = raw.url;
  if (
    typeof url === "string" &&
    /^https:\/\/[^/?#@\s\\\p{Cc}]+\/?(?![\s\S])/iu.test(url)
  ) {
    const parsed = URL.parse(url);
    if (parsed && parsed.port !== "0") return { url: parsed.origin };
  }
  refuse("coderWorkspaces.url must be an HTTPS origin");
}

function githubPreset(value: unknown): GithubPreset | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null || Array.isArray(value))
    refuse("github must be an object");
  const raw = value as Record<string, unknown>;
  for (const key of Object.keys(raw))
    if (!GITHUB_KEYS.has(key)) refuse("github takes only clientId");
  return { clientId: text(raw.clientId, "github.clientId") };
}

/**
 * `google.scopes`: up to 64 printable-ASCII strings without spaces, case
 * kept, duplicates dropped, `openid` and `email` put first when missing. The
 * refusal names the field only, never an entry.
 */
function googleScopes(value: unknown): string[] {
  if (value === undefined) return [...DEFAULT_GOOGLE_SCOPES];
  if (
    !Array.isArray(value) ||
    value.length > MAX_SCOPES ||
    value.some((v) => typeof v !== "string" || !SCOPE.test(v))
  )
    refuse(
      `google.scopes must be a list of at most ${MAX_SCOPES} scopes, each 1-128 printable characters without spaces`,
    );
  const scopes = [...new Set(value as string[])];
  return [
    ...GOOGLE_IDENTITY_SCOPES.filter((scope) => !scopes.includes(scope)),
    ...scopes,
  ];
}

function googlePreset(value: unknown): GooglePreset | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null || Array.isArray(value))
    refuse("google must be an object");
  const raw = value as Record<string, unknown>;
  return {
    ...(raw.clientId !== undefined
      ? { clientId: text(raw.clientId, "google.clientId") }
      : {}),
    ...(raw.clientSecret !== undefined
      ? { clientSecret: text(raw.clientSecret, "google.clientSecret") }
      : {}),
    scopes: googleScopes(raw.scopes),
  };
}

/** Reads and checks the UI config at `file`; throws `GatewayWebConfigError`. */
export function loadGatewayWebConfig(file: string): GatewayWebConfig {
  let mode: number;
  try {
    mode = statSync(file).mode;
  } catch {
    refuse("the file cannot be read");
  }
  if ((mode & 0o077) !== 0)
    refuse("the file must not be accessible by group or others (chmod 600)");
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  } catch {
    refuse("the file is not valid JSON");
  }
  if (typeof raw !== "object" || raw === null)
    refuse("the file must hold an object");

  const port = raw.port ?? 443;
  if (typeof port !== "number" || !Number.isInteger(port) || port < 0)
    refuse("port must be an integer from 0 to 65535");
  if (port > 65_535) refuse("port must be an integer from 0 to 65535");

  const origin = httpsUrl(raw.publicOrigin, "publicOrigin");
  if (origin.href !== `${origin.origin}/` || raw.publicOrigin !== origin.origin)
    refuse("publicOrigin must be https://host[:port] with no path");

  if (typeof raw.oidc !== "object" || raw.oidc === null)
    refuse("oidc must be an object");
  const oidc = raw.oidc as Record<string, unknown>;
  httpsUrl(oidc.issuer, "oidc.issuer");
  const clientId = text(oidc.clientId, "oidc.clientId");
  const clientSecret = text(oidc.clientSecret, "oidc.clientSecret");
  const allow = allowRule(raw.allow);
  const atlassian = atlassianPreset(raw.atlassian);
  const slack = slackPreset(raw.slack);
  const issuer = text(oidc.issuer, "oidc.issuer");
  const coder = coderPreset(raw.coder, issuer);
  const coderWorkspaces = coderWorkspacePreset(raw.coderWorkspaces);
  const github = githubPreset(raw.github);
  const githubPersonalTokens =
    raw.githubPersonalTokens === undefined ? false : raw.githubPersonalTokens;
  if (typeof githubPersonalTokens !== "boolean")
    refuse("githubPersonalTokens must be true or false");
  const google = googlePreset(raw.google);
  const forgejo = forgejoPreset(raw.forgejo);
  const pandeck = pandeckPreset(raw.pandeck);
  const context7 = raw.context7 === undefined ? false : raw.context7;
  if (typeof context7 !== "boolean") refuse("context7 must be true or false");
  const braveSearch = raw.braveSearch === undefined ? false : raw.braveSearch;
  if (typeof braveSearch !== "boolean")
    refuse("braveSearch must be true or false");
  const tempo = raw.tempo === undefined ? false : raw.tempo;
  if (typeof tempo !== "boolean") refuse("tempo must be true or false");
  const mcpOAuth = raw.mcpOAuth === undefined ? false : raw.mcpOAuth;
  if (typeof mcpOAuth !== "boolean") refuse("mcpOAuth must be true or false");

  const certPem = pem(raw.certFile, "certFile");
  const keyPem = pem(raw.keyFile, "keyFile");
  const distDir =
    raw.distDir === undefined ? defaultDistDir() : text(raw.distDir, "distDir");
  if (!existsSync(join(distDir, "gateway.html")))
    refuse("distDir holds no gateway.html (run pnpm run build)");

  return {
    port,
    publicOrigin: origin.origin,
    certPem,
    keyPem,
    distDir,
    oidc: { issuer, clientId, clientSecret },
    allow,
    ...(atlassian ? { atlassian } : {}),
    ...(slack ? { slack } : {}),
    ...(coder ? { coder } : {}),
    ...(coderWorkspaces ? { coderWorkspaces } : {}),
    ...(github ? { github } : {}),
    githubPersonalTokens,
    ...(google ? { google } : {}),
    ...(forgejo ? { forgejo } : {}),
    context7,
    braveSearch,
    tempo,
    mcpOAuth,
    ...(pandeck ? { pandeck } : {}),
  };
}

/**
 * The lowercased email of an ID token the rule admits, else undefined:
 * `email_verified` must be the boolean `true`, `email` a string matching an
 * exact address or a domain, and every configured claim equal.
 */
export function admittedEmail(
  allow: AllowRule,
  claims: Record<string, unknown>,
): string | undefined {
  if (claims.email_verified !== true) return undefined;
  if (typeof claims.email !== "string") return undefined;
  const email = claims.email.trim().toLowerCase();
  const at = email.lastIndexOf("@");
  if (at <= 0 || at === email.length - 1) return undefined;
  if (
    !allow.emails.includes(email) &&
    !allow.emailDomains.includes(email.slice(at + 1))
  )
    return undefined;
  for (const [name, expected] of Object.entries(allow.claims))
    if (claims[name] !== expected) return undefined;
  return email;
}
