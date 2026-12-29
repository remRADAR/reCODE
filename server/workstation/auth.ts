/**
 * Workstation authentication boundary.
 *
 * Production accepts only a reCODE-owned founder session. The local fallback
 * remains explicitly gated to non-production loopback development.
 */
import type { NextFunction, Request, Response } from "express";
import { founderPrincipal } from "../_core/founder-auth";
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
  const founder = await founderPrincipal(req);
  if (founder) return { id: founder.id, kind: "founder" };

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
