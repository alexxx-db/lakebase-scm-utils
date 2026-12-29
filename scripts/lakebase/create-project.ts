// Orchestrator for `lakebase create-project` – bootstrap a fresh
// Lakebase-paired project.
//
// Wired in. All NotYetPortedError stubs are now real calls to
// the modules under scripts/. Mirrors ProjectCreationService.createProject
// from the extension; sync back to the extension via.

import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { writeEnvFile } from "./env-file.js";
import { verifyProject, verifyHooks, verifyWorkflows } from "./project-verify.js";
import { createRepo, getRepoFullName, getCurrentUser, deleteRepo } from "../github/repo.js";
import { cloneRepo } from "../git/clone.js";
import { gitInit } from "../git/init.js";
import { commitInitial, pushInitial, WorkflowScopeError } from "../git/commit-push.js";
import {
  createLakebaseProject,
  getDefaultBranchId,
  deleteLakebaseProject,
} from "./lakebase-project.js";
import {
  checkDatabricksAuth,
  databricksAuthPrereqMessage,
  checkGitHubPreflight,
  warmAndVerifyKit,
  kitWarmWarning,
  createRollbackLedger,
  withCreateRollback,
  validateCreateInputs,
  dirIsEmpty,
} from "./create-preflight.js";
import { scaffoldAll, substrateVersion } from "./scaffold.js";
import type { ClientFramework } from "./scaffold-language.js";
import { createLongRunningBranch } from "./long-running-branch.js";
import { enableE2eForProject } from "./enable-e2e.js";
import { ensureClientLockfile } from "./client-lockfile.js";
import { enableInfraForProject } from "./enable-infra.js";
import { setupRunner, removeRunner } from "./runner-setup.js";
import { syncCiSecrets, missingCiSecrets } from "../util/ci-secrets.js";
import { delay } from "../util/delay.js";
import {
  initWorkflowState,
  writeWorkflowState,
} from "./scm-workflow-state.js";

/**
 * Optional Consort setup, injected by callers that want a project bootstrapped
 * with the Consort (.sftdd/) scaffold + consort-config.json. The base substrate
 * does NOT depend on the Consort orchestration or its templates; the Consort kit
 * supplies these hooks. When omitted, createProject
 * creates a plain SCM project with no .sftdd/ artifacts.
 */
export interface ConsortSetupHooks {
  /** Lay down the .consort/ bootstrap scaffold into the project dir. */
  layDownScaffold(projectDir: string): void;
  /** Seed .lakebase/consort-config.json (per-role models, uiTrack, clientFramework). */
  seedConfig(
    projectDir: string,
    opts: {
      agentModels?: Record<string, string>;
      uiTrack?: boolean;
      clientFramework?: string;
      language?: "java" | "kotlin" | "python" | "nodejs" | "dotnet";
    },
  ): void;
}

/** @deprecated renamed to {@link ConsortSetupHooks}. Kept as a structural alias
 *  so callers importing the old name keep compiling. */
export type SftddSetupHooks = ConsortSetupHooks;

