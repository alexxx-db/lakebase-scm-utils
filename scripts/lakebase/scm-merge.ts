// SCM workflow merge (phase B+): ci-green -> merged.
//
// Merges the PR via mergePairedPullRequest (handles the GitHub merge +
// remote branch delete + Lakebase feature branch delete), then switches
// the local HEAD to the parent branch and deletes the local feature
// branch. Writes the merged_at timestamp + flips state to merged.
//
// The substrate already covers the GitHub + Lakebase side. This helper
// adds the workflow concerns: state-file transition, local-branch
// cleanup, HEAD restoration. Phase C will add a downstream-CI wait
// (merge.yml applying migrations to production) once the kit emits a
// stable surface for that signal.

import {
  getPullRequest,
  listWorkflowRuns,
  mergePairedPullRequest,
  type WorkflowRunSummary,
} from "../github/pr.js";
import { getOwnerRepo } from "../git/remote.js";
import { ensureCiSecretsFreshFromEnv, type CiFreshnessResult } from "../util/ci-secrets.js";
import { pollUntil } from "../util/poll-until.js";
import { exec } from "../util/exec.js";
import { getCurrentBranch } from "../git/inspect.js";
import { pushCurrentBranchForPr } from "../git/sync.js";
import { resolveGitBase } from "./scm-git-base.js";
import { commitDriftedWorkflowRefresh } from "./workflow-drift.js";

/**
 * Fast-forward the local tier ref to origin/<tier> after a remote merge, WITHOUT
 * needing a checkout. A promote interrupted after the remote merge (e.g. a
 * downstream migrate failure) otherwise leaves the local tier BEHIND, so the
 * next sprint plans on stale code and the next push rejects non-fast-forward.
 * Mechanism by head position: when HEAD IS the tier, `git pull --ff-only` syncs
 * ref + working tree; otherwise `git fetch origin <tier>:<tier>` fast-forwards
 * the local ref in place (git refuses fetch-into-current-branch, hence the
 * split). Returns null on success; a warning string when the sync fails (e.g.
 * not a fast-forward because the local tier has its own commits), never throws.
 */
export async function reconcileTierToOrigin(args: { cwd: string; tier: string }): Promise<string | null> {
  const { cwd, tier } = args;
  try {
    const head = await getCurrentBranch({ cwd });
    if (head === tier) {
      await exec(`git pull --ff-only`, { cwd, timeout: 30_000 });
    } else {
      await exec(`git fetch origin ${shellEscape(`${tier}:${tier}`)}`, { cwd, timeout: 30_000 });
    }
    return null;
  } catch (err) {
    return (
      `local reconcile of ${tier} to origin/${tier} failed: ${err instanceof Error ? err.message : String(err)}. ` +
      `Reconcile it by hand (git checkout ${tier} && git pull --ff-only).`
    );
  }
}
import {
  readWorkflowState,
  writeWorkflowState,
  promotionSchemaPending,
  type ScmWorkflowState,
} from "./scm-workflow-state.js";

export class ScmMergeError extends Error {
  constructor(
    message: string,
    public readonly code:
      | "no-state-file"
      | "bad-precondition"
      | "no-github-remote"
      | "no-pr-url"
      | "bad-pr-url"
      | "merge-failed"
      | "promote-conflict"
      | "migrate-failed"
      | "migrate-timeout"
      | "migrate-auth",
  ) {
    super(message);
    this.name = "ScmMergeError";
  }
}

