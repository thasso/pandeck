import type {
  GithubIssueApprovalBody,
  GithubIssueMutationOperation,
} from "@assistant/shared/githubMutation";
import {
  githubRequest,
  readIssueText,
  type GithubApiConfig,
} from "./githubClient.ts";
import { cleanLogins, isSelfAlias } from "./githubMutationNames.ts";
import {
  GithubMutationError,
  githubWrite,
  type GithubApplyHooks,
} from "./githubMutationErrors.ts";

export type GithubIssueMutationFields = {
  operation: GithubIssueMutationOperation;
  number?: number;
  title?: string;
  body?: string;
  state?: "open" | "closed";
  stateReason?: "completed" | "not_planned";
  labels?: string[];
  assignees?: string[];
  addLabels?: string[];
  removeLabels?: string[];
  addAssignees?: string[];
  removeAssignees?: string[];
  comment?: string;
};

type IssueText = { title: string; body: string };
interface IssuePrepareHooks {
  resolveSelf(
    config: GithubApiConfig,
    signal?: AbortSignal,
  ): Promise<string | null>;
  /** Optional card enrichment. No issue-text read when this hook is absent. */
  snapshot?(
    read: () => Promise<IssueText>,
    signal?: AbortSignal,
  ): Promise<IssueText | undefined>;
}

const LABEL_PAGE_SIZE = 100;
/** 500 labels, enough for any real repository's set; the check only warns. */
const MAX_LABEL_PAGES = 5;
/** The longest label name the gateway forwards in a remove-label path. */
const MAX_LABEL_CHARS = 256;

/** Whether `name` holds a C0 control character or DEL. */
function hasControlChar(name: string): boolean {
  return [...name].some((ch) => {
    const code = ch.charCodeAt(0);
    return code <= 0x1f || code === 0x7f;
  });
}

/** Trimmed, de-duplicated case-insensitively (GitHub label names are). */
function cleanLabels(values: readonly string[] | undefined): string[] {
  const out: string[] = [];
  for (const raw of values ?? []) {
    const name = String(raw).trim();
    if (name && !out.some((item) => item.toLowerCase() === name.toLowerCase()))
      out.push(name);
  }
  return out;
}

/**
 * Map each requested label onto the repository's own spelling, and report the
 * ones it lacks: GitHub silently CREATES a label it is asked to add.
 */
async function resolveLabels(
  config: GithubApiConfig,
  repoPath: string,
  requested: string[],
  signal?: AbortSignal,
): Promise<{ labels: string[]; missing: string[] }> {
  // Explicit pages on the repository's own path, not GitHub's `Link`: that
  // may name `/repositories/{id}/labels`, which the gateway does not forward
  // (Task-1450). A short page is the last; a missing `Link` alone is not.
  const items: Array<{ name?: string }> = [];
  for (let page = 1; page <= MAX_LABEL_PAGES; page++) {
    const res = await githubRequest<Array<{ name?: string }>>(
      config,
      "GET",
      `${repoPath}/labels`,
      {
        query: { per_page: LABEL_PAGE_SIZE, page },
        ...(signal !== undefined ? { signal } : {}),
      },
    );
    const batch = Array.isArray(res.data) ? res.data : [];
    items.push(...batch);
    if (batch.length < LABEL_PAGE_SIZE) break;
  }
  const known = new Map(
    items
      .map((item) => item.name)
      .filter((name): name is string => typeof name === "string")
      .map((name) => [name.toLowerCase(), name]),
  );
  return {
    labels: requested.map((name) => known.get(name.toLowerCase()) ?? name),
    missing: requested.filter((name) => !known.has(name.toLowerCase())),
  };
}

export function positiveIssueNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 1
    ? Math.trunc(value)
    : undefined;
}