export interface CreateProjectArgs {
  /** Project name (Lakebase project id and local directory name). */
  projectName: string;
  /** Parent directory where the project folder will be created. */
  parentDir: string;
  /** Databricks workspace host URL (trailing slashes are stripped). */
  databricksHost: string;
  /** GitHub owner – required when createGithubRepo is true. */
  githubOwner?: string;
  /** Whether to create a GitHub repository (default: true). */
  createGithubRepo?: boolean;
  /** Whether to make the GitHub repo private (default: true). */
  privateRepo?: boolean;
  /** Project language stack (default: 'java'). */
  language?: "java" | "kotlin" | "python" | "nodejs" | "dotnet";
  /** .NET only: migration tool, "efcore" (default) or "flyway". */
  migrationTool?: "efcore" | "flyway";
  /** CI runner type (default: 'self-hosted'). */
  runnerType?: "self-hosted" | "github-hosted";
  /**
   * Lakebase tier topology for this project. An architectural choice
   * the caller (typically a wizard) should surface to the user rather
   * than picking silently. Features are short-lived branches, NOT
   * tiers; they are not counted in this number.
   *
   *   1 (or undefined) - prod only. Features fork from prod.
   *   2                 - prod + staging. Features fork from staging.
   *                       Staging accumulates merged features between
   *                       release windows; releases promote staging
   *                       to prod via a separate PR.
   *   3                 - prod + staging + dev. Features fork from dev.
   *                       Dev accumulates day-to-day feature integration;
   *                       periodically dev is promoted to staging.
   *
   * Scaffolding cuts the extra tiers off prod (staging) and off staging
   * (dev) via `createLongRunningBranch` (Lakebase no_expiry + git push
   * to origin). When `tiers === 1` (or omitted), only the prod default
   * branch exists.
   */
  tiers?: 1 | 2 | 3;
  /**
   * Whether the project has a user-facing UI. This is the SINGLE SOURCE for the
   * UX track: it is persisted to consort-config.json (project.uiTrack), which the
   * drive reads to run the UX Designer + design-guide/IA + design-adherence gate,
   * AND it drives the e2e scaffolding below (a UI project always gets e2e). There
   * is no separate env/flag door; this input is the one way in. Default: false.
   */
  uiTrack?: boolean;
  /**
   * Frontend the project ships. "react" scaffolds the first-class SPA client
   * under `client/` (React + TS + Vite + Vitest + Playwright); "none" ships no
   * client (server-rendered or pure JSON/CLI backend). When omitted, defaults
   * to "react" for a uiTrack project and "none" otherwise, so a UI project gets
   * a single-page app as the path of least resistance. Persisted to
   * consort-config.json (project.clientFramework).
   */
  clientFramework?: ClientFramework;
  /** Lay down the .sftdd/ scaffold from templates/sftdd-bootstrap/ (default: true). */
  enableSftdd?: boolean;
  /**
   * Wire Playwright into the project so `[E2E]`-tagged AC rows have a
   * runner: drops `playwright.config.ts` + `tests/e2e/smoke.spec.ts`,
   * adds `test:e2e` script + `@playwright/test` to `package.json`, and
   * appends an E2E block to `scripts/run-tests.sh`. Default: true for
   * `nodejs`, false otherwise. Java/Kotlin/Python projects can still
   * opt-in via `--enable-e2e`; the package.json patch is a no-op when
   * there is no package.json so the wire-up is partial (templates +
   * run-tests.sh only) until the project hand-rolls its own runner.
   * Phase 2.
   */
  enableE2e?: boolean;
  /**
   * Wire the [Infra]-tag runner into the project: adds a `test:infra`
   * script to package.json (which invokes the kit's
   * `lakebase-infra-runner` bin) and appends an infra block to
   * `scripts/run-tests.sh`. Default: true for `nodejs`, false otherwise
   * (mirrors the enableE2e default). Java/Kotlin/Python projects can
   * opt in via `--enable-infra`; the package.json patch is a no-op
   * when there is no package.json, so the wire-up is partial
   * (run-tests.sh only) until the project hand-rolls its own runner.
   */
  enableInfra?: boolean;
  /**
   * Skip the `.claude/commands/{design,build}.md` scaffold. Default:
   * false (commands are written). Set to true for projects that already
   * have their own slash commands they want to keep, or for non-Claude-Code
   * consumers that only use the substrate library.
   */
  skipCommands?: boolean;
  /**
   * Per-role model overrides for the TDD-workflow agents. Each role
   * carries a strongly-recommended model in its definition; this is where the
   * HIL overrides it for THIS project, asked at setup. Keyed by role name
   * (e.g. { "driver": "haiku", "spec-author": "opus" }). Omitted/empty means
   * every role uses its recommended model. Persisted to
   * .lakebase/agent-config.json (recommended seeded from the role defs).
   */
  agentModels?: Record<string, string>;
  /**
   * Consort setup hooks. When provided (and enableSftdd is not false), the base
   * scaffold lays down the .consort/ bootstrap and seeds consort-config.json via
   * these injected hooks. The kit supplies them; a plain SCM consumer omits them.
   */
  consortHooks?: ConsortSetupHooks;
  /** @deprecated renamed to {@link CreateProjectArgs.consortHooks}. Still read as
   *  a fallback so existing callers keep working; prefer `consortHooks`. */
  sftddHooks?: ConsortSetupHooks;
}

export interface CreateProjectResult {
  projectDir: string;
  githubRepoUrl?: string;
  lakebaseProjectId: string;
  lakebaseDefaultBranch: string;
  warnings: string[];
}

export type ProgressCallback = (step: string, detail?: string) => void;

/**
 * Orchestrate the 10-step project creation.
 *
 *   1. Create GitHub repo (Octokit) – useGithub only
 *   2. Wait for repo visibility (SAML/propagation) – useGithub only
 *   3. Clone repo OR git init local dir
 *   4. Create Lakebase project (databricks postgres create-project)
 *   5. Resolve default branch id
 *   6. Scaffold templates (common + language-specific via Spring Initializr or static).
 *      Ships .env.example only – .env is never written or committed by this flow.
 *      First post-checkout populates .env from .env.example with a fresh JWT.
 *   7. Sync CI secrets (DATABRICKS_HOST / LAKEBASE_PROJECT_ID / DATABRICKS_TOKEN) – useGithub
 *   8. Set up self-hosted runner – useGithub + self-hosted only
 *   9. Initial commit + push (workflow-scope error surfaced clearly) – push only if useGithub
 *  10. Health check (verifyHooks + verifyWorkflows) – warnings reported, not fatal
 */
