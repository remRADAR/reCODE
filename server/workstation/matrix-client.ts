/**
 * RADARMatrix client — the single server-side seam to the authority system.
 *
 * Every call goes to the Matrix API routes that actually exist in
 * stayAKTiV/RADARMatrix `apps/matrix-api/server.mjs`:
 *
 *   GET  /api/workspace/status
 *   GET  /api/workspace/projects
 *   GET  /api/workspace/tree/:projectId
 *   GET  /api/workspace/file/:projectId?path=
 *   PUT  /api/workspace/file/:projectId
 *   GET  /api/workspace/git/:projectId
 *   POST /api/workspace/terminal
 *   POST /api/chat
 *   POST /api/plan
 *   GET  /api/agents
 *   GET  /api/connections
 *   GET  /api/extensions
 *
 * No endpoint is invented here. If a route is absent upstream the call fails
 * with an explicit upstream error and the UI reports it as unavailable.
 *
 * The bearer key lives only in the server environment. It is never returned
 * to a client, never logged, and never placed in a response body.
 */
import { ENV } from "../_core/env";

const REQUEST_TIMEOUT_MS = 8_000;

export type MatrixEnvelope<T> =
  | { success: true; data: T }
  | { success: false; error?: { code?: string; message?: string } };

export class MatrixError extends Error {
  code: string;
  status: number;
  constructor(code: string, message: string, status = 502) {
    super(message);
    this.name = "MatrixError";
    this.code = code;
    this.status = status;
  }
}

function stripTrailingSlashes(value: string): string {
  let out = value;
  while (out.endsWith("/")) out = out.slice(0, -1);
  return out;
}

export function matrixConfig() {
  const base = stripTrailingSlashes(process.env.RADARMATRIX_API_BASE || "");
  const key = process.env.RADARMATRIX_API_KEY || "";
  if (!base || !key) return null;
  try {
    const url = new URL(base);
    const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
    if (url.protocol !== "https:" && !local) return null;
    return { base: stripTrailingSlashes(url.toString()), key };
  } catch {
    return null;
  }
}

export function matrixConfigured(): boolean {
  return matrixConfig() !== null;
}

/**
 * Resolve a Matrix API path against the configured base and confirm the result
 * keeps the same origin. URL parsing makes the origin check authoritative, so
 * a path can never redirect the bearer key to another host.
 */
function resolveMatrixUrl(base: string, path: string): string | null {
  if (!path.startsWith("/") || path.startsWith("//")) return null;
  let resolved: URL;
  try {
    resolved = new URL(path, base);
  } catch {
    return null;
  }
  if (resolved.origin !== new URL(base).origin) return null;
  return resolved.toString();
}

