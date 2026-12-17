import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, promisify } from "node:util";
import { observeProcess, status } from "./drain.mjs";
import { check, optionalJson, ReleaseError, syncPath } from "./store.mjs";

const helper = fileURLToPath(new URL("./supervisor-intent.mjs", import.meta.url));
const intentName = "hot-restart-intent.json";

async function intentCommand(ctx, operation, intent) {
  await promisify(execFile)(process.execPath, [helper, operation, JSON.stringify(intent)], {
    cwd: ctx.cwd, timeout: 15_000,
    env: {
      PATH: [path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter),
      TMPDIR: ctx.stateDir,
      PAPERCLIP_HOME: ctx.instanceHome, PAPERCLIP_INSTANCE_ID: ctx.instanceId,
    },
  });
}

export function newIntent(process) {
  return {
    requestedAt: new Date().toISOString(), recoveryRequestId: randomUUID(),
    previousServerPid: process.pid, previousServerIdentity: process.startedAt, previousServerVersion: process.version,
    // The supervisor can supply the OS timestamp. Sandboxed services that
    // cannot execute ps still have an independently checked boot identity.
    previousServerStartedAt: process.osStartedAt,
    drainRequired: false, requestedByRunId: null, preflightActiveRunIds: [],
  };
}

export function verifyIntent(ctx, expected, stopped) {
  const intent = optionalJson(path.join(ctx.root, intentName));
  check(isDeepStrictEqual(intent, optionalJson(path.join(ctx.instanceHome, intentName))),
    "restart_intent_changed", "manual");
  check(intent?.version === 1 && intent.requestedAt === expected.requestedAt
    && intent.recoveryRequestId === expected.recoveryRequestId
    && intent.previousServerPid === expected.previousServerPid
    && intent.previousServerIdentity === expected.previousServerIdentity
    && intent.previousServerStartedAt === expected.previousServerStartedAt
    && intent.previousServerVersion === expected.previousServerVersion && intent.drainRequired === false
    && Array.isArray(intent.preflightActiveRunIds) && !intent.preflightActiveRunIds.length,
    "restart_intent_changed", "manual");
  const snapshot = intent.shutdownSnapshot;
  check(stopped ? (Array.isArray(snapshot?.activeRuns) && !snapshot.activeRuns.length
    && ["SIGINT", "SIGTERM"].includes(snapshot.signal) && Date.parse(snapshot.capturedAt) >= Date.parse(intent.requestedAt))
    : !snapshot, "invalid_shutdown_snapshot", "manual");
}

export async function writeIntent(ctx, intent) {
  const target = path.join(ctx.root, intentName);
  check(!fs.existsSync(target) && !fs.existsSync(path.join(ctx.instanceHome, intentName)),
    "restart_in_progress", "deferred");
  await intentCommand(ctx, "write", intent);
  verifyIntent(ctx, intent, false);
  syncPath(target);
  syncPath(ctx.root);
}

export async function cancelIntent(ctx, expected) {
  if (expected) await intentCommand(ctx, "cancel", expected);
}

export async function waitHealthy(ctx) {
  const deadline = Date.now() + (ctx.startTimeoutMs ?? 60_000);
  for (;;) {
    // null is a supervisor assertion that no launch is in flight. A transient
    // health outage alone must never be interpreted as a dead process.
    check(await status(ctx), "launch_failed");
    try {
      return await observeProcess(ctx);
    } catch (error) {
      if (!(error instanceof ReleaseError) || error.status !== "deferred") throw error;
      check(Date.now() < deadline, "health_timeout", "manual");
      await delay(200);
    }
  }
}

export async function confirmReport(ctx, intent, process) {
  check(intent.previousServerPid !== process.pid && Date.parse(process.startedAt) >= Date.parse(intent.requestedAt)
    && Date.parse(process.startedAt) > Date.parse(intent.previousServerIdentity), "wrong_process", "manual");
  const deadline = Date.now() + (ctx.reportTimeoutMs ?? 10_000);
  let report;
  for (;;) {
    report = optionalJson(path.join(ctx.root, "hot-restart-report.json"));
    if (report?.requestedAt === intent.requestedAt) break;
    check(Date.now() < deadline, "missing_restart_report", "manual");
    await delay(150);
  }
  check(report.version === 1 && report.previousServerPid === intent.previousServerPid
    && report.previousServerVersion === intent.previousServerVersion && report.newServerPid === process.pid
    && report.newServerVersion === process.version && report.drainRequired === false && !report.drainReason
    && Date.parse(report.completedAt) >= Date.parse(intent.requestedAt), "wrong_restart_report", "manual");
  // This rollout admits no runs. Even an adopted or skipped run contradicts
  // preflight and requires investigation before doing anything else.
  check(Array.isArray(report.lostRunIds) && report.lostRunIds.length === 0, "lost_runs", "manual");
  for (const key of ["adoptedRunIds", "finalizedWhileDownRunIds", "skippedRunIds", "runs"]) {
    check(Array.isArray(report[key]) && report[key].length === 0, "unexplained_runs", "manual");
  }
}
