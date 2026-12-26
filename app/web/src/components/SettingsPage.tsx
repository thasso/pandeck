import {
  Children,
  cloneElement,
  isValidElement,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  AlertTriangle,
  Brain,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Eye,
  EyeOff,
  GripVertical,
  KeyRound,
  Pencil,
  Plus,
  RefreshCw,
  Settings,
  Trash2,
} from "lucide-react";
import {
  type AccountModelOption,
  type AppSettings,
  type CoderActivityStatus,
  type SettingsWrite,
  type BraveConnectionStatus,
  type BraveSettingsPatch,
  type Context7ConnectionStatus,
  type Context7SettingsPatch,
  type GithubConnectionStatus,
  type GithubGatewayCoverage,
  type GithubSettingsPatch,
  type ForgejoConnectionStatus,
  type ForgejoSettingsPatch,
  type GoogleConnectionStatus,
  type GoogleSettingsPatch,
  type ConfluenceConnectionStatus,
  type ConfluenceSettingsPatch,
  type JiraConnectionStatus,
  type JiraSettingsPatch,
  type ModelOption,
  type ProjectRecord,
  type EntryLibraryList,
  type SlackConnectionStatus,
  type SlackSettingsPatch,
  type SpeechToTextStatus,
  type SpeechVocabularyEntry,
  type TempoConnectionStatus,
  type TempoSettingsPatch,
  applySpeechVocabulary,
  modelKey,
  modelCompactionWindowRange,
  harnessForModelProvider,
  CLAUDE_SDK_PROVIDER,
  type CredentialProfileProvider,
  type CredentialProfileSummary,
  type OpenAiCompatibleConnectionStatus,
  type OpenAiCompatibleEndpointSummary,
  type OpenAiCompatibleThinkingFormat,
  ACCOUNT_KINDS,
  claudeVersionName,
  CLEAR_UNFINISHED_LOGIN_LABEL,
  isSubscriptionAccountKind,
  loginStuckText,
  gatewayLoginRunningText,
  OPENAI_COMPATIBLE_THINKING_FORMATS,
  type ForgejoGatewayView,
  type GithubGatewayPatView,
  type GoogleGatewayView,
  type KeyedGatewayView,
  type SlackGatewayView,
} from "@assistant/shared";
import type { UsageIndicator } from "@assistant/shared/usage";
import {
  DEFAULT_PULL_REQUEST_REVIEW_PROMPT_TEMPLATE,
  PULL_REQUEST_REVIEW_PROMPT_PLACEHOLDERS,
  PULL_REQUEST_REVIEW_PROMPT_TEMPLATE_MAX_CHARS,
} from "@assistant/shared/pullRequestReviewJobs";
import {
  normalizeOpenAiCompatibleBaseUrl,
  openAiCompatibleBaseUrlError,
} from "@assistant/shared/openAiCompatibleValidation";
import { visibleModels } from "../lib/models.ts";
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from "@/components/ui/accordion";
import { Badge } from "@/components/ui/badge";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Separator } from "@/components/ui/separator";
import { Card, CardContent } from "@/components/ui/card";
import {
  Field as UiField,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldLabel,
  FieldTitle,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
} from "@/components/ui/input-group";
import { NativeSelect } from "@/components/ui/native-select";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { IconButton } from "./common/IconButton.tsx";
import { Item, ItemContent } from "@/components/ui/item";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import {
  clearRecentTranscripts,
  recentTranscripts,
  transcriptAge,
  type RecentTranscript,
} from "../lib/recentTranscripts.ts";
import { isValidTimezone } from "../lib/timezone.ts";
import type { BuildInfo } from "@assistant/shared/buildInfo";
import { serverHttpOrigin } from "../lib/serverOrigin.ts";
import { startGoogleOAuth } from "../lib/googleOAuth.ts";
import {
  GITHUB_CLASSIC_PAT_URL,
  settingBounds,
} from "@assistant/shared/settingsRegistry";
import { RegistrySettingFields } from "./RegistrySettingFields.tsx";
import {
  CompactionSummaryCostHint,
  CompactionWindowEditor,
} from "./CompactionWindowRows.tsx";
import { VoiceSettings } from "./VoiceSettings.tsx";
import {
  clearUnfinishedProfileLogin,
  createCredentialProfile,
  limitedAccountDescription,
  disableAccountImpact,
  deleteCredentialProfile,
  fetchCredentialProfiles,
  renameCredentialProfile,
  setCredentialProfileEnabled,
  setCredentialProfileEnterprise,
  setCredentialProfilePriority,
  saveCredentialProfileEndpoint,
  slotModelOptions,
  testCredentialProfileEndpoint,
  type SlotModelOption,
} from "../lib/credentialProfiles.ts";
import type { Prefs, TextScale } from "../hooks/usePrefs.ts";
import type { SettingsSection } from "../hooks/useSessionRouting.ts";
import type { NavSlot } from "../hooks/useSidebarSection.ts";
import { usePointerReorder } from "../hooks/usePointerReorder.ts";
import { PageHeader, type PageHeaderBack } from "./PageHeader.tsx";
import { PRIMARY_NAV_SLOTS } from "./primaryNavSections.tsx";
import { planNavSlots } from "./shell/navOverflow.ts";
import { viewportWidth } from "./shell/panelSizing.ts";
import { useMobileLayout } from "./shell/useMobileLayout.ts";
import { SETTINGS_SECTIONS } from "./settingsSections.tsx";
import {
  AgentModelFields,
  CredentialProfilesContext,
  AccountUsageContext,
  modelSlotWrites,
} from "./AgentModelFields.tsx";
import { leafWrites } from "../lib/settingsWrites.ts";
import { MemorySettingsSection as MemorySection } from "./MemorySettingsSection.tsx";
import { PeerRuntimesSettingsSection } from "./PeerRuntimesSettingsSection.tsx";
import { BackgroundProcessesSettingsSection } from "./BackgroundProcessesSettingsSection.tsx";
import { PortForwardingSettingsSection } from "./PortForwardingSettingsSection.tsx";
import { SkillsSettingsSection } from "./SkillsSettingsSection.tsx";
import { AgentsSettingsSection } from "./AgentsSettingsSection.tsx";
import { AboutSettingsSection } from "./AboutSettingsSection.tsx";
import {
  GatewayOfflineNote,
  SettingSourceAdornment,
  SettingSourceContext,
  settingSourceContextValue,
} from "./SettingSourceAdornment.tsx";
import {
  MERGE_STRATEGY_LABELS,
  REVIEW_PERSONA_LABELS,
  NO_SETTING_SOURCES,
  type GatewayReplaceOutcome,
  type SettingOverrideAction,
  type SettingSourceProjection,
} from "../lib/settingSources.ts";
import { PushNotificationsSection } from "./PushNotificationsSection.tsx";
import { AccountLoginDialog } from "./AccountLoginDialog.tsx";
import {
  EmptyBox,
  ErrorNote,
  RefreshIndicator,
  Spinner,
} from "./common/load.tsx";
import { Button } from "@/components/ui/button";
import { useDialogs } from "./common/dialogs.tsx";
import type { UseMemory } from "../hooks/useMemory.ts";
import {
  dataOf,
  errorOf,
  isPending,
  type LoadState,
} from "../lib/loadState.ts";
import {
  gatewayCheckReasonText,
  idleGatewayStatus,
  type GatewayCheckOptions,
  type GatewayIntegration,
  type GatewayStatusSlices,
} from "../lib/gatewayStatus.ts";
import { useGatewayCheck } from "../hooks/useGatewayCheck.ts";

interface Props {
  /** Global model list, used by the account-independent Models section. */
  models: ModelOption[];
  /**
   * Account/model combinations offered to configurable agents. Choosing one
   * pins both the model and the provider account the agent runs on.
   */
  accountModels: AccountModelOption[];
  /** Accounts themselves, so a slot pinned to a disabled/removed one can say so. */
  credentialProfiles: CredentialProfileSummary[];
  /** Usage cache arrivals re-resolve Automatic previews in every agent slot. */
  usageIndicators?: UsageIndicator[] | null;
  projects: ProjectRecord[];
  settings: AppSettings;
  memory: UseMemory;
  /** The `skills` topic's canonical load state; only the Skills section reads it. */
  skills: LoadState<EntryLibraryList>;
  /** The agents topic's canonical load state. */
  agents: LoadState<EntryLibraryList>;
  prefs: Prefs;
  /**
   * The section to render. Absent on the `/settings` index route, where the
   * section list is the browser and this page is only a hint.
   */
  section?: SectionId | undefined;
  /** Mobile screen back control (ui-shell.md, Small Screens). */
  back?: PageHeaderBack | undefined;
  /** Navigate to another settings section (account pages link to pinned slots). */
  onOpenSection?: (section: SectionId) => void;
  /** Deployment dictation availability, recomputed by the server after each save. */
  speechToText: SpeechToTextStatus | null;
  /** The server's build, for the About section; null before this client connected. */
  serverBuild: BuildInfo | null;
  coderActivity?: CoderActivityStatus | null | undefined;
  /**
   * Save only what an action changes (Task-1657, Task-1661): every section
   * writes its leaves, one map entry or one peer runtime row through it.
   */
  onWrite: (writes: SettingsWrite[]) => void;
  /**
   * One skill at a time: the whole-section replacement is built in
   * `useAssistant`, and nothing changes on screen before the settings echo.
   */
  onToggleSkill: (name: string, on: boolean) => void;
  onUpdatePrefs: (patch: Partial<Prefs>) => void;
  onRefreshModels: () => void;
  /** A refresh is out. It usually returns the same list, so this is the receipt. */
  modelsRefreshing: boolean;
  onSaveAndTestJira: (patch: JiraSettingsPatch) => void;
  onTestJira: () => void;
  jiraStatus: JiraConnectionStatus | null;
  onSaveAndTestConfluence: (patch: ConfluenceSettingsPatch) => void;
  onTestConfluence: () => void;
  confluenceStatus: ConfluenceConnectionStatus | null;
  onUpdateTempo: (patch: TempoSettingsPatch) => void;
  onSaveAndTestTempo: (patch: TempoSettingsPatch) => void;
  onTestTempo: () => void;
  tempoStatus: TempoConnectionStatus | null;
  onUpdateGoogle: (patch: GoogleSettingsPatch) => void;
  onSaveAndTestGoogle: (
    patch: GoogleSettingsPatch,
    options?: GatewayCheckOptions,
  ) => void;
  onTestGoogle: (options?: GatewayCheckOptions) => void;
  googleStatus: GoogleConnectionStatus | null;
  onSaveAndTestSlack: (
    patch: SlackSettingsPatch,
    options?: GatewayCheckOptions,
  ) => void;
  onTestSlack: (options?: GatewayCheckOptions) => void;
  slackStatus: SlackConnectionStatus | null;
  onSaveAndTestBrave: (
    patch: BraveSettingsPatch,
    options?: GatewayCheckOptions,
  ) => void;
  onTestBrave: (options?: GatewayCheckOptions) => void;
  braveStatus: BraveConnectionStatus | null;
  onSaveAndTestContext7: (
    patch: Context7SettingsPatch,
    options?: GatewayCheckOptions,
  ) => void;
  onTestContext7: (options?: GatewayCheckOptions) => void;
  context7Status: Context7ConnectionStatus | null;
  onSaveAndTestGithub: (
    patch: GithubSettingsPatch,
    options?: GatewayCheckOptions,
  ) => void;
  onTestGithub: (options?: GatewayCheckOptions) => void;
  githubStatus: GithubConnectionStatus | null;
  onSaveAndTestForgejo: (
    patch: ForgejoSettingsPatch,
    options?: GatewayCheckOptions,
  ) => void;
  onTestForgejo: (options?: GatewayCheckOptions) => void;
  forgejoStatus: ForgejoConnectionStatus | null;
  /**
   * Client mode (Task-1631, Task-1464, Task-1632): what the GitHub, Slack,
   * Google, Forgejo, Context7 and Web Search sections last learned from the
   * gateway. Idle when omitted.
   */
  gatewayChecks?: GatewayStatusSlices;
  /** The socket is up; a section re-checks after a check lost with it. */
  connected?: boolean;
  /**
   * Gateway client mode (Task-1652): where each value comes from. Absent or
   * empty on a box without a gateway, which then shows none of it.
   */
  settingSources?: SettingSourceProjection;
  /** Each override unit's last request, by `settingOverrideKey`. */
  settingOverrideActions?: Readonly<Record<string, SettingOverrideAction>>;
  onSetSettingOverride?: (paths: string[]) => void;
  onClearSettingOverride?: (paths: string[]) => void;
  onReplaceGatewaySettings?: (
    onOutcome: (outcome: GatewayReplaceOutcome) => void,
  ) => void;
  /**
   * The controls on this page that draw their own refusal, for the announcer
   * (`lib/messageArrival.ts`). Called with the whole current list.
   */
  onClaimControls?: (controls: readonly string[]) => void;
}

const NO_OVERRIDE_ACTIONS: Readonly<Record<string, SettingOverrideAction>> = {};
const IGNORE_PATHS = (_paths: string[]) => {};
const IGNORE_REPLACE = (
  _onOutcome: (outcome: GatewayReplaceOutcome) => void,
) => {};

type SectionId = SettingsSection;

const IDLE_GATEWAY_CHECKS = idleGatewayStatus();
type SectionProps = Pick<Props, "settings" | "onWrite">;
type AgentSectionProps = SectionProps & { models: SlotModelOption[] };

export function SettingsPage({
  models,
  accountModels,
  credentialProfiles,
  usageIndicators,
  onOpenSection,
  projects,
  settings,
  memory,
  skills,
  agents,
  prefs,
  section,
  back,
  speechToText,
  serverBuild,
  coderActivity,
  onWrite,
  onToggleSkill,
  onUpdatePrefs,
  onRefreshModels,
  modelsRefreshing,
  onSaveAndTestJira,
  onTestJira,
  jiraStatus,
  onSaveAndTestConfluence,
  onTestConfluence,
  confluenceStatus,
  onUpdateTempo,
  onSaveAndTestTempo,
  onTestTempo,
  tempoStatus,
  onUpdateGoogle,
  onSaveAndTestGoogle,
  onTestGoogle,
  googleStatus,
  onSaveAndTestSlack,
  onTestSlack,
  slackStatus,
  onSaveAndTestBrave,
  onTestBrave,
  braveStatus,
  onSaveAndTestContext7,
  onTestContext7,
  context7Status,
  onSaveAndTestGithub,
  onTestGithub,
  githubStatus,
  onSaveAndTestForgejo,
  onTestForgejo,
  forgejoStatus,
  gatewayChecks = IDLE_GATEWAY_CHECKS,
  connected = true,
  settingSources = NO_SETTING_SOURCES,
  settingOverrideActions = NO_OVERRIDE_ACTIONS,
  onSetSettingOverride = IGNORE_PATHS,
  onClearSettingOverride = IGNORE_PATHS,
  onReplaceGatewaySettings = IGNORE_REPLACE,
  onClaimControls,
}: Props) {
  const currentSection = SETTINGS_SECTIONS.find((s) => s.id === section);
  // Claims are counted: two mounts of one control (a remount overlapping its
  // predecessor) must not withdraw the claim the survivor still needs.
  const claims = useRef(new Map<string, number>());
  const claimReporter = useRef(onClaimControls);
  claimReporter.current = onClaimControls;
  const claim = useCallback((control: string) => {
    const counts = claims.current;
    counts.set(control, (counts.get(control) ?? 0) + 1);
    claimReporter.current?.([...counts.keys()]);
    return () => {
      const left = (counts.get(control) ?? 1) - 1;
      if (left > 0) counts.set(control, left);
      else counts.delete(control);
      claimReporter.current?.([...counts.keys()]);
    };
  }, []);
  const sourceContext = useMemo(
    () =>
      settingSourceContextValue(settingSources, {
        actions: settingOverrideActions,
        onOverride: onSetSettingOverride,
        onUseGateway: onClearSettingOverride,
        claim,
      }),
    [
      settingSources,
      settingOverrideActions,
      onSetSettingOverride,
      onClearSettingOverride,
      claim,
    ],
  );
  // Configurable agents and approved peer runtimes choose Automatic or an
  // account/model combination; the plain global list stays for the
  // account-independent Models section (visibility/order).
  const agentModels = useMemo(
    () => slotModelOptions(accountModels),
    [accountModels],
  );
  return (
    <AccountUsageContext.Provider value={usageIndicators ?? null}>
      <CredentialProfilesContext.Provider value={credentialProfiles}>
        <SettingSourceContext.Provider value={sourceContext}>
          <div className="flex h-full w-full flex-col bg-background text-foreground">
            <PageHeader
              back={back}
              icon={<Settings size={16} />}
              iconTone="accent"
              title={currentSection?.label ?? "Settings"}
            />

            <div className="min-h-0 flex-1 overflow-y-auto">
              {currentSection && (
                <GatewayOfflineNote projection={settingSources} />
              )}
              {section === "about" && (
                <AboutSettingsSection
                  serverBuild={serverBuild}
                  coderActivity={coderActivity}
                  sharedSettings={settingSources.sharedSettings}
                  onReplace={onReplaceGatewaySettings}
                  claim={claim}
                />
              )}
              {section === "profile" && (
                <ProfileSection settings={settings} onWrite={onWrite} />
              )}
              {section === "appearance" && (
                <AppearanceSection
                  prefs={prefs}
                  onUpdate={onUpdatePrefs}
                  settings={settings}
                  onWrite={onWrite}
                />
              )}
              {section === "models" && (
                <>
                  <ModelsSection
                    models={models}
                    settings={settings}
                    onWrite={onWrite}
                    onRefresh={onRefreshModels}
                    refreshing={modelsRefreshing}
                  />
                  <AccountRoutingCard settings={settings} onWrite={onWrite} />
                </>
              )}
              {section === "personal-assistant" && (
                <PermanentAssistantSection
                  models={agentModels}
                  settings={settings}
                  onWrite={onWrite}
                />
              )}
              {section === "memory" && (
                <MemorySection
                  models={agentModels}
                  settings={settings}
                  memory={memory}
                  onWrite={onWrite}
                />
              )}
              {section === "naming" && (
                <SessionNamingSection
                  models={agentModels}
                  settings={settings}
                  onWrite={onWrite}
                />
              )}
              {section === "commit" && (
                <CommitAgentSection
                  models={agentModels}
                  settings={settings}
                  onWrite={onWrite}
                />
              )}
              {section === "session-status" && (
                <SessionStatusSection
                  models={agentModels}
                  settings={settings}
                  onWrite={onWrite}
                />
              )}
              {section === "pull-request" && (
                <PrAgentSection
                  models={agentModels}
                  settings={settings}
                  onWrite={onWrite}
                />
              )}
              {section === "worktrees" && (
                <WorktreesSection
                  models={agentModels}
                  settings={settings}
                  onWrite={onWrite}
                />
              )}
              {section === "skills" && (
                <SkillsSettingsSection
                  library={skills}
                  settings={settings}
                  onToggleSkill={onToggleSkill}
                />
              )}
              {section === "agents" && (
                <AgentsSettingsSection
                  library={agents}
                  initialSelected={new URLSearchParams(
                    window.location.search,
                  ).get("entry")}
                />
              )}
              {section === "peer-runtimes" && (
                <PeerRuntimesSettingsSection
                  models={agentModels}
                  settings={settings}
                  onWrite={onWrite}
                />
              )}
              {section === "background-processes" && (
                <BackgroundProcessesSettingsSection
                  settings={settings}
                  onWrite={onWrite}
                />
              )}
              {section === "port-forwarding" && (
                <PortForwardingSettingsSection />
              )}
              {section === "refinement" && (
                <PromptRefinementSection
                  models={agentModels}
                  settings={settings}
                  onWrite={onWrite}
                />
              )}
              {section === "voice" && (
                <VoiceSection
                  settings={settings}
                  status={speechToText}
                  onWrite={onWrite}
                />
              )}
              {section === "notifications" && <PushNotificationsSection />}
              {section === "task-intake" && (
                <TaskIntakeAgentSection
                  models={agentModels}
                  projects={projects}
                  settings={settings}
                  onWrite={onWrite}
                />
              )}
              {section === "browserTools" && (
                <BrowserToolsSettingsSection
                  settings={settings}
                  onWrite={onWrite}
                />
              )}
              {section === "jira" && (
                <JiraCard
                  settings={settings}
                  status={jiraStatus}
                  onSaveAndTest={onSaveAndTestJira}
                  onTest={onTestJira}
                />
              )}
              {section === "confluence" && (
                <ConfluenceCard
                  settings={settings}
                  status={confluenceStatus}
                  onSaveAndTest={onSaveAndTestConfluence}
                  onTest={onTestConfluence}
                />
              )}
              {section === "tempo" && (
                <TempoCard
                  settings={settings}
                  status={tempoStatus}
                  onUpdate={onUpdateTempo}
                  onSaveAndTest={onSaveAndTestTempo}
                  onTest={onTestTempo}
                />
              )}
              {section === "google" && (
                <GoogleWorkspaceSection
                  settings={settings}
                  status={googleStatus}
                  onUpdateGoogle={onUpdateGoogle}
                  onSaveAndTestGoogle={onSaveAndTestGoogle}
                  onTestGoogle={onTestGoogle}
                  gatewayCheck={gatewayChecks.google}
                  socketConnected={connected}
                />
              )}
              {section === "knowledge-base" && (
                <KnowledgeBaseSection settings={settings} onWrite={onWrite} />
              )}
              {section === "pdf-conversion" && (
                <PdfConversionSection
                  models={agentModels}
                  settings={settings}
                  onWrite={onWrite}
                />
              )}
              {section === "slack" && (
                <SlackSection
                  settings={settings}
                  status={slackStatus}
                  onSaveAndTestSlack={onSaveAndTestSlack}
                  onTestSlack={onTestSlack}
                  gatewayCheck={gatewayChecks.slack}
                  socketConnected={connected}
                />
              )}
              {section === "web-search" && (
                <BraveSection
                  settings={settings}
                  status={braveStatus}
                  onSaveAndTestBrave={onSaveAndTestBrave}
                  onTestBrave={onTestBrave}
                  gatewayCheck={gatewayChecks.brave}
                  socketConnected={connected}
                />
              )}
              {section === "context7" && (
                <Context7Section
                  settings={settings}
                  status={context7Status}
                  onSaveAndTestContext7={onSaveAndTestContext7}
                  onTestContext7={onTestContext7}
                  gatewayCheck={gatewayChecks.context7}
                  socketConnected={connected}
                />
              )}
              {section === "github" && (
                <GithubSection
                  settings={settings}
                  status={githubStatus}
                  onSaveAndTestGithub={onSaveAndTestGithub}
                  onTestGithub={onTestGithub}
                  gatewayCheck={gatewayChecks.github}
                  socketConnected={connected}
                />
              )}
              {section === "forgejo" && (
                <ForgejoSection
                  settings={settings}
                  status={forgejoStatus}
                  onSaveAndTestForgejo={onSaveAndTestForgejo}
                  onTestForgejo={onTestForgejo}
                  gatewayCheck={gatewayChecks.forgejo}
                  socketConnected={connected}
                />
              )}
              {section === "claude-sdk" && (
                <>
                  <ClaudeSdkSection settings={settings} onWrite={onWrite} />
                  <CredentialProfilesSection
                    provider="claude"
                    onOpenSection={onOpenSection}
                  />
                </>
              )}
              {section === "openai" && (
                <>
                  <OpenAiSection />
                  <CredentialProfilesSection
                    provider="openai-codex"
                    onOpenSection={onOpenSection}
                  />
                </>
              )}
              {section === "openai-compatible" && (
                <>
                  <OpenAiCompatibleSection />
                  <CredentialProfilesSection
                    provider="openai-compatible"
                    onOpenSection={onOpenSection}
                  />
                </>
              )}
              {/* What the section's own UI does not show, from the registry. */}
              {currentSection && (
                <RegistrySettingFields
                  section={currentSection.id}
                  settings={settings}
                  onWrite={onWrite}
                />
              )}
              {/* Index route: the section list is the browser, not this page. */}
              {!currentSection && (
                <EmptyBox>
                  Pick a settings section in the Settings browser.
                </EmptyBox>
              )}
            </div>
          </div>
        </SettingSourceContext.Provider>
      </CredentialProfilesContext.Provider>
    </AccountUsageContext.Provider>
  );
}

