// The single entry point for running the `databricks` CLI. All callers use
// runDatabricks (async) or runDatabricksSync (sync); both share one invocation
// builder + error mapper.
//
//   - Profile: resolved as explicit opts.profile -> env DATABRICKS_CONFIG_PROFILE
//     -> project .env at cwd -> host-match via `databricks auth profiles`
//     (memoized per host), and threaded as `--profile <p>` on every call.
//   - Host: DATABRICKS_HOST set when given.
//   - Auth failure: mapped to DatabricksAuthError naming the profile + the
//     `databricks auth login` command to run.

import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { join } from "node:path";
import { KIT_TIMEOUTS } from "./kit-config.js";
import { resolveProfileForHostSync } from "./databricks-profile.js";
import { readEnvVar } from "./env-file.js";

const execFileP = promisify(execFile);

export interface DatabricksCliOptions {
  /** Workspace host. Sets DATABRICKS_HOST and (absent an explicit/env profile)
   *  drives the host->profile match. */
  host?: string;
  /** Explicit profile (highest precedence). Overrides env + host-match. */
  profile?: string;
  /** Subprocess timeout (ms). Defaults to KIT_TIMEOUTS.cliDefault. */
  timeout?: number;
  /** Base environment. Defaults to process.env. */
  env?: NodeJS.ProcessEnv;
  /** Project dir whose `.env` supplies DATABRICKS_CONFIG_PROFILE. Defaults to process.cwd(). */
  cwd?: string;
  /** Suppress `--profile` threading for profile-independent global commands
   *  (`--version`, `--help`). The CLI rejects a trailing `--profile` on these:
   *  it parses `--version` as the command and the profile as an unknown
   *  subcommand. Set this for version/help probes so they work regardless of
   *  DATABRICKS_CONFIG_PROFILE. */
  noProfile?: boolean;
  /** Data to feed on the child's STDIN (async path only). Used to keep a
   *  credential OFF the command line: pass the secret in a `--json @/dev/stdin`
   *  body here instead of as a `--string-value <cred>` argv element, so it never
   *  appears in the process table / `ps`. */
  input?: string;
}

/** A `databricks` CLI call failed. Message: `databricks <args> failed: <msg>\nstderr: <stderr>`. */
export class DatabricksCliError extends Error {
  constructor(
    message: string,
    readonly profile?: string,
    readonly stderr?: string,
  ) {
    super(message);
    this.name = "DatabricksCliError";
  }
}

/** A `databricks` call failed on missing/expired auth. Message names the profile
 *  and the `databricks auth login` command. Subclass of DatabricksCliError. */
export class DatabricksAuthError extends DatabricksCliError {
  constructor(profile: string | undefined, detail: string) {
    const login = `databricks auth login${profile ? ` --profile ${profile}` : ""}`;
    super(
      `Databricks authentication failed${profile ? ` for profile "${profile}"` : ""}: the cached token is missing or expired. ` +
        `Re-authenticate, then re-run:\n  ${login}\n${detail}`,
      profile,
      detail,
    );
    this.name = "DatabricksAuthError";
  }
}

/** Memoized host -> profile (undefined cached too, to avoid re-shelling). */
const profileByHost = new Map<string, string | undefined>();
/** Memoized <cwd> -> DATABRICKS_CONFIG_PROFILE from that project's .env. */
const profileByEnvFile = new Map<string, string | undefined>();
/** Memoized <cwd> -> DATABRICKS_HOST from that project's .env. */
const hostByEnvFile = new Map<string, string | undefined>();

/** Clear the per-process profile/host memos (tests). */
export function _resetProfileCache(): void {
  profileByHost.clear();
  profileByEnvFile.clear();
  hostByEnvFile.clear();
}

/** DATABRICKS_HOST from `<cwd>/.env`, memoized per cwd. */
function envFileHost(cwd: string): string | undefined {
  if (hostByEnvFile.has(cwd)) return hostByEnvFile.get(cwd);
  const v = readEnvVar(join(cwd, ".env"), "DATABRICKS_HOST");
  hostByEnvFile.set(cwd, v);
  return v;
}

/**
 * The workspace host EVERY databricks call should target, resolved centrally so no
 * caller can silently fall back to the ambient DEFAULT profile's workspace:
 *   explicit opts.host -> exported DATABRICKS_HOST -> `<cwd>/.env` DATABRICKS_HOST.
 * When running inside a scaffolded project (its .env records DATABRICKS_HOST), this
 * pins the project's workspace even if the caller forgot to thread a host.
 */
