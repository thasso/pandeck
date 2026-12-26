import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, test, vi } from "vitest";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type Context,
} from "@earendil-works/pi-ai";
import type { PiEngineHandle } from "./piSdk/piEngine.ts";
import type { PiEngineOpenSpec } from "./piSdk/piEngineHost.ts";
import type {
  ClaudeSdkSeam,
  ClaudeQueryParams,
  ClaudeSdkMessage,
} from "./claudeSdk/sdkSeam.ts";

const tmp = mkdtempSync(join(tmpdir(), "account-switch-engines-"));
process.env.ASSISTANT_CWD = tmp;
process.env.DATA_DIR = join(tmp, "data");
const profiles = await import("./credentialProfiles.ts");
const { sessionStore } = await import("./db/sessionStore.ts");
const { piStore } = await import("./piSdk/piStore.ts");
const {
  nativePiSessionForTests,
  piToolActivationForTests,
  syncPiEngineMirrorForTests,
} = await import("./piSdk/piEngine.ts");
const { claudeSdkStore } = await import("./claudeSdk/claudeSdkStore.ts");
const { piModelForAccount } = await import("./harnesses/models.ts");
const { createSession } = await import("./harnesses/create.ts");
const { updateSettings, getSettings } = await import("./settings.ts");
updateSettings({ claudeSdk: { enabled: true } });
const { sessionRuntime } = await import("./session/runtimeInstance.ts");
const { ensureRuntimeSessionWithRuntime, promptRuntimeSessionWithRuntime } =
  await import("./session/runtimePrompt.ts");
const lifecycle = await import("./session/runtime/liveSession.ts");
const health = await import("./accountHealth.ts");
await import("./hub.ts");
health.initializeAccountHealth({
  broadcast: () => {},
  push: async () => {},
  profiles: profiles.listCredentialProfiles,
  hasCredential: profiles.credentialProfileHasCredential,
  subscribeChanges: profiles.subscribeCredentialProfileChanges,
  subscribeDeleted: profiles.subscribeCredentialProfileDeleted,
});
const tracking = health.trackSessionRunHealth({
  session: sessionStore.get,
  subscribeStarted: lifecycle.subscribeSessionRunStarted,
  subscribeFailed: lifecycle.subscribeSessionRunFailed,
  subscribeClosed: lifecycle.subscribeSessionTurnClosed,
});
afterAll(() => {
  tracking.dispose();
  rmSync(tmp, { recursive: true, force: true });
});

function account(provider: "claude" | "openai-codex", name: string) {
  const p = profiles.createCredentialProfile({ provider, name });
  if (provider === "openai-codex")
    writeFileSync(
      join(profiles.piAgentDir(p.id), "auth.json"),
      JSON.stringify({
        "openai-codex": {
          type: "oauth",
          access: "test-token",
          refresh: "test-refresh",
          expires: Date.now() + 86400_000,
        },
      }),
    );
  else
    writeFileSync(
      join(profiles.claudeConfigDir(p.id), ".credentials.json"),
      JSON.stringify({
        claudeAiOauth: {
          accessToken: "test-token",
          refreshToken: "test-refresh",
          expiresAt: Date.now() + 86400_000,
        },
      }),
    );
  profiles.listCredentialProfiles();
  return p.id;
}