/** Resolve and validate an issue mutation without writing to GitHub. */
export async function prepareIssueMutation(
  config: GithubApiConfig,
  params: GithubIssueMutationFields & { owner: string; repo: string },
  hooks: IssuePrepareHooks,
  signal?: AbortSignal,
): Promise<GithubIssueApprovalBody> {
  const { owner, repo, operation } = params;
  const repoName = `${owner}/${repo}`;
  const repoPath = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  if (!["create", "edit", "comment", "label"].includes(operation))
    throw new GithubMutationError(
      "operation must be create, edit, comment, or label.",
    );
  const number = positiveIssueNumber(params.number);
  if (operation !== "create" && number === undefined)
    throw new GithubMutationError(
      `${operation} needs the issue or pull-request number.`,
    );

  // Resolve the alias on the raw input, before stripping `@` would make
  // `@me` and the real account `me` indistinguishable.
  const rawPeople = {
    assignees: params.assignees ?? [],
    addAssignees: params.addAssignees ?? [],
    removeAssignees: params.removeAssignees ?? [],
  };
  if (Object.values(rawPeople).some((list) => list.some(isSelfAlias))) {
    const self = await hooks.resolveSelf(config, signal);
    if (!self)
      throw new GithubMutationError(
        "Could not resolve '@me': the configured GitHub token did not return an authenticated user.",
      );
    for (const [key, list] of Object.entries(rawPeople))
      rawPeople[key as keyof typeof rawPeople] = list.map((value) =>
        isSelfAlias(value) ? self : value,
      );
  }

  const body: GithubIssueApprovalBody = {
    kind: "githubIssue",
    operation,
    repo: repoName,
    ...(number !== undefined && operation !== "create" ? { number } : {}),
  };
  let addLabels: string[] = [];

  if (operation === "create") {
    const title = params.title?.trim();
    if (!title)
      throw new GithubMutationError("create needs a non-empty title.");
    body.title = title;
    const issueBody = params.body?.trim();
    if (issueBody) body.issueBody = issueBody;
    addLabels = cleanLabels(params.labels);
    const assignees = cleanLogins(rawPeople.assignees);
    if (assignees.length) body.assignees = assignees;
  } else if (operation === "comment") {
    const comment = params.comment?.trim();
    if (!comment)
      throw new GithubMutationError("comment needs non-empty comment text.");
    body.commentBody = comment;
  } else {
    addLabels = cleanLabels(params.addLabels);
    const removeLabels = cleanLabels(params.removeLabels);
    // WHATWG URL parsing collapses a `.` or `..` path segment even when
    // percent-encoded, so the DELETE would reach a different endpoint.
    const unaddressable = removeLabels.filter((name) => /^\.{1,2}$/.test(name));
    if (unaddressable.length)
      throw new GithubMutationError(
        `Cannot remove label ${unaddressable.map((name) => `'${name}'`).join(", ")}: GitHub's remove-label URL cannot address a name of only dots. Remove it in the GitHub UI.`,
      );
    // The gateway forwards no such name (Task-1450). Refuse before any write.
    const unforwardable = removeLabels.filter(
      (name) => [...name].length > MAX_LABEL_CHARS || hasControlChar(name),
    );
    if (unforwardable.length)
      throw new GithubMutationError(
        `Cannot remove label ${unforwardable.map((name) => JSON.stringify(name)).join(", ")}: a label to remove must have at most ${MAX_LABEL_CHARS} characters and no control characters.`,
      );
    if (removeLabels.length) body.removeLabels = removeLabels;
    if (operation === "edit") {
      const title = params.title?.trim();
      if (params.title !== undefined && !title)
        throw new GithubMutationError("title cannot be empty.");
      if (title) body.title = title;
      if (params.body !== undefined) body.issueBody = params.body;
      if (params.state) body.state = params.state;
      if (params.stateReason) {
        if (params.state !== "closed")
          throw new GithubMutationError(
            "stateReason applies only with state: closed.",
          );
        body.stateReason = params.stateReason;
      }
      const addAssignees = cleanLogins(rawPeople.addAssignees);
      const removeAssignees = cleanLogins(rawPeople.removeAssignees);
      if (addAssignees.length) body.addAssignees = addAssignees;
      if (removeAssignees.length) body.removeAssignees = removeAssignees;
      if (
        hooks.snapshot &&
        (body.title !== undefined || body.issueBody !== undefined)
      ) {
        const current = await hooks.snapshot(
          () => readIssueText(config, { owner, repo }, number!, signal),
          signal,
        );
        if (current && body.title !== undefined)
          body.previousTitle = current.title;
        if (current && body.issueBody !== undefined)
          body.previousIssueBody = current.body;
      }
    }
  }
  if (addLabels.length) {
    const { labels, missing } = await resolveLabels(
      config,
      repoPath,
      addLabels,
      signal,
    );
    if (operation === "create") body.labels = labels;
    else body.addLabels = labels;
    if (missing.length) body.newLabels = missing;
  }
  if (
    operation !== "create" &&
    operation !== "comment" &&
    !issueChangeLabels(body).length
  )
    throw new GithubMutationError(
      operation === "label"
        ? "Name at least one label to add or remove."
        : "Name at least one field to change.",
    );
  return body;
}

