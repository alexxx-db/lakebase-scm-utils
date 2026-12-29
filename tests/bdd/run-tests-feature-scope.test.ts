// run-tests.sh SFTDD_SCOPE_FILES: a per-story deploy verify runs only THIS feature's own test files
// (pytest the backend files, Vitest the client unit files, Playwright the e2e specs; a suite with
// nothing in scope is skipped). Unset => the full suite, unchanged. Functional: a real bash run with a
// stub `uv` on PATH and stub client npm scripts that echo the args they were handed.

import { describe, it, expect, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RUN_TESTS_SRC = path.resolve(__dirname, "..", "..", "templates", "project", "common", "scripts", "run-tests.sh");

const tmpDirs: string[] = [];
afterEach(() => {
  while (tmpDirs.length) {
    const d = tmpDirs.pop();
    if (d) try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* */ }
  }
});

function touch(root: string, rel: string, body = "\n"): void {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), body);
}

function scaffold(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "run-tests-scope-"));
  tmpDirs.push(root);
  fs.mkdirSync(path.join(root, "scripts"), { recursive: true });
  fs.copyFileSync(RUN_TESTS_SRC, path.join(root, "scripts", "run-tests.sh"));
  touch(root, ".env", "LAKEBASE_PROJECT_ID=x\n");
  touch(root, "pyproject.toml", "[project]\nname = 'x'\n");
  // Stub uv: echo what it was asked to run (alembic + pytest), succeed.
  touch(root, "stubbin/uv", '#!/bin/sh\necho "UV $*"\n');
  fs.chmodSync(path.join(root, "stubbin", "uv"), 0o755);
  // Backend tests: one this feature owns, one a prior feature owns.
  touch(root, "tests/test_f5_priority.py");
  touch(root, "tests/test_f1_meetings.py");
  // Client: stub scripts echo their args; a stub playwright bin keeps `install chromium` offline.
  const client = path.join(root, "client");
  fs.mkdirSync(path.join(client, "node_modules", ".bin"), { recursive: true });
  fs.writeFileSync(
    path.join(client, "package.json"),
    JSON.stringify({ name: "client", scripts: { test: "echo VITEST_ARGS", "test:e2e": "echo E2E_ARGS" } }) + "\n",
  );
  fs.writeFileSync(path.join(client, "playwright.config.ts"), "export default {};\n");
  fs.writeFileSync(path.join(client, "node_modules", ".bin", "playwright"), "#!/bin/sh\nexit 0\n");
  fs.chmodSync(path.join(client, "node_modules", ".bin", "playwright"), 0o755);
  touch(root, "client/tests/components/Priority.test.tsx");
  touch(root, "client/tests/components/Meetings.test.tsx");
  touch(root, "client/tests/e2e/priority.spec.ts");
  touch(root, "client/tests/e2e/meetings.spec.ts");
  return root;
}

function run(root: string, env: NodeJS.ProcessEnv): { ok: boolean; out: string } {
  try {
    const out = execFileSync("bash", ["scripts/run-tests.sh"], {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, PATH: `${path.join(root, "stubbin")}:${process.env.PATH}`, ...env },
    });
    return { ok: true, out };
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string };
    return { ok: false, out: `${err.stdout ?? ""}${err.stderr ?? ""}` };
  }
}

const pytestLine = (out: string) => out.split("\n").find((l) => /^UV run --extra dev pytest/.test(l)) ?? "";

describe("run-tests.sh SFTDD_SCOPE_FILES (feature-scoped story deploy verify)", () => {
  it("unset: the full suite runs (pytest the whole tree, Vitest + Playwright unfiltered)", () => {
    const root = scaffold();
    const { ok, out } = run(root, {});
    expect(ok, out).toBe(true);
    expect(pytestLine(out)).toBe("UV run --extra dev pytest --ignore=tests/e2e");
    expect(out).toMatch(/^VITEST_ARGS$/m);
    expect(out).toMatch(/^E2E_ARGS$/m);
    expect(out).not.toMatch(/Feature-scoped verify/);
  });

  it("set: each suite runs only this feature's files", () => {
    const root = scaffold();
    const scope = "tests/test_f5_priority.py client/tests/components/Priority.test.tsx client/tests/e2e/priority.spec.ts";
    const { ok, out } = run(root, { SFTDD_SCOPE_FILES: scope });
    expect(ok, out).toBe(true);
    expect(out).toMatch(/Feature-scoped verify/);
    expect(pytestLine(out)).toBe("UV run --extra dev pytest tests/test_f5_priority.py");
    expect(out).toMatch(/^VITEST_ARGS tests\/components\/Priority\.test\.tsx$/m);
    expect(out).toMatch(/^E2E_ARGS tests\/e2e\/priority\.spec\.ts$/m);
    expect(out).not.toMatch(/test_f1_meetings|Meetings\.test|meetings\.spec/);
  });

  it("a suite with nothing in scope is skipped (a backend-only feature runs no Vitest / Playwright)", () => {
    const root = scaffold();
    const { ok, out } = run(root, { SFTDD_SCOPE_FILES: "tests/test_f5_priority.py" });
    expect(ok, out).toBe(true);
    expect(pytestLine(out)).toBe("UV run --extra dev pytest tests/test_f5_priority.py");
    expect(out).toMatch(/skipping Vitest/);
    expect(out).toMatch(/skipping Playwright/);
    expect(out).not.toMatch(/^VITEST_ARGS/m);
    expect(out).not.toMatch(/^E2E_ARGS/m);
  });

  it("a client-only scope skips pytest; under the migration marker pass it exits clean", () => {
    const root = scaffold();
    const scope = "client/tests/components/Priority.test.tsx";
    const main = run(root, { SFTDD_SCOPE_FILES: scope });
    expect(main.ok, main.out).toBe(true);
    expect(main.out).toMatch(/skipping pytest/);
    expect(pytestLine(main.out)).toBe("");
    expect(main.out).toMatch(/^VITEST_ARGS tests\/components\/Priority\.test\.tsx$/m);
    const mig = run(root, { SFTDD_SCOPE_FILES: scope, SFTDD_PYTEST_MARKER: "migration" });
    expect(mig.ok, mig.out).toBe(true);
    expect(pytestLine(mig.out)).toBe("");
  });

  it("the migration marker pass is scoped to the feature's backend files too", () => {
    const root = scaffold();
    const { ok, out } = run(root, { SFTDD_SCOPE_FILES: "tests/test_f5_priority.py", SFTDD_PYTEST_MARKER: "migration" });
    expect(ok, out).toBe(true);
    expect(pytestLine(out)).toBe("UV run --extra dev pytest tests/test_f5_priority.py -m migration");
  });

  it("ignores a listed file that does not exist (a deleted test never becomes a pytest arg)", () => {
    const root = scaffold();
    const { ok, out } = run(root, { SFTDD_SCOPE_FILES: "tests/test_gone.py tests/test_f5_priority.py" });
    expect(ok, out).toBe(true);
    expect(pytestLine(out)).toBe("UV run --extra dev pytest tests/test_f5_priority.py");
  });
});
