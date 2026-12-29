import { useEffect, useMemo, useRef, useState } from "react";
import { useWorkstation, setState } from "./state/store";
import {
  bootstrap,
  closeTab,
  openFile,
  saveActiveFile,
  updateTabContent,
  flattenTree,
} from "./state/actions";
import { Sidebar } from "./components/Sidebar";
import { Terminal } from "./components/Terminal";
import { BrowserPanel } from "./components/BrowserPanel";
import { AgentPanel } from "./components/AgentPanel";
import { CodeEditor } from "./components/CodeEditor";
import {
  IconFiles,
  IconSource,
  IconPlug,
  IconSpark,
  IconGlobe,
  IconTerminal,
  IconGear,
  IconPanel,
  IconPanelRight,
  IconPanelBottom,
  IconBranch,
  IconSave,
  IconSearch,
} from "./components/Icons";

function Titlebar({ onLogout }: { onLogout: () => void }) {
  const projectId = useWorkstation((s) => s.projectId);
  const capabilities = useWorkstation((s) => s.capabilities);
  const matrix = capabilities.find((c) => c.id === "workspace.matrix");
  const terminal = capabilities.find((c) => c.id === "execution.terminal");

  return (
    <header className="titlebar">
      <div className="brand">
        <div className="brand-mark">
          &lt;<span className="slash">/</span>&gt;
        </div>
        <div className="wordmark">
          &lt;<span className="slash">/</span>recode&gt;<span className="sub">RADARCharts</span>
        </div>
      </div>

      <button className="cmdbar" onClick={() => setState({ paletteOpen: true })}>
        <IconSearch width={13} height={13} />
        <span>Search files, commands, integrations</span>
        <kbd>⌘K</kbd>
      </button>

      <div className="tb-right">
        <div className={`pill hide-sm${matrix?.status === "connected" ? " on" : ""}`} title={matrix?.detail}>
          <span className="dot" />
          <span>RADARMatrix</span>
        </div>
        <div className={`pill hide-sm${terminal?.status === "implemented" ? " on" : ""}`} title={terminal?.detail}>
          <span className="dot" />
          <span>terminal</span>
        </div>
        <button
          className="iconbtn"
          title="Toggle sidebar"
          onClick={() => setState((s) => ({ sidebarOpen: !s.sidebarOpen }))}
        >
          <IconPanel />
        </button>
        <button
          className="iconbtn"
          title="Toggle agent panel"
          onClick={() => setState((s) => ({ agentOpen: !s.agentOpen }))}
        >
          <IconPanelRight />
        </button>
        <button
          className="iconbtn"
          title="Toggle dock"
          onClick={() => setState((s) => ({ dockOpen: !s.dockOpen }))}
        >
          <IconPanelBottom />
        </button>
        <button className="iconbtn" title="Sign out" onClick={onLogout}>↪</button>
        <div className="avatar" title={projectId ?? "no project"}>
          RR
        </div>
      </div>
    </header>
  );
}

function ActivityRail() {
  const view = useWorkstation((s) => s.sidebarView);
  const sidebarOpen = useWorkstation((s) => s.sidebarOpen);
  const dockTab = useWorkstation((s) => s.dockTab);
  const dockOpen = useWorkstation((s) => s.dockOpen);
  const approvals = useWorkstation((s) => s.approvals);
  const pending = approvals.filter((a) => a.status === "pending").length;

  const openView = (next: typeof view) => {
    if (sidebarOpen && view === next) setState({ sidebarOpen: false });
    else setState({ sidebarView: next, sidebarOpen: true });
  };

  return (
    <nav className="rail" aria-label="Activity">
      <button className={sidebarOpen && view === "explorer" ? "on" : ""} title="Explorer" onClick={() => openView("explorer")}>
        <IconFiles />
      </button>
      <button className={sidebarOpen && view === "source" ? "on" : ""} title="Source control" onClick={() => openView("source")}>
        <IconSource />
      </button>
      <button
        className={sidebarOpen && view === "integrations" ? "on" : ""}
        title="Integrations"
        onClick={() => openView("integrations")}
      >
        <IconPlug />
      </button>
      <button
        className={sidebarOpen && view === "capabilities" ? "on" : ""}
        title="Capabilities"
        onClick={() => openView("capabilities")}
      >
        <IconSpark />
      </button>
      <button
        className={dockOpen && dockTab === "browser" ? "on" : ""}
        title="Browser"
        onClick={() => setState({ dockTab: "browser", dockOpen: true })}
      >
        <IconGlobe />
      </button>
      <button
        className={dockOpen && dockTab === "terminal" ? "on" : ""}
        title="Terminal"
        onClick={() => setState({ dockTab: "terminal", dockOpen: true })}
      >
        <IconTerminal />
      </button>
      <div className="spacer" />
      <button title="Approvals" onClick={() => setState({ agentOpen: true })}>
        <IconGear />
        {pending > 0 && <span className="badge">{pending}</span>}
      </button>
    </nav>
  );
}

