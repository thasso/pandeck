/**
 * The signed-in user's Claude, OpenAI and OpenAI-compatible accounts on the
 * gateway page (Task-1402 B2, Task-1617): the list with each login account's
 * needs-login state and each compatible account's endpoint, Add (a login's
 * first login opens in the dialog, D5; a compatible account opens its form),
 * Log in again, Edit and Discover models (compatible, Task-1617 PR2), and
 * Remove after a confirmation. Logins render in B1's `AccountLoginDialogView`,
 * the same view Pandeck's Settings uses.
 */
import {
  lazy,
  Suspense,
  useCallback,
  useState,
  type SyntheticEvent,
} from "react";
import { Pencil, RefreshCw, Search, Server, Trash2 } from "lucide-react";
import { ProviderMark } from "../components/common/ProviderMark.tsx";
import type {
  GatewayUiAccount,
  GatewayUiCompatAccount,
  GatewayUiCompatSave,
  GatewayUiCompatSaveRequest,
  GatewayUiCompatTest,
  GatewayUiError,
  GatewayUiProvider,
} from "@assistant/shared/gatewayUi";
import { AccountLoginDialogView } from "../components/AccountLoginDialogView.tsx";
import { ConfirmDialog } from "../components/common/dialogs.tsx";
import {
  EmptyBox,
  ErrorNote,
  PaneLoading,
} from "../components/common/load.tsx";
import { Badge } from "../components/ui/badge.tsx";
import { Button } from "../components/ui/button.tsx";
import { Field, FieldLabel } from "../components/ui/field.tsx";
import { Input } from "../components/ui/input.tsx";
import type { LoadState } from "../lib/loadState.ts";
import { GatewayApiError } from "./gatewayApi.ts";
import type { GatewayLogin } from "./useGatewayLogin.ts";
import type {
  GatewayCompatDialogProps,
  GatewayCompatTarget,
} from "./GatewayCompatDialog.tsx";
import { GatewayRow } from "./GatewayRow.tsx";
import { VAULT_WRITE_UNKNOWN_TEXT } from "./vaultWriteText.ts";

/**
 * The compatible account form loads on its first open, outside the entry
 * chunk (the page's chunk budget, Task-1573). A chunk that fails to load
 * says so in the card instead of the form; the page must reload to retry.
 */
const GatewayCompatDialog = lazy(() =>
  import("./GatewayCompatDialog.tsx").then(
    (m) => ({ default: m.GatewayCompatDialog }),
    () => ({ default: CompatDialogUnavailable }),
  ),
);

function CompatDialogUnavailable({ onClose }: GatewayCompatDialogProps) {
  return (
    <ErrorNote
      message="The account form could not be loaded. Reload the page to try again."
      retryLabel="Close"
      onRetry={onClose}
    />
  );
}

const PROVIDER_LABEL: Record<GatewayUiProvider, string> = {
  claude: "Claude",
  "openai-codex": "OpenAI",
};

export interface GatewayAccountsProps {
  accounts: LoadState<GatewayUiAccount[]>;
  login: GatewayLogin;
  /** Removes the account; rejects when the gateway did not. */
  remove: (accountId: string) => Promise<void>;
  /** Creates or edits a compatible account; rejects with the refusal. */
  saveCompat: (
    request: GatewayUiCompatSaveRequest,
  ) => Promise<GatewayUiCompatSave>;
  /** Discovers a compatible account's models; rejects with the refusal. */
  discoverCompat: (accountId: string) => Promise<GatewayUiCompatTest>;
}

/** Fixed text per discovery refusal; nothing from the gateway is shown. */
const DISCOVERY_REFUSAL_TEXT: Partial<Record<GatewayUiError["error"], string>> =
  {
    compat_unreachable:
      "The gateway's network cannot reach this endpoint (no DNS answer, no route or no connection). Check that the gateway host can reach it.",
    compat_tls:
      "The gateway reached the endpoint but could not establish a trusted HTTPS connection.",
    compat_rejected: "The endpoint refused the API key.",
    compat_not_found:
      "The endpoint has no model list at this base URL. Check the path, usually ending in /v1.",
    compat_failed: "The endpoint answered, but not with a usable model list.",
    compat_timeout: "The endpoint did not finish answering in time.",
    compat_invalid_models:
      "The endpoint's model list is too long or malformed, so the gateway kept nothing.",
    compat_credential_echo:
      "The endpoint's answer contained the API key; the gateway kept nothing.",
    compat_key_missing:
      "The gateway has no usable key for this account. Edit it and enter the key again.",
    compat_invalid_url:
      "Add a base URL to this account before discovering models.",
    compat_stale:
      "The account changed during discovery. Choose Discover models again.",
    vault_locked:
      "The gateway's vault is locked, so it cannot read the key. Ask its operator to unlock it.",
    vault_unavailable: VAULT_WRITE_UNKNOWN_TEXT,
    integration_busy:
      "Another change to your OpenAI-compatible accounts is still running. Try again.",
    unknown_account: "The gateway no longer has this account. Reload the page.",
    signed_out: "Your session ended. Reload the page and sign in again.",
  };

