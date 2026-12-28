import { createServer, type Server } from "node:http";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  decideBrowserAutomation,
  listBrowserAutomationApprovals,
  requestBrowserAutomation,
} from "../server/workstation/browser-automation";
import { findChromiumBinary, resetBrowserHostForTests } from "../server/workstation/browser-host";

/**
 * End-to-end wiring test for radar.browser_automation.
 *
 * A real HTTP stub stands in for the RADARMatrix Matrix API and implements the
 * governed tool-approval routes. The reCODE side must:
 *   - record the request with Matrix (pending, not executed);
 *   - execute only after Matrix reports the approval as approved;
 *   - report the outcome back to Matrix;
 *   - refuse to execute when Matrix denies the request.
 */
type Approval = {
  id: string;
  tool: string;
  action: string;
  params: Record<string, unknown>;
  status: string;
  approvalRequired: boolean;
  requestedAt: string;
  expiresAt: string;
  decidedAt: string | null;
  decidedBy: string | null;
  execution: { ok: boolean; summary: string | null; error: string | null; completedAt: string } | null;
};

const approvals = new Map<string, Approval>();
let matrixServer: Server;
let matrixBase = "";
let counter = 0;

beforeAll(async () => {
  matrixServer = createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
    const send = (status: number, payload: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(payload));
    };

    if (req.method === "POST" && url.pathname === "/api/tools/request") {
      const id = `approval_${++counter}`;
      const record: Approval = {
        id,
        tool: body.tool,
        action: body.params?.action,
        params: body.params ?? {},
        status: "pending",
        approvalRequired: true,
        requestedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        decidedAt: null,
        decidedBy: null,
        execution: null,
      };
      approvals.set(id, record);
      send(200, {
        success: true,
        data: {
          approval_id: id,
          tool: record.tool,
          action: record.action,
          params: record.params,
          status: record.status,
          approval_required: true,
          executed: false,
          expires_at: record.expiresAt,
        },
      });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/tools/approvals") {
      send(200, { success: true, data: { approvals: [...approvals.values()] } });
      return;
    }

    const parts = url.pathname.split("/").filter(Boolean);
    if (parts[0] === "api" && parts[1] === "tools" && parts[2] === "approvals" && parts[3]) {
      const record = approvals.get(decodeURIComponent(parts[3]));
      if (!record) {
        send(404, { success: false, error: { code: "APPROVAL_NOT_FOUND", message: "Approval not found" } });
        return;
      }
      if (req.method === "GET" && parts.length === 4) {
        send(200, { success: true, data: record });
        return;
      }
      if (req.method === "POST" && parts[4] === "approve") {
        record.status = "approved";
        record.decidedAt = new Date().toISOString();
        record.decidedBy = "founder";
        send(200, { success: true, data: record });
        return;
      }
      if (req.method === "POST" && parts[4] === "deny") {
        record.status = "denied";
        record.decidedAt = new Date().toISOString();
        record.decidedBy = "founder";
        send(200, { success: true, data: record });
        return;
      }
      if (req.method === "POST" && parts[4] === "complete") {
        if (record.status !== "approved") {
          send(409, { success: false, error: { code: "APPROVAL_NOT_APPROVED", message: "Not approved" } });
          return;
        }
        record.execution = {
          ok: body.ok === true,
          summary: body.summary ?? null,
          error: body.error ?? null,
          completedAt: new Date().toISOString(),
        };
        record.status = body.ok === true ? "executed" : "failed";
        send(200, { success: true, data: record });
        return;
      }
    }

    send(404, { success: false, error: { code: "NOT_FOUND", message: "Not found" } });
  });
  await new Promise<void>((resolve) => matrixServer.listen(0, "127.0.0.1", resolve));
  const address = matrixServer.address();
  const port = typeof address === "object" && address ? address.port : 0;
  matrixBase = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => matrixServer.close(() => resolve()));
});

const originalBase = process.env.RADARMATRIX_API_BASE;
const originalKey = process.env.RADARMATRIX_API_KEY;

afterEach(() => {
  if (originalBase === undefined) delete process.env.RADARMATRIX_API_BASE;
  else process.env.RADARMATRIX_API_BASE = originalBase;
  if (originalKey === undefined) delete process.env.RADARMATRIX_API_KEY;
  else process.env.RADARMATRIX_API_KEY = originalKey;
});

