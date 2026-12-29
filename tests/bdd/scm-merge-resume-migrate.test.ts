import { describe, it, expect } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resumePromotionMigrate } from "../../scripts/lakebase/scm-merge.js";
import { promotionSchemaPending } from "../../scripts/lakebase/scm-workflow-state.js";
import { claimFeatureBranch } from "../../scripts/lakebase/scm-claim-feature.js";

// Seen in a replay: the git merge landed (state "merged") but the downstream migrate failed, so the
// parent tier's database stayed EMPTY (no migrate_completed_at). mergeFeature refuses a "merged" state,
// so before --resume-migrate the only outcome was a re-run that treated the feature as shipped.
function project(state: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), "resume-migrate-"));
  mkdirSync(join(dir, ".lakebase"), { recursive: true });
  writeFileSync(join(dir, ".lakebase", "workflow-state.json"), JSON.stringify({ version: 1, tier_topology: 2, ...state }));
  return dir;
}
// A schema-VALID merged state (every field the merged-state schema requires), minus migrate_completed_at.
const HALF_DONE = {
  state: "merged",
  project_id: "sample-app",
  feature_id: "F1-meetings",
  branch: "feature-f1-meetings",
  parent_branch: "staging",
  lakebase_branch_uid: "br-feature-f1-meetings",
  claimed_at: "2026-12-16T10:23:00.000Z",
  pr_url: "https://github.com/example/sample-app/pull/1",
  pushed_at: "2026-12-16T12:28:50.000Z",
  ci_run_url: "https://github.com/example/sample-app/actions/runs/1000000001",
  ci_green_at: "2026-12-16T12:36:00.000Z",
  merged_at: "2026-12-16T12:39:32.872Z",
};

describe("promotionSchemaPending", () => {
  it("true for a merged promotion whose parent schema never confirmed", () => {
    expect(promotionSchemaPending(HALF_DONE)).toBe(true);
  });
  it("false once migrate_completed_at is recorded, and for any non-merged state", () => {
    expect(promotionSchemaPending({ ...HALF_DONE, migrate_completed_at: "2026-12-16T12:41:00.000Z" })).toBe(false);
    expect(promotionSchemaPending({ state: "ci-green" })).toBe(false);
    expect(promotionSchemaPending(null)).toBe(false);
  });
});

describe("resumePromotionMigrate", () => {
  it("applies the parent migrations and records migrate_completed_at (the half-done promotion completes)", async () => {
    const dir = project(HALF_DONE);
    try {
      let applied = 0;
      const r = await resumePromotionMigrate({
        projectDir: dir,
        applyParentMigrations: async () => { applied++; return { ok: true, detail: "staging at head 20261216120915" }; },
        now: () => new Date("2026-12-16T14:00:00.000Z"),
      });
      expect(r.resumed).toBe(true);
      expect(applied).toBe(1);
      const st = JSON.parse(readFileSync(join(dir, ".lakebase", "workflow-state.json"), "utf8"));
      expect(st.state).toBe("merged");
      expect(st.migrate_completed_at).toBe("2026-12-16T14:00:00.000Z");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("throws migrate-failed and records NOTHING when the apply does not verify the parent at head", async () => {
    const dir = project(HALF_DONE);
    try {
      await expect(
        resumePromotionMigrate({ projectDir: dir, applyParentMigrations: async () => ({ ok: false, detail: "migrate-unconfirmed" }) }),
      ).rejects.toMatchObject({ code: "migrate-failed" });
      const st = JSON.parse(readFileSync(join(dir, ".lakebase", "workflow-state.json"), "utf8"));
      expect(st.migrate_completed_at).toBeUndefined();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("is a no-op for an already-confirmed promotion, and refuses a non-merged state", async () => {
    const done = project({ ...HALF_DONE, migrate_completed_at: "2026-12-16T12:41:00.000Z" });
    const early = project({ ...HALF_DONE, state: "ci-green" });
    try {
      const never = async () => { throw new Error("must not apply"); };
      expect((await resumePromotionMigrate({ projectDir: done, applyParentMigrations: never })).resumed).toBe(false);
      await expect(resumePromotionMigrate({ projectDir: early, applyParentMigrations: never })).rejects.toMatchObject({ code: "bad-precondition" });
    } finally { rmSync(done, { recursive: true, force: true }); rmSync(early, { recursive: true, force: true }); }
  });
});

// The overwrite that hid the gap: the next feature's claim replaced the previous one's "merged, schema
// pending" record (one claim slot), so a restart could only see the new claim and treated the previous
// feature as shipped. A claim must
// refuse while the previous promotion's schema is unconfirmed.
describe("claimFeatureBranch refuses while the previous promotion is HALF-DONE", () => {
  it("refuses with the resume command named, and leaves the pending record intact", async () => {
    const dir = project(HALF_DONE);
    try {
      await expect(claimFeatureBranch({ projectDir: dir, featureId: "F2-action-items" } as never)).rejects.toMatchObject({
        code: "bad-precondition",
        message: expect.stringMatching(/--resume-migrate/),
      });
      const st = JSON.parse(readFileSync(join(dir, ".lakebase", "workflow-state.json"), "utf8"));
      expect(st.feature_id).toBe("F1-meetings");
      expect(st.migrate_completed_at).toBeUndefined();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
