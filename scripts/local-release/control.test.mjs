import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { catchUp, eventIssue, loadTask, loopback, pullNumbers } from "./events.mjs";
import { approvalFor, inspectRelease } from "./policy.mjs";
import { privateDirectory, readPrivate, taskRecord, writePrivate } from "./receipts.mjs";
import { approve, controller, registerTask } from "./controller.mjs";
import { store } from "./store.mjs";
import { checkRevision } from "./verify.mjs";

const config = {
  repo: "example/paperclip", repoId: 42, companyId: randomUUID(), projectId: randomUUID(), instanceId: "example",
  baseUrl: "http://127.0.0.1:5555", instanceHome: "/instance", installHome: "/code",
};
const issue = { id: randomUUID(), companyId: config.companyId, projectId: config.projectId, status: "in_review" };
const work = {
  issueId: issue.id, companyId: issue.companyId, projectId: issue.projectId,
  type: "pull_request", provider: "github", externalId: "8", url: "https://github.com/example/paperclip/pull/8",
};
const sha = "a".repeat(40), head = "b".repeat(40), base = "c".repeat(40), tree = "d".repeat(40);
const repository = { id: config.repoId, full_name: config.repo };
const branch = "codex/release-task";

function remote() {
  const pull = {
    number: 8, merged: true, merged_at: "2026-01-01", merge_commit_sha: sha,
    base: { repo: { ...repository }, ref: "local-stable", sha: base }, head: { repo: { ...repository }, ref: branch, sha: head },
  };
  const routes = { "/pulls/8": pull, "/branches/local-stable": { name: "local-stable", commit: { sha } } };
  routes["/branches/local-stable/protection"] = {
    enforce_admins: { enabled: true }, allow_force_pushes: { enabled: false }, allow_deletions: { enabled: false },
    required_pull_request_reviews: { required_approving_review_count: 0 },
    required_status_checks: { strict: true, contexts: ["build", "test", "typecheck"].map(key => "paperclip/local-stable/" + key) },
  };
  const receipts = {};
  for (const id of [head, sha]) {
    const checks = id === head ? { test: 1, build: 2, typecheck: 3 } : { test: 4, build: 5, typecheck: 6 };
    receipts[id] = { ...repository, repo: config.repo, repoId: config.repoId, sha: id, base,
      pr: id === head ? 8 : null, checks, verifiedAt: new Date().toISOString() };
    routes["/commits/" + id] = { sha: id, commit: { tree: { sha: tree } }, parents: [{ sha: base }, { sha: head }] };
    routes["/commits/" + id + "/status?per_page=100"] = { sha: id, statuses: Object.entries(checks).map(([key, status]) =>
      ({ id: status, context: "paperclip/local-stable/" + key, state: "success" })) };
  }
  return { pull, routes, receipts, inspect: () => inspectRelease(config, 8, route => routes[route], id => receipts[id], branch) };
}

function hosted({ routes }) {
  const path = ".github/workflows/local-stable.yml";
  const contents = Buffer.from("reviewed workflow");
  const actionsWorkflowSha256 = createHash("sha256").update(contents).digest("hex");
  function workflow(id, event, head_sha, head_branch, pr) {
    const file = { type: "file", path, encoding: "base64", content: contents.toString("base64") };
    const run = {
      path, id, event, head_sha, head_branch, check_suite_id: id, run_attempt: 2,
      repository, head_repository: repository, status: "completed", conclusion: "success",
      pull_requests: [], display_title: `local-stable ${event} ${pr} ${base} ${head_sha}`,
    };
    const suite = { id, repository, head_sha, head_branch, app: { id: 15368, slug: "github-actions" } };
    const jobs = ["build", "typecheck", "test"].map((name, i) => ({
      id: id + i, run_id: id, head_sha, head_branch, run_attempt: 2, name: "paperclip/local-stable/" + name,
      runner_group_name: "GitHub Actions", status: "completed", conclusion: "success",
      steps: [{ status: "completed", conclusion: "success" }],
    }));
    const runs = { total_count: 1, workflow_runs: [run] };
    routes[`/actions/runs?head_sha=${head_sha}&event=${event}&per_page=100`] = runs;
    routes[`/contents/${path}?ref=${head_sha}`] = file;
    routes[`/check-suites/${id}`] = suite;
    routes[`/actions/runs/${id}/attempts/2/jobs?per_page=100`] = { total_count: jobs.length, jobs };
    return { runs, run, file, suite, jobs };
  }
  return {
    actionsWorkflowSha256,
    pr: workflow(10, "pull_request", head, branch, 8),
    push: workflow(20, "push", sha, "local-stable", 0),
  };
}

