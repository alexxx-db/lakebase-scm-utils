// createLongRunningBranch must forward the workspace host to the Lakebase branch
// create , without it, the tier-cut resolved auth ambiently and fell back to the
// DEFAULT profile, so a `--tiers 2` create silently failed to cut staging.

import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => ({
  createBranch: vi.fn(),
  execSync: vi.fn(),
}));

vi.mock("../../scripts/lakebase/branch-create.js", () => ({ createBranch: h.createBranch }));
vi.mock("node:child_process", () => ({ execSync: h.execSync, default: { execSync: h.execSync } }));

import { createLongRunningBranch, withNetworkRetry, isTransientNetworkError } from "../../scripts/lakebase/long-running-branch.js";

beforeEach(() => {
  h.createBranch.mockReset();
  h.execSync.mockReset();
  h.createBranch.mockResolvedValue({ name: "projects/p/branches/staging", state: "READY" });
});

describe("createLongRunningBranch", () => {
  it("forwards the workspace host (+ instance/branch/noExpiry) to the Lakebase branch create", async () => {
    await createLongRunningBranch({
      name: "staging",
      forkFromBranch: "main",
      projectId: "proj-123",
      workTreeDir: "/tmp/wt",
      databricksHost: "https://ecparr.example.com",
    });
    expect(h.createBranch).toHaveBeenCalledTimes(1);
    const arg = h.createBranch.mock.calls[0][0];
    expect(arg.host).toBe("https://ecparr.example.com"); // the fix: host is threaded
    expect(arg.instance).toBe("proj-123");
    expect(arg.branch).toBe("staging");
    expect(arg.noExpiry).toBe(true);
  });

  it("cuts the git side off forkFromBranch and pushes it", async () => {
    await createLongRunningBranch({
      name: "staging",
      forkFromBranch: "main",
      projectId: "proj-123",
      workTreeDir: "/tmp/wt",
      databricksHost: "https://h",
    });
    const cmds = h.execSync.mock.calls.map((c) => String(c[0])).join("\n");
    expect(cmds).toContain("git branch -f staging main");
    expect(cmds).toContain("git push -u origin staging");
  });
});

describe("withNetworkRetry: a transient git remote failure does not abort the tier cut", () => {
  // Seen live in a project create: `git fetch origin main` hit "SSL connection timeout" once and the
  // staging cut failed, leaving a --tiers 2 project prod-only.
  const sslTimeout = () => Object.assign(new Error("Command failed: git fetch origin main"), {
    stderr: "fatal: unable to access 'https://github.com/o/r.git/': SSL connection timeout\n",
  });
  const noSleep = async () => {};

  it("retries a transient failure and returns the step's result", async () => {
    let calls = 0;
    const r = await withNetworkRetry(() => {
      calls++;
      if (calls < 3) throw sslTimeout();
      return "ok";
    }, { sleep: noSleep });
    expect(r).toBe("ok");
    expect(calls).toBe(3);
  });

  it("throws a non-network failure at once (no retry)", async () => {
    let calls = 0;
    await expect(
      withNetworkRetry(() => {
        calls++;
        throw new Error("! [rejected] staging -> staging (non-fast-forward)");
      }, { sleep: noSleep }),
    ).rejects.toThrow(/rejected/);
    expect(calls).toBe(1);
  });

  it("gives up after the bounded attempts", async () => {
    let calls = 0;
    await expect(withNetworkRetry(() => { calls++; throw sslTimeout(); }, { sleep: noSleep, attempts: 3 })).rejects.toThrow();
    expect(calls).toBe(3);
  });

  it("classifies the network signatures", () => {
    expect(isTransientNetworkError(sslTimeout())).toBe(true);
    expect(isTransientNetworkError(new Error("Could not resolve host: github.com"))).toBe(true);
    expect(isTransientNetworkError(new Error("Authentication failed"))).toBe(false);
  });
});
