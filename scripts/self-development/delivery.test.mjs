import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { environment, git, origin, taskRef } from "./common.mjs";
import { setupProject, paperclip, checkIssue, recordPullRequest } from "./project.mjs";
import { importTask, isForbiddenPath, scanOutgoing, publish } from "./publish.mjs";

const repo = "example/paperclip";
const repoId = 11;
const api = "http://127.0.0.1:34567";
const script = join(import.meta.dirname, "cli.mjs");
const file = "example.test.mjs";
const secret = randomUUID();

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "task-test-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const clone = join(root, "clone");
  const bin = join(root, "bin");
  for (const dir of [clone, bin]) mkdirSync(dir);
  git(clone, "init", "--initial-branch=local-stable", "--template=");
  git(clone, "remote", "add", "origin", origin(repo));
  const commit = (cwd, message = "update test", email = "developer@users.noreply.github.com") => {
    git(cwd, "add", "-A", "--force", "--", ".", ":(exclude).paperclip");
    git(cwd, "-c", "user.name=Developer", "-c", "user.email=" + email, "commit", "-m", message);
    return git(cwd, "rev-parse", "HEAD");
  };
  const command = (name, source) => writeFileSync(join(bin, name), `#!${process.execPath}\n${source}`, { mode: 0o700 });
  writeFileSync(join(clone, ".gitignore"), ".paperclip/\n");
  writeFileSync(join(clone, file), "import 'node:test'\n");
  mkdirSync(join(clone, "scripts"));
  writeFileSync(join(clone, "scripts/agent-preflight.mjs"), "if (process.env.GH_TOKEN) process.exit(1);");
  const base = commit(clone);
  git(clone, "update-ref", "refs/remotes/origin/local-stable", base);
  const task = () => {
    const issue = randomUUID();
    const workspace = join(root, issue);
    const bundle = join(root, issue + ".bundle");
    git(clone, "worktree", "add", "--quiet", "-b", "codex/" + issue, workspace, base);
    function run(action, extra = []) {
      const args = [script, action, "--repo", repo, "--workspace", workspace, "--test-root", root, "--base", base, "--issue", issue];
      if (action === "verify") args.push("--head", git(workspace, "rev-parse", "HEAD"), "--bundle", bundle);
      const result = spawnSync(process.execPath, [...args, ...extra], {
        cwd: root, encoding: "utf8",
        env: { ...environment(root), PATH: bin + ":" + process.env.PATH,
          GH_TOKEN: secret, PAPERCLIP_API_KEY: secret, DATABASE_URL: secret, DATABASE_MIGRATION_URL: secret },
      });
      assert.doesNotMatch(result.stdout + result.stderr, new RegExp(secret));
      return result;
    }
    return { issue, workspace, bundle, run, base, repo };
  };
  const scan = join(bin, "gitleaks");
  command("gitleaks", `if (require("node:fs").readFileSync(0, "utf8").includes("${secret}")) process.exit(1);`);
  command("pnpm", `
    const fs = require("node:fs");
    const { HOME, PAPERCLIP_INSTANCE_ID:id, PAPERCLIP_HOME:home, GH_TOKEN, PAPERCLIP_API_KEY,
      DATABASE_URL, DATABASE_MIGRATION_URL } = process.env;
    if (GH_TOKEN || PAPERCLIP_API_KEY || DATABASE_URL || DATABASE_MIGRATION_URL || !HOME.endsWith(id)) process.exit(1);
    const args = process.argv.slice(2);
    if (args[0] === "--version") console.log("9.15.4");
    else if (args[0] === "verify") {
      if (args.join(" ") !== "verify --base origin/local-stable --no-cache") process.exit(1);
      console.log("${secret}");
      process.exit(Number(fs.readFileSync("exit", "utf8")));
    } else {
      const source = args.at(-1);
      if (fs.readdirSync(source).length || !source.startsWith(HOME + "/") ||
        args.slice(0, -1).join(" ") !== "paperclipai worktree init --empty --instance " + id + " --home " + home + " --from-data-dir") process.exit(1);
      fs.mkdirSync(".paperclip");
      const root = home + "/instances/" + id;
      fs.writeFileSync(".paperclip/config.json", JSON.stringify({
        database:{mode:"embedded-postgres", embeddedPostgresDataDir:root + "/db", embeddedPostgresPort:54330},
        storage:{provider:"local_disk", localDisk:{baseDir:root + "/data/storage"}},
        secrets:{provider:"local_encrypted", localEncrypted:{keyFilePath:root + "/secrets/master.key"}},
        server:{host:"127.0.0.1", port:3101}
      }));
      fs.writeFileSync(".paperclip/.env", "PAPERCLIP_HOME=" + home + "\\nPAPERCLIP_INSTANCE_ID=" + id +
        "\\nPAPERCLIP_CONFIG=" + process.cwd() + "/.paperclip/config.json\\n");
      fs.writeFileSync(".paperclip/seed-empty", "empty");
    }
  `);
  return { root, clone, base, task, commit, scan, command };
}

