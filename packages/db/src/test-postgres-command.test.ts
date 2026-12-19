import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";
import { getEmbeddedPostgresTestSupport } from "./test-embedded-postgres.js";

const previousAdmin = process.env.PAPERCLIP_TEST_POSTGRES_ADMIN_URL;
delete process.env.PAPERCLIP_TEST_POSTGRES_ADMIN_URL;
let supported = false;
try { supported = process.platform !== "win32" && (await getEmbeddedPostgresTestSupport()).supported; }
finally {
  if (previousAdmin !== undefined) process.env.PAPERCLIP_TEST_POSTGRES_ADMIN_URL = previousAdmin;
}
const execute = promisify(execFile);

async function waitWithoutPs() {
  vi.doMock("node:child_process", () => ({
    spawn,
    execFile: () => { throw Object.assign(new Error("spawn EPERM"), { code: "EPERM" }); },
  }));
  try {
    const { startTestProcessTree } = await import("./test-process-tree.js");
    const tree = startTestProcessTree(process.execPath, ["-e", "process.exit(17)"], process.env);
    return await tree.wait();
  } finally {
    vi.doUnmock("node:child_process");
  }
}

it.skipIf(process.platform === "win32")("preserves the child exit code when ps is denied", async () => {
  await expect(waitWithoutPs()).resolves.toBe(17);
});

it.skipIf(process.platform === "win32").each(["EPERM", "EACCES"])("rechecks the group after a transient %s without ps", async (code) => {
  let probes = 0;
  const kill = vi.spyOn(process, "kill").mockImplementation((_pid, signal) => {
    if (signal !== 0) return true;
    throw Object.assign(new Error("kill"), { code: ++probes === 1 ? code : "ESRCH" });
  });
  try {
    await expect(waitWithoutPs()).resolves.toBe(17);
    expect(probes).toBe(2);
  } finally {
    kill.mockRestore();
  }
});

it("shares one cleanup and its failure between command exit and signal shutdown", async () => {
  const previousExitCode = process.exitCode;
  let enter!: () => void, release!: () => void;
  const started = new Promise<void>((resolve) => { enter = resolve; });
  const pending = new Promise<void>((resolve) => { release = resolve; });
  const failure = new Error("database cleanup failed");
  const cleanup = vi.fn(async () => { enter(); await pending; throw failure; });
  let afterStop!: () => Promise<void>;
  vi.stubEnv("PAPERCLIP_TEST_POSTGRES_ADMIN_URL", undefined);
  vi.doMock("./test-embedded-postgres.js", () => ({
    computeEmbeddedPostgresTemplateKey: () => "abc",
    startEmbeddedPostgresTestDatabase: async () => ({ connectionString: "postgres://example.invalid/test", cleanup }),
  }));
  vi.doMock("./client.js", () => ({ createDb: () => ({ $client: { unsafe: async () => {}, end: async () => {} } }) }));
  vi.doMock("./test-process-tree.js", () => ({ startTestProcessTree: () => ({ wait: async () => 0, stop: async () => {} }) }));
  vi.doMock("./test-postgres-owner.js", () => ({
    beforeTestPostgresShutdown(task: { afterStop: () => Promise<void> }) {
      afterStop = task.afterStop;
      return () => {};
    },
  }));
  try {
    const command = import("./test-postgres-command.js");
    await Promise.race([started, command]);
    const outcomes = Promise.allSettled([command, afterStop()]);
    release();
    const results = await outcomes;
    expect(cleanup).toHaveBeenCalledOnce();
    for (const result of results) expect(result).toEqual({ status: "rejected", reason: failure });
  } finally {
    release();
    process.exitCode = previousExitCode;
    vi.doUnmock("./test-postgres-owner.js");
    vi.doUnmock("./test-process-tree.js");
    vi.doUnmock("./client.js");
    vi.doUnmock("./test-embedded-postgres.js");
    vi.unstubAllEnvs();
  }
});

it.skipIf(!supported).each(["SIGTERM", "SIGINT"] as const)("drains the test command's descendants before PostgreSQL on %s", async (signal) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-command-cancel-"));
  const ready = path.join(directory, "ready"), done = path.join(directory, "done");
  const env: NodeJS.ProcessEnv = {
    ...process.env, TEST_COMMAND_TREE_READY: ready, TEST_COMMAND_TREE_DONE: done,
    TMPDIR: directory, TEMP: directory, TMP: directory,
  };
  delete env.PAPERCLIP_TEST_POSTGRES_ADMIN_URL;
  delete env.PAPERCLIP_TEST_POSTGRES_TEMPLATE;
  const wrapper = spawn(process.execPath, [
    "--import", fileURLToPath(new URL("../node_modules/tsx/dist/loader.mjs", import.meta.url)),
    fileURLToPath(new URL("./test-postgres-command.ts", import.meta.url)), "--", process.execPath,
    fileURLToPath(new URL("./__fixtures__/test-command-tree.mjs", import.meta.url)), "root",
  ], { env, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  wrapper.stdout.on("data", (data) => { output = (output + String(data)).slice(-8000); });
  wrapper.stderr.on("data", (data) => { output = (output + String(data)).slice(-8000); });
  const exited = new Promise<number | null>((resolve, reject) => {
    wrapper.once("error", reject);
    wrapper.once("exit", (code) => resolve(code));
  });
  try {
    for (let i = 0; i < 1200 && !fs.existsSync(ready) && wrapper.exitCode === null; i++) await setTimeout(25);
    expect(fs.existsSync(ready), output).toBe(true);
    const descendants = JSON.parse(fs.readFileSync(ready, "utf8")) as { root: number; grandchild: number };
    wrapper.kill(signal);
    expect(await exited, output).toBe(signal === "SIGINT" ? 130 : 143);
    expect(fs.readFileSync(done, "utf8")).toBe("database available during child shutdown");
    expect(fs.readdirSync(directory).filter((name) => name.startsWith("paperclip-test-command-"))).toEqual([]);
    for (const pid of Object.values(descendants)) {
      try {
        process.kill(pid, 0);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH") continue;
        throw error;
      }
      // Some hosts retain exited children as zombies until their parent reaps them.
      const result = await execute("/bin/ps", ["-p", String(pid), "-o", "stat="]).catch((error) => {
        if (error.code === 1 && !error.stderr?.trim()) return { stdout: "" };
        throw error;
      });
      expect(result.stdout.trim() === "" || result.stdout.trim().startsWith("Z"), `descendant ${pid} still running`).toBe(true);
    }
  } finally {
    if (wrapper.exitCode === null && wrapper.signalCode === null) { wrapper.kill("SIGTERM"); await exited; }
    fs.rmSync(directory, { recursive: true, force: true });
  }
}, 90_000);
