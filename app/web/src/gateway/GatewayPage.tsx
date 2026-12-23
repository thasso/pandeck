import { Component, lazy, Suspense, type ReactNode } from "react";
import type {
  GatewayUiMe,
  GatewayUiSigninCode,
} from "@assistant/shared/gatewayUi";
import {
  ErrorNote,
  PaneLoading,
  Skeleton,
} from "../components/common/load.tsx";
import { LinkButton } from "../components/common/LinkButton.tsx";
import { Button } from "../components/ui/button.tsx";
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "../components/ui/card.tsx";
import {
  GatewayAccounts,
  type GatewayAccountsProps,
} from "./GatewayAccounts.tsx";
import type { GatewayAtlassianProps } from "./GatewayAtlassian.tsx";
import type { GatewayApiKeyProps } from "./GatewayApiKey.tsx";
import type { GatewayForgejoProps } from "./GatewayForgejo.tsx";
import type { GatewayCoderProps } from "./GatewayCoder.tsx";
import { GatewayClients, type GatewayClientsProps } from "./GatewayClients.tsx";
import type { GatewayPandeckProps } from "./GatewayPandeck.tsx";
import {
  GatewayRequests,
  type GatewayRequestsProps,
} from "./GatewayRequests.tsx";
import type { GatewayGithubProps } from "./GatewayGithub.tsx";
import type { GatewayGoogleProps } from "./GatewayGoogle.tsx";
import type { GatewaySlackProps } from "./GatewaySlack.tsx";
import { GatewayTools, type GatewayToolsProps } from "./GatewayTools.tsx";
import {
  GatewayMcpConnections,
  type GatewayMcpConnectionsProps,
} from "./GatewayMcpConnections.tsx";
import logoUrl from "../../public/icon.svg";
import { LogOut } from "lucide-react";

/**
 * The integration sections load on demand (Task-1573): with them the page's
 * one chunk passed the 500 kB chunk budget (`app/web/CLAUDE.md`). Each comes
 * in by a literal local path (`gatewayImports.test.ts`), emitted under `assets/`
 * and served from the page's own origin like the entry.
 */
const SECTIONS_LOADING = "Loading integrations…";
const GatewayPandeck = lazy(() =>
  import("./GatewayPandeck.tsx").then((m) => ({ default: m.GatewayPandeck })),
);
const GatewayAtlassian = lazy(() =>
  import("./GatewayAtlassian.tsx").then((m) => ({
    default: m.GatewayAtlassian,
  })),
);
const GatewaySlack = lazy(() =>
  import("./GatewaySlack.tsx").then((m) => ({ default: m.GatewaySlack })),
);
const GatewayGithub = lazy(() =>
  import("./GatewayGithub.tsx").then((m) => ({ default: m.GatewayGithub })),
);
const GatewayGoogle = lazy(() =>
  import("./GatewayGoogle.tsx").then((m) => ({ default: m.GatewayGoogle })),
);
const GatewayForgejo = lazy(() =>
  import("./GatewayForgejo.tsx").then((m) => ({ default: m.GatewayForgejo })),
);
const GatewayCoder = lazy(() =>
  import("./GatewayCoder.tsx").then((m) => ({ default: m.GatewayCoder })),
);
const GatewayApiKey = lazy(() =>
  import("./GatewayApiKey.tsx").then((m) => ({ default: m.GatewayApiKey })),
);

/**
 * A section chunk that fails to load (a network blip, an old chunk URL after
 * a redeploy) says so in place of the sections; the header, sign-out and the
 * eager sections stay. A rejected lazy import stays rejected until the page
 * reloads, so the one action is Reload.
 */
class SectionsBoundary extends Component<
  { children: ReactNode; message?: string },
  { failed: boolean }
> {
  override state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  override render() {
    if (!this.state.failed) return this.props.children;
    return (
      <ErrorNote
        message={
          this.props.message ??
          "The integration sections could not be loaded. Reload the page to try again."
        }
        retryLabel="Reload"
        onRetry={() => window.location.reload()}
      />
    );
  }
}

export type GatewayPageState =
  | { kind: "loading" }
  | {
      kind: "signedOut";
      signin?: GatewayUiSigninCode;
      /** A machine's enrollment link was opened; it waits for sign-in. */
      enrollmentWaiting?: boolean;
      /** A harness's sign-in request was opened; it waits for sign-in. */
      mcpAuthorizeWaiting?: boolean;
      /** Atlassian answered after the gateway session had ended. */
      atlassianSignedOut?: boolean;
      /** Slack answered after the gateway session had ended. */
      slackSignedOut?: boolean;
      /** GitHub answered after the gateway session had ended. */
      githubSignedOut?: boolean;
      /** Google answered after the gateway session had ended. */
      googleSignedOut?: boolean;
    }
  | { kind: "signedIn"; me: GatewayUiMe }
  | { kind: "unavailable" };

