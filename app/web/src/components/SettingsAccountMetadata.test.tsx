// @vitest-environment jsdom
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { CredentialProfileSummary } from "@assistant/shared";
import { settingsFixture } from "../../component-preview/fixtures/settings.ts";
import { mount } from "../test/mount.tsx";
import { SettingsPage } from "./SettingsPage.tsx";

vi.mock("./common/dialogs.tsx", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useDialogs: () => ({
    confirm: async () => true,
    promptText: async () => "After",
  }),
}));
afterEach(() => vi.unstubAllGlobals());

const before: CredentialProfileSummary = {
  id: "claude-work",
  name: "Before",
  provider: "claude",
  enabled: true,
  enterprise: false,
  status: "ready",
  health: { state: "unknown", since: null },
  createdAt: 0,
  updatedAt: 0,
};
const s4 =
  "The credential gateway didn't confirm this change, so Settings may be out of date. Check the account before trying again.";
const cases = [
  {
    label: "Rename Before",
    patch: { name: "After" },
    after: { name: "After", enabled: true },
  },
  {
    label: "Disable Before",
    patch: { enabled: false },
    after: { name: "Before", enabled: false },
  },
] as const;

async function openSettings(confirmed: boolean) {
  let mirror = before;
  let next = before;
  let reads = 0;
  let deferNextRead = false;
  let finishDeferredRead: (() => void) | undefined;
  const updates: unknown[] = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const path = new URL(url, "http://localhost").pathname;
    if (
      path === `/api/credential-profiles/${before.id}` &&
      init?.method === "PATCH"
    ) {
      const patch = JSON.parse(
        String(init.body),
      ) as Partial<CredentialProfileSummary>;
      updates.push(patch);
      next = { ...before, ...patch };
      if (confirmed) return Response.json({ profile: mirror });
      // The gateway applied it and Pandeck re-listed before answering S4.
      mirror = next;
      return Response.json({ error: s4 }, { status: 400 });
    }
    if (path === "/api/credential-profiles") {
      reads++;
      const listed = mirror;
      if (deferNextRead) {
        deferNextRead = false;
        await new Promise<void>((resolve) => {
          finishDeferredRead = resolve;
        });
      }
      return Response.json({ profiles: [listed] });
    }
    return Response.json({});
  });
  const view = await act(async () =>
    mount(
      <SettingsPage
        {...({
          section: "claude-sdk",
          models: [],
          accountModels: [],
          credentialProfiles: [],
          projects: [],
          settings: settingsFixture,
          onUpdate: () => {},
        } as unknown as Parameters<typeof SettingsPage>[0])}
      />,
    ),
  );
  const control = (label: string) =>
    view.container.querySelector<HTMLElement>(`[aria-label="${label}"]`);
  return {
    control,
    updates,
    reads: () => reads,
    deferNextRead() {
      deferNextRead = true;
    },
    async finishDeferredRead() {
      await act(async () => finishDeferredRead!());
    },
    async repair() {
      mirror = next;
      // useAssistant relays the server's account-card invalidation through these events.
      await act(async () => {
        window.dispatchEvent(new Event("credentialProfilesChanged"));
        window.dispatchEvent(new Event("accountHealthChanged"));
      });
    },
  };
}

it.each(cases)(
  "refreshes $label after the update is not confirmed, leaving S4 on that card",
  async ({ label, patch, after }) => {
    const view = await openSettings(false);
    await act(async () => view.control(label)!.click());
    expect(view.updates).toEqual([patch]);
    const switchLabel = `${after.enabled ? "Disable" : "Enable"} ${after.name}`;
    expect(view.control(switchLabel)?.getAttribute("aria-checked")).toBe(
      String(after.enabled),
    );
    expect(
      view.control(`Rename ${after.name}`)?.closest('[data-slot="card"]')
        ?.textContent,
    ).toContain(s4);
    expect(view.reads()).toBe(2);
    await view.repair();
    expect(
      view.control(`Rename ${after.name}`)?.closest('[data-slot="card"]')
        ?.textContent,
    ).toContain(s4);
    expect(view.reads()).toBe(3);
  },
);

it.each(cases)(
  "refreshes $label on a later account invalidation after confirmed success with a stale list",
  async ({ label, patch, after }) => {
    const view = await openSettings(true);
    await act(async () => view.control(label)!.click());
    expect(view.updates).toEqual([patch]);
    expect(view.control(label)).not.toBeNull();
    expect(view.reads()).toBe(2);
    await view.repair();
    const switchLabel = `${after.enabled ? "Disable" : "Enable"} ${after.name}`;
    expect(view.control(switchLabel)?.getAttribute("aria-checked")).toBe(
      String(after.enabled),
    );
    expect(
      view.control(`Rename ${after.name}`)?.closest('[data-slot="card"]')
        ?.textContent,
    ).not.toContain(s4);
    expect(view.reads()).toBe(3);
  },
);

it("does not let an older list response overwrite the repaired account", async () => {
  const view = await openSettings(true);
  view.deferNextRead();
  await act(async () => view.control("Rename Before")!.click());
  expect(view.reads()).toBe(2);
  await view.repair();
  expect(view.control("Rename After")).not.toBeNull();
  await view.finishDeferredRead();
  expect(view.control("Rename After")).not.toBeNull();
  expect(view.reads()).toBe(3);
});