test.each([
  "normal",
  "encrypted",
  "admission",
  "peer-switch",
  "background",
  "plan-to-build",
  "build-to-plan",
  "rename-during-reopen",
] as const)(
  "real pi store preserves native history/SDK settlement across switching: %s",
  async (mode) => {
    const encryptedRejection = mode === "encrypted";
    const modeFlip = mode === "plan-to-build" || mode === "build-to-plan";
    const initialMode = mode === "plan-to-build" ? "plan" : "build";
    const targetMode = mode === "plan-to-build" ? "build" : "plan";
    let staged = false;
    let renameDuringReopen: (() => Promise<unknown>) | undefined;
    const extraTurns = mode === "admission" ? 3 : 0;
    const cleanup: (() => void)[] = [];
    let releaseMove: (() => void) | undefined;
    const a = account("openai-codex", "Pi A");
    const b = account("openai-codex", "Pi B");
    const calls: {
      profile: string;
      context: Context;
      activeTools: string[];
    }[] = [];
    const opens: { profile: string; session: AgentSession }[] = [];
    const internals = piStore as unknown as {
      openEngine: (
        spec: PiEngineOpenSpec,
      ) => Promise<{ engine: PiEngineHandle; info: unknown }>;
    };
    const original = internals.openEngine.bind(piStore);
    const factory = vi
      .spyOn(internals, "openEngine")
      .mockImplementation(async (spec) => {
        const opened = await original(spec);
        const session = nativePiSessionForTests(opened.engine);
        const profile = spec.credentialProfileId;
        opens.push({ profile, session });
        session.setAutoRetryEnabled(false);
        session.agent.streamFunction = (model, context) => {
          calls.push({
            profile,
            context: structuredClone(context),
            activeTools: session.getActiveToolNames(),
          });
          const rejectedReasoning =
            encryptedRejection &&
            profile === b &&
            calls.filter((call) => call.profile === b).length === 1;
          const failure = profile === a || rejectedReasoning;
          const message: AssistantMessage = {
            role: "assistant",
            api: model.api,
            provider: model.provider,
            model: model.id,
            content: [
              { type: "text", text: failure ? "" : "Recovered answer" },
            ],
            stopReason: failure ? "error" : "stop",
            ...(failure
              ? {
                  errorMessage: rejectedReasoning
                    ? "invalid_encrypted_content"
                    : "Usage limit reached",
                }
              : {}),
            timestamp: Date.now(),
            usage: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 0,
              cost: {
                input: 0,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
                total: 0,
              },
            },
          };
          const stream = createAssistantMessageEventStream();
          queueMicrotask(() => {
            stream.push({ type: "start", partial: message });
            if (!failure) {
              stream.push({
                type: "text_delta",
                contentIndex: 0,
                delta: "Recovered answer",
                partial: message,
              });
            }
            stream.push(
              failure
                ? { type: "error", reason: "error", error: message }
                : { type: "done", reason: "stop", message },
            );
            stream.end();
          });
          return stream;
        };
        // Awaited: the rename's write reaches the old handle's mirror with
        // its answer, as a rename arriving in its own macrotask would.
        if (profile === b && spec.staged === true) await renameDuringReopen?.();
        if (modeFlip && profile === b && spec.staged === true) {
          staged = true;
          await new Promise<void>((resolve) => {
            releaseMove = resolve;
          });
        }
        return opened;
      });
    const runtime = sessionRuntime;
    let id: string | undefined;
    let childId: string | undefined;
    const continuationForks: string[] = [];
    try {
      const live = await createSession({
        harness: "pi",
        agentType: modeFlip ? "developer" : "assistant",
        mode: initialMode,
        credentialProfileId: a,
        model: await piModelForAccount(a, "openai-codex", "gpt-5.5"),
        thinkingLevel: "off",
        title: "Existing session",
      });
      id = live.id;
      const file = live.sessionFile!;
      const pi = live as import("./piSdk/PiLiveSession.ts").PiLiveSession;
      const old = nativePiSessionForTests(pi.engine);
      if (mode === "rename-during-reopen") {
        renameDuringReopen = () => pi.rename("Named while reopening");
      }
      let backgroundPid: number | undefined;
      if (mode === "background") {
        const { createPiBackgroundTools } =
          await import("./piSdk/backgroundWorkExecutor.ts");
        const { inProcessBackgroundWorkForTests } =
          await import("./workers/inProcessWorker.ts");
        const { childProcessEnv } = await import("./subprocessEnv.ts");
        updateSettings({
          backgroundWork: { ...getSettings().backgroundWork, enabled: true },
        });
        const toolSession = {
          sessionId: id,
          harness: "pi" as const,
          agentType: "developer" as const,
          cwd: tmp,
        };
        const bash = createPiBackgroundTools({
          session: () => toolSession,
          childEnv: childProcessEnv,
          identity: () => ({ sessionId: id!, sessionFile: file }),
          backgroundWork: inProcessBackgroundWorkForTests(),
        })[0]!;
        const marker = join(tmp, `background-pid-${id}`);
        await bash.execute(
          {
            command: `printf '%s' "$$" > ${JSON.stringify(marker)}; sleep 300`,
            run_in_background: true,
          },
          { toolCallId: `switch-background-${id}`, session: toolSession },
        );
        await vi.waitFor(() => assert.ok(existsSync(marker)));
        backgroundPid = Number(readFileSync(marker, "utf8"));
        process.kill(backgroundPid, 0);
      }
      const history: AssistantMessage = {
        role: "assistant",
        api: old.model!.api,
        provider: "openai-codex",
        model: "gpt-5.5",
        timestamp: Date.now(),
        stopReason: "toolUse",
        content: [
          {
            type: "thinking",
            thinking: "private reasoning",
            thinkingSignature: "opaque-encrypted-reasoning",
          },
          { type: "text", text: "Earlier answer" },
          {
            type: "toolCall",
            id: "old-tool",
            name: "Read",
            arguments: { file_path: "earlier.txt" },
          },
        ],
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      };
      old.sessionManager.appendMessage({
        role: "user",
        content: "Earlier question",
        timestamp: Date.now(),
      });
      old.sessionManager.appendMessage(history);
      old.sessionManager.appendMessage({
        role: "toolResult",
        toolCallId: "old-tool",
        toolName: "Read",
        content: [{ type: "text", text: "Earlier tool result" }],
        isError: false,
        timestamp: Date.now(),
      });
      if (encryptedRejection) {
        for (const toolCall of [false, true]) {
          const omitted = old.sessionManager.appendMessage({
            ...history,
            stopReason: "error",
            content: [
              {
                type: "thinking",
                thinking: "abandoned thinking",
                thinkingSignature: "omitted-signed-reasoning",
              },
              { type: "text", text: "Omitted retry attempt" },
              ...(toolCall
                ? [
                    {
                      type: "toolCall" as const,
                      id: "omitted-call",
                      name: "Read",
                      arguments: { file_path: "omitted.txt" },
                    },
                  ]
                : []),
            ],
          });
          old.sessionManager.appendContextEdit(omitted, null);
          if (toolCall) {
            const result = old.sessionManager.appendMessage({
              role: "toolResult",
              toolCallId: "omitted-call",
              toolName: "Read",
              content: [{ type: "text", text: "Omitted retry result" }],
              isError: false,
              timestamp: Date.now(),
            });
            old.sessionManager.appendContextEdit(result, null);
          }
        }
        const edited = old.sessionManager.appendMessage({
          ...history,
          stopReason: "stop",
          content: [
            {
              type: "thinking",
              thinking: "edited thinking",
              thinkingSignature: "edited-signature",
            },
            { type: "text", text: "Raw pre-edit answer" },
          ],
        });
        old.sessionManager.appendContextEdit(edited, {
          content: [
            {
              type: "thinking",
              thinking: "edited thinking",
              thinkingSignature: "edited-signature",
            },
            { type: "text", text: "Current edited answer" },
          ],
        });
      }
      const peer = await import("./peerPrompt.ts");
      const { peerPromptStore } = await import("./db/peerPromptStore.ts");
      let sender: string | undefined;
      if (mode === "admission" || mode === "peer-switch") {
        const { installDeliveryTestScheduler } =
          await import("./test/deliveryScheduler.ts");
        const { setDeliveryWake } = await import("./deliveryWake.ts");
        const scheduler = installDeliveryTestScheduler({
          live: (sessionId) => (sessionId === pi.sessionId ? pi : undefined),
          acquire: async (sessionId) =>
            sessionId === pi.sessionId ? pi : undefined,
        });
        cleanup.push(() => setDeliveryWake(undefined));
        let moving = false;
        const originalSwitch = pi.switchAccount.bind(pi);
        const move = vi
          .spyOn(pi, "switchAccount")
          .mockImplementation(async (next, admit) => {
            moving = true;
            await new Promise<void>((resolve) => {
              releaseMove = resolve;
            });
            return originalSwitch(next, admit);
          });
        cleanup.push(() => move.mockRestore());
        peer.setPeerPromptAutoDeliverForTests(false);
        cleanup.push(() => peer.setPeerPromptAutoDeliverForTests(true));
        const uninstallNotices = peer.installDelegationFailureNotices();
        cleanup.push(uninstallNotices);
        sender = randomUUID();
        sessionStore.upsert({
          id: sender,
          harness: "pi",
          agentType: "assistant",
          title: "Peer sender",
        });
        const first =
          mode === "peer-switch"
            ? await peer.sendPeerPrompt({
                senderSessionId: sender,
                targetSessionId: id,
                prompt: "Keep the original question",
                responseRequested: true,
              })
            : undefined;
        const sent = first
          ? scheduler.drain(id)
          : promptRuntimeSessionWithRuntime(
              runtime,
              live,
              "Keep the original question",
            );
        await vi.waitFor(() => assert.ok(moving));
        if (first)
          assert.equal(
            peerPromptStore.getById(first.message.id)?.status,
            "acknowledged",
          );
        const { runClearForHost, runCompactForHost } =
          await import("./hostSlashCommands.ts");
        const leaf = nativePiSessionForTests(
          pi.engine,
        ).sessionManager.getLeafId();
        await assert.rejects(pi.acceptCommitDryRun("not-an-entry"), {
          name: "AccountSwitchInProgressError",
        });
        await assert.rejects(runClearForHost(pi), {
          name: "AccountSwitchInProgressError",
        });
        await assert.rejects(runCompactForHost(pi, ""), {
          name: "AccountSwitchInProgressError",
        });
        assert.equal(
          nativePiSessionForTests(pi.engine).sessionManager.getLeafId(),
          leaf,
        );
        if (mode === "admission") {
          const queue = await import("./promptQueue.ts");
          const { promptQueueStore } = await import("./db/promptQueueStore.ts");
          const handoffs = await import("./agentHandoffs.ts");
          const { agentHandoffStore } =
            await import("./db/agentHandoffStore.ts");
          queue.setPromptQueueHost({
            live: () => pi as never,
            publish: () => {},
            reportError: () => assert.fail("queue must not pause on recovery"),
            yieldToOthers: () => {},
          });
          cleanup.push(() => queue.setPromptQueueHost(undefined));
          queue.queuePrompt(id, { text: "Queued user input" });
          await scheduler.wake(id);
          assert.equal(promptQueueStore.state(id).items.length, 1);
          assert.equal(promptQueueStore.state(id).paused, false);
          const waiting = await peer.sendPeerPrompt({
            senderSessionId: sender,
            targetSessionId: id,
            prompt: "Waiting peer input",
            responseRequested: false,
          });
          await scheduler.drain(id);
          assert.equal(
            peerPromptStore.getById(waiting.message.id)?.attempts,
            0,
          );
          assert.equal(
            peerPromptStore.getById(waiting.message.id)?.status,
            "queued",
          );
          assert.equal(
            await handoffs.deliverAgentHandoff({
              sessionId: id,
              driver: pi,
              text: "Waiting handoff",
              origin: { kind: "system", source: "review-outcome" },
            }),
            "queued",
          );
          assert.equal(agentHandoffStore.listForSession(id)[0]?.attempts, 0);
          lifecycle.setSessionIdleHook((sid, runId) => {
            void scheduler.wake(sid, runId);
          });
          cleanup.push(() => lifecycle.setSessionIdleHook(undefined));
          releaseMove!();
          await sent;
          await vi.waitFor(() => {
            assert.equal(promptQueueStore.state(id!).items.length, 0);
            assert.equal(promptQueueStore.state(id!).paused, false);
            assert.equal(
              peerPromptStore.getById(waiting.message.id)?.status,
              "completed",
              peerPromptStore.getById(waiting.message.id)?.failureReason,
            );
            assert.equal(agentHandoffStore.listForSession(id!).length, 0);
          });
        } else {
          releaseMove!();
          await sent;
          const settled = peerPromptStore.getById(first!.message.id)!;
          assert.equal(settled.status, "awaiting_response");
          assert.equal(settled.interruptionKind, undefined);
          assert.equal(settled.failureReason, undefined);
        }
      } else if (modeFlip) {
        const sent = promptRuntimeSessionWithRuntime(
          runtime,
          live,
          "Keep the original question",
        );
        await vi.waitFor(() => assert.ok(staged));
        const replacement = opens.at(-1)!.session;
        for (const name of ["edit", "write"])
          assert.equal(
            replacement.getActiveToolNames().includes(name),
            initialMode === "build",
          );
        await pi.setMode(targetMode);
        for (const name of ["edit", "write"])
          assert.equal(
            old.getActiveToolNames().includes(name),
            targetMode === "build",
          );
        releaseMove!();
        await sent;
        assert.equal(pi.sessionMode, targetMode);
        assert.equal(sessionStore.get(id)?.mode, targetMode);
        for (const name of ["edit", "write"]) {
          assert.equal(
            replacement.getActiveToolNames().includes(name),
            targetMode === "build",
          );
          assert.equal(
            calls.at(-1)!.activeTools.includes(name),
            targetMode === "build",
          );
        }
      } else if (mode === "rename-during-reopen") {
        await assert.rejects(
          promptRuntimeSessionWithRuntime(
            runtime,
            live,
            "Keep the original question",
          ),
        );
        assert.equal(
          calls.length,
          1,
          "stale replacement never runs a continuation",
        );
        assert.equal(nativePiSessionForTests(pi.engine), old);
        assert.equal(live.credentialProfileId, a);
        assert.equal(sessionStore.get(id)?.credentialProfileId, a);
        assert.notEqual(
          old.sessionManager.getLeafId(),
          opens.at(-1)!.session.sessionManager.getLeafId(),
        );
        assert.equal(
          old.sessionManager.getSessionName(),
          "Named while reopening",
        );
        assert.ok(readFileSync(file, "utf8").includes("Named while reopening"));
        const timeline = JSON.stringify(runtime.get(id)!.clientTimeline());
        assert.ok(
          timeline.includes(
            "The account switch could not safely resume this session",
          ),
        );
        assert.ok(!timeline.includes("Switched from"));
        return;
      } else
        await promptRuntimeSessionWithRuntime(
          runtime,
          live,
          "Keep the original question",
        );
      await vi.waitFor(() =>
        assert.equal(calls.length, (encryptedRejection ? 3 : 2) + extraTurns),
      );
      await vi.waitFor(() => assert.equal(live.isRunning, false));
      assert.equal(live.credentialProfileId, b);
      assert.equal(sessionStore.get(id)?.credentialProfileId, b);
      assert.equal(live.sessionFile, file);
      assert.equal(nativePiSessionForTests(pi.engine).sessionId, old.sessionId);
      assert.notEqual(
        nativePiSessionForTests(pi.engine),
        old,
        "engine and its account registry reopened, wrapper retained",
      );
      assert.deepEqual(
        opens.map((o) => o.profile),
        [a, b],
      );
      assert.ok(
        JSON.stringify(calls[1]!.context).includes(
          "Keep the original question",
        ),
      );
      assert.ok(!JSON.stringify(calls[1]!.context).includes("Switched from"));
      assert.ok(
        JSON.stringify(calls[1]!.context).includes(
          "opaque-encrypted-reasoning",
        ),
        "signed reasoning is not dropped preemptively",
      );
      const finalContext = JSON.stringify(calls.at(-1)!.context);
      assert.ok(
        finalContext.includes("Earlier answer") &&
          finalContext.includes("Earlier tool result") &&
          finalContext.includes("old-tool"),
      );
      assert.equal(
        finalContext.includes("opaque-encrypted-reasoning"),
        !encryptedRejection,
      );
      if (encryptedRejection) {
        for (const omitted of [
          "Omitted retry attempt",
          "Omitted retry result",
          "omitted-call",
          "Raw pre-edit answer",
        ]) {
          assert.ok(
            !finalContext.includes(omitted),
            `fallback preserves existing omission/edit: ${omitted}`,
          );
        }
        assert.ok(
          finalContext.includes("Current edited answer"),
          "fallback filters current projected content",
        );
        const physical = readFileSync(file, "utf8");
        assert.ok(
          physical.includes("Omitted retry attempt") &&
            physical.includes("omitted-call"),
          "omitted physical history remains append-only",
        );
      }
      assert.deepEqual(
        calls.map((call) => call.profile),
        encryptedRejection
          ? [a, b, b]
          : [a, b, ...Array.from({ length: extraTurns }, () => b)],
      );
      assert.ok(
        readFileSync(file, "utf8").includes("opaque-encrypted-reasoning"),
        "physical history stays intact even on fallback",
      );
      const native = readFileSync(file, "utf8")
        .trim()
        .split("\n")
        .map(
          (line) =>
            JSON.parse(line) as {
              type: string;
              message?: { role?: string };
              customType?: string;
              display?: boolean;
            },
        );
      assert.equal(
        native.filter((e) => e.type === "message" && e.message?.role === "user")
          .length,
        2 + extraTurns,
      );
      assert.ok(
        native.some(
          (e) =>
            e.type === "custom_message" &&
            e.customType === "account-continuation" &&
            !e.display,
        ),
      );
      assert.equal(
        runtime
          .get(id)!
          .getSnapshot()
          .entries.filter((e) => e.type === "message" && e.role === "user")
          .length,
        1 + extraTurns,
      );
      assert.ok(health.readAccountBench(a, "gpt-5.5"));
      const nativeUser = nativePiSessionForTests(pi.engine)
        .sessionManager.getBranch()
        .find(
          (entry) =>
            entry.type === "message" &&
            entry.message.role === "user" &&
            JSON.stringify(entry.message.content).includes(
              "Keep the original question",
            ),
        );
      assert.ok(nativeUser);
      const appUser = runtime
        .get(id)!
        .clientTimeline()
        .find((entry) => entry.type === "message" && entry.role === "user");
      assert.ok(appUser);
      const child = await piStore.forkSession(
        "assistant",
        file,
        nativeUser.id,
        "at",
        appUser.id,
      );
      childId = child.id;
      assert.equal(
        child.credentialProfileId,
        b,
        "a historical fork inherits the current account, not the original one",
      );
      assert.equal(sessionStore.get(child.id)?.credentialProfileId, b);
      if (mode === "normal" || mode === "encrypted") {
        const recovered = runtime
          .get(id)!
          .clientTimeline()
          .findLast(
            (entry) => entry.type === "message" && entry.role === "assistant",
          );
        assert.ok(recovered);
        const anchors = runtime.forkAnchors(id, recovered.id);
        assert.ok(
          anchors.ownTurnEnd,
          "recovered reply has a terminal fork anchor",
        );
        const recoveredFork = await piStore.forkSession(
          "assistant",
          file,
          anchors.ownTurnEnd,
          "at",
          recovered.id,
        );
        continuationForks.push(recoveredFork.id);
        assert.ok(
          JSON.stringify(
            nativePiSessionForTests(recoveredFork.engine).messages,
          ).includes("Recovered answer"),
        );
        const copied = runtime.forkLog(id, recoveredFork.id, recovered.id);
        assert.ok(JSON.stringify(copied).includes("Recovered answer"));
        await promptRuntimeSessionWithRuntime(
          runtime,
          live,
          "Next user question",
        );
        if (encryptedRejection) {
          const laterContext = JSON.stringify(calls.at(-1)!.context);
          assert.ok(!laterContext.includes("Omitted retry attempt"));
          assert.ok(!laterContext.includes("omitted-call"));
          assert.ok(!laterContext.includes("Raw pre-edit answer"));
          assert.ok(laterContext.includes("Current edited answer"));
        }
        const nextUser = runtime
          .get(id)!
          .clientTimeline()
          .findLast(
            (entry) => entry.type === "message" && entry.role === "user",
          );
        assert.ok(nextUser);
        const nextAnchors = runtime.forkAnchors(id, nextUser.id);
        assert.equal(nextAnchors.previous, anchors.ownTurnEnd);
        assert.equal(
          nextAnchors.previousEntryId,
          recovered.id,
          "fork before next prompt keeps recovered reply",
        );
        assert.ok(nextAnchors.own);
        const beforeFork = await piStore.forkSession(
          "assistant",
          file,
          nextAnchors.own,
          "before",
          nextUser.id,
        );
        continuationForks.push(beforeFork.id);
        assert.ok(
          JSON.stringify(
            nativePiSessionForTests(beforeFork.engine).messages,
          ).includes("Recovered answer"),
        );
        assert.ok(
          !JSON.stringify(
            nativePiSessionForTests(beforeFork.engine).messages,
          ).includes("Next user question"),
        );
        const beforeLog = runtime.forkLog(
          id,
          beforeFork.id,
          nextAnchors.previousEntryId,
        );
        assert.ok(JSON.stringify(beforeLog).includes("Recovered answer"));
        assert.ok(!JSON.stringify(beforeLog).includes("Next user question"));
      }
      if (backgroundPid) {
        process.kill(backgroundPid, 0);
        const { backgroundWorkStore } =
          await import("./db/backgroundWorkStore.ts");
        assert.equal(
          backgroundWorkStore.listItems({ ownerSessionId: id, state: "active" })
            .length,
          1,
        );
      }
    } finally {
      if (mode === "background" && id) {
        const { backgroundWorkSupervisor } =
          await import("./backgroundWork/supervisor.ts");
        await backgroundWorkSupervisor.stopAllOwner({
          ownerSessionId: id,
          sourceRequestId: "switch-test-cleanup",
          reason: "test cleanup",
        });
      }
      releaseMove?.();
      for (const dispose of cleanup.reverse()) dispose();
      factory.mockRestore();
      if (childId) piStore.evict(childId);
      for (const child of continuationForks) piStore.evict(child);
      if (id) {
        await runtime.disposeSession(id);
        piStore.evict(id);
      }
      profiles.setCredentialProfileEnabled(a, false);
      profiles.setCredentialProfileEnabled(b, false);
    }
  },
);

