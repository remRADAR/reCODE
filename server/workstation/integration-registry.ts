/**
 * Integration registry — one lifecycle for every provider.
 *
 * Lifecycle: discover -> connect -> capabilities -> typed actions -> validate
 * -> RADARMatrix governance -> approval (when required) -> execute -> result
 * -> audit.
 *
 * Providers are adapters behind a single interface. No provider gets its own
 * bespoke integration system. Credentials are read from the server environment
 * only; nothing here returns a secret to a client.
 */
import { randomUUID } from "node:crypto";
import type {
  ApprovalRequest,
  AuditEvent,
  IntegrationAction,
  IntegrationDefinition,
} from "../../packages/contracts/src/index";
import { matrix, matrixConfigured } from "./matrix-client";
import { browserHost, isAllowedUrl, listInstalledExtensions, toPublicExtension } from "./browser-host";

/* ------------------------------------------------------------------ */
/* Audit + approvals (in-memory, bounded)                              */
/* ------------------------------------------------------------------ */

const MAX_AUDIT = 500;
const auditLog: AuditEvent[] = [];
const approvals = new Map<string, ApprovalRequest>();

export function recordAudit(event: Omit<AuditEvent, "id" | "at">): AuditEvent {
  const entry: AuditEvent = { ...event, id: randomUUID(), at: new Date().toISOString() };
  auditLog.push(entry);
  if (auditLog.length > MAX_AUDIT) auditLog.splice(0, auditLog.length - MAX_AUDIT);
  return entry;
}

export function listAudit(limit = 100): AuditEvent[] {
  return auditLog.slice(-limit).reverse();
}

export function requestApproval(input: {
  action: string;
  summary: string;
  detail?: string;
  ttlMs?: number;
}): ApprovalRequest {
  const now = Date.now();
  const approval: ApprovalRequest = {
    id: randomUUID(),
    action: input.action,
    summary: input.summary,
    detail: input.detail,
    requestedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + (input.ttlMs ?? 5 * 60_000)).toISOString(),
    status: "pending",
  };
  approvals.set(approval.id, approval);
  return approval;
}

export function decideApproval(id: string, decision: "approved" | "denied"): ApprovalRequest | null {
  const approval = approvals.get(id);
  if (!approval) return null;
  if (approval.status !== "pending") return approval;
  if (Date.parse(approval.expiresAt) < Date.now()) {
    approval.status = "expired";
    return approval;
  }
  approval.status = decision;
  return approval;
}

export function getApproval(id: string): ApprovalRequest | null {
  const approval = approvals.get(id);
  if (!approval) return null;
  if (approval.status === "pending" && Date.parse(approval.expiresAt) < Date.now()) {
    approval.status = "expired";
  }
  return approval;
}

export function listApprovals(): ApprovalRequest[] {
  return [...approvals.values()].reverse();
}

/* ------------------------------------------------------------------ */
/* Provider adapter interface                                          */
/* ------------------------------------------------------------------ */

export type AdapterContext = {
  principalId: string;
  projectId: string | null;
};

export type AdapterResult = {
  ok: boolean;
  data?: unknown;
  error?: string;
};

export interface ProviderAdapter {
  id: string;
  name: string;
  category: IntegrationDefinition["category"];
  /** Probe whether the provider is reachable and configured. */
  probe(): Promise<{ connected: boolean; detail: string }>;
  actions: IntegrationAction[];
  execute(actionId: string, input: Record<string, unknown>, ctx: AdapterContext): Promise<AdapterResult>;
}

/* ------------------------------------------------------------------ */
/* RADARMatrix adapter                                                 */
/* ------------------------------------------------------------------ */

const matrixAdapter: ProviderAdapter = {
  id: "radarmatrix",
  name: "RADARMatrix",
  category: "ai",
  actions: [
    {
      id: "matrix.status",
      label: "Workspace status",
      description: "Read the RADARMatrix workspace service status.",
      inputSchema: {},
      requiresApproval: false,
      write: false,
    },
    {
      id: "matrix.projects",
      label: "List projects",
      description: "List projects registered on the RADARMatrix host.",
      inputSchema: {},
      requiresApproval: false,
      write: false,
    },
    {
      id: "matrix.agents",
      label: "Agent directory",
      description: "Read the canonical agent directory.",
      inputSchema: {},
      requiresApproval: false,
      write: false,
    },
    {
      id: "matrix.connections",
      label: "Connections",
      description: "Read the canonical integration connection records.",
      inputSchema: {},
      requiresApproval: false,
      write: false,
    },
    {
      id: "matrix.plan",
      label: "Route a task",
      description: "Deterministic, plan-only task routing to a specialist.",
      inputSchema: { goal: { type: "string" } },
      requiresApproval: false,
      write: false,
    },
    {
      id: "matrix.chat",
      label: "Ask RADARMatrix",
      description: "Send a message to the RADARMatrix model provider.",
      inputSchema: { message: { type: "string" } },
      requiresApproval: false,
      write: false,
    },
  ],
  async probe() {
    if (!matrixConfigured()) {
      return { connected: false, detail: "RADARMATRIX_API_BASE / RADARMATRIX_API_KEY are not set on the server." };
    }
    try {
      await matrix.status();
      return { connected: true, detail: "Matrix API answered /api/workspace/status." };
    } catch (error) {
      return { connected: false, detail: error instanceof Error ? error.message : "Matrix API did not answer." };
    }
  },
  async execute(actionId, input) {
    try {
      switch (actionId) {
        case "matrix.status":
          return { ok: true, data: await matrix.status() };
        case "matrix.projects":
          return { ok: true, data: await matrix.projects() };
        case "matrix.agents":
          return { ok: true, data: await matrix.agents() };
        case "matrix.connections":
          return { ok: true, data: await matrix.connections() };
        case "matrix.plan":
          return { ok: true, data: await matrix.plan(String(input.goal ?? "")) };
        case "matrix.chat":
          return { ok: true, data: await matrix.chat(String(input.message ?? "")) };
        default:
          return { ok: false, error: `Unknown action ${actionId}` };
      }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "RADARMatrix call failed." };
    }
  },
};

