/**
 * Adds or edits one of the signed-in user's OpenAI-compatible accounts on the
 * gateway page (Task-1617). Add takes a name, the base URL, an optional key
 * and the thinking control; Edit changes the base URL, replaces or removes
 * the key and changes the thinking control (no rename). The key is typed
 * into a password field that is emptied when the save is pressed, before the
 * gateway answers, and never filled again; no answer carries it.
 *
 * Refusals show fixed text only. A save the gateway did not confirm
 * (`vault_unavailable`) may still land, so the dialog closes and hands the
 * card a fixed note instead of offering the same save again.
 */
import { useRef, useState, type SyntheticEvent } from "react";
import {
  GATEWAY_UI_COMPAT_FIELD_MAX_CHARS,
  type GatewayUiCompatAccount,
  type GatewayUiCompatSave,
  type GatewayUiCompatSaveRequest,
  type GatewayUiError,
} from "@assistant/shared/gatewayUi";
import {
  normalizeOpenAiCompatibleBaseUrl,
  OPENAI_COMPATIBLE_THINKING_FORMATS,
  openAiCompatibleApiKeyError,
  openAiCompatibleBaseUrlError,
} from "@assistant/shared/openAiCompatibleValidation";
import { ErrorNote } from "../components/common/load.tsx";
import { Button } from "../components/ui/button.tsx";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../components/ui/dialog.tsx";
import {
  Field,
  FieldDescription,
  FieldLabel,
} from "../components/ui/field.tsx";
import { Input } from "../components/ui/input.tsx";
import { NativeSelect } from "../components/ui/native-select.tsx";
import { GatewayApiError } from "./gatewayApi.ts";
import { VAULT_WRITE_UNKNOWN_TEXT } from "./vaultWriteText.ts";

/** What the dialog is for: a new account, or one the user has. */
export type GatewayCompatTarget =
  | { kind: "add"; name: string }
  | { kind: "edit"; account: GatewayUiCompatAccount };

export interface GatewayCompatDialogProps {
  target: GatewayCompatTarget;
  /** Creates or edits; rejects with the gateway's refusal. */
  save: (request: GatewayUiCompatSaveRequest) => Promise<GatewayUiCompatSave>;
  /** The gateway confirmed the save. */
  onSaved: () => void;
  /** The gateway did not confirm it: the dialog is gone, the card says this. */
  onUnconfirmed: (message: string) => void;
  onClose: () => void;
}

/** The note on every add and edit (user decision U2). */
export const COMPAT_NETWORK_NOTE =
  "The gateway calls this endpoint; it must be reachable from the gateway host.";

/** After an unconfirmed create, so a second create is a deliberate one. */
export const COMPAT_ADD_UNCONFIRMED_TEXT = `${VAULT_WRITE_UNKNOWN_TEXT} Reload the page before adding it again.`;

/** The account name's bound, as Pandeck's own accounts have it. */
const MAX_NAME_CHARS = 200;

/** Fixed text per save refusal; nothing from the gateway is shown. */
const REFUSAL_TEXT: Partial<Record<GatewayUiError["error"], string>> = {
  bad_request:
    "The gateway did not accept these details. Check them and try again.",
  compat_invalid_url:
    "The gateway did not accept this base URL. Use an http or https URL without a user name, query or fragment.",
  compat_invalid_key:
    "The gateway did not accept this API key. Paste it again, without spaces.",
  compat_stale:
    "The account changed while this was saved. Reload the page and try again.",
  unknown_account: "The gateway no longer has this account. Reload the page.",
  limit_reached:
    "You have as many OpenAI-compatible accounts as the gateway keeps. Remove one first.",
  integration_busy:
    "Another change to your OpenAI-compatible accounts is still running. Try again.",
  vault_locked:
    "The gateway's vault is locked, so it cannot keep a key. Ask its operator to unlock it.",
  signed_out: "Your session ended. Reload the page and sign in again.",
};

export const COMPAT_SAVE_FAILED_TEXT =
  "The account could not be saved. Try again.";

export const COMPAT_KEY_CLEARED_TEXT =
  "The API key field was cleared. Enter it again to save a new key.";

function refusalText(err: unknown): string {
  const code = err instanceof GatewayApiError ? err.code : undefined;
  const text =
    code && Object.hasOwn(REFUSAL_TEXT, code) ? REFUSAL_TEXT[code] : undefined;
  return typeof text === "string" ? text : COMPAT_SAVE_FAILED_TEXT;
}