function configureMatrix() {
  process.env.RADARMATRIX_API_BASE = matrixBase;
  process.env.RADARMATRIX_API_KEY = "test-key";
}

describe("radar.browser_automation wiring", () => {
  it("refuses to request when RADARMatrix is not configured", async () => {
    delete process.env.RADARMATRIX_API_BASE;
    delete process.env.RADARMATRIX_API_KEY;
    const result = await requestBrowserAutomation({
      request: { action: "browser.tabs.list" },
      principalId: "test",
      projectId: null,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("NOT_CONFIGURED");
  });

  it("records the request with RADARMatrix and does not execute it", async () => {
    configureMatrix();
    const result = await requestBrowserAutomation({
      request: { action: "browser.screenshot", tabId: "tab-1" },
      principalId: "test",
      projectId: "recode",
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.status).toBe("pending");
      expect(result.executed).toBe(false);
      expect(result.approvalId).toMatch(/^approval_/);
    }
  });

  it("rejects an unknown browser action before calling RADARMatrix", async () => {
    configureMatrix();
    const result = await requestBrowserAutomation({
      request: { action: "browser.delete_everything" },
      principalId: "test",
      projectId: null,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("INVALID_ACTION");
  });

  it("executes only after RADARMatrix approves, and reports the outcome back", async () => {
    configureMatrix();
    const requested = await requestBrowserAutomation({
      request: { action: "browser.tabs.list" },
      principalId: "test",
      projectId: null,
    });
    expect(requested.ok).toBe(true);
    if (!requested.ok) return;

    const decided = await decideBrowserAutomation({
      approvalId: requested.approvalId,
      decision: "approve",
      principalId: "test",
      projectId: null,
    });
    expect(decided.ok).toBe(true);
    if (decided.ok) {
      expect(decided.executed).toBe(true);
      expect(decided.status).toBe("executed");
    }

    const record = approvals.get(requested.approvalId);
    expect(record?.status).toBe("executed");
    expect(record?.execution?.ok).toBe(true);
  });

  it("does not execute when RADARMatrix denies the request", async () => {
    configureMatrix();
    const requested = await requestBrowserAutomation({
      request: { action: "browser.tabs.list" },
      principalId: "test",
      projectId: null,
    });
    expect(requested.ok).toBe(true);
    if (!requested.ok) return;

    const decided = await decideBrowserAutomation({
      approvalId: requested.approvalId,
      decision: "deny",
      principalId: "test",
      projectId: null,
    });
    expect(decided.ok).toBe(true);
    if (decided.ok) expect(decided.executed).toBe(false);
    expect(approvals.get(requested.approvalId)?.status).toBe("denied");
    expect(approvals.get(requested.approvalId)?.execution).toBeNull();
  });

  it("lists the governance records RADARMatrix holds", async () => {
    configureMatrix();
    const result = await listBrowserAutomationApprovals();
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.approvals.length).toBeGreaterThan(0);
  });

  it.skipIf(!findChromiumBinary())(
    "executes a real screenshot through the Chromium host after approval",
    async () => {
      configureMatrix();
      resetBrowserHostForTests();
      const { browserHost } = await import("../server/workstation/browser-host");
      await browserHost().ensureStarted("automation-test");
      const tab = await browserHost().newTab("about:blank");

      const requested = await requestBrowserAutomation({
        request: { action: "browser.screenshot", tabId: tab.id },
        principalId: "test",
        projectId: null,
      });
      expect(requested.ok).toBe(true);
      if (!requested.ok) return;

      const decided = await decideBrowserAutomation({
        approvalId: requested.approvalId,
        decision: "approve",
        principalId: "test",
        projectId: null,
      });
      expect(decided.ok).toBe(true);
      if (decided.ok) {
        expect(decided.executed).toBe(true);
        const data = decided.data as { mime?: string; bytes?: number } | undefined;
        expect(data?.mime).toBe("image/png");
        expect(data?.bytes ?? 0).toBeGreaterThan(1000);
      }
      expect(approvals.get(requested.approvalId)?.status).toBe("executed");
      await browserHost().shutdown();
    },
  );
});
