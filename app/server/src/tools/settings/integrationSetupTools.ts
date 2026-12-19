/**
 * Which optional integrations the user can set up from chat, and what each
 * needs (`docs/onboarding.md`, step 3c). Computed from the settings the
 * Settings page shows, so an integration whose Atlassian site or OAuth client
 * the deployment has not configured is reported with that blocker instead of
 * being offered. Read-only: values go through `settings_update`, credentials
 * through `settings_request_input`.
 *
 * On a gateway client most credentials are the gateway's: a section whose
 * projection says `credentialStore: "gateway"` is set up by connecting it on
 * the gateway's page, never through `settings_request_input`, and needs no
 * OAuth client of this server's. Jira is the exception while the gateway does
 * not sign in with Atlassian: its email and token are entered together in
 * Settings → Jira, which forwards them to the gateway.
 *
 * GitHub is not listed: it has its own setup (`github_pat_setup_link`).
 * Context7 and the browser tools are not offered either: Context7 is a coding
 * docs lookup most users never need, and the browser tools need no setup.
 */
import type { AppSettings } from "@assistant/shared";
import {
  settingDescriptor,
  valueAtPath,
  type SettingsSectionId,
} from "@assistant/shared/settingsRegistry";
import { defineAgentTool, jsonResult } from "../../mcp/tool.ts";
import { settingIsSet } from "../../settingsInput.ts";
import { gatewayClientPage } from "../../gatewayStatus.ts";
import type { RemoteGatewayStatusPort } from "../../remoteIntegrations.ts";
import { askGatewayStatus } from "./gatewaySetupStatus.ts";
import { getSettings } from "../../settings.ts";

/** A readonly setting the deployment must make truthy before setup can work. */
interface Requirement {
  path: string;
  missing: string;
  /** Only this server's own credential needs it; the gateway brings its own. */
  localCredential?: true;
}

export interface ChatIntegration {
  section: SettingsSectionId;
  /** The boolean setting that turns it on; its label names the integration. */
  turnOn: string;
  /** Non-secret values to ask for, saved before the credential. */
  ask?: readonly string[];
  /** Asked values the gateway keeps with the credential, so not asked there. */
  gatewayKeeps?: readonly string[];
  /** Non-secret values worth offering, never required. */
  optional?: readonly string[];
  /** The secret or OAuth connection, entered only in its card. */
  credential?: string;
  /** The integration whose sign-in this one uses; it must be set up and on. */
  uses?: SettingsSectionId;
  /**
   * On a gateway client the credential is entered on the gateway's page only
   * while this setting is true; otherwise in this section's Settings form,
   * which forwards it to the gateway together with its other values. Absent,
   * a gateway credential is always the page's.
   */
  gatewayPageOnlyWhen?: string;
  /**
   * Asked values the gateway fixes for its clients: dropped there, with the
   * effective value reported instead, or a blocker when the gateway names
   * none (`emptyMeans`).
   */
  gatewayFixes?: { path: string; emptyMeans: string };
  /**
   * The gateway's status for this credential (client mode): `off` means the
   * gateway does not offer it. Absent, the gateway cannot say beforehand.
   */
  gatewayStatus?: (port: RemoteGatewayStatusPort) => Promise<GatewayStatusView>;
  /**
   * Which of the gateway page's offers (`client.hello`'s `pageOffers`,
   * `PAGE_OFFERS` in `gateway/clientMethods.ts`) it needs there.
   */
  gatewayOffer: string;
  note?: string;
  requires?: readonly Requirement[];
}

/** The part of a gateway status answer setup reads: its state. */
interface GatewayStatusView {
  state: string;
}

/** What the gateway said about each section's credential, by section. */
export type GatewayCredentialStates = ReadonlyMap<SettingsSectionId, string>;

const ATLASSIAN_SITE: Requirement = {
  path: "jira.jiraHost",
  missing: "this server has no Atlassian site configured",
};