export async function createProject(
  input: CreateProjectArgs,
  progress?: ProgressCallback
): Promise<CreateProjectResult> {
  const report = progress ?? (() => {});
  const projectDir = path.join(input.parentDir, input.projectName);
  const lakebaseProjectId = input.projectName;
  const host = input.databricksHost.replace(/\/+$/, "");
  const useGithub = input.createGithubRepo !== false;
  const language = input.language ?? "java";
  const runnerType = input.runnerType ?? "self-hosted";
  const enableSftdd = input.enableSftdd !== false;
  // uiTrack is the SINGLE SOURCE for "this project has a UI": it is persisted to
  // consort-config.json below (project.uiTrack, which the drive reads to run the UX
  // Designer + design-guide/IA + adherence gate) AND it drives e2e here. A UI
  // project ALWAYS gets the e2e harness; e2e may still be enabled independently
  // for a non-UI Node backend. Deriving e2e from uiTrack makes the old
  // contradiction (e2e on / uiTrack off, or the reverse) unrepresentable from
  // this one entry point.
  const uiTrack = input.uiTrack === true;
  const enableE2e =
    uiTrack || (input.enableE2e !== undefined ? input.enableE2e : language === "nodejs");
  // Invariant guard (belt-and-suspenders against a future edit): a UI project can
  // never be produced without its e2e harness.
  // Frontend: default to a React SPA for a UI project (the path of least
  // resistance), "none" otherwise. Explicit input always wins, so a uiTrack
  // project can still opt into server-rendered by passing clientFramework:"none".
  const clientFramework: ClientFramework =
    input.clientFramework ?? (uiTrack ? "react" : "none");
  if (uiTrack && !enableE2e) {
    throw new Error(
      "create-project: uiTrack requires the e2e harness; a UI project cannot be scaffolded without it.",
    );
  }
  const enableInfra =
    input.enableInfra !== undefined ? input.enableInfra : language === "nodejs";
  const skipCommands = input.skipCommands === true;
  const tiers = input.tiers;
  const warnings: string[] = [];

  // Cheap, pure-input validation runs BEFORE the auth probe so a bad request
  // fails without shelling out (and so the failure is the specific input error,
  // not a masking auth error). Covers: github-owner required, tiers 2/3 need a
  // remote (reject --no-github + tiers>1 here, not post-provision), and the
  // local-only dir check (a pre-existing EMPTY dir is fine; a non-empty one is
  // refused).
  {
    const v = validateCreateInputs({
      projectDir,
      useGithub,
      githubOwner: input.githubOwner,
      tiers,
      dirExists: (p) => fs.existsSync(p),
      dirIsEmpty,
    });
    if (!v.ok) throw new Error(v.reason);
  }
  const fullRepoName = input.githubOwner
    ? `${input.githubOwner}/${input.projectName}`
    : "";

  // State what the one-time provisioning creates up front; each step below reports as it
  // runs. Say what is happening, not how long it takes (no duration/ETA/slow framing).
  {
    const usesGithub = !!input.githubOwner && input.createGithubRepo !== false;
    const tierCount = input.tiers ?? 1;
    const bits = [
      usesGithub ? "GitHub repo" : "local git repo",
      "Lakebase database",
      "project files",
      usesGithub ? "CI service principal + self-hosted runner" : null,
      tierCount > 1 ? `${tierCount} tiers (prod${tierCount >= 2 ? " + staging" : ""}${tierCount >= 3 ? " + dev" : ""})` : null,
    ].filter(Boolean);
    report(
      `Setting up "${input.projectName}". This creates: ${bits.join(", ")}. ` +
        `The Consort toolkit downloads on first use. Progress:`,
    );
  }

  // ── Step 0: Databricks auth precondition (W5) ─────────────────
  // Probe auth up front. Without this, a missing/stale token fails cryptically
  // several steps in (at createLakebaseProject), after a GitHub repo may already
  // exist. Surfacing the one-time `databricks auth login` prereq here is the
  // single most common setup blocker, and it fails before anything is created.
  report("Checking Databricks authentication...");
  const auth = await checkDatabricksAuth(host);
  if (!auth.ok) {
    throw new Error(databricksAuthPrereqMessage(host, auth.reason));
  }

  // ── GitHub account + requisites precondition (B) ──────────────
  // ONE up-front GitHub preflight, BEFORE any repo / Lakebase project exists, so a
  // missing requisite fails in seconds with a fix instead of mid-create (where it
  // orphans partial artifacts): the active account resolves (else a wrong/absent
  // token 403s LATE at the push), the full required scope set is present (repo +
  // workflow — not just workflow), and the repo name is free. Conservative: notes
  // (owner/org mismatch, invisible/advisory scopes) are surfaced but never block.
  if (useGithub) {
    report("Checking GitHub account + token requisites...");
    const gh = await checkGitHubPreflight({ owner: input.githubOwner!, repoName: input.projectName });
    for (const w of gh.warnings) {
      warnings.push(w);
      report(`Note: ${w}`);
    }
    if (!gh.ok) throw new Error(gh.reason);
  }

  // The created-resources ledger (A3): each resource registers its teardown the
  // moment it is created, and a genuine provisioning throw inside the wrapper below
  // rolls back ALL of them in reverse — the GitHub repo, the runner, the local dir,
  // AND the Lakebase project together — leaving a clean "name is free" state (not
  // the old 4-artifact orphan where only the Lakebase project was undone). A
  // push-only failure is caught locally below and is NOT a provisioning throw, so
  // it never triggers a rollback.
  const rollback = createRollbackLedger();
  return await withCreateRollback(rollback, { report }, async (): Promise<CreateProjectResult> => {

  // ── Step 1+2: GitHub repo + clone, OR local-only setup ────────
  if (useGithub) {
    report("Creating GitHub repository...", fullRepoName);
    await createRepo(fullRepoName, {
      private: input.privateRepo !== false,
      description: `Lakebase project: ${input.projectName}`,
    });
    rollback.register(`GitHub repo ${fullRepoName}`, () => deleteRepo(fullRepoName));

    report("Waiting for GitHub repo to be visible...", fullRepoName);
    const probeDelays = [1000, 2000, 3000, 5000, 8000];
    let probeErr = "";
    let visible = false;
    for (const waitMs of probeDelays) {
      try {
        await getRepoFullName(fullRepoName);
        visible = true;
        break;
      } catch (err) {
        probeErr = err instanceof Error ? err.message : String(err);
        await delay(waitMs);
      }
    }
    if (!visible) {
      let activeUser = "";
      try {
        activeUser = await getCurrentUser();
      } catch {
        /* ignore */
      }
      const samlHint = /SAML|scope does not match|sso/i.test(probeErr)
        ? "\n\nThe error mentions SAML – re-sign in to GitHub and authorize SSO for this org."
        : "";
      const userHint =
        activeUser && activeUser !== input.githubOwner
          ? `\n\nNote: signed in as "${activeUser}", but the repo was created under "${input.githubOwner}".`
          : "";
      throw new Error(
        `GitHub repo "${fullRepoName}" was created but isn't visible after ~19s of polling.${samlHint}${userHint}\n\nLast probe error:\n  ${probeErr.split("\n")[0].slice(0, 200)}`
      );
    }
    report("Cloning repository...", projectDir);
    await cloneRepo({
      repoUrl: `https://github.com/${fullRepoName}.git`,
      parentDir: input.parentDir,
    });
    rollback.register(`local project dir ${projectDir}`, () => fs.rmSync(projectDir, { recursive: true, force: true }));
  } else {
    report("Creating local project directory...", projectDir);
    // A pre-existing EMPTY dir is accepted (validated up front); mkdir with
    // recursive is a no-op on it. A non-empty dir was already rejected.
    fs.mkdirSync(projectDir, { recursive: true });
    await gitInit(projectDir);
    rollback.register(`local project dir ${projectDir}`, () => fs.rmSync(projectDir, { recursive: true, force: true }));
  }

  // ── Step 3: Lakebase project ──────────────────────────────────
  report("Creating Lakebase database (provisioning Postgres)...", lakebaseProjectId);
  await createLakebaseProject({ projectId: lakebaseProjectId, host });
  // From here on the Lakebase project EXISTS; register its teardown so a later
  // provisioning throw rolls it back (W9) alongside the repo + dir above — a retry
  // with the same name would otherwise collide with the reserved/soft-deleted slug.
  rollback.register(`Lakebase project ${lakebaseProjectId}`, () => deleteLakebaseProject({ projectId: lakebaseProjectId, host }));

  // ── Step 4: Default branch lookup (non-fatal if not ready yet) ─
  report("Resolving database endpoint...");
  const defaultBranchId = await getDefaultBranchId({
    projectId: lakebaseProjectId,
    host,
  });

  // ── Step 5: Scaffold (templates + language project) ───────────
  report("Scaffolding project files...");
  await scaffoldAll({
    targetDir: projectDir,
    databricksHost: host,
    lakebaseProjectId,
    language,
    migrationTool: input.migrationTool,
    runnerType,
    skipCommands,
    clientFramework,
    report: (m, d) => report(m, d),
  });

  // ── Step 5b: .consort/ scaffold (injected by the Consort kit) ────────
  const consortHooks = input.consortHooks ?? input.sftddHooks;
  if (enableSftdd && consortHooks) {
    report("Scaffolding .consort/ workflow directory...");
    consortHooks.layDownScaffold(projectDir);
  }

  // ── Step 5c: Playwright E2E wire-up (phase 2) ────────
  if (enableE2e) {
    report("Wiring Playwright E2E support...");
    // A React SPA client owns the e2e lane (client/ Playwright); tell the seam
    // so it does not ALSO scaffold the backend's server-rendered e2e harness
    // (which would collide on the backend port in CI).
    const e2e = enableE2eForProject({
      projectDir,
      language,
      clientOwnsE2e: clientFramework !== "none",
    });
    if (e2e.templatesWritten.length > 0) {
      report(`  wrote ${e2e.templatesWritten.length} Playwright template(s)`);
    }
    if (e2e.packageJson.patched && (e2e.packageJson.scriptAdded || e2e.packageJson.depAdded)) {
      report("  patched package.json (test:e2e + @playwright/test)");
    } else if (!e2e.packageJson.patched) {
      report("  package.json absent, skipped npm wiring (non-Node project)");
    }
    if (e2e.runTestsScript.inserted) {
      report("  patched scripts/run-tests.sh");
    }
  }

  // ── Step 5d: [Infra]-tag runner wire-up ──────────────────
  if (enableInfra) {
    report("Wiring [Infra]-tag runner support...");
    const infra = enableInfraForProject({ projectDir });
    if (infra.packageJson.patched && infra.packageJson.scriptAdded) {
      report("  patched package.json (test:infra)");
    } else if (!infra.packageJson.patched) {
      report("  package.json absent, skipped npm wiring (non-Node project)");
    }
    if (infra.runTestsScript.inserted) {
      report("  patched scripts/run-tests.sh (infra block)");
    }
  }

  // (Step 6 – write .env – intentionally removed.)
  // Substrate ships .env.example only; .env is gitignored and never committed.
  // The post-checkout hook bootstraps .env from .env.example on first switch
  // and fills in the JWT-bearing connection material then. Keeping .env out
  // of the create flow eliminates the only path by which a real JWT could
  // end up staged in git.

  // ── Step 6: CI secrets (GitHub only) ──────────────────────────
  if (useGithub) {
    report("Setting up CI auth (service principal)...");
    try {
      // Canonical CI-token identity (durable 90-day PAT, project-scoped comment) — defaults
      // live in ci-secrets.ts so every mint path (create, repair, pre-push, preflight) matches.
      await syncCiSecrets({
        projectDir,
        databricksHost: host,
        lakebaseProjectId,
        ownerRepo: fullRepoName,
      });
      // VERIFY the secrets actually landed — syncCiSecrets fail-softs a dropped PAT, and a
      // swallowed failure here only surfaces at the first promotion CI run (no DATABASE_URL),
      // an entire feature later. Name the exact gaps + the one-command repair so it is actionable
      // NOW, not a buried warning.
      const missing = await missingCiSecrets(fullRepoName);
      if (missing.length > 0) {
        const m = `CI auth incomplete — repo secret(s) MISSING: ${missing.join(", ")}. CI cannot provision a per-PR Lakebase branch until fixed. Repair with: lakebase-sync-ci-secrets (run in the project).`;
        warnings.push(m);
        report(`WARNING: ${m}`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const m = `CI auth setup failed: ${msg}. CI will fail (no DATABASE_URL) until repaired — run: lakebase-sync-ci-secrets (in the project).`;
      warnings.push(m);
      report(`WARNING: ${m}`);
    }
  }

  // ── Step 7: Self-hosted runner (GitHub + self-hosted only) ────
  if (useGithub && runnerType === "self-hosted") {
    report("Setting up the self-hosted CI runner: downloading, extracting, and registering it...");
    try {
      await setupRunner({
        fullRepoName,
        projectName: input.projectName,
        report: (m) => report(m),
      });
      // Registered only after a SUCCESSFUL setup, so a provisioning throw later
      // tears the runner down (stop + deregister + rm dir) alongside the rest.
      rollback.register(`self-hosted runner ${input.projectName}`, () =>
        removeRunner({ fullRepoName, projectName: input.projectName }),
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      warnings.push(`Runner setup failed: ${msg}`);
      report(`Warning: runner setup failed (${msg}). CI workflows will queue until a runner is available.`);
    }
  } else if (useGithub) {
    report("Using GitHub-hosted runners – no local runner needed.");
  } else {
    report("Skipping runner setup (no GitHub repository).");
  }

  // ── Step 7c: SCM workflow-state seed (phase A) ──────
  // Stamp the scaffold-complete row so .lakebase/workflow-state.json
  // exists BEFORE the initial commit. The state file is intentionally
  // tracked in git (it is the gate surface phase B's transition CLIs
  // read + write); if it were written AFTER the initial commit it
  // would be left untracked, and every consumer would hit
  // "dirty-working-tree" on the next prepare-pr / abandon. The write
  // is best-effort: a failure surfaces as a warning rather than
  // aborting the scaffold, since the file is advisory until phase B.
  try {
    writeWorkflowState(
      projectDir,
      initWorkflowState({
        projectId: lakebaseProjectId,
        tierTopology: (tiers ?? 1) as 1 | 2 | 3,
      }),
    );
  } catch (err) {
    warnings.push(
      `SCM workflow-state seed failed (advisory): ${err instanceof Error ? err.message : String(err)}. Run lakebase-scm-state to inspect.`,
    );
  }

  // ── Step 7d: unified TDD run config ──────────
  // Seed .lakebase/consort-config.json, the one declarative source for the per-role
  // + per-turn model/effort matrix and the build/plan/project knobs (the
  // orchestrator resolves file -> default; the file is the SINGLE source, no env
  // override). Seeded with each role's recommended model + any HIL model overrides
  // chosen at setup, the navigator REVIEW turn pinned to low effort, and
  // project.uiTrack from the create-time input (the one way in for the UX lane).
  // Written before the initial commit so it is tracked, like workflow-state.json.
  // Best-effort: a failure is a warning; the code defaults still apply.
  if (enableSftdd && consortHooks) {
    try {
      consortHooks.seedConfig(projectDir, {
        agentModels: input.agentModels,
        uiTrack,
        clientFramework,
        language,
      });
    } catch (err) {
      warnings.push(
        `Consort config seed failed (advisory): ${err instanceof Error ? err.message : String(err)}. The role defaults still apply.`,
      );
    }
  }

  // ── Step 7d-bis: pin the substrate ref ────────────────────────
  // The scaffolded scripts/lk AND the CI workflows both resolve the substrate
  // (@databricks-solutions/lakebase-scm-utils) from .lakebase/scm-utils-ref. Pin
  // it to the version that scaffolded this project so runtime lk resolves the
  // SAME substrate the CI fallback (v{{LAKEBASE_SCM_UTILS_VERSION}}) pins, rather
  // than chasing a moving `main`. An explicit LAKEBASE_SCM_UTILS_REF wins (a
  // capture pins a working ref). Applies to EVERY project (SCM-only or Consort):
  // the substrate is always in play, so this is not gated on enableSftdd.
  {
    const envRef = process.env.LAKEBASE_SCM_UTILS_REF?.trim();
    const ver = substrateVersion();
    const scmRef = envRef || (ver !== "unknown" ? `v${ver}` : "");
    if (scmRef) {
      try {
        const dir = path.join(projectDir, ".lakebase");
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, "scm-utils-ref"), `${scmRef}\n`, "utf8");
      } catch (err) {
        warnings.push(`Substrate ref pin failed (advisory): ${err instanceof Error ? err.message : String(err)}.`);
      }
      // CI installs the substrate FROM this ref, so an UNPUBLISHED version (a scaffold run from a
      // local dev checkout, whose package.json carries the next, unreleased version) makes every
      // PR's CI fail at its first substrate step. Say so now, not at the first PR.
      if (substrateRefPublished(scmRef) === false) {
        warnings.push(
          `Substrate ref ${scmRef} (written to .lakebase/scm-utils-ref) is not published to the npm registry, ` +
            `so this project's CI cannot install the substrate and every PR fails at its first substrate step. ` +
            `npm-publish ${scmRef}, or re-scaffold with LAKEBASE_SCM_UTILS_REF=<a published tag> (or edit .lakebase/scm-utils-ref and commit).`,
        );
      }
    }
  }

  // ── Step 7e: pin the kit ref (the toolkit itself downloads on first use) ──
  // The scaffolded scripts/lk runs kit CLIs via `node dist/...` (~0.09s) instead
  // of npx-from-github (~3.5s/call). lk resolves the kit per ref into a shared
  // cache. Record the ref this project was scaffolded with WHEN PINNED
  // (LAKEBASE_KIT_REF) so lk resolves it from a file (a claude -p agent's bash does
  // not inherit env); unset means lk defaults to "main".
  //
  // We deliberately DO NOT download the toolkit here. It used to be prefetched +
  // verified at create under a 180s cap , but the toolkit install is a heavy git
  // dep-tree over the proxy that runs right at that edge, so the prefetch kept
  // getting killed and then re-downloaded anyway by the post-create
  // `./scripts/lk --refresh` (or the first `lk` command, which installs a cold
  // cache). Doing it twice , a fragile capped prefetch AND a reliable redo , was
  // pure downside (blocked create + a scary warning for work we repeat). So the
  // toolkit downloads ONCE, at that single reliable point.
  if (enableSftdd) {
    const kitRef = process.env.LAKEBASE_KIT_REF?.trim();
    if (kitRef) {
      try {
        const dir = path.join(projectDir, ".lakebase");
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, "kit-ref"), `${kitRef}\n`, "utf8");
      } catch (err) {
        warnings.push(`Kit ref pin failed (advisory): ${err instanceof Error ? err.message : String(err)}.`);
      }
    }
    report(
      "The Consort toolkit downloads on first use , run `./scripts/lk --refresh`, " +
        "or just your first `./scripts/lk` command, and it installs then.",
    );
  }

  // ── Step 7g: pre-warm the toolkit so the first push doesn't cold-download mid-hook (A1) ──
  // The scaffolded project's pre-push hook runs `./scripts/lk`, which triggers the
  // one-time cold download of the Consort toolkit (hundreds of npm fetches). If that
  // very first `lk` is the PUSH's hook, the heavy download races the push and the push
  // fails (the cold-download incident). Warming HERE — after the scaffold laid down
  // scripts/lk, before the push — makes the hook find a populated cache. Best-effort
  // with ONE retry: if warming still fails we do NOT block create (the push then
  // cold-downloads itself, exactly as before, and the retriable push below absorbs it).
  if (enableSftdd && useGithub) {
    report("Warming the Consort toolkit (so the first push doesn't cold-download mid-hook)...");
    let warm = warmAndVerifyKit(projectDir);
    if (!warm.ok) warm = warmAndVerifyKit(projectDir);
    if (!warm.ok) {
      const m = kitWarmWarning(projectDir, warm.reason);
      warnings.push(m);
      report(`Note: ${m}`);
    }
  }

  // ── Step 8: Initial commit (+ push when GitHub configured) ────
  const langLabels: Record<string, string> = {
    java: "Java/Spring Boot",
    kotlin: "Kotlin/Spring Boot",
    python: "Python/FastAPI",
    nodejs: "Node.js/Express",
    dotnet: `.NET/ASP.NET Core (${input.migrationTool === "flyway" ? "Flyway" : "EF Core"})`,
  };
  const langLabel = langLabels[language] ?? language;

  // ── Step 7f: client lockfile (UI projects) ───────────────────
  // Generate + registry-normalize client/package-lock.json BEFORE the commit so
  // `git add -A` tracks it. Without this the scaffold ships no client lock, and
  // the user's hand-generated one (made on the Databricks network) pins the npm
  // proxy and hangs a cold off-network install. Non-fatal: warn + continue.
  if (clientFramework !== "none") {
    report("Generating client package-lock.json (registry-normalized)...");
    const lock = await ensureClientLockfile({ projectDir });
    if (lock.generated) {
      report(`  wrote client/package-lock.json${lock.swaps > 0 ? ` (normalized ${lock.swaps} proxy URL(s) to the public registry)` : ""}`);
    } else {
      const m = `Could not generate client/package-lock.json (${lock.reason ?? "unknown"}). Generate it with: (cd client && npm install) — the lock is committed on first push.`;
      warnings.push(m);
      report(`WARNING: ${m}`);
    }
  }

  report("Creating initial commit...");
  await commitInitial(projectDir, `Initial project scaffold (${langLabel} + Lakebase)`);
  // The commit is now LOCAL on disk. A push failure after this point is RETRIABLE,
  // NOT a provisioning fault (A2): repo + Lakebase + runner + scaffold all succeeded,
  // so tearing them down for a transient first-push cold download is wrong. Push with
  // ONE retry (the toolkit is cached after the warm above / the first hook run); if it
  // STILL fails, leave every resource intact and print the one-line resume — do NOT
  // throw (which would fire the rollback ledger). A real `workflow`-scope rejection is
  // not transient and IS surfaced as a hard error.
  let pushLanded = !useGithub; // local-only: nothing to push → treat as landed
  if (useGithub) {
    try {
      await pushInitial({ projectDir, attempts: 2 });
      pushLanded = true;
    } catch (err) {
      if (err instanceof WorkflowScopeError) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      const m =
        `Provisioning is complete, but the initial push did not land after a retry: ${msg}. ` +
        `The project on disk is fine , finish it with: cd ${projectDir} && git push -u origin main`;
      warnings.push(m);
      report(`WARNING: ${m}`);
    }
  }

  // ── Step 8b: Long-running tier setup (architectural choice) ───
  // Tier semantics (features are NOT tiers, they are short-lived branches):
  //   tiers === 1 (default): prod only. No extra tiers cut.
  //   tiers === 2: cut staging (off prod).
  //   tiers === 3: cut staging (off prod) + dev (off staging).
  //
  // The substrate's createLongRunningBranch primitive is the only
  // supported path to cut a tier: it creates BOTH the Lakebase side
  // (no_expiry, forked from the named parent) AND the git side
  // (forked + pushed to origin), enforcing "every git branch gets a
  // Lakebase branch" for tiers too.
  //
  // Runs AFTER commitAndPush because createLongRunningBranch needs
  // origin to already have the parent ref (e.g. main, staging).
  // tiers 2/3 with --no-github is rejected up front by validateCreateInputs, so
  // by here useGithub is guaranteed true for any tiers>1 request.
  // Skip cleanly when the initial push did NOT land (A2): createLongRunningBranch
  // forks off origin/main, which does not exist yet — cutting a tier now would fail.
  // Surface the deferral so the user cuts the tiers after finishing the push.
  if ((tiers === 2 || tiers === 3) && !pushLanded) {
    const m =
      `INCOMPLETE TIERS: you requested ${tiers} tiers, but the initial push hasn't landed, so the ` +
      `tier branches can't fork off origin yet. After you finish the push (above), cut them with ` +
      `\`./scripts/lk lakebase-cut-tier --name staging --fork-from main\`${tiers === 3 ? " and `--name dev --fork-from staging`" : ""}.`;
    warnings.push(m);
    report(`WARNING: ${m}`);
  } else if (tiers === 2 || tiers === 3) {
    report(`Cutting staging tier (tiers=${tiers}) via createLongRunningBranch...`);
    try {
      await createLongRunningBranch({
        name: "staging",
        forkFromBranch: "main",
        projectId: lakebaseProjectId,
        workTreeDir: projectDir,
        databricksHost: host,
      });
    } catch (err) {
      warnings.push(
        `INCOMPLETE TIERS: you requested ${tiers} tiers but cutting 'staging' FAILED , the project is prod-only. ` +
          `Cause: ${err instanceof Error ? err.message : String(err)}. ` +
          `Recover WITHOUT re-creating: from the project dir run ` +
          `\`./scripts/lk lakebase-cut-tier --name staging --fork-from main\` (defaults instance + host from .env), ` +
          `then re-check with \`./scripts/lk lakebase-scm-state\`.`,
      );
    }

    if (tiers === 3) {
      report("Cutting dev tier (tiers=3) via createLongRunningBranch (off staging)...");
      try {
        await createLongRunningBranch({
          name: "dev",
          forkFromBranch: "staging",
          projectId: lakebaseProjectId,
          workTreeDir: projectDir,
          databricksHost: host,
        });
      } catch (err) {
        warnings.push(
          `INCOMPLETE TIERS: you requested 3 tiers but cutting 'dev' FAILED. ` +
            `Cause: ${err instanceof Error ? err.message : String(err)}. ` +
            `Recover WITHOUT re-creating: from the project dir run ` +
            `\`./scripts/lk lakebase-cut-tier --name dev --fork-from staging\`, ` +
            `then re-check with \`./scripts/lk lakebase-scm-state\`.`,
        );
      }
    }
  }


  // ── Step 9: Health check (advisory) ───────────────────────────
  report("Verifying project...");
  const health = verifyProject(projectDir);
  for (const w of health.warnings) {
    warnings.push(w);
    report(`Warning: ${w}`);
  }

  report("Project created successfully!");
  if (enableSftdd) {
    // Point the user at the convenient workflow launcher (scaffolded into
    // scripts/consort.sh): it drives the deterministic orchestrator.
    report(`Next: cd ${projectDir} && ./scripts/consort.sh plan`);
  }
  // Every project ships run-dev.sh so a human can open the running app in a
  // browser to review it (the working-software review the deploy gate signs off).
  report(`Review the running app: cd ${projectDir} && ./scripts/run-dev.sh`);
  return {
    projectDir,
    githubRepoUrl: useGithub ? `https://github.com/${fullRepoName}` : undefined,
    lakebaseProjectId,
    lakebaseDefaultBranch: defaultBranchId,
    warnings,
  };

    } // end withCreateRollback closure
  );
}

