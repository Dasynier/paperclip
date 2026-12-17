import { isDeepStrictEqual } from "node:util";
import { and, eq, sql } from "drizzle-orm";
import { type Db, connectionGrants, toolConnections } from "@paperclipai/db";
import {
  localModelSyncSchema, type LocalModelResult, type LocalModelSync, type UpdateLocalModels,
} from "@paperclipai/shared";
import { conflict, forbidden, HttpError, unprocessable } from "../errors.js";
import { logActivity } from "./activity-log.js";
import { aiConnectionService } from "./ai-connections.js";
import type { ConnectionManagementContext } from "./connection-management.js";
import type { createDeliveryWorkCoordinator } from "./delivery-work-coordinator.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "./delivery-work-notifications.js";
import { discoverLocalEndpointModels, LocalModelDiscoveryError } from "./local-endpoint-models.js";

const SYNC_INTERVAL = 5 * 60_000;
type Actor = { userId: string; manager: boolean; context?: ConnectionManagementContext }
  | { userId: string; scheduled: true; signal: AbortSignal };

/** The route and credential come only from the authorized, stored account. */
export async function updateLocalModels(
  db: Db, companyId: string, connectionId: string, actor: Actor, input: UpdateLocalModels,
): Promise<LocalModelResult> {
  const service = aiConnectionService(db);
  const { row: { connection, grant }, metadata } = await service.readableAccount(companyId, actor.userId, connectionId);
  const routing = metadata.routing;
  if (routing?.kind !== "local" || !routing.baseUrl || metadata.method !== "api_key")
    throw unprocessable("Choose a local endpoint.");
  const scheduled = "scheduled" in actor;
  if (grant.kind === "user" ? grant.subjectUserId !== actor.userId : !scheduled && !actor.manager)
    throw forbidden("You cannot manage this connection.");
  if (!connection.enabled || connection.status !== "active" || grant.status !== "active" || connection.healthStatus !== "ok")
    throw unprocessable("Reconnect this local endpoint before updating its models.");

  const previous = localModelSyncSchema.safeParse(connection.config.localModelSync).data ?? { autoSync: false };
  const stored = connection.config.localModelSync;
  const enabledBy = stored && typeof stored === "object" && "enabledBy" in stored && typeof stored.enabledBy === "string"
    ? stored.enabledBy : undefined;
  if (scheduled && (!previous.autoSync || enabledBy !== actor.userId || actor.signal.aborted))
    return { ...previous, models: routing.models };
  const autoSync = input.autoSync ?? previous.autoSync;
  if (input.models && autoSync) throw conflict("Turn off automatic sync before editing models.");
  let models = input.models ?? routing.models;
  const state: LocalModelSync = { autoSync };
  if (!input.models && previous.lastSyncedAt) state.lastSyncedAt = previous.lastSyncedAt;
  if (input.refresh || input.autoSync) {
    try {
      const apiKey = await service.credential({ connection, grant });
      models = await discoverLocalEndpointModels({ baseUrl: routing.baseUrl, auth: routing.auth, apiKey });
      state.lastSyncedAt = new Date().toISOString();
    } catch (error) {
      const message = error instanceof LocalModelDiscoveryError ? error.message : "Unable to access this local endpoint’s credentials.";
      if (!scheduled) throw unprocessable(message);
      state.error = message;
    }
  }
  // Avoid periodic database writes and activity events for an unchanged catalog.
  if (scheduled && (actor.signal.aborted ||
      (isDeepStrictEqual(models, routing.models) && previous.error === state.error))) {
    return { ...previous, models: routing.models };
  }

  await db.transaction(async tx => {
    if (!scheduled) await actor.context?.reauthorize();
    // Keep the same lock order as credential reconnect. Never hold a lock over HTTP.
    const [currentGrant] = await tx.select().from(connectionGrants).where(and(
      eq(connectionGrants.companyId, companyId), eq(connectionGrants.connectionId, connectionId),
      eq(connectionGrants.id, grant.id), eq(connectionGrants.status, "active"),
    )).for("update");
    const [current] = await tx.select().from(toolConnections).where(and(
      eq(toolConnections.companyId, companyId), eq(toolConnections.id, connectionId),
      eq(toolConnections.connectionPurpose, "ai"), eq(toolConnections.status, "active"), eq(toolConnections.enabled, true),
    )).for("update");
    if (!current || !currentGrant || current.healthStatus !== "ok" ||
        currentGrant.updatedAt.getTime() !== grant.updatedAt.getTime() ||
        !isDeepStrictEqual(current.config.ai, connection.config.ai) ||
        !isDeepStrictEqual(current.config.localModelSync, connection.config.localModelSync)) {
      throw conflict("The connection changed during sync. Reload it and try again.");
    }
    if (!scheduled && autoSync !== previous.autoSync)
      await notifyDeliveryWork(tx, DELIVERY_QUEUES.localModelSync, companyId);
    const sync = autoSync ? { ...state, enabledBy: input.autoSync ? actor.userId : enabledBy } : state;
    await tx.update(toolConnections).set({
      config: { ...current.config, ai: { ...metadata, routing: { ...routing, models } }, localModelSync: sync },
      updatedAt: new Date(),
    }).where(and(eq(toolConnections.companyId, companyId), eq(toolConnections.id, connectionId)));
    await logActivity(tx as unknown as Db, {
      companyId,
      ...(scheduled ? { actorType: "system" as const, actorId: "local-model-sync" }
        : actor.context?.audit ?? { actorType: "user" as const, actorId: actor.userId }),
      action: state.error ? "ai_connection.model_sync_failed" : "ai_connection.models_updated",
      entityType: "tool_connection", entityId: connectionId,
      details: { count: models.length, autoSync, scheduled },
    });
  });
  return { ...state, models };
}

