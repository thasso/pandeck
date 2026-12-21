import { join, resolve } from "node:path";
import type {
  CleanupEvidenceSample,
  CleanupReportRef,
  CleanupReportRemote,
} from "@assistant/shared";
import { checkoutFailureOf } from "../checkoutFileAccess.ts";
import type { WorktreeRow } from "../db/worktreeStore.ts";
import { checkoutGitOn } from "../gitExec.ts";
import type { CleanupReadScope } from "./cleanupReadScope.ts";
import { checkoutSideOf } from "./knowledgeCheckout.ts";
import { checkWorktreeCheckout } from "./sessionCwd.ts";
import {
  inspectLocalRemoteStorage,
  localRemotePath,
} from "./localRemoteStorage.ts";

// Neither replace refs nor grafted parents are upstream objects. Partial
// clones must answer from the objects already here, not fetch behind our back.
export const REPORT_GIT_ENV = {
  GIT_NO_REPLACE_OBJECTS: "1",
  GIT_GRAFT_FILE: "/dev/null/no-grafts",
  GIT_NO_LAZY_FETCH: "1",
  GIT_ALLOW_PROTOCOL: "file:git:ssh:http:https",
  GIT_TERMINAL_PROMPT: "0",
  GIT_SSH_COMMAND:
    "ssh -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=3",
};

export const isCommitId = (value: string | undefined): value is string =>
  value !== undefined && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);

export interface ReportCheckout {
  state: "on-branch" | "off-branch" | "missing" | "unknown";
  rootIdentity: string;
  checkoutIdentity?: string;
  common: string;
  head?: string;
  headRef?: string;
  branchTip?: string;
}

