// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BrowserRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getConnectableAppDefinition, type ToolApplication, type ToolConnection } from "@paperclipai/shared";
import { BreadcrumbProvider } from "@/context/BreadcrumbContext";
import { ToastProvider } from "@/context/ToastContext";
import { TooltipProvider } from "@/components/ui/tooltip";
import { Browse } from "./Browse";

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

const fixtures = vi.hoisted(() => ({
  applications: [] as ToolApplication[],
  connections: [] as ToolConnection[],
}));

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: "company-1",
    selectedCompany: { id: "company-1", issuePrefix: "PAP" },
  }),
}));

vi.mock("@/hooks/useCloudInstance", () => ({
  useCloudInstance: () => ({ managed: true }),
}));

vi.mock("@/hooks/useChatConnectorsEnabled", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/hooks/useChatConnectorsEnabled")>();
  return { ...actual, useChatConnectorsEnabled: () => ({ enabled: false }) };
});

vi.mock("@/hooks/useMemoryConnectorsEnabled", () => ({
  useMemoryConnectorsEnabled: () => ({ enabled: false }),
}));

vi.mock("@/hooks/useConnectorAvailability", () => ({
  useConnectorAvailability: () => ({ enabled: () => true }),
}));

vi.mock("@/api/companies-query", () => ({
  useAccountIdentity: () => ({ userId: "user-1", settled: true }),
}));

vi.mock("./AssistantConnection", () => ({
  AssistantConnectionTile: () => null,
  useAssistantConnections: () => ({ loaded: true, rows: [] }),
}));

vi.mock("@/hooks/useTailscaleConnections", () => ({
  useTailscaleConnections: () => ({ canManage: false, data: [] }),
}));

vi.mock("@/api/ai-connections", () => ({
  aiConnectionsApi: {
    list: vi.fn(async () => ({
      currentUserId: "user-1",
      connections: ["active", "archived", "disabled", "revoked"].map(id => ({
        id, companyId: "company-1", routing: { kind: "local" }, status: id === "revoked" ? "revoked" : "connected",
      })),
    })),
  },
}));

vi.mock("@/api/tools", () => ({
  toolsApi: {
    listGallery: vi.fn(async () => ({ apps: [getConnectableAppDefinition("slack")!, getConnectableAppDefinition("local")!] })),
    listApplications: vi.fn(async () => ({ applications: fixtures.applications })),
    listConnections: vi.fn(async () => ({ connections: fixtures.connections })),
    listAggregatorApps: vi.fn(async () => ({
      apps: [],
      discovery: { availability: "unavailable" },
      sync: { status: "idle" },
    })),
    syncAggregatorApps: vi.fn(async () => ({
      apps: [],
      discovery: { availability: "unavailable" },
      sync: { status: "idle" },
    })),
  },
}));

vi.mock("@/api/chatEndpoints", () => ({
  chatEndpointsApi: { list: vi.fn(async () => []) },
}));

vi.mock("@/api/agents", () => ({
  agentsApi: { list: vi.fn(async () => []) },
}));

vi.mock("@/api/access", () => ({
  accessApi: { listUserDirectory: vi.fn(async () => ({ users: [] })) },
}));

vi.mock("@/api/mcpSkills", () => ({
  mcpSkillsApi: { list: vi.fn(async () => []) },
}));

vi.mock("@/api/companySkills", () => ({
  companySkillsApi: {
    catalogList: vi.fn(async () => []),
    list: vi.fn(async () => []),
    installCatalog: vi.fn(),
  },
}));

function ConnectDestination() {
  const location = useLocation();
  return <div data-testid="connect-destination">{`${location.pathname}${location.search}`}</div>;
}

function activeComposioConnection(): ToolConnection {
  return {
    id: "conn-composio-1",
    companyId: "company-1",
    applicationId: "app-composio-1",
    name: "Work Composio",
    transport: "mcp_remote",
    authKind: "oauth",
    status: "active",
    enabled: true,
    healthStatus: "ok",
    connectionPurpose: "tool",
    credentialPolicy: "organization",
    config: { sourceTemplateKey: "composio" },
  } as unknown as ToolConnection;
}

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  fixtures.applications = [];
  fixtures.connections = [];
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  host.remove();
  document.body.innerHTML = "";
  window.history.replaceState({}, "", "/");
  vi.clearAllMocks();
});

async function renderBrowseAt(url: string) {
  window.history.replaceState({}, "", url);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <ToastProvider>
          <BreadcrumbProvider>
            <TooltipProvider>
              <BrowserRouter>
                <Routes>
                  <Route path="/:companyPrefix/apps" element={<Browse />} />
                  <Route path="/:companyPrefix/apps/plugin/:pluginKey" element={<Browse />} />
                  <Route path="/:companyPrefix/apps/connect" element={<ConnectDestination />} />
                  <Route path="/:companyPrefix/apps/:connectionId/permissions" element={<ConnectDestination />} />
                </Routes>
              </BrowserRouter>
            </TooltipProvider>
          </BreadcrumbProvider>
        </ToastProvider>
      </QueryClientProvider>,
    );
  });
}

function findButton(label: string | RegExp, container: ParentNode = document): HTMLButtonElement | undefined {
  return [...container.querySelectorAll("button")].find((button) => {
    const text = button.textContent?.trim() ?? "";
    const aria = button.getAttribute("aria-label") ?? "";
    return typeof label === "string"
      ? text === label || aria === label
      : label.test(text) || label.test(aria);
  });
}

