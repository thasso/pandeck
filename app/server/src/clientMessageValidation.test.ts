import assert from "node:assert/strict";
import { test } from "vitest";
import { SCHEDULE_DEVELOPER_TARGET_REFUSAL } from "@assistant/shared/schedules";
import {
  type MessageFieldSpecs,
  validateClientMessage,
} from "./validateClientMessage.ts";

const stringSpec = {
  check: (value: unknown) => typeof value === "string",
  kind: "a string",
};
const optionalString = { ...stringSpec, optional: true } as const;

test("field specs require optional wire fields and reject extra keys", () => {
  const prompt = {
    text: stringSpec,
    attachments: optionalString,
    attachTaskId: optionalString,
    projectId: optionalString,
    fileContext: optionalString,
    clientRequestId: optionalString,
    skill: optionalString,
  } satisfies MessageFieldSpecs<"prompt">;
  const { skill, ...withoutSkill } = prompt;
  assert.equal(skill.optional, true);

  // @ts-expect-error Optional wire fields still require a validator spec.
  const missing: MessageFieldSpecs<"prompt"> = withoutSkill;
  assert.equal("skill" in missing, false);

  const extra: MessageFieldSpecs<"prompt"> = {
    ...prompt,
    // @ts-expect-error A spec may not invent a field absent from this variant.
    unknownField: stringSpec,
  };
  assert.equal("unknownField" in extra, true);

  const unmarked: MessageFieldSpecs<"prompt"> = {
    ...prompt,
    // @ts-expect-error Optional wire fields must be explicitly marked optional.
    skill: stringSpec,
  };
  assert.equal(unmarked.skill, stringSpec);

  const required: MessageFieldSpecs<"prompt"> = {
    ...prompt,
    // @ts-expect-error A required wire field may not use an optional check.
    text: optionalString,
  };
  assert.equal(required.text, optionalString);

  const empty: MessageFieldSpecs<"abort"> = {
    // @ts-expect-error Zero-payload variants may not invent spec fields either.
    text: stringSpec,
  };
  assert.equal("text" in empty, true);
});

test("userInteraction accepts only the type and cannot carry a release target or request id", () => {
  const msg = { type: "userInteraction" };
  assert.deepEqual(validateClientMessage(msg), { ok: true, msg });
  for (const extra of [
    { buildId: "fixture" },
    { requestId: "r1" },
    { isTrusted: true },
  ])
    assert.equal(validateClientMessage({ ...msg, ...extra }).ok, false);
});

test("prompt skill is optional but must be a string when supplied", () => {
  for (const extra of [{}, { skill: undefined }, { skill: "review" }]) {
    assert.equal(
      validateClientMessage({ type: "prompt", text: "/review", ...extra }).ok,
      true,
    );
  }
  for (const skill of [42, null, true, [], {}]) {
    const result = validateClientMessage({ type: "prompt", text: "x", skill });
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.reason, "skill must be a string");
  }
});

test("harness account pins must be strings when supplied", () => {
  const message = {
    type: "harnessSend",
    id: "draft-1",
    harness: "pi",
    agentType: "developer",
    text: "hello",
  };
  for (const extra of [{}, { credentialProfileId: "work" }]) {
    assert.equal(validateClientMessage({ ...message, ...extra }).ok, true);
  }
  const result = validateClientMessage({ ...message, credentialProfileId: 42 });
  assert.equal(result.ok, false);
  if (!result.ok)
    assert.equal(result.reason, "credentialProfileId must be a string");
});

test("well-shaped unavailable harness ids refuse without becoming session messages", () => {
  const send = {
    type: "harnessSend",
    id: "draft",
    harness: "antigravity",
    agentType: "assistant",
    text: "hello",
  };
  for (const msg of [
    send,
    { type: "newSession", agentType: "assistant", harness: "antigravity" },
    {
      type: "attachComments",
      threadIds: ["t"],
      session: { kind: "new", harness: "antigravity" },
    },
  ])
    assert.deepEqual(validateClientMessage(msg), {
      ok: false,
      type: msg.type,
      reason: "Antigravity is not available in Pandeck yet.",
    });
  assert.deepEqual(validateClientMessage({ ...send, harness: "__proto__" }), {
    ok: false,
    type: "harnessSend",
    reason: "harness is not a known harness",
  });
  assert.equal(validateClientMessage({ ...send, text: 7 }).ok, false);
});

