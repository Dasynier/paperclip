import { useState } from "react";
import { RefreshCw } from "lucide-react";
import type { AiManagedConnectionSummary } from "@paperclipai/shared";
import { describeError } from "@/api/errors";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { ToggleSwitch } from "@/components/ui/toggle-switch";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";
import { cn, formatDateTime } from "@/lib/utils";
import { useLocalModelUpdate } from "./useLocalModelUpdate";

export function LocalEndpointModels({ account }: { account: AiManagedConnectionSummary }) {
  const { canManage, update, error } = useLocalModelUpdate(account);
  const [draft, setDraft] = useState<string | null>(null);
  if (account.routing?.kind !== "local") return null;
  const { models } = account.routing;
  const { autoSync = false, lastSyncedAt } = account.localModelSync ?? {};
  const editing = draft !== null && canManage;
  const busy = update.isPending;
  const ids = [...new Set(draft?.split(/[,\n]/).map(id => id.trim()).filter(Boolean))];
  const invalid = ids.length > 200 || ids.some(id => id.length > 256);
  function saveModels() {
    const previous = new Map(models.map(model => [model.id, model]));
    update.mutate({ models: ids.map(id => previous.get(id) ?? { id }) }, {
      onSuccess: result => { if (!result.error) setDraft(null); },
    });
  }

  return (
    <section aria-label="Local models" className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">Local models ({models.length})</h3>
        {canManage && !editing && (
          <div className="flex flex-wrap items-center gap-2">
            {!autoSync && <Button type="button" size="sm" variant="ghost" disabled={busy}
              onClick={() => { update.reset(); setDraft(models.map(model => model.id).join("\n")); }}>
              Edit models
            </Button>}
            <Button type="button" size="sm" variant="outline" disabled={busy}
              onClick={() => update.mutate({ refresh: true })}>
              <RefreshCw className="size-4" aria-hidden />
              {busy && update.variables?.refresh ? "Refreshing…" : "Refresh models"}
            </Button>
          </div>
        )}
      </div>
      <div className="flex items-center justify-between gap-3">
        <div className="space-y-1">
          <p className="text-sm">Automatic sync{!canManage && (autoSync ? " · On" : " · Off")}</p>
          <p className="text-xs text-muted-foreground">
            {autoSync ? "Checks the endpoint every 5 minutes." : "This list stays fixed until refreshed."}
            {canManage && (autoSync ? " Turn off sync to edit the list." : " Refresh or sync to replace it with the endpoint’s models.")}
          </p>
        </div>
        {canManage && <ToggleSwitch aria-label="Automatic sync" checked={autoSync} disabled={busy || editing}
          onCheckedChange={checked => update.mutate(checked ? { autoSync: true, refresh: true } : { autoSync: false })} />}
      </div>
      {editing ? (
        <div className="space-y-2">
          <label className="block space-y-1 text-xs text-muted-foreground">
            Model IDs, one per line or separated by commas
            <Textarea aria-label="Model IDs" className={cn("max-h-60 font-mono text-foreground", ANALYTICS_MASK_CLASS)}
              value={draft} onChange={event => setDraft(event.target.value)} disabled={busy}
              aria-invalid={invalid} spellCheck={false} autoCapitalize="none" />
          </label>
          {invalid && <p role="alert" className="text-xs text-destructive">Enter up to 200 model IDs of 256 characters each.</p>}
          {autoSync && <p role="alert" className="text-xs text-destructive">Sync was turned on elsewhere. Copy your changes before closing the editor.</p>}
          <div className="flex items-center justify-between gap-2">
            <Button type="button" size="sm" variant="ghost" disabled={busy}
              onClick={() => { setDraft(null); update.reset(); }}>Cancel</Button>
            <Button type="button" size="sm" disabled={busy || invalid || autoSync} onClick={saveModels}>
              {busy ? "Saving…" : "Save models"}
            </Button>
          </div>
        </div>
      ) : models.length ? (
        <ul aria-label="Model IDs" className={cn("max-h-40 space-y-1 overflow-y-auto break-all font-mono text-xs", ANALYTICS_MASK_CLASS)}>
          {models.map(model => <li key={model.id}>{model.id}</li>)}
        </ul>
      ) : (
        <p className="text-xs text-muted-foreground">No models saved. Enter a model ID on the agent.</p>
      )}
      {lastSyncedAt && <p className="text-xs text-muted-foreground">
        Last synced <time className="font-mono" dateTime={lastSyncedAt}>{formatDateTime(lastSyncedAt)}</time>
      </p>}
      {error && <p role="alert" className="text-sm text-destructive">{describeError(error).body}</p>}
    </section>
  );
}
