// Standalone .cjs script written under the test temp root with a Node shebang.
// This peer intentionally shares no code with the ACP codec or Worker bridge.
export const workerFixture = String.raw`
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const home = process.env.HOME;
const config = JSON.parse(fs.readFileSync(path.join(home, "fixture.json")));
const argv = process.argv.slice(2);
const cwd = process.cwd();
const env = Object.keys(process.env);
const trace = (value) =>
  fs.appendFileSync(path.join(home, "trace"), JSON.stringify(value) + "\n");
trace({ argv, cwd, env, home, pid: process.pid, parent: process.ppid });
assert.deepEqual(env, ["HOME"]);
const signedOut = path.join(home, "signed-out");
const afterRelease = (marker, callback) => {
  const confirm = () => {
    if (!fs.existsSync(path.join(home, marker))) return;
    watcher.close();
    callback();
  };
  const watcher = fs.watch(home, confirm);
  confirm();
};
if (config.capture && argv[0] !== "acp") {
  const write = (pipe, bytes) => pipe.write(Buffer.alloc(bytes, 113));
  write(process.stdout, config.capture.stdout);
  write(process.stderr, config.capture.stderr);
  return;
}
if (argv[0] === "usage") {
  assert.deepEqual(argv, ["usage", "--json"]);
  assert.equal(cwd, home);
  if (config.stallQuota) {
    process.on('SIGTERM', () => {});
    setInterval(() => {}, 1_000);
    return;
  }
  process.stdout.write(JSON.stringify({ status: "SUCCESS", command: { name: "usage",
    data: { groups: [{ name: config.group, buckets: [{
      id: "synthetic", window: "day", remaining_fraction: 0.75,
    }] }] } } }));
  return;
}
if (argv[0] === "logout") {
  assert.deepEqual(argv, ["logout"]);
  assert.equal(cwd, home);
  const logout = () => {
    if (config.failedLogout) process.exitCode = 1;
    else fs.writeFileSync(signedOut, "");
  };
  if (config.holdLogout) afterRelease("release-logout", logout);
  else logout();
  return;
}
if (argv[0] === "login") {
  assert.deepEqual(argv, ["login", "--status"]);
  assert.equal(cwd, home);
  const status = () => {
    if (config.offline) {
      process.stderr.write("synthetic-private-diagnostic\n");
      process.exitCode = 1;
    } else if (fs.existsSync(signedOut)) {
      process.stderr.write("Error: not signed in; run 'agy login' to sign in\n");
      process.exitCode = 1;
    } else {
      process.stdout.write("Signed in as " + config.email + " (Google OAuth).\n");
    }
  };
  if (config.holdStatus) afterRelease("release-status", status);
  else status();
  return;
}
assert.deepEqual(argv, ["acp", "--disable-telemetry", "--process-per-session"]);
assert.equal(cwd, config.workspace);
const sessionId = config.nativeId ?? "synthetic-native-session";
const nativeFile = path.join(home, "synthetic-native.json");
const readNative = () => JSON.parse(fs.readFileSync(nativeFile, "utf8"));
const send = (msg) =>
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
const result = (id, value) => send({ id, result: value });
const fail = (id) => {
  process.stderr.write("synthetic-private-diagnostic\n");
  send({
    id,
    error: {
      code: -32002,
      message: "synthetic-private-diagnostic",
      data: "synthetic-private-diagnostic",
    },
  });
};
const select = (id, currentValue, ...options) => ({
  id,
  currentValue,
  type: "select",
  options: options.map((value) => ({ value })),
});
let model = "default-model";
let effort = "default-effort";
const preferred = config.acpPreference;
const expectedModel = preferred?.model ?? "exact-model";
const expectedEffort = preferred?.effort ?? "exact-effort";
const otherModel = expectedModel === "gemini-helium" ? "gemini-4-hydrogen" : "gemini-helium";
const otherEffort = expectedEffort === "low" ? "high" : "low";
const settings = () => [
  select("mode", "default", "default"),
  select("model", model, "default-model", ...(preferred ? [otherModel] : []),
    ...(config.missingModel ? [] : [expectedModel])),
  select("thought_level", effort, "default-effort", ...(preferred ? [otherEffort] : []),
    ...(!preferred || model === expectedModel && !config.missingEffort ? [expectedEffort] : [])),
];
let turn;
const finish = (stopReason, usage) => {
  assert.ok(turn);
  result(turn.id, { stopReason, ...(usage ? { usage } : {}) });
  turn = undefined;
};
const chunk = (text, id = sessionId) =>
  send({
    method: "session/update",
    params: {
      sessionId: id,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text },
        messageId: "not-an-anchor",
      },
    },
  });
const readline = require("node:readline").createInterface({
  input: process.stdin,
});
readline.on("line", (raw) => {
  const msg = JSON.parse(raw);
  assert.equal(msg.jsonrpc, "2.0");
  const { id, method, params } = msg;
  if (id === "deny-me") {
    trace({ permission: msg.result });
    assert.deepEqual(msg.result, {
      outcome: { outcome: "selected", optionId: "reject" },
    });
    finish("end_turn");
    return;
  }
  trace({ method, params });
  switch (method) {
    case "initialize":
      assert.deepEqual(params, { protocolVersion: 1, clientCapabilities: {} });
      const initialized = () => result(id, {
        protocolVersion: 1,
        agentCapabilities: { sessionCapabilities: {
          close: {}, ...(config.missingResume ? {} : { resume: {} }),
        } },
      });
      if (config.holdInitialize) afterRelease("release-initialize", initialized);
      else initialized();
      return;
    case "session/new":
    case "session/resume": {
      const resume = method === "session/resume";
      assert.deepEqual(params, {
        cwd,
        mcpServers: [],
        _meta: { antigravity: { turnUsage: true } },
        ...(resume ? { sessionId: params.sessionId } : {}),
      });
      if (resume && (params.sessionId !== sessionId || config.rejectResume)) {
        fail(id);
        return;
      }
      if (config.diskResume) {
        if (resume) assert.equal(readNative().sessionId, params.sessionId);
        else fs.writeFileSync(nativeFile, JSON.stringify({ sessionId }), { flag: "wx" });
      }
      const echo = resume && config.resumeEcho === "omitted" ? {} : {
        sessionId: resume && config.resumeEcho === "conflicting" ? "wrong-native-id" : sessionId,
      };
      result(id, { ...echo, configOptions: settings() });
      return;
    }
    case "session/set_config_option":
      assert.equal(params.sessionId, sessionId);
      if (params.configId === "model") {
        assert.deepEqual(params, { sessionId, configId: "model", value: expectedModel });
        model = params.value;
      } else {
        assert.deepEqual(params, { sessionId, configId: "thought_level", value: expectedEffort });
        assert.equal(model, expectedModel);
        effort = params.value;
      }
      result(id, { configOptions: settings() });
      return;
    case "session/prompt": {
      assert.equal(model, expectedModel);
      assert.equal(effort, expectedEffort);
      const text = params.prompt[0]?.text;
      assert.deepEqual(params, { sessionId, prompt: [{ type: "text", text }] });
      assert.equal(typeof text, "string");
      assert.equal(turn, undefined);
      turn = { id, text };
      if (config.diskResume) {
        if (text.startsWith("remember ")) {
          assert.equal(readNative().code, undefined);
          const code = text.slice("remember ".length);
          fs.writeFileSync(nativeFile, JSON.stringify({ sessionId, code }));
          chunk("Stored " + code);
        } else {
          assert.equal(text, "recall the earlier code");
          const { code } = readNative();
          assert.equal(typeof code, "string");
          chunk("Recovered " + code);
        }
        finish("end_turn", { inputTokens: 7, outputTokens: 2 });
      } else if (text === "deny") {
        send({
          id: "deny-me",
          method: "session/request_permission",
          params: {
            sessionId,
            toolCall: { toolCallId: "synthetic-tool" },
            options: [
              { kind: "allow_once", optionId: "allow" },
              { kind: "reject_once", optionId: "reject" },
            ],
          },
        });
      } else if (text === "silent") {
        // Remain pending without emitting any assistant content.
      } else if (text === "flood") {
        chunk("accepted prefix");
        for (let i = 0; i < 4096; i++) chunk("");
        finish("end_turn");
      } else if (text === "failure") {
        chunk("partial");
        fail(id);
        turn = undefined;
      } else if (
        [
          "hold",
          "timeout",
          "max_tokens",
          "max_turn_requests",
          "refusal",
          "cancelled",
        ].includes(text)
      ) {
        chunk("partial");
        if (text !== "hold" && text !== "timeout") finish(text);
      } else {
        chunk("🪶 ");
        chunk("foreign text", "foreign-session");
        chunk("β!");
        finish("end_turn", {
          inputTokens: 7,
          outputTokens: 2,
          cachedReadTokens: 0,
          cachedWriteTokens: 1,
          totalTokens: 99,
          thoughtTokens: 42,
        });
      }
      return;
    }
    case "session/cancel":
      assert.deepEqual(params, { sessionId });
      if (turn && turn.text !== "timeout") finish("cancelled");
      return;
    case "session/close":
      assert.deepEqual(params, { sessionId });
      assert.equal(turn, undefined);
      if (config.holdClose) afterRelease("release-close", () => result(id, {}));
      else result(id, {});
      return;
    default:
      assert.fail("Unexpected synthetic ACP call");
  }
});
`;