export interface MergeArgs {
  projectDir: string;
  /** Merge method. Default: "squash" (matches the workflow expectation of a single rolled-up commit on the parent). */
  method?: "merge" | "squash" | "rebase";
  /** Override instance from workflow state. */
  instance?: string;
  /** Switch HEAD to this branch after merge. Default: the resolved git base
   *  (workflow.parent_branch when it is a git branch, else the git trunk). */
  switchTo?: string;
  /** Skip the local branch + HEAD switch (useful for CI-only merges). */
  skipLocalCleanup?: boolean;
  /**
   * Wait for the downstream migrate workflow on parent_branch to complete
   * before returning. Default: true. Set false for "merge and walk away"
   * flows where the user does not need migration confirmation.
   */
  waitMigrate?: boolean;
  /** Total budget for the migrate poll loop, milliseconds. Default: 30 minutes. */
  migrateTimeoutMs?: number;
  /** Interval between migrate polls, milliseconds. Default: 30 seconds. */
  migratePollMs?: number;
  /**
   * Whether a migrate-poll TIMEOUT (the downstream run never completed within
   * the budget, or no matching run ever appeared) is fatal. Default: true,
   * the standalone "merge and confirm migrations" contract. Set false for
   * fire-and-confirm callers (the TDD orchestrator's promote/merge step) where
   * the GitHub merge + local fast-forward have ALREADY succeeded and the state
   * is already `merged`: a slow/absent downstream-migrate run should then
   * surface as a warning + `migrate.timedOut`, not hang then fail the whole
   * drive 30 minutes in. A migrate run that completes with a FAILURE
   * conclusion is still fatal regardless of this flag, that is a real
   * migration failure, not a wait timeout.
   */
  migrateTimeoutFatal?: boolean;
  /**
   * Predicate identifying the downstream migrate workflow run among
   * recent runs on parent_branch. Default: any push-event run on
   * parent_branch newer than the merge timestamp. Tests can pass a
   * tighter predicate (e.g. filter by workflow name).
   */
  migrateRunPredicate?: (run: WorkflowRunSummary, mergedAt: Date) => boolean;
  /**
   * Override the workflow-runs fetcher (mostly for tests). The default
   * uses the substrate's listWorkflowRuns.
   */
  fetchRuns?: (ownerRepo: string, limit?: number) => Promise<WorkflowRunSummary[]>;
  /** Override the sleep step (for tests). */
  sleep?: (ms: number) => Promise<void>;
  /** Clock injection for testability. */
  now?: () => Date;
  /**
   * Interim mitigation for the short-lived-CI-token failure (FEIP-8020): a
   * migrate-AUTH precondition run BEFORE the merge. The downstream migrate
   * applies the parent's migrations with a Databricks credential; when that
   * credential is unusable the migrate fails and git promotes without the schema
   * (a partial promotion). This probe verifies migrations CAN be applied (the
   * local credential is usable, so the local-migrate fallback below is viable)
   * before merging, so an unusable credential fails fast rather than merging into
   * a divergence. Returns {ok:false, detail} to refuse the merge (migrate-auth).
   * Only runs when waitMigrate is on. Injected in tests; the CLI wires it to a
   * local `databricks current-user me` check.
   */
  verifyMigrateAuth?: () => Promise<{ ok: boolean; detail?: string }>;
  /**
   * Interim mitigation for FEIP-8020: apply the parent-tier migrations LOCALLY
   * (with a freshly-minted token) when the downstream migrate does NOT confirm
   * (a FAILED conclusion, or a fatal timeout). On success the promote's schema
   * step is satisfied locally, so git and Lakebase schema do not diverge; on
   * failure the original migrate error is thrown with the fallback detail
   * appended. Injected in tests; the CLI wires it to
   * `lakebase-schema-migrate apply --instance <i> --branch <parent>` (HEAD is
   * already on the parent branch after the merge).
   */
  localMigrateFallback?: () => Promise<{ ok: boolean; detail?: string }>;
  /**
   * Pre-merge workflow self-heal. Bumping SCM_UTILS_REF upgrades the CLI (e.g.
   * the tier-migration guard) but leaves a scaffolded project's committed
   * `.github/workflows/*.yml` at their older shape — so the promote's
   * `migrate-target` can run a stale `lakebase-schema-migrate apply` against the
   * parent TIER, which the guard refuses (CI red, cleanup skipped). This step
   * refreshes drifted workflow files to the pinned template (so the promote uses
   * `apply-tier`) and commits+pushes them onto the PR head BEFORE the merge, so
   * the merge commit carries the corrected workflow and the triggered `<tier>
   * Merge` run passes. BEST-EFFORT: it never blocks the merge — a detect/refresh/
   * push failure is recorded as a warning and the merge proceeds (the local
   * migrate fallback still keeps git and schema in sync). Defaults to the built-in
   * implementation ({@link defaultRefreshPromoteWorkflows}); injected in tests.
   */
  refreshWorkflows?: () => Promise<{ refreshed: boolean; detail?: string }>;
  /** Pre-merge reconcile of a pipeline.json-ledger promotion conflict to the run side (keeps it
   *  tracked). Called ONLY when the PR is CONFLICTING. Defaults to {@link reconcilePromoteRunState};
   *  injected in tests. */
  reconcileRunState?: (baseBranch: string) => Promise<{ reconciled: boolean; detail?: string }>;
  /** Fetch the PR's mergeability (to gate the reconcile). Defaults to the real getPullRequest;
   *  injected in tests so the gate is exercised without the network. */
  fetchPrState?: (ownerRepo: string, headBranch: string) => Promise<{ mergeableState?: string } | undefined>;
  /** Expiry-aware CI-auth preflight run before the merge: the promote triggers merge.yml, which
   *  needs a live DATABRICKS_TOKEN secret, and a merge is not a push so the pre-push hook does not
   *  fire. Re-mints the canonical token when missing / near expiry. BEST-EFFORT: never blocks the
   *  merge. Defaults to {@link ensureCiSecretsFreshFromEnv}; injected in tests. */
  ensureCiFresh?: (ownerRepo: string) => Promise<CiFreshnessResult>;
}

