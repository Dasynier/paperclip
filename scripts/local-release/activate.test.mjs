import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { activateRelease, recoverRelease } from "./activate.mjs";
import { compareMigrations } from "./migration.mjs";
import { readJson, store, writeJson } from "./store.mjs";

const sha = "1".repeat(40);
const oldSha = "2".repeat(40);
const version = "1.0.0";
const sql = "create table example (id int);";
const hash = text => createHash("sha256").update(text).digest("hex");
const file = (root, name, data) => {
  fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
  fs.writeFileSync(path.join(root, name), typeof data === "string" ? data : JSON.stringify(data));
};

// The release-preparation package tests the production tree digest separately.
function digestPayload(root) {
  const digest = createHash("sha256");
  for (const name of fs.readdirSync(root, { recursive: true }).sort()) {
    const file = path.join(root, name);
    if (fs.lstatSync(file).isFile()) digest.update(name).update(fs.readFileSync(file));
  }
  return digest.digest("hex");
}

const fakeCli = `
const fs = require("node:fs");
const path = require("node:path");
const { gzipSync } = require("node:zlib");
const [command, configFlag, configPath, dirFlag, backupDir, jsonFlag] = process.argv.slice(2);
if (command !== "db:backup" || configFlag !== "--config" || configPath !== process.env.PAPERCLIP_CONFIG ||
    dirFlag !== "--dir" || jsonFlag !== "--json" || process.env.DATABASE_URL || process.env.PRIVATE_RELEASE) process.exit(4);
const backupFile = path.join(backupDir, "test.sql.gz");
const mode = process.env.PAPERCLIP_INSTANCE_ID;
if (mode === "backupFailure") process.exit(5);
const data = gzipSync("CREATE TABLE __drizzle_migrations; CREATE TABLE heartbeat_runs; COMMIT;");
fs.writeFileSync(backupFile, mode === "corruptDump" ? Buffer.alloc(data.length) : data);
console.log("Backup saved:");
console.log(JSON.stringify({backupFile, backupDir, sizeBytes:data.length,
  connectionSource: mode === "wrongBackup" ? "DATABASE_URL" : "embedded-postgres@40123"}, null, 2));
console.log("Backup completed.");
`;

function payload(root, commit) {
  const modules = path.join(root, "node_modules");
  file(modules, "paperclipai/package.json", { version });
  file(modules, "paperclipai/dist/index.js", fakeCli);
  file(modules, "@paperclipai/server/dist/build-info.json", { commit });
  file(modules, "@paperclipai/db/dist/migrations/meta/_journal.json",
    { entries: [{ idx: 0, tag: "0000_first", when: 123 }] });
  file(modules, "@paperclipai/db/dist/migrations/0000_first.sql", sql);
}