/** The issue-field changes (one PATCH) an edit carries. */
function fieldChangeLabels(b: GithubIssueApprovalBody): string[] {
  if (b.operation !== "edit") return [];
  return [
    ...(b.title !== undefined ? ["retitle"] : []),
    ...(b.issueBody !== undefined ? ["replace description"] : []),
    ...(b.state === "closed"
      ? [`close${b.stateReason === "not_planned" ? " (not planned)" : ""}`]
      : b.state === "open"
        ? ["reopen"]
        : []),
  ];
}

/** Every change an edit/label proposal carries, for presentation. */
export function issueChangeLabels(b: GithubIssueApprovalBody): string[] {
  const list = (verb: string, values?: string[]) =>
    values?.length ? [`${verb} ${values.join(", ")}`] : [];
  return [
    ...fieldChangeLabels(b),
    ...list("assign", b.addAssignees),
    ...list("unassign", b.removeAssignees),
    ...list("add label", b.addLabels),
    ...list("remove label", b.removeLabels),
  ];
}

/** The fields of an issue response the executor checks its writes against. */
type IssueData = {
  number?: number;
  html_url?: string;
  state?: string;
  labels?: Array<{ name?: string } | string>;
  assignees?: Array<{ login?: string }>;
};

function namesOf(labels: IssueData["labels"]): Set<string> {
  return new Set(
    (labels ?? [])
      .map((label) => (typeof label === "string" ? label : label.name))
      .filter((name): name is string => typeof name === "string")
      .map((name) => name.toLowerCase()),
  );
}

function loginsOf(issue: IssueData): Set<string> {
  return new Set(
    (issue.assignees ?? [])
      .map((user) => user.login?.toLowerCase())
      .filter((login): login is string => Boolean(login)),
  );
}

/** Requested names absent from `present` (compared case-insensitively). */
function missing(
  requested: readonly string[] | undefined,
  present: Set<string>,
): string[] {
  return (requested ?? []).filter((name) => !present.has(name.toLowerCase()));
}

