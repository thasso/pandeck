// @vitest-environment jsdom
import { act } from "react";
import { describe, expect, it, vi } from "vitest";
import type { CredentialProfileSummary } from "@assistant/shared";
import { firstAccountSteps } from "../lib/firstRun.ts";
import { stubMatchMedia } from "../test/matchMedia.ts";
import { mount } from "../test/mount.tsx";
import { FirstRunWelcome, GATEWAY_SLOW_MS } from "./FirstRunWelcome.tsx";

stubMatchMedia();

const pendingClaude: CredentialProfileSummary = {
  id: "cp_claude",
  name: "Claude",
  provider: "claude",
  enabled: true,
  enterprise: false,
  status: "connecting",
  health: { state: "unknown", since: null },
  createdAt: 1,
  updatedAt: 1,
};

describe("FirstRunWelcome", () => {
  it("greets as an assistant message and offers every first account kind", () => {
    const onStep = vi.fn();
    const { container } = mount(
      <FirstRunWelcome
        assistantName="Larry"
        steps={firstAccountSteps([], {})}
        busyKind={null}
        error={null}
        onStep={onStep}
      />,
    );
    expect(container.querySelector("h1")?.textContent).toBe(
      "Welcome to Pandeck",
    );
    const greeting = container.querySelector('[data-role="assistant"]');
    expect(greeting?.textContent).toContain("I’m Larry,");
    expect(container.querySelector("h2")?.textContent).toBe(
      "Connect your first AI account",
    );
    const labels = [...container.querySelectorAll("button")].map((button) =>
      button.getAttribute("aria-label"),
    );
    expect(labels).toEqual([
      "Sign in: Claude",
      "Sign in: OpenAI",
      "Set up: OpenAI-compatible endpoint",
    ]);
    act(() =>
      container
        .querySelector<HTMLButtonElement>('[aria-label="Sign in: OpenAI"]')
        ?.click(),
    );
    expect(onStep).toHaveBeenCalledWith({
      kind: "openai-codex",
      action: "create",
    });
  });

  it("continues an earlier account, and holds the other rows while one runs", () => {
    const { container } = mount(
      <FirstRunWelcome
        assistantName="Ada"
        steps={firstAccountSteps([pendingClaude], {})}
        busyKind="claude"
        error="The account could not be created."
        onStep={() => {}}
      />,
    );
    expect(container.textContent).toContain("I’m Ada,");
    expect(container.textContent).toContain(
      "“Claude” is still waiting for its sign-in.",
    );
    const claude = container.querySelector<HTMLButtonElement>(
      '[aria-label="Continue sign-in: Claude"]',
    );
    expect(claude?.getAttribute("aria-busy")).toBe("true");
    expect(
      container.querySelector<HTMLButtonElement>(
        '[aria-label="Sign in: OpenAI"]',
      )?.disabled,
    ).toBe(true);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "The account could not be created.",
    );
  });

  it("on a gateway client waits for the gateway, then says it cannot reach it", () => {
    vi.useFakeTimers();
    try {
      const { container } = mount(
        <FirstRunWelcome
          assistantName="Larry"
          gateway={{ connected: false }}
          steps={firstAccountSteps([], {})}
          busyKind={null}
          error={null}
          onStep={() => {}}
        />,
      );
      expect(container.querySelector("h2")?.textContent).toBe(
        "Connecting to your Pandeck gateway",
      );
      expect(container.querySelector('[aria-busy="true"]')).not.toBeNull();
      expect(container.textContent).toContain("I have to reach it first");
      expect(container.querySelectorAll("button")).toHaveLength(0);
      act(() => {
        vi.advanceTimersByTime(GATEWAY_SLOW_MS);
      });
      expect(container.querySelector("h2")?.textContent).toBe(
        "Can’t reach your Pandeck gateway",
      );
      expect(container.querySelector('[aria-busy="true"]')).toBeNull();
      expect(container.querySelector('[role="alert"]')?.textContent).toContain(
        "It keeps trying",
      );
      expect(container.querySelectorAll("button")).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("with a gateway page makes the page the way on, and sign-in here the fallback", () => {
    const onStep = vi.fn();
    const { container } = mount(
      <FirstRunWelcome
        assistantName="Larry"
        gateway={{ connected: true, pageOrigin: "https://gateway.example" }}
        steps={firstAccountSteps([], {})}
        busyKind={null}
        error={null}
        onStep={onStep}
      />,
    );
    expect(container.querySelector("h2")?.textContent).toBe(
      "Connect your AI subscription",
    );
    const page = container.querySelector("a");
    expect(page?.textContent).toContain("Open your gateway’s page");
    expect(page?.getAttribute("href")).toBe("https://gateway.example");
    expect(page?.getAttribute("target")).toBe("_blank");
    // No in-app sign-in until asked for.
    expect(
      [...container.querySelectorAll("button")].map((b) => b.textContent),
    ).toEqual(["Or connect one from here"]);
    act(() => container.querySelector("button")!.click());
    act(() =>
      container
        .querySelector<HTMLButtonElement>('[aria-label="Sign in: Claude"]')!
        .click(),
    );
    expect(onStep).toHaveBeenCalledWith({ kind: "claude", action: "create" });
  });

  it("with a gateway page keeps a row that continues an account in view", () => {
    const { container } = mount(
      <FirstRunWelcome
        assistantName="Larry"
        gateway={{ connected: true, pageOrigin: "https://gateway.example" }}
        steps={firstAccountSteps([pendingClaude], {})}
        busyKind={null}
        error={null}
        onStep={() => {}}
      />,
    );
    expect(
      container.querySelector('[aria-label="Continue sign-in: Claude"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[aria-label="Sign in: OpenAI"]'),
    ).toBeNull();
  });

  it("with a gateway that named no page, signs in here and says where accounts are kept", () => {
    const { container } = mount(
      <FirstRunWelcome
        assistantName="Larry"
        gateway={{ connected: true }}
        steps={firstAccountSteps([], {})}
        busyKind={null}
        error={null}
        onStep={() => {}}
      />,
    );
    expect(container.querySelector("h2")?.textContent).toBe(
      "Connect your first AI account",
    );
    expect(container.textContent).toContain("kept on your Pandeck gateway");
    expect(container.querySelector("a")).toBeNull();
    expect(container.querySelectorAll("button")).toHaveLength(3);
  });

  it("a standalone install is unchanged", () => {
    const { container } = mount(
      <FirstRunWelcome
        assistantName="Larry"
        steps={firstAccountSteps([], {})}
        busyKind={null}
        error={null}
        onStep={() => {}}
      />,
    );
    expect(container.textContent).not.toContain("Pandeck gateway");
    expect(container.querySelectorAll("button")).toHaveLength(3);
  });
});
