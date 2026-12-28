import { useCallback, useEffect, useRef, useState } from "react";
import type { BrowserTab } from "@recode/contracts";
import { api } from "../api/client";
import { useWorkstation, setState, toast } from "../state/store";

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
  } | null>(null);
  const [profile, setProfile] = useState("default");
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

  useEffect(() => {
    void refreshStatus();
    void refreshTabs();
    void api.browserProfiles().then((r) => {
      if (r.ok) setProfiles(r.data.profiles);
    });
    void api.browserExtensions().then((r) => {
      if (r.ok) setExtensions(r.data);
    });
  }, [refreshStatus, refreshTabs]);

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
        <div className="browser-extensions">
          <span className="browser-extensions-label">
            MV3 extensions: {extensions.supported ? "supported" : "not supported"}
            {extensions.installed.length > 0 ? ` · ${extensions.installed.length} installed` : ""}
            {extensions.loaded.length > 0 ? ` · ${extensions.loaded.length} loaded` : ""}
          </span>
          {extensions.installed.length > 0 && (
            <ul className="browser-extensions-list">
              {extensions.installed.map((ext) => (
                <li key={ext.id} title={ext.detail}>
                  {ext.name} {ext.version} {ext.valid ? "" : "(invalid)"}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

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
