import { describe, expect, it } from "vitest";
import type { ServerMessage } from "@assistant/shared";
import { SETTINGS_REGISTRY } from "@assistant/shared/settingsRegistry";
import {
  gatewayOfflineNote,
  gatewayValueHint,
  gatewayValueText,
  settingSourcesOf,
} from "./settingSources.ts";

type SettingsMessage = Extract<ServerMessage, { type: "settings" }>;

const SLOT = [
  "sessionNaming.provider",
  "sessionNaming.modelId",
  "sessionNaming.thinkingLevel",
  "sessionNaming.credentialProfileId",
];

describe("gatewayValueText (C8)", () => {
  it("says On or Off for a boolean", () => {
    expect(
      gatewayValueText(["sessionNaming.enabled"], {
        "sessionNaming.enabled": true,
      }),
    ).toBe("On");
    expect(
      gatewayValueText(["sessionNaming.enabled"], {
        "sessionNaming.enabled": false,
      }),
    ).toBe("Off");
  });

  it("shows numbers and strings as they are", () => {
    expect(
      gatewayValueText(["worktrees.remoteFetchMinutes"], {
        "worktrees.remoteFetchMinutes": 15,
      }),
    ).toBe("15");
    expect(
      gatewayValueText(["profile.displayName"], {
        "profile.displayName": "Ada",
      }),
    ).toBe("Ada");
  });

  it("names an enum option as its own picker labels it (F011)", () => {
    const hint = (path: string, value: string) =>
      gatewayValueText([path], { [path]: value });
    expect(hint("memory.learningMode", "off")).toBe("Off");
    expect(hint("memory.learningMode", "adaptive")).toBe("Adaptive");
    expect(hint("memory.learningMode", "every-turn")).toBe(
      "Every turn — experimental",
    );
    expect(hint("worktrees.defaultMergeStrategy", "squash")).toBe(
      "Squash — one commit on the base branch",
    );
    expect(hint("worktrees.defaultMergeStrategy", "merge")).toBe(
      "Merge commit — keep individual commits",
    );
    expect(hint("worktrees.defaultMergeStrategy", "rebase")).toBe(
      "Rebase + fast-forward — linear history",
    );
    expect(hint("pullRequestReview.agentType", "workshop")).toBe("Workshop");
    // The voice picker lists each voice by its name.
    expect(hint("speechSynthesis.voice", "af_bella")).toBe("af_bella");
  });

  it("covers every registry enum row: labelled, raw in its picker, or a slot leaf", () => {
    const enums = SETTINGS_REGISTRY.filter(
      (d) => d.value?.kind === "enum" && d.scope !== "secret",
    ).map((d) => d.path);
    const rest = enums.filter(
      (path) =>
        path !== "memory.learningMode" &&
        path !== "worktrees.defaultMergeStrategy" &&
        path !== "pullRequestReview.agentType" &&
        path !== "speechSynthesis.voice" &&
        !path.endsWith(".thinkingLevel"),
    );
    expect(rest).toEqual([]);
  });

  it("says None for an empty value and nothing for an absent one", () => {
    expect(
      gatewayValueText(["profile.displayName"], { "profile.displayName": "" }),
    ).toBe("None");
    expect(gatewayValueText(["profile.displayName"], {})).toBeUndefined();
  });

  it("gives a json row no hint", () => {
    expect(
      gatewayValueText(["speechToText.vocabulary"], {
        "speechToText.vocabulary": [{ from: "a", to: "b" }],
      }),
    ).toBeUndefined();
    expect(
      gatewayValueText(["models.hidden", "models.order"], {
        "models.hidden": [],
        "models.order": [],
      }),
    ).toBeUndefined();
  });

  it("names a model slot's gateway model as its picker does", () => {
    const models = [
      { provider: "anthropic", id: "claude-x", name: "Claude X" },
      { provider: "other", id: "claude-x", name: "Other X" },
    ];
    const values = {
      "sessionNaming.provider": "anthropic",
      "sessionNaming.modelId": "claude-x",
      "sessionNaming.thinkingLevel": "low",
      "sessionNaming.credentialProfileId": "",
    };
    expect(gatewayValueText(SLOT, values, models)).toBe("Claude X");
    expect(gatewayValueText(SLOT, values, [])).toBe("claude-x");
    expect(
      gatewayValueText(SLOT, { ...values, "sessionNaming.modelId": "" }),
    ).toBe("None");
  });
});

describe("copy", () => {
  it("fills S6 and S7 verbatim", () => {
    expect(gatewayValueHint("On")).toBe("Gateway value: On");
    expect(gatewayOfflineNote("Today 09:00")).toBe(
      "Can't reach your gateway. Showing the settings it last sent (Today 09:00). Shared settings can't be changed until it's back; settings only on this box still can.",
    );
  });
});

describe("settingSourcesOf", () => {
  it("is empty on a box without a gateway", () => {
    expect(
      settingSourcesOf({ type: "settings", settings: {} } as SettingsMessage),
    ).toEqual({});
  });

  it("keeps the projection a gateway client mode message carries", () => {
    expect(
      settingSourcesOf({
        type: "settings",
        settings: {},
        sharedSettings: { state: "live" },
        settingSources: { "profile.displayName": "gateway" },
        gatewayValues: {},
      } as unknown as SettingsMessage),
    ).toEqual({
      sharedSettings: { state: "live" },
      settingSources: { "profile.displayName": "gateway" },
      gatewayValues: {},
    });
  });
});
