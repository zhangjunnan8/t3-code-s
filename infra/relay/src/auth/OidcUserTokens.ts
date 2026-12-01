import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Jwks from "effect/jose/Jwks";
import * as Jwt from "effect/jose/Jwt";
import type { RelayConfiguration } from "../Config.ts";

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
    Effect.flatMap(({ claims }) =>
      claims.scope.split(" ").includes("openid")
        ? Effect.succeed({ sub: claims.sub, aud: config.audience })
        : Effect.fail(new Error("Missing identity scope")),
    ),
  );