test("the configured company owns the isolated project and the task evidence", async t => {
  const { clone, base } = fixture(t);
  const options = { api, repo, clone, company: randomUUID(), project: randomUUID(), issue: randomUUID(), base, head: "a".repeat(40) };
  const { company, project, issue } = options;
  let projectInfo;
  let enableIsolatedWorkspaces = false;
  const products = [];
  const issueInfo = { id: issue, projectId: project, companyId: company, status: "in_progress" };
  t.mock.method(globalThis, "fetch", async (url, request) => {
    assert.equal(request.redirect, "error");
    assert.equal(request.headers.Origin, api);
    if (url === api + "/api/instance/settings/experimental") return Response.json({ enableIsolatedWorkspaces });
    if (url === api + "/api/companies/" + company) return Response.json({ id: company, status: "active" });
    if (url === api + "/api/companies/" + company + "/projects") {
      const body = JSON.parse(request.body);
      assert.equal(body.workspace.cwd, clone);
      assert.deepEqual(body.executionWorkspacePolicy.workspaceStrategy,
        { type: "git_worktree", baseRef: "origin/local-stable", branchTemplate: "codex/{{issue.id}}" });
      projectInfo = { ...body, id: project, companyId: company, workspaces: [body.workspace] };
      return Response.json(projectInfo);
    }
    if (url === api + "/api/projects/" + project) return Response.json(projectInfo);
    if (url === api + "/api/issues/" + issue) return Response.json(issueInfo);
    assert.equal(url, api + "/api/issues/" + issue + "/work-products");
    if (request.method === "GET") return Response.json(products);
    products.push({ ...JSON.parse(request.body), issueId: issue, companyId: company, id: randomUUID() });
    return Response.json(products.at(-1));
  });
  await assert.rejects(setupProject(options), /Enable isolated/);
  assert.equal(projectInfo, undefined);
  enableIsolatedWorkspaces = true;
  assert.deepEqual(await setupProject(options), { project, base });
  const client = paperclip(api);
  for (let i = 0; i < 2; i++) await recordPullRequest(client, options, 23, { exit: 0, focused: [], ci: "required" });
  assert.equal(products.length, 1);
  assert.equal(products[0].url, "https://github.com/example/paperclip/pull/23");
  assert.equal(products[0].metadata.headSha, options.head);
  issueInfo.companyId = randomUUID();
  await assert.rejects(checkIssue(client, options), /scope/);
  issueInfo.companyId = company;
  issueInfo.status = "cancelled";
  await assert.rejects(checkIssue(client, options), /scope/);
  assert.throws(() => paperclip("https://example.invalid"), /loopback/);
});

test("fresh empty setup, repeat setup, instance tampering and Git identity checks", t => {
  const { task, clone } = fixture(t);
  const first = task();
  const second = task();
  const initial = first.run("init");
  assert.equal(initial.status, 0, initial.stderr);
  assert.equal(JSON.parse(initial.stdout).reused, false);
  assert.equal(JSON.parse(first.run("init").stdout).reused, true);
  assert.equal(second.run("init").status, 0);
  const config = target => readFileSync(join(target.workspace, ".paperclip/config.json"), "utf8");
  assert.notEqual(config(first), config(second));
  unlinkSync(join(first.workspace, ".paperclip/seed-empty"));
  assert.equal(first.run("init").status, 1);
  git(second.workspace, "branch", "-m", "codex/unrelated");
  assert.match(second.run("init").stderr, /Wrong issue branch/);
  git(clone, "remote", "set-url", "origin", "https://example.invalid/repo");
  assert.match(first.run("init").stderr, /origin/);
});

