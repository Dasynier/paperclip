import { isDeepStrictEqual } from "node:util";
import { admission, checkExpiry, observeProcess, releaseDrain, startDrain, status } from "./drain.mjs";
import { compareMigrations, compatibleDatabase, stoppedDatabase } from "./migration.mjs";
import {
  assertInstall, check, observeInstall, ReleaseError, switchInstall, verifyPair, verifyPayload,
} from "./store.mjs";
import { cancelIntent, confirmReport, newIntent, verifyIntent, waitHealthy, writeIntent } from "./supervisor.mjs";

const beforeSwitch = ["checking", "protecting", "draining", "backup", "authorizing", "requesting"];
const duringSwitch = ["switching", "linked", "stopping"];
const duringRestore = ["restoring", "previous_linked", "stopping_candidate"];

function cause(error, phase) {
  if (!error) return "interrupted";
  return error instanceof ReleaseError ? error.message : phase + "_failed";
}

function finish(ctx, result, reason, process) {
  const { journal } = ctx;
  const a = journal.active;
  const receipt = {
    requestId: a.requestId, key: a.key, repo: a.candidate.repo, sha: a.candidate.sha, digest: a.candidate.digest,
    status: result, phase: a.phase, at: new Date().toISOString(),
    ...(reason && { reason }), ...(a.reason && { initialFailure: a.reason }),
    ...(a.archiveDir && { archiveDir: a.archiveDir }),
    ...(a.original && { oldPid: a.original.pid }),
    ...(process && { runningSha: process.commit, newPid: process.pid }),
    ...(process && process.pid !== a.original?.pid && { lostRunIds: [], requestedAt: a.intent.requestedAt }),
  };
  if (result === "deployed" || result === "rolled_back") {
    journal.lastGood = result === "deployed" ? a.candidate : a.current;
  }
  if (result === "manual" && !beforeSwitch.includes(a.phase)) {
    // Keep both pins and every handoff observation available to the operator.
    journal.blocked = receipt;
  } else {
    journal.active = null;
  }
  journal.lastResult = receipt;
  if (result !== "deferred") journal.receipts.push(receipt);
  ctx.save();
  return receipt;
}

async function smoke(ctx, target, health, rollback) {
  try {
    return await ctx.smoke({ baseUrl: ctx.baseUrl, payloadPath: target.payloadPath, health, rollback }) === true;
  } catch {
    return false;
  }
}

function hashes(ctx) {
  const { previous, candidate, database } = ctx.journal.active;
  check(isDeepStrictEqual(ctx.database, database), "database_identity_changed", "manual");
  return compareMigrations(previous.payloadPath, candidate.payloadPath);
}

async function accept(ctx, rollback) {
  const a = ctx.journal.active;
  const target = rollback ? a.current : a.candidate;
  const { process, health } = await waitHealthy(ctx);
  await confirmReport(ctx, a.intent, process);
  assertInstall(ctx, rollback ? "previous" : "next");
  await verifyPayload(ctx, target);
  await compatibleDatabase(ctx, hashes(ctx), a.databaseEvidence);
  await admission(ctx, process);
  const matches = process.commit === target.sha && process.version === target.version;
  const passed = matches && await smoke(ctx, target, health, rollback);
  await observeProcess(ctx, process);
  assertInstall(ctx, rollback ? "previous" : "next");
  if (passed) return finish(ctx, rollback ? "rolled_back" : "deployed", a.reason, process);
  check(!rollback, "previous_smoke_failed", "manual");
  const reason = matches ? "smoke_failed" : "wrong_running_version";
  ctx.checkpoint("draining_candidate", { reason, replacement: process });
  return drainReplacement(ctx);
}

export async function startAndCheck(ctx, rollback) {
  const a = ctx.journal.active;
  const target = rollback ? a.current : a.candidate;
  assertInstall(ctx, rollback ? "previous" : "next");
  check(await status(ctx) === null, "unexpected_process", "manual");
  verifyIntent(ctx, a.intent, true);
  await ctx.supervisor.start({ payloadPath: target.payloadPath, rollback });
  ctx.checkpoint(rollback ? "verifying_previous" : "verifying");
  return accept(ctx, rollback);
}

async function drainReplacement(ctx) {
  const a = ctx.journal.active;
  const process = a.replacement;
  const rollbackLease = await startDrain(ctx, process);
  const intent = newIntent(process);
  ctx.checkpoint("requesting_rollback", { rollbackLease, originalIntent: a.intent, intent });
  await admission(ctx, process, rollbackLease);
  await compatibleDatabase(ctx, hashes(ctx), a.databaseEvidence);
  await writeIntent(ctx, intent);
  return restore(ctx);
}

