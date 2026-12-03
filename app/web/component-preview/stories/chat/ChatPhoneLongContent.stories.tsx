import type { Meta, StoryObj } from "@storybook/react-vite";
import type { ClientTimelineEntry } from "@assistant/shared/runtime";
import { entriesToDisplayMessages } from "@assistant/shared/display";
import { MessageList } from "../../../src/components/MessageList.tsx";
import { AgentQuestionToolCard } from "../../../src/components/AgentQuestionToolCard.tsx";
import { ApprovalCard } from "../../../src/components/ApprovalCard.tsx";
import type { TranscriptViewPrefs } from "../../../src/components/transcriptView.ts";
import {
  answeredQuestion,
  approvalLifecycle,
  questionBlock as shortQuestionBlock,
  questionRequest,
} from "../../fixtures/cards.ts";

const LONG_TITLE =
  "Analyze F2F Payload Requests and Extraction Results across every marked and unmarked capture";
const LONG_CHOICE =
  "Also propose cautious estimates for the weaker call leads and flag every one of them";

let seq = 0;
const envelope = (inherited = false) => {
  seq += 1;
  return {
    id: `long-${seq}`,
    seq,
    createdAt: "2026-10-06T12:00:00Z",
    forkable: true as const,
    ...(inherited
      ? { inheritedFrom: { sessionId: "parent", entryId: `p-${seq}` } }
      : {}),
  };
};

const timeline: ClientTimelineEntry[] = [
  {
    ...envelope(true),
    type: "message",
    role: "user",
    origin: { kind: "human" },
    content: [{ type: "text", text: "Summarize the extraction results." }],
  },
  {
    ...envelope(true),
    type: "message",
    role: "assistant",
    usage: {
      inputTokens: 311_000,
      outputTokens: 3100,
      cacheReadTokens: 16_000,
      cacheCreationTokens: 4600,
      contextTokens: 311_000,
      contextWindowTokens: 1_000_000,
      costUSD: 2.44,
    },
    stopReason: "end",
    content: [
      {
        type: "text",
        text: [
          "Here are the recordings and the long reference:",
          "",
          `![${LONG_TITLE} recording](/api/files/tmp/example/f2f-payload-extraction-results-recording.mp3)`,
          "",
          `![${LONG_TITLE} walkthrough](/api/files/tmp/example/f2f-payload-extraction-results-walkthrough.mp4)`,
          "",
          "https://example.com/a/very/long/path/that/never/breaks/f2f-payload-requests-and-extraction-results-across-every-capture",
          "",
          "`AnalyzeF2FPayloadRequestsAndExtractionResultsAcrossEveryCapture`",
        ].join("\n"),
      },
    ],
  },
  {
    ...envelope(),
    type: "message",
    role: "user",
    origin: { kind: "human" },
    content: [
      {
        type: "text",
        text: "you are a fork now. lets focus here on the seed and confidence value improvements",
      },
    ],
  },
];
const messages = entriesToDisplayMessages(timeline, [], undefined, {
  harness: "claude-sdk",
});

const longQuestion = {
  ...questionRequest,
  title: "September 14 to 20 draft assumptions for the weekly booking",
  questions: questionRequest.questions.map((q) =>
    q.id === "runner"
      ? {
          ...q,
          choices: [
            { id: "ci", label: LONG_CHOICE, description: LONG_TITLE },
            { id: "local", label: "Local", description: "This machine." },
          ],
        }
      : q,
  ),
};
const longAnswered = { ...answeredQuestion, ...longQuestion };
const questionBlock = {
  ...shortQuestionBlock,
  toolId: questionRequest.toolCallId,
  args: { ...(shortQuestionBlock.args as object), title: longQuestion.title },
};

// A result naming a long repository or branch has no break opportunity.
const executedApproval = {
  ...approvalLifecycle.find((card) => card.status === "executed")!,
  resultUrl: "https://example.com/acme/player/pull/412",
  resultSummary:
    "Created acme/AnalyzeF2FPayloadRequestsAndExtractionResultsAcrossEveryCapture#412",
};

const view: TranscriptViewPrefs = {
  showTools: true,
  showThinking: true,
  expandTools: false,
  expandThinking: false,
  wrapToolLines: false,
};
const appearance = {
  separatorBeforeFinalResponse: true,
  separatorAtTurnEnd: true,
  turnStatsRow: true,
  turnStatsPerRequest: true,
};
const noop = () => {};

/** Long titles and labels on a phone: nothing may widen the transcript. */
export function ChatPhoneLongContentStory({
  frameWidth,
}: {
  frameWidth: number;
}) {
  return (
    <div
      style={{ width: frameWidth, maxWidth: "100%" }}
      className="flex flex-col gap-4 bg-background text-foreground"
    >
      <div style={{ height: 560 }} className="flex flex-col">
        <MessageList
          sessionId="long-content"
          messages={messages}
          timeline={timeline}
          view={view}
          appearance={appearance}
          onOpenSession={noop}
          onOpenBackgroundWork={noop}
          onForkMessage={noop}
          onResendPrompt={noop}
          forkBoundary={{ parentTitle: LONG_TITLE, onOpen: noop }}
        />
      </div>
      <div className="flex flex-col gap-4 px-3 pb-4">
        <AgentQuestionToolCard
          block={questionBlock}
          pendingQuestions={[longQuestion]}
          onRespond={noop}
        />
        <AgentQuestionToolCard
          block={questionBlock}
          answeredQuestions={[longAnswered]}
        />
        <ApprovalCard approval={executedApproval} onResolve={noop} />
      </div>
    </div>
  );
}

const meta = {
  excludeStories: /.*Story$/,
  id: "chat-phone-long-content",
  title: "App/Chat/Phone long content",
  component: ChatPhoneLongContentStory,
  parameters: { layout: "fullscreen" },
} satisfies Meta<typeof ChatPhoneLongContentStory>;
export default meta;
type Story = StoryObj<typeof meta>;
export const Phone = {
  args: { frameWidth: 390 },
  globals: { viewport: { value: "paPhone", isRotated: false } },
} satisfies Story;
export const PhoneDark = {
  ...Phone,
  globals: { theme: "dark", viewport: { value: "paPhone", isRotated: false } },
} satisfies Story;