test("provider-only refusals can still use their command's answer channel", () => {
  const model = { provider: "antigravity", id: "gemini-fixture" };
  for (const msg of [
    {
      type: "harnessSend",
      id: "draft",
      harness: "claude-sdk",
      agentType: "assistant",
      text: "hello",
      modelProvider: model.provider,
      clientRequestId: "r1",
    },
    { type: "newSession", agentType: "assistant", model },
    {
      type: "attachComments",
      threadIds: ["t"],
      session: { kind: "new", harness: "pi", modelProvider: model.provider },
    },
    { type: "setModel", ...model },
    { type: "setPendingRuntime", sessionId: "s", requestId: "r2", model },
    {
      type: "continueOnModel",
      sessionId: "s",
      requestId: "r3",
      failureAt: 123,
      model,
    },
  ])
    assert.deepEqual(validateClientMessage(msg), { ok: true, msg });
});

const correlatedMessages = [
  { type: "deleteSession", id: "s" },
  { type: "archiveSession", id: "s" },
  { type: "settleSession", id: "s", throughRevision: 0 },
  { type: "dismissSessionFailure", id: "s", outcomeRevision: 0 },
  { type: "settleWorkflowRun", runId: "r", throughRevision: 0 },
  { type: "renameSession", id: "s", title: "title" },
  { type: "setCompactionWindow", sessionId: "s", tokens: null },
  { type: "setSpawnOwnership", id: "s", ownership: "coordinator" },
  { type: "writeSettings", writes: [{ path: "models.hidden", value: [] }] },
  { type: "saveTask", request: { title: "title" } },
  { type: "assignTaskProjects", updates: [] },
  { type: "attachComments", threadIds: ["t"], sessionId: "s" },
];

test.each(correlatedMessages)(
  "$type checks its optional correlation id",
  (msg) => {
    for (const extra of [
      {},
      { requestId: undefined },
      { requestId: "req-1" },
    ]) {
      assert.equal(validateClientMessage({ ...msg, ...extra }).ok, true);
    }
    const result = validateClientMessage({ ...msg, requestId: 42 });
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.reason, "requestId must be a string");
  },
);

test("optional objects are checked even when their refinement ignores them", () => {
  assert.equal(
    validateClientMessage({
      type: "attachComments",
      threadIds: ["t"],
      sessionId: "s",
      session: 42,
    }).ok,
    false,
  );
  assert.equal(
    validateClientMessage({
      type: "answerWorkflowCeiling",
      runId: "r",
      choice: "cancel",
      raise: 42,
    }).ok,
    false,
  );
  assert.equal(
    validateClientMessage({
      type: "answerWorkflowCeiling",
      runId: "r",
      choice: "cancel",
    }).ok,
    true,
  );
});

test("the removed whole-patch settings message is an unknown type (Task-1661)", () => {
  // Every settings save is a path-addressed `writeSettings`.
  assert.deepEqual(
    validateClientMessage({
      type: "updateSettings",
      patch: { profile: { displayName: "Ada" } },
      requestId: "settings:1",
    }),
    { ok: false, type: "updateSettings", reason: "unknown message type" },
  );
});

test("dispatch never resolves prototype keys and ignores unknown payload fields", () => {
  for (const type of [
    "__proto__",
    "constructor",
    "toString",
    "hasOwnProperty",
  ]) {
    assert.deepEqual(validateClientMessage({ type }), {
      ok: false,
      type,
      reason: "unknown message type",
    });
  }
  assert.equal(validateClientMessage({ type: "abort", extra: 42 }).ok, true);
  assert.equal(
    validateClientMessage({ type: "setThinkingLevel", level: "future-level" })
      .ok,
    true,
  );
});

const scheduleMessages = [
  { type: "updateSchedule", id: "sch_1", patch: { prompt: "p" } },
  { type: "setScheduleEnabled", id: "sch_1", enabled: false },
  { type: "deleteSchedule", id: "sch_1" },
  { type: "setSchedulesPaused", paused: true },
  { type: "getScheduleHistory", id: "sch_1" },
];

test.each(scheduleMessages)("$type requires its correlation id", (msg) => {
  assert.equal(validateClientMessage({ ...msg, requestId: "req-1" }).ok, true);
  for (const extra of [{}, { requestId: 42 }]) {
    const result = validateClientMessage({ ...msg, ...extra });
    assert.equal(result.ok, false);
  }
});

function updateSchedule(patch: unknown) {
  return validateClientMessage({
    type: "updateSchedule",
    id: "sch_1",
    patch,
    requestId: "req-1",
  });
}

function reason(result: ReturnType<typeof validateClientMessage>) {
  assert.equal(result.ok, false);
  return result.ok ? "" : result.reason;
}

