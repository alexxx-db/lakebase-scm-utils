// SCM workflow prepare-pr (phase B+): feature-claimed -> pr-ready.
//
// Pushes the feature branch to origin, opens a PR via octokit (or
// updates the existing one if a re-run), syncs CI secrets, and writes
// the new pr-ready state row. Refuses on a dirty working tree or
// when the branch has no commits ahead of its parent.

import { exec } from "../util/exec.js";
import { getCurrentBranch } from "../git/inspect.js";
import { getAheadBehind, isDirty } from "../git/status.js";
import { getOwnerRepo } from "../git/remote.js";
import { ensureCiSecretsFreshFromEnv, type CiFreshnessResult } from "../util/ci-secrets.js";
import { resolveGitBase } from "./scm-git-base.js";
import { createPullRequest, getPullRequest } from "../github/pr.js";
import { RUNTIME_ARTIFACT_IGNORE } from "./constants.js";
import { commitDriftedWorkflowRefresh } from "./workflow-drift.js";
import { syncWithParent } from "./parent-sync.js";
import {
  readWorkflowState,
  writeWorkflowState,
  type ScmWorkflowState,
} from "./scm-workflow-state.js";

export class ScmPreparePrError extends Error {
  constructor(
    message: string,
    public readonly code:
      | "no-state-file"
      | "bad-precondition"
      | "dirty-working-tree"
      | "wrong-branch"
      | "no-commits-ahead"
      | "no-github-remote"
      | "push-failed"
      | "parent-conflict"
      | "pr-failed",
  ) {
    super(message);
    this.name = "ScmPreparePrError";
  }
}

export interface PreparePrArgs {
  projectDir: string;
  /** PR title. Defaults to the feature id slug. */
  title?: string;
  /** PR body. Defaults to a stub referencing the feature id. */
  body?: string;
  /** Remote name. Default: "origin". */
  remote?: string;
  /** Skip the ahead-of-parent check (useful for empty-feature debug PRs). */
  allowNoCommits?: boolean;
  /** Skip the dirty-tree refusal. */
  force?: boolean;
  /** Clock injection for testability. */
  now?: () => Date;
  /**
   * Override the pushed PR URL discovery (mostly for tests). When set,
   * the helper skips push + create steps and just records the URL.
   * NOT a supported user-facing flag.
   */
  prUrlOverride?: string;
}

export interface PreparePrResult {
  state: ScmWorkflowState;
  prUrl: string;
  /** True iff createPullRequest was invoked (vs. reusing an existing open PR). */
  prCreated: boolean;
  /** Outcome of the expiry-aware CI-auth preflight run before the push (fail-soft). */
  ciFreshness: CiFreshnessResult;
}

