import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { origin, validateInputs } from "../self-development/common.mjs";
import { clonePackage, digestPayload } from "./payload.mjs";
import { privateDirectory, readPrivate, writePrivate } from "./receipts.mjs";
import { sandboxCommand } from "./sandbox.mjs";
import { candidateRecord, check, payloadInfo, store } from "./store.mjs";
import { checkEnvironment, developerTools, privateJob } from "./verify.mjs";

const execute = promisify(execFile);
const trusted = fileURLToPath(new URL("../../", import.meta.url));

export async function fetchArchive(job, { repo, sha, mirror }) {
  validateInputs({ repo, base: sha });
  const target = path.join(job, "objects");
  const archive = path.join(job, "source.tgz");
  const git = (...args) => execute("git", [
    "-c", "http.version=HTTP/1.1", "-c", "core.hooksPath=/dev/null", "-c", "fetch.fsckObjects=true",
    "--no-replace-objects", ...args,
  ], { env: checkEnvironment(job, sha), cwd: job, timeout: 240_000, maxBuffer: 8 * 1024 * 1024 });
  await git("init", "-q", "--bare", target);
  const fetch = (from, ref) => git("-C", target, "fetch", "--no-tags", "--depth=1", "--update-shallow",
    "--no-recurse-submodules", from, ref);
  if (mirror) {
    const local = fs.realpathSync.native(mirror);
    await fetch(local, sha).catch(() => fetch(local, "HEAD"));
  }
  for (let n = 0; ; n++) {
    try {
      await fetch(origin(repo), "refs/heads/local-stable");
      break;
    } catch {
      if (n === 3) throw new Error("Unable to fetch local-stable");
      await delay(1_000 * 2 ** n);
    }
  }
  const { stdout } = await git("-C", target, "rev-parse", "FETCH_HEAD^{commit}");
  check(stdout.trim() === sha, "branch_changed");
  await git("-C", target, "archive", "--format=tar.gz", "--prefix=" + repo.split("/")[1] + "-" + sha + "/",
    "--output=" + archive, sha);
  const lock = await git("-C", target, "show", sha + ":pnpm-lock.yaml");
  return { archive, lockSha256: createHash("sha256").update(lock.stdout).digest("hex") };
}

function copyBuilder(job) {
  const tools = privateDirectory(path.join(job, "builder"));
  for (const file of [
    "scripts/local-release/prepare.mjs", "scripts/local-release/prepare-source.mjs", "scripts/local-release/payload.mjs",
    "scripts/grok-public-install-sandbox.mjs", "cli/src/commands/install-git.ts",
  ]) {
    const dest = path.join(tools, file);
    fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
    fs.copyFileSync(path.join(trusted, file), dest, fs.constants.COPYFILE_EXCL);
  }
  return tools;
}

export function loadCandidate(config, sha) {
  validateInputs({ repo: config.repo, base: sha });
  const file = path.join(config.stateDir, "candidates", sha + ".json");
  const record = readPrivate(file);
  if (!record) return null;
  const paths = store.resolveInstallStorePaths({ paperclipHome: config.installHome });
  const candidate = candidateRecord(paths, record);
  check(candidate.repo === config.repo && candidate.repoId === config.repoId && candidate.sha === sha &&
    digestPayload(candidate.payloadPath) === candidate.digest, "cached_payload_changed");
  return candidate;
}

// Only the builder sees writable package caches. A candidate cannot replace
// the controller, inspect its GitHub credentials, or stage itself for launch.
export async function stagePackage(config, release) {
  const { repo, repoId, cacheRoot, installHome, stateDir } = config;
  const { sha } = release;
  check(release.state === "qualified", "checks_required");
  const cached = loadCandidate(config, sha);
  if (cached) return cached;
  const records = privateDirectory(path.join(stateDir, "candidates"));
  const paths = store.resolveInstallStorePaths({ paperclipHome: installHome });
  store.assertManagedInstallStore(paths);
  const dest = store.payloadPathFor(paths, "git", sha);
  check(!fs.lstatSync(dest, { throwIfNoEntry: false }), "unverified_existing_payload");
  const job = privateJob(cacheRoot, "pc-pkg");
  try {
    const { archive, lockSha256 } = await fetchArchive(job, { repo, sha, mirror: config.mirror });
    const tools = copyBuilder(job);
    const scratchRoot = privateDirectory(path.join(job, "work"));
    const installRoot = privateDirectory(path.join(job, "installs"));
    const cache = path.join(job, "cache");
    const bin = path.join(job, "bin");
    const env = checkEnvironment(job, sha);
    const input = { sha, repo, repoId, archivePath: archive, scratchRoot, installRoot, cacheRoot: cache,
      toolDirs: [bin, ...developerTools()], sdkRoot: env.SDKROOT, deploymentTarget: env.MACOSX_DEPLOYMENT_TARGET };
    const code = 'import { prepareCandidate } from "./scripts/local-release/prepare.mjs";' +
      'console.log(JSON.stringify(await prepareCandidate(JSON.parse(process.argv[1]))));';
    const [file, args] = sandboxCommand({
      reads: [tools, archive, bin], writes: [scratchRoot, installRoot, cache, env.HOME, env.TMPDIR], build: true,
    }, process.execPath, ["--input-type=module", "-e", code, JSON.stringify(input)]);
    let result;
    try {
      const { stdout } = await execute(file, args, {
        cwd: tools, env, timeout: 90 * 60_000, maxBuffer: 2 * 1024 * 1024,
      });
      result = JSON.parse(stdout);
    } finally {
      for (const log of fs.readdirSync(scratchRoot).filter(name => /^build-[\w-]+\.jsonl$/.test(name))) {
        const source = path.join(scratchRoot, log);
        if (fs.lstatSync(source).isFile()) fs.copyFileSync(source, path.join(records, log), fs.constants.COPYFILE_EXCL);
      }
    }
    const payload = path.join(installRoot, "git", sha);
    check(result.sha === sha && result.repo === repo && result.repoId === repoId && result.lockSha256 === lockSha256
      && result.payloadPath === payload && fs.realpathSync(payload) === payload, "wrong_build_target");
    const candidate = candidateRecord(paths, { ...result, payloadPath: dest });
    const staging = fs.mkdtempSync(path.join(paths.installsRoot, ".staging-"));
    const snapshot = path.join(staging, "package");
    try {
      clonePackage(payload, snapshot);
      const stamp = payloadInfo(snapshot);
      check(stamp.sha === sha && stamp.version === candidate.version && digestPayload(snapshot) === candidate.digest,
        "staged_payload_changed");
      const gitRoot = path.dirname(dest);
      fs.mkdirSync(gitRoot, { recursive: true, mode: 0o700 });
      check(fs.realpathSync(gitRoot) === gitRoot && !fs.lstatSync(dest, { throwIfNoEntry: false }), "destination_changed");
      fs.renameSync(snapshot, dest);
      writePrivate(path.join(records, sha + ".json"), candidate);
      return candidate;
    } finally { fs.rmSync(staging, { recursive: true, force: true }); }
  } finally { fs.rmSync(job, { recursive: true, force: true }); }
}
