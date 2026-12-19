import assert from "node:assert/strict";
import { describe, test } from "vitest";
import type { AppSettings } from "@assistant/shared";
import {
  settingDescriptor,
  type SettingsSectionId,
} from "@assistant/shared/settingsRegistry";
import {
  installRemoteGatewayStatusPort,
  type RemoteGatewayStatusPort,
} from "../../remoteIntegrations.ts";
import { getSettings } from "../../settings.ts";
import { TESTABLE_SETTINGS_SECTIONS } from "../../settingsService.ts";
import {
  CHAT_INTEGRATIONS,
  chatIntegrationStates,
  gatewayCredentialStates,
  integrationSetupTools,
} from "./integrationSetupTools.ts";

/** The current settings with the deployment's Atlassian site and OAuth clients set or not. */
function deployment(configured: boolean): AppSettings {
  const settings = structuredClone(getSettings());
  settings.jira.jiraHost = configured ? "example.atlassian.net" : "";
  settings.confluence.confluenceHost = configured
    ? "example.atlassian.net"
    : "";
  settings.google.oauthClientConfigured = configured;
  settings.slack.oauthClientConfigured = configured;
  settings.tempo.oauthClientConfigured = configured;
  return settings;
}

/** One reported integration, either shape. */
interface Reported {
  section: string;
  name: string;
  on: boolean;
  credentialSet?: boolean;
  available: boolean;
  blocker?: string;
  gatewayState?: string;
  setup?: {
    fixed?: Record<string, string>;
    ask?: readonly string[];
    credential?: string;
    connectOnGateway?: true;
    connectInSettings?: string;
    turnOn: string;
  };
}

const bySection = (settings: AppSettings) =>
  new Map<string, Reported>(
    chatIntegrationStates(settings).map((entry) => [entry.section, entry]),
  );

