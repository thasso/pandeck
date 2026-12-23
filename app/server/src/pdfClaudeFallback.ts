/**
 * Wires the `convert_pdf` scanned-PDF fallback (`documentConversion.ts`) to the
 * in-process Claude Agent SDK one-shot. The bytes are sent as a Claude document
 * block; model, thinking level, timeout, and the master enable switch come from
 * the `pdfConversion` app settings. It runs as a Claude account's login under
 * DATA_DIR (the routed one unless one is named). Registered once at startup.
 */
import { Buffer } from "node:buffer";
import {
  CLAUDE_SDK_PROVIDER,
  unavailableHarnessReason,
} from "@assistant/shared";
import { CLAUDE_SDK_DISABLED_MESSAGE } from "./harnesses/claudeModelResolution.ts";
import { EmptyAnswerError, runOneShot } from "./harnesses/oneShot.ts";
import { PDF_MIME, setPdfClaudeFallback } from "./documentConversion.ts";
import { getSettings } from "./settings.ts";
import {
  listCredentialProfiles,
  noAccountError,
} from "./credentialProfiles.ts";
import {
  ModelUnavailableOnAccountError,
  NoEnabledAccountError,
} from "./settingsModelSlots.ts";

const SYSTEM_PROMPT = `You transcribe a PDF document into clean, faithful GitHub-flavored Markdown.

- Reproduce the document's text and structure: headings, paragraphs, lists, and tables.
- Use Markdown tables for tabular data and preserve reading order across columns/pages.
- Do not summarize, translate, editorialize, or invent content that is not in the document.
- Omit page furniture (running headers/footers, page numbers) unless it carries meaning.
- Output only the Markdown transcription, with no preamble or commentary.`;

const USER_PROMPT =
  "Transcribe the attached PDF document to Markdown, following the rules exactly.";

/** Register the Claude document-block fallback used for scanned/image PDFs. */
export function registerPdfClaudeFallback(): void {
  setPdfClaudeFallback(async ({ bytes }) => {
    const appSettings = getSettings();
    const settings = appSettings.pdfConversion;
    if (!settings.fallbackEnabled) return null;
    const unavailable = unavailableHarnessReason(undefined, settings.provider);
    if (unavailable) return { unavailable };
    if (!appSettings.claudeSdk.enabled)
      return { unavailable: CLAUDE_SDK_DISABLED_MESSAGE };
    if (
      !listCredentialProfiles().some((profile) => profile.provider === "claude")
    )
      return { unavailable: noAccountError("claude").message };
    let run: Awaited<ReturnType<typeof runOneShot>>;
    try {
      run = await runOneShot({
        model: { provider: CLAUDE_SDK_PROVIDER, modelId: settings.modelId },
        thinkingLevel: settings.thinkingLevel,
        credentialProfileId: settings.credentialProfileId,
        systemPrompt: SYSTEM_PROMPT,
        prompt: USER_PROMPT,
        documents: [
          {
            mimeType: PDF_MIME,
            dataBase64: Buffer.from(bytes).toString("base64"),
          },
        ],
        timeoutMs: settings.timeoutMs,
        timeoutMessage: "PDF Claude fallback timed out.",
      });
    } catch (err) {
      // A transcript without text is "no text", which the conversion reports.
      if (err instanceof EmptyAnswerError) return null;
      // PA refused before any provider call (the Claude SDK is off, no account
      // can run the model, or every Claude account is disabled): the
      // conversion degrades and says why.
      if (
        err instanceof ModelUnavailableOnAccountError ||
        err instanceof NoEnabledAccountError
      )
        return { unavailable: err.message };
      throw err;
    }
    const { text, failure } = run;
    // A transcript cut short by an error must not stand in for the document.
    if (failure !== undefined) throw new Error(failure);
    return { markdown: text.trim() };
  });
}
