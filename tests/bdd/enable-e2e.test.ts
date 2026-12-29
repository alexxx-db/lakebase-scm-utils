// Phase 2 BDD coverage. Hermetic: every test runs against a
// tmpdir built from in-repo fixtures so we never shell out to npm. The
// pr.yml template gets a content-sanity test so a future edit that drops
// the project-root E2E step fails this suite, not silently in CI.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  addE2eToRunTestsScript,
  addPlaywrightToPackageJson,
  ensurePythonE2eDeps,
  ensurePythonBddDeps,
  enableE2eForProject,
  NODE_E2E_TEMPLATE_FILES,
  PYTHON_E2E_TEMPLATE_FILES,
  PLAYWRIGHT_TEST_VERSION_RANGE,
} from "../../scripts/lakebase/enable-e2e.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(here, "..", "..");
const REPO_TEMPLATES = path.join(REPO_ROOT, "templates", "project");
const KIT_RUN_TESTS_SH = path.join(REPO_TEMPLATES, "common", "scripts", "run-tests.sh");

function mkTempProject(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `feip7094-p2-${prefix}-`));
}

function rmTempProject(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* best-effort */
  }
}

function seedNodeProject(projectDir: string): void {
  fs.writeFileSync(
    path.join(projectDir, "package.json"),
    JSON.stringify(
      {
        name: "fixture-project",
        version: "0.0.0",
        scripts: { test: "jest --forceExit", migrate: "knex migrate:latest" },
        devDependencies: { jest: "^29.7.0" },
      },
      null,
      2
    ) + "\n"
  );
}

function seedRunTestsScript(projectDir: string): void {
  const scriptDir = path.join(projectDir, "scripts");
  fs.mkdirSync(scriptDir, { recursive: true });
  fs.copyFileSync(KIT_RUN_TESTS_SH, path.join(scriptDir, "run-tests.sh"));
}

describe("addPlaywrightToPackageJson", () => {
  let projectDir: string;
  beforeEach(() => {
    projectDir = mkTempProject("pkg");
  });
  afterEach(() => rmTempProject(projectDir));

  it("adds the test:e2e script and the @playwright/test devDependency", () => {
    seedNodeProject(projectDir);
    const result = addPlaywrightToPackageJson({ projectDir });
    expect(result).toEqual({ patched: true, scriptAdded: true, depAdded: true });
    const pkg = JSON.parse(fs.readFileSync(path.join(projectDir, "package.json"), "utf8"));
    expect(pkg.scripts["test:e2e"]).toBe("playwright test");
    expect(pkg.devDependencies["@playwright/test"]).toBe(PLAYWRIGHT_TEST_VERSION_RANGE);
    // Existing scripts and deps are preserved.
    expect(pkg.scripts.test).toBe("jest --forceExit");
    expect(pkg.devDependencies.jest).toBe("^29.7.0");
  });

  it("is idempotent: a second invocation reports zero adds", () => {
    seedNodeProject(projectDir);
    addPlaywrightToPackageJson({ projectDir });
    const second = addPlaywrightToPackageJson({ projectDir });
    expect(second).toEqual({ patched: true, scriptAdded: false, depAdded: false });
  });

  it("honors a user-pinned version when @playwright/test is already present", () => {
    seedNodeProject(projectDir);
    const pkg = JSON.parse(fs.readFileSync(path.join(projectDir, "package.json"), "utf8"));
    pkg.devDependencies["@playwright/test"] = "1.42.0";
    fs.writeFileSync(path.join(projectDir, "package.json"), JSON.stringify(pkg, null, 2) + "\n");
    const result = addPlaywrightToPackageJson({ projectDir });
    expect(result.depAdded).toBe(false);
    const fresh = JSON.parse(fs.readFileSync(path.join(projectDir, "package.json"), "utf8"));
    expect(fresh.devDependencies["@playwright/test"]).toBe("1.42.0");
  });

  it("no-ops when package.json is absent", () => {
    const result = addPlaywrightToPackageJson({ projectDir });
    expect(result).toEqual({ patched: false, scriptAdded: false, depAdded: false });
    expect(fs.existsSync(path.join(projectDir, "package.json"))).toBe(false);
  });

  it("respects a versionRange override", () => {
    seedNodeProject(projectDir);
    addPlaywrightToPackageJson({ projectDir, versionRange: "1.49.1" });
    const pkg = JSON.parse(fs.readFileSync(path.join(projectDir, "package.json"), "utf8"));
    expect(pkg.devDependencies["@playwright/test"]).toBe("1.49.1");
  });
});

