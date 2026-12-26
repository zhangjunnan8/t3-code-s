import { describe, expect, it } from "@effect/vitest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Signature from "effect/crypto/Signature";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as Jwk from "effect/jose/Jwk";
import * as Jwks from "effect/jose/Jwks";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import * as RelayConfiguration from "../Config.ts";
import * as ClerkHttpClient from "../auth/ClerkHttpClient.ts";
import * as IdentityProvider from "../auth/IdentityProvider.ts";
import * as Oidc from "../auth/OidcUserTokens.ts";
import { verifyRelayClientBearerToken } from "./Api.ts";

const issuer = "https://auth.example.test/api/auth";
const audience = "https://relay.example.test";
const now = 1_800_000_000;
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const decodePublicJwk = Schema.decodeUnknownEffect(Jwk.PublicJwk);

const makeFixture = Effect.gen(function* () {
  yield* TestClock.setTime(now * 1_000);
  const pair = yield* Effect.promise(() =>
    crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]),
  );
  const exported = yield* Effect.promise(() => crypto.subtle.exportKey("jwk", pair.publicKey));
  const key = yield* decodePublicJwk({
    ...exported,
    kid: "test-key",
    alg: "EdDSA",
    use: "sig",
  });
  const signToken = (claims: object = {}, header: object = {}) =>
    Effect.promise(async () => {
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
      const signature = await crypto.subtle.sign("Ed25519", pair.privateKey, Buffer.from(input));
      return `${input}.${Buffer.from(signature).toString("base64url")}`;
    });
  const verifySessionToken = vi.fn(() =>
    Effect.fail(
      new IdentityProvider.IdentityProviderError({
        operation: "verify_session_token",
        cause: new Error("must not call Clerk"),
      }),
    ),
  );
  const verifyOAuthToken = vi.fn(() =>
    Effect.fail(
      new IdentityProvider.IdentityProviderError({
        operation: "verify_oauth_token",
        cause: new Error("must not call Clerk"),
      }),
    ),
  );
  const getUserEmails = vi.fn(() =>
    Effect.fail(
      new IdentityProvider.IdentityProviderError({
        operation: "get_user",
        cause: new Error("must not call Clerk"),
      }),
    ),
  );
  const clerkSpy = IdentityProvider.IdentityProvider.of({
    verifySessionToken,
    verifyOAuthToken,
    getUserEmails,
  });
  const config = {
    relayIssuer: audience,
    apns: null,
    clerkSecretKey: Redacted.make("must-not-use"),
    clerkPublishableKey: "must-not-use",
    clerkJwtAudience: "legacy-aud",
    apnsDeliveryJobSigningSecret: Redacted.make("unused"),
    managedEndpointConnectorTokenKey: Redacted.make("unused"),
    cloudMintPrivateKey: Redacted.make("unused"),
    cloudMintPublicKey: "unused",
    managedEndpointBaseDomain: undefined,
    managedEndpointNamespace: undefined,
    oidc: { issuer, audience, jwks: yield* Jwks.makeLocal({ keys: [key] }) },
  } satisfies RelayConfiguration.RelayConfiguration["Service"] & {
    readonly oidc: Oidc.OidcSettings;
  };
  return { config, signToken, clerkSpy, verifySessionToken, verifyOAuthToken, getUserEmails };
});

describe("isolated OIDC identity boundary", () => {
  it.effect(
    "accepts the resource-bound access JWT through all auth paths without calling Clerk",
    () =>
      Effect.gen(function* () {
        const { config, signToken, clerkSpy, verifySessionToken, verifyOAuthToken } =
          yield* makeFixture;
        const jwt = yield* signToken();
        expect(yield* verifyRelayClientBearerToken(config, clerkSpy, jwt)).toEqual({
          sub: "isolated-user",
          mode: "oidc_bearer",
        });
        expect(yield* verifyRelayClientBearerToken(config, jwt)).toEqual({
          sub: "isolated-user",
          mode: "oidc_bearer",
        });
        expect(yield* Oidc.verify(config.oidc, jwt)).toEqual({
          sub: "isolated-user",
          aud: audience,
        });

        const clerkHttpSpy = vi.fn();
        const identityFromLayer = yield* IdentityProvider.IdentityProvider.pipe(
          Effect.provide(
            IdentityProvider.layerClerk.pipe(
              Layer.provide(ClerkHttpClient.layer),
              Layer.provide(RelayConfiguration.layer(config)),
              Layer.provide(
                Signature.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto)),
              ),
              Layer.provide(
                Layer.succeed(
                  HttpClient.HttpClient,
                  HttpClient.make((request) => {
                    clerkHttpSpy(request.url);
                    return Effect.die(
                      "Clerk HTTP client must not be called when OIDC is configured",
                    );
                  }),
                ),
              ),
            ),
          ),
        );
        expect(yield* identityFromLayer.verifyOAuthToken(jwt)).toEqual({ sub: "isolated-user" });
        expect(clerkHttpSpy).not.toHaveBeenCalled();
        expect(verifySessionToken).not.toHaveBeenCalled();
        expect(verifyOAuthToken).not.toHaveBeenCalled();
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
      const { config, signToken, clerkSpy, verifySessionToken, verifyOAuthToken } =
        yield* makeFixture;
      const badToken = yield* signToken(claims, header);
      expect(
        yield* Effect.isFailure(verifyRelayClientBearerToken(config, clerkSpy, badToken)),
      ).toBe(true);
      expect(yield* Effect.isFailure(verifyRelayClientBearerToken(config, badToken))).toBe(true);
      expect(yield* Effect.isFailure(Oidc.verify(config.oidc, badToken))).toBe(true);
      expect(verifySessionToken).not.toHaveBeenCalled();
      expect(verifyOAuthToken).not.toHaveBeenCalled();
    }),
  );
});
