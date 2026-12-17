import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { DeliveryError, git, origin } from "../self-development/common.mjs";
import * as delivery from "./workspace.mjs";
import { publishTask, refreshMirror, reservePorts, taskEnvironment } from "./workspace.mjs";
import { protectedPortsFor } from "./sandbox.mjs";
import { privateDirectory, writePrivate } from "./receipts.mjs";

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pc-mirror-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = "owner/paperclip";
  const mirror = path.join(root, "mirror");
  const remote = path.join(root, "source");
  const commit = message => {
    fs.writeFileSync(path.join(remote, "file"), message);
    git(remote, "add", "file");
    git(remote, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", message);
    return git(remote, "rev-parse", "HEAD");
  };
  git(root, "init", "--template=", "--initial-branch=local-stable", remote);
  const base = commit("original");
  git(root, "clone", "--quiet", "--no-local", remote, mirror);
  git(mirror, "remote", "set-url", "origin", origin(repo));
  const sha = commit("candidate");
  function local(cwd, ...args) {
    if (args.includes("fetch")) {
      const index = args.indexOf(origin(repo));
      assert.notEqual(index, -1);
      args[index] = remote;
    }
    return git(cwd, ...args);
  }
  return { config: { repo, mirror, stateDir: root }, local, sha, base, commit };
}

test("advance just the maintenance clone and leave checked-out task branches in place", t => {
  const { config, local, base, sha } = fixture(t);
  const task = path.join(config.stateDir, "task");
  git(config.mirror, "worktree", "add", "--quiet", "-b", "codex/task", task, base);
  for (let i = 0; i < 2; i++) refreshMirror(config, sha, local);
  assert.equal(git(config.mirror, "rev-parse", "origin/local-stable"), sha);
  assert.equal(git(config.mirror, "rev-parse", "HEAD"), sha);
  assert.equal(git(task, "rev-parse", "HEAD"), base);
  assert.equal(fs.readFileSync(path.join(task, "file"), "utf8"), "original");
});

test("leave a dirty mirror and a moving remote untouched", t => {
  const { config, local, base, sha, commit } = fixture(t);
  const extra = path.join(config.mirror, "extra");
  fs.writeFileSync(extra, "preserve");
  assert.throws(() => refreshMirror(config, sha, local), /local changes/);
  assert.equal(fs.readFileSync(extra, "utf8"), "preserve");
  fs.unlinkSync(extra);
  commit("newer");
  assert.throws(() => refreshMirror(config, sha, local), /stable branch changed/);
  assert.equal(git(config.mirror, "rev-parse", "HEAD"), base);
  assert.equal(git(config.mirror, "rev-parse", "origin/local-stable"), base);
});

test("never publish a failed task or a bundle outside the operator's output directory", async t => {
  const { config, base, sha } = fixture(t);
  const issue = randomUUID();
  const request = { issue, base, head: sha, body: path.join(config.stateDir, "body.md") };
  config.gitleaks = path.join(config.stateDir, "scanner");
  const api = () => assert.fail("no network activity expected");
  await assert.rejects(publishTask(config, request, { api }), /matching verification/);
  const workspaces = privateDirectory(path.join(config.stateDir, "workspaces"));
  const verified = privateDirectory(path.join(config.stateDir, "verified"));
  const bundle = path.join(config.stateDir, "outside");
  fs.writeFileSync(bundle, "not a task");
  writePrivate(path.join(workspaces, issue + ".json"), { job: config.stateDir, base, repo: config.repo });
  writePrivate(path.join(verified, issue + "-" + sha + ".json"), { ...request, repo: config.repo, bundle });
  await assert.rejects(publishTask(config, request, { api }), /matching verification/);
});