function ClaudeSdkSection({ settings, onWrite }: SectionProps) {
  const sdk = settings.claudeSdk;
  return (
    <div className="mx-auto max-w-2xl px-6 py-6">
      <h2 className="text-sm font-semibold">Claude SDK</h2>
      <p className="mt-1 text-sm text-muted-foreground">
        Enable Claude via the Agent SDK — an in-process Claude agent driven
        through the normal chat composer: prompts, model, and thinking level are
        sent straight to the SDK session with full tool access.
      </p>
      <p className="mt-2 text-sm text-muted-foreground">
        Authentication uses the isolated Claude profiles configured below.
        Follow a profile's setup command to sign in with the intended account.
        Model, thinking level, and profile lock after the session's first turn.
      </p>

      <SettingsCard className="mt-6">
        <PreferenceToggle
          settingPath="claudeSdk.enabled"
          label="Enable Claude SDK sessions"
          checked={sdk.enabled}
          onChange={(enabled) =>
            onWrite([{ path: "claudeSdk.enabled", value: enabled }])
          }
        />
        <p className="text-sm text-muted-foreground">
          When enabled, a new Claude SDK session can be started from the sidebar
          and appears in the Sessions list alongside Assistant and Workshop
          sessions.
        </p>
      </SettingsCard>
    </div>
  );
}

function OpenAiSection() {
  return (
    <div className="mx-auto max-w-2xl px-6 py-6">
      <h2 className="text-sm font-semibold">OpenAI</h2>
      <p className="mt-1 text-sm text-muted-foreground">
        Connect one or more OpenAI/Codex subscription accounts for pi-powered
        assistant sessions. Each profile keeps its credentials isolated and can
        be selected before a session starts.
      </p>
    </div>
  );
}

function OpenAiCompatibleSection() {
  return (
    <div className="mx-auto max-w-2xl px-6 py-6">
      <h2 className="text-sm font-semibold">OpenAI-compatible endpoints</h2>
      <p className="mt-1 text-sm text-muted-foreground">
        Run the models of any server that speaks the OpenAI chat completions
        API, such as llama.cpp, vLLM, Ollama or a hosted gateway. Each endpoint
        is its own account: its models run only on it, and it needs no OpenAI
        login. Its API key stays on the server and is never sent back to the
        browser.
      </p>
    </div>
  );
}

export function credentialProfilesForProvider(
  profiles: CredentialProfileSummary[],
  provider: CredentialProfileProvider,
): CredentialProfileSummary[] {
  return profiles.filter((profile) => profile.provider === provider);
}

export function CredentialProfileCard({
  profile,
  providerLabel,
  connectionLabel,
  connectionDisabled,
  connectionBusy,
  onToggle,
  onToggleEnterprise,
  onPriority,
  onConnect,
  onClearLogin,
  loginClearError,
  metadataError,
  onRename,
  onDelete,
  onOpenSection,
  children,
}: {
  profile: CredentialProfileSummary;
  providerLabel: string;
  connectionLabel: string;
  connectionDisabled?: boolean;
  /** The connection action this card started is running. */
  connectionBusy?: boolean;
  onToggle?: (() => void) | undefined;
  onToggleEnterprise: (enterprise: boolean) => void;
  onPriority: (priority: number) => void;
  onConnect: () => void;
  /** U7's Clear, which takes Connect's place while the login is stuck. */
  onClearLogin?: () => void;
  /** Why the last Clear failed. */
  loginClearError?: string | undefined;
  /** Why the last rename or toggle failed, even if a re-read found new metadata. */
  metadataError?: string | undefined;
  onRename?: () => void;
  onDelete?: () => void;
  /** Navigate to the settings section owning a pinned slot. */
  onOpenSection?: ((section: SectionId) => void) | undefined;
  /** What only this kind of account has, such as an endpoint's fields. */
  children?: React.ReactNode;
}) {
  const loginNote =
    ACCOUNT_KINDS[profile.provider].credential !== "login"
      ? undefined
      : profile.gatewayLoginRunning
        ? gatewayLoginRunningText(profile.name)
        : profile.loginStuck
          ? loginStuckText(profile.name)
          : undefined;
  const clearsLogin = loginNote !== undefined && onClearLogin !== undefined;
  return (
    <SettingsCard>
      <div className="flex min-w-0 items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium text-foreground">
            {profile.name}
          </p>
          <Badge
            variant={
              !profile.enabled
                ? "secondary"
                : profile.health.state === "needs-login"
                  ? "destructive"
                  : profile.status === "ready"
                    ? "success"
                    : profile.status === "error"
                      ? "destructive"
                      : "warning"
            }
          >
            {providerLabel} · {profile.enabled ? profile.status : "disabled"}
          </Badge>
          {!isSubscriptionAccountKind(profile.provider) ? (
            <p className="mt-1 text-xs text-muted-foreground">No plan limits</p>
          ) : null}
          {profile.enabled &&
          profile.health.state === "limited" &&
          limitedAccountDescription(profile.health) ? (
            <p className="mt-1 text-xs text-muted-foreground">
              {limitedAccountDescription(profile.health)}
            </p>
          ) : null}
          {profile.enabled && profile.health.state === "needs-login" ? (
            <p className="mt-1 text-xs text-destructive">
              Needs login
              {profile.health.reason ? ` · ${profile.health.reason}` : ""}
            </p>
          ) : null}
          {loginNote ? (
            <p className="mt-1 text-xs text-destructive">{loginNote}</p>
          ) : null}
        </div>
        {onRename || onDelete ? (
          <div className="flex shrink-0 items-center gap-0.5">
            {onRename ? (
              <IconButton
                label={`Rename ${profile.name}`}
                onClick={onRename}
                title="Rename profile"
              >
                <Pencil />
              </IconButton>
            ) : null}
            {onDelete ? (
              <IconButton
                label={`Delete ${profile.name}`}
                onClick={onDelete}
                title="Delete profile"
              >
                <Trash2 />
              </IconButton>
            ) : null}
          </div>
        ) : null}
      </div>
      <div className="mt-3 flex items-center justify-between gap-3">
        {onToggle ? (
          <Switch
            checked={profile.enabled}
            aria-label={`${profile.enabled ? "Disable" : "Enable"} ${profile.name}`}
            onCheckedChange={onToggle}
          />
        ) : null}
        <Button
          variant="outline"
          disabled={!clearsLogin && connectionDisabled}
          busy={connectionBusy === true}
          onClick={clearsLogin ? onClearLogin : onConnect}
        >
          {connectionBusy ? null : profile.status === "connecting" ? (
            <Spinner size="sm" />
          ) : (
            <RefreshCw />
          )}
          <span className="truncate">
            {clearsLogin ? CLEAR_UNFINISHED_LOGIN_LABEL : connectionLabel}
          </span>
        </Button>
      </div>
      <div className="mt-3">
        <PreferenceToggle
          label="Enterprise account"
          description="Sessions started with “Requires enterprise” run only on enterprise accounts. Other work may use this account too."
          ariaLabel={`Enterprise account: ${profile.name}`}
          checked={profile.enterprise}
          onChange={onToggleEnterprise}
        />
      </div>
      <div className="mt-3">
        <Field label="Priority">
          <Input
            key={profile.priority ?? 0}
            type="number"
            step={1}
            aria-label={`Priority: ${profile.name}`}
            defaultValue={profile.priority ?? 0}
            onBlur={(event) => {
              const priority = Number(event.target.value);
              if (
                Number.isSafeInteger(priority) &&
                priority !== (profile.priority ?? 0)
              )
                onPriority(priority);
            }}
          />
          <FieldDescription>
            Automatic picks higher numbers first among eligible accounts.
          </FieldDescription>
        </Field>
      </div>
      {children}
      {profile.setup ? (
        <Item variant="muted" className="mt-2">
          <ItemContent>
            <p>{profile.setup.detail}</p>
            {profile.setup.command ? (
              <code className="mt-2 block break-all text-foreground">
                {profile.setup.command}
              </code>
            ) : null}
          </ItemContent>
        </Item>
      ) : null}
      {profile.error ? (
        <ErrorNote className="mt-2" message={profile.error} />
      ) : null}
      {loginClearError ? (
        <ErrorNote className="mt-2" message={loginClearError} />
      ) : null}
      {metadataError ? (
        <ErrorNote className="mt-2" message={metadataError} />
      ) : null}
      <CredentialProfileUsageBlock
        profile={profile}
        onOpenSection={onOpenSection}
      />
    </SettingsCard>
  );
}

/**
 * Where this account is used, so disabling or deleting it is an informed
 * decision: the settings slots pinned to it (each a link to the section that
 * owns it), the sessions bound to it, and whether it is the account unpinned
 * work currently runs on.
 */
function CredentialProfileUsageBlock({
  profile,
  onOpenSection,
}: {
  profile: CredentialProfileSummary;
  onOpenSection?: ((section: SectionId) => void) | undefined;
}) {
  const usage = profile.usage;
  if (!usage) return null;
  const { pinnedSlots, boundSessionCount } = usage;
  if (pinnedSlots.length === 0 && boundSessionCount === 0) return null;
  return (
    <Item variant="muted" className="mt-2">
      <ItemContent>
        <p className="font-medium text-foreground">Used by</p>
        {boundSessionCount > 0 ? (
          <p className="mt-1">
            {boundSessionCount} bound{" "}
            {boundSessionCount === 1 ? "session" : "sessions"}
            {isSubscriptionAccountKind(profile.provider)
              ? " — they keep running on it even when disabled"
              : " — they stop while it is disabled"}
          </p>
        ) : null}
        {pinnedSlots.length > 0 ? (
          <div className="mt-1 flex flex-wrap items-center gap-1">
            <span>Pinned by:</span>
            {pinnedSlots.map((slot) => (
              <Button
                key={slot.key}
                variant="outline"
                size="xs"
                onClick={() => onOpenSection?.(slot.section as SectionId)}
              >
                {slot.label}
              </Button>
            ))}
          </div>
        ) : null}
      </ItemContent>
    </Item>
  );
}

/**
 * An endpoint account's own fields: where it is, its write-only key, how it
 * takes thinking control, and the models its last discovery found. Saving
 * stores the endpoint and discovers its models in one step.
 */
