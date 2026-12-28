/**
 * Workstation API client.
 *
 * Every call goes to the reCODE server's /api/workstation surface. The client
 * never holds a provider secret: credentials live in the server environment.
 */
import type {
  AgentTurnResponse,
  ApprovalRequest,
  AuditEvent,
  BrowserHostStatus,
  BrowserTab,
  Capability,
  FileNode,
  GitStatus,
  IntegrationDefinition,
  ProjectSummary,
  TerminalResult,
} from "@recode/contracts";

export type ApiResult<T> =
  | { ok: true; data: T }
  | { ok: false; code: string; message: string };

const BASE = "/api/workstation";

/**
 * Resolve a workstation API path against the current origin and confirm the
 * result stays inside the /api/workstation surface. Parsing with URL (rather
 * than string concatenation) makes the origin check authoritative, so a path
 * can never escape to another host.
 */
function safePath(path: string): string | null {
  if (!path.startsWith("/") || path.startsWith("//")) return null;
  let resolved: URL;
  try {
    resolved = new URL(`${BASE}${path}`, window.location.origin);
  } catch {
    return null;
  }
  if (resolved.origin !== window.location.origin) return null;
  if (!resolved.pathname.startsWith(`${BASE}/`) && resolved.pathname !== BASE) return null;
  return `${resolved.pathname}${resolved.search}`;
}

async function call<T>(path: string, init?: RequestInit): Promise<ApiResult<T>> {
  const url = safePath(path);
  if (!url) return { ok: false, code: "BAD_PATH", message: "Invalid workstation request path." };
  let response: Response;
  try {
    response = await fetch(url, {
      ...init,
      headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
      credentials: "same-origin",
    });
  } catch {
    return { ok: false, code: "NETWORK", message: "The workstation server did not answer." };
  }
  const payload = (await response.json().catch(() => null)) as
    | { success: true; data: T }
    | { success: false; error?: { code?: string; message?: string } }
    | null;
  if (!payload) {
    return { ok: false, code: "BAD_RESPONSE", message: `HTTP ${response.status}` };
  }
  if (payload.success === true) return { ok: true, data: payload.data };
  return {
    ok: false,
    code: payload.error?.code ?? "ERROR",
    message: payload.error?.message ?? `HTTP ${response.status}`,
  };
}

