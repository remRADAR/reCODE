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
 *   - Extensions (MV3): a full Chromium build (not the headless shell) is
 *     required. Unpacked MV3 extensions placed in RECODE_BROWSER_EXTENSIONS_DIR
 *     (default .data/browser-extensions) are validated (manifest_version 3,
 *     background.service_worker present) and loaded with --load-extension.
 *     `extensions.supported` is true only when a full Chromium binary is
 *     present; `extensions.loaded` reports the service workers actually seen
 *     over CDP. The headless shell cannot load extensions and says so.
 *   - Navigation is restricted to http/https/about:blank. file://, chrome://
 *     and javascript: URLs are refused.
 *   - The debugging port binds to 127.0.0.1 only.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import WebSocket from "ws";

const CDP_TIMEOUT_MS = 15_000;
const IDLE_SHUTDOWN_MS = 10 * 60 * 1000;
const MAX_TABS = 12;

/**
 * How long to wait for Chromium to print its DevTools endpoint. The first
 * launch on a cold machine (CI runner, fresh container) can take well over
 * 20s while fontconfig and crashpad caches are built, so the default is
 * generous and tunable. Bounded to keep a genuinely hung process from
 * blocking a request forever.
 */
const DEFAULT_START_TIMEOUT_MS = 60_000;
const MAX_START_TIMEOUT_MS = 120_000;

function startTimeoutMs(): number {
  const raw = Number(process.env.RECODE_BROWSER_START_TIMEOUT_MS);
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_START_TIMEOUT_MS;
  return Math.min(Math.floor(raw), MAX_START_TIMEOUT_MS);
}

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
  /** Basename only — never an absolute server filesystem path. */
  binary: string | null;
  profile: string;
  tabs: BrowserTabInfo[];
  extensions: {
    supported: boolean;
    manifestV3: boolean;
    detail: string;
    installed: PublicExtensionInfo[];
    loaded: LoadedExtension[];
    /** Errors Chromium reported while loading extensions (stderr), if any. */
    errors: string[];
  };
};

type CdpMessage = { id?: number; method?: string; params?: Record<string, unknown>; result?: any; error?: { message?: string } };

/** Full Chromium builds (can load extensions). Preferred over the headless shell. */
const FULL_CHROMIUM_BINARIES = [
  process.env.CHROMIUM_BIN,
  "/root/.cache/ms-playwright/chromium-1187/chrome-linux/chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
].filter(Boolean) as string[];

/** Headless shell builds (no extension support). */
const HEADLESS_SHELL_BINARIES = [
  "/root/.cache/ms-playwright/chromium_headless_shell-1187/chrome-linux/headless_shell",
  "/root/.cache/ms-playwright/chromium_headless_shell-1181/chrome-linux/headless_shell",
].filter(Boolean) as string[];

export function findFullChromiumBinary(): string | null {
  for (const candidate of FULL_CHROMIUM_BINARIES) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return null;
}

export function findChromiumBinary(): string | null {
  return findFullChromiumBinary() || HEADLESS_SHELL_BINARIES.find((c) => existsSync(c)) || null;
}

export function isFullChromium(binary: string | null): boolean {
  if (!binary) return false;
  return !/headless_shell/i.test(binary);
}

/* ------------------------------------------------------------------ */
/* MV3 extensions                                                      */
/* ------------------------------------------------------------------ */

export type InstalledExtension = {
  id: string;
  name: string;
  version: string;
  manifestVersion: number;
  path: string;
  valid: boolean;
  detail: string;
};

/**
 * Public shape of an installed extension. Absolute server filesystem paths
 * never leave the server: clients get the extension id and metadata only.
 */
export type PublicExtensionInfo = Omit<InstalledExtension, "path">;

export function toPublicExtension(ext: InstalledExtension): PublicExtensionInfo {
  const { path: _path, ...publicInfo } = ext;
  return publicInfo;
}

export type LoadedExtension = {
  id: string;
  url: string;
  title: string;
  type: string;
};

/** Validate an installed extension by name, confined to the extensions root. */
export function validateExtensionByName(name: string): { valid: boolean; detail: string; manifest?: any } {
  const safe = safeExtensionName(name);
  if (!safe) return { valid: false, detail: "Invalid extension name." };
  return validateExtensionDir(join(extensionsDir(), safe));
}

export function extensionsDir(): string {
  const dir = process.env.RECODE_BROWSER_EXTENSIONS_DIR || resolve(process.cwd(), ".data", "browser-extensions");
  mkdirSync(dir, { recursive: true });
  return dir;
}

function safeExtensionName(name: string): string {
  const cleaned = String(name || "").toLowerCase().replace(/[^a-z0-9_-]/g, "");
  return cleaned;
}

