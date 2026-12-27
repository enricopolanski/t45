import { Authorization, CurrentActor } from "@t45/contracts/auth/Authorization";
import type { ChartRunId } from "@t45/contracts/models/ChartRun";
import { ChartRuns as ChartRunsRpcs } from "@t45/contracts/resources/ChartRuns";
import { NotFound } from "@t45/contracts/resources/errors";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { WorkflowService } from "../workflows/WorkflowService.ts";
import { ChartAutomationRepository } from "./ChartAutomationRepository.ts";
import { ChartRunRepository } from "./ChartRunRepository.ts";
import { ChartRuns } from "./ChartRuns.ts";

export const layer = ChartRunsRpcs.middleware(Authorization).toLayer(
  Effect.gen(function* () {
    const runs = yield* ChartRuns;
    const repository = yield* ChartRunRepository;
    const automations = yield* ChartAutomationRepository;
    const workflows = yield* WorkflowService;

    /** To anyone else, there are no statecharts. */
    const requireAdmin = Effect.filterOrFail(
      CurrentActor,
      ({ role }) => role === "admin",
      () => new NotFound(),
    );
    const requireRun = (id: ChartRunId) =>
      Effect.flatMap(CurrentActor, (member) => runs.getFor(member, id));

    return {
      "chartRuns.start": ({ automationId, input }) =>
        Effect.gen(function* () {
          const { id: startedByUserId } = yield* requireAdmin;
          return { runId: yield* runs.start({ automationId, input, startedByUserId }) };
        }),
      "chartRuns.list": ({ automationId }) =>
        Effect.gen(function* () {
          yield* requireAdmin;
          if ((yield* automations.get(automationId)) === null) return yield* new NotFound();
          // A step's runs are for those who see the step.
          return yield* Effect.filter(yield* repository.listForAutomation(automationId), ({ id }) =>
            requireRun(id).pipe(Effect.match({ onSuccess: () => true, onFailure: () => false })),
          );
        }),
      "chartRuns.getDrawing": ({ runId }) =>
        Effect.andThen(requireRun(runId), runs.getDrawing(runId)),
      "chartRuns.watch": ({ runId }) =>
        Stream.unwrap(Effect.as(requireRun(runId), runs.watch(runId))),
      "chartRuns.send": ({ runId, ...message }) =>
        Effect.gen(function* () {
          const { id: sentByUserId } = yield* CurrentActor;
          yield* requireRun(runId);
          yield* runs.send({ runId, ...message, sentByUserId });
        }),
      "chartRuns.stop": ({ runId }) =>
        Effect.gen(function* () {
          const { step, automationId } = yield* requireRun(runId);
          const { id: actorId } = yield* CurrentActor;
          if (step === null) yield* runs.stop(runId);
          // Other automations of the step may have waited for it.
          else yield* workflows.stopStepAutomation(actorId, { stepId: step.stepId, automationId });
        }),
    };
  }),
);
