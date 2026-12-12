import {
  AccessDenied,
  AdminOnly as AdminOnlyMiddleware,
  Authorization as AuthorizationMiddleware,
  CurrentActor,
} from "@t45/contracts/auth/Authorization";
import { benchmarking } from "@t45/capabilities/benchmarking";
import { automationRunning } from "@t45/capabilities/automation-running";
import { hasCapability, isPerson } from "@t45/contracts/models/Participant";
import { CollectionOperations } from "@t45/contracts/resources/Collections";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as PubSub from "effect/PubSub";
import * as Cookies from "effect/http/Cookies";
import type * as Headers from "effect/http/Headers";
import { RpcSchema } from "effect/rpc";

import { CommandLogRepository, performedBy } from "../persistence/CommandLogRepository.ts";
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

/** The capability for an RPC must still be held when its grant is used, including by children. */
const canCall = (actor: CurrentActor["Service"], tag: string) => {
  if (isPerson(actor)) return true;
  if (BENCHMARKING_OPERATIONS.has(tag))
    return (
      actor.origin?.kind === "conversation" &&
      actor.role === "admin" &&
      hasCapability(actor, benchmarking.id)
    );
  // The workflow and collection operations check the particular grant in their handlers.
  if (tag.startsWith("workflows.") || CollectionOperations.requests.has(tag)) return true;
  if (
    tag === "automations.listStartable" ||
    tag === "automations.runForAgent" ||
    tag === "automations.waitForRun" ||
    tag === "automations.waitForReference" ||
    tag === "programs.list" ||
    tag === "programs.start" ||
    tag === "programs.getExecution" ||
    tag === "programs.send" ||
    tag === "programs.stop"
  )
    return hasCapability(actor, automationRunning.id);
  return (
    tag === "chats.report" || tag === "chats.writeRunReport" || tag === "chats.returnRunResult"
  );
};

const denied = new AccessDenied({ message: "Only active members can use this server." });
const signedOut = new AccessDenied({ message: "This session was signed out." });

export const Authorization = {
  layer: Layer.effect(
    AuthorizationMiddleware,
    Effect.gen(function* () {
      const sessions = yield* UserService;
      const log = yield* CommandLogRepository;
      const bearerActor = yield* makeBearerActor;
      const authenticate = Effect.fnUntraced(function* (headers: Headers.Headers) {
        const startedAt = performance.now();
        const token = headers.cookie && Cookies.parseHeader(headers.cookie)[SESSION_COOKIE_NAME];
        if (!token) return yield* denied;
        // A revocation may have committed on another host. Read the current grant for each RPC.
        const session = yield* sessions
          .authenticate(token)
          .pipe(Effect.catchTags({ SessionInvalidError: () => denied }));
        if (session.state !== "active") return yield* denied;
        yield* Effect.annotateCurrentSpan("perf.auth_ms", performance.now() - startedAt);
        return { id: session.userId, role: session.role, sessionId: session.sessionId };
      });
      return AuthorizationMiddleware.of((effect, { rpc, headers }) => {
        if (headers.authorization !== undefined) {
          if (RpcSchema.isStreamSchema(rpc.successSchema)) return Effect.fail(denied);
          return bearerActor(headers.authorization).pipe(
            Effect.filterOrFail(Predicate.isNotNull, () => denied),
            Effect.filterOrFail(
              (actor) => canCall(actor, rpc._tag),
              () => denied,
            ),
            Effect.flatMap((actor) => {
              const run = Effect.provideService(effect, CurrentActor, actor);
              // Workflow commands already record their targets in the command transaction.
              if (isPerson(actor) || rpc._tag.startsWith("workflows.")) return run;
              return run.pipe(
                Effect.tap(() =>
                  Effect.flatMap(DateTime.now, (createdAt) =>
                    log.append({ command: rpc._tag, ...performedBy(actor), createdAt }),
                  ),
                ),
              );
            }),
          );
        }
        return RpcSchema.isStreamSchema(rpc.successSchema)
          ? Effect.gen(function* () {
              // Held streams keep their initial authorization; subscribe before authenticating
              // so a concurrent revocation cannot be missed.
              const revoked = yield* sessions.subscribeRevocations;
              const currentUser = yield* authenticate(headers).pipe(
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
              const currentUser = yield* authenticate(headers);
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
  if (actor.chatId !== undefined || !isPerson(actor))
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
