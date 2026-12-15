import { describe, it, expect, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// installHooks calls `git config --local`, which requires an actual git
// repo (not just a bare `.git/` directory). Tests that exercise installHooks
// or scaffoldStaticAll (which calls it) must initialise a real repo first.
function gitInit(dir: string): void {
  execSync("git init -q", { cwd: dir, stdio: "pipe" });
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
import {
  deployGitignore,
  deployVscodeSettings,
  deployEnvExample,
  deployDeployTargets,
  deployScripts,
  deployWorkflows,
  installHooks,
  patchWorkflowsForRunnerType,
  scaffoldStaticAll,
  deployClaudeSkills,
  deployClaudeSettings,
} from "../../scripts/lakebase/scaffold.js";

const tmpDirs: string[] = [];

afterEach(() => {
  while (tmpDirs.length) {
    const dir = tmpDirs.pop();
    if (dir) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
    }
  }
});

function mkTmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lbscm-scaffold-"));
  tmpDirs.push(dir);
  return dir;
}

describe("deployGitignore", () => {
  it("writes base + java extras for default language", async () => {
    const dir = mkTmp();
    await deployGitignore(dir);
    const content = fs.readFileSync(path.join(dir, ".gitignore"), "utf-8");
    expect(content.length).toBeGreaterThan(0);
    // Base content always present
    expect(content).toMatch(/\.env/);
  });

  it("ignores per-run TDD observability (agent-log + run-config) but NOT the committed corpus", async () => {
    // Regression guard: agent-log.jsonl + run-config.json are local to a single
    // feature drive and re-initialized each run. They must be gitignored so a
    // build's `git add -A` never carries one feature's log onto the next branch.
    // The committed .sftdd corpus (features/, planning/, workflow-state.json, ...)
    // must stay trackable.
    const dir = mkTmp();
    await deployGitignore(dir, "python");
    const content = fs.readFileSync(path.join(dir, ".gitignore"), "utf-8");
    expect(content).toMatch(/^\.sftdd\/agent-log\.jsonl$/m);
    expect(content).toMatch(/^\.sftdd\/run-config\.json$/m);
    // The corpus is NOT blanket-ignored (no bare `.sftdd/` or `.sftdd/**` rule).
    expect(content).not.toMatch(/^\.sftdd\/?\s*$/m);
    expect(content).not.toMatch(/^\.sftdd\/\*/m);
  });

  it("ignores the recorder's per-run observability (recorder-state, routing-decisions, turns/) and the .isaac tool dir, but NOT the corpus", async () => {
    // Regression guard: the turn recorder's internal file-hash map, its
    // routing-decision diagnostic stream, and the per-turn record dirs are
    // re-created every run and are NOT design corpus. Left untracked they block
    // the feature-branch fork's clean-tree check on a kit that still counts
    // untracked files, and a corpus `git add` could sweep them into history.
    // Same for an unrelated tool's local .isaac/ dir.
    const dir = mkTmp();
    await deployGitignore(dir, "python");
    const content = fs.readFileSync(path.join(dir, ".gitignore"), "utf-8");
    expect(content).toMatch(/^\.consort\/\.recorder-state\.json$/m);
    expect(content).toMatch(/^\.consort\/routing-decisions\.jsonl$/m);
    expect(content).toMatch(/^\.consort\/turns\/$/m);
    expect(content).toMatch(/^\.isaac\/$/m);
    // The corpus is NOT blanket-ignored (no bare `.consort/` rule).
    expect(content).not.toMatch(/^\.consort\/?\s*$/m);
    expect(content).not.toMatch(/^\.consort\/\*/m);
  });

  it("ignores the TOP-LEVEL pipeline pointer but NEVER the per-feature ledger (it's tracked by design)", async () => {
    // The per-feature .consort/features/<id>/pipeline.json is the DURABLE per-story ledger,
    // persisted on the feature branch so it survives across sessions — it must stay TRACKED.
    // A brief change ignored it, which lost the ledger and desynced consort-next; this guards the
    // revert. (A promotion-merge conflict on it is resolved at the merge layer, not by ignoring it.)
    const dir = mkTmp();
    await deployGitignore(dir, "python");
    const content = fs.readFileSync(path.join(dir, ".gitignore"), "utf-8");
    expect(content).toMatch(/^\.consort\/pipeline\.json$/m); // transient top-level pointer: ignored
    expect(content).not.toMatch(/features\/\*\/pipeline\.json/); // per-feature ledger: NOT ignored
    expect(content).not.toMatch(/^\.consort\/features\/?\s*$/m); // and never a blanket features/ ignore
  });

  it("ignores both run pins (.lakebase/{kit,scm-utils}-ref.local) but NOT the committed refs (Finding 28)", async () => {
    // The gitignored run pins must never be committed, so a branch checkout cannot
    // revert one and silently run the wrong kit/substrate. The committed
    // .lakebase/kit-ref and .lakebase/scm-utils-ref stay tracked (CI resolves
    // KIT_REF / SCM_UTILS_REF from them), so those must NOT be ignored.
    const dir = mkTmp();
    await deployGitignore(dir, "python");
    const content = fs.readFileSync(path.join(dir, ".gitignore"), "utf-8");
    expect(content).toMatch(/^\.lakebase\/kit-ref\.local$/m);
    expect(content).toMatch(/^\.lakebase\/scm-utils-ref\.local$/m);
    expect(content).not.toMatch(/^\.lakebase\/kit-ref$/m);
    expect(content).not.toMatch(/^\.lakebase\/scm-utils-ref$/m);
  });

  it("merges python extras when language=python", async () => {
    const dir = mkTmp();
    await deployGitignore(dir, "python");
    const content = fs.readFileSync(path.join(dir, ".gitignore"), "utf-8");
    // Python extras include things like __pycache__ / .venv
    expect(content).toMatch(/__pycache__|\.venv|\.pytest_cache/);
  });

  it("merges nodejs extras when language=nodejs", async () => {
    const dir = mkTmp();
    await deployGitignore(dir, "nodejs");
    const content = fs.readFileSync(path.join(dir, ".gitignore"), "utf-8");
    expect(content).toMatch(/node_modules/);
  });
});

