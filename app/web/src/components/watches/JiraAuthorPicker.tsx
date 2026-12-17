import { useEffect, useRef, useState } from "react";
import type { JiraUserSearchResponse } from "@assistant/shared/watches";
import { searchJiraUsers } from "../../lib/jiraApi.ts";
import {
  failed,
  loadErrorMessage,
  loading,
  ready,
  type LoadState,
} from "../../lib/loadState.ts";
import type { WatchAuthorChoice } from "../../lib/watches.ts";
import { EmptyBox, ErrorNote, RefreshIndicator } from "../common/load.tsx";
import { Button } from "../ui/button.tsx";
import { FieldDescription, FieldError, FieldLabel } from "../ui/field.tsx";
import { Input } from "../ui/input.tsx";

const SEARCH_DELAY_MS = 300;

/** One query's people search. */
interface SearchState {
  query: string;
  load: LoadState<JiraUserSearchResponse>;
}

/**
 * @component JiraAuthorPicker
 * @purpose The Watch create form's author field (`docs/watches.md`): search
 *   Jira people by name and choose one, whose exact account ID the Watch
 *   keeps, or enter an account ID where search isn't allowed.
 * @useWhen Creating a Watch, by hand or after a posted comment.
 * @intent Only a chosen person or a typed account ID narrows the Watch.
 *   Search text that wasn't chosen from is not an author: the form refuses
 *   it rather than matching anyone. Each answer names the site it searched,
 *   and a newer query, a cleared one or a closed form drops older answers.
 */
export function JiraAuthorPicker({
  id,
  value,
  onChange,
  originSite,
  error,
  search = searchJiraUsers,
}: {
  id: string;
  value: WatchAuthorChoice;
  onChange: (next: WatchAuthorChoice) => void;
  /** The posted comment's site: people found elsewhere aren't offered. */
  originSite?: string | undefined;
  error?: string | undefined;
  search?: (
    query: string,
    signal: AbortSignal,
  ) => Promise<JiraUserSearchResponse>;
}) {
  const [state, setState] = useState<SearchState | null>(null);
  const [retry, setRetry] = useState(0);
  const latest = useRef(0);
  const query = value.kind === "any" ? value.query.trim() : "";
  useEffect(() => {
    const ticket = ++latest.current;
    if (!query) {
      setState(null);
      return;
    }
    const abort = new AbortController();
    const timer = window.setTimeout(() => {
      setState({ query, load: loading() });
      search(query, abort.signal).then(
        (answer) => {
          if (latest.current === ticket)
            setState({ query, load: ready(answer) });
        },
        (failure: unknown) => {
          if (abort.signal.aborted || latest.current !== ticket) return;
          setState({ query, load: failed(loadErrorMessage(failure)) });
        },
      );
    }, SEARCH_DELAY_MS);
    return () => {
      window.clearTimeout(timer);
      abort.abort();
    };
  }, [query, retry, search]);

  const errorId = `${id}-author-error`;
  if (value.kind === "person")
    return (
      <>
        <FieldLabel htmlFor={`${id}-author-change`}>Author</FieldLabel>
        <div className="flex min-w-0 flex-wrap items-center gap-2 rounded-md border border-border px-2 py-1.5 text-sm">
          <span className="min-w-0 flex-1">
            <span className="font-medium text-foreground">
              {value.displayName || "Unnamed Jira user"}
            </span>{" "}
            <span className="font-mono text-xs break-all text-muted-foreground">
              {value.accountId}
            </span>
          </span>
          <Button
            id={`${id}-author-change`}
            type="button"
            size="xs"
            variant="outline"
            onClick={() => onChange({ kind: "any", query: "" })}
          >
            Change
          </Button>
        </div>
        <FieldDescription>
          Only this person’s comments wake the Watch.
        </FieldDescription>
        {error ? <FieldError id={errorId}>{error}</FieldError> : null}
      </>
    );

  if (value.kind === "id")
    return (
      <>
        <FieldLabel htmlFor={`${id}-author`}>
          Author account ID (optional)
        </FieldLabel>
        <Input
          id={`${id}-author`}
          value={value.accountId}
          maxLength={128}
          autoComplete="off"
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? errorId : undefined}
          onChange={(event) =>
            onChange({ kind: "id", accountId: event.target.value })
          }
        />
        <FieldDescription>
          The exact Jira account ID. Leave blank to match any author except the
          connected Jira account.
        </FieldDescription>
        {error ? <FieldError id={errorId}>{error}</FieldError> : null}
        <Button
          type="button"
          size="xs"
          variant="link"
          className="self-start px-0"
          onClick={() => onChange({ kind: "any", query: "" })}
        >
          Search by name instead
        </Button>
      </>
    );

  // Only the current query's answer shows.
  const load = state && state.query === query ? state.load : null;
  const answer = load?.status === "ready" ? load.data : undefined;
  const searchError = load?.status === "error" ? load.error : undefined;
  const otherSite =
    answer && originSite !== undefined && answer.site !== originSite
      ? answer.site
      : undefined;
  const people = answer && !otherSite ? answer : undefined;
  return (
    <>
      <FieldLabel htmlFor={`${id}-author`}>Author (optional)</FieldLabel>
      <Input
        id={`${id}-author`}
        type="search"
        value={value.query}
        maxLength={100}
        autoComplete="off"
        placeholder="Search Jira people by name"
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? errorId : undefined}
        onChange={(event) =>
          onChange({ kind: "any", query: event.target.value })
        }
      />
      <FieldDescription>
        Leave blank to match any author except the connected Jira account.
      </FieldDescription>
      {error ? <FieldError id={errorId}>{error}</FieldError> : null}
      <div aria-live="polite" className="flex min-w-0 flex-col gap-1">
        {query && (!load || load.status === "loading") ? (
          <RefreshIndicator label="Searching Jira people" />
        ) : null}
        {searchError ? (
          <ErrorNote
            message={searchError}
            onRetry={() => setRetry((count) => count + 1)}
          />
        ) : null}
        {otherSite ? (
          <ErrorNote
            message={`Jira is now connected to ${otherSite}, not ${originSite} where the comment was posted.`}
          />
        ) : null}
        {people?.users.length === 0 ? (
          <EmptyBox variant="inline">No Jira people match “{query}”.</EmptyBox>
        ) : null}
        {people && people.users.length > 0 ? (
          <ul
            aria-label="Jira people found"
            className="flex max-h-40 min-w-0 flex-col overflow-y-auto rounded-md border border-border"
          >
            {people.users.map((user) => (
              <li key={user.accountId} className="min-w-0">
                <Button
                  type="button"
                  variant="ghost"
                  className="h-auto w-full min-w-0 justify-start px-2 py-1.5 text-left"
                  aria-label={`Choose ${user.displayName || "unnamed Jira user"}, account ${user.accountId}`}
                  onClick={() =>
                    onChange({
                      kind: "person",
                      accountId: user.accountId,
                      displayName: user.displayName,
                      site: people.site,
                    })
                  }
                >
                  <span className="flex min-w-0 flex-col">
                    <span className="truncate text-sm text-foreground">
                      {user.displayName || "Unnamed Jira user"}
                      {user.active ? "" : " (inactive)"}
                    </span>
                    <span className="truncate font-mono text-xs text-muted-foreground">
                      {user.accountId}
                    </span>
                  </span>
                </Button>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
      <Button
        type="button"
        size="xs"
        variant="link"
        className="self-start px-0"
        onClick={() => onChange({ kind: "id", accountId: "" })}
      >
        Enter an account ID instead
      </Button>
    </>
  );
}
