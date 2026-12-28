/**
 * Chromium browser host — a real Chromium process driven over the DevTools
 * Protocol (CDP).
 *
 * This is not a webview. The host spawns an actual Chromium binary
 * (`headless_shell` or `chrome`/`chromium`) with a per-profile user-data
 * directory and a loopback-only remote debugging port, then talks CDP over a
 * WebSocket to create tabs, navigate, read titles/URLs, go back/forward and
 * capture screenshots.
 *
 * Honest boundaries:
 *   - The binary is discovered from CHROMIUM_BIN, then common install paths.
 *     If none exists the host reports `available: false` with the reason; it
 *     never fakes a browser.
 *   - Extensions (MV3) are NOT supported by the headless shell binary and are
 *     not claimed. `extensions.supported` is false unless a full Chromium
 *     build with `--load-extension` is configured AND verified.
 *   - Navigation is restricted to http/https/about:blank. file://, chrome://
 *     and javascript: URLs are refused.
 *   - The debugging port binds to 127.0.0.1 only.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import WebSocket from "ws";

const CDP_TIMEOUT_MS = 15_000;
const IDLE_SHUTDOWN_MS = 10 * 60 * 1000;
const MAX_TABS = 12;

export type BrowserTabInfo = {
  id: string;
  url: string;
  title: string;
  loading: boolean;
  host: "host";
};

export type BrowserHostState = {
  available: boolean;
  kind: "chromium-host" | "none";
  detail: string;
  version: string | null;
  binary: string | null;
  profile: string;
  tabs: BrowserTabInfo[];
  extensions: { supported: boolean; manifestV3: boolean; detail: string };
};

type CdpMessage = { id?: number; method?: string; params?: Record<string, unknown>; result?: any; error?: { message?: string } };

const CANDIDATE_BINARIES = [
  process.env.CHROMIUM_BIN,
  "/root/.cache/ms-playwright/chromium_headless_shell-1181/chrome-linux/headless_shell",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
].filter(Boolean) as string[];

export function findChromiumBinary(): string | null {
  for (const candidate of CANDIDATE_BINARIES) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return null;
}

function profilesDir(): string {
  const dir = process.env.RECODE_BROWSER_PROFILES_DIR || resolve(process.cwd(), ".data", "browser-profiles");
  mkdirSync(dir, { recursive: true });
  return dir;
}

function safeProfileName(name: string): string {
  const cleaned = String(name || "default").toLowerCase().replace(/[^a-z0-9_-]/g, "");
  return cleaned || "default";
}

export function listProfiles(): string[] {
  try {
    return readdirSync(profilesDir(), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

export function isAllowedUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return url.protocol === "http:" || url.protocol === "https:" || raw === "about:blank";
  } catch {
    return false;
  }
}

class CdpConnection {
  private socket: WebSocket;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private listeners = new Map<string, Set<(params: any) => void>>();
  private closed = false;

  constructor(url: string) {
    this.socket = new WebSocket(url, { perMessageDeflate: false, maxPayload: 64 * 1024 * 1024 });
    this.socket.on("message", (data: WebSocket.RawData) => {
      let message: CdpMessage;
      try {
        message = JSON.parse(String(data));
      } catch {
        return;
      }
      if (typeof message.id === "number") {
        const entry = this.pending.get(message.id);
        if (!entry) return;
        this.pending.delete(message.id);
        if (message.error) entry.reject(new Error(message.error.message || "CDP error"));
        else entry.resolve(message.result);
        return;
      }
      if (message.method) {
        const set = this.listeners.get(message.method);
        if (set) set.forEach((fn) => fn(message.params));
      }
    });
    this.socket.on("close", () => {
      this.closed = true;
      for (const entry of this.pending.values()) entry.reject(new Error("CDP connection closed"));
      this.pending.clear();
    });
    this.socket.on("error", () => {
      /* surfaced through close / send failures */
    });
  }

  ready(): Promise<void> {
    if (this.socket.readyState === WebSocket.OPEN) return Promise.resolve();
    return new Promise((resolveReady, rejectReady) => {
      const timer = setTimeout(() => rejectReady(new Error("CDP connect timeout")), CDP_TIMEOUT_MS);
      this.socket.once("open", () => {
        clearTimeout(timer);
        resolveReady();
      });
      this.socket.once("error", (error: Error) => {
        clearTimeout(timer);
        rejectReady(error instanceof Error ? error : new Error("CDP connect failed"));
      });
    });
  }

  send(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<any> {
    if (this.closed) return Promise.reject(new Error("CDP connection closed"));
    const id = this.nextId++;
    const payload: Record<string, unknown> = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolveSend, rejectSend) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectSend(new Error(`CDP ${method} timed out`));
      }, CDP_TIMEOUT_MS);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolveSend(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          rejectSend(error);
        },
      });
      this.socket.send(JSON.stringify(payload), (error?: Error) => {
        if (error) {
          clearTimeout(timer);
          this.pending.delete(id);
          rejectSend(error);
        }
      });
    });
  }

  on(method: string, handler: (params: any) => void) {
    if (!this.listeners.has(method)) this.listeners.set(method, new Set());
    this.listeners.get(method)!.add(handler);
  }

  close() {
    this.closed = true;
    try {
      this.socket.close();
    } catch {
      /* ignore */
    }
  }
}