/** Git probes for one registry-resolved checkout. File reads stay on its side. */
export function cleanupReportGit(row: WorktreeRow, scope: CleanupReadScope) {
  const side = checkoutSideOf(row);
  const { gitReadOnlyOptionalExit, gitBoundedStdout } = checkoutGitOn(side);
  const root = row.mainRepoRoot;
  const branch = `refs/heads/${row.branch}`;
  const base = `refs/heads/${row.baseBranch}`;
  const run = (args: string[], signal: AbortSignal, cwd = root) =>
    scope.wait(signal, () =>
      gitReadOnlyOptionalExit(args, cwd, signal, REPORT_GIT_ENV),
    );

  const gitDir = async (
    cwd: string,
    arg: "--git-common-dir" | "--git-dir",
    signal: AbortSignal,
  ) => {
    const answer = await run(
      ["rev-parse", "--path-format=absolute", arg],
      signal,
      cwd,
    );
    if (answer.code !== 0 || !answer.stdout.trim())
      throw new Error("Git directory unavailable");
    return scope.files(side, signal).realpath(root, answer.stdout.trim());
  };
  const identity = async (path: string, signal: AbortSignal) => {
    const stat = await scope
      .files(side, signal)
      .inspect(root, path, { follow: true });
    if (stat.kind !== "directory")
      throw new Error("Invalid checkout directory");
    return `${path}\0${stat.dev}:${stat.ino}`;
  };
  const ref = async (name: string, signal: AbortSignal, cwd = root) => {
    const answer = await run(
      ["rev-parse", "--verify", "--end-of-options", `${name}^{commit}`],
      signal,
      cwd,
    );
    const oid = answer.stdout.trim();
    return answer.code === 0 && isCommitId(oid) ? oid : undefined;
  };
  const ancestor = async (from: string, to: string, signal: AbortSignal) => {
    const answer = await run(
      ["merge-base", "--is-ancestor", from, to],
      signal,
    ).catch(() => undefined);
    return answer?.code === 0 ? true : answer?.code === 1 ? false : undefined;
  };

  async function checkout(signal: AbortSignal): Promise<ReportCheckout> {
    const files = scope.files(side, signal);
    const common = await gitDir(root, "--git-common-dir", signal);
    const top = await run(["rev-parse", "--show-toplevel"], signal);
    if (
      top.code !== 0 ||
      (await files.realpath(root, top.stdout.trim())) !==
        (await files.realpath(root, root))
    )
      throw new Error("Main repository identity unavailable");
    const rootIdentity = await identity(common, signal);
    const branchAlias = await run(["symbolic-ref", "--quiet", branch], signal);
    const branchTip =
      branchAlias.code === 1 ? await ref(branch, signal) : undefined;
    const result: ReportCheckout = {
      state: "unknown",
      rootIdentity,
      common,
      ...(branchTip ? { branchTip } : {}),
    };
    try {
      const checked = await scope.wait(signal, () =>
        checkWorktreeCheckout(row.id, signal),
      );
      if (checked.verdict === "missing-absent") {
        // A lossy exists() answer alone is not proof of absence (permissions).
        try {
          await files.inspect(root, row.path, { follow: false });
        } catch (error) {
          if (
            checkoutFailureOf(error) === "filesystem" &&
            (error as NodeJS.ErrnoException).code === "ENOENT"
          )
            result.state = "missing";
        }
        return result;
      }
      if (checked.verdict !== "live" || checked.path !== row.path)
        return result;
      const physical = await files.realpath(root, row.path);
      const checkoutIdentity = await identity(physical, signal);
      const cwdTop = await run(
        ["rev-parse", "--show-toplevel"],
        signal,
        row.path,
      );
      if (
        cwdTop.code !== 0 ||
        (await files.realpath(root, cwdTop.stdout.trim())) !== physical
      )
        return result;
      if ((await gitDir(row.path, "--git-common-dir", signal)) !== common)
        return result;
      const admin = await gitDir(row.path, "--git-dir", signal);
      if (admin === common) return result;
      // A linked worktree's admin directory points back to its own .git file.
      // A directory copied from a sibling checkout must not disclose its data.
      const link = (await files.readFile(root, join(admin, "gitdir"), 8192))
        .toString()
        .trim();
      if (
        link.length >= 8191 ||
        (await files.realpath(root, resolve(admin, link))) !==
          join(physical, ".git")
      )
        return result;
      const head = await ref("HEAD", signal, row.path);
      const symbolic = await run(
        ["symbolic-ref", "--no-recurse", "--quiet", "HEAD"],
        signal,
        row.path,
      );
      if (!head || (symbolic.code !== 0 && symbolic.code !== 1)) return result;
      const headRef = symbolic.code === 0 ? symbolic.stdout.trim() : undefined;
      return {
        ...result,
        state:
          headRef === branch && branchTip === head ? "on-branch" : "off-branch",
        checkoutIdentity: `${checkoutIdentity}\0${await identity(admin, signal)}`,
        head,
        ...(headRef ? { headRef } : {}),
      };
    } catch {
      return result;
    }
  }

  // Each negative is scoped to the particular named object we read. An
  // advertised tip not yet present locally is explicitly unreadable.
  async function compare(
    tip: string,
    target: string,
    signal: AbortSignal,
  ): Promise<CleanupReportRef["relation"]> {
    if (target === tip) return "contains";
    const contains = await ancestor(tip, target, signal);
    if (contains === true) return "contains";
    if (contains === undefined) return "unreadable";
    const behind = await ancestor(target, tip, signal);
    if (behind === true) return "behind";
    if (behind === undefined) return "unreadable";
    return "diverged";
  }

  async function baseRef(
    tip: string,
    signal: AbortSignal,
  ): Promise<CleanupReportRef> {
    if (base === branch) return { ref: base, relation: "unreadable" };
    const alias = await run(["symbolic-ref", "--quiet", base], signal).catch(
      () => undefined,
    );
    // Do not count a symbolic alias for the branch we would remove.
    if (alias?.code !== 1) return { ref: base, relation: "unreadable" };
    const target = await ref(base, signal).catch(() => undefined);
    if (!target) return { ref: base, relation: "unreadable" };
    return {
      ref: base,
      tip: target,
      relation: await compare(tip, target, signal),
    };
  }

  async function upstream(name: string, signal: AbortSignal) {
    const value = await run(
      [
        "for-each-ref",
        "--count=1",
        "--format=%(refname)%00%(upstream:remotename)%00%(upstream:remoteref)",
        name,
      ],
      signal,
    );
    const [matched, remote, ref] = value.stdout.trimEnd().split("\0");
    return value.code === 0 &&
      matched === name &&
      remote &&
      ref?.startsWith("refs/heads/")
      ? { remote, ref }
      : undefined;
  }

  async function localIndependence(
    path: string,
    common: string,
    signal: AbortSignal,
  ) {
    const storage = await inspectLocalRemoteStorage(
      row,
      root,
      path,
      signal,
      REPORT_GIT_ENV,
      scope,
    );
    if (storage.state !== "unresolved" && storage.common === common)
      return "self";
    if (storage.state === "inside-checkout") return "inside-checkout";
    if (storage.state === "unresolved") return "unreachable";
    if (
      storage.alternates ||
      storage.objects ===
        (await scope
          .files(side, signal)
          .realpath(root, join(common, "objects")))
    )
      return "shared-objects";
    return undefined;
  }

  async function remotes(
    tip: string,
    common: string,
    signal: AbortSignal,
  ): Promise<CleanupEvidenceSample<CleanupReportRemote>> {
    const listed = await run(["remote"], signal);
    if (listed.code !== 0) throw new Error("Remote list unavailable");
    const names = listed.stdout.split("\n").filter(Boolean);
    const baseUpstream = await upstream(base, signal).catch(() => undefined);
    const branchUpstream = await upstream(branch, signal).catch(
      () => undefined,
    );
    const baseRemote =
      baseUpstream?.remote ??
      (names.includes("origin")
        ? "origin"
        : names.length === 1
          ? names[0]
          : undefined);
    const selected = [
      ...new Set([baseRemote, branchUpstream?.remote, ...names]),
    ]
      .filter(
        (name): name is string => name !== undefined && names.includes(name),
      )
      .slice(0, 4);
    const sample = await Promise.all(
      selected.map(async (name): Promise<CleanupReportRemote> => {
        const receipt: CleanupReportRemote = {
          name: name.slice(0, 128),
          state: "unreachable",
          ...(name === baseRemote
            ? { baseRef: baseUpstream?.ref ?? base }
            : {}),
          checkedAt: Date.now(),
          refs: [],
        };
        if (!/^[\w][\w./-]{0,127}$/.test(name))
          return { ...receipt, name: "Unnamed remote", state: "limited" };
        const remoteSignal = AbortSignal.any([
          signal,
          AbortSignal.timeout(4500),
        ]);
        const readUrl = () =>
          run(["ls-remote", "--get-url", "--", name], remoteSignal);
        try {
          const url = await readUrl();
          const address = url.stdout.replace(/\n$/, "");
          if (url.code !== 0 || !address) return receipt;
          const local = await scope.wait(remoteSignal, () =>
            localRemotePath(row, root, address, remoteSignal, REPORT_GIT_ENV),
          );
          if (local === null) return { ...receipt, local: true };
          if (local) {
            receipt.local = true;
            const shared = await localIndependence(local, common, remoteSignal);
            if (shared) return { ...receipt, state: shared };
          }
          const heads = await scope.wait(remoteSignal, () =>
            gitBoundedStdout(
              ["ls-remote", "--heads", "--", name],
              root,
              128 * 1024,
              remoteSignal,
              { env: REPORT_GIT_ENV, stopWhenTruncated: true },
            ),
          );
          const after = await readUrl();
          if (after.code !== 0 || after.stdout.replace(/\n$/, "") !== address)
            return receipt;
          if (local) {
            const shared = await localIndependence(local, common, remoteSignal);
            if (shared) return { ...receipt, state: shared };
          }
          const checkedAt = Date.now();
          const advertised = new Map<string, string>();
          let advertisementIncomplete = heads.truncated;
          const lines = heads.patch.split("\n");
          if (heads.truncated) lines.pop();
          for (const line of lines) {
            if (!line) continue;
            const [oid, name, extra] = line.split("\t");
            if (
              !isCommitId(oid) ||
              !name?.startsWith("refs/heads/") ||
              name.length > 512 ||
              extra !== undefined
            ) {
              advertisementIncomplete = true;
              continue;
            }
            advertised.set(name, oid);
          }
          const specific = new Set([
            branch,
            ...(name === baseRemote ? [baseUpstream?.ref ?? base] : []),
            ...(branchUpstream?.remote === name ? [branchUpstream.ref] : []),
          ]);
          const extraRefs = [...advertised.keys()].filter(
            (name) => !specific.has(name),
          );
          // Check the most useful refs first, including any exact tip match.
          extraRefs.sort(
            (a, b) =>
              Number(advertised.get(b) === tip) -
              Number(advertised.get(a) === tip),
          );
          const limited = advertisementIncomplete || extraRefs.length > 12;
          const refs: CleanupReportRef[] = [];
          let unreadableHeads = 0;
          for (const name of [...specific, ...extraRefs.slice(0, 12)]) {
            const oid = advertised.get(name);
            if (!oid) {
              if (!advertisementIncomplete)
                refs.push({ ref: name, relation: "absent" });
              continue;
            }
            const relation = await compare(tip, oid, remoteSignal);
            if (relation === "unreadable") unreadableHeads += 1;
            // Sends comparison targets as well as positive receipts, bounded by the head cap.
            refs.push({ ref: name, tip: oid, relation });
          }
          return {
            ...receipt,
            state: limited ? "limited" : "checked",
            checkedAt,
            refs,
            otherHeads: Math.max(0, extraRefs.length - 12),
            unreadableHeads,
          };
        } catch {
          return receipt;
        }
      }),
    );
    return { count: names.length, sample };
  }

  async function count(tip: string, excluded: string[], signal: AbortSignal) {
    const answer = await run(
      ["rev-list", "--count", tip, "--not", ...excluded],
      signal,
    ).catch(() => undefined);
    if (answer?.code !== 0 || !/^\d+$/.test(answer.stdout.trim()))
      return undefined;
    const count = Number(answer.stdout.trim());
    return Number.isSafeInteger(count) ? count : undefined;
  }

  async function commits(
    tip: string,
    localBase: string,
    signal: AbortSignal,
  ): Promise<CleanupEvidenceSample<string> | undefined> {
    const total = await count(tip, [localBase], signal);
    if (total === undefined) return undefined;
    const recent = await run(
      ["rev-list", "--max-count=8", tip, "--not", localBase],
      signal,
    ).catch(() => undefined);
    return {
      count: total,
      sample:
        recent?.code === 0 ? recent.stdout.split("\n").filter(isCommitId) : [],
    };
  }

  return {
    checkout,
    baseRef,
    remotes,
    ancestor,
    count,
    commits,
    isFullHistory: async (signal: AbortSignal) => {
      const result = await run(
        ["rev-parse", "--is-shallow-repository"],
        signal,
      );
      return result.code === 0 && result.stdout.trim() === "false";
    },
  };
}
