/**
 * @recode/contracts — shared, versioned contracts for the reCODE workstation.
 *
 * Every surface (desktop shell, IDE, terminal, browser host, RADARMatrix
 * client, integrations, GitHub) speaks these types. Nothing in this package
 * performs I/O; it is the single source of truth for shapes and validation.
 */
import { z } from "zod";

export const CONTRACT_VERSION = "1.0.0" as const;

/* ------------------------------------------------------------------ */
/* Capability truth                                                    */
/* ------------------------------------------------------------------ */

/**
 * Capability status is explicit. `implemented` means code exists and is
 * covered by tests; `connected` means a live upstream answered; `planned`
 * means the contract exists but no implementation; `unavailable` means the
 * runtime cannot provide it here. Never optimistically default to connected.
 */
export const CapabilityStatus = z.enum([
  "implemented",
  "connected",
  "planned",
  "unavailable",
]);
export type CapabilityStatus = z.infer<typeof CapabilityStatus>;

export const Capability = z.object({
  id: z.string(),
  label: z.string(),
  status: CapabilityStatus,
  detail: z.string().optional(),
  /** Where the capability is enforced, e.g. "server", "desktop-host". */
  boundary: z.enum(["server", "desktop-host", "browser", "upstream"]),
});
export type Capability = z.infer<typeof Capability>;

/* ------------------------------------------------------------------ */
/* Workspace / project context                                         */
/* ------------------------------------------------------------------ */

export type FileNode = {
  name: string;
  path: string;
  type: "file" | "directory";
  size?: number;
  children?: FileNode[];
};
export const FileNode: z.ZodType<FileNode> = z.lazy(() =>
  z.object({
    name: z.string(),
    path: z.string(),
    type: z.enum(["file", "directory"]),
    size: z.number().optional(),
    children: z.array(FileNode).optional(),
  }),
);

export const GitChange = z.object({
  status: z.string(),
  path: z.string(),
});
export type GitChange = z.infer<typeof GitChange>;

export const GitStatus = z.object({
  branch: z.string().nullable(),
  ahead: z.number().optional(),
  behind: z.number().optional(),
  changes: z.array(GitChange),
  lastCommit: z
    .object({ hash: z.string(), subject: z.string(), date: z.string() })
    .nullable()
    .optional(),
});
export type GitStatus = z.infer<typeof GitStatus>;

export const ProjectSummary = z.object({
  id: z.string(),
  name: z.string(),
  root: z.string().optional(),
  source: z.enum(["matrix", "local"]),
});
export type ProjectSummary = z.infer<typeof ProjectSummary>;

/**
 * The one shared project context. Editor, agent, terminal, browser and
 * GitHub all read from this object; none of them keeps a private copy of
 * project identity.
 */
export const ProjectContext = z.object({
  projectId: z.string().nullable(),
  projectName: z.string().nullable(),
  workspaceId: z.string().nullable(),
  activeFile: z.string().nullable(),
  openFiles: z.array(z.string()),
  branch: z.string().nullable(),
  gitStatus: GitStatus.nullable(),
  currentTask: z.string().nullable(),
  agentSessionId: z.string().nullable(),
  browserSessionId: z.string().nullable(),
  lastBuild: z
    .object({ ok: z.boolean(), at: z.string(), summary: z.string() })
    .nullable(),
});
export type ProjectContext = z.infer<typeof ProjectContext>;

/* ------------------------------------------------------------------ */
/* Terminal / execution                                                */
/* ------------------------------------------------------------------ */

export const TerminalRequest = z.object({
  projectId: z.string().min(1),
  command: z.string().min(1).max(2000),
  cwd: z.string().optional(),
});
export type TerminalRequest = z.infer<typeof TerminalRequest>;

export const TerminalResult = z.object({
  ok: z.boolean(),
  exitCode: z.number().nullable(),
  stdout: z.string(),
  stderr: z.string(),
  durationMs: z.number(),
  truncated: z.boolean(),
  /** True only when a real process ran. Never set for simulated output. */
  executed: z.boolean(),
  refused: z.boolean().optional(),
  reason: z.string().optional(),
});
export type TerminalResult = z.infer<typeof TerminalResult>;

/* ------------------------------------------------------------------ */
/* Integrations                                                        */
/* ------------------------------------------------------------------ */

export const IntegrationLifecycle = z.enum([
  "discovered",
  "connected",
  "capabilities",
  "ready",
  "error",
]);
export type IntegrationLifecycle = z.infer<typeof IntegrationLifecycle>;

export const IntegrationAction = z.object({
  id: z.string(),
  label: z.string(),
  description: z.string(),
  /** JSON-schema-ish description of the input, validated server-side. */
  inputSchema: z.record(z.string(), z.unknown()),
  requiresApproval: z.boolean(),
  write: z.boolean(),
});
export type IntegrationAction = z.infer<typeof IntegrationAction>;

