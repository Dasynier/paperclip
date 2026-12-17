import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { promisify } from "node:util";
import { digestPayload } from "./payload.mjs";
import { prepareCandidate } from "./prepare.mjs";

const execute = promisify(execFile);
// The default per-user Darwin temp path can exceed the tsx Unix socket limit.
const temp = fs.realpathSync(os.tmpdir());
const root = fs.mkdtempSync(path.join(Buffer.byteLength(temp) > 34 ? fs.realpathSync("/tmp") : temp, "p"));
const repo = "example/paperclip";
const repoId = 123;
const version = "0.3.1";
const lockfile = "lockfileVersion: '9.0'\n";
const repository = path.join(root, "repository");
const write = (file, data, mode = 0o644) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof data === "string" ? data : JSON.stringify(data), { mode });
};
const read = file => fs.readFileSync(file, "utf8");
const git = (...args) => execFileSync("git", args, {
  cwd: repository, env: { HOME: root, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1" }, encoding: "utf8",
}).trim();
const archive = sha => path.join(root, sha + ".tar.gz");
let approved, newer, escape, dirty;

function commit(label) {
  git("add", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "commit", "-qm", label);
  const sha = git("rev-parse", "HEAD");
  git("archive", "--format=tar.gz", `--prefix=paperclip-${sha}/`, "--output", archive(sha), sha);
  return sha;
}

before(() => {
  fs.mkdirSync(repository);
  git("init", "-q", "-b", "stable");
  write(path.join(repository, "package.json"), { packageManager: "pnpm@9.15.4" });
  write(path.join(repository, "pnpm-lock.yaml"), lockfile);
  write(path.join(repository, "cli/package.json"), { name: "paperclipai", version, files: ["dist"] });
  write(path.join(repository, "sdk/package.json"), { name: "@paperclipai/plugin-sdk", version: "1.0.0" });
  write(path.join(repository, "server/package.json"), {
    name: "@paperclipai/server", version, files: ["dist", "ui-dist", "skills"],
    dependencies: { "@paperclipai/plugin-sdk": "workspace:*" }, bundleDependencies: ["fixture"],
    scripts: { prepack: "exit 1", postinstall: "node -e \"require('node:fs').writeFileSync('rebuilt','ok')\"" },
  });
  write(path.join(repository, "scripts/release-package-manifest.json"), [
    { dir: "server", name: "@paperclipai/server" }, { dir: "sdk", name: "@paperclipai/plugin-sdk" },
  ]);
  write(path.join(repository, "packages/paperclip-runner/acpx-profiles.json"), {
    profiles: { codex: { agentRuntimeVersion: "1.2.3" } },
  });
  write(path.join(repository, "skills/demo/SKILL.md"), "approved skill");
  approved = commit("A");
  write(path.join(repository, "skills/demo/SKILL.md"), "newer skill");
  newer = commit("B");
  git("switch", "-qc", "invalid");
  fs.symlinkSync("../outside", path.join(repository, "outside"));
  escape = commit("external link");
  write(path.join(repository, "server/dist/stale.js"), "stale");
  dirty = commit("stale output");
});
after(() => fs.rmSync(root, { recursive: true, force: true }));

// Real Git archives, tar extraction and CLI + daemon smoke. Stub only the
// compiler, remote dependency graph and the external Codex runtime.
function fixture({ realNpm = false, fault } = {}) {
  const dir = fs.mkdtempSync(path.join(root, "f"));
  const options = {
    repo, repoId, sha: approved, archivePath: archive(approved),
    installRoot: path.join(dir, "installs"), scratchRoot: path.join(dir, "b"), cacheRoot: path.join(dir, "cache"),
  };
  fs.symlinkSync("old", path.join(dir, "current"));
  write(path.join(dir, "install.json"), "old manifest");
  const calls = [];
  const runCommand = async (file, args, settings) => {
    const { cwd, env } = settings;
    calls.push({ file, args, cwd, env });
    const out = (stdout = "") => ({ stdout, stderr: "" });
    const npm = argv => execute("npm", [...argv, "--offline"], settings);
    if (file === "/usr/bin/tar") return execute(file, args, settings);
    if (file === "corepack" && args.includes("--version")) return out("9.15.4\n");
    if (["cargo", "rustc", "npm"].includes(file) && args[0] === "--version") return out("1.2.3");
    if (file === "corepack" && args[1] === "install") {
      if (fault === "frozen") throw Object.assign(new Error("install failed"), { stderr: "fixture lock mismatch" });
      if (fault === "lock") write(path.join(cwd, "pnpm-lock.yaml"), "modified");
    }
    if (file === "bash") {
      write(path.join(cwd, "cli/dist/index.js"), `console.log("${fault === "cli" ? "wrong" : version}")\n`);
    }
    if (args.at(-1) === "build") {
      const dist = path.join(cwd, "server/dist");
      write(path.join(dist, "index.js"), "export {}");
      if (fault !== "missing stamp") write(path.join(dist, "build-info.json"), { commit: fault === "stamp" ? newer : env.PAPERCLIP_BUILD_COMMIT });
      const runner = path.join(dist, "vendor/paperclip-runner");
      write(path.join(runner, "index.js"), "export {}");
      if (fault !== "runner") write(path.join(runner, "bin/paperclip-runnerd"), '#!/usr/bin/env node\nconsole.log(JSON.stringify({binaryContractVersion:1}))\n', 0o755);
    }
    if (args.at(-1) === "prepare:ui-dist" && fault !== "ui") write(path.join(cwd, "server/ui-dist/index.html"), "<main>demo</main>");
    if (file === process.execPath && args[0].endsWith("prepare-bundled-package.mjs")) {
      fs.cpSync(args[1], args[2], { recursive: true });
      const manifest = path.join(args[2], "package.json");
      const pkg = JSON.parse(read(manifest));
      pkg.dependencies["@paperclipai/plugin-sdk"] = version;
      delete pkg.bundleDependencies;
      write(manifest, pkg);
    }
    if (args.includes("pack")) {
      const packageDir = file === "corepack" ? path.join(cwd, "sdk") : args[1].startsWith("--") ? cwd : args[1];
      const { name, version } = JSON.parse(read(path.join(packageDir, "package.json")));
      if (realNpm) return npm(file === "corepack" ? ["pack", packageDir, "--pack-destination", args.at(-1)] : args);
      write(path.join(args.at(-1), `${name.replace(/^@/, "").replace("/", "-")}-${version}.tgz`), packageDir);
    }
    if (file === "npm" && args[0] === "install") {
      if (realNpm) return npm(args);
      const packages = {};
      for (const tarball of args.filter(arg => arg.endsWith(".tgz"))) {
        const directory = read(tarball);
        const { name } = JSON.parse(read(path.join(directory, "package.json")));
        packages[`node_modules/${name}`] = { resolved: "file:" + path.relative(cwd, tarball) };
        fs.cpSync(directory, path.join(cwd, "node_modules", name), { recursive: true });
      }
      if (fault === "registry fallback") {
        packages["node_modules/@paperclipai/server/node_modules/@paperclipai/plugin-sdk"] = { resolved: "https://example.com/plugin.tgz" };
      }
      write(path.join(cwd, "package-lock.json"), { packages });
    }
    if (file === "npm" && args[0] === "rebuild") {
      if (realNpm) return npm(args);
      for (const name of ["postgres", "initdb"]) {
        write(path.join(cwd, "node_modules/@embedded-postgres", process.platform + "-" + process.arch, "native/bin", name), "test", 0o700);
      }
      if (fault === "consumer lock") write(path.join(cwd, "package-lock.json"), "modified");
      if (fault === "link") fs.symlinkSync("../outside", path.join(cwd, "escape"));
    }
    if (file === process.execPath && args[0].endsWith("codex-probe.mjs")) {
      return out(JSON.stringify({ pinnedCodexCommandVerified: fault !== "codex", installedCodexVersion: "codex-cli 1.2.3" }));
    }
    if (file.endsWith("paperclip-runnerd") || args[0].endsWith("/dist/index.js")) return execute(file, args, settings);
    return out();
  };
  function unchanged() {
    assert.equal(fs.readlinkSync(path.join(dir, "current")), "old");
    assert.equal(read(path.join(dir, "install.json")), "old manifest");
  }
  return { options, calls, runCommand, unchanged };
}

test("an advancing branch cannot replace the approved archive, even with identical versions", async () => {
  const { options, runCommand, calls, unchanged } = fixture({ realNpm: true });
  delete options.archivePath;
  const requests = [];
  const fetchImpl = async (url, init) => {
    assert.equal(init.redirect, "error");
    requests.push(url);
    return url.startsWith("https://api.") ? Response.json({ id: repoId, full_name: repo }) : new Response(fs.readFileSync(archive(approved)));
  };
  const previous = process.env;
  process.env = { ...previous, GH_TOKEN: "fixture", DATABASE_URL: "fixture", NODE_ENV: "production", GIT_DIR: repository };
  let result;
  try {
    result = await prepareCandidate(options, { fetchImpl, runCommand });
  } catch (error) {
    assert.fail(error.logPath ? read(error.logPath) : error.message);
  } finally {
    process.env = previous;
  }
  assert.equal(git("rev-parse", "stable"), newer);
  assert.deepEqual(requests, [`https://api.github.com/repos/${repo}`, `https://codeload.github.com/${repo}/tar.gz/${approved}`]);
  assert.ok(Object.isFrozen(result));
  assert.equal(result.repoId, repoId);
  assert.equal(result.sha, approved);
  assert.equal(result.version, version);
  assert.equal(result.payloadPath, path.join(options.installRoot, "git", approved));
  assert.equal(result.lockSha256, createHash("sha256").update(lockfile).digest("hex"));
  assert.equal(result.tools.pnpm, "9.15.4");
  assert.match(result.digest, /^[a-f0-9]{64}$/);
  assert.equal(digestPayload(result.payloadPath), result.digest);
  const server = path.join(result.payloadPath, "node_modules/@paperclipai/server");
  assert.equal(JSON.parse(read(path.join(server, "package.json"))).dependencies["@paperclipai/plugin-sdk"], "1.0.0");
  assert.equal(read(path.join(server, "skills/demo/SKILL.md")), "approved skill");
  assert.equal(read(path.join(server, "rebuilt")), "ok");
  assert.ok(calls.some(({ args }) => args.join(" ") === "pnpm install --frozen-lockfile"));
  assert.ok(calls.some(({ args }) => args.includes("--workspace-concurrency=2") && args.includes("@paperclipai/server...")));
  for (const { env } of calls) {
    for (const name of ["GH_TOKEN", "GITHUB_TOKEN", "NODE_OPTIONS", "NODE_ENV", "GIT_DIR", "DATABASE_URL", "PAPERCLIP_HOME"]) {
      assert.equal(env[name], undefined, name);
    }
    assert.ok(env.HOME.startsWith(options.scratchRoot + path.sep));
  }
  assert.equal(calls.find(call => call.file === "bash").env.CARGO_HOME, path.join(options.cacheRoot, "cargo"));
  const compiler = calls.find(call => call.file === "bash").env;
  assert.equal(compiler.PAPERCLIP_TYPECHECK_LOW_MEMORY, "1");
  assert.equal(compiler.PAPERCLIP_TSC_EMIT_ONLY, undefined);
  assert.equal(calls.at(-1).env.PAPERCLIP_BUILD_COMMIT, undefined);
  write(path.join(server, "dist/index.js"), "tampered");
  assert.notEqual(digestPayload(result.payloadPath), result.digest);
  await assert.rejects(prepareCandidate(options, { fetchImpl, runCommand }), /existing Git payload/);
  assert.equal(requests.length, 2);
  unchanged();
});

test("embedded PostgreSQL can start from a read-only package without changing its digest", async () => {
  const { options, runCommand } = fixture();
  const result = await prepareCandidate(options, { runCommand });
  for (const name of ["postgres", "initdb"]) {
    const file = path.join(result.payloadPath, "node_modules/@embedded-postgres", process.platform + "-" + process.arch, "native/bin", name);
    assert.equal(fs.statSync(file).mode & 0o555, 0o555);
  }
  assert.equal(digestPayload(result.payloadPath), result.digest);
});

test("an oversized tsx socket path fails before starting the build", async () => {
  const { options, runCommand, calls, unchanged } = fixture();
  options.scratchRoot = path.join(options.scratchRoot, "long-directory-".repeat(4));
  await assert.rejects(prepareCandidate(options, { runCommand }), error => {
    assert.match(read(error.logPath), /shorter scratch directory/);
    return true;
  });
  assert.deepEqual(calls, []);
  unchanged();
});

test("rejects unapproved sources before checkout code executes", async () => {
  const { options, runCommand, calls, unchanged } = fixture();
  for (const sha of ["stable", approved.slice(0, 12)]) {
    await assert.rejects(prepareCandidate({ ...options, sha }), /full approved commit SHA/);
  }
  await assert.rejects(prepareCandidate({ ...options, repo: "../paperclip" }), /owner\/name/);
  const fetchImpl = async () => Response.json({ id: repoId + 1, full_name: repo });
  await assert.rejects(prepareCandidate({ ...options, archivePath: undefined }, { fetchImpl, runCommand }), /source verification/);
  for (const sha of [approved, dirty, escape]) {
    const archivePath = archive(sha === approved ? newer : sha);
    await assert.rejects(prepareCandidate({ ...options, sha, archivePath }, { runCommand }), /source verification/);
  }
  assert.ok(calls.every(({ file }) => file === "/usr/bin/tar"));
  unchanged();
});

for (const fault of ["frozen", "lock", "consumer lock", "registry fallback", "missing stamp", "stamp", "ui", "runner", "cli", "codex", "link"]) {
  test(`rejects a failed ${fault} check and leaves no candidate`, async () => {
    const { options, runCommand, unchanged } = fixture({ fault });
    write(path.join(options.cacheRoot, "retained"), "cache");
    await assert.rejects(prepareCandidate(options, { runCommand }), error => {
      assert.equal(fs.statSync(error.logPath).mode & 0o777, 0o600);
      const log = read(error.logPath).trim().split("\n").map(line => JSON.parse(line));
      assert.equal(log.at(-1).phase, ["frozen", "lock"].includes(fault) ? "workspace build"
        : ["consumer lock", "registry fallback"].includes(fault) ? "package installation" : "payload verification");
      if (fault === "frozen") {
        assert.ok(log.some(event => event.stderr === "fixture lock mismatch"));
        assert.ok(!error.message.includes("fixture lock mismatch"));
      }
      return true;
    });
    assert.deepEqual(fs.readdirSync(path.join(options.installRoot, "git")), []);
    assert.equal(read(path.join(options.cacheRoot, "retained")), "cache");
    unchanged();
  });
}

test("payload digest covers names, contents, executable modes, links and empty directories independent of location", () => {
  const tree = path.join(root, "tree");
  const copy = path.join(root, "copy");
  write(path.join(tree, "binary"), "one", 0o755);
  write(path.join(tree, ".hidden"), "two");
  fs.symlinkSync("binary", path.join(tree, "link"));
  fs.cpSync(tree, copy, { recursive: true, verbatimSymlinks: true });
  const digest = digestPayload(tree);
  assert.equal(digestPayload(copy), digest);
  fs.chmodSync(path.join(copy, "binary"), 0o644);
  assert.notEqual(digestPayload(copy), digest);
  fs.chmodSync(path.join(copy, "binary"), 0o755);
  fs.mkdirSync(path.join(copy, "empty"));
  assert.notEqual(digestPayload(copy), digest);
  fs.rmdirSync(path.join(copy, "empty"));
  fs.unlinkSync(path.join(copy, "link"));
  fs.symlinkSync(".hidden", path.join(copy, "link"));
  assert.notEqual(digestPayload(copy), digest);
  fs.symlinkSync("../tree/binary", path.join(copy, "escape"));
  assert.throws(() => digestPayload(copy), /escapes/);
  fs.unlinkSync(path.join(copy, "escape"));
  fs.symlinkSync("../copy/binary", path.join(copy, "reenter"));
  assert.throws(() => digestPayload(copy), /escapes/);
  fs.unlinkSync(path.join(copy, "reenter"));
  fs.linkSync(path.join(tree, "binary"), path.join(copy, "external"));
  assert.throws(() => digestPayload(copy), /Hard link escapes/);
});