describe("deployVscodeSettings", () => {
  it("creates .vscode/settings.json", async () => {
    const dir = mkTmp();
    await deployVscodeSettings(dir);
    const settingsPath = path.join(dir, ".vscode", "settings.json");
    expect(fs.existsSync(settingsPath)).toBe(true);
    expect(JSON.parse(fs.readFileSync(settingsPath, "utf-8"))).toBeTypeOf("object");
  });
});

describe("deployClaudeSettings", () => {
  // Mirror Claude Code's Bash permission matching for a `Bash(...)` allow rule: the
  // inside is a prefix; a trailing ` *` (or a bare `*`) allows any suffix, otherwise the
  // command must match exactly. This lets the test assert the allowlist actually COVERS
  // the command FORMS the headless driver runs , not just that some literal string is
  // present (the original test asserted the exact `Bash(npm run test:e2e)` and so PASSED
  // while the driver's real `npm run test:e2e -- <spec>` was denied for the trailing args).
  function allows(rules: string[], cmd: string): boolean {
    return rules.some((rule) => {
      const m = rule.match(/^Bash\((.*)\)$/);
      if (!m) return false;
      const pat = m[1];
      if (pat.endsWith("*")) return cmd.startsWith(pat.slice(0, -1)); // prefix (keeps trailing space)
      return cmd === pat;
    });
  }

  it("ships .claude/settings.json that COVERS the real driver verify command forms (not just literals)", async () => {
    const dir = mkTmp();
    const res = await deployClaudeSettings(dir);
    const settingsPath = path.join(dir, ".claude", "settings.json");
    expect(fs.existsSync(settingsPath)).toBe(true);
    expect(res.written).toContain(path.join(".claude", "settings.json"));
    const allow = (JSON.parse(fs.readFileSync(settingsPath, "utf-8")) as { permissions: { allow: string[] } })
      .permissions.allow;
    // Every command form the deterministic drive's role agents actually invoke (observed in
    // real runs) MUST be covered , else a headless `claude --agent <role>` is blocked pending
    // an approval no one can grant and cannot self-confirm GREEN. Regression guard for the
    // too-narrow patterns that denied the e2e + lk-shim commands (only the backend matched).
    for (const cmd of [
      "./scripts/run-tests.sh",
      "./scripts/lk consort-log --kind green --story S2",
      "uv run pytest tests/e2e/S2.py",
      "uv run alembic upgrade head",
      "uv run --extra dev pytest -m 'not migration'",
      "npm run test:e2e -- S2-reconcile",
      "npm --prefix /abs/proj/client run test:e2e -- S2-reconcile",
      "npm --prefix /abs/proj/client test",
      "npm --prefix /abs/proj/client run typecheck",
      "npx playwright test S2-reconcile --reporter=list",
      "npx --yes playwright install chromium",
    ]) {
      expect(allows(allow, cmd), `settings.json must allow: ${cmd}`).toBe(true);
    }
  });

  it("does NOT clobber an existing project settings.json (skips unless force)", async () => {
    const dir = mkTmp();
    const settingsPath = path.join(dir, ".claude", "settings.json");
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify({ permissions: { allow: ["Bash(my own rule)"] } }));
    const res = await deployClaudeSettings(dir);
    expect(res.written).toEqual([]);
    expect(res.skipped).toContain(path.join(".claude", "settings.json"));
    // The user's own settings survive untouched.
    const kept = JSON.parse(fs.readFileSync(settingsPath, "utf-8")) as { permissions: { allow: string[] } };
    expect(kept.permissions.allow).toEqual(["Bash(my own rule)"]);
  });
});

