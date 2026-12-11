import { createRemoteJWKSet, jwtVerify, SignJWT } from "jose";
import { config } from "./config.js";

const appleKeys = createRemoteJWKSet(new URL("https://appleid.apple.com/auth/keys"));

/** Verifies the identityToken that Sign in with Apple gives the iOS app. Returns Apple's stable user id. */
export async function verifyAppleIdentityToken(identityToken: string): Promise<string> {
  const { payload } = await jwtVerify(identityToken, appleKeys, {
    issuer: "https://appleid.apple.com",
    audience: config.bundleId,
  });
  if (!payload.sub) throw new Error("No sub in Apple token");
  return payload.sub;
}

export async function createSession(userId: string): Promise<string> {
  return new SignJWT({})
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(userId)
    .setIssuedAt()
    .setExpirationTime("90d")
    .sign(config.sessionSecret);
}

export async function readSession(token: string): Promise<string> {
  const { payload } = await jwtVerify(token, config.sessionSecret, { algorithms: ["HS256"] });
  if (!payload.sub) throw new Error("No subject");
  return payload.sub;
}