test("failed tests never issue a bundle, broad verification requires an executed focused test", t => {
  const { task, commit, clone } = fixture(t);
  const { workspace, bundle, run } = task();
  assert.equal(run("init").status, 0);
  for (const code of [1, 2]) {
    writeFileSync(join(workspace, "exit"), String(code));
    commit(workspace);
    const result = run("verify");
    assert.equal(result.status, code);
    assert.equal(existsSync(bundle), false);
  }
  writeFileSync(join(workspace, file), 'throw Error("fail")');
  commit(workspace);
  assert.equal(run("verify", ["--test", file]).status, 1);
  assert.equal(existsSync(bundle), false);
  writeFileSync(join(workspace, file), 'import test from "node:test"; test("ok", () => {});');
  const head = commit(workspace);
  const result = run("verify", ["--test", file]);
  assert.equal(result.status, 2, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).focused, [file]);
  assert.equal(JSON.parse(result.stdout).ci, "required");
  assert.equal(existsSync(bundle), true);
  git(clone, "update-ref", "refs/remotes/origin/local-stable", head);
  assert.match(run("verify").stderr, /base changed/);
});

test("a clean commit and its evidence travel as an incremental bundle", async t => {
  const { task, commit, clone, root, scan } = fixture(t);
  const options = task();
  const { run, workspace } = options;
  assert.equal(run("init").status, 0);
  writeFileSync(join(workspace, "exit"), "0");
  writeFileSync(join(workspace, file), readFileSync(import.meta.filename));
  const dynamic = ["Authorization", "Bearer " + "${token}"].join(": ");
  writeFileSync(join(workspace, "header.ts"), "const header = `" + dynamic + "`;");
  const head = commit(workspace);
  const result = run("verify");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).head, head);
  const bare = join(root, "bare");
  mkdirSync(bare);
  git(bare, "init", "--bare", "--template=");
  git(bare, "fetch", "--no-tags", "--depth=1", clone, "refs/heads/local-stable:refs/remotes/origin/local-stable");
  const outbound = { ...options, head, repoId, company: randomUUID(), project: randomUUID(), title: "Improve tests", slug: "test-improvement",
    gitleaks: scan, evidence: join(root, "receipt.json") };
  importTask(bare, outbound);
  scanOutgoing(bare, outbound, "Public description");
  for (const key of ["auth", "key", "token", "cookie"]) {
    const value = "demo".repeat(3);
    assert.throws(() => scanOutgoing(bare, outbound, "Example: " + key + "=" + value), /private/);
    assert.throws(() => scanOutgoing(bare, outbound, "Example: " + key + ": " + value), /private/);
  }
  for (const scheme of ["Bearer", "Basic"]) {
    const header = ["Authorization", scheme + " " + "demo".repeat(3)].join(": ");
    assert.throws(() => scanOutgoing(bare, outbound, header), /private/);
  }
  assert.throws(() => scanOutgoing(bare, outbound, "See refs/heads/codex/worker-scratch"), /private/);
  assert.throws(() => scanOutgoing(bare, outbound, "Private issue " + options.issue), /private/);
  assert.throws(() => scanOutgoing(bare, { ...outbound, gitleaks: join(root, "missing") }, "test"), /scan/);
  assert.throws(() => importTask(bare, { ...outbound, issue: randomUUID() }), /Unexpected task bundle/);
  writeFileSync(outbound.evidence, result.stdout, { mode: 0o600 });
  await assert.rejects(publish({ ...outbound, head: "f".repeat(40) }), /stale/);
  writeFileSync(outbound.evidence, JSON.stringify({ ...JSON.parse(result.stdout), exit: 2 }));
  await assert.rejects(publish(outbound), /stale/);
});

test("public paths exclude credential stores, private keys, archives and backups", () => {
  for (const file of ["auth.json", "client/.codex/session.txt", ".claude/project.md", ".env.test", ".envrc",
    ".npmrc", "nested/.NETRC", "config/credentials", "configs/credentials.json", "nested/.git-credentials",
    ".github/workflows/check.yml", ".github/Workflows/deploy.yaml",
    "auth/private.pem", "deploy.P8", "id_ecdsa", "id_rsa.pub", "deploy.ppk", "key.pfx", "client.p12",
    "service-account.json", "private.asc", ".token", "archive.tar", "bundle.7z", "copy.tar.xz", "keys.zip", "data.sqlite3"]) {
    assert.equal(isForbiddenPath(file), true, file);
  }
  for (const file of ["src/auth.ts", "scripts/self-development/delivery.test.mjs", "docs/api-key.md"]) {
    assert.equal(isForbiddenPath(file), false, file);
  }
});

