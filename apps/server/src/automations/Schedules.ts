import {
  type Automation,
  isMissed,
  nextRunAt,
  compareSchedules,
} from "@t45/contracts/models/Automation";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as SqlClient from "effect/sql/SqlClient";
import * as Struct from "effect/Struct";

import { AutomationRepository } from "./AutomationRepository.ts";
import { AutomationRuns } from "./AutomationRuns.ts";

/** How the instance wakes for a scheduled run while nothing else wakes it. */
export class Wakeups extends Context.Service<
  Wakeups,
  {
    /** Wakes the instance by `at`, or earlier. */
    readonly wakeBy: (at: DateTime.Utc) => Effect.Effect<void>;
  }
>()("t45/automations/Schedules/Wakeups") {}

/** A Node server never sleeps: it looks for due runs itself (`layerNodeChecks`). */
export const layerWakeupsNode = Layer.succeed(Wakeups, { wakeBy: () => Effect.void });

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const automations = yield* AutomationRepository;
  const runs = yield* AutomationRuns;
  const wakeups = yield* Wakeups;

  /**
   * Starts the automation's due run for its sponsor, unless it's long missed, the last one still
   * runs or it is paused. Its next run moves on in the transaction that starts this one, and the
   * due time names the run, so an instance woken twice starts it once.
   */
  const runDueOne = Effect.fnUntraced(function* (id: Automation["id"], now: DateTime.Utc) {
    const claimed: Array<{ readonly automation: Automation; readonly at: DateTime.Utc }> = [];
    yield* automations.modify(id, (current) =>
      Effect.sync(() => {
        if (current.schedule === undefined || current.nextRunAt === undefined) return current;
        if (DateTime.isGreaterThan(current.nextRunAt, now)) return current;
        claimed.push({ automation: current, at: current.nextRunAt });
        const { nextRunAt: _, ...rest } = current;
        const next = nextRunAt(current.schedule, now);
        return next === null ? rest : { ...rest, nextRunAt: next };
      }),
    );
    const [due] = claimed;
    if (due === undefined) return;
    const { automation, at } = due;
    if (automation.schedule !== undefined && isMissed(automation.schedule, at, now))
      return yield* Effect.logInfo("Skipped a missed scheduled run", { automationId: id });
    if (yield* runs.isRunningOffSteps(id))
      return yield* Effect.logInfo("Skipped a scheduled run: the last one still runs", {
        automationId: id,
      });
    yield* runs
      .startForSponsor(
        automation,
        {
          title: automation.title,
          trigger: { type: "schedule", automationId: id },
          text: null,
          request: null,
        },
        `schedule:${id}:${DateTime.formatIso(at)}`,
      )
      .pipe(
        // Its next run still moves on, so once an admin takes it over it runs on time again.
        Effect.catchTags({
          AutomationPaused: ({ reason }) =>
            Effect.logInfo("Skipped a scheduled run: its automation is paused", {
              automationId: id,
              reason,
            }),
        }),
        Effect.orDie,
      );
  }, sql.withTransaction);

  // An instance that starts with a schedule pending wakes for it.
  const first = yield* automations.nextDue;
  if (first !== null) yield* wakeups.wakeBy(first);

  return {
    /** Starts every due run, and says when the next is due. */
    runDue: Effect.gen(function* () {
      const now = yield* DateTime.now;
      for (const { id } of yield* automations.listDue(now))
        yield* runDueOne(id, now).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("A scheduled run failed to start", { automationId: id, cause }),
          ),
        );
      return yield* automations.nextDue;
    }),
    /**
     * The automation with its schedule's sponsor, next run and webhook secret, after `actorId`
     * saved its settings over `before`: an unchanged schedule keeps all three, whoever saves it,
     * and a new one runs for `actorId` (`compareSchedules`).
     */
    withSchedule: Effect.fnUntraced(function* (
      automation: Automation,
      actorId: string,
      before?: Automation,
    ) {
      const { nextRunAt: _, webhookToken: __, sponsorUserId: ___, ...rest } = automation;
      const { schedule } = automation;
      if (schedule === undefined) return rest;
      if (before !== undefined && compareSchedules(before.schedule, schedule) === "kept") {
        if (before.nextRunAt !== undefined) yield* wakeups.wakeBy(before.nextRunAt);
        return { ...rest, ...Struct.pick(before, ["nextRunAt", "webhookToken", "sponsorUserId"]) };
      }
      const next = nextRunAt(schedule, yield* DateTime.now);
      if (next !== null) yield* wakeups.wakeBy(next);
      return {
        ...rest,
        sponsorUserId: actorId,
        ...(next === null ? {} : { nextRunAt: next }),
        ...(schedule.type === "webhook" ? { webhookToken: yield* random.uuidV4() } : {}),
      };
    }),
    /**
     * The automation's schedule or webhook running for `actorId` from now on, as if they had set
     * it up: a webhook gets a new secret, so the URL its former sponsor held stops working.
     */
    takeOver: Effect.fnUntraced(function* (automation: Automation, actorId: string) {
      if (automation.schedule === undefined) return automation;
      return {
        ...automation,
        sponsorUserId: actorId,
        ...(automation.schedule.type === "webhook" ? { webhookToken: yield* random.uuidV4() } : {}),
      };
    }),
  };
});

export class Schedules extends Context.Service<Schedules, Effect.Success<typeof make>>()(
  "t45/automations/Schedules",
) {}

export const layer = Layer.effect(Schedules, make);

/**
 * On Node, the instance looks for due runs every 30 seconds while it serves. A pass that fails, as
 * when the database drops its connections, is logged and the next one comes on time: the loop
 * would otherwise end unseen, and no schedule would run again until a restart.
 */
export const layerNodeChecks = Layer.effectDiscard(
  Effect.gen(function* () {
    const { runDue } = yield* Schedules;
    yield* Effect.forkScoped(
      runDue.pipe(
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) =>
            Effect.logError(
              "Looking for due scheduled runs failed; it looks again in 30 seconds",
              cause,
            ),
        ),
        Effect.repeat(Schedule.spaced("30 seconds")),
      ),
    );
  }),
);
