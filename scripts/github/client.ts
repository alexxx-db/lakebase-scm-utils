// The one GitHub REST client the kit builds. It pins the REST API version: a request without an
// X-GitHub-Api-Version header runs under 2022-11-28, whose support ends 2028-03-10 (GitHub then
// answers 410 Gone), and Octokit warns on each such call ("POST /user/repos is deprecated").
// None of 2026-03-10's breaking changes touch a field the kit reads.

import { Octokit } from "octokit";

/** The GitHub REST API version every kit request is sent under. */
export const GITHUB_API_VERSION = "2026-03-10";

/** An authenticated Octokit client whose every request carries the pinned API version. */
export function githubClient(token: string): Octokit {
  const client = new Octokit({ auth: token });
  client.hook.before("request", (options) => {
    options.headers["x-github-api-version"] = GITHUB_API_VERSION;
  });
  return client;
}