export interface MergeResult {
  state: ScmWorkflowState;
  /** Result from the underlying paired-merge primitive. */
  paired: Awaited<ReturnType<typeof mergePairedPullRequest>>;
  /** True iff the local feature branch was deleted. */
  localBranchDeleted: boolean;
  /** Branch HEAD points at after the merge step (parent_branch on success). */
  headAfter: string;
  /** Information about the downstream migrate workflow when --wait-migrate was on. */
  migrate?: {
    waited: boolean;
    runUrl?: string;
    conclusion?: string;
    polls: number;
    /** True iff the poll budget elapsed without a completed run AND the caller
     *  asked for a non-fatal timeout (migrateTimeoutFatal=false). The merge has
     *  already landed; this records that migration confirmation was not observed. */
    timedOut?: boolean;
    /** True iff the migrate-auth precondition ran and passed (FEIP-8020). */
    authVerified?: boolean;
    /** True iff the downstream migrate did not confirm and the local-migrate
     *  fallback applied the parent migrations locally instead (FEIP-8020). */
    appliedLocally?: boolean;
  };
  warnings: string[];
}

const DEFAULT_MIGRATE_TIMEOUT_MS = 30 * 60 * 1000;
const DEFAULT_MIGRATE_POLL_MS = 30 * 1000;

function defaultMigratePredicate(
  run: WorkflowRunSummary,
  mergedAt: Date,
): boolean {
  if (!run.createdAt) return false;
  const created = Date.parse(run.createdAt);
  if (!Number.isFinite(created)) return false;
  // Workflow runs on the parent branch triggered by the merge commit are
  // ALWAYS push-event runs (gh's merge POSTs to base, which fires
  // `on: push`). Filtering out non-push runs avoids matching
  // workflow_dispatch / schedule runs that happen to land in the window.
  if (run.event && run.event !== "push") return false;
  // Allow a small grace window in case the merge endpoint returns
  // before the workflow_run record is fully created (observed lag up
  // to a few seconds).
  return created >= mergedAt.getTime() - 5_000;
}

/**
 * Preferred predicate: match the downstream run by the exact merge commit SHA.
 *
 * The merge API returns the SHA it created on the base branch; the `push`
 * workflow run that GitHub fires on that base runs against that same SHA
 * (`head_sha`). Matching on it is clock-independent, so it does NOT
 * false-negative when local post-merge bookkeeping (checkout, fetch,
 * fast-forward, branch delete) pushes our `mergedAt` clock reading seconds to
 * tens of seconds past the moment GitHub recorded the merge, the exact skew
 * that made the timestamp window drop the real run and burn the whole budget
 * on "(no matching run)". Falls back to the timestamp window only when the
 * merge SHA is unavailable.
 */
function shaMigratePredicate(
  mergeCommitSha: string,
): (run: WorkflowRunSummary, mergedAt: Date) => boolean {
  return (run) => {
    if (run.event && run.event !== "push") return false;
    return !!run.headSha && run.headSha === mergeCommitSha;
  };
}

/**
 * Built-in {@link MergeArgs.refreshWorkflows}. Refreshes drifted scaffolded
 * `.github/workflows/*.yml` to the pinned template and commits + pushes them onto
 * the PR head, so the merge commit carries the corrected promote workflow (the
 * `migrate-target` step's `lakebase-schema-migrate apply-tier`) and the triggered
 * `<tier> Merge` run passes instead of failing on the tier guard. No-op when
 * nothing drifted. Scoped to `.github/workflows` so it never sweeps unrelated
 * working-tree changes. Callers invoke it BEST-EFFORT — a failure here must never
 * block the merge (the local migrate fallback still keeps git + schema in sync).
 */
/** The ONLY paths a promotion merge may auto-resolve to the RUN (feature/head) side: the per-story
 *  pipeline.json ledger (per-feature, and the legacy top-level pointer). It is the feature branch's
 *  own durable bookkeeping — the tier has no authoritative copy — so on a promotion conflict the
 *  head side always wins. Everything else is real divergence and must surface, never auto-resolve. */
const PROMOTE_RUNSTATE_CONFLICT = /(^|\/)\.consort\/(features\/[^/]+\/)?pipeline\.json$/;

