import express from "express";
import type { Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { registerWorkstationRoutes } from "../server/workstation/routes";

let server: Server | null = null;

async function createTestServer() {
  const app = express();
  registerWorkstationRoutes(app, async (req) => {
    const value = req.header("x-test-user");
    return value ? { id: `test:${value}` } : null;
  });
  server = app.listen(0);
  await new Promise<void>((resolve) => server?.once("listening", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("missing test port");
  return `http://127.0.0.1:${address.port}`;
}

afterEach(async () => {
  if (!server) return;
  await new Promise<void>((resolve, reject) => server?.close((error) => (error ? reject(error) : resolve())));
  server = null;
});

describe("workstation routes", () => {
  it("rejects unauthenticated requests", async () => {
    const base = await createTestServer();
    const response = await fetch(`${base}/api/workstation/capabilities`);
    expect(response.status).toBe(401);
    const body = await response.json();
    expect(body.success).toBe(false);
    expect(body.error.code).toBe("UNAUTHENTICATED");
  });

  it("reports capabilities honestly when nothing is configured", async () => {
    const base = await createTestServer();
    const response = await fetch(`${base}/api/workstation/capabilities`, {
      headers: { "x-test-user": "1" },
    });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.success).toBe(true);
    const ids = body.data.capabilities.map((c: { id: string }) => c.id);
    expect(ids).toContain("workspace.matrix");
    expect(ids).toContain("execution.terminal");
    const browser = body.data.capabilities.find((c: { id: string }) => c.id === "browser.host");
    expect(["implemented", "unavailable"]).toContain(browser.status);
    const extensions = body.data.capabilities.find((c: { id: string }) => c.id === "browser.extensions");
    expect(["implemented", "unavailable"]).toContain(extensions.status);
  });

  it("reports the browser host honestly: chromium-host when a binary exists, none otherwise", async () => {
    const base = await createTestServer();
    const response = await fetch(`${base}/api/workstation/browser/status`, {
      headers: { "x-test-user": "1" },
    });
    const body = await response.json();
    expect(["chromium-host", "none"]).toContain(body.data.kind);
    // Extension support is reported from the actual binary: a full Chromium build
    // supports MV3, the headless shell does not.
    expect(typeof body.data.extensions.supported).toBe("boolean");
    expect(body.data.extensions.manifestV3).toBe(body.data.extensions.supported);
  });

  it("refuses non-http(s) URLs on the browser tab route", async () => {
    const base = await createTestServer();
    const response = await fetch(`${base}/api/workstation/browser/tabs`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-test-user": "1" },
      body: JSON.stringify({ url: "file:///etc/passwd" }),
    });
    expect(response.status).toBe(400);
  });

  it("rejects malformed terminal requests", async () => {
    const base = await createTestServer();
    const response = await fetch(`${base}/api/workstation/terminal`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-test-user": "1" },
      body: JSON.stringify({ projectId: "", command: "" }),
    });
    expect(response.status).toBe(400);
  });

  it("rejects an invalid browser automation action", async () => {
    const base = await createTestServer();
    const response = await fetch(`${base}/api/workstation/browser/automation/request`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-test-user": "1" },
      body: JSON.stringify({ action: "browser.delete_everything" }),
    });
    expect(response.status).toBe(400);
  });

  it("reports the browser automation request as not configured when RADARMatrix is absent", async () => {
    const base = await createTestServer();
    const response = await fetch(`${base}/api/workstation/browser/automation/request`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-test-user": "1" },
      body: JSON.stringify({ action: "browser.tabs.list" }),
    });
    const body = await response.json();
    expect(body.success).toBe(true);
    expect(body.data.ok).toBe(false);
    expect(body.data.code).toBe("NOT_CONFIGURED");
  });

  it("rejects an invalid approval decision", async () => {
    const base = await createTestServer();
    const response = await fetch(`${base}/api/workstation/browser/automation/approvals/approval_x/maybe`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-test-user": "1" },
      body: JSON.stringify({}),
    });
    expect(response.status).toBe(400);
  });

  it("returns an explicit unavailable agent response when RADARMatrix is unconfigured", async () => {
    const base = await createTestServer();
    const response = await fetch(`${base}/api/workstation/agent/turn`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-test-user": "1" },
      body: JSON.stringify({ message: "hello" }),
    });
    const body = await response.json();
    expect(body.success).toBe(true);
    expect(body.data.ok).toBe(false);
    expect(body.data.source).toBe("unavailable");
    expect(body.data.error).toContain("RADARMATRIX_API_BASE");
  });

  it("never exposes absolute server filesystem paths in browser status or extensions", async () => {
    const base = await createTestServer();
    const headers = { "x-test-user": "1" };

    const statusResponse = await fetch(`${base}/api/workstation/browser/status`, { headers });
    const statusBody = await statusResponse.json();
    if (statusBody.data.binary) {
      expect(statusBody.data.binary.startsWith("/")).toBe(false);
      expect(statusBody.data.binary).not.toContain("\\");
    }
    for (const ext of statusBody.data.extensions.installed ?? []) {
      expect(ext.path).toBeUndefined();
    }

    const extensionsResponse = await fetch(`${base}/api/workstation/browser/extensions`, { headers });
    const extensionsBody = await extensionsResponse.json();
    expect(extensionsBody.data.directory).toBeUndefined();
    for (const ext of extensionsBody.data.installed ?? []) {
      expect(ext.path).toBeUndefined();
    }
  });

  it("confines extension validation to the extensions root", async () => {
    const base = await createTestServer();
    const headers = { "content-type": "application/json", "x-test-user": "1" };

    // A raw filesystem path is no longer accepted.
    const byPath = await fetch(`${base}/api/workstation/browser/extensions/validate`, {
      method: "POST",
      headers,
      body: JSON.stringify({ path: "/etc" }),
    });
    expect(byPath.status).toBe(400);

    // Traversal attempts are sanitized to a name inside the extensions root.
    const byTraversal = await fetch(`${base}/api/workstation/browser/extensions/validate`, {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "../../etc" }),
    });
    expect(byTraversal.status).toBe(200);
    const traversalBody = await byTraversal.json();
    expect(traversalBody.data.valid).toBe(false);
  });
});
