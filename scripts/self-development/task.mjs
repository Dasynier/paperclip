import { createHash } from "node:crypto";
import { closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { parseEnv } from "node:util";
import { commands, environment, inspectCheckout, localProcess, requireCondition, stable, taskRef, validateInputs } from "./common.mjs";
import { provisionEmptyInstance, validatePorts } from "./task-sandbox.mjs";

function inspectTask(options, git) {
  const { workspace, repo, issue, base, head } = options;
  requireCondition(lstatSync(join(workspace, ".git")).isFile(), "Use a linked task worktree.");
  requireCondition(inspectCheckout(workspace, repo, git) === base, "Stable base changed.");
  requireCondition(git(workspace, "symbolic-ref", "HEAD") === taskRef(issue), "Wrong issue branch.");
  requireCondition(!head || git(workspace, "rev-parse", "HEAD") === head, "Task commit changed.");
  git(workspace, "merge-base", "--is-ancestor", base, "HEAD");
}

function instance(options, ports) {
  const { issue, workspace } = options;
  const root = realpathSync(options["test-root"]);
  const stat = lstatSync(root);
  requireCondition(stat.isDirectory() && !(stat.mode & 0o077) && stat.uid === process.getuid()
    && root !== workspace && !root.startsWith(workspace + sep), "Use a private test root outside the checkout.");
  const home = join(root, "home", issue);
  const testHome = join(root, "paperclip");
  const config = join(workspace, ".paperclip", "config.json");
  const env = { ...environment(home), PAPERCLIP_HOME: testHome, PAPERCLIP_INSTANCE_ID: issue, PAPERCLIP_TELEMETRY_ENABLED: "false" };
  const binding = ports ? join(root, `${issue}.binding.json`) : join(home, "binding.json");
  return { config, env, home, testHome, binding, ports };
}

function readInstance(options, paths) {
  const { config, testHome } = paths;
  const { issue, workspace, repo, base } = options;
  const instance = join(testHome, "instances", issue);
  const read = name => {
    const file = join(dirname(config), name);
    requireCondition(realpathSync(file) === file && lstatSync(file).isFile(), "Invalid local instance file.");
    return readFileSync(file, "utf8");
  };
  const data = read("config.json");
  const dotenv = read(".env");
  const { database, storage, secrets, server } = JSON.parse(data);
  const env = parseEnv(dotenv);
  const ports = [server.port, database.embeddedPostgresPort];
  requireCondition(!paths.ports || paths.ports.every((port, i) => port === ports[i]), "Reserved ports changed.");
  requireCondition(read("seed-empty").length > 0
    && !["seed-pending", "seed-complete", "seed-manifest.json"].some(name => existsSync(join(dirname(config), name)))
    && env.PAPERCLIP_INSTANCE_ID === issue && env.PAPERCLIP_HOME === testHome && env.PAPERCLIP_CONFIG === config
    && !env.DATABASE_URL && !env.DATABASE_MIGRATION_URL
    && database.mode === "embedded-postgres" && database.embeddedPostgresDataDir === join(instance, "db")
    && storage.provider === "local_disk" && storage.localDisk.baseDir === join(instance, "data/storage")
    && secrets.provider === "local_encrypted" && secrets.localEncrypted.keyFilePath === join(instance, "secrets/master.key")
    && server.host === "127.0.0.1" && ports[0] !== ports[1] && ports.every(p => Number.isInteger(p) && p > 0 && p <= 65535),
  "Expected an isolated, explicitly empty instance.");
  const digest = createHash("sha256").update(data).update(dotenv).digest("hex");
  return { issue, workspace, repo, base, digest, ports };
}

function validateBinding(options, paths) {
  const binding = readInstance(options, paths);
  requireCondition(lstatSync(paths.binding).isFile() && readFileSync(paths.binding, "utf8") === JSON.stringify(binding),
    "Task or instance binding changed.");
  return binding.ports;
}

export function validTest(path) {
  return typeof path === "string" && /^[\w@][\w@./-]*\.test\.(?:mjs|tsx?)$/.test(path) && !path.includes("..");
}

// task(command, options, { run, ports: { server, database } }). The host
// keeps the binding outside the sandbox's writable home and captures stdout.
export function task(command, options, executor) {
  const { git, run } = commands(executor);
  const ports = executor === localProcess ? null : validatePorts(executor.ports);
  validateInputs(options);
  const { issue, base, repo, head, bundle, test = [] } = options;
  requireCondition(issue && base && (command === "init" || (command === "verify" && head && bundle && Array.isArray(test))),
    "Missing task inputs.");
  const workspace = realpathSync(options.workspace);
  options = { ...options, workspace };
  inspectTask(options, git);
  const paths = instance(options, ports);
  const { config, home, testHome, env, binding } = paths;
  requireCondition(![".env", ".env.local", ".env.test", ".env.test.local"].some(file => existsSync(join(workspace, file))),
    "Remove inherited environment files.");
  for (const dir of [dirname(home), home, testHome, join(testHome, "instances")]) {
    if (!lstatSync(dir, { throwIfNoEntry: false })) mkdirSync(dir, { mode: 0o700 });
    requireCondition(lstatSync(dir).isDirectory(), "Unexpected test directory link.");
  }
  const fresh = command === "init" && !existsSync(binding);
  const pending = binding + ".pending";
  const retry = fresh && ports && existsSync(pending);
  if (fresh) {
    requireCondition(git(workspace, "rev-parse", "HEAD") === base, "Initialize at the task base.");
    if (retry) validateBinding(options, { ...paths, binding: pending });
    else requireCondition(!lstatSync(dirname(config), { throwIfNoEntry: false })
      && !existsSync(join(testHome, "instances", issue)), "Start with a fresh task checkout at the base.");
  } else {
    validateBinding(options, paths);
  }
  requireCondition(process.versions.node === readFileSync(new URL(".node-version", import.meta.url), "utf8").trim()
    && run(workspace, "pnpm", ["--version"], { env }).stdout.toString().trim() === "9.15.4", "Use Node 24.24.0 and pnpm 9.15.4.");
  const log = openSync(join(mkdtempSync(join(home, "run-")), "checks.log"), "wx", 0o600);
  const execute = (command, args, label, statuses) => run(workspace, command, args, { env, log, label, statuses }).status;
  try {
    if (command === "init") {
      if (fresh) {
        if (ports) {
          if (!retry) {
            provisionEmptyInstance(paths, issue, executor.ports);
            writeFileSync(pending, JSON.stringify(readInstance(options, paths)), { flag: "wx", mode: 0o600 });
          }
          env.PAPERCLIP_CONFIG = config;
        }
        execute(process.execPath, ["scripts/agent-preflight.mjs"], "Preflight");
        if (ports) {
          validateBinding(options, { ...paths, binding: pending });
          renameSync(pending, binding);
        } else {
          const emptySource = mkdtempSync(join(home, "empty-"));
          execute("pnpm", ["paperclipai", "worktree", "init", "--empty", "--instance", issue, "--home", testHome,
            "--from-data-dir", emptySource], "Empty instance setup");
          writeFileSync(binding, JSON.stringify(readInstance(options, paths)), { flag: "wx", mode: 0o600 });
        }
      }
      return { base, ports: validateBinding(options, paths), reused: !fresh };
    }
    requireCondition(!existsSync(bundle) && !realpathSync(dirname(bundle)).startsWith(workspace + sep)
      && realpathSync(dirname(bundle)) !== workspace, "Use a fresh bundle path outside the checkout.");
    env.PAPERCLIP_CONFIG = config;
    const exit = execute("pnpm", ["verify", "--base", stable, "--no-cache"], "Affected verification", [0, 2]);
    if (exit === 2 && !test.length) return { exit, required: "Focused tests and broad CI required." };
    for (const file of test) {
      requireCondition(validTest(file) && realpathSync(join(workspace, file)) === join(workspace, file), "Invalid focused test.");
      git(workspace, "ls-files", "--error-unmatch", "--", file);
      if (file.endsWith(".mjs")) execute(process.execPath, ["--test", file], "Focused Node test");
      else execute("pnpm", ["exec", "vitest", "run", file], "Focused Vitest test");
    }
    inspectTask(options, git);
    validateBinding(options, paths);
    git(workspace, "bundle", "create", bundle, taskRef(issue), `^${base}`);
    requireCondition(git(workspace, "bundle", "list-heads", bundle) === `${head} ${taskRef(issue)}`, "Bundle commit changed.");
    return { issue, repo, base, head, exit, focused: test, ci: "required" };
  } finally {
    closeSync(log);
  }
}
