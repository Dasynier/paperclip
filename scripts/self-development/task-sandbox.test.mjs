import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseEnv } from "node:util";
import { git, origin, run } from "./common.mjs";
import { checkIssue, setupProject } from "./project.mjs";
import { task } from "./task.mjs";

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "task-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const clone = join(root, "clone"), workspace = join(root, "work"), repo = "example/paperclip";
  const issue = randomUUID(), bundle = join(root, "task.bundle");
  const file = "example.test.mjs";
  mkdirSync(clone);
  git(clone, "init", "--initial-branch=local-stable", "--template=");
  git(clone, "remote", "add", "origin", origin(repo));
  writeFileSync(join(clone, ".gitignore"), ".paperclip/\n");
  function commit(cwd) {
    git(cwd, "add", "--", ".");
    git(cwd, "-c", "user.name=Developer", "-c", "user.email=developer@example.invalid", "commit", "-m", "fixture");
    return git(cwd, "rev-parse", "HEAD");
  }
  const base = commit(clone);
  git(clone, "update-ref", "refs/remotes/origin/local-stable", base);
  git(clone, "worktree", "add", "--quiet", "-b", "codex/" + issue, workspace, base);
  const calls = [];
  const adapter = {
    ports: { server: 43101, database: 54331 },
    run(command, args, options) {
      const { cwd, env } = options;
      assert.equal(env.DATABASE_URL ?? env.GH_TOKEN ?? env.PAPERCLIP_API_KEY, undefined);
      calls.push([command, ...args]);
      if (command === "git") return run(cwd, command, args, options);
      assert.equal(cwd, workspace);
      assert.equal(env.HOME, join(root, "home", issue));
      if (command === "pnpm" && args[0] === "--version") return { status: 0, stdout: "9.15.4\n" };
      assert.ok(Number.isInteger(options.log));
      if (command === "pnpm" && args[0] === "verify") return { status: 2 };
      assert.equal(command, process.execPath);
      assert.deepEqual(args, args[0] === "--test" ? ["--test", file] : ["scripts/agent-preflight.mjs"]);
      return { status: 0 };
    },
  };
  const init = { repo, workspace, issue, base, "test-root": root };
  return { init, adapter, calls, clone, bundle, file, commit };
}

test("retrying failed preflight preserves isolated credentials and requires a successful run", t => {
  const { init, adapter, file, commit, bundle } = fixture(t);
  const { workspace } = init;
  const run = adapter.run;
  let attempts = 0;
  adapter.run = (command, args, options) => {
    if (args[0] === "scripts/agent-preflight.mjs" && attempts++ === 0) return { status: 1 };
    return run(command, args, options);
  };
  assert.throws(() => task("init", init, adapter), /Preflight failed/);
  const read = () => readFileSync(join(workspace, ".paperclip", ".env"), "utf8");
  const before = read();
  writeFileSync(join(workspace, file), "export {};");
  const head = commit(workspace);
  assert.throws(() => task("verify", { ...init, head, bundle, test: [file] }, adapter), /binding|ENOENT/);
  git(workspace, "reset", "--hard", init.base);
  task("init", init, adapter);
  assert.equal(read(), before);
  assert.equal(attempts, 2);
});

test("operator-reserved ports initialize a task with fresh signing keys without host discovery", t => {
  const { init, adapter, calls, file, commit, bundle } = fixture(t);
  const { workspace, issue, base } = init;
  assert.deepEqual(task("init", init, adapter), { base, ports: [43101, 54331], reused: false });
  const read = name => readFileSync(join(workspace, ".paperclip", name), "utf8");
  const config = JSON.parse(read("config.json"));
  const env = parseEnv(read(".env"));
  const instance = join(env.PAPERCLIP_HOME, "instances", issue);
  assert.equal(config.database.embeddedPostgresDataDir, join(instance, "db"));
  assert.equal(config.database.backup.enabled, false);
  assert.equal(config.logging.logDir, join(instance, "logs"));
  assert.equal(config.telemetry.enabled, false);
  assert.equal(config.updates.checkEnabled, false);
  assert.doesNotMatch(read(".env"), /API_KEY|TOKEN|DATABASE_URL|BETTER_AUTH_SECRET/);
  const keys = ["PAPERCLIP_AGENT_JWT_SECRET", "PAPERCLIP_TOOL_ACTION_SIGNING_SECRET"];
  for (const key of keys) {
    assert.ok(typeof env[key] === "string" && /^[\w-]{43}$/.test(env[key]) && env[key] !== process.env[key]);
  }
  assert.ok(env[keys[0]] !== env[keys[1]]);
  assert.equal(existsSync(config.secrets.localEncrypted.keyFilePath), false);
  assert.equal(task("init", init, adapter).reused, true);
  assert.ok(keys.every(key => env[key] === parseEnv(read(".env"))[key]));
  assert.throws(() => task("init", init, { ...adapter, ports: { server: 43102, database: 54331 } }), /ports/);
  writeFileSync(join(workspace, file), "throw Error('only the sandbox may run this file');");
  const head = commit(workspace);
  const verify = { ...init, head, bundle, test: [file] };
  assert.equal(task("verify", verify, adapter).exit, 2);
  assert.ok(existsSync(bundle));
  assert.ok(calls.some(([cmd, ...args]) => cmd === "git" && args.includes("bundle")));
  assert.deepEqual(calls.filter(([cmd]) => cmd === process.execPath), [
    [process.execPath, "scripts/agent-preflight.mjs"], [process.execPath, "--test", file],
  ]);
});

