import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Signature from "effect/crypto/Signature";
import * as Effect from "effect/Effect";
import * as Jwks from "effect/jose/Jwks";
import * as Jwt from "effect/jose/Jwt";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import type { RelayConfiguration } from "../Config.ts";
import { IdentityProvider, IdentityProviderError } from "./IdentityProvider.ts";

class MissingIdentityScope extends Schema.TaggedError<MissingIdentityScope>()(
  "MissingIdentityScope",
  {},
) {}

const Claims = Schema.Struct({ sub: Schema.NonEmptyString, scope: Schema.String });

export type OidcSettings = NonNullable<RelayConfiguration["Service"]["oidc"]>;

/** Only access JWTs for our resource; never accept ID tokens or arbitrary issuers. */
export const verify = (config: OidcSettings, token: string) =>
  Jwt.verifyWithKeySet(Claims, token, {
    issuer: config.issuer,
    audience: config.audience,
    typ: "at+jwt",
    algorithms: ["EdDSA"],
    requiredClaims: ["sub", "iat", "exp"],
  }).pipe(
    Effect.provideService(Jwks.Jwks, config.jwks),
    Effect.provide(Signature.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto))),
    Effect.flatMap(({ claims }) =>
      claims.scope.split(" ").includes("openid")
        ? Effect.succeed({ sub: claims.sub, aud: config.audience })
        : Effect.fail(new MissingIdentityScope({})),
    ),
  );

export const makeIdentityProvider = (config: OidcSettings): IdentityProvider["Service"] =>
  IdentityProvider.of({
    verifySessionToken: Effect.fn("IdentityProvider.verifySessionToken")(
      function* (token) {
        return yield* verify(config, token);
      },
      Effect.mapError(
        (cause) => new IdentityProviderError({ operation: "verify_session_token", cause }),
      ),
    ),
    verifyOAuthToken: Effect.fn("IdentityProvider.verifyOAuthToken")(
      function* (token) {
        const { sub } = yield* verify(config, token);
        return { sub };
      },
      Effect.mapError(
        (cause) => new IdentityProviderError({ operation: "verify_oauth_token", cause }),
      ),
    ),
    getUserEmails: Effect.fn("IdentityProvider.getUserEmails")(function* () {
      return yield* new IdentityProviderError({
        operation: "get_user",
        cause: new Error("OIDC identity provider does not expose user email directory lookups"),
      });
    }),
  });

export const layerIdentityProvider = (config: OidcSettings) =>
  Layer.succeed(IdentityProvider, makeIdentityProvider(config));
