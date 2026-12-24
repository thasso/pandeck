import { randomUUID } from "node:crypto";
import type { WorkerConnection } from "../workerProtocol/connection.ts";
import type { HostedEngineFactory } from "../workerProtocol/engineMethods.ts";
import {
  ensureInProcessWorker,
  registerInProcessEngineFactory,
} from "../workers/inProcessWorker.ts";
import { createAntigravityHostedFactory } from "./hostedEngine.ts";
import { openAntigravityAdapter } from "./remoteAdapter.ts";
import {
  ANTIGRAVITY,
  decodeOpenSpec,
  shape,
  type OpenSpec,
  type ResumeHandle,
} from "./workerContract.ts";

const INVALID_OPEN = "Invalid Antigravity engine open.";
const issuedResumes = new WeakSet<ResumeHandle>();
const loans = new Map<
  string,
  {
    connection: WorkerConnection;
    selection: OpenSpec;
    factory: HostedEngineFactory;
  }
>();

// Register once, without an account or a connection. Only an outstanding
// server-side loan can authorize an open on the shared in-process Worker.
registerInProcessEngineFactory(ANTIGRAVITY, async (input, host) => {
  const envelope = shape(input, ["openId", "selection"]);
  const openId = envelope?.openId;
  if (host.gateway !== undefined || typeof openId !== "string")
    throw new Error(INVALID_OPEN);
  const loan = loans.get(openId);
  const selection = decodeOpenSpec(envelope?.selection);
  if (
    !loan ||
    loan.connection.isEnded ||
    !selection ||
    selection.profileKey !== loan.selection.profileKey ||
    selection.model !== loan.selection.model ||
    selection.effort !== loan.selection.effort ||
    selection.resume?.sessionId !== loan.selection.resume?.sessionId
  ) {
    throw new Error(INVALID_OPEN);
  }
  // decodeOpenSpec already binds any resume to the selection's profileKey.
  // Spend before invoking the account owner, even if its open fails or blocks.
  loans.delete(openId);
  return loan.factory(selection, host);
});

/** Internal composition only. The caller already holds a connected view. */
export async function openInProcessAntigravity(
  view: Parameters<typeof createAntigravityHostedFactory>[0],
  options: Pick<OpenSpec, "model" | "effort" | "resume">,
) {
  const fields = shape(options, ["model", "effort"], ["resume"]);
  if (!fields) throw new Error(INVALID_OPEN);
  const hasResume = Object.hasOwn(fields, "resume");
  // An inherited binding is neither an own handle nor a request to start new.
  if (!hasResume && "resume" in fields) throw new Error(INVALID_OPEN);
  const { profileKey, open } = view;
  const resume = hasResume ? fields.resume : undefined;
  const selection = decodeOpenSpec({
    profileKey,
    model: fields.model,
    effort: fields.effort,
    ...(hasResume ? { resume } : {}),
  });
  if (!selection || (hasResume && !issuedResumes.has(resume as ResumeHandle))) {
    throw new Error(INVALID_OPEN);
  }

  const factory = createAntigravityHostedFactory({ profileKey, open });
  const openId = randomUUID();
  const connection = ensureInProcessWorker();
  loans.set(openId, { connection, selection, factory });
  try {
    const opened = await openAntigravityAdapter(connection, selection, openId);
    issuedResumes.add(opened.resume);
    return opened;
  } finally {
    // Failures before dispatch also expire the loan. isEnded makes it unusable
    // immediately on loss, even while the sent request waits for quiescence.
    loans.delete(openId);
  }
}
