// SCM workflow wait-ci (phase B+): pr-ready -> ci-green.
//
// Polls the PR's check-runs via getPullRequest until the aggregate
// ciStatus becomes "success" or "failure", up to a configurable
// timeout. On success, advances the workflow state to ci-green and
// records the run URL + green-at timestamp. On failure, surfaces the
// failed checks without advancing state (the user can re-push fixes
// and re-run the bin).

import { exec } from "../util/exec.js";
import { syncWithParent, type ParentSyncOutcome } from "./parent-sync.js";
import { getPullRequest, type PullRequestInfo } from "../github/pr.js";
import { getOwnerRepo } from "../git/remote.js";
import { pollUntil } from "../util/poll-until.js";
import {
  readWorkflowState,
  writeWorkflowState,
  type ScmWorkflowState,
} from "./scm-workflow-state.js";

export class ScmWaitCiError extends Error {
  constructor(
    message: string,
    public readonly code:
      | "no-state-file"
      | "bad-precondition"
      | "no-github-remote"
      | "ci-failed"
      | "pr-conflicting"
      | "no-runner"
      | "timeout"
      | "pr-not-found",
  ) {
    super(message);
    this.name = "ScmWaitCiError";
  }
}

export interface WaitCiArgs {
  projectDir: string;
  /** Total budget for the poll loop, milliseconds. Default: 30 minutes. */
  timeoutMs?: number;
  /** Interval between polls, milliseconds. Default: 30 seconds. */
  pollMs?: number;
  /**
   * Grace window for a run to START (transition QUEUED -> IN_PROGRESS), milliseconds. If CI is still
   * pending AND every check is still QUEUED (none ever started) past this window, no runner picked the
   * run up — almost always a self-hosted runner that is offline. Fail FAST with an actionable
   * diagnosis rather than dead-waiting the full timeoutMs on a run that can never advance (mirrors the
   * conflicting-PR fast-fail). A GitHub-hosted run, or a self-hosted run with an online idle runner,
   * starts within seconds, so the default is generous enough to never false-trip those. Default: 3 min.
   */
  runnerGraceMs?: number;
  /** Clock injection for testability. */
  now?: () => Date;
  /**
   * Replace the underlying getPullRequest with a test double. The
   * default uses the real one. Internal/testing surface; the CLI does
   * not expose this flag.
   */
  fetchPr?: (
    ownerRepo: string,
    headBranch: string,
  ) => Promise<PullRequestInfo | undefined>;
  /**
   * Replace the sleep step so tests can run sub-second. Default:
   * the substrate's delay util.
   */
  sleep?: (ms: number) => Promise<void>;
  /** Inject for tests: bring the base branch into the feature branch (default syncWithParent). */
  syncParent?: (a: { projectDir: string; parent: string }) => Promise<ParentSyncOutcome>;
  /** Inject for tests: push the feature branch (default `git push origin <branch>`). */
  pushBranch?: (a: { projectDir: string; branch: string }) => Promise<void>;
}

export interface WaitCiResult {
  state: ScmWorkflowState;
  /** PR info captured at the moment CI went green. */
  pr: PullRequestInfo;
  /** Number of polls performed (>= 1). */
  polls: number;
}

const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000;
const DEFAULT_POLL_MS = 30 * 1000;
const DEFAULT_RUNNER_GRACE_MS = 3 * 60 * 1000;

/** A check-run that has left the QUEUED state — a runner has picked it up (or it already finished). */
function hasStarted(check: { status?: string; conclusion?: string }): boolean {
  const s = (check.status ?? "").toUpperCase();
  const c = (check.conclusion ?? "").toUpperCase();
  // status is IN_PROGRESS/COMPLETED once a runner takes it; a conclusion means it ran to an end.
  return (s !== "" && s !== "QUEUED" && s !== "PENDING" && s !== "WAITING") || (c !== "" && c !== "NEUTRAL");
}

