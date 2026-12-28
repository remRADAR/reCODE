/**
 * Workstation actions — every panel mutation goes through here so the shared
 * project context stays consistent across editor, agent, terminal and git.
 */
import type { FileNode } from "@recode/contracts";
import { api } from "../api/client";
import { getState, setState, toast } from "./store";

export async function bootstrap() {
  const [caps, projects, integrations, approvals, audit, browser] = await Promise.all([
    api.capabilities(),
    api.projects(),
    api.integrations(),
    api.approvals(),
    api.audit(50),
    api.browserStatus(),
  ]);
  setState({
    capabilities: caps.ok ? caps.data.capabilities : [],
    projects: projects.ok ? projects.data.projects : [],
    integrations: integrations.ok ? integrations.data.integrations : [],
    approvals: approvals.ok ? approvals.data.approvals : [],
    audit: audit.ok ? audit.data.events : [],
    browserStatus: browser.ok ? browser.data : null,
  });
  const list = projects.ok ? projects.data.projects : [];
  if (list.length > 0 && !getState().projectId) {
    await selectProject(list[0].id);
  }
}

export async function selectProject(projectId: string) {
  const project = getState().projects.find((p) => p.id === projectId);
  setState({
    projectId,
    projectSource: project?.source ?? null,
    tree: [],
    treeLoading: true,
    treeError: null,
    tabs: [],
    activePath: null,
    git: null,
    terminalLines: [],
    terminalCwd: "",
  });
  const [tree, git] = await Promise.all([api.tree(projectId), api.git(projectId)]);
  setState({
    tree: tree.ok ? tree.data.children : [],
    treeLoading: false,
    treeError: tree.ok ? null : tree.message,
    git: git.ok ? git.data : null,
  });
}

export async function refreshTree() {
  const { projectId } = getState();
  if (!projectId) return;
  const tree = await api.tree(projectId);
  if (tree.ok) setState({ tree: tree.data.children, treeError: null });
  else setState({ treeError: tree.message });
}

export async function refreshGit() {
  const { projectId } = getState();
  if (!projectId) return;
  setState({ gitLoading: true });
  const git = await api.git(projectId);
  setState({ git: git.ok ? git.data : null, gitLoading: false });
}

export async function openFile(path: string) {
  const { projectId, tabs } = getState();
  if (!projectId) return;
  const existing = tabs.find((tab) => tab.path === path);
  if (existing) {
    setState({ activePath: path });
    return;
  }
  setState({
    tabs: [...tabs, { path, content: "", saved: "", language: "plaintext", loading: true, error: null }],
    activePath: path,
  });
  const result = await api.readFile(projectId, path);
  setState((prev) => ({
    tabs: prev.tabs.map((tab) =>
      tab.path === path
        ? result.ok
          ? { ...tab, content: result.data.content, saved: result.data.content, language: result.data.language, loading: false }
          : { ...tab, loading: false, error: result.message }
        : tab,
    ),
  }));
}

export function closeTab(path: string) {
  setState((prev) => {
    const tabs = prev.tabs.filter((tab) => tab.path !== path);
    const activePath =
      prev.activePath === path ? (tabs.length > 0 ? tabs[tabs.length - 1].path : null) : prev.activePath;
    return { tabs, activePath };
  });
}

export function updateTabContent(path: string, content: string) {
  setState((prev) => ({
    tabs: prev.tabs.map((tab) => (tab.path === path ? { ...tab, content } : tab)),
  }));
}

export async function saveActiveFile() {
  const { projectId, activePath, tabs } = getState();
  if (!projectId || !activePath) return;
  const tab = tabs.find((item) => item.path === activePath);
  if (!tab) return;
  const result = await api.writeFile(projectId, tab.path, tab.content);
  if (!result.ok) {
    toast(`Save failed: ${result.message}`, "error");
    return;
  }
  setState((prev) => ({
    tabs: prev.tabs.map((item) => (item.path === tab.path ? { ...item, saved: item.content } : item)),
  }));
  toast(`Saved ${tab.path}`);
  void refreshGit();
}