/**
 * Clear a promotion-merge conflict that is ONLY the pipeline.json ledger, so GitHub can dispatch CI
 * and merge — WITHOUT untracking the ledger (it's durable run-state that must persist). Merges the
 * base into the PR head and resolves the ledger path(s) to the head (run) side, then pushes. This is
 * the merge-layer fix for the "pipeline.json conflict blocks promotion" defect, replacing the wrong
 * earlier approach of gitignoring/untracking it. Behavior:
 *   - a dirty tree under `.consort/` only is checkpointed first (the run's own bookkeeping);
 *   - a dirty tree OUTSIDE `.consort/` aborts (never auto-commit app code);
 *   - a conflict on any NON-ledger path aborts the merge + surfaces (real divergence isn't resolved);
 *   - a clean merge (no conflict) is a no-op (reconciled:false).
 * Only call this when the PR is actually CONFLICTING — a clean promote needs no merge commit.
 */
export async function reconcilePromoteRunState(
  projectDir: string,
  baseBranch: string,
): Promise<{ reconciled: boolean; detail?: string }> {
  const o = { cwd: projectDir, timeout: 30_000 };
  // Working tree must be clean to merge. Checkpoint run-state (.consort/) if that's all that's dirty;
  // refuse on anything else so we never auto-commit app code during a promotion.
  const dirty = (await exec("git status --porcelain", o).catch(() => "")).split("\n").map((l) => l.slice(3).trim()).filter(Boolean);
  const nonRunStateDirty = dirty.filter((p) => !p.startsWith(".consort/"));
  if (nonRunStateDirty.length > 0) {
    throw new ScmMergeError(
      `working tree has uncommitted non-run-state changes (${nonRunStateDirty.slice(0, 5).join(", ")}${nonRunStateDirty.length > 5 ? ", …" : ""}); commit or stash before promoting.`,
      "promote-conflict",
    );
  }
  if (dirty.length > 0) {
    await exec(`git add ${shellEscape(".consort")}`, o);
    await exec(`git commit -m ${shellEscape("chore(run): checkpoint run state before promotion")}`, o);
  }
  await exec(`git fetch origin ${shellEscape(baseBranch)}`, o).catch(() => {});
  let conflicted = false;
  try {
    await exec(`git merge --no-ff -m ${shellEscape(`merge ${baseBranch} for promotion`)} ${shellEscape(`origin/${baseBranch}`)}`, o);
  } catch {
    conflicted = true;
  }
  if (!conflicted) return { reconciled: false }; // clean merge (or already up to date) — nothing to resolve
  const u = (await exec("git diff --name-only --diff-filter=U", o).catch(() => "")).split("\n").map((s) => s.trim()).filter(Boolean);
  const other = u.filter((p) => !PROMOTE_RUNSTATE_CONFLICT.test(p));
  if (u.length === 0 || other.length > 0) {
    await exec("git merge --abort", o).catch(() => {});
    throw new ScmMergeError(
      other.length > 0
        ? `promotion conflicts on non-ledger file(s): ${other.join(", ")}. Resolve the real divergence manually, then re-run the promote.`
        : `promotion merge failed with no resolvable conflicts; resolve manually and re-run.`,
      "promote-conflict",
    );
  }
  for (const p of u) {
    await exec(`git checkout --ours -- ${shellEscape(p)}`, o); // keep the run (feature) ledger
    await exec(`git add -- ${shellEscape(p)}`, o);
  }
  await exec(`git commit -m ${shellEscape(`merge ${baseBranch} for promotion (pipeline.json ledger kept at run state)`)}`, o);
  await pushCurrentBranchForPr({ cwd: projectDir });
  return { reconciled: true, detail: `reconciled ${u.length} ledger path(s) to the run side + pushed` };
}

export async function defaultRefreshPromoteWorkflows(
  projectDir: string,
): Promise<{ refreshed: boolean; detail?: string }> {
  const r = await commitDriftedWorkflowRefresh(
    projectDir,
    "chore(ci): refresh scaffolded workflows to pinned substrate (promote uses apply-tier)",
  );
  if (!r.refreshed) return { refreshed: false };
  await pushCurrentBranchForPr({ cwd: projectDir });
  return { refreshed: true, detail: `refreshed + pushed ${r.touched.join(", ") || "workflow(s)"} onto the PR head` };
}