async function fixture(t, instanceId = "exercise") {
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pc-switch-")));
  const installHome = path.join(temp, "install");
  const instanceHome = path.join(temp, "instance");
  const root = path.join(instanceHome, "instances", instanceId);
  const cwd = path.join(temp, "empty");
  const configPath = path.join(root, "config.json");
  const stateDir = path.join(temp, "controller");
  const paths = store.resolveInstallStorePaths({ paperclipHome: installHome });
  fs.mkdirSync(cwd);
  store.initializeInstallStore(paths);
  const previous = store.payloadPathFor(paths, "npm", version);
  const next = store.payloadPathFor(paths, "git", sha);
  payload(previous, oldSha);
  payload(next, sha);
  const manifest = store.buildNextManifest({
    source: "npm", channel: "latest", version, payloadPath: previous, installedAt: new Date(0).toISOString(),
  }, null);
  store.writeInstallManifestAtomic(manifest, paths);
  store.flipCurrentAtomic(previous, paths);
  const candidate = {
    repo: "org/example", repoId: 123, sha, payloadPath: next, digest: digestPayload(next), version,
    lockSha256: hash("lockfile"),
  };
  const db = path.join(root, "db");
  const intent = path.join(root, "hot-restart-intent.json");
  const report = path.join(root, "hot-restart-report.json");
  const legacy = path.join(instanceHome, "hot-restart-intent.json");
  const journal = path.join(stateDir, "release.json");
  file(db, "global/pg_control", "last clean shutdown");
  file(root, ".env", "FIXTURE=1");
  file(root, "secrets/master.key", "synthetic");
  file(root, "data/storage/attachment", "example");
  file(temp, "service.plist", "synthetic launch settings");
  const f = {
    temp, root, journal, intent, report, legacy, db, previous, next, paths, manifest,
    pid: process.pid, startedAt: new Date(100).toISOString(), commit: oldSha,
    lease: null, activeRuns: 0, pendingWakes: 0, events: [], phases: [], requests: [],
    database: {
      name: "paperclip", directory: db, port: 40123, hashes: [hash(sql)], plugins: false,
      active: 0, total: "1", latest: "2026-01-01",
    },
  };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const json = data => res.end(JSON.stringify(data));
    f.requests.push(req.method + " " + url.pathname);
    if (req.headers.authorization !== "Bearer test-token") return res.writeHead(403).end();
    if (url.pathname === "/api/health") {
      return json({ status: "ok", serverVersion: version, commit: f.commit, serverInfo: { processStartedAt: f.startedAt } });
    }
    if (url.pathname !== "/api/instance/task-drain") return res.writeHead(404).end();
    if (req.method === "POST") {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      if (body.purpose !== "idle" || f.lease) return res.writeHead(409).end();
      const now = Date.now();
      f.lease = { startedAt: new Date(now).toISOString(), expiresAt: new Date(now + body.ttlMs).toISOString(), ownerId: "ours" };
      return json(f.lease);
    }
    if (req.method === "DELETE") {
      if (f.lease?.ownerId !== url.searchParams.get("ownerId")) return res.writeHead(409).end();
      f.lease = null;
      return json({ wasActive: true });
    }
    const { activeRuns, pendingWakes } = f;
    const draining = !!f.lease;
    const quiescent = activeRuns === 0 && pendingWakes === 0;
    const result = { draining, quiescent, activeRuns, pendingWakes, ...f.lease };
    if (url.searchParams.has("upgradeReadiness")) {
      result.upgradeReadiness = {
        ready: !draining && quiescent, draining, truncated: false, activeRuns, pendingWakes,
        blockingRuns: 0, retainedBlockedRuns: 0, ...f.readiness,
      };
    }
    return json(result);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.close();
    server.closeAllConnections();
    fs.rmSync(temp, { force: true, recursive: true });
  });
  const port = server.address().port;
  file(root, "config.json", {
    database: { mode: "embedded-postgres", embeddedPostgresDataDir: db, embeddedPostgresPort: 40123 },
    storage: { provider: "local_disk", localDisk: { baseDir: path.join(root, "data/storage") } },
    secrets: { provider: "local_encrypted", localEncrypted: { keyFilePath: path.join(root, "secrets/master.key") } },
    server: { host: "127.0.0.1", port },
  });
  const supervisor = {
    async status() { return f.pid ? { pid: f.pid } : null; },
    async stop(identity) {
      assert.deepEqual(identity, { pid: f.pid, startedAt: f.startedAt });
      const pending = readJson(intent);
      assert.equal(pending.previousServerPid, f.pid);
      assert.equal(pending.previousServerIdentity, f.startedAt);
      assert.equal(f.lease.ownerId, "ours");
      const snapshot = { capturedAt: new Date().toISOString(), signal: "SIGTERM", activeRuns: [] };
      for (const target of [intent, legacy]) writeJson(target, { ...pending, shutdownSnapshot: snapshot });
      f.events.push("stop");
      f.pid = null;
      f.lease = null;
    },
    async start({ payloadPath, rollback }) {
      assert.equal(f.pid, null);
      assert.equal(fs.realpathSync(paths.currentPath), payloadPath);
      assert.equal(readJson(paths.manifestPath).payloadPath, payloadPath);
      f.events.push(rollback ? "old" : "new");
      if (rollback ? f.failRollback : f.failLaunch) throw new Error("private child diagnostics");
      f.pid = rollback ? process.pid + 100000 : process.ppid;
      f.startedAt = new Date().toISOString();
      f.commit = rollback ? oldSha : sha;
      const pending = readJson(intent);
      writeJson(report, {
        version: 1, requestedAt: pending.requestedAt, completedAt: f.startedAt,
        previousServerPid: pending.previousServerPid, previousServerVersion: version, newServerPid: f.pid,
        newServerVersion: version, lostRunIds: [], adoptedRunIds: [], finalizedWhileDownRunIds: [],
        runs: [], skippedRunIds: [], drainRequired: false, drainReason: null, ...f.reportPatch,
      });
      fs.unlinkSync(intent);
      fs.unlinkSync(legacy);
    },
  };
  f.opts = {
    candidate, requestId: "test-1", expectedCurrentDigest: digestPayload(previous), digestPayload, supervisor,
    authorize: async () => true, compatibility: async () => true,
    inspectDatabase: async () => structuredClone(f.database), smoke: async () => true,
    installHome, instanceHome, instanceId, configPath, stateDir, baseUrl: "http://127.0.0.1:" + port,
    apiKey: "test-token", cwd, env: { PRIVATE_RELEASE: "private" }, backupPaths: [path.join(temp, "service.plist")],
    onPhase: phase => f.phases.push(phase), reportTimeoutMs: 0, startTimeoutMs: 0,
  };
  return f;
}