test("pi staging keeps live tool exposure and pruning on refusal, then transfers them on commit", async () => {
  const {
    toolExposureForSession,
    prepareToolsForUserTurn,
    UNUSED_TOOL_PRUNE_IDLE_MS,
  } = await import("./piSdk/toolActivation.ts");
  const { sessionToolExposure } =
    await import("./tools/sessionToolExposure.ts");
  const a = account("openai-codex", "Exposure A");
  const b = account("openai-codex", "Exposure B");
  const live = await createSession({
    harness: "pi",
    agentType: "assistant",
    credentialProfileId: a,
    model: await piModelForAccount(a, "openai-codex", "gpt-5.5"),
    thinkingLevel: "off",
  });
  const pi = live as import("./piSdk/PiLiveSession.ts").PiLiveSession;
  const internals = piStore as unknown as {
    openEngine: (
      spec: PiEngineOpenSpec,
    ) => Promise<{ engine: PiEngineHandle; info: unknown }>;
  };
  const old = nativePiSessionForTests(pi.engine);
  // A native transcript must have a persisted conversation to reopen its id.
  old.sessionManager.appendMessage({
    role: "user",
    content: "Existing question",
    timestamp: Date.now(),
  });
  old.sessionManager.appendMessage({
    role: "assistant",
    api: old.model!.api,
    provider: old.model!.provider,
    model: old.model!.id,
    content: [{ type: "text", text: "Existing answer" }],
    stopReason: "stop",
    timestamp: Date.now(),
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  });
  // The appends bypassed the handle; its mirror learns of them here.
  await syncPiEngineMirrorForTests(pi.engine);
  const previous = piToolActivationForTests(pi.engine);
  previous.initialize(["kb_read"]);
  // The seed bypassed the handle; its mirror (the inspector's source) learns
  // of it here.
  await syncPiEngineMirrorForTests(pi.engine);
  const exposure = previous.exposure();
  let staged: AgentSession | undefined;
  let release: (() => void) | undefined;
  const openEngine = internals.openEngine.bind(piStore);
  const factory = vi
    .spyOn(internals, "openEngine")
    .mockImplementation(async (spec) => {
      const replacement = await openEngine(spec);
      if (spec.staged === true) {
        staged = nativePiSessionForTests(replacement.engine);
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      }
      return replacement;
    });
  let refuse = false;
  try {
    const switching = pi.switchAccount(b, () => {
      if (refuse) throw new Error("Recovery admission was withdrawn.");
    });
    const rejected = assert.rejects(switching, /admission was withdrawn/);
    await vi.waitFor(() => assert.ok(staged));
    assert.deepEqual(
      toolExposureForSession(live.id),
      exposure,
      "staging has not replaced the live registry",
    );
    assert.deepEqual(sessionToolExposure(live.id), exposure);
    refuse = true;
    release!();
    await rejected;
    assert.equal(nativePiSessionForTests(pi.engine), old);
    assert.equal(pi.credentialProfileId, a);
    assert.deepEqual(
      toolExposureForSession(live.id),
      exposure,
      "staged disposal leaves live exposure intact",
    );
    assert.deepEqual(sessionToolExposure(live.id), exposure);
    assert.deepEqual(
      prepareToolsForUserTurn(live.id, UNUSED_TOOL_PRUNE_IDLE_MS),
      ["kb_read"],
    );
    assert.equal(
      old.getActiveToolNames().includes("kb_read"),
      false,
      "cold prune still reaches the live activation",
    );
    factory.mockRestore();
    await pi.switchAccount(b, () => {});
    const current = piToolActivationForTests(pi.engine);
    assert.notEqual(current, previous);
    assert.notEqual(nativePiSessionForTests(pi.engine), old);
    assert.deepEqual(toolExposureForSession(live.id), current.exposure());
    assert.deepEqual(sessionToolExposure(live.id), current.exposure());
    current.initialize(["kb_read"]);
    assert.equal(
      nativePiSessionForTests(pi.engine)
        .getActiveToolNames()
        .includes("kb_read"),
      true,
    );
    assert.deepEqual(
      prepareToolsForUserTurn(live.id, UNUSED_TOOL_PRUNE_IDLE_MS),
      ["kb_read"],
    );
    assert.equal(
      nativePiSessionForTests(pi.engine)
        .getActiveToolNames()
        .includes("kb_read"),
      false,
      "committed prune reaches replacement",
    );
  } finally {
    release?.();
    factory.mockRestore();
    await sessionRuntime.disposeSession(live.id);
    piStore.evict(live.id);
    profiles.setCredentialProfileEnabled(a, false);
    profiles.setCredentialProfileEnabled(b, false);
  }
});

test("with a gateway link, a pi staged switch holds the replacement's lease beside the old one; commit ends the old, refusal the replacement's", async () => {
  const { startGatewayLinkForTests } = await import("./test/gatewayLink.ts");
  const gateway = await startGatewayLinkForTests();
  const live = () =>
    gateway.engineLeases().filter((record) => record.revoked === undefined);
  const lease = (leaseId: string) =>
    gateway.engineLeases().find((record) => record.leaseId === leaseId);
  const p = account("openai-codex", "Leased P");
  const q = account("openai-codex", "Leased Q");
  const created = await createSession({
    harness: "pi",
    agentType: "assistant",
    credentialProfileId: p,
    model: await piModelForAccount(p, "openai-codex", "gpt-5.5"),
    thinkingLevel: "off",
  });
  const pi = created as import("./piSdk/PiLiveSession.ts").PiLiveSession;
  const internals = piStore as unknown as {
    openEngine: (
      spec: PiEngineOpenSpec,
    ) => Promise<{ engine: PiEngineHandle; info: unknown }>;
  };
  const old = nativePiSessionForTests(pi.engine);
  // A native transcript must have a persisted conversation to reopen its id.
  old.sessionManager.appendMessage({
    role: "user",
    content: "Existing question",
    timestamp: Date.now(),
  });
  old.sessionManager.appendMessage({
    role: "assistant",
    api: old.model!.api,
    provider: old.model!.provider,
    model: old.model!.id,
    content: [{ type: "text", text: "Existing answer" }],
    stopReason: "stop",
    timestamp: Date.now(),
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  });
  await syncPiEngineMirrorForTests(pi.engine);
  const [held] = live();
  assert.equal(held?.profileId, p);
  const owner = { workerId: "local", sessionId: pi.id };
  assert.deepEqual(held.owner, owner);
  /** The live engine leases once each staged replacement opened. */
  const atStaged: ReturnType<typeof live>[] = [];
  const openEngine = internals.openEngine.bind(piStore);
  const factory = vi
    .spyOn(internals, "openEngine")
    .mockImplementation(async (spec) => {
      const replacement = await openEngine(spec);
      if (spec.staged === true) atStaged.push(live());
      return replacement;
    });
  try {
    await assert.rejects(
      // Admitted until the replacement has opened, then withdrawn.
      pi.switchAccount(q, () => {
        if (atStaged.length > 0)
          throw new Error("Recovery admission was withdrawn.");
      }),
      /admission was withdrawn/,
    );
    assert.equal(atStaged.length, 1);
    const refused = atStaged[0]!.find((record) => record.profileId === q);
    assert.ok(refused, "the refused replacement held a lease for Q");
    assert.deepEqual(refused.owner, owner);
    assert.ok(atStaged[0]!.some((record) => record.leaseId === held.leaseId));
    await vi.waitFor(() =>
      assert.equal(lease(refused.leaseId)?.revoked, "session-ended"),
    );
    assert.equal(lease(held.leaseId)?.revoked, undefined);
    assert.equal(pi.credentialProfileId, p);

    await pi.switchAccount(q, () => {});
    assert.equal(atStaged.length, 2);
    const committed = atStaged[1]!.find((record) => record.profileId === q);
    assert.ok(committed, "the committed replacement held a lease for Q");
    assert.deepEqual(committed.owner, owner);
    assert.ok(atStaged[1]!.some((record) => record.leaseId === held.leaseId));
    await vi.waitFor(() =>
      assert.equal(lease(held.leaseId)?.revoked, "session-ended"),
    );
    assert.equal(lease(committed.leaseId)?.revoked, undefined);
    assert.equal(pi.credentialProfileId, q);
  } finally {
    factory.mockRestore();
    await sessionRuntime.disposeSession(pi.id);
    piStore.evict(pi.id);
    profiles.setCredentialProfileEnabled(p, false);
    profiles.setCredentialProfileEnabled(q, false);
    await gateway.close();
  }
});

