export const ENV = {
  databaseUrl: process.env.DATABASE_URL ?? "",
  ownerOpenId: process.env.RECODE_OWNER_ID || "remradar-founder",
  isProduction: process.env.NODE_ENV === "production",
};