function previousIntact(f) {
  assert.equal(fs.realpathSync(f.paths.currentPath), f.previous);
  assert.deepEqual(readJson(f.paths.manifestPath), f.manifest);
  assert.equal(fs.existsSync(f.paths.lockPath), false);
  assert.equal(fs.existsSync(path.join(f.root, "hot-restart.lock")), false);
}

test("same version, new SHA is pinned after a confirmed handoff, even from an npm service reporting another cwd", async t => {
  const f = await fixture(t);
  f.commit = "a".repeat(40);
  const receipt = await activateRelease(f.opts);
  assert.equal(receipt.status, "deployed", JSON.stringify(receipt));
  assert.deepEqual(receipt.lostRunIds, []);
  assert.equal(receipt.runningSha, sha);
  assert.deepEqual(f.events, ["stop", "new"]);
  const manifest = readJson(f.paths.manifestPath);
  assert.equal(manifest.source, "git");
  assert.equal(manifest.channel, "pinned");
  assert.equal(manifest.sha, sha);
  assert.equal(manifest.ref, sha);
  assert.equal(manifest.repo, f.opts.candidate.repo);
  assert.equal(manifest.previous[0].payloadPath, f.previous);
  assert.equal(readJson(f.journal).lastGood.digest, f.opts.candidate.digest);
  assert.equal(fs.statSync(f.journal).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(f.journal, "utf8").includes("test-token"), false);
  for (const filename of ["config", "env", "key", "storage/attachment", "extra-0", "install.json"]) {
    assert.ok(fs.statSync(path.join(receipt.archiveDir, filename)).isFile());
  }
  assert.equal(digestPayload(readJson(path.join(receipt.archiveDir, "paths.json")).archive), f.opts.expectedCurrentDigest);
  assert.equal((await activateRelease({ ...f.opts, requestId: "test-2" })).duplicate, true);
  assert.deepEqual(await recoverRelease(f.opts), receipt);
  assert.deepEqual(f.events, ["stop", "new"]);
});

test("a child that cannot start restores the exact old payload once", async t => {
  const f = await fixture(t);
  f.failLaunch = true;
  const result = await activateRelease(f.opts);
  assert.equal(result.status, "rolled_back", JSON.stringify(result));
  previousIntact(f);
  assert.equal((await activateRelease(f.opts)).status, "rolled_back");
  assert.equal((await recoverRelease(f.opts)).status, "rolled_back");
  assert.deepEqual(f.events, ["stop", "new", "old"]);
  assert.equal(readJson(f.journal).lastGood.sha, oldSha);
  assert.equal(fs.readFileSync(f.journal, "utf8").includes("private child diagnostics"), false);
});

