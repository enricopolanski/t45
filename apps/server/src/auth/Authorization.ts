import {
  AccessDenied,
  Authorization as AuthorizationMiddleware,
  CurrentActor,
  CurrentChat,
  CurrentSession,
  RequiredPermission,
} from "@t45/contracts/auth/Authorization";
import { hasPermission, permissionsOf } from "@t45/contracts/models/Permission";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Cookies from "effect/http/Cookies";
import * as Headers from "effect/http/Headers";
import type * as Rpc from "effect/rpc/Rpc";
import { RpcSchema } from "effect/rpc";

import { AgentRepository } from "../agents/AgentRepository.ts";
import { ChatService } from "../chats/ChatService.ts";
import { UserService } from "../org/UserService.ts";
import { SESSION_COOKIE_NAME } from "./http.ts";

const denied = new AccessDenied({ message: "Only active members can use this server." });
const forbidden = new AccessDenied({ message: "You don't have permission to do that." });
const signedOut = new AccessDenied({ message: "This session was signed out." });

export const checkPermission = (rpc: Rpc.AnyWithProps, actor: CurrentActor["Service"]) => {
  const required = Context.getOption(rpc.annotations, RequiredPermission);
  return Option.isSome(required) && hasPermission(actor, required.value)
    ? Effect.void
    : Effect.fail(forbidden);
};

export const Authorization = {
  layer: Layer.effect(
    AuthorizationMiddleware,
    Effect.gen(function* () {
      const agents = yield* AgentRepository;
      const sessions = yield* UserService;
      const chats = yield* ChatService;
      const authenticateSession = (headers: Headers.Headers) =>
        Effect.gen(function* () {
          const cookie = Option.getOrElse(Headers.get(headers, "cookie"), () => "");
          const token = Cookies.parseHeader(cookie)[SESSION_COOKIE_NAME];
          if (token === undefined) return yield* denied;
          const session = yield* sessions.authenticate(token).pipe(
            Effect.catchTags({
              SessionInvalidError: () => denied,
            }),
          );
          if (session.state !== "active") return yield* denied;
          return {
            sessionId: session.sessionId,
            actor: { id: session.userId, permissions: permissionsOf(session.role) },
          };
        });
      return AuthorizationMiddleware.of((effect, { rpc, headers }) => {
        if (headers.authorization !== undefined) {
          if (RpcSchema.isStreamSchema(rpc.successSchema)) return Effect.fail(denied);
          return chats.authenticateAgent(headers.authorization.replace(/^Bearer /, "")).pipe(
            Effect.catchTags({ NotFound: () => Effect.fail(denied) }),
            Effect.flatMap(({ chatId, agentId }) =>
              agents.get(agentId).pipe(
                Effect.flatMap((agent) =>
                  agent !== null && agent.status === "active"
                    ? Effect.succeed({
                        chatId,
                        actor: { id: agent.id, permissions: permissionsOf(agent.role) },
                      })
                    : Effect.fail(denied),
                ),
              ),
            ),
            Effect.tap(({ actor }) => checkPermission(rpc, actor)),
            Effect.flatMap(({ chatId, actor }) =>
              effect.pipe(
                Effect.provideService(CurrentActor, actor),
                Effect.provideService(CurrentChat, chatId),
              ),
            ),
          );
        }
        return RpcSchema.isStreamSchema(rpc.successSchema)
          ? Effect.gen(function* () {
              // Held streams keep their initial authorization; subscribe before authenticating
              // so a concurrent revocation cannot be missed.
              const revoked = yield* sessions.subscribeRevocations;
              const { sessionId, actor } = yield* authenticateSession(headers);
              yield* checkPermission(rpc, actor);
              const revocation = PubSub.take(revoked).pipe(
                Effect.repeat({ until: (id) => id === sessionId }),
                Effect.andThen(Effect.fail(signedOut)),
              );
              return yield* Effect.raceFirst(
                effect.pipe(
                  Effect.provideService(CurrentActor, actor),
                  Effect.provideService(CurrentSession, sessionId),
                ),
                revocation,
              );
            })
          : authenticateSession(headers).pipe(
              Effect.tap(({ actor }) => checkPermission(rpc, actor)),
              Effect.flatMap(({ sessionId, actor }) =>
                effect.pipe(
                  Effect.provideService(CurrentActor, actor),
                  Effect.provideService(CurrentSession, sessionId),
                ),
              ),
            );
      });
    }),
  ),
};