test("real Claude store terminates its old epoch, copies JSONL/subagents and resumes the same native id", async () => {
  const a = account("claude", "Claude A");
  const b = account("claude", "Claude B");
  const providerId = randomUUID();
  const project = "-account-switch-test";
  const from = join(profiles.claudeConfigDir(a), "projects", project);
  mkdirSync(join(from, providerId, "subagents"), { recursive: true });
  const nativeBody =
    '{"type":"assistant","message":{"content":[{"type":"thinking","thinking":"signed reasoning","signature":"signature-a"},{"type":"tool_use","id":"tool-a","name":"Read","input":{"file_path":"x"}}]}}\n';
  writeFileSync(join(from, `${providerId}.jsonl`), nativeBody);
  writeFileSync(
    join(from, providerId, "subagents", "child.jsonl"),
    "subagent history\n",
  );
  const queries: ClaudeQueryParams[] = [];
  const inputs: unknown[] = [];
  let oldEnded = false;
  const seam: ClaudeSdkSeam = {
    query(params) {
      const index = queries.length;
      const messageId = randomUUID();
      if (index)
        assert.ok(
          oldEnded,
          "old query iterator ended before replacement opens",
        );
      queries.push(params);
      return {
        async *[Symbol.asyncIterator]() {
          try {
            if (typeof params.prompt !== "string") {
              const iterator = params.prompt[Symbol.asyncIterator]();
              const input = await iterator.next();
              assert.equal(input.done, false);
              inputs.push(input.value);
              if (!index)
                writeFileSync(
                  join(from, `${providerId}.jsonl`),
                  nativeBody + JSON.stringify(input.value) + "\n",
                );
              await iterator.return?.();
            }
            yield {
              type: "system",
              subtype: "init",
              session_id: providerId,
              uuid: randomUUID(),
            } as ClaudeSdkMessage;
            yield {
              type: "stream_event",
              session_id: providerId,
              uuid: randomUUID(),
              event: { type: "message_start", message: { id: messageId } },
              parent_tool_use_id: null,
            } as unknown as ClaudeSdkMessage;
            yield {
              type: "assistant",
              session_id: providerId,
              uuid: randomUUID(),
              message: {
                id: messageId,
                model: "claude-sonnet-4-6",
                content: [
                  {
                    type: "text",
                    text: index ? "Recovered answer" : "Usage limit reached",
                  },
                ],
                usage: { input_tokens: 0, output_tokens: 0 },
              },
              ...(index ? {} : { error: "rate_limit" }),
            } as unknown as ClaudeSdkMessage;
            yield {
              type: "result",
              subtype: index ? "success" : "error_during_execution",
              is_error: !index,
              session_id: providerId,
              uuid: randomUUID(),
              ...(index
                ? {}
                : { errors: ["Usage limit reached"], api_error_status: 429 }),
              total_cost_usd: 0,
              modelUsage: {},
            } as unknown as ClaudeSdkMessage;
          } finally {
            if (!index) oldEnded = true;
          }
        },
      };
    },
  };
  seam.forkSession = async (nativeId, options) => {
    assert.equal(nativeId, providerId);
    assert.equal(
      (options.sessionStore as { root: string }).root,
      profiles.claudeConfigDir(b),
    );
    return { sessionId: randomUUID() };
  };
  const internals = claudeSdkStore as unknown as {
    seam: () => Promise<ClaudeSdkSeam>;
  };
  const factory = vi.spyOn(internals, "seam").mockResolvedValue(seam);
  const runtime = sessionRuntime;
  const id = randomUUID();
  let childId: string | undefined;
  try {
    const live = await createSession({
      harness: "claude-sdk",
      id,
      agentType: "assistant",
      credentialProfileId: a,
      modelId: "sonnet",
      thinkingLevel: "medium",
      title: "Existing Claude",
    });
    await promptRuntimeSessionWithRuntime(
      runtime,
      live,
      "Keep the Claude question",
    ).catch(() => {});
    await vi.waitFor(() => assert.equal(queries.length, 2));
    await vi.waitFor(() => assert.equal(live.isRunning, false));
    assert.equal(live.credentialProfileId, b);
    assert.equal(sessionStore.get(id)?.credentialProfileId, b);
    assert.equal(queries[1]!.options?.resume, providerId);
    assert.equal(
      queries[1]!.options?.env?.CLAUDE_CONFIG_DIR,
      profiles.claudeConfigDir(b),
    );
    const to = join(profiles.claudeConfigDir(b), "projects", project);
    assert.equal(
      readFileSync(join(to, `${providerId}.jsonl`), "utf8"),
      nativeBody + JSON.stringify(inputs[0]) + "\n",
    );
    assert.equal(
      readFileSync(join(to, providerId, "subagents", "child.jsonl"), "utf8"),
      "subagent history\n",
    );
    assert.equal(existsSync(join(from, `${providerId}.jsonl`)), false);
    assert.equal(existsSync(join(from, providerId)), false);
    assert.equal(inputs.length, 2);
    assert.equal(
      (
        readFileSync(join(to, `${providerId}.jsonl`), "utf8").match(
          /Keep the Claude question/g,
        ) ?? []
      ).length,
      1,
    );
    assert.ok(!JSON.stringify(inputs[1]).includes("Switched from"));
    const timeline = runtime.get(id)!.clientTimeline();
    const last = timeline.findLast(
      (entry) =>
        entry.type === "message" &&
        entry.role === "assistant" &&
        "forkable" in entry &&
        entry.forkable,
    );
    assert.ok(last);
    const anchor = runtime.forkAnchors(id, last.id).own;
    assert.ok(anchor);
    const claude =
      live as import("./claudeSdk/ClaudeSdkSession.ts").ClaudeSdkSession;
    const currentMeta = claude.toRecordMeta();
    const staleMeta = vi
      .spyOn(claude, "toRecordMeta")
      .mockReturnValue({ ...currentMeta, credentialProfileId: a });
    try {
      const child = await claudeSdkStore.forkSession(id, {
        anchor,
        keepThroughEntryId: last.id,
        forkOrigin: { harness: "claude-sdk", parentSessionId: id },
      });
      childId = child.id;
      assert.equal(
        child.credentialProfileId,
        b,
        "row binding wins even against lagged parent metadata",
      );
      assert.equal(sessionStore.get(child.id)?.credentialProfileId, b);
    } finally {
      staleMeta.mockRestore();
    }
    assert.equal(
      runtime
        .get(id)!
        .getSnapshot()
        .entries.filter((e) => e.type === "message" && e.role === "user")
        .length,
      1,
    );
  } finally {
    factory.mockRestore();
    await runtime.disposeSession(id);
    if (childId) claudeSdkStore.remove(childId);
    claudeSdkStore.remove(id);
    profiles.setCredentialProfileEnabled(a, false);
    profiles.setCredentialProfileEnabled(b, false);
  }
});

test("real Claude store moves a session with no native history off a disabled account", async () => {
  const a = account("claude", "Fresh A");
  const b = account("claude", "Fresh B");
  const providerId = randomUUID();
  const queries: ClaudeQueryParams[] = [];
  const seam: ClaudeSdkSeam = {
    query(params) {
      queries.push(params);
      return {
        async *[Symbol.asyncIterator]() {
          if (typeof params.prompt !== "string") {
            const iterator = params.prompt[Symbol.asyncIterator]();
            await iterator.next();
            await iterator.return?.();
          }
          yield {
            type: "system",
            subtype: "init",
            session_id: providerId,
            uuid: randomUUID(),
          } as ClaudeSdkMessage;
          yield {
            type: "result",
            subtype: "success",
            is_error: false,
            session_id: providerId,
            uuid: randomUUID(),
            total_cost_usd: 0,
            modelUsage: {},
          } as unknown as ClaudeSdkMessage;
        },
      };
    },
  };
  const internals = claudeSdkStore as unknown as {
    seam: () => Promise<ClaudeSdkSeam>;
  };
  const factory = vi.spyOn(internals, "seam").mockResolvedValue(seam);
  const id = randomUUID();
  try {
    const live = await createSession({
      harness: "claude-sdk",
      id,
      agentType: "assistant",
      credentialProfileId: a,
      modelId: "sonnet",
      thinkingLevel: "medium",
      title: "Fresh Claude",
    });
    profiles.setCredentialProfileEnabled(a, false);
    await promptRuntimeSessionWithRuntime(sessionRuntime, live, "First turn");
    assert.equal(live.credentialProfileId, b);
    assert.equal(sessionStore.get(id)?.credentialProfileId, b);
    assert.equal(queries.length, 1);
    assert.equal(queries[0]!.options?.resume, undefined);
    assert.equal(
      queries[0]!.options?.env?.CLAUDE_CONFIG_DIR,
      profiles.claudeConfigDir(b),
    );
    assert.ok(
      JSON.stringify(sessionRuntime.get(id)!.clientTimeline()).includes(
        "Switched from Fresh A to Fresh B — Fresh A is disabled.",
      ),
    );
  } finally {
    factory.mockRestore();
    await sessionRuntime.disposeSession(id);
    claudeSdkStore.remove(id);
    profiles.setCredentialProfileEnabled(a, false);
    profiles.setCredentialProfileEnabled(b, false);
  }
});

/* ------------------- cybersecurity refusals → enterprise ------------------- */

const CYBER_TEXT =
  "This content was flagged for possible cybersecurity risk. If this seems wrong, try rephrasing your request.";

test.each(["moved", "revoked-while-staging"] as const)(
  "real pi store: a cybersecurity refusal moves to an enterprise account with the requirement in the same commit: %s",
  async (mode) => {
    const a = account("openai-codex", `Cyber personal ${mode}`);
    const e = account("openai-codex", `Cyber work ${mode}`);
    profiles.patchCredentialProfile(e, { enterprise: true });
    const calls: string[] = [];
    const internals = piStore as unknown as {
      openEngine: (
        spec: PiEngineOpenSpec,
      ) => Promise<{ engine: PiEngineHandle; info: unknown }>;
    };
    const original = internals.openEngine.bind(piStore);
    const factory = vi
      .spyOn(internals, "openEngine")
      .mockImplementation(async (spec) => {
        const opened = await original(spec);
        const session = nativePiSessionForTests(opened.engine);
        const profile = spec.credentialProfileId;
        session.setAutoRetryEnabled(false);
        session.agent.streamFunction = (model) => {
          calls.push(profile);
          const failure = profile === a;
          const message: AssistantMessage = {
            role: "assistant",
            api: model.api,
            provider: model.provider,
            model: model.id,
            content: [{ type: "text", text: failure ? "" : "Reviewed" }],
            stopReason: failure ? "error" : "stop",
            ...(failure ? { errorMessage: CYBER_TEXT } : {}),
            timestamp: Date.now(),
            usage: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 0,
              cost: {
                input: 0,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
                total: 0,
              },
            },
          };
          const stream = createAssistantMessageEventStream();
          queueMicrotask(() => {
            stream.push({ type: "start", partial: message });
            stream.push(
              failure
                ? { type: "error", reason: "error", error: message }
                : { type: "done", reason: "stop", message },
            );
            stream.end();
          });
          return stream;
        };
        // The target loses its enterprise flag while the replacement stages.
        if (mode === "revoked-while-staging" && profile === e && spec.staged)
          profiles.patchCredentialProfile(e, { enterprise: false });
        return opened;
      });
    let id: string | undefined;
    try {
      const live = await createSession({
        harness: "pi",
        agentType: "assistant",
        credentialProfileId: a,
        model: await piModelForAccount(a, "openai-codex", "gpt-5.5"),
        thinkingLevel: "off",
        title: "Cyber review",
      });
      id = live.id;
      await promptRuntimeSessionWithRuntime(
        sessionRuntime,
        live,
        "Review the exploit",
      ).catch(() => {});
      await vi.waitFor(() =>
        assert.ok(
          JSON.stringify(sessionRuntime.get(live.id)!.clientTimeline()).match(
            /Switched from|could not safely resume/,
          ),
        ),
      );
      await vi.waitFor(() => assert.equal(live.isRunning, false));
      const row = sessionStore.get(live.id);
      if (mode === "moved") {
        await vi.waitFor(() => assert.deepEqual(calls, [a, e]));
        assert.equal(live.credentialProfileId, e);
        assert.equal(row?.credentialProfileId, e);
        assert.equal(row?.requiresEnterprise, true);
        assert.ok(
          JSON.stringify(
            sessionRuntime.get(live.id)!.clientTimeline(),
          ).includes(
            `Switched from Cyber personal moved to Cyber work moved — cybersecurity refusal. This session now requires an enterprise account.`,
          ),
        );
      } else {
        assert.deepEqual(calls, [a], "no continuation runs");
        assert.equal(live.credentialProfileId, a);
        assert.equal(row?.credentialProfileId, a);
        assert.equal(row?.requiresEnterprise, undefined);
      }
    } finally {
      factory.mockRestore();
      if (id) {
        await sessionRuntime.disposeSession(id);
        piStore.evict(id);
      }
      profiles.setCredentialProfileEnabled(a, false);
      profiles.setCredentialProfileEnabled(e, false);
    }
  },
);

