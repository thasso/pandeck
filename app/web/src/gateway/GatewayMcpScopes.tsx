/**
 * The tool scopes of a direct `/mcp` connection, one row per integration
 * with a Read and a Write box (where `/mcp` has tools of that kind). Used by
 * the consent dialog and the Connected apps card; the parent owns the
 * selection. A scope covers the integration's tools of that kind, including
 * ones the gateway adds later.
 */
import type { GatewayUiMcpScope } from "@assistant/shared/gatewayUi";
import { Checkbox } from "../components/ui/checkbox.tsx";

const INTEGRATION_LABEL: Record<string, string> = {
  confluence: "Confluence",
  github: "GitHub",
  google: "Google",
  jira: "Jira",
  slack: "Slack",
};

function integrationLabel(integration: string): string {
  return INTEGRATION_LABEL[integration] ?? integration;
}

export interface GatewayMcpScopesProps {
  scopes: GatewayUiMcpScope[];
  selected: ReadonlySet<string>;
  onChange: (next: Set<string>) => void;
  disabled?: boolean;
  /** Distinguishes the boxes' ids when several pickers are on the page. */
  idPrefix: string;
}

export function GatewayMcpScopes({
  scopes,
  selected,
  onChange,
  disabled = false,
  idPrefix,
}: GatewayMcpScopesProps) {
  const integrations = [...new Set(scopes.map((scope) => scope.integration))];
  const toggle = (scope: string, on: boolean) => {
    const next = new Set(selected);
    if (on) next.add(scope);
    else next.delete(scope);
    onChange(next);
  };
  return (
    <div role="list" aria-label="Tools" className="flex flex-col">
      {integrations.map((integration) => {
        const label = integrationLabel(integration);
        return (
          <div
            key={integration}
            role="listitem"
            className="flex items-center gap-4 border-b border-border/60 py-2 last:border-b-0"
          >
            <span className="min-w-0 flex-1 text-sm font-medium">{label}</span>
            {(["read", "write"] as const).map((effect) => {
              const scope = scopes.find(
                (entry) =>
                  entry.integration === integration && entry.effect === effect,
              );
              if (!scope)
                return <span key={effect} className="w-20 shrink-0" />;
              const id = `${idPrefix}-${scope.scope.replace(":", "-")}`;
              const count = scope.tools.length;
              return (
                <label
                  key={effect}
                  htmlFor={id}
                  title={scope.tools.join(", ")}
                  className="flex w-20 shrink-0 items-center gap-2 text-sm"
                >
                  <Checkbox
                    id={id}
                    aria-label={`${label} ${effect} (${count} ${count === 1 ? "tool" : "tools"})`}
                    checked={selected.has(scope.scope)}
                    disabled={disabled}
                    onCheckedChange={(checked) =>
                      toggle(scope.scope, checked === true)
                    }
                  />
                  {effect === "read" ? "Read" : "Write"}
                </label>
              );
            })}
          </div>
        );
      })}
    </div>
  );
}
