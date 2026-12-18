import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { qualify } from "../self-development/ci.mjs";
import { environment, origin, validateInputs } from "../self-development/common.mjs";
import { privateDirectory, writePrivate } from "./receipts.mjs";
import { protectedPortsFor, sandboxCommand } from "./sandbox.mjs";

export function githubClient({ repo }) {
  validateInputs({ repo });
  return async (route, body) => {
    if (!/^(?:\/[\w./=?&-]+)?$/.test(route) || route.includes("..") ||
        (body && (!/^\/statuses\/[0-9a-f]{40}$/.test(route) ||
          !/^paperclip\/local-stable\/(build|test|typecheck)$/.test(body.context)))) {
      throw new Error("Unexpected GitHub operation");
    }
    const argv = ["api", "--hostname", "github.com", "repos/" + repo + route];
    if (body) argv.push("--method", "POST", "--input", "-");
    for (let attempt = 0; ; attempt++) {
      try {
        const raw = execFileSync("gh", argv, {
          timeout: 30_000, maxBuffer: 8 * 1024 * 1024, stdio: "pipe", encoding: "utf8",
          input: body && JSON.stringify(body),
        });
        return JSON.parse(raw);
      } catch (error) {
        if (attempt === 3 || /HTTP 4\d\d/.test(String(error.stderr))) throw new Error("GitHub request failed");
        await delay(1_000 * 2 ** attempt);
      }
    }
  };
}

export function developerTools() {
  const developer = execFileSync("/usr/bin/xcode-select", ["-p"], { encoding: "utf8" }).trim();
  return [path.join(developer, "Toolchains/XcodeDefault.xctoolchain/usr/bin"), path.join(developer, "usr/bin")]
    .filter(dir => fs.existsSync(dir));
}

let platform;
function localToolchain() {
  if (!platform) {
    const read = (file, ...args) => execFileSync(file, args, { encoding: "utf8" }).trim();
    const target = read("/usr/bin/sw_vers", "-productVersion").split(".").slice(0, 2).join(".");
    if (!/^\d+\.\d+$/.test(target)) throw new Error("Invalid macOS deployment target");
    platform = { SDKROOT: read("/usr/bin/xcrun", "--show-sdk-path"), MACOSX_DEPLOYMENT_TARGET: target };
  }
  return platform;
}

export function checkEnvironment(job, sha) {
  const cache = path.join(job, "cache");
  const node = path.dirname(process.execPath);
  return {
    ...environment(path.join(job, "home")), TMPDIR: path.join(job, "tmp"), LANG: "en_US.UTF-8",
    PATH: [node, path.join(job, "bin"), path.join(cache, "cargo/bin"), ...developerTools(),
      "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":"),
    CARGO_HOME: path.join(cache, "cargo"), RUSTUP_HOME: path.join(cache, "rustup"),
    npm_config_store_dir: path.join(cache, "pnpm"), npm_config_cache: path.join(cache, "npm"),
    npm_config_nodedir: path.dirname(node), COREPACK_HOME: path.join(cache, "corepack"),
    CARGO_BUILD_JOBS: "4", GOMAXPROCS: "3", GOMEMLIMIT: "5200MiB", ...localToolchain(),
    PAPERCLIP_TYPECHECK_LOW_MEMORY: "1",
    PAPERCLIP_NO_BROWSER: "1", PAPERCLIP_TELEMETRY_DISABLED: "1", PAPERCLIP_UPDATE_CHECK: "0", PAPERCLIP_BUILD_COMMIT: sha,
  };
}

export function privateJob(cacheRoot, prefix = "pc-ci") {
  const root = fs.mkdtempSync("/private/tmp/" + prefix + ".");
  for (const name of ["bin", "tmp", "home"]) privateDirectory(path.join(root, name));
  execFileSync("/bin/cp", ["-cRp", privateDirectory(cacheRoot), path.join(root, "cache")]);
  execFileSync(path.join(path.dirname(process.execPath), "corepack"), ["enable", "--install-directory", path.join(root, "bin"), "pnpm"],
    { cwd: root, env: checkEnvironment(root, "") });
  return root;
}

// Git authentication stays on the host. The disposable clone has neither a
// shared object store nor the host's credential helper, hooks or linked worktrees.
export function checkoutJob(job, { repo, sha, base, mirror }) {
  validateInputs({ repo, base, head: sha });
  const env = checkEnvironment(job, sha);
  const source = path.join(job, "src");
  const git = (cwd, ...args) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "http.version=HTTP/1.1", ...args],
    { cwd, env, stdio: "pipe", timeout: 240_000 });
  git(job, "init", "--quiet", source);
  const upstream = origin(repo);
  git(source, "remote", "add", "origin", upstream);
  if (mirror) {
    const local = fs.realpathSync.native(mirror);
    try { git(source, "fetch", "--no-tags", "--depth=16", "--update-shallow", local, sha); }
    catch { git(source, "fetch", "--no-tags", "--depth=1", "--update-shallow", local, base); }
  }
  // The disposable repository must contain the exact SHA, even for a new
  // task whose published branch has never been checked out by the operator.
  try { git(source, "rev-parse", "--verify", sha + "^{commit}"); }
  catch { git(source, "fetch", "--no-tags", "--depth=64", upstream, sha); }
  try { git(source, "rev-parse", "--verify", base + "^{commit}"); }
  catch { git(source, "fetch", "--no-tags", "--depth=1", upstream, base); }
  git(source, "update-ref", "refs/remotes/origin/local-stable", base);
  git(source, "checkout", "--detach", sha);
  return source;
}