function EditorArea() {
  const tabs = useWorkstation((s) => s.tabs);
  const activePath = useWorkstation((s) => s.activePath);
  const active = tabs.find((tab) => tab.path === activePath) ?? null;

  return (
    <div className="center">
      <div className="tabbar">
        {tabs.map((tab) => (
          <div
            key={tab.path}
            className={`tab${tab.path === activePath ? " active" : ""}`}
            onClick={() => setState({ activePath: tab.path })}
            onKeyDown={(event) => {
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                setState({ activePath: tab.path });
              }
            }}
            role="tab"
            tabIndex={0}
            aria-selected={tab.path === activePath}
          >
            <span className="tname">{tab.path.split("/").pop()}</span>
            {tab.content !== tab.saved && <span className="dirty" />}
            <button
              className="x"
              title="Close"
              onClick={(event) => {
                event.stopPropagation();
                closeTab(tab.path);
              }}
            >
              ×
            </button>
          </div>
        ))}
      </div>

      <div className="editor-wrap">
        {!active && (
          <div className="editor-empty">
            <div>
              <div className="big">
                &lt;<span className="slash">/</span>recode&gt;
              </div>
              <div className="hint">
                Open a file from the explorer to start editing. The editor, agent, terminal and source control all
                share the active project context.
              </div>
            </div>
          </div>
        )}
        {active && active.loading && <div className="editor-empty">Loading {active.path}…</div>}
        {active && active.error && (
          <div className="editor-empty">
            <div className="hint">Could not open {active.path}: {active.error}</div>
          </div>
        )}
        {active && !active.loading && !active.error && (
          <CodeEditor
            path={active.path}
            value={active.content}
            language={active.language}
            onChange={(value) => updateTabContent(active.path, value)}
            onSave={() => void saveActiveFile()}
          />
        )}
      </div>
    </div>
  );
}

function Dock() {
  const open = useWorkstation((s) => s.dockOpen);
  const tab = useWorkstation((s) => s.dockTab);
  const capabilities = useWorkstation((s) => s.capabilities);
  const audit = useWorkstation((s) => s.audit);

  return (
    <section className={`dock${open ? "" : " closed"}`}>
      <div className="dock-head">
        <button className={`dock-tab${tab === "terminal" ? " on" : ""}`} onClick={() => setState({ dockTab: "terminal" })}>
          Terminal
        </button>
        <button className={`dock-tab${tab === "browser" ? " on" : ""}`} onClick={() => setState({ dockTab: "browser" })}>
          Browser
        </button>
        <button
          className={`dock-tab${tab === "diagnostics" ? " on" : ""}`}
          onClick={() => setState({ dockTab: "diagnostics" })}
        >
          Diagnostics
        </button>
        <div className="spacer" />
        <button className="iconbtn" title="Close dock" onClick={() => setState({ dockOpen: false })}>
          ×
        </button>
      </div>
      <div className="dock-body">
        {tab === "terminal" && <Terminal />}
        {tab === "browser" && <BrowserPanel />}
        {tab === "diagnostics" && (
          <div className="diag">
            {JSON.stringify({ capabilities, audit: audit.slice(0, 10) }, null, 2)}
          </div>
        )}
      </div>
    </section>
  );
}

function StatusBar() {
  const projectId = useWorkstation((s) => s.projectId);
  const git = useWorkstation((s) => s.git);
  const activePath = useWorkstation((s) => s.activePath);
  const tabs = useWorkstation((s) => s.tabs);
  const active = tabs.find((tab) => tab.path === activePath);
  const dirty = active ? active.content !== active.saved : false;

  return (
    <footer className="statusbar">
      <span className="item">
        <IconBranch />
        {git?.branch ?? "no branch"}
      </span>
      <span className="item">{projectId ?? "no project"}</span>
      {activePath && (
        <span className="item">
          {activePath}
          {dirty ? " · modified" : ""}
        </span>
      )}
      <span className="spacer" />
      <button className="item" onClick={() => void saveActiveFile()} title="Save (⌘S)">
        <IconSave />
        save
      </button>
      <span className="item g">RADARCharts</span>
    </footer>
  );
}

function Palette() {
  const open = useWorkstation((s) => s.paletteOpen);
  const tree = useWorkstation((s) => s.tree);
  const [query, setQuery] = useState("");
  const paletteInputRef = useRef<HTMLInputElement | null>(null);

  const files = useMemo(() => flattenTree(tree).filter((node) => node.type === "file"), [tree]);
  const filtered = files.filter((file) => file.path.toLowerCase().includes(query.toLowerCase())).slice(0, 40);

  useEffect(() => {
    if (!open) setQuery("");
    else paletteInputRef.current?.focus();
  }, [open]);

  if (!open) return null;

  return (
    <div
      className="palette-backdrop"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget) setState({ paletteOpen: false });
      }}
    >
      <div className="palette">
        <input
          ref={paletteInputRef}
          value={query}
          placeholder="Search files…"
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape") setState({ paletteOpen: false });
            if (event.key === "Enter" && filtered[0]) {
              void openFile(filtered[0].path);
              setState({ paletteOpen: false });
            }
          }}
        />
        <div className="palette-list">
          {filtered.map((file) => (
            <button
              className="palette-item"
              key={file.path}
              onClick={() => {
                void openFile(file.path);
                setState({ paletteOpen: false });
              }}
            >
              {file.path}
            </button>
          ))}
          {filtered.length === 0 && <div className="empty">No matching files.</div>}
        </div>
      </div>
    </div>
  );
}