/** `compat_rejected` for an account that had no key when it was asked (D4). */
const DISCOVERY_REJECTED_KEYLESS_TEXT =
  "The endpoint refused the request. If it needs an API key, edit the account to add one.";

export const DISCOVERY_FAILED_TEXT =
  "Models could not be discovered. Try again.";

/** `keyed` is the row's key state when the discovery was asked, not now. */
function discoveryRefusalText(err: unknown, keyed: boolean): string {
  const code = err instanceof GatewayApiError ? err.code : undefined;
  if (code === "compat_rejected" && !keyed)
    return DISCOVERY_REJECTED_KEYLESS_TEXT;
  return (
    (code && Object.hasOwn(DISCOVERY_REFUSAL_TEXT, code)
      ? DISCOVERY_REFUSAL_TEXT[code]
      : undefined) ?? DISCOVERY_FAILED_TEXT
  );
}

/** A row's last discovery, until the next action on that row. */
type DiscoveryResult =
  { kind: "found"; models: number } | { kind: "refused"; message: string };

function discoveredText(models: number): string {
  const found = models === 1 ? "1 model" : `${models} models`;
  return `Discovered ${found}. This checks the model list, not a chat.`;
}

function discoveryNote(result: DiscoveryResult | undefined) {
  if (!result) return undefined;
  return result.kind === "found" ? (
    <p role="status" className="text-sm text-muted-foreground">
      {discoveredText(result.models)}
    </p>
  ) : (
    <ErrorNote message={result.message} />
  );
}

/** A compatible account's key and models, as its row's second line says. */
function compatDetail({ endpoint }: GatewayUiCompatAccount): string {
  const key = endpoint.apiKeyConfigured ? "Key stored." : "No key.";
  const count = endpoint.models.length;
  const models =
    count === 0
      ? "No models yet: choose Discover models."
      : count === 1
        ? "1 model."
        : `${count} models.`;
  return `${key} ${models}`;
}