test("stop publication after a pause, budget limit or task cancellation", async () => {
  const options = { repo: "example/project", company: randomUUID(), project: randomUUID(), issue: randomUUID() };
  const company = { id: options.company, status: "active" };
  const project = {
    id: options.project, companyId: company.id,
    workspaces: [{ cwd: "/project", isPrimary: true, repoUrl: origin(options.repo), repoRef: "origin/local-stable", sourceType: "local_path" }],
    executionWorkspacePolicy: { enabled: true, defaultMode: "isolated_workspace", allowIssueOverride: false,
      workspaceStrategy: { type: "git_worktree", baseRef: "origin/local-stable", branchTemplate: "codex/{{issue.id}}" } },
  };
  const agent = { id: randomUUID(), companyId: company.id, status: "idle", budgetMonthlyCents: 10, spentMonthlyCents: 8 };
  const issue = { id: options.issue, projectId: project.id, companyId: company.id, status: "in_progress", assigneeAgentId: agent.id };
  const api = async url => [company, project, agent, issue].find(item => url.endsWith("/" + item.id));
  await checkIssue(api, options);
  for (const [row, key, next] of [[company, "pausedAt", "now"], [issue, "hiddenAt", "now"], [issue, "archivedAt", "now"],
    [issue, "status", "blocked"], [project, "pausedAt", "now"], [agent, "status", "paused"], [agent, "spentMonthlyCents", 10]]) {
    const previous = row[key];
    row[key] = next;
    await assert.rejects(checkIssue(api, options));
    row[key] = previous;
  }
});

test("an invalid executor, failed command or changed config cannot authorize a task", t => {
  const { init, adapter } = fixture(t);
  assert.throws(() => task("init", init, { ports: adapter.ports }), /executor/);
  assert.throws(() => task("init", init, { ...adapter, ports: { server: 43210, database: 43210 } }), /ports/);
  assert.throws(() => task("init", init, { ...adapter, run: () => ({ status: 1 }) }), /failed/);
  task("init", init, adapter);
  writeFileSync(join(init.workspace, ".paperclip", ".env"), "PAPERCLIP_HOME=/invalid");
  assert.throws(() => task("init", init, adapter), /instance|binding/);
});

test("project setup accepts normalized policy metadata and inspects the clone through the executor", async t => {
  const { init, clone, adapter, calls } = fixture(t);
  const { repo, base } = init;
  const company = randomUUID(), project = randomUUID();
  const api = "http://127.0.0.1:43101";
  t.mock.method(globalThis, "fetch", async (url, request) => {
    if (url.endsWith("/instance/settings/experimental")) return Response.json({ enableIsolatedWorkspaces: true });
    assert.equal(url, api + "/api/companies/" + company + "/projects");
    const { workspace, executionWorkspacePolicy: policy } = JSON.parse(request.body);
    return Response.json({
      id: project, companyId: company, workspaces: [{ ...workspace, id: randomUUID(), runtimeConfig: null }],
      executionWorkspacePolicy: { ...policy, sharedWorkspaceConcurrency: "auto", storageProviderPluginId: null,
        workspaceStrategy: { ...policy.workspaceStrategy, worktreeParentDir: null, provisionCommand: null } },
    });
  });
  assert.deepEqual(await setupProject({ clone, company, repo, api }, adapter), { project, base });
  assert.ok(calls.some(([cmd]) => cmd === "git"));
});
