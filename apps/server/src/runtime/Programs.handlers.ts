import { Authorization, CurrentActor } from "@t45/contracts/auth/Authorization";
import type { Principal } from "@t45/contracts/models/Grant";
import {
  type Execution,
  findProtocolDialectProblems,
  type Hold,
  Refused,
} from "@t45/contracts/models/Program";
import { NotFound } from "@t45/contracts/resources/errors";
import { outcomeOf, Programs } from "@t45/contracts/resources/Programs";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { CurrentUser } from "../auth/Authorization.ts";
import { CommandLogRepository } from "../persistence/CommandLogRepository.ts";
import { WorkflowService } from "../workflows/WorkflowService.ts";
import { Authority } from "./Authority.ts";
import { ProgramRepository } from "./ProgramRepository.ts";
import { type EffectRefused, Runtime } from "./Runtime.ts";

/**
 * How long one request waits for an execution: under the 100 s a proxy may give the server's first
 * byte, since the answer's headers wait for it. The caller asks again after.
 */
export const RUN_WAIT = Duration.seconds(90);

export const layer = Programs.middleware(Authorization).toLayer(
  Effect.gen(function* () {
    const runtime = yield* Runtime;
    const programs = yield* ProgramRepository;
    const authority = yield* Authority;
    const random = yield* SecureRandom.SecureRandom;
    const workflows = yield* WorkflowService;
    const commandLog = yield* CommandLogRepository;

    /**
     * Who calls: a person as themselves, an agent as its run, whose chain it acts for and under
     * which what it starts runs.
     */
    const caller = Effect.gen(function* () {
      const { id, chatId } = yield* CurrentActor;
      if (chatId === undefined) {
        const chain: ReadonlyArray<Principal> = [{ kind: "user", id }];
        return { chain, leaf: null };
      }
      const leaf = yield* runtime.read(chatId);
      if (leaf === null) return yield* new NotFound();
      return { chain: leaf.grant.chain, leaf };
    });
    const chainOfCaller = Effect.map(caller, ({ chain }) => chain);

    /** An execution the caller may not see reads as missing. */
    const seen = <A, R>(effect: Effect.Effect<A, Refused, R>) =>
      effect.pipe(Effect.catchTags({ ProgramRefused: () => Effect.fail(new NotFound()) }));
    /** A host's refusal is the program's: the caller hears it as one. */
    const hostRefusal = ({ reason }: EffectRefused) =>
      Effect.fail(
        new Refused({
          reason: "effect_refused",
          detail: reason instanceof Error ? reason.message : String(reason),
        }),
      );
    /** Why a ticket's own command refused: the caller hears it as its host's refusal. */
    const ticketRefusal = (refused: Error) =>
      Effect.fail(new Refused({ reason: "effect_refused", detail: refused.message }));

    /**
     * An execution as its viewer's page needs it. Whether a chart started it is told even when the
     * viewer may not see that chart, as a task's assignee may not: only that chart may stop it.
     */
    const viewOf = (
      { execution, heldBy }: { readonly execution: Execution; readonly heldBy: Hold | null },
      chain: ReadonlyArray<Principal>,
    ) =>
      Effect.gen(function* () {
        return {
          execution,
          heldBy,
          mayControl: yield* runtime.mayControl(execution, chain),
          hasChartParent: yield* runtime.hasChartParent(execution),
        };
      });

    /**
     * A person's tasks now, then again each time one starts or ends. Each list is read after the
     * change feed is subscribed, so a change between two lists is never missed.
     */
    const watchTasks = (userId: string) =>
      Stream.unfold(null as string | null, (shown) =>
        runtime
          .awaitChange(
            () => true,
            Effect.map(runtime.listTasks(userId), (tasks) => {
              const listed = tasks.map((task) => task.executionId).join(" ");
              return listed === shown ? null : ([tasks, listed] as const);
            }),
            Duration.infinity,
          )
          .pipe(Effect.map((next) => next ?? undefined)),
      );

    return Programs.of({
      "programs.publish": ({ programId, name, protocol, implementation }) =>
        Effect.gen(function* () {
          // A chart is checked as it publishes, against the programs it starts.
          if (implementation.kind === "task") {
            const problems = findProtocolDialectProblems(protocol);
            if (problems.length > 0)
              return yield* new Refused({
                reason: "invalid_program",
                detail: problems.map(({ path, problem }) => `${path}: ${problem}`).join("\n"),
              });
          }
          if (programId !== undefined) {
            const existing = yield* programs.getProgram(programId);
            if (existing?.kind !== implementation.kind)
              return yield* new Refused({ reason: "unknown_program" });
          }
          const id = programId ?? (yield* random.uuidV4());
          // A chart's turns commit with its state, and what it starts carries its own effect
          // class. What a person did for a task is never redone by itself.
          yield* implementation.kind === "chart"
            ? programs.publishChart({
                id,
                kind: "chart",
                name,
                protocol,
                implementation,
                effect: "idempotent",
              })
            : programs.publish({
                id,
                kind: "task",
                name,
                protocol,
                implementation,
                effect: "non_idempotent",
              });
          return (yield* programs.getProgram(id))!;
        }),
      "programs.version": ({ programId, version }) =>
        Effect.gen(function* () {
          const program = yield* programs.getProgram(programId);
          if (program === null) return yield* new NotFound();
          const found = yield* programs.getVersion(programId, version ?? program.headVersion);
          if (found === null) return yield* new NotFound();
          return found;
        }),
      "programs.list": () =>
        Effect.gen(function* () {
          const { chain, leaf } = yield* caller;
          const starter = {
            chain,
            parent:
              leaf === null
                ? null
                : { id: leaf.id, programId: leaf.programId, kind: leaf.kind, rootId: leaf.rootId },
          };
          const isAdmin = yield* authority.isOrgAdmin(chain);
          // A program whose head this server can't read, published by a newer T45, can't be
          // started here: it is left out rather than hiding every other program.
          const readable = yield* Effect.forEach(yield* programs.list, (program) =>
            Effect.gen(function* () {
              const head = yield* programs.getVersion(program.id, program.headVersion);
              if (head === null) return Option.none();
              return Option.some({
                program,
                protocol: head.protocol,
                mayStart: yield* runtime.mayStart(program, starter),
              });
            }).pipe(
              Effect.catchTags({
                ProgramRefused: (refused) =>
                  Effect.as(
                    Effect.logWarning("A program's head can't be read", {
                      programId: program.id,
                      detail: refused.detail,
                    }),
                    Option.none(),
                  ),
              }),
            ),
          );
          const entries = Arr.getSomes(readable);
          return isAdmin ? entries : entries.filter((entry) => entry.mayStart);
        }).pipe(Effect.catchTags({ NotFound: () => Effect.succeed([]) })),
      "programs.start": ({ programId, version, input, commandId }) =>
        Effect.gen(function* () {
          const { id } = yield* CurrentActor;
          const { chain, leaf } = yield* caller;
          return yield* runtime.startForCaller({
            programId,
            ...(version === undefined ? {} : { version }),
            input,
            caller: chain,
            ...(leaf === null ? {} : { parentId: leaf.id }),
            commandId,
            logStart: (executionId) =>
              commandLog.append({
                command: "programs.start",
                actorId: id,
                details: { programId, executionId },
              }),
          });
        }).pipe(Effect.catchTags({ EffectRefused: hostRefusal })),
      "programs.send": ({ executionId, event, commandId }) =>
        Effect.gen(function* () {
          // A ticket moves only by its steps' commands, each of which checks who sends it.
          if ((yield* runtime.read(executionId))?.kind === "workflow")
            return yield* new Refused({
              reason: "unavailable",
              detail: "A ticket takes its commands from its steps.",
            });
          const sender = yield* chainOfCaller;
          return yield* runtime.send({ executionId, event, sender, commandId });
        }).pipe(Effect.catchTags({ EffectRefused: hostRefusal })),
      "programs.stop": ({ executionId, commandId }) =>
        Effect.gen(function* () {
          // Stopping a ticket cancels it, as its project's admins may: none stays open, stopped.
          if ((yield* runtime.read(executionId))?.kind === "workflow") {
            const { id } = yield* CurrentActor;
            return yield* workflows.cancelTicket(id, { ticketId: executionId, commandId }).pipe(
              Effect.catchTags({
                WorkflowRefused: ticketRefusal,
                AccessDenied: ticketRefusal,
              }),
            );
          }
          const actor = yield* chainOfCaller;
          yield* runtime.stop({ executionId, actor, commandId });
        }).pipe(Effect.catchTags({ EffectRefused: hostRefusal })),
      "programs.reconcile": ({ executionId, reconciliation, commandId }) =>
        Effect.gen(function* () {
          const actor = yield* chainOfCaller;
          yield* runtime.reconcile({ executionId, reconciliation, actor, commandId });
        }).pipe(Effect.catchTags({ EffectRefused: hostRefusal })),
      "programs.resolveParked": ({ executionId, action, commandId }) =>
        Effect.gen(function* () {
          const actor = yield* chainOfCaller;
          yield* runtime.resolveParked({ executionId, action, actor, commandId });
        }).pipe(Effect.catchTags({ EffectRefused: hostRefusal })),
      "programs.get": ({ executionId }) =>
        Effect.gen(function* () {
          const viewer = yield* chainOfCaller;
          yield* seen(runtime.get(executionId, viewer));
          const outcome = yield* runtime.outcome(executionId);
          if (outcome === null) return yield* new NotFound();
          return yield* viewOf(outcome, viewer);
        }),
      "programs.watch": ({ executionId }) =>
        Stream.unwrap(
          Effect.map(chainOfCaller, (viewer) =>
            runtime.watch(executionId, viewer).pipe(
              Stream.catchTags({ ProgramRefused: () => Stream.fail(new NotFound()) }),
              Stream.mapEffect((outcome) => viewOf(outcome, viewer)),
            ),
          ),
        ),
      "programs.history": ({ executionId, afterSeq }) =>
        Effect.gen(function* () {
          const viewer = yield* chainOfCaller;
          return yield* seen(runtime.history(executionId, afterSeq, viewer));
        }),
      "programs.executions": ({ programId }) =>
        Effect.flatMap(chainOfCaller, (viewer) => runtime.executionsOf(programId, viewer)).pipe(
          Effect.catchTags({ NotFound: () => Effect.succeed([]) }),
        ),
      "programs.wait": ({ executionId }) =>
        Effect.gen(function* () {
          const { chain, leaf } = yield* caller;
          const { rootId } = yield* seen(runtime.get(executionId, chain));
          // Here a run waits only on what its own tree runs. Two conversations of one person with
          // one agent act for the same chain, and the runtime's access sees only the chain:
          // without this, a run of one would reach the other's tree after its owner stopped
          // reading it.
          if (leaf !== null && rootId !== leaf.rootId) return yield* new NotFound();
          const outcome = yield* runtime.awaitOutcome(executionId, RUN_WAIT);
          if (outcome === null) return yield* new NotFound();
          return outcomeOf(outcome);
        }),
      "programs.tasks": () => Stream.unwrap(Effect.map(CurrentUser, ({ id }) => watchTasks(id))),
      "programs.completeTask": ({ executionId, output, commandId }) =>
        Effect.flatMap(CurrentUser, ({ id }) =>
          runtime.completeTask({ executionId, userId: id, output, commandId }),
        ).pipe(Effect.catchTags({ EffectRefused: hostRefusal })),
    });
  }),
);
