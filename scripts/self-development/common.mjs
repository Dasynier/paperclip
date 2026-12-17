import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { isAbsolute } from "node:path";

export const stable = "origin/local-stable";
export const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
export const sha = /^[0-9a-f]{40}$/;
export const origin = repo => `https://github.com/${repo}.git`;
export const taskRef = issue => `refs/heads/codex/${issue}`;

export class DeliveryError extends Error {}
export function requireCondition(ok, message) {
  if (!ok) throw new DeliveryError(message);
}

export function validateInputs(options) {
  requireCondition(/^[a-z\d][a-z\d-]*\/[a-z\d_][a-z\d_.-]*$/i.test(options.repo)
    && !options.repo.endsWith(".git"), "Expected a GitHub owner/repository.");
  for (const key of ["issue", "project", "company"]) {
    if (key in options) requireCondition(uuid.test(options[key]), `Invalid ${key} UUID.`);
  }
  for (const key of ["base", "head"]) {
    if (key in options) requireCondition(sha.test(options[key]), `Expected a full ${key} commit ID.`);
  }
  for (const key of ["clone", "workspace", "test-root", "bundle", "body", "evidence", "gitleaks"]) {
    if (key in options) requireCondition(isAbsolute(options[key]), `Expected absolute --${key} path.`);
  }
  if (options.head) requireCondition(options.head !== options.base, "No task commits.");
}

// Never inherit dotenv, agent, deployment, Git or database overrides. PATH must
// point to the operator's toolchain, outside the supplied repository.
export function environment(home) {
  return {
    PATH: process.env.PATH, HOME: home, CI: "true", GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1",
    COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
  };
}

// The CLI already runs inside its task sandbox. Host launchers supply a
// synchronous sandbox executor instead, including for Git and version checks.
export const localProcess = {
  run(command, args, { cwd, env, input, log }) {
    return spawnSync(command, args, {
      cwd, env, input, maxBuffer: 16 * 1024 * 1024,
      stdio: log === undefined ? ["pipe", "pipe", "pipe"] : ["ignore", log, log],
    });
  },
};

export function commands(executor) {
  requireCondition(typeof executor?.run === "function", "A sandbox executor is required.");
  function run(cwd, command, args, { env = environment(cwd), input, log, statuses = [0], label = command } = {}) {
    const result = executor.run(command, args, { cwd, env, input, log, statuses, label });
    requireCondition(!result?.error && !result?.signal && statuses.includes(result?.status), `${label} failed.`);
    return result;
  }
  function git(cwd, ...args) {
    const { stdout } = run(cwd, "git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args]);
    requireCondition(typeof stdout === "string" || Buffer.isBuffer(stdout), "Missing Git output.");
    return stdout.toString("utf8").trimEnd();
  }
  return { run, git };
}

export const { run, git } = commands(localProcess);

export function inspectCheckout(cwd, repo, git) {
  requireCondition(git(cwd, "rev-parse", "--show-toplevel") === realpathSync(cwd)
    && git(cwd, "rev-parse", "--is-shallow-repository") === "false", "Expected a complete checkout.");
  const remote = git(cwd, "remote", "get-url", "--all", "origin");
  requireCondition([origin(repo), origin(repo).slice(0, -4)].includes(remote)
    && git(cwd, "remote", "get-url", "--push", "--all", "origin") === remote, "Unexpected GitHub origin.");
  requireCondition(!git(cwd, "status", "--porcelain", "--untracked-files=normal"), "Commit or remove local changes.");
  const base = git(cwd, "rev-parse", "--verify", `refs/remotes/${stable}^{commit}`);
  requireCondition(git(cwd, "rev-parse", "--verify", stable) === base, "Unexpected stable reference.");
  return base;
}
