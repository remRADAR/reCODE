import { useEffect, useRef, useState } from "react";
import { useWorkstation } from "../state/store";
import { decideApproval, sendAgentMessage } from "../state/actions";
import { IconSend } from "./Icons";

type AgentTab = "chat" | "approvals" | "audit";

export function AgentPanel() {
  const open = useWorkstation((s) => s.agentOpen);
  const messages = useWorkstation((s) => s.agentMessages);
  const busy = useWorkstation((s) => s.agentBusy);
  const approvals = useWorkstation((s) => s.approvals);
  const audit = useWorkstation((s) => s.audit);
  const activePath = useWorkstation((s) => s.activePath);
  const projectId = useWorkstation((s) => s.projectId);
  const [tab, setTab] = useState<AgentTab>("chat");
  const [draft, setDraft] = useState("");
  const scrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages, tab]);

  if (!open) return <aside className="agent collapsed" />;

  const pending = approvals.filter((approval) => approval.status === "pending");

  return (
    <aside className="agent">
      <div className="agent-head">
        <span className="agent-title">
          RADAR<span className="g">Matrix</span>
        </span>
        <div className="agent-tabs">
          <button className={tab === "chat" ? "on" : ""} onClick={() => setTab("chat")}>
            Agent
          </button>
          <button className={tab === "approvals" ? "on" : ""} onClick={() => setTab("approvals")}>
            Approvals{pending.length > 0 ? ` (${pending.length})` : ""}
          </button>
          <button className={tab === "audit" ? "on" : ""} onClick={() => setTab("audit")}>
            Audit
          </button>
        </div>
      </div>

      {tab === "chat" && (
        <>
          <div className="agent-body" ref={scrollRef}>
            {messages.length === 0 && (
              <div className="msg system">
                <div className="body">
                  RADARMatrix is the authority for agent intelligence, memory, permissions and audit. Messages are sent
                  to the configured Matrix API. If it is not configured, the panel says so instead of simulating a
                  reply.
                </div>
              </div>
            )}
            {messages.map((message) => (
              <div className={`msg ${message.role}${message.error ? " error" : ""}`} key={message.id}>
                <span className="who">
                  {message.role === "user" ? "You" : message.role === "assistant" ? "RADARMatrix" : "System"}
                </span>
                <div className="body">{message.pending ? "…" : message.content}</div>
              </div>
            ))}
          </div>
          <div className="agent-composer">
            <textarea
              value={draft}
              placeholder="Ask RADARMatrix about this project…"
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                  event.preventDefault();
                  const value = draft;
                  setDraft("");
                  void sendAgentMessage(value);
                }
              }}
            />
            <div className="composer-row">
              <span className="ctx">
                {projectId ? `${projectId}${activePath ? ` · ${activePath}` : ""}` : "no project"}
              </span>
              <button
                className="btn primary sm"
                style={{ marginLeft: "auto" }}
                disabled={busy || !draft.trim()}
                onClick={() => {
                  const value = draft;
                  setDraft("");
                  void sendAgentMessage(value);
                }}
              >
                <IconSend width={13} height={13} />
                Send
              </button>
            </div>
          </div>
        </>
      )}

      {tab === "approvals" && (
        <div className="agent-body">
          {approvals.length === 0 && (
            <div className="msg system">
              <div className="body">No approval requests. Consequential actions appear here before they run.</div>
            </div>
          )}
          {approvals.map((approval) => (
            <div className="approval" key={approval.id}>
              <div className="a-title">{approval.summary}</div>
              <div className="a-meta">
                {approval.action} · {approval.status}
              </div>
              {approval.status === "pending" && (
                <div className="a-row">
                  <button className="btn primary sm" onClick={() => void decideApproval(approval.id, "approve")}>
                    Approve
                  </button>
                  <button className="btn sm" onClick={() => void decideApproval(approval.id, "deny")}>
                    Deny
                  </button>
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {tab === "audit" && (
        <div className="agent-body">
          {audit.length === 0 && (
            <div className="msg system">
              <div className="body">No audit events recorded in this session.</div>
            </div>
          )}
          {audit.map((event) => (
            <div className="msg system" key={event.id}>
              <div className="body">
                {event.at.slice(11, 19)} · {event.action} · {event.outcome}
                {event.target ? ` · ${event.target}` : ""}
              </div>
            </div>
          ))}
        </div>
      )}
    </aside>
  );
}