export async function preparePr(
  args: PreparePrArgs,
): Promise<PreparePrResult> {
  const current = readWorkflowState(args.projectDir);
  if (!current) {
    throw new ScmPreparePrError(
      `No SCM workflow state at ${args.projectDir}/.lakebase/workflow-state.json. Claim a feature first.`,
      "no-state-file",
    );
  }
  if (current.state !== "feature-claimed") {
    throw new ScmPreparePrError(
      `prepare-pr refuses state "${current.state}". Allowed predecessor: feature-claimed.`,
      "bad-precondition",
    );
  }
  if (!current.branch || !current.parent_branch || !current.feature_id) {
    throw new ScmPreparePrError(
      "feature-claimed row missing branch / parent_branch / feature_id; refusing to push.",
      "bad-precondition",
    );
  }

  // Sanity-check working tree.
  const headBranch = await getCurrentBranch({ cwd: args.projectDir });
  if (headBranch !== current.branch) {
    throw new ScmPreparePrError(
      `HEAD is on "${headBranch}" but workflow state says "${current.branch}". Checkout the feature branch first.`,
      "wrong-branch",
    );
  }
  if (!args.force) {
    // Refuse on uncommitted CODE, but tolerate orchestration-metadata churn the
    // deterministic driver writes mid-run (.tdd/ agent log + phase pointer,
    // .lakebase/ workflow state). Those are not part of the PR's code, and the
    // driver legitimately dirties them on the very step that opens the PR; the
    // guard's intent is "do not PR uncommitted code", not "freeze workflow state".
    const dirty = await isDirty({ cwd: args.projectDir, ignore: [...RUNTIME_ARTIFACT_IGNORE] });
    if (dirty) {
      throw new ScmPreparePrError(
        "Working tree has uncommitted code changes; commit them before opening the PR (or pass --force).",
        "dirty-working-tree",
      );
    }
  }
  // The git base is the parent as a real git branch. For tier-1 the recorded
  // parent_branch is the Lakebase default name (e.g. "production"), which is not
  // a git branch; resolveGitBase falls back to the git trunk (e.g. "main") so the
  // commits-ahead check + the PR base target a branch that actually exists.
  const gitBase = await resolveGitBase(current.parent_branch, args.projectDir);

  if (!args.allowNoCommits) {
    const ahead = await ensureAheadOfParent(
      args.projectDir,
      current.branch,
      gitBase,
    );
    if (ahead === 0) {
      throw new ScmPreparePrError(
        `Branch "${current.branch}" has 0 commits ahead of "${gitBase}". Make at least one commit (or pass --allow-no-commits).`,
        "no-commits-ahead",
      );
    }
  }

  const ownerRepo = await getOwnerRepo(args.projectDir);
  if (!ownerRepo) {
    throw new ScmPreparePrError(
      "No GitHub remote found at origin (or origin is not a github.com URL). Add one before running prepare-pr.",
      "no-github-remote",
    );
  }

  // Expiry-aware CI-auth preflight BEFORE the push: opening/updating the PR triggers
  // build-and-test, which needs a live DATABRICKS_TOKEN secret. Re-mint the canonical token
  // when it is missing or near expiry so the run isn't DOA. Fail-soft — never blocks the PR
  // (the push's pre-push hook also refreshes; this is the belt-and-suspenders guarantee).
  const ciFreshness = await ensureCiSecretsFreshFromEnv(args.projectDir, { ownerRepo });

  const now = (args.now ?? (() => new Date()))();
  let prUrl = args.prUrlOverride ?? "";
  let prCreated = false;

  if (!prUrl) {
    // Refresh DRIFTED scaffolded workflows BEFORE the push that triggers the PR's CI. A feature branch
    // inherits its parent's workflows at fork time, so a stale parent (e.g. one carrying an older
    // substrate probe) made every PR's CI fail at its first step – and the merge-time refresh never got
    // a chance, because it runs only after CI is green. The same one refresh the merge uses; it commits
    // locally and the push below carries it. Best-effort: a refresh failure never blocks the PR.
    try {
      await commitDriftedWorkflowRefresh(args.projectDir, "chore(ci): refresh scaffolded workflows to the pinned substrate");
    } catch {
      /* best-effort: CI on the inherited workflows still runs and reports */
    }
    // Bring the parent tier in BEFORE the push. A sibling feature that merged first leaves this branch
    // behind, and a CONFLICTING PR gets no CI at all; merging the parent here means the PR's CI verifies
    // the integrated branch. Kit-owned .consort run state resolves by rule (parent-sync.ts); a real code
    // conflict aborts the merge and fails here, naming the files.
    const sync = await syncWithParent({ projectDir: args.projectDir, parent: gitBase, remote: args.remote ?? "origin" });
    if (sync.kind === "conflict") {
      throw new ScmPreparePrError(
        `Branch "${current.branch}" conflicts with "${gitBase}" in: ${sync.files.join(", ")}. ` +
          `Merge ${args.remote ?? "origin"}/${gitBase} into the branch, resolve those files, commit, and re-run prepare-pr.`,
        "parent-conflict",
      );
    }
    // Push the branch up. -u so the upstream is tracked for future
    // workflows (gh pr checks, push/pull without branch arg).
    try {
      await exec(
        // --force-with-lease: the feature-complete rebase-and-revise rewrites the feature branch onto its
        // parent, so a previously pushed tip is no longer an ancestor. Lease-guarded (refuses if the remote
        // moved since we last fetched it) and a plain push for a branch that was never pushed.
        `git push --force-with-lease -u ${shellEscape(args.remote ?? "origin")} ${shellEscape(current.branch)}`,
        { cwd: args.projectDir, timeout: 60_000 },
      );
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err);
      throw new ScmPreparePrError(
        `git push failed: ${raw}${pushFailureHint(raw)}`,
        "push-failed",
      );
    }

    // If a PR is already open for this branch (re-run), reuse it.
    const existing = await getPullRequest(ownerRepo, current.branch);
    if (existing) {
      prUrl = existing.url;
    } else {
      try {
        prUrl = await createPullRequest({
          ownerRepo,
          headBranch: current.branch,
          baseBranch: gitBase,
          title: args.title ?? `feat: ${current.feature_id}`,
          body:
            args.body ??
            defaultBody(current.feature_id, gitBase),
        });
        prCreated = true;
      } catch (err) {
        throw new ScmPreparePrError(
          `Failed to create pull request: ${err instanceof Error ? err.message : String(err)}`,
          "pr-failed",
        );
      }
    }
  }

  const next: ScmWorkflowState = {
    ...current,
    state: "pr-ready",
    pr_url: prUrl,
    pushed_at: now.toISOString(),
  };
  writeWorkflowState(args.projectDir, next);

  return { state: next, prUrl, prCreated, ciFreshness };
}

