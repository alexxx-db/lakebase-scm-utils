// The per-test reporter (consort-capture.ts) RECORDS a durable `test.result` into the agent-log the
// moment each test finishes — not a cycle-end batch — so the dashboard lights each bubble live as it
// runs, scrubbing lights each test AT its real run position, and a replay of the recording does the
// same. This verifies the recorded event: schema-shaped like the kit's emitAgentLogEvent output,
// attributed to the owning story via the on-disk test-lists, with the real timestamp; a reused id is
// disambiguated by scenario_file; an unattributable id is skipped (never mis-keyed); and the corpus
// mirror lands when a recording is in flight.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordTestResultEvent, emitTableSnapshot } from "../../templates/project/common/consort-capture";

let root: string;
let consortDir: string;

function writeStoryList(feature: string, story: string, items: Array<{ id: string; ac_id: string; scenario_file?: string }>): void {
  const dir = join(consortDir, "features", feature, "stories", story);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "test-list-per-story.json"), JSON.stringify({ feature_id: feature, story_id: story, items }, null, 2) + "\n");
}

function agentLogEvents(dir: string): Array<Record<string, unknown>> {
  const f = join(dir, "agent-log.jsonl");
  if (!existsSync(f)) return [];
  return readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "capture-record-"));
  consortDir = join(root, ".consort");
  mkdirSync(consortDir, { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("recordTestResultEvent: durable per-test test.result at run time", () => {
  it("records a schema-shaped test.result attributed to the owning story, with the real ts", () => {
    writeStoryList("F6", "S1", [{ id: "T5", ac_id: "AC1", scenario_file: "tests/test_split.py" }]);
    recordTestResultEvent(consortDir, "T5", "green", "tests/test_split.py", "2026-10-23T01:02:03.000Z");
    const evts = agentLogEvents(consortDir).filter((e) => e.event === "test.result");
    expect(evts).toHaveLength(1);
    const e = evts[0];
    expect(e.timestamp).toBe("2026-10-23T01:02:03.000Z");
    expect(e.level).toBe("info");
    expect(e.event).toBe("test.result");
    expect(e.message).toBe("TEST T5 green");
    const md = e.metadata as Record<string, unknown>;
    expect(md).toMatchObject({ feature_id: "F6", test_id: "T5", status: "green", story_id: "S1", ac_id: "AC1" });
  });

  it("disambiguates a reused id by scenario_file, and skips when unresolvable (never mis-keys)", () => {
    // T9 exists in two stories with different files.
    writeStoryList("F1", "S2", [{ id: "T9", ac_id: "AC1", scenario_file: "client/tests/e2e/a.spec.ts" }]);
    writeStoryList("F6", "S3", [{ id: "T9", ac_id: "AC2", scenario_file: "client/tests/e2e/b.spec.ts" }]);
    recordTestResultEvent(consortDir, "T9", "green", "client/tests/e2e/b.spec.ts", "2026-10-23T01:00:00.000Z");
    const first = agentLogEvents(consortDir).filter((e) => e.event === "test.result");
    expect(first).toHaveLength(1);
    expect((first[0].metadata as Record<string, unknown>).story_id).toBe("S3"); // matched by file

    // A file matching NEITHER owner AND no next.json -> cannot resolve -> skip (no mis-attributed event).
    recordTestResultEvent(consortDir, "T9", "red", "client/tests/e2e/unrelated.spec.ts", "2026-10-23T01:00:05.000Z");
    expect(agentLogEvents(consortDir).filter((e) => e.event === "test.result")).toHaveLength(1);
  });

  it("NEVER attributes a reused id by the active feature (next.json) — an unresolvable one is left to the cycle-scoped emit", () => {
    // The real cross-feature collision: F1/S2's T9 is a client e2e spec (has a scenario_file); F6/S3's
    // T9 is a fitness/behavior test (NO scenario_file). During F6's build the full suite runs both. F1's
    // spec resolves to itself BY FILE. F6's fitness test runs from a pytest file matching no
    // scenario_file -> UNRESOLVABLE. The reporter must NOT guess the active feature: a cross-feature
    // re-run under a later lane would mis-stamp the row and the dashboard would scope it out. It records
    // nothing for the unresolvable one; the kit's cycle-scoped emit (run-cycle.ts) — which holds the
    // cycle's AUTHORITATIVE feature/story — backfills that green with the correct owner instead.
    writeStoryList("F1", "S2", [{ id: "T9", ac_id: "AC1", scenario_file: "client/tests/e2e/a.spec.ts" }]);
    writeStoryList("F6", "S3", [{ id: "T9", ac_id: "AC2" }]); // fitness: no scenario_file
    writeFileSync(join(consortDir, "next.json"), JSON.stringify({ feature: "F6" }) + "\n"); // MUST be ignored for attribution
    recordTestResultEvent(consortDir, "T9", "green", "client/tests/e2e/a.spec.ts", "2026-10-23T02:00:00.000Z"); // -> F1 by file
    recordTestResultEvent(consortDir, "T9", "green", "tests/test_contract.py", "2026-10-23T02:00:05.000Z"); // unresolvable -> NOT recorded (no active-feature guess)
    const evts = agentLogEvents(consortDir).filter((e) => e.event === "test.result");
    expect(evts).toHaveLength(1);
    expect((evts[0].metadata as Record<string, unknown>).feature_id).toBe("F1");
  });

  it("mirrors the recorded event into the corpus when LAKEBASE_CONSORT_RECORD_DIR is set", () => {
    writeStoryList("F6", "S1", [{ id: "T5", ac_id: "AC1" }]);
    const recordDir = join(root, "corpus");
    const prev = process.env.LAKEBASE_CONSORT_RECORD_DIR;
    process.env.LAKEBASE_CONSORT_RECORD_DIR = recordDir;
    try {
      recordTestResultEvent(consortDir, "T5", "red", "tests/test_split.py", "2026-10-23T01:02:03.000Z");
    } finally {
      if (prev === undefined) delete process.env.LAKEBASE_CONSORT_RECORD_DIR;
      else process.env.LAKEBASE_CONSORT_RECORD_DIR = prev;
    }
    const mirrored = agentLogEvents(recordDir).filter((e) => e.event === "test.result");
    expect(mirrored).toHaveLength(1);
    expect(mirrored[0].message).toBe("TEST T5 red");
  });
});

function snapshotLines(): Array<Record<string, unknown>> {
  const f = join(consortDir, "table-snapshots.jsonl");
  return existsSync(f) ? readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
}
// emitTableSnapshot finds `.consort` by walking up from cwd, so chdir into the temp project root.
function inProject<T>(fn: () => T): T {
  const cwd = process.cwd();
  try { process.chdir(root); return fn(); } finally { process.chdir(cwd); }
}

describe("emitTableSnapshot: stamps feature/story so the dashboard scopes snapshots per feature", () => {
  it("stamps feature_id + story_id resolved from the test-lists (test ids repeat across features)", () => {
    writeStoryList("F2-stock-adjustment", "S1-adjust", [{ id: "T40", ac_id: "AC1", scenario_file: "tests/test_adjust.py" }]);
    inProject(() => emitTableSnapshot("T40", join(root, "tests/test_adjust.py"), "stock_records", [{ sku: "X", quantity: 2 }], 1));
    const lines = snapshotLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ test_id: "T40", feature_id: "F2-stock-adjustment", story_id: "S1-adjust", table: "stock_records" });
  });

  it("omits the stamp when the id resolves to NO single owner — back-compat, the reader keeps it by test id", () => {
    // T40 owned in TWO features; the running file pins neither and there is no next.json -> unresolved.
    writeStoryList("F1-stock-visibility", "S2", [{ id: "T40", ac_id: "AC1" }]);
    writeStoryList("F2-stock-adjustment", "S1", [{ id: "T40", ac_id: "AC1" }]);
    inProject(() => emitTableSnapshot("T40", join(root, "tests/unrelated.py"), "stock_records", [], 0));
    const line = snapshotLines()[0];
    expect(line.test_id).toBe("T40");
    expect(line.feature_id).toBeUndefined();
    expect(line.story_id).toBeUndefined();
  });
});

