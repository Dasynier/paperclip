import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { DeliveryError, git, inspectCheckout, origin, requireCondition, validateInputs } from "../self-development/common.mjs";
import { checkIssue } from "../self-development/project.mjs";
import { publish } from "../self-development/publish.mjs";
import { task } from "../self-development/task.mjs";
import { validatePorts } from "../self-development/task-sandbox.mjs";
import { privateDirectory, readPrivate, repairHistory, reportTestFailure, requireFreshAttempt, writePrivate } from "./receipts.mjs";
import { protectedPortsFor, sandboxCommand } from "./sandbox.mjs";
import { checkEnvironment, privateJob } from "./verify.mjs";

export function refreshMirror(config, sha, execute = git) {
  const { mirror, repo } = config;
  validateInputs({ repo, clone: mirror, base: sha });
  const run = (...args) => execute(mirror, ...args);
  const old = inspectCheckout(mirror, repo, execute);
  requireCondition(["HEAD", "local-stable"].includes(run("rev-parse", "--abbrev-ref", "HEAD")),
    "Use the maintenance clone at local-stable.");
  const current = run("rev-parse", "HEAD");
  requireCondition(current === old || current === sha, "Unexpected maintenance checkout.");
  if (old === sha && current === sha) return;
  run("-c", "http.version=HTTP/1.1", "-c", "http.followRedirects=false", "fetch",
    "--no-tags", "--no-recurse-submodules", origin(repo), "refs/heads/local-stable");
  requireCondition(run("rev-parse", "FETCH_HEAD^{commit}") === sha, "The stable branch changed.");
  run("merge-base", "--is-ancestor", old, sha);
  run("merge", "--ff-only", "--no-edit", sha);
  run("update-ref", "refs/remotes/origin/local-stable", sha, old);
  requireCondition(inspectCheckout(mirror, repo, execute) === sha && run("rev-parse", "HEAD") === sha,
    "Maintenance checkout did not advance.");
}

// Persist reservations before the slow dependency setup. Two simultaneous
// initializations cannot both acquire the same port. The same task can retry.
export function reservePorts(config, issue, ports) {
  const blocked = protectedPortsFor(config, issue);
  const pair = validatePorts(ports);
  requireCondition(!pair.some(port => blocked.includes(port)), "Task port already reserved.");
  const dir = privateDirectory(path.join(config.stateDir, "ports"));
  const acquired = [];
  try {
    for (const port of pair) {
      const file = path.join(dir, port + ".json");
      try {
        fs.writeFileSync(file, JSON.stringify({ issue }), { mode: 0o600, flag: "wx", flush: true });
        acquired.push(file);
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
        requireCondition(readPrivate(file)?.issue === issue, "Task port already reserved.");
      }
    }
  } catch (error) {
    for (const file of acquired) fs.unlinkSync(file);
    throw error;
  }
}

export function taskEnvironment(config, options) {
  const { issue, base, workspace, repo, ports } = options;
  validateInputs({ issue, base, workspace, repo });
  if (repo !== config.repo || !config.protectedPorts?.length ||
      validatePorts(ports).some(port => config.protectedPorts.includes(port))) throw new Error("Invalid task target");
  const clone = fs.realpathSync(config.mirror);
  const gitDir = path.join(clone, ".git");
  const link = path.join(workspace, ".git");
  if (fs.realpathSync(workspace) !== workspace || !fs.lstatSync(link).isFile() || !fs.lstatSync(gitDir).isDirectory()) {
    throw new Error("Unrecognized worktree");
  }
  const gitFile = fs.readFileSync(link, "utf8").trim();
  const pointer = gitFile.slice("gitdir: ".length);
  if (!gitFile.startsWith("gitdir: ") || path.dirname(pointer) !== path.join(gitDir, "worktrees") ||
      fs.realpathSync(pointer) !== pointer || fs.readFileSync(path.join(pointer, "gitdir"), "utf8").trim() !== link) {
    throw new Error("Task belongs to another clone");
  }
  const records = privateDirectory(path.join(config.stateDir, "workspaces"));
  const file = path.join(records, issue + ".json");
  const old = readPrivate(file);
  if (old && (old.workspace !== workspace || old.base !== base || old.repo !== repo ||
      old.ports.server !== ports.server || old.ports.database !== ports.database)) {
    throw new Error("Task binding changed");
  }
  reservePorts(config, issue, ports);
  const job = old ? privateDirectory(old.job) : privateJob(config.cacheRoot, "pc-task");
  const testRoot = privateDirectory(path.join(job, "instance"));
  const home = privateDirectory(path.join(testRoot, "home", issue));
  const data = privateDirectory(path.join(testRoot, "paperclip"));
  const out = privateDirectory(path.join(job, "out"));
  if (!old) writePrivate(file, { job, base, repo, ports, workspace });
  const defaults = checkEnvironment(job, options.head ?? base);
  const run = (command, args, { cwd, env, log, input }) => {
    if (cwd !== workspace || !["git", "pnpm", process.execPath].includes(command)) throw new Error("Unexpected task command");
    const build = command === process.execPath && args[0] === "scripts/agent-preflight.mjs";
    if (build && config.skipRustDebug === true) args = [...args, "--skip-rust-debug"];
    const git = command === "git";
    const writes = git ? [out] : [workspace, home, data, path.join(job, "cache"), path.join(job, "tmp")];
    const [file, argv] = sandboxCommand({
      writes, reads: [gitDir, workspace, path.join(job, "bin")], protectedPorts: protectedPortsFor(config, issue),
      build, test: !build && !git,
    }, command, args);
    const result = spawnSync(file, argv, {
      cwd, input, env: { ...env, ...defaults, HOME: home, GIT_OPTIONAL_LOCKS: "0" },
      stdio: log === undefined ? "pipe" : ["ignore", log, log], timeout: 90 * 60_000, maxBuffer: 16 * 1024 * 1024,
    });
    return result;
  };
  return { root: testRoot, out, run, ports };
}