export const api = {
  capabilities: () => call<{ contractVersion: string; capabilities: Capability[] }>("/capabilities"),
  projects: () => call<{ projects: ProjectSummary[] }>("/projects"),
  tree: (projectId: string) =>
    call<{ projectId: string; children: FileNode[]; truncated: boolean; source: string }>(
      `/tree/${encodeURIComponent(projectId)}`,
    ),
  readFile: (projectId: string, path: string) =>
    call<{ path: string; content: string; size: number; language: string }>(
      `/file/${encodeURIComponent(projectId)}?path=${encodeURIComponent(path)}`,
    ),
  writeFile: (projectId: string, path: string, content: string) =>
    call<{ path: string; size: number }>(`/file/${encodeURIComponent(projectId)}`, {
      method: "PUT",
      body: JSON.stringify({ path, content }),
    }),
  git: (projectId: string) => call<GitStatus>(`/git/${encodeURIComponent(projectId)}`),
  terminal: (projectId: string, command: string, cwd?: string) =>
    call<TerminalResult>("/terminal", {
      method: "POST",
      body: JSON.stringify({ projectId, command, cwd }),
    }),
  agentTurn: (message: string, projectId: string | null, history: { role: "user" | "assistant"; content: string }[]) =>
    call<AgentTurnResponse>("/agent/turn", {
      method: "POST",
      body: JSON.stringify({ message, projectId, history }),
    }),
  integrations: () => call<{ integrations: IntegrationDefinition[] }>("/integrations"),
  executeIntegration: (body: {
    integrationId: string;
    actionId: string;
    args?: Record<string, unknown>;
    projectId?: string | null;
    approvalId?: string;
  }) =>
    call<{ ok: boolean; data?: unknown; error?: string; approval?: ApprovalRequest }>(
      "/integrations/execute",
      { method: "POST", body: JSON.stringify(body) },
    ),
  approvals: () => call<{ approvals: ApprovalRequest[] }>("/approvals"),
  browserAutomationRequest: (body: {
    action: string;
    tabId?: string;
    url?: string;
    expression?: string;
    projectId?: string | null;
  }) =>
    call<{
      ok: boolean;
      approvalId?: string;
      status?: string;
      executed?: boolean;
      detail?: string;
      error?: string;
      code?: string;
    }>("/browser/automation/request", { method: "POST", body: JSON.stringify(body) }),
  browserAutomationApprovals: () =>
    call<{
      ok: boolean;
      approvals?: Array<{
        id: string;
        tool: string;
        action: string;
        params: Record<string, unknown>;
        status: string;
        requestedAt: string;
        expiresAt: string;
        execution: { ok: boolean; summary: string | null; error: string | null; completedAt: string } | null;
      }>;
      error?: string;
    }>("/browser/automation/approvals"),
  browserAutomationDecide: (id: string, decision: "approve" | "deny", projectId?: string | null) =>
    call<{
      ok: boolean;
      approvalId?: string;
      status?: string;
      executed?: boolean;
      detail?: string;
      data?: unknown;
      error?: string;
      code?: string;
    }>(`/browser/automation/approvals/${encodeURIComponent(id)}/${decision}`, {
      method: "POST",
      body: JSON.stringify({ projectId: projectId ?? null }),
    }),
  decideApproval: (id: string, decision: "approve" | "deny") =>
    call<ApprovalRequest>(`/approvals/${encodeURIComponent(id)}/${decision}`, { method: "POST" }),
  audit: (limit = 100) => call<{ events: AuditEvent[] }>(`/audit?limit=${limit}`),
  browserStatus: () => call<BrowserHostStatus>("/browser/status"),
  browserProfiles: () => call<{ profiles: string[] }>("/browser/profiles"),
  browserExtensions: () =>
    call<{
      supported: boolean;
      manifestV3: boolean;
      detail: string;
      directory: string;
      installed: Array<{ id: string; name: string; version: string; manifestVersion: number; path: string; valid: boolean; detail: string }>;
      loaded: Array<{ id: string; url: string; title: string; type: string }>;
      errors: string[];
    }>("/browser/extensions"),
  browserInstallExtension: (files: Array<{ path: string; contentBase64: string }>, name?: string) =>
    call<{ extension: { id: string; name: string; version: string; valid: boolean; detail: string } }>(
      "/browser/extensions/install",
      { method: "POST", body: JSON.stringify({ files, name }) },
    ),
  browserRemoveExtension: (name: string) =>
    call<{ removed: boolean }>(`/browser/extensions/${encodeURIComponent(name)}`, { method: "DELETE" }),
  browserStartProfile: (profile: string) =>
    call<BrowserHostStatus>("/browser/profiles", { method: "POST", body: JSON.stringify({ profile }) }),
  browserTabs: () => call<{ tabs: BrowserTab[] }>("/browser/tabs"),
  browserNewTab: (url: string, profile?: string) =>
    call<{ tab: BrowserTab }>("/browser/tabs", {
      method: "POST",
      body: JSON.stringify({ url, profile }),
    }),
  browserCloseTab: (tabId: string) =>
    call<{ closed: boolean }>(`/browser/tabs/${encodeURIComponent(tabId)}`, { method: "DELETE" }),
  browserNavigate: (tabId: string, url: string) =>
    call<{ tab: BrowserTab }>(`/browser/tabs/${encodeURIComponent(tabId)}/navigate`, {
      method: "POST",
      body: JSON.stringify({ url }),
    }),
  browserHistory: (tabId: string, delta: -1 | 1) =>
    call<{ tab: BrowserTab }>(`/browser/tabs/${encodeURIComponent(tabId)}/history`, {
      method: "POST",
      body: JSON.stringify({ delta }),
    }),
  browserEvaluate: (tabId: string, expression: string) =>
    call<{ value: unknown }>(`/browser/tabs/${encodeURIComponent(tabId)}/evaluate`, {
      method: "POST",
      body: JSON.stringify({ expression }),
    }),
  /** Screenshot is binary PNG, not the JSON envelope. Returns an object URL. */
  browserScreenshot: async (tabId: string): Promise<ApiResult<string>> => {
    try {
      const shotUrl = safePath(`/browser/tabs/${encodeURIComponent(tabId)}/screenshot`);
      if (!shotUrl) return { ok: false, code: "BAD_PATH", message: "Invalid screenshot path." };
      const response = await fetch(shotUrl, {
        credentials: "same-origin",
        cache: "no-store",
      });
      if (!response.ok) {
        const payload = (await response.json().catch(() => null)) as
          | { error?: { code?: string; message?: string } }
          | null;
        return {
          ok: false,
          code: payload?.error?.code ?? "ERROR",
          message: payload?.error?.message ?? `HTTP ${response.status}`,
        };
      }
      const blob = await response.blob();
      return { ok: true, data: URL.createObjectURL(blob) };
    } catch {
      return { ok: false, code: "NETWORK", message: "The workstation server did not answer." };
    }
  },
};
