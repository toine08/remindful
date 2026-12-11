import { createRemoteJWKSet, jwtVerify, SignJWT } from "jose";

const appleKeys = createRemoteJWKSet(new URL("https://appleid.apple.com/auth/keys"));

/** Verifies the identityToken that Sign in with Apple gives the iOS app. Returns Apple's stable user id. */
export async function verifyAppleIdentityToken(identityToken: string, bundleId: string): Promise<string> {
  const { payload } = await jwtVerify(identityToken, appleKeys, {
    issuer: "https://appleid.apple.com",
    audience: bundleId,
  });
  if (!payload.sub) throw new Error("No sub in Apple token");
  return payload.sub;
}

const key = (secret: string) => new TextEncoder().encode(secret);

export async function createSession(userId: string, secret: string): Promise<string> {
  return new SignJWT({})
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(userId)
    .setIssuedAt()
    .setExpirationTime("90d")
    .sign(key(secret));
}

export async function readSession(token: string, secret: string): Promise<string> {
  const { payload } = await jwtVerify(token, key(secret), { algorithms: ["HS256"] });
  if (!payload.sub) throw new Error("No subject");
  return payload.sub;
}