// The PYTHON backend capturer (tests/conftest.py `_consort_capture_tables`) must stamp the snapshot
// with the SAME owner resolution as the TS reporter's emitTableSnapshot above. It did NOT: backend
// (pytest) snapshots were written UNSTAMPED, so once ANY client capture stamped the feature, the
// dashboard's attribution filter (story-tables route) treated every unstamped line as foreign and
// DROPPED it — a backend test's table records never surfaced at its per-cycle green, only at the
// feature-deploy snapshot. This locks the parity: the capturer resolves the owner and stamps it.
describe("python conftest _consort_capture_tables: stamps feature/story parity with the TS reporter", () => {
  const conftestSrc = readFileSync(
    join(__dirname, "..", "..", "templates", "project", "python", "tests", "conftest.py"),
    "utf8",
  );
  // Isolate the function body so the assertions are about THIS capturer, not the file at large.
  const body = (() => {
    const start = conftestSrc.indexOf("def _consort_capture_tables(");
    expect(start, "_consort_capture_tables must exist in the python conftest template").toBeGreaterThanOrEqual(0);
    const next = conftestSrc.indexOf("\ndef ", start + 1);
    return conftestSrc.slice(start, next === -1 ? undefined : next);
  })();

  it("resolves the owner via _consort_test_owner (same resolution as the agent-log test.result + TS reporter)", () => {
    expect(body).toMatch(/owner\s*=\s*_consort_test_owner\(\s*out,\s*test_id,\s*rel\s*\)/);
  });

  it("stamps feature_id + story_id onto the snapshot record when the owner resolves", () => {
    expect(body).toMatch(/if owner:/);
    expect(body).toMatch(/rec\["feature_id"\],\s*rec\["story_id"\]\s*=\s*owner\[0\],\s*owner\[1\]/);
  });

  it("omits the stamp when unresolved (record built without feature_id/story_id by default — back-compat)", () => {
    // The base record literal carries neither key; the stamp is added only under `if owner:`.
    expect(body).toMatch(/rec\s*=\s*\{[^}]*"test_id":\s*test_id[^}]*\}/);
    const recLiteral = /rec\s*=\s*\{[^}]*\}/.exec(body)?.[0] ?? "";
    expect(recLiteral).not.toMatch(/feature_id/);
    expect(recLiteral).not.toMatch(/story_id/);
  });
});