test("failed smoke of a live, idle candidate performs a second verified handoff", async t => {
  const f = await fixture(t);
  f.opts.smoke = async ({ rollback }) => rollback;
  const result = await activateRelease(f.opts);
  assert.equal(result.status, "rolled_back", JSON.stringify(result));
  previousIntact(f);
  assert.equal(result.reason, "smoke_failed");
  assert.deepEqual(f.events, ["stop", "new", "stop", "old"]);
});

for (const [description, mutation, reason] of [
  ["active execution", f => { f.activeRuns = 1; }, "instance_busy"],
  ["pending wake", f => { f.pendingWakes = 1; }, "instance_busy"],
  ["truncated scan", f => { f.readiness = { truncated: true }; }, "instance_busy"],
  ["unobserved run", f => { f.readiness = { activeRuns: 1 }; }, "instance_busy"],
  ["existing drain", f => { f.lease = { ownerId: "theirs" }; }, "instance_busy"],
  ["wrong actor", f => { f.opts.apiKey = "wrong"; }, "api_unavailable"],
  ["revoked authorization", f => { f.opts.authorize = async () => false; }, "authorization_changed"],
  ["incompatible state", f => { f.opts.compatibility = async () => false; }, "incompatible_run_state"],
  ["pending SQL", f => { f.database.hashes = []; }, "database_migrations"],
  ["plugin data", f => { f.database.plugins = true; }, "plugin_migrations"],
  ["stale deployment", f => { f.opts.expectedCurrentDigest = hash("earlier"); }, "payload_digest_mismatch"],
  ["replaced package", f => file(f.next, "tampered", "x"), "payload_digest_mismatch"],
  ["group-writable candidate root", f => fs.chmodSync(f.next, 0o775), "unsafe_payload_permissions"],
  ["publicly writable version parent", f => fs.chmodSync(path.dirname(f.next), 0o707), "unsafe_payload_permissions"],
  ["wrong database", f => { f.database.directory = f.root; }, "wrong_database"],
]) {
  test("does not drain or switch for " + description, async t => {
    const f = await fixture(t);
    mutation(f);
    const lease = f.lease;
    const receipt = await activateRelease(f.opts);
    assert.equal(receipt.reason, reason, JSON.stringify(receipt));
    previousIntact(f);
    assert.equal(f.lease, lease);
    assert.equal(f.requests.some(request => !request.startsWith("GET ")), false);
    assert.deepEqual(f.events, []);
  });
}

test("a permission change at the switch cannot expose a writable candidate", async t => {
  const f = await fixture(t);
  f.opts.onPhase = phase => {
    f.phases.push(phase);
    if (phase === "switching") fs.chmodSync(f.next, 0o777);
  };
  const result = await activateRelease(f.opts);
  assert.equal(result.reason, "unsafe_payload_permissions");
  previousIntact(f);
  assert.ok(!f.phases.includes("linked"));
  assert.deepEqual(f.events, []);
});

test("an idle retry follows one deferral and does not cancel or redispatch work", async t => {
  const f = await fixture(t);
  f.activeRuns = 1;
  assert.equal((await activateRelease(f.opts)).status, "deferred");
  assert.equal(f.activeRuns, 1);
  f.activeRuns = 0;
  assert.equal((await activateRelease(f.opts)).status, "deployed");
  assert.deepEqual(f.events, ["stop", "new"]);
});

test("re-checks authorization and the new package after the backup", async t => {
  for (const change of ["policy", "package"]) {
    const f = await fixture(t);
    let approvals = 0;
    f.opts.authorize = async () => {
      if (++approvals === 1) return true;
      if (change === "policy") return false;
      file(f.next, "mutated", "different");
      return true;
    };
    assert.equal((await activateRelease(f.opts)).reason,
      change === "policy" ? "authorization_changed" : "payload_digest_mismatch");
    previousIntact(f);
    assert.equal(f.lease, null);
    assert.deepEqual(f.events, []);
  }
});

test("never deletes a replaced lease or a lease on a different process", async t => {
  for (const field of ["startedAt", "ownerId", "process"]) {
    const f = await fixture(t);
    f.opts.onPhase = phase => {
      if (phase !== "backup") return;
      if (field === "process") f.startedAt = new Date().toISOString();
      else f.lease[field] = "other";
    };
    const result = await activateRelease(f.opts);
    assert.equal(result.status, "deferred");
    assert.equal(f.requests.some(request => request.startsWith("DELETE ")), false);
    previousIntact(f);
    assert.deepEqual(f.events, []);
  }
});

