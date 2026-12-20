/**
 * The signed-in user's Claude, OpenAI and OpenAI-compatible accounts on the
 * gateway page (Task-1402 B2, Task-1617): the list with each login account's
 * needs-login state and each compatible account's endpoint, Add (a login's
 * first login opens in the dialog, D5; a compatible account opens its form),
 * Log in again, Edit (compatible), and Remove after a confirmation. Logins
 * render in B1's `AccountLoginDialogView`, the same view Pandeck's Settings
 * uses.
 */
import {
  lazy,
  Suspense,
  useCallback,
  useState,
  type SyntheticEvent,
} from "react";
import { Pencil, RefreshCw, Server, Trash2 } from "lucide-react";
import { ProviderMark } from "../components/common/ProviderMark.tsx";
import type {
  GatewayUiAccount,
  GatewayUiCompatAccount,
  GatewayUiCompatSave,
  GatewayUiCompatSaveRequest,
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
import type { GatewayLogin } from "./useGatewayLogin.ts";
import type {
  GatewayCompatDialogProps,
  GatewayCompatTarget,
} from "./GatewayCompatDialog.tsx";
import { GatewayRow } from "./GatewayRow.tsx";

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
}

/** A compatible account's key and models, as its row's second line says. */
function compatDetail({ endpoint }: GatewayUiCompatAccount): string {
  const key = endpoint.apiKeyConfigured ? "Key stored." : "No key.";
  const count = endpoint.models.length;
  const models =
    count === 0
      ? "No models yet: press Test in Pandeck Settings."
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
}: GatewayAccountsProps) {
  const [name, setName] = useState("");
  const [compat, setCompat] = useState<GatewayCompatTarget | null>(null);
  /** The last compatible save the gateway did not confirm. */
  const [unconfirmed, setUnconfirmed] = useState<string | null>(null);
  const [removing, setRemoving] = useState<GatewayUiAccount | null>(null);
  const [removeBusy, setRemoveBusy] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);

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
                    <span className="block">{compatDetail(account)}</span>
                  </>
                }
                primary={{
                  id: "edit",
                  label: "Edit",
                  icon: <Pencil />,
                  onSelect: () => setCompat({ kind: "edit", account }),
                }}
                menuLabel={`More actions for ${account.name}`}
                menu={removeMenu(account)}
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
