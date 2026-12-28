// The `lk` resolver shim (scaffolded into every project's scripts/) kills the
// npx tax: instead of `npx --package=github#ref <bin>` (~3.5s, re-resolves the
// ref every call), it resolves a package ONCE per ref into a shared cache and
// `node`-execs the bin (~0.09s). These hermetic tests drive its contract via a
// fake package dir + a pre-seeded cache, so they never hit the network/npm.
//
// Two packages back a scaffolded project and lk routes each bin to its owner:
// `consort-*` -> the Consort kit; everything else -> the substrate
// (lakebase-scm-utils), falling back to the kit for its lakebase-* bins. The kit's PACKAGE name is not hardcoded in the
// shim: it comes from $LAKEBASE_KIT_PACKAGE or .lakebase/kit-package, so these
// tests SUPPLY it (a fake kit package name). The consort-bin tests below exercise the
// KIT route (LAKEBASE_KIT_DIR / kit-ref / kit cache), and a dedicated block
// exercises the default substrate route.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, chmodSync, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(here, "..", "..");
const LK = join(REPO_ROOT, "templates", "project", "common", "scripts", "lk");

// A fake kit package name the TEST supplies (via LAKEBASE_KIT_PACKAGE /
// .lakebase/kit-package); the shim no longer hardcodes it. PKG_BASE is the cache
// dir name the shim derives from it (`${pkg##*/}`).
const PKG = "@databricks-solutions/kit-under-test";
const PKG_BASE = PKG.split("/").pop()!;
const SCM_PKG = "@databricks-solutions/lakebase-scm-utils";

let work: string;
beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "lk-"));
});
afterEach(() => rmSync(work, { recursive: true, force: true }));

/** Lay out a fake kit install (package.json bin map + a dist stub that echoes
 *  its argv as JSON) so we can assert resolution + exec without a real kit.
 *  Uses a consort- bin so lk routes it to the kit. */
function fakeKitDir(dir: string): string {
  mkdirSync(join(dir, "dist"), { recursive: true });
  writeFileSync(
    join(dir, "package.json"),
    // A consort- bin (routes to the kit up front) plus a kit bin with NO consort-
    // prefix (lakebase-resolve-consort-dir), which reaches the kit only via the
    // substrate->kit fallback.
    JSON.stringify({
      name: PKG,
      bin: { "consort-log": "dist/echo.js", "lakebase-resolve-consort-dir": "dist/echo.js" },
    }),
  );
  writeFileSync(join(dir, "dist", "echo.js"), "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n");
  return dir;
}

/** Fake substrate (scm-utils) install with a non-consort bin, which lk routes to
 *  the substrate rather than the kit. */
function fakeScmUtilsDir(dir: string): string {
  mkdirSync(join(dir, "dist"), { recursive: true });
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: SCM_PKG, bin: { "lakebase-scm-doctor": "dist/echo.js" } }),
  );
  writeFileSync(join(dir, "dist", "echo.js"), "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n");
  return dir;
}

function runLk(args: string[], env: Record<string, string>, cwd = work) {
  return spawnSync("bash", [LK, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...env },
    // Hermetic: every path is dir-override or pre-seeded cache. A timeout keeps an
    // accidental network install (a misrouted ref) failing loud instead of hanging.
    timeout: 30000,
  });
}

