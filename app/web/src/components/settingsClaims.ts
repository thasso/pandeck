/**
 * Which registry settings the Settings page's hand-written sections own
 * ([Task-729](pa://task/729)). Every other setting of a section is rendered
 * from its registry descriptor below the section (`RegistrySettingFields`), so
 * a setting added to the registry reaches the page without touching this file.
 *
 * A path is claimed one of two ways: RENDERED by a section's own UI, or
 * OMITTED on purpose, with the reason. Secrets, OAuth connections, `json`
 * values and writable integration fields need hand-built UI, so a test
 * requires each of them to be claimed.
 */
/** Paths a section's own UI renders. */
export const RENDERED_SETTING_PATHS: readonly string[] = [
  // appearance
  "appearance.separatorBeforeFinalResponse",
  "appearance.separatorAtTurnEnd",
  "appearance.turnStatsRow",
  "appearance.turnStatsPerRequest",
  // profile
  "profile.displayName",
  "profile.timeZone",
  "profile.effectiveTimeZone",
  // models
  "models.hidden",
  "models.order",
  "models.compactionWindows",
  "claudeSdk.aliasVersions",
  "accountRouting.fiveHourUsedThreshold",
  "accountRouting.weeklyUsedThreshold",
  // claude-sdk
  "claudeSdk.enabled",
  // personal-assistant
  "permanentAssistant.name",
  "permanentAssistant.provider",
  "permanentAssistant.modelId",
  "permanentAssistant.thinkingLevel",
  "permanentAssistant.credentialProfileId",
  "permanentAssistant.additionalInstructions",
  "permanentAssistant.workingDirectory",
  "permanentAssistant.defaultWorkingDirectory",
  // memory
  "memory.loadingEnabled",
  "memory.learningMode",
  "memory.maintenanceEnabled",
  "memory.maxCards",
  "memory.maxRenderedChars",
  "memory.processor.provider",
  "memory.processor.modelId",
  "memory.processor.thinkingLevel",
  "memory.processor.credentialProfileId",
  "memory.maxCallsPerHour",
  "memory.maxCostPerDayUsd",
  // knowledge-base
  "knowledgeBase.enabled",
  "knowledgeBase.path",
  "knowledgeBase.effectivePath",
  // naming
  "sessionNaming.enabled",
  "sessionNaming.provider",
  "sessionNaming.modelId",
  "sessionNaming.thinkingLevel",
  "sessionNaming.credentialProfileId",
  // refinement
  "promptRefinement.provider",
  "promptRefinement.modelId",
  "promptRefinement.thinkingLevel",
  "promptRefinement.credentialProfileId",
  "promptSuggestion.enabled",
  "promptSuggestion.provider",
  "promptSuggestion.modelId",
  "promptSuggestion.thinkingLevel",
  "promptSuggestion.credentialProfileId",
  // dictation
  "speechToText.enabled",
  "speechToText.modelId",
  "speechToText.numThreads",
  "speechToText.idleShutdownSeconds",
  "speechToText.maxUtteranceSeconds",
  "speechToText.vocabulary",
  "speechConversation.enabled",
  "speechConversation.modelId",
  "speechConversation.numThreads",
  "speechConversation.idleShutdownSeconds",
  "speechConversation.endpointSilenceSeconds",
  "speechSynthesis.enabled",
  "speechSynthesis.voice",
  "speechSynthesis.speed",
  "speechSynthesis.numThreads",
  "speechSynthesis.idleShutdownSeconds",
  // worktrees
  "worktrees.root",
  "projectsRoot",
  "worktrees.namingAgent.provider",
  "worktrees.namingAgent.modelId",
  "worktrees.namingAgent.thinkingLevel",
  "worktrees.namingAgent.credentialProfileId",
  "worktrees.mergeAgent.provider",
  "worktrees.mergeAgent.modelId",
  "worktrees.mergeAgent.thinkingLevel",
  "worktrees.mergeAgent.credentialProfileId",
  "worktrees.defaultMergeStrategy",
  "worktrees.remoteFetchMinutes",
  // skills
  "skills",
  // peer-runtimes
  "peerSpawnRuntimes",
  "sessionPeerPromptMaxHops",
  "sessionPeerPromptReminderLimit",
  // background-processes
  "backgroundWork.enabled",
  "backgroundWork.ownerSessionCap",
  "backgroundWork.taskLifetimeMinutes",
  "backgroundWork.claudeEmptyHostGraceSeconds",
  // commit
  "commitAgent.provider",
  "commitAgent.modelId",
  "commitAgent.thinkingLevel",
  "commitAgent.credentialProfileId",
  // session-status
  "sessionStatus.provider",
  "sessionStatus.modelId",
  "sessionStatus.thinkingLevel",
  "sessionStatus.credentialProfileId",
  // pull-request
  "prAgent.provider",
  "prAgent.modelId",
  "prAgent.thinkingLevel",
  "prAgent.credentialProfileId",
  "pullRequestReview.defaultsSaved",
  "pullRequestReview.provider",
  "pullRequestReview.modelId",
  "pullRequestReview.thinkingLevel",
  "pullRequestReview.credentialProfileId",
  "pullRequestReview.agentType",
  "pullRequestReview.agent",
  "pullRequestReview.promptTemplate",
  // task-intake
  "taskIntakeAgent.provider",
  "taskIntakeAgent.modelId",
  "taskIntakeAgent.thinkingLevel",
  "taskIntakeAgent.credentialProfileId",
  "taskIntakeAgent.projectId",
  "taskIntakeAgent.additionalInstructions",
  // The intake notice says when the Slack shortcut cannot run here.
  "slack.socketMode",
  // pdf-conversion
  "pdfConversion.fallbackEnabled",
  "pdfConversion.provider",
  "pdfConversion.modelId",
  "pdfConversion.thinkingLevel",
  "pdfConversion.credentialProfileId",
  "pdfConversion.timeoutMs",
  // browserTools
  "browserTools.headed",
  "browserTools.rawMcpEnabled",
  // google
  "google.enabled",
  "google.connection",
  "google.accountEmail",
  "google.oauthClientConfigured",
  "google.gmailArchiveAuthorized",
  "google.driveUploadAuthorized",
  // Client mode renders the gateway panel instead of the local sign-in.
  "google.credentialStore",
  // slack
  "slack.enabled",
  "slack.connection",
  "slack.oauthClientConfigured",
  // Client mode renders the gateway panel instead of the local sign-in.
  "slack.credentialStore",
  // jira
  "jira.enabled",
  "jira.atlassianEmail",
  "jira.atlassianToken",
  "jira.jiraHost",
  // The intro copy says where the token is kept.
  "jira.credentialStore",
  // confluence
  "confluence.enabled",
  "confluence.confluenceHost",
  "confluence.credentialsAvailable",
  // Client mode says the connection is the gateway's.
  "confluence.credentialStore",
  // tempo
  "tempo.enabled",
  "tempo.apiBaseUrl",
  "tempo.connection",
  "tempo.oauthClientConfigured",
  // Client mode hides OAuth and the base URL and points at the gateway page.
  "tempo.credentialStore",
  // github
  "github.enabled",
  "github.token",
  "github.defaultOwner",
  "github.packageProxyEnabled",
  // The coverage sentence on the GitHub card.
  "github.gatewayCoverage",
  // Client mode shows the gateway's token and explains the local one.
  "github.credentialStore",
  // forgejo
  "forgejo.enabled",
  "forgejo.baseUrl",
  "forgejo.baseUrlFrom",
  "forgejo.token",
  "forgejo.defaultOwner",
  // Client mode hides the token field and points at the gateway page.
  "forgejo.credentialStore",
  // web-search
  "brave.enabled",
  "brave.apiKey",
  // Client mode hides the key field and points at the gateway page.
  "brave.credentialStore",
  // context7
  "context7.enabled",
  "context7.apiKey",
  "context7.credentialStore",
];

/** Paths no section shows, on purpose, and why. */
export const OMITTED_SETTING_PATHS: Readonly<Record<string, string>> = {
  "slack.userToken":
    "Slack connects through OAuth on the page; there is no manual token entry.",
  "slack.botToken":
    "Slack connects through OAuth on the page; there is no manual token entry.",
  "google.scopes":
    "The OAuth scopes the app requests: a protocol detail, not a setting.",
  "google.redirectUri":
    "The OAuth app's redirect URI: deployment setup, not an end-user setting.",
  "tempo.redirectUri":
    "The OAuth app's redirect URI: deployment setup, not an end-user setting.",
};

export const CLAIMED_SETTING_PATHS: ReadonlySet<string> = new Set([
  ...RENDERED_SETTING_PATHS,
  ...Object.keys(OMITTED_SETTING_PATHS),
]);