// The table snapshot and the test's green `test.result` are ONE completion moment, but the snapshot
// used to be written microseconds AFTER the green event (makereport emits green, then captures). The
// story-tables route gates the table on `snapshot.ts <= atTs`, so at the EXACT scrub tick the test
// greened the snapshot's later ts hid the rows — the table filled only one event tick later ("T4 goes
// green but no data shows"). This locks the one-timestamp threading: makereport reuses the green
// event's ts for the snapshot so both carry the identical ts.
describe("python conftest: snapshot shares the green event's timestamp (visible at the green tick)", () => {
  const conftestSrc = readFileSync(
    join(__dirname, "..", "..", "templates", "project", "python", "tests", "conftest.py"),
    "utf8",
  );

  it("_consort_emit_test_run returns the ts it used for the green test.result", () => {
    const start = conftestSrc.indexOf("def _consort_emit_test_run(");
    const body = conftestSrc.slice(start, conftestSrc.indexOf("\ndef ", start + 1));
    expect(body).toMatch(/_consort_record_test_result\(out, test_id, status, rel, ts\)/);
    expect(body).toMatch(/\n\s*return ts\b/); // the completion ts is returned for reuse
  });

  it("makereport threads that single ts into the snapshot capture", () => {
    const start = conftestSrc.indexOf("def pytest_runtest_makereport(");
    const body = conftestSrc.slice(start, conftestSrc.indexOf("\ndef ", start + 1) === -1 ? undefined : conftestSrc.indexOf("\ndef ", start + 1));
    expect(body).toMatch(/ts\s*=\s*_consort_emit_test_run\(test_id,\s*status,\s*item\)/);
    expect(body).toMatch(/_consort_capture_tables\(test_id,\s*item,\s*ts\)/);
  });

  it("_consort_capture_tables accepts the threaded ts and only falls back to now() when absent", () => {
    const start = conftestSrc.indexOf("def _consort_capture_tables(");
    const body = conftestSrc.slice(start, conftestSrc.indexOf("\ndef ", start + 1));
    expect(body).toMatch(/def _consort_capture_tables\(test_id, item, ts=None\)/);
    expect(body).toMatch(/ts\s*=\s*ts or datetime\.now\(timezone\.utc\)\.isoformat\(\)/);
  });
});

// app/consort_capture.py STORED capture: a parameterized UPDATE binds SUFFIXED params (`quantity_1`,
// `sku_1`) that are the SET-delta + WHERE keys, NOT the row – recording them blanked the dashboard's
// per-test table view (no column matched). The capture must filter bound params to REAL table columns:
// an INSERT binds columns (kept), a parameterized UPDATE's params match none (dropped → records nothing,
// and the dashboard shows the affected row from the whole-table snapshot instead). Verified against the
// template source – the live SQLAlchemy events can't run in this suite.
describe("python app/consort_capture.py: STORED write filtered to real table columns", () => {
  const src = readFileSync(
    join(__dirname, "..", "..", "templates", "project", "python", "app", "consort_capture.py"),
    "utf8",
  );

  it("builds a table -> column-names map from the mapped metadata", () => {
    expect(src).toContain("table_columns = {");
    expect(src).toContain("base.metadata.tables.items()");
  });

  it("records a write only from params that name a real column (drops suffixed UPDATE bind params)", () => {
    expect(src).toContain("if k in cols");
    expect(src).toContain('_record(table, "write", row)');
    // The old UNCONDITIONAL record of the raw bound-param dict must be gone.
    expect(src).not.toContain('_record(table, "write", dict(p))');
  });
});