describe("lk resolver shim", () => {
  it("execs the bin's dist JS and forwards args (LAKEBASE_KIT_DIR override)", () => {
    const kit = fakeKitDir(join(work, "kit"));
    const r = runLk(["consort-log", "--read", "--feature", "F1"], { LAKEBASE_KIT_DIR: kit });
    expect(r.status, r.stderr).toBe(0);
    // The stub echoes its received args, proving node ran the mapped dist file
    // with everything after the bin name forwarded.
    expect(JSON.parse(r.stdout)).toEqual(["--read", "--feature", "F1"]);
  });

  it("resolves the kit from the shared per-ref cache without installing (LAKEBASE_KIT_REF)", () => {
    const cache = join(work, "cache");
    const kit = fakeKitDir(join(cache, PKG_BASE, "myref", "node_modules", PKG));
    void kit;
    const r = runLk(["consort-log", "--x"], { XDG_CACHE_HOME: cache, LAKEBASE_KIT_REF: "myref", LAKEBASE_KIT_PACKAGE: PKG });
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual(["--x"]);
  });

  it("reads the pinned ref from .lakebase/kit-ref when no env is set", () => {
    const cache = join(work, "cache");
    fakeKitDir(join(cache, PKG_BASE, "fileref", "node_modules", PKG));
    const proj = join(work, "proj");
    mkdirSync(join(proj, ".lakebase"), { recursive: true });
    writeFileSync(join(proj, ".lakebase", "kit-ref"), "fileref\n");
    const r = runLk(["consort-log"], { XDG_CACHE_HOME: cache, LAKEBASE_KIT_REF: "", LAKEBASE_KIT_PACKAGE: PKG }, proj);
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual([]);
  });

  it("reads .lakebase/kit-ref.local with precedence over the committed .lakebase/kit-ref (Finding 28)", () => {
    // The gitignored run pin (.local) survives branch checkouts and must win over
    // the committed kit-ref (which a fork-from-origin checkout can revert). Only the
    // .local ref's cache is seeded, so resolving succeeds ONLY if .local is read;
    // reading the committed ref would miss the cache and attempt a (failing) install.
    const cache = join(work, "cache");
    fakeKitDir(join(cache, PKG_BASE, "localref", "node_modules", PKG));
    const proj = join(work, "proj");
    mkdirSync(join(proj, ".lakebase"), { recursive: true });
    writeFileSync(join(proj, ".lakebase", "kit-ref"), "committedref\n");
    writeFileSync(join(proj, ".lakebase", "kit-ref.local"), "localref\n");
    const r = runLk(["consort-log", "--pinned"], { XDG_CACHE_HOME: cache, LAKEBASE_KIT_REF: "", LAKEBASE_KIT_PACKAGE: PKG }, proj);
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual(["--pinned"]);
  });

  it("self-heals a lost cache for a local-only ref from .lakebase/kit-local-dir (offline)", () => {
    // A local-only ref (e.g. a capture pinned to a working tree) exists nowhere
    // on GitHub, so if its cache symlink is lost mid-run lk cannot re-resolve it
    // and would hard-fail. With .lakebase/kit-local-dir recorded, lk recovers the
    // kit path from the hint, re-plants the cache symlink, and runs the bin , all
    // without touching the network (the doomed GitHub install is skipped).
    const cache = join(work, "cache");
    const kitLocal = fakeKitDir(join(work, "kitlocal"));
    const proj = join(work, "proj");
    mkdirSync(join(proj, ".lakebase"), { recursive: true });
    writeFileSync(join(proj, ".lakebase", "kit-ref"), "consort-capture-local\n");
    writeFileSync(join(proj, ".lakebase", "kit-local-dir"), `${kitLocal}\n`);
    // Cache is COLD (never seeded) for this ref.
    const r = runLk(["consort-log", "--z"], { XDG_CACHE_HOME: cache, LAKEBASE_KIT_REF: "", LAKEBASE_KIT_PACKAGE: PKG }, proj);
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual(["--z"]);
    expect(r.stderr).toMatch(/recovered from .*kit-local-dir/);
    // Re-planted the cache symlink so later calls hit the fast path.
    expect(existsSync(join(cache, PKG_BASE, "consort-capture-local", "node_modules", PKG))).toBe(true);
  });

  it("exits non-zero for an unknown bin", () => {
    // A consort- name routes to the (overridden) kit so resolution succeeds
    // and the failure is the bin-map lookup, not a network install.
    const kit = fakeKitDir(join(work, "kit"));
    const r = runLk(["consort-not-a-bin"], { LAKEBASE_KIT_DIR: kit });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/unknown/i);
  });

  it("a legacy lakebase-sftdd-* / lakebase-tdd-* name is an unknown bin (the aliases were removed)", () => {
    // The pre-Consort aliases are gone from the kit, so lk neither routes them to the kit
    // nor prints a deprecation notice: a legacy name fails like any other unknown bin.
    const kit = fakeKitDir(join(work, "kit"));
    const scm = fakeScmUtilsDir(join(work, "scm"));
    for (const legacy of ["lakebase-sftdd-log", "lakebase-tdd-log"]) {
      const r = runLk([legacy], { LAKEBASE_KIT_DIR: kit, LAKEBASE_SCM_UTILS_DIR: scm });
      expect(r.status).toBe(2);
      expect(r.stderr).toMatch(/unknown bin/);
      expect(r.stderr).not.toMatch(/deprecated/);
    }
  });

  it("falls back to the kit for a kit bin without the consort- prefix (lakebase-resolve-consort-dir)", () => {
    // The routing bug the stockflow replay caught: a kit bin with no consort-
    // prefix defaults to the substrate, which does not define it. With the kit in
    // use (LAKEBASE_KIT_DIR set) the substrate->kit fallback resolves it from the
    // kit, so ownership follows each package's bin map, not a hardcoded prefix.
    const kit = fakeKitDir(join(work, "kit"));
    const scm = fakeScmUtilsDir(join(work, "scm"));
    const r = runLk(
      ["lakebase-resolve-consort-dir", "--project-dir", "/x"],
      { LAKEBASE_KIT_DIR: kit, LAKEBASE_SCM_UTILS_DIR: scm },
    );
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual(["--project-dir", "/x"]);
  });

  it("still reports unknown for a non-prefixed bin in neither package (kit in use)", () => {
    const kit = fakeKitDir(join(work, "kit"));
    const scm = fakeScmUtilsDir(join(work, "scm"));
    const r = runLk(["lakebase-nope"], { LAKEBASE_KIT_DIR: kit, LAKEBASE_SCM_UTILS_DIR: scm });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/unknown/i);
  });

  it("does NOT probe the kit for a non-prefixed unknown bin when the project does not use the kit", () => {
    // No kit dir/ref and no .sftdd => project_uses_kit is false, so the fallback
    // never fires and a typo fails fast without a (network) kit resolution. Hermetic:
    // only the substrate is overridden; any kit resolution would time out on install.
    const scm = fakeScmUtilsDir(join(work, "scm"));
    const r = runLk(["lakebase-nope"], { LAKEBASE_SCM_UTILS_DIR: scm });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/unknown/i);
  });

  it("--warm resolves without running a bin (cache pre-populate)", () => {
    // --warm always warms the substrate and, when this project uses SFTDD, the kit
    // too; dir overrides make both no-ops, so nothing installs and no bin runs.
    const kit = fakeKitDir(join(work, "kit"));
    const scm = fakeScmUtilsDir(join(work, "scm"));
    const r = runLk(["--warm"], { LAKEBASE_KIT_DIR: kit, LAKEBASE_SCM_UTILS_DIR: scm });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toBe(""); // no bin ran
  });

  it("accepts plain-language flag aliases (--refresh/--install/--update/--download) as the install/refresh path", () => {
    // "warm"/"rewarm" are jargon; these aliases normalize to them. With dir
    // overrides they no-op like --warm does (exit 0, no bin runs).
    const kit = fakeKitDir(join(work, "kit"));
    const scm = fakeScmUtilsDir(join(work, "scm"));
    for (const flag of ["--refresh", "--install", "--update", "--download"]) {
      const r = runLk([flag], { LAKEBASE_KIT_DIR: kit, LAKEBASE_SCM_UTILS_DIR: scm });
      expect(r.status, `${flag}: ${r.stderr}`).toBe(0);
      expect(r.stdout).toBe(""); // treated as install/refresh, not a bin
    }
  });

  it("errors with a usage message when no bin is given", () => {
    const kit = fakeKitDir(join(work, "kit"));
    const r = runLk([], { LAKEBASE_KIT_DIR: kit });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/usage/i);
  });

  it("reads the kit package name from .lakebase/kit-package (config seam, no env)", () => {
    // The substrate does not hardcode the kit's package; the scaffolder writes it
    // into .lakebase/kit-package. With only the file set (no LAKEBASE_KIT_PACKAGE),
    // the shim resolves the kit's cache under the file's package basename.
    const cache = join(work, "cache");
    fakeKitDir(join(cache, PKG_BASE, "fileref", "node_modules", PKG));
    const proj = join(work, "proj");
    mkdirSync(join(proj, ".lakebase"), { recursive: true });
    writeFileSync(join(proj, ".lakebase", "kit-ref"), "fileref\n");
    writeFileSync(join(proj, ".lakebase", "kit-package"), `${PKG}\n`);
    const r = runLk(["consort-log", "--k"], { XDG_CACHE_HOME: cache, LAKEBASE_KIT_REF: "" }, proj);
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual(["--k"]);
  });

  it("fails clearly when the kit package is not configured (no override, no kit-package)", () => {
    // A consort- bin routes to the kit, but with no LAKEBASE_KIT_DIR override and no
    // kit-package config the shim cannot know the kit package, so it errors instead
    // of building a broken github:databricks-solutions/ URL.
    const r = runLk(["consort-log"], { XDG_CACHE_HOME: join(work, "cache"), LAKEBASE_KIT_REF: "someref" });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/kit package not configured|kit-package/i);
  });

  it("a --help request on a COLD cache does NOT install: it short-circuits with a 'warm first' note", () => {
    // Printing usage must have no side effects. The cache for this ref is cold and the
    // package IS configured, so without the help short-circuit the shim would kick off a
    // one-time (here: doomed/offline) install just to show --help — the alarming "my
    // --help refreshed the cache?!" surprise. Instead it exits 0 with a clear note and
    // never execs the bin. (No network: a real install attempt would time out/fail.)
    const r = runLk(["consort-log", "--help"], { XDG_CACHE_HOME: join(work, "cache"), LAKEBASE_KIT_REF: "coldref", LAKEBASE_KIT_PACKAGE: PKG });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).toMatch(/not downloading the toolkit just to show '--help'|lk --warm/i);
    expect(r.stdout).toBe(""); // the bin never ran, so no echoed argv
  });

  it("a --help request on a WARM cache still runs the bin and forwards --help", () => {
    // The short-circuit is cold-cache ONLY: when the kit is already installed, help
    // prints instantly exactly as before (the flag is forwarded to the bin).
    const cache = join(work, "cache");
    fakeKitDir(join(cache, PKG_BASE, "warmref", "node_modules", PKG));
    const r = runLk(["consort-log", "--help"], { XDG_CACHE_HOME: cache, LAKEBASE_KIT_REF: "warmref", LAKEBASE_KIT_PACKAGE: PKG });
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual(["--help"]);
  });
});

