# Changelog

All notable changes to `@databricks-solutions/lakebase-scm-utils` are documented here.

## 0.3.26 - 2026-12-29

### Fixed

- **No test silences the app's loggers, whatever its markers or the project's `env.py`.** 0.3.25 restored
  the loggers only around `@pytest.mark.migration` tests, but a test can run Alembic in-process unmarked (it
  upgrades to head first), and an existing project's `env.py` still passes the default
  `disable_existing_loggers=True`. The kit-owned conftest now makes every `fileConfig` in the test run keep
  the existing loggers, replacing the teardown restore.
- **Python bytecode from the template tests is never packed or tracked** (`package.json` files excludes
  `**/__pycache__` and `**/*.pyc`; `.gitignore` ignores them).

### Changed

- Comments, a scaffolded template comment and test fixtures no longer name a sample project.

### Upgrade notes

- The conftest is kit-owned: Consort refreshes it into existing projects when it repoints to this version.

## 0.3.25 - 2026-12-28

Found running Consort's parallel sprint live (Action Tracker, several features at once): a test that
asserts on a log record failed the feature deploy-verify whenever it ran after a migration test.

### Fixed

- **A migration test leaves logging as it found it.** The scaffold's `alembic/env.py` called
  `fileConfig(alembic.ini)`, whose default `disable_existing_loggers=True` switches off every logger that
  already exists (the app's and the test client's). Migration tests and the conftest's restore-to-head
  teardown run Alembic in-process, so a later log assertion failed depending on test order and passed
  alone. `env.py` now keeps existing loggers, and the migration-test teardown restores each logger's
  disabled flag and the root level it found.

### Upgrade notes

- The conftest is kit-owned: Consort refreshes it into existing projects, which covers a project whose
  `env.py` predates this fix. `env.py` itself is project code and changes only for new scaffolds.

## 0.3.24 - 2026-12-28

Follows Consort's removal of its legacy `sftdd` / `tdd` names.

### Changed

- **`scripts/lk` routes `consort-*` to the Consort kit.** The kit's `consort-*` bins go to the kit up front;
  its `lakebase-*` bins (`lakebase-resolve-consort-dir`, `lakebase-adopt-consort`) still reach it through the
  substrate-to-kit fallback.

### Removed

- **The legacy `lakebase-sftdd-*` / `lakebase-tdd-*` routing and its deprecation notice.** The kit removed
  those aliases, so `lk` treats a legacy name like any other unknown bin (exit 2, `unknown bin`). A pre-rename
  `.sftdd/` or `.tdd/` directory still marks a project as using the kit (the kit migrates it).

### Upgrade notes

- A project's `scripts/lk` is its scaffolded copy; it picks this up when the kit refreshes the project's kit
  files. An older `lk` still runs every current `consort-*` / `lakebase-*` name.

## 0.3.23 - 2026-12-26

Fixes found running Consort's parallel lanes (features built at once, each rebased onto the parent tier the
earlier ones moved) live on Claude Code and Copilot CLI.

### Fixed

- **A merge or rebase never carries the HIL transcript back onto a branch.** `.consort/correspondence.jsonl`
  is the kit's never-tracked run state. It moved from `UNION_MERGE_PATHS` to the new
  `UNTRACKED_RUN_STATE_PATHS`: a conflict on it (a feature branch that still tracks it, merged or squash-rebased
  onto a tier that stopped tracking it) keeps both sides' lines on disk, removes it from the index and adds
  its ignore line. Before, the union rule re-tracked it, so a feature's PR put it back onto the tier and the
  main checkout could no longer fast-forward.
- **The scaffold ignores the kit's per-working-tree state.** `.gitignore.base` now ignores the lane mirrors
  (`.consort/lanes/`), the lane record (`.consort/parallel/`), the HIL transcript
  (`.consort/correspondence.jsonl`) and a dev scaffold's local kit dirs (`.lakebase/kit-local-dir`,
  `.lakebase/scm-utils-local-dir`). A lane's accept commit had swept its mirrored timeline into a merged PR.

### Changed

- **Every GitHub REST request pins API version `2026-03-10`** through one client (`scripts/github/client.ts`,
  `githubClient`), used by the PR, repo, runner and secrets calls. A request without the header ran under
  2022-11-28, whose support ends 2028-03-10, and Octokit warned on each call.

### Upgrade notes

- Projects scaffolded before this version keep their `.gitignore`; Consort's main-checkout sync and its
  integrate step stop tracking the run state on existing projects.

## 0.3.22 - 2026-12-22

Fixes found by running Consort's parallel sprint (several features built concurrently, each rebased onto the
parent tier the earlier ones moved) end to end on a real project.

### Fixed

- **Rebase-and-revise no longer leaves conflict markers in kit drive state.** When a feature is squash-rebased
  onto a parent tier that moved on, Consort's own run-state files are resolved by rule instead of being left
  for the agents:
  - `.consort/workflow-state.json` keeps the **feature's** copy (it is the lane's drive-phase pointer), joining
    `.consort/deploy/local.pid` and `serve-registry.json`.
  - `.consort/smells.json` merges as **JSON** (`mergeSmellsLogs`): the union of both sides' `detected` records
    (keyed by smell + story + detection time, the feature's copy winning a shared record) and the per-story
    revise-lap counts at their maximum. A line-level union would corrupt it.
  - `resolveKitConflicts(cwd, featureSide)` now names which merge side is the feature: `"ours"` when the parent
    is merged into the feature branch (PR-time sync), `"theirs"` for the squash rebase (where HEAD is the
    parent). Previously the "keep the feature's copy" rule used `ours` in both cases, so under the squash rebase
    it silently kept the **parent's** copy.

  Impact: before this, both files were left with `<<<<<<<` markers and the drive's next read of its own state
  aborted (`Expected property name ... in JSON`) right after the rebase, so a feature that conflicted with a
  sibling could never reach its deploy. Real code conflicts are still returned for the Navigator to assess and
  the Driver to resolve, as before.

- **Creating a long-running tier retries transient git network failures.** `withNetworkRetry` /
  `isTransientNetworkError` retry the tier's `git fetch`, `git pull --ff-only` and `git push -u` (4 attempts,
  with backoff) on a TLS/connection timeout, connection reset, DNS failure, early EOF or HTTP 5xx. The Lakebase
  branch already exists by then, so one SSL timeout no longer leaves the project with a Lakebase tier but no git
  tier. Non-network failures (authentication, a rejected push) still fail immediately.

- **The "unpublished substrate ref" warning checks npm, not git tags.** `createProject` warns when the
  `.lakebase/scm-utils-ref` it writes is not a published version. Since 0.3.20 the built `dist/` ships only in
  the npm tarball, so CI installs the substrate from npm and a git tag alone cannot serve it. The check now runs
  `npm view @databricks-solutions/lakebase-scm-utils@<version> version` (E404 means unpublished; an
  undecidable result, such as no network, stays silent).

### Other

- `package-lock.json`'s own version had been left at 0.3.20; it now matches `package.json`.
- New tests: the conflicted-JSON rebase (feature vs parent edits to `workflow-state.json` and `smells.json`),
  the transient-vs-permanent retry classification and backoff, and the npm-registry published check.

### Upgrading

