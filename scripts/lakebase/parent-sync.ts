/**
 * Bring the parent tier into a feature branch BEFORE its PR opens.
 *
 * Features built in parallel lanes fork the parent tier (e.g. staging) at claim time. When a sibling
 * merges first, a later feature's branch is behind and its PR CONFLICTS, and GitHub dispatches no CI for
 * a conflicting PR (Action Tracker sprint 2: F7's PR #6 sat at `pr-conflicting` after F6 merged). So
 * prepare-pr merges `origin/<parent>` in first and the PR's CI then verifies the INTEGRATED branch.
 *
 * Kit-owned run state under `.consort/` resolves by rule, never by a human:
 *   - the kit's never-tracked run state (the HIL transcript): both sides' lines are kept ON DISK and the
 *     file leaves the index, so a merge never carries it back onto a branch that stopped tracking it;
 *   - additive records (the shared IA doc) take BOTH sides (a line-level union merge);
 *   - the smells log merges as JSON (both sides' records survive);
 *   - a lane's own runtime state (its deploy pid, serve registry, drive-phase pointer) keeps the
 *     FEATURE branch's copy.
 * A conflict anywhere else is a real code conflict: the merge is aborted (the branch is left exactly as
 * it was) and the caller fails naming the files.
 */

import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { exec } from "../util/exec.js";

/** Kit-owned files that merge as a union of both sides (additive records). */
export const UNION_MERGE_PATHS = [".consort/design/ia.md"] as const;
/** The kit's run state, never tracked (the scaffold's .gitignore ignores it): a conflict on it keeps both
 *  sides' lines on disk and untracks it. Consort's run-state list owns the full set (lane mirrors and the
 *  lane record are directories a merge never conflicts on as files). */
export const UNTRACKED_RUN_STATE_PATHS = [".consort/correspondence.jsonl"] as const;
/** Kit-owned per-lane runtime state: keep the FEATURE branch's copy (the lane's own deploy pid, serve
 *  registry, and coarse drive-phase pointer). */
export const OURS_MERGE_PATHS = [
  ".consort/deploy/local.pid",
  ".consort/deploy/serve-registry.json",
  ".consort/workflow-state.json",
] as const;
/** The smells log: both sides' records survive, merged as JSON (a line-level union corrupts it). */
export const SMELLS_LOG_PATH = ".consort/smells.json";

interface SmellsLogShape {
  detected?: Array<{ smell?: string; story_id?: string; detected_at?: string } & Record<string, unknown>>;
  reflect_revise_count?: Record<string, number>;
  [k: string]: unknown;
}

/** Merge two smells logs: the union of the detected records (keyed by smell + story + detection time;
 *  the FEATURE's copy wins when the same record differs, e.g. it resolved it), and the per-story revise
 *  lap counts at their maximum. Unparseable input on one side yields the other side. */
export function mergeSmellsLogs(parentText: string, featureText: string): string {
  const parse = (t: string): SmellsLogShape | undefined => {
    try {
      return JSON.parse(t) as SmellsLogShape;
    } catch {
      return undefined;
    }
  };
  const parent = parse(parentText);
  const feature = parse(featureText);
  if (!parent || !feature) return (feature ? featureText : parentText) || featureText;
  const key = (r: { smell?: string; story_id?: string; detected_at?: string }) =>
    `${r.smell ?? ""}|${r.story_id ?? ""}|${r.detected_at ?? ""}`;
  const byKey = new Map<string, NonNullable<SmellsLogShape["detected"]>[number]>();
  for (const r of parent.detected ?? []) byKey.set(key(r), r);
  for (const r of feature.detected ?? []) byKey.set(key(r), r);
  const counts: Record<string, number> = { ...(parent.reflect_revise_count ?? {}) };
  for (const [story, n] of Object.entries(feature.reflect_revise_count ?? {})) counts[story] = Math.max(counts[story] ?? 0, n);
  const merged: SmellsLogShape = {
    ...parent,
    ...feature,
    detected: [...byKey.values()].sort((x, y) => String(x.detected_at ?? "").localeCompare(String(y.detected_at ?? ""))),
    ...(Object.keys(counts).length > 0 ? { reflect_revise_count: counts } : {}),
  };
  return `${JSON.stringify(merged, null, 2)}\n`;
}