function EndpointFields({
  profile,
  endpoint,
  status,
  onSaved,
}: {
  profile: CredentialProfileSummary;
  endpoint: OpenAiCompatibleEndpointSummary;
  status: OpenAiCompatibleConnectionStatus | null;
  onSaved: (status: OpenAiCompatibleConnectionStatus) => void;
}) {
  const [baseUrl, setBaseUrl] = useState(endpoint.baseUrl);
  const [thinkingFormat, setThinkingFormat] = useState(endpoint.thinkingFormat);
  const [apiKey, setApiKey] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setBaseUrl(endpoint.baseUrl);
    setThinkingFormat(endpoint.thinkingFormat);
  }, [endpoint.baseUrl, endpoint.thinkingFormat]);
  const save = (patch: { apiKey?: string; clearApiKey?: boolean }) => {
    const normalizedBaseUrl = normalizeOpenAiCompatibleBaseUrl(baseUrl);
    if (normalizedBaseUrl !== endpoint.baseUrl) {
      const validationError = openAiCompatibleBaseUrlError(normalizedBaseUrl);
      if (validationError) {
        setError(validationError);
        return;
      }
    }
    // Only the server can compare a re-entered key with its stored secret.
    // It validates changed keys and returns a fixed, key-free error here.
    setSaving(true);
    setError(null);
    void saveCredentialProfileEndpoint(profile.id, {
      baseUrl,
      thinkingFormat,
      ...patch,
    })
      .then(() => testCredentialProfileEndpoint(profile.id))
      .then(({ status: next }) => {
        setApiKey("");
        onSaved(next);
      })
      .catch((err: unknown) =>
        setError(err instanceof Error ? err.message : String(err)),
      )
      .finally(() => setSaving(false));
  };
  const models = endpoint.models;
  return (
    <div className="mt-3 space-y-3">
      <Field label="Base URL">
        <Input
          value={baseUrl}
          aria-label={`Base URL: ${profile.name}`}
          onChange={(e) => setBaseUrl(e.target.value)}
          placeholder="https://llm.example.net/v1"
        />
        <FieldDescription>
          Moving to another host clears the saved API key.
        </FieldDescription>
      </Field>
      <SecretField
        label="API key (optional)"
        configured={endpoint.apiKeyConfigured}
        value={apiKey}
        onChange={setApiKey}
      />
      <Field label="Thinking control">
        <NativeSelect
          value={thinkingFormat}
          aria-label={`Thinking control: ${profile.name}`}
          onChange={(e) =>
            setThinkingFormat(e.target.value as OpenAiCompatibleThinkingFormat)
          }
          className="w-full"
        >
          {OPENAI_COMPATIBLE_THINKING_FORMATS.map((format) => (
            <option key={format} value={format}>
              {format === "none" ? "None: models do not reason" : format}
            </option>
          ))}
        </NativeSelect>
        <FieldDescription>
          How the server takes a thinking level. With one set, every model of
          this endpoint offers thinking levels.
        </FieldDescription>
      </Field>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          busy={saving}
          disabled={!baseUrl.trim()}
          onClick={() => save(apiKey.trim() ? { apiKey } : {})}
        >
          Save and discover models
        </Button>
        {endpoint.apiKeyConfigured ? (
          <Button
            variant="outline"
            disabled={saving}
            onClick={() => save({ clearApiKey: true })}
          >
            Remove key
          </Button>
        ) : null}
      </div>
      {error ? <ErrorNote message={error} /> : null}
      <IntegrationStatusBanner status={status} />
      <div>
        <p className="text-sm font-medium text-foreground">Models</p>
        {models.length > 0 ? (
          <ul className="mt-1 space-y-1">
            {models.map((model) => (
              <li
                key={model.id}
                className="flex items-baseline justify-between gap-3 text-sm"
              >
                <span className="min-w-0 truncate text-foreground">
                  {model.name}
                </span>
                <span className="shrink-0 text-xs text-muted-foreground">
                  {model.reasoning ? "reasoning, " : ""}
                  {model.contextWindow.toLocaleString()} context
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="mt-1 text-sm text-muted-foreground">
            None yet. Save the endpoint, or run Test, to discover its models.
          </p>
        )}
      </div>
    </div>
  );
}

/**
 * How much of an account's usage window Automatic may spend before it prefers
 * another account. One setting for every provider, shown under Models next to
 * the model list Automatic chooses from.
 */
function AccountRoutingCard({ settings, onWrite }: SectionProps) {
  const routing = settings.accountRouting;
  const field = (
    key: "fiveHourUsedThreshold" | "weeklyUsedThreshold",
    label: string,
  ) => {
    const { min, max } = settingBounds(`accountRouting.${key}`);
    return (
      <Field label={label} settingPath={`accountRouting.${key}`}>
        <Input
          type="number"
          min={min}
          max={max}
          value={routing[key]}
          onChange={(event) => {
            const parsed = Number(event.target.value);
            if (!Number.isFinite(parsed)) return;
            onWrite([
              {
                path: `accountRouting.${key}`,
                value: Math.min(max, Math.max(min, Math.floor(parsed))),
              },
            ]);
          }}
        />
      </Field>
    );
  };
  return (
    <div className="mx-auto max-w-2xl px-6 pb-6">
      <SettingsCard>
        <div>
          <h3 className="text-sm font-semibold">Automatic account choice</h3>
          <p className="mt-1 text-sm text-muted-foreground">
            Automatic prefers other accounts once one has used this much of a
            usage window.
          </p>
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          {field("fiveHourUsedThreshold", "5-hour window used below")}
          {field("weeklyUsedThreshold", "Weekly window used below")}
        </div>
      </SettingsCard>
    </div>
  );
}

function CredentialProfilesSection({
  provider,
  onOpenSection,
}: {
  provider: CredentialProfileProvider;
  onOpenSection?: ((section: SectionId) => void) | undefined;
}) {
  const dialogs = useDialogs();
  const [profiles, setProfiles] = useState<CredentialProfileSummary[]>([]);
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  // The login dialog's account (Claude or OpenAI), while it is open.
  const [loginProfile, setLoginProfile] =
    useState<CredentialProfileSummary | null>(null);
  // Endpoint accounts: the last Test answer per account, and those testing.
  const [endpointStatus, setEndpointStatus] = useState<
    Record<string, OpenAiCompatibleConnectionStatus | null>
  >({});
  const [testing, setTesting] = useState<ReadonlySet<string>>(new Set());
  // Login accounts: those clearing an unfinished login, and why a Clear failed.
  const [clearing, setClearing] = useState<ReadonlySet<string>>(new Set());
  const [clearErrors, setClearErrors] = useState<Record<string, string>>({});
  const [metadataErrors, setMetadataErrors] = useState<Record<string, string>>(
    {},
  );
  const profileReads = useRef({ generation: 0 });
  const refresh = async () => {
    const reads = profileReads.current;
    const read = ++reads.generation;
    try {
      const listed = await fetchCredentialProfiles({ includeUsage: true });
      if (read !== reads.generation) return;
      setProfiles(listed);
      window.dispatchEvent(new Event("credentialProfilesChanged"));
      setError(null);
    } catch (err) {
      if (read === reads.generation)
        setError(err instanceof Error ? err.message : String(err));
    }
  };
  const editMetadata = async (id: string, write: () => Promise<unknown>) => {
    setMetadataErrors(({ [id]: _, ...rest }) => rest);
    try {
      await write();
    } catch (err) {
      setMetadataErrors((all) => ({
        ...all,
        [id]: err instanceof Error ? err.message : String(err),
      }));
    }
    // A nonconfirmed write can still change the gateway's registry. Re-read
    // after either outcome, but keep the write's error on its account card.
    await refresh();
  };
  useEffect(() => {
    const reads = profileReads.current;
    void refresh();
    // useAssistant relays the server's card invalidation. Do not listen to
    // credentialProfilesChanged here: refresh itself sends that to pickers.
    const accountCardsChanged = () => void refresh();
    window.addEventListener("accountHealthChanged", accountCardsChanged);
    return () => {
      reads.generation++;
      window.removeEventListener("accountHealthChanged", accountCardsChanged);
    };
  }, []);
  const providerProfiles = credentialProfilesForProvider(profiles, provider);
  useEffect(() => {
    if (
      !profiles.some(
        (profile) =>
          profile.provider === provider && profile.status === "connecting",
      )
    )
      return;
    const timer = window.setInterval(() => void refresh(), 2500);
    return () => window.clearInterval(timer);
  }, [profiles, provider]);
  const add = async () => {
    try {
      const created = await createCredentialProfile(name, provider);
      setName("");
      // A login account is added to sign it in: its login dialog opens.
      if (ACCOUNT_KINDS[created.provider].credential === "login")
        setLoginProfile(created);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };
  const kind = ACCOUNT_KINDS[provider];
  const providerLabel = kind.label;
  const endpoints = kind.credential === "endpoint";
  // A login account is a "profile" here; an endpoint account is an endpoint.
  const noun = endpoints ? "endpoint" : `${providerLabel} profile`;
  const title = endpoints ? "Endpoints" : `${providerLabel} profiles`;
  return (
    <>
      <div className="mx-auto max-w-2xl px-6 pb-6">
        <SettingsCard>
          <div className="flex items-center justify-between gap-3">
            <div>
              <h3 className="text-sm font-semibold">{title}</h3>
              <p className="mt-1 text-sm text-muted-foreground">
                {endpoints
                  ? "In client mode, the gateway holds each endpoint's URL and key. Otherwise, they stay in a private file under PA data."
                  : "Profiles are isolated under PA data. Tokens never enter the browser or app settings."}
              </p>
            </div>
            <IconButton
              label={`Refresh ${title.toLowerCase()}`}
              onClick={() => void refresh()}
              title={`Refresh ${title.toLowerCase()}`}
            >
              <RefreshCw />
            </IconButton>
          </div>
          <div className="mt-4 flex flex-wrap gap-2">
            <Input
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder={endpoints ? "Endpoint name" : `${noun} name`}
              aria-label={endpoints ? "Endpoint name" : `${noun} name`}
              className="flex-1"
            />
            <Button onClick={() => void add()} disabled={!name.trim()}>
              Add {noun}
            </Button>
          </div>
          {error ? (
            <ErrorNote
              className="mt-3"
              message={error}
              onRetry={() => void refresh()}
            />
          ) : null}
          <div className="mt-4 space-y-2">
            {providerProfiles.map((profile) => {
              const protectedProfile =
                profile.id === "default" || profile.id === "claude-default";
              const connection = endpoints
                ? { label: "Test", disabled: !profile.endpoint?.baseUrl }
                : {
                    label:
                      profile.status === "connecting"
                        ? "Continue login"
                        : profile.status === "ready"
                          ? "Reconnect"
                          : "Connect",
                    disabled: false,
                  };
              const fail = (err: unknown) =>
                setError(err instanceof Error ? err.message : String(err));
              const test = () => {
                setTesting((ids) => new Set(ids).add(profile.id));
                void testCredentialProfileEndpoint(profile.id)
                  .then(({ status }) =>
                    setEndpointStatus((all) => ({
                      ...all,
                      [profile.id]: status,
                    })),
                  )
                  .then(refresh)
                  .catch(fail)
                  .finally(() =>
                    setTesting((ids) => {
                      const next = new Set(ids);
                      next.delete(profile.id);
                      return next;
                    }),
                  );
              };
              const clearLogin = () => {
                const failClear = (err: unknown) =>
                  setClearErrors((all) => ({
                    ...all,
                    [profile.id]:
                      err instanceof Error ? err.message : String(err),
                  }));
                setClearErrors(({ [profile.id]: _, ...rest }) => rest);
                setClearing((ids) => new Set(ids).add(profile.id));
                void clearUnfinishedProfileLogin(profile.id)
                  .then(refresh)
                  .catch(failClear)
                  .finally(() =>
                    setClearing((ids) => {
                      const next = new Set(ids);
                      next.delete(profile.id);
                      return next;
                    }),
                  );
              };
              // The dialogs settle before the write, and editMetadata
              // handles both the write and refresh outcomes.
              const toggle = async () => {
                // Enabling is always safe; disabling reroutes work, so it is
                // confirmed with exactly what moves and what keeps running.
                if (profile.enabled) {
                  const impact = disableAccountImpact(profile);
                  const confirmed = await dialogs.confirm({
                    title: `Disable “${profile.name}”?`,
                    body: impact.length ? (
                      <>
                        {impact.map((line) => (
                          <p key={line}>{line}</p>
                        ))}
                      </>
                    ) : undefined,
                    confirmLabel: "Disable",
                  });
                  if (!confirmed) return;
                }
                await editMetadata(profile.id, () =>
                  setCredentialProfileEnabled(profile.id, !profile.enabled),
                );
              };
              const rename = async () => {
                const next = await dialogs.promptText({
                  title: "Rename credential profile",
                  label: "Profile name",
                  defaultValue: profile.name,
                });
                if (next)
                  await editMetadata(profile.id, () =>
                    renameCredentialProfile(profile.id, next),
                  );
              };
              const remove = async () => {
                const pinned = profile.usage?.pinnedSlots ?? [];
                const confirmed = await dialogs.confirm({
                  title: `Delete credential profile “${profile.name}”?`,
                  body: pinned.length
                    ? endpoints
                      ? `${pinned.length} settings ${pinned.length === 1 ? "slot needs" : "slots need"} a new model after deletion: ${pinned.map((slot) => slot.label).join(", ")}. These models cannot automatically move to another account.`
                      : `${pinned.length} settings ${pinned.length === 1 ? "slot returns" : "slots return"} to the automatic account: ${pinned.map((slot) => slot.label).join(", ")}.`
                    : undefined,
                  confirmLabel: "Delete",
                  danger: true,
                });
                if (confirmed)
                  void deleteCredentialProfile(profile.id)
                    .then(refresh)
                    .catch(fail);
              };
              return (
                <CredentialProfileCard
                  key={profile.id}
                  profile={profile}
                  providerLabel={providerLabel}
                  connectionLabel={connection.label}
                  connectionDisabled={connection.disabled}
                  connectionBusy={
                    testing.has(profile.id) || clearing.has(profile.id)
                  }
                  onToggle={() => void toggle()}
                  onToggleEnterprise={(enterprise) =>
                    void setCredentialProfileEnterprise(profile.id, enterprise)
                      .then(refresh)
                      .catch(fail)
                  }
                  onPriority={(priority) =>
                    void setCredentialProfilePriority(profile.id, priority)
                      .then(refresh)
                      .catch(fail)
                  }
                  onOpenSection={onOpenSection}
                  onClearLogin={clearLogin}
                  loginClearError={clearErrors[profile.id]}
                  metadataError={metadataErrors[profile.id]}
                  onConnect={() => {
                    if (endpoints) test();
                    else setLoginProfile(profile);
                  }}
                  {...(!protectedProfile
                    ? {
                        onRename: () => void rename(),
                        onDelete: () => void remove(),
                      }
                    : {})}
                >
                  {endpoints && profile.endpoint ? (
                    <EndpointFields
                      profile={profile}
                      endpoint={profile.endpoint}
                      status={endpointStatus[profile.id] ?? null}
                      onSaved={(status) => {
                        setEndpointStatus((all) => ({
                          ...all,
                          [profile.id]: status,
                        }));
                        void refresh();
                      }}
                    />
                  ) : null}
                </CredentialProfileCard>
              );
            })}
          </div>
        </SettingsCard>
      </div>
      {loginProfile ? (
        <AccountLoginDialog
          profile={loginProfile}
          onFinished={() => void refresh()}
          onClose={() => {
            setLoginProfile(null);
            void refresh();
          }}
        />
      ) : null}
    </>
  );
}

function ProfileSection({ settings, onWrite }: SectionProps) {
  const profile = settings.profile;
  // Drafts commit on blur, so a half-typed zone is never saved (the server
  // would normalize it to "follow the server" on every keystroke).
  const [displayName, setDisplayName] = useState(profile.displayName);
  const [timeZone, setTimeZone] = useState(profile.timeZone);
  useEffect(() => setDisplayName(profile.displayName), [profile.displayName]);
  useEffect(() => setTimeZone(profile.timeZone), [profile.timeZone]);
  const save = (patch: Partial<typeof profile>) =>
    onWrite(leafWrites("profile", patch));
  const zoneDraft = timeZone.trim();
  const zoneValid = zoneDraft === "" || isValidTimezone(zoneDraft);
  // With no zone of its own the server reports its host's zone as effective.
  const serverZone = profile.timeZone ? null : profile.effectiveTimeZone;

  return (
    <div className="mx-auto max-w-2xl px-6 py-6">
      <h2 className="text-sm font-semibold">Profile</h2>
      <p className="mt-1 text-sm text-muted-foreground">
        Who the assistant works for. The timezone decides what
        &ldquo;today&rdquo; means everywhere: Task planning, memory reminders,
        and the local times tools report.
      </p>

      <SettingsCard className="mt-6">
        <Field label="Name" settingPath="profile.displayName">
          <Input
            value={displayName}
            onChange={(e) => setDisplayName(e.target.value)}
            onBlur={() => {
              if (displayName.trim() !== profile.displayName)
                save({ displayName: displayName.trim() });
            }}
            placeholder="Your name"
          />
          <p className="mt-1 text-sm text-muted-foreground">
            Used to name you on your new comments. Left empty, you are
            &ldquo;the user&rdquo; and comments read &ldquo;You&rdquo;.
          </p>
        </Field>
        <Field label="Timezone" settingPath="profile.timeZone">
          <Input
            value={timeZone}
            onChange={(e) => setTimeZone(e.target.value)}
            onBlur={() => {
              if (!zoneValid) return;
              if (zoneDraft !== profile.timeZone) save({ timeZone: zoneDraft });
            }}
            placeholder={
              serverZone ? `Follow server (${serverZone})` : "Follow server"
            }
            aria-invalid={!zoneValid}
          />
          {zoneValid ? (
            <p className="mt-1 text-sm text-muted-foreground">
              An IANA timezone such as America/New_York. Leave it empty to
              follow the server. In effect: {profile.effectiveTimeZone}.
            </p>
          ) : (
            <FieldError>
              Not a valid IANA timezone; it is not saved until corrected.
            </FieldError>
          )}
        </Field>
      </SettingsCard>
    </div>
  );
}

function AppearanceSection({
  prefs,
  onUpdate,
  settings,
  onWrite,
}: {
  prefs: Prefs;
  onUpdate: (patch: Partial<Prefs>) => void;
  settings: AppSettings;
  onWrite: (writes: SettingsWrite[]) => void;
}) {
  const appearance = settings.appearance;
  const saveAppearance = (patch: Partial<AppSettings["appearance"]>) =>
    onWrite(leafWrites("appearance", patch));
  return (
    <div className="mx-auto max-w-2xl px-6 py-6">
      <h2 className="text-lg font-semibold">Appearance</h2>
      <p className="mt-1 text-sm text-muted-foreground">
        Adjust local interface preferences for this browser.
      </p>

      <SettingsCard className="mt-6">
        <h3 className="text-sm font-semibold text-foreground">Theme</h3>
        <p className="text-sm text-muted-foreground">
          The color theme for this browser. On a wide layout the header's
          sun/moon button flips the same preference; a phone has no app header,
          so this is the only place.
        </p>
        <Field label="Theme">
          <NativeSelect
            value={prefs.theme}
            onChange={(e) =>
              onUpdate({ theme: e.target.value as Prefs["theme"] })
            }
            className="w-full"
          >
            <option value="dark">Dark</option>
            <option value="light">Light</option>
          </NativeSelect>
        </Field>
      </SettingsCard>

      <SettingsCard className="mt-5">
        <h3 className="text-sm font-semibold text-foreground">Layout</h3>
        <p className="text-sm text-muted-foreground">
          Automatic follows the window width. Desktop keeps the header and side
          panels when you resize; Mobile uses one pane with bottom navigation.
          Saved for this browser only.
        </p>
        <Field label="Layout">
          <NativeSelect
            value={prefs.layoutMode}
            onChange={(event) =>
              onUpdate({
                layoutMode: event.target.value as Prefs["layoutMode"],
              })
            }
            className="w-full"
          >
            <option value="automatic">Automatic</option>
            <option value="desktop">Desktop</option>
            <option value="mobile">Mobile</option>
          </NativeSelect>
        </Field>
        <PreferenceToggle
          checked={prefs.headerUsage}
          onChange={(checked) => onUpdate({ headerUsage: checked })}
          label="Show usage in the header"
          description="Small meters for each subscription account's 5-hour and weekly usage in the desktop header. Hover one for details; click to open Usage."
        />
        <PreferenceToggle
          checked={prefs.headerHostMetrics}
          onChange={(checked) => onUpdate({ headerHostMetrics: checked })}
          label="Show server load in the header"
          description="CPU, memory, network and disk of the machine Pandeck runs on, in the desktop header. Hover for exact values and the last few minutes."
        />
        {prefs.headerHostMetrics ? (
          <Field label="Disk meter">
            <NativeSelect
              value={prefs.headerDiskBar}
              onChange={(event) =>
                onUpdate({
                  headerDiskBar: event.target.value as Prefs["headerDiskBar"],
                })
              }
              className="w-full"
            >
              <option value="fullest">Fullest disk</option>
              <option value="segments">One segment per disk</option>
            </NativeSelect>
          </Field>
        ) : null}
      </SettingsCard>

      <SettingsCard className="mt-5">
        <h3 className="text-sm font-semibold text-foreground">Text size</h3>
        <p className="text-sm text-muted-foreground">
          Scale the interface typography for this browser only. Larger sizes
          affect text alone — panel widths, spacing, and icons stay the same.
          Saved locally and applied instantly.
        </p>
        <TextSizeControl
          value={prefs.textScale}
          onChange={(textScale) => onUpdate({ textScale })}
        />
      </SettingsCard>

      {import.meta.env.DEV ? (
        <SettingsCard className="mt-5">
          <h3 className="text-sm font-semibold text-foreground">
            Developer tools
          </h3>
          <p className="text-sm text-muted-foreground">
            Shown only in dev builds. Saved for this browser only.
          </p>
          <PreferenceToggle
            checked={prefs.perfHudHotkey}
            onChange={(checked) => onUpdate({ perfHudHotkey: checked })}
            label="Performance overlay shortcut"
            description="Ctrl/Cmd+Shift+P shows or hides the performance overlay (socket traffic, render counts, session load timings). Turn this off to disable the overlay and leave the shortcut to the browser."
          />
        </SettingsCard>
      ) : null}

      <SettingsCard className="mt-5">
        <h3 className="text-sm font-semibold text-foreground">
          Navigation bar order
        </h3>
        <p className="text-sm text-muted-foreground">
          Order the sidebar's bottom navigation bar — the sections and the
          app-level actions (New Session, the Personal Assistant, Usage) share
          it. It shows as many entries as fit at its current width and folds the
          rest into the “More” menu, so whatever you put first is what stays one
          tap away. Saved locally for this browser.
        </p>
        <NavOrderControl
          order={prefs.navSlots}
          sidebarWidth={prefs.sidebarWidth}
          onChange={(navSlots) => onUpdate({ navSlots })}
        />
      </SettingsCard>

      <SettingsCard className="mt-5">
        <div className="space-y-3">
          <h3 className="text-sm font-semibold text-foreground">
            Panel animations
          </h3>
          <p className="text-sm text-muted-foreground">
            Slide side panels in quickly when they open. These settings are
            separate so the navigation sidebar and the object panel can be tuned
            independently.
          </p>
          <PreferenceToggle
            checked={prefs.animateLeftSidebar}
            onChange={(checked) => onUpdate({ animateLeftSidebar: checked })}
            label="Animate left sidebar"
            description="Slide the Sessions sidebar in from the left."
          />
          <PreferenceToggle
            checked={prefs.animateRightDrawer}
            onChange={(checked) => onUpdate({ animateRightDrawer: checked })}
            label="Animate object panel"
            description="Slide the Details panel in from the right, and expand the object dock on a phone."
          />
          <PreferenceToggle
            checked={prefs.animateListChanges}
            onChange={(checked) => onUpdate({ animateListChanges: checked })}
            label="Animate list changes"
            description="In the Sessions inbox: slide a settled card out to the left before the rows below it close the gap, and let a card that changes place travel there instead of jumping."
          />
        </div>
      </SettingsCard>

      <SettingsCard className="mt-5">
        <div className="space-y-3">
          <h3 className="text-sm font-semibold text-foreground">
            Chat transcript
          </h3>
          <p className="text-sm text-muted-foreground">
            Make turn boundaries and token/cost usage visible in the chat. These
            are display-only and shared across your browsers; they never change
            prompts or the stored conversation.
          </p>
          <PreferenceToggle
            settingPath="appearance.separatorBeforeFinalResponse"
            checked={appearance.separatorBeforeFinalResponse}
            onChange={(checked) =>
              saveAppearance({ separatorBeforeFinalResponse: checked })
            }
            label="Separator before the final response"
            description="Draw a rule where the tool loop ends and the final answer begins (only on turns that used tools)."
          />
          <PreferenceToggle
            settingPath="appearance.separatorAtTurnEnd"
            checked={appearance.separatorAtTurnEnd}
            onChange={(checked) =>
              saveAppearance({ separatorAtTurnEnd: checked })
            }
            label="Separator at turn end"
            description="Draw a rule after each completed turn, marking the boundary between turns."
          />
          <PreferenceToggle
            settingPath="appearance.turnStatsRow"
            checked={appearance.turnStatsRow}
            onChange={(checked) => saveAppearance({ turnStatsRow: checked })}
            label="Turn & session stats row"
            description="Show a muted row with per-turn and session token/cost usage plus context-window occupancy. Expand it for the full breakdown."
          />
          <div
            className={
              appearance.turnStatsRow ? "" : "pointer-events-none opacity-50"
            }
          >
            <PreferenceToggle
              settingPath="appearance.turnStatsPerRequest"
              checked={
                appearance.turnStatsPerRequest && appearance.turnStatsRow
              }
              onChange={(checked) =>
                saveAppearance({ turnStatsPerRequest: checked })
              }
              label="Provider-run breakdown"
              description="When you expand a turn's stats, also list each completed provider run. A run may contain multiple internal model requests in a tool loop."
            />
          </div>
        </div>
      </SettingsCard>
    </div>
  );
}

/**
 * Reorderable list of the primary-nav sections, with a live fold marker showing
 * where the current bar width cuts off. Up/down buttons rather than
 * drag-and-drop: the list is short, and buttons work identically on touch and
 * with a keyboard.
 */
function NavOrderControl({
  order,
  sidebarWidth,
  onChange,
}: {
  order: NavSlot[];
  sidebarWidth: number;
  onChange: (next: NavSlot[]) => void;
}) {
  const mobile = useMobileLayout();
  // On mobile the sidebar is a full-screen overlay, so the bar spans the viewport.
  const barWidth = mobile ? viewportWidth() : sidebarWidth;
  // The active section always occupies the label pill, so previewing with the
  // first entry active yields exactly the number of controls the bar shows.
  const visibleCount = planNavSlots({
    width: barWidth,
    sectionIds: order,
    activeId: order[0] ?? "sessions",
  }).visible.length;

  const move = (index: number, delta: number) => {
    const target = index + delta;
    const moved = order[index];
    const displaced = order[target];
    if (!moved || !displaced) return;
    const next = [...order];
    next[index] = displaced;
    next[target] = moved;
    onChange(next);
  };

  return (
    <div className="flex flex-col gap-1.5">
      {order.map((section, index) => (
        <div key={section} className="flex flex-col gap-1.5">
          {index === visibleCount && index > 0 ? (
            <div className="flex items-center gap-2 py-2 text-xs text-muted-foreground">
              <Separator className="flex-1" />
              <span>
                folds into “More” at the current width ({Math.round(barWidth)}
                px)
              </span>
              <Separator className="flex-1" />
            </div>
          ) : null}
          <Item variant="outline">
            <span className="flex size-5 shrink-0 items-center justify-center text-muted-foreground">
              {PRIMARY_NAV_SLOTS[section].icon}
            </span>
            <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
              {PRIMARY_NAV_SLOTS[section].label}
            </span>
            <IconButton
              label={`Move ${PRIMARY_NAV_SLOTS[section].label} up`}
              title="Move up"
              onClick={() => move(index, -1)}
              disabled={index === 0}
            >
              <ChevronUp />
            </IconButton>
            <IconButton
              label={`Move ${PRIMARY_NAV_SLOTS[section].label} down`}
              title="Move down"
              onClick={() => move(index, 1)}
              disabled={index === order.length - 1}
            >
              <ChevronDown />
            </IconButton>
          </Item>
        </div>
      ))}
    </div>
  );
}

function PreferenceToggle({
  checked,
  onChange,
  label,
  description,
  ariaLabel,
  disabled,
  settingPath,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: string;
  description?: string;
  ariaLabel?: string;
  disabled?: boolean;
  /** The registry path this switch edits, for its gateway source. */
  settingPath?: string;
}) {
  const id = useId();
  return (
    <UiField orientation="horizontal">
      <FieldContent>
        {ariaLabel ? (
          <FieldTitle>{label}</FieldTitle>
        ) : (
          <FieldLabel htmlFor={id}>{label}</FieldLabel>
        )}
        {description && <FieldDescription>{description}</FieldDescription>}
        {settingPath && <SettingSourceAdornment paths={[settingPath]} />}
      </FieldContent>
      <Switch
        id={id}
        checked={checked}
        onCheckedChange={onChange}
        aria-label={ariaLabel}
        disabled={disabled}
      />
    </UiField>
  );
}

function PermanentAssistantSection({
  models,
  settings,
  onWrite,
}: AgentSectionProps) {
  const profile = settings.permanentAssistant;
  const [workingDirectory, setWorkingDirectory] = useState(
    profile.workingDirectory,
  );
  useEffect(
    () => setWorkingDirectory(profile.workingDirectory),
    [profile.workingDirectory],
  );
  const save = (patch: Partial<typeof profile>) =>
    onWrite(leafWrites("permanentAssistant", patch));
  return (
    <div className="mx-auto max-w-2xl px-6 py-6">
      <h2 className="text-sm font-semibold">Permanent Personal Assistant</h2>
      <p className="mt-1 text-sm text-muted-foreground">
        This identity and model power one durable conversation shared by the web
        app and private Slack messages. Messages are processed in arrival order.
      </p>
      <SettingsCard className="mt-6">
        <Field label="Name" settingPath="permanentAssistant.name">
          <Input
            value={profile.name}
            onChange={(event) => save({ name: event.target.value })}
            maxLength={80}
          />
        </Field>
        <AgentModelFields
          settingSlot="permanentAssistant"
          models={models}
          provider={profile.provider}
          modelId={profile.modelId}
          thinkingLevel={profile.thinkingLevel}
          credentialProfileId={profile.credentialProfileId}
          modelLabel="Assistant model"
          onChange={(change) =>
            onWrite(modelSlotWrites("permanentAssistant", change))
          }
        />
        <Field
          label="Working directory"
          settingPath="permanentAssistant.workingDirectory"
        >
          <Input
            aria-label="Personal Assistant working directory"
            value={workingDirectory}
            placeholder={profile.defaultWorkingDirectory}
            onChange={(event) => setWorkingDirectory(event.target.value)}
            onBlur={() => {
              if (workingDirectory !== profile.workingDirectory)
                save({ workingDirectory });
            }}
          />
          <FieldDescription>
            An existing absolute directory for shell commands and files. Leave
            empty to use {profile.defaultWorkingDirectory}. Change this in
            Settings, not through agent settings tools.
          </FieldDescription>
        </Field>
        <Field
          label="Additional instructions"
          settingPath="permanentAssistant.additionalInstructions"
        >
          <Textarea
            value={profile.additionalInstructions}
            onChange={(event) =>
              save({ additionalInstructions: event.target.value })
            }
            rows={7}
            placeholder="Optional preferences, communication style, or durable role instructions…"
          />
          <FieldDescription>
            Added to the standard Personal Assistant instructions for both pi
            and Claude SDK. Do not enter credentials or secrets.
          </FieldDescription>
        </Field>
        <FieldDescription>
          Changing this profile, including the working directory, starts a new
          permanent conversation the next time you open the Personal Assistant.
          The previous conversation stays on disk and remains reachable by its
          session link.
        </FieldDescription>
      </SettingsCard>
    </div>
  );
}

function SessionNamingSection({
  models,
  settings,
  onWrite,
}: AgentSectionProps) {
  const naming = settings.sessionNaming;

  const save = (patch: Partial<typeof naming>) =>
    onWrite(leafWrites("sessionNaming", patch));

  return (
    <div className="mx-auto max-w-2xl px-6 py-6">
      <h2 className="text-sm font-semibold">Session naming</h2>
      <p className="mt-1 text-sm text-muted-foreground">
        After the first prompt, a dedicated no-tool agent asynchronously
        replaces the temporary first-prompt title with a concise session name.
        It only receives that initial user prompt.
      </p>
      <p className="mt-2 text-sm text-muted-foreground">
        Recommendation:{" "}
        <span className="text-foreground">GitHub Copilot / GPT-4.1</span> with
        <span className="text-foreground"> Thinking off</span>. It is
        non-reasoning, fast, and more than capable of producing short titles.
      </p>

      <SettingsCard className="mt-6">
        <PreferenceToggle
          settingPath="sessionNaming.enabled"
          label="Automatically name sessions after the first prompt"
          checked={naming.enabled}
          onChange={(enabled) => save({ enabled })}
        />

        <AgentModelFields
          settingSlot="sessionNaming"
          models={models}
          provider={naming.provider}
          modelId={naming.modelId}
          thinkingLevel={naming.thinkingLevel}
          credentialProfileId={naming.credentialProfileId}
          modelLabel="Naming model"
          onChange={(change) =>
            onWrite(modelSlotWrites("sessionNaming", change))
          }
        />

        {models.length === 0 && <NoModelsNote />}
      </SettingsCard>
    </div>
  );
}

function CommitAgentSection({ models, settings, onWrite }: AgentSectionProps) {
  const commitAgent = settings.commitAgent;

  return (
    <div className="mx-auto max-w-2xl px-6 py-6">
      <h2 className="text-sm font-semibold">Commit agent</h2>
      <p className="mt-1 text-sm text-muted-foreground">
        The coding-session{" "}
        <span className="font-mono text-foreground">/commit</span> command uses
        a dedicated no-tool agent to review the diff for safety and return a
        structured commit message decision.
      </p>
      <p className="mt-2 text-sm text-muted-foreground">
        Recommendation:{" "}
        <span className="text-foreground">GitHub Copilot / GPT-4.1</span> with
        <span className="text-foreground"> Thinking off</span>. It is fast and
        sufficient for concise commit messages.
      </p>

      <SettingsCard className="mt-6">
        <AgentModelFields
          settingSlot="commitAgent"
          models={models}
          provider={commitAgent.provider}
          modelId={commitAgent.modelId}
          thinkingLevel={commitAgent.thinkingLevel}
          credentialProfileId={commitAgent.credentialProfileId}
          modelLabel="Commit model"
          onChange={(change) => onWrite(modelSlotWrites("commitAgent", change))}
        />

        <FieldDescription>
          The commit agent returns JSON with either{" "}
          <span className="font-mono">commit</span> or{" "}
          <span className="font-mono">block</span>. The caller blocks unsafe
          commits unless the user explicitly uses{" "}
          <span className="font-mono">--force</span>.
        </FieldDescription>

        {models.length === 0 && <NoModelsNote />}
      </SettingsCard>
    </div>
  );
}

function PrAgentSection({ models, settings, onWrite }: AgentSectionProps) {
  const prAgent = settings.prAgent;

  return (
    <div className="mx-auto max-w-2xl px-6 py-6">
      <h2 className="text-sm font-semibold">Pull request agent</h2>
      <p className="mt-1 text-sm text-muted-foreground">
        The coding-session{" "}
        <span className="font-mono text-foreground">/pr</span> command uses a
        dedicated no-tool agent to draft a structured pull request title and
        body after committing and pushing the branch.
      </p>
      <p className="mt-2 text-sm text-muted-foreground">
        By default this uses the same fast model profile as the commit agent.
      </p>

      <SettingsCard className="mt-6">
        <AgentModelFields
          settingSlot="prAgent"
          models={models}
          provider={prAgent.provider}
          modelId={prAgent.modelId}
          thinkingLevel={prAgent.thinkingLevel}
          credentialProfileId={prAgent.credentialProfileId}
          modelLabel="Pull request model"
          onChange={(change) => onWrite(modelSlotWrites("prAgent", change))}
        />

        {models.length === 0 && <NoModelsNote />}
      </SettingsCard>

      <PullRequestReviewDefaults
        models={models}
        settings={settings}
        onWrite={onWrite}
      />
    </div>
  );
}

/**
 * Start review's saved defaults (`docs/pull-requests.md`, "Start review"):
 * the review session's runtime, persona and prompt, chosen once. Until they
 * are saved, Start review opens the review draft instead, which is where a
 * runtime is chosen at all.
 */
function PullRequestReviewDefaults({
  models,
  settings,
  onWrite,
}: AgentSectionProps) {
  const review = settings.pullRequestReview;
  const save = (patch: Partial<typeof review>) =>
    onWrite(leafWrites("pullRequestReview", patch));
  const runnable =
    review.provider.trim() !== "" && review.modelId.trim() !== "";
  return (
    <>
      <h2 className="mt-8 text-sm font-semibold">Start review</h2>
      <p className="mt-1 text-sm text-muted-foreground">
        Start review on a pull request prepares its checkout and starts a review
        session there in the background, with the choices below. Customize…
        opens the review draft instead, to choose for one review.
      </p>
      <SettingsCard className="mt-6">
        <PreferenceToggle
          settingPath="pullRequestReview.defaultsSaved"
          label="Start review uses these defaults"
          description={
            runnable
              ? "While off, Start review opens the review draft."
              : "Choose a review model first. Until then Start review opens the review draft."
          }
          checked={review.defaultsSaved && runnable}
          disabled={!runnable}
          onChange={(defaultsSaved) => save({ defaultsSaved })}
        />
        <AgentModelFields
          settingSlot="pullRequestReview"
          models={models}
          provider={review.provider}
          modelId={review.modelId}
          thinkingLevel={review.thinkingLevel}
          credentialProfileId={review.credentialProfileId}
          modelLabel="Review model"
          // A session start refuses an unusable account rather than moving
          // to another, as the review draft does.
          accountFallback={false}
          allowAutomatic
          onChange={(change) =>
            onWrite(modelSlotWrites("pullRequestReview", change))
          }
        />
        <Field label="Persona" settingPath="pullRequestReview.agentType">
          <NativeSelect
            value={review.agentType}
            onChange={(event) =>
              save({
                agentType: event.target.value as typeof review.agentType,
              })
            }
            className="w-full"
          >
            {Object.entries(REVIEW_PERSONA_LABELS).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </NativeSelect>
        </Field>
        <Field label="Agent" settingPath="pullRequestReview.agent">
          <Input
            value={review.agent}
            onChange={(event) => save({ agent: event.target.value })}
            placeholder="The persona's default agent"
          />
        </Field>
        <Field
          label="Review prompt"
          settingPath="pullRequestReview.promptTemplate"
        >
          <Textarea
            value={review.promptTemplate}
            onChange={(event) => save({ promptTemplate: event.target.value })}
            rows={6}
            maxLength={PULL_REQUEST_REVIEW_PROMPT_TEMPLATE_MAX_CHARS}
            placeholder={DEFAULT_PULL_REQUEST_REVIEW_PROMPT_TEMPLATE}
          />
          <p className="mt-1 text-sm text-muted-foreground">
            Empty uses the built-in prompt shown. These are filled in for each
            pull request:{" "}
            {PULL_REQUEST_REVIEW_PROMPT_PLACEHOLDERS.map((name, index) => (
              <span key={name}>
                {index > 0 ? ", " : ""}
                <span className="font-mono text-foreground">{name}</span>
              </span>
            ))}
            . The review-report convention is always appended.
          </p>
        </Field>
      </SettingsCard>
    </>
  );
}

function SessionStatusSection({
  models,
  settings,
  onWrite,
}: AgentSectionProps) {
  const sessionStatus = settings.sessionStatus;

  return (
    <div className="mx-auto max-w-2xl px-6 py-6">
      <h2 className="text-sm font-semibold">Session status</h2>
      <p className="mt-1 text-sm text-muted-foreground">
        The Status panel beside a session summarizes what the session is for,
        what happened in it, and what is still open. A no-tool agent writes it
        when you refresh the panel.
      </p>
      <p className="mt-2 text-sm text-muted-foreground">
        Long sessions make a long read: a model with more thinking writes a
        better summary of them, a smaller one a faster summary.
      </p>

      <SettingsCard className="mt-6">
        <AgentModelFields
          settingSlot="sessionStatus"
          models={models}
          provider={sessionStatus.provider}
          modelId={sessionStatus.modelId}
          thinkingLevel={sessionStatus.thinkingLevel}
          credentialProfileId={sessionStatus.credentialProfileId}
          modelLabel="Status model"
          onChange={(change) =>
            onWrite(modelSlotWrites("sessionStatus", change))
          }
        />

        {models.length === 0 && <NoModelsNote />}
      </SettingsCard>
    </div>
  );
}

function WorktreesSection({ models, settings, onWrite }: AgentSectionProps) {
  const worktrees = settings.worktrees;
  const [root, setRoot] = useState(worktrees.root);
  useEffect(() => setRoot(worktrees.root), [worktrees.root]);
  const [projectsRoot, setProjectsRoot] = useState(settings.projectsRoot);
  useEffect(
    () => setProjectsRoot(settings.projectsRoot),
    [settings.projectsRoot],
  );

  const save = (patch: Partial<typeof worktrees>) =>
    onWrite(leafWrites("worktrees", patch));

  return (
    <div className="mx-auto max-w-2xl px-6 py-6">
      <h2 className="text-sm font-semibold">Worktrees</h2>
      <p className="mt-1 text-sm text-muted-foreground">
        Worktrees are spawned from a Project's main git checkout as
        <span className="font-mono text-foreground">
          {" "}
          &lt;folder&gt;-&lt;name&gt;
        </span>
        ; the name is also the branch. A Project can override the root folder on
        its detail page.
      </p>

      <SettingsCard className="mt-6">
        <Field label="Projects root folder" settingPath="projectsRoot">
          <Input
            value={projectsRoot}
            onChange={(event) => setProjectsRoot(event.target.value)}
            onBlur={() => {
              if (
                projectsRoot.trim() &&
                projectsRoot.trim() !== settings.projectsRoot
              )
                onWrite([{ path: "projectsRoot", value: projectsRoot.trim() }]);
            }}
            placeholder="~/projects"
          />
          <p className="mt-1 text-sm text-muted-foreground">
            Projects are cloned into{" "}
            <span className="font-mono">
              &lt;projects root&gt;/&lt;project id&gt;
            </span>
            , which becomes the main checkout.
          </p>
        </Field>

        <Field label="Worktree root folder" settingPath="worktrees.root">
          <Input
            value={root}
            onChange={(event) => setRoot(event.target.value)}
            onBlur={() => {
              if (root.trim() && root.trim() !== worktrees.root)
                save({ root: root.trim() });
            }}
            placeholder="~/worktrees"
          />
          <p className="mt-1 text-sm text-muted-foreground">
            New worktree folders are created under this directory.
          </p>
        </Field>

        <Field
          label="Check remotes every N minutes (0 = never)"
          settingPath="worktrees.remoteFetchMinutes"
        >
          <Input
            type="number"
            min={settingBounds("worktrees.remoteFetchMinutes").min}
            max={settingBounds("worktrees.remoteFetchMinutes").max}
            step={1}
            value={worktrees.remoteFetchMinutes}
            onChange={(event) => {
              const minutes = event.target.valueAsNumber;
              if (!Number.isFinite(minutes)) return;
              save({
                remoteFetchMinutes: Math.min(
                  settingBounds("worktrees.remoteFetchMinutes").max,
                  Math.max(
                    settingBounds("worktrees.remoteFetchMinutes").min,
                    Math.floor(minutes),
                  ),
                ),
              });
            }}
          />
          <p className="mt-1 text-sm text-muted-foreground">
            Keeps ahead and behind counts current for repositories you are
            viewing.
          </p>
        </Field>

        <Field
          label="Default merge strategy"
          settingPath="worktrees.defaultMergeStrategy"
        >
          <NativeSelect
            value={worktrees.defaultMergeStrategy}
            onChange={(event) =>
              save({
                defaultMergeStrategy: event.target
                  .value as typeof worktrees.defaultMergeStrategy,
              })
            }
            className="w-full"
          >
            {Object.entries(MERGE_STRATEGY_LABELS).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </NativeSelect>
        </Field>
      </SettingsCard>

      <SettingsCard className="mt-4">
        <p className="text-sm font-medium text-foreground">Naming agent</p>
        <p className="-mt-3 text-sm text-muted-foreground">
          Proposes worktree/branch names from the task or prompt context (no
          tools; failures fall back to a timestamp name).
        </p>
        <AgentModelFields
          settingSlot="worktrees.namingAgent"
          models={models}
          provider={worktrees.namingAgent.provider}
          modelId={worktrees.namingAgent.modelId}
          thinkingLevel={worktrees.namingAgent.thinkingLevel}
          credentialProfileId={worktrees.namingAgent.credentialProfileId}
          modelLabel="Naming model"
          onChange={(change) =>
            onWrite(modelSlotWrites("worktrees.namingAgent", change))
          }
        />
      </SettingsCard>

      <SettingsCard className="mt-4">
        <p className="text-sm font-medium text-foreground">Merge agent</p>
        <p className="-mt-3 text-sm text-muted-foreground">
          A full Workshop session spawned to resolve merge conflicts (needs
          file/shell tools — pick a capable model).
        </p>
        <AgentModelFields
          settingSlot="worktrees.mergeAgent"
          models={models}
          provider={worktrees.mergeAgent.provider}
          modelId={worktrees.mergeAgent.modelId}
          thinkingLevel={worktrees.mergeAgent.thinkingLevel}
          credentialProfileId={worktrees.mergeAgent.credentialProfileId}
          modelLabel="Merge model"
          onChange={(change) =>
            onWrite(modelSlotWrites("worktrees.mergeAgent", change))
          }
        />
      </SettingsCard>
    </div>
  );
}

function KnowledgeBaseSection({ settings, onWrite }: SectionProps) {
  const kb = settings.knowledgeBase;
  const [path, setPath] = useState(kb.path);
  useEffect(() => setPath(kb.path), [kb.path]);
  const save = (patch: Partial<typeof kb>) =>
    onWrite(leafWrites("knowledgeBase", patch));

  return (
    <div className="mx-auto max-w-2xl px-6 py-6">
      <h2 className="text-sm font-semibold">Knowledge Base</h2>
      <p className="mt-1 text-sm text-muted-foreground">
        A folder of notes and files in its own Git repository. Agents search,
        read and write it with the <code>kb_*</code> tools and commit what they
        change; you browse it under Knowledge and can edit it with any editor.
        Turned off, agents get no Knowledge Base tools and the Knowledge view is
        hidden; the folder itself is left as it is.
      </p>

      <SettingsCard className="mt-6">
        <PreferenceToggle
          settingPath="knowledgeBase.enabled"
          label="Use a Knowledge Base"
          checked={kb.enabled}
          onChange={(enabled) => save({ enabled })}
        />

        <Field label="Folder" settingPath="knowledgeBase.path">
          <Input
            value={path}
            onChange={(event) => setPath(event.target.value)}
            onBlur={() => {
              if (path.trim() !== kb.path) save({ path: path.trim() });
            }}
            placeholder="<data folder>/knowledge"
          />
          <p className="mt-1 text-sm text-muted-foreground">
            Empty uses the data folder&apos;s <code>knowledge</code> folder; a
            relative path is taken under the data folder. A folder that is not a
            Git repository yet becomes one. Nothing is ever pushed or pulled.
          </p>
          {kb.effectivePath ? (
            <p className="mt-1 text-sm text-muted-foreground">
              In use: <span className="font-mono">{kb.effectivePath}</span>
            </p>
          ) : null}
        </Field>
      </SettingsCard>
    </div>
  );
}

function PdfConversionSection({
  models,
  settings,
  onWrite,
}: AgentSectionProps) {
  const pdf = settings.pdfConversion;
  const save = (patch: Partial<typeof pdf>) =>
    onWrite(leafWrites("pdfConversion", patch));
  // Document blocks are Claude-only, so only Claude SDK models are selectable.
  const claudeModels = models.filter((m) => m.provider === CLAUDE_SDK_PROVIDER);

  const numberValue = (
    value: string,
    fallback: number,
    min: number,
    max: number,
  ) => {
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.min(max, Math.max(min, Math.floor(parsed)));
  };

  return (
    <div className="mx-auto max-w-2xl px-6 py-6">
      <h2 className="text-sm font-semibold">PDF conversion</h2>
      <p className="mt-1 text-sm text-muted-foreground">
        The <code>convert_pdf</code> tool converts born-digital PDFs to Markdown
        offline (no model, no settings). When a PDF has no text layer
        (scanned/image), it can fall back to Claude, which transcribes the pages
        as a document block. Only that fallback is configured here.
      </p>

      <SettingsCard className="mt-6">
        <PreferenceToggle
          settingPath="pdfConversion.fallbackEnabled"
          label="Enable the Claude fallback for scanned PDFs"
          checked={pdf.fallbackEnabled}
          onChange={(fallbackEnabled) => save({ fallbackEnabled })}
        />

        <AgentModelFields
          settingSlot="pdfConversion"
          models={claudeModels}
          provider={pdf.provider}
          modelId={pdf.modelId}
          thinkingLevel={pdf.thinkingLevel}
          credentialProfileId={pdf.credentialProfileId}
          modelLabel="Fallback model"
          onChange={(change) =>
            onWrite(modelSlotWrites("pdfConversion", change))
          }
        />

        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Timeout ms" settingPath="pdfConversion.timeoutMs">
            <Input
              type="number"
              min={settingBounds("pdfConversion.timeoutMs").min}
              max={settingBounds("pdfConversion.timeoutMs").max}
              value={pdf.timeoutMs}
              onChange={(e) =>
                save({
                  timeoutMs: numberValue(
                    e.target.value,
                    pdf.timeoutMs,
                    settingBounds("pdfConversion.timeoutMs").min,
                    settingBounds("pdfConversion.timeoutMs").max,
                  ),
                })
              }
            />
          </Field>
        </div>

        <FieldDescription>
          The fallback is capped at 30 pages to bound cost; larger scanned PDFs
          return their (empty) text layer with a note. Disabling it makes
          scanned PDFs return low-text only, never calling Claude.
        </FieldDescription>

        {claudeModels.length === 0 && (
          <EmptyBox>
            No Claude SDK models are available. Enable the Claude SDK
            integration to configure the fallback.
          </EmptyBox>
        )}
      </SettingsCard>
    </div>
  );
}

/**
 * Voice settings: the composer's dictation and conversation switches, then their
 * details. The dictation vocabulary editor is the substantive part: decoder-level
 * hotword biasing is unavailable for the shipped model, so domain jargon is fixed
 * by post-decode rewrites, and those are only useful if you can author them
 * confidently. Hence the live preview — it runs `applySpeechVocabulary`, the SAME
 * function the server applies, so what you see here is what dictation will do.
 */
export function VoiceSection({
  settings,
  status,
  onWrite,
}: {
  settings: AppSettings;
  status: SpeechToTextStatus | null;
  onWrite: (writes: SettingsWrite[]) => void;
}) {
  const speech = settings.speechToText;
  const save = (patch: Partial<typeof speech>) =>
    onWrite(leafWrites("speechToText", patch));
  // Conversation also needs spoken replies; switching it on turns both on.
  const conversation = settings.speechConversation;
  const synthesis = settings.speechSynthesis;
  const conversationOn = conversation.enabled && synthesis.enabled;
  const conversationUnavailable = !status
    ? undefined
    : !status.conversation?.configured
      ? (status.conversation?.reason ??
        "streaming recognition is not installed.")
      : !status.tts?.configured
        ? (status.tts?.reason ?? "speech synthesis is not installed.")
        : undefined;

  /**
   * Rows live in local draft state, NOT directly on the persisted settings. A
   * freshly added row is empty, and the server's normalizer drops rules with no
   * spoken form — so echoing persisted settings straight back into the list would
   * delete the blank row before it could be typed into, making it impossible to
   * add a rule at all. The draft is what you see and edit; only complete rules
   * are persisted. Initialised once per mount, so an external edit appears on the
   * next visit rather than yanking the row you are typing in.
   */
  const [draft, setDraft] = useState<SpeechVocabularyEntry[]>(
    () => speech.vocabulary,
  );
  // Stable keys so editing the spoken form cannot remount a row mid-keystroke.
  const rowKeysRef = useRef<string[]>(
    speech.vocabulary.map((_, i) => `row-${i}`),
  );
  const keyFor = (index: number) => rowKeysRef.current[index] ?? `row-${index}`;

  const commit = (next: SpeechVocabularyEntry[]) => {
    setDraft(next);
    save({ vocabulary: next.filter((rule) => rule.from.trim().length > 0) });
  };
  const addRule = () => {
    rowKeysRef.current = [
      ...rowKeysRef.current,
      `row-${Date.now()}-${draft.length}`,
    ];
    // No save yet: an empty rule is not persistable, and would be dropped anyway.
    setDraft([...draft, { from: "", to: "" }]);
  };
  const updateRule = (index: number, patch: Partial<SpeechVocabularyEntry>) => {
    commit(
      draft.map((rule, i) => (i === index ? { ...rule, ...patch } : rule)),
    );
  };
  const removeRule = (index: number) => {
    rowKeysRef.current = rowKeysRef.current.filter((_, i) => i !== index);
    commit(draft.filter((_, i) => i !== index));
  };

  const [sample, setSample] = useState("");
  // Preview against the DRAFT so a rule can be tested while it is being typed.
  const preview = applySpeechVocabulary(sample, draft);

  // Read once on mount: the composer is not rendered on this route, so no new
  // dictation can arrive while the section is open.
  const [recent, setRecent] = useState<RecentTranscript[]>(() =>
    recentTranscripts(),
  );
  const sampleRef = useRef<HTMLInputElement>(null);
  const applyAsSample = (text: string) => {
    setSample(text);
    requestAnimationFrame(() =>
      sampleRef.current?.focus({ preventScroll: true }),
    );
  };
  const previewChanged = Boolean(sample.trim()) && preview !== sample;

  const models = status?.availableModelIds ?? [];

  return (
    <div className="mx-auto max-w-2xl px-6 py-6">
      <h2 className="text-sm font-semibold">Voice</h2>
      <p className="mt-1 text-sm text-muted-foreground">
        Speech is recognized and synthesized on this machine; no audio goes to
        an external service. A composer button shows only when it is switched on
        here and this server can run it.
      </p>

      <SettingsCard className="mt-6">
        <PreferenceToggle
          settingPath="speechToText.enabled"
          checked={speech.enabled}
          onChange={(enabled) => save({ enabled })}
          label="Dictation"
          description={
            status?.configured === false
              ? `Not available on this server: ${status.reason ?? "no recognition model is installed."}`
              : "The mic button. Tap to start, tap to stop; the transcript lands in the draft and is never sent for you."
          }
        />
        <PreferenceToggle
          settingPath="speechConversation.enabled"
          checked={conversationOn}
          onChange={(enabled) =>
            onWrite([
              { path: "speechConversation.enabled", value: enabled },
              // Conversation replies are spoken, so turning it on turns
              // speech on too; turning it off leaves speech as it is.
              ...(enabled
                ? [{ path: "speechSynthesis.enabled", value: true }]
                : []),
            ])
          }
          label="Conversation"
          description={
            conversationUnavailable
              ? `Not available on this server: ${conversationUnavailable}`
              : "Hands-free talking: the mic stays open, a pause sends your words and replies are read aloud."
          }
        />
      </SettingsCard>

      <h3 className="mt-8 text-sm font-semibold">Dictation</h3>
      <SettingsCard className="mt-3">
        {status?.configured ? (
          <p className="text-sm text-muted-foreground">
            Using <span className="text-foreground">{status.modelId}</span>. The
            recognizer starts on first use (about two seconds to load) and
            releases its memory after an idle period.
          </p>
        ) : (
          <p className="text-sm text-muted-foreground">
            {status?.reason ?? "Dictation is not available on this server."}
          </p>
        )}
        {models.length > 1 && (
          <Field label="Model" settingPath="speechToText.modelId">
            <NativeSelect
              value={speech.modelId || models[0]}
              onChange={(e) => save({ modelId: e.target.value })}
              className="w-full"
            >
              {models.map((id) => (
                <option key={id} value={id}>
                  {id}
                </option>
              ))}
            </NativeSelect>
            <p className="text-sm text-muted-foreground">
              Switching takes effect on the next dictation; the previous model
              is released.
            </p>
          </Field>
        )}
      </SettingsCard>

      <SettingsCard className="mt-5">
        <div className="mb-3 flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="text-sm font-medium">Vocabulary</div>
            <div className="mt-0.5 text-sm text-muted-foreground">
              Fix words the recognizer reliably gets wrong — names, products,
              jargon. Each rule rewrites a spoken phrase to its written form
              after transcription. Matching is whole-word and ignores case; the
              written form is inserted exactly as typed.
            </div>
            <div className="mt-2">
              <SettingSourceAdornment paths={["speechToText.vocabulary"]} />
            </div>
          </div>
          <Button variant="outline" size="sm" onClick={addRule}>
            <Plus />
            Add rule
          </Button>
        </div>

        {draft.length === 0 ? (
          <EmptyBox>
            No rules. Transcripts are used exactly as the model produced them.
          </EmptyBox>
        ) : (
          <div className="space-y-2">
            {draft.map((rule, index) => (
              <div key={keyFor(index)} className="flex items-end gap-2">
                <UiField className="min-w-0 flex-1">
                  <FieldLabel
                    htmlFor={`speech-from-${keyFor(index)}`}
                    className={index === 0 ? undefined : "sr-only"}
                  >
                    Heard as
                  </FieldLabel>
                  <Input
                    id={`speech-from-${keyFor(index)}`}
                    type="text"
                    value={rule.from}
                    onChange={(e) =>
                      updateRule(index, { from: e.target.value })
                    }
                    placeholder="forge joe"
                    autoCapitalize="none"
                  />
                </UiField>
                <UiField className="min-w-0 flex-1">
                  <FieldLabel
                    htmlFor={`speech-to-${keyFor(index)}`}
                    className={index === 0 ? undefined : "sr-only"}
                  >
                    Written as
                  </FieldLabel>
                  <Input
                    id={`speech-to-${keyFor(index)}`}
                    type="text"
                    value={rule.to}
                    onChange={(e) => updateRule(index, { to: e.target.value })}
                    placeholder="Forgejo"
                    autoCapitalize="none"
                  />
                </UiField>
                <IconButton
                  label="Remove rule"
                  title="Remove rule"
                  onClick={() => removeRule(index)}
                >
                  <Trash2 />
                </IconButton>
              </div>
            ))}
          </div>
        )}

        <Field label="Try it">
          <Input
            ref={sampleRef}
            type="text"
            value={sample}
            onChange={(e) => setSample(e.target.value)}
            placeholder="Paste or dictate a transcript to see your rules applied"
          />
          {sample.trim() ? (
            <Alert>
              <AlertDescription>
                {previewChanged ? preview : "No rule matched this text."}
              </AlertDescription>
            </Alert>
          ) : (
            <p className="text-sm text-muted-foreground">
              The preview runs the same rules the server applies, so a rule that
              works here works when you dictate.
            </p>
          )}
        </Field>
      </SettingsCard>

      {recent.length > 0 && (
        <SettingsCard className="mt-5">
          <div className="mb-3 flex items-start justify-between gap-3">
            <div className="min-w-0">
              <div className="text-sm font-medium">Recent dictations</div>
              <div className="mt-0.5 text-sm text-muted-foreground">
                What the recognizer actually wrote, so you can see the wording a
                rule needs to match. Tap one to load it above and check a rule
                against it. Kept in this browser only — the server stores no
                transcripts.
              </div>
            </div>
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                clearRecentTranscripts();
                setRecent([]);
              }}
            >
              <Trash2 />
              Clear
            </Button>
          </div>
          <div className="space-y-1.5">
            {recent.map((entry) => (
              <Item
                key={`${entry.at}`}
                variant="outline"
                render={
                  <button
                    type="button"
                    onClick={() => applyAsSample(entry.text)}
                    title="Load into Try it"
                  />
                }
              >
                <ItemContent>{entry.text}</ItemContent>
                <Badge variant="secondary">{transcriptAge(entry.at)}</Badge>
              </Item>
            ))}
          </div>
        </SettingsCard>
      )}

      <VoiceSettings settings={settings} status={status} onWrite={onWrite} />

      <Advanced>
        <div className="space-y-3 p-1">
          <Field
            label="Recognizer threads"
            settingPath="speechToText.numThreads"
          >
            <Input
              type="number"
              min={settingBounds("speechToText.numThreads").min}
              max={settingBounds("speechToText.numThreads").max}
              value={speech.numThreads}
              onChange={(e) => save({ numThreads: Number(e.target.value) })}
            />
            <p className="text-sm text-muted-foreground">
              More threads decode faster up to a point; measured gains flatten
              past 8 on this machine.
            </p>
          </Field>
          <Field
            label="Release memory after (seconds idle)"
            settingPath="speechToText.idleShutdownSeconds"
          >
            <Input
              type="number"
              min={settingBounds("speechToText.idleShutdownSeconds").min}
              max={settingBounds("speechToText.idleShutdownSeconds").max}
              value={speech.idleShutdownSeconds}
              onChange={(e) =>
                save({ idleShutdownSeconds: Number(e.target.value) })
              }
            />
            <p className="text-sm text-muted-foreground">
              The loaded model holds roughly 2 GB. 0 keeps it resident
              permanently, trading that memory for never paying the load again.
            </p>
          </Field>
          <Field
            label="Maximum utterance (seconds)"
            settingPath="speechToText.maxUtteranceSeconds"
          >
            <Input
              type="number"
              min={settingBounds("speechToText.maxUtteranceSeconds").min}
              max={settingBounds("speechToText.maxUtteranceSeconds").max}
              value={speech.maxUtteranceSeconds}
              onChange={(e) =>
                save({ maxUtteranceSeconds: Number(e.target.value) })
              }
            />
            <p className="text-sm text-muted-foreground">
              Recording stops automatically at this length.
            </p>
          </Field>
        </div>
      </Advanced>
    </div>
  );
}

function PromptRefinementSection({
  models,
  settings,
  onWrite,
}: AgentSectionProps) {
  const refinement = settings.promptRefinement;
  const suggestion = settings.promptSuggestion;

  return (
    <div className="mx-auto max-w-2xl px-6 py-6">
      <h2 className="text-sm font-semibold">Prompt refinement</h2>
      <p className="mt-1 text-sm text-muted-foreground">
        The composer refine button uses a dedicated no-tool agent to clean up
        dictated or rough draft prompts before they are sent. It receives the
        draft plus recent visible user/assistant context only; tool calls, tool
        results, and thinking blocks are excluded.
      </p>
      <p className="mt-2 text-sm text-muted-foreground">
        Recommendation:{" "}
        <span className="text-foreground">GitHub Copilot / GPT-4.1</span> with
        <span className="text-foreground"> Thinking off</span> or minimal. The
        task is mostly rewriting and should be fast.
      </p>

      <SettingsCard className="mt-6">
        <AgentModelFields
          settingSlot="promptRefinement"
          models={models}
          provider={refinement.provider}
          modelId={refinement.modelId}
          thinkingLevel={refinement.thinkingLevel}
          credentialProfileId={refinement.credentialProfileId}
          modelLabel="Refinement model"
          onChange={(change) =>
            onWrite(modelSlotWrites("promptRefinement", change))
          }
        />

        <FieldDescription>
          The refinement agent is instructed to preserve intent and meaning,
          avoid adding new facts or requirements, and return only the improved
          Markdown prompt.
        </FieldDescription>

        {models.length === 0 && <NoModelsNote />}
      </SettingsCard>

      <h2 className="mt-8 text-sm font-semibold">Prompt suggestions</h2>
      <p className="mt-1 text-sm text-muted-foreground">
        After a reply, an empty composer offers a likely next prompt. Tab puts
        it in the field to edit or send. A dedicated no-tool agent reads the
        last few visible messages, once per reply and only for a chat you have
        open.
      </p>
      <SettingsCard className="mt-6">
        <PreferenceToggle
          settingPath="promptSuggestion.enabled"
          label="Suggest the next prompt"
          checked={suggestion.enabled}
          onChange={(enabled) =>
            onWrite(leafWrites("promptSuggestion", { enabled }))
          }
        />
        <AgentModelFields
          settingSlot="promptSuggestion"
          models={models}
          provider={suggestion.provider}
          modelId={suggestion.modelId}
          thinkingLevel={suggestion.thinkingLevel}
          credentialProfileId={suggestion.credentialProfileId}
          modelLabel="Suggestion model"
          onChange={(change) =>
            onWrite(modelSlotWrites("promptSuggestion", change))
          }
        />
        <FieldDescription>
          When no account can run this model, the chat's own provider is used.
        </FieldDescription>
        {models.length === 0 && <NoModelsNote />}
      </SettingsCard>
    </div>
  );
}

function TaskIntakeAgentSection({
  models,
  projects,
  settings,
  onWrite,
}: {
  models: SlotModelOption[];
  projects: ProjectRecord[];
  settings: AppSettings;
  onWrite: (writes: SettingsWrite[]) => void;
}) {
  const agent = settings.taskIntakeAgent;
  const save = (patch: Partial<typeof agent>) =>
    onWrite(leafWrites("taskIntakeAgent", patch));
  const selectableProjects = projects
    .filter((project) => project.status !== "archived")
    .sort((a, b) => a.name.localeCompare(b.name));
  const selectedProjectUnavailable =
    Boolean(agent.projectId) &&
    !selectableProjects.some((project) => project.id === agent.projectId);

  return (
    <div className="mx-auto max-w-2xl px-6 py-6">
      <h2 className="text-sm font-semibold">Task intake agent</h2>
      <p className="mt-1 text-sm text-muted-foreground">
        Slack message shortcuts save a Task first, then this dedicated agent
        turns the Slack context into a concrete action. It can use enabled
        integrations for bounded, read-only research when that makes the Task
        more complete; it cannot change external systems. If context loading,
        research, or curation fails, the saved Task remains marked for retry
        when you use the shortcut again.
      </p>
      {!settings.slack.socketMode && (
        <Alert variant="warning" role="note" className="mt-4">
          <AlertDescription>
            The Slack message shortcut is off on this server: it needs Slack
            Socket Mode, which is off by default and always off with a
            credential gateway. These settings apply once Socket Mode is turned
            on.
          </AlertDescription>
        </Alert>
      )}
      <SettingsCard className="mt-6">
        <Field
          label="Automatic project"
          settingPath="taskIntakeAgent.projectId"
        >
          <NativeSelect
            value={agent.projectId}
            onChange={(event) => save({ projectId: event.target.value })}
            className="w-full"
          >
            <option value="">No automatic project</option>
            {selectedProjectUnavailable && (
              <option value={agent.projectId}>
                Unavailable project ({agent.projectId})
              </option>
            )}
            {selectableProjects.map((project) => (
              <option key={project.id} value={project.id}>
                {project.name} ({project.key})
              </option>
            ))}
          </NativeSelect>
          <p className="mt-1 text-sm text-muted-foreground">
            New Tasks created from the Slack message shortcut are linked to this
            project before the intake agent starts.
          </p>
        </Field>
        <AgentModelFields
          settingSlot="taskIntakeAgent"
          models={models}
          provider={agent.provider}
          modelId={agent.modelId}
          thinkingLevel={agent.thinkingLevel}
          credentialProfileId={agent.credentialProfileId}
          modelLabel="Task intake model"
          onChange={(change) =>
            onWrite(modelSlotWrites("taskIntakeAgent", change))
          }
        />
        <Field
          label="Additional instructions"
          settingPath="taskIntakeAgent.additionalInstructions"
        >
          <Textarea
            value={agent.additionalInstructions}
            onChange={(e) => save({ additionalInstructions: e.target.value })}
            rows={5}
            maxLength={8000}
            placeholder="For example: prefer concise technical titles and include unresolved questions."
          />
          <p className="mt-1 text-sm text-muted-foreground">
            Optional style or context guidance. It cannot override the fixed
            safety and Task JSON contract.
          </p>
        </Field>
        <FieldDescription>
          The agent can use a strict read-only subset of your enabled Personal
          Assistant integrations, with a ten-call research budget and no native
          file or shell access. It must return a validated title/description
          JSON object and cannot create, delete, or mutate Tasks or external
          systems.
        </FieldDescription>
      </SettingsCard>
    </div>
  );
}

function IntegrationStatusBanner({
  status,
}: {
  status: { ok: boolean; message: string } | null;
}) {
  if (!status) return null;
  return status.ok ? (
    <Badge variant="success" className="mt-4">
      <CheckCircle2 />
      {status.message}
    </Badge>
  ) : (
    <ErrorNote className="mt-4" message={status.message} />
  );
}

function JiraCard({
  settings,
  status,
  onSaveAndTest,
  onTest,
}: {
  settings: AppSettings;
  status: JiraConnectionStatus | null;
  onSaveAndTest: (patch: JiraSettingsPatch) => void;
  onTest: () => void;
}) {
  const jira = settings.jira;
  const [enabled, setEnabled] = useState(jira.enabled);
  const [atlassianEmail, setAtlassianEmail] = useState(jira.atlassianEmail);
  const [atlassianToken, setAtlassianToken] = useState("");

  useEffect(() => {
    setEnabled(jira.enabled);
    setAtlassianEmail(jira.atlassianEmail);
  }, [jira.enabled, jira.atlassianEmail]);

  // Verify saved credentials once when the page opens so current health shows without a click.
  const checkedOnOpen = useRef(false);
  useEffect(() => {
    if (checkedOnOpen.current || !jira.atlassianTokenConfigured) return;
    checkedOnOpen.current = true;
    onTest();
  }, [jira.atlassianTokenConfigured, onTest]);

  const saveAndTest = () => {
    onSaveAndTest({
      enabled,
      atlassianEmail,
      ...(atlassianToken.trim()
        ? { atlassianToken: atlassianToken.trim() }
        : {}),
    });
    setAtlassianToken("");
  };

  // Remove the stored token server-side; the settings response flips
  // atlassianTokenConfigured to false, hiding this button and resetting the field.
  const clearToken = () => {
    setAtlassianToken("");
    onSaveAndTest({ enabled, atlassianEmail, clearAtlassianToken: true });
  };

  // Client mode against a gateway that connects Jira only on its own page
  // (Task-1411): nothing to enter here; enable, save-and-test and remove
  // stay, and the check on open still tests a stored connection.
  if (jira.credentialStore === "gateway" && jira.gatewaySignIn) {
    return (
      <div className="mx-auto max-w-2xl px-6 py-6">
        <h2 className="text-sm font-semibold">Jira</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          Jira is connected through your gateway's page: use Sign in with
          Atlassian there. Nothing is entered on this machine.
        </p>
        <SettingsCard className="mt-6">
          <PreferenceToggle
            settingPath="jira.enabled"
            label="Enable Jira tools for the Assistant agent"
            checked={enabled}
            onChange={setEnabled}
          />
          <p className="text-sm text-muted-foreground">
            {!jira.atlassianTokenConfigured
              ? "Not connected yet. Sign in with Atlassian on your gateway's page."
              : jira.gatewayKind === "token"
                ? "Your gateway keeps an API token for Jira. Sign in with Atlassian on its page to replace it."
                : "Your gateway has a Jira connection."}
          </p>
          <div className="flex flex-wrap items-center gap-2 pt-1">
            <Button onClick={() => onSaveAndTest({ enabled })}>
              Save and test
            </Button>
            {jira.atlassianTokenConfigured && (
              <Button
                variant="outline"
                onClick={() =>
                  onSaveAndTest({ enabled, clearAtlassianToken: true })
                }
              >
                Clear
              </Button>
            )}
          </div>
        </SettingsCard>
        <IntegrationStatusBanner status={status} />
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-2xl px-6 py-6">
      <h2 className="text-sm font-semibold">Jira</h2>
      <p className="mt-1 text-sm text-muted-foreground">
        Jira uses your Atlassian email and an API token (Basic auth).{" "}
        {jira.credentialStore === "gateway"
          ? "The token is kept on your gateway, not on this machine."
          : "The token is stored server-side and never sent back to the browser."}{" "}
        The Atlassian host is set by the deployment.
      </p>
      <SettingsCard className="mt-6">
        <PreferenceToggle
          settingPath="jira.enabled"
          label="Enable Jira tools for the Assistant agent"
          checked={enabled}
          onChange={setEnabled}
        />

        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Jira host (configured by deployment)">
            <Input
              value={jira.jiraHost}
              placeholder="Not configured (jira.host in app config)"
              disabled
            />
          </Field>
          <Field label="Atlassian email">
            <Input
              value={atlassianEmail}
              onChange={(e) => setAtlassianEmail(e.target.value)}
              placeholder="you@example.com"
            />
          </Field>
          <SecretField
            label="Atlassian API token"
            configured={jira.atlassianTokenConfigured}
            value={atlassianToken}
            onChange={setAtlassianToken}
          />
        </div>

        <div className="flex flex-wrap items-center gap-2 pt-1">
          <Button onClick={saveAndTest}>Save and test</Button>
          {jira.atlassianTokenConfigured && (
            <Button variant="outline" onClick={clearToken}>
              Clear token
            </Button>
          )}
        </div>
      </SettingsCard>
      <IntegrationStatusBanner status={status} />
    </div>
  );
}

/**
 * Confluence has no credential fields of its own: it authenticates as the Jira
 * integration's Atlassian account. The card therefore states that dependency
 * and links the work to Settings → Jira instead of asking for a second token.
 * In client mode that account is the gateway's Atlassian connection.
 */
function ConfluenceCard({
  settings,
  status,
  onSaveAndTest,
  onTest,
}: {
  settings: AppSettings;
  status: ConfluenceConnectionStatus | null;
  onSaveAndTest: (patch: ConfluenceSettingsPatch) => void;
  onTest: () => void;
}) {
  const confluence = settings.confluence;
  // Client mode (Task-1439): the reads run on the gateway's Atlassian connection.
  const gateway = confluence.credentialStore === "gateway";
  const [enabled, setEnabled] = useState(confluence.enabled);

  useEffect(() => {
    setEnabled(confluence.enabled);
  }, [confluence.enabled]);

  // Verify the shared credentials once when the page opens so current health
  // shows without a click, the same as the Jira card.
  const checkedOnOpen = useRef(false);
  useEffect(() => {
    if (checkedOnOpen.current || !confluence.credentialsAvailable) return;
    checkedOnOpen.current = true;
    onTest();
  }, [confluence.credentialsAvailable, onTest]);

  return (
    <div className="mx-auto max-w-2xl px-6 py-6">
      <h2 className="text-sm font-semibold">Confluence</h2>
      <p className="mt-1 text-sm text-muted-foreground">
        {gateway
          ? "Uses the gateway's Atlassian connection (Settings → Jira)."
          : "Confluence is the same Atlassian site as Jira and uses the email and API token saved there."}{" "}
        The host is set by the deployment.
      </p>
      <SettingsCard className="mt-6">
        <PreferenceToggle
          settingPath="confluence.enabled"
          label="Enable Confluence tools for the Assistant agent"
          checked={enabled}
          onChange={setEnabled}
        />

        <Field label="Confluence host (configured by deployment)">
          <Input value={confluence.confluenceHost} disabled />
        </Field>

        {!confluence.credentialsAvailable && (
          <Alert variant="warning" role="note">
            <AlertDescription>
              {gateway
                ? "No Atlassian connection on the gateway yet. Connect Atlassian under Settings → Jira."
                : "No Atlassian credentials yet. Enable Jira and save an email and API token under Settings → Jira; Confluence shares them."}
            </AlertDescription>
          </Alert>
        )}

        <div className="flex flex-wrap items-center gap-2 pt-1">
          <Button onClick={() => onSaveAndTest({ enabled })}>
            Save and test
          </Button>
        </div>
      </SettingsCard>
      <IntegrationStatusBanner status={status} />
    </div>
  );
}

function TempoCard({
  settings,
  status,
  onUpdate,
  onSaveAndTest,
  onTest,
}: {
  settings: AppSettings;
  status: TempoConnectionStatus | null;
  onUpdate: (patch: TempoSettingsPatch) => void;
  onSaveAndTest: (patch: TempoSettingsPatch) => void;
  onTest: () => void;
}) {
  const tempo = settings.tempo;
  const jira = settings.jira;
  // Client mode (Task-1608): the API token lives on the gateway, whose page
  // takes it; no OAuth and no API base URL here.
  const gateway = tempo.credentialStore === "gateway";
  const [enabled, setEnabled] = useState(tempo.enabled);
  const [apiBaseUrl, setApiBaseUrl] = useState(tempo.apiBaseUrl);

  useEffect(() => {
    setEnabled(tempo.enabled);
    setApiBaseUrl(tempo.apiBaseUrl);
  }, [tempo.enabled, tempo.apiBaseUrl]);

  // Verify existing authorization once when the page opens: through the
  // gateway's Test in client mode.
  const checkedOnOpen = useRef(false);
  useEffect(() => {
    if (
      checkedOnOpen.current ||
      (gateway
        ? !tempo.enabled
        : !tempo.oauthClientConfigured || !tempo.refreshTokenConfigured)
    )
      return;
    checkedOnOpen.current = true;
    onTest();
  }, [
    gateway,
    tempo.enabled,
    tempo.oauthClientConfigured,
    tempo.refreshTokenConfigured,
    onTest,
  ]);

  const savePreferences = () =>
    onSaveAndTest(gateway ? { enabled } : { enabled, apiBaseUrl });
  const disconnect = () => {
    setEnabled(false);
    onUpdate({ enabled: false, clearTokens: true });
  };

  // Connect/Reauthorize opens the server OAuth start route in a popup and re-tests once
  // the callback posts completion or the popup closes. Full auto-verify parity is Task-37.
  const connect = () => {
    const origin = serverHttpOrigin();
    const popup = window.open(
      `${origin}/api/tempo/oauth/start`,
      "assistant-tempo-oauth",
      "popup,width=560,height=760",
    );
    let done = false;
    let timer: number | undefined;
    const finish = () => {
      if (done) return;
      done = true;
      if (timer !== undefined) window.clearInterval(timer);
      window.removeEventListener("message", onMessage);
      onTest();
    };
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== origin) return;
      if (
        (event.data as { type?: string } | null)?.type ===
        "assistantTempoOAuthComplete"
      )
        finish();
    };
    window.addEventListener("message", onMessage);
    timer = window.setInterval(() => {
      if (popup?.closed) finish();
    }, 1000);
    if (!popup) window.setTimeout(finish, 800);
  };

  const connected = tempo.refreshTokenConfigured;
  return (
    <div className="mx-auto max-w-2xl px-6 py-6">
      <h2 className="text-sm font-semibold">Tempo</h2>
      <p className="mt-1 text-sm text-muted-foreground">
        {gateway
          ? "Tempo calls go through the credential gateway, which adds the Tempo API token kept there and calls api.tempo.io only. Enter or change the token on the gateway's page."
          : "Tempo authorizes via OAuth against your Atlassian site."}{" "}
        It also needs the Jira integration for worklog issue enrichment and
        author resolution
        {jira.enabled
          ? ""
          : " — Jira is currently disabled, so worklogs will show raw issue ids only"}
        .
        {gateway || tempo.oauthClientConfigured
          ? ""
          : " Tempo OAuth is not configured in app config yet."}
      </p>
      <SettingsCard className="mt-6">
        <PreferenceToggle
          settingPath="tempo.enabled"
          label="Enable Tempo tools for the Assistant agent"
          checked={enabled}
          onChange={setEnabled}
        />

        {gateway ? null : (
          <>
            <Field label="Tempo API base URL">
              <Input
                value={apiBaseUrl}
                onChange={(e) => setApiBaseUrl(e.target.value)}
                placeholder="https://api.tempo.io/4"
              />
              <span className="mt-1 block text-sm text-muted-foreground">
                Moving to another host disconnects Tempo.
              </span>
            </Field>

            <div className="text-sm text-muted-foreground">
              {connected
                ? "Connected to Tempo. If authorization stops working, reauthorize below."
                : "Not authorized yet."}
            </div>
          </>
        )}

        <div className="flex flex-wrap items-center gap-2 pt-1">
          <Button onClick={savePreferences}>Save preferences</Button>
          {gateway ? (
            <Button variant="outline" onClick={onTest}>
              Test the gateway&apos;s token
            </Button>
          ) : (
            <>
              <Button
                variant="outline"
                onClick={connect}
                disabled={!tempo.oauthClientConfigured}
              >
                {connected ? "Reauthorize" : "Connect Tempo"}
              </Button>
              {connected && (
                <Button variant="outline" onClick={disconnect}>
                  Disconnect
                </Button>
              )}
            </>
          )}
        </div>
      </SettingsCard>
      <IntegrationStatusBanner status={status} />
    </div>
  );
}

export function GoogleWorkspaceSection({
  settings,
  status,
  onUpdateGoogle,
  onSaveAndTestGoogle,
  onTestGoogle,
  gatewayCheck = IDLE_GATEWAY_CHECKS.google,
  socketConnected = true,
}: {
  settings: AppSettings;
  status: GoogleConnectionStatus | null;
  onUpdateGoogle: (patch: GoogleSettingsPatch) => void;
  onSaveAndTestGoogle: (
    patch: GoogleSettingsPatch,
    options?: GatewayCheckOptions,
  ) => void;
  onTestGoogle: (options?: GatewayCheckOptions) => void;
  gatewayCheck?: LoadState<GoogleGatewayView>;
  socketConnected?: boolean;
}) {
  const google = settings.google;
  const [enabled, setEnabled] = useState(google.enabled);
  const [oauthStartedAt, setOauthStartedAt] = useState<number | null>(null);
  const [oauthPhase, setOauthPhase] = useState<"idle" | "opened" | "checking">(
    "idle",
  );
  const oauthWindow = useRef<Window | null>(null);
  const externalOAuth = useRef(false);
  const [oauthOpening, setOauthOpening] = useState(false);
  const [oauthError, setOauthError] = useState<string | null>(null);
  const gateway = google.credentialStore === "gateway";

  useEffect(() => {
    setEnabled(google.enabled);
  }, [google.enabled]);

  const checkGateway = () => onTestGoogle({ gatewayCheck: true });
  // Client mode: the gateway's Google connection, checked on open.
  useGatewayCheck(gateway, gatewayCheck, socketConnected, checkGateway);
  const checkedOnOpen = useRef(false);
  useEffect(() => {
    // Client mode: the gateway holds Google; an old local token is not checked.
    if (
      checkedOnOpen.current ||
      gateway ||
      !google.oauthClientConfigured ||
      !google.refreshTokenConfigured
    )
      return;
    checkedOnOpen.current = true;
    onTestGoogle();
  }, [
    gateway,
    google.oauthClientConfigured,
    google.refreshTokenConfigured,
    onTestGoogle,
  ]);

  useEffect(() => {
    if (oauthStartedAt === null || !status || status.checkedAt < oauthStartedAt)
      return;
    setOauthStartedAt(null);
    setOauthPhase("idle");
    oauthWindow.current = null;
  }, [oauthStartedAt, status]);

  useEffect(() => {
    if (oauthStartedAt === null) return;

    const checkNow = () => {
      oauthWindow.current = null;
      setOauthPhase("checking");
      onTestGoogle();
    };

    const onMessage = (event: MessageEvent) => {
      if (event.origin !== serverHttpOrigin()) return;
      const data = event.data as { type?: string } | null;
      if (data?.type === "assistantGoogleOAuthComplete") checkNow();
    };

    const onFocus = () => {
      if (externalOAuth.current || oauthWindow.current?.closed) checkNow();
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") onFocus();
    };

    const timer = window.setInterval(() => {
      if (oauthWindow.current?.closed) checkNow();
    }, 1000);

    window.addEventListener("message", onMessage);
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("message", onMessage);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [oauthStartedAt, onTestGoogle]);

  const toggleEnabled = () => {
    const next = !enabled;
    setEnabled(next);
    onUpdateGoogle({ enabled: next });
  };

  const disconnect = () => {
    setEnabled(false);
    setOauthStartedAt(null);
    setOauthPhase("idle");
    oauthWindow.current?.close();
    oauthWindow.current = null;
    onSaveAndTestGoogle({
      enabled: false,
      clearTokens: true,
    });
  };

  const startOAuth = async () => {
    setOauthError(null);
    setOauthOpening(true);
    try {
      const { popup, external } = await startGoogleOAuth();
      oauthWindow.current = popup;
      externalOAuth.current = external;
      setOauthStartedAt(Date.now());
      setOauthPhase("opened");
    } catch (err) {
      setOauthStartedAt(null);
      setOauthPhase("idle");
      setOauthError(err instanceof Error ? err.message : String(err));
    } finally {
      setOauthOpening(false);
    }
  };

  if (gateway)
    return (
      <div className="mx-auto max-w-xl px-6 py-8">
        <div>
          <h2 className="text-base font-semibold">Google Workspace</h2>
          <p className="mt-1 text-sm text-muted-foreground">
            Google is connected through your gateway's page. Nothing is entered
            on this machine.
          </p>
        </div>
        <SettingsCard className="mt-6">
          <PreferenceToggle
            settingPath="google.enabled"
            label="Use Google Workspace"
            description="Allow the Assistant to use the Google account you connected on your gateway."
            checked={enabled}
            ariaLabel="Enable Google Workspace"
            onChange={toggleEnabled}
          />
          <GatewayCheckRegion
            integration="google"
            check={gatewayCheck}
            onCheck={checkGateway}
            render={googleGatewayLine}
          />
        </SettingsCard>
      </div>
    );

  const visibleStatus =
    oauthStartedAt !== null && status && status.checkedAt < oauthStartedAt
      ? null
      : status;
  const connected = google.refreshTokenConfigured;
  const connectedText = connected
    ? google.accountEmail
      ? `Connected as ${google.accountEmail}`
      : "Connected"
    : "Not authorized yet";
  // Both write permissions the app asks for; the note names the missing ones.
  const fullyAuthorized =
    google.gmailArchiveAuthorized && google.driveUploadAuthorized;
  const missingPermission = !google.gmailArchiveAuthorized
    ? google.driveUploadAuthorized
      ? "Email archiving needs updated Google permission. Reauthorize once to enable it."
      : "Email archiving and Drive uploads need updated Google permission. Reauthorize once to enable them."
    : "Drive uploads need updated Google permission. Reauthorize once to enable them.";

  return (
    <div className="mx-auto max-w-xl px-6 py-8">
      <div className="flex items-center gap-4">
        <div>
          <h2 className="text-base font-semibold">Google Workspace</h2>
          <p className="mt-1 text-sm text-muted-foreground">
            Connect Google to use Calendar, Gmail, Drive, and Meet with the
            Assistant.
          </p>
        </div>
      </div>

      <SettingsCard className="mt-6">
        <PreferenceToggle
          settingPath="google.enabled"
          label="Use Google Workspace"
          description="Allow the Assistant to use your connected account."
          checked={enabled}
          ariaLabel="Enable Google Workspace"
          disabled={!connected}
          onChange={toggleEnabled}
        />

        <div className="space-y-1">
          <Badge
            variant={
              connected
                ? fullyAuthorized
                  ? "success"
                  : "warning"
                : "secondary"
            }
          >
            {connected && fullyAuthorized ? (
              <CheckCircle2 />
            ) : (
              <AlertTriangle />
            )}
            {connectedText}
          </Badge>
          {!connected ? (
            <div className="mt-1 text-sm text-muted-foreground">
              {google.oauthClientConfigured
                ? "Sign in with Google to connect your account."
                : "Google sign-in is not available yet. The app administrator needs to finish the Google setup."}
            </div>
          ) : !fullyAuthorized ? (
            <Alert variant="warning" role="note">
              <AlertDescription>{missingPermission}</AlertDescription>
            </Alert>
          ) : null}
        </div>

        {oauthStartedAt !== null && (
          <Alert role="status">
            {oauthPhase === "checking" ? <Spinner size="sm" /> : <RefreshCw />}
            <AlertDescription>
              {oauthPhase === "opened"
                ? "Complete Google sign-in in your browser, then return here to refresh the connection."
                : "Checking Google Workspace authorization…"}
            </AlertDescription>
          </Alert>
        )}

        <div className="flex flex-wrap items-center gap-2 pt-1">
          <Button
            variant={connected ? "outline" : "default"}
            onClick={() => void startOAuth()}
            disabled={!google.oauthClientConfigured}
            busy={oauthOpening}
          >
            {connected ? "Reauthorize" : "Sign in with Google"}
          </Button>
          {connected && (
            <Button variant="outline" onClick={disconnect}>
              Sign out
            </Button>
          )}
        </div>
      </SettingsCard>

      {oauthError && <ErrorNote message={oauthError} />}
      {visibleStatus && !visibleStatus.ok && (
        <ErrorNote
          className="mt-4"
          message={
            <>
              {visibleStatus.message}
              <p>
                Try signing in again. If the problem continues, ask the app
                administrator to check the Google setup.
              </p>
            </>
          }
        />
      )}
    </div>
  );
}

function SlackSection({
  settings,
  status,
  onSaveAndTestSlack,
  onTestSlack,
  gatewayCheck,
  socketConnected,
}: {
  settings: AppSettings;
  status: SlackConnectionStatus | null;
  onSaveAndTestSlack: (
    patch: SlackSettingsPatch,
    options?: GatewayCheckOptions,
  ) => void;
  onTestSlack: (options?: GatewayCheckOptions) => void;
  gatewayCheck: LoadState<SlackGatewayView>;
  socketConnected: boolean;
}) {
  const slack = settings.slack;
  const [enabled, setEnabled] = useState(slack.enabled);
  const [oauthStartedAt, setOauthStartedAt] = useState<number | null>(null);
  const oauthWindow = useRef<Window | null>(null);
  const connected = slack.connected;
  const gateway = slack.credentialStore === "gateway";

  useEffect(() => setEnabled(slack.enabled), [slack.enabled]);
  const checkGateway = () => onTestSlack({ gatewayCheck: true });
  // Client mode: the gateway's Slack connection, checked on open.
  useGatewayCheck(gateway, gatewayCheck, socketConnected, checkGateway);
  const checkedOnOpen = useRef(false);
  useEffect(() => {
    // Client mode: the gateway holds Slack; old local tokens are not checked.
    if (checkedOnOpen.current || gateway || !connected) return;
    checkedOnOpen.current = true;
    onTestSlack();
  }, [connected, gateway, onTestSlack]);
  useEffect(() => {
    if (oauthStartedAt === null) return;
    const checkNow = () => {
      oauthWindow.current = null;
      setOauthStartedAt(null);
      onTestSlack();
    };
    const onMessage = (event: MessageEvent) => {
      if (
        event.origin === serverHttpOrigin() &&
        (event.data as { type?: string } | null)?.type ===
          "assistantSlackOAuthComplete"
      )
        checkNow();
    };
    const timer = window.setInterval(() => {
      if (oauthWindow.current?.closed) checkNow();
    }, 1000);
    window.addEventListener("message", onMessage);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("message", onMessage);
    };
  }, [oauthStartedAt, onTestSlack]);

  const startOAuth = () => {
    const popup = window.open(
      `${serverHttpOrigin()}/api/slack/oauth/start`,
      "assistant-slack-oauth",
      "popup,width=560,height=760",
    );
    setOauthStartedAt(Date.now());
    oauthWindow.current = popup;
    if (!popup) window.setTimeout(onTestSlack, 1000);
  };
  const toggleEnabled = () => {
    const next = !enabled;
    setEnabled(next);
    // Client mode: the reply carries the gateway's state, so it is a check.
    if (gateway) onSaveAndTestSlack({ enabled: next }, { gatewayCheck: true });
    else onSaveAndTestSlack({ enabled: next });
  };
  const signOut = () => {
    setEnabled(false);
    onSaveAndTestSlack({
      enabled: false,
      clearUserToken: true,
      clearBotToken: true,
    });
  };
  const checking =
    connected &&
    (!status || (oauthStartedAt !== null && status.checkedAt < oauthStartedAt));
  const healthy = connected && status?.ok === true && !checking;
  const warning = connected && status?.ok === false && !checking;

  if (gateway)
    return (
      <div className="mx-auto max-w-xl px-6 py-8">
        <SlackSettingsHeader
          title="Slack"
          subtitle="Slack is connected through your gateway's page. Nothing is entered on this machine."
        />
        <SettingsCard className="mt-6">
          <PreferenceToggle
            settingPath="slack.enabled"
            label="Use Slack"
            description="Allow the Assistant to use the Slack account you connected on your gateway."
            checked={enabled}
            ariaLabel="Enable Slack"
            onChange={toggleEnabled}
          />
          <GatewayCheckRegion
            integration="slack"
            check={gatewayCheck}
            onCheck={checkGateway}
            render={slackGatewayLine}
          />
        </SettingsCard>
      </div>
    );

  return (
    <div className="mx-auto max-w-xl px-6 py-8">
      <SlackSettingsHeader
        title="Slack"
        subtitle="Connect Slack to search conversations, read messages, and create Tasks."
      />
      <SettingsCard className="mt-6">
        <PreferenceToggle
          settingPath="slack.enabled"
          label="Use Slack"
          description="Allow the Assistant to use your connected Slack account."
          checked={enabled}
          ariaLabel="Enable Slack"
          disabled={!connected}
          onChange={toggleEnabled}
        />

        <div className="space-y-1">
          <Badge
            variant={
              checking
                ? "secondary"
                : healthy
                  ? "success"
                  : warning
                    ? "warning"
                    : "secondary"
            }
          >
            {checking ? (
              <Spinner size="sm" />
            ) : healthy ? (
              <CheckCircle2 />
            ) : (
              <AlertTriangle />
            )}
            {checking
              ? "Checking Slack connection…"
              : healthy
                ? "Connected to Slack"
                : warning
                  ? "Slack needs attention"
                  : "Not connected"}
          </Badge>
          <div className="mt-1 text-sm text-muted-foreground">
            {warning
              ? "Sign out and connect Slack again. If the problem continues, ask the app administrator for help."
              : connected
                ? "Your Slack account is connected."
                : "Sign in to connect your Slack account."}
          </div>
        </div>

        {oauthStartedAt !== null && (
          <Alert role="status">
            <Spinner size="sm" />
            <AlertDescription>
              Complete Slack authorization in the opened tab.
            </AlertDescription>
          </Alert>
        )}
        <div className="flex flex-wrap gap-2">
          {!connected ? (
            <Button
              onClick={startOAuth}
              disabled={!slack.oauthClientConfigured}
            >
              Sign in with Slack
            </Button>
          ) : (
            <Button variant="outline" onClick={signOut}>
              Sign out
            </Button>
          )}
        </div>
      </SettingsCard>
    </div>
  );
}

function SlackSettingsHeader({
  title,
  subtitle,
}: {
  title: string;
  subtitle: string;
}) {
  return (
    <div className="flex items-center gap-4">
      <div>
        <h2 className="text-base font-semibold">{title}</h2>
        <p className="mt-1 text-sm text-muted-foreground">{subtitle}</p>
      </div>
    </div>
  );
}

function Context7Section({
  settings,
  status,
  onSaveAndTestContext7,
  onTestContext7,
  gatewayCheck,
  socketConnected,
}: {
  settings: AppSettings;
  status: Context7ConnectionStatus | null;
  onSaveAndTestContext7: (
    patch: Context7SettingsPatch,
    options?: GatewayCheckOptions,
  ) => void;
  onTestContext7: (options?: GatewayCheckOptions) => void;
  gatewayCheck: LoadState<KeyedGatewayView>;
  socketConnected: boolean;
}) {
  const context7 = settings.context7;
  // Client mode (Task-1609): the key lives on the gateway, whose page takes it.
  const gateway = context7.credentialStore === "gateway";
  // Task-1632: the gateway's key, checked on open whatever the toggle says.
  const checkGateway = () => onTestContext7({ gatewayCheck: true });
  useGatewayCheck(gateway, gatewayCheck, socketConnected, checkGateway);
  const [enabled, setEnabled] = useState(context7.enabled);
  const [apiKey, setApiKey] = useState("");

  useEffect(() => {
    setEnabled(context7.enabled);
  }, [context7.enabled]);

  const patch = (): Context7SettingsPatch => ({
    enabled,
    ...(!gateway && apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
  });

  // Client mode: every reply carries the gateway's key, so each is a check.
  const saveAndTest = () => {
    if (gateway) onSaveAndTestContext7(patch(), { gatewayCheck: true });
    else onSaveAndTestContext7(patch());
    setApiKey("");
  };

  return (
    <div className="mx-auto max-w-2xl px-6 py-6">
      <h2 className="text-sm font-semibold">Context7</h2>
      <p className="mt-1 text-sm text-muted-foreground">
        The <span className="font-mono">context7_resolve_library</span> and{" "}
        <span className="font-mono">context7_get_docs</span> agent tools fetch
        up-to-date library documentation from{" "}
        <a
          href="https://context7.com/dashboard"
          target="_blank"
          rel="noreferrer"
          className="underline"
        >
          Context7
        </a>
        . Get a <span className="font-mono">ctx7sk-…</span> key from the
        Context7 dashboard.
        {gateway ? (
          <>
            {" "}
            The key is kept on the credential gateway, which adds it to each
            request. Enter or change it on the gateway&apos;s page.
          </>
        ) : (
          <>
            {" "}
            The key is stored server-side in{" "}
            <span className="font-mono">
              DATA_DIR/settings/context7.json
            </span>{" "}
            and is never sent back to the browser.
          </>
        )}
      </p>

      <SettingsCard className="mt-6">
        <PreferenceToggle
          settingPath="context7.enabled"
          label="Enable the Context7 docs-search tools for agents"
          checked={enabled}
          onChange={setEnabled}
        />

        {gateway ? (
          <GatewayCheckRegion
            integration="context7"
            check={gatewayCheck}
            onCheck={checkGateway}
            render={context7GatewayLine}
          />
        ) : (
          <SecretField
            label="Context7 API key"
            configured={context7.apiKeyConfigured}
            value={apiKey}
            onChange={setApiKey}
          />
        )}

        <div className="flex flex-wrap items-center gap-2 pt-1">
          <Button onClick={saveAndTest}>Save and test</Button>
          {gateway ? null : (
            <Button variant="outline" onClick={() => onTestContext7()}>
              Test saved key
            </Button>
          )}
        </div>
      </SettingsCard>
      <IntegrationStatusBanner
        status={gateway && !gatewayOutdated(gatewayCheck) ? null : status}
      />
    </div>
  );
}

/**
 * Client mode (Task-1631): which repositories the gateway's GitHub sign-in
 * covers, by owner ("all acme repositories", "3 selected acme repositories").
 */
function githubGatewayCoverageLine(coverage: GithubGatewayCoverage[]): string {
  if (coverage.length === 0)
    return "No repositories use your gateway's GitHub sign-in.";
  const owners = coverage.map(({ owner, repositories }) =>
    repositories === "all"
      ? `all ${owner} repositories`
      : `${repositories} selected ${owner} ${repositories === 1 ? "repository" : "repositories"}`,
  );
  const scope =
    owners.length === 1
      ? owners[0]
      : `${owners.slice(0, -1).join(", ")} and ${owners.at(-1)}`;
  return `Your gateway's GitHub sign-in covers ${scope}.`;
}

/** The status line of the gateway's personal access token (Task-1631). */
function githubGatewayLine(view: GithubGatewayPatView): React.ReactNode {
  switch (view.state) {
    case "connected":
      return (
        <>
          Personal access token: works, owned by <strong>{view.login}</strong>.
        </>
      );
    case "absent":
      return "No personal access token on your gateway. Add one on your gateway's page.";
    case "problem":
      return githubPatProblemLine(view.problem, view.login);
    case "off":
      return "Your gateway does not take personal access tokens.";
    case "outdated":
      return "Your gateway is too old to report its personal access token here. See your gateway's page.";
  }
}

function githubPatProblemLine(
  problem: "rejected" | "other_user" | "identity_unproven",
  login: string,
): string {
  switch (problem) {
    case "rejected":
      return `GitHub no longer accepts the personal access token on your gateway (owned by ${login}). Replace it on your gateway's page.`;
    case "other_user":
      return `The personal access token on your gateway belongs to another GitHub account (${login}) than your GitHub sign-in there. Replace or remove it on your gateway's page.`;
    case "identity_unproven":
      return `Your GitHub sign-in on the gateway must be connected again before its personal access token (${login}) can be used. Reconnect it on your gateway's page.`;
  }
}

/** The status line of the gateway's Slack connection (Task-1464). */
function slackGatewayLine(view: SlackGatewayView): React.ReactNode {
  switch (view.state) {
    case "connected":
      return view.teamName !== undefined ? (
        <>
          Connected on your gateway to the <strong>{view.teamName}</strong>{" "}
          workspace.
        </>
      ) : (
        "Connected on your gateway."
      );
    case "absent":
      return "Not connected. Connect Slack on your gateway's page.";
    case "problem":
      return view.problem === "rejected"
        ? "Slack no longer accepts your gateway's connection. Connect Slack again on your gateway's page."
        : "Your gateway's Slack connection cannot be used. Remove it and connect Slack again on your gateway's page.";
    case "outdated":
      return "Whether Slack is connected shows on your gateway's page.";
  }
}

/** The status line of the gateway's Google connection (Task-1631). */
function googleGatewayLine(view: GoogleGatewayView): React.ReactNode {
  switch (view.state) {
    case "connected":
      return (
        <>
          Connected on your gateway as <strong>{view.email}</strong>.
        </>
      );
    case "absent":
      return "Not connected. Connect Google on your gateway's page.";
    case "problem":
      return view.problem === "rejected"
        ? "Google no longer accepts your gateway's connection. Connect Google again on your gateway's page."
        : "Your gateway's Google connection cannot be used. Remove it and connect Google again on your gateway's page.";
    case "outdated":
      return "Whether Google is connected shows on your gateway's page.";
  }
}

/**
 * Client mode (Task-1632): the legacy test banner shows only while the
 * gateway is too old to answer the check; otherwise the status line says it.
 */
function gatewayOutdated(check: LoadState<{ state: string }>): boolean {
  return dataOf(check)?.state === "outdated";
}

/** The status line of the gateway's Forgejo access token (Task-1632). */
function forgejoGatewayLine(view: ForgejoGatewayView): React.ReactNode {
  switch (view.state) {
    case "connected":
      return view.login !== undefined ? (
        <>
          Access token on your gateway: works, owned by{" "}
          <strong>{view.login}</strong>.
        </>
      ) : (
        "Access token on your gateway: works."
      );
    case "absent":
      return "No access token on your gateway. Add one on your gateway's page.";
    case "problem":
      if (view.problem === "reconnect")
        return "The access token on your gateway does not fit its Forgejo instance. Enter it again on your gateway's page.";
      return view.login !== undefined ? (
        <>
          Forgejo no longer accepts the access token on your gateway (owned by{" "}
          <strong>{view.login}</strong>). Replace it on your gateway's page.
        </>
      ) : (
        "Forgejo no longer accepts the access token on your gateway. Replace it on your gateway's page."
      );
    case "off":
      return "Your gateway does not serve Forgejo.";
    case "outdated":
      return "Your gateway is too old to report its Forgejo token here. See your gateway's page.";
  }
}

/**
 * Client mode (Task-1632): which Forgejo instance this machine works on,
 * named by the gateway or, until a new-enough gateway names one, the URL
 * saved here earlier. Read-only in every state.
 */
function forgejoInstanceLine(forgejo: AppSettings["forgejo"]): React.ReactNode {
  if (forgejo.baseUrlFrom === "gateway")
    return forgejo.baseUrl ? (
      <>
        Forgejo instance on your gateway: <strong>{forgejo.baseUrl}</strong>
      </>
    ) : (
      "Your gateway has no Forgejo instance configured."
    );
  return forgejo.baseUrl ? (
    <>
      Forgejo instance: <strong>{forgejo.baseUrl}</strong>, saved on this
      machine. Your gateway has not named its instance yet.
    </>
  ) : (
    "Your gateway has not named its Forgejo instance yet."
  );
}

/** The status line of the gateway's Context7 API key (Task-1632). */
function context7GatewayLine(view: KeyedGatewayView): string {
  switch (view.state) {
    case "connected":
      return "Context7 API key on your gateway: works.";
    case "absent":
      return "No Context7 API key on your gateway. Add one on your gateway's page.";
    case "problem":
      return view.problem === "rejected"
        ? "Context7 no longer accepts the API key on your gateway. Replace it on your gateway's page."
        : "The Context7 API key on your gateway cannot be used. Enter it again on your gateway's page.";
    case "off":
      return "Your gateway does not serve Context7.";
    case "outdated":
      return "Your gateway is too old to report its Context7 API key here. See your gateway's page.";
  }
}

/** The status line of the gateway's Brave Search API key (Task-1632). */
function braveGatewayLine(view: KeyedGatewayView): string {
  switch (view.state) {
    case "connected":
      return "Brave Search API key on your gateway: works.";
    case "absent":
      return "No Brave Search API key on your gateway. Add one on your gateway's page.";
    case "problem":
      return view.problem === "rejected"
        ? "Brave Search no longer accepts the API key on your gateway. Replace it on your gateway's page."
        : "The Brave Search API key on your gateway cannot be used. Enter it again on your gateway's page.";
    case "off":
      return "Your gateway does not serve Brave Search.";
    case "outdated":
      return "Your gateway is too old to report its Brave Search API key here. See your gateway's page.";
  }
}

/**
 * A client-mode section's gateway status line (Task-1631, Task-1464), drawn
 * strictly from its load state: the loading row before the first answer,
 * the line plus a refresh indicator while a check runs, and a failed check's
 * note above the line it keeps. "Check again" is busy while a check runs.
 */
function GatewayCheckRegion<T>({
  integration,
  check,
  onCheck,
  render,
}: {
  integration: GatewayIntegration;
  check: LoadState<T>;
  onCheck: () => void;
  render: (view: T) => React.ReactNode;
}) {
  const data = dataOf(check);
  const error = errorOf(check);
  const pending = isPending(check);
  return (
    <div className="flex flex-col gap-2">
      {error !== undefined && (
        <ErrorNote
          message={`Could not check your gateway: ${gatewayCheckReasonText(error, integration)}.`}
        />
      )}
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1 text-sm">
          {data !== undefined ? (
            <span>
              {render(data)}
              {check.status === "refreshing" && (
                <RefreshIndicator className="ml-2 align-middle" />
              )}
            </span>
          ) : error === undefined ? (
            <div
              role="status"
              className="flex items-center gap-2 text-muted-foreground"
            >
              <Spinner size="sm" />
              <span>Checking your gateway…</span>
            </div>
          ) : null}
        </div>
        <Button variant="outline" size="sm" busy={pending} onClick={onCheck}>
          Check again
        </Button>
      </div>
    </div>
  );
}

function GithubSection({
  settings,
  status,
  onSaveAndTestGithub,
  onTestGithub,
  gatewayCheck,
  socketConnected,
}: {
  settings: AppSettings;
  status: GithubConnectionStatus | null;
  onSaveAndTestGithub: (
    patch: GithubSettingsPatch,
    options?: GatewayCheckOptions,
  ) => void;
  onTestGithub: (options?: GatewayCheckOptions) => void;
  gatewayCheck: LoadState<GithubGatewayPatView>;
  socketConnected: boolean;
}) {
  const github = settings.github;
  // Client mode (Task-1631): the agents' GitHub work uses the gateway's
  // credentials; this machine's token stays for the uses listed below it.
  const gateway = github.credentialStore === "gateway";
  const checkGateway = () => onTestGithub({ gatewayCheck: true });
  useGatewayCheck(gateway, gatewayCheck, socketConnected, checkGateway);
  const gatewayPat = dataOf(gatewayCheck);
  const oldEdge = gatewayPat?.state === "outdated" && !gatewayPat.patRoute;
  const [enabled, setEnabled] = useState(github.enabled);
  const [token, setToken] = useState("");
  const [defaultOwner, setDefaultOwner] = useState(github.defaultOwner);
  const [packageProxyEnabled, setPackageProxyEnabled] = useState(
    github.packageProxyEnabled,
  );

  useEffect(() => {
    setEnabled(github.enabled);
    setDefaultOwner(github.defaultOwner);
    setPackageProxyEnabled(github.packageProxyEnabled);
  }, [github.enabled, github.defaultOwner, github.packageProxyEnabled]);

  const patch = (): GithubSettingsPatch => ({
    enabled,
    defaultOwner: defaultOwner.trim(),
    packageProxyEnabled,
    ...(token.trim() ? { token: token.trim() } : {}),
  });

  // Client mode: every reply carries the gateway's token, so each is a check.
  const saveAndTest = () => {
    if (gateway) onSaveAndTestGithub(patch(), { gatewayCheck: true });
    else onSaveAndTestGithub(patch());
    setToken("");
  };
  const testToken = () => {
    if (gateway) onTestGithub({ gatewayCheck: true });
    else onTestGithub();
  };

  const localControls = (
    <>
      <PreferenceToggle
        settingPath="github.enabled"
        label="Enable the GitHub tools for agents"
        checked={enabled}
        onChange={setEnabled}
      />

      <SecretField
        label={
          gateway
            ? "Personal access token on this machine (optional)"
            : "Personal access token"
        }
        configured={github.tokenConfigured}
        value={token}
        onChange={setToken}
      />
      {gateway && (
        <p className="text-sm text-muted-foreground">
          {oldEdge
            ? "Pandeck uses this token only for container image pulls, private package downloads in builds and GitHub repository work by the project tool, and, because your gateway is too old to keep a personal access token, for pull-request work, ticket search and the GitHub write tools on repositories its sign-in does not cover; the rest goes through your gateway."
            : "Pandeck uses this token only for container image pulls, private package downloads in builds and GitHub repository work by the project tool; the rest goes through your gateway."}
        </p>
      )}

      <Field label="Default owner (optional)" settingPath="github.defaultOwner">
        <Input
          type="text"
          value={defaultOwner}
          onChange={(e) => setDefaultOwner(e.target.value)}
          placeholder="e.g. acme"
        />
      </Field>

      <div className="space-y-1">
        <PreferenceToggle
          settingPath="github.packageProxyEnabled"
          label="Let builds read private GitHub packages"
          checked={packageProxyEnabled}
          onChange={setPackageProxyEnabled}
        />
        <p className="text-sm text-muted-foreground">
          Runs a local proxy that adds this token to requests for GitHub package
          registries (<span className="font-mono">maven</span>,{" "}
          <span className="font-mono">npm</span>,{" "}
          <span className="font-mono">nuget</span>), so builds in agent
          worktrees can resolve private dependencies without ever holding the
          token. Other hosts are passed through untouched.
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-2 pt-1">
        <Button onClick={saveAndTest}>Save and test</Button>
        <Button variant="outline" onClick={testToken}>
          {gateway ? "Test this machine's token" : "Test saved token"}
        </Button>
      </div>
    </>
  );
  const scopes = status?.scopes && status.scopes.length > 0 && (
    <Advanced>
      <p className="text-sm text-muted-foreground">
        Token scopes:{" "}
        <span className="font-mono">{status.scopes.join(", ")}</span>
      </p>
    </Advanced>
  );

  if (gateway)
    return (
      <div className="mx-auto max-w-2xl px-6 py-6">
        <h2 className="text-sm font-semibold">GitHub</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          Agent work on GitHub goes through your gateway: its GitHub sign-in for
          the repositories it covers, otherwise the personal access token kept
          on your gateway. Add, replace or remove both on your gateway's page.
          Exceptions are listed under On this machine.
        </p>
        <p className="mt-2 text-sm text-muted-foreground">
          {githubGatewayCoverageLine(github.gatewayCoverage ?? [])}
        </p>

        <SettingsCard className="mt-6">
          <h3 className="text-sm font-semibold">On your gateway</h3>
          <GatewayCheckRegion
            integration="github"
            check={gatewayCheck}
            onCheck={checkGateway}
            render={githubGatewayLine}
          />
        </SettingsCard>

        <SettingsCard className="mt-6">
          <h3 className="text-sm font-semibold">On this machine</h3>
          {localControls}
        </SettingsCard>
        <IntegrationStatusBanner status={status} />
        {scopes}
      </div>
    );

  return (
    <div className="mx-auto max-w-2xl px-6 py-6">
      <h2 className="text-sm font-semibold">GitHub</h2>
      <p className="mt-1 text-sm text-muted-foreground">
        The GitHub agent tools read from GitHub using a{" "}
        <a
          href={GITHUB_CLASSIC_PAT_URL}
          target="_blank"
          rel="noreferrer"
          className="underline"
        >
          classic personal access token
        </a>{" "}
        (the link opens GitHub with the access it needs checked). They enumerate
        and search accessible repositories (including private org repositories),
        search and read code, read issues and pull requests, list notifications,
        and summarize org activity. For a SAML-SSO org, authorize the token for
        that org (Configure SSO) or org calls fail. The token is stored
        server-side in{" "}
        <span className="font-mono">DATA_DIR/settings/github.json</span> and is
        never sent back to the browser.
      </p>

      <SettingsCard className="mt-6">{localControls}</SettingsCard>
      <IntegrationStatusBanner status={status} />
      {scopes}
    </div>
  );
}

function ForgejoSection({
  settings,
  status,
  onSaveAndTestForgejo,
  onTestForgejo,
  gatewayCheck,
  socketConnected,
}: {
  settings: AppSettings;
  status: ForgejoConnectionStatus | null;
  onSaveAndTestForgejo: (
    patch: ForgejoSettingsPatch,
    options?: GatewayCheckOptions,
  ) => void;
  onTestForgejo: (options?: GatewayCheckOptions) => void;
  gatewayCheck: LoadState<ForgejoGatewayView>;
  socketConnected: boolean;
}) {
  const forgejo = settings.forgejo;
  // Client mode (Task-1607): the token lives on the gateway, whose page takes
  // it; the instance comes from the gateway too (Task-1632), never typed here.
  const gateway = forgejo.credentialStore === "gateway";
  // Task-1632: the gateway's token, checked on open whatever the toggle says.
  const checkGateway = () => onTestForgejo({ gatewayCheck: true });
  useGatewayCheck(gateway, gatewayCheck, socketConnected, checkGateway);
  const [enabled, setEnabled] = useState(forgejo.enabled);
  const [baseUrl, setBaseUrl] = useState(forgejo.baseUrl);
  const [token, setToken] = useState("");
  const [defaultOwner, setDefaultOwner] = useState(forgejo.defaultOwner);

  useEffect(() => {
    setEnabled(forgejo.enabled);
    setBaseUrl(forgejo.baseUrl);
    setDefaultOwner(forgejo.defaultOwner);
  }, [forgejo.enabled, forgejo.baseUrl, forgejo.defaultOwner]);

  // Client mode never sends a base URL: the gateway's instance is used.
  const patch = (): ForgejoSettingsPatch =>
    gateway
      ? { enabled, defaultOwner: defaultOwner.trim() }
      : {
          enabled,
          baseUrl: baseUrl.trim(),
          defaultOwner: defaultOwner.trim(),
          ...(token.trim() ? { token: token.trim() } : {}),
        };

  // Client mode: every reply carries the gateway's token, so each is a check.
  const saveAndTest = () => {
    if (gateway) onSaveAndTestForgejo(patch(), { gatewayCheck: true });
    else onSaveAndTestForgejo(patch());
    setToken("");
  };

  const toggle = (
    <PreferenceToggle
      settingPath="forgejo.enabled"
      label="Enable the Forgejo integration"
      checked={enabled}
      onChange={setEnabled}
    />
  );
  const defaultOwnerField = (
    <Field label="Default owner (optional)" settingPath="forgejo.defaultOwner">
      <Input
        type="text"
        value={defaultOwner}
        onChange={(e) => setDefaultOwner(e.target.value)}
        placeholder="e.g. my-org"
      />
    </Field>
  );
  const serverVersion = status?.version && (
    <Advanced>
      <p className="text-sm text-muted-foreground">
        Server version: <span className="font-mono">{status.version}</span>
      </p>
    </Advanced>
  );

  if (gateway)
    return (
      <div className="mx-auto max-w-2xl px-6 py-6">
        <h2 className="text-sm font-semibold">Forgejo</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          The Forgejo agent tools and worktree pull-request/CI integration work
          on your gateway&apos;s Forgejo instance, with the access token kept on
          your gateway. Repositories whose{" "}
          <span className="font-mono">origin</span> remote host matches that
          instance resolve to this provider. Add, replace or remove the token on
          your gateway&apos;s page.
        </p>

        <SettingsCard className="mt-6">
          {toggle}
          <p className="text-sm">{forgejoInstanceLine(forgejo)}</p>
          <GatewayCheckRegion
            integration="forgejo"
            check={gatewayCheck}
            onCheck={checkGateway}
            render={forgejoGatewayLine}
          />
          {defaultOwnerField}
          <div className="flex flex-wrap items-center gap-2 pt-1">
            <Button onClick={saveAndTest}>Save and test</Button>
          </div>
        </SettingsCard>
        {gatewayOutdated(gatewayCheck) && (
          <IntegrationStatusBanner status={status} />
        )}
        {serverVersion}
      </div>
    );

  return (
    <div className="mx-auto max-w-2xl px-6 py-6">
      <h2 className="text-sm font-semibold">Forgejo</h2>
      <p className="mt-1 text-sm text-muted-foreground">
        The Forgejo agent tools and worktree pull-request/CI integration talk to
        your self-hosted Forgejo (Gitea-compatible) instance using an{" "}
        <span className="font-mono">access token</span> with repository
        read/write scope. Repositories whose{" "}
        <span className="font-mono">origin</span> remote host matches the base
        URL below resolve to this provider. The base URL is stored server-side;
        the token is stored privately in{" "}
        <span className="font-mono">DATA_DIR/settings/forgejo.json</span> and is
        never sent back to the browser.
      </p>

      <SettingsCard className="mt-6">
        {toggle}

        <Field label="Instance base URL">
          <Input
            type="url"
            value={baseUrl}
            onChange={(e) => setBaseUrl(e.target.value)}
            placeholder="https://git.example.com"
          />
          <p className="text-sm text-muted-foreground">
            Moving to another host clears the saved token.
          </p>
        </Field>

        <SecretField
          label="Access token"
          configured={forgejo.tokenConfigured}
          value={token}
          onChange={setToken}
        />

        {defaultOwnerField}

        <div className="flex flex-wrap items-center gap-2 pt-1">
          <Button onClick={saveAndTest}>Save and test</Button>
          <Button variant="outline" onClick={() => onTestForgejo()}>
            Test saved settings
          </Button>
        </div>
      </SettingsCard>
      <IntegrationStatusBanner status={status} />
      {serverVersion}
    </div>
  );
}

function BraveSection({
  settings,
  status,
  onSaveAndTestBrave,
  onTestBrave,
  gatewayCheck,
  socketConnected,
}: {
  settings: AppSettings;
  status: BraveConnectionStatus | null;
  onSaveAndTestBrave: (
    patch: BraveSettingsPatch,
    options?: GatewayCheckOptions,
  ) => void;
  onTestBrave: (options?: GatewayCheckOptions) => void;
  gatewayCheck: LoadState<KeyedGatewayView>;
  socketConnected: boolean;
}) {
  const brave = settings.brave;
  // Client mode (Task-1609): the key lives on the gateway, whose page takes it.
  const gateway = brave.credentialStore === "gateway";
  // Task-1632: the gateway's key, checked on open whatever the toggle says.
  const checkGateway = () => onTestBrave({ gatewayCheck: true });
  useGatewayCheck(gateway, gatewayCheck, socketConnected, checkGateway);
  const [enabled, setEnabled] = useState(brave.enabled);
  const [apiKey, setApiKey] = useState("");

  useEffect(() => {
    setEnabled(brave.enabled);
  }, [brave.enabled]);

  const patch = (): BraveSettingsPatch => ({
    enabled,
    ...(!gateway && apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
  });

  // Client mode: every reply carries the gateway's key, so each is a check.
  const saveAndTest = () => {
    if (gateway) onSaveAndTestBrave(patch(), { gatewayCheck: true });
    else onSaveAndTestBrave(patch());
    setApiKey("");
  };

  return (
    <div className="mx-auto max-w-2xl px-6 py-6">
      <h2 className="text-sm font-semibold">Web Search</h2>
      <p className="mt-1 text-sm text-muted-foreground">
        The <span className="font-mono">web_search</span> agent tool uses the{" "}
        <a
          href="https://brave.com/search/api/"
          target="_blank"
          rel="noreferrer"
          className="underline"
        >
          Brave Search API
        </a>
        .
        {gateway ? (
          <>
            {" "}
            The key is kept on the credential gateway, which adds it to each
            search. Enter or change it on the gateway&apos;s page.
          </>
        ) : (
          <>
            {" "}
            The key is stored server-side in{" "}
            <span className="font-mono">DATA_DIR/settings/brave.json</span> and
            is never sent back to the browser.
          </>
        )}{" "}
        The companion <span className="font-mono">web_fetch</span> tool needs no
        key.
      </p>

      <SettingsCard className="mt-6">
        <PreferenceToggle
          settingPath="brave.enabled"
          label="Enable the web_search tool for agents"
          checked={enabled}
          onChange={setEnabled}
        />

        {gateway ? (
          <GatewayCheckRegion
            integration="brave"
            check={gatewayCheck}
            onCheck={checkGateway}
            render={braveGatewayLine}
          />
        ) : (
          <SecretField
            label="Brave Search API key"
            configured={brave.apiKeyConfigured}
            value={apiKey}
            onChange={setApiKey}
          />
        )}

        <div className="flex flex-wrap items-center gap-2 pt-1">
          <Button onClick={saveAndTest}>Save and test</Button>
          {gateway ? null : (
            <Button variant="outline" onClick={() => onTestBrave()}>
              Test saved key
            </Button>
          )}
        </div>
      </SettingsCard>
      <IntegrationStatusBanner
        status={gateway && !gatewayOutdated(gatewayCheck) ? null : status}
      />
    </div>
  );
}

function BrowserToolsSettingsSection({ settings, onWrite }: SectionProps) {
  const browserTools = settings.browserTools;
  const save = (patch: Partial<AppSettings["browserTools"]>) =>
    onWrite(leafWrites("browserTools", patch));

  return (
    <div className="mx-auto max-w-3xl px-6 py-6">
      <h2 className="text-sm font-semibold">Browser tools</h2>
      <p className="mt-1 text-sm text-muted-foreground">
        Workshop/Developer sessions can use curated Playwright MCP browser tools
        for local UI verification — an ordinary tool group like Jira or Slack,
        discovered on demand rather than requiring a separate enable step.
      </p>
      <div className="mt-6 space-y-4">
        <SettingsCard>
          <h3 className="text-sm font-semibold text-foreground">
            Browser testing
          </h3>
          <p className="mt-1 text-sm text-muted-foreground">
            Curated Playwright MCP tools (navigate, snapshot, click, fill,
            screenshot, console, network). Screenshots/traces are stored as
            session artifacts, not in the repo.
          </p>
          <PreferenceToggle
            settingPath="browserTools.headed"
            label="Launch browser in headed/debug mode instead of headless"
            checked={browserTools.headed}
            onChange={(headed) => save({ headed })}
          />
        </SettingsCard>
        <SettingsCard>
          <h3 className="text-sm font-semibold text-foreground">
            Raw browser MCP
          </h3>
          <p className="mt-1 text-sm text-muted-foreground">
            Advanced escape hatch for direct Playwright MCP tool calls by name,
            for capabilities missing from the standard browser tools. Off by
            default.
          </p>
          <PreferenceToggle
            settingPath="browserTools.rawMcpEnabled"
            label="Enable raw browser MCP"
            checked={browserTools.rawMcpEnabled}
            onChange={(rawMcpEnabled) => save({ rawMcpEnabled })}
          />
        </SettingsCard>
      </div>
    </div>
  );
}

const TEXT_SCALE_OPTIONS: readonly TextScale[] = [100, 110, 120, 130];

function TextSizeControl({
  value,
  onChange,
}: {
  value: TextScale;
  onChange: (value: TextScale) => void;
}) {
  return (
    <div className="space-y-3">
      <RadioGroup
        aria-label="Text size"
        value={String(value)}
        onValueChange={(next) => onChange(Number(next) as TextScale)}
        className="flex flex-wrap gap-4"
      >
        {TEXT_SCALE_OPTIONS.map((option) => (
          <FieldLabel key={option}>
            <RadioGroupItem value={String(option)} />
            {option}%
          </FieldLabel>
        ))}
      </RadioGroup>
      {/* Live preview: because the selected scale is applied to the document
          root immediately, this sample reflows at the chosen size right away. */}
      <Item variant="muted">
        <ItemContent>
          <p className="text-xl font-semibold text-foreground">
            The quick brown fox
          </p>
          <p className="mt-1 text-sm text-foreground">
            Sample interface text jumps over the lazy dog at your selected size.
          </p>
          <p className="mt-1 text-sm text-muted-foreground">
            Secondary metadata stays legible.
          </p>
          <p className="mt-2 font-mono text-sm text-muted-foreground">
            const scale = {value};
          </p>
        </ItemContent>
      </Item>
    </div>
  );
}

function Field({
  label,
  settingPath,
  children,
}: {
  label: string;
  /** The registry path this field edits, for its gateway source. */
  settingPath?: string;
  children: React.ReactNode;
}) {
  const id = useId();
  return (
    <UiField>
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      {Children.map(children, (child) =>
        isValidElement<{ id?: string }>(child) &&
        (child.type === Input ||
          child.type === Textarea ||
          child.type === NativeSelect)
          ? cloneElement(child, { id })
          : child,
      )}
      {settingPath && <SettingSourceAdornment paths={[settingPath]} />}
    </UiField>
  );
}

function SettingsCard({
  children,
  className,
}: {
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <Card className={className}>
      <CardContent className="flex flex-col gap-5">{children}</CardContent>
    </Card>
  );
}

function Advanced({ children }: { children: React.ReactNode }) {
  return (
    <Accordion>
      <AccordionItem value="advanced">
        <AccordionTrigger>Advanced</AccordionTrigger>
        <AccordionContent>{children}</AccordionContent>
      </AccordionItem>
    </Accordion>
  );
}

function SecretField({
  label,
  configured,
  value,
  onChange,
}: {
  label: string;
  configured: boolean;
  value: string;
  onChange: (value: string) => void;
}) {
  const id = useId();
  return (
    <UiField>
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      <InputGroup>
        <InputGroupAddon>
          <KeyRound />
        </InputGroupAddon>
        <InputGroupInput
          id={id}
          aria-label={label}
          type="password"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={
            configured ? "Configured — leave blank to keep" : "Paste token"
          }
        />
      </InputGroup>
    </UiField>
  );
}

const MODEL_LIST_PATHS = ["models.hidden", "models.order"];
const MODEL_WINDOW_PATHS = ["models.compactionWindows"];
const MODEL_VERSION_PATHS = ["claudeSdk.aliasVersions"];

export function ModelsSection({
  models,
  settings,
  onWrite,
  onRefresh,
  refreshing,
}: {
  models: ModelOption[];
  settings: AppSettings;
  onWrite: (writes: SettingsWrite[]) => void;
  onRefresh: () => void;
  refreshing: boolean;
}) {
  // An exact Claude version is not its own row: its alias row chooses it.
  const versionsOf = (alias: ModelOption) =>
    models.filter(
      (m) => m.versionOf === alias.id && m.provider === alias.provider,
    );
  const listed = models.filter((m) => !m.versionOf);
  const visible = visibleModels(listed, settings);
  const hiddenSet = new Set(settings.models.hidden);
  const hidden = listed.filter((m) => hiddenSet.has(modelKey(m)));
  const liveModels = new Map(listed.map((m) => [modelKey(m), m]));

  // Local working copy so the list reorders live while dragging. It's resynced
  // whenever the persisted order changes — including a failed save, which leaves
  // the stored order untouched and snaps the list back.
  const signature = visible.map(modelKey).join("\n");
  const [items, setItems] = useState<ModelOption[]>(visible);
  // `signature` captures the persisted order's CONTENT; `visible` is rebuilt
  // every render, so it is read through a ref rather than depended on —
  // depending on it would snap the list back out from under a drag in progress.
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  useEffect(() => {
    setItems(visibleRef.current);
  }, [signature]);

  // Persist a new arrangement. `order` is kept as the exact visible order so
  // models the registry adds later appear at the end until arranged. The
  // list is one unit (hidden with order) and the only thing written: a stale
  // copy of the compaction windows never travels with it (Task-1657).
  const save = (visibleList: ModelOption[], hiddenKeys: string[]) =>
    onWrite([
      { path: "models.hidden", value: hiddenKeys },
      { path: "models.order", value: visibleList.map(modelKey) },
    ]);

  // A model's default compaction window, copied into each NEW session on it.
  // Only this model's entry is written; `null` removes it.
  const saveWindow = (key: string, tokens: number | null) =>
    onWrite([{ path: "models.compactionWindows", key, value: tokens }]);

  // A reorder has no visible confirmation beyond the rows moving, which a
  // screen reader never sees: this says where the model landed.
  const [moveAnnouncement, setMoveAnnouncement] = useState("");
  const { listRef, draggingKey, handleProps } = usePointerReorder({
    items,
    keyOf: modelKey,
    onReorder: setItems,
    onCommit: (next, moved) => {
      save(next, settings.models.hidden);
      setMoveAnnouncement(
        `${moved.name} moved to position ${next.indexOf(moved) + 1} of ${next.length}`,
      );
    },
  });

  const hide = (key: string) =>
    save(
      items.filter((m) => modelKey(m) !== key),
      [...settings.models.hidden, key],
    );

  const show = (key: string) => {
    const model = models.find((m) => modelKey(m) === key);
    if (!model) return;
    save(
      [...items, model],
      settings.models.hidden.filter((k) => k !== key),
    );
  };

  return (
    <div className="mx-auto max-w-2xl px-6 py-6">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-sm font-semibold">Models</h2>
        {/*
          The busy state is the whole point of this control: a refresh that
          changed nothing returns a list identical to the one on screen, so
          without a spinner a working button and a dead one look the same.
        */}
        <Button
          variant="outline"
          busy={refreshing}
          onClick={onRefresh}
          size="sm"
          title="Fetch provider model definitions again"
        >
          {refreshing ? null : <RefreshCw size={13} />}
          Refresh
        </Button>
      </div>
      <p className="mt-1 text-sm text-muted-foreground">
        Drag a row by its grip to reorder — models appear in the picker
        top-to-bottom in this order. Hidden models stay usable if already
        selected; they just drop out of the list. Refresh fetches the model
        definitions again for every enabled provider and account, even if they
        were checked recently — a model released today shows up here as soon as
        the provider lists it. Account-specific availability follows the
        credential profile selected for a new session.
      </p>
      {/* Order and visibility are one list, saved together: one unit. */}
      <div className="mt-3">
        <SettingSourceAdornment paths={MODEL_LIST_PATHS} />
      </div>
      <p className="mt-2 text-sm text-muted-foreground">
        A Claude alias runs the newest version an account lists, or the version
        chosen here: sessions on Opus follow it, sessions on Opus-5.5 stay on
        that version.
      </p>
      {/* The Claude alias versions are their own setting too. */}
      <div className="mt-3">
        <SettingSourceAdornment paths={MODEL_VERSION_PATHS} />
      </div>
      <p className="mt-2 text-sm text-muted-foreground">
        A model's compaction window is the context size at which its sessions
        compact. New sessions on the model start with the value set here;
        existing sessions keep theirs, and each session can change its own in
        the inspector.
      </p>
      {/* The windows are their own setting, apart from the list's unit. */}
      <div className="mt-3">
        <SettingSourceAdornment paths={MODEL_WINDOW_PATHS} />
      </div>

      {models.length === 0 && (
        <EmptyBox className="mt-6">
          No models available. Enable and configure a provider first.
        </EmptyBox>
      )}

      {items.length > 0 && (
        <div className="mt-6">
          <div className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            Visible · {items.length}
          </div>
          <p aria-live="polite" className="sr-only">
            {moveAnnouncement}
          </p>
          <ul ref={listRef} className="@container flex flex-col gap-1">
            {items.map((item, i) => {
              const key = modelKey(item);
              // The working copy holds the order only: a row renders the live
              // model, so a changed version shows without a reorder.
              const m = liveModels.get(key) ?? item;
              const hasWindow = "range" in modelCompactionWindowRange(m);
              return (
                <Item
                  key={key}
                  render={<li />}
                  variant={draggingKey === key ? "muted" : "outline"}
                >
                  {/*
                    The grip is the only drag surface, and a real button: a
                    whole row taking the gesture would swallow the list's own
                    scroll on touch, and the arrow keys reorder without one.
                  */}
                  <IconButton
                    label={`Reorder ${m.name} (${m.provider}), position ${i + 1} of ${items.length} — drag, or use the arrow keys`}
                    {...handleProps(i)}
                  >
                    <GripVertical />
                  </IconButton>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5 text-sm text-foreground">
                      <span className="truncate">{m.name}</span>
                      {m.reasoning && (
                        <Brain
                          size={11}
                          className="shrink-0 text-muted-foreground"
                        />
                      )}
                    </div>
                    <div className="text-xs text-muted-foreground">
                      {m.provider}
                      {m.follows
                        ? ` · runs ${m.follows.name} (${m.follows.latest ? "latest" : "fixed"})`
                        : ""}
                    </div>
                  </div>
                  {/*
                    Narrow rows put the controls on their own labelled line,
                    full width with touch-sized targets; wide rows keep them
                    inline.
                  */}
                  {(m.follows || hasWindow) && (
                    <div className="order-last flex w-full min-w-0 gap-2 @xl:order-none @xl:w-auto">
                      {m.follows && (
                        <div className="flex min-w-0 flex-1 flex-col gap-1 @xl:w-40 @xl:flex-none">
                          <span
                            aria-hidden
                            className="text-xs text-muted-foreground @xl:hidden"
                          >
                            Version
                          </span>
                          <AliasVersionControl
                            alias={m}
                            versions={versionsOf(m)}
                            chosen={settings.claudeSdk.aliasVersions?.[m.id]}
                            onSave={(version) =>
                              onWrite([
                                {
                                  path: "claudeSdk.aliasVersions",
                                  key: m.id,
                                  value: version,
                                },
                              ])
                            }
                          />
                        </div>
                      )}
                      {hasWindow && (
                        <div className="flex min-w-0 flex-1 flex-col gap-1 @xl:w-36 @xl:flex-none">
                          <span
                            aria-hidden
                            className="text-xs text-muted-foreground @xl:hidden"
                          >
                            Compaction
                          </span>
                          <ModelWindowControl
                            model={m}
                            tokens={settings.models.compactionWindows[key]}
                            onSave={(tokens) => saveWindow(key, tokens)}
                          />
                        </div>
                      )}
                    </div>
                  )}
                  <IconButton
                    label="Hide model"
                    onClick={() => hide(key)}
                    title="Hide model"
                  >
                    <Eye />
                  </IconButton>
                </Item>
              );
            })}
          </ul>
        </div>
      )}

      {hidden.length > 0 && (
        <div className="mt-6">
          <div className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            Hidden · {hidden.length}
          </div>
          <ul className="flex flex-col gap-1">
            {hidden.map((m) => (
              <Item key={modelKey(m)} render={<li />} variant="muted">
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm text-muted-foreground">
                    {m.name}
                  </div>
                  <div className="text-xs text-muted-foreground">
                    {m.provider}
                  </div>
                </div>
                <IconButton
                  label="Show model"
                  onClick={() => show(modelKey(m))}
                  title="Show model"
                >
                  <EyeOff />
                </IconButton>
              </Item>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

/**
 * The version a Claude alias runs: the newest one an account lists, or one the
 * user fixed. `null` returns the alias to the newest.
 */
function AliasVersionControl({
  alias,
  versions,
  chosen,
  onSave,
}: {
  alias: ModelOption;
  versions: ModelOption[];
  chosen: string | undefined;
  onSave: (version: string | null) => void;
}) {
  // A saved version no account offers any more stays visible and selected,
  // so the row never shows Latest for it and Latest can still reset it.
  const missing =
    chosen !== undefined && !versions.some((v) => v.id === chosen);
  return (
    <NativeSelect
      value={chosen ?? ""}
      aria-label={`Version ${alias.name} runs`}
      title={`Version ${alias.name} runs`}
      onChange={(e) => onSave(e.target.value || null)}
      className="w-full [&_select]:h-10 @xl:[&_select]:h-8"
    >
      <option value="">Latest</option>
      {versions.map((v) => (
        <option key={v.id} value={v.id}>
          {v.name}
        </option>
      ))}
      {missing ? (
        <option value={chosen}>
          {claudeVersionName(chosen)}
          {chosen !== alias.follows?.id ? " (unavailable)" : ""}
        </option>
      ) : null}
    </NativeSelect>
  );
}

/**
 * A Settings model row's default compaction window: the shared editor over
 * the model's range, or nothing when the model has none to pick within.
 */
function ModelWindowControl({
  model,
  tokens,
  onSave,
}: {
  model: ModelOption;
  tokens: number | undefined;
  onSave: (tokens: number | null) => void;
}) {
  const available = modelCompactionWindowRange(model);
  if (!("range" in available)) return null;
  return (
    <div className="w-full [&_button]:h-10 @xl:[&_button]:h-8">
      <CompactionWindowEditor
        range={available.range}
        tokens={tokens}
        onSave={onSave}
        subject={`Default compaction window for ${model.name}`}
        hint={
          <CompactionSummaryCostHint
            harness={harnessForModelProvider(model.provider)}
          />
        }
      />
    </div>
  );
}

/** No model to pick: the account has not been signed in to yet. */
function NoModelsNote() {
  return (
    <EmptyBox>No models are available. Log in with terminal pi first.</EmptyBox>
  );
}
