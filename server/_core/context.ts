import type { CreateExpressContextOptions } from "@trpc/server/adapters/express";
import type { User } from "../../drizzle/schema";
import { founderPrincipal } from "./founder-auth";

export type TrpcContext = {
  req: CreateExpressContextOptions["req"];
  res: CreateExpressContextOptions["res"];
  user: User | null;
};

export async function createContext(opts: CreateExpressContextOptions): Promise<TrpcContext> {
  const principal = await founderPrincipal(opts.req);
  if (!principal) {
    return { req: opts.req, res: opts.res, user: null };
  }

  const now = new Date();
  const ownerId = process.env.RECODE_OWNER_ID || "remradar-founder";
  const user = {
    id: -1,
    openId: ownerId,
    name: process.env.RECODE_OWNER_NAME || "RADARCharts Founder",
    email: process.env.RECODE_OWNER_EMAIL || null,
    loginMethod: "recode-founder",
    role: "admin" as const,
    createdAt: now,
    updatedAt: now,
    lastSignedIn: now,
  } as User;

  return { req: opts.req, res: opts.res, user };
}