test("a lease that expires before renaming current leaves the old service alone", async t => {
  const f = await fixture(t);
  const now = Date.now;
  t.mock.method(Date, "now", () => now() + (f.phases.includes("switching") ? 120_000 : 0));
  const result = await activateRelease(f.opts);
  assert.equal(result.reason, "drain_expiring");
  previousIntact(f);
  assert.equal(fs.existsSync(f.intent), false);
  assert.equal(fs.existsSync(f.legacy), false);
  assert.deepEqual(f.events, []);
});

for (const instanceId of ["backupFailure", "wrongBackup", "corruptDump"]) {
  test("backup validation releases only our drain for " + instanceId, async t => {
    const f = await fixture(t, instanceId);
    const result = await activateRelease(f.opts);
    assert.equal(result.status, "failed");
    assert.equal(result.phase, "backup");
    previousIntact(f);
    assert.equal(f.lease, null);
    assert.deepEqual(f.events, []);
  });
}

test("the managed install lock and service restart lock exclude competing requests", async t => {
  const f = await fixture(t);
  await store.withInstallStoreLock(async () => {
    await assert.rejects(activateRelease(f.opts), /Another managed install/);
  }, f.paths);
  const lock = path.join(f.root, "hot-restart.lock");
  fs.writeFileSync(lock, process.pid + ":other-controller");
  await assert.rejects(activateRelease(f.opts), /Another managed install/);
  assert.equal(fs.readFileSync(lock, "utf8"), process.pid + ":other-controller");
  fs.unlinkSync(lock);
  assert.equal(fs.existsSync(f.journal), false);
  previousIntact(f);
});

for (const [caseName, patch, reason] of [
  ["stale", { requestedAt: new Date(0).toISOString() }, "missing_restart_report"],
  ["wrong process", { newServerPid: -1 }, "wrong_restart_report"],
  ["lost", { lostRunIds: ["private-run-id"] }, "lost_runs"],
  ["missing field", { lostRunIds: null }, "lost_runs"],
  ["skipped", { skippedRunIds: ["private-run-id"] }, "unexplained_runs"],
  ["unexplained", { runs: [{ classification: "adopted" }] }, "unexplained_runs"],
]) {
  test("restart report requires manual recovery without another restart when " + caseName, async t => {
    const f = await fixture(t);
    f.reportPatch = patch;
    const result = await activateRelease(f.opts);
    assert.equal(result.status, "manual");
    assert.equal(result.reason, reason);
    assert.equal(readJson(f.journal).lastGood, undefined);
    assert.deepEqual(await recoverRelease(f.opts), result);
    assert.deepEqual(f.events, ["stop", "new"]);
    assert.equal(JSON.stringify(result).includes("private-run-id"), false);
  });
}

test("does not roll back if the candidate admitted work during smoke testing", async t => {
  const f = await fixture(t);
  f.opts.smoke = async () => {
    f.database.total = "2";
    return false;
  };
  const result = await activateRelease(f.opts);
  assert.equal(result.status, "manual");
  assert.equal(result.reason, "new_runs");
  assert.deepEqual(f.events, ["stop", "new"]);
  assert.equal(f.lease, null);
  assert.equal(fs.realpathSync(f.paths.currentPath), f.next);
});

test("a failed old launch is terminal even if the same event is delivered again", async t => {
  const f = await fixture(t);
  f.failLaunch = f.failRollback = true;
  const receipt = await activateRelease(f.opts);
  assert.equal(receipt.status, "manual");
  previousIntact(f);
  assert.deepEqual(await activateRelease(f.opts), receipt);
  assert.deepEqual(await recoverRelease(f.opts), receipt);
  assert.deepEqual(f.events, ["stop", "new", "old"]);
});

