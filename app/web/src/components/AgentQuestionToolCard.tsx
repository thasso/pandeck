import { Check, CircleSlash, MessageCircleQuestion } from "lucide-react";
import type {
  AgentQuestion,
  AgentQuestionAnswer,
  AgentQuestionRequest,
  AgentQuestionResponse,
  AnsweredAgentQuestion,
  DisplayBlock,
  DisplayMessage,
} from "@assistant/shared";
import { AgentQuestionForm, QuestionSubject } from "./AgentQuestionForm.tsx";
import { Badge } from "@/components/ui/badge";
import { Markdown } from "./Markdown.tsx";
import { AppCard } from "./common/AppCard.tsx";
import {
  Item,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemTitle,
} from "@/components/ui/item";

type ToolBlock = Extract<DisplayBlock, { kind: "tool" }>;

/**
 * @component AgentQuestionToolCard
 * @purpose In-band, persistent rendering of an `ask_questions` tool call: the live
 *   answer form while the flow is pending, then a read-only record of the Q&A.
 * @intent So the chat history shows that the user was asked something and what they
 *   answered (surviving reconnect), instead of a transient composer-docked panel.
 */
export function AgentQuestionToolCard({
  block,
  pendingQuestions,
  answeredQuestions,
  onRespond,
  notice,
}: {
  block: ToolBlock;
  pendingQuestions?: AgentQuestionRequest[] | undefined;
  answeredQuestions?: AnsweredAgentQuestion[] | undefined;
  onRespond?: ((response: AgentQuestionResponse) => void) | undefined;
  /** Where the answers go when the session cannot take them right now. */
  notice?: string | undefined;
}) {
  const flow = questionFlowForBlock(pendingQuestions, answeredQuestions, block);
  const pending = flow?.pending;
  const answered = flow?.answered;

  return pending && onRespond ? (
    <AgentQuestionForm
      request={pending}
      onRespond={onRespond}
      {...(notice !== undefined ? { notice } : {})}
    />
  ) : answered ? (
    <AnsweredView answered={answered} />
  ) : (
    <FallbackView block={block} />
  );
}

function AnsweredView({ answered }: { answered: AnsweredAgentQuestion }) {
  const cancelled = answered.response.status === "cancelled";
  const byId = new Map(answered.response.answers.map((a) => [a.questionId, a]));
  return (
    <AppCard
      tone={cancelled ? "neutral" : "success"}
      icon={cancelled ? <CircleSlash /> : <Check />}
      label={cancelled ? "Question cancelled" : "Question answered"}
    >
      <QuestionSubject title={answered.title} intro={answered.intro} />
      {cancelled ? (
        <p className="text-muted-foreground">
          You cancelled this question flow.
        </p>
      ) : (
        <ItemGroup className="gap-2">
          {answered.questions.map((q) => (
            <Item key={q.id} variant="outline" size="sm">
              <ItemContent>
                <ItemTitle>
                  <Markdown text={q.title} inline />
                </ItemTitle>
                <AnswerLine question={q} answer={byId.get(q.id)} />
              </ItemContent>
            </Item>
          ))}
        </ItemGroup>
      )}
    </AppCard>
  );
}

type QuestionFlowMatch =
  | { pending: AgentQuestionRequest; answered?: undefined }
  | { answered: AnsweredAgentQuestion; pending?: undefined };

/**
 * The flow a tool call posted, pending or answered. An exact tool-call id wins
 * over the Claude MCP payload fallback, whichever state either is in, so two
 * flows of the same shape — a new one beside an earlier answer, or two open
 * at once — still land on their own cards once their ids are relinked.
 */
export function questionFlowForBlock(
  pending: readonly AgentQuestionRequest[] | undefined,
  answered: readonly AnsweredAgentQuestion[] | undefined,
  block: ToolBlock,
): QuestionFlowMatch | undefined {
  const exactAnswered = answered?.find((a) => a.toolCallId === block.toolId);
  if (exactAnswered) return { answered: exactAnswered };
  const exactPending = pending?.find((r) => r.toolCallId === block.toolId);
  if (exactPending) return { pending: exactPending };
  const flows: QuestionFlowMatch[] = [
    ...(answered ?? []).map((a) => ({ answered: a })),
    ...(pending ?? []).map((r) => ({ pending: r })),
  ];
  // Keep the lead in step with questionTool.ts's POSTED_FLOW_RE. The result
  // names this flow first; later text may also name other still-open flows.
  const requestId =
    typeof block.output === "string"
      ? /^Posted \d+ questions? to the user in the app's question panel as flow (question-(?:[A-Za-z0-9-]+)) \(/.exec(
          block.output,
        )?.[1]
      : undefined;
  if (requestId)
    return flows.find(
      (flow) => (flow.answered ?? flow.pending).requestId === requestId,
    );
  const matches = flows.filter((flow) =>
    mcpGeneratedToolCallMatchesBlock(flow.answered ?? flow.pending, block),
  );
  // Old or still-streaming results have no request id. Never guess between
  // identical unlinked flows, including one answered beside one still open.
  return matches.length === 1 ? matches[0] : undefined;
}

/**
 * The transcript row holding a pending flow's form: the latest row with a tool
 * call that {@link questionFlowForBlock} gives this flow, the same match the
 * card makes, so a jump lands on the form that renders it.
 */
