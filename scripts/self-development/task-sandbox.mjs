import { mkdirSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { requireCondition } from "./common.mjs";

// The operator reserves both ports inside the sandbox. Discovering host
// processes or copying another instance's environment is unnecessary.
export function validatePorts(ports) {
  const pair = [ports?.server, ports?.database];
  requireCondition(pair[0] !== pair[1] && pair.every(p => Number.isInteger(p) && p > 1023 && p <= 65535),
    "Supply two distinct reserved sandbox ports.");
  return pair;
}

export function provisionEmptyInstance({ config, testHome }, issue, ports) {
  const dir = dirname(config);
  const root = join(testHome, "instances", issue);
  const entries = {
    PAPERCLIP_HOME: testHome, PAPERCLIP_INSTANCE_ID: issue, PAPERCLIP_CONFIG: config,
    PAPERCLIP_CONTEXT: join(root, "context.json"), PAPERCLIP_IN_WORKTREE: "true", PAPERCLIP_DB_BACKUP_ENABLED: "false",
    PAPERCLIP_AGENT_JWT_SECRET: randomBytes(32).toString("base64url"),
    PAPERCLIP_TOOL_ACTION_SIGNING_SECRET: randomBytes(32).toString("base64url"),
  };
  const settings = {
    $meta: { version: 1, updatedAt: new Date().toISOString(), source: "configure" },
    database: {
      mode: "embedded-postgres", embeddedPostgresPort: ports.database, embeddedPostgresDataDir: join(root, "db"),
      backup: { enabled: false, dir: join(root, "data/backups") },
    },
    logging: { mode: "file", logDir: join(root, "logs") },
    server: { deploymentMode: "local_trusted", exposure: "private", host: "127.0.0.1", port: ports.server },
    telemetry: { enabled: false },
    updates: { checkEnabled: false },
    storage: { provider: "local_disk", localDisk: { baseDir: join(root, "data/storage") } },
    secrets: { provider: "local_encrypted", localEncrypted: { keyFilePath: join(root, "secrets/master.key") } },
  };
  mkdirSync(dir, { mode: 0o700 });
  const write = (name, data) => writeFileSync(join(dir, name), data + "\n", { flag: "wx", mode: 0o600 });
  write("seed-empty", "Explicitly empty sandbox instance.");
  write(".env", Object.entries(entries).map(([key, value]) => `${key}=${JSON.stringify(value)}`).join("\n"));
  write("config.json", JSON.stringify(settings, null, 2));
}
