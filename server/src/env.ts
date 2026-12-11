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
  // Per e-mail address limit for sending login codes.
  EMAIL_LIMITER?: RateLimit;
  // Sign in by e-mailed code. EMAIL_FROM like "Remindful <login@example.com>".
  EMAIL_FROM?: string;
  RESEND_API_KEY?: string;
  // Key for hashing login codes. Separate from SESSION_SECRET so one leak doesn't expose the other.
  LOGIN_CODE_SECRET?: string;
  // App Review demo account: this address signs in with this fixed 6-digit code, no e-mail sent. Both or neither.
  DEMO_EMAIL?: string;
  DEMO_CODE?: string;
  EMAIL?: { send(m: { from: string; to: string; subject: string; text: string; html: string }): Promise<unknown> };
};
