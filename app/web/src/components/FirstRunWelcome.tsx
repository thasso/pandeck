import { useEffect, useId, useMemo, useState } from "react";
import { ExternalLink } from "lucide-react";
import type {
  CredentialProfileProvider,
  DisplayMessage,
  GatewayClientStatus,
} from "@assistant/shared";
import type { FirstAccountStep } from "../lib/firstRun.ts";
import { welcomeGreeting } from "../lib/firstRun.ts";
import { AssistantMessage } from "./AssistantMessage.tsx";
import { ErrorNote, Spinner } from "./common/load.tsx";
import { LinkButton } from "./common/LinkButton.tsx";
import { ProviderIcon } from "./common/ProviderIcon.tsx";
import type { TranscriptViewPrefs } from "./transcriptView.ts";
import { Button } from "./ui/button.tsx";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "./ui/card.tsx";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemMedia,
  ItemTitle,
} from "./ui/item.tsx";

/** The greeting has text only, so no transcript flag changes what it shows. */
const WELCOME_VIEW: TranscriptViewPrefs = {
  showThinking: false,
  showTools: false,
  expandThinking: false,
  expandTools: false,
  wrapToolLines: false,
};

const KIND_COPY: Record<
  CredentialProfileProvider,
  { title: string; create: string; createLabel: string }
> = {
  claude: {
    title: "Claude",
    create: "Sign in with your Claude account.",
    createLabel: "Sign in",
  },
  "openai-codex": {
    title: "OpenAI",
    create: "Sign in with your ChatGPT plan to use OpenAI’s Codex models.",
    createLabel: "Sign in",
  },
  "openai-compatible": {
    title: "OpenAI-compatible endpoint",
    create: "Ollama, vLLM or a gateway, set up in Settings.",
    createLabel: "Set up",
  },
};

/** What a step's row says about the account it continues, and its button. */
function stepCopy(step: FirstAccountStep): {
  description: string;
  label: string;
} {
  const copy = KIND_COPY[step.kind];
  const name = step.profile ? `“${step.profile.name}”` : "";
  switch (step.action) {
    case "create":
      return { description: copy.create, label: copy.createLabel };
    case "enable":
      return { description: `${name} is turned off.`, label: "Turn on" };
    case "continue-sign-in":
      return {
        description: `${name} is still waiting for its sign-in.`,
        label: "Continue sign-in",
      };
    case "sign-in":
      return step.profile?.status === "error"
        ? {
            description: `${name} could not sign in.`,
            label: "Sign in again",
          }
        : { description: `${name} is not signed in yet.`, label: "Sign in" };
    case "enable-claude":
      return { description: `${name} is signed in.`, label: "Continue" };
    case "finish-endpoint":
      return {
        description: `${name} needs its address before it can run models.`,
        label: "Continue setup",
      };
  }
}

/**
 * @component FirstRunWelcome
 * @purpose The first screen of an install with no usable account: an
 * app-authored greeting rendered as an assistant message, then the card that
 * connects the first account.
 * @useWhen The New Session routes while no enabled account is signed in and
 * offering a model (`lib/firstRun.ts`). Transport-free: the host
 * (`FirstRunSetup`) creates accounts and runs the Settings sign-in flows.
 * @avoidWhen Managing established accounts; that is Settings' account list.
 * @intent Neither the greeting nor the card is stored or model-generated, and
 * a sign-in never happens in chat. On a gateway client the accounts are the
 * gateway's: until its link is up the card says it is connecting, and after
 * {@link GATEWAY_SLOW_MS} that it cannot reach the gateway; once connected,
 * the gateway's page is the way on when the gateway named one, with this
 * card's own sign-in behind "Connect one from here", and the card as in
 * standalone mode (saying where accounts are kept) when it did not.
 */
