import { useMemo, useState } from "react";
import type { FileNode } from "@recode/contracts";
import { useWorkstation } from "../state/store";
import { openFile, refreshGit, refreshTree, runIntegrationAction, selectProject } from "../state/actions";
import { IconBranch, IconChevron, IconFile, IconFolder, IconRefresh } from "./Icons";

function TreeRow({
  node,
  depth,
  expanded,
  toggle,
}: {
  node: FileNode;
  depth: number;
  expanded: Set<string>;
  toggle: (path: string) => void;
}) {
  const activePath = useWorkstation((s) => s.activePath);
  const tabs = useWorkstation((s) => s.tabs);
  const isDir = node.type === "directory";
  const open = expanded.has(node.path);
  const dirty = tabs.some((tab) => tab.path === node.path && tab.content !== tab.saved);

  return (
    <>
      <button
        className={`tree-row${activePath === node.path ? " active" : ""}`}
        style={{ paddingLeft: 6 + depth * 12 }}
        onClick={() => (isDir ? toggle(node.path) : void openFile(node.path))}
        title={node.path}
      >
        {isDir ? (
          <IconChevron className={`chev${open ? " open" : ""}`} />
        ) : (
          <span style={{ width: 12, flexShrink: 0 }} />
        )}
        {isDir ? <IconFolder className="ficon" /> : <IconFile className="ficon" />}
        <span className="name">{node.name}</span>
        {dirty && <span className="dirty" />}
      </button>
      {isDir &&
        open &&
        node.children?.map((child) => (
          <TreeRow key={child.path} node={child} depth={depth + 1} expanded={expanded} toggle={toggle} />
        ))}
    </>
  );
}

export function Sidebar() {
  const view = useWorkstation((s) => s.sidebarView);
  const open = useWorkstation((s) => s.sidebarOpen);
  const projects = useWorkstation((s) => s.projects);
  const projectId = useWorkstation((s) => s.projectId);
  const projectSource = useWorkstation((s) => s.projectSource);
  const tree = useWorkstation((s) => s.tree);
  const treeLoading = useWorkstation((s) => s.treeLoading);
  const treeError = useWorkstation((s) => s.treeError);
  const git = useWorkstation((s) => s.git);
  const integrations = useWorkstation((s) => s.integrations);
  const capabilities = useWorkstation((s) => s.capabilities);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());

  const toggle = (path: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });

  const title = useMemo(
    () =>
      ({ explorer: "Explorer", source: "Source Control", integrations: "Integrations", capabilities: "Capabilities" })[
        view
      ],
    [view],
  );

  if (!open) return <aside className="sidebar collapsed" />;

  return (
    <aside className="sidebar">
      <div className="sb-head">
        <span className="sb-title">{title}</span>
        <div className="sb-actions">
          {view === "explorer" && (
            <button title="Refresh tree" onClick={() => void refreshTree()}>
              <IconRefresh />
            </button>
          )}
          {view === "source" && (
            <button title="Refresh git status" onClick={() => void refreshGit()}>
              <IconRefresh />
            </button>
          )}
        </div>
      </div>

      <div className="sb-body">
        {view === "explorer" && (
          <>
            <div className="project-select">
              <label htmlFor="project-select">Project</label>
              <select
                id="project-select"
                value={projectId ?? ""}
                onChange={(event) => void selectProject(event.target.value)}
              >
                {projects.length === 0 && <option value="">No projects registered</option>}
                {projects.map((project) => (
                  <option key={project.id} value={project.id}>
                    {project.name}
                  </option>
                ))}
              </select>
              <span className="src">
                {projectSource === "matrix"
                  ? "RADARMatrix workspace"
                  : projectSource === "local"
                    ? "Local root (RECODE_EXECUTION_ROOTS)"
                    : "No source"}
              </span>
            </div>

            {treeLoading && <div className="empty">Loading tree…</div>}
            {treeError && (
              <div className="empty">
                <strong>Tree unavailable.</strong>
                <br />
                {treeError}
              </div>
            )}
            {!treeLoading && !treeError && tree.length === 0 && (
              <div className="empty">
                <strong>No files.</strong>
                <br />
                Register a project root in <code>RECODE_EXECUTION_ROOTS</code> or connect RADARMatrix.
              </div>
            )}
            <div className="tree">
              {tree.map((node) => (
                <TreeRow key={node.path} node={node} depth={0} expanded={expanded} toggle={toggle} />
              ))}
            </div>
          </>
        )}

        {view === "source" && (
          <div className="sc-block">
            {!git && <div className="empty">No git status available for this project.</div>}
            {git && (
              <>
                <div className="sc-branch">
                  <IconBranch />
                  {git.branch ?? "detached"}
                </div>
                {git.changes.length === 0 && <div className="empty">Working tree clean.</div>}
                {git.changes.map((change) => (
                  <div className="sc-change" key={change.path}>
                    <span className="st">{change.status}</span>
                    <span className="p">{change.path}</span>
                  </div>
                ))}
                {git.lastCommit && (
                  <div className="sc-commit">
                    <div className="h">{git.lastCommit.hash}</div>
                    <div>{git.lastCommit.subject}</div>
                  </div>
                )}
              </>
            )}
          </div>
        )}

        {view === "integrations" && (
          <>
            {integrations.length === 0 && <div className="empty">No integrations registered.</div>}
            {integrations.map((integration) => (
              <div className="int-item" key={integration.id}>
                <div className="int-head">
                  <span className="int-name">{integration.name}</span>
                  <span className={`int-state${integration.connected ? " on" : ""}`}>
                    {integration.connected ? "connected" : "not connected"}
                  </span>
                </div>
                {integration.detail && <div className="int-detail">{integration.detail}</div>}
                <div className="int-actions">
                  {integration.actions.map((action) => (
                    <button
                      key={action.id}
                      title={action.description}
                      onClick={() => {
                        if (action.id === "matrix.plan" || action.id === "matrix.chat") {
                          const value = window.prompt(action.label);
                          if (!value) return;
                          void runIntegrationAction(integration.id, action.id, {
                            [action.id === "matrix.plan" ? "goal" : "message"]: value,
                          });
                          return;
                        }
                        if (action.id === "github.repo" || action.id === "github.pulls") {
                          const owner = window.prompt("GitHub owner");
                          if (!owner) return;
                          const repo = window.prompt("GitHub repo");
                          if (!repo) return;
                          void runIntegrationAction(integration.id, action.id, { owner, repo });
                          return;
                        }
                        void runIntegrationAction(integration.id, action.id);
                      }}
                    >
                      {action.label}
                    </button>
                  ))}
                </div>
              </div>
            ))}
          </>
        )}

        {view === "capabilities" && (
          <>
            {capabilities.map((capability) => (
              <div className="cap-row" key={capability.id}>
                <span className={`cap-dot ${capability.status}`} />
                <div>
                  <div className="cap-label">{capability.label}</div>
                  <div className="cap-status">{capability.status}</div>
                  {capability.detail && <div className="cap-detail">{capability.detail}</div>}
                </div>
              </div>
            ))}
          </>
        )}
      </div>
    </aside>
  );
}