export function GatewayCompatDialog({
  target,
  save,
  onSaved,
  onUnconfirmed,
  onClose,
}: GatewayCompatDialogProps) {
  const editing = target.kind === "edit" ? target.account : undefined;
  const [name, setName] = useState(target.kind === "add" ? target.name : "");
  const [baseUrl, setBaseUrl] = useState(editing?.endpoint.baseUrl ?? "");
  const [apiKey, setApiKey] = useState("");
  const [thinkingFormat, setThinkingFormat] = useState(
    editing?.endpoint.thinkingFormat ?? "none",
  );
  const [busy, setBusy] = useState<"save" | "clearKey" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [keyClearedNotice, setKeyClearedNotice] = useState(false);
  /** The save in flight, set before any re-render can disable a control. */
  const running = useRef(false);
  const keyStored = editing?.endpoint.apiKeyConfigured === true;
  const title = editing
    ? `Edit ${editing.name}`
    : "Add an OpenAI-compatible account";

  const submit = (clearKey: boolean) => {
    const typed = apiKey.trim();
    const hadEnteredKey = typed.length > 0;
    // Out of the field before anything is checked or sent, whatever the answer.
    setApiKey("");
    setKeyClearedNotice(false);
    if (running.current) return;
    const url = normalizeOpenAiCompatibleBaseUrl(baseUrl);
    const problem =
      (!editing && !name.trim()
        ? "Enter a name for the account."
        : undefined) ??
      (url ? openAiCompatibleBaseUrlError(url) : "Enter the base URL.") ??
      (typed && !clearKey ? openAiCompatibleApiKeyError(typed) : undefined);
    if (problem) {
      setError(problem);
      setKeyClearedNotice(hadEnteredKey);
      return;
    }
    const key = clearKey
      ? { clearApiKey: true }
      : typed
        ? { apiKey: typed }
        : {};
    const request: GatewayUiCompatSaveRequest = editing
      ? { accountId: editing.id, baseUrl: url, thinkingFormat, ...key }
      : { name: name.trim(), baseUrl: url, thinkingFormat, ...key };
    running.current = true;
    setBusy(clearKey ? "clearKey" : "save");
    setError(null);
    save(request).then(
      () => {
        running.current = false;
        setBusy(null);
        onSaved();
        onClose();
      },
      (err: unknown) => {
        running.current = false;
        setBusy(null);
        if (
          err instanceof GatewayApiError &&
          err.code === "vault_unavailable"
        ) {
          // It may still land: no second try from here.
          setKeyClearedNotice(false);
          onUnconfirmed(
            editing ? VAULT_WRITE_UNKNOWN_TEXT : COMPAT_ADD_UNCONFIRMED_TEXT,
          );
          onClose();
          return;
        }
        setError(refusalText(err));
        setKeyClearedNotice(hadEnteredKey);
      },
    );
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !running.current) onClose();
      }}
    >
      <DialogContent aria-label={title} className="sm:max-w-lg">
        <form
          aria-label={title}
          className="flex flex-col gap-4"
          onSubmit={(event: SyntheticEvent<HTMLFormElement>) => {
            event.preventDefault();
            submit(false);
          }}
        >
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>{COMPAT_NETWORK_NOTE}</DialogDescription>
          </DialogHeader>
          {editing ? null : (
            <Field>
              <FieldLabel htmlFor="gateway-compat-name">Name</FieldLabel>
              <Input
                id="gateway-compat-name"
                value={name}
                maxLength={MAX_NAME_CHARS}
                onChange={(event) => setName(event.target.value)}
                placeholder="Local LLM"
              />
            </Field>
          )}
          <Field>
            <FieldLabel htmlFor="gateway-compat-url">Base URL</FieldLabel>
            <Input
              id="gateway-compat-url"
              value={baseUrl}
              maxLength={GATEWAY_UI_COMPAT_FIELD_MAX_CHARS}
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => setBaseUrl(event.target.value)}
              placeholder="https://llm.example.net/v1"
            />
            {editing ? (
              <FieldDescription>
                A new URL clears the discovered models. Moving to another host
                also drops the stored key unless you enter one here.
              </FieldDescription>
            ) : null}
          </Field>
          <Field>
            <FieldLabel htmlFor="gateway-compat-key">
              {keyStored ? "New API key (optional)" : "API key (optional)"}
            </FieldLabel>
            <Input
              id="gateway-compat-key"
              type="password"
              value={apiKey}
              maxLength={GATEWAY_UI_COMPAT_FIELD_MAX_CHARS}
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => setApiKey(event.target.value)}
            />
            <FieldDescription>
              {keyStored
                ? "Leave it empty to keep the stored key."
                : "Leave it empty if the endpoint needs none. The gateway keeps it and never shows it again."}
            </FieldDescription>
          </Field>
          <Field>
            <FieldLabel htmlFor="gateway-compat-thinking">
              Thinking control
            </FieldLabel>
            <NativeSelect
              id="gateway-compat-thinking"
              value={thinkingFormat}
              onChange={(event) => setThinkingFormat(event.target.value)}
              className="w-full"
            >
              {OPENAI_COMPATIBLE_THINKING_FORMATS.map((format) => (
                <option key={format} value={format}>
                  {format === "none" ? "None: models do not reason" : format}
                </option>
              ))}
            </NativeSelect>
            <FieldDescription>
              How the endpoint takes a thinking level. With one set, every model
              of this endpoint offers thinking levels.
            </FieldDescription>
          </Field>
          {editing ? null : (
            <p className="text-sm text-muted-foreground">
              A new account has no models yet. Press Test for it in Pandeck
              Settings to discover them.
            </p>
          )}
          {error ? <ErrorNote message={error} /> : null}
          {keyClearedNotice ? (
            <ErrorNote message={COMPAT_KEY_CLEARED_TEXT} />
          ) : null}
          <DialogFooter>
            {keyStored ? (
              <Button
                type="button"
                variant="outline"
                className="sm:mr-auto"
                busy={busy === "clearKey"}
                disabled={busy !== null}
                onClick={() => submit(true)}
              >
                Remove key
              </Button>
            ) : null}
            <Button
              type="button"
              variant="ghost"
              disabled={busy !== null}
              onClick={onClose}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              busy={busy === "save"}
              disabled={busy !== null}
            >
              {editing ? "Save" : "Add account"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
