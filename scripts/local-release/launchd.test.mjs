import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createLaunchdSupervisor } from "./launchd.mjs";

const server = { pid: 1401, startedAt: "2026-01-01T01:02:03.700Z" };
const osStartedAt = "2026-01-01T01:02:03.000Z";
const startStamp = "Thu Jan  1 01:02:03 2026";
const pgPid = 1402;
const replacementPid = 1403;

// Only a temporary tree and synthetic command results. The job never runs.
function fixture(t) {
  const temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "launchd-fixture-"));
  t.after(() => temp.remove());
  const base = fs.realpathSync(temp.path);
  const directory = relative => {
    const dir = path.join(base, relative);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  };
  const file = (relative, content = "fixture", mode = 0o600) => {
    const target = path.join(base, relative);
    fs.writeFileSync(target, content, { mode });
    return target;
  };
  const config = {
    uid: 501, label: "org.example.fixture",
    installHome: directory("install"), databaseDir: directory("instance/db"),
    originalPayloadPath: directory("install/cli/installs/npm/1.0.0"),
    cwd: directory("neutral path/with $punctuation"),
    shim: file("my shim", "shim", 0o700), serviceEnvironment: file("service environment", "environment", 0o700),
    serviceLog: file("stdout.log"), serviceErr: file("stderr.log"),
    configPath: file("instance/config.json", "{}"),
    startTimeoutMs: 300, stopTimeoutMs: 300,
  };
  const target = "gui/501/" + config.label;
  const candidate = directory("install/cli/installs/git/" + "a".repeat(40));
  const otherGit = directory("install/cli/installs/git/" + "b".repeat(40));
  const original = [config.serviceEnvironment, config.shim, "run", "--config", config.configPath];
  const marker = file("instance/db/postmaster.pid", pgPid + "\n" + config.databaseDir + "\n");
  const intent = file("instance/hot-restart-intent.json", JSON.stringify({
    version: 1, previousServerPid: server.pid, previousServerIdentity: server.startedAt,
    previousServerStartedAt: osStartedAt,
  }));
  const current = path.join(config.installHome, "cli/current");
  const f = {
    base, config, candidate, otherGit, original, target, intent, marker, current,
    processes: new Map([[server.pid, startStamp], [pgPid, startStamp]]),
    job: { pid: server.pid, args: original }, commands: [], clock: 0,
    pointTo(payloadPath) {
      if (fs.existsSync(current)) fs.unlinkSync(current);
      fs.symlinkSync(payloadPath, current);
      file("install/cli/install.json", JSON.stringify({ payloadPath }));
    },
    stopped() {
      f.processes.clear();
      f.job = null;
      fs.unlinkSync(marker);
      const data = JSON.parse(fs.readFileSync(intent));
      fs.writeFileSync(intent, JSON.stringify({ ...data, shutdownSnapshot: { activeRuns: [] } }));
    },
  };
  f.pointTo(candidate);
  function print() {
    if (f.printError) return f.printError;
    if (!f.job) {
      return { code: 113, stderr: 'Bad request.\nCould not find service "' + config.label + '" in domain for user gui: 501\n' };
    }
    const lines = [
      target + " = {", "\tstate = " + (f.job.state ?? "running"),
      "\tprogram = " + config.serviceEnvironment, "\targuments = {",
      ...f.job.args.map(arg => "\t\t" + arg), "\t}", "",
      "\tstdout path = " + config.serviceLog, "\tstderr path = " + config.serviceErr,
      "\tenvironment = {", "\t\tpid = 999", "\t\tPRIVATE_VALUE = must-not-leak", "\t}",
      ...(f.job.pid ? ["\tpid = " + f.job.pid] : []), "}", "",
    ];
    const text = lines.join("\n");
    return { stdout: f.rewrite ? f.rewrite(text) : text };
  }
  const run = async (command, args, opts) => {
    f.commands.push([command, ...args]);
    assert.equal(opts.env.TZ, "UTC");
    assert.equal(opts.env.LC_ALL, "C");
    if (command === "/bin/ps") {
      const pid = Number(args[1]);
      const stamp = f.processes.get(pid);
      return stamp ? { stdout: "  " + pid + "  " + (f.processUid ?? 501) + " " + stamp + "\n" } : { code: 1 };
    }
    assert.equal(command, "/bin/launchctl");
    switch (args[0]) {
      case "manageruid": return { stdout: f.managerUid ?? "501\n" };
      case "managername": return { stdout: f.managerName ?? "Aqua\n" };
      case "print": assert.equal(args[1], target); return print();
      case "bootout":
        assert.deepEqual(args, ["bootout", target]);
        if (f.onBootout) f.onBootout();
        else f.stopped();
        return {};
      case "submit":
        if (f.onSubmit) return f.onSubmit(args);
        f.job = { pid: replacementPid, args: args.slice(8) };
        f.processes.set(replacementPid, "Thu Jan  1 01:05:10 2026");
        return {};
      default: throw new Error("Unexpected command");
    }
  };
  f.create = overrides => createLaunchdSupervisor({ ...config, ...overrides }, {
    getuid: () => 501, run, now: () => f.clock, sleep: async ms => { f.clock += ms; f.onSleep?.(); },
  });
  f.mutations = () => f.commands.filter(([, action]) => !["print", "manageruid", "managername", "-p"].includes(action));
  return f;
}