/** Fixed text per sign-in code; nothing from the URL is shown. */
const SIGNIN_TEXT: Record<GatewayUiSigninCode, string> = {
  denied: "This account may not use this gateway.",
  expired:
    "The sign-in took too long or was started in another browser. Sign in again.",
  failed: "The sign-in did not complete. Try again.",
  busy: "The gateway has too many sign-ins right now. Try again in a few minutes.",
};

/** The one Atlassian callback code shown signed out (Task-1411). */
const ATLASSIAN_SIGNED_OUT_TEXT =
  "Your gateway session ended before Atlassian answered. Sign in, then use Sign in with Atlassian again.";

/** The one Slack callback code shown signed out (Task-1453). */
const SLACK_SIGNED_OUT_TEXT =
  "Your gateway session ended before Slack answered. Sign in, then use Sign in with Slack again.";

/** The one Google callback code shown signed out (Task-1573). */
const GOOGLE_SIGNED_OUT_TEXT =
  "Your gateway session ended before Google answered. Sign in, then use Connect Google again.";

/** The one GitHub callback code shown signed out (Task-1445). */
const GITHUB_SIGNED_OUT_TEXT =
  "Your gateway session ended before GitHub answered. Sign in, then use Connect GitHub again.";

export interface GatewayPageProps {
  state: GatewayPageState;
  onSignOut: () => void;
  signingOut: boolean;
  /** The signed-in user's accounts and logins. */
  accounts?: GatewayAccountsProps | undefined;
  /** Open Pandeck (AISYS-18), shown when `/api/me` says it is offered. */
  pandeck?: GatewayPandeckProps | undefined;
  /** The signed-in user's Atlassian credential (Task-1405). */
  atlassian?: GatewayAtlassianProps | undefined;
  /** The signed-in user's Slack connection (Task-1453). */
  slack?: GatewaySlackProps | undefined;
  /** The signed-in user's GitHub connection (Task-1445). */
  github?: GatewayGithubProps | undefined;
  /** The signed-in user's Google connection (Task-1573). */
  google?: GatewayGoogleProps | undefined;
  /** The signed-in user's Forgejo token (Task-1607). */
  forgejo?: GatewayForgejoProps | undefined;
  coder?: GatewayCoderProps | undefined;
  /** The signed-in user's Context7, Brave Search (Task-1609) and Tempo (Task-1608) API keys. */
  apiKeys?: GatewayApiKeyProps[] | undefined;
  /** The signed-in user's clients and MCP tokens (Task-1405). */
  clients?: GatewayClientsProps | undefined;
  /** The signed-in user's clients' request log (Task-1430). */
  requests?: GatewayRequestsProps | undefined;
  /** The signed-in user's tool switches (Task-1551). */
  tools?: GatewayToolsProps | undefined;
  /** The signed-in user's direct `/mcp` connections. */
  mcpConnections?: GatewayMcpConnectionsProps | undefined;
}

/**
 * The gateway's own page (Task-1402, Task-1405, Task-1430, Task-1453,
 * Task-1445, Task-1573, Task-1607): sign in with the deployment's provider,
 * see who you are, your accounts, your Jira credential, your Slack, GitHub
 * and Google connections and your Forgejo token where the gateway offers
 * them, your clients, which gateway tools they see (Task-1551) and their
 * requests, sign out. Its own entry, served by the edge; no
 * Pandeck store, socket, router or token.
 */
