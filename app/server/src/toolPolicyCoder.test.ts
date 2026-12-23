import { afterEach, expect, test, vi } from "vitest";

// Keep these isolated from the integration suites' boot config and registry.
afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

test.each([
  [undefined, false],
  ["/fixture/relay.sock,4312", true],
] as const)(
  "Coder exposure comes only from the boot relay setting %s",
  async (relay, expected) => {
    vi.resetModules();
    vi.stubEnv("ASSISTANT_GATEWAY_RELAY", relay);
    vi.stubEnv("ASSISTANT_GATEWAY", "1");
    const { currentIntegrationToolGates } =
      await import("./tools/toolPolicy.ts");
    expect(currentIntegrationToolGates().gatewayCoder).toBe(expected);
    vi.stubEnv(
      "ASSISTANT_GATEWAY_RELAY",
      expected ? undefined : "/fixture/new.sock,4313",
    );
    expect(currentIntegrationToolGates().gatewayCoder).toBe(expected);
  },
);