// This is a directed restore to an exact historical manifest and payload.
// Never use update --rollback: replaying it can toggle back to a rejected build.
async function restore(ctx) {
  const a = ctx.journal.active;
  const process = a.replacement;
  await verifyPair(ctx, a.current, a.candidate);
  const migrations = hashes(ctx);
  if (process) {
    await compatibleDatabase(ctx, migrations, a.databaseEvidence);
    await admission(ctx, process, a.rollbackLease);
    verifyIntent(ctx, a.intent, false);
    checkExpiry(a.rollbackLease);
  } else {
    check(await status(ctx) === null && stoppedDatabase(ctx.database) === a.control,
      "unproven_cold_failure", "manual");
    verifyIntent(ctx, a.intent, true);
  }
  if (!duringRestore.includes(a.phase)) assertInstall(ctx, "next");
  ctx.checkpoint("restoring");
  switchInstall(ctx, true);
  if (process) {
    ctx.checkpoint("stopping_candidate");
    await admission(ctx, process, a.rollbackLease);
    verifyIntent(ctx, a.intent, false);
    await ctx.supervisor.stop({ pid: process.pid, startedAt: process.startedAt });
  }
  return startPrevious(ctx);
}

async function startPrevious(ctx) {
  const a = ctx.journal.active;
  check(await status(ctx) === null, "replacement_not_stopped", "manual");
  verifyIntent(ctx, a.intent, true);
  stoppedDatabase(ctx.database);
  ctx.checkpoint("starting_previous");
  return startAndCheck(ctx, true);
}

async function undoPartialSwitch(ctx, reason) {
  const a = ctx.journal.active;
  await observeProcess(ctx, a.original);
  await verifyPayload(ctx, a.current);
  const state = observeInstall(ctx.paths, a.previous, a.next);
  const changed = state.link === "next" || state.manifest === "next";
  if (changed) {
    ctx.checkpoint("undoing");
    switchInstall(ctx, true);
  }
  await cancelIntent(ctx, a.intent);
  await releaseDrain(ctx, a.original, a.lease);
  if (!changed && !["undoing", "previous_linked"].includes(a.phase)) return finish(ctx, "deferred", reason);
  const { process, health } = await observeProcess(ctx, a.original);
  check(await smoke(ctx, a.current, health, true), "previous_smoke_failed", "manual");
  assertInstall(ctx, "previous");
  return finish(ctx, "rolled_back", reason, process);
}

async function reconcile(ctx, error) {
  const a = ctx.journal.active;
  const reason = cause(error, a.phase);
  if (beforeSwitch.includes(a.phase)) {
    if (a.intent) {
      await observeProcess(ctx, a.original);
      await cancelIntent(ctx, a.intent);
    }
    await releaseDrain(ctx, a.original, a.lease);
    return finish(ctx, error ? (error instanceof ReleaseError ? error.status : "failed") : "deferred", reason);
  }

  check(isDeepStrictEqual(ctx.database, a.database), "database_identity_changed", "manual");
  const running = await status(ctx);
  if ((duringSwitch.includes(a.phase) || a.phase === "undoing"
      || (a.phase === "previous_linked" && !a.control && !a.replacement))
    && running?.pid === a.original.pid) {
    return undoPartialSwitch(ctx, reason);
  }
  if (["starting", "verifying", "stopping"].includes(a.phase)) {
    assertInstall(ctx, "next");
    if (running) {
      // A healthy process without a verified report is not a launch failure.
      // Never stop it or replay a start after an inconclusive acceptance probe.
      if (error) throw error;
      return accept(ctx, false);
    }
    verifyIntent(ctx, a.intent, true);
    // In "stopping" no launch has yet been requested. In "starting" a
    // crashed child might have opened the DB, so require the saved checkpoint.
    const control = a.phase === "stopping" ? stoppedDatabase(ctx.database) : a.control;
    check(control && control === stoppedDatabase(ctx.database), "database_checkpoint_changed", "manual");
    Object.assign(a, { reason, control });
    return restore(ctx);
  }
  if (!error && ["starting_previous", "verifying_previous"].includes(a.phase)) {
    check(running, "previous_launch_failed", "manual");
    return accept(ctx, true);
  }
  if (!error && duringRestore.includes(a.phase)) {
    if (a.replacement && !running) {
      assertInstall(ctx, "previous");
      await verifyPayload(ctx, a.current);
      return startPrevious(ctx);
    }
    return restore(ctx);
  }
  if (!error && a.phase === "draining_candidate") return drainReplacement(ctx);
  if (!error && a.phase === "requesting_rollback") return restore(ctx);
  throw error ?? new ReleaseError("unknown_recovery_state", "manual");
}

export async function recover(ctx, error) {
  try {
    return await reconcile(ctx, error);
  } catch (failure) {
    const a = ctx.journal.active;
    if (!a) throw failure;
    if (a.replacement && a.rollbackLease) {
      await releaseDrain(ctx, a.replacement, a.rollbackLease);
    }
    return finish(ctx, "manual", cause(failure, a.phase));
  }
}
