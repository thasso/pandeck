import assert from "node:assert/strict";
import { test, vi } from "vitest";
import webPushLibrary from "web-push";
import type {
  RequestOptions,
  PushSubscription as ServerPushSubscription,
  SendResult,
} from "web-push";
import type { SessionMeta } from "./db/sessionStore.ts";
import type { StoredWebPushSubscription } from "./webPushStore.ts";
import { PUBLIC_BASE_URL } from "./config.ts";
import { runOutcomeNeedsUser } from "./sessionOutcomePolicy.ts";
import {
  declarativeWebPushPayload,
  clearBlockedCompletionMarks,
  notifySessionBlocked as notifySessionBlockedImpl,
  notifySessionTurnCompleted as notifySessionTurnCompletedImpl,
  permanentAssistantTurnNotification,
  sendWebPushNotification,
  sessionTurnNotification,
  webPushSubject,
  type AppWebPushNotification,
} from "./webPush.ts";

const storedSubscription: StoredWebPushSubscription = {
  endpoint: "https://push.example.test/subscription/one",
  keys: { p256dh: "public_123", auth: "auth_456" },
  origin: "https://pa.example.test",
  createdAt: 1,
  updatedAt: 1,
};
const vapidKeys = { publicKey: "vapid_public", privateKey: "vapid_private" };
const notification: AppWebPushNotification = {
  title: "Turn finished",
  body: "Implement Web Push",
  navigatePath: "/sessions/session-1",
};

const directOutcomePolicy = {
  isDirectlyOwned: () => true,
  runOutcomeNeedsUser: () => true,
};

function notifySessionBlocked(
  sessionId: Parameters<typeof notifySessionBlockedImpl>[0],
  blocked: Parameters<typeof notifySessionBlockedImpl>[1],
  detail?: Parameters<typeof notifySessionBlockedImpl>[2],
  dependencies: Parameters<typeof notifySessionBlockedImpl>[3] = {},
) {
  return notifySessionBlockedImpl(sessionId, blocked, detail, {
    ...directOutcomePolicy,
    ...dependencies,
  });
}

function notifySessionTurnCompleted(
  sessionId: Parameters<typeof notifySessionTurnCompletedImpl>[0],
  stopReason: Parameters<typeof notifySessionTurnCompletedImpl>[1],
  dependencies: Parameters<typeof notifySessionTurnCompletedImpl>[2] = {},
) {
  return notifySessionTurnCompletedImpl(sessionId, stopReason, {
    ...directOutcomePolicy,
    ...dependencies,
  });
}

function session(overrides: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: "session-1",
    scope: "user",
    purpose: "chat",
    harness: "pi",
    agentType: "assistant",
    title: "Implement Web Push",
    createdAt: 1,
    updatedAt: 2,
    messageCount: 2,
    readAt: 0,
    forkAutoRenamePending: false,
    ...overrides,
  };
}

test("builds the standardized declarative payload with a same-origin session route", () => {
  assert.deepEqual(
    declarativeWebPushPayload(notification, storedSubscription.origin),
    {
      web_push: 8030,
      notification: {
        title: "Turn finished",
        body: "Implement Web Push",
        navigate: "https://pa.example.test/sessions/session-1",
        silent: false,
      },
    },
  );
  assert.throws(
    () =>
      declarativeWebPushPayload(
        { ...notification, navigatePath: "https://elsewhere.example/session" },
        storedSubscription.origin,
      ),
    /registered app origin/,
  );
});