test("changed on-disk database after failed launch prevents rollback", async t => {
  const f = await fixture(t);
  f.opts.supervisor.start = async () => {
    file(f.db, "global/pg_control", "checkpoint changed");
    throw new Error("failed after opening DB");
  };
  const result = await activateRelease(f.opts);
  assert.equal(result.status, "manual");
  assert.equal(result.reason, "database_checkpoint_changed");
  assert.equal(fs.realpathSync(f.paths.currentPath), f.next);
});

test("refuses untracked, modified and missing SQL, even if the app version did not change", async t => {
  const f = await fixture(t);
  const dir = path.join(f.next, "node_modules/@paperclipai/db/dist/migrations");
  const compare = () => compareMigrations(f.previous, f.next);
  assert.deepEqual(compare(), [hash(sql)]);
  file(dir, "extra.sql", "SELECT 1");
  assert.throws(compare, /untracked_migration/);
  fs.unlinkSync(path.join(dir, "extra.sql"));
  file(dir, "0000_first.sql", "SELECT 2");
  assert.throws(compare, /migration_change/);
  fs.unlinkSync(path.join(dir, "0000_first.sql"));
  assert.throws(compare, /ENOENT/);
});

// Exercise real process exit: no catch, no finally, both locks left behind.
// The parent owns the loopback fixture. No process receives a signal.
async function crashAt(f, phase) {
  const module = new URL("./activate.mjs", import.meta.url).href;
  const command = `
    import fs from "node:fs";
    import path from "node:path";
    import { createHash } from "node:crypto";
    import { activateRelease } from ${JSON.stringify(module)};
    ${digestPayload.toString()}
    const opts = ${JSON.stringify(f.opts)};
    const intent = ${JSON.stringify(f.intent)};
    const legacy = ${JSON.stringify(f.legacy)};
    const phase = ${JSON.stringify(phase)};
    let running = true;
    const supervisor = {
      status: () => running ? { pid: process.ppid } : null,
      stop: () => {
        const entry = JSON.parse(fs.readFileSync(intent));
        entry.shutdownSnapshot = { capturedAt: new Date().toISOString(), signal: "SIGTERM", activeRuns: [] };
        for (const target of [intent, legacy]) fs.writeFileSync(target, JSON.stringify(entry));
        running = false;
      },
      start: () => { throw new Error("fixture child could not launch"); },
    };
    const result = await activateRelease({ ...opts, supervisor, digestPayload, authorize: () => true,
      compatibility: () => true, smoke: () => true, inspectDatabase: () => (${JSON.stringify(f.database)}),
      onPhase: value => { if (value === phase) process.exit(86); } });
    throw new Error(result.status + " " + result.phase + " " + result.reason);
  `;
  await assert.rejects(promisify(execFile)(process.execPath, ["--input-type=module", "--eval", command],
    { cwd: f.opts.cwd, env: { HOME: f.temp, TMPDIR: f.temp, PATH: path.dirname(process.execPath) }, timeout: 30_000 }),
  error => {
    assert.equal(error.code, 86, error.stderr);
    return true;
  });
  assert.ok(fs.existsSync(f.paths.lockPath));
  assert.ok(fs.existsSync(path.join(f.root, "hot-restart.lock")));
  assert.equal(readJson(f.journal).active.phase, phase);
}

test("controller death between current and install.json reverses only its own partial write", async t => {
  const f = await fixture(t);
  await crashAt(f, "linked");
  assert.equal(fs.realpathSync(f.paths.currentPath), f.next);
  assert.deepEqual(readJson(f.paths.manifestPath), f.manifest);
  const receipt = await recoverRelease(f.opts);
  assert.equal(receipt.status, "rolled_back", JSON.stringify(receipt));
  assert.deepEqual(f.events, []);
  previousIntact(f);
  assert.equal(f.lease, null);
  assert.equal(fs.existsSync(f.intent), false);
  assert.equal(fs.existsSync(f.legacy), false);
  assert.equal((await activateRelease(f.opts)).duplicate, true);
});

for (const phase of ["starting", "previous_linked"]) {
  test("recovery after a process exit at " + phase + " starts only the known good payload", async t => {
    const f = await fixture(t);
    await crashAt(f, phase);
    f.pid = null;
    f.lease = null;
    const receipt = await recoverRelease(f.opts);
    assert.equal(receipt.status, "rolled_back", JSON.stringify(receipt));
    previousIntact(f);
    assert.deepEqual(await recoverRelease(f.opts), receipt);
    assert.deepEqual(f.events, ["old"]);
  });
}

