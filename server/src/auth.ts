import { createRemoteJWKSet, jwtVerify, SignJWT, type JWTVerifyGetKey } from "jose";

const appleKeys = createRemoteJWKSet(new URL("https://appleid.apple.com/auth/keys"), {
  cacheMaxAge: 60 * 60_000, // Apple rotates its keys rarely; refetch at most hourly (or on an unknown kid).
});

const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
export const sha256Hex = async (s: string) => hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));

/**
 * Verifies the identityToken that Sign in with Apple gives the iOS app and returns Apple's stable user id.
 * Checks Apple's signature (JWKS, RS256 only), iss, aud = our bundle id, exp/iat, and the nonce:
 * the app puts sha256(rawNonce) in the request and sends us rawNonce, so a stolen token can't be replayed.
 */
export async function verifyAppleIdentityToken(
  identityToken: string, bundleId: string, rawNonce: string, keys: JWTVerifyGetKey = appleKeys,
): Promise<string> {
  const { payload } = await jwtVerify(identityToken, keys, {
    algorithms: ["RS256"],
    issuer: "https://appleid.apple.com",
    audience: bundleId,
    requiredClaims: ["sub", "exp", "iat", "nonce"],
    maxTokenAge: "10m",
    clockTolerance: 30,
  });
  if (typeof payload.sub !== "string" || !payload.sub) throw new Error("No sub in Apple token");
  if (payload.nonce !== (await sha256Hex(rawNonce))) throw new Error("Nonce mismatch");
  return payload.sub;
}

// ---- Our own sessions ----
// A session is a row in `sessions` plus a short HS256 JWT that names it (sid). Deleting the row
// (sign-out, account deletion) revokes the token at once, even though the JWT itself is still valid.

const ISSUER = "remindful-api";
const AUDIENCE = "remindful-ios";
export const SESSION_DAYS = 90;

function key(secret: string | undefined) {
  // Fail closed: never sign or accept tokens with a missing or weak secret.
  if (!secret || secret.length < 32) throw new Error("SESSION_SECRET missing or shorter than 32 characters");
  return new TextEncoder().encode(secret);
}

export async function signSession(userId: string, sessionId: string, secret: string | undefined): Promise<string> {
  return new SignJWT({ sid: sessionId })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setSubject(userId)
    .setIssuedAt()
    .setExpirationTime(`${SESSION_DAYS}d`)
    .sign(key(secret));
}

export async function readSession(token: string, secret: string | undefined): Promise<{ userId: string; sessionId: string }> {
  const k = key(secret);
  const { payload } = await jwtVerify(token, k, {
    algorithms: ["HS256"],
    issuer: ISSUER,
    audience: AUDIENCE,
    requiredClaims: ["sub", "exp", "sid"],
  });
  if (typeof payload.sub !== "string" || typeof payload.sid !== "string") throw new Error("Bad claims");
  return { userId: payload.sub, sessionId: payload.sid };
}
