import { TrimmedNonEmptyString } from "@t45/contracts/models/primitives";
import { type AuthFailure, AuthSessionState } from "@t45/contracts/auth/Session";
import { ACCESS_TOKENS } from "@t45/contracts/models/Collection";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import * as ServerConfig from "../config.ts";
import { AgentRepository } from "../agents/AgentRepository.ts";
import { ChatService } from "../chats/ChatService.ts";
import { CollectionRecordRepository } from "../collections/CollectionRecordRepository.ts";
import { UserService } from "../org/UserService.ts";
import { makeActiveActor } from "./Authentication.ts";

const CREDENTIAL_RESPONSE_HEADERS = {
  "cache-control": "no-store",
  pragma: "no-cache",
} as const;

export const SESSION_COOKIE_NAME = "t45_session";
const SESSION_COOKIE_OPTIONS = { httpOnly: true, path: "/", sameSite: "lax" } as const;

const AUTH_FAILURE_STATUS = {
  invalid_credential: 401,
  deactivated: 403,
  unauthenticated: 401,
  inactive: 403,
  internal_error: 500,
} satisfies Record<AuthFailure["error"], number>;

const refuse = (error: AuthFailure["error"]) =>
  HttpServerResponse.jsonUnsafe({ error } satisfies AuthFailure, {
    status: AUTH_FAILURE_STATUS[error],
  });

const failed = (cause: unknown) =>
  Effect.logError("auth request failed", { cause }).pipe(Effect.as(refuse("internal_error")));

const readSession = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const sessions = yield* UserService;
  const token = request.cookies[SESSION_COOKIE_NAME];
  if (!token) return null;
  return yield* sessions
    .authenticate(token)
    .pipe(Effect.catchTags({ SessionInvalidError: () => Effect.succeed(null) }));
});

const signedIn = readSession.pipe(
  Effect.map((session) => session ?? refuse("unauthenticated")),
  Effect.catchDefect(failed),
);

/** Authenticates a raw route's request and requires an active member, like the RPC middleware. */
export const member = signedIn.pipe(
  Effect.map((session) =>
    HttpServerResponse.isHttpServerResponse(session) || session.state === "active"
      ? session
      : refuse("inactive"),
  ),
);

const sessionRoute = HttpRouter.add(
  "GET",
  "/api/auth/session",
  Effect.gen(function* () {
    const session = yield* readSession;
    const environment = yield* ServerConfig.environment;
    const deployVersion = environment._tag === "production" ? environment.buildSha : "development";
    return yield* HttpServerResponse.schemaJson(AuthSessionState)(
      session === null
        ? {
            isAuthenticated: false,
            deployVersion,
          }
        : {
            isAuthenticated: true,
            userId: session.userId,
            role: session.role,
            state: session.state,
            ...(session.locale === null ? {} : { locale: session.locale }),
            deployVersion,
          },
    );
  }).pipe(Effect.catch(failed), Effect.catchDefect(failed)),
);

const loginRoute = HttpRouter.add(
  "POST",
  "/api/auth/login",
  Effect.gen(function* () {
    const token = yield* HttpServerRequest.schemaBodyJson(TrimmedNonEmptyString).pipe(
      Effect.option,
    );
    if (Option.isNone(token)) return refuse("invalid_credential");
    // TODO: Can origin be even not here?
    const origin = (yield* HttpServerRequest.HttpServerRequest).headers.origin;
    const sessions = yield* UserService;
    return yield* sessions
      .loginWithIdentityToken({
        token: token.value,
        ...(origin === undefined ? {} : { authorizedParty: origin }),
      })
      .pipe(
        Effect.flatMap((login) =>
          HttpServerResponse.setCookie(
            HttpServerResponse.empty({ headers: CREDENTIAL_RESPONSE_HEADERS }),
            SESSION_COOKIE_NAME,
            login.token,
            { ...SESSION_COOKIE_OPTIONS, expires: DateTime.toDate(login.expiresAt) },
          ),
        ),
        Effect.catchTags({
          InvalidIdentityToken: () => Effect.succeed(refuse("invalid_credential")),
          UserDeactivatedError: () => Effect.succeed(refuse("deactivated")),
          IdentityProviderUnavailable: failed,
          CookiesError: failed,
        }),
        Effect.catchDefect(failed),
      );
  }),
);

const logoutRoute = HttpRouter.add(
  "POST",
  "/api/auth/logout",
  Effect.gen(function* () {
    const session = yield* signedIn;
    if (HttpServerResponse.isHttpServerResponse(session)) return session;
    const sessions = yield* UserService;
    return yield* sessions
      .revoke({ userId: session.userId, sessionId: session.sessionId })
      .pipe(
        Effect.andThen(
          HttpServerResponse.expireCookie(
            HttpServerResponse.empty({ headers: CREDENTIAL_RESPONSE_HEADERS }),
            SESSION_COOKIE_NAME,
            SESSION_COOKIE_OPTIONS,
          ),
        ),
        Effect.catch(failed),
        Effect.catchDefect(failed),
      );
  }),
);

export const layer = Layer.mergeAll(sessionRoute, loginRoute, logoutRoute);

/**
 * Who a Bearer token signs in, or null: the agent of the running chat the token executes, or the
 * actor named by the access tokens record keyed by its hash. The record's actor must be active.
 */
export const makeBearerActor = Effect.gen(function* () {
  const chats = yield* ChatService;
  const records = yield* CollectionRecordRepository;
  const digest = yield* Digest.Digest;
  const activeActor = yield* makeActiveActor;
  const agents = yield* AgentRepository;
  return Effect.fnUntraced(function* (authorization: string) {
    const token = authorization.replace(/^Bearer /, "");
    const execution = yield* Effect.option(chats.authenticateAgent(token));
    if (Option.isSome(execution)) {
      const agent = yield* agents.get(execution.value.agentId);
      return agent === null
        ? null
        : {
            id: agent.id,
            role: agent.role,
            chatId: execution.value.chatId,
            grant: execution.value.grant,
          };
    }
    const tokenHash = Base64Url.encode(
      yield* digest.digest(Digest.sha256, new TextEncoder().encode(token)),
    );
    const record = yield* records.get(ACCESS_TOKENS.collectionId, tokenHash);
    const actorId = record?.values[ACCESS_TOKENS.actorIdFieldId];
    return typeof actorId === "string" ? yield* activeActor(actorId) : null;
  });
});

/**
 * Authenticates a raw route for an active member session or an active actor's Bearer token. A
 * running chat's execution token only uploads, and names its execution: only that run may claim
 * the file.
 */
export const actor = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (request.headers.authorization !== undefined) {
    const signedIn = yield* (yield* makeBearerActor)(request.headers.authorization);
    if (signedIn === null) return refuse("unauthenticated");
    if (!("chatId" in signedIn)) return { id: signedIn.id, executionId: undefined };
    return request.method === "POST"
      ? { id: signedIn.id, executionId: signedIn.chatId }
      : refuse("unauthenticated");
  }
  const user = yield* member;
  return HttpServerResponse.isHttpServerResponse(user)
    ? user
    : { id: user.userId, executionId: undefined };
});