export function effectiveHost(opts: DatabricksCliOptions): string | undefined {
  const base = opts.env ?? process.env;
  const cwd = opts.cwd ?? process.cwd();
  const h = opts.host ?? base.DATABRICKS_HOST ?? envFileHost(cwd);
  return h?.trim() || undefined;
}

/** Does this CLI output signal an auth/token failure a human must re-login to fix? */
function isAuthFailure(text: string): boolean {
  return /refresh token is invalid|auth login|could not be retrieved because|not authenticated|no valid.*(credential|token)|invalid.*(access token|credential)|\b401\b|unauthorized/i.test(
    text,
  );
}

/** Resolve the profile: explicit opts.profile -> env DATABRICKS_CONFIG_PROFILE
 *  -> `<cwd>/.env` DATABRICKS_CONFIG_PROFILE -> the effective host's matching profile
 *  (opts.host / exported / `<cwd>/.env` DATABRICKS_HOST). File + host reads memoized. */
function resolveProfile(opts: DatabricksCliOptions): string | undefined {
  const base = opts.env ?? process.env;
  if (opts.profile) return opts.profile;
  const envProfile = base.DATABRICKS_CONFIG_PROFILE?.trim();
  if (envProfile) return envProfile;

  const cwd = opts.cwd ?? process.cwd();
  let fromEnvFile: string | undefined;
  if (profileByEnvFile.has(cwd)) {
    fromEnvFile = profileByEnvFile.get(cwd);
  } else {
    fromEnvFile = readEnvVar(join(cwd, ".env"), "DATABRICKS_CONFIG_PROFILE");
    profileByEnvFile.set(cwd, fromEnvFile);
  }
  if (fromEnvFile) return fromEnvFile;

  // No explicit/pinned profile , match one to the effective workspace host (which
  // now includes the project's `.env` DATABRICKS_HOST), so an in-project call
  // resolves the project's profile instead of ambient DEFAULT.
  const host = effectiveHost(opts);
  if (!host) return undefined;
  if (profileByHost.has(host)) return profileByHost.get(host);
  const resolved = resolveProfileForHostSync(host, opts.timeout);
  profileByHost.set(host, resolved);
  return resolved;
}

/** Build the argv (with `--profile` threaded), child env, and resolved profile. */
export function buildInvocation(args: string[], opts: DatabricksCliOptions): {
  argv: string[];
  env: NodeJS.ProcessEnv;
  profile: string | undefined;
} {
  const base = opts.env ?? process.env;
  // Target the effective workspace (opts.host -> exported -> project `.env` host),
  // so an in-project call pins the project workspace rather than the DEFAULT
  // profile's default host. Trailing slash stripped for a stable value.
  const trimmedHost = effectiveHost(opts)?.replace(/\/+$/, "");
  const env: NodeJS.ProcessEnv = { ...base };
  if (trimmedHost) env.DATABRICKS_HOST = trimmedHost;
  // A stray DATABRICKS_WORKSPACE_ID (a bare numeric workspace ID, never a URL)
  // makes the CLI's unified-host path dial https://<id> (issue #204.1). The
  // workspace always resolves via the profile/host chain above, so scrub the
  // stray var from the child env (the documented workaround, centralized).
  delete env.DATABRICKS_WORKSPACE_ID;
  // DBU attribution: identify this traffic as Consort in the SDK/CLI User-Agent.
  // DATABRICKS_SDK_UPSTREAM[_VERSION] are appended to the User-Agent header by the
  // Databricks SDK the CLI is built on, so Consort usage is visible in http_user_agent.
  // Respect an explicit upstream already in the env; otherwise claim "consort",
  // versioned by the running kit ref when the lk shim exposed one (LAKEBASE_KIT_REF).
  if (!env.DATABRICKS_SDK_UPSTREAM) env.DATABRICKS_SDK_UPSTREAM = "consort";
  if (!env.DATABRICKS_SDK_UPSTREAM_VERSION) {
    const kitRef = (env.LAKEBASE_KIT_REF ?? "").replace(/^v/, "").trim();
    if (kitRef) env.DATABRICKS_SDK_UPSTREAM_VERSION = kitRef;
  }
  const profile = resolveProfile(opts);
  const argv =
    profile && !opts.noProfile && !args.includes("--profile")
      ? [...args, "--profile", profile]
      : args;
  return { argv, env, profile };
}

