import fs from "node:fs";
import path from "node:path";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import net from "node:net";
import { sandboxCommand } from "./sandbox.mjs";
import { localClient, loopback } from "./events.mjs";
import { privateDirectory } from "./receipts.mjs";
import { digestPayload } from "./payload.mjs";

const synthetic = new WeakMap();

async function unusedPort() {
  const socket = net.createServer();
  socket.listen(0, "127.0.0.1");
  await once(socket, "listening");
  const { port } = socket.address();
  socket.close();
  await once(socket, "close");
  return port;
}

function spawnCli(instance, payload, args) {
  const { root, cwd, env, ports } = instance;
  const cli = path.join(payload, "node_modules/paperclipai/dist/index.js");
  const [file, argv] = sandboxCommand({ reads: [payload], writes: [root], ports }, process.execPath, [cli, ...args]);
  const log = fs.openSync(path.join(root, "process.log"), "a", 0o600);
  try {
    return spawn(file, argv, { cwd, env, stdio: ["ignore", log, log] });
  } finally { fs.closeSync(log); }
}

export async function createRehearsal(root) {
  privateDirectory(root);
  if (fs.readdirSync(root).length || fs.existsSync(path.join(root, ".git"))) throw new Error("Rehearsal root must be empty");
  const directory = name => privateDirectory(path.join(root, name));
  const port = await unusedPort();
  let dbPort;
  do { dbPort = await unusedPort(); } while (dbPort === port);
  const instanceId = "test-" + randomUUID().slice(0, 8);
  const instanceHome = directory("state");
  const baseUrl = `http://127.0.0.1:${port}`;
  const env = {
    HOME: directory("home"), TMPDIR: directory("tmp"), LANG: "en_US.UTF-8",
    PATH: [path.dirname(process.execPath), "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":"),
    PAPERCLIP_HOME: instanceHome, PAPERCLIP_INSTANCE_ID: instanceId,
    PAPERCLIP_UPDATE_CHECK: "0", PAPERCLIP_TELEMETRY_DISABLED: "1",
    PAPERCLIP_NO_BROWSER: "1", PAPERCLIP_UI_DEV_MIDDLEWARE: "false", CI: "true",
  };
  const data = privateDirectory(path.join(instanceHome, "instances", instanceId));
  const configPath = path.join(data, "config.json");
  const keyFilePath = path.join(privateDirectory(path.join(data, "secrets")), "master.key");
  const config = {
    $meta: { version: 1, source: "onboard", updatedAt: new Date().toISOString() },
    database: { mode: "embedded-postgres", embeddedPostgresPort: dbPort, embeddedPostgresDataDir: path.join(data, "db"),
      backup: { enabled: false, dir: path.join(data, "backups") } },
    logging: { mode: "file", logDir: path.join(data, "logs") },
    server: { host: "127.0.0.1", port, deploymentMode: "local_trusted", exposure: "private", serveUi: true },
    storage: { provider: "local_disk", localDisk: { baseDir: path.join(data, "data/storage") } },
    secrets: { provider: "local_encrypted", localEncrypted: { keyFilePath } },
    telemetry: { enabled: false }, updates: { checkEnabled: false },
  };
  const privateFile = { flag: "wx", mode: 0o600 };
  fs.writeFileSync(configPath, JSON.stringify(config), privateFile);
  fs.writeFileSync(keyFilePath, randomBytes(32).toString("base64"), privateFile);
  const secrets = ["PAPERCLIP_AGENT_JWT_SECRET", "PAPERCLIP_TOOL_ACTION_SIGNING_SECRET"];
  fs.writeFileSync(path.join(data, ".env"), secrets.map(name => name + "=" + randomBytes(32).toString("hex")).join("\n") + "\n", privateFile);
  const instance = {
    root, env: { ...env, PAPERCLIP_CONFIG: configPath, HEARTBEAT_SCHEDULER_ENABLED: "true" },
    cwd: directory("run"), instanceHome, instanceId, configPath, ports: [port, dbPort], baseUrl,
  };
  synthetic.set(instance, { dbPort, directory: path.join(data, "db") });
  return instance;
}

// The sandbox cannot inspect host process ancestry for implicit board access.
// Seed a short-lived test identity only on a DB created by this process.
export async function fixtureKey(instance) {
  const fixture = synthetic.get(instance);
  if (!fixture) throw new Error("Expected an in-process synthetic instance");
  const { dbPort, directory } = fixture;
  const postgres = createRequire(new URL("../../packages/db/package.json", import.meta.url))("postgres");
  const sql = postgres({
    host: "127.0.0.1", port: dbPort, database: "paperclip", user: "paperclip", password: "paperclip",
    max: 1, ssl: false, connect_timeout: 5, prepare: false,
  });
  const key = randomBytes(32).toString("hex");
  const hash = createHash("sha256").update(key).digest("hex");
  try {
    await sql.begin(async tx => {
      const [row] = await tx`select current_setting('data_directory') as directory`;
      if (row?.directory !== directory || fs.realpathSync(directory) !== directory) throw new Error("Wrong rehearsal DB");
      await tx`insert into board_api_keys(user_id, name, key_hash, expires_at)
        values ('local-board', 'Release rehearsal', ${hash}, now() + interval '2 hours')`;
    });
    return key;
  } finally { await sql.end({ timeout: 5 }); }
}

export function rehearsalSupervisor(instance) {
  const api = localClient(instance.baseUrl);
  let child;
  let exited;
  function status() {
    return child?.pid && child.exitCode === null && child.signalCode === null ? { pid: child.pid } : null;
  }
  async function stop({ pid, startedAt }) {
    if (!status() || pid !== child.pid ||
        (startedAt && (await api("/health")).serverInfo.processStartedAt !== startedAt)) {
      throw new Error("Rehearsal identity changed");
    }
    child.kill("SIGTERM");
    const timeout = AbortSignal.timeout(60_000);
    await Promise.race([exited, once(timeout, "abort").then(() => { throw new Error("Shutdown timed out"); })]);
  }
  return {
    status, stop,
    async start({ payloadPath }) {
      if (status()) throw new Error("Rehearsal already running");
      child = spawnCli(instance, fs.realpathSync(payloadPath), [
        "run", "--config", instance.configPath, "--instance", instance.instanceId,
      ]);
      exited = once(child, "exit");
      await once(child, "spawn");
    },
    async close() { if (status()) await stop(status()); },
  };
}

export async function waitForInstance(instance, supervisor, sha, timeoutMs = 120_000) {
  const api = localClient(instance.baseUrl);
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (!supervisor.status()) throw new Error("Rehearsal process exited before readiness");
    const health = await api("/health").catch(() => null);
    if (health?.status === "ok") {
      if (health.commit !== sha || !health.serverInfo?.processStartedAt) throw new Error("Wrong running revision");
      return health;
    }
    await delay(300);
  }
  throw new Error("Rehearsal readiness timed out");
}

