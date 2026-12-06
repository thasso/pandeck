import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { UsageIndicator } from "@assistant/shared/usage";
import {
  HeaderUsageMeters,
  type HeaderUsageAccount,
} from "./HeaderUsageMeters.tsx";

function indicator(
  profileId: string,
  overrides: Partial<UsageIndicator> = {},
): UsageIndicator {
  return {
    profileId,
    provider: "claude",
    refreshing: false,
    fetchedAt: Date.now() - 60_000,
    limitsAvailable: true,
    short: { usedPct: 62, resetsAt: null },
    long: { usedPct: 41, resetsAt: null },
    ...overrides,
  };
}

const render = (
  accounts: HeaderUsageAccount[],
  indicators: UsageIndicator[] | null,
) =>
  renderToStaticMarkup(
    <HeaderUsageMeters
      accounts={accounts}
      indicators={indicators}
      onOpenUsage={() => {}}
      dragRegion={false}
    />,
  );

describe("HeaderUsageMeters", () => {
  it("draws two meters per account, with the numbers only in the accessible name", () => {
    const html = render(
      [{ id: "a", name: "Default", provider: "claude" }],
      [indicator("a")],
    );
    expect(html).toContain("width:62%");
    expect(html).toContain("width:41%");
    expect(html).not.toContain(">62%<");
    expect(html).toContain("Default (Claude): 5-hour 62%, weekly 41%");
  });

  it("labels same-provider accounts with initials, and a lone provider with none", () => {
    const html = render(
      [
        { id: "a", name: "Default", provider: "claude" },
        { id: "b", name: "Private account", provider: "claude" },
        { id: "c", name: "Work", provider: "openai-codex" },
      ],
      [
        indicator("a"),
        indicator("b"),
        indicator("c", { provider: "openai-codex" }),
      ],
    );
    expect(html).toContain(">D<");
    expect(html).toContain(">PA<");
    expect(html).not.toContain(">W<");
  });

  it("leaves out an account without plan limits, and renders nothing when none is left", () => {
    const accounts: HeaderUsageAccount[] = [
      { id: "a", name: "API key", provider: "claude" },
    ];
    const html = render(accounts, [indicator("a", { limitsAvailable: false })]);
    expect(html).not.toContain("<button");
    // Before the first snapshot the account shows, pending.
    expect(render(accounts, null)).toContain("animate-pulse");
  });
});