export function GatewayPage({
  state,
  onSignOut,
  signingOut,
  accounts,
  pandeck,
  atlassian,
  slack,
  github,
  google,
  forgejo,
  coder,
  apiKeys,
  clients,
  requests,
  tools,
  mcpConnections,
}: GatewayPageProps) {
  return (
    // `index.css` fixes html, body and #root to the viewport with overflow
    // hidden (the app shell scrolls its own panes), so this page scrolls itself.
    <div className="flex h-full flex-col overflow-y-auto bg-background text-foreground">
      <header className="sticky top-0 z-10 border-b border-border bg-card/80 backdrop-blur">
        <div className="mx-auto flex h-14 w-full max-w-4xl items-center gap-3 px-4">
          <img src={logoUrl} alt="" className="size-8 rounded-md" />
          <div className="flex flex-col">
            <span className="text-sm font-semibold">Pandeck gateway</span>
            <span className="text-xs text-muted-foreground">
              Accounts, logins and clients
            </span>
          </div>
          <div className="ml-auto flex items-center gap-3">
            {state.kind === "signedIn" ? (
              <>
                <span className="hidden text-sm text-muted-foreground sm:inline">
                  {state.me.email}
                </span>
                <Button
                  variant="ghost"
                  size="icon"
                  busy={signingOut}
                  onClick={onSignOut}
                  aria-label="Sign out"
                  title="Sign out"
                >
                  <LogOut />
                </Button>
              </>
            ) : null}
          </div>
        </div>
      </header>
      <main className="mx-auto flex w-full max-w-4xl flex-1 flex-col gap-6 px-4 py-8">
        {state.kind === "loading" ? <PaneLoading /> : null}
        {state.kind === "unavailable" ? (
          <ErrorNote message="The gateway cannot answer right now. Reload the page to try again." />
        ) : null}
        {state.kind === "signedOut" ? (
          <Card className="mx-auto mt-16 w-full max-w-md">
            <CardHeader>
              <CardTitle>Sign in</CardTitle>
              <CardDescription>
                Your accounts, logins and clients for Pandeck.
              </CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col gap-3">
              {state.signin ? (
                <ErrorNote message={SIGNIN_TEXT[state.signin]} />
              ) : null}
              {state.atlassianSignedOut ? (
                <ErrorNote message={ATLASSIAN_SIGNED_OUT_TEXT} />
              ) : null}
              {state.slackSignedOut ? (
                <ErrorNote message={SLACK_SIGNED_OUT_TEXT} />
              ) : null}
              {state.githubSignedOut ? (
                <ErrorNote message={GITHUB_SIGNED_OUT_TEXT} />
              ) : null}
              {state.googleSignedOut ? (
                <ErrorNote message={GOOGLE_SIGNED_OUT_TEXT} />
              ) : null}
              <p className="text-sm text-muted-foreground">
                {state.enrollmentWaiting
                  ? "A machine is waiting for your approval. Sign in to review it."
                  : state.mcpAuthorizeWaiting
                    ? "A harness asked to use your gateway tools. Sign in to review it."
                    : "Sign in to continue."}
              </p>
            </CardContent>
            <CardFooter>
              <LinkButton variant="default" size="default" href="/auth/login">
                Sign in
              </LinkButton>
            </CardFooter>
          </Card>
        ) : null}
        {state.kind === "signedIn" && state.me.pandeck && pandeck ? (
          <section
            aria-label="Pandeck"
            className="flex flex-col gap-4 rounded-xl border border-border bg-card p-5 shadow-sm"
          >
            <h2 className="-mx-5 border-b border-border px-5 pb-3 text-base font-semibold">
              Pandeck
            </h2>
            <p className="text-sm text-muted-foreground">
              Your own Pandeck runs in your personal workspace. The gateway
              opens it for you, and creates it the first time.
            </p>
            <SectionsBoundary message="Pandeck could not be loaded. Reload the page to try again.">
              <Suspense
                fallback={
                  <div role="status" aria-label="Loading Pandeck">
                    <Skeleton className="h-8 w-28" />
                  </div>
                }
              >
                <GatewayPandeck {...pandeck} />
              </Suspense>
            </SectionsBoundary>
          </section>
        ) : null}
        {state.kind === "signedIn" && accounts ? (
          <GatewayAccounts {...accounts} />
        ) : null}
        {state.kind === "signedIn" ? (
          <SectionsBoundary>
            <Suspense fallback={<PaneLoading label={SECTIONS_LOADING} />}>
              {atlassian ? <GatewayAtlassian {...atlassian} /> : null}
              {slack ? <GatewaySlack {...slack} /> : null}
              {github ? <GatewayGithub {...github} /> : null}
              {google ? <GatewayGoogle {...google} /> : null}
              {forgejo ? <GatewayForgejo {...forgejo} /> : null}
              {coder &&
              (coder.status.status === "error" ||
                ("data" in coder.status && coder.status.data)) ? (
                <GatewayCoder key={state.me.userId} {...coder} />
              ) : null}
              {apiKeys?.map((props) => (
                <GatewayApiKey key={props.service} {...props} />
              ))}
            </Suspense>
          </SectionsBoundary>
        ) : null}
        {state.kind === "signedIn" && clients ? (
          <GatewayClients {...clients} />
        ) : null}
        {state.kind === "signedIn" && tools ? (
          <GatewayTools {...tools} />
        ) : null}
        {state.kind === "signedIn" && mcpConnections ? (
          <GatewayMcpConnections {...mcpConnections} />
        ) : null}
        {state.kind === "signedIn" && requests ? (
          <GatewayRequests {...requests} />
        ) : null}
      </main>
    </div>
  );
}