describe("integration_setup_read", () => {
  test("every path it names is a real setting of the right kind", () => {
    for (const integration of CHAT_INTEGRATIONS) {
      const turnOn = settingDescriptor(integration.turnOn);
      assert.equal(turnOn?.access, "value", integration.turnOn);
      assert.equal(turnOn?.value?.kind, "boolean", integration.turnOn);
      assert.equal(turnOn?.section, integration.section);
      for (const path of [
        ...(integration.ask ?? []),
        ...(integration.optional ?? []),
      ]) {
        assert.equal(settingDescriptor(path)?.access, "value", path);
        assert.equal(settingDescriptor(path)?.section, integration.section);
      }
      if (integration.credential) {
        const credential = settingDescriptor(integration.credential);
        assert.ok(
          credential?.access === "secret" || credential?.access === "oauth",
          integration.credential,
        );
      }
      for (const { path } of integration.requires ?? [])
        assert.equal(settingDescriptor(path)?.access, "readonly", path);
      assert.ok(TESTABLE_SETTINGS_SECTIONS.includes(integration.section));
    }
  });

  test("offers no GitHub, Context7 or browser setup", () => {
    const sections = CHAT_INTEGRATIONS.map((i) => i.section);
    assert.deepEqual(sections, [
      "forgejo",
      "jira",
      "confluence",
      "google",
      "slack",
      "tempo",
      "web-search",
    ]);
  });

  test("without an Atlassian site or OAuth clients, only Forgejo and web search are available", () => {
    const states = bySection(deployment(false));
    assert.equal(states.get("forgejo")?.available, true);
    assert.equal(states.get("web-search")?.available, true);
    for (const section of ["jira", "confluence", "google", "slack", "tempo"]) {
      const entry = states.get(section);
      assert.equal(entry?.available, false, section);
      assert.match(entry?.blocker ?? "", /deployment config/, section);
      assert.ok(!("setup" in entry!), `${section} offers no setup steps`);
    }
    assert.match(states.get("google")!.blocker!, /Google OAuth client/);
    assert.match(
      states.get("tempo")!.blocker!,
      /Tempo OAuth client.*Atlassian/,
    );
  });

  test("a Confluence site without a Jira site leaves Confluence unavailable", () => {
    // ASSISTANT_CONFLUENCE_HOST set, JIRA_HOST empty: Confluence would have
    // no Jira credentials to sign in with.
    const settings = deployment(true);
    settings.jira.jiraHost = "";
    const states = bySection(settings);
    assert.equal(states.get("confluence")?.available, false);
    assert.match(states.get("confluence")!.blocker!, /Atlassian site/);
    assert.equal(states.get("jira")?.available, false);
  });

  test("a configured deployment makes each available with its steps", () => {
    const states = bySection(deployment(true));
    for (const entry of states.values())
      assert.equal(entry.available, true, entry.section);
    assert.deepEqual(states.get("forgejo")?.setup, {
      ask: ["forgejo.baseUrl"],
      optional: ["forgejo.defaultOwner"],
      credential: "forgejo.token",
      turnOn: "forgejo.enabled",
      test: "forgejo",
      note: CHAT_INTEGRATIONS[0]!.note,
    });
    assert.deepEqual(states.get("confluence")?.setup, {
      uses: "jira",
      turnOn: "confluence.enabled",
      test: "confluence",
    });
    assert.equal(states.get("jira")?.setup?.credential, "jira.atlassianToken");
    assert.equal(states.get("google")?.setup?.credential, "google.connection");
    assert.equal(states.get("web-search")?.setup?.turnOn, "brave.enabled");
    assert.equal(states.get("web-search")?.name, "Web search");
  });

  test("reports whether each is on and its credential set", () => {
    const settings = deployment(true);
    settings.brave.enabled = true;
    settings.brave.apiKeyConfigured = true;
    settings.slack.connected = false;
    const states = bySection(settings);
    assert.equal(states.get("web-search")?.on, true);
    assert.equal(states.get("web-search")?.credentialSet, true);
    assert.equal(states.get("slack")?.credentialSet, false);
    assert.ok(!("credentialSet" in states.get("confluence")!));
  });

  test("on a gateway client the gateway's credentials connect on its page", () => {
    const settings = deployment(false);
    settings.jira.jiraHost = "example.atlassian.net";
    settings.jira.gatewaySignIn = true;
    for (const section of [
      settings.jira,
      settings.google,
      settings.slack,
      settings.tempo,
      settings.forgejo,
      settings.brave,
    ])
      section.credentialStore = "gateway";
    const states = bySection(settings);
    const jira = states.get("jira")!;
    assert.equal(jira.available, true);
    assert.equal(jira.setup?.credential, undefined);
    assert.equal(jira.setup?.connectOnGateway, true);
    // The gateway keeps the Atlassian email with its sign-in.
    assert.equal(jira.setup?.ask, undefined);
    assert.ok(!("credentialSet" in jira));
    // The gateway brings its own OAuth clients; this server needs none.
    assert.equal(states.get("google")?.available, true);
    assert.equal(states.get("slack")?.setup?.connectOnGateway, true);
    assert.equal(states.get("tempo")?.available, true);
    // The gateway's Tempo needs no Atlassian site of this server's.
    settings.jira.jiraHost = "";
    assert.equal(bySection(settings).get("tempo")?.available, true);
    // Jira itself still runs on this server's site.
    assert.equal(bySection(settings).get("jira")?.available, false);
    // The gateway pins Forgejo's instance; with none it is not offered.
    assert.equal(states.get("forgejo")?.available, false);
    assert.match(states.get("forgejo")!.blocker!, /names no Forgejo instance/);
    assert.equal(states.get("web-search")?.setup?.connectOnGateway, true);
  });

  test("on a gateway client the gateway's instance is fixed, never asked", () => {
    const settings = deployment(true);
    settings.forgejo.credentialStore = "gateway";
    settings.forgejo.baseUrl = "https://git.example";
    const forgejo = bySection(settings).get("forgejo")!;
    assert.equal(forgejo.available, true);
    assert.equal(forgejo.setup?.ask, undefined);
    assert.deepEqual(forgejo.setup?.fixed, {
      "forgejo.baseUrl": "https://git.example",
    });
  });

  test("on a gateway client what the gateway said decides what is offered", () => {
    const settings = deployment(false);
    settings.jira.jiraHost = "example.atlassian.net";
    for (const section of [
      settings.slack,
      settings.google,
      settings.tempo,
      settings.brave,
    ])
      section.credentialStore = "gateway";
    const states = new Map<SettingsSectionId, string>([
      ["web-search", "off"],
      ["slack", "connected"],
    ]);
    const reported = new Map(
      chatIntegrationStates(settings, states).map((entry) => [
        entry.section,
        entry as Reported,
      ]),
    );
    assert.equal(reported.get("web-search")?.available, false);
    assert.match(reported.get("web-search")!.blocker!, /does not offer/);
    assert.equal(reported.get("slack")?.gatewayState, "connected");
    assert.equal(reported.get("slack")?.available, true);
    // Asked but unanswered, or never askable: neither is offered for sure.
    assert.equal(reported.get("google")?.gatewayState, "unavailable");
    assert.equal(reported.get("tempo")?.gatewayState, "unknown");
  });

  test("a gateway without Atlassian sign-in takes Jira's email and token in Settings, together", () => {
    const settings = deployment(true);
    settings.jira.credentialStore = "gateway";
    settings.jira.gatewaySignIn = false;
    const jira = bySection(settings).get("jira")!;
    assert.equal(jira.available, true);
    // Not the ask-then-card writes: the gateway refuses a new email without
    // its token, and the card saves only the token.
    assert.equal(jira.setup?.ask, undefined);
    assert.equal(jira.setup?.credential, undefined);
    assert.equal(jira.setup?.connectOnGateway, undefined);
    assert.equal(jira.setup?.connectInSettings, "/settings/jira");
    assert.equal(typeof jira.credentialSet, "boolean");
  });

  test("asks the gateway about each page credential it can, each bounded", async () => {
    const asked: string[] = [];
    const uninstall = installRemoteGatewayStatusPort({
      apiKey: (service: string) => {
        asked.push(service);
        return Promise.resolve({ state: "off" });
      },
      slack: () => {
        asked.push("slack");
        return Promise.resolve({ state: "absent" });
      },
      google: () => {
        asked.push("google");
        return Promise.reject(new Error("link down"));
      },
      forgejo: () => {
        asked.push("forgejo");
        return Promise.resolve({ state: "absent" });
      },
    } as unknown as RemoteGatewayStatusPort);
    try {
      const settings = deployment(true);
      for (const section of [settings.brave, settings.slack, settings.google])
        section.credentialStore = "gateway";
      const states = await gatewayCredentialStates(settings);
      // Only page credentials: Forgejo here keeps its token on this server.
      assert.deepEqual(asked.sort(), ["brave", "google", "slack"]);
      assert.deepEqual(Object.fromEntries(states), {
        "web-search": "off",
        slack: "absent",
        google: "unavailable",
      });
      const by = new Map(
        chatIntegrationStates(settings, states).map((entry) => [
          entry.section,
          entry as Reported,
        ]),
      );
      assert.equal(by.get("web-search")?.available, false);
      assert.equal(by.get("slack")?.gatewayState, "absent");
      assert.equal(by.get("google")?.gatewayState, "unavailable");
    } finally {
      uninstall();
    }
  });

  test("on a gateway client only what its page offers is available", () => {
    const settings = deployment(false);
    settings.jira.jiraHost = "example.atlassian.net";
    for (const section of [
      settings.jira,
      settings.google,
      settings.slack,
      settings.tempo,
      settings.brave,
    ])
      section.credentialStore = "gateway";
    settings.jira.gatewaySignIn = true;
    // A page with Jira and Tempo only: no Google or Slack sign-in configured,
    // even though their status would read `absent` (no stored login).
    const absent = new Map<SettingsSectionId, string>([
      ["google", "absent"],
      ["slack", "absent"],
    ]);
    const offered = new Map(
      chatIntegrationStates(settings, absent, ["jira", "tempo"]).map(
        (entry) => [entry.section, entry as Reported],
      ),
    );
    assert.equal(offered.get("tempo")?.available, true);
    assert.equal(offered.get("jira")?.available, true);
    for (const section of ["google", "slack", "web-search"] as const) {
      assert.equal(offered.get(section)?.available, false, section);
      assert.match(offered.get(section)!.blocker!, /does not offer/, section);
    }
    // Tempo switched off on the page.
    const noTempo = new Map(
      chatIntegrationStates(settings, absent, ["jira"]).map((entry) => [
        entry.section,
        entry as Reported,
      ]),
    );
    assert.equal(noTempo.get("tempo")?.available, false);
    // An older gateway names no offers: nothing is blocked on them.
    const older = new Map(
      chatIntegrationStates(settings, absent, null).map((entry) => [
        entry.section,
        entry as Reported,
      ]),
    );
    assert.equal(older.get("tempo")?.available, true);
    assert.equal(older.get("google")?.available, true);
  });

  test("the tool answers from the current settings", async () => {
    const result = await integrationSetupTools[0]!.execute({}, {} as never);
    const { integrations } = result.details as {
      integrations: Array<{ section: string }>;
    };
    assert.equal(integrations.length, CHAT_INTEGRATIONS.length);
  });
});