test("the approved Actions workflow must pass on the exact PR and protected push", async () => {
  for (const [alter, state] of [
    [x => x.pr.run.display_title = "another PR", "untrusted"],
    [x => x.pr.run.head_repository = { ...repository, id: 1 }, "untrusted"],
    [x => x.pr.run.head_branch = "codex/other", "untrusted"],
    [x => x.pr.file.content = "ZmFrZQ==", "untrusted"],
    [x => x.pr.suite.app.id++, "untrusted"],
    [x => x.push.run.head_sha = head, "untrusted"],
    [x => x.push.run.event = "workflow_dispatch", "untrusted"],
    [x => { x.push.runs.workflow_runs.push(x.push.run); x.push.runs.total_count++; }, "untrusted"],
    [x => x.push.runs.total_count++, "untrusted"],
    [x => x.push.run.conclusion = "cancelled", "failed_ci"],
    [x => x.push.jobs.pop(), "untrusted"],
    [x => x.pr.jobs[0].run_attempt--, "untrusted"],
    [x => x.pr.jobs[0].run_id++, "untrusted"],
    [x => x.push.jobs[0].head_sha = head, "untrusted"],
    [x => x.push.jobs[0].id++, "untrusted"],
    [x => x.push.jobs[0].name = x.push.jobs[1].name, "untrusted"],
    [x => x.pr.jobs[1].runner_group_name = "self-hosted", "untrusted"],
    [x => x.push.jobs[0].conclusion = "skipped", "failed_ci"],
    [x => x.push.jobs[0].steps[0].conclusion = "skipped", "failed_ci"],
    [x => x.pr.jobs[1].steps = [], "untrusted"],
    [x => x.pr.jobs[2].conclusion = "failure", "failed_ci"],
  ]) {
    const r = remote();
    const actions = hosted(r);
    const local = { ...config, actionsWorkflowSha256: actions.actionsWorkflowSha256 };
    alter(actions);
    const result = await inspectRelease(local, 8, route => r.routes[route], () => assert.fail("used local CI"), branch);
    assert.equal(result.state, state, String(alter));
  }
});

test("only a same-repository merge with matching local PR and merge receipts qualifies", async () => {
  const result = await remote().inspect();
  assert.equal(result.state, "qualified");
  assert.equal(result.headChecks.test, 1);
  assert.equal(result.checks.test, 4);
  const pkg = { repo: config.repo, repoId: 42, sha, digest: "5".repeat(64) };
  const approval = approvalFor(config, result, pkg, "7".repeat(64), issue.id, 8);
  assert.equal(approval.sha, sha);
  assert.equal(approval.number, 8);
  assert.throws(() => approvalFor(config, result, { ...pkg, sha: head }, approval.currentDigest, issue.id, 8));
});

test("reject reverted or foreign targets, stale CI, missing proof, and different trees", async () => {
  for (const [alter, state] of [
    [r => r.pull.head.repo.id++, "rejected"],
    [r => r.pull.head.ref = "codex/different", "rejected"],
    [r => r.pull.base.ref = "master", "rejected"],
    [r => r.pull.base.repo.full_name = "other/paperclip", "rejected"],
    [r => r.pull.merged = false, "closed"],
    [r => r.routes["/branches/local-stable"].commit.sha = head, "superseded"],
    [r => r.routes["/branches/local-stable/protection"].required_status_checks.contexts.pop(), "untrusted"],
    [r => r.routes["/branches/local-stable/protection"].required_status_checks.strict = false, "untrusted"],
    [r => delete r.routes["/branches/local-stable/protection"].required_pull_request_reviews, "untrusted"],
    [r => r.routes["/branches/local-stable/protection"].allow_force_pushes.enabled = true, "untrusted"],
    [r => r.routes["/commits/" + sha].parents[0].sha = head, "rejected"],
    [r => r.routes["/commits/" + sha].commit.tree.sha = base, "untrusted"],
    [r => r.receipts[sha].checks.test++, "untrusted"],
    [r => r.receipts[sha].base = sha, "untrusted"],
    [r => r.receipts[head].pr = 7, "untrusted"],
    [r => delete r.receipts[head], "untrusted"],
    [r => delete r.receipts[sha], "checking"],
    [r => r.routes["/commits/" + sha + "/status?per_page=100"].statuses[1].state = "failure", "failed_ci"],
    [r => r.routes["/commits/" + sha + "/status?per_page=100"].statuses[1].id += 100, "untrusted"],
  ]) {
    const r = remote();
    alter(r);
    assert.equal((await r.inspect()).state, state);
  }
});

