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

export type RunCleanupAssessment = (
  worktreeId: string,
  request: CleanupAssessmentRequest,
  signal: AbortSignal,
) => Promise<CleanupAssessmentResponse>;

/** A separate, report-keyed advisory form. It has no removal callback. */
export function CleanupAssessment({
  worktreeId,
  evidenceId,
  onRun,
  onRecheck,
}: {
  worktreeId: string;
  evidenceId: string | undefined;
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
  const id = useId();
  useEffect(() => () => active.current?.abort(), []);

  async function run() {
    if (!evidenceId || !question.trim() || active.current || obsolete) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setAnswer(undefined);
    setError(undefined);
    try {
      const result = await onRun(
        worktreeId,
        { evidenceId, question: question.trim() },
        controller.signal,
      );
      if (controller.signal.aborted) return;
      if (result.evidenceId !== evidenceId || result.worktreeId !== worktreeId)
        throw new CleanupAssessmentObsolete(
          "Recheck before running the assessment again.",
        );
      setAnswer(result);
    } catch (failure) {
      if (controller.signal.aborted) return;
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
      <Button
        variant="outline"
        size="sm"
        aria-expanded={open}
        aria-controls={`${id}-form`}
        disabled={!evidenceId}
        onClick={() => setOpen(!open)}
      >
        <Sparkles aria-hidden /> Ask AI to assess
      </Button>
      {!evidenceId ? (
        <p className="text-xs text-muted-foreground">
          AI assessment needs a current, identifiable checkout report.
        </p>
      ) : null}
      <div id={`${id}-form`} hidden={!open}>
        <form
          className="max-w-prose space-y-3"
          onSubmit={(event) => {
            event.preventDefault();
            void run();
          }}
        >
          <div className="space-y-1" hidden={!!answer}>
            <label htmlFor={`${id}-question`} className="font-medium">
              Question for the assessment
            </label>
            <Textarea
              id={`${id}-question`}
              aria-describedby={`${id}-shared`}
              value={question}
              rows={3}
              className="resize-y"
              maxLength={CLEANUP_ASSESSMENT_QUESTION_MAX}
              disabled={busy}
              onChange={(event) => {
                setQuestion(event.target.value);
                setAnswer(undefined);
                if (!obsolete) setError(undefined);
              }}
            />
          </div>
          <p
            id={`${id}-shared`}
            className="text-xs text-muted-foreground"
            hidden={!!answer}
          >
            The pull request model receives your question, a summary of this
            check, and related session titles, outcomes, Tasks and PR states. It
            gets no files, logs or chat transcripts and cannot take action.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type={answer ? "button" : "submit"}
              size="sm"
              variant={answer ? "ghost" : "default"}
              busy={busy}
              disabled={obsolete || !question.trim()}
              onClick={answer ? () => setAnswer(undefined) : undefined}
            >
              {answer
                ? "Edit question"
                : error && !obsolete
                  ? "Retry assessment"
                  : "Run assessment"}
            </Button>
            <span role="status" className="text-xs text-muted-foreground">
              {busy
                ? "Assessing this report…"
                : answer
                  ? "Assessment ready."
                  : null}
            </span>
          </div>
          {error ? (
            <ErrorNote
              message={error}
              onRetry={obsolete ? onRecheck : undefined}
            />
          ) : null}
        </form>
        {answer ? (
          <div className="mt-3 max-w-prose space-y-2 border-l-2 border-border pl-3">
            <h2 className="font-semibold">
              AI assessment: {RECOMMENDATION[answer.recommendation]}
            </h2>
            <p className="text-xs text-muted-foreground">
              Advice for this check only. It does not change the evidence or
              authorize removal.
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
                <h3 className="font-medium">What is still uncertain</h3>
                <ul className="list-disc space-y-1 pl-4">
                  {answer.missingEvidence.map((item) => (
                    <li key={item}>{item}</li>
                  ))}
                </ul>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </section>
  );
}
