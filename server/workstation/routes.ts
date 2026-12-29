/**
 * Workstation HTTP routes.
 *
 * Mounted by server/_core/index.ts. Every route is authenticated by the
 * founder/local-dev principal and returns the shared ApiOk/ApiErr envelope.
 *
 * Project sources:
 *   - "matrix": projects registered on the RADARMatrix host, reached through
 *     the Matrix API (read/write/tree/git/terminal).
 *   - "local":  directories registered in RECODE_EXECUTION_ROOTS on this
 *     server. Real filesystem, confined to the registered root.
 *
 * There is no simulated project. If neither source is configured the
 * workstation reports zero projects and says why.
 */
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import express, { type Express, type Request, type Response } from "express";
import { z } from "zod";
import { principalOf, requirePrincipal } from "./auth";
import { MatrixError, matrix, matrixConfigured, publicProject } from "./matrix-client";
import { loadExecutionRoots, runConfinedCommand } from "./execution-gateway";
import {
  browserHost,
  isAllowedUrl,
  installExtension,
  listInstalledExtensions,
  listProfiles,
  removeExtension,
  removeProfile,
  toPublicExtension,
  validateExtensionByName,
} from "./browser-host";
import {
  decideApproval,
  describeIntegrations,
  executeIntegrationAction,
  listApprovals,
  listAudit,
  recordAudit,
} from "./integration-registry";
import {
  decideBrowserAutomation,
  listBrowserAutomationApprovals,
  requestBrowserAutomation,
} from "./browser-automation";

const MAX_FILE_BYTES = 512 * 1024;
const IGNORED = new Set(["node_modules", ".git", "dist", "build", ".next", ".turbo", "coverage", ".cache"]);

type TreeNode = { name: string; path: string; type: "file" | "directory"; children?: TreeNode[] };

function sendError(res: Response, error: unknown) {
  if (error instanceof MatrixError) {
    res.status(error.status).json({ success: false, error: { code: error.code, message: error.message } });
    return;
  }
  res.status(500).json({
    success: false,
    error: { code: "INTERNAL_ERROR", message: "The workstation could not complete the request." },
  });
}

function localRoot(projectId: string): string | null {
  const roots = loadExecutionRoots();
  return roots[projectId] ?? null;
}

function confined(root: string, relPath: string): string | null {
  const cleaned = String(relPath || "").replace(/\\/g, "/").replace(/^\/+/, "");
  if (cleaned.split("/").some((part) => part === "..")) return null;
  const candidate = resolve(root, cleaned);
  const rel = relative(root, candidate);
  if (rel.startsWith("..") || isAbsolute(rel)) return null;
  return candidate;
}

function localTree(root: string, dir: string, depth: number): TreeNode[] {
  if (depth > 8) return [];
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  const nodes: TreeNode[] = [];
  for (const name of entries.sort((a, b) => a.localeCompare(b))) {
    if (IGNORED.has(name)) continue;
    const full = join(dir, name);
    let stat;
    try {
      stat = statSync(full);
    } catch {
      continue;
    }
    const rel = relative(root, full).replace(/\\/g, "/");
    if (stat.isDirectory()) {
      nodes.push({ name, path: rel, type: "directory", children: localTree(root, full, depth + 1) });
    } else {
      nodes.push({ name, path: rel, type: "file" });
    }
  }
  return nodes;
}

function languageFor(path: string): string {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  const map: Record<string, string> = {
    ts: "typescript", tsx: "typescript", js: "javascript", jsx: "javascript",
    json: "json", md: "markdown", css: "css", html: "html", py: "python",
    yml: "yaml", yaml: "yaml", sh: "shell", sql: "sql",
  };
  return map[ext] ?? "plaintext";
}

export type WorkstationAuthenticator = (req: Request) => Promise<{ id: string } | null>;

