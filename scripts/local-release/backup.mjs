import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { createGunzip } from "node:zlib";
import { clonePackage } from "./payload.mjs";
import { check, inside, privateDirectory, readJson, syncPath, writeJson } from "./store.mjs";

const exec = promisify(execFile);

export function inspectConfig(ctx) {
  const config = readJson(ctx.configPath);
  const db = config.database;
  const api = new URL(ctx.baseUrl);
  check(config.server?.host === api.hostname && config.server.port === Number(api.port || 80)
    && db?.mode === "embedded-postgres" && Number.isInteger(db.embeddedPostgresPort)
    && db.embeddedPostgresPort > 0 && db.embeddedPostgresPort <= 65535
    && config.storage?.provider === "local_disk" && config.secrets?.provider === "local_encrypted",
    "unsupported_config", "manual");
  const root = fs.realpathSync(ctx.root);
  function resolveLocal(value) {
    const resolved = value?.startsWith("~/") && ctx.env?.HOME ? path.resolve(ctx.env.HOME, value.slice(2)) : value;
    check(typeof resolved === "string" && path.isAbsolute(resolved), "invalid_config_path", "manual");
    const relative = path.relative(ctx.root, resolved);
    const expected = path.resolve(root, relative);
    check(inside(root, expected) && expected !== root && (!fs.existsSync(resolved)
      || fs.realpathSync(resolved) === expected), "external_instance_file", "manual");
    return resolved;
  }
  const directory = fs.realpathSync(resolveLocal(db.embeddedPostgresDataDir));
  const storage = resolveLocal(config.storage.localDisk?.baseDir);
  const key = resolveLocal(config.secrets.localEncrypted?.keyFilePath);
  check(!inside(directory, fs.existsSync(storage) ? fs.realpathSync(storage) : storage)
    && !inside(storage, db.embeddedPostgresDataDir), "overlapping_storage", "manual");
  return {
    directory, port: db.embeddedPostgresPort,
    storage, key,
  };
}

const clone = {
  recursive: true, verbatimSymlinks: true, mode: fs.constants.COPYFILE_FICLONE,
  force: false, errorOnExist: true,
};

export async function protectInstall(ctx, previous, digest) {
  const root = path.join(ctx.stateDir, "backups");
  privateDirectory(root);
  const archive = path.join(root, "payload-" + digest);
  if (!fs.existsSync(archive)) {
    const temp = fs.mkdtempSync(path.join(root, ".copy-"));
    const copy = path.join(temp, "payload");
    clonePackage(previous.payloadPath, copy);
    check(await ctx.digestPayload(copy) === digest, "backup_payload_changed");
    fs.renameSync(copy, archive);
    syncPath(root);
    fs.rmdirSync(temp);
  } else {
    check(fs.lstatSync(archive).isDirectory() && await ctx.digestPayload(archive) === digest,
      "backup_payload_changed");
  }
  const dir = fs.mkdtempSync(path.join(root, "release-"));
  fs.copyFileSync(ctx.paths.manifestPath, path.join(dir, "install.json"), fs.constants.COPYFILE_EXCL);
  const files = protectedFiles(ctx);
  for (const [name, source] of Object.entries(files)) {
    check(path.isAbsolute(source) && fs.lstatSync(source).isFile(), "invalid_backup_file");
    const copy = path.join(dir, name);
    fs.copyFileSync(source, copy, fs.constants.COPYFILE_EXCL);
    fs.chmodSync(copy, 0o600);
    syncPath(copy);
  }
  writeJson(path.join(dir, "paths.json"), { ...files, storage: ctx.database.storage, archive });
  return dir;
}

export async function verifyDump(file) {
  let history = false;
  let runs = false;
  let tail = "";
  // Consume the entire stream, including the gzip CRC, without keeping any
  // row contents in the journal or materializing the dump in memory.
  await pipeline(fs.createReadStream(file), createGunzip(), async stream => {
    for await (const chunk of stream) {
      const text = tail + chunk.toString("latin1");
      history ||= text.includes("__drizzle_migrations");
      runs ||= text.includes("heartbeat_runs");
      tail = text.slice(-512);
    }
  });
  check(history && runs && (tail.includes("COMMIT;") || tail.includes("PostgreSQL database dump complete")),
    "unreadable_backup");
}