// Re-exports for callers that only need ported leaves.
export { writeEnvFile, verifyHooks, verifyWorkflows, verifyProject };

/** The package CI installs the substrate from (the npm REGISTRY tarball, which ships the built dist/;
 *  a git tag carries no dist/, so a tag alone cannot serve CI). */
const SUBSTRATE_PACKAGE = "@databricks-solutions/lakebase-scm-utils";

/**
 * Whether a VERSION-TAG substrate ref (`vX.Y.Z`) is published on the npm registry CI installs from:
 * true / false, or undefined when it cannot be decided (a branch or SHA ref, which is never a release;
 * no network; npm missing) so the caller only warns on a definite miss (an E404). `npmView` is
 * injectable for tests; it returns `npm view <spec> version` stdout or throws with npm's stderr.
 */
export function substrateRefPublished(
  ref: string,
  npmView: (spec: string) => string = (spec) =>
    execFileSync("npm", ["view", spec, "version"], { encoding: "utf8", timeout: 20_000, stdio: ["ignore", "pipe", "pipe"] }),
): boolean | undefined {
  const m = /^v(\d+\.\d+\.\d+.*)$/.exec(ref);
  if (!m) return undefined;
  try {
    return npmView(`${SUBSTRATE_PACKAGE}@${m[1]}`).trim() === m[1];
  } catch (err) {
    const detail = `${err instanceof Error ? err.message : String(err)} ${(err as { stderr?: unknown })?.stderr ?? ""}`;
    return /E404|is not in this registry|No match found/i.test(detail) ? false : undefined;
  }
}