describe("deployEnvExample", () => {
  it("writes .env.example with host + project id substituted", async () => {
    const dir = mkTmp();
    await deployEnvExample(dir, {
      databricksHost: "https://test-workspace.cloud.databricks.com",
      lakebaseProjectId: "test-proj-123",
    });
    const content = fs.readFileSync(path.join(dir, ".env.example"), "utf-8");
    expect(content).toMatch(/^DATABRICKS_HOST=https:\/\/test-workspace\.cloud\.databricks\.com$/m);
    expect(content).toMatch(/^LAKEBASE_PROJECT_ID=test-proj-123$/m);
  });

  it("leaves placeholders untouched when values not provided", async () => {
    const dir = mkTmp();
    await deployEnvExample(dir);
    const content = fs.readFileSync(path.join(dir, ".env.example"), "utf-8");
    expect(content).toMatch(/DATABRICKS_HOST=/);
    expect(content).toMatch(/LAKEBASE_PROJECT_ID=/);
  });
});

describe("deployDeployTargets", () => {
  it("substitutes {{PROJECT_NAME}} when provided", async () => {
    const dir = mkTmp();
    await deployDeployTargets(dir, "my-cool-app");
    const dest = path.join(dir, "deploy-targets.yaml");
    if (!fs.existsSync(dest)) return; // optional template
    const content = fs.readFileSync(dest, "utf-8");
    expect(content).not.toContain("{{PROJECT_NAME}}");
    expect(content).toContain("my-cool-app");
  });
});