test("publish CLI requires a positive, safe decimal repository ID", t => {
  const { root } = fixture(t);
  const inputs = { repo, api, issue: randomUUID(), company: randomUUID(), project: randomUUID(),
    base: "a".repeat(40), head: "b".repeat(40), title: "Example", slug: "example", bundle: root, evidence: root, body: root };
  const args = Object.entries(inputs).flatMap(([key, value]) => ["--" + key, value]);
  for (const id of [undefined, "0", "-1", "1.2", "1e2", "9007199254740992", "11"]) {
    const result = spawnSync(process.execPath, [script, "publish", ...args, ...(id ? ["--repo-id=" + id] : [])],
      { env: environment(root), cwd: root, encoding: "utf8" });
    assert.equal(result.status, 1);
    assert.match(result.stderr, id === "11" ? /evidence/ : /repo-id/);
  }
});

test("private commit email is rejected without echoing the address", t => {
  const { task, commit, scan } = fixture(t);
  const { workspace, issue, base } = task();
  writeFileSync(join(workspace, file), "export const harmless = true;");
  const email = "developer@example.invalid";
  const head = commit(workspace, "public change", email);
  assert.throws(() => scanOutgoing(workspace, { head, base, issue, company: randomUUID(), project: randomUUID(),
    title: "Public test", slug: "public-test", gitleaks: scan }, "outbound"),
    error => /noreply/.test(error.message) && !error.message.includes(email));
});

const assignment = (name, value) => `const ${name} = ${JSON.stringify(value)};`;
for (const [path, value, reason] of [
  ["fixture.txt", secret, /scan/], [".env.test", "example", /Forbidden/], ["auth.json", "{}", /Forbidden/],
  ["settings.json", JSON.stringify({ nested: { refresh_token: randomUUID() } }), /private/],
  ["plain.txt", "SERVICE_API_KEY=" + randomUUID(), /private/],
  ["source.mjs", assignment("apiKey", randomUUID()), /private/],
  ["client.js", assignment("key", randomUUID()), /private/],
  ["client.ts", assignment("auth", randomUUID()).replaceAll('"', "`"), /private/],
  ["client.test.ts", assignment("secret", randomUUID().replace(/[^a-z]/g, "") + "value"), /private/],
  ["request.js", `const request = ${JSON.stringify({ cookie: randomUUID() })};`, /private/],
  ["local.env", "SAMPLE=true", /Forbidden/],
  [".pgpass", "fixture", /Forbidden/],
]) {
  test("scan stops a removed intermediate " + path, t => {
    const { task, commit, scan } = fixture(t);
    const { workspace, issue, base } = task();
    writeFileSync(join(workspace, path), value);
    commit(workspace);
    unlinkSync(join(workspace, path));
    const head = commit(workspace);
    assert.throws(() => scanOutgoing(workspace, { head, base, issue, company: randomUUID(), project: randomUUID(),
      title: "Public test", slug: "public-test", gitleaks: scan }, "outbound"), reason);
  });
}