/** Apply in GitHub request order. For create, record the new number on the proposal as soon as it lands. */
export async function applyIssueMutation(
  config: GithubApiConfig,
  b: GithubIssueApprovalBody,
  hooks: GithubApplyHooks,
  signal?: AbortSignal,
): Promise<{
  resultSummary: string;
  resultUrl?: string;
  resultNumber?: number;
}> {
  const [owner, repoName] = b.repo.split("/");
  const repoPath = `/repos/${encodeURIComponent(owner!)}/${encodeURIComponent(repoName!)}`;
  const webUrl = (number: number) =>
    `https://github.com/${b.repo}/issues/${number}`;
  const requestSignal = signal !== undefined ? { signal } : {};
  const write = <T>(
    method: "POST" | "PATCH" | "DELETE",
    path: string,
    body?: unknown,
  ) =>
    githubWrite(
      () =>
        githubRequest<T>(config, method, path, {
          ...requestSignal,
          ...(body !== undefined ? { body } : {}),
        }),
      signal,
    );
  const checkBeforeStep = () => {
    signal?.throwIfAborted();
    const stop = hooks.stopBefore?.();
    if (stop) throw new GithubMutationError(stop);
  };

  if (b.operation === "create") {
    checkBeforeStep();
    const res = await write<IssueData>("POST", `${repoPath}/issues`, {
      title: b.title ?? "",
      body: b.issueBody ?? "",
      ...(b.labels?.length ? { labels: b.labels } : {}),
      ...(b.assignees?.length ? { assignees: b.assignees } : {}),
    });
    if (typeof res.data.number === "number") b.resultNumber = res.data.number;
    // GitHub silently drops labels and assignees the token may not set. The
    // issue exists either way, so keep the result and say what is missing.
    const dropped = [
      ...missing(b.labels, namesOf(res.data.labels)).map(
        (name) => `label ${name}`,
      ),
      ...missing(b.assignees, loginsOf(res.data)).map(
        (login) => `assignee ${login}`,
      ),
    ];
    const created =
      b.resultNumber !== undefined
        ? `Created ${b.repo}#${b.resultNumber}`
        : `Created an issue in ${b.repo}`;
    return {
      resultSummary: dropped.length
        ? `${created}; warning: GitHub did not apply ${dropped.join(", ")} (the token needs push access, and an assignee needs access to the repository)`
        : created,
      ...(res.data.html_url !== undefined
        ? { resultUrl: res.data.html_url }
        : {}),
      ...(b.resultNumber !== undefined ? { resultNumber: b.resultNumber } : {}),
    };
  }

  const number = b.number;
  if (number === undefined)
    throw new GithubMutationError("Proposal is missing its issue number.");
  const issuePath = `${repoPath}/issues/${number}`;

  if (b.operation === "comment") {
    checkBeforeStep();
    const res = await write<{ html_url?: string }>(
      "POST",
      `${issuePath}/comments`,
      {
        body: b.commentBody ?? "",
      },
    );
    return {
      resultSummary: `Commented on ${b.repo}#${number}`,
      resultUrl: res.data.html_url ?? webUrl(number),
    };
  }

  // edit / label: a failure names the steps that already landed. GitHub may
  // silently ignore changes the token cannot make, so check what it returned.
  const ignored = (what: string) =>
    new GithubMutationError(
      `GitHub answered but did not ${what} on ${b.repo}#${number}; the token needs push access, and an assignee needs access to the repository.`,
    );
  const fields = {
    ...(b.title !== undefined ? { title: b.title } : {}),
    ...(b.issueBody !== undefined ? { body: b.issueBody } : {}),
    ...(b.state !== undefined ? { state: b.state } : {}),
    ...(b.state === "closed"
      ? { state_reason: b.stateReason ?? "completed" }
      : {}),
  };
  const steps: Array<{ label: string; run: () => Promise<void> }> = [];
  if (Object.keys(fields).length)
    steps.push({
      label: fieldChangeLabels(b).join(", "),
      run: async () => {
        const res = await write<IssueData>("PATCH", issuePath, fields);
        if (b.state !== undefined && res.data.state !== b.state)
          throw ignored(b.state === "closed" ? "close it" : "reopen it");
      },
    });
  if (b.addAssignees?.length)
    steps.push({
      label: `assign ${b.addAssignees.join(", ")}`,
      run: async () => {
        const res = await write<IssueData>("POST", `${issuePath}/assignees`, {
          assignees: b.addAssignees,
        });
        const unmet = missing(b.addAssignees, loginsOf(res.data));
        if (unmet.length) throw ignored(`assign ${unmet.join(", ")}`);
      },
    });
  if (b.removeAssignees?.length)
    steps.push({
      label: `unassign ${b.removeAssignees.join(", ")}`,
      run: async () => {
        const res = await write<IssueData>("DELETE", `${issuePath}/assignees`, {
          assignees: b.removeAssignees,
        });
        const present = loginsOf(res.data);
        const unmet = (b.removeAssignees ?? []).filter((login) =>
          present.has(login.toLowerCase()),
        );
        if (unmet.length) throw ignored(`unassign ${unmet.join(", ")}`);
      },
    });
  if (b.addLabels?.length)
    steps.push({
      label: `add label ${b.addLabels.join(", ")}`,
      run: async () => {
        const res = await write<IssueData["labels"]>(
          "POST",
          `${issuePath}/labels`,
          { labels: b.addLabels },
        );
        const unmet = missing(b.addLabels, namesOf(res.data));
        if (unmet.length) throw ignored(`add label ${unmet.join(", ")}`);
      },
    });
  for (const name of b.removeLabels ?? [])
    steps.push({
      label: `remove label ${name}`,
      run: async () => {
        try {
          await write(
            "DELETE",
            `${issuePath}/labels/${encodeURIComponent(name)}`,
          );
        } catch (error) {
          if (signal?.aborted || !/HTTP 404/.test(String(error))) throw error;
          // 404 also means a deleted issue or lost access. Only a READABLE
          // issue without the label is the requested end state.
          const issue = await githubRequest<IssueData>(
            config,
            "GET",
            issuePath,
            requestSignal,
          ).catch((readError: unknown) => {
            if (signal?.aborted) throw readError;
            throw error;
          });
          if (namesOf(issue.data.labels).has(name.toLowerCase())) throw error;
        }
      },
    });
  const applied: string[] = [];
  for (const step of steps) {
    try {
      checkBeforeStep();
      await step.run();
      applied.push(step.label);
    } catch (error) {
      if (signal?.aborted || !applied.length) throw error;
      throw new GithubMutationError(
        `${hooks.describeError(error)} — already applied: ${applied.join("; ")}`,
      );
    }
  }
  return {
    resultSummary: `${b.repo}#${number} — ${applied.join("; ")}`,
    resultUrl: webUrl(number),
  };
}