describe("lk substrate routing (default, non-consort bins)", () => {
  it("routes a non-sftdd bin to scm-utils (LAKEBASE_SCM_UTILS_DIR override)", () => {
    const scm = fakeScmUtilsDir(join(work, "scm"));
    const r = runLk(["lakebase-scm-doctor", "--json"], { LAKEBASE_SCM_UTILS_DIR: scm });
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual(["--json"]);
  });

  it("resolves the substrate from the shared per-ref cache without installing (LAKEBASE_SCM_UTILS_REF)", () => {
    const cache = join(work, "cache");
    fakeScmUtilsDir(join(cache, "lakebase-scm-utils", "myref", "node_modules", SCM_PKG));
    const r = runLk(["lakebase-scm-doctor", "--x"], { XDG_CACHE_HOME: cache, LAKEBASE_SCM_UTILS_REF: "myref" });
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual(["--x"]);
  });

  it("reads the pinned substrate ref from .lakebase/scm-utils-ref.local over the committed ref", () => {
    const cache = join(work, "cache");
    fakeScmUtilsDir(join(cache, "lakebase-scm-utils", "localref", "node_modules", SCM_PKG));
    const proj = join(work, "proj");
    mkdirSync(join(proj, ".lakebase"), { recursive: true });
    writeFileSync(join(proj, ".lakebase", "scm-utils-ref"), "committedref\n");
    writeFileSync(join(proj, ".lakebase", "scm-utils-ref.local"), "localref\n");
    const r = runLk(["lakebase-scm-doctor"], { XDG_CACHE_HOME: cache, LAKEBASE_SCM_UTILS_REF: "" }, proj);
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual([]);
  });

  it("self-heals a lost substrate cache from .lakebase/scm-utils-local-dir (offline)", () => {
    const cache = join(work, "cache");
    const scmLocal = fakeScmUtilsDir(join(work, "scmlocal"));
    const proj = join(work, "proj");
    mkdirSync(join(proj, ".lakebase"), { recursive: true });
    writeFileSync(join(proj, ".lakebase", "scm-utils-ref"), "scm-capture-local\n");
    writeFileSync(join(proj, ".lakebase", "scm-utils-local-dir"), `${scmLocal}\n`);
    const r = runLk(["lakebase-scm-doctor", "--z"], { XDG_CACHE_HOME: cache, LAKEBASE_SCM_UTILS_REF: "" }, proj);
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual(["--z"]);
    expect(r.stderr).toMatch(/recovered from .*scm-utils-local-dir/);
    expect(existsSync(join(cache, "lakebase-scm-utils", "scm-capture-local", "node_modules", SCM_PKG))).toBe(true);
  });
});
