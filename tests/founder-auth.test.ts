import { afterEach, beforeEach, describe, expect, it } from "vitest";
import express from "express";
import type { Server } from "node:http";
import { registerFounderAuthRoutes } from "../server/_core/founder-auth";

let server: Server | null = null;
let baseUrl = "";
const envKeys = ["RECODE_ACCESS_CODE", "RECODE_OWNER_ID"] as const;
const previousEnv = new Map<string, string | undefined>();

beforeEach(async () => {
  for (const key of envKeys) previousEnv.set(key, process.env[key]);
  const code = "test-access-code-0123456789-abcdefghijklmnopqrstuvwxyz";
  process.env.RECODE_ACCESS_CODE = code;
  process.env.RECODE_OWNER_ID = "test-founder";

  const app = express();
  app.use(express.json());
  registerFounderAuthRoutes(app);
  server = app.listen(0);
  await new Promise<void>((resolve) => server?.once("listening", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("missing test port");
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterEach(async () => {
  if (server) {
    await new Promise<void>((resolve, reject) => server?.close((error) => error ? reject(error) : resolve()));
    server = null;
  }
  for (const key of envKeys) {
    const value = previousEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  previousEnv.clear();
});

describe("reCODE founder authentication", () => {
  it("issues a private session only for the configured founder access code and revokes it on logout", async () => {
    const login = await fetch(`${baseUrl}/api/founder/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: "test-access-code-0123456789-abcdefghijklmnopqrstuvwxyz" }),
    });
    expect(login.status).toBe(200);
    const setCookie = login.headers.get("set-cookie");
    expect(setCookie).toContain("recode_founder_local=");
    expect(setCookie).toContain("HttpOnly");
    const cookie = setCookie!.split(";")[0];

    const me = await fetch(`${baseUrl}/api/founder/me`, { headers: { cookie } });
    expect(me.status).toBe(200);
    expect(await me.json()).toMatchObject({ success: true, data: { id: "founder:test-founder", role: "founder" } });

    const logout = await fetch(`${baseUrl}/api/founder/logout`, {
      method: "POST",
      headers: { cookie },
    });
    expect(logout.status).toBe(200);

    const afterLogout = await fetch(`${baseUrl}/api/founder/me`, { headers: { cookie } });
    expect(afterLogout.status).toBe(401);
  });

  it("rejects invalid codes and cross-origin login attempts", async () => {
    const invalid = await fetch(`${baseUrl}/api/founder/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: "not-the-founder-access-code" }),
    });
    expect(invalid.status).toBe(401);

    const crossOrigin = await fetch(`${baseUrl}/api/founder/login`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://attacker.example" },
      body: JSON.stringify({ code: "test-access-code-0123456789-abcdefghijklmnopqrstuvwxyz" }),
    });
    expect(crossOrigin.status).toBe(403);
  });

  it("fails closed when founder credentials are not configured", async () => {
    delete process.env.RECODE_ACCESS_CODE;
    const response = await fetch(`${baseUrl}/api/founder/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: "test-access-code-0123456789-abcdefghijklmnopqrstuvwxyz" }),
    });
    expect(response.status).toBe(503);
  });

  it("rejects a configured access code that does not meet the entropy-length floor", async () => {
    process.env.RECODE_ACCESS_CODE = "too-short";
    const response = await fetch(`${baseUrl}/api/founder/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: "too-short" }),
    });
    expect(response.status).toBe(503);
  });
});