test("events supply only a task ID and never a command or an arbitrary remote", () => {
  const payload = { action: "issue.work_product_created", entityId: issue.id, command: "untrusted" };
  const event = { type: "activity.logged", companyId: config.companyId, payload };
  assert.equal(eventIssue(event, config.companyId), issue.id);
  assert.equal(eventIssue(event, randomUUID()), null);
  assert.equal(eventIssue({ ...event, payload: { ...payload, entityId: "../" } }, config.companyId), null);
  assert.deepEqual(pullNumbers(config, issue, [work, work]), [8]);
  for (const patch of [{ url: work.url + "#other" }, { companyId: randomUUID() }, { issueId: randomUUID() },
    { externalId: "7" }, { provider: "other" }, { reviewState: "changes_requested" }, { projectId: randomUUID() }]) {
    assert.deepEqual(pullNumbers(config, issue, [{ ...work, ...patch }]), []);
  }
  for (const origin of ["http://127.0.0.1:3100/path", "https://example.com", "http://user@127.0.0.1:3100"]) {
    assert.throws(() => loopback(origin));
  }
});

test("catch-up follows offsets and excludes other projects", async () => {
  const ids = [];
  await catchUp(config, async (url, method, data, callback) => {
    if (url.endsWith("offset=0")) {
      callback(new Headers({ "X-Paperclip-Has-More": "true", "X-Paperclip-Next-Offset": "100" }));
      return [{ ...issue, projectId: randomUUID() }];
    }
    assert.ok(url.endsWith("offset=100"));
    return [issue];
  }, id => ids.push(id));
  assert.deepEqual(ids, [issue.id]);
});

test("reread company, assignee, budget and task scope on every request", async () => {
  const agent = { id: randomUUID(), companyId: config.companyId, status: "idle" };
  const company = { id: config.companyId, status: "active" };
  const project = { id: config.projectId, companyId: config.companyId };
  const row = { ...issue, assigneeAgentId: agent.id };
  const read = async url => ({
    ["/companies/" + company.id]: company, ["/projects/" + project.id]: project,
    ["/issues/" + issue.id]: row, ["/issues/" + issue.id + "/work-products"]: [work], ["/agents/" + agent.id]: agent,
  })[url];
  assert.deepEqual((await loadTask(config, issue.id, read)).numbers, [8]);
  for (const [record, key, value] of [[company, "pausedAt", "now"], [agent, "status", "paused"],
    [project, "archivedAt", "now"], [row, "status", "cancelled"], [row, "hiddenAt", "now"]]) {
    const old = record[key];
    record[key] = value;
    assert.equal(await loadTask(config, issue.id, read), null);
    record[key] = old;
  }
  agent.budgetMonthlyCents = agent.spentMonthlyCents = 150;
  assert.equal(await loadTask(config, issue.id, read), null);
});

test("resume the receipt after a lost POST response without a duplicate or a second activation", async t => {
  const stateDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "receipts-")));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const local = { ...config, stateDir };
  const products = [];
  const api = async (url, method, body) => {
    if (!method) return products;
    assert.equal(method, "POST");
    products.push({ ...body, companyId: issue.companyId, issueId: issue.id, id: randomUUID() });
    throw new Error("lost reply");
  };
  const record = taskRecord(local, issue.id, 8);
  record.set({ state: "deployed", sha, running: sha });
  await assert.rejects(record.deliver(api));
  const resumed = taskRecord(local, issue.id, 8);
  await resumed.deliver(api);
  await resumed.deliver(api);
  assert.equal(products.length, 1);
  assert.equal(resumed.current.delivered, true);
  assert.throws(() => taskRecord({ ...local, projectId: randomUUID() }, issue.id, 8));
});