/** In the order the setup card offers them. */
export const CHAT_INTEGRATIONS: readonly ChatIntegration[] = [
  {
    section: "forgejo",
    gatewayOffer: "forgejo",
    turnOn: "forgejo.enabled",
    ask: ["forgejo.baseUrl"],
    optional: ["forgejo.defaultOwner"],
    credential: "forgejo.token",
    // The gateway pins the one instance it talks to (`forgejoSettings.ts`).
    gatewayFixes: {
      path: "forgejo.baseUrl",
      emptyMeans: "your gateway names no Forgejo instance",
    },
    gatewayStatus: (port) => port.forgejo(false),
    note: "The access token is created on the Forgejo instance under Settings → Applications, with repository read and write access.",
  },
  {
    section: "jira",
    gatewayOffer: "jira",
    turnOn: "jira.enabled",
    ask: ["jira.atlassianEmail"],
    gatewayKeeps: ["jira.atlassianEmail"],
    credential: "jira.atlassianToken",
    // A gateway that signs in with Atlassian refuses tokens; one that does
    // not takes the email and token from Settings → Jira, together: it
    // refuses a new email without its token (`updateGatewayJira`), so the
    // ask-then-card writes cannot set it up.
    gatewayPageOnlyWhen: "jira.gatewaySignIn",
    requires: [ATLASSIAN_SITE],
  },
  {
    section: "confluence",
    gatewayOffer: "jira",
    turnOn: "confluence.enabled",
    uses: "jira",
    // It signs in with Jira's credentials, which exist only with a Jira site.
    requires: [
      ATLASSIAN_SITE,
      {
        path: "confluence.confluenceHost",
        missing: "this server has no Confluence site configured",
      },
    ],
  },
  {
    section: "google",
    gatewayOffer: "google",
    turnOn: "google.enabled",
    credential: "google.connection",
    gatewayStatus: (port) => port.google(),
    requires: [
      {
        path: "google.oauthClientConfigured",
        missing: "this server has no Google OAuth client configured",
        localCredential: true,
      },
    ],
  },
  {
    section: "slack",
    gatewayOffer: "slack",
    turnOn: "slack.enabled",
    credential: "slack.connection",
    gatewayStatus: (port) => port.slack(),
    requires: [
      {
        path: "slack.oauthClientConfigured",
        missing: "this server has no Slack app configured",
        localCredential: true,
      },
    ],
  },
  {
    section: "tempo",
    gatewayOffer: "tempo",
    turnOn: "tempo.enabled",
    credential: "tempo.connection",
    requires: [
      {
        path: "tempo.oauthClientConfigured",
        missing: "this server has no Tempo OAuth client configured",
        localCredential: true,
      },
      // Only this server's own sign-in runs on the site; the gateway's Tempo
      // reads and tests without it (`tempoSettings.ts`).
      { ...ATLASSIAN_SITE, localCredential: true },
    ],
  },
  {
    section: "web-search",
    gatewayOffer: "brave",
    turnOn: "brave.enabled",
    credential: "brave.apiKey",
    gatewayStatus: (port) => port.apiKey("brave", false),
  },
];

/**
 * Where the user enters the section's credential: through this server's card
 * (`here`), on the gateway's page (`page`), or in the section's Settings form,
 * which forwards it to the gateway (`settings`, client mode only).
 */
function credentialRoute(
  settings: AppSettings,
  integration: ChatIntegration,
): "here" | "page" | "settings" {
  const { turnOn, gatewayPageOnlyWhen } = integration;
  const settingsKey = turnOn.slice(0, turnOn.indexOf("."));
  if (valueAtPath(settings, `${settingsKey}.credentialStore`) !== "gateway")
    return "here";
  if (gatewayPageOnlyWhen === undefined) return "page";
  return valueAtPath(settings, gatewayPageOnlyWhen) === true
    ? "page"
    : "settings";
}

/**
 * Each integration as the tool reports it against `settings` and, on a gateway
 * client, what the gateway said about its credential (`gatewayStates`).
 */
