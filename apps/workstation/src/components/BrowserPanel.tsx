import { useCallback, useEffect, useRef, useState } from "react";
import type { BrowserTab } from "@recode/contracts";
import { api } from "../api/client";
import { useWorkstation, setState, toast, getState } from "../state/store";

/**
 * Browser panel — drives the real Chromium host process on the server.
 *
 * Tabs, navigation, history and screenshots all go through /api/workstation/browser/*.
 * The panel renders the host's screenshot of the active tab; it is not an iframe.
 * If no Chromium binary is available the panel says so and offers no fake surface.
 */
export function BrowserPanel() {
  const status = useWorkstation((s) => s.browserStatus);
  const [tabs, setTabs] = useState<BrowserTab[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [shot, setShot] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [profiles, setProfiles] = useState<string[]>([]);
  const [extensions, setExtensions] = useState<{
    supported: boolean;
    detail: string;
    installed: Array<{ id: string; name: string; version: string; valid: boolean; detail: string }>;
    loaded: Array<{ id: string; url: string; type: string }>;
    errors: string[];
  } | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [autoAction, setAutoAction] = useState<
    | "browser.tabs.list"
    | "browser.tab.open"
    | "browser.screenshot"
    | "browser.navigate"
    | "browser.evaluate"
  >("browser.screenshot");
  const [autoUrl, setAutoUrl] = useState("");
  const [autoExpression, setAutoExpression] = useState("document.title");
  const [profile, setProfile] = useState("default");
  const [installing, setInstalling] = useState(false);
  const [installNote, setInstallNote] = useState<string | null>(null);
  const [automation, setAutomation] = useState<
    Array<{
      id: string;
      tool: string;
      action: string;
      status: string;
      execution: { ok: boolean; summary: string | null; error: string | null } | null;
    }>
  >([]);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const shotRef = useRef<string | null>(null);

  const refreshStatus = useCallback(async () => {
    const result = await api.browserStatus();
    if (result.ok) setState({ browserStatus: result.data });
  }, []);

  const refreshTabs = useCallback(async () => {
    const result = await api.browserTabs();
    if (!result.ok) return;
    setTabs(result.data.tabs);
    setActiveId((current) => {
      if (current && result.data.tabs.some((t) => t.id === current)) return current;
      return result.data.tabs[0]?.id ?? null;
    });
  }, []);

  const refreshExtensions = useCallback(async () => {
    const result = await api.browserExtensions();
    if (result.ok) setExtensions(result.data);
  }, []);

  const refreshAutomation = useCallback(async () => {
    const result = await api.browserAutomationApprovals();
    if (result.ok && result.data.ok && result.data.approvals) setAutomation(result.data.approvals);
  }, []);

  useEffect(() => {
    void refreshStatus();
    void refreshTabs();
    void api.browserProfiles().then((r) => {
      if (r.ok) setProfiles(r.data.profiles);
    });
    void refreshExtensions();
    void refreshAutomation();
  }, [refreshStatus, refreshTabs, refreshExtensions, refreshAutomation]);

  /**
   * Upload an unpacked MV3 extension: the user picks the extension folder (or its
   * files), each file is read as base64 and posted to the install endpoint, which
   * validates the manifest and copies it into the extensions directory.
   */
  const installFromFiles = async (fileList: FileList | null) => {
    const picked = Array.from(fileList ?? []);
    if (picked.length === 0) return;
    await installFromEntries(
      picked.map((file) => ({
        path: (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name,
        file,
      })),
    );
  };

  /**
   * Walk a dropped directory entry (DataTransferItem.webkitGetAsEntry) and
   * collect every file with its path relative to the dropped folder.
   */
  const collectEntry = async (
    entry: any,
    prefix: string,
    out: Array<{ path: string; file: File }>,
  ): Promise<void> => {
    if (!entry) return;
    if (entry.isFile) {
      const file: File = await new Promise((resolveFile, rejectFile) =>
        entry.file(resolveFile, rejectFile),
      );
      out.push({ path: `${prefix}${file.name}`, file });
      return;
    }
    if (entry.isDirectory) {
      const reader = entry.createReader();
      const children: any[] = await new Promise((resolveChildren, rejectChildren) => {
        const all: any[] = [];
        const readBatch = () =>
          reader.readEntries((batch: any[]) => {
            if (batch.length === 0) {
              resolveChildren(all);
              return;
            }
            all.push(...batch);
            readBatch();
          }, rejectChildren);
        readBatch();
      });
      for (const child of children) {
        await collectEntry(child, `${prefix}${entry.name}/`, out);
      }
    }
  };

  const installFromDrop = async (dataTransfer: DataTransfer) => {
    const items = Array.from(dataTransfer.items ?? []);
    const entries = items
      .map((item) => (typeof item.webkitGetAsEntry === "function" ? item.webkitGetAsEntry() : null))
      .filter(Boolean);
    if (entries.length > 0) {
      const out: Array<{ path: string; file: File }> = [];
      for (const entry of entries) await collectEntry(entry, "", out);
      await installFromEntries(out);
      return;
    }
    // Fallback: plain files (no directory entries available).
    await installFromFiles(dataTransfer.files);
  };

  const installFromEntries = async (picked: Array<{ path: string; file: File }>) => {
    if (picked.length === 0) return;
    setInstalling(true);
    setInstallNote(null);
    setError(null);
    try {
      const files = await Promise.all(
        picked.map(async ({ path, file }) => {
          const buffer = await file.arrayBuffer();
          const bytes = new Uint8Array(buffer);
          let binary = "";
          const chunk = 0x8000;
          for (let i = 0; i < bytes.length; i += chunk) {
            binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
          }
          return { path, contentBase64: btoa(binary) };
        }),
      );
      // A folder pick yields paths like "my-ext/manifest.json" — strip the shared
      // top-level folder so manifest.json sits at the extension root.
      const firstSegments = new Set(files.map((f) => f.path.split("/")[0]));
      const stripRoot =
        files.every((f) => f.path.includes("/")) && firstSegments.size === 1
          ? `${[...firstSegments][0]}/`
          : null;
      const normalized = stripRoot
        ? files.map((f) => ({ ...f, path: f.path.slice(stripRoot.length) }))
        : files;
      const result = await api.browserInstallExtension(normalized);
      if (!result.ok) {
        setError(result.message);
        toast(result.message, "error");
        return;
      }
      setInstallNote(`Installed ${result.data.extension.name} ${result.data.extension.version}.`);
      toast(`Extension installed: ${result.data.extension.name}`, "ok");
      await refreshExtensions();
      await refreshStatus();
    } catch (err) {
      const message = err instanceof Error ? err.message : "Extension upload failed.";
      setError(message);
      toast(message, "error");
    } finally {
      setInstalling(false);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  };

  const removeExtension = (name: string) =>
    run(async () => {
      const result = await api.browserRemoveExtension(name);
      if (!result.ok) {
        setError(result.message);
        return;
      }
      await refreshExtensions();
      await refreshStatus();
    });

  const active = tabs.find((t) => t.id === activeId) ?? null;

  useEffect(() => {
    if (active) setDraft(active.url === "about:blank" ? "" : active.url);
  }, [active?.id, active?.url]);

  const capture = useCallback(async (tabId: string) => {
    const result = await api.browserScreenshot(tabId);
    if (!result.ok) {
      setError(result.message);
      return;
    }
    if (shotRef.current) URL.revokeObjectURL(shotRef.current);
    shotRef.current = result.data;
    setShot(result.data);
  }, []);

  useEffect(() => {
    if (!activeId) {
      setShot(null);
      return;
    }
    void capture(activeId);
  }, [activeId, active?.url, capture]);

  useEffect(() => {
    return () => {
      if (shotRef.current) URL.revokeObjectURL(shotRef.current);
    };
  }, []);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } finally {
      setBusy(false);
    }
  };

  const openTab = (url: string) =>
    run(async () => {
      const result = await api.browserNewTab(url, profile);
      if (!result.ok) {
        setError(result.message);
        toast(result.message, "error");
        return;
      }
      setActiveId(result.data.tab.id);
      await refreshTabs();
      await refreshStatus();
    });

  const navigate = () => {
    const value = draft.trim();
    if (!value) return;
    const normalized = /^https?:\/\//i.test(value) ? value : `http://${value}`;
    void run(async () => {
      if (!activeId) {
        const created = await api.browserNewTab(normalized, profile);
        if (!created.ok) {
          setError(created.message);
          return;
        }
        setActiveId(created.data.tab.id);
        await refreshTabs();
        return;
      }
      const result = await api.browserNavigate(activeId, normalized);
      if (!result.ok) {
        setError(result.message);
        return;
      }
      await refreshTabs();
    });
  };

  const history = (delta: -1 | 1) =>
    run(async () => {
      if (!activeId) return;
      const result = await api.browserHistory(activeId, delta);
      if (!result.ok) {
        setError(result.message);
        return;
      }
      await refreshTabs();
    });

  const closeTab = (tabId: string) =>
    run(async () => {
      await api.browserCloseTab(tabId);
      await refreshTabs();
    });

  const startProfile = () =>
    run(async () => {
      const result = await api.browserStartProfile(profile);
      if (!result.ok) {
        setError(result.message);
        return;
      }
      setState({ browserStatus: result.data });
      await refreshTabs();
    });

  const available = status?.available ?? false;

  return (
    <div className="browser">
      <div className="browser-bar">
        <button className="btn sm" onClick={() => history(-1)} disabled={!activeId || busy} title="Back">
          ‹
        </button>
        <button className="btn sm" onClick={() => history(1)} disabled={!activeId || busy} title="Forward">
          ›
        </button>
        <input
          value={draft}
          placeholder="http://localhost:3000"
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") navigate();
          }}
          aria-label="Browser address"
        />
        <button className="btn sm" onClick={navigate} disabled={busy}>
          Go
        </button>
        <button className="btn sm" onClick={() => openTab("about:blank")} disabled={busy} title="New tab">
          +
        </button>
      </div>

      {tabs.length > 0 && (
        <div className="browser-tabs">
          {tabs.map((tab) => (
            <div
              key={tab.id}
              className={`browser-tab${tab.id === activeId ? " on" : ""}`}
              onClick={() => setActiveId(tab.id)}
              onKeyDown={(event) => {
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  setActiveId(tab.id);
                }
              }}
              role="tab"
              tabIndex={0}
              aria-selected={tab.id === activeId}
              title={tab.url}
            >
              <span className="browser-tab-title">{tab.title || tab.url || "about:blank"}</span>
              <button
                className="browser-tab-close"
                onClick={(event) => {
                  event.stopPropagation();
                  void closeTab(tab.id);
                }}
                aria-label="Close tab"
              >
                ×
              </button>
            </div>
          ))}
        </div>
      )}

      {!available ? (
        <div className="empty">
          <strong>Chromium host unavailable.</strong>
          <br />
          {status?.detail ?? "No Chromium binary was found on the server."}
          <br />
          Set <code>CHROMIUM_BIN</code> to a Chromium/Chrome executable and reload.
        </div>
      ) : !activeId ? (
        <div className="empty">
          <strong>Chromium host ready.</strong>
          <br />
          {status?.detail}
          <br />
          Enter a URL above to open a real tab in the host process.
        </div>
      ) : (
        <div className="browser-view">
          {shot ? (
            <img className="browser-shot" src={shot} alt={active?.title || "Browser tab"} />
          ) : (
            <div className="empty">Capturing tab…</div>
          )}
        </div>
      )}

      {error && <div className="browser-error">{error}</div>}

      {extensions && (
        <div
          className={`browser-extensions${dragOver ? " drag-over" : ""}`}
          onDragOver={(event) => {
            if (event.dataTransfer?.types?.includes("Files")) {
              event.preventDefault();
              setDragOver(true);
            }
          }}
          onDragLeave={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragOver(false);
          }}
          onDrop={(event) => {
            event.preventDefault();
            setDragOver(false);
            if (event.dataTransfer) void installFromDrop(event.dataTransfer);
          }}
        >
          <div className="browser-extensions-head">
            <span className="browser-extensions-label">
              MV3 extensions: {extensions.supported ? "supported" : "not supported"}
              {extensions.installed.length > 0 ? ` · ${extensions.installed.length} installed` : ""}
              {extensions.loaded.length > 0 ? ` · ${extensions.loaded.length} loaded` : ""}
            </span>
            <span className="browser-extensions-actions">
              <input
                ref={fileInputRef}
                type="file"
                multiple
                className="browser-extensions-input"
                // @ts-expect-error non-standard but supported in Chromium
                webkitdirectory=""
                onChange={(event) => void installFromFiles(event.target.files)}
                aria-label="Choose an unpacked extension folder"
              />
              <button
                className="btn sm"
                onClick={() => fileInputRef.current?.click()}
                disabled={installing || busy}
                title="Upload an unpacked MV3 extension folder (manifest.json at its root)"
              >
                {installing ? "Installing…" : "Install extension…"}
              </button>
            </span>
          </div>
          {installNote && <div className="browser-extensions-note">{installNote}</div>}
          {dragOver && (
            <div className="browser-extensions-drop">Drop an unpacked extension folder to install it.</div>
          )}
          {extensions.errors.length > 0 && (
            <div className="browser-extensions-errors" role="alert">
              <strong>Chromium reported extension load errors:</strong>
              <ul>
                {extensions.errors.map((line, index) => (
                  <li key={index}>{line}</li>
                ))}
              </ul>
            </div>
          )}
          {extensions.installed.length > 0 && (
            <ul className="browser-extensions-list">
              {extensions.installed.map((ext) => (
                <li key={ext.id} title={ext.detail}>
                  <span>
                    {ext.name} {ext.version} {ext.valid ? "" : "(invalid)"}
                  </span>
                  <button
                    className="browser-extensions-remove"
                    onClick={() => void removeExtension(ext.name)}
                    disabled={busy}
                    aria-label={`Remove ${ext.name}`}
                    title="Remove extension"
                  >
                    ×
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      <div className="browser-automation">
        <div className="browser-extensions-head">
          <span className="browser-extensions-label">
            Agent automation (radar.browser_automation)
          </span>
          <span className="browser-extensions-actions">
            <select
              value={autoAction}
              onChange={(event) =>
                setAutoAction(
                  event.target.value as
                    | "browser.tabs.list"
                    | "browser.tab.open"
                    | "browser.screenshot"
                    | "browser.navigate"
                    | "browser.evaluate",
                )
              }
              aria-label="Browser automation action"
              disabled={busy}
            >
              <option value="browser.tabs.list">List tabs</option>
              <option value="browser.tab.open">Open tab</option>
              <option value="browser.screenshot">Screenshot</option>
              <option value="browser.navigate">Navigate</option>
              <option value="browser.evaluate">Evaluate JS</option>
            </select>
            {(autoAction === "browser.navigate" || autoAction === "browser.tab.open") && (
              <input
                value={autoUrl}
                onChange={(event) => setAutoUrl(event.target.value)}
                placeholder="https://example.com"
                aria-label="Automation URL"
                disabled={busy}
              />
            )}
            {autoAction === "browser.evaluate" && (
              <input
                value={autoExpression}
                onChange={(event) => setAutoExpression(event.target.value)}
                placeholder="document.title"
                aria-label="Automation expression"
                disabled={busy}
              />
            )}
            <button
              className="btn sm"
              disabled={
                busy ||
                (autoAction !== "browser.tabs.list" && autoAction !== "browser.tab.open" && !activeId) ||
                ((autoAction === "browser.navigate" || autoAction === "browser.tab.open") && !autoUrl.trim()) ||
                (autoAction === "browser.evaluate" && !autoExpression.trim())
              }
              title="Ask RADARMatrix to approve this browser action on the active tab"
              onClick={() =>
                void run(async () => {
                  const result = await api.browserAutomationRequest({
                    action: autoAction,
                    tabId:
                      autoAction === "browser.tabs.list" || autoAction === "browser.tab.open"
                        ? undefined
                        : (activeId ?? undefined),
                    url:
                      autoAction === "browser.navigate" || autoAction === "browser.tab.open"
                        ? autoUrl.trim()
                        : undefined,
                    expression: autoAction === "browser.evaluate" ? autoExpression.trim() : undefined,
                    projectId: getState().projectId,
                  });
                  if (!result.ok) {
                    setError(result.message);
                    return;
                  }
                  if (!result.data.ok) {
                    setError(result.data.error ?? "RADARMatrix refused the request.");
                    return;
                  }
                  setInstallNote(result.data.detail ?? "Request recorded in RADARMatrix.");
                  await refreshAutomation();
                })
              }
            >
              Request action
            </button>
          </span>
        </div>
        {automation.length > 0 && (
          <ul className="browser-extensions-list">
            {automation.map((item) => (
              <li key={item.id} title={`${item.tool} · ${item.status}`}>
                <span>
                  {item.action} · {item.status}
                </span>
                {item.status === "pending" && (
                  <span>
                    <button
                      className="btn sm"
                      disabled={busy}
                      onClick={() =>
                        void run(async () => {
                          const result = await api.browserAutomationDecide(
                            item.id,
                            "approve",
                            getState().projectId,
                          );
                          if (!result.ok) {
                            setError(result.message);
                            return;
                          }
                          if (!result.data.ok) {
                            setError(result.data.error ?? "Execution failed.");
                          } else {
                            setInstallNote(result.data.detail ?? "Executed.");
                          }
                          await refreshAutomation();
                        })
                      }
                    >
                      Approve
                    </button>
                    <button
                      className="btn sm"
                      disabled={busy}
                      onClick={() =>
                        void run(async () => {
                          await api.browserAutomationDecide(item.id, "deny");
                          await refreshAutomation();
                        })
                      }
                    >
                      Deny
                    </button>
                  </span>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="browser-note">
        <span>
          {status
            ? `${status.kind}${status.version ? ` · ${status.version}` : ""} · profile: ${status.profile} · extensions: ${
                status.extensions.supported ? "supported" : "not supported"
              }`
            : "Browser host status unavailable."}
        </span>
        <span className="browser-profile">
          <select value={profile} onChange={(event) => setProfile(event.target.value)} aria-label="Browser profile">
            {Array.from(new Set(["default", ...profiles, profile])).map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
          <button className="btn sm" onClick={startProfile} disabled={busy}>
            Use profile
          </button>
        </span>
      </div>
    </div>
  );
}