/* ------------------------------------------------------------------ */
/* GitHub adapter (server-side token only)                             */
/* ------------------------------------------------------------------ */

const githubAdapter: ProviderAdapter = {
  id: "github",
  name: "GitHub",
  category: "source-control",
  actions: [
    {
      id: "github.repo",
      label: "Repository",
      description: "Read repository metadata for owner/name.",
      inputSchema: { owner: { type: "string" }, repo: { type: "string" } },
      requiresApproval: false,
      write: false,
    },
    {
      id: "github.pulls",
      label: "Pull requests",
      description: "List open pull requests for owner/name.",
      inputSchema: { owner: { type: "string" }, repo: { type: "string" } },
      requiresApproval: false,
      write: false,
    },
  ],
  async probe() {
    const token = process.env.GITHUB_TOKEN || "";
    if (!token) return { connected: false, detail: "GITHUB_TOKEN is not set on the server." };
    try {
      const res = await fetch("https://api.github.com/user", {
        headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" },
        signal: AbortSignal.timeout(6000),
      });
      if (!res.ok) return { connected: false, detail: `GitHub returned HTTP ${res.status}.` };
      return { connected: true, detail: "GitHub token authenticated." };
    } catch {
      return { connected: false, detail: "GitHub did not answer." };
    }
  },
  async execute(actionId, input) {
    const token = process.env.GITHUB_TOKEN || "";
    if (!token) return { ok: false, error: "GITHUB_TOKEN is not set on the server." };
    const owner = String(input.owner ?? "");
    const repo = String(input.repo ?? "");
    if (!/^[\w.-]+$/.test(owner) || !/^[\w.-]+$/.test(repo)) {
      return { ok: false, error: "owner and repo are required." };
    }
    const path =
      actionId === "github.repo"
        ? `/repos/${owner}/${repo}`
        : actionId === "github.pulls"
          ? `/repos/${owner}/${repo}/pulls?state=open`
          : null;
    if (!path) return { ok: false, error: `Unknown action ${actionId}` };
    try {
      const res = await fetch(`https://api.github.com${path}`, {
        headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" },
        signal: AbortSignal.timeout(8000),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) return { ok: false, error: `GitHub returned HTTP ${res.status}.` };
      return { ok: true, data };
    } catch {
      return { ok: false, error: "GitHub did not answer." };
    }
  },
};

/* ------------------------------------------------------------------ */
/* Browser automation adapter (real Chromium host over CDP)            */
/* ------------------------------------------------------------------ */

const browserAdapter: ProviderAdapter = {
  id: "browser",
  name: "Chromium browser",
  category: "browser",
  actions: [
    {
      id: "browser.tabs.list",
      label: "List tabs",
      description: "List the open tabs in the Chromium host process.",
      inputSchema: {},
      requiresApproval: false,
      write: false,
    },
    {
      id: "browser.tab.open",
      label: "Open tab",
      description: "Open a new tab at an http(s) URL in the Chromium host.",
      inputSchema: { url: { type: "string" } },
      requiresApproval: false,
      write: true,
    },
    {
      id: "browser.navigate",
      label: "Navigate",
      description: "Navigate an existing tab to an http(s) URL.",
      inputSchema: { tabId: { type: "string" }, url: { type: "string" } },
      requiresApproval: false,
      write: true,
    },
    {
      id: "browser.screenshot",
      label: "Screenshot",
      description: "Capture a PNG screenshot of a tab (returned as base64).",
      inputSchema: { tabId: { type: "string" } },
      requiresApproval: false,
      write: false,
    },
    {
      id: "browser.evaluate",
      label: "Evaluate script",
      description: "Run a JavaScript expression in a tab and return its value. Requires approval.",
      inputSchema: { tabId: { type: "string" }, expression: { type: "string" } },
      requiresApproval: true,
      write: true,
    },
    {
      id: "browser.extensions.list",
      label: "List extensions",
      description: "List installed MV3 extensions and the extension targets loaded in the host.",
      inputSchema: {},
      requiresApproval: false,
      write: false,
    },
  ],
  async probe() {
    const status = await browserHost().status();
    if (!status.available) {
      return { connected: false, detail: status.detail };
    }
    return {
      connected: true,
      detail: status.version
        ? `Chromium host running (${status.version}).`
        : "Chromium binary found; the host starts on first use.",
    };
  },
  async execute(actionId, input) {
    try {
      switch (actionId) {
        case "browser.tabs.list":
          return { ok: true, data: { tabs: await browserHost().listTabs() } };
        case "browser.tab.open": {
          const url = String(input.url ?? "");
          if (!isAllowedUrl(url)) return { ok: false, error: "Only http, https and about:blank URLs are allowed." };
          return { ok: true, data: await browserHost().newTab(url) };
        }
        case "browser.navigate": {
          const url = String(input.url ?? "");
          if (!isAllowedUrl(url)) return { ok: false, error: "Only http, https and about:blank URLs are allowed." };
          return { ok: true, data: await browserHost().navigate(String(input.tabId ?? ""), url) };
        }
        case "browser.screenshot": {
          const png = await browserHost().screenshot(String(input.tabId ?? ""));
          return { ok: true, data: { mime: "image/png", base64: png.toString("base64"), bytes: png.length } };
        }
        case "browser.evaluate": {
          const value = await browserHost().evaluate(String(input.tabId ?? ""), String(input.expression ?? ""));
          return { ok: true, data: { value } };
        }
        case "browser.extensions.list": {
          const status = await browserHost().status();
          return {
            ok: true,
            data: {
              supported: status.extensions.supported,
              manifestV3: status.extensions.manifestV3,
              installed: listInstalledExtensions().map(toPublicExtension),
              loaded: status.extensions.loaded,
            },
          };
        }
        default:
          return { ok: false, error: `Unknown action ${actionId}` };
      }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "Browser action failed." };
    }
  },
};