export function isolatedRunner(job, sha, protectedPorts, logFile) {
  const env = checkEnvironment(job, sha);
  return (name, args, { cwd }) => new Promise((resolve, reject) => {
    if (!["git", "node", "pnpm"].includes(name) || cwd !== path.join(job, "src")) {
      return reject(new Error("Unexpected check command"));
    }
    const test = (name === "node" && args[0] === "--test") ||
      (name === "pnpm" && ["exec", "verify"].includes(args[0]));
    // Installer tests measure POSIX modes under a standard user mask. The
    // enclosing job and operator logs remain private regardless of the mask.
    const cliTest = test && name === "pnpm" && args.includes("cli/src/__tests__/install-store.test.ts");
    const [file, argv] = sandboxCommand({ reads: [], writes: [job], test, build: name === "pnpm" && !test, protectedPorts },
      cliTest ? "/bin/sh" : name, cliTest ? ["-c", 'umask 022 && exec "$@"', "test", name, ...args] : args);
    const output = fs.createWriteStream(logFile, { flags: "a", mode: 0o600 });
    output.write(JSON.stringify({ name, args, time: new Date().toISOString() }) + "\n");
    const child = spawn(file, argv, { env, cwd, stdio: ["ignore", "pipe", "pipe"], detached: true });
    let stdout = "";
    if (name === "git") child.stdout.on("data", data => { stdout += data.toString(); });
    else child.stdout.pipe(output, { end: false });
    child.stderr.pipe(output, { end: false });
    const timer = setTimeout(() => {
      if (child.pid) process.kill(-child.pid, "SIGKILL");
    }, 90 * 60_000);
    child.on("error", reject);
    output.on("error", reject);
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      output.end(JSON.stringify({ code, signal }) + "\n");
      resolve({ code, signal, stdout });
    });
  });
}

export async function checkRevision(config, revision, job) {
  if (config.actionsWorkflowSha256 !== undefined) throw new Error("hosted_checks_enabled");
  const { repo, repoId, cacheRoot, stateDir } = config;
  const { sha, base, pr } = revision;
  validateInputs({ repo, base, head: sha });
  const logsDir = privateDirectory(path.join(stateDir, "checks"));
  const github = githubClient(config);
  const owned = !job;
  if (owned) job = privateJob(cacheRoot);
  try {
    if (owned) checkoutJob(job, { repo, sha, base, mirror: config.mirror });
    const source = path.join(privateDirectory(job), "src");
    const log = path.join(logsDir, sha + "-" + randomUUID() + ".log");
    const run = (name, args, options) =>
      isolatedRunner(job, sha, protectedPortsFor(config), log)(name, args, options);
    const evidence = await qualify({ repo, repoId, sha, base, pr, source, run, github, logsDir });
    writePrivate(path.join(logsDir, sha + ".json"), { ...evidence, pr: pr ?? null });
    return evidence;
  } finally {
    if (owned) fs.rmSync(job, { recursive: true, force: true });
  }
}