// A local /models API has no push notifications. Only opted-in, active connections
// have a deadline. Startup restores those obligations, and disabling the last
// connection removes the deadline without a recurring empty scan.
export function registerLocalModelSync(db: Db, coordinator: ReturnType<typeof createDeliveryWorkCoordinator>) {
  let next: number | null = null;
  const deadlines = new Map<string, number>();
  return coordinator.register(DELIVERY_QUEUES.localModelSync, {
    retryMs: 30_000,
    pausePassiveMaintenance: true,
    nextRunAt: () => next,
    hasPending: async () => false,
    async run(signal) {
      const active = await db.select({
        companyId: toolConnections.companyId, id: toolConnections.id,
        userId: sql<string>`${toolConnections.config} #>> '{localModelSync,enabledBy}'`,
        lastSync: sql<string | null>`${toolConnections.config} #>> '{localModelSync,lastSyncedAt}'`,
      }).from(toolConnections).innerJoin(connectionGrants, and(
        eq(connectionGrants.companyId, toolConnections.companyId), eq(connectionGrants.connectionId, toolConnections.id),
        eq(connectionGrants.status, "active"),
      )).where(and(
        eq(toolConnections.connectionPurpose, "ai"), eq(toolConnections.status, "active"), eq(toolConnections.enabled, true),
        eq(toolConnections.healthStatus, "ok"),
        sql`${toolConnections.config} @> '{"ai":{"routing":{"kind":"local"}},"localModelSync":{"autoSync":true}}'::jsonb`,
      ));
      const ids = new Set(active.map(row => row.id));
      for (const id of deadlines.keys()) if (!ids.has(id)) deadlines.delete(id);
      next = null;
      for (const row of active) {
        if (signal.aborted) return;
        if (!row.userId) continue;
        let due = Math.max(deadlines.get(row.id) ?? 0, row.lastSync ? Date.parse(row.lastSync) + SYNC_INTERVAL : 0);
        if (!(due > Date.now())) {
          try {
            await updateLocalModels(db, row.companyId, row.id, { userId: row.userId, scheduled: true, signal }, { refresh: true });
          } catch (error) {
            // A revoked grant or concurrent change must not block the other endpoints.
            if (!(error instanceof HttpError) || ![403, 404, 409, 422].includes(error.status)) throw error;
          }
          due = Date.now() + SYNC_INTERVAL;
          deadlines.set(row.id, due);
        }
        next = Math.min(next ?? Infinity, due);
      }
    },
  });
}