test("task initialization refuses a port already in another task before preparing dependencies", t => {
  const { config, base } = fixture(t);
  config.protectedPorts = [3000, 5000];
  const dir = privateDirectory(path.join(config.stateDir, "workspaces"));
  const issue = randomUUID(), workspace = path.join(config.stateDir, "workspace");
  git(config.mirror, "worktree", "add", "--quiet", "-b", "codex/" + issue, workspace, base);
  writePrivate(path.join(dir, randomUUID() + ".json"), { ports: { server: 3102, database: 54320 } });
  for (const ports of [{ server: 3102, database: 54321 }, { server: 3103, database: 54320 }, { server: 54320, database: 3102 }]) {
    assert.throws(() => taskEnvironment(config, { issue, workspace, repo: config.repo, base, ports }), /port.*reserved/i);
  }
  assert.equal(fs.readdirSync(dir).length, 1);
});

test("a task can retry its own port reservation while another initializer is still provisioning", t => {
  const { config } = fixture(t);
  config.protectedPorts = [3000, 5000];
  const issue = randomUUID(), other = randomUUID(), ports = { server: 3102, database: 54320 };
  reservePorts(config, issue, ports);
  reservePorts(config, issue, ports);
  assert.throws(() => reservePorts(config, other, { server: ports.database, database: 54321 }), /reserved/);
  assert.throws(() => reservePorts(config, other, { server: 3202, database: ports.database }), /reserved/);
  assert.equal(fs.readdirSync(path.join(config.stateDir, "ports")).length, 2);
  assert.deepEqual(protectedPortsFor(config, other).sort(), [3000, 5000, 3102, 54320].sort());
  const dir = privateDirectory(path.join(config.stateDir, "workspaces"));
  writePrivate(path.join(dir, issue + ".json"), { ports });
  assert.deepEqual(protectedPortsFor(config, issue), config.protectedPorts);
  assert.deepEqual(protectedPortsFor(config, other), [3000, 5000, 3102, 54320]);
  assert.deepEqual(protectedPortsFor(config), protectedPortsFor(config, other));
});

test("report a pre-push failure privately, retry a lost write and allow one fresh correction", async t => {
  const { config, base, sha, commit } = fixture(t);
  const company = randomUUID(), project = randomUUID(), issue = randomUUID();
  Object.assign(config, { companyId: company, projectId: project, repoId: 21 });
  const products = [];
  const api = async (route, method, body) => {
    if (route === "/companies/" + company) return { id: company, status: "active" };
    if (route === "/projects/" + project) return {
      id: project, companyId: company, workspaces: [{ isPrimary: true, sourceType: "local_path",
        repoUrl: origin(config.repo), repoRef: "origin/local-stable", cwd: config.mirror }],
      executionWorkspacePolicy: { enabled: true, allowIssueOverride: false, defaultMode: "isolated_workspace",
        workspaceStrategy: { type: "git_worktree", baseRef: "origin/local-stable", branchTemplate: "codex/{{issue.id}}" } },
    };
    if (route === "/issues/" + issue) return { id: issue, companyId: company, projectId: project, status: "backlog" };
    assert.equal(route, "/issues/" + issue + "/work-products");
    if (method !== "POST") return products;
    products.push({ ...body, companyId: company, issueId: issue, id: randomUUID() });
    if (products.length === 1) throw Error("lost response");
    return products.at(-1);
  };
  let tries = 0;
  const run = () => { tries++; throw new DeliveryError("Focused Node test failed."); };
  const attempt = head => delivery.verifyForDelivery(config, { repo: config.repo, issue, base, head }, api, run);
  await assert.rejects(attempt(sha), /lost response/);
  await assert.rejects(attempt(sha), /new_commit_required/);
  assert.equal(tries, 1);
  assert.equal(products.length, 1);
  assert.equal(products[0].status, "failed");
  assert.match(products[0].summary, /Focused tests/);
  assert.doesNotMatch(products[0].summary, /Node test failed|logs?\//);
  const second = commit("second chance");
  await assert.rejects(attempt(second), /verification_failed/);
  assert.equal(products.length, 2);
  assert.match(products[1].summary, /operator review/i);
  await assert.rejects(attempt(commit("third attempt")), /operator_review_required/);
  assert.equal(tries, 2);
});