test("trusted publication sends only the approved ref, opens a draft and links the task", async t => {
  const { root, clone, task, commit, scan, command } = fixture(t);
  const { workspace, issue, bundle, base } = task();
  writeFileSync(join(workspace, file), 'import test from "node:test"; test("ok", () => {});');
  const head = commit(workspace);
  git(workspace, "bundle", "create", bundle, taskRef(issue), "^" + base);
  const company = randomUUID(), project = randomUUID(), body = join(root, "pr.md"), evidence = join(root, "evidence");
  const slug = "improve-test", ref = "refs/heads/codex/" + slug;
  const receipt = { head, base, issue, repo, exit: 2, focused: [file], ci: "required" };
  writeFileSync(evidence, JSON.stringify(receipt), { mode: 0o600 });
  writeFileSync(body, ["Thinking Path", "Linked Issues or Issue Description", "What Changed", "Verification",
    "Risks", "Model Used", "Checklist"].map(title => "## " + title + "\n\nPublic text\n").join("\n"));
  const options = { api, company, project, repo, repoId, issue, head, base, bundle, evidence, slug, title: "Test", body, gitleaks: scan };
  const records = [];
  let issueReads = 0;
  let cancelBeforePush = false;
  t.mock.method(globalThis, "fetch", async (url, request) => {
    if (url.endsWith("/companies/" + company)) return Response.json({ id: company, status: "active" });
    if (url.endsWith("/projects/" + project)) return Response.json({
      id: project, companyId: company, executionWorkspacePolicy: {
        enabled: true, defaultMode: "isolated_workspace", allowIssueOverride: false,
        workspaceStrategy: { type: "git_worktree", baseRef: "origin/local-stable", branchTemplate: "codex/{{issue.id}}" },
      }, workspaces: [{ isPrimary: true, cwd: clone, sourceType: "local_path", repoUrl: origin(repo), repoRef: "origin/local-stable" }],
    });
    if (url.endsWith("/issues/" + issue)) {
      const status = cancelBeforePush && ++issueReads > 1 ? "cancelled" : "in_progress";
      return Response.json({ id: issue, companyId: company, projectId: project, status });
    }
    assert.equal(url, api + "/api/issues/" + issue + "/work-products");
    if (request.method === "GET") return Response.json(records);
    records.push({ ...JSON.parse(request.body), id: randomUUID(), companyId: company, issueId: issue });
    return Response.json(records.at(-1));
  });
  const writes = join(root, "writes");
  command("git", `
    const fs = require("node:fs"), args = process.argv.slice(2);
    if (args.includes("push")) {
      if (!process.env.GH_TOKEN || args.at(-1) !== "${head}:${ref}" || args.at(-2) !== "${origin(repo)}") process.exit(1);
      fs.writeFileSync(${JSON.stringify(writes)}, "push", { flag: "wx" });
    } else {
      if (process.env.GH_TOKEN) process.exit(1);
      if (args.includes("fetch") || args.includes("ls-remote")) args[args.indexOf("${origin(repo)}")] = ${JSON.stringify(clone)};
      if (args.includes("ls-remote") && args.at(-1) === "${ref}" && fs.existsSync(${JSON.stringify(writes)})) {
        console.log("${head}\\t${ref}");
      } else {
        process.env.PATH = process.env.PATH.split(":").slice(1).join(":");
        process.exit(require("node:child_process").spawnSync("git", args, { stdio: "inherit" }).status ?? 1);
      }
    }
  `);
  command("gh", `
    const fs = require("node:fs"), path = process.argv[5], file = ${JSON.stringify(writes)};
    if (!process.env.GH_TOKEN) process.exit(1);
    const repo = { id: 11, full_name: "${repo}", visibility: "public" };
    const pr = { number: 7, base: { repo, ref: "local-stable", sha: "${base}" }, head: { repo, ref: "codex/${slug}", sha: "${head}" } };
    if (path === "repos/${repo}") console.log(JSON.stringify(repo));
    else if (path.includes("?")) console.log(JSON.stringify(fs.readFileSync(file, "utf8") === "pushPR" ? [pr] : []));
    else {
      const data = JSON.parse(fs.readFileSync(0, "utf8"));
      if (!data.draft || data.head !== "codex/${slug}" || data.base !== "local-stable") process.exit(1);
      fs.appendFileSync(file, "PR");
      console.log(JSON.stringify(pr));
    }
  `);
  const previous = process.env;
  process.env = { ...environment(root), GH_TOKEN: secret, PATH: join(root, "bin") + ":" + previous.PATH };
  t.after(() => { process.env = previous; });
  await assert.rejects(publish({ ...options, repoId: repoId + 1 }), /approved public repository/);
  assert.equal(existsSync(writes), false);
  cancelBeforePush = true;
  await assert.rejects(publish(options), /scope/);
  assert.equal(existsSync(writes), false);
  cancelBeforePush = false;
  await assert.rejects(publish({ ...options, clone: root }), /checkout changed/);
  const bindings = [];
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await publish(options, { onPullRequest(pin) {
      assert.equal(records.length, attempt);
      bindings.push(pin);
    } });
    assert.equal(result.url, "https://github.com/example/paperclip/pull/7");
  }
  assert.deepEqual(bindings, Array(2).fill({ issue, number: 7, head, base, branch: "codex/" + slug }));
  assert.equal(readFileSync(writes, "utf8"), "pushPR");
  assert.equal(records.length, 1);
  assert.equal(records[0].metadata.checks.exit, 2);
  assert.match(records[0].summary, /Broad verification required/);
});
