import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { AiManagedConnectionSummary, UpdateLocalModels } from "@paperclipai/shared";
import { aiConnectionsApi } from "@/api/ai-connections";
import { queryKeys } from "@/lib/queryKeys";

export function useLocalModelUpdate(account: AiManagedConnectionSummary | undefined) {
  const client = useQueryClient();
  const canManage = account?.routing?.kind === "local" && account.status === "connected" && account.canManageLocalModels === true;
  const update = useMutation({
    mutationKey: ["local-models", account?.companyId, account?.id, account?.grantId],
    mutationFn: (input: UpdateLocalModels) => {
      if (!account || !canManage) throw new Error("You can’t update models for this connection.");
      return aiConnectionsApi.updateLocalModels(account.companyId, account.id, input);
    },
    onSuccess: async () => {
      if (!account) return;
      await Promise.all([
        client.invalidateQueries({ queryKey: ["ai-connections", account.companyId] }),
        client.invalidateQueries({ queryKey: queryKeys.tools.connection(account.id), exact: true }),
        client.invalidateQueries({ queryKey: queryKeys.tools.connections(account.companyId) }),
      ]);
    },
  });
  const message = account?.localModelSync?.error ?? (!account?.localModelSync ? update.data?.error : undefined);
  const error = update.error ?? (message ? new Error(message) : null);
  return { canManage, update, error };
}