test("recovery never overwrites a later deployment", async t => {
  const f = await fixture(t);
  await crashAt(f, "linked");
  const newer = store.payloadPathFor(f.paths, "git", "f".repeat(40));
  payload(newer, "f".repeat(40));
  store.flipCurrentAtomic(newer, f.paths);
  const other = { ...f.manifest, payloadPath: newer, source: "git", sha: "f".repeat(40) };
  store.writeInstallManifestAtomic(other, f.paths);
  const receipt = await recoverRelease(f.opts);
  assert.equal(receipt.status, "manual");
  assert.equal(receipt.reason, "install_changed");
  assert.equal(fs.realpathSync(f.paths.currentPath), newer);
  assert.deepEqual(readJson(f.paths.manifestPath), other);
  assert.deepEqual(f.events, []);
});

test("a lost final receipt is repaired without starting an already running candidate again", async t => {
  const f = await fixture(t);
  await crashAt(f, "starting");
  f.pid = null;
  f.lease = null;
  await f.opts.supervisor.start({ payloadPath: f.next, rollback: false });
  const receipt = await recoverRelease(f.opts);
  assert.equal(receipt.status, "deployed", JSON.stringify(receipt));
  assert.deepEqual(await recoverRelease(f.opts), receipt);
  assert.deepEqual(f.events, ["new"]);
});

test("a foreign instance cannot reuse the same journal", async t => {
  const a = await fixture(t, "a");
  const b = await fixture(t, "b");
  a.activeRuns = 1;
  await activateRelease(a.opts);
  await assert.rejects(activateRelease({ ...b.opts, stateDir: a.opts.stateDir }), /journal_mismatch/);
  previousIntact(a);
  previousIntact(b);
});

test("an API origin, instance file or candidate path outside the approved roots is rejected", async t => {
  const f = await fixture(t);
  await assert.rejects(activateRelease({ ...f.opts, baseUrl: "http://example.invalid" }), /invalid_api_origin/);
  const candidate = { ...f.opts.candidate, payloadPath: path.join(f.temp, "outside") };
  await assert.rejects(activateRelease({ ...f.opts, candidate }), /invalid_candidate/);
  const config = readJson(f.opts.configPath);
  config.storage.localDisk.baseDir = f.temp;
  writeJson(f.opts.configPath, config);
  await assert.rejects(activateRelease(f.opts), /external_instance_file/);
  assert.deepEqual(f.requests, []);
  previousIntact(f);
});

test("a reused PID with changed OS metadata is not the original process", async t => {
  const f = await fixture(t);
  f.opts.supervisor.status = async () => ({
    pid: f.pid, osStartedAt: new Date(f.phases.includes("backup") ? 1 : 0).toISOString(),
  });
  const result = await activateRelease(f.opts);
  assert.equal(result.reason, "process_changed");
  assert.equal(f.requests.some(request => request.startsWith("DELETE ")), false);
  previousIntact(f);
});

test("refuses to overwrite a pending restart intent from another owner", async t => {
  const f = await fixture(t);
  const pending = { requestedAt: new Date(0).toISOString(), previousServerPid: process.pid };
  writeJson(f.intent, pending);
  const receipt = await activateRelease(f.opts);
  assert.equal(receipt.reason, "restart_in_progress");
  assert.deepEqual(readJson(f.intent), pending);
  assert.equal(f.lease, null);
  previousIntact(f);
});

test("an altered manifest at the final checkpoint is never overwritten", async t => {
  const f = await fixture(t);
  const other = { ...f.manifest, installedAt: new Date().toISOString() };
  f.opts.onPhase = phase => {
    if (phase === "switching") store.writeInstallManifestAtomic(other, f.paths);
  };
  const result = await activateRelease(f.opts);
  assert.equal(result.status, "manual");
  assert.equal(result.reason, "install_changed");
  assert.deepEqual(readJson(f.paths.manifestPath), other);
  assert.deepEqual(f.events, []);
});