test("updateSchedule takes only the user's editable fields, never authority or a zone", () => {
  assert.equal(
    updateSchedule({
      prompt: "Check CI",
      targetSessionId: "s",
      timing: { kind: "weekly", days: ["mon"], time: "11:00" },
    }).ok,
    true,
  );
  assert.equal(
    reason(updateSchedule({})),
    "patch must change at least one field",
  );
  assert.equal(reason(updateSchedule([])), "patch must be an object");
  for (const field of [
    "controlledBy",
    "createdBy",
    "cardless",
    "enabled",
    "name",
    "timeZone",
  ])
    assert.equal(
      reason(updateSchedule({ prompt: "p", [field]: "x" })),
      `patch.${field} is not editable`,
    );
  assert.equal(
    reason(updateSchedule({ prompt: 42 })),
    "patch.prompt must be a string",
  );
  assert.equal(
    reason(updateSchedule({ targetSessionId: "" })),
    "patch.targetSessionId must be a non-empty string",
  );
});

test("updateSchedule takes a new-session target and runtime, strictly shaped", () => {
  const target = { agentType: "assistant", agent: "roadmap", projectId: "p" };
  const runtime = {
    provider: "claude-sdk",
    modelId: "opus",
    thinkingLevel: "high",
    credentialProfileId: "acct",
  };
  for (const patch of [
    { newSessionTarget: target },
    { newSessionTarget: { ...target, taskId: "t" }, runtime },
    { newSessionTarget: { agentType: "assistant", projectId: "p" } },
    { runtime: {} },
    { runtime: { thinkingLevel: "low" } },
    { prompt: "p", runtime },
  ])
    assert.equal(updateSchedule(patch).ok, true, JSON.stringify(patch));
  const refused: [unknown, string][] = [
    [{ runtime: [] }, "patch.runtime must be an object"],
    [
      { runtime: { accountId: "a" } },
      "patch.runtime.accountId is not editable",
    ],
    [
      { runtime: { provider: "claude-sdk" } },
      "target.runtime.provider and target.runtime.modelId must be set together",
    ],
    [
      { runtime: { thinkingLevel: "max!" } },
      "target.runtime.thinkingLevel must be a thinking level",
    ],
    [
      { runtime: { credentialProfileId: "" } },
      "target.runtime.credentialProfileId must be a non-empty string",
    ],
    [{ newSessionTarget: "x" }, "patch.newSessionTarget must be an object"],
    [
      { newSessionTarget: { ...target, kind: "session" } },
      "patch.newSessionTarget.kind is not editable",
    ],
    [
      { newSessionTarget: { ...target, runtime: {} } },
      "patch.newSessionTarget.runtime is not editable",
    ],
    [
      { newSessionTarget: { ...target, agentType: "developer" } },
      SCHEDULE_DEVELOPER_TARGET_REFUSAL,
    ],
    [
      { newSessionTarget: { agentType: "assistant" } },
      "target.projectId must be a non-empty string",
    ],
    [
      { targetSessionId: "s", runtime: {} },
      "patch.targetSessionId is not editable",
    ],
  ];
  for (const [patch, expected] of refused)
    assert.equal(reason(updateSchedule(patch)), expected);
});

test("updateSchedule timings carry exactly their kind's keys", () => {
  const ok = [
    { kind: "once", date: "2026-12-01", time: "15:45" },
    { kind: "daily", time: "11:00", endsOn: "2026-12-31" },
    { kind: "weekdays", time: "11:00", startsOn: "2026-12-01" },
    { kind: "weekly", days: ["mon", "thu"], time: "11:00" },
    { kind: "monthly", day: 31, time: "09:00" },
  ];
  for (const timing of ok) assert.equal(updateSchedule({ timing }).ok, true);
  assert.equal(
    reason(
      updateSchedule({
        timing: { kind: "daily", time: "11:00", timeZone: "UTC" },
      }),
    ),
    "patch.timing.timeZone is not a daily timing field",
  );
  assert.equal(
    reason(
      updateSchedule({
        timing: {
          kind: "once",
          date: "2026-12-01",
          time: "11:00",
          endsOn: "x",
        },
      }),
    ),
    "patch.timing.endsOn is not a once timing field",
  );
  assert.equal(
    reason(updateSchedule({ timing: { kind: "weekly", time: "11:00" } })),
    "patch.timing.days is required and must be a string array",
  );
  assert.equal(
    reason(updateSchedule({ timing: { kind: "hourly", time: "11:00" } })),
    "patch.timing.kind must be once, daily, weekdays, weekly or monthly",
  );
  assert.equal(
    reason(
      updateSchedule({
        timing: { kind: "monthly", day: 1, time: "09:00", endsOn: 5 },
      }),
    ),
    "patch.timing.endsOn must be a string",
  );
});