export async function mergeFeature(args: MergeArgs): Promise<MergeResult> {
  const current = readWorkflowState(args.projectDir);
  if (!current) {
    throw new ScmMergeError(
      "No SCM workflow state. wait-ci first.",
      "no-state-file",
    );
  }
  if (current.state !== "ci-green") {
    throw new ScmMergeError(
      `merge refuses state "${current.state}". Allowed predecessor: ci-green.`,
      "bad-precondition",
    );
  }
  if (!current.pr_url) {
    throw new ScmMergeError(
      "ci-green row is missing pr_url; cannot resolve the PR to merge.",
      "no-pr-url",
    );
  }
  if (!current.branch || !current.parent_branch) {
    throw new ScmMergeError(
      "ci-green row missing branch / parent_branch; refusing to merge.",
      "bad-precondition",
    );
  }

  const ownerRepo = await getOwnerRepo(args.projectDir);
  if (!ownerRepo) {
    throw new ScmMergeError(
      "No GitHub remote found at origin.",
      "no-github-remote",
    );
  }

  const pullNumber = extractPullNumber(current.pr_url);
  if (!pullNumber) {
    throw new ScmMergeError(
      `Could not extract PR number from URL: ${current.pr_url}`,
      "bad-pr-url",
    );
  }

  const instance = args.instance ?? current.project_id;

  // The git base for post-merge checkout + the downstream-migrate CI wait. For
  // tier-1 the recorded parent_branch is the Lakebase default name (e.g.
  // "production"), which is not a git branch; the PR was opened against the git
  // trunk and merge.yml runs on the push to THAT branch, so we match/checkout the
  // resolved git base (e.g. "main"), not the Lakebase name.
  const gitBase = await resolveGitBase(current.parent_branch, args.projectDir);

  // ─── Interim mitigation (FEIP-8020): migrate-auth precondition ───
  // The downstream migrate applies the parent's migrations with a Databricks
  // credential; when that credential is unusable the migrate fails and git
  // promotes WITHOUT the schema (a partial promotion, git ahead of Lakebase).
  // Verify migrations CAN be applied (the local credential is usable, so the
  // local-migrate fallback is viable) BEFORE merging, so an unusable credential
  // fails fast rather than merging into a divergence. Only when waiting on the
  // migrate; a "merge and walk away" caller (waitMigrate=false) is not promising
  // a schema outcome, so the precondition does not apply.
  const wantMigrate = args.waitMigrate !== false;
  let authVerified = false;
  if (wantMigrate && args.verifyMigrateAuth) {
    const probe = await args.verifyMigrateAuth();
    if (!probe.ok) {
      throw new ScmMergeError(
        `Migrate-auth precondition failed: ${probe.detail ?? "the Databricks credential is not usable"}. ` +
          `Refusing to merge: the downstream migrate would promote git without applying the schema. ` +
          `Refresh your credential (databricks auth login), then re-run.`,
        "migrate-auth",
      );
    }
    authVerified = true;
  }

  // ─── Pre-merge workflow self-heal ───
  // A scaffolded project's committed workflows can lag the pinned substrate ref
  // (SCM_UTILS_REF bumped, workflow files not regenerated), so the promote's
  // migrate-target runs a stale `lakebase-schema-migrate apply` against the parent
  // TIER, which the guard refuses (CI red, cleanup skipped). Refresh drifted
  // workflows onto the PR head BEFORE the merge so the merge commit carries the
  // corrected `apply-tier` step. BEST-EFFORT: never blocks the merge.
  // Runs regardless of waitMigrate: the promote workflow triggers on the tier
  // push either way, so a stale merge.yml fails CI whether or not the caller waits.
  const preflightNotes: string[] = [];
  {
    const refresh = args.refreshWorkflows ?? (() => defaultRefreshPromoteWorkflows(args.projectDir));
    try {
      const r = await refresh();
      if (r.refreshed) {
        preflightNotes.push(`Refreshed stale CI workflows before merge${r.detail ? ` (${r.detail})` : ""}.`);
      }
    } catch (err) {
      preflightNotes.push(
        `Workflow self-heal skipped (${err instanceof Error ? err.message : String(err)}); if the promote's ` +
          `migrate-target fails on the tier guard, refresh .github/workflows (merge.yml must call 'lakebase-schema-migrate apply-tier').`,
      );
    }
  }

  // ─── Pre-merge CI-auth freshness preflight ───
  // The promote merges to the tier branch, which triggers merge.yml (migrate-target) — that needs
  // a live DATABRICKS_TOKEN repo secret. A merge is not a push, so the pre-push hook does NOT
  // refresh it here; if the token has expired (or was never provisioned) the promote CI fails on
  // empty auth. Re-mint the canonical token when missing / near expiry. BEST-EFFORT: never blocks.
  {
    const ensure = args.ensureCiFresh ?? ((repo: string) => ensureCiSecretsFreshFromEnv(args.projectDir, { ownerRepo: repo }));
    try {
      const r = await ensure(ownerRepo);
      if (r.action !== "ok" && r.action !== "skipped") preflightNotes.push(`CI-auth preflight: ${r.reason}`);
    } catch (err) {
      preflightNotes.push(`CI-auth preflight skipped (${err instanceof Error ? err.message : String(err)}); if the promote CI fails on auth, run lakebase-sync-ci-secrets.`);
    }
  }

  // ─── Pre-merge pipeline.json-ledger reconcile ───
  // The per-feature pipeline.json ledger is TRACKED (durable run-state) and can diverge between the
  // feature branch and its tier, so the promotion PR lands CONFLICTING — GitHub won't dispatch CI or
  // merge. When that happens, reconcile the ledger to the run (head) side at the MERGE layer and push,
  // so the PR goes mergeable WITHOUT untracking the ledger. Only runs when the PR is actually dirty;
  // a non-ledger conflict throws (real divergence surfaces). This is the correct replacement for the
  // withdrawn gitignore/untrack approach.
  {
    const fetchState = args.fetchPrState ?? ((o, h) => getPullRequest(o, h));
    const prState = await fetchState(ownerRepo, current.branch).catch(() => undefined);
    if (prState?.mergeableState === "dirty") {
      const reconcile = args.reconcileRunState ?? ((base: string) => reconcilePromoteRunState(args.projectDir, base));
      const r = await reconcile(gitBase); // throws ScmMergeError on a non-ledger conflict (surfaces)
      if (r.reconciled) preflightNotes.push(`Reconciled a pipeline.json-ledger promotion conflict to the run side${r.detail ? ` (${r.detail})` : ""}.`);
    }
  }

  let paired: Awaited<ReturnType<typeof mergePairedPullRequest>>;
  try {
    paired = await mergePairedPullRequest({
      ownerRepo,
      pullNumber,
      lakebaseInstance: instance,
      method: args.method ?? "squash",
    });
  } catch (err) {
    throw new ScmMergeError(
      `mergePairedPullRequest failed: ${err instanceof Error ? err.message : String(err)}`,
      "merge-failed",
    );
  }

  const warnings: string[] = [...preflightNotes, ...paired.warnings];
  let localBranchDeleted = false;
  let headAfter = current.branch;
  if (!args.skipLocalCleanup) {
    const switchTo = args.switchTo ?? gitBase;
    const head = await getCurrentBranch({ cwd: args.projectDir });
    if (head === current.branch) {
      try {
        await exec(`git checkout ${shellEscape(switchTo)}`, {
          cwd: args.projectDir,
          timeout: 10_000,
        });
        headAfter = switchTo;
        // The PR merged SERVER-SIDE (into origin/<parent>), so the LOCAL <parent>
        // ref is still at its pre-merge commit. Fast-forward it to the merged
        // commit so the working tree carries what was merged (the feature's
        // files, incl. its migration) and matches the parent's paired DB, which
        // the downstream migrate just advanced. Without this, a post-merge
        // `run-tests.sh` / `run-dev.sh` on <parent> runs STALE code against an
        // already-migrated DB and alembic fails "Can't locate revision <id>".
        // Best-effort: the merge already succeeded remotely, so a local sync
        // failure is a warning (a human runs `git pull --ff-only`), not a throw.
        try {
          await exec(`git fetch origin ${shellEscape(switchTo)}`, {
            cwd: args.projectDir,
            timeout: 30_000,
          });
          await exec(`git merge --ff-only ${shellEscape(`origin/${switchTo}`)}`, {
            cwd: args.projectDir,
            timeout: 10_000,
          });
        } catch (err) {
          warnings.push(
            `local fast-forward of ${switchTo} to origin/${switchTo} failed: ` +
              `${err instanceof Error ? err.message : String(err)}. The PR merged remotely; ` +
              `your local ${switchTo} may be stale, run \`git pull --ff-only\`.`,
          );
        }
      } catch (err) {
        warnings.push(
          `git checkout ${switchTo} failed: ${err instanceof Error ? err.message : String(err)}. Local branch was NOT deleted.`,
        );
      }
    } else {
      headAfter = head || current.branch;
      // HEAD isn't the feature branch, so the checkout+ff path above didn't run.
      // Reconcile the local tier ref to origin anyway (no checkout needed): a
      // promote interrupted after the remote merge must not leave the tier behind
      // (the stockflow F1 case: local staging missed the merge, the next push
      // rejected non-fast-forward). Best-effort; a failure is a warning, not a throw.
      const reconcileWarning = await reconcileTierToOrigin({ cwd: args.projectDir, tier: switchTo });
      if (reconcileWarning) warnings.push(reconcileWarning);
    }
    if (headAfter !== current.branch) {
      try {
        await exec(
          `git branch -D ${shellEscape(current.branch)}`,
          { cwd: args.projectDir, timeout: 10_000 },
        );
        localBranchDeleted = true;
      } catch (err) {
        warnings.push(
          `git branch -D ${current.branch} failed: ${err instanceof Error ? err.message : String(err)}.`,
        );
      }
    }
  }

  const nowFn = args.now ?? (() => new Date());
  const mergedAt = nowFn();
  let next: ScmWorkflowState = {
    ...current,
    state: "merged",
    merged_at: mergedAt.toISOString(),
  };
  writeWorkflowState(args.projectDir, next);

  // ─── Optional: wait for the downstream migrate workflow ───────
  // After a feature PR merges, the kit's templated merge.yml fires on
  // the parent branch (typically staging or main) and applies the
  // feature's migrations to that branch's Lakebase pair. When the
  // parent is the production tier, that pair IS prod. Waiting here
  // turns "PR merged" into "migrations applied" as the workflow's
  // observable success condition.
  let migrate: MergeResult["migrate"];
  const waitMigrate = args.waitMigrate !== false;
  if (waitMigrate) {
    const timeoutMs = args.migrateTimeoutMs ?? DEFAULT_MIGRATE_TIMEOUT_MS;
    const pollMs = args.migratePollMs ?? DEFAULT_MIGRATE_POLL_MS;
    const fetchRuns = args.fetchRuns ?? listWorkflowRuns;
    // Prefer clock-independent SHA matching (the merge commit the API just
    // reported), falling back to the timestamp window only when the SHA is
    // unavailable. A caller-supplied predicate (tests) always wins.
    const predicate =
      args.migrateRunPredicate ??
      (paired.mergeCommitSha
        ? shaMigratePredicate(paired.mergeCommitSha)
        : defaultMigratePredicate);

    // The poll deadline is measured from mergedAt (the moment GitHub
    // recorded the merge), not from the start of the probe, so the
    // budget reflects "how long after merge can the downstream
    // workflow take." Translate that into a timeoutMs relative to
    // pollUntil's startedAt by shrinking the budget by however long
    // we've already burned between mergedAt and now.
    const elapsedSinceMerge = nowFn().getTime() - mergedAt.getTime();
    const remainingTimeoutMs = Math.max(0, timeoutMs - elapsedSinceMerge);

    let polls = 0;
    let matched: WorkflowRunSummary | undefined;
    let lastSeen: WorkflowRunSummary | undefined;
    try {
      const result = await pollUntil<WorkflowRunSummary>({
        timeoutMs: remainingTimeoutMs,
        intervalMs: pollMs,
        now: nowFn,
        sleep: args.sleep,
        probe: async () => {
          const runs = await fetchRuns(ownerRepo, 20);
          const candidates = runs
            .filter((r) => r.branch === gitBase)
            .filter((r) => predicate(r, mergedAt));
          if (candidates.length === 0) {
            return { done: false };
          }
          // Newest matching run wins.
          candidates.sort(
            (a, b) =>
              Date.parse(b.createdAt ?? "0") - Date.parse(a.createdAt ?? "0"),
          );
          lastSeen = candidates[0];
          const status = (lastSeen.status ?? "").toLowerCase();
          return status === "completed"
            ? { done: true, value: lastSeen }
            : { done: false };
        },
      });
      polls = result.polls;
      if (result.outcome === "done") {
        matched = result.value;
      }
    } catch (err) {
      warnings.push(
        `Downstream migrate poll errored: ${err instanceof Error ? err.message : String(err)}. Treating as advisory.`,
      );
    }
    // Interim mitigation (FEIP-8020): when the downstream migrate does not
    // confirm (a FAILED conclusion, or a fatal timeout), apply the parent
    // migrations LOCALLY with a freshly-minted token so git and Lakebase schema
    // do not diverge (a partial promotion). Returns true iff it applied; false
    // (no fallback provided, or the fallback itself failed) leaves the caller to
    // throw the original migrate error.
    const applyLocalFallback = async (reason: string): Promise<boolean> => {
      if (!args.localMigrateFallback) return false;
      const r = await args.localMigrateFallback();
      if (!r.ok) {
        warnings.push(
          `Local-migrate fallback FAILED after ${reason}: ${r.detail ?? "unknown error"}. ` +
            `git promoted but the parent schema is NOT applied (partial promotion); apply it manually.`,
        );
        return false;
      }
      next = { ...next, migrate_completed_at: nowFn().toISOString() };
      writeWorkflowState(args.projectDir, next);
      migrate = { ...(migrate ?? { waited: true, polls }), appliedLocally: true, authVerified };
      warnings.push(
        `Downstream migrate did not confirm (${reason}); applied the parent migrations LOCALLY instead. ` +
          `git and Lakebase schema are in sync${r.detail ? ` (${r.detail})` : ""}.`,
      );
      return true;
    };

    if (matched) {
      const runUrl = workflowRunUrl(ownerRepo, matched);
      const conclusion = (matched.conclusion ?? "").toLowerCase();
      migrate = {
        waited: true,
        runUrl,
        conclusion,
        polls,
        authVerified,
      };
      if (conclusion === "success") {
        next = {
          ...next,
          migrate_run_url: runUrl,
          migrate_completed_at: nowFn().toISOString(),
        };
        writeWorkflowState(args.projectDir, next);
      } else {
        const applied = await applyLocalFallback(`the downstream migrate finished conclusion=${conclusion} (${runUrl})`);
        if (!applied) {
          throw new ScmMergeError(
            `Downstream migrate workflow finished with conclusion=${conclusion}. Run ${runUrl} for details.`,
            "migrate-failed",
          );
        }
      }
    } else {
      const budgetSec = Math.round(
        (args.migrateTimeoutMs ?? DEFAULT_MIGRATE_TIMEOUT_MS) / 1000,
      );
      const lastStatus = lastSeen?.status ?? "(no matching run)";
      const timeoutFatal = args.migrateTimeoutFatal !== false;
      if (timeoutFatal) {
        migrate = { waited: true, polls, authVerified };
        const applied = await applyLocalFallback(
          `the downstream migrate did not complete within ${budgetSec}s (last seen: ${lastStatus})`,
        );
        if (!applied) {
          throw new ScmMergeError(
            `Timed out after ${budgetSec}s waiting for the downstream migrate workflow on "${gitBase}". Last seen status: ${lastStatus}.`,
            "migrate-timeout",
          );
        }
      } else {
        // Non-fatal: the GitHub merge + local fast-forward already landed and the
        // state is already `merged`. Surface the unconfirmed downstream migrate as
        // a warning + migrate.timedOut so the caller (e.g. the TDD drive) reaches
        // `done` instead of failing 30 minutes in on a slow/absent migrate run.
        migrate = { waited: true, polls, timedOut: true, authVerified };
        warnings.push(
          `Downstream migrate workflow on "${gitBase}" was not confirmed within ${budgetSec}s ` +
            `(last seen status: ${lastStatus}). The PR merged and your local ${gitBase} is synced; ` +
            `the migrate run may still be pending or running. Confirm it later via the Actions tab or re-run with --wait-migrate.`,
        );
      }
    }
  } else {
    migrate = { waited: false, polls: 0 };
  }

  return {
    state: next,
    paired,
    localBranchDeleted,
    headAfter,
    migrate,
    warnings,
  };
}

