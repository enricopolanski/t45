import { StringId } from "@t45/contracts/models/primitives";
import { AuthSessionId } from "@t45/contracts/auth/Authorization";
import { Locale, Role, State } from "@t45/contracts/models/User";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { createRemoteJWKSet, errors, jwtVerify, type JWTVerifyGetKey } from "jose";

import * as ServerConfig from "../config.ts";
import { UserRepository } from "../org/UserRepository.ts";

export class SessionInvalidError extends Schema.TaggedError<SessionInvalidError>()(
  "SessionInvalidError",
  {},
) {
  override get message(): string {
    return "The session is unknown, expired, or revoked.";
  }
}

export interface ValidatedIdentity {
  /** The token's `sub`, which is the user id. */
  readonly subject: string;
  /** The verified email claim; the approval queue identifies people by it. */
  readonly email: string;
  /** The optional display name claim. */
  readonly name: string | null;
}

export class InvalidIdentityToken extends Schema.TaggedError<InvalidIdentityToken>()(
  "InvalidIdentityToken",
  { cause: Schema.Defect() },
) {}

export class IdentityProviderUnavailable extends Schema.TaggedError<IdentityProviderUnavailable>()(
  "IdentityProviderUnavailable",
  { cause: Schema.Defect() },
) {}

const isTokenValidationFailure = (cause: unknown) =>
  cause instanceof errors.JWTClaimValidationFailed ||
  cause instanceof errors.JWTExpired ||
  cause instanceof errors.JOSEAlgNotAllowed ||
  cause instanceof errors.JWSInvalid ||
  cause instanceof errors.JWTInvalid ||
  cause instanceof errors.JWKSNoMatchingKey ||
  cause instanceof errors.JWKSMultipleMatchingKeys ||
  cause instanceof errors.JWSSignatureVerificationFailed;

/** The validated identity is deactivated and may not sign in. */
export class UserDeactivatedError extends Schema.TaggedError<UserDeactivatedError>()(
  "UserDeactivatedError",
  { userId: Schema.String },
) {
  override get message(): string {
    return "This account's access has been deactivated.";
  }
}

/** Validates identity tokens before admission to a server session. */
export class IdentityTokenValidator extends Context.Service<
  IdentityTokenValidator,
  {
    readonly validate: (input: {
      readonly token: string;
      readonly authorizedParty?: string;
    }) => Effect.Effect<ValidatedIdentity, InvalidIdentityToken | IdentityProviderUnavailable>;
  }
>()("t45/auth/Authentication/IdentityTokenValidator") {}

export const makeIdentityTokenValidator = (input: {
  readonly issuer: string;
  readonly jwks: JWTVerifyGetKey;
}): IdentityTokenValidator["Service"] => ({
  validate: Effect.fnUntraced(function* ({ token, authorizedParty }) {
    const { payload } = yield* Effect.tryPromise({
      try: () =>
        jwtVerify(token, input.jwks, {
          algorithms: ["RS256"],
          issuer: input.issuer,
          requiredClaims: ["exp", "iss", "sub", "email"],
        }),
      catch: (cause) =>
        isTokenValidationFailure(cause)
          ? new InvalidIdentityToken({ cause })
          : new IdentityProviderUnavailable({ cause }),
    });
    const makeInvalidIdentityToken = (message: string) =>
      new InvalidIdentityToken({ cause: new Error(message) });
    // `azp` must equal the request origin as an exact string, so callers pass a canonical origin.
    // Clerk omits `azp` when the request had no `Origin`, and such tokens are accepted.
    if (payload.azp !== undefined && payload.azp !== authorizedParty) {
      return yield* makeInvalidIdentityToken(
        "Token authorized party did not match request origin.",
      );
    }
    if (typeof payload.sub !== "string" || payload.sub.length === 0) {
      return yield* makeInvalidIdentityToken("Token subject was missing.");
    }
    // The approval queue identifies people by a verified email.
    if (typeof payload.email !== "string" || payload.email.length === 0) {
      return yield* makeInvalidIdentityToken("Token email was missing.");
    }
    if (payload.email_verified !== true) {
      return yield* makeInvalidIdentityToken("Token email was not verified.");
    }
    return {
      subject: payload.sub,
      email: payload.email,
      name:
        typeof payload.name === "string" && payload.name.trim().length > 0 ? payload.name : null,
    };
  }),
});

/** Trusts tokens issued by the Clerk instance at `issuer`. */
const layerClerk = (issuer: string) =>
  Layer.succeed(
    IdentityTokenValidator,
    makeIdentityTokenValidator({
      issuer,
      jwks: createRemoteJWKSet(new URL("/.well-known/jwks.json", issuer)),
    }),
  );

/** Takes the typed email itself as the identity token and checks nothing else. */
const layerEmailTrusting = Layer.succeed(IdentityTokenValidator, {
  validate: ({ token }) => {
    const email = token.trim();
    return /^[^\s@]+@[^\s@]+$/u.test(email)
      ? Effect.succeed({ subject: email, email, name: email.split("@")[0] ?? null })
      : Effect.fail(new InvalidIdentityToken({ cause: new Error("Sign-in needs an email.") }));
  },
});

/** Production trusts its Clerk instance; development trusts the typed email. */
export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const environment = yield* ServerConfig.environment;
    return environment._tag === "production"
      ? layerClerk(environment.clerkIssuer)
      : layerEmailTrusting;
  }),
);

const SESSION_TTL = Duration.days(30);

/** The person or agent with the id as the actor they act as, or null when they are not active. */
const ActiveActorRow = Schema.Struct({
  role: Role,
  isAgent: Schema.Boolean,
});
const decodeActiveActorRows = Schema.decodeUnknownEffect(Schema.Array(ActiveActorRow));

