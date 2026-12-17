import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { qualify } from "./ci.mjs";

const sha = "a".repeat(40), base = "b".repeat(40);
const repo = "example/paperclip", repoId = 1234;
const tool = "scripts/self-development/ci.mjs";
const modules = [tool, "scripts/self-development/ci.test.mjs", "scripts/local-release/prepare.test.mjs"];
const cli = ["worktree", "worktree-merge-history", "install-command", "install-store"]
  .map(name => `cli/src/__tests__/${name}.test.ts`);
const models = [
  "server/src/__tests__/openapi-routes.test.ts",
  "server/src/__tests__/ai-connections.test.ts",
  "server/src/__tests__/ai-provider-routing.test.ts",
  "server/src/services/local-endpoint-models.test.ts",
  "ui/src/components/ai-connections/LocalEndpointModels.test.tsx",
  "ui/src/pages/apps/Browse.aggregatorConnect.test.tsx",
];
const nul = files => files.map(file => file + "\0").join("");

function fixture({ pr, changed = [tool], tracked = [...modules, ...cli, ...models] } = {}) {
  const calls = [], posts = [];
  const state = {
    head: sha, dirty: "", repo: { id: repoId, full_name: repo },
    branch: { name: "local-stable", commit: { sha: pr ? base : sha } },
    pull: { number: pr, state: "open", base: { ref: "local-stable", sha: base, repo: { id: repoId } },
      head: { sha, repo: { id: repoId } } },
  };
  const input = { repo, repoId, sha, base, pr, source: "/isolated/checkout",
    async github(route, body) {
      if (route === "") return state.repo;
      if (route === "/branches/local-stable") return state.branch;
      if (pr && route === "/pulls/" + pr) return state.pull;
      assert.equal(route, "/statuses/" + sha);
      assert.deepEqual(Object.keys(body).sort(), ["context", "description", "state"]);
      assert.match(body.context, /^paperclip\/local-stable\/(?:typecheck|test|build)$/);
      posts.push(body);
      return state.response?.(body) ?? { id: posts.length, ...body };
    },
    async run(file, args, options) {
      assert.deepEqual(options, { cwd: input.source });
      if (file === "git") {
        assert.deepEqual(args.slice(0, 5), ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "--no-replace-objects"]);
        switch (args[5]) {
          case "rev-parse": return { stdout: state.head + "\n" };
          case "status": return { stdout: state.dirty };
          case "merge-base": return { stdout: "", code: state.unrelated ? 1 : 0 };
          case "diff":
            assert.deepEqual(args.slice(-3), [input.base, sha, "--"]);
            return { stdout: nul(changed) };
          case "ls-files": return { stdout: nul(tracked) };
          default: assert.fail("Unexpected Git invocation.");
        }
      }
      assert.ok(["node", "pnpm"].includes(file));
      const command = [file, ...args].join(" ");
      calls.push(command);
      return state.execute?.(command) ?? { code: 0 };
    },
  };
  return { input, state, posts, calls };
}

