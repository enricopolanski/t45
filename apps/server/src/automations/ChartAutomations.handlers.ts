import { Authorization } from "@t45/contracts/auth/Authorization";
import {
  type ChartAutomation,
  ChartAutomationId,
  CheckFailed,
  Refused,
} from "@t45/contracts/models/ChartAutomation";
import { ChartAutomations } from "@t45/contracts/resources/ChartAutomations";
import { NotFound } from "@t45/contracts/resources/errors";
import { makeBlueprint } from "@t45/dynamic-renderer/model/editBlueprint";
import { findUses } from "@t45/dynamic-renderer/model/programs";
import { writeChart } from "@t45/dynamic-renderer/model/writeSource";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { RunnerService } from "../runner/RunnerService.ts";
import { ChartAutomationRepository } from "./ChartAutomationRepository.ts";

export const layer = ChartAutomations.middleware(Authorization).toLayer(
  Effect.gen(function* () {
    const random = yield* SecureRandom.SecureRandom;
    const automations = yield* ChartAutomationRepository;
    const runner = yield* RunnerService;

    const get = Effect.fnUntraced(function* (id: ChartAutomationId) {
      return (yield* automations.get(id)) ?? (yield* new NotFound());
    });

    return {
      "chartAutomations.list": () => automations.list,
      "chartAutomations.get": ({ id }) => get(id),
      "chartAutomations.watch": ({ id }) =>
        automations
          .watch(id)
          .pipe(
            Stream.mapEffect((automation) =>
              automation === null ? Effect.fail(new NotFound()) : Effect.succeed(automation),
            ),
          ),
      "chartAutomations.listUses": (program) =>
        automations.listWhole.pipe(
          Effect.map((all) =>
            all.flatMap(({ id, title, blueprint }) =>
              findUses(blueprint, program).map((state) => ({
                id,
                title,
                step: { id: state.id, name: state.name },
              })),
            ),
          ),
        ),
      "chartAutomations.create": ({ title, blueprint = makeBlueprint("NewProcess") }) =>
        Effect.gen(function* () {
          const now = yield* DateTime.now;
          const automation: ChartAutomation = {
            id: ChartAutomationId.make(yield* random.uuidV4()),
            title,
            blueprint,
            files: {},
            check: null,
            revision: 0,
            isArchived: false,
            createdAt: now,
            updatedAt: now,
          };
          yield* automations.insert(automation);
          return automation;
        }),
      "chartAutomations.save": ({ id, revision, ...changes }) =>
        Effect.gen(function* () {
          const automation: ChartAutomation = {
            ...(yield* get(id)),
            ...changes,
            check: null,
            revision: revision + 1,
            updatedAt: yield* DateTime.now,
          };
          yield* automations.update(automation, revision);
          return automation;
        }),
      "chartAutomations.check": ({ id, revision }) =>
        Effect.gen(function* () {
          const automation = yield* get(id);
          // Before asking the runner, and again when keeping its answer: people save meanwhile.
          if (automation.revision !== revision)
            return yield* new Refused({ reason: "stale_revision" });
          const { diagnostics, bundle } = yield* runner
            .checkImplementation({
              chart: writeChart(automation.blueprint),
              files: automation.files,
            })
            .pipe(
              Effect.catchTags({
                RpcClientError: (error) =>
                  Effect.logWarning("Checking a chart automation's code failed", {
                    id,
                    error,
                  }).pipe(
                    Effect.andThen(new CheckFailed({ reason: "The runner couldn't be reached." })),
                  ),
              }),
            );
          const checked: ChartAutomation = { ...automation, check: { diagnostics } };
          yield* automations.update(checked, revision, bundle);
          return checked;
        }),
      "chartAutomations.archive": ({ id }) =>
        Effect.gen(function* () {
          if (!(yield* automations.archive(id))) return yield* new NotFound();
        }),
    };
  }),
);
