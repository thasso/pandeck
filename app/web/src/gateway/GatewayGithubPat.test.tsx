// @vitest-environment jsdom
/**
 * The gateway page's GitHub personal access token (Task-1566) over mocked
 * props: nothing where the gateway does not offer it; the part alone in the
 * GitHub section where "Connect GitHub" is not offered; a password field
 * emptied as soon as the token is sent and never filled again; a stored
 * token as its login, kind, date and a fixed text per problem; Check,
 * Replace and Remove (asking first); a fixed text per refusal. The token
 * never reaches the page's text. Every value is fake; the token is built at
 * run time from parts.
 */
import {
  GATEWAY_UI_GITHUB_PAT_PROBLEMS,
  type GatewayUiGithubPat,
} from "@assistant/shared/gatewayUi";
import { act } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { failed, loading, ready } from "../lib/loadState.ts";
import { mount } from "../test/mount.tsx";
import { GatewayApiError } from "./gatewayApi.ts";
import { GatewayGithub } from "./GatewayGithub.tsx";
import type { GatewayGithubPatProps } from "./GatewayGithubPat.tsx";

const PAT = ["gh", "p_"].join("") + "FAKEWEBT1566SENTINEL".padEnd(40, "0");
const ADDED_AT = new Date(2026, 11, 2, 9, 30).getTime();
const STORED: GatewayUiGithubPat = {
  configured: true,
  login: "acme-dev",
  tokenKind: "classic",
  addedAt: ADDED_AT,
};

function patProps(
  over: Partial<GatewayGithubPatProps> = {},
): GatewayGithubPatProps {
  return {
    status: ready<GatewayUiGithubPat | null>({ configured: false }),
    set: vi.fn(() => Promise.resolve(STORED)),
    check: vi.fn(() => Promise.resolve(STORED)),
    clear: vi.fn(() => Promise.resolve()),
    ...over,
  };
}

function view(
  pat: GatewayGithubPatProps,
  offered = false,
): ReturnType<typeof mount> {
  return mount(
    <GatewayGithub
      status={ready({ offered, connected: false })}
      clear={vi.fn(() => Promise.resolve())}
      connect={vi.fn(() =>
        Promise.resolve("https://github.com/login/oauth/authorize"),
      )}
      check={vi.fn(() => Promise.reject(new Error("unused")))}
      navigate={vi.fn()}
      pat={pat}
    />,
  );
}

const text = () => document.body.textContent ?? "";
const button = (label: string) =>
  [...document.querySelectorAll("button")].find(
    (b) => b.textContent === label || b.getAttribute("aria-label") === label,
  );
const dialogButton = (label: string) =>
  [
    ...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'),
  ].find((b) => b.textContent === label);
const field = () =>
  document.querySelector<HTMLInputElement>("#gateway-github-pat");

const MENU = "More actions for the personal access token";

async function choose(label: string) {
  await act(async () => button(MENU)!.click());
  const item = [
    ...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ].find((node) => node.textContent === label);
  expect(item, label).toBeDefined();
  await act(async () => item!.click());
}

async function typeAndSubmit(value: string, submit = "Add") {
  const input = field()!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => button(submit)!.click());
}

afterEach(() => {
  // Whatever happened, the token is nowhere on the page.
  if (document.body.innerHTML.includes(PAT))
    throw new Error("the page showed the token");
});

test("nothing shows where the gateway offers neither GitHub nor tokens, nor before the status is known", () => {
  for (const status of [
    ready<GatewayUiGithubPat | null>(null),
    loading<GatewayUiGithubPat | null>(),
  ]) {
    const v = view(patProps({ status }));
    expect(v.container.innerHTML).toBe("");
    act(() => v.root.unmount());
  }
});

test("without Connect GitHub the token's part stands alone in the GitHub section", () => {
  view(patProps());
  expect(document.querySelector('section[aria-label="GitHub"]')).not.toBeNull();
  expect(
    document.querySelector(
      '[role="group"][aria-label="Personal access token"]',
    ),
  ).not.toBeNull();
  expect(text()).not.toContain("GitHub is not connected.");
  expect(button("Connect GitHub")).toBeUndefined();
  expect(text()).toContain("must belong to the same GitHub account");
});

test("with Connect GitHub both parts show", () => {
  view(patProps(), true);
  expect(text()).toContain("GitHub is not connected.");
  expect(button("Connect GitHub")).toBeDefined();
  expect(field()).not.toBeNull();
});