type TabRecord = {
  targetId: string;
  sessionId: string;
  url: string;
  title: string;
  loading: boolean;
};

export class ChromiumHost {
  private child: ChildProcess | null = null;
  private cdp: CdpConnection | null = null;
  private browserWsUrl: string | null = null;
  private tabs = new Map<string, TabRecord>();
  private profile = "default";
  private version: string | null = null;
  private binary: string | null = null;
  private starting: Promise<void> | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private lastError: string | null = null;

  get running(): boolean {
    return Boolean(this.child && this.cdp && this.browserWsUrl);
  }

  private touch() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      void this.shutdown();
    }, IDLE_SHUTDOWN_MS);
    this.idleTimer.unref?.();
  }

  async ensureStarted(profile?: string): Promise<void> {
    const wanted = safeProfileName(profile || this.profile);
    if (this.running && wanted === this.profile) {
      this.touch();
      return;
    }
    if (this.running && wanted !== this.profile) {
      await this.shutdown();
    }
    if (this.starting) return this.starting;
    this.starting = this.start(wanted).finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  private async start(profile: string): Promise<void> {
    const binary = findChromiumBinary();
    if (!binary) {
      this.lastError = "No Chromium binary found. Set CHROMIUM_BIN to a Chromium/Chrome executable.";
      throw new Error(this.lastError);
    }
    this.binary = binary;
    this.profile = profile;
    const userDataDir = join(profilesDir(), profile);
    mkdirSync(userDataDir, { recursive: true });

    const args = [
      "--remote-debugging-port=0",
      "--remote-debugging-address=127.0.0.1",
      `--user-data-dir=${userDataDir}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-networking",
      "--disable-sync",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--window-size=1280,800",
      "about:blank",
    ];
    if (process.env.RECODE_BROWSER_NO_SANDBOX !== "false") args.unshift("--no-sandbox");

    const child = spawn(binary, args, { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, HOME: userDataDir } });
    this.child = child;

    const wsUrl = await new Promise<string>((resolveUrl, rejectUrl) => {
      let buffer = "";
      const timer = setTimeout(() => rejectUrl(new Error("Chromium did not expose a DevTools endpoint in time.")), 20_000);
      const onData = (chunk: Buffer) => {
        buffer += chunk.toString();
        const match = /DevTools listening on (ws:\/\/[^\s]+)/.exec(buffer);
        if (match) {
          clearTimeout(timer);
          resolveUrl(match[1]);
        }
      };
      child.stderr?.on("data", onData);
      child.stdout?.on("data", onData);
      child.once("exit", (code) => {
        clearTimeout(timer);
        rejectUrl(new Error(`Chromium exited before the DevTools endpoint was ready (code ${code}).`));
      });
      child.once("error", (error) => {
        clearTimeout(timer);
        rejectUrl(error);
      });
    }).catch((error) => {
      this.lastError = error instanceof Error ? error.message : String(error);
      try {
        child.kill("SIGKILL");
      } catch {
        /* ignore */
      }
      this.child = null;
      throw error;
    });

    this.browserWsUrl = wsUrl;
    const cdp = new CdpConnection(wsUrl);
    await cdp.ready();
    this.cdp = cdp;

    try {
      const version = await cdp.send("Browser.getVersion");
      this.version = String(version?.product || "").replace(/^HeadlessChrome\//, "Chromium ");
    } catch {
      this.version = null;
    }

    cdp.on("Target.targetDestroyed", (params: { targetId?: string }) => {
      if (params?.targetId) this.tabs.delete(params.targetId);
    });
    cdp.on("Target.targetInfoChanged", (params: { targetInfo?: { targetId?: string; url?: string; title?: string } }) => {
      const info = params?.targetInfo;
      if (!info?.targetId) return;
      const tab = this.tabs.get(info.targetId);
      if (!tab) return;
      if (typeof info.url === "string") tab.url = info.url;
      if (typeof info.title === "string") tab.title = info.title;
    });

    child.once("exit", () => {
      this.child = null;
      this.cdp?.close();
      this.cdp = null;
      this.browserWsUrl = null;
      this.tabs.clear();
    });

    this.lastError = null;
    this.touch();
  }

  private async attach(targetId: string): Promise<TabRecord> {
    const existing = this.tabs.get(targetId);
    if (existing) return existing;
    const cdp = this.cdp!;
    const attached = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
    const sessionId = String(attached.sessionId);
    const tab: TabRecord = { targetId, sessionId, url: "about:blank", title: "", loading: false };
    this.tabs.set(targetId, tab);
    cdp.on("Page.frameNavigated", (params: any) => {
      if (params?.sessionId && params.sessionId !== sessionId) return;
    });
    await cdp.send("Page.enable", {}, sessionId).catch(() => undefined);
    await cdp.send("Runtime.enable", {}, sessionId).catch(() => undefined);
    return tab;
  }

  async listTabs(): Promise<BrowserTabInfo[]> {
    if (!this.running) return [];
    const cdp = this.cdp!;
    const { targetInfos } = await cdp.send("Target.getTargets");
    const pages = (targetInfos || []).filter((t: any) => t.type === "page");
    const result: BrowserTabInfo[] = [];
    for (const info of pages) {
      const tab = this.tabs.get(info.targetId);
      result.push({
        id: info.targetId,
        url: info.url || tab?.url || "about:blank",
        title: info.title || tab?.title || "",
        loading: tab?.loading ?? false,
        host: "host",
      });
    }
    return result;
  }

  async newTab(url = "about:blank"): Promise<BrowserTabInfo> {
    await this.ensureStarted();
    if (!isAllowedUrl(url)) throw new Error("Only http, https and about:blank URLs are allowed.");
    const cdp = this.cdp!;
    const current = await this.listTabs();
    if (current.length >= MAX_TABS) throw new Error(`Tab limit reached (${MAX_TABS}).`);
    const created = await cdp.send("Target.createTarget", { url: "about:blank" });
    const targetId = String(created.targetId);
    const tab = await this.attach(targetId);
    if (url !== "about:blank") await this.navigate(targetId, url);
    return { id: targetId, url: tab.url, title: tab.title, loading: false, host: "host" };
  }

  async closeTab(targetId: string): Promise<void> {
    if (!this.running) return;
    await this.cdp!.send("Target.closeTarget", { targetId });
    this.tabs.delete(targetId);
  }

  async navigate(targetId: string, url: string): Promise<BrowserTabInfo> {
    await this.ensureStarted();
    if (!isAllowedUrl(url)) throw new Error("Only http, https and about:blank URLs are allowed.");
    const cdp = this.cdp!;
    const tab = await this.attach(targetId);
    tab.loading = true;
    try {
      await cdp.send("Page.navigate", { url }, tab.sessionId);
    } finally {
      tab.loading = false;
    }
    tab.url = url;
    await new Promise((r) => setTimeout(r, 250));
    const info = await this.tabInfo(targetId);
    return info;
  }

  async tabInfo(targetId: string): Promise<BrowserTabInfo> {
    const cdp = this.cdp!;
    const tab = await this.attach(targetId);
    let title = tab.title;
    let url = tab.url;
    try {
      const evaluated = await cdp.send(
        "Runtime.evaluate",
        { expression: "JSON.stringify({title: document.title, url: location.href})", returnByValue: true },
        tab.sessionId,
      );
      const parsed = JSON.parse(String(evaluated?.result?.value || "{}"));
      if (parsed.title) title = parsed.title;
      if (parsed.url) url = parsed.url;
    } catch {
      /* keep last known */
    }
    tab.title = title;
    tab.url = url;
    return { id: targetId, url, title, loading: tab.loading, host: "host" };
  }

  async history(targetId: string, delta: number): Promise<BrowserTabInfo> {
    const cdp = this.cdp!;
    const tab = await this.attach(targetId);
    const history = await cdp.send("Page.getNavigationHistory", {}, tab.sessionId);
    const index = Number(history?.currentIndex ?? 0);
    const entries = history?.entries || [];
    const next = index + delta;
    if (next < 0 || next >= entries.length) return this.tabInfo(targetId);
    await cdp.send("Page.navigateToHistoryEntry", { entryId: entries[next].id }, tab.sessionId);
    await new Promise((r) => setTimeout(r, 250));
    return this.tabInfo(targetId);
  }

  async screenshot(targetId: string): Promise<Buffer> {
    const cdp = this.cdp!;
    const tab = await this.attach(targetId);
    const shot = await cdp.send("Page.captureScreenshot", { format: "png" }, tab.sessionId);
    return Buffer.from(String(shot?.data || ""), "base64");
  }

  async evaluate(targetId: string, expression: string): Promise<unknown> {
    const cdp = this.cdp!;
    const tab = await this.attach(targetId);
    const result = await cdp.send(
      "Runtime.evaluate",
      { expression, returnByValue: true, awaitPromise: true },
      tab.sessionId,
    );
    if (result?.exceptionDetails) {
      throw new Error(result.exceptionDetails.text || "Evaluation failed in the page.");
    }
    return result?.result?.value ?? null;
  }

  async shutdown(): Promise<void> {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    const child = this.child;
    this.cdp?.close();
    this.cdp = null;
    this.browserWsUrl = null;
    this.tabs.clear();
    this.child = null;
    if (child && !child.killed) {
      try {
        child.kill("SIGTERM");
        await new Promise((r) => setTimeout(r, 300));
        if (!child.killed) child.kill("SIGKILL");
      } catch {
        /* ignore */
      }
    }
  }

  async status(): Promise<BrowserHostState> {
    const binary = findChromiumBinary();
    const extensions = {
      supported: false,
      manifestV3: false,
      detail:
        "The headless Chromium shell does not load extensions. MV3 extension support is not implemented and not claimed.",
    };
    if (!binary) {
      return {
        available: false,
        kind: "none",
        detail: this.lastError || "No Chromium binary found. Set CHROMIUM_BIN to a Chromium/Chrome executable.",
        version: null,
        binary: null,
        profile: this.profile,
        tabs: [],
        extensions,
      };
    }
    if (!this.running) {
      return {
        available: true,
        kind: "chromium-host",
        detail: "Chromium binary found; the host process starts on first use.",
        version: null,
        binary,
        profile: this.profile,
        tabs: [],
        extensions,
      };
    }
    return {
      available: true,
      kind: "chromium-host",
      detail: `Chromium host process running (pid ${this.child?.pid ?? "?"}), profile "${this.profile}".`,
      version: this.version,
      binary,
      profile: this.profile,
      tabs: await this.listTabs(),
      extensions,
    };
  }
}

let singleton: ChromiumHost | null = null;

export function browserHost(): ChromiumHost {
  if (!singleton) singleton = new ChromiumHost();
  return singleton;
}

export function resetBrowserHostForTests() {
  singleton = null;
}

export function removeProfile(name: string): boolean {
  const safe = safeProfileName(name);
  if (safe === "default") return false;
  const dir = join(profilesDir(), safe);
  if (!existsSync(dir)) return false;
  rmSync(dir, { recursive: true, force: true });
  return true;
}
