import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// The scaffolded run-tests.sh gives an ephemeral verify child a CI-faithful baseline. CI migrates a
// fresh branch FROM BASE, so rows a migration seeds (an op.bulk_insert roster) ARE present there. Seen
// in a replay: the old baseline TRUNCATED every app table but kept alembic_version, so
// the following `alembic upgrade head` was a no-op and the seeded `people` roster stayed empty — every
// test needing a person failed on a correct app (3 GREEN-verify halts). The baseline must RESET the
// schema so `upgrade head` rebuilds it from base, seeds included.
const TEMPLATE = join(__dirname, "..", "..", "templates", "project", "common", "scripts", "run-tests.sh");

describe("run-tests.sh clean verify baseline", () => {
  const sh = readFileSync(TEMPLATE, "utf8");
  const block = sh.slice(sh.indexOf("CI-FAITHFUL CLEAN BASELINE"), sh.indexOf("FALSE-GREEN GUARD"));

  it("resets the child's app schema so alembic upgrade head rebuilds it from base (migration seeds included)", () => {
    expect(block).toContain('exec_driver_sql("DROP SCHEMA public CASCADE")');
    expect(block).toContain('exec_driver_sql("CREATE SCHEMA public")');
  });

  it("never TRUNCATEs (that kept alembic_version, so the no-op upgrade never restored migration-seeded rows)", () => {
    expect(block).not.toMatch(/TRUNCATE/);
  });

  it("the reset runs BEFORE the migrate step that rebuilds the schema", () => {
    expect(sh.indexOf("DROP SCHEMA public CASCADE")).toBeLessThan(sh.indexOf("Running Alembic migrations"));
  });
});