describe("deployScripts + deployWorkflows", () => {
  it("populates scripts/ with executable files", async () => {
    const dir = mkTmp();
    const scripts = await deployScripts(dir);
    expect(scripts.length).toBeGreaterThan(0);
    for (const name of scripts) {
      const stat = fs.statSync(path.join(dir, "scripts", name));
      // 0o100 mask checks owner execute bit
      expect(stat.mode & 0o100).not.toBe(0);
    }
  });

  it("populates .github/workflows/ with pr.yml and merge.yml", async () => {
    const dir = mkTmp();
    const workflows = await deployWorkflows(dir);
    expect(workflows).toContain("pr.yml");
    expect(workflows).toContain("merge.yml");
  });

  it("substitutes {{LAKEBASE_SCM_UTILS_VERSION}} in the scripts (scm-utils/<version> connection label)", async () => {
    // post-checkout.sh / setup-federation.sh label their psql connections
    // `scm-utils/<version>` when NOT run under a Consort drive. The version is stamped at
    // scaffold time (runtime shell can't know this package's version), so the literal
    // placeholder must NOT survive , shipping it would make the label `scm-utils/{{...}}`.
    const dir = mkTmp();
    await deployScripts(dir);
    for (const name of ["post-checkout.sh", "setup-federation.sh"]) {
      const content = fs.readFileSync(path.join(dir, "scripts", name), "utf-8");
      expect(content, `${name} must not ship the literal placeholder`).not.toContain("{{LAKEBASE_SCM_UTILS_VERSION}}");
      expect(content, `${name} must carry a scm-utils/<version> label`).toMatch(/scm-utils\/\d+\.\d+\.\d+/);
    }
  });
});

