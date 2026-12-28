import {
  AccessDenied,
  AdminOnly as AdminOnlyMiddleware,
  type AuthSessionId,
  Authorization as AuthorizationMiddleware,
  CurrentActor,
} from "@t45/contracts/auth/Authorization";
import { benchmarking } from "@t45/capabilities/benchmarking";
import { statechartDrawing } from "@t45/capabilities/statechart-drawing";
import type { ChatId } from "@t45/contracts/models/Chat";
import { canManageUsers, type Role } from "@t45/contracts/models/User";
import { CollectionOperations } from "@t45/contracts/resources/Collections";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as PubSub from "effect/PubSub";
import * as Cookies from "effect/http/Cookies";
import * as Headers from "effect/http/Headers";
import { RpcSchema } from "effect/rpc";

import { AgentRepository } from "../agents/AgentRepository.ts";
import { ChatRepository } from "../chats/ChatRepository.ts";
import { UserRepository } from "../org/UserRepository.ts";
import { UserService } from "../org/UserService.ts";
import * as PerfTrace from "../PerfTrace.ts";
import { makeBearerActor, SESSION_COOKIE_NAME } from "./http.ts";

/**
 * What a benchmarking agent reaches besides workflows, as an admin does in settings: benchmarks
 * and the agents and automations they improve, but nothing that deletes, archives or changes a role.
 * Only an agent with the benchmarking capability reaches them, while an active admin chats with it.
 */
const BENCHMARKING_OPERATIONS = new Set([
  "benchmarks.create",
  "benchmarks.update",
  "benchmarks.caseSource",
  "benchmarks.addCase",
  "benchmarks.addFlowCases",
  "benchmarks.getCase",
  "benchmarks.updateCase",
  "benchmarks.inventory",
  "benchmarks.listRuns",
  "benchmarks.transcript",
  "benchmarks.start",
  "benchmarks.resume",
  "benchmarks.setRubric",
  "agents.list",
  "agents.get",
  "agents.update",
  "automations.list",
  "automations.update",
]);

/**
 * What an agent with the statechart drawing capability reaches besides workflows, whatever its own
 * role: it reads agents, automations and statecharts, saves only the statechart that its conversation
 * is held on, and defines the data types that statecharts share. As with benchmarks, an active admin has to be the one chatting with it.
 */
const STATECHART_OPERATIONS = new Set([
  "chartAutomations.list",
  "chartAutomations.get",
  "chartAutomations.save",
  "dataTypes.list",
  "dataTypes.create",
  "dataTypes.update",
  "dataTypes.listCollections",
  "dataTypes.getCollection",
  "agents.list",
  "agents.get",
  "automations.list",
  "chartRuns.tryBrowserStep",
  "chartRuns.listLogins",
]);

/** What an execution token reaches; each operation checks what the agent may do with it. */
const isAgentOperation = (tag: string) =>
  tag.startsWith("workflows.") ||
  tag === "chats.report" ||
  tag === "chats.writeRunReport" ||
  tag === "chats.returnRunResult" ||
  tag === "automations.listStartable" ||
  tag === "automations.runForAgent" ||
  tag === "automations.waitForRun" ||
  tag === "automations.waitForReference" ||
  tag === "chartRuns.runBrowserCommand" ||
  CollectionOperations.requests.has(tag);

const denied = new AccessDenied({ message: "Only active members can use this server." });
const signedOut = new AccessDenied({ message: "This session was signed out." });

