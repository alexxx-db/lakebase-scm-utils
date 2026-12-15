import { describe, it, expect, beforeEach } from "vitest";
import {
  isTtlTooLongError,
  parseLakebaseTtl,
  minLakebaseTtl,
  getCachedProjectRetention,
  cacheProjectRetention,
  clearRetentionCache,
  isLongRunningTierBranch,
  normalizeTierName,
  resolveProtectedTierNames,
  protectedTierNamesFromEnv,
  isTier,
  tierBranchNames,
  DEFAULT_PROTECTED_TIER_NAMES,
  type LakebaseBranchInfo,
} from "../../scripts/lakebase/branch-utils.js";

// Pure-logic coverage for the TTL-clamp + tier-classification helpers. These
// are the non-exec core of branch-utils; the exec paths (listBranches,
// resolveBranchId, ...) are exercised by the live e2e, not here.

const branch = (nameLeaf: string, over: Partial<LakebaseBranchInfo> = {}): LakebaseBranchInfo =>
  ({ nameLeaf, isDefault: false, ...over }) as unknown as LakebaseBranchInfo;

describe("isTtlTooLongError", () => {
  it("matches the Lakebase max-expiration signal (case-insensitive)", () => {
    expect(isTtlTooLongError("rpc error: expiration time exceeds the maximum expiration time")).toBe(true);
    expect(isTtlTooLongError("Expiration Time Exceeds The Maximum Expiration Time")).toBe(true);
  });
  it("does not match unrelated stderr", () => {
    expect(isTtlTooLongError("branch id not found")).toBe(false);
    expect(isTtlTooLongError("")).toBe(false);
  });
});

describe("parseLakebaseTtl", () => {
  it("parses `<n>s` and bare `<n>` to integer seconds", () => {
    expect(parseLakebaseTtl("3600s")).toBe(3600);
    expect(parseLakebaseTtl("3600")).toBe(3600);
    expect(parseLakebaseTtl("  86400s ")).toBe(86400);
  });
  it("returns undefined for malformed / non-positive / empty input", () => {
    expect(parseLakebaseTtl(undefined)).toBeUndefined();
    expect(parseLakebaseTtl("")).toBeUndefined();
    expect(parseLakebaseTtl("1h")).toBeUndefined();
    expect(parseLakebaseTtl("0s")).toBeUndefined();
    expect(parseLakebaseTtl("abc")).toBeUndefined();
  });
});

describe("minLakebaseTtl", () => {
  it("returns the smaller of two TTLs", () => {
    expect(minLakebaseTtl("3600s", "7200s")).toBe("3600s");
    expect(minLakebaseTtl("7200s", "3600s")).toBe("3600s");
  });
  it("falls back to whichever parses when only one is valid", () => {
    expect(minLakebaseTtl("3600s", "bogus")).toBe("3600s");
    expect(minLakebaseTtl(undefined, "900s")).toBe("900s");
  });
  it("returns undefined when neither parses", () => {
    expect(minLakebaseTtl(undefined, undefined)).toBeUndefined();
    expect(minLakebaseTtl("x", "y")).toBeUndefined();
  });
});

describe("retention cache", () => {
  beforeEach(() => clearRetentionCache());
  it("stores and reads a per-instance retention value", () => {
    expect(getCachedProjectRetention("proj-a")).toBeUndefined();
    cacheProjectRetention("proj-a", "86400s");
    expect(getCachedProjectRetention("proj-a")).toBe("86400s");
    expect(getCachedProjectRetention("proj-b")).toBeUndefined();
  });
  it("can cache an explicit undefined (a probed-but-empty retention)", () => {
    cacheProjectRetention("proj-c", undefined);
    expect(getCachedProjectRetention("proj-c")).toBeUndefined();
  });
  it("clearRetentionCache empties it", () => {
    cacheProjectRetention("proj-d", "60s");
    clearRetentionCache();
    expect(getCachedProjectRetention("proj-d")).toBeUndefined();
  });
});

describe("isLongRunningTierBranch", () => {
  it("true for a non-default branch with no expireTime (a cut tier)", () => {
    expect(isLongRunningTierBranch(branch("staging"))).toBe(true);
  });
  it("false for the default branch and for an expiring feature branch", () => {
    expect(isLongRunningTierBranch(branch("production", { isDefault: true }))).toBe(false);
    expect(isLongRunningTierBranch(branch("feature-x", { expireTime: "2026-01-01T00:00:00Z" }))).toBe(false);
  });
});

describe("normalizeTierName", () => {
  it("trims and lowercases", () => {
    expect(normalizeTierName("  Staging ")).toBe("staging");
    expect(normalizeTierName("QA")).toBe("qa");
  });
});

describe("resolveProtectedTierNames", () => {
  it("is the fixed default when no extras are passed", () => {
    expect(resolveProtectedTierNames()).toEqual(new Set(DEFAULT_PROTECTED_TIER_NAMES));
  });
  it("unions normalized extras and drops blanks", () => {
    const set = resolveProtectedTierNames(["QA", " uat ", ""]);
    expect(set.has("qa")).toBe(true);
    expect(set.has("uat")).toBe(true);
    expect(set.has("main")).toBe(true);
    expect(set.has("")).toBe(false);
  });
});

describe("protectedTierNamesFromEnv", () => {
  it("adds LAKEBASE_TIER_NAMES (comma-split) + trunk/staging/base to the default", () => {
    const set = protectedTierNamesFromEnv({
      LAKEBASE_TIER_NAMES: "qa, perf",
      LAKEBASE_TRUNK_BRANCH: "trunk",
      LAKEBASE_STAGING_BRANCH: "stg",
      LAKEBASE_BASE_BRANCH: "base",
    });
    for (const n of ["main", "qa", "perf", "trunk", "stg", "base"]) {
      expect(set.has(n)).toBe(true);
    }
  });
  it("defaults to just the fixed set when env is empty", () => {
    expect(protectedTierNamesFromEnv({})).toEqual(new Set(DEFAULT_PROTECTED_TIER_NAMES));
  });
});

describe("isTier", () => {
  const branches = [
    branch("production", { isDefault: true }),
    branch("staging"),
    branch("qa"),
    branch("feature-1", { expireTime: "2026-01-01T00:00:00Z" }),
  ];
  it("true only for a protected-named long-running branch", () => {
    expect(isTier("staging", branches)).toBe(true);
  });
  it("false for an off-convention long-running name not in the protected set", () => {
    expect(isTier("qa", branches)).toBe(false); // qa not in default protected set
    expect(isTier("qa", branches, resolveProtectedTierNames(["qa"]))).toBe(true); // until added
  });
  it("false for an expiring feature branch and for empty input", () => {
    expect(isTier("feature-1", branches)).toBe(false);
    expect(isTier("", branches)).toBe(false);
  });
});

describe("tierBranchNames", () => {
  it("lists protected long-running tier leaves, excluding default + expiring + off-convention", () => {
    const branches = [
      branch("production", { isDefault: true }),
      branch("staging"),
      branch("dev"),
      branch("scratch"), // long-running but off-convention
      branch("feature-1", { expireTime: "2026-01-01T00:00:00Z" }),
    ];
    expect(tierBranchNames(branches).sort()).toEqual(["dev", "staging"]);
    expect(tierBranchNames(branches, resolveProtectedTierNames(["scratch"])).sort()).toEqual(
      ["dev", "scratch", "staging"],
    );
  });
});
