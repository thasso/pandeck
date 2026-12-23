import { useEffect, useId, useRef, useState } from "react";
import { Sparkles } from "lucide-react";
import {
  CLEANUP_ASSESSMENT_QUESTION_MAX,
  type CleanupAssessmentRequest,
  type CleanupAssessmentResponse,
} from "@assistant/shared";
import { CleanupAssessmentObsolete } from "../../lib/worktrees.ts";
import { ErrorNote } from "../common/load.tsx";
import { Button } from "../ui/button.tsx";
import { Textarea } from "../ui/textarea.tsx";

const DEFAULT_QUESTION =
  "Does the work look finished? What should I verify before removing this checkout, and should I keep its local branch?";

const RECOMMENDATION: Record<
  CleanupAssessmentResponse["recommendation"],
  string
> = {
  keep: "Keep the checkout",
  investigate: "Investigate before removal",
  remove: "Consider removing the checkout",
};

const COMPLETION: Record<
  CleanupAssessmentResponse["completion"]["state"],
  string
> = {
  "appears-finished": "The work asked about appears finished",
  unfinished: "The work asked about appears unfinished",
  unknown: "Completion is unclear",
};

export type RunCleanupAssessment = (
  worktreeId: string,
  request: CleanupAssessmentRequest,
  signal: AbortSignal,
) => Promise<CleanupAssessmentResponse>;