export const Authorization = {
  layer: Layer.effect(
    AuthorizationMiddleware,
    Effect.gen(function* () {
      const sessions = yield* UserService;
      const bearerActor = yield* makeBearerActor;
      const agents = yield* AgentRepository;
      const origins = (yield* ChatRepository).origins;
      const users = yield* UserRepository;
      const SESSION_CACHE_TTL_MS = 10_000;
      const sessionCache = new Map<
        string,
        {
          readonly actor: {
            readonly id: string;
            readonly role: Role;
            readonly sessionId: AuthSessionId;
          };
          readonly expiresAt: number;
        }
      >();
      const revokedSubscription = yield* sessions.subscribeRevocations;
      yield* PubSub.take(revokedSubscription).pipe(
        Effect.tap((revokedId) =>
          Effect.sync(() => {
            for (const [token, entry] of sessionCache) {
              if (entry.actor.sessionId === revokedId) sessionCache.delete(token);
            }
          }),
        ),
        Effect.forever,
        Effect.forkScoped,
      );
      /** The role a chat's agent has for one of its capabilities' operations; null refuses it. */
      const roleFromCapability = (
        actor: { readonly id: string; readonly role: Role; readonly chatId: ChatId },
        tag: string,
        payload: unknown,
      ) =>
        Effect.gen(function* () {
          const agent = yield* agents.get(actor.id);
          const origin = yield* origins.get(actor.chatId);
          if (agent === null || origin?.kind !== "conversation") return null;
          const owner = yield* users.get(origin.ownerUserId);
          if (owner === null || !canManageUsers(owner)) return null;
          if (
            STATECHART_OPERATIONS.has(tag) &&
            agent.capabilities.includes(statechartDrawing.id) &&
            origin.chartAutomationId !== null &&
            (tag !== "chartAutomations.save" ||
              (Predicate.hasProperty(payload, "id") && payload.id === origin.chartAutomationId))
          )
            return "admin" as const;
          return BENCHMARKING_OPERATIONS.has(tag) && agent.capabilities.includes(benchmarking.id)
            ? actor.role
            : null;
        });
      const authenticate = (headers: Headers.Headers) =>
        Effect.gen(function* () {
          const startedAt = performance.now();
          // TODO: Why is this defaulted to an empty string?
          const cookie = Option.getOrElse(Headers.get(headers, "cookie"), () => "");
          const token = Cookies.parseHeader(cookie)[SESSION_COOKIE_NAME];
          if (token === undefined) return yield* denied;
          const now = yield* Clock.currentTimeMillis;
          const cached = sessionCache.get(token);
          if (cached !== undefined && cached.expiresAt > now) {
            return { actor: cached.actor, cached: true, authMs: performance.now() - startedAt };
          }
          const session = yield* sessions.authenticate(token).pipe(
            Effect.catchTags({
              SessionInvalidError: () => denied,
            }),
          );
          if (session.state !== "active") return yield* denied;
          const actor = { id: session.userId, role: session.role, sessionId: session.sessionId };
          sessionCache.set(token, {
            actor,
            expiresAt: Math.min(
              now + SESSION_CACHE_TTL_MS,
              DateTime.toEpochMillis(session.expiresAt),
            ),
          });
          return { actor, cached: false, authMs: performance.now() - startedAt };
        });
      return AuthorizationMiddleware.of((effect, { rpc, payload, headers }) => {
        if (headers.authorization !== undefined) {
          const isStream = RpcSchema.isStreamSchema(rpc.successSchema);
          const signedIn = bearerActor(headers.authorization);
          return signedIn.pipe(
            Effect.filterOrFail(Predicate.isNotNull, () => denied),
            // Only an access token streams; a running chat's execution token never does.
            Effect.filterOrFail(
              (actor) => !isStream || !("chatId" in actor),
              () => denied,
            ),
            Effect.filterOrElse(
              (actor) => !("chatId" in actor) || isAgentOperation(rpc._tag),
              (actor) =>
                "chatId" in actor
                  ? roleFromCapability(actor, rpc._tag, payload).pipe(
                      Effect.filterOrFail(Predicate.isNotNull, () => denied),
                      Effect.map((role) => ({ ...actor, role })),
                    )
                  : Effect.fail(denied),
            ),
            Effect.flatMap((actor) => {
              const authorized = Effect.provideService(effect, CurrentActor, actor);
              if (!isStream) return authorized;
              // Nothing announces that a token was deleted or its actor deactivated.
              const revocation = signedIn.pipe(
                Effect.delay(SESSION_CACHE_TTL_MS),
                Effect.repeat({ until: (current) => current?.role !== actor.role }),
                Effect.andThen(Effect.fail(signedOut)),
              );
              return Effect.raceFirst(authorized, revocation);
            }),
          );
        }
        return RpcSchema.isStreamSchema(rpc.successSchema)
          ? Effect.gen(function* () {
              // Held streams keep their initial authorization; subscribe before authenticating
              // so a concurrent revocation cannot be missed.
              const revoked = yield* sessions.subscribeRevocations;
              const { actor: currentUser } = yield* authenticate(headers).pipe(
                Effect.tap(({ cached, authMs }) =>
                  Effect.all([
                    PerfTrace.annotate("perf.auth_ms", authMs),
                    PerfTrace.annotate("perf.auth_cached", cached),
                  ]),
                ),
                Effect.withSpan(`rpc.${rpc._tag}.auth`),
              );
              const revocation = PubSub.take(revoked).pipe(
                Effect.repeat({ until: (sessionId) => sessionId === currentUser.sessionId }),
                Effect.andThen(Effect.fail(signedOut)),
              );
              return yield* Effect.raceFirst(
                effect.pipe(Effect.provideService(CurrentActor, currentUser)),
                revocation,
              );
            })
          : Effect.gen(function* () {
              const { actor: currentUser, cached, authMs } = yield* authenticate(headers);
              yield* PerfTrace.annotate("perf.auth_ms", authMs);
              yield* PerfTrace.annotate("perf.auth_cached", cached);
              const result = yield* effect.pipe(Effect.provideService(CurrentActor, currentUser));
              yield* PerfTrace.annotatePayloadSize(result);
              return result;
            }).pipe(Effect.withSpan(`rpc.${rpc._tag}`));
      });
    }),
  ),
};

/** The current actor when it is a person; an agent, however it signed in, is refused. */
export const CurrentUser = Effect.gen(function* () {
  const actor = yield* CurrentActor;
  if (actor.sessionId !== undefined) return actor;
  if (actor.chatId !== undefined || (yield* (yield* AgentRepository).get(actor.id)) !== null)
    return yield* new AccessDenied({ message: "This operation requires a member." });
  return actor;
});

export const AdminOnly = {
  layer: Layer.succeed(
    AdminOnlyMiddleware,
    AdminOnlyMiddleware.of((effect) =>
      Effect.flatMap(CurrentActor, (currentUser) =>
        currentUser.role === "admin"
          ? effect
          : Effect.fail(new AccessDenied({ message: "Only admins can do that." })),
      ),
    ),
  ),
};