export function GatewayAccounts({
  accounts,
  login,
  remove,
  saveCompat,
  discoverCompat,
}: GatewayAccountsProps) {
  const [name, setName] = useState("");
  const [compat, setCompat] = useState<GatewayCompatTarget | null>(null);
  /** The last compatible save the gateway did not confirm. */
  const [unconfirmed, setUnconfirmed] = useState<string | null>(null);
  const [removing, setRemoving] = useState<GatewayUiAccount | null>(null);
  const [removeBusy, setRemoveBusy] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);
  /** The account whose discovery runs; one at a time on this page. */
  const [discovering, setDiscovering] = useState<string | null>(null);
  const [discoveries, setDiscoveries] = useState<
    Record<string, DiscoveryResult>
  >({});

  const settleDiscovery = (accountId: string, result?: DiscoveryResult) =>
    setDiscoveries((current) => {
      const next = { ...current };
      if (result) next[accountId] = result;
      else delete next[accountId];
      return next;
    });

  const discover = (account: GatewayUiCompatAccount) => {
    if (discovering !== null) return;
    // The refusal's wording follows the key state the request was made with.
    const keyed = account.endpoint.apiKeyConfigured;
    settleDiscovery(account.id);
    setDiscovering(account.id);
    discoverCompat(account.id).then(
      ({ models }) => {
        setDiscovering(null);
        settleDiscovery(account.id, { kind: "found", models });
      },
      (err: unknown) => {
        setDiscovering(null);
        settleDiscovery(account.id, {
          kind: "refused",
          message: discoveryRefusalText(err, keyed),
        });
      },
    );
  };

  const add = (provider: GatewayUiProvider) => {
    const trimmed = name.trim();
    login.open({
      provider,
      accountName: trimmed || PROVIDER_LABEL[provider],
      ...(trimmed ? { name: trimmed } : {}),
    });
    setName("");
  };

  const addCompat = () => {
    setCompat({ kind: "add", name: name.trim() });
    setName("");
  };

  const confirmRemove = useCallback(() => {
    if (!removing) return;
    setRemoveBusy(true);
    setRemoveError(null);
    remove(removing.id).then(
      () => {
        setRemoveBusy(false);
        setRemoving(null);
      },
      () => {
        setRemoveBusy(false);
        setRemoveError("The account could not be removed. Try again.");
      },
    );
  }, [remove, removing]);

  // Refreshing or a failed refresh keeps what is on screen.
  const list =
    accounts.status === "idle" || accounts.status === "loading"
      ? undefined
      : accounts.data;
  const removeMenu = (account: GatewayUiAccount) => [
    {
      id: "remove",
      label: "Remove account",
      icon: <Trash2 />,
      destructive: true,
      onSelect: () => {
        settleDiscovery(account.id);
        setRemoveError(null);
        setRemoving(account);
      },
    },
  ];

  return (
    <section
      aria-label="Accounts"
      className="flex flex-col gap-4 rounded-xl border border-border bg-card p-5 shadow-sm"
    >
      <h2 className="-mx-5 border-b border-border px-5 pb-3 text-base font-semibold">
        Accounts
      </h2>
      {accounts.status === "loading" || accounts.status === "idle" ? (
        <PaneLoading />
      ) : null}
      {accounts.status === "error" ? (
        <ErrorNote message="The accounts could not be loaded. Reload the page to try again." />
      ) : null}
      {unconfirmed ? <ErrorNote message={unconfirmed} /> : null}
      {list && list.length === 0 ? (
        <EmptyBox>
          No accounts yet. Add a Claude, OpenAI or OpenAI-compatible account
          below.
        </EmptyBox>
      ) : null}
      {list && list.length > 0 ? (
        <div role="list">
          {list.map((account) =>
            account.provider === "openai-compatible" ? (
              <GatewayRow
                key={account.id}
                title={account.name}
                subtitle={
                  <>
                    OpenAI-compatible,{" "}
                    {account.endpoint.baseUrl || "no base URL yet"}
                    <span className="block">
                      {discovering === account.id
                        ? "Discovering models…"
                        : compatDetail(account)}
                    </span>
                  </>
                }
                primary={{
                  id: "edit",
                  label: "Edit",
                  icon: <Pencil />,
                  onSelect: () => {
                    settleDiscovery(account.id);
                    setCompat({ kind: "edit", account });
                  },
                }}
                menuLabel={`More actions for ${account.name}`}
                menu={[
                  {
                    id: "discover",
                    label: "Discover models",
                    icon: <Search />,
                    disabled:
                      account.endpoint.baseUrl === "" || discovering !== null,
                    onSelect: () => discover(account),
                  },
                  ...removeMenu(account),
                ]}
                note={discoveryNote(discoveries[account.id])}
              />
            ) : (
              <GatewayRow
                key={account.id}
                title={account.name}
                subtitle={PROVIDER_LABEL[account.provider]}
                status={
                  account.needsLogin ? (
                    <Badge variant="warning">Needs login</Badge>
                  ) : (
                    <Badge variant="success">Connected</Badge>
                  )
                }
                primary={{
                  id: "login",
                  label: "Reconnect",
                  icon: <RefreshCw />,
                  onSelect: () =>
                    login.open({
                      provider: account.provider,
                      accountName: account.name,
                      accountId: account.id,
                    }),
                }}
                primaryEmphasis={account.needsLogin}
                menuLabel={`More actions for ${account.name}`}
                menu={removeMenu(account)}
              />
            ),
          )}
        </div>
      ) : null}
      <form
        className="-mx-5 -mb-5 mt-1 flex flex-col gap-3 rounded-b-xl border-t border-border bg-muted/40 px-5 py-4"
        onSubmit={(event: SyntheticEvent<HTMLFormElement>) =>
          event.preventDefault()
        }
      >
        <h3 className="text-sm font-semibold">Add an account</h3>
        <Field>
          <FieldLabel htmlFor="gateway-account-name">
            New account name (optional)
          </FieldLabel>
          <Input
            id="gateway-account-name"
            value={name}
            maxLength={80}
            onChange={(event) => setName(event.target.value)}
            placeholder="Work"
          />
        </Field>
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="outline" onClick={() => add("claude")}>
            <ProviderMark brand="anthropic" />
            Add Claude
          </Button>
          <Button
            type="button"
            variant="outline"
            onClick={() => add("openai-codex")}
          >
            <ProviderMark brand="openai" />
            Add OpenAI
          </Button>
          <Button type="button" variant="outline" onClick={addCompat}>
            <Server />
            Add OpenAI-compatible
          </Button>
        </div>
      </form>
      {compat ? (
        <Suspense fallback={<PaneLoading />}>
          <GatewayCompatDialog
            key={compat.kind === "edit" ? compat.account.id : "add"}
            target={compat}
            save={saveCompat}
            onSaved={() => setUnconfirmed(null)}
            onUnconfirmed={setUnconfirmed}
            onClose={() => setCompat(null)}
          />
        </Suspense>
      ) : null}
      {login.dialog ? (
        <AccountLoginDialogView
          provider={login.dialog.provider}
          accountName={login.dialog.accountName}
          status={login.dialog.status}
          output={login.dialog.output}
          device={login.dialog.device}
          error={login.dialog.error}
          cancelUnconfirmed={login.dialog.cancelUnconfirmed}
          cancelling={login.dialog.cancelling}
          cancelledHere={login.dialog.cancelledHere}
          submit={login.submit}
          cancel={login.cancel}
          onClose={login.close}
        />
      ) : null}
      {removing ? (
        <ConfirmDialog
          title={`Remove ${removing.name}?`}
          body={
            removing.provider === "openai-compatible"
              ? "The gateway forgets this account and its key. Pandeck clients lose it too."
              : "The gateway forgets this account and its login. Pandeck clients lose it too."
          }
          confirmLabel="Remove"
          danger
          busy={removeBusy}
          error={removeError}
          onConfirm={confirmRemove}
          onCancel={() => setRemoving(null)}
        />
      ) : null}
    </section>
  );
}