test("stops only the exact GUI service and awaits both PIDs and the postmaster marker before submitting", async t => {
  const f = fixture(t);
  const supervisor = f.create();
  assert.deepEqual(await supervisor.status(), { pid: server.pid, osStartedAt });
  f.onBootout = () => { f.job = null; };
  f.onSleep = () => {
    if (f.clock === 100) fs.unlinkSync(f.marker);
    if (f.clock === 200) f.processes.delete(server.pid);
    if (f.clock === 300) f.processes.delete(pgPid);
  };
  await supervisor.stop(server);
  assert.equal(f.clock, 300);
  assert.equal(await supervisor.status(), null);
  const data = JSON.parse(fs.readFileSync(f.intent));
  fs.writeFileSync(f.intent, JSON.stringify({ ...data, shutdownSnapshot: { activeRuns: [] } }));
  await supervisor.start({ payloadPath: f.candidate, rollback: false });
  const [bootout, submit] = f.mutations();
  assert.deepEqual(bootout, ["/bin/launchctl", "bootout", f.target]);
  assert.deepEqual(submit.slice(0, 9), ["/bin/launchctl", "submit", "-l", f.config.label,
    "-o", f.config.serviceLog, "-e", f.config.serviceErr, "--"]);
  assert.deepEqual(f.job.args.slice(0, 3), [f.config.serviceEnvironment, "/bin/sh", "-c"]);
  assert.match(f.job.args[3], /unset .*GIT_DIR .*PAPERCLIP_BUILD_COMMIT .*cd "\$1" && shift && exec "\$@"/);
  assert.equal(f.job.args[3].includes(f.base), false);
  assert.deepEqual(f.job.args.slice(4), ["paperclip-release", f.config.cwd, ...f.original.slice(1)]);
  assert.equal((await supervisor.status()).pid, replacementPid);
});

for (const [what, change] of [
  ["domain", f => { f.rewrite = s => s.replace("gui/501/", "gui/502/"); }],
  ["program", f => { f.rewrite = s => s.replace("program = ", "program = /other"); }],
  ["unexpected argv", f => { f.job.args = [...f.original, "--extra"]; }],
  ["log substitution", f => { f.rewrite = s => s.replace(f.config.serviceLog, "/elsewhere"); }],
  ["duplicate field", f => { f.rewrite = s => s.replace("\tpid = 1401", "\tpid = 1401\n\tpid = 999"); }],
  ["a different UID", f => { f.processUid = 502; }],
  ["same PID, different start time", f => { f.processes.set(server.pid, "Thu Jan  1 01:02:04 2026"); }],
  ["different PID", f => { f.job.pid = 1600; f.processes.set(1600, startStamp); }],
  ["another GUI user", f => { f.managerUid = "502"; }],
  ["non-GUI submission domain", f => { f.managerName = "Background"; }],
  ["a changed shim", f => fs.appendFileSync(f.config.shim, "tampered")],
  ["a different Postgres data directory", f => fs.writeFileSync(f.marker, pgPid + "\n/elsewhere\n")],
  ["a changed health identity", f => {
    const intent = JSON.parse(fs.readFileSync(f.intent));
    fs.writeFileSync(f.intent, JSON.stringify({ ...intent, previousServerIdentity: "another process" }));
  }],
]) {
  test("refuses to stop on " + what, async t => {
    const f = fixture(t);
    const supervisor = f.create();
    await supervisor.status();
    change(f);
    await assert.rejects(supervisor.stop(server), error => !error.message.includes("must-not-leak"));
    assert.deepEqual(f.mutations(), []);
  });
}

test("does not infer a stopped job from permission errors or a different missing label", async t => {
  const f = fixture(t);
  const supervisor = f.create();
  for (const code of [1, 113]) {
    f.printError = { code, stderr: 'Could not find service "elsewhere" in domain for user gui: 501' };
    await assert.rejects(supervisor.status(), /launchd_command_failed/);
  }
});

test("only a verified failed launch can be rolled back to the original invocation", async t => {
  const f = fixture(t);
  const supervisor = f.create();
  await supervisor.stop(server);
  f.onSubmit = () => { throw Object.assign(new Error("private service details"), { code: 5 }); };
  await assert.rejects(supervisor.start({ payloadPath: f.candidate, rollback: false }), /launchd_command_failed/);
  assert.equal(await supervisor.status(), null);
  f.pointTo(f.config.originalPayloadPath);
  f.onSubmit = null;
  await supervisor.start({ payloadPath: f.config.originalPayloadPath, rollback: true });
  assert.deepEqual(f.job.args, f.original);
  assert.deepEqual(f.mutations().map(call => call[1]), ["bootout", "submit", "submit"]);
});

