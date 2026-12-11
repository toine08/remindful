const required = (name: string) => {
  const v = process.env[name];
  if (!v) throw new Error(`Missing env var ${name}`);
  return v;
};

export const config = {
  port: Number(process.env.PORT ?? 3000),
  databaseUrl: required("DATABASE_URL"),
  sessionSecret: new TextEncoder().encode(required("SESSION_SECRET")),
  bundleId: required("APNS_BUNDLE_ID"),
  apns: {
    keyId: process.env.APNS_KEY_ID ?? "",
    teamId: process.env.APNS_TEAM_ID ?? "",
    privateKey: process.env.APNS_PRIVATE_KEY ?? "",
  },
};
