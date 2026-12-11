export type Bindings = {
  DB: D1Database;
  SESSION_SECRET: string;
  APNS_BUNDLE_ID: string;
  APNS_KEY_ID?: string;
  APNS_TEAM_ID?: string;
  APNS_PRIVATE_KEY?: string;
  // Workers Rate Limiting bindings (see wrangler.jsonc). Optional so local tools still run without them.
  AUTH_LIMITER?: RateLimit;
  API_LIMITER?: RateLimit;
  WRITE_LIMITER?: RateLimit;
};
