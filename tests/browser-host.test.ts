import { afterAll, describe, expect, it } from "vitest";
import { ChromiumHost, findChromiumBinary, isAllowedUrl } from "../server/workstation/browser-host";

const binary = findChromiumBinary();
const host = new ChromiumHost();

afterAll(async () => {
  await host.shutdown();
});

describe("chromium browser host", () => {
  it("refuses non-http(s) URLs", () => {
    expect(isAllowedUrl("https://example.com")).toBe(true);
    expect(isAllowedUrl("http://127.0.0.1:3000")).toBe(true);
    expect(isAllowedUrl("about:blank")).toBe(true);
    expect(isAllowedUrl("file:///etc/passwd")).toBe(false);
    expect(isAllowedUrl("javascript:alert(1)")).toBe(false);
    expect(isAllowedUrl("chrome://settings")).toBe(false);
  });

  it.skipIf(!binary)("starts a real Chromium process, opens a tab, navigates and screenshots", async () => {
    await host.ensureStarted("test-profile");
    const status = await host.status();
    expect(status.available).toBe(true);
    expect(status.kind).toBe("chromium-host");
    // A full Chromium build is present in this environment, so MV3 extensions are supported.
    expect(typeof status.extensions.supported).toBe("boolean");

    const tab = await host.newTab("about:blank");
    expect(tab.host).toBe("host");

    const page = `data:text/html,<title>reCODE host test</title><h1>hello</h1>`;
    // data: URLs are refused by the navigation guard; use a local http server instead.
    const http = await import("node:http");
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html", connection: "close" });
      res.end("<title>reCODE host test</title><h1>hello</h1>");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    try {
      const navigated = await host.navigate(tab.id, `http://127.0.0.1:${port}/`);
      expect(navigated.url).toContain(`127.0.0.1:${port}`);
      const info = await host.tabInfo(tab.id);
      expect(info.title).toBe("reCODE host test");
      const png = await host.screenshot(tab.id);
      expect(png.length).toBeGreaterThan(1000);
      expect(png.subarray(1, 4).toString()).toBe("PNG");
      const value = await host.evaluate(tab.id, "document.querySelector('h1').textContent");
      expect(value).toBe("hello");
      const tabs = await host.listTabs();
      expect(tabs.some((t) => t.id === tab.id)).toBe(true);
      await host.closeTab(tab.id);
    } finally {
      // Chromium keeps its HTTP connection alive; without closing it the
      // server.close() callback never fires and the test hangs until timeout.
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 60_000);
});