test.each(["continues", "fails-after-commit"] as const)(
  "real Claude store: a structured cyber refusal moves to an enterprise account with the requirement persisted: %s",
  async (mode) => {
    const a = account("claude", `Claude personal ${mode}`);
    const e = account("claude", `Claude work ${mode}`);
    profiles.patchCredentialProfile(e, { enterprise: true });
    const providerId = randomUUID();
    const project = "-cyber-switch-test";
    const from = join(profiles.claudeConfigDir(a), "projects", project);
    mkdirSync(from, { recursive: true });
    writeFileSync(join(from, `${providerId}.jsonl`), "{}\n");
    const queries: ClaudeQueryParams[] = [];
    const seam: ClaudeSdkSeam = {
      query(params) {
        const index = queries.length;
        queries.push(params);
        return {
          async *[Symbol.asyncIterator]() {
            if (typeof params.prompt !== "string") {
              const iterator = params.prompt[Symbol.asyncIterator]();
              await iterator.next();
              await iterator.return?.();
            }
            yield {
              type: "system",
              subtype: "init",
              session_id: providerId,
              uuid: randomUUID(),
            } as ClaudeSdkMessage;
            if (!index) {
              yield {
                type: "assistant",
                session_id: providerId,
                uuid: randomUUID(),
                parent_tool_use_id: null,
                error: "invalid_request",
                message: {
                  id: randomUUID(),
                  model: "<synthetic>",
                  stop_reason: "refusal",
                  content: [{ type: "text", text: "I can't help with that." }],
                  usage: { input_tokens: 0, output_tokens: 0 },
                },
              } as unknown as ClaudeSdkMessage;
              yield {
                type: "system",
                subtype: "model_refusal_no_fallback",
                original_model: "claude-sonnet-4-6",
                request_id: null,
                api_refusal_category: "cyber",
                content: "Claude refused this request.",
                session_id: providerId,
                uuid: randomUUID(),
              } as unknown as ClaudeSdkMessage;
            }
            yield {
              type: "result",
              subtype: "success",
              is_error: !index,
              session_id: providerId,
              uuid: randomUUID(),
              total_cost_usd: 0,
              modelUsage: {},
            } as unknown as ClaudeSdkMessage;
          },
        };
      },
    };
    const internals = claudeSdkStore as unknown as {
      seam: () => Promise<ClaudeSdkSeam>;
    };
    const factory = vi.spyOn(internals, "seam").mockResolvedValue(seam);
    const id = randomUUID();
    try {
      const live = await createSession({
        harness: "claude-sdk",
        id,
        agentType: "assistant",
        credentialProfileId: a,
        modelId: "sonnet",
        thinkingLevel: "medium",
        title: "Cyber Claude",
      });
      const claude =
        live as import("./claudeSdk/ClaudeSdkSession.ts").ClaudeSdkSession;
      if (mode === "fails-after-commit") {
        // The first step after the binding's compare-and-set throws.
        const broadcast = claude.broadcastState.bind(claude);
        let thrown = false;
        vi.spyOn(claude, "broadcastState").mockImplementation(() => {
          if (!thrown && sessionStore.get(id)?.credentialProfileId === e) {
            thrown = true;
            throw new Error("post-commit failure");
          }
          broadcast();
        });
      }
      await promptRuntimeSessionWithRuntime(
        sessionRuntime,
        live,
        "Review the exploit",
      ).catch(() => {});
      await vi.waitFor(() =>
        assert.equal(sessionStore.get(id)?.credentialProfileId, e),
      );
      await vi.waitFor(() => assert.equal(live.isRunning, false));
      const row = sessionStore.get(id);
      assert.equal(row?.requiresEnterprise, true);
      if (mode === "continues") {
        await vi.waitFor(() => assert.equal(queries.length, 2));
        assert.equal(live.credentialProfileId, e);
        assert.equal(queries[1]!.options?.resume, providerId);
        assert.equal(
          queries[1]!.options?.env?.CLAUDE_CONFIG_DIR,
          profiles.claudeConfigDir(e),
        );
      } else {
        await vi.waitFor(() =>
          assert.ok(
            JSON.stringify(sessionRuntime.get(id)!.clientTimeline()).includes(
              "could not safely resume",
            ),
          ),
        );
        assert.equal(queries.length, 1, "no continuation after the failure");
      }
    } finally {
      vi.restoreAllMocks();
      factory.mockRestore();
      await sessionRuntime.disposeSession(id);
      claudeSdkStore.remove(id);
      profiles.setCredentialProfileEnabled(a, false);
      profiles.setCredentialProfileEnabled(e, false);
    }
  },
);

test("real Claude store moves a fresh session that requires enterprise before its first turn", async () => {
  const a = account("claude", "Fresh personal");
  const e = account("claude", "Fresh work");
  profiles.patchCredentialProfile(e, { enterprise: true });
  const providerId = randomUUID();
  const queries: ClaudeQueryParams[] = [];
  const seam: ClaudeSdkSeam = {
    query(params) {
      queries.push(params);
      return {
        async *[Symbol.asyncIterator]() {
          if (typeof params.prompt !== "string") {
            const iterator = params.prompt[Symbol.asyncIterator]();
            await iterator.next();
            await iterator.return?.();
          }
          yield {
            type: "system",
            subtype: "init",
            session_id: providerId,
            uuid: randomUUID(),
          } as ClaudeSdkMessage;
          yield {
            type: "result",
            subtype: "success",
            is_error: false,
            session_id: providerId,
            uuid: randomUUID(),
            total_cost_usd: 0,
            modelUsage: {},
          } as unknown as ClaudeSdkMessage;
        },
      };
    },
  };
  const internals = claudeSdkStore as unknown as {
    seam: () => Promise<ClaudeSdkSeam>;
  };
  const factory = vi.spyOn(internals, "seam").mockResolvedValue(seam);
  const id = randomUUID();
  try {
    const live = await createSession({
      harness: "claude-sdk",
      id,
      agentType: "assistant",
      credentialProfileId: a,
      modelId: "sonnet",
      thinkingLevel: "medium",
      title: "Fresh enterprise Claude",
    });
    sessionStore.requireEnterprise(id);
    await promptRuntimeSessionWithRuntime(sessionRuntime, live, "First turn");
    assert.equal(live.credentialProfileId, e);
    assert.equal(sessionStore.get(id)?.credentialProfileId, e);
    assert.equal(sessionStore.get(id)?.requiresEnterprise, true);
    assert.equal(queries.length, 1);
    assert.equal(queries[0]!.options?.resume, undefined);
    assert.equal(
      queries[0]!.options?.env?.CLAUDE_CONFIG_DIR,
      profiles.claudeConfigDir(e),
    );
    assert.ok(
      JSON.stringify(sessionRuntime.get(id)!.clientTimeline()).includes(
        "Switched from Fresh personal to Fresh work — this session requires an enterprise account.",
      ),
    );
  } finally {
    factory.mockRestore();
    await sessionRuntime.disposeSession(id);
    claudeSdkStore.remove(id);
    profiles.setCredentialProfileEnabled(a, false);
    profiles.setCredentialProfileEnabled(e, false);
  }
});

/* ------------- a pending move of a session that is not loaded ------------- */

const { setSessionPendingRuntime } = await import("./sessionPendingRuntime.ts");
const { hub } = await import("./hub.ts");

test("a pending move of an evicted Claude session copies its history and resumes it on the target at the next turn", async () => {
  const a = account("claude", "Cold Claude A");
  const b = account("claude", "Cold Claude B");
  const providerId = randomUUID();
  const project = "-account-move-cold";
  const from = join(profiles.claudeConfigDir(a), "projects", project);
  mkdirSync(from, { recursive: true });
  const queries: ClaudeQueryParams[] = [];
  const seam: ClaudeSdkSeam = {
    query(params) {
      queries.push(params);
      return {
        async *[Symbol.asyncIterator]() {
          if (typeof params.prompt !== "string") {
            const iterator = params.prompt[Symbol.asyncIterator]();
            const input = await iterator.next();
            if (queries.length === 1)
              writeFileSync(
                join(from, `${providerId}.jsonl`),
                JSON.stringify(input.value) + "\n",
              );
            await iterator.return?.();
          }
          yield {
            type: "system",
            subtype: "init",
            session_id: providerId,
            uuid: randomUUID(),
          } as ClaudeSdkMessage;
          yield {
            type: "result",
            subtype: "success",
            is_error: false,
            session_id: providerId,
            uuid: randomUUID(),
            total_cost_usd: 0,
            modelUsage: {},
          } as unknown as ClaudeSdkMessage;
        },
      };
    },
  };
  const internals = claudeSdkStore as unknown as {
    seam: () => Promise<ClaudeSdkSeam>;
    evictIdle: (session: unknown) => boolean;
  };
  const factory = vi.spyOn(internals, "seam").mockResolvedValue(seam);
  const id = randomUUID();
  try {
    const live = await createSession({
      harness: "claude-sdk",
      id,
      agentType: "assistant",
      credentialProfileId: a,
      modelId: "sonnet",
      thinkingLevel: "medium",
      title: "Cold Claude",
    });
    await promptRuntimeSessionWithRuntime(sessionRuntime, live, "First turn");
    await vi.waitFor(() => assert.equal(live.isRunning, false));
    assert.ok(internals.evictIdle(live), "evicted while idle");
    assert.equal(hub.getLiveById(id), undefined);

    await setSessionPendingRuntime(
      id,
      { account: { kind: "account", id: b } },
      "user",
    );
    // Nothing moves until the next turn starts.
    assert.equal(sessionStore.get(id)?.credentialProfileId, a);
    assert.ok(existsSync(join(from, `${providerId}.jsonl`)));
    assert.equal(hub.getLiveById(id), undefined);

    const reopened = (await hub.acquireById(id)) as typeof live;
    await promptRuntimeSessionWithRuntime(
      sessionRuntime,
      reopened,
      "Next turn",
    );
    assert.equal(sessionStore.get(id)?.credentialProfileId, b);
    assert.equal(sessionStore.get(id)?.pendingRuntime, undefined);
    const to = join(profiles.claudeConfigDir(b), "projects", project);
    assert.match(
      readFileSync(join(to, `${providerId}.jsonl`), "utf8"),
      /First turn/,
    );
    assert.equal(existsSync(join(from, `${providerId}.jsonl`)), false);
    assert.equal(reopened.credentialProfileId, b);
    const last = queries.at(-1)!;
    assert.equal(last.options?.resume, providerId);
    assert.equal(
      last.options?.env?.CLAUDE_CONFIG_DIR,
      profiles.claudeConfigDir(b),
    );
    assert.ok(
      JSON.stringify(sessionRuntime.get(id)!.clientTimeline()).includes(
        "Switched from Cold Claude A to Cold Claude B — chosen by you.",
      ),
    );
  } finally {
    factory.mockRestore();
    await sessionRuntime.disposeSession(id);
    claudeSdkStore.remove(id);
    profiles.setCredentialProfileEnabled(a, false);
    profiles.setCredentialProfileEnabled(b, false);
  }
});