export async function checkAssets(baseUrl, payloadPath) {
  const origin = loopback(baseUrl);
  const read = async route => {
    const url = new URL(route, origin);
    if (url.origin !== origin) throw new Error("External rehearsal asset");
    const res = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error("Missing UI resource");
    return Buffer.from(await res.arrayBuffer());
  };
  const home = (await read("/")).toString("utf8");
  const asset = home.match(/<script[^>]*\bsrc=["'](\/assets\/[a-zA-Z0-9._-]+\.js)["']/i)?.[1];
  if (!asset) return false;
  const expected = path.join(payloadPath, "node_modules/@paperclipai/server/ui-dist", asset);
  return (await read(asset)).equals(fs.readFileSync(expected));
}

export async function makeExample(api) {
  const company = await api("/companies", "POST", { name: "Release rehearsal" });
  const issue = await api(`/companies/${company.id}/issues`, "POST", {
    title: "Check the isolated installation", status: "backlog",
  });
  const form = new FormData();
  const content = randomUUID();
  form.append("file", new Blob([content], { type: "text/plain" }), "rehearsal.txt");
  const attachment = await api(`/companies/${company.id}/issues/${issue.id}/attachments`, "POST", form);
  return { companyId: company.id, issueId: issue.id, attachmentId: attachment.id, content };
}

export async function checkExample(api, { companyId, issueId, attachmentId, content }) {
  const issue = await api("/issues/" + issueId);
  const bytes = await api(`/attachments/${attachmentId}/content`);
  return issue.id === issueId && issue.companyId === companyId && bytes.equals(Buffer.from(content));
}

export async function rehearseCandidate(candidate, directory) {
  if (digestPayload(candidate.payloadPath) !== candidate.digest) throw new Error("Candidate changed");
  const instance = await createRehearsal(directory);
  const supervisor = rehearsalSupervisor(instance);
  try {
    await supervisor.start(candidate);
    const health = await waitForInstance(instance, supervisor, candidate.sha);
    if (!await checkAssets(instance.baseUrl, candidate.payloadPath)) throw new Error("UI does not match build");
    const api = localClient(instance.baseUrl, await fixtureKey(instance));
    if (!await checkExample(api, await makeExample(api))) throw new Error("Task or attachment readback failed");
    return { sha: health.commit, digest: candidate.digest, verifiedAt: new Date().toISOString() };
  } finally { await supervisor.close(); }
}
