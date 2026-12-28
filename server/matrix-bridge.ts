import type { Express, NextFunction, Request, Response } from "express";
import { sdk } from "./_core/sdk";
import { ENV } from "./_core/env";

function stripTrailingSlashes(value: string): string {
  let out = value;
  while (out.endsWith("/")) out = out.slice(0, -1);
  return out;
}

const MATRIX_BASE = stripTrailingSlashes(process.env.RADARMATRIX_API_BASE || "");
const MATRIX_KEY = process.env.RADARMATRIX_API_KEY || "";
const REQUEST_TIMEOUT_MS = 8_000;

type MatrixPayload<T> = { success: true; data: T } | { success: false; error?: { code?: string; message?: string } };

function configuredBase(): URL | null {
  if (!MATRIX_BASE || !MATRIX_KEY) return null;
  try {
    const url = new URL(MATRIX_BASE);
    if (url.protocol !== "https:" && !(url.hostname === "localhost" || url.hostname === "127.0.0.1")) return null;
    return url;
  } catch {
    return null;
  }
}

async function isFounder(req: Request): Promise<boolean> {
  if (!ENV.ownerOpenId) return false;
  try {
    const user = await sdk.authenticateRequest(req);
    return Boolean(user && user.openId === ENV.ownerOpenId && !("isCron" in user && user.isCron));
  } catch {
    return false;
  }
}

async function matrixGet<T>(path: string): Promise<T> {
  const base = configuredBase();
  if (!base) throw new Error("RADARMATRIX_BRIDGE_NOT_CONFIGURED");
  if (!path.startsWith("/") || path.startsWith("//") || path.includes("://")) {
    throw new Error("RADARMATRIX_BAD_PATH");
  }
  const response = await fetch(new URL(path, `${base.toString()}/`), {
    method: "GET",
    headers: { authorization: `Bearer ${MATRIX_KEY}`, accept: "application/json" },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    cache: "no-store",
  });
  const payload = await response.json().catch(() => null) as MatrixPayload<T> | null;
  if (!response.ok || !payload || payload.success !== true) {
    const message = payload && "error" in payload ? payload.error?.message : undefined;
    throw new Error(message || `RADARMATRIX_UPSTREAM_${response.status}`);
  }
  return payload.data;
}

function sendError(res: Response, error: unknown) {
  const message = error instanceof Error ? error.message : "RADARMATRIX_REQUEST_FAILED";
  if (message === "RADARMATRIX_BRIDGE_NOT_CONFIGURED") {
    return res.status(503).json({ success: false, error: { code: message, message: "The server-side RADARMatrix connection is not configured." } });
  }
  if (message.startsWith("RADARMATRIX_UPSTREAM_")) {
    return res.status(502).json({ success: false, error: { code: "RADARMATRIX_UPSTREAM_ERROR", message: "RADARMatrix did not complete the request." } });
  }
  return res.status(502).json({ success: false, error: { code: "RADARMATRIX_UNAVAILABLE", message: "RADARMatrix is unavailable or the request timed out." } });
}

export function registerMatrixBridge(app: Express) {
  const guard = async (req: Request, res: Response, next: NextFunction) => {
    if (!(await isFounder(req))) {
      res.status(403).json({ success: false, error: { code: "FOUNDER_ACCESS_REQUIRED", message: "Founder authentication is required for the RADARMatrix workspace bridge." } });
      return;
    }
    next();
  };

  app.get("/api/matrix/status", guard, async (_req, res) => {
    try {
      const status = await matrixGet<Record<string, unknown>>("/api/workspace/status");
      res.json({ success: true, data: status });
    } catch (error) { sendError(res, error); }
  });

  app.get("/api/matrix/projects", guard, async (_req, res) => {
    try {
      const result = await matrixGet<{ projects?: { id: string; name: string }[] }>("/api/workspace/projects");
      const projects = Array.isArray(result.projects)
        ? result.projects.map(({ id, name }) => ({ id, name }))
        : [];
      res.json({ success: true, data: { projects } });
    } catch (error) { sendError(res, error); }
  });

  app.get("/api/matrix/tree/:projectId", guard, async (req, res) => {
    try {
      const projectId = encodeURIComponent(req.params.projectId);
      const result = await matrixGet<{ projectId: string; children: unknown[]; truncated: boolean }>(`/api/workspace/tree/${projectId}`);
      res.json({ success: true, data: { projectId: result.projectId, children: result.children, truncated: result.truncated } });
    } catch (error) { sendError(res, error); }
  });

  app.get("/api/matrix/file/:projectId", guard, async (req, res) => {
    const filePath = typeof req.query.path === "string" ? req.query.path : "";
    if (!filePath || filePath.length > 1024) {
      res.status(400).json({ success: false, error: { code: "INVALID_FILE_PATH", message: "A valid project-relative file path is required." } });
      return;
    }
    try {
      const projectId = encodeURIComponent(req.params.projectId);
      const query = new URLSearchParams({ path: filePath });
      const file = await matrixGet<{ path: string; content: string; size: number; language: string }>(`/api/workspace/file/${projectId}?${query.toString()}`);
      res.json({ success: true, data: file });
    } catch (error) { sendError(res, error); }
  });
}