test("sends declarative JSON using encrypted Web Push", async () => {
  const calls: Array<{
    subscription: ServerPushSubscription;
    payload: string | Buffer | null | undefined;
    options: RequestOptions | undefined;
  }> = [];
  const sendNotification = async (
    subscription: ServerPushSubscription,
    payload?: string | Buffer | null,
    options?: RequestOptions,
  ): Promise<SendResult> => {
    calls.push({ subscription, payload, options });
    return { statusCode: 201, body: "", headers: {} };
  };

  await sendWebPushNotification(notification, {
    subscriptions: [storedSubscription],
    vapidKeys,
    sendNotification,
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.options?.contentEncoding, "aes128gcm");
  // The send path signs with the derived contact (`webPushSubject`), whatever
  // the deployment's origin — never the old default Apple rejects.
  const subject = calls[0]?.options?.vapidDetails?.subject;
  assert.equal(subject, webPushSubject(PUBLIC_BASE_URL));
  assert.notEqual(subject, "mailto:web-push@localhost");
  assert.deepEqual(
    JSON.parse(String(calls[0]?.payload)),
    declarativeWebPushPayload(notification, storedSubscription.origin),
  );
});

test("prunes expired endpoints and contains transient delivery failures", async () => {
  const removed: string[] = [];
  const expiredSend = async (): Promise<SendResult> => {
    throw Object.assign(new Error("gone"), { statusCode: 410 });
  };
  await sendWebPushNotification(notification, {
    subscriptions: [storedSubscription],
    vapidKeys,
    sendNotification: expiredSend,
    removeSubscription: (endpoint) => {
      removed.push(endpoint);
      return true;
    },
  });
  assert.deepEqual(removed, [storedSubscription.endpoint]);

  const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const failedSend = async (): Promise<SendResult> => {
    throw Object.assign(new Error("temporary"), { statusCode: 503 });
  };
  await assert.doesNotReject(() =>
    sendWebPushNotification(notification, {
      subscriptions: [storedSubscription],
      vapidKeys,
      sendNotification: failedSend,
    }),
  );
  assert.equal(warning.mock.calls.length, 1);
  warning.mockRestore();
});

test("maps ordinary and permanent-assistant completion outcomes", () => {
  assert.equal(
    sessionTurnNotification("session-1", "Build feature", "end").title,
    "Turn finished",
  );
  assert.equal(
    sessionTurnNotification("session-1", "Build feature", "error").title,
    "Turn failed",
  );
  assert.equal(
    sessionTurnNotification("session-1", "Build feature", "aborted").title,
    "Turn stopped",
  );

  assert.deepEqual(permanentAssistantTurnNotification("Ada", "end"), {
    title: "Ada",
    body: "I've finished responding.",
    navigatePath: "/assistant",
  });
  assert.equal(
    permanentAssistantTurnNotification("Ada", "error").body,
    "I couldn't finish that response.",
  );
  assert.equal(
    permanentAssistantTurnNotification("Ada", "aborted").body,
    "My response was stopped.",
  );
});

test("special-cases the permanent assistant and only sends for user-visible sessions", async () => {
  const sent: AppWebPushNotification[] = [];
  const send = async (value: AppWebPushNotification) => {
    sent.push(value);
  };
  await notifySessionTurnCompleted("session-1", "end", {
    getSession: () => session(),
    send,
  });
  await notifySessionTurnCompleted("assistant-1", "end", {
    getSession: () =>
      session({
        id: "assistant-1",
        agentType: "personal-assistant",
        title: "An old conversation title",
      }),
    getPermanentAssistantName: () => "Ada",
    send,
  });
  await notifySessionTurnCompleted("internal-1", "end", {
    getSession: () => session({ id: "internal-1", scope: "internal" }),
    send,
  });
  await notifySessionTurnCompleted("missing", "end", {
    getSession: () => undefined,
    send,
  });

  assert.deepEqual(sent, [
    {
      title: "Turn finished",
      body: "Implement Web Push",
      navigatePath: "/sessions/session-1",
    },
    {
      title: "Ada",
      body: "I've finished responding.",
      navigatePath: "/assistant",
    },
  ]);
});

test("a peer hop refusal notifies even for a coordinator-owned sender", async () => {
  clearBlockedCompletionMarks();
  const sent: AppWebPushNotification[] = [];
  await notifySessionBlocked(
    "child",
    "peer-limit",
    "Chain chain-123 needs a human reset",
    {
      getSession: () => session({ id: "child", title: "Reviewer" }),
      isDirectlyOwned: () => false,
      send: async (notification) => {
        sent.push(notification);
      },
    },
  );
  assert.equal(sent.length, 1);
  assert.equal(sent[0]?.title, "Peer messaging needs you");
  assert.equal(sent[0]?.navigatePath, "/sessions/child");
  assert.match(sent[0]!.body, /chain-123/);
});

test("keeps coordinator-owned children and intermediate parent wakes quiet", async () => {
  clearBlockedCompletionMarks();
  const sent: AppWebPushNotification[] = [];
  const send = async (value: AppWebPushNotification) => {
    sent.push(value);
  };

  await notifySessionBlocked("child", "question", undefined, {
    getSession: () => session({ id: "child", title: "Reviewer" }),
    isDirectlyOwned: () => false,
    send,
  });
  await notifySessionTurnCompleted("child", "end", {
    getSession: () => session({ id: "child", title: "Reviewer" }),
    runOutcomeNeedsUser: () => false,
    send,
  });

  let outstandingResponseRequestCount = 1;
  const parentPolicy = (
    _sessionId: string,
    stopReason: Parameters<typeof runOutcomeNeedsUser>[0]["stopReason"],
    origin: Parameters<typeof runOutcomeNeedsUser>[0]["origin"],
  ) =>
    runOutcomeNeedsUser({
      ownership: undefined,
      origin,
      stopReason,
      outstandingResponseRequestCount,
    });
  await notifySessionTurnCompleted("parent", "end", {
    getSession: () => session({ id: "parent", title: "Coordinator" }),
    origin: { kind: "agent", agentId: "peer-prompt" },
    runOutcomeNeedsUser: parentPolicy,
    send,
  });
  assert.equal(
    sent.length,
    0,
    "child and intermediate parent turns stay quiet",
  );
  assert.equal(
    runOutcomeNeedsUser({
      ownership: undefined,
      origin: { kind: "agent", agentId: "peer-prompt" },
      stopReason: "error",
      outstandingResponseRequestCount,
    }),
    true,
    "an intermediate parent failure still needs the user",
  );

  await notifySessionTurnCompleted("parent", "end", {
    getSession: () => session({ id: "parent", title: "Coordinator" }),
    origin: { kind: "human" },
    runOutcomeNeedsUser: parentPolicy,
    send,
  });
  assert.deepEqual(
    sent.map((value) => value.body),
    ["Coordinator"],
    "a direct human turn remains independently notify-worthy",
  );

  outstandingResponseRequestCount = 0;
  await notifySessionTurnCompleted("parent", "end", {
    getSession: () => session({ id: "parent", title: "Coordinator" }),
    origin: { kind: "agent", agentId: "peer-prompt" },
    runOutcomeNeedsUser: parentPolicy,
    send,
  });
  assert.equal(sent.length, 2, "the final expected peer report notifies");

  await notifySessionTurnCompleted("parent", "aborted", {
    getSession: () => session({ id: "parent", title: "Coordinator" }),
    send,
  });
  assert.equal(sent.length, 2, "a user-stopped turn does not notify");
});

/**
 * The other half of the push policy (`docs/messaging.md`): push is for a
 * blocked agent as well as a finished result. The failure this guards is
 * silence — the work has STOPPED, and the user learning that only when they
 * next happen to open the app is exactly the cost push exists to avoid.
 */
test("pushes when an agent is blocked on the user, with the same session guards", async () => {
  const sent: AppWebPushNotification[] = [];
  const send = async (value: AppWebPushNotification) => {
    sent.push(value);
  };
  await notifySessionBlocked("session-1", "approval", "Create pull request", {
    getSession: () => session(),
    send,
  });
  await notifySessionBlocked("session-1", "question", undefined, {
    getSession: () => session(),
    send,
  });
  // An internal session has no user to interrupt, and a missing one no title.
  await notifySessionBlocked("internal-1", "approval", "x", {
    getSession: () => session({ id: "internal-1", scope: "internal" }),
    send,
  });
  await notifySessionBlocked("missing", "approval", "x", {
    getSession: () => undefined,
    send,
  });

  assert.deepEqual(sent, [
    {
      title: "Approval needed",
      body: "Implement Web Push — Create pull request",
      navigatePath: "/sessions/session-1",
    },
    {
      title: "Question waiting",
      body: "Implement Web Push",
      navigatePath: "/sessions/session-1",
    },
  ]);
});

/**
 * ONE user wait, ONE alert — but only the wait's OWN completion is silenced.
 *
 * The approval and question tools terminate the run, so a block is immediately
 * followed by a completion for the same wait. Matching on "is this session
 * blocked right now" would be wrong in the other direction: a blocked session
 * still takes fresh turns (a queued peer prompt drains on every running→idle
 * transition), and those turns' results are legitimate alerts that must not be
 * swallowed for as long as the approval stays open. So the mark is one-shot.
 */
test("silences the block's own completion, and nothing after it", async () => {
  clearBlockedCompletionMarks();
  const sent: AppWebPushNotification[] = [];
  const send = async (value: AppWebPushNotification) => {
    sent.push(value);
  };

  await notifySessionBlocked("session-1", "approval", "Create pull request", {
    getSession: () => session(),
    send,
  });
  // The run the approval ended reports completion for that same wait.
  await notifySessionTurnCompleted("session-1", "end", {
    getSession: () => session(),
    send,
  });
  assert.deepEqual(
    sent.map((n) => n.title),
    ["Approval needed"],
  );

  // A LATER turn — a drained peer prompt, say — finishes while the approval is
  // still open. Its result is its own, and is announced.
  await notifySessionTurnCompleted("session-1", "end", {
    getSession: () => session(),
    send,
  });
  assert.deepEqual(
    sent.map((n) => n.title),
    ["Approval needed", "Turn finished"],
  );
});

/**
 * A block whose delivery FAILED alerted nobody, so it may not also consume the
 * completion that follows: one wait, one alert — never zero. The mark still
 * goes down before the delivery (the completion can arrive first), and is
 * released only when the delivery is known to have failed.
 */
test("a failed block delivery leaves its completion free to alert", async () => {
  clearBlockedCompletionMarks();
  const sent: AppWebPushNotification[] = [];
  await assert.rejects(
    notifySessionBlocked("session-1", "approval", "Create pull request", {
      getSession: () => session(),
      send: async () => {
        throw new Error("push service unreachable");
      },
    }),
  );
  await notifySessionTurnCompleted("session-1", "end", {
    getSession: () => session(),
    send: async (value) => {
      sent.push(value);
    },
  });
  assert.deepEqual(
    sent.map((n) => n.title),
    ["Turn finished"],
  );
});

// The mark belongs to the session it was raised for.
test("does not silence a different session's completion", async () => {
  clearBlockedCompletionMarks();
  const sent: AppWebPushNotification[] = [];
  const send = async (value: AppWebPushNotification) => {
    sent.push(value);
  };
  await notifySessionBlocked("session-1", "question", undefined, {
    getSession: () => session(),
    send,
  });
  await notifySessionTurnCompleted("other-1", "end", {
    getSession: () => session({ id: "other-1", title: "Another session" }),
    send,
  });
  assert.deepEqual(
    sent.map((n) => n.title),
    ["Question waiting", "Turn finished"],
  );
});

// Booted, a completion is held for the idle edge rather than sent; the block
// alert for the same wait supersedes it.
test("completions hold through the installed idle gate; a block clears it", async () => {
  clearBlockedCompletionMarks();
  const { createIdleAlertGate, installIdleAlertGate } =
    await import("./sessionIdleAlerts.ts");
  const gate = createIdleAlertGate({
    exists: () => true,
    running: () => false,
    deliveryInFlight: () => false,
    autoApprovalExecuting: () => false,
    deliveryOwed: () => false,
    autoApprovalPending: () => false,
    awaitedBackgroundWork: () => [],
    attended: () => false,
    backgroundHoldMs: () => 60_000,
    send: async () => {},
  });
  installIdleAlertGate(gate);
  try {
    await notifySessionTurnCompletedImpl("session-1", "end", {
      ...directOutcomePolicy,
      getSession: () => session(),
    });
    assert.equal(gate.holds("session-1"), true);
    const sent: AppWebPushNotification[] = [];
    await notifySessionBlocked("session-1", "approval", "Create PR", {
      getSession: () => session(),
      send: async (value) => {
        sent.push(value);
      },
    });
    assert.equal(gate.holds("session-1"), false);
    assert.deepEqual(
      sent.map((n) => n.title),
      ["Approval needed"],
    );
  } finally {
    installIdleAlertGate(null);
    clearBlockedCompletionMarks();
  }
});

test("chooses the project contact for unusable deployment URLs", () => {
  // Apple answers 403 BadJwtToken to a localhost or reserved-domain contact,
  // which silently dropped every alert to Safari; web-push throws on http:.
  const project = "https://github.com/thasso/pandeck";
  assert.equal(webPushSubject(undefined), project);
  assert.equal(webPushSubject(""), project);
  assert.equal(webPushSubject("not a url"), project);
  assert.equal(webPushSubject("http://pandeck.example.com"), project);
  assert.equal(webPushSubject("https://localhost:8787"), project);
  assert.equal(webPushSubject("https://127.0.0.1:8787"), project);
  assert.equal(webPushSubject("https://[::1]:8787"), project);
  assert.equal(webPushSubject("https://pandeck"), project);
  assert.equal(webPushSubject("https://box.local"), project);
  assert.equal(webPushSubject("https://box.localdomain"), project);
  assert.equal(webPushSubject("https://pa.corp"), project);
  assert.equal(webPushSubject("https://pa.home.arpa"), project);
  assert.equal(webPushSubject("https://pa.example.invalid"), project);
  // The DNS root dot names the same host, and a zone's apex is in the zone.
  assert.equal(webPushSubject("https://localhost.:8787"), project);
  assert.equal(webPushSubject("https://host.local."), project);
  assert.equal(webPushSubject("https://home.arpa"), project);
  // Narrow on purpose: a public name merely containing a zone word stays.
  assert.equal(
    webPushSubject("https://testing.example.com"),
    "https://testing.example.com",
  );
  // A public https origin is the operator's own contact, path dropped.
  assert.equal(
    webPushSubject("https://pandeck.tail1234.ts.net/app/"),
    "https://pandeck.tail1234.ts.net",
  );
  assert.equal(
    webPushSubject("https://pa.example.com:8443"),
    "https://pa.example.com:8443",
  );
  // Credentials, query and fragment never reach the signed claim.
  assert.equal(
    webPushSubject("https://user:secret@pa.example.com/x?y=1#z"),
    "https://pa.example.com",
  );
});

test("every chosen contact passes web-push's own subject validation", () => {
  // web-push throws on anything but https:/mailto: — which made an http:
  // publicBaseUrl fail every push in every browser.
  const keys = webPushLibrary.generateVAPIDKeys();
  for (const base of [
    undefined,
    "http://pandeck.tail1234.ts.net:8787",
    "https://localhost:8787",
    "https://pandeck.tail1234.ts.net",
  ]) {
    assert.doesNotThrow(() =>
      webPushLibrary.getVapidHeaders(
        "https://web.push.apple.com",
        webPushSubject(base),
        keys.publicKey,
        keys.privateKey,
        "aes128gcm",
      ),
    );
  }
});
