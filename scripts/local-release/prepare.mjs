import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { buildGitWorkspace, smokePayload } from "../../cli/src/commands/install-git.ts";
import { installedCodexProbeSource } from "../grok-public-install-sandbox.mjs";
import { digestPayload } from "./payload.mjs";
import { checkIdentity, extractSource } from "./prepare-source.mjs";

const execute = promisify(execFile);
const readJson = file => JSON.parse(fs.readFileSync(file, "utf8"));
const sha256 = file => createHash("sha256").update(fs.readFileSync(file)).digest("hex");

function ownedDirectory(directory) {
  if (!path.isAbsolute(directory)) throw new Error("Build paths must be absolute.");
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o022)) {
    throw new Error("Expected a trusted build directory.");
  }
  return fs.realpathSync.native(directory);
}

function environment(root, cache, toolDirs, sdkRoot, deploymentTarget) {
  if (!toolDirs.every(dir => path.isAbsolute(dir) && !dir.includes(path.delimiter))) {
    throw new Error("Expected absolute tool directories.");
  }
  const cargo = path.join(cache, "cargo");
  const tmp = ownedDirectory(path.join(root, "tmp"));
  if (sdkRoot && (!path.isAbsolute(sdkRoot) || !/^\d+\.\d+$/.test(deploymentTarget))) {
    throw new Error("Invalid local build toolchain.");
  }
  // tsx uses a Unix socket in TMPDIR. macOS permits 103 bytes plus the NUL.
  const socket = path.join(tmp, `tsx-${process.getuid()}`, "9999999.pipe");
  if (Buffer.byteLength(socket) > 103) throw new Error("Use a shorter scratch directory for tsx sockets.");
  return {
    PATH: [path.dirname(process.execPath), ...toolDirs, path.join(cargo, "bin"), "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(path.delimiter),
    HOME: ownedDirectory(path.join(root, "home")),
    TMPDIR: tmp,
    CI: "1",
    GOMAXPROCS: "3",
    GOMEMLIMIT: "5200MiB",
    PAPERCLIP_TYPECHECK_LOW_MEMORY: "1",
    ...(sdkRoot && { SDKROOT: sdkRoot, MACOSX_DEPLOYMENT_TARGET: deploymentTarget }),
    CARGO_BUILD_JOBS: "4",
    LANG: "en_US.UTF-8",
    COREPACK_HOME: path.join(cache, "corepack"),
    COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
    npm_config_cache: path.join(cache, "npm"),
    npm_config_store_dir: path.join(cache, "pnpm"),
    npm_config_nodedir: path.resolve(path.dirname(process.execPath), ".."),
    CARGO_HOME: cargo,
    RUSTUP_HOME: path.join(cache, "rustup"),
  };
}

function commandRunner(runCommand, defaults, log) {
  return async (file, args, options = {}) => {
    const command = [path.basename(file), ...args.slice(0, 5)];
    const started = Date.now();
    log({ command, state: "started" });
    try {
      const result = await runCommand(file, args, {
        timeout: 75 * 60_000, maxBuffer: 32 * 1024 * 1024, encoding: "utf8", ...defaults, ...options,
      });
      log({ command, state: "passed", elapsedMs: Date.now() - started });
      return result;
    } catch (error) {
      log({
        command, state: "failed", elapsedMs: Date.now() - started, code: error.code, signal: error.signal,
        stdout: error.stdout?.slice(-16384), stderr: error.stderr?.slice(-16384),
      });
      throw new Error(`Command failed: ${path.basename(file)}`);
    }
  };
}

async function toolVersions(run, source) {
  const runner = path.join(source, "packages/paperclip-runner");
  const version = async (file, args, cwd) => (await run(file, [...args, "--version"], { cwd })).stdout.trim();
  const tools = {
    node: process.versions.node,
    npm: await version("npm", [], source),
    pnpm: await version("corepack", ["pnpm"], source),
    cargo: await version("cargo", [], runner),
    rustc: await version("rustc", [], runner),
  };
  if (`pnpm@${tools.pnpm}` !== readJson(path.join(source, "package.json")).packageManager) {
    throw new Error("pnpm version does not match the source pin.");
  }
  return Object.freeze(tools);
}

// embedded-postgres ensures r-x for all permission classes on first boot.
// Do this before measuring the immutable package, inside its private parent.
export function prepareDatabaseBinaries(payload) {
  const target = process.platform + "-" + process.arch;
  const dir = path.join(payload, "node_modules/@embedded-postgres", target, "native/bin");
  if (!fs.existsSync(dir)) return;
  for (const name of ["postgres", "initdb"]) {
    const binary = path.join(dir, name);
    const stat = fs.lstatSync(binary);
    if (!stat.isFile() || stat.nlink !== 1 || fs.realpathSync.native(binary) !== binary) {
      throw new Error("Unsafe embedded database executable.");
    }
    fs.chmodSync(binary, 0o755);
  }
}

async function installPayload(payload, tarballs, run) {
  fs.mkdirSync(payload, { mode: 0o700 });
  fs.writeFileSync(path.join(payload, "package.json"), '{"private":true,"type":"module"}\n');
  // Like the public install verifier, resolve with scripts disabled and run
  // hooks against that exact graph. npm ci rejects bundled optional slots.
  await run("npm", ["install", "--ignore-scripts", "--omit=dev", "--no-audit", "--no-fund", ...tarballs], { cwd: payload });
  const lock = path.join(payload, "package-lock.json");
  const before = sha256(lock);
  // A workspace version mismatch can silently pull a second copy from npm.
  // Require the installed Paperclip closure to be the tarballs we just built.
  const expected = new Set(tarballs);
  for (const [location, entry] of Object.entries(readJson(lock).packages)) {
    if (!/(^|\/)node_modules\/(paperclipai|@paperclipai\/[^/]+)$/.test(location)) continue;
    const archive = entry.resolved?.startsWith("file:") && path.resolve(payload, entry.resolved.slice(5));
    if (!archive || !expected.delete(archive)) throw new Error("Unexpected Paperclip dependency source.");
  }
  if (expected.size) throw new Error("Missing local workspace package.");
  await run("npm", ["rebuild", "--offline", "--ignore-scripts=false", "--dangerously-allow-all-scripts", "--foreground-scripts"], { cwd: payload });
  if (sha256(lock) !== before) throw new Error("Lifecycle scripts changed the consumer lockfile.");
  prepareDatabaseBinaries(payload);
}

async function smokeInstalledPackage(payload, version, sha, codexVersion, run) {
  const modules = path.join(payload, "node_modules");
  const server = path.join(modules, "@paperclipai/server");
  const runner = path.join(server, "dist/vendor/paperclip-runner");
  if (readJson(path.join(server, "dist/build-info.json")).commit !== sha) throw new Error("Server build stamp mismatch.");
  for (const directory of [path.join(modules, "paperclipai"), server]) {
    if (readJson(path.join(directory, "package.json")).version !== version) throw new Error("Installed package version mismatch.");
  }
  for (const relative of ["dist/index.js", "ui-dist/index.html", "dist/vendor/paperclip-runner/index.js"]) {
    const stat = fs.lstatSync(path.join(server, relative));
    if (!stat.isFile() || !stat.size) throw new Error(`Missing release file: ${relative}`);
  }
  await smokePayload(payload, version, run);
  const daemon = await run(path.join(runner, "bin/paperclip-runnerd"), ["--build-metadata"], { timeout: 15_000 });
  if (!Number.isInteger(JSON.parse(daemon.stdout).binaryContractVersion)) throw new Error("Runner metadata missing.");
  const probe = path.join(path.dirname(payload), "codex-probe.mjs");
  fs.writeFileSync(probe, installedCodexProbeSource(path.join(runner, "index.js"), payload, codexVersion, { nativeCodex: true }), { flag: "wx" });
  const codex = JSON.parse((await run(process.execPath, [probe], { timeout: 60_000 })).stdout);
  if (!codex.pinnedCodexCommandVerified || codex.installedCodexVersion !== `codex-cli ${codexVersion}`) {
    throw new Error("Packaged Codex did not match its pinned version.");
  }
}

/**
 * Run inside an isolated builder. The caller verifies CI and authorization,
 * supplies trusted paths and archives, and retains the result outside the build.
 * No branch resolution, deployment credentials, active links or manifests here.
 */
export async function prepareCandidate(options, { fetchImpl = globalThis.fetch, runCommand = execute } = {}) {
  checkIdentity(options);
  const { repo, repoId, sha, toolDirs = [], keepFailedBuild = false } = options;
  const scratch = ownedDirectory(options.scratchRoot);
  const cache = ownedDirectory(options.cacheRoot ?? path.join(scratch, "cache"));
  const installs = ownedDirectory(path.join(ownedDirectory(options.installRoot), "git"));
  const payloadPath = path.join(installs, sha);
  if (fs.lstatSync(payloadPath, { throwIfNoEntry: false })) throw new Error("Refusing to reuse an existing Git payload.");
  const root = fs.mkdtempSync(path.join(scratch, `build-${sha.slice(0, 8)}-`));
  const logPath = root + ".jsonl";
  const fd = fs.openSync(logPath, "wx", 0o600);
  const log = event => fs.writeSync(fd, JSON.stringify({ at: new Date().toISOString(), ...event }) + "\n");
  let phase = "source verification";
  let prepared = false;
  try {
    const env = environment(root, cache, toolDirs, options.sdkRoot, options.deploymentTarget);
    const run = commandRunner(runCommand, { cwd: root, env }, log);
    const source = await extractSource(options, root, fetchImpl, run);
    const lock = path.join(source, "pnpm-lock.yaml");
    const lockSha256 = sha256(lock);
    const codexVersion = readJson(path.join(source, "packages/paperclip-runner/acpx-profiles.json")).profiles.codex.agentRuntimeVersion;
    phase = "toolchain verification";
    const tools = await toolVersions(run, source);
    log({ repo, repoId, sha, tools, lockSha256 });
    phase = "workspace build";
    const { version, tarballs } = await buildGitWorkspace(root, run, env, sha, 2);
    if (sha256(lock) !== lockSha256) throw new Error("Workspace lockfile changed during build.");
    phase = "package installation";
    const payload = path.join(root, "payload");
    await installPayload(payload, tarballs, run);
    phase = "payload verification";
    const digest = digestPayload(payload);
    const empty = ownedDirectory(path.join(root, "smoke"));
    const smoke = commandRunner(runCommand, {
      cwd: empty, env: { PATH: env.PATH, TMPDIR: env.TMPDIR, HOME: ownedDirectory(path.join(root, "smoke-home")) },
    }, log);
    await smokeInstalledPackage(payload, version, sha, codexVersion, smoke);
    if (digestPayload(payload) !== digest) throw new Error("Smoke checks changed the installed payload.");
    phase = "candidate staging";
    // Atomic rename on the same volume. Never merge with existing files.
    if (fs.lstatSync(payloadPath, { throwIfNoEntry: false })) throw new Error("Git payload already exists.");
    fs.renameSync(payload, payloadPath);
    prepared = true;
    log({ state: "prepared", digest, version });
    return Object.freeze({ repo, repoId, sha, payloadPath, digest, version, lockSha256, tools });
  } catch (error) {
    log({ phase, error: error.message });
    throw Object.assign(new Error(`Candidate preparation failed during ${phase}.`), { logPath });
  } finally {
    fs.closeSync(fd);
    if (prepared || !keepFailedBuild) fs.rmSync(root, { recursive: true, force: true });
  }
}