function protectedFiles(ctx) {
  const files = { config: ctx.configPath, env: path.join(ctx.root, ".env"), key: ctx.database.key };
  for (const [index, source] of (ctx.backupPaths ?? []).entries()) files["extra-" + index] = source;
  return files;
}

export function verifyProtectedFiles(ctx) {
  const { archiveDir } = ctx.journal.active;
  for (const [name, source] of Object.entries(protectedFiles(ctx))) {
    const copy = path.join(archiveDir, name);
    check(fs.lstatSync(source, { throwIfNoEntry: false })?.isFile()
      && fs.lstatSync(copy, { throwIfNoEntry: false })?.isFile()
      && fs.readFileSync(source).equals(fs.readFileSync(copy)), "backup_source_changed");
  }
}

export async function backupInstance(ctx) {
  const { archiveDir, previous } = ctx.journal.active;
  const { storage, port } = ctx.database;
  verifyProtectedFiles(ctx);
  if (fs.existsSync(storage)) {
    check(fs.lstatSync(storage).isDirectory() && !inside(fs.realpathSync(storage), fs.realpathSync(archiveDir)),
      "unsafe_storage");
    fs.cpSync(storage, path.join(archiveDir, "storage"), {
      ...clone,
      filter(source) {
        const stat = fs.lstatSync(source);
        check(stat.isDirectory() || stat.isFile(), "unsafe_attachment");
        return true;
      },
    });
  } else {
    // A fresh local_disk instance creates its storage directory on first use.
    check(!fs.lstatSync(storage, { throwIfNoEntry: false }), "unsafe_storage");
    privateDirectory(path.join(archiveDir, "storage"));
  }
  const dir = path.join(archiveDir, "database");
  privateDirectory(dir);
  const cli = path.join(previous.payloadPath, "node_modules/paperclipai/dist/index.js");
  check(path.isAbsolute(ctx.cwd) && fs.lstatSync(ctx.cwd).isDirectory(), "invalid_cwd");
  const { stdout } = await exec(process.execPath, [cli, "db:backup", "--config", ctx.configPath, "--dir", dir, "--json"], {
    cwd: ctx.cwd, timeout: ctx.backupTimeoutMs ?? 60_000, maxBuffer: 512 * 1024,
    // db:backup consults DATABASE_URL before --config, including its dotenv
    // defaults. Explicitly mask overrides and pass no release credentials.
    env: {
      PATH: ctx.env?.PATH ?? path.dirname(process.execPath),
      HOME: ctx.env?.HOME ?? ctx.instanceHome,
      TMPDIR: archiveDir,
      PAPERCLIP_HOME: ctx.instanceHome, PAPERCLIP_INSTANCE_ID: ctx.instanceId, PAPERCLIP_CONFIG: ctx.configPath,
      DATABASE_URL: "", DATABASE_MIGRATION_URL: "", PAPERCLIP_UPDATE_CHECK: "0", NO_COLOR: "1",
    },
  });
  // The CLI emits a banner and footer even in --json mode.
  const metadata = stdout.match(/\{\s*"backupFile"\s*:[\s\S]*?\n\s*\}/);
  check(metadata, "invalid_backup_result");
  const record = JSON.parse(metadata[0]);
  const file = record.backupFile;
  check(record.connectionSource === "embedded-postgres@" + port && record.backupDir === dir
    && path.dirname(file) === dir && file === path.resolve(file) && file.endsWith(".sql.gz"),
    "wrong_backup_source");
  const info = fs.lstatSync(file);
  check(info.isFile() && info.nlink === 1 && info.size > 0 && info.size === record.sizeBytes, "invalid_backup_size");
  fs.chmodSync(file, 0o600);
  await verifyDump(file);
  syncPath(file);
  syncPath(dir);
  return file;
}
