// A feature built in a parallel lane must bring its parent tier in before its PR: seen live, a sibling
// merged first and the later feature's PR sat CONFLICTING (GitHub dispatches no CI for it). The only conflicts were
// Consort's own run state, so they resolve by rule; a real code conflict aborts the merge untouched.
// Functional: real git repos (a bare origin + a feature clone).

import { describe, it, expect, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { syncWithParent } from "../../scripts/lakebase/parent-sync";
import { waitForCi } from "../../scripts/lakebase/scm-wait-ci";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop() as string, { recursive: true, force: true });
});

function g(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
  }).trim();
}
function put(dir: string, rel: string, body: string): void {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), body);
}

/** origin (bare) with `staging`; a feature clone on `feature-x` forked from it; a sibling clone that
 *  merges more commits into staging after the fork. Returns [feature, sibling]. */
function setup(base: Record<string, string>): [string, string] {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "parent-sync-"));
  dirs.push(root);
  const origin = path.join(root, "origin.git");
  g(root, "init", "-q", "--bare", "-b", "staging", origin);
  const seed = path.join(root, "seed");
  g(root, "clone", "-q", origin, seed);
  g(seed, "checkout", "-q", "-b", "staging");
  for (const [k, v] of Object.entries(base)) put(seed, k, v);
  g(seed, "add", "-A");
  g(seed, "commit", "-q", "-m", "base");
  g(seed, "push", "-q", "origin", "staging");
  const feat = path.join(root, "feat");
  g(root, "clone", "-q", "-b", "staging", origin, feat);
  g(feat, "checkout", "-q", "-b", "feature-x");
  return [feat, seed];
}

