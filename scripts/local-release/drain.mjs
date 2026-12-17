import { check, ReleaseError } from "./store.mjs";

const route = "/api/instance/task-drain";

export async function readApi(ctx, endpoint, method = "GET", body) {
  try {
    const response = await fetch(ctx.baseUrl + endpoint, {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(ctx.apiTimeoutMs ?? 5_000),
      headers: {
        ...(ctx.apiKey ? { Authorization: "Bearer " + ctx.apiKey } : {}),
        Origin: ctx.baseUrl,
        "Content-Type": "application/json",
      },
      body: body && JSON.stringify(body),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error();
    }
    return await response.json();
  } catch {
    throw new ReleaseError("api_unavailable", "deferred");
  }
}

export async function status(ctx) {
  let process;
  try {
    process = await ctx.supervisor.status();
  } catch {
    throw new ReleaseError("supervisor_unavailable", "deferred");
  }
  check(process === null || (Number.isSafeInteger(process?.pid) && process.pid > 0),
    "unverified_supervisor", "manual");
  if (process?.osStartedAt != null) {
    check(typeof process.osStartedAt === "string" && Number.isFinite(Date.parse(process.osStartedAt)),
      "unverified_supervisor", "manual");
  }
  return process;
}

export async function observeProcess(ctx, expected) {
  const before = await status(ctx);
  check(before, "service_not_running", "deferred");
  const health = await readApi(ctx, "/api/health");
  const after = await status(ctx);
  const pid = after?.pid;
  const osStartedAt = after?.osStartedAt ? new Date(after.osStartedAt).toISOString() : null;
  const startedAt = health?.serverInfo?.processStartedAt;
  const version = health?.serverVersion ?? health?.version;
  check(health?.status === "ok" && typeof version === "string" && version
    && typeof startedAt === "string" && Number.isFinite(Date.parse(startedAt))
    && typeof health.commit === "string" && /^[a-f0-9]{40}$/.test(health.commit),
    "invalid_health", "deferred");
  check(pid === before.pid && after.osStartedAt === before.osStartedAt
    && (!expected || (pid === expected.pid && startedAt === expected.startedAt
      && osStartedAt === expected.osStartedAt && version === expected.version && health.commit === expected.commit)),
    "process_changed", "deferred");
  return { process: { pid, startedAt, osStartedAt, version, commit: health.commit }, health };
}

function sameLease(info, lease) {
  return info.draining === true && info.startedAt === lease.startedAt && info.expiresAt === lease.expiresAt
    && info.ownerId === lease.ownerId && typeof info.ownerId === "string" && info.ownerId.length > 0;
}

export function checkExpiry(lease) {
  // Leave time for the two local renames and the supervisor to initiate shutdown.
  check(Date.parse(lease.expiresAt) > Date.now() + 3_000, "drain_expiring", "deferred");
}

export async function admission(ctx, process, lease) {
  const info = await readApi(ctx, route + "?upgradeReadiness=1");
  const r = info?.upgradeReadiness;
  check(info?.quiescent === true && info.activeRuns === 0 && info.pendingWakes === 0
    && r?.truncated === false && r.ready === !lease && r.draining === !!lease
    && r.activeRuns === 0 && r.pendingWakes === 0 && r.blockingRuns === 0 && r.retainedBlockedRuns === 0,
    "instance_busy", "deferred");
  check(lease ? sameLease(info, lease) : (info.draining === false && !info.ownerId),
    "drain_changed", "deferred");
  await observeProcess(ctx, process);
  if (lease) checkExpiry(lease);
}

export async function startDrain(ctx, process) {
  await admission(ctx, process);
  const ttlMs = ctx.ttlMs ?? 90_000;
  check(Number.isSafeInteger(ttlMs) && ttlMs >= 5_000 && ttlMs <= 300_000, "invalid_ttl");
  // The idle variant is the only drain that atomically rejects competing
  // owners on both POST and DELETE. It also fences ordinary HTTP admission.
  const { startedAt, expiresAt, ownerId } = await readApi(ctx, route, "POST", { ttlMs, purpose: "idle" });
  check(typeof ownerId === "string" && ownerId && Date.parse(expiresAt) - Date.parse(startedAt) === ttlMs
    && Date.parse(startedAt) <= Date.now(), "unverified_drain", "deferred");
  return { startedAt, expiresAt, ownerId };
}

export async function releaseDrain(ctx, process, lease) {
  if (!lease || Date.parse(lease.expiresAt) <= Date.now()) return;
  try {
    const info = await readApi(ctx, route);
    if (!sameLease(info, lease)) return;
    await observeProcess(ctx, process);
    await readApi(ctx, route + "?ownerId=" + encodeURIComponent(lease.ownerId), "DELETE");
  } catch {
    // A lost response or a new process makes ownership uncertain. Never
    // fall back to an unscoped DELETE. The server expires this lease itself.
  }
}