describe("Browse aggregator connect dialog navigation", () => {
  it("navigates to Composio setup when clicking Composio from Plugins -> Slack -> Connect with no saved Composio gateway", async () => {
    await renderBrowseAt("/PAP/apps/plugin/aggregator%3Aslack");

    await vi.waitFor(() => {
      expect(findButton("Connect Slack")).toBeDefined();
    });

    await act(async () => {
      findButton("Connect Slack")!.click();
    });

    await vi.waitFor(() => {
      const dialog = document.querySelector('[role="dialog"]');
      expect(dialog?.textContent).toContain("Connect Slack");
      expect(findButton(/Composio/, dialog!)).toBeDefined();
    });

    const dialog = document.querySelector('[role="dialog"]')!;
    await act(async () => {
      findButton(/Composio/, dialog)!.click();
    });

    expect(`${window.location.pathname}${window.location.search}`).toBe(
      "/PAP/apps/connect?source=composio&targetToolkit=slack",
    );
    expect(host.querySelector('[data-testid="connect-destination"]')?.textContent).toBe(
      "/PAP/apps/connect?source=composio&targetToolkit=slack",
    );
  });

  it("navigates to new Composio account setup instead of bouncing back to /apps when opened via ?source=composio", async () => {
    fixtures.connections = [activeComposioConnection()];
    await renderBrowseAt("/PAP/apps?source=composio&targetToolkit=slack");

    await vi.waitFor(() => {
      expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
        "Connect Slack through Composio",
      );
    });

    const select = document.querySelector("#composio-app-account") as HTMLSelectElement | null;
    expect(select).not.toBeNull();
    await act(async () => {
      select!.value = "__new__";
      select!.dispatchEvent(new Event("change", { bubbles: true }));
    });

    await vi.waitFor(() => {
      expect(findButton("Connect new account")).toBeDefined();
    });

    await act(async () => {
      findButton("Connect new account")!.click();
    });

    expect(`${window.location.pathname}${window.location.search}`).toBe(
      "/PAP/apps/connect?source=composio&targetToolkit=slack&new=1",
    );
    expect(host.querySelector('[data-testid="connect-destination"]')?.textContent).toBe(
      "/PAP/apps/connect?source=composio&targetToolkit=slack&new=1",
    );
  });

  it("strips ?source=composio back to /apps when the dialog is dismissed without navigating", async () => {
    fixtures.connections = [activeComposioConnection()];
    await renderBrowseAt("/PAP/apps?source=composio&targetToolkit=slack");

    await vi.waitFor(() => {
      expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
        "Connect Slack through Composio",
      );
    });

    await act(async () => {
      findButton("Back")!.click();
    });
    await vi.waitFor(() => {
      expect(findButton("Cancel")).toBeDefined();
    });
    await act(async () => {
      findButton("Cancel")!.click();
    });

    await vi.waitFor(() => {
      expect(document.querySelector('[role="dialog"]')).toBeNull();
    });
    expect(`${window.location.pathname}${window.location.search}`).toBe("/PAP/apps");
  });

  it("stays on the Slack plugin page when the connect dialog is cancelled", async () => {
    await renderBrowseAt("/PAP/apps/plugin/aggregator%3Aslack");

    await vi.waitFor(() => {
      expect(findButton("Connect Slack")).toBeDefined();
    });

    await act(async () => {
      findButton("Connect Slack")!.click();
    });
    await vi.waitFor(() => {
      expect(findButton("Cancel")).toBeDefined();
    });
    await act(async () => {
      findButton("Cancel")!.click();
    });

    await vi.waitFor(() => {
      expect(document.querySelector('[role="dialog"]')).toBeNull();
    });
    expect(`${window.location.pathname}${window.location.search}`).toBe(
      "/PAP/apps/plugin/aggregator%3Aslack",
    );
  });
});

it("keeps a working local AI account manageable after its parent app is archived", async () => {
  fixtures.applications = [{
    id: "app-local", applicationKey: "app-gallery:local", companyId: "company-1",
    name: "Local endpoint", status: "archived", type: "mcp_http",
  } as ToolApplication];
  const active: ToolConnection = {
    id: "active", uid: "local", applicationId: "app-local", companyId: "company-1", name: "Magpie",
    connectionKind: "managed", ownership: "customer", authKind: "api_key", credentialSource: "paperclip_vault",
    transportConfig: {}, credentialSecretRefs: [], healthCheckedAt: null, lastError: null,
    createdByAgentId: null, createdByUserId: "user-1", createdAt: new Date(), updatedAt: new Date(),
    status: "active", enabled: true, healthStatus: "ok", credentialPolicy: "shared",
    transport: "runtime_auth", connectionPurpose: "ai",
    config: { ai: { provider: "openai", method: "api_key", routing: {
      kind: "local", protocol: "responses", auth: "none", baseUrl: "http://localhost:3425/v1", models: [],
    } } },
  };
  fixtures.connections = [
    active,
    { ...active, id: "archived", name: "Old account", status: "archived" },
    { ...active, id: "disabled", name: "Disabled account", enabled: false },
    { ...active, id: "revoked", name: "Revoked account", healthStatus: "missing_secret" },
    { ...active, id: "hidden", name: "Hidden account" },
  ];
  await renderBrowseAt("/PAP/apps?source=installed");
  await vi.waitFor(() => expect(findButton("Local endpoint")).toBeDefined());
  await act(async () => { findButton("Local endpoint")!.click(); });
  await vi.waitFor(() => expect(findButton("Magpie settings")).toBeDefined());
  expect(host.textContent).not.toMatch(/Old account|Disabled account|Revoked account|Hidden account/);
  await act(async () => { findButton("Magpie settings")!.click(); });
  expect(window.location.pathname).toBe("/PAP/apps/active/permissions");
});
