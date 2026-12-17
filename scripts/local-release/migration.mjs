import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { check, readJson, ReleaseError } from "./store.mjs";

function hash(input) {
  return createHash("sha256").update(input).digest("hex");
}

function inventory(payload) {
  const root = path.join(payload, "node_modules/@paperclipai/db/dist/migrations");
  const { entries } = readJson(path.join(root, "meta/_journal.json"));
  check(Array.isArray(entries) && entries.length > 0, "missing_migrations", "manual");
  const files = fs.readdirSync(root).filter(f => f.endsWith(".sql"));
  const seen = new Set();
  const records = entries.map(({ idx, tag, when }) => {
    check(Number.isInteger(idx) && Number.isFinite(when) && typeof tag === "string"
      && /^[\w-]+$/.test(tag) && !seen.has(tag), "invalid_migrations", "manual");
    seen.add(tag);
    return { idx, tag, when, hash: hash(fs.readFileSync(path.join(root, tag + ".sql"))) };
  });
  check(files.length === seen.size, "untracked_migration", "manual");
  return records;
}

export function compareMigrations(previous, candidate) {
  const history = inventory(previous);
  check(isDeepStrictEqual(history, inventory(candidate)), "migration_change", "manual");
  return history.map(row => row.hash).sort();
}

// Use the trusted controller's driver. Importing either release to inspect its
// migrations would execute candidate code with access to the live database.
export async function readDatabase({ port }) {
  const postgres = createRequire(new URL("../../packages/db/package.json", import.meta.url))("postgres");
  const sql = postgres({
    host: "127.0.0.1", port, database: "paperclip", user: "paperclip", password: "paperclip",
    ssl: false, max: 1, connect_timeout: 4, prepare: false,
    connection: { application_name: "paperclip-release", statement_timeout: 5_000 },
  });
  try {
    return await sql.begin("isolation level repeatable read read only", async tx => {
      const [identity] = await tx`
        SELECT current_setting('data_directory') AS directory, inet_server_port() AS port,
          current_database() AS name,
          EXISTS (SELECT FROM public.plugin_migrations) OR
          EXISTS (SELECT FROM public.plugin_database_namespaces) OR
          EXISTS (SELECT FROM public.plugins WHERE manifest_json ? 'database') AS plugins`;
      const rows = await tx`SELECT hash FROM drizzle.__drizzle_migrations`;
      const [counts] = await tx`
        SELECT count(*)::text AS total, max(created_at)::text AS latest,
          count(*) FILTER (WHERE status IN ('running', 'queued'))::int AS active
        FROM public.heartbeat_runs`;
      return { ...identity, ...counts, hashes: rows.map(r => r.hash) };
    });
  } finally {
    await sql.end({ timeout: 1 });
  }
}

export async function compatibleDatabase(ctx, hashes, expected) {
  const { database } = ctx;
  let snapshot;
  try {
    snapshot = await (ctx.inspectDatabase ?? readDatabase)(database);
  } catch {
    throw new ReleaseError("database_unverified", "manual");
  }
  check(snapshot?.port === database.port && snapshot.name === "paperclip"
    && fs.realpathSync(snapshot.directory) === database.directory, "wrong_database", "manual");
  check(snapshot.plugins === false, "plugin_migrations", "manual");
  check(Array.isArray(snapshot.hashes) && isDeepStrictEqual(snapshot.hashes.sort(), hashes),
    "database_migrations", "manual");
  check(snapshot.active === 0, "database_busy", "deferred");
  check(typeof snapshot.total === "string" && /^\d+$/.test(snapshot.total)
    && (snapshot.latest === null || typeof snapshot.latest === "string"), "missing_run_evidence", "manual");
  const evidence = hash(JSON.stringify([hashes, snapshot.total, snapshot.latest]));
  check(!expected || expected === evidence, "new_runs", "manual");
  return evidence;
}

export function stoppedDatabase({ directory }) {
  // A cold failure may be rolled back without starting a second database only
  // if the shutdown checkpoint is still intact. A boot changes pg_control.
  check(!fs.lstatSync(path.join(directory, "postmaster.pid"), { throwIfNoEntry: false }),
    "database_still_running", "manual");
  const controlPath = path.join(directory, "global/pg_control");
  check(fs.lstatSync(controlPath).isFile(), "missing_database_checkpoint", "manual");
  const control = fs.readFileSync(controlPath);
  check(control.length > 0, "missing_database_checkpoint", "manual");
  return hash(control);
}
