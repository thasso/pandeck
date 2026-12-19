// @vitest-environment jsdom
import { act } from "react";
import { describe, expect, it, vi } from "vitest";
import { stubMatchMedia } from "../test/matchMedia.ts";
import { mount } from "../test/mount.tsx";
import { AssistantIntro, GuidedSetupHeader } from "./GuidedSetup.tsx";

stubMatchMedia();

// The dialog renders in a portal, so buttons and text are read off the page.
const buttons = () =>
  [...document.querySelectorAll("button")].map((b) => b.textContent);

const click = (label: string) =>
  act(() =>
    [...document.querySelectorAll("button")]
      .find((b) => b.textContent === label)
      ?.click(),
  );

/** The dialog's confirm: the last "Finish setup" on the page. */
const dialogConfirm = () =>
  [...document.querySelectorAll("button")]
    .filter((b) => b.textContent === "Finish setup")
    .at(-1)!;

describe("GuidedSetupHeader", () => {
  it("asks in the shared dialog before Finish setup ends setup", async () => {
    const onFinish = vi.fn(() => Promise.resolve());
    mount(<GuidedSetupHeader onFinish={onFinish} />);
    expect(buttons()).toEqual(["Finish setup"]);
    click("Finish setup");
    expect(onFinish).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("Skip the rest of setup?");
    click("Keep going");
    expect(document.body.textContent).not.toContain("Skip the rest of setup?");
    click("Finish setup");
    const confirm = dialogConfirm();
    await act(async () => {
      confirm.click();
      await Promise.resolve();
    });
    expect(onFinish).toHaveBeenCalledTimes(1);
  });

  it("keeps a failed finish in the dialog", async () => {
    const onFinish = vi.fn(() => Promise.reject(new Error("disk full")));
    mount(<GuidedSetupHeader onFinish={onFinish} />);
    click("Finish setup");
    const confirm = dialogConfirm();
    await act(async () => {
      confirm.click();
      await Promise.resolve();
    });
    expect(document.body.textContent).toContain("Skip the rest of setup?");
    expect(document.body.textContent).toContain("disk full");
  });
});

describe("AssistantIntro", () => {
  it("introduces the saved name and what to ask", () => {
    const { container } = mount(<AssistantIntro assistantName="Ada" />);
    const text = container.textContent ?? "";
    expect(text).toContain("I’m Ada,");
    expect(text).toContain("What can you help me with?");
    expect(text).toContain("Help me connect GitHub");
  });
});