/** Report-keyed advisory state, with no removal callback. */
export function CleanupAssessment({
  worktreeId,
  evidenceId,
  checkFreshness,
  expired,
  onRun,
  onRecheck,
}: {
  worktreeId: string;
  evidenceId: string | undefined;
  checkFreshness: (() => boolean) | undefined;
  expired: boolean;
  onRun: RunCleanupAssessment;
  onRecheck: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [question, setQuestion] = useState(DEFAULT_QUESTION);
  const [busy, setBusy] = useState(false);
  const [answer, setAnswer] = useState<CleanupAssessmentResponse>();
  const [error, setError] = useState<string>();
  const [obsolete, setObsolete] = useState(false);
  const active = useRef<AbortController | null>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const focusEditor = useRef(false);
  const id = useId();
  useEffect(() => () => active.current?.abort(), []);
  useEffect(() => {
    if (expired) active.current?.abort();
  }, [expired]);
  useEffect(() => {
    if (!answer && focusEditor.current) {
      editor.current?.focus();
      focusEditor.current = false;
    }
  }, [answer]);

  const isFresh = () => !expired && checkFreshness?.() !== false;

  function editQuestion() {
    if (!isFresh()) return;
    focusEditor.current = true;
    setAnswer(undefined);
  }

  async function run() {
    if (
      !isFresh() ||
      !evidenceId ||
      !question.trim() ||
      active.current ||
      obsolete
    )
      return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setError(undefined);
    try {
      const result = await onRun(
        worktreeId,
        { evidenceId, question: question.trim() },
        controller.signal,
      );
      if (controller.signal.aborted || !isFresh()) return;
      if (result.evidenceId !== evidenceId || result.worktreeId !== worktreeId)
        throw new CleanupAssessmentObsolete(
          "Recheck before running the assessment again.",
        );
      setAnswer(result);
    } catch (failure) {
      if (controller.signal.aborted || !isFresh()) return;
      setObsolete(failure instanceof CleanupAssessmentObsolete);
      setError(
        failure instanceof Error
          ? failure.message
          : "Could not run the assessment.",
      );
    } finally {
      if (!controller.signal.aborted) {
        active.current = null;
        setBusy(false);
      }
    }
  }

  return (
    <section
      aria-label="Optional assessment"
      className="space-y-3 border-t border-border pt-3"
    >
      {!expired ? (
        <Button
          type="button"
          variant="outline"
          size="sm"
          aria-expanded={open}
          aria-controls={`${id}-panel`}
          disabled={!evidenceId}
          onClick={() => {
            if (isFresh()) setOpen(!open);
          }}
        >
          <Sparkles aria-hidden /> Ask AI to assess
        </Button>
      ) : null}
      {(!evidenceId || expired) && !answer ? (
        <p className="text-xs text-muted-foreground">
          AI assessment needs a current, identifiable checkout report.
        </p>
      ) : null}
      <div id={`${id}-panel`} hidden={!open && !(expired && answer)}>
        {!expired && !answer && evidenceId ? (
          <form
            className="max-w-prose space-y-3"
            onSubmit={(event) => {
              event.preventDefault();
              void run();
            }}
          >
            <div className="space-y-1">
              <label htmlFor={`${id}-question`} className="font-medium">
                Question for the assessment
              </label>
              <Textarea
                id={`${id}-question`}
                ref={editor}
                aria-describedby={`${id}-shared`}
                value={question}
                rows={3}
                className="resize-y"
                maxLength={CLEANUP_ASSESSMENT_QUESTION_MAX}
                disabled={busy}
                onChange={(event) => {
                  if (!isFresh()) return;
                  setQuestion(event.target.value);
                  if (!obsolete) setError(undefined);
                }}
              />
            </div>
            <p id={`${id}-shared`} className="text-xs text-muted-foreground">
              The pull request model sees your question, a summary of this
              check, and a sample of linked Task titles and statuses, session
              titles and recorded outcomes, and PR states. The app redacts
              sensitive values and marks missing records. The model gets no file
              contents, logs, descriptions or chat transcripts and cannot take
              action.
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="submit"
                size="sm"
                busy={busy}
                disabled={obsolete || !question.trim()}
              >
                {error && !obsolete ? "Retry assessment" : "Run assessment"}
              </Button>
            </div>
            {error ? (
              <ErrorNote
                message={error}
                onRetry={obsolete ? onRecheck : undefined}
              />
            ) : null}
          </form>
        ) : null}
        <p role="status" className="sr-only">
          {expired
            ? answer
              ? "Assessment outdated."
              : null
            : answer
              ? "Assessment ready."
              : busy
                ? "Assessing this report…"
                : null}
        </p>
        {busy && !expired ? (
          <p aria-hidden className="mt-2 text-xs text-muted-foreground">
            Assessing this report…
          </p>
        ) : null}
        {answer ? (
          <div className="max-w-prose space-y-2 border-l-2 border-border pl-3">
            {expired ? (
              <p className="font-medium">
                Outdated assessment from the earlier check. Recheck before
                relying on it.
              </p>
            ) : null}
            <h2 className="font-semibold">
              AI assessment: {RECOMMENDATION[answer.recommendation]}
            </h2>
            <p className="break-words text-xs text-muted-foreground">
              Question: {question.trim()}
            </p>
            <p className="font-medium">{COMPLETION[answer.completion.state]}</p>
            <ul className="list-disc space-y-1 break-words pl-4">
              {answer.completion.reasons.map((reason, index) => (
                <li key={`${index}:${reason}`}>{reason}</li>
              ))}
            </ul>
            <div className="space-y-1 border-t border-border pt-2">
              <p className="text-xs text-muted-foreground">
                The checkout check is separate. This advice does not authorize
                removal.
              </p>
              {answer.reasons.length ? (
                <ul className="list-disc space-y-1 pl-4">
                  {answer.reasons.map((reason) => (
                    <li key={reason}>{reason}</li>
                  ))}
                </ul>
              ) : null}
              <p>{answer.nextStep}</p>
              {answer.missingEvidence.length ? (
                <div className="space-y-1">
                  <h3 className="font-medium">
                    What the checkout check could not verify
                  </h3>
                  <ul className="list-disc space-y-1 pl-4">
                    {answer.missingEvidence.map((item) => (
                      <li key={item}>{item}</li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </div>
            {!expired ? (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={editQuestion}
              >
                Edit question
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
    </section>
  );
}
