import type { AppSettings, SpeechToTextStatus } from "@assistant/shared";

/**
 * Whether a composer shows the dictation mic: the user switched it on AND the
 * server can transcribe. An instance without a model shows no mic at all; the
 * Voice settings page carries the reason instead.
 */
export function dictationShown(
  dictation:
    { enabled: boolean; status: SpeechToTextStatus | null } | undefined,
): boolean {
  return Boolean(dictation?.enabled && dictation.status?.configured);
}

/**
 * Whether the composer shows the Conversation toggle: conversation and spoken
 * replies are both switched on, and the host has streaming recognition and
 * speech synthesis. Transient blockers (no session, sending disabled, the mic
 * busy elsewhere, an insecure page) leave it visible but disabled.
 */
export function conversationShown(
  settings:
    Pick<AppSettings, "speechConversation" | "speechSynthesis"> | undefined,
  status: SpeechToTextStatus | null | undefined,
): boolean {
  return Boolean(
    settings?.speechConversation.enabled &&
    settings.speechSynthesis.enabled &&
    status?.conversation?.configured &&
    status.tts?.configured,
  );
}