/** Map a spawn failure to a typed error (DatabricksAuthError on auth failure). */
export function classifyDatabricksError(err: unknown, argv: string[], profile: string | undefined): DatabricksCliError {
  const e = err as NodeJS.ErrnoException & { stderr?: string | Buffer; stdout?: string | Buffer; code?: string | number };
  const asText = (v: string | Buffer | undefined): string =>
    typeof v === "string" ? v : Buffer.isBuffer(v) ? v.toString("utf8") : "";
  const stderr = asText(e.stderr).trim();
  const stdout = asText(e.stdout).trim();
  const haystack = `${e.message ?? ""}\n${stderr}\n${stdout}`;
  if (isAuthFailure(haystack)) {
    return new DatabricksAuthError(profile, stderr || stdout || (e.message ?? ""));
  }
  // Some CLI failures write to stdout, not stderr; a few exit non-zero with both
  // streams empty. Fold in whatever we have plus the exit code so a silent
  // failure is still legible rather than a bare "Command failed". A TIMEOUT kill
  // is the worst offender: execFile SIGTERMs the process, so stderr/stdout are
  // empty and the exit code is `null` , name it explicitly (the opaque
  // "exit null" that masked a too-short create-project budget) so the fix
  // (raise the matching LAKEBASE_KIT_TIMEOUT_* env var) is obvious.
  const killed = (e as { killed?: boolean }).killed === true;
  const signal = (e as { signal?: string | null }).signal ?? undefined;
  const detail = stderr
    ? `\nstderr: ${stderr}`
    : stdout
      ? `\nstdout: ${stdout}`
      : killed || signal
        ? `\n(no output; the CLI was killed${signal ? ` by ${signal}` : ""}, likely a TIMEOUT; raise the budget via the matching LAKEBASE_KIT_TIMEOUT_* env var)`
        : e.code !== undefined
          ? `\n(no stderr/stdout; exit ${e.code})`
          : "";
  return new DatabricksCliError(
    `databricks ${argv.join(" ")} failed: ${e.message}${detail}`,
    profile,
    stderr || stdout,
  );
}

/** Run the `databricks` CLI (async), returning stdout. */
export async function runDatabricks(args: string[], opts: DatabricksCliOptions = {}): Promise<string> {
  const { argv, env, profile } = buildInvocation(args, opts);
  const timeout = opts.timeout ?? KIT_TIMEOUTS.cliDefault;
  try {
    if (opts.input !== undefined) {
      return await execDatabricksWithStdin(argv, opts.input, env, timeout);
    }
    const { stdout } = await execFileP("databricks", argv, { env, timeout });
    return stdout.toString();
  } catch (err) {
    throw classifyDatabricksError(err, argv, profile);
  }
}

/**
 * Run `databricks` feeding `input` on STDIN, so a credential can travel in a
 * `--json @/dev/stdin` body instead of a `--string-value <cred>` argv element
 * that leaks into the process table. Buffers stdout/stderr and shapes
 * the result like execFileP so classifyDatabricksError reads it uniformly.
 *
 * The stdin write is GUARDED: a child that exits/rejects the body before we finish
 * writing raises EPIPE on the pipe, which is an UNHANDLED 'error' (crash) unless we
 * listen for it. We swallow the pipe error and let the child's own exit code + stderr
 * be the verdict (guard the write against EPIPE).
 */
function execDatabricksWithStdin(
  argv: string[],
  input: string,
  env: NodeJS.ProcessEnv,
  timeout: number,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile("databricks", argv, { env, timeout }, (err, stdout, stderr) => {
      if (err) {
        (err as { stdout?: string; stderr?: string }).stdout = String(stdout ?? "");
        (err as { stdout?: string; stderr?: string }).stderr = String(stderr ?? "");
        reject(err);
        return;
      }
      resolve(String(stdout ?? ""));
    });
    // Guard the pipe: without this an EPIPE (child gone before we finish) is an
    // uncaught exception; the child's exit/stderr is the real verdict.
    child.stdin?.on("error", () => {});
    child.stdin?.end(input);
  });
}

/** Run the `databricks` CLI (sync), returning stdout. */
export function runDatabricksSync(args: string[], opts: DatabricksCliOptions = {}): string {
  const { argv, env, profile } = buildInvocation(args, opts);
  try {
    return execFileSync("databricks", argv, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env,
      timeout: opts.timeout ?? KIT_TIMEOUTS.cliDefault,
    });
  } catch (err) {
    throw classifyDatabricksError(err, argv, profile);
  }
}