test("adding: a password field, emptied as the token is sent; one set at a time", async () => {
  let finish!: (value: GatewayUiGithubPat) => void;
  const p = patProps({
    set: vi.fn(
      () =>
        new Promise<GatewayUiGithubPat>((resolve) => {
          finish = resolve;
        }),
    ),
  });
  view(p);
  expect(field()!.type).toBe("password");
  expect(field()!.autocomplete).toBe("off");
  await typeAndSubmit(`  ${PAT}\n`);
  expect(p.set).toHaveBeenCalledWith(PAT);
  expect(field()!.value).toBe("");
  expect(button("Add")!.disabled).toBe(true);
  await act(async () => button("Add")!.click());
  expect(p.set).toHaveBeenCalledTimes(1);
  await act(async () => finish(STORED));
  expect(field()!.value).toBe("");
});

test("a refused set shows its fixed text; the field stays empty", async () => {
  const cases: [unknown, string][] = [
    [
      new GatewayApiError(409, "github_pat_other_user"),
      "belongs to another GitHub account than your GitHub connection",
    ],
    [
      new GatewayApiError(409, "github_identity_unproven"),
      "needs reconnecting before a token can be added",
    ],
    [
      new GatewayApiError(422, "integration_rejected"),
      "GitHub did not accept this token",
    ],
    [
      new GatewayApiError(400, "integration_invalid"),
      "not a GitHub personal access token",
    ],
    [new GatewayApiError(503, "vault_unsealed"), "does not seal credentials"],
    [new GatewayApiError(503, "vault_locked"), "vault is locked"],
    [new GatewayApiError(409, "integration_busy"), "still running"],
    [new Error(`network ${PAT}`), "The token could not be added. Try again."],
  ];
  for (const [err, note] of cases) {
    const p = patProps({ set: vi.fn(() => Promise.reject(err)) });
    const v = view(p);
    await typeAndSubmit(PAT);
    expect(text()).toContain(note);
    expect(field()!.value).toBe("");
    act(() => v.root.unmount());
  }
});

test("a stored token reads as its login, kind and date, with a fixed text per problem", () => {
  const v = view(
    patProps({ status: ready<GatewayUiGithubPat | null>(STORED) }),
  );
  expect(text()).toContain("Token of acme-dev");
  expect(text()).toContain("Classic token, added 2026-12-02");
  expect(text()).toContain("Stored");
  // No field over a stored token until Replace.
  expect(field()).toBeNull();
  act(() => v.root.unmount());
  const expected = {
    rejected: "GitHub no longer accepts this token.",
    other_user: "belongs to another GitHub account than your GitHub connection",
    identity_unproven: "needs reconnecting before the gateway can confirm",
  };
  for (const problem of GATEWAY_UI_GITHUB_PAT_PROBLEMS) {
    const w = view(
      patProps({
        status: ready<GatewayUiGithubPat | null>({ ...STORED, problem }),
      }),
    );
    expect(text()).toContain(expected[problem]);
    expect(text()).toContain("Not used");
    act(() => w.root.unmount());
  }
});

test("Check, Replace and Remove", async () => {
  const p = patProps({ status: ready<GatewayUiGithubPat | null>(STORED) });
  view(p);
  await choose("Check");
  expect(p.check).toHaveBeenCalledTimes(1);

  await choose("Replace");
  expect(field()!.value).toBe("");
  await typeAndSubmit(PAT, "Replace");
  expect(p.set).toHaveBeenCalledWith(PAT);
  // Done: the field closes again.
  expect(field()).toBeNull();

  await choose("Remove");
  expect(text()).toContain("stays valid at GitHub");
  expect(p.clear).not.toHaveBeenCalled();
  await act(async () => dialogButton("Remove")!.click());
  expect(p.clear).toHaveBeenCalledTimes(1);
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});

test("a refused check shows its fixed text; a failed load shows the vault's", async () => {
  const p = patProps({
    status: ready<GatewayUiGithubPat | null>(STORED),
    check: vi.fn(() =>
      Promise.reject(new GatewayApiError(502, "integration_unreachable")),
    ),
  });
  const v = view(p);
  await choose("Check");
  expect(text()).toContain("GitHub could not be reached. Try again.");
  act(() => v.root.unmount());

  view(patProps({ status: failed("vault_locked") }));
  expect(text()).toContain("The gateway's vault is locked.");
});

test("the connection's row says when a stored token is of another account", () => {
  mount(
    <GatewayGithub
      status={ready({
        offered: true,
        connected: true,
        login: "acme-dev",
        patProblem: "other_user" as const,
      })}
      clear={vi.fn(() => Promise.resolve())}
      connect={vi.fn(() => Promise.resolve(""))}
      check={vi.fn(() => Promise.reject(new Error("unused")))}
      navigate={vi.fn()}
    />,
  );
  expect(text()).toContain(
    "Your personal access token belongs to another GitHub account, so it is not used.",
  );
});
