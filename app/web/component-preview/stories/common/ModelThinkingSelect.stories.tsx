import type { Meta, StoryObj } from "@storybook/react-vite";
import {
  ModelSelect,
  ThinkingSelect,
} from "../../../src/components/common/ModelThinkingSelect.tsx";
import type { ModelOption } from "@assistant/shared";
import { claudeVersionModels } from "../../fixtures/claudeModels.ts";
const models: ModelOption[] = [
  {
    provider: "anthropic",
    id: "claude-sonnet-4",
    name: "Claude Sonnet 4",
    reasoning: true,
    contextWindow: 200000,
  },
  {
    provider: "openai-codex",
    id: "gpt-5-codex",
    name: "GPT-5 Codex",
    reasoning: true,
    contextWindow: 128000,
  },
];
function ModelThinkingStory() {
  return (
    <div className="flex flex-wrap items-center gap-3 p-8">
      <ModelSelect models={models} value={models[0]} onChange={() => {}} />
      <ThinkingSelect model={models[0]} value="medium" onChange={() => {}} />
    </div>
  );
}
export function ClaudeVersionsStory({ selected }: { selected: string }) {
  const value = claudeVersionModels.find((m) => m.id === selected);
  return (
    <div className="flex flex-wrap items-center gap-3 p-8">
      <ModelSelect
        models={claudeVersionModels}
        value={value}
        onChange={() => {}}
      />
      <ThinkingSelect model={value} value="high" onChange={() => {}} />
    </div>
  );
}
const meta = {
  title: "Common/ModelThinkingSelect",
  component: ModelThinkingStory,
  excludeStories: /.*Story$/,
} satisfies Meta<typeof ModelThinkingStory>;
export default meta;
export const ModelAndThinking = {} satisfies StoryObj<typeof meta>;
export const ClaudeAliasSelected = {
  render: () => <ClaudeVersionsStory selected="opus" />,
} satisfies StoryObj<typeof meta>;
export const ClaudeVersionSelected = {
  render: () => <ClaudeVersionsStory selected="claude-opus-5-5" />,
} satisfies StoryObj<typeof meta>;