/** Validate an unpacked MV3 extension directory. */
export function validateExtensionDir(dir: string): { valid: boolean; detail: string; manifest?: any } {
  const manifestPath = join(dir, "manifest.json");
  if (!existsSync(manifestPath)) return { valid: false, detail: "manifest.json is missing." };
  let manifest: any;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch {
    return { valid: false, detail: "manifest.json is not valid JSON." };
  }
  if (manifest?.manifest_version !== 3) {
    return { valid: false, detail: `manifest_version must be 3 (found ${manifest?.manifest_version}).` };
  }
  if (!manifest?.name || !manifest?.version) {
    return { valid: false, detail: "manifest.json must declare name and version." };
  }
  const worker = manifest?.background?.service_worker;
  if (worker) {
    if (!existsSync(join(dir, String(worker)))) {
      return { valid: false, detail: `background.service_worker "${worker}" does not exist.` };
    }
  }
  return { valid: true, detail: "Valid MV3 manifest.", manifest };
}

export function listInstalledExtensions(): InstalledExtension[] {
  const root = extensionsDir();
  let entries: string[] = [];
  try {
    entries = readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
  return entries.map((name) => {
    const dir = join(root, name);
    const check = validateExtensionDir(dir);
    return {
      id: name,
      name: check.manifest?.name || name,
      version: check.manifest?.version || "",
      manifestVersion: Number(check.manifest?.manifest_version || 0),
      path: dir,
      valid: check.valid,
      detail: check.detail,
    };
  });
}

export type ExtensionUploadFile = { path: string; contentBase64: string };

export type InstallExtensionResult =
  | { ok: true; extension: InstalledExtension }
  | { ok: false; code: string; message: string };

const MAX_EXTENSION_FILES = 200;
const MAX_EXTENSION_BYTES = 20 * 1024 * 1024;

/** Reject absolute paths, traversal segments and backslashes. */
function safeRelativePath(raw: string): string | null {
  const value = String(raw ?? "").trim();
  if (!value || value.length > 300) return null;
  if (value.includes("\\") || value.includes("\0")) return null;
  if (value.startsWith("/") || /^[a-zA-Z]:/.test(value)) return null;
  const parts = value.split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) return null;
  return parts.join("/");
}

/**
 * Install an unpacked MV3 extension from an uploaded file set.
 *
 * Files are written to a staging directory inside the extensions root, the
 * manifest is validated, then the staging directory is renamed into place.
 * Nothing is written outside the extensions root and an existing extension
 * with the same name is never overwritten.
 */
