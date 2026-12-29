import { createHash, hkdfSync, randomUUID, timingSafeEqual } from "node:crypto";
import type { Express, Request, Response } from "express";
import { parse as parseCookieHeader } from "cookie";
import { SignJWT, jwtVerify } from "jose";

const SESSION_SECONDS = 8 * 60 * 60;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const MAX_LOGIN_FAILURES = 5;
const founderId = () => process.env.RECODE_OWNER_ID || "remradar-founder";
const attempts = new Map<string, { failures: number; resetAt: number }>();
const revokedSessions = new Map<string, number>();

function configuredAccessCode(): string | null {
  const code = process.env.RECODE_ACCESS_CODE ?? "";
  return code.length >= 32 && code.length <= 1024 ? code : null;
}

function sessionSecret(): Uint8Array | null {
  const code = configuredAccessCode();
  if (!code) return null;
  return new Uint8Array(hkdfSync("sha256", Buffer.from(code), Buffer.from("reCODE-founder-auth-v1"), Buffer.from("reCODE-session-signing"), 32));
}

function accessCodeMatches(candidate: string): boolean {
  const configured = configuredAccessCode();
  if (!configured || !candidate || candidate.length > 1024) return false;
  const expected = createHash("sha256").update(configured).digest();
  const actual = createHash("sha256").update(candidate).digest();
  return timingSafeEqual(actual, expected);
}

function isSecure(req: Request): boolean {
  return req.secure || req.headers["x-forwarded-proto"] === "https";
}
function cookieName(req: Request): string {
  return isSecure(req) ? "__Host-recode_founder" : "recode_founder_local";
}
function cookieOptions(req: Request) {
  return { httpOnly: true, secure: isSecure(req), sameSite: "strict" as const, path: "/", maxAge: SESSION_SECONDS * 1000 };
}
function requestOriginIsSame(req: Request): boolean {
  const origin = req.get("origin");
  if (!origin) return true;
  try { return new URL(origin).host === req.get("host"); } catch { return false; }
}
function allowAttempt(ip: string): boolean {
  const now = Date.now();
  const current = attempts.get(ip);
  if (!current || current.resetAt <= now) {
    attempts.set(ip, { failures: 0, resetAt: now + LOGIN_WINDOW_MS });
    return true;
  }
  return current.failures < MAX_LOGIN_FAILURES;
}
function recordFailure(ip: string): void {
  const now = Date.now();
  const current = attempts.get(ip);
  if (!current || current.resetAt <= now) attempts.set(ip, { failures: 1, resetAt: now + LOGIN_WINDOW_MS });
  else current.failures += 1;
  if (attempts.size > 10_000) for (const [key, value] of attempts) if (value.resetAt <= now) attempts.delete(key);
}
function sessionFromRequest(req: Request): string | undefined {
  const header = req.headers.cookie;
  return header ? parseCookieHeader(header)[cookieName(req)] : undefined;
}

export async function founderPrincipal(req: Request): Promise<{ id: string } | null> {
  const secret = sessionSecret();
  const token = sessionFromRequest(req);
  if (!secret || !token) return null;
  try {
    const { payload } = await jwtVerify(token, secret, { algorithms: ["HS256"], issuer: "recode", audience: "recode-workstation" });
    if (payload.sub !== founderId() || payload.role !== "founder" || typeof payload.jti !== "string") return null;
    const revokedUntil = revokedSessions.get(payload.jti);
    if (revokedUntil && revokedUntil > Date.now()) return null;
    return { id: `founder:${founderId()}` };
  } catch { return null; }
}

export function registerFounderAuthRoutes(app: Express): void {
  app.post("/api/founder/login", async (req: Request, res: Response) => {
    const ip = req.ip || "unknown";
    if (!requestOriginIsSame(req)) {
      res.status(403).json({ success: false, error: { code: "ORIGIN_REJECTED" } });
      return;
    }
    if (!allowAttempt(ip)) {
      res.status(429).json({ success: false, error: { code: "LOGIN_RATE_LIMITED", message: "Too many login attempts. Try again later." } });
      return;
    }
    const code = typeof req.body?.code === "string" ? req.body.code : "";
    const secret = sessionSecret();
    if (!secret) {
      res.status(503).json({ success: false, error: { code: "FOUNDER_AUTH_NOT_CONFIGURED", message: "Founder access code is not configured on the server." } });
      return;
    }
    try {
      if (!accessCodeMatches(code)) {
        recordFailure(ip);
        res.status(401).json({ success: false, error: { code: "INVALID_ACCESS_CODE", message: "Access code is incorrect." } });
        return;
      }
      attempts.delete(ip);
      const token = await new SignJWT({ role: "founder" })
        .setJti(randomUUID()).setProtectedHeader({ alg: "HS256", typ: "JWT" })
        .setSubject(founderId()).setIssuer("recode").setAudience("recode-workstation")
        .setIssuedAt().setExpirationTime(`${SESSION_SECONDS}s`).sign(secret);
      res.cookie(cookieName(req), token, cookieOptions(req));
      res.json({ success: true, data: { id: founderId(), role: "founder" } });
    } catch {
      res.status(500).json({ success: false, error: { code: "AUTH_FAILURE" } });
    }
  });

  app.get("/api/founder/me", async (req, res) => {
    const principal = await founderPrincipal(req);
    if (!principal) { res.status(401).json({ success: false, error: { code: "UNAUTHENTICATED" } }); return; }
    res.json({ success: true, data: { id: principal.id, role: "founder" } });
  });

  app.post("/api/founder/logout", async (req, res) => {
    const token = sessionFromRequest(req);
    const secret = sessionSecret();
    if (token && secret) {
      try {
        const { payload } = await jwtVerify(token, secret, { algorithms: ["HS256"], issuer: "recode", audience: "recode-workstation" });
        if (typeof payload.jti === "string" && typeof payload.exp === "number") revokedSessions.set(payload.jti, payload.exp * 1000);
      } catch { /* Expired or invalid sessions are already unusable. */ }
    }
    const now = Date.now();
    for (const [id, expiry] of revokedSessions) if (expiry <= now) revokedSessions.delete(id);
    res.clearCookie(cookieName(req), { ...cookieOptions(req), maxAge: 0 });
    res.json({ success: true });
  });
}