async function ensureAheadOfParent(
  cwd: string,
  branch: string,
  parent: string,
): Promise<number> {
  // Try comparing local branch vs. local parent; if parent isn't present
  // locally, fall back to origin/<parent>. Avoids tripping on a fresh
  // clone where only the feature branch is checked out.
  try {
    const out = (
      await exec(
        `git rev-list --count ${shellEscape(`${parent}..${branch}`)}`,
        { cwd, timeout: 10_000 },
      )
    ).trim();
    return Number.parseInt(out, 10) || 0;
  } catch {
    try {
      const out = (
        await exec(
          `git rev-list --count ${shellEscape(`origin/${parent}..${branch}`)}`,
          { cwd, timeout: 10_000 },
        )
      ).trim();
      return Number.parseInt(out, 10) || 0;
    } catch {
      // If both fail, treat as "unknown ahead" and fall through to the
      // existing ahead/behind primitive which uses upstream.
      const ab = await getAheadBehind({ cwd });
      return ab.ahead;
    }
  }
}

/**
 * Append actionable guidance to a `git push` failure when the message looks
 * like an auth / access problem. The highest-confusion case: pushing to a
 * PRIVATE repo while authenticated as a GitHub account that cannot see it.
 * GitHub deliberately returns "Repository not found" (not a 403) so it does
 * not leak the repo's existence, which reads like a wrong-URL error when it is
 * actually a wrong-account error. Returns "" for unrelated push failures.
 */
export function pushFailureHint(rawMessage: string): string {
  const looksLikeAccess =
    /repository not found|not found|\b403\b|\b401\b|permission denied|access denied|could not read (?:username|password)|authentication failed|fatal: could not read/i.test(
      rawMessage,
    );
  if (!looksLikeAccess) return "";
  return [
    "",
    "",
    "  The remote rejected the push. For a PRIVATE repo this usually means git",
    "  authenticated as a GitHub account WITHOUT access - GitHub returns",
    '  "Repository not found" rather than a permission error, so it looks like a',
    "  wrong URL when it is really the wrong account. Check `gh auth status`; if",
    "  the repo lives under an org only one of your accounts can see, make that",
    "  account active (`gh auth switch --user <account>`) or fix the `origin`",
    "  remote, then re-run prepare-pr.",
  ].join("\n");
}

function defaultBody(featureId: string, baseBranch: string): string {
  return [
    `Feature: \`${featureId}\``,
    "",
    `Forks from \`${baseBranch}\`.`,
    "",
    "PR opened by `lakebase-scm-prepare-pr` (phase B+).",
  ].join("\n");
}

function shellEscape(s: string): string {
  // Single-quote escape; the values are git refs / remote names so we
  // don't need to interpret anything fancy.
  return `'${s.replace(/'/g, "'\\''")}'`;
}