test("a different digest cannot replay a receipt for the same SHA", async t => {
  const f = await fixture(t);
  const a = await activateRelease(f.opts);
  assert.equal(a.status, "deployed");
  const candidate = { ...f.opts.candidate, digest: hash("other") };
  await assert.rejects(activateRelease({ ...f.opts, candidate }), /release_conflict/);
  assert.deepEqual(f.events, ["stop", "new"]);
});

test("revocation during the final package hash prevents the restart intent", async t => {
  const f = await fixture(t);
  const order = [];
  let allowed = true;
  f.opts.authorize = () => { order.push("policy"); return true; };
  f.opts.digestPayload = async folder => {
    if (folder === f.next && f.phases.includes("authorizing")) {
      await Promise.resolve();
      order.push("hash");
      allowed = false;
    }
    return digestPayload(folder);
  };
  f.opts.inspectDatabase = () => {
    if (!allowed) order.push("database");
    return structuredClone(f.database);
  };
  f.opts.confirmTarget = async ({ candidate, requestId, current }) => {
    await Promise.resolve();
    order.push("confirm");
    assert.equal(requestId, f.opts.requestId);
    assert.equal(candidate.sha, sha);
    assert.equal(current.digest, f.opts.expectedCurrentDigest);
    return allowed;
  };
  const result = await activateRelease(f.opts);
  assert.equal(result.status, "deferred");
  assert.equal(result.reason, "authorization_changed");
  assert.deepEqual(order, ["policy", "policy", "hash", "database", "confirm"]);
  assert.equal(f.phases.includes("requesting"), false);
  assert.equal(f.lease, null);
  previousIntact(f);
  assert.deepEqual(f.events, []);
});

for (const phase of ["switching", "stopping"]) {
  test("local revocation at " + phase + " preserves the original process", async t => {
    const f = await fixture(t);
    const observed = [];
    f.opts.confirmTarget = async () => true;
    f.opts.localEnabled = ({ candidate }) => {
      assert.equal(candidate.digest, f.opts.candidate.digest);
      observed.push(fs.realpathSync(f.paths.currentPath));
      return !f.phases.includes(phase);
    };
    const result = await activateRelease(f.opts);
    assert.equal(result.status, phase === "switching" ? "deferred" : "rolled_back");
    assert.equal(result.reason, "authorization_changed");
    assert.deepEqual(observed, phase === "switching" ? [f.previous] : [f.previous, f.next]);
    previousIntact(f);
    assert.equal(f.lease, null);
    assert.equal(fs.existsSync(f.intent), false);
    assert.equal(fs.existsSync(f.legacy), false);
    if (phase === "stopping") assert.equal((await activateRelease(f.opts)).duplicate, true);
    assert.deepEqual(f.events, []);
  });
}

for (const name of ["config.json", ".env", "secrets/master.key"]) {
  test("changed protected " + name + " prevents promotion after backup", async t => {
    const f = await fixture(t);
    f.opts.onPhase = phase => {
      if (phase === "switching") fs.appendFileSync(path.join(f.root, name), " ");
    };
    const result = await activateRelease(f.opts);
    assert.equal(result.reason, "backup_source_changed");
    previousIntact(f);
    assert.equal(f.lease, null);
    assert.deepEqual(f.events, []);
  });
}

test("a Promise cannot serve as the synchronous local approval", async t => {
  const f = await fixture(t);
  f.opts.localEnabled = async () => true;
  const result = await activateRelease(f.opts);
  assert.equal(result.reason, "authorization_changed");
  assert.equal(f.phases.includes("linked"), false);
  previousIntact(f);
  assert.deepEqual(f.events, []);
});

test("a changed key after the flip reverses the pointers without relaunching", async t => {
  const f = await fixture(t);
  f.opts.onPhase = phase => {
    if (phase === "linked") fs.writeFileSync(path.join(f.root, "secrets/master.key"), "replaced");
  };
  const result = await activateRelease(f.opts);
  assert.equal(result.status, "rolled_back");
  assert.equal(result.reason, "backup_source_changed");
  previousIntact(f);
  assert.equal(f.lease, null);
  assert.deepEqual(f.events, []);
});