export const IntegrationDefinition = z.object({
  id: z.string(),
  name: z.string(),
  category: z.enum(["ai", "source-control", "browser", "mcp", "runtime"]),
  lifecycle: IntegrationLifecycle,
  connected: z.boolean(),
  detail: z.string().optional(),
  actions: z.array(IntegrationAction),
});
export type IntegrationDefinition = z.infer<typeof IntegrationDefinition>;

/* ------------------------------------------------------------------ */
/* Approvals + audit                                                   */
/* ------------------------------------------------------------------ */

export const ApprovalRequest = z.object({
  id: z.string(),
  action: z.string(),
  summary: z.string(),
  detail: z.string().optional(),
  requestedAt: z.string(),
  expiresAt: z.string(),
  status: z.enum(["pending", "approved", "denied", "expired"]),
});
export type ApprovalRequest = z.infer<typeof ApprovalRequest>;

export const AuditEvent = z.object({
  id: z.string(),
  at: z.string(),
  actor: z.string(),
  action: z.string(),
  target: z.string().optional(),
  outcome: z.enum(["ok", "denied", "error"]),
  detail: z.string().optional(),
});
export type AuditEvent = z.infer<typeof AuditEvent>;

/* ------------------------------------------------------------------ */
/* Agent (RADARMatrix)                                                 */
/* ------------------------------------------------------------------ */

export const AgentTurnRequest = z.object({
  projectId: z.string().nullable(),
  message: z.string().min(1).max(8000),
  context: z
    .object({
      activeFile: z.string().nullable().optional(),
      branch: z.string().nullable().optional(),
      selection: z.string().max(4000).optional(),
    })
    .optional(),
});
export type AgentTurnRequest = z.infer<typeof AgentTurnRequest>;

export const AgentTurnResponse = z.object({
  ok: z.boolean(),
  reply: z.string(),
  /** Which upstream produced this: "radarmatrix" or "unavailable". */
  source: z.enum(["radarmatrix", "unavailable"]),
  model: z.string().nullable().optional(),
  error: z.string().optional(),
});
export type AgentTurnResponse = z.infer<typeof AgentTurnResponse>;

/* ------------------------------------------------------------------ */
/* Browser host                                                        */
/* ------------------------------------------------------------------ */

export const BrowserTab = z.object({
  id: z.string(),
  url: z.string(),
  title: z.string(),
  loading: z.boolean(),
  /** "host" = real Chromium process; "embedded" = in-app webview. */
  host: z.enum(["host", "embedded"]),
});
export type BrowserTab = z.infer<typeof BrowserTab>;

export const BrowserHostStatus = z.object({
  available: z.boolean(),
  kind: z.enum(["chromium-host", "embedded-webview", "none"]),
  detail: z.string(),
  version: z.string().nullable().optional(),
  /** Basename only; absolute server filesystem paths are never sent. */
  binary: z.string().nullable().optional(),
  profile: z.string().optional(),
  tabs: z.array(BrowserTab).optional(),
  extensions: z.object({
    supported: z.boolean(),
    manifestV3: z.boolean(),
    detail: z.string(),
    installed: z
      .array(
        z.object({
          id: z.string(),
          name: z.string(),
          version: z.string(),
          manifestVersion: z.number(),
          /** @deprecated absolute server paths are no longer exposed */
          path: z.string().optional(),
          valid: z.boolean(),
          detail: z.string(),
        }),
      )
      .optional(),
    loaded: z
      .array(z.object({ id: z.string(), url: z.string(), title: z.string(), type: z.string() }))
      .optional(),
  }),
});
export type BrowserHostStatus = z.infer<typeof BrowserHostStatus>;

/* ------------------------------------------------------------------ */
/* API envelope                                                        */
/* ------------------------------------------------------------------ */

export const ApiOk = <T extends z.ZodTypeAny>(data: T) =>
  z.object({ success: z.literal(true), data });
export const ApiErr = z.object({
  success: z.literal(false),
  error: z.object({ code: z.string(), message: z.string() }),
});
export type ApiErr = z.infer<typeof ApiErr>;

export const ErrorCode = {
  UNAUTHENTICATED: "UNAUTHENTICATED",
  FORBIDDEN: "FORBIDDEN",
  NOT_CONFIGURED: "NOT_CONFIGURED",
  UPSTREAM_ERROR: "UPSTREAM_ERROR",
  UPSTREAM_UNAVAILABLE: "UPSTREAM_UNAVAILABLE",
  INVALID_INPUT: "INVALID_INPUT",
  NOT_FOUND: "NOT_FOUND",
  PATH_ESCAPE: "PATH_ESCAPE",
  COMMAND_REFUSED: "COMMAND_REFUSED",
  APPROVAL_REQUIRED: "APPROVAL_REQUIRED",
} as const;
