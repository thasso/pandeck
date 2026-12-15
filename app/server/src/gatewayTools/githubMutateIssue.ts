import { resolveAuthenticatedLogin } from "../githubClient.ts";
import {
  applyIssueMutation,
  prepareIssueMutation,
  type GithubIssueMutationFields,
} from "../githubIssueMutate.ts";
import type { GithubToolDescriptor } from "./descriptor.ts";
import { runGithubWrite } from "./githubWriteCall.ts";
import {
  GITHUB_WRITE_DESCRIPTOR,
  githubIdentifier,
  githubNumber,
  githubWriteTarget,
  sentGithubWrite,
} from "./githubWriteProjection.ts";
import { projectText, vettedUrl } from "./writeResult.ts";

export const githubMutateIssueEdge: GithubToolDescriptor = {
  ...GITHUB_WRITE_DESCRIPTOR,
  name: "github_mutate_issue",
  description:
    "Write to a GitHub issue: create, edit its title, description, state, assignees or labels, comment, or add/remove labels. Issue numbers may name pull requests for comments and issue-level fields. Writes immediately when called; no approval card on /mcp. Enabled per user on the gateway page. Use only when the user asks for the change. A cancelled request already sent to GitHub may still apply.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["repo", "operation"],
    properties: {
      repo: { type: "string", description: "Repository as 'owner/repo'." },
      operation: {
        type: "string",
        enum: ["create", "edit", "comment", "label"],
        description:
          "create a new issue; edit fields; comment; label = only add/remove labels.",
      },
      number: {
        type: "number",
        description: "Issue or pull-request number. Required except on create.",
      },
      title: {
        type: "string",
        description: "create: required title. edit: replacement title.",
      },
      body: {
        type: "string",
        description:
          "create: description (Markdown). edit: COMPLETE replacement description; read the issue first, an empty string clears it.",
      },
      state: {
        type: "string",
        enum: ["open", "closed"],
        description: "edit: close or reopen.",
      },
      stateReason: {
        type: "string",
        enum: ["completed", "not_planned"],
        description: "edit: why it is closed. Defaults to completed.",
      },
      labels: {
        type: "array",
        items: { type: "string" },
        description:
          "create: initial labels. A name the repository lacks is CREATED by GitHub.",
      },
      assignees: {
        type: "array",
        items: { type: "string" },
        description:
          "create: initial assignee logins. Use '@me' for the authenticated user.",
      },
      addLabels: {
        type: "array",
        items: { type: "string" },
        description:
          "edit/label: labels to add. A name the repository lacks is CREATED by GitHub.",
      },
      removeLabels: {
        type: "array",
        items: { type: "string" },
        description: "edit/label: labels to remove.",
      },
      addAssignees: {
        type: "array",
        items: { type: "string" },
        description:
          "edit: logins to assign. Use '@me' for the authenticated user.",
      },
      removeAssignees: {
        type: "array",
        items: { type: "string" },
        description: "edit: logins to unassign.",
      },
      comment: {
        type: "string",
        description: "comment: the comment text (Markdown).",
      },
    },
  },
  async execute(params, ctx) {
    const target = githubWriteTarget(params.repo as string);
    const fields = params as GithubIssueMutationFields;
    const { credential, prepared, applied } = await runGithubWrite(
      ctx,
      target,
      (config, describe) => ({
        prepare: (signal) =>
          prepareIssueMutation(
            config,
            { ...fields, ...target },
            { resolveSelf: resolveAuthenticatedLogin },
            signal,
          ),
        apply: (body, signal, stopBefore) =>
          applyIssueMutation(
            config,
            body,
            { stopBefore, describeError: (error) => describe(error, signal) },
            signal,
          ),
      }),
    );
    const repo = githubIdentifier(prepared.repo, credential);
    const number = githubNumber(applied.resultNumber ?? prepared.number);
    const url = vettedUrl(applied.resultUrl, repo, credential, "github.com");
    const newLabels = (prepared.newLabels ?? []).flatMap((raw) => {
      const label = githubIdentifier(raw, credential);
      return label === undefined ? [] : [label];
    });
    const summary = projectText(
      applied.resultSummary,
      credential,
      1_000,
      "GitHub applied the change.",
    );
    return sentGithubWrite(
      {
        repo: repo ?? "[redacted]",
        operation: prepared.operation,
        ...(number !== undefined ? { number } : {}),
        summary,
        ...(url !== undefined ? { url } : {}),
        ...(newLabels.length > 0 ? { newLabels } : {}),
      },
      credential,
      (kept) => ({
        repo: kept.repo,
        operation: kept.operation,
        summary: "GitHub applied the change.",
      }),
    );
  },
};
