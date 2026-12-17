import { randomUUID } from "node:crypto";
import { appendFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, sep } from "node:path";
import { requireCondition, sha as commit, validateInputs } from "./common.mjs";

const checks = ["build", "typecheck", "test"];
const toolFile = /^scripts\/(?:self-development|local-release)\/[\w.-]+\.mjs$/;
const cliTests = ["install-command", "install-store", "worktree", "worktree-merge-history"]
  .map(name => `cli/src/__tests__/${name}.test.ts`);
const runnerTests = ["pr-mode", "shard"].map(name => `scripts/__tests__/run-vitest-stable-${name}.test.mjs`);
const cleanupTest = "packages/db/src/test-postgres-command.test.ts";
const runnerInputs = new Set([
  "scripts/run-vitest-stable.mjs", "packages/db/src/test-process-tree.ts", ...runnerTests, cleanupTest,
]);
const toolInputs = new Set([
  ...cliTests, "cli/src/commands/install.ts", "cli/src/commands/install-git.ts", "cli/src/commands/worktree.ts",
  "scripts/self-development/.node-version", "scripts/self-development/README.md", "scripts/local-release/README.md",
]);
const modelTests = [
  "server/src/__tests__/openapi-routes.test.ts",
  "server/src/__tests__/ai-connections.test.ts",
  "server/src/__tests__/ai-provider-routing.test.ts",
  "server/src/services/local-endpoint-models.test.ts",
  "ui/src/components/ai-connections/LocalEndpointModels.test.tsx",
  "ui/src/pages/apps/Browse.aggregatorConnect.test.tsx",
];
const modelInputs = new Set([
  ...modelTests, "docs/api/tool-connections.md", "tests/runner-e2e/source-sdk-public-inputs.json",
  "packages/shared/src/ai-connections.ts", "packages/shared/src/ai-provider-routing.ts",
  "server/src/routes/ai-connections.ts", "server/src/routes/openapi.ts", "server/src/services/ai-connections.ts",
  "server/src/services/local-endpoint-models.ts", "server/src/services/local-model-sync.ts", "server/src/services/tool-access.ts",
  "ui/src/api/ai-connections.ts", "ui/src/components/AgentConfigForm.tsx", "ui/src/pages/apps/Browse.tsx",
  ...["LocalEndpointModels.tsx", "ManagedAiConnectionDetails.tsx", "useConnectionModels.ts", "useLocalModelUpdate.ts"]
    .map(name => `ui/src/components/ai-connections/${name}`),
]);

