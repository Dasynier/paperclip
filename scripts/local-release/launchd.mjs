import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual, promisify } from "node:util";

const launchctl = "/bin/launchctl";
const ps = "/bin/ps";
const exec = promisify(execFile);
// service-environment may cd into a Git checkout. Run this fixed program
// *after* it. Only positional arguments carry operator-provided paths.
const neutralCommand = "unset CDPATH GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_INDEX_FILE "
  + "GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_CONFIG_PARAMETERS GIT_CONFIG_COUNT "
  + 'PAPERCLIP_BUILD_COMMIT PAPERCLIP_BUILD_VERSION && cd "$1" && shift && exec "$@"';

function requireState(ok, reason) {
  if (!ok) throw new Error(reason);
}

function absolute(file) {
  requireState(typeof file === "string" && !/[\x00-\x1f\x7f]/.test(file) && path.isAbsolute(file)
    && file === path.resolve(file), "invalid_launchd_path");
}

function regular(file) {
  const stat = fs.lstatSync(file, { bigint: true });
  requireState(stat.isFile() && stat.nlink === 1n && fs.realpathSync(file) === file, "unsafe_launchd_file");
  return stat;
}

function executable(file) {
  const stat = regular(file);
  requireState((stat.mode & 0o111n) && !(stat.mode & 0o022n), "unsafe_launchd_executable");
  return [stat.dev, stat.ino, stat.size, stat.ctimeNs];
}

function checkPaths(config) {
  const { serviceEnvironment, shim, configPath, databaseDir, cwd, installHome, serviceLog, serviceErr } = config;
  for (const file of [serviceEnvironment, shim, configPath, databaseDir, cwd, installHome, serviceLog, serviceErr]) {
    absolute(file);
  }
  for (const dir of [databaseDir, cwd, installHome, path.dirname(serviceLog), path.dirname(serviceErr)]) {
    requireState(fs.lstatSync(dir).isDirectory() && fs.realpathSync(dir) === dir, "unsafe_launchd_directory");
  }
  regular(configPath);
  const cli = path.join(installHome, "cli");
  for (const target of [serviceEnvironment, shim, cwd, configPath, serviceLog, serviceErr]) {
    requireState(!target.startsWith(path.join(cli, "installs") + path.sep)
      && !target.startsWith(path.join(cli, "current") + path.sep), "launchd_path_inside_payload");
  }
  const protectedFiles = [shim, serviceEnvironment, configPath, path.join(cli, "install.json"),
    path.join(path.dirname(configPath), "hot-restart-intent.json")];
  for (const log of [serviceLog, serviceErr]) {
    requireState(!protectedFiles.includes(log) && ![databaseDir, cwd].some(dir => log.startsWith(dir + path.sep)),
      "unsafe_launchd_log");
    if (fs.lstatSync(log, { throwIfNoEntry: false })) regular(log);
  }
  requireState(path.basename(configPath) === "config.json"
    && databaseDir.startsWith(path.dirname(configPath) + path.sep), "unexpected_database_directory");
  requireState(!fs.readdirSync(cwd).length, "nonempty_launch_cwd");
  for (let dir = cwd; ; dir = path.dirname(dir)) {
    requireState(!fs.lstatSync(path.join(dir, ".git"), { throwIfNoEntry: false }), "git_launch_cwd");
    if (path.dirname(dir) === dir) break;
  }
  return [executable(serviceEnvironment), executable(shim)];
}

// Read only exact, top-level fields. The environment and nested dictionaries
// may also contain strings resembling a path, a PID, or an argument list.
function parseJob(text, target, config, original, neutral) {
  const lines = text.trimEnd().split("\n");
  requireState(lines.shift() === target + " = {" && lines.pop() === "}", "wrong_launchd_domain");
  function field(name, optional = false) {
    const prefix = "\t" + name + " = ";
    const matches = lines.filter(line => line.startsWith(prefix));
    if (optional && !matches.length) return null;
    requireState(matches.length === 1, "ambiguous_launchd_job");
    return matches[0].slice(prefix.length);
  }
  requireState(field("program") === config.serviceEnvironment && field("stdout path") === config.serviceLog
    && field("stderr path") === config.serviceErr && field("arguments") === "{", "wrong_launchd_job");
  const start = lines.indexOf("\targuments = {") + 1;
  const end = lines.indexOf("\t}", start);
  requireState(end > start, "missing_launchd_arguments");
  const args = lines.slice(start, end);
  const matches = expected => isDeepStrictEqual(args, expected.map(arg => "\t\t" + arg));
  const kind = matches(original) ? "original" : matches(neutral) ? "neutral" : null;
  requireState(kind, "wrong_launchd_arguments");
  const pid = field("pid", true);
  const state = field("state");
  if (pid === null) return { kind, state, pid: null };
  requireState(/^[1-9]\d*$/.test(pid) && Number.isSafeInteger(Number(pid)), "invalid_launchd_pid");
  return { kind, state, pid: Number(pid) };
}

