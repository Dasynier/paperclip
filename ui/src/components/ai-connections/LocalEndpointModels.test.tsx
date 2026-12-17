// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AiManagedConnectionSummary, AiConnectionList } from "@paperclipai/shared";
import { LocalEndpointModels } from "./LocalEndpointModels";
import { useConnectionModels } from "./useConnectionModels";

const { list, updateLocalModels } = vi.hoisted(() => ({ list: vi.fn(), updateLocalModels: vi.fn() }));
vi.mock("@/api/ai-connections", () => ({ aiConnectionsApi: { list, updateLocalModels } }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const key = ["ai-connections", "company"];
const account: AiManagedConnectionSummary = {
  id: "local", grantId: "grant", companyId: "company", provider: "openai", method: "api_key",
  name: "Local endpoint", ownership: "shared", isDefault: false, status: "connected",
  routing: { kind: "local", protocol: "responses", auth: "none", baseUrl: "http://localhost:3425/v1",
    models: [{ id: "local/model-a", label: "A" }] },
  canManageLocalModels: true,
};
let root: Root;
let host: HTMLDivElement;
let client: QueryClient;
let picker: ReturnType<typeof useConnectionModels>;

function Harness() {
  const accounts = useQuery<AiConnectionList>({ queryKey: key, queryFn: () => list("company") });
  picker = useConnectionModels("company", {
    connectionId: "local", grantId: "grant", mode: "shared", provider: "openai", method: "api_key",
  }, "codex_local");
  return <LocalEndpointModels account={accounts.data!.connections[0]} />;
}

function accounts(overrides: Partial<AiManagedConnectionSummary> = {}): AiConnectionList {
  return { currentUserId: "user", canManageConnections: true, connections: [{ ...account, ...overrides }] };
}

async function render(overrides?: Partial<AiManagedConnectionSummary>) {
  client.setQueryData(key, accounts(overrides));
  await act(() => root.render(<QueryClientProvider client={client}><Harness /></QueryClientProvider>));
}

function button(label: string) {
  return [...host.querySelectorAll("button")].find(el => el.textContent === label)!;
}

async function click(target: HTMLElement) {
  await act(async () => { target.click(); });
  await act(async () => { await vi.waitFor(() => expect(client.isMutating()).toBe(0)); });
}

function edit(text: string) {
  const input = host.querySelector("textarea")!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  list.mockReset().mockResolvedValue(accounts());
  updateLocalModels.mockReset();
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  client.clear();
});

it("starts sync immediately and shares its catalog with agent model pickers", async () => {
  await render();
  const models = [{ id: "local/model-b" }];
  const sync = { autoSync: true, lastSyncedAt: "2026-02-01T03:04:05.000Z" };
  list.mockResolvedValue(accounts({ routing: { ...account.routing!, models }, localModelSync: sync }));
  updateLocalModels.mockResolvedValue({ ...sync, models });
  await click(host.querySelector('[role="switch"]')!);
  expect(updateLocalModels).toHaveBeenCalledWith("company", "local", { autoSync: true, refresh: true });
  await vi.waitFor(() => expect(host.textContent).toContain("local/model-b"));
  expect(host.querySelector("time")?.dateTime).toBe(sync.lastSyncedAt);
  expect(button("Edit models")).toBeUndefined();
  expect(picker?.models.map(model => model.id)).toEqual(["local/model-b"]);
  expect(picker?.localSettings).toBe("/apps/local/permissions");
  act(() => { void picker?.refreshModels?.(); });
  await vi.waitFor(() => expect(updateLocalModels).toHaveBeenLastCalledWith("company", "local", { refresh: true }));

  list.mockResolvedValue(accounts({ localModelSync: { autoSync: false } }));
  updateLocalModels.mockResolvedValue({ autoSync: false, models });
  await vi.waitFor(() => expect(host.querySelector<HTMLButtonElement>('[role="switch"]')!.disabled).toBe(false));
  await click(host.querySelector('[role="switch"]')!);
  expect(updateLocalModels).toHaveBeenLastCalledWith("company", "local", { autoSync: false });
  await vi.waitFor(() => expect(button("Edit models")).toBeDefined());
});

it("keeps the saved catalog visible when the endpoint cannot be reached", async () => {
  await render();
  const sync = { autoSync: false, error: "Local endpoint unavailable." };
  list.mockResolvedValue(accounts({ localModelSync: sync }));
  updateLocalModels.mockResolvedValue({ ...sync, models: account.routing!.models });
  await click(button("Refresh models"));
  await vi.waitFor(() => expect(host.querySelector('[role="alert"]')?.textContent).toContain(sync.error));
  expect(host.textContent).toContain("local/model-a");
  expect(picker?.error).toMatchObject({ message: sync.error });
});

it("retains edits across background updates and failed saves, and preserves existing labels", async () => {
  await render();
  await click(button("Edit models"));
  const draft = "local/model-a, local/model-b\nlocal/model-a";
  edit(draft);
  expect(host.querySelector<HTMLButtonElement>('[role="switch"]')?.disabled).toBe(true);
  await act(async () => { client.setQueryData(key, accounts({ localModelSync: { autoSync: false } })); });
  updateLocalModels.mockRejectedValueOnce(new Error("Cannot save these models."));
  await click(button("Save models"));
  await vi.waitFor(() => expect(host.querySelector('[role="alert"]')?.textContent).toContain("Cannot save"));
  expect(host.querySelector("textarea")?.value).toBe(draft);
  const models = [{ id: "local/model-a", label: "A" }, { id: "local/model-b" }];
  expect(updateLocalModels).toHaveBeenCalledWith("company", "local", { models });
  list.mockResolvedValue(accounts({ routing: { ...account.routing!, models } }));
  updateLocalModels.mockResolvedValue({ autoSync: false, models });
  await click(button("Save models"));
  await vi.waitFor(() => expect(host.querySelector("textarea")).toBeNull());
  expect(host.querySelectorAll("li")).toHaveLength(2);
});

it("shows saved IDs without write controls when the server denies model management", async () => {
  await render({ canManageLocalModels: false });
  expect(host.textContent).toContain("local/model-a");
  expect(host.querySelector("button")).toBeNull();
  expect(picker?.refreshModels).toBeUndefined();
  expect(picker?.localSettings).toBeUndefined();
  expect(updateLocalModels).not.toHaveBeenCalled();
});
