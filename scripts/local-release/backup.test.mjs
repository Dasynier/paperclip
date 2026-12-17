import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { protectInstall } from "./backup.mjs";
import { digestPayload } from "./payload.mjs";

test("protect the original package modes under a private process umask", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "release-copy-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const payloadPath = path.join(root, "previous");
  fs.mkdirSync(payloadPath);
  const binary = path.join(payloadPath, "runner");
  fs.writeFileSync(binary, "executable");
  fs.chmodSync(binary, 0o755);
  fs.symlinkSync("runner", path.join(payloadPath, "link"));
  const configPath = path.join(root, "config.json");
  fs.writeFileSync(configPath, "{}");
  fs.writeFileSync(path.join(root, ".env"), "");
  const ctx = { root, configPath, paths: { manifestPath: configPath }, database: { key: configPath }, stateDir: root, digestPayload };
  const digest = digestPayload(payloadPath);
  const prev = process.umask(0o077);
  try {
    const archive = await protectInstall(ctx, { payloadPath }, digest);
    const copy = JSON.parse(fs.readFileSync(path.join(archive, "paths.json"), "utf8")).archive;
    assert.equal(digestPayload(copy), digest);
    assert.equal(fs.statSync(path.join(copy, "runner")).mode & 0o777, 0o755);
    assert.equal(fs.statSync(archive).mode & 0o777, 0o700);
  } finally { process.umask(prev); }
});

test("parallel tree checks agree with the synchronous digest and reject bad paths", async t => {
  const { hashPackage } = await import("./hash.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "digest-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "marker"), "fixture");
  assert.equal(await hashPackage(dir), digestPayload(dir));
  await assert.rejects(hashPackage(path.join(dir, "absent")));
});
