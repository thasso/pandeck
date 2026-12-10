/**
 * The signed-in user's tool switches on the gateway page (Task-1551): every
 * gateway tool with one cell per channel the gateway tells apart, Pandeck
 * (its client link) and /mcp. A cell is a switch that says whether it follows
 * the default or the user set it, with Reset for a set one, or "not
 * available" where that channel cannot run the tool. Rows are grouped by the
 * tool's integration (its name's prefix). The boundary text says what a
 * switch is and is not. Shown only where the gateway offers the policy (its
 * list answers; `null` otherwise). One change runs at a time.
 */
import { useCallback, useMemo, useRef, useState } from "react";
import type {
  GatewayUiError,
  GatewayUiToolCell,
  GatewayUiToolChannel,
  GatewayUiToolRow,
  GatewayUiTools,
  GatewayUiToolSet,
} from "@assistant/shared/gatewayUi";
import { ErrorNote, PaneLoading } from "../components/common/load.tsx";
import { Badge } from "../components/ui/badge.tsx";
import { Button } from "../components/ui/button.tsx";
import { Switch } from "../components/ui/switch.tsx";
import type { LoadState } from "../lib/loadState.ts";
import { GatewayApiError } from "./gatewayApi.ts";

export interface GatewayToolsProps {
  /** `null`: this gateway offers no tool switches. */
  tools: LoadState<GatewayUiTools | null>;
  set: (request: GatewayUiToolSet) => Promise<unknown>;
}

/** What a switch is, shown above the table (Task-1551 R3). */
export const TOOLS_BOUNDARY_TEXT =
  "These switches choose which gateway tools your machines see. They are configuration, not a security boundary: every program on an enrolled machine runs as you and can reach both Pandeck's link and /mcp, and an older Pandeck does not tell the gateway which of its own GitHub tools a request is for.";

const CHANNEL_LABEL: Record<GatewayUiToolChannel, string> = {
  pandeck: "Pandeck",
  mcp: "/mcp",
};

/** Fixed text per refusal; nothing else is shown. */
const REFUSAL_TEXT: Partial<Record<GatewayUiError["error"], string>> = {
  unknown_tool: "The gateway no longer has this tool. Reload the page.",
  unavailable_channel:
    "This tool cannot run on that channel any more. Reload the page.",
  unavailable: "The gateway could not save the change. Try again.",
  signed_out: "Your session ended. Reload the page and sign in again.",
};
const FALLBACK_TEXT = "The change could not be saved. Try again.";

function refusalText(err: unknown): string {
  const code = err instanceof GatewayApiError ? err.code : undefined;
  return (code && REFUSAL_TEXT[code]) || FALLBACK_TEXT;
}

/** The integration a tool belongs to: its name up to the first `_`. */
function groupOf(name: string): string {
  return name.split("_", 1)[0] ?? name;
}

function ToolCell({
  row,
  channel,
  busy,
  onSet,
}: {
  row: GatewayUiToolRow;
  channel: GatewayUiToolChannel;
  busy: boolean;
  onSet: (request: GatewayUiToolSet) => void;
}) {
  const cell: GatewayUiToolCell = row[channel];
  const label = `${row.name} for ${CHANNEL_LABEL[channel]}`;
  if (!cell.available)
    return (
      <span className="text-xs text-muted-foreground" aria-label={label}>
        not available
      </span>
    );
  return (
    <div className="flex items-center gap-2">
      <Switch
        size="sm"
        aria-label={label}
        checked={cell.enabled}
        disabled={busy}
        onCheckedChange={(enabled) =>
          onSet({ name: row.name, channel, enabled })
        }
      />
      {cell.source === "set" ? (
        <>
          <Badge variant="outline">set</Badge>
          <Button
            variant="ghost"
            size="xs"
            disabled={busy}
            aria-label={`Reset ${label} to the default`}
            onClick={() => onSet({ name: row.name, channel, enabled: null })}
          >
            Reset
          </Button>
        </>
      ) : (
        <span className="text-xs text-muted-foreground">default</span>
      )}
    </div>
  );
}

export function GatewayTools({ tools, set }: GatewayToolsProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** The change in flight, set before any re-render can disable a control. */
  const running = useRef(false);
  const data =
    tools.status === "ready" ||
    tools.status === "refreshing" ||
    tools.status === "error"
      ? tools.data
      : undefined;
  const groups = useMemo(() => {
    const out = new Map<string, GatewayUiToolRow[]>();
    for (const row of [...(data?.tools ?? [])].sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      const group = groupOf(row.name);
      out.set(group, [...(out.get(group) ?? []), row]);
    }
    return [...out.entries()];
  }, [data]);

  const onSet = useCallback(
    (request: GatewayUiToolSet) => {
      if (running.current) return;
      running.current = true;
      setBusy(true);
      setError(null);
      set(request).then(
        () => {
          running.current = false;
          setBusy(false);
        },
        (err: unknown) => {
          running.current = false;
          setBusy(false);
          setError(refusalText(err));
        },
      );
    },
    [set],
  );

  // This gateway offers no switches: no section.
  if (data === null) return null;
  return (
    <section
      aria-label="Tools"
      className="flex flex-col gap-4 rounded-xl border border-border bg-card p-5 shadow-sm"
    >
      <h2 className="-mx-5 border-b border-border px-5 pb-3 text-base font-semibold">
        Tools
      </h2>
      <p className="text-sm text-muted-foreground">{TOOLS_BOUNDARY_TEXT}</p>
      {tools.status === "loading" || tools.status === "idle" ? (
        <PaneLoading />
      ) : null}
      {tools.status === "error" ? (
        <ErrorNote message="The tools could not be loaded. Reload the page to try again." />
      ) : null}
      {error ? <ErrorNote message={error} /> : null}
      {groups.length > 0 ? (
        <div className="flex flex-col gap-4">
          {groups.map(([group, rows]) => (
            <div key={group} role="list" aria-label={group}>
              <div className="flex gap-2 border-b border-border/60 pb-1 text-xs font-medium text-muted-foreground">
                <span className="min-w-0 flex-1">{group}</span>
                <span className="w-36 shrink-0">{CHANNEL_LABEL.pandeck}</span>
                <span className="w-36 shrink-0">{CHANNEL_LABEL.mcp}</span>
              </div>
              {rows.map((row) => (
                <div
                  key={row.name}
                  role="listitem"
                  className="flex items-center gap-2 border-b border-border/60 py-2 last:border-b-0"
                >
                  <div className="flex min-w-0 flex-1 items-center gap-2">
                    <span className="truncate text-sm font-medium">
                      {row.name}
                    </span>
                    {row.effect === "write" ? (
                      <Badge variant="warning">write</Badge>
                    ) : null}
                  </div>
                  <div className="w-36 shrink-0">
                    <ToolCell
                      row={row}
                      channel="pandeck"
                      busy={busy}
                      onSet={onSet}
                    />
                  </div>
                  <div className="w-36 shrink-0">
                    <ToolCell
                      row={row}
                      channel="mcp"
                      busy={busy}
                      onSet={onSet}
                    />
                  </div>
                </div>
              ))}
            </div>
          ))}
        </div>
      ) : null}
    </section>
  );
}
