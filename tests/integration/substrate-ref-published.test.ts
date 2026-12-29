import { describe, it, expect } from "vitest";
import { substrateRefPublished } from "../../scripts/lakebase/create-project.js";

// A scaffold run from a local dev checkout stamps its package.json version (the NEXT, unreleased
// version) into .lakebase/scm-utils-ref. CI installs the substrate from the npm REGISTRY (a git tag
// carries no built dist/), so a version that is not on npm fails every PR's CI at its first substrate
// step, even when its git tag is pushed. The scaffold warns on a definite registry miss.
describe("substrateRefPublished", () => {
  const view = (published: string[]) => (spec: string) => {
    const ver = spec.split("@").pop()!;
    if (published.includes(ver)) return `${ver}\n`;
    throw Object.assign(new Error("Command failed: npm view"), { stderr: `npm error code E404\nnpm error 404 No match found for version ${ver}` });
  };

  it("true when the version is on the registry", () => {
    expect(substrateRefPublished("v0.3.20", view(["0.3.19", "0.3.20"]))).toBe(true);
  });
  it("false when the version is NOT on the registry (tagged in git but not npm-published)", () => {
    expect(substrateRefPublished("v0.3.21", view(["0.3.19", "0.3.20"]))).toBe(false);
  });
  it("undefined for a branch or SHA ref (never a release), so no false warning", () => {
    expect(substrateRefPublished("main", view([]))).toBeUndefined();
    expect(substrateRefPublished("1a2b3c4", view([]))).toBeUndefined();
  });
  it("undefined when the registry cannot be reached (best-effort; never blocks a scaffold)", () => {
    expect(substrateRefPublished("v0.3.21", () => { throw new Error("ECONNREFUSED"); })).toBeUndefined();
  });
});
