// @effect-diagnostics-next-line nodeBuiltinImport:off -- Generate and sign fixture JWTs independently of the verifier.
import * as NodeCrypto from "node:crypto";
import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as TestClock from "effect/testing/TestClock";
import { verifyToken, createClerkClient } from "@clerk/backend";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Jwk from "effect/jose/Jwk";
import * as Jwks from "effect/jose/Jwks";
import * as Redacted from "effect/Redacted";
import { verifyRelayClientBearerToken } from "./Api.ts";
import * as Oidc from "../auth/OidcUserTokens.ts";

vi.mock("@clerk/backend", () => ({ verifyToken: vi.fn(), createClerkClient: vi.fn() }));
const pair = NodeCrypto.generateKeyPairSync("ed25519");
const key = Schema.decodeUnknownSync(Jwk.PublicJwk)({
  ...pair.publicKey.export({ format: "jwk" }),
  kid: "test-key",
  alg: "EdDSA",
  use: "sig",
});
const issuer = "https://auth.example.test/api/auth";
const audience = "https://relay.example.test";
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
function token(claims: object = {}, header: object = {}) {
  const now = 1_800_000_000;
  const input =
    encode({ alg: "EdDSA", kid: key.kid, typ: "at+jwt", ...header }) +
    "." +
    encode({
      sub: "isolated-user",
      iss: issuer,
      aud: audience,
      iat: now,
      exp: now + 900,
      scope: "openid profile",
      ...claims,
    });
  return (
    input + "." + NodeCrypto.sign(null, Buffer.from(input), pair.privateKey).toString("base64url")
  );
}
const settings = () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(1_800_000_000_000);
    return {
      relayIssuer: audience,
      apns: null,
      clerkSecretKey: Redacted.make("must-not-use"),
      clerkPublishableKey: "must-not-use",
      clerkJwtAudience: "legacy-aud",
      apnsDeliveryJobSigningSecret: Redacted.make("unused"),
      cloudMintPrivateKey: Redacted.make("unused"),
      cloudMintPublicKey: "unused",
      managedEndpointBaseDomain: undefined,
      managedEndpointNamespace: undefined,
      oidc: { issuer, audience, jwks: yield* Jwks.makeLocal({ keys: [key] }) },
    };
  });

describe("isolated OIDC identity boundary", () => {
  it.effect("accepts the resource-bound access JWT through both auth paths", () =>
    Effect.gen(function* () {
      const config = yield* settings();
      expect(yield* verifyRelayClientBearerToken(config, token())).toEqual({
        sub: "isolated-user",
        mode: "oidc_bearer",
      });
      expect(yield* Oidc.verify(config.oidc, token())).toEqual({
        sub: "isolated-user",
        aud: audience,
      });
      expect(verifyToken).not.toHaveBeenCalled();
      expect(createClerkClient).not.toHaveBeenCalled();
    }),
  );
  it.effect.each([
    ["wrong issuer", { iss: "https://other.example.test" }, {}],
    ["wrong audience", { aud: "different-resource" }, {}],
    ["expired", { exp: 1 }, {}],
    ["empty user", { sub: "" }, {}],
    ["missing identity scope", { scope: "profile" }, {}],
    ["ID token", {}, { typ: "JWT" }],
    ["unknown key", {}, { kid: "unknown" }],
  ] as const)("rejects %s without falling back to Clerk", ([, claims, header]) =>
    Effect.gen(function* () {
      const config = yield* settings();
      expect(
        yield* Effect.isFailure(verifyRelayClientBearerToken(config, token(claims, header))),
      ).toBe(true);
      expect(yield* Effect.isFailure(Oidc.verify(config.oidc, token(claims, header)))).toBe(true);
      expect(verifyToken).not.toHaveBeenCalled();
      expect(createClerkClient).not.toHaveBeenCalled();
    }),
  );
});
