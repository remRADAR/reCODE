/**
 * Shared workstation state.
 *
 * One project context is the source of truth for the editor, agent, terminal,
 * browser and source-control panels. Panels read from this store; none keeps
 * a private copy of project identity.
 */
import { useSyncExternalStore } from "react";
import type {
  ApprovalRequest,
  AuditEvent,
  BrowserHostStatus,
  Capability,
  FileNode,
  GitStatus,
  IntegrationDefinition,
  ProjectSummary,
} from "@recode/contracts";

export type Tab = {
  path: string;
  content: string;
  saved: string;
  language: string;
  loading: boolean;
  error: string | null;
};

export type AgentMessage = {
  id: string;
  role: "user" | "assistant" | "system";
  content: string;
  at: string;
  pending?: boolean;
  error?: boolean;
};

export type TerminalLine = {
  id: string;
  kind: "input" | "stdout" | "stderr" | "meta" | "error";
  text: string;
};

export type DockTab = "terminal" | "browser" | "diagnostics";

export type SidebarView = "explorer" | "source" | "integrations" | "capabilities";

export type WorkstationState = {
  /* project context */
  projects: ProjectSummary[];
  projectId: string | null;
  projectSource: "matrix" | "local" | null;
  tree: FileNode[];
  treeLoading: boolean;
  treeError: string | null;
  git: GitStatus | null;
  gitLoading: boolean;

  /* editor */
  tabs: Tab[];
  activePath: string | null;

  /* agent */
  agentMessages: AgentMessage[];
  agentBusy: boolean;
  agentSessionId: string | null;

  /* terminal */
  terminalLines: TerminalLine[];
  terminalBusy: boolean;
  terminalCwd: string;

  /* dock + panels */
  dockTab: DockTab;
  dockOpen: boolean;
  sidebarView: SidebarView;
  sidebarOpen: boolean;
  agentOpen: boolean;

  /* integrations + governance */
  integrations: IntegrationDefinition[];
  capabilities: Capability[];
  approvals: ApprovalRequest[];
  audit: AuditEvent[];
  browserStatus: BrowserHostStatus | null;

  /* browser surface */
  browserUrl: string;
  browserHistory: string[];

  /* ui */
  toast: { id: string; text: string; kind: "ok" | "error" } | null;
  paletteOpen: boolean;
};

const initial: WorkstationState = {
  projects: [],
  projectId: null,
  projectSource: null,
  tree: [],
  treeLoading: false,
  treeError: null,
  git: null,
  gitLoading: false,
  tabs: [],
  activePath: null,
  agentMessages: [],
  agentBusy: false,
  agentSessionId: null,
  terminalLines: [],
  terminalBusy: false,
  terminalCwd: "",
  dockTab: "terminal",
  dockOpen: true,
  sidebarView: "explorer",
  sidebarOpen: true,
  agentOpen: true,
  integrations: [],
  capabilities: [],
  approvals: [],
  audit: [],
  browserStatus: null,
  browserUrl: "about:blank",
  browserHistory: [],
  toast: null,
  paletteOpen: false,
};

let state: WorkstationState = initial;
const listeners = new Set<() => void>();

export function getState(): WorkstationState {
  return state;
}

export function setState(patch: Partial<WorkstationState> | ((prev: WorkstationState) => Partial<WorkstationState>)) {
  const next = typeof patch === "function" ? patch(state) : patch;
  state = { ...state, ...next };
  listeners.forEach((listener) => listener());
}

export function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useWorkstation<T>(selector: (s: WorkstationState) => T): T {
  return useSyncExternalStore(
    subscribe,
    () => selector(state),
    () => selector(state),
  );
}

export function toast(text: string, kind: "ok" | "error" = "ok") {
  const id = Math.random().toString(36).slice(2);
  setState({ toast: { id, text, kind } });
  setTimeout(() => {
    if (getState().toast?.id === id) setState({ toast: null });
  }, 3600);
}

export function resetForTests() {
  state = initial;
  listeners.forEach((listener) => listener());
}