async function request<T>(
  method: "GET" | "POST" | "PUT",
  path: string,
  body?: unknown,
): Promise<T> {
  const config = matrixConfig();
  if (!config) {
    throw new MatrixError("NOT_CONFIGURED", "RADARMatrix is not configured on this server.", 503);
  }
  const target = resolveMatrixUrl(config.base, path);
  if (!target) {
    throw new MatrixError("BAD_PATH", "Invalid RADARMatrix request path.", 400);
  }
  let response: Response;
  try {
    response = await fetch(target, {
      method,
      headers: {
        authorization: `Bearer ${config.key}`,
        accept: "application/json",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      cache: "no-store",
    });
  } catch {
    throw new MatrixError("UPSTREAM_UNAVAILABLE", "RADARMatrix did not answer.", 502);
  }
  const payload = (await response.json().catch(() => null)) as MatrixEnvelope<T> | null;
  if (!response.ok || !payload || payload.success !== true) {
    const message =
      payload && "error" in payload && payload.error?.message
        ? payload.error.message
        : `RADARMatrix returned HTTP ${response.status}.`;
    throw new MatrixError("UPSTREAM_ERROR", message, response.status === 404 ? 404 : 502);
  }
  return payload.data;
}

export const matrix = {
  status: () => request<Record<string, unknown>>("GET", "/api/workspace/status"),
  projects: () =>
    request<{ projects?: { id: string; name: string }[] }>("GET", "/api/workspace/projects"),
  tree: (projectId: string) =>
    request<{ projectId: string; children: unknown[]; truncated: boolean }>(
      "GET",
      `/api/workspace/tree/${encodeURIComponent(projectId)}`,
    ),
  readFile: (projectId: string, path: string) =>
    request<{ path: string; content: string; size: number; language: string }>(
      "GET",
      `/api/workspace/file/${encodeURIComponent(projectId)}?${new URLSearchParams({ path }).toString()}`,
    ),
  writeFile: (projectId: string, path: string, content: string) =>
    request<{ path: string; size: number }>(
      "PUT",
      `/api/workspace/file/${encodeURIComponent(projectId)}`,
      { path, content },
    ),
  gitStatus: (projectId: string) =>
    request<Record<string, unknown>>(
      "GET",
      `/api/workspace/git/${encodeURIComponent(projectId)}`,
    ),
  terminal: (projectId: string, command: string) =>
    request<Record<string, unknown>>("POST", "/api/workspace/terminal", { projectId, command }),
  chat: (message: string, history: { role: string; content: string }[] = []) =>
    request<{ reply: string; providerId?: string; model?: string; latencyMs?: number }>(
      "POST",
      "/api/chat",
      { message, history },
    ),
  plan: (goal: string) =>
    request<Record<string, unknown>>("POST", "/api/plan", { goal }),
  agents: () => request<Record<string, unknown>>("GET", "/api/agents"),
  connections: () => request<Record<string, unknown>>("GET", "/api/connections"),
  extensions: () => request<Record<string, unknown>>("GET", "/api/extensions"),

  /* Governed tool approvals (RADARMatrix is the authority). */
  requestTool: (tool: string, params: Record<string, unknown>, workspaceId?: string | null) =>
    request<{
      approval_id: string;
      tool: string;
      action: string;
      params: Record<string, unknown>;
      status: string;
      approval_required: boolean;
      executed: boolean;
      expires_at: string;
    }>("POST", "/api/tools/request", { tool, params, workspace_id: workspaceId ?? null }),
  toolApprovals: (limit = 100) =>
    request<{ approvals: MatrixToolApproval[] }>("GET", `/api/tools/approvals?limit=${limit}`),
  toolApproval: (id: string) =>
    request<MatrixToolApproval>("GET", `/api/tools/approvals/${encodeURIComponent(id)}`),
  decideToolApproval: (id: string, decision: "approve" | "deny") =>
    request<MatrixToolApproval>(
      "POST",
      `/api/tools/approvals/${encodeURIComponent(id)}/${decision}`,
      {},
    ),
  completeToolApproval: (id: string, outcome: { ok: boolean; summary?: string; error?: string }) =>
    request<MatrixToolApproval>(
      "POST",
      `/api/tools/approvals/${encodeURIComponent(id)}/complete`,
      outcome,
    ),
};

export type MatrixToolApproval = {
  id: string;
  tool: string;
  action: string;
  params: Record<string, unknown>;
  workspaceId: string | null;
  requestedBy: string;
  status: "pending" | "approved" | "denied" | "expired" | "executed" | "failed";
  approvalRequired: boolean;
  requestedAt: string;
  expiresAt: string;
  decidedAt: string | null;
  decidedBy: string | null;
  execution: { ok: boolean; summary: string | null; error: string | null; completedAt: string } | null;
};

/** Strip host filesystem roots before anything reaches a client. */
export function publicProject(project: { id: string; name: string }) {
  return { id: project.id, name: project.name, source: "matrix" as const };
}

export function founderOpenIdConfigured(): boolean {
  return Boolean(ENV.ownerOpenId);
}