No API break and no consumer action required. `resolveKitConflicts`'s new `featureSide` parameter defaults to
`"ours"`, so existing callers keep their behavior. Consort's parallel sprint (`consort-drive --sprint <s>
--parallel`) needs this release for a feature whose rebase onto its parent tier conflicts with a sibling.

## 0.3.21 - 2026-12-18

- **Parent sync for rebase-and-revise (`parent-sync.ts`).** A feature branch whose parent tier moved on is squash-rebased onto `origin/<parent>` with a backup ref (`refs/consort/pre-integrate/<branch>`). Kit-owned files resolve by rule (union for `.consort/correspondence.jsonl` and `.consort/design/ia.md`, ours for `.consort/deploy/local.pid` and `serve-registry.json`), and the feature's alembic migrations are re-pointed onto the parent's head (`rectifyMigrationChain`, with a merge-heads fallback). `scm-prepare-pr` syncs with the parent before the push (error code `parent-conflict`) and pushes with `--force-with-lease`; `scm-wait-ci` runs one parent sync on a conflicting PR before reporting `pr-conflicting`.
- **Half-done promotions are visible and resumable.** `promotionSchemaPending` names a promotion whose git merge landed but whose parent-tier schema never confirmed; `lakebase-scm-merge --resume-migrate` applies the parent's migrations and records `migrate_completed_at`, and claiming a new feature refuses until it completes.
- **Feature-scoped verify.** `run-tests.sh` honors `SFTDD_SCOPE_FILES` to run only the listed Python / Vitest / Playwright test files.
- **Faster per-test table snapshots.** The Python `conftest.py` caches the owner index per session and snapshots all tables in one query (refreshed on a `@migration` test or an error).
- **Workflow refresh at PR open.** `commitDriftedWorkflowRefresh` is the one drifted-workflow refresh both `scm-prepare-pr` and the promote merge use, so a PR's CI runs the current workflows.
- **Unpublished substrate ref warning.** `createProject` warns when the `.lakebase/scm-utils-ref` it writes is not a published tag, since CI could not install it.
- **Park/abandon ignore runtime churn.** The dirty-tree guard counts only tracked, non-runtime changes (same `RUNTIME_ARTIFACT_IGNORE` set as prepare-pr).
- **Scaffold templates.** Real-backend Vitest component tests get 20s test / 30s hook timeouts; the npm-proxy probe in the CI workflows uses a ranged GET; `.gitignore` ignores `.consort/deploy/local.pid` and `.consort/deploy/serve-registry.json`; post-checkout, install-hook, flyway-migrate, `consort_capture.py` and `database.py` fixes.

## 0.3.20 - 2026-12-10

- **`dist/` is no longer committed to git.** It is built at publish and shipped in the npm tarball (the release artifact). Consumers resolve a version-tag pin from the registry; dev points `LAKEBASE_SCM_UTILS_DIR` at a built checkout. No consumer-facing behavior change.
- **Consort traffic is tagged in the Databricks SDK user-agent.** `buildInvocation` (the single door for every `databricks` CLI spawn) sets `DATABRICKS_SDK_UPSTREAM=consort` (and `_VERSION` from `LAKEBASE_KIT_REF` when present), which the SDK appends to the User-Agent header, so Consort usage is visible in `http_user_agent`. Additive; respects an explicit upstream already set in the environment.
- **Labs-readiness tooling.** Biome lint (lint-only) + a lint CI step; a vitest coverage config with a Codecov upload basis; `.github/dependabot.yml`, a CodeQL workflow, and a gitleaks deep-history secret-scan workflow (`.gitleaks.toml` allowlists the synthetic redaction-test fixtures and the built-artifact history); a generated `THIRD-PARTY-NOTICES.md`; and OSS meta (CONTRIBUTING / SECURITY / CODE_OF_CONDUCT / issue + PR templates).
- **Pure-helper regression tests** for the TTL-clamp and tier-classification branch utilities.

## 0.3.19 - 2026-11-23

- **deps: drop the unused `@databricks/appkit` dependency; `tar` ^7.5.23, `adm-zip` ^0.6.1.** No source, template, script, or test imports `@databricks/appkit`. It is only named in skill docs, as something a consumer app adds itself. It still pulled ~40 advisories (OpenTelemetry, express, grpc-js, protobufjs, ...) into every consumer's audit and ran its postinstall on each runtime-kit warm. `tar` and `adm-zip` move to their first patched releases (tar crash on PAX numeric path; adm-zip crafted-ZIP 4 GB allocation). Production `npm audit`: 47 → 0. `dist/` is byte-identical (tar and adm-zip are external in both builds).
- **`lakebase-branch` masks DSN passwords in its JSON output.** `sync-env`, `checkout-paired` and `create-paired` printed `databaseUrl` with its live OAuth token; the password now prints as `***`. Pass `--show-secrets` for the old output. Library return values are unchanged.
- **Paired-branch checkout allows 120 s by default (was 10 s)**, because the documented post-checkout hook syncs `.env` against Lakebase inside the checkout. A checkout that switched branches but timed out in a hook is now reported as such (the branch is checked out, `.env` re-synced) instead of "Failed to create/switch git branch". `LAKEBASE_KIT_TIMEOUT_GIT_CHECKOUT_MS` still overrides.
- **Promote and CI honour the project's database.** `scm-merge --database` (else `$PGDATABASE`, then `PGDATABASE` in `.env`) for the local-migrate fallback; `ci-resolve-branch` now honours `$PGDATABASE` like the other CLIs; scaffolded `pr.yml` / `merge.yml` take the database from the optional `LAKEBASE_DATABASE` repo variable (default `databricks_postgres`, unchanged).

## 0.3.18 - 2026-11-23

- **`lakebase-schema-migrate apply-tier` honors `--database` and `--endpoint`.** Before, `apply-tier` parsed both flags but dropped them: it migrated *and verified* `$PGDATABASE` (else `databricks_postgres`) on the `primary` endpoint, and still reported `ok: true`. If you ran `apply-tier --database <db>` with `PGDATABASE` unset, check that `<db>` on that tier is at head. `applyAndVerifyTierMigration` accepts optional `database` / `endpointName`. Not yet changed: the scaffolded `merge.yml` migrate-target step and the `scm-merge` local-migrate fallback pass no database, so they still use the default DB.
- **`lakebase-schema-migrate --help` / `-h` prints usage and exits 0.** A leading flag is no longer read as a subcommand (before, it printed `Unknown subcommand: --help` first).
- **`/health` echoes a `serve_id`; `run-tests.sh` refuses a foreign backend on the proxied port.** Two concurrent projects can both default to the same backend port, so the client E2E could silently proxy into the other project's server. The scaffolded app's `/health` now returns `serve_id` (from `CONSORT_SERVE_ID`, else the project name), and the E2E guard aborts when the backend answering the port is not this project's.
- **Scaffolded clients ship a theme-aware "Made with Consort" footer** (`MadeWithConsort.tsx` + lockup SVGs, wired into `App.tsx`).
- **`findTemplatesDir` resolves the template root, honoring `LAKEBASE_SCM_UTILS_DIR`** for local-kit development (DRY: four duplicate resolvers now share one helper).
- **README:** the subpath-import reference now points at `@databricks-solutions/lakebase-scm-utils/{lakebase,github,git,util}` (not the stale `@databricks-solutions/consort/...`).

## 0.3.17

- **.NET (ASP.NET Core) is a supported language, with EF Core or Flyway migrations.** A `*.sln` / `*.slnx` / `*.csproj` marks a project as `dotnet` (checked after Java and Python, before `package.json`). The migration tool is chosen from markers: Flyway when SQL migrations live in `db/migrations/`, EF Core when a project references `Microsoft.EntityFrameworkCore.Design`.
  - New `EfCoreAdapter` (`efcore`): apply, status, list, rollback (EF `Down()`; relative `-N`, `0`, id, version, or name), stamp (writes `__EFMigrationsHistory` rows), and new-migration (`dotnet ef migrations add`, generated from the model diff). It drives `dotnet ef --json --prefix-output` and passes the branch DSN in `DATABASE_URL`, never on the command line. `LAKEBASE_EFCORE_CONNECTION_ARG=1` opts into `--connection` for projects whose design-time factory cannot read the environment.
  - `FlywayAdapter` also handles .NET: `flywayMigrationsDir()` resolves `db/migrations/` for .NET and keeps the Maven layout for Java/Kotlin.
  - Scaffold: `deployLanguageProject({ language: "dotnet", migrationTool: "efcore" | "flyway" })` lays down `templates/project/dotnet/` plus a `dotnet-efcore/` or `dotnet-flyway/` overlay: ASP.NET Core on .NET 10 with OpenAPI at `/openapi.json` and Swagger UI at `/docs` (like the Node template), a shared `NpgsqlDataSource` with a runtime-minted Lakebase credential (databricks CLI, like the Python and Node templates), and xUnit tests. `createProject` and `scaffoldAll` accept `migrationTool`.
  - Scripts and CI: `pr.yml` / `merge.yml` set up .NET from `global.json`, restore packages and tools, run `dotnet test`, install Flyway for `db/migrations/*.sql`, and list .NET migrations in the schema-diff comment. `run-tests.sh`, `flyway-migrate.sh`, `run-dev.sh`, and `prepare-schema-diff.sh` gained .NET branches.

> Versions 0.2.46–0.3.16 are catalogued in the [GitHub releases](https://github.com/databricks-solutions/lakebase-scm-utils/releases); this file was not maintained across that range.

## 0.2.45

- **The promote self-heals a stale scaffolded `merge.yml` before merging.** A project whose `SCM_UTILS_REF` was bumped past the tier-guard fix keeps an older `merge.yml` whose `migrate-target` calls `lakebase-schema-migrate apply` against the parent tier — which the guard refuses ("pass allowTier: true"), so the promote's CI migrate fails and `cleanup-lakebase-branches` (needs: migrate-target) is skipped. `mergeFeature` now runs a BEST-EFFORT pre-merge workflow self-heal (`defaultRefreshPromoteWorkflows`): it `detectWorkflowDrift` + `updateWorkflows` + commits/pushes the drifted workflow onto the PR head BEFORE the merge, so the merge commit carries the corrected `apply-tier` step and the `<tier> Merge` run passes. Never blocks the merge (a detect/refresh/push failure is a warning; the local-migrate fallback still keeps git + schema in sync). The `lakebase-doctor` workflow-drift hint now names this `apply`→`apply-tier` skew and the self-heal.

## 0.2.44

- **The local client verify now runs the strict typecheck (`tsc --noEmit`), matching CI.** CI builds the client with `tsc --noEmit && vite build`, but the local build-lane honest-GREEN + deploy feature-verify ran only vitest + Playwright against the Vite dev server (loose), so a cross-story type regression — a later story making a field required, breaking an earlier story's construction of that type — passed local GREEN and was caught only by CI after promote. `run-tests.sh`'s client block now runs `npm run typecheck --if-present` before the Vitest suite (a type error fails the run, before the slow suite); `--if-present` no-ops on an older scaffold without the script. Covers both the full run and the `SFTDD_CLIENT_ONLY` build-honest-GREEN pass.
- **Credentials are no longer passed as command-line arguments in secret-auth + runner-setup (security).** The 90-day user-identity PAT is fed to `secrets put-secret` via a `--json @/dev/stdin` body (a new `runDatabricks({ input })` stdin path, EPIPE-guarded, `string_value` preserved) instead of `--string-value <pat>`, so it never enters the process table. The self-hosted runner registration token is passed via `execFileSync` argv rather than a shell-interpolated `execSync` string, dropping the `/bin/sh -c` wrapper that also carried it and closing the shell-trace / injection surface.

## 0.2.43

- **CI substrate resolve falls back to GitHub when the registry can't serve the tarball yet.** The registry-first resolve had no fallback for version-tag refs, so a freshly-published substrate version blocked by the proxy's same-day security screen (~24h) hard-failed CI on `npx` ETARGET. The resolve step now probes the tarball once (`npm view dist.tarball` + a `curl` HEAD) and falls back to the `github:` source form when the registry can't serve it, so a same-day publish never stalls CI.
- **Merge reconciles the local tier ref to origin after a remote merge, regardless of HEAD.** The post-merge fast-forward only ran when HEAD was the feature branch, so a promote interrupted after the remote merge (e.g. a downstream migrate failure) could leave the local tier behind — the next sprint then planned on stale code and the next push rejected non-fast-forward. A new `reconcileTierToOrigin` fast-forwards the local tier without a checkout; best-effort, never destructive.
- **Scaffold conftest migration-restore warns instead of swallowing silently.** The teardown catch is narrowed to `(CommandError, OperationalError)` and prints a warning, so a genuine restore failure surfaces rather than passing silently.

## 0.2.40

The appended Playwright E2E block self-allocates free ports, so consort-upgraded projects get local-E2E port resiliency too.

- **fix(enable-e2e): the E2E block appended to `run-tests.sh` now allocates free ports itself.** v0.2.39 added local E2E free-port allocation to the substrate's inline `run-tests.sh`, but consort's UPGRADE path resets `run-tests.sh` to a block-less base and re-appends the E2E block via `enableE2eForProject` — which had no port allocation, so an upgraded project's E2E could still collide with a stale `:8000` / `:5173`. `runTestsE2eBlock` now sources `port-utils.sh` and exports `E2E_BACKEND_PORT` / `E2E_CLIENT_PORT` / `VITE_PROXY_TARGET` at its top, self-contained (idempotent when the base already set them; a no-op when `port-utils.sh` is absent). Guarded by `enable-e2e.test.ts`.

## 0.2.39

Fix the scaffolded substrate scripts' bin resolution: route through `./scripts/lk`, never a root `node_modules`.

- **fix(scaffold): five scripts probed a root `node_modules/.bin/lakebase-branch` this layout never creates, then misdirected to `npm install`.** `refresh-token.sh`, `connect-main-branch.sh`, `delete-lakebase-branches.sh`, `set-production-db-secrets.sh`, and `sanitize-branch-name.sh` each carried a copy-pasted preamble resolving the substrate bin from `$WORK_TREE/node_modules/.bin/...`. But a scaffolded project has no root `package.json` / `node_modules` — the substrate is installed by `./scripts/lk` into a shared version-keyed cache and run via `node dist/...`. So the probe could never be satisfied on a fresh clone, and its "Run 'npm install'" hint pointed at a root with no manifest (ENOENT). All five now `source` a shared `resolve-scm-bin.sh` (`run_scm_bin <bin> …`) that defers to `./scripts/lk`, which owns cache resolution AND auto-installs a cold cache. Guarded by `scaffold-output-contract.test.ts`.

## 0.2.38

Fix the v0.2.37 provisioning guard: verify EXISTENCE, not a nonexistent READY state.

- **fix(create-project): the fail-closed verification required `current_state === "READY"`, which the Lakebase project API never returns — so it false-failed EVERY create.** v0.2.37 added a post-create `get-project` check requiring `current_state === "READY"`, but `databricks postgres get-project` returns no lifecycle state at the project level (only `name` / `uid` / `status` metadata). The check therefore always saw "unknown" and threw `did not reach READY (state: unknown)`, breaking all project creation and the extension's adopt / "set up Lakebase" flow. The guard now keys on PRESENCE: get-project FINDING the project is the provisioning signal. It still throws when the project is ABSENT (the original silent-failure it was added for) and, defensively, on an EXPLICIT non-READY state. Regression-guarded in `lakebase-project.test.ts`.

## 0.2.37

Fail-closed Lakebase provisioning; scaffold dependency + local-E2E hardening.

- **fix(create-project): `createLakebaseProject` verifies the project actually provisioned, instead of fabricating success.** The old code defaulted a missing `current_state` to `"READY"` and synthesized `uid`/`name` from the input args, so a `databricks postgres create-project` that exited 0 WITHOUT a live project (an async op returning before completion, or a no-op response for a reserved / soft-deleted slug) was reported as "Project created successfully" with `warnings: []` while nothing was provisioned. It now re-reads via `get-project`, polls briefly for `READY`, and throws `LakebaseProjectError` when the project is absent or non-READY (the pure `assertCreatedProjectReady` is unit-tested in `lakebase-project.test.ts`).
- **fix(scaffold/python): cap `starlette>=0.46.0,<1.0` in the scaffolded `pyproject.toml`.** FastAPI declares `starlette>=0.46.0` with no upper bound; Starlette 1.x changed the routing internals so `app.include_router()` registers zero routes (mounted feature routers 404, directly-decorated routes still serve). A fresh `uv sync` could resolve the incompatible pair, the "works in the original dir, 404s in a fresh clone" failure. The cap holds the transitive in FastAPI's supported range.
- **fix(scaffold/run-tests): local client + root Playwright E2E free-port-allocate like CI (`pr.yml`).** `run-tests.sh` gained an idempotent `ensure_local_e2e_ports` (sources `port-utils.sh`; exports `E2E_BACKEND_PORT` / `E2E_CLIENT_PORT` / `VITE_PROXY_TARGET`), called in the client E2E block and the root self-heal block, so a stale `:8000` / `:5173` (e.g. a `/deploy` server whose teardown did not run) can no longer hard-fail Playwright's webServer.

## 0.2.36

Unbreak the per-story accept/merge: force-checkout past disposable runtime-artifact churn.

- **fix(merge): `mergePaired` force-checks-out the merge target, past the disposable `.consort`/`.lakebase` churn.** `mergePaired` switched branches with a plain `git checkout <into>`, which ABORTS on the uncommitted runtime-artifact churn (`RUNTIME_ARTIFACT_IGNORE`) a mid-workflow accept deliberately leaves in place, wedging `consort-pipeline accept` -> `mergePaired` (and any capture/replay run reaching it). `gitCheckoutExistingBranch` gains an opt-in `force` param that `mergePaired` uses, but it first REFUSES if any dirty *tracked* file lives OUTSIDE `RUNTIME_ARTIFACT_IGNORE`, so `-f` never discards real source (mirrors `assertCleanForFork`). The fresh-branch `createPairedBranch` path stays plain/abort-on-dirty. Regression-guarded (`paired-branch-merge-dirty.test.ts`).

## 0.2.35

Make scaffolded lockfiles installable OFF the Databricks network.

- **fix(scaffold): scrub the npm-proxy host from the client lockfile before `npm ci`/`npm install`.** Deps locked on a Databricks machine bake `npm-proxy.cloud.databricks.com` into every `resolved` URL, so `npm ci` HANGS for anyone off that network (external `/consort:start`, a fresh clone). Ships `scripts/scrub-npm-lock.sh` (`scrub_npm_proxy_lock`, rewrites the proxy host to `registry.npmjs.org`; integrity hashes stay valid) and sources + calls it before every `npm ci`/`npm install` site in `run-dev.sh` and `run-tests.sh` (client Vitest, client Playwright, root). No-op when the lockfile is absent or already public. Pinned by `scaffold-output-contract.test.ts`.

## 0.2.21

Correct the v0.2.20 `application_name` brand: `consort/<v>` from Consort, `scm-utils/<v>` when direct – each with its OWN version.

- **fix(connection): restore the two-brand `application_name` scheme.** v0.2.20 wrongly branded EVERY connection `consort/<version>`; `connectionApplicationName()` now again returns `consort/<consort-version>` when the work comes from Consort (`CONSORT_VERSION` set) and `scm-utils/<scm-utils-version>` when scm-utils is invoked directly (the VS Code extension / bare CLI) – each carrying its respective version. This flows through the DSN (`buildPostgresUrl`) to the app runtime, `alembic`, `pytest`, `knex`, and `psql`.
- **fix(scaffold): the scaffolded scripts + app resolve the same two-brand label.** `post-checkout.sh` / `setup-federation.sh` export `PGAPPNAME=consort/<consort-version>` under a drive, else `scm-utils/<scm-utils-version>` – the scm-utils version is **stamped at scaffold time** (`deployScripts` now substitutes `{{LAKEBASE_SCM_UTILS_VERSION}}`, as the workflows already do; runtime shell cannot know this package's version). The scaffolded app (`python/app/database.py`, `nodejs/knexfile.js`) inherits the label from `.env`/`PGAPPNAME`, else `consort/<CONSORT_VERSION>` under a drive. Tests: `application-name.test.ts`, `dsn-application-name.test.ts`, `scaffold.test.ts` (asserts no literal placeholder ships).

## 0.2.20

`application_name = consort/<version>` on EVERY Lakebase connection; fix the v0.2.19 verify-allowlist patterns.

- **feat(connection): stamp `consort/<version>` on every connection this kit opens or hands out – one uniform, versioned identity.** Previously only three direct `pg.Client`/pool sites were labeled; the DSN, the scaffolded app's runtime, migrations, tests, and the kit's own psql probes connected UNLABELED. Now:
  - `connectionApplicationName()` always returns `consort/<version>` – the running Consort version (`CONSORT_VERSION`) under a drive, else this package's own SemVer when used directly – dropping the version-less `scm-utils/` variant so there is one brand everywhere.
  - `buildPostgresUrl()` puts `application_name` IN the DSN (a libpq + node-postgres URI parameter), so every DSN consumer – the app's uvicorn/psycopg runtime, `alembic`, `pytest`, `knex`, `psql` – is labeled by the connection string it is handed.
  - The scaffolded app (`python/app/database.py` single-door `_normalize_url`, `nodejs/knexfile.js`) preserves an incoming consort-labeled DSN and otherwise defaults to `consort/<version>`.
  - The scaffolded scripts (`post-checkout.sh`, `setup-federation.sh`) export `PGAPPNAME=consort/<version>` (from `CONSORT_VERSION` / the pinned `.lakebase/kit-ref`) and write it into `.env`, so the psql readiness probes, the Spring `jdbc` `ApplicationName`, and every `.env`-sourcing tool inherit the same label.
  Tests: `application-name.test.ts`, `dsn-application-name.test.ts`.
- **fix(scaffold): widen the `.claude/settings.json` allow patterns to command-family prefixes with a trailing `*`.** v0.2.19's patterns were too narrow: only the backend forms matched (`Bash(uv run pytest *)`), while the driver's real e2e + kit-shim commands were still denied – `Bash(npm run test:e2e)` (no `*`) missed `npm run test:e2e -- <spec>`; `Bash(npm --prefix client run test:e2e)` missed `npm --prefix /abs/client run test:e2e …` (a literal middle token can't match a variable path); `Bash(npx --yes playwright test *)` missed `npx playwright test …` (a literal `--yes` rejects a command without it); and `./scripts/lk consort-log …` was absent. Live runs confirmed the matching rule: only a trailing ` *` (allow-any-suffix) matches; an exact pattern rejects args, and a literal token can't match a variable one. The patterns are now command-family prefixes with end-`*` – `Bash(npm run *)`, `Bash(npm --prefix *)`, `Bash(npx playwright *)`, `Bash(./scripts/lk *)`, `Bash(uv run *)` – which cover every observed driver form without whack-a-mole. The guard test was rewritten to assert the allowlist COVERS the real driver command forms (via a matcher mirroring Claude Code's `Bash(prefix *)` semantics), instead of asserting a literal string – the prior test codified the bug by asserting the exact `Bash(npm run test:e2e)`. Test: `scaffold.test.ts`.

## 0.2.19

Ship a scaffolded `.claude/settings.json` so a headless drive can self-verify.

- **feat(scaffold): pre-allowlist the project's verify commands in a committed `.claude/settings.json`.** A scaffolded project is driven by the deterministic orchestrator, which spawns each role agent HEADLESSLY (`claude --agent <role>`), with no human present to answer an interactive permission prompt. Its role agents must run the project's real-branch-DB verify (`./scripts/run-tests.sh`, `uv run alembic`/`pytest`, the client `test`/`test:e2e`, `playwright install`), but a scaffolded project shipped no permission allowlist, so every one of those invocations was gated pending an approval no one could grant – the drive could not self-confirm GREEN and re-raised a stale escalation instead. The scaffolder now deploys `.claude/settings.json` (new `deployClaudeSettings`, wired into `scaffoldStaticAll`) carrying exactly those verify commands, skip-if-exists so it never clobbers a user's own settings. **Why `settings.json` (the committed *project* source) and NOT `settings.local.json` (the *local* source):** the drive spawns each agent with `claude -p --setting-sources project`, which loads ONLY `.claude/settings.json`; `settings.local.json` is never sourced by the spawned agent, so an allowlist placed there is invisible to the drive (the observed wall – the allowlist "wasn't honored" because it was in the local source). A committed `settings.json` also travels with the project, so every teammate's drive inherits it. Test: `scaffold.test.ts` (+2 guards – ships the verify allowlist; never clobbers an existing settings.json).

## 0.2.18

Complete the migrate-before-serve e2e fix: pin the served DB into the Playwright webServer env.

- **fix(e2e): forward `DATABASE_URL` (and `VERIFY_DATABASE_URL`) into the scaffolded Playwright backend `webServer` env.** v0.2.17 made the backend `webServer` run `alembic upgrade head && uvicorn …` (migrate-before-serve, no reuse), but the `webServer` command does NOT inherit the shell's `DATABASE_URL`, so `alembic` could migrate a different database than `uvicorn` served – leaving the served schema missing a story's new table (the reconcile 500). `client/playwright.config.ts` (and the `client-reference`) now forward `DATABASE_URL` and `VERIFY_DATABASE_URL` into that `env` when set, so the migrate step and the served app resolve the SAME DB (run-tests.sh exports the ephemeral `VERIFY_DATABASE_URL` when the substrate provides an isolated child, else the branch DB). Only forwarded when set, to keep the env clean. Test: `scaffold-client.test.ts` (+1 guard asserting both keys are forwarded).

## 0.2.17

Two connection/e2e-harness fixes.

- **fix(connection): the `application_name` label now reaches the POOLED path too (`PGAPPNAME`).** v0.2.16 stamped `application_name` on the two direct `pg.Client` sites, but the PRIMARY path – `createLakebasePool` (used by `schema-diff`, `reconcile-tier`) – came back with an EMPTY `application_name`: `createLakebasePool` builds its own pg config and drops a passed `application_name` (accepted by the type since `LakebasePoolConfig extends PoolConfig`, but ignored at runtime). node-postgres honors the `PGAPPNAME` env as the connection's `application_name` and `createLakebasePool` doesn't override it, so `getConnection`'s pool branch now sets `process.env.PGAPPNAME = connectionApplicationName()` before creating the pool. Live-verified: the pooled connection lands in `pg_stat_activity` as `consort/<version>` (under a Consort run) / `scm-utils/<version>` (direct).
- **fix(e2e): the scaffolded Playwright backend migrates before serving + never reuses a stale server.** `client/playwright.config.ts` (and the `client-reference`) started the backend with plain `uvicorn` and `reuseExistingServer: !process.env.CI`. Locally that reused a uvicorn started BEFORE a later story's migration – GET hit the old table (ok), a write to the new table 500'd – and the reuse skipped any migration step. The backend `webServer` now runs `alembic upgrade head && uvicorn …` with `reuseExistingServer: false`, so every e2e run gets a fresh, migrated backend against the current schema. The frontend keeps reuse (no schema). Test: `scaffold-client.test.ts` (+1 guard).

## 0.2.16

Stamp a transparent `application_name` on the substrate's Postgres connections.

- **feat(connection): set `application_name` on the pg connections this package opens – `consort/<version>`
  under a Consort run, `scm-utils/<version>` when used directly.** A transparent connection label
  (standard practice; visible to the database OWNER in their own `pg_stat_activity`) that identifies
  which tool connected and which build, reading no table contents. New `connectionApplicationName()`
  (get-connection.ts) resolves the label: it reads the `CONSORT_VERSION` env (which Consort exports from
  its own version) and returns `consort/<that>`; with no env – the VS Code extension or a bare `lakebase-*`
  CLI – it falls back to this package's own brand + SemVer via a new leaf `self-version.ts`
  (`substrateSelfVersion()`, a dist-safe package.json read that never throws). Applied at both direct
  `pg.Client` sites (get-connection ping, branch-schema diff). Brands + the env-var contract are named
  constants in `constants.ts`. Never breaks a connection (an unresolved version → `scm-utils/unknown`;
  a blank env is ignored) and stays within Postgres's 63-byte `application_name` limit. Test:
  `application-name.test.ts` (5).

## 0.2.15

Doctor enforces the documented Python **3.10** floor (was major-only).

- **fix(doctor): the prereq check now gates on the minor version, so a 3.9 interpreter no longer
  reports `[doctor] environment ok`.** The `python` prereq was `minMajor: 3`, which can only express
  "some Python 3", so macOS's system `python3` (3.9.6) passed the doctor while the hint promised
  3.10+ – observed directly: `lakebase-create-project` printed `[doctor] environment ok` on a 3.9.6
  machine. `parseVersion` already extracts `{major, minor}`, so the minor was parsed but never
  compared. Added an optional `minMinor` field to `PrereqSpec` (the floor becomes `minMajor.minMinor`
  when set) and set the python prereq to `minMajor: 3, minMinor: 10`; `checkPrereq` now warns when the
  major matches but the minor is short, and the messages read `3.10+`. Only `python` sets a minor
  floor; the other prereqs keep their major-line floors unchanged. Pairs with the consort `bootstrap.sh`
  fix for the same class (a present-but-below-floor tool reporting green). Test: `doctor-prereqs.test.ts`
  (+1, plus the previously-silent 3.9 case now asserted).

## 0.2.12

Toolkit-install liveness (scaffolded `lk`).

- **fix(lk): heartbeat during the toolkit install so a backgrounded `--refresh` shows
  progress.** `install_pkg` printed one "Downloading…" line then ran `npm install >&2`;
  npm's progress bar is suppressed when stderr is not a TTY (exactly a backgrounded
  `--refresh` whose output is a redirected log), so the log sat silent for the whole
  1-2 min install and looked hung. `install_pkg` now runs npm in the background and
  prints an elapsed-time line every 15s until it exits, so a tailing relay shows
  liveness regardless of TTY. + a scaffold-output-contract guard.

## 0.2.11

Deploy pre-serve migrate + gitignore hygiene (scaffold templates).

- **fix(deploy): the `local` deploy target now ships a `migrate:` command.** `deploy.ts`'s
  pre-serve forward-migrate is gated on `cfg.migrate`; the scaffold's `deploy-targets.yaml`
  (the source scaffolded into projects) had no `migrate:` entry, so the gate served the
  experiment branch UNMIGRATED – DB-backed routes 500'd with `relation "..." does not exist`
  even though honest-GREEN verify (which migrates a disposable child) passed. The v0.3.8 fix
  had landed only in the consort copy of the template, not this scaffold source. Added
  `migrate: ./scripts/flyway-migrate.sh` (language-dispatches: Python→alembic, Node→knex,
  Java→flyway) + a `scaffold-output-contract` guard so it can't drift again.
- **chore(gitignore): exclude transient `.consort/drive-live.log` + `.consort/diagnostics/`.**
  The backgrounded drive's live log and the `consort-diagnose` bundles are per-run artifacts;
  a stray `git add -A` from a build commit must not carry them into history. Guarded.

## 0.2.10

Scaffold fix: `run-tests.sh` no longer reports a hollow pass when client tests can't run.

- **fix(run-tests): fail fast when client test files exist but there is no `client/package.json`.**
  The client Vitest block runs only when `client/package.json` exists, so a project scaffolded with
  no client SPA (`uiTrack`/`clientFramework=none`) whose design still authored client-owned ACs – the
  agents wrote a home-screen `*.test.tsx` / e2e `*.spec.ts` against a client that was never built ,
  had its entire client suite SILENTLY SKIPPED, greening every client-owned AC with ZERO coverage (a
  false GREEN that surfaces, if ever, only as "the home screen doesn't exist" at the acceptance gate).
  `run-tests.sh` now detects, on the authoritative full run, client test files present under `client/`
  with no `client/package.json` to run them and EXITS NON-ZERO with a loud diagnosis, before any
  backend/migration work. A genuinely backend-only project authors no client tests, so it never trips.
  Covered by `tests/bdd/run-tests-client-only.test.ts`.

## 0.2.9

Makes the `@databricks/*` bundling FORMAT-SPECIFIC – fixes the ESM regression 0.2.8 introduced.

- **fix(esm): keep `@databricks/*` EXTERNAL in the ESM build; bundle it in CJS only.**
  0.2.8 added `@databricks/*` to a single `noExternal` that applied to BOTH formats. That
  fixed the CJS/extension host (ESM-only `@databricks/lakebase` is now inlined + require-able)
  but BROKE the ESM build: esbuild inlined `@databricks/lakebase` -> `@databricks/sdk-experimental`,
  whose runtime `require("https")` (a Node built-in) became a `__require` shim that throws
  `Dynamic require of "https" is not supported` the moment an ESM CONSUMER loads the barrel.
  consort imports scm-utils as ESM, so its whole suite failed to load (116 suites). tsup is now
  an ARRAY of two format-specific configs: the ESM (`.js`) build leaves `@databricks/*` external
  (Node's ESM loader imports it fine), the CJS (`.cjs`) build bundles both `octokit` and
  `@databricks/*` (zero `require()` of any ESM-only dep). Verified: ESM barrel imports cleanly +
  consort's full suite is green; CJS barrel require()s clean, so the extension host is unaffected.
  Purely a build-config fix, no source/API change.

## 0.2.8

Completes the CJS-consumability fix (0.2.7 bundled only `octokit`).

- **fix(cjs): also bundle `@databricks/*` (`@databricks/lakebase`, `@databricks/appkit`).**
  They are ESM-only too, so after 0.2.7 the CJS build still threw `ERR_REQUIRE_ESM` on
  `require("@databricks/lakebase")` in the extension host (traced from `lakebase-scm-extension`'s
  activation log). tsup `noExternal` now covers `octokit`, `@octokit/*`, AND `@databricks/*`;
  verified ZERO `require()` of any ESM-only dep remains in the `.cjs` output, so the extension
  activates cleanly (trees + commands register). Confirmed live in Cursor before release.

## 0.2.7

CJS-consumability fix + leaner create.

- **fix(cjs): bundle `octokit` so the CJS build is require-able in a CommonJS host.**
  octokit v4 is ESM-only (`type: module`, no CJS entry), so the default-externalized
  `require("octokit")` in `dist/scripts/*.cjs` threw `ERR_REQUIRE_ESM` in a CommonJS
  runtime – which aborted `lakebase-scm-extension`'s activation (Electron extension
  host): "failed to load its substrate dependency" -> no tree views, no commands. tsup
  now `noExternal`s `octokit` + `@octokit/*`, so esbuild inlines its (self-contained)
  bundle as CJS and the `.cjs` output is self-contained + require-able. Restores the
  dual-format build's promise that the extension can consume the substrate.
- **change(create): create no longer prefetches the Consort toolkit.** The 180s-capped
  create-time warm kept getting killed on a heavy/slow install and was re-downloaded
  anyway by the post-create `./scripts/lk --refresh` (or first `lk` command, which
  installs a cold cache). Dropped the fragile double-download; the toolkit downloads
  ONCE, at that reliable point. create-project pins `kit-ref` + reports where the
  download happens; the banner drops the toolkit step (provisioning is now ~2-4 min).

## 0.2.6

Central workspace resolution + kit-download UX.

- **fix(central): every `databricks` call now auto-targets the project's workspace.**
  `buildInvocation` (the one wrapper all CLI calls go through) already read `.env`
  `DATABRICKS_CONFIG_PROFILE`; it now also reads `.env` `DATABRICKS_HOST` via a single
  `effectiveHost()` resolver (`opts.host` -> exported `DATABRICKS_HOST` -> `<cwd>/.env`
  `DATABRICKS_HOST`), threaded into both the child env and the profile host-match. So any
  in-project call – doctor, tier-cut, drive auth preflight, credential mint, the agents ,
  targets the project workspace instead of silently falling back to the DEFAULT profile.
  This closes centrally the class the doctor (0.2.2) and tier-cut (0.2.5) fixes patched
  pointwise; no caller can regress it by forgetting to thread a host.
- **feat(lk): plain-language install/refresh + narration.** `--install` / `--refresh`
  (and `--download`/`--update`/`--reinstall`) alias the old `--warm`/`--rewarm`; the
  install narrates ("Downloading the Consort toolkit … one-time, ~1-2 min … ready") and
  runs leaner (`--omit=dev --no-audit --no-fund`).
- **feat(create): create-project narrates.** An upfront one-time-provisioning plan
  (repo / Lakebase / files / runner / toolkit [/ tiers]) with the slow steps' durations,
  and plain "Consort toolkit" wording (was "warm the kit cache").

## 0.2.5

Tier-cut auth fix + recovery bin.

- **fix(tiers): `createLongRunningBranch` now forwards the workspace host to the Lakebase
  branch create.** The `databricksHost` arg was documented as forwarded but was dropped ,
  the tier-cut resolved auth ambiently and fell back to the DEFAULT profile (often an
  unrelated/expired workspace). So a `lakebase-create-project --tiers 2` / `--tiers 3`
  could silently fail to cut staging/dev and leave the project prod-only. The tier-cut now
  runs against the SAME workspace the rest of create used.
- **feat: `lakebase-cut-tier` – recover a missing tier without re-creating.** New bin that
  cuts a long-running tier (`--name staging --fork-from main`), defaulting instance + host
  from the project `.env`. Creates both the Lakebase (no-expiry) and git sides. The
  counterpart when a create-time tier-cut failed. (`lakebase-reconcile-tier` reconciles
  state; it does NOT cut a branch.)
- **create-project: a failed tier-cut is now a loud "INCOMPLETE TIERS" warning** that names
  the exact `lakebase-cut-tier` recovery command instead of a buried message.

## 0.2.4

Kit-warm UX + speed.

- **feat(lk): the runtime-kit install now narrates instead of going dark.** `install_pkg`
  (used by `lk --warm` / `--rewarm` and a cold bin run) prints a leading "installing
  <kit>@<ref> – one-time for this ref (~1-2 min)" line, streams npm's own progress to
  stderr (was `>/dev/null 2>&1`), and prints a "ready (cached ...)" line on success. A
  multi-minute first install no longer looks hung.
- **perf(lk): leaner install – `--omit=dev --no-audit --no-fund`.** The kit ships prebuilt
  `dist/`, so consumers never build; skipping the build-toolchain devDeps (tsup, vitest,
  typescript, esbuild) and the audit/fund round-trips trims the warm. Prod postinstalls
  (`@databricks/appkit`, `protobufjs`) still run.

## 0.2.3

De-sftdd drift sweep + legacy-alias deprecation.

- **deprecate(lk): the scaffolded launcher warns on legacy `lakebase-sftdd-*` /
  `lakebase-tdd-*` bin aliases.** They still route to the kit and run; the one-line
  notice points at the `consort-*` / `lakebase-*` names. Scheduled for removal in
  consort v0.4.0.
- **docs/chore: swept leftover `sftdd`/`tdd`-era drift** from doc prose, comments, and
  help/usage text (the kit is Consort). Fixed stale user-facing references to the
  actual names: `lakebase-sftdd-collapse-heads` -> `lakebase-collapse-heads`,
  `lakebase-sftdd-new-migration` -> `lakebase-new-migration`, doctor remediation
  suggestions -> `consort-experiment` / `consort-spike`, scaffolded-template gate/deploy
  names -> `consort-ux-clean` / `consort-deploy`, and stale `sftdd-config.json` comments
  -> `consort-config.json` (the file the scaffold actually writes).
- **Back-compat unchanged:** the `.sftdd` / `.tdd` artifact-root literals + migration,
  the legacy read of `sftdd-config.json`, and the `--sftdd-dir` CLI alias are all still
  honored. No behavior change.

## 0.2.2

Doctor auth fix.

- **fix(doctor): resolve the profile from the pinned host + thread the host into the auth
  checks.** When a caller pins the TARGET workspace (`create-project`'s `--databricks-host`)
  but no explicit profile, `runDoctor` now resolves the profile that matches that host up
  front and threads the host (sets `DATABRICKS_HOST`) into the `auth token` / `auth describe` /
  `current-user` probes. Previously an unset profile made `databricks auth token` fall back to
  the DEFAULT profile – whose refresh token may be stale – so the doctor failed spuriously even
  though the target workspace authenticated fine. An explicit `--profile` still wins (no
  host-based resolution). Covered by `tests/bdd/doctor-auth-host.test.ts`.

## 0.2.1

Scaffold + teardown polish.

- **fix(scaffold): the project launcher template is now `scripts/consort.sh`** (was the
  stale pre-rename `scripts/sftdd.sh`), matching the consort commands + docs;
  `lakebase-create-project`'s "Next:" hint points at `./scripts/consort.sh plan`. Existing
  scaffolded projects keep their `sftdd.sh` (still works); new scaffolds get `consort.sh`.
- **feat(cleanup): `lakebase-scm-cleanup` defaults `--instance` / `--host` from the project
  `.env`** (`LAKEBASE_PROJECT_ID` / `DATABRICKS_HOST`, what create-project records) when not
  passed, so it can be run from inside a scaffolded project without re-specifying them.
  Explicit flags still win; `--project-dir` selects the `.env`.

## 0.2.0

Adds the `lakebase-scm-cleanup` teardown bin and fixes the doctor's JDK version gate.

- **`lakebase-scm-cleanup`**: safe cleanup / destroy for a project's Lakebase resources —
  `list` (classify trunk / tier / ephemeral), `branches` (delete the ephemeral
  feature/test/uat/perf/spike branches; tiers and the trunk branch are protected), and
  `project` (destroy the whole Lakebase project, guarded by `--confirm <id>`). Dry-run by
  default (`--yes` to apply), idempotent, and partial-failure-honest.
- **fix(doctor): enforce the JDK version floor.** `java -version` writes to stderr and exits
  0, so the stdout-only runner resolved `""` and the version gate short-circuited on
  `&& version`, reporting JDK OK on any version (11 and 22 alike). The version runner now
  captures stdout+stderr, and the gate fails closed: a floored tool with an unreadable version
  warns instead of passing silently.

## 0.1.2

Renames the injected setup-hook API to the Consort name, backwards-compatibly ,
the consort kit renamed its workflow surface to Consort and this lets it drop the
last external-contract naming exception. Every old name is retained, so existing
callers keep compiling and running unchanged.

- **`SftddSetupHooks` -> `ConsortSetupHooks`.** The old type name is kept as a
  structural alias (`type SftddSetupHooks = ConsortSetupHooks`).
- **`CreateProjectArgs.sftddHooks` -> `consortHooks`.** The old field is still
  read as a fallback (`consortHooks ?? sftddHooks`).
- **`AdoptLakebaseProjectArgs.adoptSftddHook` -> `adoptConsortHook`.** The old
  field is still read as a fallback.
- No behavior change; the base scaffolder is unchanged apart from the hook names.

## 0.1.1

Upgrades the React client scaffold so a fresh project ships with a design-system
vocabulary to apply, an app-icon slot, and a reachable + styled example page ,
the pattern consort's UX gate (`lakebase-sftdd-ux-clean`) checks for, so a build
no longer hand-rolls bare, unreachable feature pages.

- **`global.css` component vocabulary.** New shared classes built entirely from
  `var(--token)`: `page`/`card`/`btn`/`field`/`table`/`badge`/`empty-state`/
  `toast`/`navbar`. Every feature page composes these instead of raw HTML.
- **Fuller `theme.css` token set.** The navy scale, semantic light-pill colors,
  the type scale, the 4px spacing scale, radius (incl the sharp-0 primary CTA),
  and navy-tinted shadows the vocabulary needs.
- **App-icon slot.** `public/favicon.svg` (a generic brandable Databricks spark
  mark), wired into `index.html` and shown in the navbar / page titles.
- **Reachable, styled example page.** `pages/AboutPage.tsx` is routed in
  `App.tsx` and linked from a navbar affordance, and `tests/e2e/about.spec.ts`
  navigates the real app to it – the reachable + styled + navigated pattern to
  model feature pages on (a bare, unrouted page is what the UX gate flags).
- `STYLE_GUIDE.md` documents the vocabulary + the icon slot.

## 0.1.0

First stable (graduated from the `0.1.0-beta` line). Ships a fail-fast fix for
expired Databricks authentication, so a dead OAuth session surfaces immediately
with the `databricks auth login` remediation instead of degrading into a
credential-mint hang.

- **Auth preflight now exercises the REFRESH token.** `checkDatabricksAuth`
  (create preflight) and the health doctor's `databricks-auth` check now run
  `databricks auth token --force-refresh` instead of `current-user me` /
  `auth describe`. Those older probes are served from the CACHED access token,
  so they reported "authenticated" even when the refresh token was expired,
  then credential minting (which needs a fresh token exchange) failed much later
  inside the app/tests and degraded into a connection hang. Forcing a refresh
  here fails up front with a clear reason.
- **The scaffolded Python app fails fast on an expired session instead of
  hanging.** `app/lakebase_credentials.py` now raises a distinct, non-retryable
  `DatabricksAuthExpired` (naming `databricks auth login`) when
  `generate-database-credential` reports an invalid refresh token, rather than
  letting a raw `CalledProcessError` bubble into the SQLAlchemy `do_connect`
  pool, where it retried and hung.

## 0.1.0-beta.11

- **`createProject` accepts a pre-existing EMPTY target directory on the
  `--no-github` path.** It previously refused any existing directory, so the
  common "I made the folder first, then ran create in it" case failed with
  `Directory already exists`. A pre-existing empty dir is now fine (mkdir is a
  no-op on it); only a non-empty directory is refused, with the clearer message
  `Directory already exists and is not empty`.
- **`tiers 2`/`3` with `--no-github` is now rejected up front, not after
  provisioning.** Cutting a long-running tier (staging/dev) pushes its git side
  to `origin`, so it requires a GitHub remote. The old behavior provisioned the
  whole tier-1 project and only then skipped the extra tiers with a post-hoc
  warning, leaving a silently under-provisioned project. The incompatible
  combination now fails in the cheap pure-input validation, before the auth
  probe or any provisioning, telling you to supply a `--github-owner` or pair
  `--no-github` with `--tiers 1`.
- Both checks move into a single `validateCreateInputs` preflight helper
  (with the github-owner requirement), so the validation lives in one place and
  is unit-tested hermetically.

## 0.1.0-beta.10

- **`lakebase-doctor` now covers the cold-start prerequisites.** Alongside the
  existing Databricks CLI version gate, the doctor version-checks Node.js 20+,
  Python 3.10+, JDK 17+, npm, and the GitHub CLI (present + authenticated), each
  emitting the same `{name,status,message,hint}` record. A wrong or missing
  prerequisite is now caught up front with a fix hint rather than failing later
  in the alembic / Flyway path or the plugin itself.
- **New `lakebase-enabled` probe.** The doctor now confirms the resolved
  workspace actually has Lakebase (database instances) enabled, rather than
  assuming it from a successful auth. A workspace without Lakebase turned on is
  the highest-consequence cold-start blocker; it now surfaces as a clear doctor
  finding instead of an opaque failure at first provisioning.
- **Fix: `--profile` is no longer threaded onto global CLI commands.** The CLI
  wrapper appended `--profile` to every invocation, which made `databricks
  --version` fail (the CLI parsed the profile as an unknown subcommand). That
  made the `databricks-cli` check report "not found" whenever a profile was set,
  cascading auth / identity / lakebase checks to skip. A new `noProfile` option
  suppresses the thread for profile-independent commands.

## 0.1.0-beta.9

- **Client scaffold now ships a working `.gitignore`.** npm strips a literal
  `.gitignore` from a packed tarball, so the React client template carried one in
  source that never reached an installed consumer; a scaffolded project therefore
  committed `client/node_modules/`, whose Vite/Vitest cache kept the tree
  perpetually dirty and made `scm-prepare-pr` refuse to open the promote PR. The
  template now ships the file as the npm-safe `.gitignore.base`, and
  `deployClientProject` renames it to `.gitignore` at scaffold time (the same
  pattern the base project's `deployGitignore` already uses).

## 0.1.0-beta.3

- Add the SFTDD-decoupled base project scaffolders `createProject` and
  `adoptLakebaseProject` (+ `assertAdoptionPreflight`, `_testMakeBrownfieldFixture`)
  to the `lakebase` barrel. The base scaffolders no longer depend on the SFTDD
  orchestration or its templates: the `.sftdd/` lay-down and sftdd-config seeding
  are supplied by injected hooks (`SftddSetupHooks` / `adoptSftddHook`), which the
  SFTDD kit provides. Omitting the hooks creates a plain SCM project. This lets
  the VS Code extension consume project creation from this package directly.

## 0.1.0-beta.2

- Export the health-check doctor (`doctor.ts`) from the `lakebase` barrel under
  the unambiguous alias `runHealthDoctor` (+ `HealthDoctorReport`). The plain
  `runDoctor` in the barrel is the SCM doctor; library consumers that need the
  health-check doctor (e.g. the MCP `lakebase_doctor` tool in
  lakebase-app-dev-kit) use the alias. Fills a gap surfaced re-pointing the kit.

## 0.1.0-beta.1

Initial extraction from `lakebase-app-dev-kit`. History for the moved paths is preserved
via `git filter-repo`.

- SCM workflow state machine + CLIs (`scm-claim-feature`, `scm-prepare-pr`, `scm-wait-ci`,
  `scm-merge`, `scm-doctor`, `scm-reconcile-tier`, `scm-recover-orphans`,
  `scm-abandon-feature`, `scm-adopt-state`, `scm-state`, `scm-feature-branch`).
- Branch + connection substrate (paired branches, convention/long-running branches,
  connection + credential minting, databricks CLI wrapper, profile resolution).
- Schema migration engine (alembic / knex / flyway runners + adapters, migration layout,
  schema diff, new-migration).
- Project scaffold + deploy primitives (scaffold, deploy targets/validate/rollback,
  UC resources, spring-initializr, runner setup, detect-language).
- Shared `git` / `github` / `util` layer.
- The `lakebase-scm-workflows` agent skill.
- `scm-doctor` core no longer imports the SFTDD stale-branch finder: the standalone
  `lakebase-scm-doctor` bin drops the stale-experiment/spike finding (an SFTDD concept);
  the SFTDD kit re-adds it via injection.
