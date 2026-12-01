import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it, vi } from "vite-plus/test";
import { verifyToken, createClerkClient } from "@clerk/backend";
import * as Effect from "effect/Effect";
import * as Jwks from "effect/jose/Jwks";
import * as Signature from "effect/crypto/Signature";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Redacted from "effect/Redacted";
import { verifyRelayClientBearerToken } from "./Api.ts";
import * as Oidc from "../auth/OidcUserTokens.ts";

vi.mock("@clerk/backend", () => ({ verifyToken: vi.fn(), createClerkClient: vi.fn() }));
const pair = generateKeyPairSync("ed25519");
const key = { ...pair.publicKey.export({ format: "jwk" }), kid: "test-key", alg: "EdDSA", use: "sig" };
const issuer = "https://auth.example.test/api/auth";
const audience = "https://relay.example.test";
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
function token(claims: object = {}, header: object = {}) {
  const now = Math.floor(Date.now() / 1000);
  const input = encode({ alg: "EdDSA", kid: key.kid, typ: "at+jwt", ...header }) + "." +
    encode({ sub: "isolated-user", iss: issuer, aud: audience, iat: now, exp: now + 900, scope: "openid profile", ...claims });
  return input + "." + sign(null, Buffer.from(input), pair.privateKey).toString("base64url");
}
const run = <A, E>(effect: Effect.Effect<A, E, Signature.Signature>) => Effect.runPromise(effect.pipe(
  Effect.provide(Signature.layerWebCrypto), Effect.provide(SecureRandom.layerWebCrypto),
));
async function settings() {
  return {
    relayIssuer: audience, apns: null,
    clerkSecretKey: Redacted.make("must-not-use"), clerkPublishableKey: "must-not-use", clerkJwtAudience: "legacy-aud",
    apnsDeliveryJobSigningSecret: Redacted.make("unused"), cloudMintPrivateKey: Redacted.make("unused"),
    cloudMintPublicKey: "unused", managedEndpointBaseDomain: undefined, managedEndpointNamespace: undefined,
    oidc: { issuer, audience, jwks: await Effect.runPromise(Jwks.makeLocal({ keys: [key] })) },
  };
}
describe("isolated OIDC identity boundary", () => {
  it("accepts the resource-bound access JWT through both auth paths", async () => {
    const config = await settings();
    expect(await run(verifyRelayClientBearerToken(config, token()))).toEqual({ sub: "isolated-user", mode: "oidc_bearer" });
    expect(await run(Oidc.verify(config.oidc, token()))).toEqual({ sub: "isolated-user", aud: audience });
    expect(verifyToken).not.toHaveBeenCalled();
    expect(createClerkClient).not.toHaveBeenCalled();
  });
  for (const [name, claims, header] of [
    ["wrong issuer", { iss: "https://other.example.test" }, {}],
    ["wrong audience", { aud: "different-resource" }, {}],
    ["expired", { exp: 1 }, {}],
    ["empty user", { sub: "" }, {}],
    ["missing identity scope", { scope: "profile" }, {}],
    ["ID token", {}, { typ: "JWT" }],
    ["unknown key", {}, { kid: "unknown" }],
  ] as const) {
    it(`rejects ${name} without falling back to Clerk`, async () => {
      const config = await settings();
      await expect(run(verifyRelayClientBearerToken(config, token(claims, header)))).rejects.toThrow();
      await expect(run(Oidc.verify(config.oidc, token(claims, header)))).rejects.toThrow();
      expect(verifyToken).not.toHaveBeenCalled();
      expect(createClerkClient).not.toHaveBeenCalled();
    });
  }
});