test("a pending move reopens an evicted pi session on the target with its history at the next turn", async () => {
  const a = account("openai-codex", "Cold Pi A");
  const b = account("openai-codex", "Cold Pi B");
  const calls: { profile: string; context: Context }[] = [];
  const internals = piStore as unknown as {
    openEngine: (
      spec: PiEngineOpenSpec,
    ) => Promise<{ engine: PiEngineHandle; info: unknown }>;
  };
  const original = internals.openEngine.bind(piStore);
  const factory = vi
    .spyOn(internals, "openEngine")
    .mockImplementation(async (spec) => {
      const opened = await original(spec);
      const session = nativePiSessionForTests(opened.engine);
      const profile = spec.credentialProfileId;
      session.setAutoRetryEnabled(false);
      session.agent.streamFunction = (model, context) => {
        calls.push({ profile, context: structuredClone(context) });
        const message: AssistantMessage = {
          role: "assistant",
          api: model.api,
          provider: model.provider,
          model: model.id,
          content: [{ type: "text", text: "Answer" }],
          stopReason: "stop",
          timestamp: Date.now(),
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              total: 0,
            },
          },
        };
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          stream.push({ type: "start", partial: message });
          stream.push({ type: "done", reason: "stop", message });
          stream.end();
        });
        return stream;
      };
      return opened;
    });
  let id: string | undefined;
  try {
    const live = await createSession({
      harness: "pi",
      agentType: "assistant",
      credentialProfileId: a,
      model: await piModelForAccount(a, "openai-codex", "gpt-5.5"),
      thinkingLevel: "off",
      title: "Cold pi",
    });
    id = live.id;
    await promptRuntimeSessionWithRuntime(
      sessionRuntime,
      live,
      "Cold question",
    );
    piStore.evict(id);
    assert.equal(hub.getLiveById(id), undefined);

    await setSessionPendingRuntime(
      id,
      { account: { kind: "account", id: b } },
      "coordinator",
    );
    assert.equal(sessionStore.get(id)?.credentialProfileId, a);
    const reopened = (await hub.acquireById(id)) as typeof live;
    await promptRuntimeSessionWithRuntime(
      sessionRuntime,
      reopened,
      "Warm again",
    );
    assert.equal(sessionStore.get(id)?.credentialProfileId, b);
    assert.equal(reopened.credentialProfileId, b);
    const last = calls.at(-1)!;
    assert.equal(last.profile, b);
    assert.match(JSON.stringify(last.context.messages), /Cold question/);
    assert.ok(
      JSON.stringify(sessionRuntime.get(id)!.clientTimeline()).includes(
        "Switched from Cold Pi A to Cold Pi B — chosen by its coordinating session.",
      ),
    );
  } finally {
    factory.mockRestore();
    if (id) {
      await sessionRuntime.disposeSession(id);
      piStore.evict(id);
    }
    profiles.setCredentialProfileEnabled(a, false);
    profiles.setCredentialProfileEnabled(b, false);
  }
});

/* ------------- entitlement refusals are local policy, end to end ------------- */

/**
 * The real runtime, Claude adapter and run lifecycle around a mythos session on
 * "usage limit 401 account" (a name whose refusal text would read as quota or
 * login if it were ever re-analyzed), with an eligible COMPANY account Z.
 * `flip` makes the bound account's listing PRIVATE once its next run starts,
 * after any admission or `/compact` check and before the query open resolves.
 * `refuseQueries` makes every provider call throw.
 */
async function mythosFixture({ refuseQueries = false } = {}) {
  const { resetClaudeAccountModelsForTests } =
    await import("./harnesses/claudeAccountModels.ts");
  const { COMPANY, PRIVATE } = await import("./test/claudeListings.ts");
  const bound = account("claude", "usage limit 401 account");
  const z = account("claude", "Z");
  let boundListing: readonly string[] = COMPANY;
  const cache = resetClaudeAccountModelsForTests({
    read: async (id) => [...(id === bound ? boundListing : COMPANY)],
  });
  const providerId = randomUUID();
  const queries: ClaudeQueryParams[] = [];
  /** The next query's stream fails with this, as a provider call would. */
  let providerFailure: string | undefined;
  /** Fields the next query's `result` carries: an error answer, ending cleanly. */
  let resultFields: Record<string, unknown> | undefined;
  /** Frames the next query yields before that `result`. */
  let leadFrames: readonly Record<string, unknown>[] = [];
  const seam: ClaudeSdkSeam = {
    query(params) {
      queries.push(params);
      if (refuseQueries) throw new Error("no provider call may happen");
      const failure = providerFailure;
      providerFailure = undefined;
      const answer = resultFields;
      resultFields = undefined;
      const lead = leadFrames;
      leadFrames = [];
      return {
        async *[Symbol.asyncIterator]() {
          if (failure !== undefined) throw new Error(failure);
          if (typeof params.prompt !== "string") {
            const iterator = params.prompt[Symbol.asyncIterator]();
            await iterator.next();
            await iterator.return?.();
          }
          yield {
            type: "system",
            subtype: "init",
            session_id: providerId,
            uuid: randomUUID(),
          } as ClaudeSdkMessage;
          for (const frame of lead)
            yield {
              session_id: providerId,
              uuid: randomUUID(),
              ...frame,
            } as unknown as ClaudeSdkMessage;
          yield {
            type: "result",
            subtype: "success",
            is_error: false,
            session_id: providerId,
            uuid: randomUUID(),
            total_cost_usd: 0,
            modelUsage: {},
            ...answer,
          } as unknown as ClaudeSdkMessage;
        },
      };
    },
  };
  const internals = claudeSdkStore as unknown as {
    seam: () => Promise<ClaudeSdkSeam>;
  };
  const factory = vi.spyOn(internals, "seam").mockResolvedValue(seam);
  const id = randomUUID();
  const spyHealth = {
    observe: vi.fn(health.observeAccountHealth),
    failed: vi.fn(),
    working: vi.fn(),
  };
  const spyTracker = health.trackSessionRunHealth(
    {
      session: sessionStore.get,
      subscribeStarted: lifecycle.subscribeSessionRunStarted,
      subscribeFailed: lifecycle.subscribeSessionRunFailed,
      subscribeClosed: lifecycle.subscribeSessionTurnClosed,
    },
    spyHealth,
  );
  const reports: import("./session/runtime/liveSession.ts").RunFailureReport[] =
    [];
  const offFailed = lifecycle.subscribeSessionRunFailed((report) => {
    if (report.sessionId === id) reports.push(report);
  });
  let runStarts = 0;
  let flipOnStart = false;
  const toPrivate = () => {
    boundListing = PRIVATE;
    // Synchronous: the next resolve reads the account again.
    cache.forget(bound);
  };
  const offStarted = lifecycle.subscribeSessionRunStarted((sessionId) => {
    if (sessionId !== id) return;
    runStarts += 1;
    if (flipOnStart) toPrivate();
  });
  const live = await createSession({
    harness: "claude-sdk",
    id,
    agentType: "assistant",
    credentialProfileId: bound,
    modelId: "mythos",
    thinkingLevel: "medium",
    title: "Mythos",
  });
  return {
    bound,
    z,
    id,
    live: live as import("./claudeSdk/ClaudeSdkSession.ts").ClaudeSdkSession,
    queries,
    reports,
    spyHealth,
    runStarts: () => runStarts,
    flipOnNextRun: () => {
      flipOnStart = true;
    },
    failNextQuery: (message: string) => {
      providerFailure = message;
    },
    answerNextQueryWith: (
      fields: Record<string, unknown>,
      before: readonly Record<string, unknown>[] = [],
    ) => {
      resultFields = fields;
      leadFrames = before;
    },
    toPrivate,
    /** Native history without a provider call: the session resumes this id. */
    seedProviderSession() {
      (live as unknown as { providerSessionId: string }).providerSessionId =
        providerId;
    },
    timeline: () =>
      JSON.stringify(sessionRuntime.get(id)?.clientTimeline() ?? []),
    /** Nothing about the bound account changed, and nothing moved. */
    assertNoEvidence() {
      assert.equal(spyHealth.failed.mock.calls.length, 0);
      assert.equal(spyHealth.working.mock.calls.length, 0);
      assert.equal(health.readAccountBench(bound, "mythos"), undefined);
      assert.notEqual(
        profiles.credentialProfileSummaryById(bound)?.health.state,
        "needs-login",
      );
      assert.equal(sessionStore.get(id)?.credentialProfileId, bound);
      assert.equal(live.credentialProfileId, bound);
      assert.ok(!this.timeline().includes("Switched from"));
    },
    async dispose() {
      offStarted();
      offFailed();
      spyTracker.dispose();
      factory.mockRestore();
      await sessionRuntime.disposeSession(id);
      claudeSdkStore.remove(id);
      profiles.setCredentialProfileEnabled(bound, false);
      profiles.setCredentialProfileEnabled(z, false);
      resetClaudeAccountModelsForTests();
    },
  };
}

const MYTHOS_REFUSAL =
  "usage limit 401 account can't run Mythos. Refresh the model list or sign in again to retry.";

test("a turn refused at the query open (listing changed after admission) is local policy end to end", async () => {
  const f = await mythosFixture();
  try {
    f.flipOnNextRun();
    await promptRuntimeSessionWithRuntime(
      sessionRuntime,
      f.live,
      "Hello",
    ).catch(() => {});
    assert.equal(f.runStarts(), 1, "the prompt was delivered as one run");
    assert.equal(f.queries.length, 0);
    assert.deepEqual(
      f.reports.map((report) => report.failure),
      [{ kind: "unknown", localPolicy: true }],
    );
    assert.equal(f.reports[0]?.errorMessage, MYTHOS_REFUSAL);
    assert.ok(f.timeline().includes(MYTHOS_REFUSAL));
    // No recovery: nothing re-prompts and no other account is tried.
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(f.runStarts(), 1);
    assert.equal(f.queries.length, 0);
    f.assertNoEvidence();
  } finally {
    await f.dispose();
  }
});

test("a turn on an account that lacks the model is refused at admission: no run, no row", async () => {
  const f = await mythosFixture();
  try {
    f.toPrivate();
    await assert.rejects(
      promptRuntimeSessionWithRuntime(sessionRuntime, f.live, "Hello"),
      (err: Error) =>
        err.name === "ModelUnavailableOnAccountError" &&
        err.message === MYTHOS_REFUSAL,
    );
    assert.equal(f.runStarts(), 0);
    assert.equal(f.queries.length, 0);
    assert.deepEqual(f.reports, []);
    assert.ok(!f.timeline().includes("Hello"), "no appended user row");
    f.assertNoEvidence();
    assert.equal(f.live.toRecord().modelId, "mythos");
  } finally {
    await f.dispose();
  }
});

test.each(["before the turn", "at the open"] as const)(
  "/compact refused %s is local policy: no provider call and no evidence",
  async (when) => {
    const f = await mythosFixture();
    try {
      // A first turn on the COMPANY listing gives the session native history.
      await promptRuntimeSessionWithRuntime(sessionRuntime, f.live, "First");
      assert.equal(f.queries.length, 1);
      // That run was the account's real evidence; only what follows counts.
      f.spyHealth.failed.mockClear();
      f.spyHealth.working.mockClear();
      const startsBefore = f.runStarts();
      const { runCompactForHost } = await import("./hostSlashCommands.ts");
      if (when === "before the turn") {
        f.toPrivate();
        await assert.rejects(runCompactForHost(f.live, ""), (err: Error) => {
          assert.equal(err.name, "ModelUnavailableOnAccountError");
          assert.equal(err.message, MYTHOS_REFUSAL);
          return true;
        });
        assert.equal(f.runStarts(), startsBefore, "no synthetic turn or run");
        assert.ok(!f.timeline().includes("/compact"));
        assert.deepEqual(f.reports, []);
      } else {
        f.flipOnNextRun();
        await runCompactForHost(f.live, "");
        assert.equal(f.runStarts(), startsBefore + 1);
        assert.deepEqual(
          f.reports.map((report) => report.failure),
          [{ kind: "unknown", localPolicy: true }],
        );
        assert.ok(f.timeline().includes(MYTHOS_REFUSAL));
      }
      assert.equal(f.queries.length, 1, "compaction never reached the SDK");
      await new Promise((resolve) => setTimeout(resolve, 20));
      f.assertNoEvidence();
    } finally {
      await f.dispose();
    }
  },
);

