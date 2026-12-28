/**
 * Execution gateway — real, confined process execution for the workstation.
 *
 * This is NOT a shell. It parses a command line into argv, refuses shell
 * metacharacters, checks the binary against an allowlist, confines the working
 * directory to a registered project root, scrubs the environment, and runs
 * the process with execFile (no shell) under a hard timeout and output cap.
 *
 * Every result carries `executed: true` only when a real child process ran.
 * Refusals carry `executed: false` and an explicit reason.
 *
 * Deployment requirement: the host running this server must have the
 * toolchains it is expected to run (node, npm/pnpm, git, python3, ...).
 * Missing binaries are reported as `COMMAND_REFUSED` with the missing name,
 * never simulated.
 */
import { execFile } from "node:child_process";
import { existsSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import type { TerminalResult } from "../../packages/contracts/src/index";

const MAX_OUTPUT_BYTES = 64 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 120_000;

/** Binaries the gateway will run. Anything else is refused. */
export const ALLOWED_BINARIES = new Set([
  "node",
  "npm",
  "pnpm",
  "npx",
  "git",
  "python3",
  "ls",
  "cat",
  "pwd",
  "echo",
  "head",
  "tail",
  "wc",
  "grep",
  "find",
  "mkdir",
  "touch",
  "rm",
  "cp",
  "mv",
  "tsc",
  "vitest",
  "eslint",
  "prettier",
]);

/** Characters that imply shell interpretation. Refused outright. */
const SHELL_META = /[;&|`$<>(){}[\]\\!*?~]/;

export type ExecutionRoots = Record<string, string>;

export function loadExecutionRoots(env: NodeJS.ProcessEnv = process.env): ExecutionRoots {
  const raw = env.RECODE_EXECUTION_ROOTS;
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const roots: ExecutionRoots = {};
    for (const [id, value] of Object.entries(parsed)) {
      if (typeof value !== "string" || !isAbsolute(value)) continue;
      if (!existsSync(value) || !statSync(value).isDirectory()) continue;
      roots[id] = realpathSync(value);
    }
    return roots;
  } catch {
    return {};
  }
}

function isInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export function parseCommandLine(command: string): string[] | { error: string } {
  const trimmed = command.trim();
  if (!trimmed) return { error: "Empty command." };
  if (trimmed.length > 2000) return { error: "Command is too long." };
  if (SHELL_META.test(trimmed)) {
    return { error: "Shell metacharacters are not permitted. Run one command at a time." };
  }
  // Split on whitespace, honouring simple single/double quotes.
  const argv: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  for (const char of trimmed) {
    if (quote) {
      if (char === quote) quote = null;
      else current += char;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (/\s/.test(char)) {
      if (current) {
        argv.push(current);
        current = "";
      }
      continue;
    }
    current += char;
  }
  if (quote) return { error: "Unterminated quote." };
  if (current) argv.push(current);
  if (argv.length === 0) return { error: "Empty command." };
  return argv;
}

function truncate(text: string): { text: string; truncated: boolean } {
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes <= MAX_OUTPUT_BYTES) return { text, truncated: false };
  return { text: Buffer.from(text, "utf8").subarray(0, MAX_OUTPUT_BYTES).toString("utf8"), truncated: true };
}

export type RunOptions = {
  projectId: string;
  command: string;
  cwd?: string;
  roots?: ExecutionRoots;
  timeoutMs?: number;
};

export async function runConfinedCommand(options: RunOptions): Promise<TerminalResult> {
  const started = Date.now();
  const roots = options.roots ?? loadExecutionRoots();
  const root = roots[options.projectId];
  if (!root) {
    return {
      ok: false,
      exitCode: null,
      stdout: "",
      stderr: "",
      durationMs: 0,
      truncated: false,
      executed: false,
      refused: true,
      reason: "No execution root is registered for this project. Set RECODE_EXECUTION_ROOTS.",
    };
  }

  const parsed = parseCommandLine(options.command);
  if (!Array.isArray(parsed)) {
    return {
      ok: false,
      exitCode: null,
      stdout: "",
      stderr: "",
      durationMs: 0,
      truncated: false,
      executed: false,
      refused: true,
      reason: parsed.error,
    };
  }
  const [binary, ...args] = parsed;
  if (!ALLOWED_BINARIES.has(binary)) {
    return {
      ok: false,
      exitCode: null,
      stdout: "",
      stderr: "",
      durationMs: 0,
      truncated: false,
      executed: false,
      refused: true,
      reason: `Command "${binary}" is not on the execution allowlist.`,
    };
  }

  let cwd = root;
  if (options.cwd) {
    const candidate = resolve(root, options.cwd);
    if (!isInside(root, candidate)) {
      return {
        ok: false,
        exitCode: null,
        stdout: "",
        stderr: "",
        durationMs: 0,
        truncated: false,
        executed: false,
        refused: true,
        reason: "Working directory escapes the project root.",
      };
    }
    if (existsSync(candidate)) cwd = realpathSync(candidate);
  }

  const timeoutMs = Math.min(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS);

  return new Promise<TerminalResult>((resolvePromise) => {
    execFile(
      binary,
      args,
      {
        cwd,
        timeout: timeoutMs,
        maxBuffer: MAX_OUTPUT_BYTES * 2,
        shell: false,
        env: {
          PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
          HOME: cwd,
          LANG: "C.UTF-8",
          CI: "1",
          NO_COLOR: "1",
        } as unknown as NodeJS.ProcessEnv,
      },
      (error: Error | null, stdout: string, stderr: string) => {
        const out = truncate(String(stdout ?? ""));
        const err = truncate(String(stderr ?? ""));
        const exitCode =
          error && typeof (error as NodeJS.ErrnoException & { code?: unknown }).code === "number"
            ? ((error as unknown as { code: number }).code)
            : error
              ? null
              : 0;
        const missing = error && (error as NodeJS.ErrnoException).code === "ENOENT";
        resolvePromise({
          ok: !error,
          exitCode,
          stdout: out.text,
          stderr: missing ? `Binary "${binary}" is not installed on this host.` : err.text,
          durationMs: Date.now() - started,
          truncated: out.truncated || err.truncated,
          executed: !missing,
          refused: missing ? true : undefined,
          reason: missing ? `Binary "${binary}" is not installed on this host.` : undefined,
        });
      },
    );
  });
}