describe("syncWithParent", () => {
  it("up-to-date when the parent is already an ancestor", async () => {
    const [feat] = setup({ "app.py": "a\n" });
    expect(await syncWithParent({ projectDir: feat, parent: "staging" })).toEqual({ kind: "up-to-date" });
  });

  it("merges a non-conflicting parent advance", async () => {
    const [feat, sib] = setup({ "app.py": "a\n", "other.py": "o\n" });
    put(feat, "app.py", "a\nfeature\n");
    g(feat, "commit", "-qam", "feature");
    put(sib, "other.py", "o\nsibling\n");
    g(sib, "commit", "-qam", "sibling");
    g(sib, "push", "-q", "origin", "staging");
    const r = await syncWithParent({ projectDir: feat, parent: "staging" });
    expect(r.kind).toBe("merged");
    expect(fs.readFileSync(path.join(feat, "other.py"), "utf8")).toContain("sibling");
  });

  it("resolves Consort's own files by rule: union for the log + IA doc, ours for lane runtime state", async () => {
    const [feat, sib] = setup({
      ".consort/correspondence.jsonl": '{"n":0}\n',
      ".consort/design/ia.md": "# IA\n",
      ".consort/deploy/local.pid": "100\n",
      "app.py": "a\n",
    });
    put(feat, ".consort/correspondence.jsonl", '{"n":0}\n{"f":"F7"}\n');
    put(feat, ".consort/design/ia.md", "# IA\n## Overdue view\n");
    put(feat, ".consort/deploy/local.pid", "777\n");
    g(feat, "commit", "-qam", "f7");
    put(sib, ".consort/correspondence.jsonl", '{"n":0}\n{"f":"F6"}\n');
    put(sib, ".consort/design/ia.md", "# IA\n## Owner filter\n");
    put(sib, ".consort/deploy/local.pid", "555\n");
    g(sib, "commit", "-qam", "f6");
    g(sib, "push", "-q", "origin", "staging");
    const r = await syncWithParent({ projectDir: feat, parent: "staging" });
    expect(r.kind).toBe("merged");
    const log = fs.readFileSync(path.join(feat, ".consort/correspondence.jsonl"), "utf8");
    expect(log).toContain('"F7"');
    expect(log).toContain('"F6"');
    const ia = fs.readFileSync(path.join(feat, ".consort/design/ia.md"), "utf8");
    expect(ia).toContain("Overdue view");
    expect(ia).toContain("Owner filter");
    expect(fs.readFileSync(path.join(feat, ".consort/deploy/local.pid"), "utf8")).toBe("777\n");
    expect(g(feat, "status", "--porcelain")).toBe("");
  });

  it("the HIL transcript the parent stopped tracking stays untracked: both sides kept on disk, ignored", async () => {
    // Phase 2-4 live (Copilot F3): staging stopped tracking .consort/correspondence.jsonl; F3's branch still
    // tracked it, and its merge (union rule) put the file back onto staging in the PR.
    const T = ".consort/correspondence.jsonl";
    const [feat, sib] = setup({ [T]: '{"n":0}\n', "app.py": "a\n" });
    put(feat, T, '{"n":0}\n{"f":"F3"}\n');
    g(feat, "commit", "-qam", "f3");
    g(sib, "rm", "-q", "--cached", T);
    put(sib, ".gitignore", `${T}\n`);
    g(sib, "add", ".gitignore");
    g(sib, "commit", "-qm", "stop tracking the kit's run state");
    g(sib, "push", "-q", "origin", "staging");
    const r = await syncWithParent({ projectDir: feat, parent: "staging" });
    expect(r.kind).toBe("merged");
    expect(g(feat, "ls-files", "--", T)).toBe("");
    expect(fs.readFileSync(path.join(feat, T), "utf8")).toContain('"F3"');
    expect(g(feat, "diff", "--name-only", "origin/staging", "HEAD")).not.toContain(T);
    expect(g(feat, "status", "--porcelain")).toBe("");
  });

  it("a real code conflict aborts the merge and leaves the branch exactly as it was", async () => {
    const [feat, sib] = setup({ "app.py": "a\n" });
    put(feat, "app.py", "feature\n");
    g(feat, "commit", "-qam", "feature");
    const before = g(feat, "rev-parse", "HEAD");
    put(sib, "app.py", "sibling\n");
    g(sib, "commit", "-qam", "sibling");
    g(sib, "push", "-q", "origin", "staging");
    const r = await syncWithParent({ projectDir: feat, parent: "staging" });
    expect(r).toEqual({ kind: "conflict", files: ["app.py"] });
    expect(g(feat, "rev-parse", "HEAD")).toBe(before);
    expect(g(feat, "status", "--porcelain")).toBe("");
  });

  it("commits the drive's modified tracked run state first (git will not merge over it)", async () => {
    const [feat, sib] = setup({ ".consort/correspondence.jsonl": '{"n":0}\n', "other.py": "o\n" });
    put(feat, ".consort/correspondence.jsonl", '{"n":0}\n{"live":1}\n'); // left modified by the drive
    put(sib, "other.py", "o\nsibling\n");
    g(sib, "commit", "-qam", "sibling");
    g(sib, "push", "-q", "origin", "staging");
    expect((await syncWithParent({ projectDir: feat, parent: "staging" })).kind).toBe("merged");
    expect(g(feat, "log", "--format=%s")).toMatch(/drive-state audit trail/);
  });
});