function FounderLogin({ onSubmit, error, busy }: { onSubmit: (code: string) => Promise<void>; error: string; busy: boolean }) {
  const [code, setCode] = useState("");
  return (
    <main style={{ minHeight: "100vh", display: "grid", placeItems: "center", background: "#090a0c", color: "#f4f4f5", padding: 24, fontFamily: "Inter, system-ui, sans-serif" }}>
      <form onSubmit={(event) => { event.preventDefault(); void onSubmit(code); }} style={{ width: "min(100%, 380px)", border: "1px solid #292b31", background: "#111317", padding: 28, borderRadius: 12 }}>
        <div style={{ fontSize: 12, letterSpacing: 3, color: "#a1a1aa", marginBottom: 18 }}>RADARCHARTS BY REM</div>
        <h1 style={{ fontSize: 25, fontWeight: 600, margin: "0 0 8px" }}>reCODE</h1>
        <p style={{ color: "#a1a1aa", fontSize: 13, lineHeight: 1.6, marginBottom: 24 }}>Founder workstation. Enter your private access code to continue.</p>
        <label htmlFor="founder-access-code" style={{ display: "block", fontSize: 12, color: "#d4d4d8", marginBottom: 8 }}>Founder access code</label>
        <input id="founder-access-code" type="password" autoComplete="off" autoCapitalize="none" spellCheck={false} required value={code} onChange={(event) => setCode(event.target.value)} style={{ boxSizing: "border-box", width: "100%", background: "#090a0c", color: "#fff", border: "1px solid #3f4148", borderRadius: 6, padding: "12px 13px", outline: "none" }} />
        {error && <p role="alert" style={{ color: "#fca5a5", fontSize: 12, marginTop: 12 }}>{error}</p>}
        <button type="submit" disabled={busy || !code} style={{ width: "100%", marginTop: 18, border: 0, borderRadius: 6, padding: 12, background: busy ? "#52525b" : "#e4e4e7", color: "#09090b", fontWeight: 650, cursor: busy ? "wait" : "pointer" }}>{busy ? "Verifying…" : "Enter workstation"}</button>
        <p style={{ fontSize: 11, color: "#71717a", marginTop: 18, lineHeight: 1.5 }}>Private access only. Registration and guest access are disabled.</p>
      </form>
    </main>
  );
}

export default function App() {
  const toastState = useWorkstation((s) => s.toast);
  const [authStatus, setAuthStatus] = useState<"checking" | "login" | "ready">("checking");
  const [authError, setAuthError] = useState("");
  const [authBusy, setAuthBusy] = useState(false);

  useEffect(() => {
    let active = true;
    fetch("/api/founder/me", { credentials: "same-origin", cache: "no-store" })
      .then((response) => response.ok)
      .then((authenticated) => {
        if (!active) return;
        if (authenticated) {
          setAuthStatus("ready");
          void bootstrap();
        } else {
          setAuthStatus("login");
        }
      })
      .catch(() => { if (active) setAuthStatus("login"); });
    return () => { active = false; };
  }, []);

  const signIn = async (code: string) => {
    setAuthBusy(true);
    setAuthError("");
    try {
      const response = await fetch("/api/founder/login", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code }),
      });
      const payload = await response.json().catch(() => null);
      if (!response.ok || payload?.success !== true) {
        setAuthError(payload?.error?.message ?? (response.status === 503 ? "Founder access code is not configured on the server yet." : "Access denied. Check the access code and try again."));
        return;
      }
      setAuthStatus("ready");
      await bootstrap();
    } catch {
      setAuthError("The authentication service could not be reached.");
    } finally {
      setAuthBusy(false);
    }
  };

  const signOut = async () => {
    try { await fetch("/api/founder/logout", { method: "POST", credentials: "same-origin" }); } catch { /* local UI still returns to the gate */ }
    setAuthStatus("login");
  };

  useEffect(() => {
    if (authStatus !== "ready") return;
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setState({ paletteOpen: true });
      }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
        event.preventDefault();
        void saveActiveFile();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [authStatus]);

  if (authStatus === "checking") return <main style={{ minHeight: "100vh", display: "grid", placeItems: "center", background: "#090a0c", color: "#a1a1aa" }}>Checking founder session…</main>;
  if (authStatus === "login") return <FounderLogin onSubmit={signIn} error={authError} busy={authBusy} />;

  return (
    <div className="app">
      <Titlebar onLogout={() => void signOut()} />
      <div className="work">
        <ActivityRail />
        <Sidebar />
        <div style={{ display: "flex", flexDirection: "column", minWidth: 0, minHeight: 0 }}>
          <EditorArea />
          <Dock />
        </div>
        <AgentPanel />
      </div>
      <StatusBar />
      <Palette />
      {toastState && <div className={`toast${toastState.kind === "error" ? " error" : ""}`}>{toastState.text}</div>}
    </div>
  );
}