function pipeline(t) {
  const stateDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pc-controller-")));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const local = { ...config, stateDir, installHome: path.join(stateDir, "store") };
  const paths = store.resolveInstallStorePaths({ paperclipHome: local.installHome });
  store.initializeInstallStore(paths);
  const previous = store.payloadPathFor(paths, "npm", "1.0.0");
  for (const [relative, data] of [
    ["paperclipai/package.json", { version: "1.0.0" }],
    ["@paperclipai/server/dist/build-info.json", { commit: base }],
  ]) {
    const file = path.join(previous, "node_modules", relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    writePrivate(file, data);
  }
  const manifest = store.buildNextManifest({
    source: "npm", channel: "latest", version: "1.0.0", payloadPath: previous, installedAt: new Date(0).toISOString(),
  }, null);
  store.writeInstallManifestAtomic(manifest, paths);
  store.flipCurrentAtomic(previous, paths);
  const r = remote();
  const products = [{ ...work, id: randomUUID(), status: "draft", metadata: { headSha: head, baseSha: base } }];
  const calls = [];
  const row = { ...issue };
  const ref = issue.id + "-8.json";
  const file = section => path.join(stateDir, section, ref);
  const services = {
    scratch: stateDir,
    api: async (url, method, body) => {
      if (url === "/companies/" + local.companyId) return { id: local.companyId, status: "active" };
      if (url === "/projects/" + local.projectId) return { id: local.projectId, companyId: local.companyId };
      if (url === "/issues/" + row.id) return row;
      if (method === "PATCH") {
        const product = products.find(p => url === "/work-products/" + p.id);
        assert.ok(product);
        return Object.assign(product, body);
      }
      assert.equal(url, "/issues/" + row.id + "/work-products");
      if (method === "POST") products.push({ ...body, id: randomUUID(), companyId: row.companyId, issueId: row.id });
      return products;
    },
    github: async route => {
      calls.push("remote");
      assert.ok(r.routes[route]);
      return r.routes[route];
    },
    verify: async (cfg, revision) => {
      calls.push(revision.sha);
      assert.equal(revision.base, base);
      assert.equal(revision.pr, revision.sha === head ? 8 : undefined);
      const dest = privateDirectory(path.join(stateDir, "checks"));
      writePrivate(path.join(dest, revision.sha + ".json"), r.receipts[revision.sha]);
    },
    build: async (cfg, release) => {
      calls.push("build");
      assert.equal(release.state, "qualified");
      return { ...repository, repo: config.repo, repoId: config.repoId, sha, digest: "e".repeat(64) };
    },
    rehearse: async candidate => { calls.push("rehearse"); return candidate; },
    supervisor: {},
  };
  const pin = { issue: row.id, number: 8, head, base, branch };
  return { local, pin, row, products, calls, file, services, r, previous, paths };
}

test("hosted checks wait without running locally and changed job IDs invalidate approval", async t => {
  const { local, pin, row, calls, file, services, r, previous, paths } = pipeline(t);
  const { actionsWorkflowSha256, pr, push } = hosted(r);
  local.actionsWorkflowSha256 = actionsWorkflowSha256;
  assert.throws(() => controller({ ...local, actionsWorkflowSha256: "" }, services));
  await assert.rejects(checkRevision(local, {}), /hosted_checks_enabled/);
  registerTask(local, pin);
  const { processTask } = controller(local, services);
  const expectState = async state => {
    await processTask(row.id);
    assert.equal(readPrivate(file("tasks")).state, state);
    assert.ok(!calls.includes(head) && !calls.includes(sha));
  };
  Object.assign(r.pull, { merged: false, state: "open" });
  pr.runs.workflow_runs = [];
  pr.runs.total_count = 0;
  await expectState("checking_pr");
  pr.runs.workflow_runs.push(pr.run);
  pr.runs.total_count++;
  await expectState("review");
  Object.assign(r.pull, { merged: true, state: "closed" });
  Object.assign(push.run, { status: "in_progress", conclusion: null });
  await expectState("checking");
  assert.equal(readPrivate(file("requests")), null);
  Object.assign(push.run, { status: "completed", conclusion: "success" });
  await expectState("awaiting_approval");
  const request = readPrivate(file("requests"));
  assert.deepEqual(request.headChecks, { build: 10, typecheck: 11, test: 12 });
  assert.deepEqual(request.checks, { build: 20, typecheck: 21, test: 22 });
  approve(local, { issue: row.id, number: pin.number, sha, currentDigest: request.currentDigest,
    packageDigest: request.digest, compatibleFrom: base });
  push.jobs[2].id = 30;
  await expectState("untrusted");
  assert.equal(fs.realpathSync(paths.currentPath), previous);
});

test("only a bound task runs checks, then waits locally for this exact deployment", async t => {
  const { local, pin, row, products, calls, file, services, r, previous, paths } = pipeline(t);
  const { processTask } = controller(local, services);
  Object.assign(r.pull, { merged: false, state: "open" });
  assert.equal(await processTask(row.id), false);
  assert.deepEqual(calls, []);
  registerTask(local, pin);
  registerTask(local, pin);
  assert.throws(() => registerTask(local, { ...pin, head: tree }), /publication_conflict/);
  assert.equal(await processTask(row.id), true);
  assert.equal(readPrivate(file("tasks")).state, "review");
  assert.equal(products[0].status, "draft");
  Object.assign(r.pull, { merged: true, state: "closed" });
  assert.equal(await processTask(row.id), true);
  const request = readPrivate(file("requests"));
  assert.equal(request.sha, sha);
  assert.equal(request.currentSha, base);
  assert.equal(products.length, 2);
  assert.equal(products[0].status, "merged");
  assert.ok(products[0].summary.includes(sha));
  assert.equal(products[0].metadata.headSha, head);
  assert.equal(products[1].status, "ready_for_review");
  assert.ok(products[1].summary.includes("Running " + base));
  assert.equal(readPrivate(file("tasks")).state, "awaiting_approval");
  assert.deepEqual(calls.filter(c => c !== "remote"), [head, sha, "build", "rehearse"]);
  calls.length = 0;
  assert.equal(await processTask(row.id), true);
  assert.deepEqual(calls, []);
  const approval = { issue: row.id, number: pin.number, sha, currentDigest: request.currentDigest,
    packageDigest: request.digest, compatibleFrom: base };
  for (const change of [{ sha: head }, { compatibleFrom: head }, { packageDigest: "1".repeat(64) },
    { currentDigest: "0".repeat(64) }, { number: 9 }]) {
    assert.throws(() => approve(local, { ...approval, ...change }), /approval_does_not_match/);
  }
  assert.throws(() => approve({ ...local, instanceId: "another" }, approval), /approval_does_not_match/);
  const disabled = path.join(local.stateDir, "disabled");
  fs.writeFileSync(disabled, "");
  assert.throws(() => approve(local, approval), /approval_does_not_match/);
  assert.equal(await processTask(row.id), false);
  fs.unlinkSync(disabled);
  approve(local, approval);
  r.routes["/branches/local-stable"].commit.sha = tree;
  assert.equal(await processTask(row.id), false);
  assert.equal(readPrivate(file("tasks")).state, "superseded");
  assert.equal(fs.realpathSync(paths.currentPath), previous);
  assert.deepEqual(calls.filter(c => c !== "remote"), []);
});

test("a lost merge response retries without editing another product or overwriting board review", async t => {
  const { local, pin, row, products, calls, services, r } = pipeline(t);
  registerTask(local, pin);
  const published = products[0];
  const others = [{ companyId: randomUUID() }, { projectId: randomUUID() }, { issueId: randomUUID() },
    { metadata: { headSha: tree, baseSha: base } }, { reviewState: "changes_requested" }];
  for (const patch of others) products.push({ ...published, id: randomUUID(), ...patch });
  const api = services.api;
  let writes = 0;
  services.api = async (url, method, body) => {
    const result = await api(url, method, body);
    if (method === "PATCH" && result.type === "pull_request") {
      assert.equal(result.id, published.id);
      writes++;
      throw new Error("response lost");
    }
    return result;
  };
  const { processTask } = controller(local, services);
  Object.assign(r.pull, { merged: false, state: "open" });
  await processTask(row.id);
  Object.assign(r.pull, { merged: true, state: "closed" });
  await assert.rejects(processTask(row.id), /response lost/);
  assert.ok(!calls.includes("build"));
  assert.equal(await processTask(row.id), true);
  assert.equal(writes, 1);
  assert.equal(published.status, "merged");
  assert.ok(products.slice(1, 1 + others.length).every(p => p.status === "draft"));
  assert.equal(calls.filter(c => c === "build").length, 1);
});

test("a missing candidate or a revoked task cannot enter activation", async t => {
  const { local, pin, row, calls, file, services, r } = pipeline(t);
  registerTask(local, pin);
  Object.assign(r.pull, { merged: false, state: "open" });
  const processTask = controller(local, { ...services, build: async () => { throw new Error("private details"); } }).processTask;
  await processTask(row.id);
  Object.assign(r.pull, { merged: true, state: "closed" });
  row.status = "blocked";
  const count = calls.length;
  assert.equal(await processTask(row.id), false);
  assert.equal(calls.length, count);
  row.status = "in_review";
  assert.equal(await processTask(row.id), false);
  assert.equal(readPrivate(file("tasks")).state, "failed_build");
  assert.doesNotMatch(fs.readFileSync(file("tasks"), "utf8"), /private details/);
  assert.equal(readPrivate(file("requests")), null);
});