describe("waitForCi: a CONFLICTING PR syncs with its base once, pushes, and keeps waiting", () => {
  function stateDir(): string {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "waitci-sync-"));
    dirs.push(d);
    put(
      d,
      ".lakebase/workflow-state.json",
      JSON.stringify({
        version: 1,
        state: "pr-ready",
        tier_topology: 2,
        project_id: "p",
        feature_id: "F7",
        branch: "feature-f7",
        parent_branch: "staging",
        lakebase_branch_uid: "br-x",
        claimed_at: "2026-12-17T00:00:00Z",
        pr_url: "https://github.com/o/r/pull/6",
        pushed_at: "2026-12-17T01:00:00Z",
      }),
    );
    g(d, "init", "-q");
    g(d, "remote", "add", "origin", "https://github.com/o/r.git");
    return d;
  }
  const pr = (over: Record<string, unknown>) => ({ url: "https://github.com/o/r/pull/6", baseBranch: "staging", checks: [], ciStatus: "pending", mergeableState: "dirty", ...over });

  it("merged -> pushed -> CI runs -> green", async () => {
    const d = stateDir();
    const calls: string[] = [];
    let n = 0;
    const r = await waitForCi({
      projectDir: d,
      pollMs: 1,
      sleep: async () => {},
      fetchPr: async () => (n++ === 0 ? pr({}) : pr({ mergeableState: "clean", ciStatus: "success", checks: [{ name: "build", status: "COMPLETED", conclusion: "SUCCESS" }] })) as never,
      syncParent: async (a: { parent: string }) => {
        calls.push(`sync:${a.parent}`);
        return { kind: "merged", resolved: [".consort/correspondence.jsonl"] };
      },
      pushBranch: async (a: { branch: string }) => {
        calls.push(`push:${a.branch}`);
      },
    } as never);
    expect(calls).toEqual(["sync:staging", "push:feature-f7"]);
    expect(r.pr.ciStatus).toBe("success");
  });

  it("a real conflict is surfaced naming the files (no push)", async () => {
    const d = stateDir();
    const calls: string[] = [];
    await expect(
      waitForCi({
        projectDir: d,
        pollMs: 1,
        sleep: async () => {},
        fetchPr: async () => pr({}) as never,
        syncParent: async () => ({ kind: "conflict", files: ["app/routes/actions.py"] }),
        pushBranch: async () => {
          calls.push("push");
        },
      } as never),
    ).rejects.toThrow(/conflicts with staging in: app\/routes\/actions\.py/);
    expect(calls).toEqual([]);
  });
});

describe("alembic heads after a parent merge (two features' migrations: 'Multiple head revisions')", () => {
  function project(migs: Record<string, string>): string {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "alembic-heads-"));
    dirs.push(d);
    put(d, "alembic.ini", "[alembic]\nscript_location = alembic\n");
    for (const [f, body] of Object.entries(migs)) put(d, `alembic/versions/${f}`, body);
    return d;
  }
  const mig = (rev: string, down: string) => `revision: str = '${rev}'\ndown_revision: Union[str, None] = ${down}\n`;

  it("finds the two heads two features left on the same base", async () => {
    const { alembicHeads } = await import("../../scripts/lakebase/parent-sync");
    const d = project({
      "20261216225441_create_action_edits.py": mig("20261216225441", "'20261216201652'"),
      "20261216201652_x.py": mig("20261216201652", "None"),
      "20261217003038_add_people_departed_at.py": mig("20261217003038", "'20261216225441'"),
      "20261217071052_add_overdue_index.py": mig("20261217071052", "'20261216225441'"),
    });
    expect(alembicHeads(d)).toEqual(["20261217003038", "20261217071052"]);
  });

  it("a merge revision (tuple down_revision) joins them back to one head", async () => {
    const { alembicHeads } = await import("../../scripts/lakebase/parent-sync");
    const d = project({
      "a.py": mig("a", "None"),
      "b.py": mig("b", "'a'"),
      "c.py": mig("c", "'a'"),
      "m.py": mig("m", "('b', 'c')"),
    });
    expect(alembicHeads(d)).toEqual(["m"]);
  });

  it("mergeMigrationHeads runs `alembic merge heads` with a timestamp rev id only when heads split", async () => {
    const { mergeMigrationHeads } = await import("../../scripts/lakebase/parent-sync");
    const ran: string[] = [];
    const run = async (cmd: string) => {
      ran.push(cmd);
    };
    const one = project({ "a.py": mig("a", "None") });
    expect(await mergeMigrationHeads(one, { message: "m", run })).toBeUndefined();
    const two = project({ "a.py": mig("a", "None"), "b.py": mig("b", "'a'"), "c.py": mig("c", "'a'") });
    const rev = await mergeMigrationHeads(two, { message: "merge heads", now: () => new Date("2026-12-17T15:40:05Z"), run });
    expect(rev).toBe("20261217154005");
    expect(ran).toEqual(['uv run --extra dev alembic merge -m "merge heads" --rev-id 20261217154005 heads']);
  });
});

