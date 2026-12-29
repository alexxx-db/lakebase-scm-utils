// Every GitHub REST request the kit sends carries a pinned X-GitHub-Api-Version. Without it a request
// runs under 2022-11-28, whose support ends 2028-03-10, and repo creation printed
//   [@octokit/request] "POST https://api.github.com/user/repos" is deprecated. It is scheduled to be removed on Fri, 10 Mar 2028
// The fetch is injected per request, so nothing reaches the network.

import { describe, it, expect } from "vitest";
import { githubClient, GITHUB_API_VERSION } from "../../scripts/github/client.js";

function capturingFetch(seen: Headers[]) {
  return async (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    seen.push(new Headers(init?.headers));
    return new Response(JSON.stringify({ html_url: "https://github.com/o/r", full_name: "o/r", login: "o" }), {
      status: 201,
      headers: { "content-type": "application/json" },
    });
  };
}

describe("githubClient pins the GitHub REST API version", () => {
  it("is a supported version newer than the 2022-11-28 default", () => {
    expect(GITHUB_API_VERSION).toBe("2026-03-10");
  });

  it("sends it on a REST method call (repo creation) and a raw request", async () => {
    const seen: Headers[] = [];
    const gh = githubClient("t0ken");
    await gh.rest.repos.createForAuthenticatedUser({ name: "r", request: { fetch: capturingFetch(seen) } });
    await gh.request("GET /user", { request: { fetch: capturingFetch(seen) } });
    expect(seen).toHaveLength(2);
    for (const h of seen) expect(h.get("x-github-api-version")).toBe(GITHUB_API_VERSION);
  });
});
