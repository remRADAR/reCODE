import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ChromiumHost,
  findFullChromiumBinary,
  isFullChromium,
  installExtension,
  listInstalledExtensions,
  validateExtensionDir,
} from "../server/workstation/browser-host";

const fullBinary = findFullChromiumBinary();
const host = new ChromiumHost();
let root = "";
let extDir = "";

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "recode-ext-"));
  extDir = join(root, "extensions");
  mkdirSync(extDir, { recursive: true });
  process.env.RECODE_BROWSER_EXTENSIONS_DIR = extDir;
  process.env.RECODE_BROWSER_PROFILES_DIR = join(root, "profiles");
});

afterAll(async () => {
  await host.shutdown();
  delete process.env.RECODE_BROWSER_EXTENSIONS_DIR;
  delete process.env.RECODE_BROWSER_PROFILES_DIR;
  rmSync(root, { recursive: true, force: true });
});

function writeExtension(name: string, manifest: unknown, worker?: string) {
  const dir = join(extDir, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest));
  if (worker) writeFileSync(join(dir, worker), "chrome.runtime.onInstalled.addListener(() => {});");
  return dir;
}

describe("MV3 extension validation", () => {
  it("accepts a valid MV3 manifest with a service worker", () => {
    const dir = writeExtension(
      "valid-ext",
      {
        manifest_version: 3,
        name: "reCODE Test Extension",
        version: "1.0.0",
        background: { service_worker: "sw.js" },
        permissions: ["storage"],
      },
      "sw.js",
    );
    const check = validateExtensionDir(dir);
    expect(check.valid).toBe(true);
    expect(check.manifest.name).toBe("reCODE Test Extension");
  });

  it("rejects MV2 manifests and missing service workers", () => {
    const mv2 = writeExtension("mv2-ext", { manifest_version: 2, name: "old", version: "1.0.0" });
    expect(validateExtensionDir(mv2).valid).toBe(false);
    expect(validateExtensionDir(mv2).detail).toContain("manifest_version must be 3");

    const missingWorker = writeExtension(
      "missing-sw",
      { manifest_version: 3, name: "broken", version: "1.0.0", background: { service_worker: "nope.js" } },
    );
    expect(validateExtensionDir(missingWorker).valid).toBe(false);
    expect(validateExtensionDir(missingWorker).detail).toContain("does not exist");
  });

  it("lists installed extensions with validity", () => {
    const installed = listInstalledExtensions();
    const valid = installed.find((e) => e.id === "valid-ext");
    expect(valid?.valid).toBe(true);
    expect(valid?.manifestVersion).toBe(3);
    expect(installed.find((e) => e.id === "mv2-ext")?.valid).toBe(false);
  });

  it("detects whether the binary is a full Chromium build", () => {
    expect(isFullChromium("/usr/bin/chromium")).toBe(true);
    expect(isFullChromium("/x/chrome-linux/headless_shell")).toBe(false);
    expect(isFullChromium(null)).toBe(false);
  });
});

describe("MV3 extension install from an uploaded file set", () => {
  const b64 = (value: string) => Buffer.from(value, "utf8").toString("base64");
  const manifest = JSON.stringify({
    manifest_version: 3,
    name: "Uploaded Extension",
    version: "1.0.0",
    background: { service_worker: "sw.js" },
  });

  it("installs a valid unpacked MV3 extension", () => {
    const result = installExtension({
      name: "uploaded-ext",
      files: [
        { path: "manifest.json", contentBase64: b64(manifest) },
        { path: "sw.js", contentBase64: b64("chrome.runtime.onInstalled.addListener(() => {});") },
        { path: "icons/icon.png", contentBase64: b64("not-a-real-png") },
      ],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.extension.id).toBe("uploaded-ext");
    expect(result.extension.valid).toBe(true);
    expect(result.extension.manifestVersion).toBe(3);
    expect(listInstalledExtensions().some((e) => e.id === "uploaded-ext")).toBe(true);
  });

  it("rejects path traversal and absolute paths", () => {
    for (const bad of ["../escape.js", "/etc/passwd", "a/../../b.js", "a\\b.js"]) {
      const result = installExtension({
        name: "bad-path",
        files: [
          { path: "manifest.json", contentBase64: b64(manifest) },
          { path: bad, contentBase64: b64("x") },
        ],
      });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe("INVALID_PATH");
    }
    expect(listInstalledExtensions().some((e) => e.id === "bad-path")).toBe(false);
  });

  it("rejects a non-MV3 manifest and a missing manifest", () => {
    const mv2 = installExtension({
      name: "mv2-upload",
      files: [
        {
          path: "manifest.json",
          contentBase64: b64(JSON.stringify({ manifest_version: 2, name: "Old", version: "1.0.0" })),
        },
      ],
    });
    expect(mv2.ok).toBe(false);
    if (!mv2.ok) expect(mv2.code).toBe("UNSUPPORTED_MANIFEST");

    const missing = installExtension({
      name: "no-manifest",
      files: [{ path: "sw.js", contentBase64: b64("x") }],
    });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.code).toBe("MISSING_MANIFEST");
  });

  it("refuses to overwrite an already installed extension", () => {
    const again = installExtension({
      name: "uploaded-ext",
      files: [
        { path: "manifest.json", contentBase64: b64(manifest) },
        { path: "sw.js", contentBase64: b64("x") },
      ],
    });
    expect(again.ok).toBe(false);
    if (!again.ok) expect(again.code).toBe("ALREADY_EXISTS");
  });
});

describe("MV3 extension loading in the Chromium host", () => {
  it.skipIf(!fullBinary)(
    "loads an unpacked MV3 extension and reports its service worker over CDP",
    async () => {
      await host.ensureStarted("ext-profile");
      const status = await host.status();
      expect(status.extensions.supported).toBe(true);
      expect(status.extensions.manifestV3).toBe(true);
      expect(status.extensions.installed.some((e) => e.id === "valid-ext" && e.valid)).toBe(true);
      expect(Array.isArray(status.extensions.errors)).toBe(true);

      // The extension's service worker target appears in the browser.
      let loaded = await host.listLoadedExtensions();
      for (let i = 0; i < 20 && loaded.length === 0; i++) {
        await new Promise((r) => setTimeout(r, 250));
        loaded = await host.listLoadedExtensions();
      }
      expect(loaded.length).toBeGreaterThan(0);
      expect(loaded.some((e) => e.url.startsWith("chrome-extension://"))).toBe(true);
      expect(loaded.some((e) => e.type === "service_worker")).toBe(true);
    },
    60_000,
  );
});
