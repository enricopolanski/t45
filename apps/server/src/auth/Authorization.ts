import {
  AccessDenied,
  AdminOnly as AdminOnlyMiddleware,
  type AuthSessionId,
  Authorization as AuthorizationMiddleware,
  CurrentActor,
} from "@t45/contracts/auth/Authorization";
import { automationRunning } from "@t45/capabilities/automation-running";
import { benchmarking } from "@t45/capabilities/benchmarking";
import { documentReading } from "@t45/capabilities/document-extraction";
import { projectOperations } from "@t45/capabilities/projects";
import { stepScripts } from "@t45/capabilities/step-scripts";
import { stepOperations } from "@t45/capabilities/steps";
import type { Operation, Standing } from "@t45/contracts/models/Grant";
import type { Role } from "@t45/contracts/models/User";
import {
  COLLECTIONS_CAPABILITY_ID,
  DOCUMENT_EXTRACTION_CAPABILITY_ID,
  EXTRACTION_SAVING_CAPABILITY_ID,
  STEP_COMPLETION_CAPABILITY_ID,
} from "@t45/contracts/resources/AgentTools";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Cookies from "effect/http/Cookies";
import * as Headers from "effect/http/Headers";
import { RpcSchema } from "effect/rpc";

import { AgentRepository } from "../agents/AgentRepository.ts";
import { UserService } from "../org/UserService.ts";
import * as PerfTrace from "../PerfTrace.ts";
import { Authority } from "../runtime/Authority.ts";
import { makeBearerActor, SESSION_COOKIE_NAME } from "./http.ts";

const allowsAnyone = () => true;
/** Whoever an agent acts for administers the organization: every person in its chain is an admin. */
const allowsAdminsOnly = (standing: Standing) =>
  standing.kind !== "user" || standing.role === "admin";
const granted = (...capabilities: ReadonlyArray<string>): Operation => ({
  allows: allowsAnyone,
  capabilities,
});

const step = stepOperations.id;
const project = projectOperations.id;
const extraction = [
  DOCUMENT_EXTRACTION_CAPABILITY_ID,
  documentReading.id,
  EXTRACTION_SAVING_CAPABILITY_ID,
];
const collections = [COLLECTIONS_CAPABILITY_ID, ...extraction];
/** Benchmarking is an admin's work, as in settings: only while admins alone are in the chain. */
const benchmarkingOperation: Operation = {
  allows: allowsAdminsOnly,
  capabilities: [benchmarking.id],
};

/**
 * What an agent's token reaches, and what grants each operation: a capability grants exactly the
 * operations its tools call. Every agent in the run's chain needs one of the operation's
 * capabilities, so composing programs never adds authority. A run's own reports and result need
 * none. Anything else is people's work, whatever the agent's role.
 */
const AGENT_OPERATIONS: ReadonlyMap<string, Operation> = new Map([
  ["workflows.getStep", granted(step, ...extraction)],
  ["workflows.getStepFields", granted(step)],
  ["workflows.setStepField", granted(step, project, ...extraction)],
  ["workflows.proposeStepField", granted(step, project)],
  ["workflows.commentOnStep", granted(step, ...extraction)],
  ["workflows.attachStepFile", granted(step)],
  ["workflows.blockStep", granted(step)],
  ["workflows.unblockStep", granted(step)],
  ["workflows.confirmRecordEntry", granted(step)],
  ["workflows.setCalculatedStepRow", granted(step)],
  ["workflows.setCalculatedItem", granted(step)],
  ["workflows.excludeCalculatedItem", granted(step)],
  ["workflows.setRecordAssociation", granted(step)],
  ["workflows.removeAssociatedRecord", granted(step)],
  ["workflows.setProposalFilters", granted(step)],
  ["workflows.getProjectWorkflow", granted(project)],
  ["workflows.listTickets", granted(project)],
  ["workflows.getTicket", granted(project)],
  ["workflows.startTicket", granted(project)],
  ["workflows.getStepScripts", granted(stepScripts.id)],
  ["workflows.editStepScript", granted(stepScripts.id)],
  ["workflows.markStepDone", granted(STEP_COMPLETION_CAPABILITY_ID)],
  ["collections.list", granted(...collections)],
  ["collections.getRecord", granted(...collections)],
  ["collections.searchRecords", granted(...collections)],
  ["collections.saveRecord", granted(...collections)],
  ["collections.create", granted(COLLECTIONS_CAPABILITY_ID)],
  ["collections.get", granted(COLLECTIONS_CAPABILITY_ID)],
  ["collections.findRecordsByPage", granted(COLLECTIONS_CAPABILITY_ID)],
  ["collections.listFieldValues", granted(COLLECTIONS_CAPABILITY_ID)],
  ["collections.deleteRecord", granted(COLLECTIONS_CAPABILITY_ID)],
  ["chats.report", { allows: allowsAnyone }],
  ["chats.writeRunReport", { allows: allowsAnyone }],
  ["chats.returnRunResult", { allows: allowsAnyone }],
  ["automations.listStartable", granted(automationRunning.id)],
  ["automations.waitForReference", granted(automationRunning.id)],
  ["programs.start", granted(automationRunning.id)],
  ["programs.wait", granted(automationRunning.id)],
  ...[
    "benchmarks.create",
    "benchmarks.update",
    "benchmarks.caseSource",
    "benchmarks.addCase",
    "benchmarks.addStepCases",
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
    "workflows.listWorkflows",
    "workflows.getWorkflow",
  ].map((tag) => [tag, benchmarkingOperation] as const),
]);

const denied = new AccessDenied({ message: "Only active members can use this server." });
const notDelegated = new AccessDenied({ message: "This operation hasn't been delegated." });
const noLongerStanding = new AccessDenied({
  message: "This run no longer acts for anyone who may do this.",
});
const signedOut = new AccessDenied({ message: "This session was signed out." });

export const Authorization = {
  layer: Layer.effect(
    AuthorizationMiddleware,
    Effect.gen(function* () {
      const sessions = yield* UserService;
      const bearerActor = yield* makeBearerActor;
      const authority = yield* Authority;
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
      return AuthorizationMiddleware.of((effect, { rpc, headers }) => {
        const authorization = headers.authorization;
        if (authorization !== undefined) {
          if (RpcSchema.isStreamSchema(rpc.successSchema)) return Effect.fail(denied);
          return Effect.gen(function* () {
            const actor = yield* bearerActor(authorization);
            if (actor === null) return yield* denied;
            if ("grant" in actor) {
              // An agent's run acts for its chain: each call checks that everyone in it still
              // stands, and that every agent in it was delegated the operation.
              const operation = AGENT_OPERATIONS.get(rpc._tag);
              if (operation === undefined) return yield* notDelegated;
              if (!(yield* authority.isStanding(actor.grant))) return yield* noLongerStanding;
              if (!(yield* authority.isAllowed(actor.grant.chain, operation)))
                return yield* notDelegated;
            }
            return yield* Effect.provideService(effect, CurrentActor, actor);
          });
        }
        return RpcSchema.isStreamSchema(rpc.successSchema)
          ? Effect.gen(function* () {
              // A held stream ends when its session is revoked, as deactivating or demoting someone
              // does; each stream checks again what it shows when access in its project changes.
              // Subscribe before authenticating so a concurrent revocation cannot be missed.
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
