import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

// Resolve from the separately installed controller, never from either payload.
const { tsImport } = createRequire(new URL("../../server/package.json", import.meta.url))("tsx/esm/api");
export const store = await tsImport("../../cli/src/install-store.ts", import.meta.url);

export class ReleaseError extends Error {
  constructor(reason, status = "failed") {
    super(reason);
    this.status = status;
  }
}

export function check(ok, reason, status) {
  if (!ok) throw new ReleaseError(reason, status);
}

export function readJson(file) {
  check(fs.lstatSync(file).isFile(), "unsafe_file");
  const contents = fs.readFileSync(file, "utf8");
  try {
    return JSON.parse(contents);
  } catch {
    // Parser diagnostics can contain pieces of a secret config or run record.
    throw new ReleaseError("invalid_json", "manual");
  }
}

export function optionalJson(file) {
  try {
    return readJson(file);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

export function syncPath(file) {
  const fd = fs.openSync(file, "r");
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

export function writeJson(file, value) {
  const tmp = file + "." + randomUUID();
  try {
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600, flag: "wx", flush: true });
    fs.renameSync(tmp, file);
    syncPath(path.dirname(file));
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export function privateDirectory(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  check(stat.isDirectory() && stat.uid === process.getuid() && !(stat.mode & 0o077), "unsafe_directory");
}

export function inside(parent, child) {
  const rel = path.relative(parent, child);
  return rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}

function pathsFor(opts) {
  const { installHome, instanceHome, instanceId, configPath, stateDir, baseUrl } = opts;
  check([installHome, instanceHome, configPath, stateDir].every(p => typeof p === "string" && path.isAbsolute(p))
    && typeof instanceId === "string" && /^[a-zA-Z0-9_-]+$/.test(instanceId), "invalid_paths");
  const paths = store.resolveInstallStorePaths({ paperclipHome: installHome });
  const root = path.join(instanceHome, "instances", instanceId);
  const url = new URL(baseUrl);
  check(url.origin === baseUrl && url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname),
    "invalid_api_origin");
  check(configPath === path.join(root, "config.json") && fs.lstatSync(root).isDirectory()
    && fs.lstatSync(path.dirname(root)).isDirectory() && fs.lstatSync(paths.cliRoot).isDirectory()
    && fs.lstatSync(configPath).isFile() && fs.lstatSync(paths.installsRoot).isDirectory(), "invalid_instance");
  const realRoot = fs.realpathSync(root);
  const realCli = fs.realpathSync(paths.cliRoot);
  privateDirectory(stateDir);
  const state = fs.realpathSync(stateDir);
  check(!inside(realCli, state) && !inside(realRoot, state) && !inside(realCli, realRoot), "overlapping_paths");
  return { paths, root, binding: { instanceId, baseUrl, root: realRoot, cli: realCli } };
}

export function withReleaseLocks(opts, fn) {
  const { paths, root, binding } = pathsFor(opts);
  const restart = { lockPath: path.join(root, "hot-restart.lock") };
  // The service command uses the same pid:timestamp:nonce protocol. Bind
  // explicitly to this instance instead of changing the controller's own HOME.
  const lock = (target, cb) => store.withInstallStoreLock(cb, target, { initialize: false });
  return lock(paths, () => lock(restart, async () => {
    const file = path.join(opts.stateDir, "release.json");
    const journal = fs.lstatSync(file, { throwIfNoEntry: false }) ? readJson(file)
      : { version: 1, binding, receipts: [], active: null };
    check(journal?.version === 1 && Array.isArray(journal.receipts)
      && isDeepStrictEqual(binding, journal.binding), "journal_mismatch", "manual");
    const save = () => writeJson(file, journal);
    const checkpoint = (phase, patch) => {
      Object.assign(journal.active, patch, { phase });
      save();
      opts.onPhase?.(phase);
    };
    return fn({ ...opts, paths, root, journal, checkpoint, save });
  }));
}

export function payloadInfo(payloadPath) {
  const modules = path.join(payloadPath, "node_modules");
  const stamp = readJson(path.join(modules, "@paperclipai/server/dist/build-info.json"));
  const { version } = readJson(path.join(modules, "paperclipai/package.json"));
  check(typeof stamp.commit === "string" && /^[a-f0-9]{40}$/.test(stamp.commit)
    && typeof version === "string" && version.length, "invalid_build_info");
  return { sha: stamp.commit, version };
}

export function candidateRecord(paths, input) {
  const { repo, repoId, sha, digest, version, lockSha256 } = input;
  check(typeof repo === "string" && /^[\w-]+\/[\w.-]+$/.test(repo) && ![".", ".."].includes(repo.split("/")[1])
    && ["string", "number"].includes(typeof repoId) && /^[1-9]\d*$/.test(String(repoId))
    && Number.isSafeInteger(Number(repoId)) && typeof sha === "string" && /^[a-f0-9]{40}$/.test(sha)
    && [digest, lockSha256].every(v => typeof v === "string" && /^[a-f0-9]{64}$/.test(v))
    && typeof version === "string" && version.length, "invalid_candidate");
  // Preparation canonicalizes /var, /tmp and other OS aliases. The managed
  // store expects the path to also be lexically inside its configured root.
  const payloadPath = store.payloadPathFor(paths, "git", sha);
  check(input.payloadPath === payloadPath
    || input.payloadPath === path.join(fs.realpathSync(paths.installsRoot), "git", sha), "invalid_candidate");
  return { repo, repoId, sha, payloadPath, digest, version, lockSha256 };
}

function verifyLocation(paths, payloadPath) {
  const real = fs.realpathSync(payloadPath);
  const installs = fs.realpathSync(paths.installsRoot);
  check(inside(installs, real) && real === path.resolve(installs, path.relative(paths.installsRoot, payloadPath))
    && real !== installs && fs.lstatSync(payloadPath).isDirectory(), "unsafe_payload", "manual");
  // The digest is relocatable. Protect the directory entry and every parent
  // within the install store independently of the files inside the package.
  for (const dir of [paths.cliRoot, paths.installsRoot, path.dirname(payloadPath), payloadPath]) {
    const stat = fs.lstatSync(dir);
    check(stat.isDirectory() && stat.uid === process.getuid() && !(stat.mode & 0o022),
      "unsafe_payload_permissions", "manual");
  }
}

export async function verifyPayload(ctx, record) {
  const { payloadPath, digest, sha, version } = record;
  verifyLocation(ctx.paths, payloadPath);
  check(await ctx.digestPayload(payloadPath) === digest, "payload_digest_mismatch", "manual");
  const info = payloadInfo(payloadPath);
  check(info.sha === sha && info.version === version, "payload_stamp_mismatch", "manual");
}

export async function verifyPair(ctx, current, candidate) {
  const results = await Promise.allSettled([verifyPayload(ctx, current), verifyPayload(ctx, candidate)]);
  for (const result of results) if (result.status === "rejected") throw result.reason;
}

export function observeInstall(paths, previous, next) {
  check(fs.lstatSync(paths.currentPath).isSymbolicLink() && fs.lstatSync(paths.manifestPath).isFile(),
    "unmanaged_install", "manual");
  const manifest = store.assertManagedInstallStore(paths);
  verifyLocation(paths, manifest.payloadPath);
  const target = fs.realpathSync(paths.currentPath);
  function identify(matches) {
    if (matches(previous)) return "previous";
    if (next && matches(next)) return "next";
    throw new ReleaseError("install_changed", "manual");
  }
  return {
    link: identify(record => fs.realpathSync(record.payloadPath) === target),
    manifest: identify(record => isDeepStrictEqual(record, manifest)),
  };
}

export function assertInstall(ctx, which) {
  const { previous, next } = ctx.journal.active;
  const state = observeInstall(ctx.paths, previous, next);
  check(state.link === which && state.manifest === which, "install_changed", "manual");
}

export function switchInstall(ctx, rollback) {
  const { previous, next } = ctx.journal.active;
  const target = rollback ? previous : next;
  const to = rollback ? "previous" : "next";
  const { link, manifest } = observeInstall(ctx.paths, previous, next);
  verifyLocation(ctx.paths, target.payloadPath);
  if (link !== to) {
    store.flipCurrentAtomic(target.payloadPath, ctx.paths);
    syncPath(ctx.paths.cliRoot);
  }
  ctx.checkpoint(rollback ? "previous_linked" : "linked");
  if (manifest !== to) {
    store.writeInstallManifestAtomic(target, ctx.paths);
    syncPath(ctx.paths.manifestPath);
    syncPath(ctx.paths.cliRoot);
  }
  assertInstall(ctx, to);
}