export async function runTerminalCommand(command: string) {
  const { projectId, terminalLines } = getState();
  if (!projectId) {
    toast("Select a project first.", "error");
    return;
  }
  const id = Math.random().toString(36).slice(2);
  setState({
    terminalLines: [...terminalLines, { id: `${id}-in`, kind: "input", text: command }],
    terminalBusy: true,
    dockOpen: true,
    dockTab: "terminal",
  });
  const result = await api.terminal(projectId, command);
  if (!result.ok) {
    setState((prev) => ({
      terminalLines: [...prev.terminalLines, { id: `${id}-err`, kind: "error", text: result.message }],
      terminalBusy: false,
    }));
    return;
  }
  const data = result.data;
  const lines: { id: string; kind: "stdout" | "stderr" | "meta" | "error"; text: string }[] = [];
  if (data.refused) {
    lines.push({ id: `${id}-ref`, kind: "error" as const, text: `refused: ${data.reason ?? "not permitted"}` });
  } else {
    if (data.stdout) lines.push({ id: `${id}-out`, kind: "stdout" as const, text: data.stdout.replace(/\n$/, "") });
    if (data.stderr) lines.push({ id: `${id}-err`, kind: "stderr" as const, text: data.stderr.replace(/\n$/, "") });
    lines.push({
      id: `${id}-meta`,
      kind: "meta" as const,
      text: `exit ${data.exitCode ?? "?"} · ${data.durationMs} ms${data.truncated ? " · output truncated" : ""}`,
    });
  }
  setState((prev) => ({ terminalLines: [...prev.terminalLines, ...lines], terminalBusy: false }));
  void refreshGit();
}

export async function sendAgentMessage(message: string) {
  const { projectId, agentMessages, activePath, git } = getState();
  const trimmed = message.trim();
  if (!trimmed) return;
  const history = agentMessages
    .filter((m) => m.role === "user" || m.role === "assistant")
    .slice(-8)
    .map((m) => ({ role: m.role as "user" | "assistant", content: m.content }));
  const userId = Math.random().toString(36).slice(2);
  const pendingId = `${userId}-pending`;
  setState({
    agentMessages: [
      ...agentMessages,
      { id: userId, role: "user", content: trimmed, at: new Date().toISOString() },
      { id: pendingId, role: "assistant", content: "…", at: new Date().toISOString(), pending: true },
    ],
    agentBusy: true,
  });
  const result = await api.agentTurn(trimmed, projectId, history);
  setState((prev) => ({
    agentBusy: false,
    agentMessages: prev.agentMessages.map((m) => {
      if (m.id !== pendingId) return m;
      if (!result.ok) {
        return { ...m, pending: false, error: true, content: result.message };
      }
      if (!result.data.ok) {
        return {
          ...m,
          pending: false,
          error: true,
          content: result.data.error ?? "RADARMatrix is unavailable.",
        };
      }
      return { ...m, pending: false, content: result.data.reply };
    }),
  }));
  void activePath;
  void git;
}

export async function runIntegrationAction(integrationId: string, actionId: string, args: Record<string, unknown> = {}) {
  const { projectId } = getState();
  const result = await api.executeIntegration({ integrationId, actionId, args, projectId });
  if (!result.ok) {
    toast(result.message, "error");
    return;
  }
  if (result.data.approval) {
    const approvals = await api.approvals();
    setState({ approvals: approvals.ok ? approvals.data.approvals : [] });
    toast("Approval requested.");
    return;
  }
  if (!result.data.ok) {
    toast(result.data.error ?? "Action failed.", "error");
    return;
  }
  toast(`${actionId} completed.`);
  const audit = await api.audit(50);
  setState({ audit: audit.ok ? audit.data.events : [] });
}

export async function decideApproval(id: string, decision: "approve" | "deny") {
  const result = await api.decideApproval(id, decision);
  if (!result.ok) {
    toast(result.message, "error");
    return;
  }
  const approvals = await api.approvals();
  setState({ approvals: approvals.ok ? approvals.data.approvals : [] });
  toast(decision === "approve" ? "Approved." : "Denied.");
}

export function flattenTree(nodes: FileNode[], out: FileNode[] = []): FileNode[] {
  for (const node of nodes) {
    out.push(node);
    if (node.children) flattenTree(node.children, out);
  }
  return out;
}