export function chatIntegrationStates(
  settings: AppSettings,
  gatewayStates: GatewayCredentialStates = new Map(),
  /** What the gateway's page offers; null when it did not say. */
  gatewayOffers: readonly string[] | null = null,
) {
  return CHAT_INTEGRATIONS.map((integration) => {
    const { section, turnOn, optional, uses, note } = integration;
    const route = integration.credential
      ? credentialRoute(settings, integration)
      : "here";
    // The credential is the gateway's whichever way it is entered.
    const onGateway = route !== "here";
    const credential = onGateway ? undefined : integration.credential;
    // The Settings form takes its values with the credential, in one save.
    const asked =
      route === "settings"
        ? undefined
        : integration.ask?.filter(
            (path) => !(onGateway && integration.gatewayKeeps?.includes(path)),
          );
    const fixed = onGateway ? integration.gatewayFixes : undefined;
    const fixedValue = fixed ? valueAtPath(settings, fixed.path) : undefined;
    const kept = asked?.filter((path) => path !== fixed?.path);
    const ask = kept && kept.length > 0 ? kept : undefined;
    // Only a page route can ask the gateway beforehand; `unknown` otherwise.
    const gatewayState =
      route === "page"
        ? (gatewayStates.get(section) ??
          (integration.gatewayStatus ? "unavailable" : "unknown"))
        : undefined;
    const blockers = (integration.requires ?? [])
      .filter((requirement) => !(onGateway && requirement.localCredential))
      .filter(({ path }) => !valueAtPath(settings, path))
      .map(({ missing }) => missing);
    if (fixed && !fixedValue) blockers.push(fixed.emptyMeans);
    // A credential kept on the gateway does not prove its page offers it.
    const settingsKey = turnOn.slice(0, turnOn.indexOf("."));
    const viaGateway =
      valueAtPath(settings, `${settingsKey}.credentialStore`) === "gateway";
    if (
      gatewayState === "off" ||
      (viaGateway &&
        gatewayOffers !== null &&
        !gatewayOffers.includes(integration.gatewayOffer))
    )
      blockers.push("your gateway does not offer it");
    const credentialDescriptor = integration.credential
      ? settingDescriptor(integration.credential)
      : undefined;
    return {
      section,
      name: settingDescriptor(turnOn)?.label ?? section,
      on: valueAtPath(settings, turnOn) === true,
      ...(credentialDescriptor && route !== "page"
        ? { credentialSet: settingIsSet(credentialDescriptor, settings) }
        : {}),
      ...(gatewayState ? { gatewayState } : {}),
      ...(blockers.length > 0
        ? {
            available: false,
            blocker: `${blockers.join("; ")}. Only the ${onGateway ? "gateway's or this server's" : "server's"} deployment config can change that.`,
          }
        : {
            available: true,
            setup: {
              ...(ask ? { ask } : {}),
              ...(optional ? { optional } : {}),
              ...(fixed && typeof fixedValue === "string" && fixedValue
                ? { fixed: { [fixed.path]: fixedValue } }
                : {}),
              ...(credential ? { credential } : {}),
              ...(route === "page" ? { connectOnGateway: true as const } : {}),
              ...(route === "settings"
                ? { connectInSettings: `/settings/${section}` }
                : {}),
              ...(uses ? { uses } : {}),
              turnOn,
              test: section,
              ...(note ? { note } : {}),
            },
          }),
    };
  });
}

/**
 * What the gateway says about each credential connected on its page, asked
 * in parallel and each bounded (`askGatewayStatus`); a section it cannot be
 * asked about is left out.
 */
export async function gatewayCredentialStates(
  settings: AppSettings,
): Promise<Map<SettingsSectionId, string>> {
  const states = new Map<SettingsSectionId, string>();
  await Promise.all(
    CHAT_INTEGRATIONS.map(async (integration) => {
      const ask = integration.gatewayStatus;
      if (!ask || credentialRoute(settings, integration) !== "page") return;
      states.set(integration.section, (await askGatewayStatus(ask)).state);
    }),
  );
  return states;
}

const integrationSetupReadTool = defineAgentTool<Record<string, unknown>>({
  name: "integration_setup_read",
  label: "Integrations to Set Up",
  description:
    "The optional integrations the user can set up from chat, whether each is on and its credential set, and how to set it up. setup.fixed values are set by the gateway: never ask for them. One that is not available names its blocker: explain it, never ask for credentials it cannot use. Set up one chosen integration at a time: save its setup.ask values (and setup.optional ones the user wants) with settings_update first, then request setup.credential with settings_request_input, never in chat; with setup.connectOnGateway instead, the user connects it on their Pandeck gateway's page (`gateway.page`): gatewayState is the gateway's credential state (connected, absent, a problem; unknown or unavailable when it could not say); one the gateway does not offer is already unavailable, except when gateway.offersKnown is false (an older gateway): then if its page has no card for it, say so and skip it. With setup.connectInSettings they enter its values and credential together in that Settings form (share it as a link); either way they tell you when it is done. Once the credential is in place, turn setup.turnOn on and test setup.test in one settings_update. setup.uses names the integration whose sign-in it shares, which must be set up and on first: ask before setting that one up if the user did not choose it. Never turn on one the user did not choose.",
  parameters: { type: "object", additionalProperties: false, properties: {} },
  execute: async () => {
    const gateway = gatewayClientPage();
    const settings = getSettings();
    const states = gateway
      ? await gatewayCredentialStates(settings)
      : new Map<SettingsSectionId, string>();
    return jsonResult({
      integrations: chatIntegrationStates(
        settings,
        states,
        gateway?.offers ?? null,
      ),
      ...(gateway
        ? {
            gateway: {
              page: gateway.pageOrigin,
              offersKnown: gateway.offers !== null,
            },
          }
        : {}),
    });
  },
});

export const integrationSetupTools = [integrationSetupReadTool];