export function pendingQuestionEntryId(
  messages: readonly DisplayMessage[],
  pending: readonly AgentQuestionRequest[] | undefined,
  answered: readonly AnsweredAgentQuestion[] | undefined,
  request: AgentQuestionRequest,
): string | undefined {
  return messages.findLast((message) =>
    message.blocks.some(
      (block) =>
        block.kind === "tool" &&
        questionFlowForBlock(pending, answered, block)?.pending?.requestId ===
          request.requestId,
    ),
  )?.id;
}

function mcpGeneratedToolCallMatchesBlock(
  request: Pick<AgentQuestionRequest, "toolCallId" | "title" | "questions">,
  block: ToolBlock,
): boolean {
  // Claude SDK custom tools are executed through the in-process MCP bridge. The
  // MCP server receives the MCP request id (currently a small numeric string),
  // not Claude's provider `toolu_*` id, while the transcript card keeps the
  // provider id. Older bridge variants used a `claude-mcp-*` synthetic id. For
  // those generated ids, fall back to matching the normalized question payload
  // against the tool input so the live form and answered record attach to the
  // correct in-band card.
  if (!isMcpGeneratedToolCallId(request.toolCallId)) return false;
  return questionShapeMatchesBlock(request, block);
}

function isMcpGeneratedToolCallId(toolCallId: string): boolean {
  return toolCallId.startsWith("claude-mcp-") || /^\d+$/.test(toolCallId);
}

function questionShapeMatchesBlock(
  request: Pick<AgentQuestionRequest, "title" | "questions">,
  block: ToolBlock,
): boolean {
  const args = block.args;
  if (!args || typeof args !== "object" || Array.isArray(args)) return false;
  const record = args as { title?: unknown; questions?: unknown };
  const rawQuestions = Array.isArray(record.questions) ? record.questions : [];
  if (
    rawQuestions.length === 0 ||
    rawQuestions.length !== request.questions.length
  )
    return false;

  const argTitle = compactText(record.title);
  if (argTitle && argTitle !== request.title) return false;

  return rawQuestions.every((raw, index) =>
    questionMatchesRawInput(request.questions[index], raw, index),
  );
}

function questionMatchesRawInput(
  question: AgentQuestion | undefined,
  raw: unknown,
  index: number,
): boolean {
  if (!question || !raw || typeof raw !== "object" || Array.isArray(raw))
    return false;
  const record = raw as { id?: unknown; title?: unknown };
  const rawId = compactText(record.id);
  if (rawId && rawId === question.id) return true;
  const rawTitle = compactText(record.title) || `Question ${index + 1}`;
  return rawTitle === question.title;
}

function compactText(value: unknown): string {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
}

function AnswerLine({
  question,
  answer,
}: {
  question: AgentQuestion;
  answer?: AgentQuestionAnswer | undefined;
}) {
  const labels =
    answer && answer.disposition !== "skipped"
      ? (answer.choiceIds ?? [])
          .map((id) => question.choices?.find((c) => c.id === id)?.label ?? id)
          .filter(Boolean)
      : [];
  if (
    !answer ||
    answer.disposition === "skipped" ||
    (labels.length === 0 && !answer.text && answer.disposition !== "discuss")
  )
    return <ItemDescription className="italic">No answer</ItemDescription>;
  return (
    <div className="flex flex-col gap-1">
      {answer.disposition === "discuss" && (
        <p className="font-medium text-primary">Marked to discuss in chat</p>
      )}
      {labels.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {labels.map((label, i) => (
            // An answer is a sentence the user chose: wrap it, never clip it.
            <Badge
              key={i}
              variant="secondary"
              className="h-auto max-w-full justify-start whitespace-normal"
            >
              <Markdown text={label} inline />
            </Badge>
          ))}
        </div>
      )}
      {answer.text ? (
        <ItemDescription className="whitespace-pre-wrap">
          {answer.text}
        </ItemDescription>
      ) : null}
    </div>
  );
}

/** No live pending flow and no recorded answer (e.g. a pre-feature session): show
 *  the questions from the tool args, read-only and best-effort. */
function FallbackView({ block }: { block: ToolBlock }) {
  const args = block.args as {
    title?: unknown;
    intro?: unknown;
    questions?: unknown;
  } | null;
  const title =
    typeof args?.title === "string" && args.title
      ? args.title
      : "A few questions";
  const intro = typeof args?.intro === "string" ? args.intro : undefined;
  const questions = Array.isArray(args?.questions) ? args!.questions : [];
  return (
    <AppCard icon={<MessageCircleQuestion />} label="Question">
      <QuestionSubject title={title} intro={intro} />
      <ItemGroup className="gap-1.5">
        {questions.map((q, i) => {
          const qt =
            q && typeof q === "object"
              ? (q as { title?: unknown }).title
              : undefined;
          return (
            <Item key={i} variant="outline" size="xs">
              <ItemContent>
                <ItemTitle className="font-normal text-muted-foreground">
                  <Markdown
                    text={typeof qt === "string" ? qt : `Question ${i + 1}`}
                    inline
                  />
                </ItemTitle>
              </ItemContent>
            </Item>
          );
        })}
      </ItemGroup>
    </AppCard>
  );
}