/**
 * Worded like a quota failure and naming the bound account, whose own name
 * reads like one: only explicit local-policy facts keep the runtime from
 * classifying it as that account's provider failure.
 */
const QUOTA_WORDING =
  "usage limit 401 account: usage limit reached, try again later.";

type MythosFixture = Awaited<ReturnType<typeof mythosFixture>>;

/** Every host-command error PA decides itself, set up on a live Claude session. */
const LOCAL_HOST_COMMAND_FAILURES: ReadonlyArray<{
  site: string;
  run: (f: MythosFixture) => Promise<unknown>;
  error: string;
}> = [
  ...(["/commit", "/push", "/pr"] as const).map((command) => ({
    site: `${command} refused in Plan`,
    run: async (f: MythosFixture) => {
      (f.live as unknown as { mode: string }).mode = "plan";
      const host = await import("./hostSlashCommands.ts");
      const runner = host.hostSlashCommandRunner(command.slice(1));
      await runner!(f.live, "");
    },
    error: `This session is in Plan, so ${command} did not run. Switch the session to Build first.`,
  })),
  ...(["/commit", "/push", "/pr"] as const).map((command) => ({
    site: `${command} failing in its workflow`,
    run: async (f: MythosFixture) => {
      vi.spyOn(f.live, "commitWorkflowContext").mockImplementation(() => {
        throw new Error(QUOTA_WORDING);
      });
      const host = await import("./hostSlashCommands.ts");
      const runner = host.hostSlashCommandRunner(command.slice(1));
      await runner!(f.live, "");
    },
    error: QUOTA_WORDING,
  })),
  {
    site: "/clear failing in the harness",
    run: async (f) => {
      vi.spyOn(f.live, "clearContext").mockRejectedValue(
        new Error(QUOTA_WORDING),
      );
      const { runClearForHost } = await import("./hostSlashCommands.ts");
      await runClearForHost(f.live);
    },
    error: QUOTA_WORDING,
  },
  {
    site: "/compact refused for a personal account",
    run: async (f) => {
      const read = sessionStore.getIncludingDeleted.bind(sessionStore);
      vi.spyOn(sessionStore, "getIncludingDeleted").mockImplementation(
        (sessionId) => {
          const row = read(sessionId);
          return row && sessionId === f.id
            ? { ...row, requiresEnterprise: true }
            : row;
        },
      );
      const { runCompactForHost } = await import("./hostSlashCommands.ts");
      await runCompactForHost(f.live, "");
    },
    error:
      "This session requires an enterprise account, but its bound account usage limit 401 account is not marked as enterprise.",
  },
  {
    site: "/compact failing in its memory flush",
    run: async (f) => {
      const { memoryScheduler } = await import("./memory/memoryScheduler.ts");
      vi.spyOn(memoryScheduler, "flushBeforeReset").mockRejectedValue(
        new Error(QUOTA_WORDING),
      );
      const { runCompactForHost } = await import("./hostSlashCommands.ts");
      await runCompactForHost(f.live, "");
    },
    error: QUOTA_WORDING,
  },
  {
    site: "/compact refused by the harness",
    run: async (f) => {
      const { HostCommandRefusalError } =
        await import("./sessionKit/hostCommandTurn.ts");
      vi.spyOn(f.live, "compactContext").mockRejectedValue(
        new HostCommandRefusalError(QUOTA_WORDING),
      );
      const { runCompactForHost } = await import("./hostSlashCommands.ts");
      await runCompactForHost(f.live, "");
    },
    error: QUOTA_WORDING,
  },
];

test("the quota-like wording would be account evidence if it were read", async () => {
  const { analyzeProviderError, runFailureFacts } =
    await import("./providerErrors.ts");
  for (const text of [QUOTA_WORDING, "usage limit 401 account"]) {
    const { kind } = runFailureFacts(
      analyzeProviderError(text, { provider: "claude-sdk" }),
    );
    // A limit benches the account; a 401 reads as a dead login.
    assert.ok(kind === "quota" || kind === "auth", `${text}: ${kind}`);
  }
});

test.each(LOCAL_HOST_COMMAND_FAILURES)(
  "$site is local policy end to end: no health, bench or switch",
  async ({ run, error }) => {
    const f = await mythosFixture();
    try {
      // A viewed session's harness is bound to its runtime, as the command
      // dispatcher's `ensureViewingHarness` leaves it.
      ensureRuntimeSessionWithRuntime(sessionRuntime, f.live);
      await run(f);
      assert.equal(f.runStarts(), 1, "the command ran as one synthetic turn");
      assert.deepEqual(
        f.reports.map((report) => report.failure),
        [{ kind: "unknown", localPolicy: true }],
      );
      assert.equal(f.reports[0]?.errorMessage, error);
      assert.equal(f.queries.length, 0, "no provider call");
      await new Promise((resolve) => setTimeout(resolve, 20));
      f.assertNoEvidence();
    } finally {
      vi.restoreAllMocks();
      await f.dispose();
    }
  },
);

test("/compact failing in its provider call keeps the provider's classification", async () => {
  const f = await mythosFixture();
  try {
    // A first turn gives the session native history to compact.
    await promptRuntimeSessionWithRuntime(sessionRuntime, f.live, "First");
    f.spyHealth.failed.mockClear();
    f.spyHealth.working.mockClear();
    f.failNextQuery("Claude AI usage limit reached, try again later.");
    const { runCompactForHost } = await import("./hostSlashCommands.ts");
    await runCompactForHost(f.live, "");
    assert.equal(f.queries.length, 2, "the compaction asked the provider");
    assert.equal(f.reports.length, 1);
    const failure = f.reports[0]?.failure;
    assert.equal(failure?.kind, "quota");
    assert.equal(failure?.localPolicy, undefined);
    assert.equal(f.spyHealth.failed.mock.calls.length, 1);
    assert.equal(f.spyHealth.failed.mock.calls[0]?.[0], f.bound);
  } finally {
    await f.dispose();
  }
});

/**
 * A real pi session on "usage limit 401 account" behind the real runtime and
 * health tracker, its provider scripted: each call answers with
 * `answers.shift()`, a text or `{ error }` as the provider's failure.
 */
async function piCompactFixture() {
  const bound = account("openai-codex", "usage limit 401 account");
  const answers: Array<string | { error: string }> = [];
  let providerCalls = 0;
  const internals = piStore as unknown as {
    openEngine: (
      spec: PiEngineOpenSpec,
    ) => Promise<{ engine: PiEngineHandle; info: unknown }>;
  };
  const original = internals.openEngine.bind(piStore);
  const factory = vi
    .spyOn(internals, "openEngine")
    .mockImplementation(async (spec) => {
      const opened = await original(spec);
      const session = nativePiSessionForTests(opened.engine);
      session.setAutoRetryEnabled(false);
      session.settingsManager.applyOverrides({
        compaction: { keepRecentTokens: 1 },
      });
      const scripted: AgentSession["agent"]["streamFunction"] = (model) => {
        providerCalls += 1;
        const answer = answers.shift() ?? "Answer";
        const failed = typeof answer !== "string";
        const message: AssistantMessage = {
          role: "assistant",
          api: model.api,
          provider: model.provider,
          model: model.id,
          content: [{ type: "text", text: failed ? "" : answer }],
          stopReason: failed ? "error" : "stop",
          ...(failed ? { errorMessage: answer.error } : {}),
          timestamp: Date.now(),
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              total: 0,
            },
          },
        };
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          stream.push({ type: "start", partial: message });
          stream.push(
            failed
              ? { type: "error", reason: "error", error: message }
              : { type: "done", reason: "stop", message },
          );
          stream.end();
        });
        return stream;
      };
      session.agent.streamFunction = scripted;
      // Bounded compaction summarizes through this session's own registry;
      // the profile's model runtime is shared with other agents.
      (
        session as unknown as {
          _extensionRunner: {
            modelRegistry: { streamSimple: typeof scripted };
          };
        }
      )._extensionRunner.modelRegistry.streamSimple = scripted;
      return opened;
    });
  const spyHealth = {
    observe: vi.fn(health.observeAccountHealth),
    failed: vi.fn(),
    working: vi.fn(),
  };
  const spyTracker = health.trackSessionRunHealth(
    {
      session: sessionStore.get,
      subscribeStarted: lifecycle.subscribeSessionRunStarted,
      subscribeFailed: lifecycle.subscribeSessionRunFailed,
      subscribeClosed: lifecycle.subscribeSessionTurnClosed,
    },
    spyHealth,
  );
  const live = await createSession({
    harness: "pi",
    agentType: "assistant",
    credentialProfileId: bound,
    model: await piModelForAccount(bound, "openai-codex", "gpt-5.5"),
    thinkingLevel: "off",
    title: "Pi compact",
  });
  const id = live.id;
  const reports: import("./session/runtime/liveSession.ts").RunFailureReport[] =
    [];
  const offFailed = lifecycle.subscribeSessionRunFailed((report) => {
    if (report.sessionId === id) reports.push(report);
  });
  ensureRuntimeSessionWithRuntime(sessionRuntime, live);
  return {
    bound,
    live,
    answers,
    reports,
    spyHealth,
    providerCalls: () => providerCalls,
    /** Turns enough for pi to have something to summarize. */
    async history() {
      for (const text of ["First", "Second", "Third"])
        await promptRuntimeSessionWithRuntime(sessionRuntime, live, text);
      reports.splice(0);
      spyHealth.failed.mockClear();
      spyHealth.working.mockClear();
    },
    assertNoEvidence() {
      assert.equal(spyHealth.failed.mock.calls.length, 0);
      assert.equal(spyHealth.working.mock.calls.length, 0);
      assert.equal(health.readAccountBench(bound, "gpt-5.5"), undefined);
      assert.notEqual(
        profiles.credentialProfileSummaryById(bound)?.health.state,
        "needs-login",
      );
      assert.equal(sessionStore.get(id)?.credentialProfileId, bound);
      assert.ok(
        !JSON.stringify(
          sessionRuntime.get(id)?.clientTimeline() ?? [],
        ).includes("Switched from"),
      );
    },
    async dispose() {
      offFailed();
      spyTracker.dispose();
      factory.mockRestore();
      await sessionRuntime.disposeSession(id);
      piStore.evict(id);
      profiles.setCredentialProfileEnabled(bound, false);
    },
  };
}

test("pi refusing /compact before its preconditions pass is local policy end to end", async () => {
  const f = await piCompactFixture();
  try {
    const { runCompactForHost } = await import("./hostSlashCommands.ts");
    await runCompactForHost(f.live, "");
    assert.deepEqual(
      f.reports.map((report) => report.failure),
      [{ kind: "unknown", localPolicy: true }],
    );
    assert.equal(
      f.reports[0]?.errorMessage,
      "Nothing to compact (session too small)",
    );
    assert.equal(f.providerCalls(), 0, "no provider call");
    await new Promise((resolve) => setTimeout(resolve, 20));
    f.assertNoEvidence();
  } finally {
    await f.dispose();
  }
});

