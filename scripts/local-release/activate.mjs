import { backupInstance, inspectConfig, protectInstall, verifyProtectedFiles } from "./backup.mjs";
import { admission, checkExpiry, observeProcess, startDrain, status } from "./drain.mjs";
import { compareMigrations, compatibleDatabase, stoppedDatabase } from "./migration.mjs";
import { recover, startAndCheck } from "./recover.mjs";
import {
  assertInstall, candidateRecord, check, observeInstall, payloadInfo, store, switchInstall, verifyPair, withReleaseLocks,
} from "./store.mjs";
import { newIntent, verifyIntent, writeIntent } from "./supervisor.mjs";

function policyInput(ctx) {
  const { candidate, requestId, current } = ctx.journal.active;
  return structuredClone({ candidate, requestId, current });
}

async function policy(ctx) {
  check(await ctx.authorize(policyInput(ctx)) === true, "authorization_changed", "deferred");
  check(await ctx.compatibility(policyInput(ctx)) === true, "incompatible_run_state", "manual");
}

// Keep this synchronous through the link flip or the call into the supervisor.
function checkLocalApproval(ctx, lease) {
  verifyProtectedFiles(ctx);
  checkExpiry(lease);
  if (ctx.localEnabled !== undefined) {
    check(ctx.localEnabled(policyInput(ctx)) === true, "authorization_changed", "deferred");
  }
}

async function promote(ctx) {
  const a = ctx.journal.active;
  await policy(ctx);
  const { process } = await observeProcess(ctx);
  // The first customized npm service can report an unrelated working-tree
  // HEAD. Its pin is the operator's verified digest plus the installed stamp.
  check(process.version === a.current.version && (a.previous.source === "npm" || process.commit === a.current.sha),
    "wrong_current_version", "manual");
  await admission(ctx, process);
  await verifyPair(ctx, a.current, a.candidate);
  const hashes = compareMigrations(a.previous.payloadPath, a.candidate.payloadPath);
  const databaseEvidence = await compatibleDatabase(ctx, hashes);

  ctx.checkpoint("protecting", { original: process, databaseEvidence, database: ctx.database });
  const archiveDir = await protectInstall(ctx, a.previous, a.current.digest);
  if (ctx.beforeDrain) check(await ctx.beforeDrain() === true, "task_changed", "deferred");
  ctx.checkpoint("draining", { archiveDir });
  const lease = await startDrain(ctx, process);
  ctx.checkpoint("backup", { lease });
  await admission(ctx, process, lease);
  const backupFile = await backupInstance(ctx);

  ctx.checkpoint("authorizing", { backupFile });
  await policy(ctx);
  await verifyPair(ctx, a.current, a.candidate);
  await compatibleDatabase(ctx, hashes, databaseEvidence);
  await admission(ctx, process, lease);
  if (ctx.confirmTarget !== undefined) {
    check(await ctx.confirmTarget(policyInput(ctx)) === true, "authorization_changed", "deferred");
    checkExpiry(lease);
  }
  const intent = newIntent(process);
  ctx.checkpoint("requesting", { intent });
  await writeIntent(ctx, intent);
  await admission(ctx, process, lease);
  ctx.checkpoint("switching");
  assertInstall(ctx, "previous");
  verifyIntent(ctx, intent, false);
  checkLocalApproval(ctx, lease);
  switchInstall(ctx, false);
  ctx.checkpoint("stopping");
  await admission(ctx, process, lease);
  assertInstall(ctx, "next");
  verifyIntent(ctx, intent, false);
  checkLocalApproval(ctx, lease);
  await ctx.supervisor.stop({ pid: process.pid, startedAt: process.startedAt });
  check(await status(ctx) === null, "old_process_not_stopped", "manual");
  verifyIntent(ctx, intent, true);
  const control = stoppedDatabase(ctx.database);
  ctx.checkpoint("starting", { control });
  return startAndCheck(ctx, false);
}

async function controller(opts, callback) {
  return withReleaseLocks(opts, async ctx => {
    if (ctx.journal.blocked) {
      check(!ctx.candidate || (ctx.candidate.sha === ctx.journal.blocked.sha
        && ctx.candidate.digest === ctx.journal.blocked.digest), "manual_recovery_required", "manual");
      return ctx.journal.blocked;
    }
    ctx.digestPayload ??= (await import("./hash.mjs")).hashPackage;
    ctx.database = inspectConfig(ctx);
    return callback(ctx);
  });
}

/**
 * Use a dedicated, trusted stateDir for one install and instance pair.
 * supervisor.status() returns { pid, osStartedAt? } or null only after a confirmed stop.
 * stop({ pid, startedAt }) must check identity, await a graceful exit and
 * prevent automatic relaunch. start({ payloadPath, rollback }) must use
 * current, returning once a process exists or throwing on a failed launch.
 * authorize and compatibility independently attest policy at the current
 * SHA. Optional confirmTarget rechecks it after hashing, and localEnabled
 * must synchronously return true before switching and before stopping.
 * smoke checks the homepage, referenced assets and an authorized read.
 */
export function activateRelease(opts) {
  return controller(opts, async ctx => {
    const { requestId, journal, paths } = ctx;
    check(typeof requestId === "string" && requestId.length > 0 && requestId.length <= 256, "invalid_request");
    const candidate = candidateRecord(paths, ctx.candidate);
    const key = candidate.repoId + ":" + candidate.sha;
    if (journal.active) {
      check(journal.active.key === key && journal.active.candidate.digest === candidate.digest,
        "recovery_required", "manual");
      return recover(ctx);
    }
    const prior = journal.receipts.find(receipt => receipt.key === key || receipt.requestId === requestId);
    if (prior) {
      check(prior.key === key && prior.digest === candidate.digest && prior.repo === candidate.repo,
        "release_conflict", "manual");
      return { ...prior, duplicate: true };
    }
    const previous = store.assertManagedInstallStore(paths);
    observeInstall(paths, previous);
    const { sha, version } = payloadInfo(previous.payloadPath);
    check(previous.version === version && previous.payloadPath !== candidate.payloadPath
      && (previous.source === "npm" || (previous.sha === sha && previous.repo === candidate.repo)),
      "unexpected_current", "manual");
    check(typeof ctx.expectedCurrentDigest === "string" && /^[a-f0-9]{64}$/.test(ctx.expectedCurrentDigest),
      "missing_current_pin", "manual");
    const current = { ...previous, sha, digest: ctx.expectedCurrentDigest };
    check(!journal.lastGood || (journal.lastGood.digest === current.digest && journal.lastGood.sha === sha
      && journal.lastGood.payloadPath === previous.payloadPath), "unexpected_current", "manual");
    const next = store.buildNextManifest({
      source: "git", channel: "pinned", repo: candidate.repo, ref: candidate.sha, sha: candidate.sha,
      version: candidate.version, payloadPath: candidate.payloadPath, installedAt: new Date().toISOString(),
    }, previous);
    // Drop undefined optional fields so comparisons survive a journal reload.
    journal.active = structuredClone({ key, requestId, candidate, previous, current, next: JSON.parse(JSON.stringify(next)) });
    ctx.checkpoint("checking");
    try {
      return await promote(ctx);
    } catch (error) {
      if (!journal.active) throw error;
      return recover(ctx, error);
    }
  });
}

/** Reconcile an interrupted operation before admitting a new request. */
export function recoverRelease(opts) {
  return controller(opts, ctx => ctx.journal.active ? recover(ctx) : ctx.journal.lastResult ?? null);
}
