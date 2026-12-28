import { useState } from "react";
import { useWorkstation, setState } from "../state/store";

export function BrowserPanel() {
  const url = useWorkstation((s) => s.browserUrl);
  const status = useWorkstation((s) => s.browserStatus);
  const [draft, setDraft] = useState(url === "about:blank" ? "" : url);

  const navigate = () => {
    const value = draft.trim();
    if (!value) return;
    const normalized = /^https?:\/\//i.test(value) ? value : `http://${value}`;
    setState({ browserUrl: normalized });
  };

  return (
    <div className="browser">
      <div className="browser-bar">
        <input
          value={draft}
          placeholder="http://localhost:3000"
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") navigate();
          }}
          aria-label="Browser address"
        />
        <button className="btn sm" onClick={navigate}>
          Go
        </button>
      </div>
      {url === "about:blank" ? (
        <div className="empty">
          <strong>Embedded preview surface.</strong>
          <br />
          Enter a URL to preview it here. This is a webview, not a Chromium host process — tabs, profiles, downloads
          and MV3 extensions are not available in this build.
        </div>
      ) : (
        <iframe className="browser-frame" src={url} title="Preview" sandbox="allow-scripts allow-same-origin allow-forms" />
      )}
      <div className="browser-note">
        {status
          ? `${status.kind} · extensions: ${status.extensions.supported ? "supported" : "not supported"}`
          : "Browser host status unavailable."}
      </div>
    </div>
  );
}