/**
 * Bind one explicitly configured, submitted job in this user's GUI domain.
 * The caller must hold the instance and installation locks. run(file, args,
 * options) follows execFile's stdout/stderr and numeric exit-code contract.
 */
export function createLaunchdSupervisor(config, {
  run = exec, now = () => performance.now(), sleep = delay, getuid = () => process.getuid(),
} = {}) {
  config = Object.freeze({ ...config });
  const { uid, label, serviceEnvironment, shim, configPath, serviceLog, serviceErr,
    cwd, installHome, databaseDir, originalPayloadPath, neutralCwdOnRollback = false,
    stopTimeoutMs = 35_000, startTimeoutMs = 10_000 } = config;
  requireState(run !== exec || process.platform === "darwin", "launchd_requires_macos");
  requireState(Number.isSafeInteger(uid) && uid > 0 && uid === getuid()
    && typeof label === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(label), "invalid_launchd_identity");
  requireState(typeof neutralCwdOnRollback === "boolean"
    && [stopTimeoutMs, startTimeoutMs].every(ms => Number.isSafeInteger(ms) && ms > 0), "invalid_launchd_options");
  const pins = checkPaths(config);
  const cli = path.join(installHome, "cli");
  const installs = path.join(cli, "installs");
  absolute(originalPayloadPath);
  requireState(path.dirname(originalPayloadPath) === path.join(installs, "npm"), "invalid_original_payload");
  const target = "gui/" + uid + "/" + label;
  const tail = [shim, "run", "--config", configPath];
  const original = [serviceEnvironment, ...tail];
  const neutral = [serviceEnvironment, "/bin/sh", "-c", neutralCommand, "paperclip-release", cwd, ...tail];
  const intentFile = path.join(path.dirname(configPath), "hot-restart-intent.json");
  const pgFile = path.join(databaseDir, "postmaster.pid");
  let observed;
  let retiringDatabase;
  let submittedKind;

  async function command(tool, args, timeout = 4_000) {
    const options = {
      timeout, maxBuffer: 1024 * 1024, encoding: "utf8",
      env: { PATH: "/usr/bin:/bin", LC_ALL: "C", TZ: "UTC" },
    };
    let result;
    try {
      result = await run(tool, args, options);
    } catch (error) {
      // Do not propagate raw service definitions, environment or command output.
      requireState(Number.isInteger(error.code) && !error.signal, "launchd_command_failed");
      result = error;
    }
    const { code = 0, stdout = "", stderr = "" } = result;
    if (code === 0) return stdout;
    if (tool === ps && code === 1 && !stdout.trim() && !stderr.trim()) return null;
    const absent = 'Could not find service "' + label + '" in domain for user gui: ' + uid;
    if (args[0] === "print" && code === 113 && !stdout.trim()
      && [absent, "Bad request.\n" + absent].includes(stderr.trim())) return null;
    throw new Error("launchd_command_failed");
  }

  async function domain() {
    // submit implicitly uses the caller's bootstrap domain.
    requireState((await command(launchctl, ["manageruid"])).trim() === String(uid)
      && (await command(launchctl, ["managername"])).trim() === "Aqua", "wrong_launchd_domain");
    requireState(isDeepStrictEqual(checkPaths(config), pins), "launchd_executable_changed");
  }

  async function job() {
    const text = await command(launchctl, ["print", target]);
    if (text === null) return null;
    const result = parseJob(text, target, config, original, neutral);
    requireState(!submittedKind || result.kind === submittedKind, "wrong_submitted_job");
    return result;
  }

  async function identity(pid) {
    const text = await command(ps, ["-p", String(pid), "-o", "pid=", "-o", "uid=", "-o", "lstart="]);
    if (text === null) return null;
    const columns = text.trim().match(/^(\d+)\s+(\d+)\s+([A-Za-z]{3} [A-Za-z]{3} +\d{1,2} \d\d:\d\d:\d\d \d{4})$/);
    requireState(columns && Number(columns[1]) === pid && Number(columns[2]) === uid, "wrong_process_owner");
    const start = Date.parse(columns[3] + " GMT");
    requireState(Number.isFinite(start), "invalid_process_start");
    return { pid, osStartedAt: new Date(start).toISOString() };
  }

  function intent() {
    regular(intentFile);
    const data = JSON.parse(fs.readFileSync(intentFile, "utf8"));
    requireState(data.version === 1 && Number.isSafeInteger(data.previousServerPid)
      && data.previousServerPid > 0, "invalid_restart_intent");
    return data;
  }

  async function gone() {
    if (fs.lstatSync(pgFile, { throwIfNoEntry: false })) return false;
    const pid = observed?.pid ?? (fs.existsSync(intentFile) ? intent().previousServerPid : null);
    if (pid && await identity(pid)) return false;
    if (retiringDatabase && await identity(retiringDatabase.pid)) return false;
    return true;
  }

  async function status() {
    const current = await job();
    if (!current) {
      requireState(await gone(), "unconfirmed_launchd_exit");
      return null;
    }
    requireState(current.state === "running" && current.pid, "launchd_job_not_running");
    const server = await identity(current.pid);
    requireState(server, "launchd_pid_missing");
    const next = { ...server, kind: current.kind };
    requireState(!observed || isDeepStrictEqual(next, observed), "launchd_identity_changed");
    observed = next;
    return server;
  }

  async function stop({ pid, startedAt }) {
    await domain();
    regular(pgFile);
    const [pgPid, data] = fs.readFileSync(pgFile, "utf8").split("\n");
    requireState(/^[1-9]\d*$/.test(pgPid) && Number.isSafeInteger(Number(pgPid))
      && Number(pgPid) !== pid && data === databaseDir, "wrong_postmaster");
    const pg = await identity(Number(pgPid));
    const server = await status();
    const pending = intent();
    requireState(pg && server?.pid === pid && pending.previousServerPid === pid
      && pending.previousServerIdentity === startedAt && pending.previousServerStartedAt === server.osStartedAt
      && Date.parse(startedAt) >= Date.parse(server.osStartedAt) && !pending.shutdownSnapshot, "wrong_restart_target");
    retiringDatabase = pg;
    const deadline = now() + stopTimeoutMs;
    await command(launchctl, ["bootout", target], stopTimeoutMs);
    for (;;) {
      const current = await job();
      if (!current && await gone()) {
        observed = retiringDatabase = submittedKind = undefined;
        return;
      }
      requireState(!current || (current.kind === observed.kind && (!current.pid || current.pid === pid)),
        "launchd_identity_changed");
      requireState(now() < deadline, "launchd_stop_timeout");
      await sleep(100);
    }
  }

  async function start({ payloadPath, rollback }) {
    await domain();
    absolute(payloadPath);
    const source = path.dirname(payloadPath);
    const isOriginal = payloadPath === originalPayloadPath;
    const isGit = source === path.join(installs, "git") && /^[0-9a-f]{40}$/.test(path.basename(payloadPath));
    requireState(typeof rollback === "boolean" && (isOriginal ? rollback : isGit)
      && fs.lstatSync(payloadPath).isDirectory() && fs.realpathSync(payloadPath) === payloadPath,
      "unexpected_launch_payload");
    requireState(await status() === null, "launchd_job_present");
    const current = path.join(cli, "current");
    const manifest = path.join(cli, "install.json");
    regular(manifest);
    requireState(fs.lstatSync(current).isSymbolicLink() && fs.realpathSync(current) === payloadPath
      && JSON.parse(fs.readFileSync(manifest, "utf8")).payloadPath === payloadPath, "launch_payload_changed");
    const pending = intent();
    requireState(Array.isArray(pending.shutdownSnapshot?.activeRuns)
      && pending.shutdownSnapshot.activeRuns.length === 0, "missing_shutdown_snapshot");
    const useOriginal = isOriginal && !neutralCwdOnRollback;
    observed = undefined;
    submittedKind = useOriginal ? "original" : "neutral";
    await command(launchctl, ["submit", "-l", label, "-o", serviceLog, "-e", serviceErr, "--",
      ...(useOriginal ? original : neutral)]);
    const deadline = now() + startTimeoutMs;
    for (;;) {
      const currentJob = await job();
      if (currentJob?.state === "running" && currentJob.pid) {
        const server = await status();
        requireState(server && server.pid !== pending.previousServerPid, "wrong_replacement_pid");
        return;
      }
      requireState(now() < deadline, "launchd_start_timeout");
      await sleep(100);
    }
  }

  return { status, stop, start };
}