test("only approved local checks and their confirmed success IDs enter the receipt", async t => {
  const { input, calls, posts } = fixture({ pr: 3, changed: [tool, "cli/src/commands/install-git.ts"] });
  const dir = mkdtempSync(join(tmpdir(), "checks-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  input.source = join(dir, "source");
  mkdirSync(input.source);
  input.logsDir = dir;
  const evidence = await qualify(input);
  assert.deepEqual(evidence, { repo, repoId, sha, base, checks: { build: 4, typecheck: 5, test: 6 }, verifiedAt: evidence.verifiedAt });
  assert.ok(Number.isFinite(Date.parse(evidence.verifiedAt)));
  assert.deepEqual(posts.map(p => p.state), ["pending", "pending", "pending", "success", "success", "success"]);
  assert.deepEqual(calls.slice(0, 4), [
    "pnpm install --frozen-lockfile",
    "pnpm --filter @paperclipai/server... -r --workspace-concurrency=1 --if-present run build",
    "pnpm --filter @paperclipai/ui build", "pnpm --filter paperclipai build",
  ]);
  assert.ok(calls.includes("pnpm --filter paperclipai typecheck"));
  for (const file of modules) assert.ok(calls.includes("node --check " + file));
  assert.ok(calls.includes("node --test --test-concurrency=1 " + modules.slice(1).join(" ")));
  assert.ok(cli.every(file => calls.at(-1).includes(file)));
  assert.ok(!calls.some(command => command.startsWith("pnpm verify")));
  const log = join(dir, readdirSync(dir).find(file => file.endsWith(".jsonl")));
  assert.equal(statSync(log).mode & 0o777, 0o600);
  assert.equal(readFileSync(log, "utf8").split("\n").filter(Boolean).length, 9);
});

test("model changes check product packages, OpenAPI coverage and the affected suites", async () => {
  const { input, calls } = fixture({ changed: ["server/src/index.ts", "server/src/services/local-model-sync.ts",
    "server/src/routes/openapi.ts", "tests/runner-e2e/source-sdk-public-inputs.json", "ui/src/pages/apps/Browse.tsx"], tracked: models });
  await qualify(input);
  for (const name of ["@paperclipai/shared", "@paperclipai/server", "@paperclipai/ui", "paperclipai"]) {
    assert.ok(calls.includes("pnpm --filter " + name + " typecheck"));
  }
  assert.ok(calls.includes("node tests/runner-e2e/source-sdk-public-inputs.mjs " + sha + " --check"));
  assert.ok(models.every(file => calls.at(-1).includes(file)));
  assert.ok(!calls.some(command => command.includes("install-command") || command.startsWith("pnpm verify")));
});

test("an unchanged tree still receives fresh product and tool checks", async () => {
  for (const revision of [base, sha]) {
    const { input, calls } = fixture({ changed: [] });
    input.base = revision;
    await qualify(input);
    assert.ok([...models, ...cli].every(file => calls.at(-1).includes(file)));
    assert.ok(calls.some(command => command.startsWith("node --test ")));
  }
});

test("reject wrong repository, branch, PR, base, dirty checkout and stale SHA before posting", async () => {
  for (const alter of [
    s => { s.repo.id++; }, s => { s.repo.full_name = "elsewhere/repo"; }, s => { s.branch.name = "elsewhere"; },
    s => { s.branch.commit.sha = sha; }, s => { s.pull.base.ref = "master"; }, s => { s.pull.head.repo.id++; },
    s => { s.pull.base.repo.id++; }, s => { s.pull.head.sha = base; }, s => { s.pull.base.sha = sha; },
    s => { s.pull.state = "closed"; }, s => { s.pull.merged = true; }, s => { s.head = base; },
    s => { s.dirty = "?? local"; }, s => { s.unrelated = true; },
  ]) {
    const { input, state, posts, calls } = fixture({ pr: 4 });
    alter(state);
    await assert.rejects(qualify(input));
    assert.deepEqual(posts, []);
    assert.deepEqual(calls, []);
  }
});

test("postflight invalidates all results on source or target drift", async () => {
  for (const alter of [s => { s.pull.head.sha = base; }, s => { s.dirty = " M lock"; },
    s => { s.head = base; }, s => { s.branch.commit.sha = sha; }]) {
    const { input, state, posts } = fixture({ pr: 1 });
    state.execute = () => alter(state);
    await assert.rejects(qualify(input));
    assert.deepEqual(posts.slice(3).map(p => p.state), ["failure", "failure", "failure"]);
  }
  const { input, state, posts } = fixture();
  state.execute = () => { state.repo.id++; };
  await assert.rejects(qualify(input));
  assert.equal(posts.length, 3);
});

const runnerSuites = ["scripts/__tests__/run-vitest-stable-pr-mode.test.mjs",
  "scripts/__tests__/run-vitest-stable-shard.test.mjs", "packages/db/src/test-postgres-command.test.ts"];

test("runner changes exercise both launcher suites and database cleanup on the PR and merge", async () => {
  for (const pr of [3, undefined]) {
    for (const path of ["scripts/run-vitest-stable.mjs", "packages/db/src/test-process-tree.ts", ...runnerSuites]) {
      const { input, calls } = fixture({ pr, changed: [path], tracked: [...modules, ...cli, ...runnerSuites] });
      await qualify(input);
      for (const pkg of ["db", "shared", "server", "ui"]) {
        assert.ok(calls.includes("pnpm --filter @paperclipai/" + pkg + " typecheck"));
      }
      assert.ok(calls.includes("node --test --test-concurrency=1 " + runnerSuites.slice(0, 2).join(" ")));
      assert.ok([...cli, runnerSuites[2]].every(file => calls.at(-1).includes(file)));
      assert.ok(!calls.some(command => command.startsWith("pnpm verify ")));
    }
  }
});

test("missing, failing and unrecognized runner coverage blocks publication of a passing receipt", async () => {
  for (const failure of ["missing", "database", "launcher", "unknown"]) {
    const changed = ["scripts/run-vitest-stable.mjs", "cli/src/commands/install.ts"];
    if (failure === "unknown") changed.push("scripts/run-vitest-other.mjs");
    const tracked = [...modules, ...cli, ...runnerSuites];
    if (failure === "missing") tracked.splice(tracked.indexOf(runnerSuites[0]), 1);
    const { input, state, posts, calls } = fixture({ changed, tracked });
    state.execute = command => {
      if (failure === "unknown" && command.startsWith("pnpm verify ")) return { code: 2 };
      if (failure === "database" && command.includes(runnerSuites[2])) return { code: 1 };
      if (failure === "launcher" && command.includes(runnerSuites[1])) return { code: 1 };
    };
    await assert.rejects(qualify(input));
    assert.equal(posts.at(-1).state, "failure");
    if (failure === "unknown") assert.ok(calls.at(-1).startsWith("pnpm verify "));
  }
});

test("unexpected paths require fresh selection and broad coverage never passes", async () => {
  for (const path of ["server/src/routes/issues.ts", "cli/src/commands/install-unknown.ts", ".github/workflows/pr.yml", "pnpm-lock.yaml"]) {
    const { input, state, calls, posts } = fixture({ changed: [tool, path] });
    state.execute = command => command.startsWith("pnpm verify ") ? { code: 2 } : undefined;
    await assert.rejects(qualify(input));
    assert.equal(calls.at(-1), "pnpm verify --base " + base + " --no-cache");
    assert.equal(posts.at(-1).state, "failure");
  }
});

test("interrupted or failed checks cannot leak private errors or produce evidence", async () => {
  for (const fail of [() => ({ status: null, signal: "SIGTERM" }), () => 1, () => { throw new Error("secret/path"); }]) {
    const { input, state, posts } = fixture();
    state.execute = command => command.includes(" typecheck") ? fail() : undefined;
    await assert.rejects(qualify(input));
    assert.deepEqual(posts.slice(3).map(p => p.state), ["success", "failure", "failure"]);
    assert.doesNotMatch(JSON.stringify(posts), /secret|path|checkout/);
  }
});

test("deleted coverage and unconfirmed status writes both fail closed", async () => {
  const missing = fixture({ tracked: modules });
  await assert.rejects(qualify(missing.input), /Missing required/);
  assert.equal(missing.posts.at(-1).state, "failure");
  const removed = fixture({ tracked: [tool, modules[2], ...cli] });
  await assert.rejects(qualify(removed.input), /Missing standalone/);
  const duplicated = fixture();
  duplicated.state.response = () => ({ id: 42 });
  await assert.rejects(qualify(duplicated.input), /Incomplete status/);
  for (const invalid of [{}, { id: 123, state: "pending" }, { id: 123, context: "other" }]) {
    const { input, state } = fixture();
    state.response = body => body.state === "success" ? invalid : undefined;
    await assert.rejects(qualify(input), /confirm status/);
  }
});

test("a failed pending write aborts execution and closes started checks", async () => {
  const { input, state, calls, posts } = fixture();
  state.response = body => {
    if (body.state === "pending" && body.context.endsWith("/typecheck")) throw new Error("offline");
  };
  await assert.rejects(qualify(input), /offline/);
  assert.deepEqual(calls, []);
  assert.deepEqual(posts.map(p => p.state), ["pending", "pending", "failure", "failure"]);
});

test("invalid target inputs cannot select a status route", async () => {
  for (const invalid of [{ sha: "HEAD" }, { base: "0".repeat(40) }, { repo: "../repo" }, { pr: "../other" }, { repoId: -1 }]) {
    const { input, posts, calls } = fixture();
    await assert.rejects(qualify({ ...input, ...invalid }));
    assert.deepEqual(posts, []);
    assert.deepEqual(calls, []);
  }
});
