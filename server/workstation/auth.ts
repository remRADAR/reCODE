/**
 * Workstation authentication boundary.
 *
 * Two accepted principals, in order:
 *   1. A founder session verified by the existing reCODE SDK (OWNER_OPEN_ID).
 *   2. An explicitly gated local development fallback: loopback request,
 *      RECODER_ALLOW_LOCAL_EXECUTION=true, never in production.
 *
 * The fallback exists so the desktop workstation can be exercised locally
 * without an OAuth portal. It is the same gate the existing execution routes
 * use, and it is counted so it is visible in logs.
 */
import type { NextFunction, Request, Response } from "express";
import { sdk } from "../_core/sdk";
import { ENV } from "../_core/env";
import { canUseLocalExecutionFallback } from "../execution-auth";

export type Principal = {
  id: string;
  kind: "founder" | "local-dev";
};

let localFallbackActivations = 0;

export function localFallbackCount() {
  return localFallbackActivations;
}

export async function resolvePrincipal(req: Request): Promise<Principal | null> {
  try {
    const user = await sdk.authenticateRequest(req);
    if (user && ENV.ownerOpenId && user.openId === ENV.ownerOpenId && !("isCron" in user && user.isCron)) {
      return { id: `founder:${user.openId}`, kind: "founder" };
    }
  } catch {
    // Fall through to the gated local development mode.
  }
  if (
    canUseLocalExecutionFallback({
      isProduction: ENV.isProduction,
      enabled: process.env.RECODER_ALLOW_LOCAL_EXECUTION === "true",
      ip: req.ip,
      hostname: req.hostname,
    })
  ) {
    localFallbackActivations += 1;
    return { id: "local-dev", kind: "local-dev" };
  }
  return null;
}

export function requirePrincipal() {
  return async (req: Request, res: Response, next: NextFunction) => {
    const principal = await resolvePrincipal(req);
    if (!principal) {
      res.status(401).json({
        success: false,
        error: { code: "UNAUTHENTICATED", message: "Founder authentication is required." },
      });
      return;
    }
    (req as Request & { principal?: Principal }).principal = principal;
    next();
  };
}

export function principalOf(req: Request): Principal {
  return (req as Request & { principal?: Principal }).principal ?? { id: "anonymous", kind: "local-dev" };
}