function workflowRunUrl(ownerRepo: string, run: WorkflowRunSummary): string {
  return `https://github.com/${ownerRepo}/actions/runs/${run.id}`;
}

/** Pull "123" out of "https://github.com/owner/repo/pull/123" (and similar). */
export function extractPullNumber(prUrl: string): number | undefined {
  const m = prUrl.match(/\/pull\/(\d+)(?:[/?#].*)?$/);
  if (!m) return undefined;
  const n = Number.parseInt(m[1], 10);
  return Number.isFinite(n) ? n : undefined;
}

function shellEscape(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`;
}


/**
 * Complete a HALF-DONE promotion: from state `merged` with no `migrate_completed_at`, apply the parent
 * tier's migrations (the same verified apply the merge's local fallback uses) and record
 * `migrate_completed_at`. `mergeFeature` refuses a `merged` state (its predecessor is `ci-green`), so
 * without this a feature whose downstream migrate failed could only be skipped as "shipped" with an
 * empty parent schema. Idempotent: an already-confirmed promotion is a no-op. Throws `migrate-failed`
 * when the apply does not verify the parent at head (never reports a sync it did not prove).
 */
export async function resumePromotionMigrate(args: {
  projectDir: string;
  applyParentMigrations: () => Promise<{ ok: boolean; detail?: string }>;
  now?: () => Date;
}): Promise<{ resumed: boolean; detail?: string }> {
  const current = readWorkflowState(args.projectDir);
  if (!current) throw new ScmMergeError("No SCM workflow state.", "no-state-file");
  if (current.state !== "merged") {
    throw new ScmMergeError(
      `resume-migrate needs state "merged" (a merged promotion whose schema did not confirm); got "${current.state}".`,
      "bad-precondition",
    );
  }
  if (!promotionSchemaPending(current)) return { resumed: false, detail: "parent schema already confirmed" };
  const r = await args.applyParentMigrations();
  if (!r.ok) {
    throw new ScmMergeError(
      `Could not apply the parent tier's migrations for the merged promotion: ${r.detail ?? "unknown error"}. ` +
        `git is merged but the parent schema is NOT applied (a partial promotion).`,
      "migrate-failed",
    );
  }
  writeWorkflowState(args.projectDir, { ...current, migrate_completed_at: (args.now ?? (() => new Date()))().toISOString() });
  return { resumed: true, detail: r.detail };
}
