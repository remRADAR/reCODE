import { useEffect, useRef, useState } from "react";
import { useWorkstation } from "../state/store";
import { runTerminalCommand } from "../state/actions";

export function Terminal() {
  const lines = useWorkstation((s) => s.terminalLines);
  const busy = useWorkstation((s) => s.terminalBusy);
  const projectId = useWorkstation((s) => s.projectId);
  const [command, setCommand] = useState("");
  const [history, setHistory] = useState<string[]>([]);
  const [historyIndex, setHistoryIndex] = useState<number | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [lines]);

  const submit = () => {
    const value = command.trim();
    if (!value || busy) return;
    setHistory((prev) => [...prev, value]);
    setHistoryIndex(null);
    setCommand("");
    void runTerminalCommand(value);
  };

  return (
    <>
      <div className="term" ref={scrollRef}>
        {lines.length === 0 && (
          <div className="term-line meta">
            {projectId
              ? "Confined terminal. Allowlisted binaries only, no shell, cwd locked to the project root."
              : "Select a project to enable the terminal."}
          </div>
        )}
        {lines.map((line) => (
          <div className={`term-line ${line.kind}`} key={line.id}>
            {line.kind === "input" ? (
              <>
                <span className="prompt">$ </span>
                {line.text}
              </>
            ) : (
              line.text
            )}
          </div>
        ))}
      </div>
      <div className="term-input-row">
        <span className="prompt">$</span>
        <input
          value={command}
          placeholder={busy ? "running…" : "node --version"}
          onChange={(event) => setCommand(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") submit();
            if (event.key === "ArrowUp" && history.length > 0) {
              event.preventDefault();
              const next = historyIndex === null ? history.length - 1 : Math.max(0, historyIndex - 1);
              setHistoryIndex(next);
              setCommand(history[next]);
            }
            if (event.key === "ArrowDown" && historyIndex !== null) {
              event.preventDefault();
              const next = historyIndex + 1;
              if (next >= history.length) {
                setHistoryIndex(null);
                setCommand("");
              } else {
                setHistoryIndex(next);
                setCommand(history[next]);
              }
            }
          }}
          disabled={!projectId}
          aria-label="Terminal command"
        />
      </div>
    </>
  );
}