/* ------------------------------------------------------------------ */
/* Registry                                                            */
/* ------------------------------------------------------------------ */

const adapters: ProviderAdapter[] = [matrixAdapter, githubAdapter, browserAdapter];

export function getAdapter(id: string): ProviderAdapter | undefined {
  return adapters.find((adapter) => adapter.id === id);
}

export async function describeIntegrations(): Promise<IntegrationDefinition[]> {
  const results: IntegrationDefinition[] = [];
  for (const adapter of adapters) {
    const probe = await adapter.probe();
    results.push({
      id: adapter.id,
      name: adapter.name,
      category: adapter.category,
      lifecycle: probe.connected ? "ready" : "discovered",
      connected: probe.connected,
      detail: probe.detail,
      actions: adapter.actions,
    });
  }
  return results;
}

export async function executeIntegrationAction(input: {
  integrationId: string;
  actionId: string;
  args: Record<string, unknown>;
  principalId: string;
  projectId: string | null;
  approvalId?: string;
  /**
   * An approval already granted by RADARMatrix (the authority) for this exact
   * action. When present, the local approval gate is satisfied by it — the
   * authority's decision is the one that counts.
   */
  authorityApprovalId?: string;
}): Promise<{ ok: boolean; data?: unknown; error?: string; approval?: ApprovalRequest }> {
  const adapter = getAdapter(input.integrationId);
  if (!adapter) {
    return { ok: false, error: `Unknown integration ${input.integrationId}` };
  }
  const action = adapter.actions.find((item) => item.id === input.actionId);
  if (!action) {
    return { ok: false, error: `Unknown action ${input.actionId}` };
  }

  // Validate required string fields declared in the action's input schema.
  for (const [key, spec] of Object.entries(action.inputSchema)) {
    const field = spec as { type?: string };
    if (field.type === "string" && typeof input.args[key] !== "string") {
      return { ok: false, error: `Missing required field "${key}".` };
    }
  }

  // Action ids are already namespaced (e.g. "browser.tabs.list"); only prefix
  // when the adapter's action id does not carry its integration id.
  const auditAction = input.actionId.startsWith(`${input.integrationId}.`)
    ? input.actionId
    : `${input.integrationId}.${input.actionId}`;

  if (action.requiresApproval && !input.authorityApprovalId) {
    const approval = input.approvalId ? getApproval(input.approvalId) : null;
    if (!approval || approval.status !== "approved") {
      const pending = requestApproval({
        action: auditAction,
        summary: `${action.label} requires approval.`,
      });
      recordAudit({
        actor: input.principalId,
        action: auditAction,
        outcome: "denied",
        detail: "Approval required.",
      });
      return { ok: false, error: "APPROVAL_REQUIRED", approval: pending };
    }
  }

  const result = await adapter.execute(input.actionId, input.args, {
    principalId: input.principalId,
    projectId: input.projectId,
  });

  recordAudit({
    actor: input.principalId,
    action: auditAction,
    outcome: result.ok ? "ok" : "error",
    detail: result.ok ? undefined : result.error,
  });

  return result;
}
