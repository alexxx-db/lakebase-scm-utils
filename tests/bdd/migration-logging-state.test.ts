// A migration test leaves logging as it found it. Alembic's env.py runs logging.config.fileConfig on
// alembic.ini, and fileConfig's default (disable_existing_loggers=True) switches off every logger that
// already exists: the app's and the TestClient's. A migration test (and the kit's own restore-to-head
// teardown) runs Alembic in-process, so every later test in the run that asserts on a log record failed
// when it happened to run after one, and passed alone (seen live in a feature deploy-verify).
// The conftest makes every fileConfig in the test run keep the existing loggers, so neither a marked nor an
// unmarked test, nor a project whose env.py predates the fix, can silence them. This EXECUTES the real
// template conftest under stub modules, with a stub alembic whose upgrade runs the real stdlib fileConfig on
// the real scaffold alembic.ini.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, copyFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";

const hasPython = spawnSync("python3", ["--version"]).status === 0;
const PY = join(__dirname, "..", "..", "templates", "project", "python");

let root: string;

function w(rel: string, body: string): void {
  const p = join(root, rel);
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, body);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "migration-logging-"));
  mkdirSync(join(root, "tests"), { recursive: true });
  copyFileSync(join(PY, "tests", "conftest.py"), join(root, "tests", "conftest.py"));
  copyFileSync(join(PY, "alembic.ini"), join(root, "alembic.ini"));
  w("stubs/pytest.py", [
    "def fixture(*a, **k):",
    "    if a and callable(a[0]): return a[0]",
    "    return lambda f: f",
    "def hookimpl(*a, **k):",
    "    return lambda f: f",
    "class _M:",
    "    def __getattr__(self, n): return lambda *a, **k: None",
    "mark = _M()",
  ].join("\n"));
  w("stubs/fastapi/__init__.py", "");
  w("stubs/fastapi/testclient.py", "class TestClient:\n    def __init__(self, app): self.headers = {}\n");
  w("stubs/sqlalchemy/__init__.py", "def text(s): return s\n");
  w("stubs/sqlalchemy/exc.py", "class SQLAlchemyError(Exception): pass\nclass OperationalError(SQLAlchemyError): pass\n");
  w("stubs/sqlalchemy/engine.py", "def make_url(u): return u\n");
  w("stubs/app/__init__.py", "");
  w("stubs/app/main.py", "app = object()\n");
  w("stubs/app/database.py", "engine = None\nSessionLocal = None\n");
  // alembic.command.upgrade does what the scaffold's env.py does on load: fileConfig on alembic.ini, with
  // the env.py's own keyword arguments.
  const envPy = readFileSync(join(PY, "alembic", "env.py"), "utf8");
  const call = envPy.match(/fileConfig\(config\.config_file_name[^)]*\)/)![0].replace("config.config_file_name", "cfg.path");
  w("stubs/alembic/__init__.py", "");
  w("stubs/alembic/config.py", "class Config:\n    def __init__(self, path): self.path = path\n");
  w("stubs/alembic/util/__init__.py", "");
  w("stubs/alembic/util/exc.py", "class CommandError(Exception): pass\n");
  w("stubs/alembic/command.py", `from logging.config import fileConfig\ndef upgrade(cfg, rev):\n    ${call}\n`);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function run(driver: string): Record<string, unknown> {
  w("driver.py", driver);
  const out = execFileSync("python3", ["-I", "-c",
    `import sys; sys.path[:0] = [${JSON.stringify(join(root, "stubs"))}, ${JSON.stringify(join(root, "tests"))}]; exec(open(${JSON.stringify(join(root, "driver.py"))}).read())`,
  ], { encoding: "utf8" });
  return JSON.parse(out.trim().split("\n").pop()!);
}

const HARNESS = [
  "import json, logging",
  "import conftest",
  "from alembic import command",
  "from alembic.config import Config",
  "ini = conftest.__file__.rsplit('/tests/', 1)[0] + '/alembic.ini'",
  "app_log = logging.getLogger('app.services.action_service')",
  "client_log = logging.getLogger('httpx')",
  "root_level = logging.root.level",
  "class Node:",
  "    def __init__(self, m): self._m = m",
  "    def get_closest_marker(self, n): return object() if (n == 'migration' and self._m) else None",
  "class Req:",
  "    def __init__(self, m): self.node = Node(m)",
  "def run_test(migration, body):",
  "    g = conftest._restore_migration_head_after_each_test(Req(migration))",
  "    next(g)",
  "    body()",
  "    try: next(g)",
  "    except StopIteration: pass",
].join("\n");

describe.skipIf(!hasPython)("a migration test leaves logging as it found it", () => {
  it("after a migration test that runs Alembic in-process, the app's and the client's loggers still log", () => {
    // An existing project's env.py (scaffolded before the fix) still calls fileConfig with the default
    // disable_existing_loggers=True; the conftest's teardown restores the loggers it disabled.
    const r = run(`${HARNESS}
from logging.config import fileConfig
run_test(True, lambda: fileConfig(ini))
print(json.dumps({'app': app_log.disabled, 'client': client_log.disabled, 'root_level_kept': logging.root.level == root_level}))`);
    expect(r).toEqual({ app: false, client: false, root_level_kept: true });
  });

  it("an UNMARKED test that runs Alembic in-process (an old env.py) does not silence the loggers either", () => {
    // Seen live: tests ran `command.upgrade(cfg, "head")` without @pytest.mark.migration; the teardown
    // restore only wraps marked tests, so one such test silenced the app's loggers for every later test.
    const r = run(`${HARNESS}
from logging.config import fileConfig
run_test(False, lambda: fileConfig(ini))
print(json.dumps({'app': app_log.disabled, 'client': client_log.disabled}))`);
    expect(r).toEqual({ app: false, client: false });
  });

  it("the scaffold's env.py keeps existing loggers when it configures Alembic's own logging", () => {
    const r = run(`${HARNESS}
command.upgrade(Config(ini), 'head')
print(json.dumps({'app': app_log.disabled}))`);
    expect(r).toEqual({ app: false });
  });
});