test("neutral cwd is opt-in for the old package and automatic for subsequent Git rollbacks", async t => {
  for (const git of [false, true]) {
    const f = fixture(t);
    const supervisor = f.create({ neutralCwdOnRollback: !git });
    f.stopped();
    const payloadPath = git ? f.otherGit : f.config.originalPayloadPath;
    f.pointTo(payloadPath);
    await supervisor.start({ payloadPath, rollback: true });
    assert.equal(f.job.args[1], "/bin/sh");
    assert.equal(f.job.args[5], f.config.cwd);
  }
});

test("startup times out without retrying or treating a registered job as stopped", async t => {
  const f = fixture(t);
  const supervisor = f.create();
  f.stopped();
  f.onSubmit = args => {
    f.job = { args: args.slice(8), state: "exited", pid: null };
    return {};
  };
  await assert.rejects(supervisor.start({ payloadPath: f.candidate, rollback: false }), /launchd_start_timeout/);
  await assert.rejects(supervisor.status(), /launchd_job_not_running/);
  assert.equal(f.mutations().length, 1);
});

test("a surviving database process fails closed even if launchd and postmaster.pid disappeared", async t => {
  const f = fixture(t);
  f.onBootout = () => {
    f.job = null;
    f.processes.delete(server.pid);
    fs.unlinkSync(f.marker);
  };
  const supervisor = f.create();
  await assert.rejects(supervisor.stop(server), /launchd_stop_timeout/);
  await assert.rejects(supervisor.status(), /unconfirmed_launchd_exit/);
  await assert.rejects(supervisor.start({ payloadPath: f.candidate, rollback: false }), /unconfirmed_launchd_exit/);
  assert.deepEqual(f.mutations(), [["/bin/launchctl", "bootout", f.target]]);
});

test("a fresh supervisor checks the prior PID on disk before attempting recovery", async t => {
  const f = fixture(t);
  f.stopped();
  f.processes.set(server.pid, startStamp);
  const supervisor = f.create();
  await assert.rejects(supervisor.status(), /unconfirmed_launchd_exit/);
  assert.deepEqual(f.mutations(), []);
  f.processes.clear();
  assert.equal(await supervisor.status(), null);
});

test("refuses a replaced current link or an unexpected package on startup", async t => {
  const f = fixture(t);
  f.stopped();
  const supervisor = f.create();
  f.pointTo(f.otherGit);
  await assert.rejects(supervisor.start({ payloadPath: f.candidate, rollback: false }), /launch_payload_changed/);
  await assert.rejects(supervisor.start({ payloadPath: f.base, rollback: true }), /unexpected_launch_payload/);
  await assert.rejects(supervisor.start({ payloadPath: f.config.originalPayloadPath, rollback: false }), /unexpected_launch_payload/);
  assert.deepEqual(f.mutations(), []);
});

test("rejects unsafe paths, UID and job labels before issuing any command", t => {
  const f = fixture(t);
  assert.throws(() => f.create({ uid: 502 }), /invalid_launchd_identity/);
  assert.throws(() => f.create({ label: "other/target" }), /invalid_launchd_identity/);
  assert.throws(() => f.create({ cwd: "../untrusted" }), /invalid_launchd_path/);
  assert.throws(() => f.create({ serviceErr: f.base + "/log\n\tpid = 9" }), /invalid_launchd_path/);
  assert.throws(() => f.create({ serviceErr: f.config.configPath }), /unsafe_launchd_log/);
  assert.throws(() => f.create({ serviceLog: path.join(f.config.databaseDir, "log") }), /unsafe_launchd_log/);
  assert.throws(() => f.create({ cwd: f.candidate }), /launchd_path_inside_payload/);
  const alias = path.join(f.base, "redirected");
  fs.symlinkSync(f.config.shim, alias);
  assert.throws(() => f.create({ shim: alias }), /unsafe_launchd_file/);
  assert.throws(() => f.create({ serviceLog: alias }), /unsafe_launchd_file/);
  fs.writeFileSync(path.join(f.config.cwd, ".env"), "test");
  assert.throws(() => f.create(), /nonempty_launch_cwd/);
  assert.deepEqual(f.commands, []);
});

test("a newly introduced ancestor Git checkout blocks shutdown before the old job is touched", async t => {
  const f = fixture(t);
  const supervisor = f.create();
  fs.writeFileSync(path.join(path.dirname(f.config.cwd), ".git"), "gitdir: fixture");
  await assert.rejects(supervisor.stop(server), /git_launch_cwd/);
  assert.deepEqual(f.mutations(), []);
});
