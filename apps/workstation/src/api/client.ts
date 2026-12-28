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

async function call<T>(path: string, init?: RequestInit): Promise<ApiResult<T>> {
  let response: Response;
  try {
    response = await fetch(`${BASE}${path}`, {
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
  decideApproval: (id: string, decision: "approve" | "deny") =>
    call<ApprovalRequest>(`/approvals/${encodeURIComponent(id)}/${decision}`, { method: "POST" }),
  audit: (limit = 100) => call<{ events: AuditEvent[] }>(`/audit?limit=${limit}`),
  browserStatus: () => call<BrowserHostStatus>("/browser/status"),
};