describe("addE2eToRunTestsScript", () => {
  let projectDir: string;
  beforeEach(() => {
    projectDir = mkTempProject("rts");
  });
  afterEach(() => rmTempProject(projectDir));

  it("appends a Playwright-invocation block to scripts/run-tests.sh", () => {
    seedRunTestsScript(projectDir);
    const before = fs.readFileSync(path.join(projectDir, "scripts", "run-tests.sh"), "utf8");
    const result = addE2eToRunTestsScript({ projectDir });
    expect(result).toEqual({ patched: true, inserted: true });
    const after = fs.readFileSync(path.join(projectDir, "scripts", "run-tests.sh"), "utf8");
    expect(after.startsWith(before.replace(/\n+$/, "\n"))).toBe(true);
    expect(after).toMatch(/Running Playwright E2E tests/);
    expect(after).toMatch(/playwright\.config\.ts/);
    expect(after).toMatch(/npm run test:e2e/);
    // Local E2E free-port allocation (CI-parity): the appended block self-allocates
    // free ports so a stale :8000 / :5173 can't hard-fail Playwright's webServer, and
    // is self-contained so it also works appended onto consort's block-less base.
    expect(after).toMatch(/free_port 8000/);
    expect(after).toMatch(/E2E_BACKEND_PORT=/);
    expect(after).toMatch(/scripts\/port-utils\.sh/);
    // Issue #197: the verify must never REUSE a stale server bound to an unmigrated
    // branch. CI=1 forces every playwright.config vintage's reuseExistingServer
    // guard off (old `!CI` and new `!!BASE_URL` alike), on ALL JS invocations.
    expect(after).toMatch(/CI=1 npm run test:e2e/);
    expect(after).toMatch(/CI=1 npx --yes playwright test --pass-with-no-tests/);
    // And a lingering uvicorn/vite on the conventional default ports is cleared
    // (TERM, never when the deploy gate pre-serves via BASE_URL).
    expect(after).toMatch(/clearing a stale listener on/);
    expect(after).toMatch(/lsof -ti tcp:/);
    expect(after).toMatch(/BASE_URL/);
  });

  it("is idempotent: a second invocation does not insert again", () => {
    seedRunTestsScript(projectDir);
    addE2eToRunTestsScript({ projectDir });
    const once = fs.readFileSync(path.join(projectDir, "scripts", "run-tests.sh"), "utf8");
    const second = addE2eToRunTestsScript({ projectDir });
    expect(second).toEqual({ patched: true, inserted: false });
    const twice = fs.readFileSync(path.join(projectDir, "scripts", "run-tests.sh"), "utf8");
    expect(twice).toBe(once);
  });

  it("no-ops when scripts/run-tests.sh is absent", () => {
    const result = addE2eToRunTestsScript({ projectDir });
    expect(result).toEqual({ patched: false, inserted: false });
  });

  it("the Python E2E block treats pytest exit 5 (no tests collected) as success", () => {
    // A story that ships no E2E specs yet leaves tests/e2e with only the
    // scaffolded conftest, so `pytest tests/e2e` collects 0 and exits 5. That
    // must NOT fail the run (which would false-fail the deploy-verify gate).
    seedRunTestsScript(projectDir);
    addE2eToRunTestsScript({ projectDir });
    const after = fs.readFileSync(path.join(projectDir, "scripts", "run-tests.sh"), "utf8");
    expect(after).toMatch(/Running Python E2E tests/);
    // Exit code captured, then exit 5 tolerated while any other non-zero fails.
    expect(after).toMatch(/e2e_rc=\$\?/);
    expect(after).toMatch(/if \[ "\$e2e_rc" -ne 0 \] && \[ "\$e2e_rc" -ne 5 \]; then exit "\$e2e_rc"; fi/);
  });

  it("runs the CLIENT-workspace Playwright too (client/playwright.config.ts) , the local/CI E2E-parity fix", () => {
    // A full-stack project keeps its SPA's Playwright under client/, which CI runs as
    // its own client-gated step. Without this branch the local deploy-verify skipped
    // the client E2E entirely and failures only surfaced in CI.
    seedRunTestsScript(projectDir);
    addE2eToRunTestsScript({ projectDir });
    const after = fs.readFileSync(path.join(projectDir, "scripts", "run-tests.sh"), "utf8");
    expect(after).toMatch(/Running client Playwright E2E tests/);
    expect(after).toMatch(/REPO_ROOT\/client\/playwright\.config\.ts/);
    expect(after).toMatch(/cd "\$REPO_ROOT\/client" && CI=1 npx --yes playwright test --pass-with-no-tests/);
    // Browser install runs from the client workspace, mirroring CI's client step.
    expect(after).toMatch(/cd "\$REPO_ROOT\/client" && npx --yes playwright install chromium/);
  });

  it("UPGRADES an old block (no client branch) in place , no duplicate", () => {
    // A project scaffolded before the client-workspace branch carries the base marker
    // but not the client one. The appender must REPLACE the old block, not no-op and
    // not append a second one, so the parity fix retrofits cleanly.
    seedRunTestsScript(projectDir);
    const scriptPath = path.join(projectDir, "scripts", "run-tests.sh");
    // Simulate the OLD block: the base marker + a root-only invocation, no client branch.
    const oldBlock =
      '\n# run Playwright E2E suite when configured\n' +
      'if [ -f "$REPO_ROOT/playwright.config.ts" ]; then\n  (cd "$REPO_ROOT" && npm run test:e2e)\nfi\n';
    fs.appendFileSync(scriptPath, oldBlock);
    const result = addE2eToRunTestsScript({ projectDir });
    expect(result).toEqual({ patched: true, inserted: true });
    const after = fs.readFileSync(scriptPath, "utf8");
    // Exactly ONE base-marker occurrence (replaced, not duplicated) + the client branch now present.
    expect(after.match(/# run Playwright E2E suite when configured/g)).toHaveLength(1);
    expect(after).toMatch(/# run client Playwright E2E suite when configured/);
    expect(after).toMatch(/Running client Playwright E2E tests/);
    // A second call is now a no-op (base + client markers both present).
    expect(addE2eToRunTestsScript({ projectDir })).toEqual({ patched: true, inserted: false });
  });

  it("does NOT clobber the primary body when the template HEADER quotes the marker (regression)", () => {
    // consort's vendored run-tests.sh documents the E2E-assembly contract in a header
    // comment that QUOTES the marker verbatim inside backticks. The old substring
    // `indexOf(MARKER)` matched that prose mention and truncated the ENTIRE primary
    // body (REPO_ROOT + pytest + vitest), leaving a hollow, always-exit-0 harness —
    // the clobber that silently disabled every honest-GREEN + deploy verify. The
    // marker must anchor to a standalone LINE, so the comment mention is ignored.
    const scriptPath = path.join(projectDir, "scripts", "run-tests.sh");
    fs.mkdirSync(path.dirname(scriptPath), { recursive: true });
    const quotingTemplate = [
      "#!/usr/bin/env bash",
      "# E2E-ASSEMBLY CONTRACT: the block is appended per-project, delimited by the marker",
      "# `# run Playwright E2E suite when configured`). Do NOT inline the E2E block here.",
      "set -e",
      'SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"',
      'REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"',
      'cd "$REPO_ROOT"',
      'echo "primary suite"',
      '(cd "$REPO_ROOT" && uv run --extra dev pytest --ignore=tests/e2e)',
      '( cd "$REPO_ROOT/client" && npm test )',
      "",
    ].join("\n");
    fs.writeFileSync(scriptPath, quotingTemplate, "utf8");

    const result = addE2eToRunTestsScript({ projectDir });
    expect(result).toEqual({ patched: true, inserted: true });
    const after = fs.readFileSync(scriptPath, "utf8");

    // The primary body SURVIVES (the clobber dropped exactly these).
    expect(after).toMatch(/REPO_ROOT="\$\(cd "\$SCRIPT_DIR\/\.\." && pwd\)"/);
    expect(after).toMatch(/pytest --ignore=tests\/e2e/);
    expect(after).toMatch(/cd "\$REPO_ROOT\/client" && npm test/);
    // The E2E block appended once; the header's quoted mention is NOT a standalone
    // marker line, so only the real block's opening line counts.
    expect(after).toMatch(/Running Playwright E2E tests/);
    expect((after.match(/^# run Playwright E2E suite when configured$/gm) ?? []).length).toBe(1);
    // Idempotent on the quoting template too.
    expect(addE2eToRunTestsScript({ projectDir })).toEqual({ patched: true, inserted: false });
  });
});

describe("ensurePythonE2eDeps (pyproject dev-extras patch)", () => {
  let projectDir: string;
  beforeEach(() => {
    projectDir = mkTempProject("pydeps");
  });
  afterEach(() => rmTempProject(projectDir));

  const py = () => path.join(projectDir, "pyproject.toml");

  it("inserts pytest-playwright into an existing dev array, preserving siblings", () => {
    fs.writeFileSync(
      py(),
      '[project]\nname = "x"\n\n[project.optional-dependencies]\ndev = [\n    "pytest>=8.0.0",\n    "httpx>=0.27.0",\n]\n',
    );
    const r = ensurePythonE2eDeps({ projectDir });
    expect(r).toEqual({ patched: true, depAdded: true });
    const out = fs.readFileSync(py(), "utf8");
    expect(out).toMatch(/pytest-playwright/);
    expect(out).toMatch(/"pytest>=8\.0\.0"/);
    expect(out).toMatch(/"httpx>=0\.27\.0"/);
  });

  it("is idempotent: a second call adds nothing", () => {
    fs.writeFileSync(
      py(),
      '[project]\nname = "x"\n\n[project.optional-dependencies]\ndev = [\n    "pytest>=8.0.0",\n]\n',
    );
    ensurePythonE2eDeps({ projectDir });
    const after1 = fs.readFileSync(py(), "utf8");
    const r2 = ensurePythonE2eDeps({ projectDir });
    expect(r2).toEqual({ patched: true, depAdded: false });
    expect(fs.readFileSync(py(), "utf8")).toBe(after1);
    expect((after1.match(/pytest-playwright/g) ?? []).length).toBe(1);
  });

  it("appends a dev extras table when none exists (retrofit)", () => {
    fs.writeFileSync(py(), '[project]\nname = "x"\n');
    const r = ensurePythonE2eDeps({ projectDir });
    expect(r).toEqual({ patched: true, depAdded: true });
    const out = fs.readFileSync(py(), "utf8");
    expect(out).toMatch(/\[project\.optional-dependencies\]/);
    expect(out).toMatch(/pytest-playwright/);
  });

  it("no-ops when pyproject.toml is absent", () => {
    expect(ensurePythonE2eDeps({ projectDir })).toEqual({ patched: false, depAdded: false });
  });

  it("ensurePythonBddDeps adds pytest-bdd (idempotent), preserving siblings", () => {
    fs.writeFileSync(
      py(),
      '[project]\nname = "x"\n\n[project.optional-dependencies]\ndev = [\n    "pytest>=8.0.0",\n]\n',
    );
    expect(ensurePythonBddDeps({ projectDir })).toEqual({ patched: true, depAdded: true });
    const out = fs.readFileSync(py(), "utf8");
    expect(out).toMatch(/pytest-bdd/);
    expect(out).toMatch(/"pytest>=8\.0\.0"/);
    expect(ensurePythonBddDeps({ projectDir })).toEqual({ patched: true, depAdded: false });
    expect((fs.readFileSync(py(), "utf8").match(/pytest-bdd/g) ?? []).length).toBe(1);
  });
});

describe("enableE2eForProject orchestrator", () => {
  let projectDir: string;
  beforeEach(() => {
    projectDir = mkTempProject("orch");
  });
  afterEach(() => rmTempProject(projectDir));

  it("Node project: drops the NODE e2e templates, patches package.json + run-tests.sh (no Python conftest)", () => {
    seedNodeProject(projectDir);
    seedRunTestsScript(projectDir);
    const result = enableE2eForProject({ projectDir, language: "nodejs", templatesDir: REPO_TEMPLATES });
    expect(result.templatesWritten.sort()).toEqual([...NODE_E2E_TEMPLATE_FILES].sort());
    expect(result.packageJson.scriptAdded).toBe(true);
    expect(result.packageJson.depAdded).toBe(true);
    expect(result.runTestsScript.inserted).toBe(true);
    for (const rel of NODE_E2E_TEMPLATE_FILES) {
      expect(fs.existsSync(path.join(projectDir, rel))).toBe(true);
    }
    // The Python live_server conftest must NOT ship into a Node project.
    for (const rel of PYTHON_E2E_TEMPLATE_FILES) {
      expect(fs.existsSync(path.join(projectDir, rel))).toBe(false);
    }
  });

  it("Python project: ships tests/e2e/conftest.py (live_server), NOT the Node playwright.config", () => {
    // Regression for the E2E-on-Python scaffold gap: a Python project (no
    // package.json, has pyproject.toml) must get its live_server conftest, the
    // prior all-or-nothing early-return dropped it and the driver fabricated one.
    // Realistic kit-scaffold pyproject (dev extras present) so we exercise the
    // insert-into-existing-`dev`-array path the live scaffold uses.
    fs.writeFileSync(
      path.join(projectDir, "pyproject.toml"),
      '[project]\nname = "x"\n\n[project.optional-dependencies]\ndev = [\n    "pytest>=8.0.0",\n    "httpx>=0.27.0",\n]\n',
    );
    seedRunTestsScript(projectDir);
    const result = enableE2eForProject({ projectDir, language: "python", templatesDir: REPO_TEMPLATES });
    expect(result.templatesWritten).toEqual([...PYTHON_E2E_TEMPLATE_FILES]);
    expect(fs.existsSync(path.join(projectDir, "tests", "e2e", "conftest.py"))).toBe(true);
    // No package.json to wire, and the Node config must NOT ship (it would trip CI's E2E gate).
    expect(result.packageJson).toEqual({ patched: false, scriptAdded: false, depAdded: false });
    expect(fs.existsSync(path.join(projectDir, "playwright.config.ts"))).toBe(false);
    // The Playwright RUNNER dep must be declared in pyproject's dev extras, the
    // shipped conftest + specs use the `page` fixture (else ModuleNotFoundError).
    expect(result.pyproject.depAdded).toBe(true);
    const pyproject = fs.readFileSync(path.join(projectDir, "pyproject.toml"), "utf8");
    expect(pyproject).toMatch(/pytest-playwright/);
    expect(pyproject).toMatch(/pytest-bdd/); // AC behavior scenarios authored as Gherkin
    expect(pyproject).toMatch(/"pytest>=8\.0\.0"/); // existing deps preserved
    expect(pyproject).toMatch(/"httpx>=0\.27\.0"/);
    // run-tests.sh patched: its block installs the browser then runs the suite.
    expect(result.runTestsScript.inserted).toBe(true);
    const runTests = fs.readFileSync(path.join(projectDir, "scripts", "run-tests.sh"), "utf8");
    expect(runTests).toMatch(/pytest tests\/e2e/);
    expect(runTests).toMatch(/playwright install chromium/);
  });

  it("is safe on non-Node projects: templates SKIPPED, package.json untouched, run-tests.sh still patched", () => {
    // Non-Node project shape (no root package.json). Previously the
    // orchestrator wrote playwright.config.ts unconditionally, which
    // then tripped pr.yml's E2E step (gated on hashFiles
    // 'playwright.config.*') and blew up with
    // "Cannot find module '@playwright/test'" because no Node deps
    // could be installed. Behavior now: skip the templates entirely
    // when there is nowhere to wire the npm side, so the CI step
    // never fires.
    seedRunTestsScript(projectDir);
    const result = enableE2eForProject({ projectDir, templatesDir: REPO_TEMPLATES });
    expect(result.templatesWritten).toEqual([]);
    expect(result.templatesSkipped.length).toBeGreaterThan(0);
    expect(result.packageJson).toEqual({ patched: false, scriptAdded: false, depAdded: false });
    // run-tests.sh patch still happens; the inserted block is itself
    // gated on playwright.config.* presence at run time, so a Python
    // project just no-ops through the E2E block.
    expect(result.runTestsScript.inserted).toBe(true);
    expect(fs.existsSync(path.join(projectDir, "package.json"))).toBe(false);
    // And the config file itself must NOT have been written.
    expect(fs.existsSync(path.join(projectDir, "playwright.config.ts"))).toBe(false);
  });

  it("is idempotent end-to-end: second call reports zero new work", () => {
    seedNodeProject(projectDir);
    seedRunTestsScript(projectDir);
    enableE2eForProject({ projectDir, templatesDir: REPO_TEMPLATES });
    const second = enableE2eForProject({ projectDir, templatesDir: REPO_TEMPLATES });
    expect(second.templatesWritten).toEqual([]);
    expect(second.packageJson.scriptAdded).toBe(false);
    expect(second.packageJson.depAdded).toBe(false);
    expect(second.runTestsScript.inserted).toBe(false);
  });

  it("React SPA (clientOwnsE2e): the client/ Playwright suite is the SOLE e2e , no backend e2e harness", () => {
    // A React SPA owns the browser loop in client/ (client/playwright.config.ts +
    // client/tests/e2e). Scaffolding the backend's server-rendered e2e too would
    // put a SECOND Playwright/webServer on the same backend port, which collides
    // in CI (reuseExistingServer=false → "port already used"). So for a Python
    // SPA: NO tests/e2e/conftest.py, NO pytest-playwright, NO run-tests e2e block.
    // Backend BDD (pytest-bdd) is still wired , it is orthogonal to e2e.
    fs.writeFileSync(
      path.join(projectDir, "pyproject.toml"),
      '[project]\nname = "x"\n\n[project.optional-dependencies]\ndev = [\n    "pytest>=8.0.0",\n]\n',
    );
    seedRunTestsScript(projectDir);
    const result = enableE2eForProject({
      projectDir,
      language: "python",
      clientOwnsE2e: true,
      templatesDir: REPO_TEMPLATES,
    });
    expect(result.templatesWritten).toEqual([]);
    // The Python live_server conftest must NOT ship , the client suite owns e2e.
    expect(fs.existsSync(path.join(projectDir, "tests", "e2e", "conftest.py"))).toBe(false);
    // No pytest-playwright (no Python e2e to run it), and run-tests.sh untouched
    // (its client Vitest block is in the base scaffold; the e2e block is skipped).
    expect(result.pyproject).toEqual({ patched: false, depAdded: false });
    expect(result.runTestsScript).toEqual({ patched: false, inserted: false });
    const pyproject = fs.readFileSync(path.join(projectDir, "pyproject.toml"), "utf8");
    expect(pyproject).not.toMatch(/pytest-playwright/);
    // Backend BDD is unaffected: pytest-bdd is still declared.
    expect(pyproject).toMatch(/pytest-bdd/);
  });

  it("React SPA on a Node backend (clientOwnsE2e): no root playwright.config either", () => {
    // clientOwnsE2e short-circuits BEFORE the language branch, so a Node backend
    // + React client does not get the ROOT Node playwright.config/smoke spec that
    // a plain Node project would , the client/ suite is the only e2e.
    seedNodeProject(projectDir);
    seedRunTestsScript(projectDir);
    const result = enableE2eForProject({
      projectDir,
      language: "nodejs",
      clientOwnsE2e: true,
      templatesDir: REPO_TEMPLATES,
    });
    expect(result.templatesWritten).toEqual([]);
    expect(result.packageJson).toEqual({ patched: false, scriptAdded: false, depAdded: false });
    for (const rel of NODE_E2E_TEMPLATE_FILES) {
      expect(fs.existsSync(path.join(projectDir, rel))).toBe(false);
    }
  });
});

describe("pr.yml template: project-root E2E step", () => {
  it("includes the project-root Playwright steps gated on playwright.config files", () => {
    const yml = fs.readFileSync(
      path.join(REPO_TEMPLATES, "common", ".github", "workflows", "pr.yml"),
      "utf8"
    );
    // The new steps are distinct from the existing client/-scoped steps.
    expect(yml).toMatch(/Install Playwright browsers \(project root\)/);
    expect(yml).toMatch(/Run E2E tests \(Playwright, project root\)/);
    // Project-root hashFiles guard MUST NOT include the `client/` prefix.
    const projectRootGuard = /hashFiles\('playwright\.config\.ts',\s*'playwright\.config\.js',\s*'playwright\.config\.mjs'\)/;
    expect(yml).toMatch(projectRootGuard);
    // The project-root step honors LAKEBASE_APP_ENDPOINT for BASE_URL.
    expect(yml).toMatch(/BASE_URL:\s*\$\{\{\s*env\.LAKEBASE_APP_ENDPOINT\s*\}\}/);
    // FEIP marker is present so a sloppy revert is easy to flag.
    expect(yml).toMatch(/Phase 2/);
  });

  it("allocates FREE E2E ports before the client Playwright step (run-dev.sh port safeguard)", () => {
    const yml = fs.readFileSync(
      path.join(REPO_TEMPLATES, "common", ".github", "workflows", "pr.yml"),
      "utf8"
    );
    // A stale server on 8000/5173 from a prior self-hosted run would make the
    // client Playwright webServer (reuseExistingServer:false) hard-fail. The
    // preflight sources the shared helper, probes upward for free ports, and
    // exports them so the config moves off a busy port instead of colliding.
    expect(yml).toMatch(/Allocate free E2E ports/);
    expect(yml).toMatch(/source scripts\/port-utils\.sh/);
    expect(yml).toMatch(/E2E_BACKEND_PORT=/);
    expect(yml).toMatch(/E2E_CLIENT_PORT=/);
    // Gated on the client Playwright config exactly like the E2E steps it feeds.
    expect(yml).toMatch(/free_port 8000/);
    expect(yml).toMatch(/free_port 5173/);
  });
});

describe("base run-tests.sh: the full run does not collect tests/e2e", () => {
  const script = fs.readFileSync(KIT_RUN_TESTS_SH, "utf8");

  it("the no-arg Python run passes --ignore=tests/e2e so e2e is owned by the appended Playwright block", () => {
    // The deploy gate runs `./scripts/run-tests.sh` with no args. If the base
    // pytest collected tests/e2e it would try to launch a browser and die with
    // "Failed to spawn: playwright" BEFORE the enable-e2e-appended block runs
    // `playwright install chromium`. So the no-arg run must ignore tests/e2e.
    expect(script).toMatch(/if \[ "\$#" -eq 0 \]; then/);
    // The no-arg targets default to --ignore=tests/e2e (a feature-scoped story deploy replaces them with
    // the feature's backend files, which never include tests/e2e; run-tests-feature-scope.test.ts runs it).
    expect(script).toMatch(/pytest_targets="--ignore=tests\/e2e"/);
    expect(script).toMatch(/uv run --extra dev pytest \$pytest_targets/);
    // An explicit path arg is still honored verbatim (the per-cycle layer runner).
    expect(script).toMatch(/uv run --extra dev pytest "\$@"/);
  });
});

describe("base run-tests.sh: the client E2E verify never reuses a stale server (issue #197)", () => {
  const script = fs.readFileSync(KIT_RUN_TESTS_SH, "utf8");

  it("runs the client Playwright suite under CI=1 so every config vintage's reuse guard is off", () => {
    // A reused webServer keeps its boot-time VITE_PROXY_TARGET and can serve a
    // STALE, unmigrated DB (E2E 500s misdiagnosed as app regressions). CI=1 forces
    // reuseExistingServer off on old (`!CI`) and new (`!!BASE_URL`) configs alike.
    expect(script).toMatch(/CI=1 npm run test:e2e/);
  });

  it("clears stale conventional-port listeners before the webServer boot (never when BASE_URL is set)", () => {
    // A lingering uvicorn/vite on :8000/:5173 (a prior E2E run, a deploy whose
    // teardown missed) still serves stale schema; clear it with TERM. The deploy
    // gate OWNS its pre-served server, so the kill is gated on BASE_URL being unset.
    expect(script).toMatch(/clearing a stale listener on/);
    expect(script).toMatch(/lsof -ti tcp:/);
    expect(script).toMatch(/if \[ -z "\$\{BASE_URL:-\}" \]/);
  });
});
