import * as Effect from "effect/Effect";
import * as Signature from "effect/crypto/Signature";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Jwks from "effect/jose/Jwks";
import * as Jwt from "effect/jose/Jwt";
import type { RelayConfiguration } from "../Config.ts";

class MissingIdentityScope extends Schema.TaggedError<MissingIdentityScope>()(
  "MissingIdentityScope",
  {},
) {}

const Claims = Schema.Struct({ sub: Schema.NonEmptyString, scope: Schema.String });

/** Only access JWTs for our resource; never accept ID tokens or arbitrary issuers. */
export const verify = (config: NonNullable<RelayConfiguration["Service"]["oidc"]>, token: string) =>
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