export async function waitForCi(args: WaitCiArgs): Promise<WaitCiResult> {
  const current = readWorkflowState(args.projectDir);
  if (!current) {
    throw new ScmWaitCiError(
      "No SCM workflow state. Claim + prepare-pr first.",
      "no-state-file",
    );
  }
  if (current.state !== "pr-ready") {
    throw new ScmWaitCiError(
      `wait-ci refuses state "${current.state}". Allowed predecessor: pr-ready.`,
      "bad-precondition",
    );
  }
  if (!current.branch) {
    throw new ScmWaitCiError(
      "pr-ready row is missing branch; cannot resolve the PR.",
      "bad-precondition",
    );
  }
  const ownerRepo = await getOwnerRepo(args.projectDir);
  if (!ownerRepo) {
    throw new ScmWaitCiError(
      "No GitHub remote found at origin.",
      "no-github-remote",
    );
  }

  const timeoutMs = args.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const pollMs = args.pollMs ?? DEFAULT_POLL_MS;
  const runnerGraceMs = args.runnerGraceMs ?? DEFAULT_RUNNER_GRACE_MS;
  const fetchPr = args.fetchPr ?? getPullRequest;
  const now = args.now ?? (() => new Date());
  // Hoist into a local so the async closure sees a narrowed string.
  const headBranch = current.branch;
  // Track the loop start + whether any check ever LEFT the QUEUED state. A run that started and then
  // hangs is a genuine CI stall (let it ride to the timeout); a run that NEVER starts is a missing
  // runner (fail fast). everStarted latches true so a later transient re-query can't un-set it.
  let startedAt = now().getTime();
  let everStarted = false;
  // One-shot parent sync for a CONFLICTING PR (a sibling feature merged first): merge the base in,
  // push (the synchronize event dispatches CI), then keep waiting on the new run.
  let synced = false;
  let syncError: string | undefined;
  const syncParent = args.syncParent ?? ((a: { projectDir: string; parent: string }) => syncWithParent(a));
  const pushBranch =
    args.pushBranch ??
    (async (a: { projectDir: string; branch: string }) => {
      await exec(`git push origin ${a.branch}`, { cwd: a.projectDir, timeout: 60_000 });
    });

  // The probe encodes the three terminal outcomes: success (done +
  // value), pending (done: false), and the two throw-cases (PR
  // disappeared, CI failed). pollUntil propagates throws unchanged, so
  // those errors land at the caller with the right code.
  let lastPr: PullRequestInfo | undefined;
  const result = await pollUntil<PullRequestInfo>({
    timeoutMs,
    intervalMs: pollMs,
    now,
    sleep: args.sleep,
    probe: async () => {
      lastPr = await fetchPr(ownerRepo, headBranch);
      if (!lastPr) {
        throw new ScmWaitCiError(
          `No open PR found for head=${headBranch} on ${ownerRepo}. Did the PR get closed?`,
          "pr-not-found",
        );
      }
      if (lastPr.ciStatus === "success") {
        return { done: true, value: lastPr };
      }
      // A CONFLICTING PR (merge conflict with base) has no mergeable ref, so GitHub never
      // dispatches the `pull_request` workflow — CI stays at 0 runs forever. Detect it and
      // surface at once (resolve + re-push re-triggers), rather than spinning to the timeout
      // on a `pending` that can never advance. Guard on `mergeableState==="dirty"` AND no
      // checks yet, so a transient null/unknown while GitHub computes mergeability doesn't
      // false-trip, and a PR that already has runs is judged by ciStatus as before.
      if (lastPr.mergeableState === "dirty" && lastPr.checks.length === 0 && !synced) {
        synced = true;
        // A sync that cannot run (no local checkout, fetch failed) falls through to the plain
        // pr-conflicting error below, with the reason, rather than masking it.
        let sync: ParentSyncOutcome | undefined;
        try {
          sync = await syncParent({ projectDir: args.projectDir, parent: lastPr.baseBranch });
        } catch (e) {
          syncError = e instanceof Error ? e.message.split("\n")[0] : String(e);
        }
        if (sync?.kind === "conflict") {
          throw new ScmWaitCiError(
            `PR ${lastPr.url} conflicts with ${lastPr.baseBranch} in: ${sync.files.join(", ")}. Merge origin/${lastPr.baseBranch} into ${headBranch}, resolve those files, commit, push, and re-run wait-ci.`,
            "pr-conflicting",
          );
        }
        if (sync?.kind === "merged") {
          await pushBranch({ projectDir: args.projectDir, branch: headBranch });
          startedAt = now().getTime(); // the runner-grace window restarts for the new run
          everStarted = false;
          return { done: false };
        }
      }
      if (lastPr.mergeableState === "dirty" && lastPr.checks.length === 0) {
        throw new ScmWaitCiError(
          `PR ${lastPr.url} is CONFLICTING with ${lastPr.baseBranch} – GitHub will not dispatch CI (0 runs) until the conflict is resolved. Reconcile the branch and re-push; the synchronize event will trigger CI.` +
            (syncError ? ` (automatic sync with ${lastPr.baseBranch} could not run: ${syncError})` : ""),
          "pr-conflicting",
        );
      }
      if (lastPr.ciStatus === "failure") {
        const failed = lastPr.checks
          .filter((c) => /(FAILURE|TIMED_OUT|CANCELLED|ACTION_REQUIRED)/i.test(c.conclusion))
          .map((c) => `${c.name} (${c.conclusion})`);
        throw new ScmWaitCiError(
          `CI failed for PR ${lastPr.url}. Failed checks: ${failed.join(", ") || "(unknown)"}.`,
          "ci-failed",
        );
      }
      // Fast-fail a run NO RUNNER picks up. Once checks exist, latch everStarted the moment any leaves
      // QUEUED. If, past the grace window, checks exist but NONE ever started, the run is stuck QUEUED
      // with no available runner (overwhelmingly a self-hosted runner that is offline) — it can never
      // advance, so surface at once with the fix instead of spinning to the full timeout. (A run that
      // started then stalled keeps everStarted=true and rides to the timeout as a genuine CI hang.)
      if (lastPr.checks.some(hasStarted)) everStarted = true;
      if (
        !everStarted &&
        lastPr.checks.length > 0 &&
        now().getTime() - startedAt >= runnerGraceMs
      ) {
        const queued = lastPr.checks.map((c) => `${c.name} (${c.status || "QUEUED"})`).join(", ");
        throw new ScmWaitCiError(
          `CI for PR ${lastPr.url} has been QUEUED for ${Math.round((now().getTime() - startedAt) / 1000)}s with no runner picking it up — the check(s) [${queued}] never started. ` +
            `This almost always means the repo's self-hosted CI runner is OFFLINE. Verify with: ` +
            `gh api repos/<owner>/<repo>/actions/runners (look for status:"online"); for a Lakebase scaffold, start it with ` +
            `\`( cd ~/.lakebase/runners/<project> && nohup ./run.sh >/dev/null 2>&1 & )\`. Then re-run wait-ci.`,
          "no-runner",
        );
      }
      return { done: false };
    },
  });

  if (result.outcome === "timeout") {
    throw new ScmWaitCiError(
      `Timed out after ${Math.round(timeoutMs / 1000)}s waiting for CI on PR ${lastPr?.url ?? current.pr_url ?? "(unknown)"}. Last status: ${lastPr?.ciStatus ?? "(no poll completed)"}.`,
      "timeout",
    );
  }
  const greenPr = result.value;
  const runUrl = pickRunUrl(greenPr);
  const next: ScmWorkflowState = {
    ...current,
    state: "ci-green",
    ci_run_url: runUrl,
    ci_green_at: now().toISOString(),
  };
  writeWorkflowState(args.projectDir, next);
  return { state: next, pr: greenPr, polls: result.polls };
}

function pickRunUrl(pr: PullRequestInfo): string {
  const withUrl = pr.checks.find((c) => c.detailsUrl);
  return withUrl?.detailsUrl ?? pr.url;
}
