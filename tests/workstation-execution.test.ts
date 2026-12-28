import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseCommandLine, runConfinedCommand } from "../server/workstation/execution-gateway";

function makeRoot() {
  const dir = mkdtempSync(join(tmpdir(), "recode-exec-"));
  writeFileSync(join(dir, "hello.txt"), "hello\n");
  return dir;
}

describe("execution gateway", () => {
  it("refuses shell metacharacters", () => {
    for (const command of ["ls; rm -rf /", "cat a | grep b", "echo $(whoami)", "ls && pwd", "cat `id`"]) {
      const parsed = parseCommandLine(command);
      expect(Array.isArray(parsed)).toBe(false);
    }
  });

  it("refuses binaries outside the allowlist", async () => {
    const root = makeRoot();
    const result = await runConfinedCommand({
      projectId: "demo",
      command: "curl http://example.com",
      roots: { demo: root },
    });
    expect(result.executed).toBe(false);
    expect(result.refused).toBe(true);
    expect(result.reason).toContain("allowlist");
  });

  it("refuses a working directory that escapes the project root", async () => {
    const root = makeRoot();
    const result = await runConfinedCommand({
      projectId: "demo",
      command: "ls",
      cwd: "../../etc",
      roots: { demo: root },
    });
    expect(result.executed).toBe(false);
    expect(result.refused).toBe(true);
  });

  it("refuses when no root is registered", async () => {
    const result = await runConfinedCommand({ projectId: "missing", command: "ls", roots: {} });
    expect(result.executed).toBe(false);
    expect(result.refused).toBe(true);
  });

  it("runs an allowlisted command for real and returns its output", async () => {
    const root = makeRoot();
    const result = await runConfinedCommand({
      projectId: "demo",
      command: "cat hello.txt",
      roots: { demo: root },
    });
    expect(result.executed).toBe(true);
    expect(result.ok).toBe(true);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("hello");
  });

  it("reports a non-zero exit code without pretending success", async () => {
    const root = makeRoot();
    const result = await runConfinedCommand({
      projectId: "demo",
      command: "cat does-not-exist.txt",
      roots: { demo: root },
    });
    expect(result.executed).toBe(true);
    expect(result.ok).toBe(false);
    expect(result.exitCode).not.toBe(0);
  });
});