export function installExtension(input: {
  files: ExtensionUploadFile[];
  name?: string;
}): InstallExtensionResult {
  const files = Array.isArray(input?.files) ? input.files : [];
  if (files.length === 0) return { ok: false, code: "INVALID_INPUT", message: "files is required." };
  if (files.length > MAX_EXTENSION_FILES) {
    return { ok: false, code: "TOO_MANY_FILES", message: `At most ${MAX_EXTENSION_FILES} files may be uploaded.` };
  }

  const decoded: { path: string; bytes: Buffer }[] = [];
  let total = 0;
  for (const file of files) {
    const rel = safeRelativePath(file?.path);
    if (!rel) return { ok: false, code: "INVALID_PATH", message: `Unsafe file path: ${String(file?.path ?? "")}` };
    if (typeof file?.contentBase64 !== "string") {
      return { ok: false, code: "INVALID_INPUT", message: `contentBase64 is required for ${rel}.` };
    }
    let bytes: Buffer;
    try {
      bytes = Buffer.from(file.contentBase64, "base64");
    } catch {
      return { ok: false, code: "INVALID_INPUT", message: `contentBase64 is not valid base64 for ${rel}.` };
    }
    total += bytes.length;
    if (total > MAX_EXTENSION_BYTES) {
      return { ok: false, code: "TOO_LARGE", message: "The extension exceeds the 20 MB upload limit." };
    }
    decoded.push({ path: rel, bytes });
  }

  const manifestFile = decoded.find((file) => file.path === "manifest.json");
  if (!manifestFile) {
    return { ok: false, code: "MISSING_MANIFEST", message: "manifest.json must be at the root of the extension." };
  }
  let manifest: any;
  try {
    manifest = JSON.parse(manifestFile.bytes.toString("utf8"));
  } catch {
    return { ok: false, code: "INVALID_MANIFEST", message: "manifest.json is not valid JSON." };
  }
  if (manifest?.manifest_version !== 3) {
    return {
      ok: false,
      code: "UNSUPPORTED_MANIFEST",
      message: `manifest_version must be 3 (found ${manifest?.manifest_version}).`,
    };
  }
  if (!manifest?.name || !manifest?.version) {
    return { ok: false, code: "INVALID_MANIFEST", message: "manifest.json must declare name and version." };
  }

  const root = extensionsDir();
  const requested = safeExtensionName(input.name || manifest.name || "extension") || "extension";
  let target = requested;
  if (existsSync(join(root, target))) {
    return { ok: false, code: "ALREADY_EXISTS", message: `An extension named "${target}" is already installed.` };
  }

  const staging = join(root, `.staging-${target}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  try {
    mkdirSync(staging, { recursive: true });
    for (const file of decoded) {
      const dest = join(staging, file.path);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, file.bytes);
    }
    const check = validateExtensionDir(staging);
    if (!check.valid) {
      rmSync(staging, { recursive: true, force: true });
      return { ok: false, code: "INVALID_EXTENSION", message: check.detail };
    }
    renameSync(staging, join(root, target));
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    return {
      ok: false,
      code: "INSTALL_FAILED",
      message: error instanceof Error ? error.message : "The extension could not be installed.",
    };
  }

  const installed = listInstalledExtensions().find((ext) => ext.id === target);
  if (!installed) {
    return { ok: false, code: "INSTALL_FAILED", message: "The extension was written but could not be read back." };
  }
  return { ok: true, extension: installed };
}

export function removeExtension(name: string): boolean {
  const safe = safeExtensionName(name);
  if (!safe) return false;
  const dir = join(extensionsDir(), safe);
  if (!existsSync(dir)) return false;
  rmSync(dir, { recursive: true, force: true });
  return true;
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
  private extensionErrors: string[] = [];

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
      // Keep first launch cheap and deterministic on CI runners and in
      // containers: no crash reporter, no crashpad, no breakpad handler.
      "--disable-crash-reporter",
      "--no-crashpad",
      "--disable-breakpad",
      "--window-size=1280,800",
      "about:blank",
    ];
    if (process.env.RECODE_BROWSER_NO_SANDBOX !== "false") args.unshift("--no-sandbox");

    // MV3 extensions: only a full Chromium build can load them.
    const full = isFullChromium(binary);
    const extensionDirs = full
      ? listInstalledExtensions()
          .filter((ext) => ext.valid)
          .map((ext) => ext.path)
      : [];
    if (extensionDirs.length > 0) {
      args.unshift(`--load-extension=${extensionDirs.join(",")}`);
      args.unshift(`--disable-extensions-except=${extensionDirs.join(",")}`);
      // Chromium only reports extension load failures (load_error_reporter) on
      // stderr when logging is enabled; without this the panel sees nothing.
      args.unshift("--enable-logging=stderr");
      args.unshift("--headless=new");
    } else if (full) {
      args.unshift("--headless=new");
    }

    const child = spawn(binary, args, { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, HOME: userDataDir } });
    this.child = child;
    this.extensionErrors = [];

    // Chromium reports extension load failures on stderr (e.g. "Failed to load
    // extension from: ..."). Keep those lines so the panel can show them.
    const captureExtensionError = (chunk: Buffer) => {
      for (const raw of chunk.toString().split(/\r?\n/)) {
        const line = raw.trim();
        if (!line) continue;
        if (/extension/i.test(line) && /(error|failed|invalid|unable|could not|denied)/i.test(line)) {
          if (!this.extensionErrors.includes(line)) this.extensionErrors.push(line.slice(0, 500));
          if (this.extensionErrors.length > 20) this.extensionErrors.shift();
        }
      }
    };
    child.stderr?.on("data", captureExtensionError);

    // Capture recent stderr so a startup failure can be diagnosed from the
    // error message instead of a bare timeout.
    let stderrTail = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString()).slice(-2000);
    });

    const wsUrl = await new Promise<string>((resolveUrl, rejectUrl) => {
      let buffer = "";
      const timer = setTimeout(() => {
        const tail = stderrTail.trim().split(/\r?\n/).slice(-5).join(" | ");
        rejectUrl(
          new Error(
            `Chromium did not expose a DevTools endpoint in ${startTimeoutMs()}ms.${tail ? ` Last stderr: ${tail}` : ""}`,
          ),
        );
      }, startTimeoutMs());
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

  /** Service workers / extension targets actually present in the running browser. */
  async listLoadedExtensions(): Promise<LoadedExtension[]> {
    if (!this.running) return [];
    try {
      const { targetInfos } = await this.cdp!.send("Target.getTargets");
      return (targetInfos || [])
        .filter((t: any) => typeof t.url === "string" && t.url.startsWith("chrome-extension://"))
        .map((t: any) => ({
          id: String(t.url).split("/")[2] || "",
          url: String(t.url),
          title: String(t.title || ""),
          type: String(t.type || ""),
        }));
    } catch {
      return [];
    }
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
    const full = isFullChromium(binary);
    const installed = listInstalledExtensions().map(toPublicExtension);
    const loaded = await this.listLoadedExtensions();
    const extensions = {
      supported: full,
      manifestV3: full,
      detail: full
        ? installed.length > 0
          ? `Full Chromium build; ${installed.filter((e) => e.valid).length} valid MV3 extension(s) installed, ${loaded.length} extension target(s) loaded.`
          : "Full Chromium build; no extensions installed. Drop unpacked MV3 extensions into the extensions directory."
        : "The headless Chromium shell cannot load extensions. Set CHROMIUM_BIN to a full Chromium/Chrome build to enable MV3 extensions.",
      installed,
      loaded,
      errors: this.extensionErrors.slice(),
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
        binary: basename(binary),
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
      binary: basename(binary),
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

/** Test helper: shut down and drop the singleton host so no process leaks. */
export async function resetBrowserHostForTests(): Promise<void> {
  if (singleton) await singleton.shutdown();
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