export const makeActiveActor = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return Effect.fnUntraced(function* (id: string) {
    const rows = yield* sql`
      SELECT role, FALSE AS "isAgent" FROM users WHERE id = ${id} AND state = 'active'
      UNION ALL
      SELECT role, TRUE AS "isAgent" FROM agents WHERE id = ${id} AND status = 'active'
      LIMIT 1`.pipe(Effect.flatMap(decodeActiveActorRows), Effect.orDie);
    const [row] = rows;
    if (row === undefined) return null;
    return { id, role: row.role, kind: row.isAgent ? ("agent" as const) : ("user" as const) };
  });
});

const SessionRow = Schema.Struct({
  sessionId: AuthSessionId,
  userId: StringId,
  role: Role,
  state: State,
  locale: Schema.NullOr(Locale),
  expiresAt: Schema.DateTimeUtcFromString,
});

const decodeSessions = Schema.decodeUnknownEffect(Schema.Array(SessionRow));
const decodeRevoked = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ sessionId: AuthSessionId })),
);

const makeSessions = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const sql = yield* SqlClient.SqlClient;
  const revocations = yield* PubSub.unbounded<AuthSessionId>();

  const sha256 = (value: string) =>
    digest
      .digest(Digest.sha256, new TextEncoder().encode(value))
      .pipe(Effect.map(Base64Url.encode));

  const publishRevoked = Effect.fnUntraced(function* (rows: ReadonlyArray<unknown>) {
    const revoked = yield* decodeRevoked(rows);
    yield* sql.afterCommit(
      PubSub.publishAll(
        revocations,
        revoked.map((row) => row.sessionId),
      ).pipe(Effect.asVoid),
    );
    return revoked.length;
  });

  const issue = Effect.fnUntraced(function* (input: { readonly userId: string }) {
    const token = Base64Url.encode(yield* random.randomBytes(32));
    const sessionId = AuthSessionId.make(yield* random.uuidV4());
    const expiresAt = DateTime.addDuration(yield* DateTime.now, SESSION_TTL);
    const tokenHash = yield* sha256(token);
    yield* sql`
      INSERT INTO auth_sessions (session_id, token_hash, user_id, expires_at)
      VALUES (${sessionId}, ${tokenHash}, ${input.userId}, ${DateTime.formatIso(expiresAt)})
    `;
    return { token, expiresAt };
  }, Effect.orDie);

  const authenticate = Effect.fnUntraced(function* (token: string) {
    const tokenHash = yield* sha256(token).pipe(Effect.orDie);
    const now = DateTime.formatIso(yield* DateTime.now);
    const [session] = yield* sql`
      SELECT s.session_id AS "sessionId", s.user_id AS "userId", u.role, u.state, u.locale,
        s.expires_at AS "expiresAt"
      FROM auth_sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ${tokenHash} AND s.expires_at > ${now}
    `.pipe(Effect.flatMap(decodeSessions), Effect.orDie);
    return session ?? (yield* new SessionInvalidError({}));
  });

  const revoke = ({
    userId,
    sessionId,
  }: {
    readonly userId: string;
    readonly sessionId: AuthSessionId;
  }) =>
    sql`
      DELETE FROM auth_sessions WHERE session_id = ${sessionId} AND user_id = ${userId}
      RETURNING session_id AS "sessionId"
    `.pipe(
      Effect.flatMap(publishRevoked),
      Effect.map((count) => count > 0),
      Effect.orDie,
    );

  const revokeAllForUser = (userId: string, except?: AuthSessionId) =>
    sql`
      DELETE FROM auth_sessions WHERE user_id = ${userId} AND session_id != ${except ?? ""}
      RETURNING session_id AS "sessionId"
    `.pipe(Effect.flatMap(publishRevoked), Effect.orDie);

  return {
    issue,
    authenticate,
    revoke,
    revokeAllForUser,
    subscribeRevocations: PubSub.subscribe(revocations),
  };
});

export const make = Effect.gen(function* () {
  const identityTokenValidator = yield* IdentityTokenValidator;
  const sessions = yield* makeSessions;
  const users = yield* UserRepository;
  const sql = yield* SqlClient.SqlClient;

  const getOrRegisterUser = (identity: ValidatedIdentity, now: DateTime.Utc) =>
    users.get(identity.subject).pipe(
      Effect.andThen((maybeUser) =>
        maybeUser
          ? Effect.succeed(maybeUser)
          : users.register({
              id: identity.subject,
              email: identity.email,
              displayName: identity.name?.trim() || identity.email.trim() || identity.subject,
              createdAt: now,
            }),
      ),
    );

  const loginWithIdentityToken = Effect.fnUntraced(function* (
    input: Parameters<IdentityTokenValidator["Service"]["validate"]>[0],
  ) {
    const identity = yield* identityTokenValidator.validate(input);

    // Keep admission and issuance atomic with organization membership changes.
    // Token validation above may fetch JWKS, so it stays outside the lock.
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`LOCK TABLE users IN SHARE ROW EXCLUSIVE MODE`;
          const now = yield* DateTime.now;
          const user = yield* getOrRegisterUser(identity, now);

          if (user.state === "deactivated") {
            return yield* new UserDeactivatedError({ userId: user.id });
          }

          // The external provider (GitHub, Google, Azure Entra, etc) tell us the email of the user.
          // If the user changed email on those platforms, we also update it here.
          // But we keep the other information unchanged.
          if (user.email !== identity.email) {
            yield* users.update({
              ...user,
              email: identity.email,
              updatedAt: now,
            });
          }
          return yield* sessions.issue({ userId: user.id });
        }),
      )
      .pipe(Effect.catchTags({ SqlError: Effect.die }));
  });

  return {
    ...sessions,
    loginWithIdentityToken,
  };
});
