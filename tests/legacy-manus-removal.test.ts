import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const root = process.cwd();
const read = (path: string) => readFileSync(resolve(root, path), "utf8");

describe("retired Manus workbench integration", () => {
  it("does not expose Manus navigation, panel, modal, or client script", () => {
    const html = read("workbench/index.html");
    const app = read("workbench/app.js");
    const readme = read("workbench/README.md");

    expect(html).not.toMatch(/data-view=["']manus["']/i);
    expect(html).not.toMatch(/data-pane=["']manus["']/i);
    expect(html).not.toMatch(/id=["']m-manus["']/i);
    expect(html).not.toMatch(/manus\.js/i);
    expect(app).not.toMatch(/renderMnPane|mnLoad|manus\.js|Manus panel/i);
    expect(readme).not.toMatch(/Manus-managed|manus\.js|manus_proxy|Manus integration/i);
  });

  it("removes the obsolete Manus client, proxy, and starter metadata", () => {
    expect(existsSync(resolve(root, "workbench/manus.js"))).toBe(false);
    expect(existsSync(resolve(root, "workbench/server/manus_proxy.py"))).toBe(false);
    expect(existsSync(resolve(root, ".manus-starter-init.json"))).toBe(false);
  });

  it("removes inactive Manus Forge scaffolding from the server and environment template", () => {
    const envExample = read(".env.example");
    const serverEnv = read("server/_core/env.ts");
    const systemRouter = read("server/_core/systemRouter.ts");

    expect(envExample).not.toMatch(/MANUS_|OWNER_OPEN_ID|BUILT_IN_FORGE_API/i);
    expect(serverEnv).not.toMatch(/forgeApiUrl|forgeApiKey|BUILT_IN_FORGE_API/i);
    expect(systemRouter).not.toMatch(/notifyOwner|notification/i);

    for (const path of [
      "server/_core/llm.ts",
      "server/_core/imageGeneration.ts",
      "server/_core/voiceTranscription.ts",
      "server/_core/dataApi.ts",
      "server/_core/heartbeat.ts",
      "server/_core/notification.ts",
      "server/_core/storageProxy.ts",
      "server/storage.ts",
    ]) {
      expect(existsSync(resolve(root, path)), path).toBe(false);
    }
  });
});
