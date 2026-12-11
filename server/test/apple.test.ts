// The real Sign in with Apple check, against a local key set signed like Apple does.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { sha256Hex, verifyAppleIdentityToken } from "../src/auth";

const BUNDLE = "xyz.togido.remindfulapp";
const RAW = "raw-nonce-0123456789abcdef";

test("Apple identity token checks", async () => {
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256" };
  const keys = createLocalJWKSet({ keys: [jwk] });
  const other = await generateKeyPair("RS256");

  const token = async (o: { iss?: string; aud?: string; nonce?: string | null; exp?: string; key?: CryptoKey; iat?: number } = {}) => {
    const claims: Record<string, unknown> = {};
    if (o.nonce !== null) claims.nonce = o.nonce ?? (await sha256Hex(RAW));
    const t = new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: "k1" })
      .setIssuer(o.iss ?? "https://appleid.apple.com").setAudience(o.aud ?? BUNDLE).setSubject("apple-user-1")
      .setExpirationTime(o.exp ?? "10m");
    o.iat ? t.setIssuedAt(o.iat) : t.setIssuedAt();
    return t.sign(o.key ?? privateKey);
  };
  const ok = (t: string, nonce = RAW) => verifyAppleIdentityToken(t, BUNDLE, nonce, keys);

  assert.equal(await ok(await token()), "apple-user-1");
  await assert.rejects(ok(await token({ key: other.privateKey })), "bad signature");
  await assert.rejects(ok(await token({ iss: "https://evil.example" })), "wrong issuer");
  await assert.rejects(ok(await token({ aud: "com.other.app" })), "wrong audience");
  await assert.rejects(ok(await token({ exp: "-1m" })), "expired");
  await assert.rejects(ok(await token({ iat: Math.floor(Date.now() / 1000) - 3600, exp: "1h" })), "too old");
  await assert.rejects(ok(await token({ nonce: null })), "missing nonce");
  await assert.rejects(ok(await token(), "another-raw-nonce-123"), "nonce mismatch");
});