function runner(run, cwd) {
  async function execute(file, args) {
    const result = await run(file, args, { cwd });
    const ok = result === undefined || result === 0 || (result && typeof result === "object"
      && !result.signal && !result.error && [result.code, result.status].every(code => code === undefined || code === 0));
    requireCondition(ok, "Local verification command failed.");
    return result?.stdout;
  }
  return {
    git: async (...args) => {
      const output = await execute("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "--no-replace-objects", ...args]);
      if (args[0] === "merge-base") return;
      requireCondition(typeof output === "string" || Buffer.isBuffer(output), "Missing Git output.");
      return output.toString();
    },
    node: (...args) => execute("node", args),
    pnpm: (...args) => execute("pnpm", args),
  };
}

async function plan({ git }, base, sha) {
  await git("merge-base", "--is-ancestor", base, sha);
  const changed = (await git("diff", "--name-only", "--no-renames", "-z", base, sha, "--")).split("\0").filter(Boolean);
  const tracked = new Set((await git("ls-files", "-z", "--", "scripts/self-development", "scripts/local-release",
    ...cliTests, ...modelTests, ...runnerTests, cleanupTest)).split("\0").filter(Boolean));
  const modules = [...tracked].filter(file => toolFile.test(file));
  const tool = file => toolFile.test(file) || toolInputs.has(file);
  const product = !changed.length || changed.some(file => !tool(file));
  const models = !changed.length || changed.some(file => modelInputs.has(file));
  const testRunner = changed.some(file => runnerInputs.has(file));
  const tools = testRunner || changed.some(tool) || (!changed.length && modules.length > 0);
  const toolDirs = new Set([...modules, ...changed.filter(file => toolFile.test(file))].map(dirname));
  const sync = changed.includes("server/src/services/local-model-sync.ts");
  const unknown = changed.some(file => !tool(file) && !modelInputs.has(file) && !runnerInputs.has(file)
    && !(sync && ["server/src/index.ts", "server/src/services/delivery-work-notifications.ts"].includes(file)));
  const tests = [...(tools ? cliTests : []), ...(models ? modelTests : []), ...(testRunner ? [cleanupTest] : [])];
  return { modules, toolDirs, tools, product, models, testRunner, unknown, tests, tracked };
}

async function build({ pnpm }) {
  await pnpm("install", "--frozen-lockfile");
  await pnpm("--filter", "@paperclipai/server...", "-r", "--workspace-concurrency=1", "--if-present", "run", "build");
  await pnpm("--filter", "@paperclipai/ui", "build");
  await pnpm("--filter", "paperclipai", "build");
}

async function typecheck({ pnpm, node }, { modules, product, tools, testRunner }) {
  if (tools) for (const file of modules) await node("--check", file);
  if (testRunner) await pnpm("--filter", "@paperclipai/db", "typecheck");
  if (product) for (const name of ["shared", "server", "ui"]) await pnpm("--filter", `@paperclipai/${name}`, "typecheck");
  await pnpm("--filter", "paperclipai", "typecheck");
}

async function test({ pnpm, node }, { modules, toolDirs, tools, models, testRunner, tests, tracked, unknown }, base, sha) {
  // Only explicit scopes bypass incremental selection. Any nonzero result
  // (including broader coverage requested via exit 2) blocks other changes.
  if (unknown) await pnpm("verify", "--base", base, "--no-cache");
  if (testRunner) {
    requireCondition(runnerTests.every(file => tracked.has(file)), "Missing test runner coverage.");
    await node("--test", "--test-concurrency=1", ...runnerTests);
  }
  if (models) await node("tests/runner-e2e/source-sdk-public-inputs.mjs", sha, "--check");
  if (tools && toolDirs.size) {
    const native = modules.filter(file => file.endsWith(".test.mjs"));
    for (const directory of toolDirs) {
      requireCondition(native.some(file => dirname(file) === directory), "Missing standalone tool tests.");
    }
    await node("--test", "--test-concurrency=1", ...native);
  }
  if (tests.length) {
    requireCondition(tests.every(file => tracked.has(file)), "Missing required Vitest suite.");
    await pnpm("exec", "vitest", "run", "--maxWorkers=1", ...tests);
  }
}

function journal(logsDir, source, sha) {
  if (!logsDir) return () => {};
  const root = realpathSync(source);
  const dir = realpathSync(logsDir);
  requireCondition(isAbsolute(logsDir) && dir !== root && !dir.startsWith(root + sep), "Expected private logs outside the source.");
  const file = join(dir, `qualification-${sha}-${randomUUID()}.jsonl`);
  writeFileSync(file, "", { mode: 0o600, flag: "wx" });
  return (check, state) => appendFileSync(file, JSON.stringify({ check, state, at: new Date().toISOString() }) + "\n");
}

// The trusted host injects an isolated executor and a separate, repo-bound
// GitHub client. Never load this module from the source under verification.
export async function qualify({ repo, repoId, sha, base, source, pr, run, github, logsDir }) {
  validateInputs({ repo, base });
  requireCondition(typeof sha === "string" && typeof base === "string" && commit.test(sha)
    && !/^0+$/.test(sha) && !/^0+$/.test(base), "Invalid verification commit.");
  requireCondition(Number.isSafeInteger(repoId) && repoId > 0 && (pr === undefined || (Number.isSafeInteger(pr) && pr > 0)),
    "Expected numeric repository and pull request IDs.");
  requireCondition(isAbsolute(source), "Expected an absolute checkout path.");
  const log = journal(logsDir, source, sha);
  const commands = runner(run, source);
  async function checkout() {
    requireCondition((await commands.git("rev-parse", "--verify", "HEAD^{commit}")).trim() === sha,
      "Local revision does not match.");
    requireCondition(await commands.git("status", "--porcelain=v1", "--untracked-files=normal") === "", "Dirty checkout.");
  }
  async function repository() {
    const remote = await github("");
    requireCondition(remote.id === repoId && remote.full_name?.toLowerCase() === repo.toLowerCase(), "Repository identity changed.");
  }
  async function target() {
    const branch = await github("/branches/local-stable");
    requireCondition(branch.name === "local-stable" && branch.commit?.sha === (pr ? base : sha), "Stale local-stable revision.");
    if (pr) {
      const pull = await github(`/pulls/${pr}`);
      requireCondition(pull.number === pr && pull.state === "open" && !pull.merged && !pull.merged_at
        && pull.base?.ref === "local-stable" && pull.base.sha === base && pull.base.repo?.id === repoId
        && pull.head?.sha === sha && pull.head.repo?.id === repoId, "Stale or foreign pull request.");
    }
  }
  async function status(check, state, description) {
    const context = "paperclip/local-stable/" + check;
    const result = await github("/statuses/" + sha, { context, state, description });
    requireCondition(Number.isSafeInteger(result?.id) && result.id > 0
      && (result.state === undefined || result.state === state) && (result.context === undefined || result.context === context),
      "GitHub did not confirm status.");
    log(check, state);
    return result.id;
  }

  await checkout();
  const scope = await plan(commands, base, sha);
  await repository();
  await target();
  const pending = new Set();
  const passed = new Set();
  const ids = {};
  let stage;
  let error;
  try {
    for (const check of checks) {
      pending.add(check);
      await status(check, "pending", "Local verification pending");
    }
    for (stage of checks) {
      log(stage, "running");
      await ({ build, typecheck, test })[stage](commands, scope, base, sha);
      passed.add(stage);
    }
  } catch (failure) {
    error = failure;
  }

  // Never write through a newly reassigned repository name.
  await repository();
  try {
    await target();
    await checkout();
  } catch (failure) {
    passed.clear();
    stage = undefined;
    error = failure;
  }
  for (const check of pending) {
    try {
      const ok = passed.has(check);
      ids[check] = await status(check, ok ? "success" : "failure", ok ? `Local ${check} passed`
        : check === stage ? `Local ${check} failed` : "Local verification incomplete");
    } catch (failure) {
      error ??= failure;
    }
  }
  if (error) throw error;
  requireCondition(passed.size === checks.length && new Set(Object.values(ids)).size === checks.length,
    "Incomplete status evidence.");
  return { repo, repoId, sha, base, checks: ids, verifiedAt: new Date().toISOString() };
}