export function FirstRunWelcome({
  assistantName,
  gateway = null,
  steps,
  busyKind,
  error,
  onStep,
}: {
  /** The saved assistant name; an unsaved one is introduced as Larry. */
  assistantName: string;
  /** A gateway client's link (`gatewayStatus.client`); null on any other server. */
  gateway?: GatewayClientStatus | null;
  steps: readonly FirstAccountStep[];
  /** The kind whose step is running, so its button shows busy. */
  busyKind: CredentialProfileProvider | null;
  error: string | null;
  onStep: (step: FirstAccountStep) => void;
}) {
  const headingId = useId();
  const cardTitleId = useId();
  const [hereOpen, setHereOpen] = useState(false);
  const pageOrigin = gateway?.connected ? gateway.pageOrigin : undefined;
  const message = useMemo<DisplayMessage>(
    () => ({
      id: "first-run-welcome",
      role: "assistant",
      blocks: [
        {
          kind: "text",
          text: welcomeGreeting(
            assistantName,
            gateway === null
              ? undefined
              : !gateway.connected
                ? "connecting"
                : pageOrigin
                  ? "page"
                  : "here",
          ),
        },
      ],
    }),
    [assistantName, gateway, pageOrigin],
  );
  if (gateway && !gateway.connected)
    return (
      <WelcomeFrame headingId={headingId} message={message}>
        <GatewayConnecting />
      </WelcomeFrame>
    );
  const rows = (shown: readonly FirstAccountStep[]) =>
    shown.length > 0 ? (
      <AccountRows steps={shown} busyKind={busyKind} onStep={onStep} />
    ) : null;
  if (pageOrigin) {
    // Rows that continue an account the gateway already has stay in view:
    // turning on, finishing a sign-in or the Claude SDK switch are this
    // machine's. A new account is the gateway page's, or one from here.
    const continuing = steps.filter((step) => step.action !== "create");
    const creating = steps.filter((step) => step.action === "create");
    return (
      <WelcomeFrame headingId={headingId} message={message}>
        <Card className="w-full" aria-labelledby={cardTitleId}>
          <CardHeader>
            <CardTitle>
              <h2 id={cardTitleId}>Connect your AI subscription</h2>
            </CardTitle>
            <CardDescription>
              Your AI accounts live on your Pandeck gateway. Sign in to Claude
              or OpenAI on its page; this screen moves on by itself once an
              account is ready.
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col items-start gap-3">
            <LinkButton
              variant="default"
              size="default"
              href={pageOrigin}
              target="_blank"
              rel="noreferrer"
            >
              Open your gateway’s page <ExternalLink />
            </LinkButton>
            {rows(continuing)}
            {creating.length > 0 ? (
              hereOpen ? (
                rows(creating)
              ) : (
                <Button variant="ghost" onClick={() => setHereOpen(true)}>
                  Or connect one from here
                </Button>
              )
            ) : null}
            {error ? <ErrorNote message={error} /> : null}
          </CardContent>
        </Card>
      </WelcomeFrame>
    );
  }
  return (
    <WelcomeFrame headingId={headingId} message={message}>
      <Card className="w-full" aria-labelledby={cardTitleId}>
        <CardHeader>
          <CardTitle>
            <h2 id={cardTitleId}>Connect your first AI account</h2>
          </CardTitle>
          {gateway ? (
            // A gateway that named no page (none, or an older edge): this
            // card's sign-in is the only way on from here.
            <CardDescription>
              Accounts you connect here are kept on your Pandeck gateway, so
              every Pandeck you use can run them.
            </CardDescription>
          ) : null}
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          {rows(steps)}
          {error ? <ErrorNote message={error} /> : null}
        </CardContent>
      </Card>
    </WelcomeFrame>
  );
}

/** One row per account kind: what its account needs, and the button for it. */
function AccountRows({
  steps,
  busyKind,
  onStep,
}: {
  steps: readonly FirstAccountStep[];
  busyKind: CredentialProfileProvider | null;
  onStep: (step: FirstAccountStep) => void;
}) {
  return (
    <ItemGroup className="w-full gap-2">
      {steps.map((step) => {
        const { description, label } = stepCopy(step);
        const busy = busyKind === step.kind;
        return (
          <Item key={step.kind} variant="outline" role="listitem">
            <ItemMedia variant="icon">
              <ProviderIcon
                provider={step.kind}
                size={20}
                title={KIND_COPY[step.kind].title}
              />
            </ItemMedia>
            <ItemContent>
              <ItemTitle>{KIND_COPY[step.kind].title}</ItemTitle>
              {/* Whole, never clamped: it says what the row is, and a status
                  line carries the user's account name. */}
              <ItemDescription className="line-clamp-none">
                {description}
              </ItemDescription>
            </ItemContent>
            <ItemActions>
              <Button
                variant={step.action === "create" ? "outline" : "default"}
                busy={busy}
                disabled={busyKind !== null && !busy}
                aria-label={`${label}: ${KIND_COPY[step.kind].title}`}
                onClick={() => onStep(step)}
              >
                {label}
              </Button>
            </ItemActions>
          </Item>
        );
      })}
    </ItemGroup>
  );
}

/** The heading and greeting every welcome state shares, then its card. */
function WelcomeFrame({
  headingId,
  message,
  children,
}: {
  headingId: string;
  message: DisplayMessage;
  children: React.ReactNode;
}) {
  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-6 px-4 py-6">
      <section aria-labelledby={headingId} data-role="assistant">
        <h1 id={headingId} className="mb-3 text-xl font-semibold">
          Welcome to Pandeck
        </h1>
        <AssistantMessage message={message} view={WELCOME_VIEW} />
      </section>
      {children}
    </div>
  );
}

/** How long the gateway may take before the card says it cannot reach it. */
export const GATEWAY_SLOW_MS = 20_000;

/**
 * While a gateway client's link is not up: its accounts have not arrived, so
 * no account row could work yet. After {@link GATEWAY_SLOW_MS} it says so as
 * a failure; the link keeps redialling underneath, and the welcome moves on
 * by itself once it connects.
 */
function GatewayConnecting() {
  const titleId = useId();
  const [unreachable, setUnreachable] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setUnreachable(true), GATEWAY_SLOW_MS);
    return () => clearTimeout(timer);
  }, []);
  if (unreachable)
    return (
      <Card className="w-full" aria-labelledby={titleId}>
        <CardHeader>
          <CardTitle>
            <h2 id={titleId}>Can’t reach your Pandeck gateway</h2>
          </CardTitle>
          <CardDescription role="alert">
            Your AI accounts come from your gateway, and this Pandeck has not
            reached it yet. It keeps trying, and this screen moves on by itself
            once it connects. If it does not, ask whoever runs your gateway
            whether it is up.
          </CardDescription>
        </CardHeader>
      </Card>
    );
  return (
    <Card className="w-full" aria-labelledby={titleId} aria-busy="true">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Spinner size="md" />
          <h2 id={titleId}>Connecting to your Pandeck gateway</h2>
        </CardTitle>
        <CardDescription>
          Your AI accounts come from your gateway. This usually takes a few
          seconds.
        </CardDescription>
      </CardHeader>
    </Card>
  );
}