describe("rebase-and-revise: squashRebaseOntoParent / finishSquashRebase / rectifyMigrationChain", () => {
  const mig = (rev: string, down: string) =>
    `"""m\n\nRevision ID: ${rev}\nRevises: ${down}\n"""\nrevision: str = '${rev}'\ndown_revision: Union[str, None] = '${down}'\n`;

  it("up-to-date when the parent has not moved", async () => {
    const { squashRebaseOntoParent } = await import("../../scripts/lakebase/parent-sync");
    const [feat] = setup({ "app.py": "a\n" });
    expect((await squashRebaseOntoParent({ projectDir: feat, parent: "staging", message: "m" })).kind).toBe("up-to-date");
  });

  it("rebases the feature's net change onto the moved parent as ONE commit, keeping a backup ref", async () => {
    const { squashRebaseOntoParent, preIntegrateRef } = await import("../../scripts/lakebase/parent-sync");
    const [feat, sib] = setup({ "app.py": "a\n", "other.py": "o\n" });
    put(feat, "feature.py", "f1\n");
    g(feat, "add", "feature.py");
    g(feat, "commit", "-qm", "green 1");
    put(feat, "feature.py", "f1\nf2\n");
    g(feat, "commit", "-qam", "green 2");
    const oldTip = g(feat, "rev-parse", "HEAD");
    put(sib, "other.py", "o\nsibling\n");
    g(sib, "commit", "-qam", "sibling");
    g(sib, "push", "-q", "origin", "staging");
    const r = await squashRebaseOntoParent({ projectDir: feat, parent: "staging", message: "integrate: rebase feature-x onto staging" });
    expect(r.kind).toBe("rebased");
    expect(g(feat, "rev-list", "--count", "origin/staging..HEAD")).toBe("1");
    expect(g(feat, "log", "-1", "--format=%s")).toBe("integrate: rebase feature-x onto staging");
    expect(fs.readFileSync(path.join(feat, "feature.py"), "utf8")).toBe("f1\nf2\n");
    expect(fs.readFileSync(path.join(feat, "other.py"), "utf8")).toContain("sibling");
    expect(g(feat, "rev-parse", preIntegrateRef("feature-x"))).toBe(oldTip);
  });

  it("a REAL conflict is left for the agents; finishSquashRebase refuses until it is resolved, then commits", async () => {
    const { squashRebaseOntoParent, finishSquashRebase } = await import("../../scripts/lakebase/parent-sync");
    const [feat, sib] = setup({ "app.py": "a\n", ".consort/correspondence.jsonl": "{}\n" });
    put(feat, "app.py", "feature\n");
    put(feat, ".consort/correspondence.jsonl", '{}\n{"f":7}\n');
    g(feat, "commit", "-qam", "feature");
    put(sib, "app.py", "sibling\n");
    put(sib, ".consort/correspondence.jsonl", '{}\n{"f":6}\n');
    g(sib, "commit", "-qam", "sibling");
    g(sib, "push", "-q", "origin", "staging");
    const r = await squashRebaseOntoParent({ projectDir: feat, parent: "staging", message: "integrate" });
    expect(r.kind).toBe("conflict");
    if (r.kind !== "conflict") return;
    expect(r.files).toEqual(["app.py"]);
    expect(r.resolved).toEqual([".consort/correspondence.jsonl"]);
    await expect(finishSquashRebase({ projectDir: feat, parentRef: "origin/staging", message: "integrate" })).rejects.toThrow(/unresolved conflicts in app\.py/);
    put(feat, "app.py", "sibling\nfeature\n"); // the Driver reconciles both intents
    g(feat, "add", "app.py");
    const done = await finishSquashRebase({ projectDir: feat, parentRef: "origin/staging", message: "integrate" });
    expect(done.kind).toBe("rebased");
    expect(g(feat, "status", "--porcelain")).toBe("");
  });

  it("kit drive-state JSON never keeps conflict markers: workflow-state keeps the FEATURE's copy, smells merge as JSON", async () => {
    // Seen live: integrate-parent left <<<<<<< markers in .consort/smells.json + workflow-state.json
    // (a sibling had merged first) and the drive's next read aborted: "Expected property name or '}' in JSON".
    const { squashRebaseOntoParent } = await import("../../scripts/lakebase/parent-sync");
    const smells = (detected: unknown[], counts: Record<string, number>) => JSON.stringify({ detected, reflect_revise_count: counts }, null, 2);
    const base1 = { smell: "reflect-ia-defect", story_id: "S1", detected_at: "t1" };
    const [feat, sib] = setup({
      "app.py": "a\n",
      ".consort/workflow-state.json": JSON.stringify({ phase_feature_id: null, phase: "feature" }, null, 2),
      ".consort/smells.json": smells([base1], {}),
    });
    put(feat, ".consort/workflow-state.json", JSON.stringify({ phase_feature_id: "F6", phase: "deploy" }, null, 2));
    put(feat, ".consort/smells.json", smells([{ ...base1, resolution_kind: "revised" }, { smell: "f6-smell", story_id: "S2", detected_at: "t3" }], { S1: 1 }));
    g(feat, "commit", "-qam", "feature");
    put(sib, ".consort/workflow-state.json", JSON.stringify({ phase_feature_id: "F7", phase: "promote" }, null, 2));
    put(sib, ".consort/smells.json", smells([base1, { smell: "f7-smell", story_id: "S1", detected_at: "t2" }], { S1: 2 }));
    g(sib, "commit", "-qam", "sibling");
    g(sib, "push", "-q", "origin", "staging");

    const r = await squashRebaseOntoParent({ projectDir: feat, parent: "staging", message: "integrate" });
    expect(r.kind).toBe("rebased");
    const ws = JSON.parse(fs.readFileSync(path.join(feat, ".consort/workflow-state.json"), "utf8"));
    expect(ws).toEqual({ phase_feature_id: "F6", phase: "deploy" });
    const log = JSON.parse(fs.readFileSync(path.join(feat, ".consort/smells.json"), "utf8"));
    expect(log.detected.map((d: { smell: string }) => d.smell)).toEqual(["reflect-ia-defect", "f7-smell", "f6-smell"]);
    expect(log.detected[0].resolution_kind).toBe("revised"); // the feature's copy of a shared record wins
    expect(log.reflect_revise_count).toEqual({ S1: 2 });
  });

  it("re-points the feature's first migration onto the parent's new head (one linear chain, no merge revision)", async () => {
    const { squashRebaseOntoParent, alembicHeads } = await import("../../scripts/lakebase/parent-sync");
    const [feat, sib] = setup({
      "alembic.ini": "[alembic]\nscript_location = alembic\n",
      "alembic/versions/20261216225441_base.py": mig("20261216225441", "20261216201652"),
    });
    put(feat, "alembic/versions/20261217071052_f7_index.py", mig("20261217071052", "20261216225441"));
    g(feat, "add", "-A");
    g(feat, "commit", "-qm", "f7 migration");
    put(sib, "alembic/versions/20261217003038_f6_departed.py", mig("20261217003038", "20261216225441"));
    g(sib, "add", "-A");
    g(sib, "commit", "-qm", "f6 migration");
    g(sib, "push", "-q", "origin", "staging");
    const r = await squashRebaseOntoParent({ projectDir: feat, parent: "staging", message: "integrate" });
    expect(r.kind).toBe("rebased");
    if (r.kind !== "rebased") return;
    expect(r.migrationsRectified).toEqual(["alembic/versions/20261217071052_f7_index.py"]);
    expect(r.migrationMerge).toBeUndefined();
    expect(alembicHeads(feat)).toEqual(["20261217071052"]);
    const src = fs.readFileSync(path.join(feat, "alembic/versions/20261217071052_f7_index.py"), "utf8");
    expect(src).toMatch(/down_revision: Union\[str, None\] = '20261217003038'/);
    expect(src).toMatch(/^Revises: 20261217003038$/m);
  });
});