/** One merge stage of a conflicted file (1 base, 2 ours, 3 theirs), or "" when absent on that side. */
function stageText(cwd: string, n: number, file: string): string {
  try {
    return execFileSync("git", ["show", `:${n}:${file}`], { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  } catch {
    return "";
  }
}

export type ParentSyncOutcome =
  | { kind: "up-to-date" }
  | { kind: "merged"; resolved: string[]; migrationMerge?: string }
  | { kind: "conflict"; files: string[] };

async function git(cwd: string, args: string): Promise<string> {
  return (await exec(`git ${args}`, { cwd, timeout: 60_000 })).trim();
}

async function isAncestor(cwd: string, ancestor: string, ref: string): Promise<boolean> {
  try {
    await exec(`git merge-base --is-ancestor ${ancestor} ${ref}`, { cwd, timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
}

/** Resolve one conflicted kit file as the line-level union of ours + theirs (over the merge base). */
async function unionResolve(cwd: string, file: string): Promise<void> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "parent-sync-union-"));
  try {
    // Raw bytes of each merge stage (1 base, 2 ours, 3 theirs); a stage absent on one side is empty.
    const stage = (n: number): string => {
      const p = path.join(tmp, String(n));
      try {
        fs.writeFileSync(p, execFileSync("git", ["show", `:${n}:${file}`], { cwd, maxBuffer: 64 * 1024 * 1024 }));
      } catch {
        fs.writeFileSync(p, "");
      }
      return p;
    };
    const base = stage(1);
    const ours = stage(2);
    const theirs = stage(3);
    // merge-file exits with the number of conflicts it resolved by union; its output is the merged file.
    const r = spawnSync("git", ["merge-file", "--union", "-p", ours, base, theirs], { cwd, maxBuffer: 64 * 1024 * 1024 });
    fs.writeFileSync(path.join(cwd, file), r.stdout);
    await git(cwd, `add -- ${JSON.stringify(file)}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** Ignore an untracked run-state file in the project's .gitignore (staged with the merge) when missing. */
async function ignoreRunState(cwd: string, file: string): Promise<void> {
  const gi = path.join(cwd, ".gitignore");
  const before = fs.existsSync(gi) ? fs.readFileSync(gi, "utf8") : "";
  if (before.split("\n").includes(file)) return;
  fs.writeFileSync(gi, `${before}${before === "" || before.endsWith("\n") ? "" : "\n"}${file}\n`);
  await git(cwd, "add -- .gitignore");
}

/** Alembic revision graph of a project: revision id -> its down_revision ids. Empty when not alembic. */
/** The alembic versions dir, relative to the project (from alembic.ini's script_location), or undefined. */
export function alembicVersionsDir(projectDir: string): string | undefined {
  let ini = "";
  try {
    ini = fs.readFileSync(path.join(projectDir, "alembic.ini"), "utf8");
  } catch {
    return undefined;
  }
  const loc = /^\s*script_location\s*=\s*(.+?)\s*$/m.exec(ini)?.[1] ?? "alembic";
  return path.join(loc.replace(/^%\(here\)s[\\/]?/, ""), "versions");
}

export function alembicRevisions(projectDir: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const rel = alembicVersionsDir(projectDir);
  if (!rel) return out;
  const dir = path.join(projectDir, rel);
  let files: string[] = [];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith(".py"));
  } catch {
    return out;
  }
  for (const f of files) {
    const src = fs.readFileSync(path.join(dir, f), "utf8");
    const rev = /^revision(?:\s*:[^=\n]+)?\s*=\s*['"]([^'"]+)['"]/m.exec(src)?.[1];
    if (!rev) continue;
    const downLine = /^down_revision(?:\s*:[^=\n]+)?\s*=\s*(.+)$/m.exec(src)?.[1] ?? "None";
    out.set(rev, [...downLine.matchAll(/['"]([^'"]+)['"]/g)].map((m) => m[1]));
  }
  return out;
}

/** The current head revisions (a revision no other revision descends from). */
export function alembicHeads(projectDir: string): string[] {
  const revs = alembicRevisions(projectDir);
  const parents = new Set([...revs.values()].flat());
  return [...revs.keys()].filter((r) => !parents.has(r)).sort();
}

/**
 * After a parent merge, two features that each added a migration on the same base leave TWO alembic
 * heads, and `alembic upgrade head` refuses ("Multiple head revisions"), the first CI step (Action
 * Tracker F6 + F7). Join them with an alembic MERGE revision (a new, empty migration whose parents are
 * both heads): it never edits a shipped migration, and it upgrades on a fresh branch (both applied) and
 * on the feature's own branch DB (the missing parent applies first). The revision id follows the
 * project's timestamp convention. Returns the new revision id, or undefined when there is one head.
 */
export async function mergeMigrationHeads(
  projectDir: string,
  opts: { message: string; now?: () => Date; run?: (cmd: string, cwd: string) => Promise<void> } = { message: "merge migration heads" },
): Promise<string | undefined> {
  const heads = alembicHeads(projectDir);
  if (heads.length <= 1) return undefined;
  const stamp = (opts.now ?? (() => new Date()))().toISOString().replace(/[-:T]/g, "").slice(0, 14);
  const run = opts.run ?? (async (cmd: string, cwd: string) => { await exec(cmd, { cwd, timeout: 180_000 }); });
  await run(`uv run --extra dev alembic merge -m ${JSON.stringify(opts.message)} --rev-id ${stamp} heads`, projectDir);
  return stamp;
}

/**
 * Resolve the CURRENT merge's conflicts in Consort's own files by rule (union for the additive
 * records, a JSON merge for the smells log, the FEATURE's copy for a lane's runtime state) and stage
 * them. Returns the files it resolved and the REAL conflicts it left untouched (anything outside the
 * kit-owned set), for the caller to abort on or hand to an agent. Shared by the PR-time parent sync and
 * the feature-complete rebase. `featureSide` names which merge side is the feature: "ours" when the
 * parent is merged INTO the feature branch, "theirs" for the squash rebase (HEAD is the parent there).
 * Left unresolved, a kit JSON file kept its conflict markers and the drive's next read crashed
 * (Action Tracker F6: "Expected property name ... in JSON" right after integrate-parent).
 */
export async function resolveKitConflicts(
  cwd: string,
  featureSide: "ours" | "theirs" = "ours",
): Promise<{ resolved: string[]; remaining: string[] }> {
  const conflicted = (await git(cwd, "diff --name-only --diff-filter=U")).split("\n").filter(Boolean);
  const union = new Set<string>(UNION_MERGE_PATHS);
  const feature = new Set<string>(OURS_MERGE_PATHS);
  const runState = new Set<string>(UNTRACKED_RUN_STATE_PATHS);
  const remaining = conflicted.filter((f) => !union.has(f) && !feature.has(f) && !runState.has(f) && f !== SMELLS_LOG_PATH);
  const resolved: string[] = [];
  for (const f of conflicted) {
    if (runState.has(f)) {
      await unionResolve(cwd, f);
      await git(cwd, `rm -q --cached -- ${JSON.stringify(f)}`);
      await ignoreRunState(cwd, f);
      resolved.push(f);
    } else if (feature.has(f)) {
      await git(cwd, `checkout --${featureSide} -- ${JSON.stringify(f)}`);
      await git(cwd, `add -- ${JSON.stringify(f)}`);
      resolved.push(f);
    } else if (f === SMELLS_LOG_PATH) {
      const ours = stageText(cwd, 2, f);
      const theirs = stageText(cwd, 3, f);
      const [parentText, featureText] = featureSide === "ours" ? [theirs, ours] : [ours, theirs];
      fs.writeFileSync(path.join(cwd, f), mergeSmellsLogs(parentText, featureText));
      await git(cwd, `add -- ${JSON.stringify(f)}`);
      resolved.push(f);
    } else if (union.has(f)) {
      await unionResolve(cwd, f);
      resolved.push(f);
    }
  }
  return { resolved, remaining };
}

/**
 * Merge `<remote>/<parent>` into the checked-out feature branch when it is behind. Tracked `.consort`
 * run state the drive left modified is committed first (git refuses to merge over it). Returns what
 * happened; on `conflict` the merge has been aborted.
 */
export async function syncWithParent(args: { projectDir: string; parent: string; remote?: string }): Promise<ParentSyncOutcome> {
  const cwd = args.projectDir;
  const remote = args.remote ?? "origin";
  await git(cwd, `fetch -q ${remote} ${args.parent}`);
  const parentRef = `${remote}/${args.parent}`;
  if (await isAncestor(cwd, parentRef, "HEAD")) return { kind: "up-to-date" };

  // Commit the drive's modified TRACKED run state (correspondence log, ledgers) so the merge can proceed.
  const dirtyTracked = (await git(cwd, "diff --name-only -- .consort .lakebase")).split("\n").filter(Boolean);
  if (dirtyTracked.length > 0) {
    await git(cwd, `add -- ${dirtyTracked.map((f) => JSON.stringify(f)).join(" ")}`);
    await git(cwd, `commit -q -m ${JSON.stringify("chore: commit drive-state audit trail before syncing with the parent tier")}`);
  }

  try {
    await git(cwd, `merge --no-ff --no-edit -q ${parentRef}`);
    return { kind: "merged", resolved: [], ...(await joinMigrationHeads(cwd, args.parent)) };
  } catch {
    /* conflicts: resolve the kit-owned ones by rule below */
  }
  const { resolved, remaining } = await resolveKitConflicts(cwd);
  if (remaining.length > 0) {
    await git(cwd, "merge --abort");
    return { kind: "conflict", files: remaining };
  }
  const conflicted = resolved;
  await git(cwd, `commit -q --no-edit`);
  return { kind: "merged", resolved: conflicted, ...(await joinMigrationHeads(cwd, args.parent)) };
}

/**
 * Re-point the FEATURE's migration chain onto the parent's head (the rebase-and-revise step). After the
 * feature is rebased onto a parent that gained migrations, the feature's first migration still names
 * the OLD base as its down_revision, so the graph has two heads. The feature's migrations are UNSHIPPED
 * (only migrations already on the parent are immutable), so rewrite each feature root's down_revision
 * (and its "Revises:" docstring line) to the parent's single head: one linear chain, no merge revision.
 * The feature's own migrations are those whose file is absent from `parentRef`'s versions dir.
 * Returns the rewritten files (repo-relative); [] when nothing needed re-pointing or this is not an
 * alembic project, or the parent itself has more than one head (left to the merge-revision fallback).
 */
export async function rectifyMigrationChain(projectDir: string, parentRef: string): Promise<string[]> {
  const rel = alembicVersionsDir(projectDir);
  if (!rel) return [];
  const dir = path.join(projectDir, rel);
  let onParent: Set<string>;
  try {
    onParent = new Set(
      (await git(projectDir, `ls-tree --name-only ${parentRef} -- ${JSON.stringify(rel + "/")}`))
        .split("\n")
        .filter(Boolean)
        .map((f) => path.basename(f)),
    );
  } catch {
    return [];
  }
  const fileOf = new Map<string, string>();
  const downOf = new Map<string, string[]>();
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith(".py"))) {
    const src = fs.readFileSync(path.join(dir, f), "utf8");
    const rev = /^revision(?:\s*:[^=\n]+)?\s*=\s*['"]([^'"]+)['"]/m.exec(src)?.[1];
    if (!rev) continue;
    fileOf.set(rev, f);
    const downLine = /^down_revision(?:\s*:[^=\n]+)?\s*=\s*(.+)$/m.exec(src)?.[1] ?? "None";
    downOf.set(rev, [...downLine.matchAll(/['"]([^'"]+)['"]/g)].map((m) => m[1]));
  }
  const parentRevs = [...fileOf.keys()].filter((r) => onParent.has(fileOf.get(r) as string));
  const featureRevs = new Set([...fileOf.keys()].filter((r) => !onParent.has(fileOf.get(r) as string)));
  if (featureRevs.size === 0) return [];
  const parentDown = new Set(parentRevs.flatMap((r) => downOf.get(r) ?? []));
  const parentHeads = parentRevs.filter((r) => !parentDown.has(r));
  if (parentHeads.length !== 1) return [];
  const head = parentHeads[0];
  const roots = [...featureRevs].filter((r) => !(downOf.get(r) ?? []).some((d) => featureRevs.has(d)));
  const rewritten: string[] = [];
  for (const r of roots) {
    const downs = downOf.get(r) ?? [];
    if (downs.length === 1 && downs[0] === head) continue;
    const file = path.join(dir, fileOf.get(r) as string);
    let src = fs.readFileSync(file, "utf8");
    src = src.replace(/^(down_revision(?:\s*:[^=\n]+)?\s*=\s*).+$/m, `$1'${head}'`);
    src = src.replace(/^Revises:.*$/m, `Revises: ${head}`);
    fs.writeFileSync(file, src);
    rewritten.push(path.join(rel, fileOf.get(r) as string));
  }
  return rewritten;
}

/** After the merge: join any split alembic heads with a merge revision and commit it. */
export async function joinMigrationHeads(cwd: string, parent: string): Promise<{ migrationMerge?: string }> {
  const rev = await mergeMigrationHeads(cwd, { message: `merge migration heads after syncing with ${parent}` });
  if (!rev) return {};
  await git(cwd, `add -A -- ${JSON.stringify(alembicVersionsDir(cwd) ?? "alembic")}`);
  await git(cwd, `commit -q -m ${JSON.stringify(`chore(migrations): merge revision ${rev} joining the heads split by syncing with ${parent}`)}`);
  return { migrationMerge: rev };
}

// ---------------------------------------------------------------------------------------------
// Rebase-and-revise: the feature-complete integration onto a parent that moved on.
// ---------------------------------------------------------------------------------------------

export type SquashRebaseOutcome =
  | { kind: "up-to-date"; parentSha: string }
  | { kind: "rebased"; parentSha: string; backupRef: string; resolved: string[]; migrationsRectified: string[]; migrationMerge?: string }
  | { kind: "conflict"; parentSha: string; backupRef: string; resolved: string[]; files: string[] };

/** The backup ref holding a branch's pre-rebase tip (restore with `git reset --hard <ref>`). */
export function preIntegrateRef(branch: string): string {
  return `refs/consort/pre-integrate/${branch}`;
}

/**
 * Rebase the checked-out feature branch onto `<remote>/<parent>` as ONE squashed commit: reset the
 * branch to the parent and re-apply the feature's whole net change, so conflicts are resolved ONCE
 * (a commit-by-commit rebase replays dozens of GREEN/accept commits over the same files). The old tip
 * is kept at preIntegrateRef(branch). Consort's own files resolve by rule; REAL conflicts are left in
 * the working tree (conflict markers, unmerged index entries) and returned, for the Navigator to
 * adjudicate and the Driver to resolve, after which finishSquashRebase completes it.
 */
export async function squashRebaseOntoParent(args: {
  projectDir: string;
  parent: string;
  remote?: string;
  message: string;
}): Promise<SquashRebaseOutcome> {
  const cwd = args.projectDir;
  const remote = args.remote ?? "origin";
  await git(cwd, `fetch -q ${remote} ${args.parent}`);
  const parentRef = `${remote}/${args.parent}`;
  const parentSha = await git(cwd, `rev-parse ${parentRef}`);
  if (await isAncestor(cwd, parentRef, "HEAD")) return { kind: "up-to-date", parentSha };

  const dirtyTracked = (await git(cwd, "diff --name-only -- .consort .lakebase")).split("\n").filter(Boolean);
  if (dirtyTracked.length > 0) {
    await git(cwd, `add -- ${dirtyTracked.map((f) => JSON.stringify(f)).join(" ")}`);
    await git(cwd, `commit -q -m ${JSON.stringify("chore: commit drive-state audit trail before rebasing onto the parent tier")}`);
  }
  const branch = await git(cwd, "rev-parse --abbrev-ref HEAD");
  const backupRef = preIntegrateRef(branch);
  await git(cwd, `update-ref ${backupRef} HEAD`);
  await git(cwd, `reset -q --hard ${parentRef}`);
  try {
    await git(cwd, `merge --squash -q ${backupRef}`);
  } catch {
    /* conflicts: resolved by rule below, or returned */
  }
  // The squash rebase applies the feature ONTO the parent: HEAD is the parent, the feature is "theirs".
  const { resolved, remaining } = await resolveKitConflicts(cwd, "theirs");
  if (remaining.length > 0) return { kind: "conflict", parentSha, backupRef, resolved, files: remaining };
  return finishSquashRebase({ projectDir: cwd, parentRef, parentSha, backupRef, message: args.message, resolved });
}

/**
 * Complete a squash rebase once every conflict is resolved: refuse while unmerged paths or conflict
 * markers remain, re-point the feature's migration chain onto the parent's head (merge-revision
 * fallback if a single head still cannot be reached), and commit the rebased feature.
 */
export async function finishSquashRebase(args: {
  projectDir: string;
  parentRef: string;
  parentSha?: string;
  backupRef?: string;
  message: string;
  resolved?: string[];
}): Promise<Extract<SquashRebaseOutcome, { kind: "rebased" }>> {
  const cwd = args.projectDir;
  const unmerged = (await git(cwd, "diff --name-only --diff-filter=U")).split("\n").filter(Boolean);
  if (unmerged.length > 0) throw new Error(`rebase not finished: unresolved conflicts in ${unmerged.join(", ")}`);
  await git(cwd, "add -u");
  const markers = spawnSync("git", ["diff", "--cached", "--name-only", "-G", "^<<<<<<< "], { cwd, encoding: "utf8" })
    .stdout.trim();
  if (markers) throw new Error(`rebase not finished: conflict markers remain in ${markers.split("\n").join(", ")}`);
  const migrationsRectified = await rectifyMigrationChain(cwd, args.parentRef);
  if (migrationsRectified.length > 0) await git(cwd, `add -- ${migrationsRectified.map((f) => JSON.stringify(f)).join(" ")}`);
  let migrationMerge: string | undefined;
  if (alembicHeads(cwd).length > 1) {
    migrationMerge = await mergeMigrationHeads(cwd, { message: "merge migration heads after rebasing onto the parent" });
    if (migrationMerge) await git(cwd, `add -A -- ${JSON.stringify(alembicVersionsDir(cwd) ?? "alembic")}`);
  }
  await git(cwd, `commit -q -m ${JSON.stringify(args.message)}`);
  return {
    kind: "rebased",
    parentSha: args.parentSha ?? (await git(cwd, `rev-parse ${args.parentRef}`)),
    backupRef: args.backupRef ?? "",
    resolved: args.resolved ?? [],
    migrationsRectified,
    ...(migrationMerge ? { migrationMerge } : {}),
  };
}