test("pi /compact failing in its summarization call keeps the provider's classification", async () => {
  const f = await piCompactFixture();
  try {
    await f.history();
    const calls = f.providerCalls();
    f.answers.push({ error: "Usage limit reached" });
    const { runCompactForHost } = await import("./hostSlashCommands.ts");
    await runCompactForHost(f.live, "");
    assert.ok(f.providerCalls() > calls, "the compaction asked the provider");
    assert.equal(f.reports.length, 1);
    const failure = f.reports[0]?.failure;
    assert.equal(failure?.kind, "quota");
    assert.equal(failure?.localPolicy, undefined);
    assert.equal(f.spyHealth.failed.mock.calls.length, 1);
    assert.equal(f.spyHealth.failed.mock.calls[0]?.[0], f.bound);
  } finally {
    await f.dispose();
  }
});

test("an unrecognized pi /compact failure after its preconditions keeps today's text classification", async () => {
  const f = await piCompactFixture();
  try {
    await f.history();
    f.answers.push({ error: "Summarizer hiccup 7f3a" });
    const { runCompactForHost } = await import("./hostSlashCommands.ts");
    await runCompactForHost(f.live, "");
    assert.equal(f.reports.length, 1);
    const [report] = f.reports;
    assert.match(report!.errorMessage ?? "", /Summarizer hiccup 7f3a/);
    const { analyzeProviderError, runFailureFacts } =
      await import("./providerErrors.ts");
    assert.deepEqual(
      report!.failure,
      runFailureFacts(
        analyzeProviderError(report!.errorMessage!, {
          provider: "openai-codex",
          model: "gpt-5.5",
        }),
      ),
    );
    assert.equal(report!.failure?.localPolicy, undefined);
  } finally {
    await f.dispose();
  }
});

test("/compact answered with an error result is the provider's failure, with its status, and account evidence", async () => {
  const f = await mythosFixture();
  try {
    await promptRuntimeSessionWithRuntime(sessionRuntime, f.live, "First");
    f.spyHealth.failed.mockClear();
    f.spyHealth.working.mockClear();
    // No iterator throw: the result alone says the call failed, and only its
    // status says how.
    f.answerNextQueryWith({
      is_error: true,
      api_error_status: 429,
      result: "Request failed.",
    });
    const { runCompactForHost } = await import("./hostSlashCommands.ts");
    await runCompactForHost(f.live, "");
    assert.equal(f.queries.length, 2, "the compaction asked the provider");
    assert.equal(f.reports.length, 1);
    assert.equal(f.reports[0]?.errorMessage, "Request failed.");
    const failure = f.reports[0]?.failure;
    assert.equal(failure?.kind, "rate_limit");
    assert.equal(failure?.localPolicy, undefined);
    assert.equal(f.spyHealth.failed.mock.calls.length, 1);
    assert.equal(f.spyHealth.failed.mock.calls[0]?.[0], f.bound);
  } finally {
    await f.dispose();
  }
});

test("/compact the API refused for the model marks it unavailable on the bound account, as a turn does", async () => {
  const { modelMarkedUnavailable } =
    await import("./harnesses/modelUnavailability.ts");
  const f = await mythosFixture();
  try {
    await promptRuntimeSessionWithRuntime(sessionRuntime, f.live, "First");
    // The real account evidence, so the refusal reaches the model memory.
    f.spyHealth.failed.mockClear();
    f.spyHealth.failed.mockImplementation(health.reportAccountRunFailure);
    // The captured refusal shape: a synthetic assistant `model_not_found`,
    // then a result that restates it generically.
    f.answerNextQueryWith({ is_error: true, result: "Request failed." }, [
      {
        type: "assistant",
        error: "model_not_found",
        parent_tool_use_id: null,
        message: {
          model: "<synthetic>",
          content: [{ type: "text", text: "Request failed." }],
          stop_reason: "stop_sequence",
        },
      },
    ]);
    const { runCompactForHost } = await import("./hostSlashCommands.ts");
    await runCompactForHost(f.live, "");
    assert.equal(f.queries.length, 2, "the compaction asked the provider");
    assert.equal(f.reports.length, 1);
    const failure = f.reports[0]?.failure;
    assert.equal(failure?.kind, "model_unavailable");
    assert.equal(failure?.localPolicy, undefined);
    const refused = failure?.unavailableModelId;
    assert.ok(refused, "the executing model is named");
    assert.equal(f.spyHealth.failed.mock.calls[0]?.[0], f.bound);
    assert.equal(modelMarkedUnavailable(f.bound, "claude-sdk", refused), true);
    assert.equal(modelMarkedUnavailable(f.z, "claude-sdk", refused), false);
  } finally {
    await f.dispose();
  }
});

test("/compact replaying a preserved old model error after its boundary marks nothing and fails nothing", async () => {
  const { modelMarkedUnavailable, unavailableModelIds } =
    await import("./harnesses/modelUnavailability.ts");
  const f = await mythosFixture();
  try {
    await promptRuntimeSessionWithRuntime(sessionRuntime, f.live, "First");
    f.spyHealth.failed.mockClear();
    f.spyHealth.failed.mockImplementation(health.reportAccountRunFailure);
    // History the boundary preserved, replayed under its own uuid: an old
    // refusal of the model, not this compaction's.
    f.answerNextQueryWith({}, [
      {
        type: "system",
        subtype: "compact_boundary",
        compact_metadata: {
          trigger: "manual",
          pre_tokens: 1000,
          post_tokens: 500,
          preserved_messages: { uuids: ["old-model-error"] },
        },
      },
      {
        type: "assistant",
        uuid: "old-model-error",
        error: "model_not_found",
        parent_tool_use_id: null,
        message: {
          model: "<synthetic>",
          content: [{ type: "text", text: "Request failed." }],
          stop_reason: "stop_sequence",
        },
      },
    ]);
    const { runCompactForHost } = await import("./hostSlashCommands.ts");
    await runCompactForHost(f.live, "");
    assert.equal(f.queries.length, 2, "the compaction asked the provider");
    assert.deepEqual(f.reports, []);
    assert.equal(f.spyHealth.failed.mock.calls.length, 0);
    assert.deepEqual([...unavailableModelIds(f.bound, "claude-sdk")], []);
    assert.equal(
      modelMarkedUnavailable(f.bound, "claude-sdk", "mythos"),
      false,
    );
  } finally {
    await f.dispose();
  }
});

test.each(["at the pre-check", "at the open"] as const)(
  "/compact refused %s leaves the delivered memory snapshot as it was",
  async (when) => {
    const { memoryLoadStore } = await import("./db/memoryLoadStore.ts");
    const { runCompactForHost } = await import("./hostSlashCommands.ts");
    const { ensureRuntimeSessionWithRuntime } =
      await import("./session/runtimePrompt.ts");
    const f = await mythosFixture({ refuseQueries: true });
    try {
      f.seedProviderSession();
      // The runtime holds the session as a first turn would have left it.
      ensureRuntimeSessionWithRuntime(sessionRuntime, f.live);
      memoryLoadStore.putSnapshot({
        sessionId: f.id,
        fingerprint: "fp",
        effective: [{ id: "m1", revision: 1 }],
        renderedText: "<memory>kept</memory>",
        renderedChars: 21,
        lastDeliveryState: "injected",
        lastDeliveryTurnId: "turn-1",
        cumulativeInjectedChars: 120,
        updatedAt: 1_000,
      });
      const before = memoryLoadStore.getSnapshot(f.id);
      assert.ok(before);
      if (when === "at the pre-check") {
        // A known listing without mythos, throughout.
        f.toPrivate();
        await assert.rejects(runCompactForHost(f.live, ""), {
          name: "ModelUnavailableOnAccountError",
          message: MYTHOS_REFUSAL,
        });
        assert.equal(f.runStarts(), 0);
      } else {
        // Mythos is listed at the pre-check, gone by the query open.
        f.flipOnNextRun();
        await runCompactForHost(f.live, "");
        assert.equal(f.runStarts(), 1);
        assert.deepEqual(
          f.reports.map((report) => report.failure),
          [{ kind: "unknown", localPolicy: true }],
        );
        assert.ok(f.timeline().includes(MYTHOS_REFUSAL));
      }
      assert.deepEqual(memoryLoadStore.getSnapshot(f.id), before);
      assert.deepEqual(f.queries, []);
    } finally {
      memoryLoadStore.clearSnapshot(f.id);
      await f.dispose();
    }
  },
);

test.each([
  {
    name: "gateway off keeps an existing 5-1 pin",
    listing: "off",
    model: "fable",
    pin: "claude-fable-5-1",
    runs: "claude-fable-5-1",
  },
  {
    name: "a failed read refuses a mythos pin",
    listing: "failed",
    model: "mythos",
    pin: "claude-mythos-5-2",
  },
  {
    name: "a failed read refuses a mythos pin stored under opus",
    listing: "failed",
    model: "opus",
    pin: "claude-mythos-5-1",
  },
  {
    name: "a known account refuses a pin it does not list",
    listing: "y",
    model: "fable",
    pin: "claude-fable-5-2",
  },
  {
    name: "gateway off keeps the session's own legacy pin",
    listing: "off",
    model: "opus",
    pin: "claude-opus-5",
    runs: "claude-opus-5",
  },
] as const)(
  "turn admission judges the stored pin: $name",
  async ({ listing, model, pin, ...expected }) => {
    const { resetClaudeAccountModelsForTests } =
      await import("./harnesses/claudeAccountModels.ts");
    const { Y } = await import("./test/claudeListings.ts");
    const { freezeSessionAgent } = await import("./agents/sessionAgent.ts");
    const bound = account("claude", `Pinned ${listing}`);
    resetClaudeAccountModelsForTests({
      read: async () => {
        if (listing === "failed") throw new Error("listing failed");
        return listing === "y" ? [...Y] : undefined;
      },
    });
    const queries: ClaudeQueryParams[] = [];
    const seam: ClaudeSdkSeam = {
      query(params) {
        queries.push(params);
        return {
          async *[Symbol.asyncIterator]() {
            if (typeof params.prompt !== "string") {
              const iterator = params.prompt[Symbol.asyncIterator]();
              await iterator.next();
              await iterator.return?.();
            }
            yield {
              type: "result",
              subtype: "success",
              is_error: false,
              session_id: randomUUID(),
              uuid: randomUUID(),
              total_cost_usd: 0,
              modelUsage: {},
            } as unknown as ClaudeSdkMessage;
          },
        };
      },
    };
    const internals = claudeSdkStore as unknown as {
      seam: () => Promise<ClaudeSdkSeam>;
    };
    const factory = vi.spyOn(internals, "seam").mockResolvedValue(seam);
    const id = randomUUID();
    try {
      const live = await createSession({
        harness: "claude-sdk",
        id,
        agentType: "assistant",
        credentialProfileId: bound,
        modelId: model,
        thinkingLevel: "medium",
        title: "Pinned",
      });
      freezeSessionAgent(id, {
        name: "pinned",
        blob: "0".repeat(40),
        persona: "assistant",
        provider: "claude-sdk",
        model,
        pinnedModel: pin,
        effort: "medium",
        runtimeSource: "definition",
        denyTools: [],
        skills: [],
        body: "",
      });
      const sent = promptRuntimeSessionWithRuntime(
        sessionRuntime,
        live,
        "Hello",
      );
      if ("runs" in expected) {
        await sent;
        assert.deepEqual(
          queries.map((query) => query.options?.model),
          [expected.runs],
        );
      } else {
        await assert.rejects(sent, {
          name: "ModelUnavailableOnAccountError",
        });
        assert.equal(queries.length, 0);
      }
    } finally {
      factory.mockRestore();
      await sessionRuntime.disposeSession(id);
      claudeSdkStore.remove(id);
      profiles.setCredentialProfileEnabled(bound, false);
      resetClaudeAccountModelsForTests();
    }
  },
);