export function verifyTask(config, command, options) {
  const executor = taskEnvironment(config, options);
  const bundle = command === "verify" ? path.join(fs.mkdtempSync(path.join(executor.out, "run-")), "task.bundle") : undefined;
  const input = { ...options, "test-root": executor.root };
  if (bundle) input.bundle = bundle;
  if (input.head === undefined) delete input.head;
  const result = task(command, input, executor);
  if (command !== "verify" || !result.head) return result;
  const folder = privateDirectory(path.join(config.stateDir, "verified"));
  const evidence = path.join(folder, options.issue + "-" + result.head + ".json");
  writePrivate(evidence, { ...result, bundle });
  return { ...result, evidence, bundle };
}

export async function verifyForDelivery(config, options, api, verify = verifyTask) {
  const { issue, head } = options;
  validateInputs(options);
  const scope = { ...options, repo: config.repo, company: config.companyId, project: config.projectId, clone: config.mirror };
  const eligible = () => checkIssue((route, data, method) => api(route, method, data), scope);
  await eligible();
  await reportTestFailure(config, issue, head, api);
  requireFreshAttempt(repairHistory(config, issue), head);
  try {
    return verify(config, "verify", options);
  } catch (error) {
    if (!(error instanceof DeliveryError) ||
        !/^(Affected verification|Focused (Node|Vitest) test) failed\.$/.test(error.message)) throw error;
    await eligible();
    await reportTestFailure(config, issue, head, api, error.message.startsWith("Focused") ? "focused" : "affected");
    throw new Error("verification_failed");
  }
}

export async function publishTask(config, { issue, base, head, slug, title, body }, { api, onPullRequest }) {
  const { repo, repoId, stateDir, gitleaks, mirror: clone } = config;
  validateInputs({ repo, issue, base, head, body, clone, gitleaks });
  requireFreshAttempt(repairHistory(config, issue), head);
  const evidence = path.join(stateDir, "verified", issue + "-" + head + ".json");
  const checked = readPrivate(evidence);
  const task = readPrivate(path.join(stateDir, "workspaces", issue + ".json"));
  requireCondition(task?.repo === repo && task.base === base && checked?.head === head &&
    checked.base === base && checked.issue === issue && checked.repo === repo &&
    typeof checked.bundle === "string" && fs.realpathSync(checked.bundle) === checked.bundle &&
    path.dirname(path.dirname(checked.bundle)) === path.join(task.job, "out"), "No matching verification bundle.");
  const client = async (route, data, method) => {
    requireCondition(!fs.lstatSync(path.join(stateDir, "disabled"), { throwIfNoEntry: false }), "Controller disabled.");
    return api(route, method ?? (data ? "POST" : "GET"), data);
  };
  return publish({ issue, base, head, slug, title, body, repo, repoId, clone, gitleaks, evidence,
    bundle: checked.bundle, company: config.companyId, project: config.projectId }, { onPullRequest, client });
}