export function registerWorkstationRoutes(app: Express, authenticate?: WorkstationAuthenticator) {
  const router = express.Router();
  router.use(express.json({ limit: "1mb" }));
  if (authenticate) {
    router.use(async (req, res, next) => {
      const principal = await authenticate(req);
      if (!principal) {
        res.status(401).json({
          success: false,
          error: { code: "UNAUTHENTICATED", message: "Founder authentication is required." },
        });
        return;
      }
      (req as Request & { principal?: { id: string; kind: string } }).principal = {
        id: principal.id,
        kind: "founder",
      };
      next();
    });
  } else {
    router.use(requirePrincipal());
  }

  /* ---------------- capabilities ---------------- */

  router.get("/capabilities", async (_req, res) => {
    const browserStatus = await browserHost().status();
    const roots = loadExecutionRoots();
    const localCount = Object.keys(roots).length;
    const matrixOk = matrixConfigured();
    let matrixConnected = false;
    if (matrixOk) {
      try {
        await matrix.status();
        matrixConnected = true;
      } catch {
        matrixConnected = false;
      }
    }
    res.json({
      success: true,
      data: {
        contractVersion: "1.0.0",
        capabilities: [
          {
            id: "workspace.matrix",
            label: "RADARMatrix workspace",
            status: matrixConnected ? "connected" : matrixOk ? "implemented" : "unavailable",
            boundary: "upstream",
            detail: matrixConnected
              ? "Matrix API answered."
              : matrixOk
                ? "Configured but the Matrix API did not answer."
                : "RADARMATRIX_API_BASE / RADARMATRIX_API_KEY are not set.",
          },
          {
            id: "workspace.local",
            label: "Local project roots",
            status: localCount > 0 ? "connected" : "unavailable",
            boundary: "server",
            detail: localCount > 0
              ? `${localCount} root(s) registered in RECODE_EXECUTION_ROOTS.`
              : "RECODE_EXECUTION_ROOTS is not set.",
          },
          {
            id: "execution.terminal",
            label: "Confined terminal",
            status: localCount > 0 ? "implemented" : "unavailable",
            boundary: "server",
            detail: localCount > 0
              ? "Allowlisted binaries run with execFile, no shell, confined cwd, timeout and output cap."
              : "Requires at least one registered execution root.",
          },
          {
            id: "agent.radarmatrix",
            label: "RADARMatrix agent",
            status: matrixConnected ? "connected" : "unavailable",
            boundary: "upstream",
            detail: matrixConnected
              ? "POST /api/chat and POST /api/plan are reachable."
              : "Requires a configured and reachable Matrix API.",
          },
          {
            id: "browser.host",
            label: "Chromium browser host",
            status: browserStatus.available ? "implemented" : "unavailable",
            boundary: "server",
            detail: browserStatus.detail,
          },
          {
            id: "browser.extensions",
            label: "Browser extensions (MV3)",
            status: browserStatus.extensions.supported ? "implemented" : "unavailable",
            boundary: "desktop-host",
            detail: browserStatus.extensions.detail,
          },
          {
            id: "github",
            label: "GitHub",
            status: process.env.GITHUB_TOKEN ? "implemented" : "unavailable",
            boundary: "upstream",
            detail: process.env.GITHUB_TOKEN
              ? "Server-side token configured; read actions available."
              : "GITHUB_TOKEN is not set on the server.",
          },
        ],
      },
    });
  });

  /* ---------------- projects ---------------- */

  router.get("/projects", async (_req, res) => {
    const projects: { id: string; name: string; source: "matrix" | "local" }[] = [];
    if (matrixConfigured()) {
      try {
        const result = await matrix.projects();
        for (const project of result.projects ?? []) projects.push(publicProject(project));
      } catch {
        // Matrix unavailable; local roots still listed below.
      }
    }
    for (const id of Object.keys(loadExecutionRoots())) {
      projects.push({ id, name: id, source: "local" });
    }
    res.json({ success: true, data: { projects } });
  });

  router.get("/tree/:projectId", async (req, res) => {
    const projectId = req.params.projectId;
    const root = localRoot(projectId);
    if (root) {
      res.json({
        success: true,
        data: { projectId, children: localTree(root, root, 0), truncated: false, source: "local" },
      });
      return;
    }
    try {
      const result = await matrix.tree(projectId);
      res.json({ success: true, data: { ...result, source: "matrix" } });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.get("/file/:projectId", async (req, res) => {
    const projectId = req.params.projectId;
    const filePath = typeof req.query.path === "string" ? req.query.path : "";
    if (!filePath || filePath.length > 1024) {
      res.status(400).json({ success: false, error: { code: "INVALID_INPUT", message: "A project-relative path is required." } });
      return;
    }
    const root = localRoot(projectId);
    if (root) {
      const full = confined(root, filePath);
      if (!full) {
        res.status(403).json({ success: false, error: { code: "PATH_ESCAPE", message: "Path escapes the project root." } });
        return;
      }
      if (!existsSync(full) || !statSync(full).isFile()) {
        res.status(404).json({ success: false, error: { code: "NOT_FOUND", message: "File not found." } });
        return;
      }
      const size = statSync(full).size;
      if (size > MAX_FILE_BYTES) {
        res.status(413).json({ success: false, error: { code: "INVALID_INPUT", message: "File exceeds the 512 KB read limit." } });
        return;
      }
      res.json({
        success: true,
        data: { path: filePath, content: readFileSync(full, "utf8"), size, language: languageFor(filePath) },
      });
      return;
    }
    try {
      const file = await matrix.readFile(projectId, filePath);
      res.json({ success: true, data: file });
    } catch (error) {
      sendError(res, error);
    }
  });

  const writeSchema = z.object({ path: z.string().min(1).max(1024), content: z.string().max(MAX_FILE_BYTES) });

  router.put("/file/:projectId", async (req, res) => {
    const projectId = req.params.projectId;
    const parsed = writeSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: { code: "INVALID_INPUT", message: "path and content are required." } });
      return;
    }
    const root = localRoot(projectId);
    if (root) {
      const full = confined(root, parsed.data.path);
      if (!full) {
        res.status(403).json({ success: false, error: { code: "PATH_ESCAPE", message: "Path escapes the project root." } });
        return;
      }
      try {
        writeFileSync(full, parsed.data.content, "utf8");
      } catch {
        res.status(500).json({ success: false, error: { code: "INTERNAL_ERROR", message: "Could not write the file." } });
        return;
      }
      recordAudit({
        actor: principalOf(req).id,
        action: "workspace.write",
        target: `${projectId}:${parsed.data.path}`,
        outcome: "ok",
      });
      res.json({ success: true, data: { path: parsed.data.path, size: Buffer.byteLength(parsed.data.content) } });
      return;
    }
    try {
      const result = await matrix.writeFile(projectId, parsed.data.path, parsed.data.content);
      recordAudit({
        actor: principalOf(req).id,
        action: "workspace.write",
        target: `${projectId}:${parsed.data.path}`,
        outcome: "ok",
      });
      res.json({ success: true, data: result });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.get("/git/:projectId", async (req, res) => {
    const projectId = req.params.projectId;
    const root = localRoot(projectId);
    if (root) {
      const branch = await runConfinedCommand({ projectId, command: "git rev-parse --abbrev-ref HEAD" });
      const status = await runConfinedCommand({ projectId, command: "git status --porcelain" });
      const log = await runConfinedCommand({ projectId, command: "git log -1 --pretty=%h%x09%s%x09%cI" });
      const changes = status.stdout
        .split("\n")
        .filter(Boolean)
        .map((line) => ({ status: line.slice(0, 2).trim(), path: line.slice(3).trim() }));
      const [hash, subject, date] = log.stdout.trim().split("\t");
      res.json({
        success: true,
        data: {
          branch: branch.ok ? branch.stdout.trim() : null,
          changes,
          lastCommit: hash ? { hash, subject: subject ?? "", date: date ?? "" } : null,
        },
      });
      return;
    }
    try {
      const result = await matrix.gitStatus(projectId);
      res.json({ success: true, data: result });
    } catch (error) {
      sendError(res, error);
    }
  });

  /* ---------------- terminal ---------------- */

  const terminalSchema = z.object({
    projectId: z.string().min(1),
    command: z.string().min(1).max(2000),
    cwd: z.string().max(1024).optional(),
  });

  router.post("/terminal", async (req, res) => {
    const parsed = terminalSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: { code: "INVALID_INPUT", message: "projectId and command are required." } });
      return;
    }
    const { projectId, command, cwd } = parsed.data;
    const root = localRoot(projectId);
    if (root) {
      const result = await runConfinedCommand({ projectId, command, cwd });
      recordAudit({
        actor: principalOf(req).id,
        action: "terminal.exec",
        target: `${projectId}: ${command}`,
        outcome: result.ok ? "ok" : "error",
        detail: result.refused ? result.reason : undefined,
      });
      res.json({ success: true, data: result });
      return;
    }
    try {
      const result = await matrix.terminal(projectId, command);
      recordAudit({
        actor: principalOf(req).id,
        action: "terminal.exec",
        target: `${projectId}: ${command}`,
        outcome: "ok",
      });
      res.json({ success: true, data: result });
    } catch (error) {
      sendError(res, error);
    }
  });

  /* ---------------- agent ---------------- */

  const agentSchema = z.object({
    projectId: z.string().nullable().optional(),
    message: z.string().min(1).max(8000),
    history: z
      .array(z.object({ role: z.enum(["user", "assistant"]), content: z.string().max(8000) }))
      .max(20)
      .optional(),
  });

  router.post("/agent/turn", async (req, res) => {
    const parsed = agentSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: { code: "INVALID_INPUT", message: "message is required." } });
      return;
    }
    if (!matrixConfigured()) {
      res.json({
        success: true,
        data: {
          ok: false,
          reply: "",
          source: "unavailable",
          error: "RADARMatrix is not configured on this server. Set RADARMATRIX_API_BASE and RADARMATRIX_API_KEY.",
        },
      });
      return;
    }
    try {
      const result = await matrix.chat(parsed.data.message, parsed.data.history ?? []);
      recordAudit({
        actor: principalOf(req).id,
        action: "agent.turn",
        target: parsed.data.projectId ?? undefined,
        outcome: "ok",
      });
      res.json({
        success: true,
        data: {
          ok: true,
          reply: result.reply,
          source: "radarmatrix",
          model: result.model ?? null,
        },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "RADARMatrix did not answer.";
      recordAudit({
        actor: principalOf(req).id,
        action: "agent.turn",
        target: parsed.data.projectId ?? undefined,
        outcome: "error",
        detail: message,
      });
      res.json({ success: true, data: { ok: false, reply: "", source: "unavailable", error: message } });
    }
  });

  /* ---------------- integrations ---------------- */

  router.get("/integrations", async (_req, res) => {
    res.json({ success: true, data: { integrations: await describeIntegrations() } });
  });

  const actionSchema = z.object({
    integrationId: z.string().min(1),
    actionId: z.string().min(1),
    args: z.record(z.string(), z.unknown()).optional(),
    projectId: z.string().nullable().optional(),
    approvalId: z.string().optional(),
  });

  router.post("/integrations/execute", async (req, res) => {
    const parsed = actionSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: { code: "INVALID_INPUT", message: "integrationId and actionId are required." } });
      return;
    }
    const result = await executeIntegrationAction({
      integrationId: parsed.data.integrationId,
      actionId: parsed.data.actionId,
      args: parsed.data.args ?? {},
      principalId: principalOf(req).id,
      projectId: parsed.data.projectId ?? null,
      approvalId: parsed.data.approvalId,
    });
    res.json({ success: true, data: result });
  });

  /* ---------------- radar.browser_automation (RADARMatrix-governed) ---------------- */

  const browserAutomationSchema = z.object({
    action: z.enum([
      "browser.tabs.list",
      "browser.tab.open",
      "browser.navigate",
      "browser.screenshot",
      "browser.evaluate",
    ]),
    tabId: z.string().max(200).optional(),
    url: z.string().max(2048).optional(),
    expression: z.string().max(4000).optional(),
    projectId: z.string().nullable().optional(),
  });

  router.post("/browser/automation/request", async (req, res) => {
    const parsed = browserAutomationSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: { code: "INVALID_INPUT", message: "A valid browser action is required." } });
      return;
    }
    const { projectId, ...request } = parsed.data;
    const result = await requestBrowserAutomation({
      request,
      principalId: principalOf(req).id,
      projectId: projectId ?? null,
    });
    res.json({ success: true, data: result });
  });

  router.get("/browser/automation/approvals", async (_req, res) => {
    const result = await listBrowserAutomationApprovals();
    res.json({ success: true, data: result });
  });

  router.post("/browser/automation/approvals/:id/:decision", async (req, res) => {
    const decision = req.params.decision === "approve" ? "approve" : req.params.decision === "deny" ? "deny" : null;
    if (!decision) {
      res.status(400).json({ success: false, error: { code: "INVALID_INPUT", message: "decision must be approve or deny." } });
      return;
    }
    const result = await decideBrowserAutomation({
      approvalId: req.params.id,
      decision,
      principalId: principalOf(req).id,
      projectId: typeof req.body?.projectId === "string" ? req.body.projectId : null,
    });
    res.json({ success: true, data: result });
  });

  /* ---------------- approvals + audit ---------------- */

  router.get("/approvals", (_req, res) => {
    res.json({ success: true, data: { approvals: listApprovals() } });
  });

  router.post("/approvals/:id/:decision", (req, res) => {
    const decision = req.params.decision === "approve" ? "approved" : "denied";
    const approval = decideApproval(req.params.id, decision);
    if (!approval) {
      res.status(404).json({ success: false, error: { code: "NOT_FOUND", message: "Approval not found." } });
      return;
    }
    recordAudit({
      actor: principalOf(req).id,
      action: `approval.${decision}`,
      target: approval.action,
      outcome: decision === "approved" ? "ok" : "denied",
    });
    res.json({ success: true, data: approval });
  });

  router.get("/audit", (req, res) => {
    const limit = Math.min(Number(req.query.limit ?? 100) || 100, 500);
    res.json({ success: true, data: { events: listAudit(limit) } });
  });

  /* ---------------- browser host (real Chromium process over CDP) ---------------- */

  router.get("/browser/status", async (_req, res) => {
    res.json({ success: true, data: await browserHost().status() });
  });

  router.get("/browser/profiles", (_req, res) => {
    res.json({ success: true, data: { profiles: listProfiles() } });
  });

  router.post("/browser/profiles", async (req, res) => {
    const parsed = z.object({ profile: z.string().min(1).max(40) }).safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: { code: "INVALID_INPUT", message: "profile is required." } });
      return;
    }
    try {
      await browserHost().ensureStarted(parsed.data.profile);
      res.json({ success: true, data: await browserHost().status() });
    } catch (error) {
      res.status(503).json({
        success: false,
        error: { code: "BROWSER_UNAVAILABLE", message: error instanceof Error ? error.message : "Chromium host failed to start." },
      });
    }
  });

  router.delete("/browser/profiles/:profile", (req, res) => {
    const removed = removeProfile(req.params.profile);
    res.json({ success: true, data: { removed } });
  });

  router.get("/browser/tabs", async (_req, res) => {
    try {
      res.json({ success: true, data: { tabs: await browserHost().listTabs() } });
    } catch (error) {
      res.status(503).json({
        success: false,
        error: { code: "BROWSER_UNAVAILABLE", message: error instanceof Error ? error.message : "Chromium host is not running." },
      });
    }
  });

  router.post("/browser/tabs", async (req, res) => {
    const parsed = z.object({ url: z.string().max(2048).optional(), profile: z.string().max(40).optional() }).safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ success: false, error: { code: "INVALID_INPUT", message: "Invalid tab request." } });
      return;
    }
    const url = parsed.data.url || "about:blank";
    if (!isAllowedUrl(url)) {
      res.status(400).json({ success: false, error: { code: "INVALID_INPUT", message: "Only http, https and about:blank URLs are allowed." } });
      return;
    }
    try {
      await browserHost().ensureStarted(parsed.data.profile);
      const tab = await browserHost().newTab(url);
      recordAudit({ actor: principalOf(req).id, action: "browser.tab.open", target: url, outcome: "ok" });
      res.json({ success: true, data: { tab } });
    } catch (error) {
      res.status(503).json({
        success: false,
        error: { code: "BROWSER_UNAVAILABLE", message: error instanceof Error ? error.message : "Chromium host failed." },
      });
    }
  });

  router.delete("/browser/tabs/:tabId", async (req, res) => {
    try {
      await browserHost().closeTab(req.params.tabId);
      res.json({ success: true, data: { closed: true } });
    } catch (error) {
      res.status(503).json({
        success: false,
        error: { code: "BROWSER_UNAVAILABLE", message: error instanceof Error ? error.message : "Chromium host failed." },
      });
    }
  });

  router.post("/browser/tabs/:tabId/navigate", async (req, res) => {
    const parsed = z.object({ url: z.string().min(1).max(2048) }).safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: { code: "INVALID_INPUT", message: "url is required." } });
      return;
    }
    if (!isAllowedUrl(parsed.data.url)) {
      res.status(400).json({ success: false, error: { code: "INVALID_INPUT", message: "Only http, https and about:blank URLs are allowed." } });
      return;
    }
    try {
      const tab = await browserHost().navigate(req.params.tabId, parsed.data.url);
      recordAudit({ actor: principalOf(req).id, action: "browser.navigate", target: parsed.data.url, outcome: "ok" });
      res.json({ success: true, data: { tab } });
    } catch (error) {
      res.status(503).json({
        success: false,
        error: { code: "BROWSER_UNAVAILABLE", message: error instanceof Error ? error.message : "Chromium host failed." },
      });
    }
  });

  router.post("/browser/tabs/:tabId/history", async (req, res) => {
    const parsed = z.object({ delta: z.number().int().min(-1).max(1) }).safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: { code: "INVALID_INPUT", message: "delta must be -1 or 1." } });
      return;
    }
    try {
      const tab = await browserHost().history(req.params.tabId, parsed.data.delta);
      res.json({ success: true, data: { tab } });
    } catch (error) {
      res.status(503).json({
        success: false,
        error: { code: "BROWSER_UNAVAILABLE", message: error instanceof Error ? error.message : "Chromium host failed." },
      });
    }
  });

  router.get("/browser/tabs/:tabId/screenshot", async (req, res) => {
    try {
      const png = await browserHost().screenshot(req.params.tabId);
      res.setHeader("content-type", "image/png");
      res.setHeader("cache-control", "no-store");
      res.send(png);
    } catch (error) {
      res.status(503).json({
        success: false,
        error: { code: "BROWSER_UNAVAILABLE", message: error instanceof Error ? error.message : "Chromium host failed." },
      });
    }
  });

  router.post("/browser/tabs/:tabId/evaluate", async (req, res) => {
    const parsed = z.object({ expression: z.string().min(1).max(4000) }).safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: { code: "INVALID_INPUT", message: "expression is required." } });
      return;
    }
    try {
      const value = await browserHost().evaluate(req.params.tabId, parsed.data.expression);
      recordAudit({ actor: principalOf(req).id, action: "browser.evaluate", target: req.params.tabId, outcome: "ok" });
      res.json({ success: true, data: { value } });
    } catch (error) {
      res.status(503).json({
        success: false,
        error: { code: "BROWSER_UNAVAILABLE", message: error instanceof Error ? error.message : "Chromium host failed." },
      });
    }
  });

  /* ---------------- MV3 extensions (full Chromium build only) ---------------- */

  router.get("/browser/extensions", async (_req, res) => {
    const status = await browserHost().status();
    res.json({
      success: true,
      data: {
        supported: status.extensions.supported,
        manifestV3: status.extensions.manifestV3,
        detail: status.extensions.detail,
        installed: listInstalledExtensions().map(toPublicExtension),
        loaded: status.extensions.loaded,
        errors: status.extensions.errors,
      },
    });
  });

  const installSchema = z.object({
    name: z.string().min(1).max(60).optional(),
    files: z
      .array(z.object({ path: z.string().min(1).max(300), contentBase64: z.string() }))
      .min(1)
      .max(200),
  });

  router.post("/browser/extensions/install", express.json({ limit: "25mb" }), (req, res) => {
    const parsed = installSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        success: false,
        error: { code: "INVALID_INPUT", message: "files (path + contentBase64) are required." },
      });
      return;
    }
    const result = installExtension({ files: parsed.data.files, name: parsed.data.name });
    if (!result.ok) {
      recordAudit({
        actor: principalOf(req).id,
        action: "browser.extension.install",
        target: parsed.data.name ?? "extension",
        outcome: "error",
        detail: result.message,
      });
      res.status(400).json({ success: false, error: { code: result.code, message: result.message } });
      return;
    }
    recordAudit({
      actor: principalOf(req).id,
      action: "browser.extension.install",
      target: result.extension.id,
      outcome: "ok",
    });
    res.json({ success: true, data: { extension: toPublicExtension(result.extension) } });
  });

  router.post("/browser/extensions/validate", (req, res) => {
    // Confined to the extensions root: the client names an installed
    // extension, it cannot probe arbitrary server filesystem paths.
    const parsed = z.object({ name: z.string().min(1).max(60) }).safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: { code: "INVALID_INPUT", message: "name is required." } });
      return;
    }
    const check = validateExtensionByName(parsed.data.name);
    res.json({ success: true, data: { valid: check.valid, detail: check.detail } });
  });

  router.delete("/browser/extensions/:name", (req, res) => {
    const removed = removeExtension(req.params.name);
    if (removed) {
      recordAudit({ actor: principalOf(req).id, action: "browser.extension.remove", target: req.params.name, outcome: "ok" });
    }
    res.json({ success: true, data: { removed } });
  });

  app.use("/api/workstation", router);
}