describe("deployWorkflows: {{LAKEBASE_SCM_UTILS_VERSION}} substitution", () => {
  // Kit version pinning happens at scaffold-time so the generated YAML
  // resolves the substrate via a stable `github:.../#vX.Y.Z` ref. After
  // copy, no scaffolded file should contain the literal placeholder.
  it("substitutes {{LAKEBASE_SCM_UTILS_VERSION}} in scaffolded pr.yml with the kit's package.json version", async () => {
    const dir = mkTmp();
    await deployWorkflows(dir);
    const prYml = fs.readFileSync(path.join(dir, ".github", "workflows", "pr.yml"), "utf-8");
    expect(prYml).not.toContain("{{LAKEBASE_SCM_UTILS_VERSION}}");
    // The kit's own package.json version is the FALLBACK the Resolve substrate ref step
    // uses when .lakebase/scm-utils-ref is absent (Finding 24: CI follows scm-utils-ref, so the
    // call sites resolve #"${SCM_UTILS_REF}" rather than a baked literal pin).
    const kitPkg = JSON.parse(
      fs.readFileSync(
        path.join(__dirname, "..", "..", "package.json"),
        "utf-8"
      )
    ) as { version: string };
    expect(prYml).toContain(`SCM_UTILS_REF:-v${kitPkg.version}`);
    expect(prYml).toContain('--package="${SCM_UTILS_NPX_PKG}"');
    expect(prYml).not.toMatch(/lakebase-scm-utils#v\d/);
  });

  it("scaffolded pr.yml routes migrations through the substrate's lakebase-schema-migrate CLI", async () => {
    const dir = mkTmp();
    await deployWorkflows(dir);
    const prYml = fs.readFileSync(path.join(dir, ".github", "workflows", "pr.yml"), "utf-8");
    // Substrate routing line, not the old language-branched mvnw/uv/npx-knex shape.
    expect(prYml).toMatch(/lakebase-schema-migrate apply/);
    expect(prYml).toMatch(/github:databricks-solutions\/lakebase-scm-utils/);
    expect(prYml).toMatch(/--instance "\$LAKEBASE_PROJECT_ID"/);
    expect(prYml).toMatch(/--branch "\$LAKEBASE_BRANCH_NAME"/);
    // The old per-language branches MUST be gone – substrate handles
    // language detection internally.
    expect(prYml).not.toMatch(/flyway:migrate/);
    expect(prYml).not.toMatch(/uv run alembic upgrade head/);
    expect(prYml).not.toMatch(/npx knex migrate:latest/);
  });

  it("scaffolded pr.yml's migrate step passes auth from secrets with DATABRICKS_AUTH_TYPE=pat", async () => {
    // Regression guard: the substrate's lakebase-schema-migrate CLI spawns
    // `databricks postgres list-endpoints` under the hood. On Databricks
    // CLI v1+ that call fails with "stored credentials from older CLI
    // versions are no longer used" unless DATABRICKS_AUTH_TYPE=pat is
    // set in the step env. Pulling DATABRICKS_HOST from `env.X` (which
    // is empty unless a prior step echoed into $GITHUB_ENV) is the trap
    // we want to prevent regressing into.
    const dir = mkTmp();
    await deployWorkflows(dir);
    const prYml = fs.readFileSync(path.join(dir, ".github", "workflows", "pr.yml"), "utf-8");
    // Extract the Run migrations (CI branch) step's env block via a
    // narrow regex - other steps have their own env blocks we don't
    // want to false-match against.
    const migrateBlock = prYml.match(
      /- name: Run migrations \(CI branch\)[\s\S]*?(?=\n\s*- name:|Z)/,
    );
    expect(migrateBlock, "Run migrations (CI branch) step not found").toBeTruthy();
    const block = migrateBlock![0];
    expect(block).toMatch(/DATABRICKS_HOST:\s*\$\{\{\s*secrets\.DATABRICKS_HOST\s*\}\}/);
    expect(block).toMatch(/DATABRICKS_TOKEN:\s*\$\{\{\s*secrets\.DATABRICKS_TOKEN\s*\}\}/);
    expect(block).toMatch(/DATABRICKS_AUTH_TYPE:\s*pat/);
    // The trap: env.DATABRICKS_HOST (empty unless someone echoed it).
    expect(block).not.toMatch(/DATABRICKS_HOST:\s*\$\{\{\s*env\.DATABRICKS_HOST\s*\}\}/);
  });

  it("scaffolded pr.yml includes the Flyway CLI install step gated on pom.xml", async () => {
    const dir = mkTmp();
    await deployWorkflows(dir);
    const prYml = fs.readFileSync(path.join(dir, ".github", "workflows", "pr.yml"), "utf-8");
    expect(prYml).toMatch(/name: Install Flyway CLI/);
    // Runtime gate: only install on Java/Kotlin projects (pom.xml present).
    expect(prYml).toMatch(/hashFiles\('pom\.xml'\) != ''/);
  });

  it("scaffolded pr.yml's Install Flyway step short-circuits when flyway is on PATH", async () => {
    // Prevents a regression where the step unconditionally curl'd from
    // repo1.maven.org. Internal self-hosted runners often have flyway
    // already on PATH via brew/apt; the kit must use it before reaching
    // out to the network.
    const dir = mkTmp();
    await deployWorkflows(dir);
    const prYml = fs.readFileSync(path.join(dir, ".github", "workflows", "pr.yml"), "utf-8");
    expect(prYml).toMatch(/command -v flyway >\/dev\/null 2>&1/);
    expect(prYml).toMatch(/skipping download/);
  });

  it("scaffolded pr.yml honors FLYWAY_DOWNLOAD_BASE_URL via vars.* and env default", async () => {
    // For runners behind a Maven-proxy mirror (e.g. internal proxies
    // that block repo1.maven.org). The vars.X reference wires the GH
    // Actions repo Variable into the step's env; the bash fallback
    // keeps repo1.maven.org as the default when the var is unset.
    const dir = mkTmp();
    await deployWorkflows(dir);
    const prYml = fs.readFileSync(path.join(dir, ".github", "workflows", "pr.yml"), "utf-8");
    expect(prYml).toMatch(/FLYWAY_DOWNLOAD_BASE_URL:\s*\$\{\{\s*vars\.FLYWAY_DOWNLOAD_BASE_URL\s*\}\}/);
    expect(prYml).toMatch(/FLYWAY_BASE="\$\{FLYWAY_DOWNLOAD_BASE_URL:-https:\/\/repo1\.maven\.org\/maven2\}"/);
  });

  it("scaffolded merge.yml substitutes the substrate version and substrate-routes its migrate + snapshot steps", async () => {
    // PR3: same substrate-routing pattern as pr.yml, applied
    // to merge.yml's migrate-target job. Locks down all four lessons
    // learned during the ecom + python-devloop integration loop:
    //   - kit version substitution at scaffold time
    //   - migrations route through `lakebase-schema-migrate apply`
    //   - snapshot routes through `lakebase-cut-backup`
    //   - Flyway-install detects existing binary + supports proxy
    //   - migrate + snapshot + cleanup pass DATABRICKS_AUTH_TYPE=pat
    const dir = mkTmp();
    await deployWorkflows(dir);
    const mergeYml = fs.readFileSync(path.join(dir, ".github", "workflows", "merge.yml"), "utf-8");
    const kitPkg = JSON.parse(
      fs.readFileSync(path.join(__dirname, "..", "..", "package.json"), "utf-8"),
    ) as { version: string };

    // Substitution leaves no placeholder behind; the substrate version is the Resolve
    // kit ref fallback and the call sites resolve #"${SCM_UTILS_REF}" (Finding 24).
    expect(mergeYml).not.toContain("{{LAKEBASE_SCM_UTILS_VERSION}}");
    expect(mergeYml).toContain(`SCM_UTILS_REF:-v${kitPkg.version}`);
    expect(mergeYml).toContain('--package="${SCM_UTILS_NPX_PKG}"');
    expect(mergeYml).not.toMatch(/lakebase-scm-utils#v\d/);

    // Substrate routing for migrations (replaces the language-branched
    // mvnw/uv-run/npx-knex block). merge.yml migrates the PARENT TIER, so it must
    // use `apply-tier` (the promotion opt-in), NOT plain `apply` (which refuses a
    // protected tier -> 2-tier/3-tier merges would fail).
    expect(mergeYml).toMatch(/lakebase-schema-migrate apply-tier/);
    expect(mergeYml).not.toMatch(/lakebase-schema-migrate apply\s+\\/);
    expect(mergeYml).not.toMatch(/\.\/mvnw -q flyway:migrate/);
    expect(mergeYml).not.toMatch(/uv run alembic upgrade head/);
    expect(mergeYml).not.toMatch(/npx knex migrate:latest/);

    // Substrate routing for the pre-migration snapshot (cut-backup CLI).
    expect(mergeYml).toMatch(/lakebase-cut-backup/);
    expect(mergeYml).toMatch(/--source "\$DEFAULT_NAME"/);
    expect(mergeYml).toMatch(/--name "\$SNAPSHOT_NAME"/);
    // The old inline `databricks postgres create-branch ... --json {...}`
    // invocation MUST be gone from the snapshot step body. (The string
    // may still appear inside a comment explaining the substrate's
    // internals - we narrow this to the actual invocation shape.)
    expect(mergeYml).not.toMatch(/^\s*databricks postgres create-branch\s/m);

    // Flyway-install step has the PATH-detection + base URL override.
    expect(mergeYml).toMatch(/command -v flyway >\/dev\/null 2>&1/);
    expect(mergeYml).toMatch(/FLYWAY_DOWNLOAD_BASE_URL:\s*\$\{\{\s*vars\.FLYWAY_DOWNLOAD_BASE_URL\s*\}\}/);

    // Each substrate-routed step (snapshot, migrate, cleanup) must
    // pass DATABRICKS_AUTH_TYPE=pat alongside the token, or the v1+
    // databricks CLI hits the credential-cache rejection.
    const stepNames = [
      "Create pre-migration snapshot",
      "Run migrations \\(target\\)",
      "Clean up or preserve snapshot",
    ];
    for (const stepName of stepNames) {
      const re = new RegExp(`- name: ${stepName}[\\s\\S]*?(?=\\n\\s*- name:|\\Z)`);
      const m = mergeYml.match(re);
      expect(m, `${stepName} step not found in merge.yml`).toBeTruthy();
      const block = m![0];
      expect(block).toMatch(/DATABRICKS_HOST:\s*\$\{\{\s*secrets\.DATABRICKS_HOST\s*\}\}/);
      expect(block).toMatch(/DATABRICKS_TOKEN:\s*\$\{\{\s*secrets\.DATABRICKS_TOKEN\s*\}\}/);
      expect(block).toMatch(/DATABRICKS_AUTH_TYPE:\s*pat/);
    }
  });

  it("falls back to 'unknown' when templatesDir points at a tree without a package.json", async () => {
    // Build a minimal fixture: tmpRoot has only `templates/project/common/.github/workflows/`,
    // no package.json at tmpRoot. kitVersion() resolves via path.dirname twice,
    // so the lookup target is tmpRoot/package.json – which is absent.
    const fixture = mkTmp();
    const templates = path.join(fixture, "templates", "project");
    const wfDir = path.join(templates, "common", ".github", "workflows");
    fs.mkdirSync(wfDir, { recursive: true });
    // Marker file expected by findTemplatesDir (not consulted when
    // templatesDir is passed explicitly, but cheap to include).
    fs.writeFileSync(path.join(templates, "common", ".gitignore.base"), "");
    fs.writeFileSync(
      path.join(wfDir, "pr.yml"),
      "kit: {{LAKEBASE_SCM_UTILS_VERSION}}\n"
    );

    const target = mkTmp();
    await deployWorkflows(target, { templatesDir: templates });
    const out = fs.readFileSync(path.join(target, ".github", "workflows", "pr.yml"), "utf-8");
    expect(out).toBe("kit: unknown\n");
  });
});

describe("installHooks", () => {
  it("throws when target dir has no .git/", async () => {
    const dir = mkTmp();
    await deployScripts(dir);
    await expect(installHooks(dir)).rejects.toThrow(/Not a git repo root/);
  });

  it("installs hook files into .git/hooks/ when scripts present", async () => {
    const dir = mkTmp();
    gitInit(dir);
    await deployScripts(dir);
    const summary = await installHooks(dir);
    expect(summary).toMatch(/Installed hooks/);
    // At least post-checkout, prepare-commit-msg, pre-push should exist
    expect(fs.existsSync(path.join(dir, ".git", "hooks", "post-checkout"))).toBe(true);
    expect(fs.existsSync(path.join(dir, ".git", "hooks", "prepare-commit-msg"))).toBe(true);
    expect(fs.existsSync(path.join(dir, ".git", "hooks", "pre-push"))).toBe(true);
  });
});

describe("patchWorkflowsForRunnerType", () => {
  // Templates ship with `runs-on: self-hosted` (per). The patch
  // function rewrites `runs-on: self-hosted` -> `runs-on: ubuntu-latest`
  // for github-hosted, and swaps the setup-java block for self-hosted.
  it("swaps runs-on to ubuntu-latest for github-hosted", async () => {
    const dir = mkTmp();
    await deployWorkflows(dir);
    const before = fs.readFileSync(path.join(dir, ".github", "workflows", "pr.yml"), "utf-8");
    expect(before).toMatch(/runs-on: self-hosted/);
    await patchWorkflowsForRunnerType(dir, "github-hosted");
    const after = fs.readFileSync(path.join(dir, ".github", "workflows", "pr.yml"), "utf-8");
    expect(after).not.toMatch(/runs-on: self-hosted/);
    expect(after).toMatch(/runs-on: ubuntu-latest/);
  });

  it("swaps setup-java for self-hosted (local-JDK probe + gated fallback) and leaves mvnw calls online", async () => {
    const dir = mkTmp();
    await deployWorkflows(dir);
    await patchWorkflowsForRunnerType(dir, "self-hosted");
    for (const file of ["pr.yml", "merge.yml"]) {
      const filePath = path.join(dir, ".github", "workflows", file);
      if (!fs.existsSync(filePath)) continue;
      const content = fs.readFileSync(filePath, "utf-8");
      // After patch, the local-JDK probe step must be present. This is
      // the fast path: a self-hosted runner that already has java on
      // PATH skips the download entirely.
      expect(content).toMatch(/Set up JDK \(probe local\)/);
      expect(content).toMatch(/local_jdk=found/);
      expect(content).toMatch(/local_jdk=missing/);
      // setup-java@v4 may still appear, but ONLY inside the gated
      // fallback step (i.e. on the same patch as an
      // `if: ... local_jdk == 'missing'` guard). A bare
      // `uses: actions/setup-java@v4` with no preceding if-guard
      // would mean the runner always pays the download cost.
      const lines = content.split("\n");
      for (let i = 0; i < lines.length; i++) {
        if (/uses:\s*actions\/setup-java@v4/.test(lines[i])) {
          // Look back up to ~10 lines for the if-guard tied to this
          // step. The patched composite places the if: a couple of
          // lines above the uses:.
          const back = lines.slice(Math.max(0, i - 10), i).join("\n");
          expect(back).toMatch(/local_jdk\s*==\s*'missing'/);
        }
      }
      // mvnw calls stay online. Maven resolves through the user's
      // ~/.m2/settings.xml mirror; forcing -o here would block
      // plugin-prefix lookups (e.g. `flyway:migrate`) on a cold runner.
      const mvnwHits = content.match(/\.\/mvnw\s+\S+/g) ?? [];
      for (const hit of mvnwHits) {
        expect(hit).not.toMatch(/\.\/mvnw -o\b/);
      }
    }
  });
});

describe("scaffoldStaticAll orchestrator", () => {
  it("populates a fresh dir end-to-end (with .git/)", async () => {
    const dir = mkTmp();
    gitInit(dir);
    const reports: string[] = [];
    const result = await scaffoldStaticAll({
      targetDir: dir,
      databricksHost: "https://h",
      lakebaseProjectId: "p",
      language: "python",
      runnerType: "github-hosted",
      report: (m) => reports.push(m),
    });
    expect(result.scripts.length).toBeGreaterThan(0);
    expect(result.workflows).toContain("pr.yml");
    expect(result.hooksInstalled).toMatch(/Installed hooks/);
    // Spot-check critical files
    expect(fs.existsSync(path.join(dir, ".env.example"))).toBe(true);
    expect(fs.existsSync(path.join(dir, ".gitignore"))).toBe(true);
    expect(fs.existsSync(path.join(dir, ".vscode", "settings.json"))).toBe(true);
    expect(fs.existsSync(path.join(dir, ".github", "workflows", "pr.yml"))).toBe(true);
    expect(reports.length).toBeGreaterThan(5);
  });
});

describe("deployClaudeSkills: substrate owns its own skills", () => {
  it("deploys the substrate's own lakebase-scm-workflows with no templatesDir", async () => {
    const target = mkTmp();
    await deployClaudeSkills(target);
    // lakebase-scm-workflows is the substrate's own skill and ships from here.
    expect(
      fs.existsSync(path.join(target, ".claude", "skills", "lakebase-scm-workflows", "SKILL.md")),
    ).toBe(true);
  });

  it("deploys BOTH the substrate's own skill AND the extension kit's skills", async () => {
    // A fake extension kit that carries its own skill but NOT lakebase-scm-workflows
    // (the kit refers to the substrate's copy). templatesDir points at its tree.
    const kit = mkTmp();
    fs.mkdirSync(path.join(kit, "skills", "my-kit-skill"), { recursive: true });
    fs.writeFileSync(path.join(kit, "skills", "my-kit-skill", "SKILL.md"), "# my-kit-skill\n");
    const target = mkTmp();
    await deployClaudeSkills(target, { templatesDir: path.join(kit, "templates", "project") });
    // The kit's own skill deploys...
    expect(
      fs.existsSync(path.join(target, ".claude", "skills", "my-kit-skill", "SKILL.md")),
    ).toBe(true);
    // ...and the substrate's scm skill deploys from the substrate, though the kit
    // has no copy of it.
    expect(
      fs.existsSync(path.join(target, ".claude", "skills", "lakebase-scm-workflows", "SKILL.md")),
    ).toBe(true);
  });
});