test("Settings gateway checks take an optional positive safe-integer checkId", () => {
  const messages = [
    { type: "testGithubSettings" },
    { type: "saveAndTestGithubSettings", patch: {} },
    { type: "testSlackSettings" },
    { type: "saveAndTestSlackSettings", patch: {} },
    { type: "testGoogleSettings" },
    { type: "saveAndTestGoogleSettings", patch: {} },
    { type: "testForgejoSettings" },
    { type: "saveAndTestForgejoSettings", patch: {} },
    { type: "testContext7Settings" },
    { type: "saveAndTestContext7Settings", patch: {} },
    { type: "testBraveSettings" },
    { type: "saveAndTestBraveSettings", patch: {} },
  ];
  for (const message of messages) {
    for (const checkId of [undefined, 1, 42, Number.MAX_SAFE_INTEGER])
      assert.equal(
        validateClientMessage({
          ...message,
          ...(checkId !== undefined ? { checkId } : {}),
        }).ok,
        true,
        `${message.type} ${checkId}`,
      );
    for (const checkId of [
      0,
      -1,
      1.5,
      "1",
      null,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      const result = validateClientMessage({ ...message, checkId });
      assert.equal(result.ok, false, `${message.type} ${String(checkId)}`);
      if (!result.ok)
        assert.equal(result.reason, "checkId must be a positive integer");
    }
  }
});

test("writeSettings takes 1-64 path-addressed app value writes (Task-1657)", () => {
  const reason = (writes: unknown) => {
    const result = validateClientMessage({ type: "writeSettings", writes });
    return result.ok ? null : result.reason;
  };
  const WINDOWS = "models.compactionWindows";
  const PEERS = "peerSpawnRuntimes";
  const ENTRIES = `${WINDOWS}, claudeSdk.aliasVersions, skills, ${PEERS}`;
  for (const writes of [
    [{ path: "models.hidden", value: [] }],
    [
      { path: "models.hidden", value: ["p:a"] },
      { path: "models.order", value: ["p:b"] },
    ],
    [{ path: WINDOWS, key: "p:a", value: 183_616 }],
    [{ path: WINDOWS, key: "p:a", value: null }],
    // Task-1661: one skill, and one peer row by id (upsert, update, remove).
    [{ path: "skills", key: "review", value: "on" }],
    [{ path: PEERS, key: "r1", value: { id: "r1", modelId: "m" } }],
    [{ path: PEERS, key: "r1", value: { description: "fast" } }],
    [{ path: PEERS, key: "r1", value: null }],
    // A uiOnly setting: the Settings UI's own write may change it.
    [{ path: "permanentAssistant.workingDirectory", value: "/tmp/x" }],
    Array.from({ length: 64 }, () => ({ path: "models.order", value: [] })),
  ])
    assert.equal(reason(writes), null, JSON.stringify(writes).slice(0, 80));

  const refusals: [unknown, string][] = [
    [[], "writes must hold 1 to 64 writes"],
    [
      Array.from({ length: 65 }, () => ({ path: "models.order", value: [] })),
      "writes must hold 1 to 64 writes",
    ],
    ["models.order", "writes must be an array"],
    [["models.order"], "writes[0] must be an object"],
    [[null], "writes[0] must be an object"],
    [[{ path: 3, value: 1 }], "writes[0].path must be a string"],
    [
      [{ path: "models.nope", value: 1 }],
      "writes[0].path must name an app setting",
    ],
    // An integration's own setting travels in its own patch message.
    [
      [{ path: "slack.socketMode", value: true }],
      "writes[0].path must name an app setting",
    ],
    // Read-only.
    [
      [{ path: "knowledgeBase.effectivePath", value: "/x" }],
      "writes[0].path must name an app setting",
    ],
    [[{ path: "models.order" }], "writes[0].value is required"],
    [
      [{ path: "models.order", key: "p:a", value: 1 }],
      `writes[0].key is allowed only on ${ENTRIES}`,
    ],
    [
      [{ path: "speechToText.vocabulary", key: "0", value: {} }],
      `writes[0].key is allowed only on ${ENTRIES}`,
    ],
    [
      [{ path: PEERS, key: "r1", value: "off" }],
      "writes[0].value must be null or an object",
    ],
    [
      [{ path: PEERS, key: "r1", value: [{ id: "r1", modelId: "m" }] }],
      "writes[0].value must be null or an object",
    ],
    [
      [{ path: PEERS, key: "r1", value: { id: "r2", modelId: "m" } }],
      "writes[0].value id must equal its key",
    ],
    [
      [{ path: PEERS, key: "", value: null }],
      "writes[0].key must be a non-empty string",
    ],
    [
      [{ path: WINDOWS, key: "", value: 1 }],
      "writes[0].key must be a non-empty string",
    ],
    [
      [{ path: WINDOWS, key: 7, value: 1 }],
      "writes[0].key must be a non-empty string",
    ],
    [
      [{ path: "models.order", value: [], extra: 1 }],
      "writes[0].extra is not allowed",
    ],
  ];
  for (const [writes, expected] of refusals)
    assert.equal(reason(writes), expected, JSON.stringify(writes).slice(0, 80));
});
