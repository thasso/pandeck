import type { ReactNode } from "react";
import type { WatchChangeApprovalBody as WatchChangeBody } from "@assistant/shared";
import { jiraIssueHref } from "@assistant/shared/watches";
import {
  formatWatchTime,
  WATCH_FREQUENCY_LABEL,
  WATCH_STATE_LABEL,
} from "../lib/watches.ts";
import { Markdown } from "./Markdown.tsx";

const EFFECT: Partial<Record<WatchChangeBody["operation"], string>> = {
  pause:
    "Pausing stops checks and holds pending matches. It does not stop a turn already added to chat.",
  resume:
    "Resuming catches up from the existing checkpoint, including comments posted during the pause. It does not restore an archived session.",
  delete:
    "Removing this Watch drops its history and any pending match. It does not stop a turn already added to chat.",
};

function change(before: string | undefined, after: string) {
  return before === undefined || before === after ? (
    after
  ) : (
    <>
      <s>{before}</s> → {after}
    </>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="wrap-anywhere">{children}</dd>
    </div>
  );
}

/** Quote the actual prompt; markup in it isn't an instruction for this card. */
function Prompt({ text }: { text: string }) {
  const fence = "`".repeat(
    1 + Math.max(2, ...(text.match(/`+/g) ?? []).map((run) => run.length)),
  );
  return (
    <Markdown density="compact" text={`${fence}text\n${text}\n${fence}`} />
  );
}

/** The stored, read-only Watch settings that the user is being asked to approve. */
export function WatchChangeApprovalBody({ body }: { body: WatchChangeBody }) {
  const { operation, settings, target, before } = body;
  const { source } = settings;
  const issueHref = jiraIssueHref(source.site, source.issueKey);
  const issue = `${source.site} / ${source.issueKey}`;
  const expiry = (ms: number | undefined) =>
    ms === undefined ? "No expiry" : formatWatchTime(ms);
  const effect = EFFECT[operation];
  return (
    <div className="flex flex-col gap-2">
      <dl className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <Fact label="Watch">
          {change(before?.name, settings.name)}
          {body.watchId ? (
            <div className="text-xs text-muted-foreground">{body.watchId}</div>
          ) : null}
        </Fact>
        <Fact label="Target session">
          {target.title || "Untitled session"}
          {target.archived ? " (archived)" : ""}
          <div className="text-xs text-muted-foreground">
            {target.sessionId}
          </div>
        </Fact>
        <Fact label="Jira issue">
          {issueHref ? (
            <a
              href={issueHref}
              target="_blank"
              rel="noreferrer"
              className="underline"
            >
              {issue}
            </a>
          ) : (
            issue
          )}
        </Fact>
        <Fact label="Author filter">
          {source.authorAccountId ?? "Any other Jira account"}
        </Fact>
        <Fact label="Start">
          {source.start.kind === "afterComment"
            ? `After comment ${source.start.commentId}`
            : operation === "create"
              ? "From creation"
              : "From the original creation"}
        </Fact>
        <Fact label="Run">
          {change(
            before ? WATCH_FREQUENCY_LABEL[before.frequency] : undefined,
            WATCH_FREQUENCY_LABEL[settings.frequency],
          )}
        </Fact>
        <Fact label="Expiry">
          {change(
            before ? expiry(before.expiresAtMs) : undefined,
            expiry(settings.expiresAtMs),
          )}
        </Fact>
        <Fact label="State">
          {change(
            before ? WATCH_STATE_LABEL[before.state] : undefined,
            WATCH_STATE_LABEL[settings.state],
          )}
        </Fact>
      </dl>
      {effect ? <p>{effect}</p> : null}
      {settings.pendingMatch ? (
        <p>A match is pending or being delivered.</p>
      ) : null}
      {before && before.prompt !== settings.prompt ? (
        <div>
          <p className="text-xs text-muted-foreground">Previous prompt</p>
          <Prompt text={before.prompt} />
        </div>
      ) : null}
      <div>
        <p className="text-xs text-muted-foreground">Prompt for the session</p>
        <Prompt text={settings.prompt} />
      </div>
    </div>
  );
}
